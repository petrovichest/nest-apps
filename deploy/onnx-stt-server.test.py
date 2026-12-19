#!/usr/bin/env python3
"""Unit and integration tests for the unified deploy/onnx-stt-server.py HTTP + WebSocket server."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest

import aiohttp
from aiohttp.test_utils import AioHTTPTestCase
import numpy as np


MODULE_PATH = Path(__file__).resolve().parent / "onnx-stt-server.py"
SPEC = importlib.util.spec_from_file_location("onnx_stt_server", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
onnx_stt = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = onnx_stt
SPEC.loader.exec_module(onnx_stt)


class FakeModel:
    def __init__(self, text: str = "привет мир"):
        self.text = text
        self.calls: list[int] = []

    def recognize(self, samples: np.ndarray, sample_rate: int = 16000) -> str:
        self.calls.append(len(samples))
        return self.text


class FakeVad:
    def __init__(self, spans: list[tuple[float, float]]):
        self.spans = spans

    def segment(
        self,
        samples: np.ndarray,
        sample_rate: int = 16000,
        threshold: float = 0.4,
        min_speech_duration_ms: float = 100.0,
    ):
        return list(self.spans)


class FakeModelVad:
    def __init__(self, segments: list[str]):
        self.segments = segments

    def recognize(self, samples: np.ndarray, sample_rate: int = 16000):
        return list(self.segments)


class VocabularyUnitTest(unittest.TestCase):
    def test_parse_vocabulary_comments_aliases_weights_and_duplicate_merge(self):
        raw = """
        # Comment line
        CodexNest
        ClaudeNest = клод нест, клауд нест
        GeminiNest = джемини нест, гемини нест : 2.5
        OpenNest : 3.2
        ClampedHigh : 9.5
        codexnest = кодекс нест, Кодекс Нест, кодекснест : 2.1
        """
        entries = onnx_stt.parse_vocabulary(raw)
        self.assertEqual(
            [e.canonical for e in entries],
            ["codexnest", "ClaudeNest", "GeminiNest", "OpenNest", "ClampedHigh"],
        )

        merged = entries[0]
        self.assertEqual(merged.aliases, ("кодекс нест", "кодекснест"))
        self.assertAlmostEqual(merged.boost, 2.1)

        claude = entries[1]
        self.assertEqual(claude.aliases, ("клод нест", "клауд нест"))
        self.assertAlmostEqual(claude.boost, onnx_stt.DEFAULT_HOTWORD_BOOST)

        gemini = entries[2]
        self.assertEqual(gemini.aliases, ("джемини нест", "гемини нест"))
        self.assertAlmostEqual(gemini.boost, 2.5)

        opennest = entries[3]
        self.assertEqual(opennest.aliases, ())
        self.assertAlmostEqual(opennest.boost, 3.2)

        clamped = entries[4]
        self.assertAlmostEqual(clamped.boost, 5.0)

    def test_hotword_trie_partial_bonus_rollback_and_multiword_phrases(self):
        vocab = {0: "<blk>", 1: "git", 2: " ", 3: "pu", 4: "sh", 5: "hub", 6: "x"}
        trie = onnx_stt.MultiWordHotwordTrie([("git push", 2.0), ("codex", 1.5)], vocab=vocab)
        self.assertTrue(trie.has_phrases)

        # Partial match awards positive potential
        self.assertEqual(trie.candidate_continuation_ids(trie.root), [])
        node, bnd, d1 = trie.advance(trie.root, True, "cod")
        self.assertIsNot(node, trie.root)
        self.assertFalse(bnd)
        self.assertGreater(d1, 0.0)

        # Mismatch rolls back the entire partial potential cleanly
        node_after, bnd_after, d2 = trie.advance(node, bnd, "z")
        self.assertIs(node_after, trie.root)
        self.assertFalse(bnd_after)
        self.assertAlmostEqual(d1 + d2, 0.0, places=6)

        # Mid-word start (at_boundary=False) does not enter the trie
        mid_node, mid_bnd, d_mid = trie.advance(trie.root, False, "codex")
        self.assertIs(mid_node, trie.root)
        self.assertFalse(mid_bnd)
        self.assertAlmostEqual(d_mid, 0.0, places=6)

        # Multi-word phrase advances across space and receives full score on finalize
        n1, b1, s1 = trie.advance(trie.root, True, "git")
        self.assertIn(2, trie.candidate_continuation_ids(n1))
        n2, b2, s2 = trie.advance(n1, b1, " ")
        self.assertIsNot(n2, trie.root)
        self.assertTrue(b2)
        n3, b3, s3 = trie.advance(n2, b2, "pu")
        n4, b4, s4 = trie.advance(n3, b3, "sh")
        total = s1 + s2 + s3 + s4 + trie.finalize(n4)
        self.assertAlmostEqual(total, 2.0, places=6)

        # Complete phrase followed by boundary punctuation commits full score immediately
        n_end, b_end, s_end = trie.advance(n4, b4, ".")
        self.assertIs(n_end, trie.root)
        self.assertTrue(b_end)
        self.assertAlmostEqual(s1 + s2 + s3 + s4 + s_end, 2.0, places=6)

        # Incomplete phrase finalized at utterance end rolls back potential to 0
        self.assertAlmostEqual(s1 + trie.finalize(n1), 0.0, places=6)

    def test_term_normalizer_boundaries_case_and_cyrillic_to_latin(self):
        entries = onnx_stt.parse_vocabulary(
            """
            CodexNest = кодекс нест, кодекснест
            GitHub = гит хаб, гитхаб
            git = гит
            API = апи
            """
        )
        normalizer = onnx_stt.TermNormalizer(entries)

        self.assertEqual(
            normalizer.normalize("Открой кодекс нест и запушь в гит хаб через апи."),
            "Открой CodexNest и запушь в GitHub через API.",
        )
        self.assertEqual(
            normalizer.normalize("проверь CODEXNEST и github и (кодекснест)!"),
            "проверь CodexNest и GitHub и (CodexNest)!",
        )
        # Must not replace substrings inside longer words
        self.assertEqual(
            normalizer.normalize("агитация капитал цифровой digital гитхаб"),
            "агитация капитал цифровой digital GitHub",
        )

    def test_merge_vocabulary_text_preserves_comments_merges_aliases_and_appends_new(self):
        existing = (
            "# Project terms\n"
            "CodexNest = кодекс нест\n"
            "# Runtime\n"
            "Fastify = фастифай : 2.0\n"
        )
        incoming = (
            "# ignored comment\n"
            "codexnest = Кодекс Нест, кодекснест\n"
            "Fastify = фасти фай\n"
            "OpenNest = опен нест : 2.2\n"
            "opennest = опеннест\n"
        )
        merged, added, updated = onnx_stt.merge_vocabulary_text(existing, incoming)
        self.assertEqual(added, 1)
        self.assertEqual(updated, 2)
        self.assertEqual(
            merged,
            (
                "# Project terms\n"
                "CodexNest = кодекс нест, кодекснест\n"
                "# Runtime\n"
                "Fastify = фастифай, фасти фай : 2.0\n"
                "OpenNest = опен нест, опеннест : 2.2\n"
            ),
        )

        # Idempotent on repeated merge
        merged_again, added2, updated2 = onnx_stt.merge_vocabulary_text(merged, incoming)
        self.assertEqual((merged_again, added2, updated2), (merged, 0, 0))

        # Explicit boost update on existing entry
        merged_boost, added3, updated3 = onnx_stt.merge_vocabulary_text(
            "CodexNest = кодекс нест : 1.8", "CodexNest : 2.5"
        )
        self.assertEqual((merged_boost, added3, updated3), ("CodexNest = кодекс нест : 2.5", 0, 1))


class OnnxSttServerTest(AioHTTPTestCase):
    async def get_application(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.vocab_file = Path(self.tmpdir.name) / "vocabulary.txt"
        self.vocab_file.write_text(
            "# Default server vocabulary\nCodexNest = кодекс нест\n",
            encoding="utf-8",
        )
        self.model = FakeModel("тестовая фраза")
        self.vad = FakeVad([(0.4, 1.0)])
        self.model_vad = FakeModelVad(["длинная запись"])
        self.decoded_samples = np.full(onnx_stt.SAMPLE_RATE, 0.2, dtype=np.float32)

        def fake_decoder(_audio: bytes, _suffix: str) -> np.ndarray:
            return self.decoded_samples

        self.engine = onnx_stt.OnnxSttEngine(
            model=self.model,
            vad=self.vad,
            model_vad=self.model_vad,
            model_name="gigaam-test",
            decoder=fake_decoder,
            vocabulary_file=self.vocab_file,
        )
        return onnx_stt.create_app(self.engine)

    async def tearDownAsync(self):
        await super().tearDownAsync()
        self.tmpdir.cleanup()

    async def test_health_endpoints_report_streaming_and_vocabulary_reload(self):
        for path in ("/", "/health"):
            resp = await self.client.get(path)
            self.assertEqual(resp.status, 200)
            payload = await resp.json()
            self.assertEqual(
                payload,
                {
                    "status": "ok",
                    "model": "gigaam-test",
                    "streaming": True,
                    "vocabulary_entries": 1,
                },
            )

        # Update --vocabulary-file and bump mtime so auto-reload picks up new entries
        self.vocab_file.write_text(
            "CodexNest = кодекс нест\nClaudeNest = клод нест\nOpenNest = опен нест\n",
            encoding="utf-8",
        )
        st = self.vocab_file.stat()
        os.utime(self.vocab_file, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))

        resp = await self.client.get("/health")
        self.assertEqual(resp.status, 200)
        payload = await resp.json()
        self.assertEqual(payload["vocabulary_entries"], 3)

    async def test_inference_batch_noisy_fallback_and_vocabulary(self):
        form = aiohttp.FormData()
        form.add_field("file", b"fake-webm-bytes", filename="recording.webm")
        form.add_field("language", "ru")
        resp = await self.client.post("/inference", data=form)
        self.assertEqual(resp.status, 200)
        self.assertEqual(await resp.json(), {"text": "тестовая фраза"})

        # Server vocabulary file + per-request vocabulary normalize batch output
        self.model.text = "запусти кодекс нест и фастифай"
        form_vocab = aiohttp.FormData()
        form_vocab.add_field("file", b"fake-webm-bytes", filename="recording.webm")
        form_vocab.add_field("language", "ru")
        form_vocab.add_field("vocabulary", "Fastify = фастифай")
        resp_vocab = await self.client.post("/inference", data=form_vocab)
        self.assertEqual(resp_vocab.status, 200)
        self.assertEqual(await resp_vocab.json(), {"text": "запусти CodexNest и Fastify"})

        # Oversized vocabulary returns 400
        form_oversize = aiohttp.FormData()
        form_oversize.add_field("file", b"fake-webm-bytes", filename="recording.webm")
        form_oversize.add_field("language", "ru")
        form_oversize.add_field("vocabulary", "a" * (onnx_stt.MAX_VOCABULARY_BYTES + 1))
        resp_oversize = await self.client.post("/inference", data=form_oversize)
        self.assertEqual(resp_oversize.status, 400)

        # Non-silent signal with empty VAD spans falls back to direct recognition (no false 422)
        self.model.text = "тестовая фраза"
        self.vad.spans = []
        form2 = aiohttp.FormData()
        form2.add_field("file", b"noisy-webm-bytes", filename="recording.webm")
        form2.add_field("language", "auto")
        resp2 = await self.client.post("/inference", data=form2)
        self.assertEqual(resp2.status, 200)
        self.assertEqual(await resp2.json(), {"text": "тестовая фраза"})

        # Complete silence returns 422
        self.decoded_samples = np.zeros(onnx_stt.SAMPLE_RATE, dtype=np.float32)
        form3 = aiohttp.FormData()
        form3.add_field("file", b"silent-bytes", filename="recording.webm")
        form3.add_field("language", "ru")
        resp3 = await self.client.post("/inference", data=form3)
        self.assertEqual(resp3.status, 422)

    async def test_stream_websocket_lifecycle_with_vocabulary_and_file(self):
        self.model.text = "открой кодекс нест и вайт"
        async with self.client.ws_connect("/stream") as ws:
            ready = await ws.receive_json()
            self.assertEqual(ready, {"type": "ready", "model": "gigaam-test"})

            # Server-injected vocabulary config followed by client config without vocabulary
            await ws.send_json({"type": "config", "vocabulary": "Vite = вайт"})
            await ws.send_json({"type": "config", "update_ms": 250, "commit_pause_ms": 600})
            pcm = (np.full(int(0.5 * onnx_stt.SAMPLE_RATE), 8000, dtype="<i2")).tobytes()
            await ws.send_bytes(pcm)
            await ws.send_json({"type": "stop"})

            frames = []
            while True:
                msg = await ws.receive_json()
                frames.append(msg)
                if msg["type"] == "done":
                    break

            done = frames[-1]
            self.assertEqual(done["type"], "done")
            self.assertEqual(done["committed"], "открой CodexNest и Vite")
            self.assertEqual(done["interim"], "")

    async def test_vocabulary_http_endpoints_get_put_post_and_readonly(self):
        # GET /vocabulary reflects initial --vocabulary-file
        resp = await self.client.get("/vocabulary")
        self.assertEqual(resp.status, 200)
        self.assertEqual(
            await resp.json(),
            {
                "text": "# Default server vocabulary\nCodexNest = кодекс нест\n",
                "entries": 1,
                "writable": True,
            },
        )

        # POST /vocabulary merges entries and preserves comments
        post_resp = await self.client.post(
            "/vocabulary",
            json={"entries": ["codexnest = кодекснест", "Fastify = фастифай : 2.0"]},
        )
        self.assertEqual(post_resp.status, 200)
        post_data = await post_resp.json()
        self.assertEqual(
            post_data,
            {
                "text": "# Default server vocabulary\nCodexNest = кодекс нест, кодекснест\nFastify = фастифай : 2.0\n",
                "entries": 2,
                "added": 1,
                "updated": 1,
            },
        )
        self.assertEqual(self.vocab_file.read_text(encoding="utf-8"), post_data["text"])

        # POST /vocabulary with duplicate entries is idempotent
        dup_resp = await self.client.post("/vocabulary", json={"text": "Fastify = фастифай"})
        self.assertEqual(dup_resp.status, 200)
        self.assertEqual((await dup_resp.json())["added"], 0)
        self.assertEqual((await dup_resp.json())["updated"], 0)

        # Newly merged term immediately applies to /inference
        self.model.text = "запусти фастифай"
        form = aiohttp.FormData()
        form.add_field("file", b"fake-webm", filename="recording.webm")
        form.add_field("language", "ru")
        inf_resp = await self.client.post("/inference", data=form)
        self.assertEqual(inf_resp.status, 200)
        self.assertEqual(await inf_resp.json(), {"text": "запусти Fastify"})

        # PUT /vocabulary replaces file atomically and resets cache
        put_resp = await self.client.put("/vocabulary", json={"text": "OpenNest = опен нест\n"})
        self.assertEqual(put_resp.status, 200)
        self.assertEqual(
            await put_resp.json(),
            {"text": "OpenNest = опен нест\n", "entries": 1},
        )
        health = await (await self.client.get("/health")).json()
        self.assertEqual(health["vocabulary_entries"], 1)

        # Validation errors: oversized PUT/POST and empty POST -> 400
        oversized = "a" * (onnx_stt.MAX_VOCABULARY_BYTES + 1)
        self.assertEqual((await self.client.put("/vocabulary", json={"text": oversized})).status, 400)
        self.assertEqual((await self.client.post("/vocabulary", json={"text": oversized})).status, 400)
        self.assertEqual((await self.client.post("/vocabulary", json={"entries": []})).status, 400)
        self.assertEqual((await self.client.post("/vocabulary", json={"text": "   "})).status, 400)
        self.assertEqual(
            (await self.client.post("/vocabulary", json={"entries": [123]})).status, 400
        )

        # Without --vocabulary-file: GET returns writable=False, PUT/POST return 501
        self.engine.vocabulary_file = None
        ro_get = await self.client.get("/vocabulary")
        self.assertEqual(ro_get.status, 200)
        self.assertEqual(await ro_get.json(), {"text": "", "entries": 0, "writable": False})
        self.assertEqual(
            (await self.client.put("/vocabulary", json={"text": "CodexNest"})).status, 501
        )
        self.assertEqual(
            (await self.client.post("/vocabulary", json={"entries": ["CodexNest"]})).status, 501
        )


if __name__ == "__main__":
    unittest.main()
