import type {
  TranscriptionStreamClientFrame,
  TranscriptionStreamServerFrame,
} from "@codexnest/protocol";

import { audioContextConstructor } from "./speech-input";

export const REALTIME_TARGET_SAMPLE_RATE = 16_000;
export const REALTIME_PCM_CHUNK_SAMPLES = 3_200;
const STOP_TIMEOUT_MS = 5_000;
const AUDIO_WORKLET_PROCESSOR_NAME = "nest-realtime-stt-capture";

const AUDIO_WORKLET_SOURCE = `
class NestRealtimeSttCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (channel && channel.length) {
      this.port.postMessage(new Float32Array(channel));
    }
    return true;
  }
}
registerProcessor("${AUDIO_WORKLET_PROCESSOR_NAME}", NestRealtimeSttCaptureProcessor);
`;

export class RealtimeSpeechError extends Error {
  readonly reported: boolean;

  constructor(message: string, options: { reported?: boolean } = {}) {
    super(message);
    this.name = "RealtimeSpeechError";
    this.reported = options.reported ?? true;
  }
}

export type RealtimeSpeechSession = {
  stop(): Promise<string>;
  cancel(): void;
};

export type StartRealtimeSpeechOptions = {
  url: string;
  token: string;
  language?: string | null;
  maxRecordingSeconds?: number;
  signal?: AbortSignal;
  onTranscript(text: string): void;
  onDone(finalText: string): void;
  onError(message: string): void;
};

export function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

export class Pcm16Downsampler {
  private readonly ratio: number;
  private readonly chunkSamples: number;
  private pending: number[] = [];
  private fractionalOffset = 0;

  constructor(
    inputSampleRate: number,
    outputSampleRate = REALTIME_TARGET_SAMPLE_RATE,
    chunkSamples = REALTIME_PCM_CHUNK_SAMPLES,
  ) {
    this.ratio = inputSampleRate / outputSampleRate;
    this.chunkSamples = chunkSamples;
  }

  push(input: Float32Array): Int16Array[] {
    if (!input.length) return [];
    if (Math.abs(this.ratio - 1) < 1e-6) {
      for (let index = 0; index < input.length; index += 1) {
        this.pending.push(floatToInt16(input[index]!));
      }
    } else {
      let position = this.fractionalOffset;
      while (position < input.length) {
        const start = Math.floor(position);
        const nextPosition = position + this.ratio;
        const end = Math.min(input.length, Math.ceil(nextPosition));
        let sum = 0;
        let count = 0;
        for (let index = start; index < end; index += 1) {
          sum += input[index]!;
          count += 1;
        }
        const sample = count > 0 ? sum / count : input[start]!;
        this.pending.push(floatToInt16(sample));
        position = nextPosition;
      }
      this.fractionalOffset = position - input.length;
    }
    const chunks: Int16Array[] = [];
    while (this.pending.length >= this.chunkSamples) {
      chunks.push(Int16Array.from(this.pending.splice(0, this.chunkSamples)));
    }
    return chunks;
  }

  flush(): Int16Array | null {
    if (!this.pending.length) return null;
    const remainder = Int16Array.from(this.pending);
    this.pending = [];
    this.fractionalOffset = 0;
    return remainder;
  }
}

export function combineRealtimeTranscript(committed: string, interim: string): string {
  const left = committed.trim();
  const right = interim.trim();
  if (left && right) return `${left} ${right}`;
  return left || right;
}

function createAudioContext(): AudioContext {
  const Ctor = audioContextConstructor();
  if (!Ctor) throw new Error("AudioContext is unavailable");
  try {
    return new Ctor({ sampleRate: REALTIME_TARGET_SAMPLE_RATE });
  } catch {
    return new Ctor();
  }
}

function parseServerFrame(raw: unknown): TranscriptionStreamServerFrame | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TranscriptionStreamServerFrame> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return null;
    if (parsed.type === "ready") {
      return {
        type: "ready",
        ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
      };
    }
    if (parsed.type === "error" && typeof parsed.message === "string") {
      return { type: "error", message: parsed.message };
    }
    if (
      (parsed.type === "interim" || parsed.type === "final" || parsed.type === "done") &&
      typeof parsed.committed === "string" &&
      typeof parsed.interim === "string"
    ) {
      return {
        type: parsed.type,
        committed: parsed.committed,
        interim: parsed.interim,
        ...(typeof parsed.infer_ms === "number" ? { infer_ms: parsed.infer_ms } : {}),
        ...(typeof parsed.buffer_s === "number" ? { buffer_s: parsed.buffer_s } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function startRealtimeSpeechSession(
  options: StartRealtimeSpeechOptions,
): Promise<RealtimeSpeechSession> {
  const {
    url,
    token,
    language = null,
    maxRecordingSeconds = 300,
    signal,
    onTranscript,
    onDone,
    onError,
  } = options;

  // Create AudioContext synchronously inside the user gesture so WebKit unlocks audio.
  const audioContext = createAudioContext();
  if (audioContext.state === "suspended") {
    void audioContext.resume().catch(() => undefined);
  }

  let stream: MediaStream | null = null;
  let ws: WebSocket | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let captureNode: AudioNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let scriptProcessorNode: ScriptProcessorNode | null = null;
  let muteGainNode: GainNode | null = null;
  let downsampler: Pcm16Downsampler | null = null;
  let maxRecordingTimer: number | undefined;
  let stopTimeoutTimer: number | undefined;

  let ready = false;
  let stopping = false;
  let cancelled = false;
  let finished = false;
  let lastTranscript = "";
  let stopPromise: Promise<string> | null = null;
  let resolveStopPromise: ((text: string) => void) | null = null;

  function clearTimers() {
    if (maxRecordingTimer !== undefined) {
      window.clearTimeout(maxRecordingTimer);
      maxRecordingTimer = undefined;
    }
    if (stopTimeoutTimer !== undefined) {
      window.clearTimeout(stopTimeoutTimer);
      stopTimeoutTimer = undefined;
    }
  }

  function releaseAudio() {
    if (workletNode) {
      workletNode.port.onmessage = null;
      try {
        workletNode.disconnect();
      } catch {
        // Ignore disconnect errors on already torn-down nodes.
      }
      workletNode = null;
    }
    if (scriptProcessorNode) {
      scriptProcessorNode.onaudioprocess = null;
      try {
        scriptProcessorNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      scriptProcessorNode = null;
    }
    captureNode = null;
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      sourceNode = null;
    }
    if (muteGainNode) {
      try {
        muteGainNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      muteGainNode = null;
    }
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      stream = null;
    }
    if (audioContext.state !== "closed") {
      void audioContext.close().catch(() => undefined);
    }
  }

  function closeSocket() {
    if (!ws) return;
    const socket = ws;
    ws = null;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  function releaseAll() {
    signal?.removeEventListener("abort", onAbort);
    clearTimers();
    releaseAudio();
    closeSocket();
  }

  function sendFrame(frame: TranscriptionStreamClientFrame) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  function sendPcm(chunk: Int16Array) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(chunk.buffer);
    }
  }

  function handleSamples(samples: Float32Array) {
    if (finished || cancelled || stopping || !downsampler) return;
    const chunks = downsampler.push(samples);
    for (const chunk of chunks) {
      sendPcm(chunk);
    }
  }

  function finishDone(finalText: string) {
    if (finished) return;
    finished = true;
    lastTranscript = finalText;
    releaseAll();
    const resolveStop = resolveStopPromise;
    resolveStopPromise = null;
    if (!cancelled) onDone(finalText);
    resolveStop?.(finalText);
  }

  function finishError(message: string) {
    if (finished) return;
    finished = true;
    releaseAll();
    const resolveStop = resolveStopPromise;
    resolveStopPromise = null;
    if (!cancelled) onError(message);
    resolveStop?.(lastTranscript);
  }

  function cancel() {
    if (cancelled && finished) return;
    cancelled = true;
    finished = true;
    releaseAll();
    const resolveStop = resolveStopPromise;
    resolveStopPromise = null;
    resolveStop?.(lastTranscript);
  }

  function stop(): Promise<string> {
    if (stopPromise) return stopPromise;
    if (finished || cancelled) return Promise.resolve(lastTranscript);
    stopping = true;
    if (maxRecordingTimer !== undefined) {
      window.clearTimeout(maxRecordingTimer);
      maxRecordingTimer = undefined;
    }
    releaseAudio();
    const remainder = downsampler?.flush();
    if (remainder) sendPcm(remainder);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      finishDone(lastTranscript);
      return Promise.resolve(lastTranscript);
    }
    stopPromise = new Promise<string>((resolve) => {
      resolveStopPromise = resolve;
    });
    sendFrame({ type: "stop" });
    stopTimeoutTimer = window.setTimeout(() => {
      finishDone(lastTranscript);
    }, STOP_TIMEOUT_MS);
    return stopPromise;
  }

  const onAbort = () => cancel();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) {
      cancel();
      throw new RealtimeSpeechError("cancelled", { reported: true });
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (cancelled || signal?.aborted) {
      cancel();
      throw new RealtimeSpeechError("cancelled", { reported: true });
    }

    await new Promise<void>((resolveReady, rejectReady) => {
      let handshakeSettled = false;
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      ws = socket;

      const failHandshake = (message: string) => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        finishError(message);
        rejectReady(new RealtimeSpeechError(message, { reported: true }));
      };

      const abortHandshake = () => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        cancel();
        rejectReady(new RealtimeSpeechError("cancelled", { reported: true }));
      };

      signal?.addEventListener("abort", abortHandshake, { once: true });

      socket.addEventListener("open", () => {
        if (cancelled || finished) return;
        sendFrame({ type: "authenticate", token, language });
      });

      socket.addEventListener("message", (event) => {
        if (cancelled || finished) return;
        const frame = parseServerFrame(event.data);
        if (!frame) return;
        if (!ready) {
          if (frame.type === "ready") {
            ready = true;
            handshakeSettled = true;
            signal?.removeEventListener("abort", abortHandshake);
            resolveReady();
          } else if (frame.type === "error") {
            failHandshake(frame.message);
          }
          return;
        }
        if (frame.type === "interim" || frame.type === "final") {
          const text = combineRealtimeTranscript(frame.committed, frame.interim);
          lastTranscript = text;
          onTranscript(text);
        } else if (frame.type === "done") {
          const finalText =
            combineRealtimeTranscript(frame.committed, frame.interim) || lastTranscript;
          finishDone(finalText);
        } else if (frame.type === "error") {
          finishError(frame.message);
        }
      });

      socket.addEventListener("error", () => {
        if (cancelled || finished) return;
        const message = "Speech recognition connection failed";
        if (!ready) {
          failHandshake(message);
        } else if (stopping) {
          finishDone(lastTranscript);
        } else {
          finishError(message);
        }
      });

      socket.addEventListener("close", () => {
        if (cancelled || finished) return;
        if (!ready) {
          failHandshake("Speech recognition connection closed");
        } else if (stopping) {
          finishDone(lastTranscript);
        } else {
          finishError("Speech recognition connection closed");
        }
      });
    });

    if (cancelled || finished || !stream) {
      cancel();
      throw new RealtimeSpeechError("cancelled", { reported: true });
    }

    if (audioContext.state === "suspended") {
      await audioContext.resume().catch(() => undefined);
    }

    downsampler = new Pcm16Downsampler(audioContext.sampleRate, REALTIME_TARGET_SAMPLE_RATE);
    sourceNode = audioContext.createMediaStreamSource(stream);
    muteGainNode = audioContext.createGain();
    muteGainNode.gain.value = 0;
    muteGainNode.connect(audioContext.destination);

    let workletAttached = false;
    if (
      audioContext.audioWorklet?.addModule &&
      typeof AudioWorkletNode !== "undefined" &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      let blobUrl: string | null = null;
      try {
        blobUrl = URL.createObjectURL(
          new Blob([AUDIO_WORKLET_SOURCE], { type: "application/javascript" }),
        );
        await audioContext.audioWorklet.addModule(blobUrl);
        if (!cancelled && !finished) {
          const node = new AudioWorkletNode(audioContext, AUDIO_WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
          });
          node.port.onmessage = (event: MessageEvent<unknown>) => {
            if (event.data instanceof Float32Array) {
              handleSamples(event.data);
            } else if (ArrayBuffer.isView(event.data)) {
              handleSamples(
                new Float32Array(
                  event.data.buffer,
                  event.data.byteOffset,
                  event.data.byteLength / Float32Array.BYTES_PER_ELEMENT,
                ),
              );
            }
          };
          workletNode = node;
          captureNode = node;
          sourceNode.connect(node);
          node.connect(muteGainNode);
          workletAttached = true;
        }
      } catch {
        workletAttached = false;
      } finally {
        if (blobUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(blobUrl);
        }
      }
    }

    if (cancelled || finished) {
      cancel();
      throw new RealtimeSpeechError("cancelled", { reported: true });
    }

    if (!workletAttached) {
      if (typeof audioContext.createScriptProcessor !== "function") {
        const message = "Audio capture is not supported in this browser";
        finishError(message);
        throw new RealtimeSpeechError(message, { reported: true });
      }
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        handleSamples(event.inputBuffer.getChannelData(0));
      };
      scriptProcessorNode = processor;
      captureNode = processor;
      sourceNode.connect(processor);
      processor.connect(muteGainNode);
    }

    if (!captureNode) {
      const message = "Audio capture is not supported in this browser";
      finishError(message);
      throw new RealtimeSpeechError(message, { reported: true });
    }

    if (maxRecordingSeconds > 0 && Number.isFinite(maxRecordingSeconds)) {
      maxRecordingTimer = window.setTimeout(() => {
        void stop();
      }, maxRecordingSeconds * 1_000);
    }

    return { stop, cancel };
  } catch (caught) {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) {
      releaseAll();
    }
    throw caught;
  }
}
