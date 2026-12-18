#!/usr/bin/env python3
"""Expose a local onnx-asr + Silero VAD model over HTTP (/inference) and WebSocket (/stream)."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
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
SAMPLE_RATE = 16000
EDGE_PAD_S = 0.35
STREAM_EDGE_PAD_S = 0.30
PRE_ROLL_S = 0.40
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


@dataclass
class StreamConfig:
    update_ms: int = 500
    commit_pause_ms: int = 750
    vad_threshold: float = 0.40
    max_utterance_s: float = 15.0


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
    ):
        self.model = model
        self.vad = vad
        self.model_vad = model_vad
        self.model_name = model_name
        self.single_pass_max_s = single_pass_max_s
        self.edge_pad_s = edge_pad_s
        self.decoder = decoder
        self.lock = threading.Lock()

    def transcribe_batch(self, samples: np.ndarray) -> dict[str, Any]:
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
                raw = self.model.recognize(clip, sample_rate=SAMPLE_RATE)
                text = join_segments([raw]) if not isinstance(raw, str) else raw.strip()
            else:
                segments = list(self.model_vad.recognize(padded, sample_rate=SAMPLE_RATE))
                text = join_segments(segments)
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
                        raw = self.model.recognize(chunk, sample_rate=SAMPLE_RATE)
                        part = join_segments([raw]) if not isinstance(raw, str) else raw.strip()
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
                    raw = self.model.recognize(padded, sample_rate=SAMPLE_RATE)
                    text = join_segments([raw]) if not isinstance(raw, str) else raw.strip()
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

            raw = self.model.recognize(clip, sample_rate=SAMPLE_RATE)
            text = join_segments([raw]) if not isinstance(raw, str) else raw.strip()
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


async def read_multipart_inference(request: web.Request) -> tuple[bytes, str, str]:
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
        else:
            await part.release()

    if not audio:
        raise RequestError(400, "Audio file is required")
    if language not in ("auto", "ru", "en"):
        raise RequestError(400, "language must be auto, ru, or en")
    return audio, suffix, language


async def handle_health(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    return web.json_response(
        {"status": "ok", "model": engine.model_name, "streaming": True}
    )


async def handle_inference(request: web.Request) -> web.Response:
    engine = request.app[ENGINE_KEY]
    try:
        audio, suffix, _language = await read_multipart_inference(request)
    except RequestError as error:
        return web.json_response({"error": error.message}, status=error.status)

    try:
        samples = await asyncio.to_thread(engine.decoder, audio, suffix)
        result = await asyncio.to_thread(engine.transcribe_batch, samples)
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
    )
    app = create_app(engine)
    LOG.info(
        "Local ONNX STT listening at http://%s:%d (/inference + /stream)",
        args.host,
        args.port,
    )
    web.run_app(app, host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
