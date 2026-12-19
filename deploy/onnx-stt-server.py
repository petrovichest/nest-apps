#!/usr/bin/env python3
"""Expose a local onnx-asr + Silero VAD model over HTTP (/inference) and WebSocket (/stream).

Supports RNN-T contextual biasing (character-trie hotwords via modified beam search)
and fast post-decode term normalization from a server-side --vocabulary-file and/or
per-request vocabulary text.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from aiohttp import WSMsgType, web


MAX_AUDIO_BYTES = 24 * 1024 * 1024
MAX_REQUEST_BYTES = MAX_AUDIO_BYTES + 64 * 1024
MAX_VOCABULARY_BYTES = 16 * 1024
SAMPLE_RATE = 16000
EDGE_PAD_S = 0.35
STREAM_EDGE_PAD_S = 0.30
PRE_ROLL_S = 0.40
DEFAULT_HOTWORD_BOOST = 1.8
DEFAULT_BEAM_SIZE = 4
DEFAULT_TOP_K = 12
DEFAULT_BLANK_PENALTY = 0.65
WORD_BOUNDARY_CHARS = set(" \t\n\r.,!?;:\"'()[]{}—-/\u00ab\u00bb")
LOG = logging.getLogger("codexnest-stt-onnx")


class RequestError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def safe_suffix(filename: str | None) -> str:
    suffix = Path(filename or "").suffix.lower()
    return (
        suffix
        if suffix in (".webm", ".mp4", ".wav", ".m4a", ".ogg", ".mp3", ".flac")
        else ".audio"
    )


def decode_audio_to_f32(audio: bytes, suffix: str) -> np.ndarray:
    """Decode browser/phone audio (webm, mp4, m4a, ogg, wav, ...) via ffmpeg."""
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(audio)
        tmp_path = tmp.name
    try:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                tmp_path,
                "-f",
                "f32le",
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                "1",
                "pipe:1",
            ],
            capture_output=True,
            check=False,
        )
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    if proc.returncode != 0:
        detail = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg decode failed (rc={proc.returncode}): {detail}")
    if not proc.stdout:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def join_segments(results: Any) -> str:
    if isinstance(results, str):
        return results.strip()
    parts: list[str] = []
    for item in results:
        if isinstance(item, str):
            chunk = item.strip()
        elif hasattr(item, "text"):
            chunk = str(item.text).strip()
        elif isinstance(item, dict) and "text" in item:
            chunk = str(item["text"]).strip()
        else:
            chunk = str(item).strip()
        if chunk:
            parts.append(chunk)
    return " ".join(parts).strip()


@dataclass(frozen=True)
class VocabEntry:
    canonical: str
    aliases: tuple[str, ...]
    boost: float


def parse_vocabulary(text: str, default_boost: float = DEFAULT_HOTWORD_BOOST) -> list[VocabEntry]:
    """Parse line-oriented vocabulary.

    Supported formats per non-empty, non-# line:
      Term
      Canonical = alias1, alias2
      Canonical = alias1, alias2 : 2.2
      Term : 2.2
    """
    entries_by_key: dict[str, VocabEntry] = {}
    order: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        boost = default_boost
        m_boost = re.search(r"\s+:\s*([0-9]+(?:\.[0-9]+)?)\s*$", line)
        if m_boost:
            try:
                boost = max(0.0, min(5.0, float(m_boost.group(1))))
            except ValueError:
                boost = default_boost
            line = line[: m_boost.start()].strip()
        if "=" in line:
            left, right = line.split("=", 1)
            canonical = left.strip()
            aliases = tuple(a.strip() for a in right.split(",") if a.strip())
        else:
            canonical = line.strip()
            aliases = ()
        if not canonical:
            continue
        key = canonical.lower()
        if key not in entries_by_key:
            order.append(key)
            entries_by_key[key] = VocabEntry(canonical=canonical, aliases=aliases, boost=boost)
        else:
            prev = entries_by_key[key]
            merged_aliases = list(prev.aliases)
            seen = {a.lower() for a in merged_aliases}
            for alias in aliases:
                if alias.lower() not in seen:
                    merged_aliases.append(alias)
                    seen.add(alias.lower())
            entries_by_key[key] = VocabEntry(
                canonical=canonical,
                aliases=tuple(merged_aliases),
                boost=boost,
            )
    return [entries_by_key[k] for k in order]


def _parse_vocab_line(raw_line: str) -> tuple[str, list[str], str | None] | None:
    line = raw_line.strip()
    if not line or line.startswith("#"):
        return None
    boost_text: str | None = None
    m_boost = re.search(r"\s+:\s*([0-9]+(?:\.[0-9]+)?)\s*$", line)
    if m_boost:
        raw_boost = m_boost.group(1)
        try:
            parsed = float(raw_boost)
            clamped = max(0.0, min(5.0, parsed))
            boost_text = raw_boost if clamped == parsed else str(clamped)
        except ValueError:
            boost_text = None
        line = line[: m_boost.start()].strip()
    if "=" in line:
        left, right = line.split("=", 1)
        canonical = left.strip()
        raw_aliases = [a.strip() for a in right.split(",") if a.strip()]
    else:
        canonical = line.strip()
        raw_aliases = []
    if not canonical:
        return None
    aliases: list[str] = []
    seen: set[str] = set()
    for alias in raw_aliases:
        lower = alias.lower()
        if lower not in seen:
            seen.add(lower)
            aliases.append(alias)
    return canonical, aliases, boost_text


def _format_vocab_line(canonical: str, aliases: list[str], boost_text: str | None) -> str:
    aliases_part = f" = {', '.join(aliases)}" if aliases else ""
    boost_part = f" : {boost_text}" if boost_text is not None else ""
    return f"{canonical}{aliases_part}{boost_part}"


def merge_vocabulary_text(existing_text: str, incoming_text: str) -> tuple[str, int, int]:
    """Merge incoming vocabulary lines into existing text without losing comments or order.

    Returns (merged_text, added_count, updated_count).
    """
    normalized_existing = existing_text.replace("\r\n", "\n")
    had_trailing_newline = normalized_existing.endswith("\n")
    if normalized_existing.strip() == "":
        output_lines: list[str] = []
    else:
        body = normalized_existing[:-1] if had_trailing_newline else normalized_existing
        output_lines = body.split("\n")

    by_key: dict[str, tuple[int, str, list[str], str | None]] = {}
    for idx, raw_line in enumerate(output_lines):
        parsed = _parse_vocab_line(raw_line)
        if parsed is None:
            continue
        canonical, aliases, boost_text = parsed
        key = canonical.lower()
        if key not in by_key:
            by_key[key] = (idx, canonical, aliases, boost_text)
        else:
            prev_idx, prev_canonical, prev_aliases, prev_boost = by_key[key]
            seen = {a.lower() for a in prev_aliases}
            for alias in aliases:
                if alias.lower() not in seen:
                    prev_aliases.append(alias)
                    seen.add(alias.lower())
            by_key[key] = (
                prev_idx,
                prev_canonical,
                prev_aliases,
                boost_text if boost_text is not None else prev_boost,
            )

    added_keys: set[str] = set()
    updated_keys: set[str] = set()
    trimmed_trailing_blank = False

    for raw_line in incoming_text.replace("\r\n", "\n").splitlines():
        parsed = _parse_vocab_line(raw_line)
        if parsed is None:
            continue
        canonical, aliases, boost_text = parsed
        key = canonical.lower()
        if key not in by_key:
            if not trimmed_trailing_blank:
                while output_lines and output_lines[-1] == "":
                    output_lines.pop()
                trimmed_trailing_blank = True
            idx = len(output_lines)
            entry_aliases = list(aliases)
            output_lines.append(_format_vocab_line(canonical, entry_aliases, boost_text))
            by_key[key] = (idx, canonical, entry_aliases, boost_text)
            added_keys.add(key)
        else:
            idx, prev_canonical, prev_aliases, prev_boost = by_key[key]
            seen = {a.lower() for a in prev_aliases}
            changed = False
            for alias in aliases:
                if alias.lower() not in seen:
                    prev_aliases.append(alias)
                    seen.add(alias.lower())
                    changed = True
            next_boost = prev_boost
            if boost_text is not None and boost_text != prev_boost:
                next_boost = boost_text
                changed = True
            if changed:
                by_key[key] = (idx, prev_canonical, prev_aliases, next_boost)
                output_lines[idx] = _format_vocab_line(prev_canonical, prev_aliases, next_boost)
                if key not in added_keys:
                    updated_keys.add(key)

    merged = "\n".join(output_lines)
    if had_trailing_newline and merged:
        merged += "\n"
    return merged, len(added_keys), len(updated_keys)


class _TrieNode:
    __slots__ = ("children", "potential", "end_bonus", "depth")

    def __init__(self, depth: int = 0):
        self.children: dict[str, _TrieNode] = {}
        self.potential: float = 0.0
        self.end_bonus: float = 0.0
        self.depth: int = depth


class MultiWordHotwordTrie:
    """BPE-segmentation-invariant character prefix trie with rollback-on-mismatch potential."""

    def __init__(self, phrases: list[tuple[str, float]], vocab: dict[int, str] | None = None):
        self.root = _TrieNode(0)
        self.has_phrases = False
        for phrase, score in phrases:
            clean = " ".join(phrase.strip().lower().split())
            if len(clean) < 2 or score <= 0.0:
                continue
            self.has_phrases = True
            node = self.root
            n = len(clean)
            for idx, ch in enumerate(clean, 1):
                nxt = node.children.get(ch)
                if nxt is None:
                    nxt = _TrieNode(idx)
                    node.children[ch] = nxt
                pot = score * 0.85 * (idx / n)
                if pot > nxt.potential:
                    nxt.potential = pot
                node = nxt
            if score > node.end_bonus:
                node.end_bonus = score

        self.tokens_by_first_char: dict[str, list[int]] = {}
        if vocab:
            for tid, tstr in vocab.items():
                if not tstr or tstr in ("<blk>", "<unk>"):
                    continue
                self.tokens_by_first_char.setdefault(tstr[0].lower(), []).append(tid)

    def candidate_continuation_ids(self, node: _TrieNode) -> list[int]:
        if node is self.root or not node.children:
            return []
        ids: list[int] = []
        for ch in node.children:
            ids.extend(self.tokens_by_first_char.get(ch, ()))
        return ids

    def advance(
        self, node: _TrieNode, at_boundary: bool, token_text: str
    ) -> tuple[_TrieNode, bool, float]:
        delta = 0.0
        cur = node
        boundary = at_boundary
        for ch in token_text.lower():
            if ch == " " and cur is not self.root and " " in cur.children:
                nxt = cur.children[" "]
                delta += nxt.potential - cur.potential
                cur = nxt
                boundary = True
                continue
            if ch in WORD_BOUNDARY_CHARS:
                if cur is not self.root:
                    delta += (
                        (cur.end_bonus - cur.potential)
                        if cur.end_bonus > 0.0
                        else -cur.potential
                    )
                    cur = self.root
                boundary = True
                continue
            if cur is self.root:
                if boundary:
                    nxt = self.root.children.get(ch)
                    if nxt is not None:
                        delta += nxt.potential
                        cur = nxt
                    boundary = False
            else:
                nxt = cur.children.get(ch)
                if nxt is not None:
                    delta += nxt.potential - cur.potential
                    cur = nxt
                else:
                    delta -= cur.potential
                    cur = self.root
                    if boundary:
                        nxt2 = self.root.children.get(ch)
                        if nxt2 is not None:
                            delta += nxt2.potential
                            cur = nxt2
                boundary = False
        return cur, boundary, delta

    def finalize(self, node: _TrieNode) -> float:
        if node is self.root:
            return 0.0
        return (node.end_bonus - node.potential) if node.end_bonus > 0.0 else -node.potential


class TermNormalizer:
    """Fast boundary-aware post-decode normalizer from aliases/case variants to canonical spelling."""

    def __init__(self, entries: list[VocabEntry]):
        mapping: dict[str, str] = {}
        for entry in entries:
            if len(entry.canonical) >= 3:
                mapping[entry.canonical.lower()] = entry.canonical
            for alias in entry.aliases:
                if len(alias) >= 2:
                    mapping[alias.lower()] = entry.canonical
        self._mapping = mapping
        if not mapping:
            self._regex = None
            return
        keys = sorted(mapping.keys(), key=len, reverse=True)
        pattern = r"(?<![\w])(?:" + "|".join(re.escape(k) for k in keys) + r")(?![\w])"
        self._regex = re.compile(pattern, re.IGNORECASE | re.UNICODE)

    def normalize(self, text: str) -> str:
        if not self._regex or not text:
            return text
        return self._regex.sub(lambda m: self._mapping.get(m.group(0).lower(), m.group(0)), text)


class VocabularyMatcher:
    def __init__(
        self,
        entries: list[VocabEntry],
        vocab: dict[int, str] | None = None,
    ):
        self.entries = entries
        phrases: list[tuple[str, float]] = []
        for entry in entries:
            phrases.append((entry.canonical, entry.boost))
            for alias in entry.aliases:
                phrases.append((alias, entry.boost * 0.9))
        self.trie = MultiWordHotwordTrie(phrases, vocab=vocab)
        self.normalizer = TermNormalizer(entries)

    @property
    def active(self) -> bool:
        return bool(self.entries)

    def normalize(self, text: str) -> str:
        return self.normalizer.normalize(text)


def _log_softmax(x: np.ndarray) -> np.ndarray:
    mx = np.max(x)
    shifted = x - mx
    return shifted - np.log(np.sum(np.exp(shifted)))


@dataclass
class _BeamHyp:
    tokens: list[int]
    score: float
    state: list[np.ndarray]
    trie_node: _TrieNode
    at_boundary: bool
    dec_out: np.ndarray | None = None
    next_state: list[np.ndarray] | None = None


def decode_rnnt_with_hotwords(
    asr: Any,
    samples: np.ndarray,
    trie: MultiWordHotwordTrie,
    *,
    beam_size: int = DEFAULT_BEAM_SIZE,
    top_k: int = DEFAULT_TOP_K,
    blank_penalty: float = DEFAULT_BLANK_PENALTY,
) -> str:
    """Run RNN-T encoder + 1-symbol-per-frame modified beam search with character-trie hotwords."""
    if len(samples) == 0:
        return ""
    feats, feat_lens = asr._preprocessor(
        samples[None, :].astype(np.float32, copy=False),
        np.array([len(samples)], dtype=np.int64),
    )
    enc_batch, enc_lens = asr._encode(feats, feat_lens)
    if getattr(asr, "clamp_encoder_out_lens", False):
        enc_lens = np.minimum(enc_lens, enc_batch.shape[1])
    encoder_out = enc_batch[0]
    encoder_out_len = int(enc_lens[0])
    if encoder_out_len <= 0:
        return ""

    blank = asr._blank_idx
    vocab = asr._vocab

    def ensure_dec(hyp: _BeamHyp) -> tuple[np.ndarray, list[np.ndarray]]:
        if hyp.dec_out is None:
            last_tok = hyp.tokens[-1] if hyp.tokens else blank
            dec_out, h, c = asr._decoder.run(
                ["dec", "h", "c"],
                {"x": [[last_tok]], "h.1": hyp.state[0], "c.1": hyp.state[1]},
            )
            hyp.dec_out = dec_out.transpose(0, 2, 1)
            hyp.next_state = [h, c]
        return hyp.dec_out, hyp.next_state  # type: ignore[return-value]

    beams: list[_BeamHyp] = [
        _BeamHyp(
            tokens=[],
            score=0.0,
            state=asr._create_state(),
            trie_node=trie.root,
            at_boundary=True,
        )
    ]

    for t in range(encoder_out_len):
        enc_t = encoder_out[t][None, :, None]
        candidates: list[_BeamHyp] = []

        for hyp in beams:
            dec_t, next_st = ensure_dec(hyp)
            (joint,) = asr._joiner.run(["joint"], {"enc": enc_t, "dec": dec_t})
            logits = np.squeeze(joint)
            lp = _log_softmax(logits)
            blank_lp = float(lp[blank])

            if blank_lp > -0.005 and hyp.trie_node is trie.root:
                candidates.append(
                    _BeamHyp(
                        tokens=hyp.tokens,
                        score=hyp.score + blank_lp - blank_penalty,
                        state=hyp.state,
                        trie_node=hyp.trie_node,
                        at_boundary=hyp.at_boundary,
                        dec_out=hyp.dec_out,
                        next_state=hyp.next_state,
                    )
                )
                continue

            k = min(top_k, logits.shape[0])
            top_ids = {int(i) for i in np.argpartition(lp, -k)[-k:]}
            top_ids.add(blank)
            for cid in trie.candidate_continuation_ids(hyp.trie_node):
                if cid < logits.shape[0] and lp[cid] > -7.0:
                    top_ids.add(cid)

            for tok_id in top_ids:
                if tok_id == blank:
                    candidates.append(
                        _BeamHyp(
                            tokens=hyp.tokens,
                            score=hyp.score + blank_lp - blank_penalty,
                            state=hyp.state,
                            trie_node=hyp.trie_node,
                            at_boundary=hyp.at_boundary,
                            dec_out=hyp.dec_out,
                            next_state=hyp.next_state,
                        )
                    )
                else:
                    tok_str = vocab[tok_id]
                    new_node, new_bnd, bonus_delta = trie.advance(
                        hyp.trie_node, hyp.at_boundary, tok_str
                    )
                    candidates.append(
                        _BeamHyp(
                            tokens=hyp.tokens + [tok_id],
                            score=hyp.score + float(lp[tok_id]) + bonus_delta,
                            state=next_st,
                            trie_node=new_node,
                            at_boundary=new_bnd,
                        )
                    )

        best_by_seq: dict[tuple[int, ...], _BeamHyp] = {}
        for hyp in candidates:
            key = tuple(hyp.tokens)
            prev = best_by_seq.get(key)
            if prev is None or hyp.score > prev.score:
                best_by_seq[key] = hyp
        beams = sorted(best_by_seq.values(), key=lambda h: h.score, reverse=True)[:beam_size]

    best_hyp = max(beams, key=lambda h: h.score + trie.finalize(h.trie_node))
    return "".join(vocab[i] for i in best_hyp.tokens).lstrip(" ").strip()


def _supports_rnnt_hotwords(model: Any) -> bool:
    asr = getattr(model, "asr", None)
    if asr is None:
        return False
    return all(
        hasattr(asr, attr)
        for attr in (
            "_preprocessor",
            "_encode",
            "_decoder",
            "_joiner",
            "_vocab",
            "_blank_idx",
            "_create_state",
        )
    )


@dataclass
class StreamConfig:
    update_ms: int = 500
    commit_pause_ms: int = 750
    vad_threshold: float = 0.40
    max_utterance_s: float = 15.0
    vocabulary: str = ""


class OnnxSttEngine:
    """Single-model inference engine shared by batch (/inference) and streaming (/stream)."""

    def __init__(
        self,
        model: Any,
        vad: Any,
        model_vad: Any,
        model_name: str,
        single_pass_max_s: float = 22.0,
        edge_pad_s: float = EDGE_PAD_S,
        decoder: Any = decode_audio_to_f32,
        vocabulary_file: Path | None = None,
        hotword_boost: float = DEFAULT_HOTWORD_BOOST,
        beam_size: int = DEFAULT_BEAM_SIZE,
        blank_penalty: float = DEFAULT_BLANK_PENALTY,
    ):
        self.model = model
        self.vad = vad
        self.model_vad = model_vad
        self.model_name = model_name
        self.single_pass_max_s = single_pass_max_s
        self.edge_pad_s = edge_pad_s
        self.decoder = decoder
        self.vocabulary_file = vocabulary_file
        self.hotword_boost = hotword_boost
        self.beam_size = beam_size
        self.blank_penalty = blank_penalty
        self.lock = threading.Lock()
        self._rnnt_hotwords_supported = _supports_rnnt_hotwords(model)
        self._vocab_dict: dict[int, str] | None = (
            getattr(getattr(model, "asr", None), "_vocab", None)
            if self._rnnt_hotwords_supported
            else None
        )
        self._file_vocab_sig: tuple[int, int] | None = None
        self._file_vocab_text: str = ""
        self._matcher_cache: dict[str, VocabularyMatcher] = {}
        self._matcher_lock = threading.Lock()

    def _read_server_vocabulary(self) -> str:
        if not self.vocabulary_file:
            return ""
        try:
            st = self.vocabulary_file.stat()
            sig = (st.st_mtime_ns, st.st_size)
            if sig != self._file_vocab_sig:
                self._file_vocab_text = self.vocabulary_file.read_text(
                    encoding="utf-8", errors="replace"
                )
                self._file_vocab_sig = sig
                LOG.info(
                    "Loaded STT vocabulary file %s (%d bytes)",
                    self.vocabulary_file,
                    st.st_size,
                )
            return self._file_vocab_text
        except OSError:
            return ""

    def resolve_matcher(self, request_vocabulary: str = "") -> VocabularyMatcher:
        with self._matcher_lock:
            base_text = self._read_server_vocabulary()
            extra = (request_vocabulary or "").strip()
            combined = f"{base_text}\n{extra}".strip() if extra else base_text.strip()
            cached = self._matcher_cache.get(combined)
            if cached is not None:
                return cached
            entries = parse_vocabulary(combined, default_boost=self.hotword_boost)
            matcher = VocabularyMatcher(entries, vocab=self._vocab_dict)
            if len(self._matcher_cache) >= 32:
                self._matcher_cache.clear()
            self._matcher_cache[combined] = matcher
            return matcher

    def server_vocabulary_count(self) -> int:
        return len(self.resolve_matcher("").entries)

    def _write_vocabulary_file_atomic(self, text: str) -> None:
        assert self.vocabulary_file is not None
        self.vocabulary_file.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{self.vocabulary_file.name}.",
            suffix=".tmp",
            dir=str(self.vocabulary_file.parent),
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, self.vocabulary_file)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
        try:
            st = self.vocabulary_file.stat()
            self._file_vocab_sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            self._file_vocab_sig = None
        self._file_vocab_text = text
        self._matcher_cache.clear()

    def get_vocabulary(self) -> dict[str, Any]:
        with self._matcher_lock:
            text = self._read_server_vocabulary()
            entries = len(parse_vocabulary(text, default_boost=self.hotword_boost))
            return {
                "text": text,
                "entries": entries,
                "writable": self.vocabulary_file is not None,
            }

    def replace_vocabulary(self, text: str) -> dict[str, Any]:
        if not isinstance(text, str):
            raise RequestError(400, "text must be a string")
        if len(text.encode("utf-8")) > MAX_VOCABULARY_BYTES:
            raise RequestError(400, f"Vocabulary exceeds {MAX_VOCABULARY_BYTES} bytes")
        if self.vocabulary_file is None:
            raise RequestError(501, "Server vocabulary file is not configured")
        with self._matcher_lock:
            self._write_vocabulary_file_atomic(text)
            entries = len(parse_vocabulary(text, default_boost=self.hotword_boost))
            return {"text": text, "entries": entries}

    def merge_vocabulary(self, incoming_text: str) -> dict[str, Any]:
        if not isinstance(incoming_text, str) or not incoming_text.strip():
            raise RequestError(400, "Vocabulary update must provide non-empty text or entries")
        if len(incoming_text.encode("utf-8")) > MAX_VOCABULARY_BYTES:
            raise RequestError(400, f"Vocabulary exceeds {MAX_VOCABULARY_BYTES} bytes")
        if not parse_vocabulary(incoming_text, default_boost=self.hotword_boost):
            raise RequestError(400, "Vocabulary update contains no valid entries")
        if self.vocabulary_file is None:
            raise RequestError(501, "Server vocabulary file is not configured")
        with self._matcher_lock:
            existing = self._read_server_vocabulary()
            merged, added, updated = merge_vocabulary_text(existing, incoming_text)
            if len(merged.encode("utf-8")) > MAX_VOCABULARY_BYTES:
                raise RequestError(400, f"Merged vocabulary exceeds {MAX_VOCABULARY_BYTES} bytes")
            self._write_vocabulary_file_atomic(merged)
            entries = len(parse_vocabulary(merged, default_boost=self.hotword_boost))
            return {
                "text": merged,
                "entries": entries,
                "added": added,
                "updated": updated,
            }

    def _recognize_clip(self, clip: np.ndarray, matcher: VocabularyMatcher) -> str:
        if self._rnnt_hotwords_supported and matcher.trie.has_phrases:
            text = decode_rnnt_with_hotwords(
                self.model.asr,
                clip,
                matcher.trie,
                beam_size=self.beam_size,
                blank_penalty=self.blank_penalty,
            )
        else:
            raw = self.model.recognize(clip, sample_rate=SAMPLE_RATE)
            text = join_segments([raw]) if not isinstance(raw, str) else raw.strip()
        return matcher.normalize(text)

    def transcribe_batch(
        self, samples: np.ndarray, vocabulary: str = ""
    ) -> dict[str, Any]:
        started = time.monotonic()
        dur = len(samples) / float(SAMPLE_RATE)
        if len(samples) == 0:
            return {
                "text": "",
                "dur_s": 0.0,
                "elapsed_s": 0.0,
                "peak": 0.0,
                "rms": 0.0,
                "used_fallback": False,
            }

        matcher = self.resolve_matcher(vocabulary)
        peak = float(np.max(np.abs(samples)))
        rms = float(np.sqrt(np.mean(samples * samples)))
        pad = np.zeros(int(self.edge_pad_s * SAMPLE_RATE), dtype=np.float32)
        padded = np.concatenate([pad, samples, pad])
        used_fallback = False

        with self.lock:
            if peak < 0.002:
                text = ""
            elif dur <= self.single_pass_max_s:
                speech_spans = list(
                    self.vad.segment(
                        padded,
                        sample_rate=SAMPLE_RATE,
                        threshold=0.35,
                        min_speech_duration_ms=100.0,
                    )
                )
                if speech_spans:
                    start_s = max(0.0, speech_spans[0][0] - self.edge_pad_s)
                    end_s = min(
                        len(padded) / float(SAMPLE_RATE),
                        speech_spans[-1][1] + self.edge_pad_s,
                    )
                    clip = padded[int(start_s * SAMPLE_RATE) : int(end_s * SAMPLE_RATE)]
                else:
                    # Non-silent signal where VAD missed speech (e.g. background/road noise):
                    # fall back to direct recognition instead of dropping the recording.
                    used_fallback = True
                    clip = padded
                text = self._recognize_clip(clip, matcher)
            else:
                if self._rnnt_hotwords_supported and matcher.trie.has_phrases:
                    speech_spans = list(
                        self.vad.segment(
                            padded,
                            sample_rate=SAMPLE_RATE,
                            threshold=0.40,
                            min_speech_duration_ms=180.0,
                            min_silence_duration_ms=700.0,
                            max_speech_duration_s=self.single_pass_max_s,
                            speech_pad_ms=250.0,
                        )
                    )
                    parts_vad: list[str] = []
                    for s0, s1 in speech_spans:
                        seg = padded[int(max(0.0, s0) * SAMPLE_RATE) : int(s1 * SAMPLE_RATE)]
                        if len(seg) >= int(0.15 * SAMPLE_RATE):
                            part = self._recognize_clip(seg, matcher)
                            if part:
                                parts_vad.append(part)
                    text = " ".join(parts_vad).strip()
                else:
                    segments = list(self.model_vad.recognize(padded, sample_rate=SAMPLE_RATE))
                    text = matcher.normalize(join_segments(segments))

                if not text:
                    # Long noisy recording where VAD missed speech: chunk into fixed 20s windows.
                    used_fallback = True
                    chunk_samples = int(20.0 * SAMPLE_RATE)
                    step_samples = int(19.0 * SAMPLE_RATE)
                    parts: list[str] = []
                    for offset in range(0, len(padded), step_samples):
                        chunk = padded[offset : offset + chunk_samples]
                        if len(chunk) < int(0.4 * SAMPLE_RATE):
                            break
                        part = self._recognize_clip(chunk, matcher)
                        if part:
                            parts.append(part)
                    text = " ".join(parts).strip()

        elapsed = time.monotonic() - started
        return {
            "text": text,
            "dur_s": dur,
            "elapsed_s": elapsed,
            "peak": peak,
            "rms": rms,
            "used_fallback": used_fallback,
        }

    def decode_window(
        self,
        samples: np.ndarray,
        cfg: StreamConfig,
        stopping: bool,
    ) -> dict[str, Any]:
        t0 = time.monotonic()
        dur_s = len(samples) / float(SAMPLE_RATE)
        peak = float(np.max(np.abs(samples))) if len(samples) else 0.0
        pad = np.zeros(int(STREAM_EDGE_PAD_S * SAMPLE_RATE), dtype=np.float32)
        padded = np.concatenate([pad, samples, pad])
        matcher = self.resolve_matcher(cfg.vocabulary)

        with self.lock:
            if peak < 0.002:
                return {
                    "has_speech": False,
                    "text": "",
                    "should_commit": stopping,
                    "trim_to_preroll": not stopping,
                    "infer_ms": (time.monotonic() - t0) * 1000.0,
                }

            spans = list(
                self.vad.segment(
                    padded,
                    sample_rate=SAMPLE_RATE,
                    threshold=cfg.vad_threshold,
                    min_speech_duration_ms=120.0,
                )
            )
            if not spans:
                if stopping and peak >= 0.004:
                    text = self._recognize_clip(padded, matcher)
                    return {
                        "has_speech": bool(text),
                        "text": text,
                        "should_commit": True,
                        "trim_to_preroll": False,
                        "infer_ms": (time.monotonic() - t0) * 1000.0,
                    }
                return {
                    "has_speech": False,
                    "text": "",
                    "should_commit": stopping,
                    "trim_to_preroll": not stopping,
                    "infer_ms": (time.monotonic() - t0) * 1000.0,
                }

            first_start_s = max(0.0, spans[0][0] - STREAM_EDGE_PAD_S)
            last_end_s = max(0.0, spans[-1][1] - STREAM_EDGE_PAD_S)
            trailing_silence_ms = max(0.0, (dur_s - last_end_s) * 1000.0)

            clip_start_s = max(0.0, spans[0][0] - STREAM_EDGE_PAD_S)
            clip_end_s = min(len(padded) / float(SAMPLE_RATE), spans[-1][1] + STREAM_EDGE_PAD_S)
            clip = padded[int(clip_start_s * SAMPLE_RATE) : int(clip_end_s * SAMPLE_RATE)]

            text = self._recognize_clip(clip, matcher)
            should_commit = (
                stopping
                or trailing_silence_ms >= cfg.commit_pause_ms
                or dur_s >= cfg.max_utterance_s
            )
            return {
                "has_speech": True,
                "text": text,
                "should_commit": should_commit,
                "forced_cut": (not stopping)
                and dur_s >= cfg.max_utterance_s
                and trailing_silence_ms < cfg.commit_pause_ms,
                "leading_trim_s": max(0.0, first_start_s - PRE_ROLL_S),
                "trim_to_preroll": False,
                "infer_ms": (time.monotonic() - t0) * 1000.0,
            }


async def read_multipart_inference(request: web.Request) -> tuple[bytes, str, str, str]:
    content_type = request.headers.get("Content-Type", "")
    if not content_type.lower().startswith("multipart/form-data"):
        raise RequestError(415, "Expected multipart form data")
    content_length = request.content_length
    if content_length is not None and content_length > MAX_REQUEST_BYTES:
        raise RequestError(413, "Audio recording is too large")

    try:
        reader = await request.multipart()
    except Exception as error:
        raise RequestError(400, "Invalid multipart body") from error

    audio: bytes | None = None
    suffix = ".webm"
    language = "auto"
    vocabulary = ""

    while True:
        part = await reader.next()
        if part is None:
            break
        if part.name == "file":
            chunks: list[bytes] = []
            size = 0
            while True:
                chunk = await part.read_chunk(64 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_AUDIO_BYTES:
                    raise RequestError(413, "Audio recording is too large")
                chunks.append(chunk)
            audio = b"".join(chunks)
            suffix = safe_suffix(part.filename)
        elif part.name == "language":
            raw_lang = await part.read(decode=True)
            parsed = raw_lang.decode("utf-8", errors="replace").strip().lower()
            language = parsed or "auto"
        elif part.name == "vocabulary":
            raw_vocab = await part.read(decode=True)
            if len(raw_vocab) > MAX_VOCABULARY_BYTES:
                raise RequestError(400, "Vocabulary is too large")
            vocabulary = raw_vocab.decode("utf-8", errors="replace")
        else:
            await part.release()

    if not audio:
        raise RequestError(400, "Audio file is required")
    if language not in ("auto", "ru", "en"):
        raise RequestError(400, "language must be auto, ru, or en")
    return audio, suffix, language, vocabulary


async def handle_health(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    return web.json_response(
        {
            "status": "ok",
            "model": engine.model_name,
            "streaming": True,
            "vocabulary_entries": engine.server_vocabulary_count(),
        }
    )


async def handle_get_vocabulary(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    payload = await asyncio.to_thread(engine.get_vocabulary)
    return web.json_response(payload)


async def handle_put_vocabulary(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON body"}, status=400)
    if not isinstance(body, dict) or not isinstance(body.get("text"), str):
        return web.json_response({"error": "Expected JSON object with string field 'text'"}, status=400)
    try:
        payload = await asyncio.to_thread(engine.replace_vocabulary, body["text"])
    except RequestError as error:
        return web.json_response({"error": error.message}, status=error.status)
    except OSError:
        LOG.exception("Failed to write vocabulary file")
        return web.json_response({"error": "Failed to write vocabulary file"}, status=500)
    return web.json_response(payload)


async def handle_post_vocabulary(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON body"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "Expected JSON object"}, status=400)
    has_text = "text" in body and body["text"] is not None
    has_entries = "entries" in body and body["entries"] is not None
    if not has_text and not has_entries:
        return web.json_response(
            {"error": "Vocabulary update must provide 'text' or 'entries'"}, status=400
        )
    parts: list[str] = []
    if has_text:
        if not isinstance(body["text"], str):
            return web.json_response({"error": "'text' must be a string"}, status=400)
        parts.append(body["text"])
    if has_entries:
        entries = body["entries"]
        if not isinstance(entries, list) or not all(isinstance(item, str) for item in entries):
            return web.json_response({"error": "'entries' must be an array of strings"}, status=400)
        parts.extend(entries)
    incoming_text = "\n".join(parts)
    try:
        payload = await asyncio.to_thread(engine.merge_vocabulary, incoming_text)
    except RequestError as error:
        return web.json_response({"error": error.message}, status=error.status)
    except OSError:
        LOG.exception("Failed to write vocabulary file")
        return web.json_response({"error": "Failed to write vocabulary file"}, status=500)
    return web.json_response(payload)


async def handle_inference(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    try:
        audio, suffix, _language, vocabulary = await read_multipart_inference(request)
    except RequestError as error:
        return web.json_response({"error": error.message}, status=error.status)

    try:
        samples = await asyncio.to_thread(engine.decoder, audio, suffix)
        result = await asyncio.to_thread(engine.transcribe_batch, samples, vocabulary)
    except Exception:
        LOG.exception("Transcription failed")
        return web.json_response({"error": "Transcription failed"}, status=500)

    dur = result["dur_s"]
    elapsed = result["elapsed_s"]
    text = result["text"]
    LOG.info(
        "Transcribed %.2fs audio in %.2fs (RTF %.2fx, chars=%d, peak=%.4f, rms=%.4f, fallback=%s)",
        dur,
        elapsed,
        (elapsed / dur) if dur > 0 else 0.0,
        len(text),
        result["peak"],
        result["rms"],
        result["used_fallback"],
    )
    if not text:
        return web.json_response({"error": "No speech detected"}, status=422)
    return web.json_response({"text": text})


async def handle_stream(request: web.Request) -> web.WebSocketResponse:
    engine = request.app[ENGINE_KEY]
    ws = web.WebSocketResponse(max_msg_size=4 * 1024 * 1024)
    await ws.prepare(request)
    await ws.send_json({"type": "ready", "model": engine.model_name})

    cfg = StreamConfig()
    pending = np.zeros(0, dtype=np.float32)
    committed_parts: list[str] = []
    dirty = False
    stopping = False
    stop_event = asyncio.Event()
    buf_lock = asyncio.Lock()

    async def decode_loop() -> None:
        nonlocal pending, dirty
        while True:
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=cfg.update_ms / 1000.0)
            except asyncio.TimeoutError:
                pass

            async with buf_lock:
                is_stopping = stopping
                has_new = dirty
                snap = pending.copy() if (has_new or is_stopping) else None
                dirty = False

            if snap is None:
                if is_stopping:
                    break
                continue

            dur_s = len(snap) / float(SAMPLE_RATE)
            if not is_stopping and dur_s < 0.35:
                continue

            try:
                res = await asyncio.to_thread(engine.decode_window, snap, cfg, is_stopping)
            except Exception:
                LOG.exception("Realtime decode failed")
                if not ws.closed:
                    await ws.send_json(
                        {"type": "error", "message": "Server speech recognition failed"}
                    )
                if is_stopping:
                    break
                continue

            consumed_len = len(snap)
            async with buf_lock:
                tail = pending[consumed_len:]
                if res["should_commit"]:
                    if res["text"]:
                        committed_parts.append(res["text"])
                    if res.get("forced_cut"):
                        keep = snap[-int(0.25 * SAMPLE_RATE) :]
                        pending = np.concatenate([keep, tail])
                    else:
                        pending = tail
                    interim = ""
                elif res["trim_to_preroll"]:
                    pre_samples = int(PRE_ROLL_S * SAMPLE_RATE)
                    kept = snap[-pre_samples:] if len(snap) > pre_samples else snap
                    pending = np.concatenate([kept, tail])
                    interim = ""
                else:
                    trim_samples = int(res.get("leading_trim_s", 0.0) * SAMPLE_RATE)
                    if 0 < trim_samples < len(snap):
                        pending = np.concatenate([snap[trim_samples:], tail])
                    interim = res["text"]
                buf_s = len(pending) / float(SAMPLE_RATE)

            committed_str = " ".join(committed_parts).strip()
            msg_type = "done" if is_stopping else ("final" if res["should_commit"] else "interim")
            if not ws.closed:
                await ws.send_json(
                    {
                        "type": msg_type,
                        "committed": committed_str,
                        "interim": interim,
                        "infer_ms": round(res["infer_ms"], 1),
                        "buffer_s": round(buf_s, 2),
                    }
                )
            if is_stopping:
                break

    worker = asyncio.create_task(decode_loop())
    try:
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                even_len = len(msg.data) - (len(msg.data) % 2)
                if even_len <= 0:
                    continue
                chunk = (
                    np.frombuffer(msg.data[:even_len], dtype="<i2").astype(np.float32) / 32768.0
                )
                if len(chunk):
                    async with buf_lock:
                        pending = np.concatenate([pending, chunk])
                        max_samples = 30 * SAMPLE_RATE
                        if len(pending) > max_samples:
                            pending = pending[-max_samples:]
                        dirty = True
            elif msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, dict):
                    continue
                kind = data.get("type")
                if kind == "config":
                    try:
                        if "update_ms" in data:
                            cfg.update_ms = max(250, min(2000, int(data["update_ms"])))
                        if "commit_pause_ms" in data:
                            cfg.commit_pause_ms = max(
                                300, min(3000, int(data["commit_pause_ms"]))
                            )
                        if "vad_threshold" in data:
                            cfg.vad_threshold = max(
                                0.15, min(0.85, float(data["vad_threshold"]))
                            )
                        if "max_utterance_s" in data:
                            cfg.max_utterance_s = max(
                                6.0, min(22.0, float(data["max_utterance_s"]))
                            )
                        if isinstance(data.get("vocabulary"), str):
                            raw_v = data["vocabulary"]
                            if len(raw_v.encode("utf-8")) <= MAX_VOCABULARY_BYTES:
                                cfg.vocabulary = raw_v
                    except (TypeError, ValueError):
                        pass
                elif kind == "reset":
                    async with buf_lock:
                        pending = np.zeros(0, dtype=np.float32)
                        committed_parts.clear()
                        dirty = False
                elif kind == "stop":
                    async with buf_lock:
                        stopping = True
                    stop_event.set()
                    break
            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break
    finally:
        async with buf_lock:
            stopping = True
        stop_event.set()
        try:
            await asyncio.wait_for(worker, timeout=6.0)
        except Exception:
            worker.cancel()

    return ws


ENGINE_KEY: web.AppKey[OnnxSttEngine] = web.AppKey("engine", OnnxSttEngine)


def create_app(engine: OnnxSttEngine) -> web.Application:
    app = web.Application(client_max_size=MAX_REQUEST_BYTES)
    app[ENGINE_KEY] = engine
    app.router.add_get("/", handle_health)
    app.router.add_get("/health", handle_health)
    app.router.add_get("/vocabulary", handle_get_vocabulary)
    app.router.add_put("/vocabulary", handle_put_vocabulary)
    app.router.add_post("/vocabulary", handle_post_vocabulary)
    app.router.add_post("/inference", handle_inference)
    app.router.add_get("/stream", handle_stream)
    return app


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-name", default="gigaam-multilingual-v2-e2e-rnnt")
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--vad-dir", type=Path, required=True)
    parser.add_argument("--quantization", default="int8")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8178)
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--vad-threshold", type=float, default=0.40)
    parser.add_argument("--vad-min-speech-ms", type=float, default=180.0)
    parser.add_argument("--vad-min-silence-ms", type=float, default=700.0)
    parser.add_argument("--vad-max-speech-s", type=float, default=22.0)
    parser.add_argument("--vad-pad-ms", type=float, default=250.0)
    parser.add_argument("--vocabulary-file", type=Path, default=None)
    parser.add_argument("--hotword-boost", type=float, default=DEFAULT_HOTWORD_BOOST)
    parser.add_argument("--beam-size", type=int, default=DEFAULT_BEAM_SIZE)
    parser.add_argument("--blank-penalty", type=float, default=DEFAULT_BLANK_PENALTY)
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    import onnx_asr
    import onnxruntime as ort

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    sess_opts = ort.SessionOptions()
    if args.threads > 0:
        sess_opts.intra_op_num_threads = args.threads
        sess_opts.inter_op_num_threads = 1

    LOG.info(
        "Loading onnx-asr model %s from %s (threads=%d)",
        args.model_name,
        args.model_dir,
        args.threads,
    )
    t0 = time.monotonic()
    model = onnx_asr.load_model(
        args.model_name,
        path=args.model_dir,
        quantization=args.quantization,
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )
    vad = onnx_asr.load_vad(
        "silero",
        path=args.vad_dir,
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )
    model_vad = model.with_vad(
        vad,
        threshold=args.vad_threshold,
        min_speech_duration_ms=args.vad_min_speech_ms,
        min_silence_duration_ms=args.vad_min_silence_ms,
        max_speech_duration_s=args.vad_max_speech_s,
        speech_pad_ms=args.vad_pad_ms,
    )
    # Warm up ONNX Runtime memory arenas so the first user request is fast.
    try:
        model.recognize(np.zeros(SAMPLE_RATE, dtype=np.float32), sample_rate=SAMPLE_RATE)
    except Exception:
        LOG.warning("Warmup pass skipped", exc_info=True)
    LOG.info("Model ready in %.2fs", time.monotonic() - t0)

    engine = OnnxSttEngine(
        model=model,
        vad=vad,
        model_vad=model_vad,
        model_name=args.model_name,
        single_pass_max_s=args.vad_max_speech_s,
        vocabulary_file=args.vocabulary_file,
        hotword_boost=args.hotword_boost,
        beam_size=args.beam_size,
        blank_penalty=args.blank_penalty,
    )
    LOG.info("Server vocabulary entries loaded: %d", engine.server_vocabulary_count())
    app = create_app(engine)
    LOG.info(
        "Local ONNX STT listening at http://%s:%d (/inference + /stream)",
        args.host,
        args.port,
    )
    web.run_app(app, host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
