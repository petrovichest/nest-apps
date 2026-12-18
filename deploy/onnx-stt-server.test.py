#!/usr/bin/env python3
"""Unit tests for the unified deploy/onnx-stt-server.py HTTP + WebSocket server."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import sys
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


class OnnxSttServerTest(AioHTTPTestCase):
    async def get_application(self):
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
        )
        return onnx_stt.create_app(self.engine)

    async def test_health_endpoints_report_streaming_support(self):
        for path in ("/", "/health"):
            resp = await self.client.get(path)
            self.assertEqual(resp.status, 200)
            payload = await resp.json()
            self.assertEqual(
                payload,
                {"status": "ok", "model": "gigaam-test", "streaming": True},
            )

    async def test_inference_batch_and_noisy_fallback(self):
        form = aiohttp.FormData()
        form.add_field("file", b"fake-webm-bytes", filename="recording.webm")
        form.add_field("language", "ru")
        resp = await self.client.post("/inference", data=form)
        self.assertEqual(resp.status, 200)
        self.assertEqual(await resp.json(), {"text": "тестовая фраза"})

        # Non-silent signal with empty VAD spans falls back to direct recognition (no false 422)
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

    async def test_stream_websocket_lifecycle(self):
        async with self.client.ws_connect("/stream") as ws:
            ready = await ws.receive_json()
            self.assertEqual(ready, {"type": "ready", "model": "gigaam-test"})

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
            self.assertEqual(done["committed"], "тестовая фраза")
            self.assertEqual(done["interim"], "")


if __name__ == "__main__":
    unittest.main()
