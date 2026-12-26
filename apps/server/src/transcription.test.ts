import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FormData as UndiciFormData, Request as UndiciRequest } from "undici";
import { MAX_TRANSCRIPTION_VOCABULARY_BYTES } from "@codexnest/protocol";

import { loadConfig } from "./config";
import {
  appendTranscriptionTimingSample,
  transcriptionTimingEstimate,
  TranscriptionService,
  type TranscriptionError,
} from "./transcription";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("TranscriptionService", () => {
  it("reports global settings without exposing credentials", () => {
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      openAiApiKey: "secret",
    });

    expect(service.configuration()).toEqual({
      providers: ["local", "openai"],
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      inputMode: "record",
      vocabulary: "",
      openAiApiKeyConfigured: true,
      openAiModel: "gpt-4o-transcribe",
      language: null,
      refineLocal: true,
      refinementModel: "gpt-5.6-luna",
      maxRecordingSeconds: 300,
      maxUploadBytes: 24 * 1024 * 1024,
      timingEstimate: {
        sampleCount: 0,
        estimatedFixedProcessingMs: null,
        estimatedProcessingMsPerAudioSecond: null,
      },
    });
    expect(JSON.stringify(service.configuration())).not.toContain("secret");
  });

  it("learns fixed and duration-based processing time from recent samples", () => {
    expect(transcriptionTimingEstimate(undefined)).toEqual({
      sampleCount: 0,
      estimatedFixedProcessingMs: null,
      estimatedProcessingMsPerAudioSecond: null,
    });
    expect(
      transcriptionTimingEstimate([
        { audioDurationMs: 1_000, processingMs: 5_000 },
        { audioDurationMs: 5_000, processingMs: 9_000 },
        { audioDurationMs: 10_000, processingMs: 14_000 },
        { audioDurationMs: 15_000, processingMs: 19_000 },
        { audioDurationMs: 20_000, processingMs: 24_000 },
        { audioDurationMs: 30_000, processingMs: 150_000 },
      ]),
    ).toEqual({
      sampleCount: 6,
      estimatedFixedProcessingMs: 4_000,
      estimatedProcessingMsPerAudioSecond: 1_000,
    });
  });

  it("waits for enough varied timing samples before estimating", () => {
    const tooFew = [
      { audioDurationMs: 1_000, processingMs: 5_000 },
      { audioDurationMs: 5_000, processingMs: 9_000 },
      { audioDurationMs: 10_000, processingMs: 14_000 },
      { audioDurationMs: 15_000, processingMs: 19_000 },
    ];
    expect(transcriptionTimingEstimate(tooFew)).toEqual({
      sampleCount: 4,
      estimatedFixedProcessingMs: null,
      estimatedProcessingMsPerAudioSecond: null,
    });
    expect(
      transcriptionTimingEstimate([...tooFew, { audioDurationMs: 5_500, processingMs: 9_500 }]),
    ).toEqual({
      sampleCount: 5,
      estimatedFixedProcessingMs: 4_000,
      estimatedProcessingMsPerAudioSecond: 1_000,
    });
    expect(
      transcriptionTimingEstimate([
        { audioDurationMs: 1_000, processingMs: 5_000 },
        { audioDurationMs: 2_000, processingMs: 6_000 },
        { audioDurationMs: 3_000, processingMs: 7_000 },
        { audioDurationMs: 4_000, processingMs: 8_000 },
        { audioDurationMs: 5_000, processingMs: 9_000 },
      ]),
    ).toEqual({
      sampleCount: 5,
      estimatedFixedProcessingMs: null,
      estimatedProcessingMsPerAudioSecond: null,
    });
  });

  it("keeps only the latest timing samples", () => {
    expect(
      appendTranscriptionTimingSample(
        Array.from({ length: 20 }, (_, index) => ({
          audioDurationMs: index + 1,
          processingMs: index + 101,
        })),
        { audioDurationMs: 21, processingMs: 121 },
      ),
    ).toEqual(
      Array.from({ length: 20 }, (_, index) => ({
        audioDurationMs: index + 2,
        processingMs: index + 102,
      })),
    );
  });

  it("sends OpenAI multipart requests through the configured Codex proxy", async () => {
    const requests: Array<{
      input: string;
      init: { body?: unknown; dispatcher?: unknown; headers?: unknown };
    }> = [];
    const readProxy = vi.fn(async () => "http://user:password@proxy.example:8080");
    const refiner = { refine: vi.fn(async () => "must not run") };
    const service = createService({
      provider: "openai",
      openAiApiKey: "secret",
      language: "ru",
      readProxy,
      refiner,
      fetch: vi.fn(async (input, init) => {
        requests.push({ input: String(input), init: init ?? {} });
        return jsonResponse({ text: "  распознанный текст  " });
      }),
    });

    await expect(service.transcribe(Buffer.from("audio"), "audio/webm")).resolves.toBe(
      "распознанный текст",
    );
    expect(readProxy).toHaveBeenCalledWith("/tmp/proxy.env");
    expect(requests[0]?.input).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(requests[0]?.init.headers).toEqual({ Authorization: "Bearer secret" });
    expect(requests[0]?.init.dispatcher).toBeDefined();
    const form = requests[0]?.init.body as UndiciFormData;
    expect(form).toBeInstanceOf(UndiciFormData);
    expect(
      new UndiciRequest("https://example.test", { method: "POST", body: form }).headers.get(
        "content-type",
      ),
    ).toMatch(/^multipart\/form-data; boundary=/);
    expect(form.get("model")).toBe("gpt-4o-transcribe");
    expect(form.get("response_format")).toBe("json");
    expect(form.get("language")).toBe("ru");
    expect(form.get("prompt")).toContain("Docker");
    expect(form.get("vocabulary")).toBeNull();
    expect(form.get("file")).toBeInstanceOf(Blob);
    expect(refiner.refine).not.toHaveBeenCalled();
  });

  it("refines local transcripts and falls back to raw text when refinement fails", async () => {
    const readProxy = vi.fn(async () => "http://proxy.example:8080");
    const refiner = { refine: vi.fn(async () => "Local text.") };
    const fetch = vi.fn(async (_input, init) => {
      const form = init?.body as UndiciFormData;
      expect(form.get("language")).toBe("auto");
      expect(init?.dispatcher).toBeUndefined();
      return jsonResponse({ text: "local text" });
    });
    const onRefinementError = vi.fn();
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      readProxy,
      refiner,
      fetch,
      onRefinementError,
    });

    await expect(service.transcribe(Buffer.from("audio"), "audio/mp4")).resolves.toBe(
      "Local text.",
    );
    expect(fetch.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8178/inference");
    expect(readProxy).not.toHaveBeenCalled();
    expect(refiner.refine).toHaveBeenCalledWith("local text", {
      cwd: "/work",
      model: "gpt-5.6-luna",
    });

    refiner.refine.mockRejectedValueOnce(new Error("timeout"));
    await expect(service.transcribe(Buffer.from("audio"), "audio/mp4")).resolves.toBe("local text");
    expect(onRefinementError).toHaveBeenCalledWith(expect.any(Error));
  });

  it("supports audio/ogg voice notes for Telegram STT", async () => {
    let uploadedName = "";
    const fetch = vi.fn(async (_input, init) => {
      const form = init?.body as UndiciFormData;
      const file = form.get("file") as File;
      uploadedName = file.name;
      return jsonResponse({ text: "голосовое из телеграма" });
    });
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
      fetch,
    });

    await expect(
      service.transcribe(Buffer.from("OggS-bytes"), "audio/ogg; codecs=opus"),
    ).resolves.toBe("голосовое из телеграма");
    expect(uploadedName).toBe("recording.ogg");
  });

  it("atomically persists server-wide settings while preserving unrelated environment entries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codexnest-stt-settings-test-"));
    directories.push(directory);
    const settingsEnvFile = join(directory, "server.env");
    await writeFile(
      settingsEnvFile,
      "OTHER_SETTING='keep me'\nCODEXNEST_STT_LOCAL_URL='http://old'\nCODEXNEST_STT_TIMEOUT_MS='1234'\n",
      { mode: 0o644 },
    );
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      settingsEnvFile,
    });

    const updated = await service.updateConfiguration({
      provider: "openai",
      localUrl: null,
      inputMode: "realtime",
      openAiApiKey: "new-secret",
      openAiModel: "gpt-4o-mini-transcribe",
      language: "ru",
      refineLocal: false,
      refinementModel: "gpt-5.6-terra",
    });

    expect(updated).toMatchObject({
      providers: ["openai"],
      provider: "openai",
      localUrl: null,
      inputMode: "realtime",
      openAiApiKeyConfigured: true,
      openAiModel: "gpt-4o-mini-transcribe",
      refineLocal: false,
      refinementModel: "gpt-5.6-terra",
    });
    expect(JSON.stringify(updated)).not.toContain("new-secret");
    const persisted = await readFile(settingsEnvFile, "utf8");
    expect(persisted).toContain("OTHER_SETTING='keep me'");
    expect(persisted).toContain("CODEXNEST_STT_TIMEOUT_MS='1234'");
    expect(persisted).not.toContain("http://old");
    expect(persisted).toContain("CODEXNEST_STT_OPENAI_API_KEY='new-secret'");
    expect(persisted).toContain("CODEXNEST_STT_INPUT_MODE='realtime'");
    expect((await stat(settingsEnvFile)).mode & 0o777).toBe(0o600);

    const preserved = await service.updateConfiguration({
      provider: "openai",
      localUrl: "http://127.0.0.1:8178/inference",
      openAiModel: "gpt-4o-transcribe",
      language: "ru",
      refineLocal: true,
      refinementModel: "gpt-5.6-luna",
    });
    expect(preserved.inputMode).toBe("realtime");
    expect(await readFile(settingsEnvFile, "utf8")).toContain(
      "CODEXNEST_STT_OPENAI_API_KEY='new-secret'",
    );

    await service.updateConfiguration({
      provider: null,
      localUrl: "http://127.0.0.1:8178/inference",
      openAiApiKey: null,
      openAiModel: "gpt-4o-transcribe",
      language: null,
      refineLocal: true,
      refinementModel: "gpt-5.6-luna",
    });
    expect(await readFile(settingsEnvFile, "utf8")).not.toContain("CODEXNEST_STT_OPENAI_API_KEY");
  });

  it("fails closed for missing providers, bad proxy config, invalid settings, and empty responses", async () => {
    const unavailable = createService({ provider: undefined });
    await expect(unavailable.transcribe(Buffer.from("audio"), "audio/webm")).rejects.toMatchObject({
      kind: "unavailable",
    });

    const badProxy = createService({
      provider: "openai",
      openAiApiKey: "secret",
      readProxy: vi.fn(async () => {
        throw new Error("permissions");
      }),
    });
    await expect(badProxy.transcribe(Buffer.from("audio"), "audio/webm")).rejects.toEqual(
      expect.objectContaining<Partial<TranscriptionError>>({ kind: "unavailable" }),
    );

    const empty = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
      fetch: vi.fn(async () => jsonResponse({ text: "" })),
    });
    await expect(empty.transcribe(Buffer.from("audio"), "audio/webm")).rejects.toMatchObject({
      kind: "failed",
    });

    await expect(
      empty.updateConfiguration({
        provider: "openai",
        localUrl: null,
        openAiModel: "other-model",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    ).rejects.toMatchObject({ kind: "validation" });
    await expect(
      empty.updateConfiguration({
        provider: "device" as never,
        localUrl: "http://127.0.0.1:8178/inference",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    ).rejects.toMatchObject({ kind: "validation" });
    await expect(
      empty.updateConfiguration({
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "invalid" as never,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    ).rejects.toMatchObject({ kind: "validation" });
  });

  it("skips LLM refinement when inputMode is realtime", async () => {
    const refiner = { refine: vi.fn(async () => "Should not run") };
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      inputMode: "realtime",
      refineLocal: true,
      refiner,
      fetch: vi.fn(async () => jsonResponse({ text: "raw realtime text" })),
    });

    await expect(service.transcribe(Buffer.from("audio"), "audio/webm")).resolves.toBe(
      "raw realtime text",
    );
    expect(refiner.refine).not.toHaveBeenCalled();
  });

  it("does not retry a local recording when the provider detects no speech", async () => {
    const noSpeech = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
      fetch: vi.fn(async () => jsonResponse({ error: "No speech detected" }, 422)),
    });

    await expect(noSpeech.transcribe(Buffer.from("audio"), "audio/webm")).rejects.toMatchObject({
      kind: "validation",
      message: "No speech was detected in the recording",
    });

    const unavailable = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
      fetch: vi.fn(async () => jsonResponse({ error: "Unavailable" }, 500)),
    });
    await expect(unavailable.transcribe(Buffer.from("audio"), "audio/webm")).rejects.toMatchObject({
      kind: "failed",
      message: "Local transcription failed (500)",
    });
  });

  it("round-trips multiline vocabulary in server.env safely, validates size/type, and forwards to local /inference", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codexnest-stt-vocab-test-"));
    directories.push(directory);
    const settingsEnvFile = join(directory, "server.env");
    const forms: UndiciFormData[] = [];
    const service = createService({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
      settingsEnvFile,
      fetch: vi.fn(async (_input, init) => {
        forms.push(init?.body as UndiciFormData);
        return jsonResponse({ text: "ok" });
      }),
    });

    // Empty vocabulary is not forwarded
    await service.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBeNull();

    const vocab = [
      "# Проект Nest Apps",
      "CodexNest = кодекс нест, кодекснест : 2.2",
      "Quoted = \"двойные\", 'одинарные', path\\dir",
      "Eq = a=b, c=d",
    ].join("\n");

    const updated = await service.updateConfiguration({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      vocabulary: vocab,
      openAiModel: "gpt-4o-transcribe",
      language: "ru",
      refineLocal: false,
      refinementModel: "gpt-5.6-luna",
    });
    expect(updated.vocabulary).toBe(vocab);

    // Every line in server.env must remain single-line KEY=VALUE without raw newlines inside the value
    const rawEnv = await readFile(settingsEnvFile, "utf8");
    const vocabLines = rawEnv
      .split("\n")
      .filter((line) => line.startsWith("CODEXNEST_STT_VOCABULARY="));
    expect(vocabLines).toHaveLength(1);
    expect(rawEnv).not.toContain("кодекс нест");

    const parsed = parseEnv(rawEnv);
    vi.stubEnv("CODEXNEST_STT_VOCABULARY", parsed.CODEXNEST_STT_VOCABULARY ?? "");
    try {
      expect(loadConfig().sttVocabulary).toBe(vocab);
    } finally {
      vi.unstubAllEnvs();
    }

    // Local POST /inference receives vocabulary multipart field
    await service.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBe(vocab);

    // Omitting vocabulary preserves the current value
    const preserved = await service.updateConfiguration({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      openAiModel: "gpt-4o-transcribe",
      language: "en",
      refineLocal: false,
      refinementModel: "gpt-5.6-luna",
    });
    expect(preserved.vocabulary).toBe(vocab);

    // Non-string or >16KiB UTF-8 vocabulary fails validation
    await expect(
      service.updateConfiguration({
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        vocabulary: 123 as unknown as string,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: false,
        refinementModel: "gpt-5.6-luna",
      }),
    ).rejects.toMatchObject({ kind: "validation" });

    // Cyrillic char is 2 bytes in UTF-8: 8193 chars = 16386 bytes > 16384
    const oversized = "я".repeat(MAX_TRANSCRIPTION_VOCABULARY_BYTES / 2 + 1);
    await expect(
      service.updateConfiguration({
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        vocabulary: oversized,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: false,
        refinementModel: "gpt-5.6-luna",
      }),
    ).rejects.toMatchObject({ kind: "validation" });

    // Clearing vocabulary removes CODEXNEST_STT_VOCABULARY from server.env
    const cleared = await service.updateConfiguration({
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      vocabulary: "",
      openAiModel: "gpt-4o-transcribe",
      language: "ru",
      refineLocal: false,
      refinementModel: "gpt-5.6-luna",
    });
    expect(cleared.vocabulary).toBe("");
    expect(await readFile(settingsEnvFile, "utf8")).not.toContain("CODEXNEST_STT_VOCABULARY");
  });
});

function createService(
  overrides: Partial<ConstructorParameters<typeof TranscriptionService>[0]> = {},
): TranscriptionService {
  return new TranscriptionService({
    provider: "local",
    openAiModel: "gpt-4o-transcribe",
    refineLocal: true,
    refinementModel: "gpt-5.6-luna",
    timeoutMs: 10_000,
    proxyEnvFile: "/tmp/proxy.env",
    settingsEnvFile: "/tmp/server.env",
    cwd: "/work",
    fetch: vi.fn(async () => jsonResponse({ text: "text" })),
    readProxy: vi.fn(async () => null),
    ...overrides,
  });
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
