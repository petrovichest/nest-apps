import { afterEach, describe, expect, it, vi } from "vitest";

import type { TranscriptionConfigResponse } from "@codexnest/protocol";

import {
  applyRealtimeTranscript,
  isRealtimeSpeechEnabled,
  microphoneUnavailableReason,
} from "./speech-input";
import {
  combineRealtimeTranscript,
  Pcm16Downsampler,
  REALTIME_PCM_CHUNK_SAMPLES,
  RealtimeSpeechError,
  startRealtimeSpeechSession,
} from "./realtime-speech";

const t = (text: string) => text;

const baseConfig: TranscriptionConfigResponse = {
  providers: ["local", "openai"],
  provider: "local",
  localUrl: "http://127.0.0.1:8178/inference",
  inputMode: "realtime",
  vocabulary: "",
  openAiApiKeyConfigured: true,
  openAiModel: "gpt-4o-transcribe",
  language: "ru",
  refineLocal: false,
  refinementModel: "gpt-5.6-luna",
  maxRecordingSeconds: 300,
  maxUploadBytes: 24 * 1024 * 1024,
  timingEstimate: {
    sampleCount: 0,
    estimatedFixedProcessingMs: null,
    estimatedProcessingMsPerAudioSecond: null,
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
});

describe("speech-input realtime helpers", () => {
  it("enables realtime mode only when provider is local and inputMode is realtime", () => {
    expect(isRealtimeSpeechEnabled(baseConfig, "local")).toBe(true);
    expect(isRealtimeSpeechEnabled(baseConfig, "openai")).toBe(false);
    expect(isRealtimeSpeechEnabled({ ...baseConfig, inputMode: "record" }, "local")).toBe(false);
    expect(isRealtimeSpeechEnabled(null, "local")).toBe(false);
  });

  it("checks getUserMedia, WebSocket, and AudioContext instead of MediaRecorder in realtime mode", () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
    vi.stubGlobal("MediaRecorder", undefined);
    vi.stubGlobal("WebSocket", class {});
    vi.stubGlobal("AudioContext", class {});

    expect(microphoneUnavailableReason(baseConfig, "local", true, t)).toBeNull();
    expect(
      microphoneUnavailableReason({ ...baseConfig, inputMode: "record" }, "local", true, t),
    ).toBe("Запись с микрофона не поддерживается на этом устройстве");

    vi.stubGlobal("AudioContext", undefined);
    expect(microphoneUnavailableReason(baseConfig, "local", true, t)).toBe(
      "Запись с микрофона не поддерживается на этом устройстве",
    );

    vi.stubGlobal("AudioContext", class {});
    vi.stubGlobal("WebSocket", undefined);
    expect(microphoneUnavailableReason(baseConfig, "local", true, t)).toBe(
      "Запись с микрофона не поддерживается на этом устройстве",
    );
  });

  it("applies realtime transcript cleanly over baseInput at selection without corrupting surrounding text", () => {
    expect(applyRealtimeTranscript("Привет мир", { start: 6, end: 6 }, "добрый")).toEqual({
      value: "Привет добрый мир",
      caret: 13,
    });
    expect(applyRealtimeTranscript("Привет мир", { start: 6, end: 6 }, "добрый день")).toEqual({
      value: "Привет добрый день мир",
      caret: 18,
    });
    expect(applyRealtimeTranscript("Привет мир", { start: 7, end: 10 }, "друг")).toEqual({
      value: "Привет друг",
      caret: 11,
    });
    expect(applyRealtimeTranscript("Привет мир", { start: 6, end: 6 }, "   ")).toEqual({
      value: "Привет мир",
      caret: 6,
    });
    expect(applyRealtimeTranscript("12345", { start: 5, end: 5 }, "67890", 8)).toEqual({
      value: "12345 67",
      caret: 8,
    });
  });

  it("combines committed and interim transcript segments cleanly", () => {
    expect(combineRealtimeTranscript("Привет", "мир")).toBe("Привет мир");
    expect(combineRealtimeTranscript("Привет ", " мир")).toBe("Привет мир");
    expect(combineRealtimeTranscript("", "мир")).toBe("мир");
    expect(combineRealtimeTranscript("Привет", "")).toBe("Привет");
    expect(combineRealtimeTranscript("  ", " ")).toBe("");
  });
});

describe("Pcm16Downsampler", () => {
  it("downsamples 48kHz audio into 16kHz Int16 3200-sample chunks and flushes remainder", () => {
    const downsampler = new Pcm16Downsampler(48_000, 16_000, REALTIME_PCM_CHUNK_SAMPLES);
    const input = new Float32Array(9_600 + 300);
    input.fill(0.5);

    const chunks = downsampler.push(input);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.length).toBe(REALTIME_PCM_CHUNK_SAMPLES);
    expect(chunks[0]![0]).toBe(Math.round(0.5 * 0x7fff));

    const remainder = downsampler.flush();
    expect(remainder).not.toBeNull();
    expect(remainder!.length).toBe(100);
    expect(downsampler.flush()).toBeNull();
  });

  it("clamps samples at 16kHz directly", () => {
    const downsampler = new Pcm16Downsampler(16_000, 16_000, 4);
    const chunks = downsampler.push(new Float32Array([-2, -1, 0, 1, 2]));
    expect(chunks).toHaveLength(1);
    expect(Array.from(chunks[0]!)).toEqual([-32768, -32768, 0, 32767]);
    expect(Array.from(downsampler.flush()!)).toEqual([32767]);
  });
});

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType = "blob";
  sent: Array<string | ArrayBuffer> = [];
  closeCalls = 0;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close() {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receiveJson(payload: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  emitClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

function installRealtimeAudioEnv(options: { useWorklet?: boolean; sampleRate?: number } = {}) {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);

  const stopTrack = vi.fn();
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });

  let emitSamples: ((samples: Float32Array) => void) | null = null;
  let audioClosed = false;
  let gainValue = 1;

  class FakeAudioWorkletNode {
    port: { onmessage: ((event: MessageEvent<Float32Array>) => void) | null } = {
      onmessage: null,
    };
    connect = vi.fn();
    disconnect = vi.fn();
    constructor() {
      emitSamples = (samples) => {
        this.port.onmessage?.({ data: samples } as MessageEvent<Float32Array>);
      };
    }
  }

  if (options.useWorklet) {
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:worklet");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  } else {
    vi.stubGlobal("AudioWorkletNode", undefined);
  }

  class FakeAudioContext {
    sampleRate = options.sampleRate ?? 16_000;
    state: AudioContextState = "running";
    destination = {};
    audioWorklet = options.useWorklet
      ? { addModule: vi.fn().mockResolvedValue(undefined) }
      : undefined;
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn(async () => {
      audioClosed = true;
      this.state = "closed";
    });
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => ({
      gain: {
        get value() {
          return gainValue;
        },
        set value(next: number) {
          gainValue = next;
        },
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    createScriptProcessor = vi.fn(() => {
      const processor = {
        onaudioprocess: null as
          ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      emitSamples = (samples) => {
        processor.onaudioprocess?.({
          inputBuffer: { getChannelData: () => samples },
        });
      };
      return processor;
    });
  }

  vi.stubGlobal("AudioContext", FakeAudioContext);

  return {
    getUserMedia,
    stopTrack,
    pushAudio(samples: Float32Array) {
      emitSamples?.(samples);
    },
    isAudioClosed: () => audioClosed,
    getGainValue: () => gainValue,
  };
}

describe("startRealtimeSpeechSession", () => {
  it("authenticates, streams PCM chunks, emits interim/final transcripts, and flushes on stop", async () => {
    const env = installRealtimeAudioEnv({ useWorklet: true, sampleRate: 16_000 });
    const onTranscript = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    const sessionPromise = startRealtimeSpeechSession({
      url: "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      token: "secret-token",
      language: "ru",
      maxRecordingSeconds: 60,
      onTranscript,
      onDone,
      onError,
    });

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("ws://127.0.0.1:4310/api/v1/transcriptions/stream");

    ws.open();
    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: "authenticate",
      token: "secret-token",
      language: "ru",
    });

    ws.receiveJson({ type: "ready", model: "whisper" });
    const session = await sessionPromise;
    expect(env.getGainValue()).toBe(0);

    // Push 3200 + 400 samples -> 1 binary chunk sent immediately, 400 buffered for stop flush.
    env.pushAudio(new Float32Array(3_600).fill(0.25));
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[1]).toBeInstanceOf(ArrayBuffer);
    expect((ws.sent[1] as ArrayBuffer).byteLength).toBe(3_200 * 2);

    ws.receiveJson({ type: "interim", committed: "", interim: "привет" });
    expect(onTranscript).toHaveBeenLastCalledWith("привет");

    ws.receiveJson({ type: "final", committed: "Привет,", interim: "мир" });
    expect(onTranscript).toHaveBeenLastCalledWith("Привет, мир");

    const stopPromise = session.stop();
    // Should flush remaining 400 samples (800 bytes) then send {"type":"stop"}.
    expect(ws.sent).toHaveLength(4);
    expect((ws.sent[2] as ArrayBuffer).byteLength).toBe(400 * 2);
    expect(JSON.parse(ws.sent[3] as string)).toEqual({ type: "stop" });

    ws.receiveJson({ type: "done", committed: "Привет, мир!", interim: "" });
    await expect(stopPromise).resolves.toBe("Привет, мир!");
    expect(onDone).toHaveBeenCalledWith("Привет, мир!");
    expect(onError).not.toHaveBeenCalled();
    expect(env.stopTrack).toHaveBeenCalledOnce();
    expect(env.isAudioClosed()).toBe(true);
    expect(ws.closeCalls).toBe(1);
  });

  it("falls back to ScriptProcessorNode and auto-stops after maxRecordingSeconds", async () => {
    vi.useFakeTimers();
    const env = installRealtimeAudioEnv({ useWorklet: false, sampleRate: 16_000 });
    const onTranscript = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    const sessionPromise = startRealtimeSpeechSession({
      url: "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      token: "token",
      language: "en",
      maxRecordingSeconds: 2,
      onTranscript,
      onDone,
      onError,
    });

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.receiveJson({ type: "ready" });
    await sessionPromise;

    ws.receiveJson({ type: "final", committed: "Hello", interim: "" });
    expect(onTranscript).toHaveBeenCalledWith("Hello");

    // Auto-stop triggers at 2s.
    vi.advanceTimersByTime(2_000);
    expect(
      ws.sent.map((entry) => (typeof entry === "string" ? JSON.parse(entry) : "bin")),
    ).toContainEqual({
      type: "stop",
    });

    // If server never sends done, 5s stop timeout finishes with last transcript.
    vi.advanceTimersByTime(5_000);
    expect(onDone).toHaveBeenCalledWith("Hello");
    expect(env.stopTrack).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports server error before ready and cleans up microphone", async () => {
    const env = installRealtimeAudioEnv({ useWorklet: false });
    const onError = vi.fn();

    const sessionPromise = startRealtimeSpeechSession({
      url: "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      token: "token",
      onTranscript: vi.fn(),
      onDone: vi.fn(),
      onError,
    });

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.receiveJson({
      type: "error",
      message: "Local STT server does not support realtime streaming",
    });

    await expect(sessionPromise).rejects.toBeInstanceOf(RealtimeSpeechError);
    expect(onError).toHaveBeenCalledWith("Local STT server does not support realtime streaming");
    expect(env.stopTrack).toHaveBeenCalledOnce();
  });

  it("reports error if socket closes before ready and supports immediate cancel", async () => {
    const env1 = installRealtimeAudioEnv({ useWorklet: false });
    const onError = vi.fn();
    const failed = startRealtimeSpeechSession({
      url: "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      token: "token",
      onTranscript: vi.fn(),
      onDone: vi.fn(),
      onError,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    FakeWebSocket.instances[0]!.emitClose();
    await expect(failed).rejects.toBeInstanceOf(RealtimeSpeechError);
    expect(onError).toHaveBeenCalledOnce();
    expect(env1.stopTrack).toHaveBeenCalledOnce();

    const env2 = installRealtimeAudioEnv({ useWorklet: false });
    const onDone2 = vi.fn();
    const onError2 = vi.fn();
    const activePromise = startRealtimeSpeechSession({
      url: "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      token: "token",
      onTranscript: vi.fn(),
      onDone: onDone2,
      onError: onError2,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws2 = FakeWebSocket.instances[0]!;
    ws2.open();
    ws2.receiveJson({ type: "ready" });
    const session = await activePromise;
    session.cancel();
    expect(env2.stopTrack).toHaveBeenCalledOnce();
    expect(ws2.closeCalls).toBe(1);
    expect(onDone2).not.toHaveBeenCalled();
    expect(onError2).not.toHaveBeenCalled();
  });
});
