import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  QueueMessageRequest,
  QueuedMessage,
  ServerEvent,
  ThreadDraft,
} from "@codexnest/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UiService } from "./ui-service";
import { UiStore, type UiThread } from "./ui-store";
import { UiVoiceJobs } from "./ui-voice";
import { VoiceServiceError } from "./voice";

const fixtures: Array<{ directory: string; jobs: UiVoiceJobs }> = [];
afterEach(async () => {
  for (const { directory, jobs } of fixtures.splice(0)) {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const draft = (input = "hello world", updatedAt = 10): ThreadDraft => ({
  input,
  updatedAt,
  images: [],
  annotations: [],
  goalMode: false,
});

async function fixture(transcribe = vi.fn(async () => "voice")) {
  const directory = await mkdtemp(join(tmpdir(), "claudenest-voice-jobs-test-"));
  const store = new UiStore(directory);
  await store.initialize();
  const threadId = randomUUID();
  const thread: UiThread = {
    id: threadId,
    cwd: directory,
    projectId: null,
    title: "thread",
    createdAt: 1,
    updatedAt: 1,
    readAt: 1,
    viewedAt: 1,
    pinned: false,
    archived: false,
    settings: {},
    draft: draft(),
    queue: [],
    deliveries: {},
  };
  await store.update((data) => {
    data.threads[threadId] = thread;
  });
  const events: ServerEvent[] = [];
  let failAfterEnqueue = false;
  const enqueue = vi.fn(async (id: string, input: QueueMessageRequest): Promise<QueuedMessage> => {
    const message = await store.update((data) => {
      const current = data.threads[id]!;
      const existing = current.deliveries[input.clientMessageId!];
      if (existing) return current.queue.find((item) => item.id === existing.messageId)!;
      const message: QueuedMessage = {
        id: randomUUID(),
        threadId: id,
        text: input.input,
        status: "queued",
        createdAt: Date.now(),
        ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.files?.length ? { files: input.files } : {}),
      };
      current.queue.push(message);
      current.deliveries[input.clientMessageId!] = {
        fingerprint: "test",
        messageId: message.id,
        accepted: false,
      };
      return message;
    });
    if (failAfterEnqueue) {
      failAfterEnqueue = false;
      throw new Error("Acknowledgement lost after enqueue");
    }
    return message;
  });
  const ui = {
    store,
    manager: { config: { stateDir: directory } },
    thread: (id: string) => {
      const thread = store.data.threads[id];
      if (!thread) throw new Error("missing thread");
      return thread;
    },
    publish: (event: ServerEvent) => events.push(event),
    enqueue,
  } as unknown as UiService;
  const voice = {
    transcribe,
    configuration: () => ({
      timingEstimate: {
        sampleCount: 5,
        estimatedFixedProcessingMs: 1000,
        estimatedProcessingMsPerAudioSecond: 500,
      },
    }),
  } as unknown as ClaudeVoiceService;
  const jobs = new UiVoiceJobs(ui, voice);
  fixtures.push({ directory, jobs });
  return {
    directory,
    store,
    ui,
    voice,
    jobs,
    events,
    threadId,
    enqueue,
    failNextEnqueue: () => {
      failAfterEnqueue = true;
    },
  };
}

function uploadQuery(mode = "draft", clientUploadId = randomUUID()) {
  return { mode, clientUploadId, selectionStart: "0", selectionEnd: "5", draftUpdatedAt: "10" };
}

describe("durable Claude UI voice jobs", () => {
  it("delivers voice once when the same client autosaves between preparation and upload", async () => {
    const state = await fixture();
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = null;
    });
    const value = { input: "", images: [], annotations: [], goalMode: false };
    const saved = await UiService.prototype.setDraft.call(state.ui, state.threadId, value);
    // The recording captured "none" before this client's autosave completed.
    const prepared = await UiService.prototype.setDraft.call(
      state.ui,
      state.threadId,
      value,
      "none",
    );
    await UiService.prototype.setDraft.call(state.ui, state.threadId, value);
    expect(prepared.updatedAt).toBe(saved.updatedAt);
    const query = {
      ...uploadQuery("send"),
      selectionEnd: "0",
      draftUpdatedAt: String(prepared.updatedAt),
    };
    const audio = Buffer.from("recording");
    const job = await state.jobs.create(state.threadId, audio, "audio/webm", query, 1000);
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.store.data.threads[state.threadId]!.queue).toMatchObject([{ text: "voice" }]);
    expect(state.store.data.threads[state.threadId]!.draft).toBeNull();
    expect(await state.jobs.create(state.threadId, audio, "audio/webm", query, 1000)).toBeNull();
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it("acknowledges private audio before STT and atomically applies its transcript once", async () => {
    const result = deferred<string>();
    const state = await fixture(vi.fn(() => result.promise));
    const query = uploadQuery();
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("recording"),
      "audio/webm;codecs=opus",
      query,
      1200,
    );
    const record = state.store.data.voice[job!.id]!;
    expect(job!.estimatedTotalSeconds).toBe(2);
    expect(await readFile(record.audioPath, "utf8")).toBe("recording");
    expect((await stat(record.audioPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(state.directory, "voice"))).mode & 0o777).toBe(0o700);
    await vi.waitFor(() => expect(state.voice.transcribe).toHaveBeenCalledTimes(1));
    result.resolve("recognised");
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.store.data.threads[state.threadId]!.draft!.input).toBe("recognised world");
    await expect(readFile(record.audioPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await state.jobs.create(state.threadId, Buffer.from("recording"), "audio/webm", query, 1200),
    ).toBeNull();
    expect(
      state.events.filter((event) => event.type === "voiceTranscription.removed"),
    ).toMatchObject([{ threadId: state.threadId, jobId: job!.id, outcome: "draft" }]);
  });

  it("appends to a draft edited during STT instead of overwriting the user's new selection", async () => {
    const result = deferred<string>();
    const state = await fixture(vi.fn(() => result.promise));
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/mp4",
      uploadQuery(),
      1000,
    );
    await vi.waitFor(() => expect(state.voice.transcribe).toHaveBeenCalled());
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = {
        ...draft("newly typed", 11),
        images: [{ id: "image", name: "image", url: "data:image/png;base64,eA==" }],
      };
    });
    result.resolve("voice");
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.store.data.threads[state.threadId]!.draft).toMatchObject({
      input: "newly typed voice",
      images: [{ id: "image" }],
    });
  });

  it("preserves pasted-text ranges when replacing an unchanged draft selection", async () => {
    const state = await fixture();
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = {
        ...draft(),
        inlinePastes: [{ id: "paste", start: 6, end: 11 }],
        pasteBlocks: [{ id: "block", text: "long pasted content" }],
      };
    });
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/webm",
      uploadQuery(),
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.store.data.threads[state.threadId]!.draft).toMatchObject({
      input: "voice world",
      inlinePastes: [{ id: "paste", start: 6, end: 11 }],
      pasteBlocks: [{ id: "block", text: "long pasted content" }],
    });
  });

  it("persists cancellation before a late STT result can alter the draft", async () => {
    const result = deferred<string>();
    const state = await fixture(vi.fn(() => result.promise));
    const query = uploadQuery();
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/webm",
      query,
      1000,
    );
    await vi.waitFor(() => expect(state.voice.transcribe).toHaveBeenCalled());
    await state.jobs.cancel(state.threadId);
    result.resolve("must not appear");
    await state.jobs.close();
    expect(state.store.data.voice[job!.id]!.cancelled).toBe(true);
    expect(state.store.data.voice[job!.id]!.applied).toBeUndefined();
    expect(state.store.data.threads[state.threadId]!.draft!.input).toBe("hello world");
    await expect(state.jobs.retry(state.threadId, job!.id)).rejects.toMatchObject({ status: 409 });
  });

  it("resumes queued audio after backend shutdown without turning cancellation into a failure", async () => {
    const transcribe = vi.fn(
      async (_audio: Buffer, _type: string, signal?: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const state = await fixture(transcribe);
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/webm",
      uploadQuery(),
      1000,
    );
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalled());
    await state.jobs.close();
    expect(state.store.data.voice[job!.id]!.job).toMatchObject({ status: "queued", error: null });
    const restartedStore = new UiStore(state.directory);
    await restartedStore.initialize();
    const restarted = new UiVoiceJobs(
      {
        ...state.ui,
        store: restartedStore,
        thread: (id: string) => restartedStore.data.threads[id]!,
      } as UiService,
      { ...state.voice, transcribe: async () => "recovered" },
    );
    fixtures.push({ directory: state.directory, jobs: restarted });
    await restarted.initialize();
    await vi.waitFor(() => expect(restartedStore.data.voice[job!.id]!.applied).toBe(true));
    expect(restartedStore.data.threads[state.threadId]!.draft!.input).toBe("recovered world");
  });

  it.each(["send", "steer"])(
    "retries a persisted applying %s with the same steering payload after a lost enqueue acknowledgement",
    async (mode) => {
      const state = await fixture();
      state.failNextEnqueue();
      const job = await state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/webm",
        uploadQuery(mode),
        1000,
      );
      await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.job.status).toBe("failed"));
      expect(state.store.data.threads[state.threadId]!.queue).toHaveLength(1);
      await expect(state.jobs.cancel(state.threadId)).rejects.toMatchObject({ status: 409 });
      await state.store.update((data) => {
        data.threads[state.threadId]!.draft = draft("new user typing", 99);
        data.voice[job!.id]!.job.status = "applying";
      });
      await state.jobs.close();
      const second = new UiVoiceJobs(state.ui, state.voice);
      fixtures.push({ directory: state.directory, jobs: second });
      await second.initialize();
      await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
      expect(state.voice.transcribe).toHaveBeenCalledTimes(1);
      expect(state.enqueue).toHaveBeenCalledTimes(2);
      const first = state.enqueue.mock.calls[0]![1],
        replay = state.enqueue.mock.calls[1]![1];
      expect(replay).toEqual(first);
      expect(replay.clientMessageId).toBe(`voice:${job!.id}`);
      expect(replay.deliveryMode).toBe("steer");
      expect(state.store.data.threads[state.threadId]!.queue).toHaveLength(1);
      expect(state.store.data.threads[state.threadId]!.draft!.input).toBe("new user typing");
    },
  );

  it.each(["send", "steer", "queue"])(
    "enqueues %s input once and clears only the consumed draft",
    async (mode) => {
      const state = await fixture();
      const job = await state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/mp4",
        uploadQuery(mode),
        1000,
      );
      await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
      expect(state.store.data.threads[state.threadId]!.queue).toMatchObject([
        { text: "voice world" },
      ]);
      expect(state.store.data.threads[state.threadId]!.draft).toBeNull();
      expect(state.enqueue.mock.calls[0]![1].deliveryMode).toBe(
        mode === "queue" ? undefined : "steer",
      );
    },
  );

  it.each(["send", "steer", "queue"])(
    "formats annotations in the UI language when voice is submitted as %s",
    async (mode) => {
      for (const language of ["ru", "en"] as const) {
        const state = await fixture();
        await state.store.update((data) => {
          data.uiLanguage = language;
          data.threads[state.threadId]!.draft!.annotations = [
            {
              id: "annotation",
              messageId: "answer",
              source: "agentMessage",
              quote: "First line\nSecond line",
              comment: "  Use this option.  ",
              startOffset: 0,
              endOffset: 22,
              createdAt: 1,
            },
          ];
        });
        const job = await state.jobs.create(
          state.threadId,
          Buffer.from("audio"),
          "audio/webm",
          uploadQuery(mode),
          1000,
        );
        await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
        expect(state.enqueue.mock.calls[0]![1].input).toBe(
          [
            "voice world",
            language === "ru"
              ? "## Аннотации к предыдущему ответу агента"
              : "## Annotations for the agent's previous response",
            language === "ru" ? "### Аннотация 1" : "### Annotation 1",
            language === "ru" ? "Выделенный текст:" : "Selected text:",
            "> First line\n> Second line",
            language === "ru" ? "Комментарий:" : "Comment:",
            "Use this option.",
          ].join("\n\n"),
        );
      }
    },
  );

  it.each(["send", "steer", "queue"])(
    "sends pasted text of a draft as metadata, not as its model-facing wrapper, in %s mode",
    async (mode) => {
      const state = await fixture();
      await state.store.update((data) => {
        data.threads[state.threadId]!.draft = {
          ...draft("hello world"),
          inlinePastes: [{ id: "paste", start: 6, end: 11 }],
          pasteBlocks: [{ id: "block", text: "long pasted content" }],
        };
      });
      const job = await state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/webm",
        uploadQuery(mode),
        1000,
      );
      await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
      expect(state.enqueue.mock.calls[0]![1]).toMatchObject({
        input: "voice world",
        inlinePastes: [{ id: "paste", start: 6, end: 11 }],
        pasteBlocks: [{ id: "block", text: "long pasted content" }],
      });
    },
  );

  it("steers the revised draft with its attachments when typing continues during transcription", async () => {
    const result = deferred<string>();
    const state = await fixture(vi.fn(() => result.promise));
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/webm",
      uploadQuery("steer"),
      1000,
    );
    await vi.waitFor(() => expect(state.voice.transcribe).toHaveBeenCalledTimes(1));
    const image = { id: "image", name: "screen.png", url: "data:image/png;base64,aW1hZ2U=" };
    const file = {
      id: "file",
      name: "notes.txt",
      path: "/private/notes.txt",
      size: 4,
      mediaType: "text/plain",
    };
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = {
        ...draft("New instruction", 11),
        images: [image],
        files: [file],
      };
    });
    result.resolve("voice");
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue.mock.calls[0]![1]).toMatchObject({
      input: "New instruction voice",
      images: [image.url],
      files: [file],
      deliveryMode: "steer",
      clientMessageId: `voice:${job!.id}`,
    });
    expect(state.store.data.threads[state.threadId]!.draft).toBeNull();
  });

  it("keeps failed audio for an explicit retry without making automatic inference calls", async () => {
    const transcribe = vi
      .fn(async () => "voice")
      .mockRejectedValueOnce(new VoiceServiceError("failed", "Local service unavailable"));
    const state = await fixture(transcribe);
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("audio"),
      "audio/webm",
      uploadQuery(),
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.job.status).toBe("failed"));
    expect(await readFile(state.store.data.voice[job!.id]!.audioPath, "utf8")).toBe("audio");
    expect(transcribe).toHaveBeenCalledTimes(1);
    await state.jobs.retry(state.threadId, job!.id);
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent upload retries and rejects changed recording intent", async () => {
    const result = deferred<string>();
    const state = await fixture(vi.fn(() => result.promise));
    const query = uploadQuery();
    const [one, two] = await Promise.all([
      state.jobs.create(state.threadId, Buffer.from("audio"), "audio/webm", query, 1000),
      state.jobs.create(state.threadId, Buffer.from("audio"), "audio/webm", query, 1000),
    ]);
    expect(one!.id).toBe(two!.id);
    await expect(
      state.jobs.create(state.threadId, Buffer.from("different"), "audio/webm", query, 1000),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      state.jobs.create(state.threadId, Buffer.from("audio"), "audio/webm", uploadQuery(), 1000),
    ).rejects.toMatchObject({ status: 409 });
    expect(await readdir(join(state.directory, "voice"))).toHaveLength(1);
    result.resolve("voice");
  });

  it("deduplicates repeated uploads by audio across mode, draft and selection changes, including legacy records", async () => {
    const state = await fixture();
    const audio = Buffer.from("same-recording");
    const uploadId = `voice-${randomUUID()}`;
    const job = await state.jobs.create(
      state.threadId,
      audio,
      "audio/webm;codecs=opus",
      {
        mode: "steer",
        clientUploadId: uploadId,
        selectionStart: "0",
        selectionEnd: "5",
        draftUpdatedAt: "10",
      },
      1500,
    );
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.voice.transcribe).toHaveBeenCalledTimes(1);
    expect(state.store.data.voice[job!.id]!.audioFingerprint).toEqual(expect.any(String));
    expect(state.store.data.voice[job!.id]!.fingerprint).toEqual(expect.any(String));

    const retryQuery = {
      mode: "send",
      clientUploadId: uploadId,
      selectionStart: "3",
      selectionEnd: "7",
      draftUpdatedAt: "999",
    };
    expect(
      await state.jobs.create(state.threadId, audio, "audio/webm", retryQuery, 1500),
    ).toBeNull();
    expect(state.voice.transcribe).toHaveBeenCalledTimes(1);

    // Legacy record written before audioFingerprint existed must still deduplicate via legacy fingerprint.
    await state.store.update((data) => {
      delete data.voice[job!.id]!.audioFingerprint;
    });
    expect(
      await state.jobs.create(state.threadId, audio, "audio/webm", retryQuery, 1500),
    ).toBeNull();
    expect(state.voice.transcribe).toHaveBeenCalledTimes(1);

    // Different audio with the same clientUploadId must still be rejected with 409.
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("other-recording"),
        "audio/webm",
        retryQuery,
        1500,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: "Voice upload ID was reused for a different recording",
    });
  });

  it("does not acknowledge audio when its metadata persistence fails", async () => {
    const state = await fixture();
    await state.jobs.initialize();
    vi.spyOn(state.store, "update").mockRejectedValueOnce(new Error("Metadata disk failed"));
    await expect(
      state.jobs.create(state.threadId, Buffer.from("audio"), "audio/mp4", uploadQuery(), 1000),
    ).rejects.toThrow("Metadata disk failed");
    expect(Object.values(state.store.data.voice)).toHaveLength(0);
    expect(await readdir(join(state.directory, "voice"))).toHaveLength(0);
    expect(state.voice.transcribe).not.toHaveBeenCalled();
  });

  it("rejects unknown modes, stale revisions, invalid selections and excessive recording durations", async () => {
    const state = await fixture();
    const query = uploadQuery();
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/webm",
        { ...query, mode: "unknown" },
        1000,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/webm",
        { ...query, draftUpdatedAt: "9" },
        1000,
      ),
    ).rejects.toMatchObject({ code: "draft_conflict" });
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("audio"),
        "audio/webm",
        { ...query, selectionEnd: "999" },
        1000,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      state.jobs.create(state.threadId, Buffer.from("audio"), "audio/webm", query, 300_001),
    ).rejects.toMatchObject({ status: 400 });
    expect(await readdir(join(state.directory, "voice"))).toHaveLength(0);
    expect(state.voice.transcribe).not.toHaveBeenCalled();
  });

  it("removes sendInput when voice jobs finish and cleans legacy sendInput in initialize() without breaking deduplication", async () => {
    const state = await fixture();
    const bigImage = "data:image/png;base64,aW1hZ2U=";
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = {
        ...draft("with image", 10),
        images: [{ id: "img-1", name: "photo.png", url: bigImage }],
      };
    });

    // 1. Seed pre-existing applied & cancelled records with legacy sendInput
    const legacyAppliedId = randomUUID();
    const legacyCancelledId = randomUUID();
    await state.store.update((data) => {
      data.voice[legacyAppliedId] = {
        job: {
          id: legacyAppliedId,
          threadId: state.threadId,
          mode: "send",
          status: "completed",
          createdAt: 1,
          startedAt: 1,
          audioDurationMs: 1000,
          estimatedTotalSeconds: 1,
          error: null,
          transcript: "old",
        },
        audioPath: join(state.directory, "voice", `${legacyAppliedId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        applied: true,
        sendInput: {
          input: "old",
          images: [bigImage],
          clientMessageId: `voice:${legacyAppliedId}`,
        },
      };
      data.voice[legacyCancelledId] = {
        job: {
          id: legacyCancelledId,
          threadId: state.threadId,
          mode: "steer",
          status: "failed",
          createdAt: 2,
          startedAt: 2,
          audioDurationMs: 1000,
          estimatedTotalSeconds: 1,
          error: "err",
        },
        audioPath: join(state.directory, "voice", `${legacyCancelledId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        cancelled: true,
        sendInput: {
          input: "cancelled",
          images: [bigImage],
          clientMessageId: `voice:${legacyCancelledId}`,
        },
      };
    });

    // 2. initialize() cleans legacy sendInput on already applied/cancelled records
    await state.jobs.initialize();
    expect(state.store.data.voice[legacyAppliedId]!.sendInput).toBeUndefined();
    expect(state.store.data.voice[legacyCancelledId]!.sendInput).toBeUndefined();

    // 3. New send job removes sendInput once applied while preserving uploadId deduplication
    const audio = Buffer.from("voice-with-image");
    const query = uploadQuery("steer");
    const job = await state.jobs.create(state.threadId, audio, "audio/webm", query, 1000);
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.store.data.voice[job!.id]!.sendInput).toBeUndefined();
    expect(state.store.data.threads[state.threadId]!.draft).toBeNull();
    expect(
      await state.jobs.create(
        state.threadId,
        audio,
        "audio/webm",
        { ...query, mode: "send", draftUpdatedAt: "999" },
        1000,
      ),
    ).toBeNull();

    // 4. Orphaned active record with sendInput is cancelled & cleaned in initialize()
    const orphanId = randomUUID();
    await state.store.update((data) => {
      data.voice[orphanId] = {
        job: {
          id: orphanId,
          threadId: "missing-thread",
          mode: "send",
          status: "applying",
          createdAt: 3,
          startedAt: 3,
          audioDurationMs: 1000,
          estimatedTotalSeconds: 1,
          error: null,
          transcript: "orphan",
        },
        audioPath: join(state.directory, "voice", `${orphanId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        sendInput: {
          input: "orphan",
          images: [bigImage],
          clientMessageId: `voice:${orphanId}`,
        },
      };
    });
    const restarted = new UiVoiceJobs(state.ui, state.voice);
    fixtures.push({ directory: state.directory, jobs: restarted });
    await restarted.initialize();
    expect(state.store.data.voice[orphanId]!.cancelled).toBe(true);
    expect(state.store.data.voice[orphanId]!.sendInput).toBeUndefined();
  });

  it("avoids deadlock when enqueue fails before queuing while still protecting queued/delivered voice messages", async () => {
    const state = await fixture();
    const bigImage = "data:image/png;base64,aW1hZ2U=";
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = {
        ...draft("hello world", 10),
        images: [{ id: "img-1", name: "photo.png", url: bigImage }],
      };
    });

    // 1. enqueue fails BEFORE persisting to thread.queue / thread.deliveries -> retry() still replays saved sendInput
    state.enqueue.mockRejectedValueOnce(new Error("Network offline"));
    const first = await state.jobs.create(
      state.threadId,
      Buffer.from("audio-1"),
      "audio/webm",
      uploadQuery("send"),
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[first!.id]!.job.status).toBe("failed"));
    expect(state.store.data.threads[state.threadId]!.queue).toHaveLength(0);
    expect(state.store.data.threads[state.threadId]!.deliveries).toEqual({});
    expect(state.store.data.voice[first!.id]!.sendInput).toMatchObject({
      images: [bigImage],
      clientMessageId: `voice:${first!.id}`,
    });

    await state.jobs.retry(state.threadId, first!.id);
    await vi.waitFor(() => expect(state.store.data.voice[first!.id]!.applied).toBe(true));
    expect(state.enqueue).toHaveBeenCalledTimes(2);
    expect(state.enqueue.mock.calls[1]![1]).toMatchObject({
      images: [bigImage],
      clientMessageId: `voice:${first!.id}`,
    });
    expect(state.store.data.threads[state.threadId]!.draft).toBeNull();

    // 2. Failed job with sendInput NOT in queue/deliveries -> cancel() succeeds (no 409 deadlock)
    state.enqueue.mockRejectedValueOnce(new Error("Router rebooting"));
    const second = await state.jobs.create(
      state.threadId,
      Buffer.from("audio-2"),
      "audio/webm",
      { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[second!.id]!.job.status).toBe("failed"));
    expect(state.store.data.voice[second!.id]!.sendInput).toBeDefined();

    await state.jobs.cancel(state.threadId);
    expect(state.store.data.voice[second!.id]!.cancelled).toBe(true);
    expect(state.store.data.voice[second!.id]!.sendInput).toBeUndefined();
    await expect(readFile(state.store.data.voice[second!.id]!.audioPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      state.events.some(
        (event) =>
          event.type === "voiceTranscription.removed" &&
          event.jobId === second!.id &&
          event.outcome === "cancelled",
      ),
    ).toBe(true);

    // 3. Failed job with sendInput NOT in queue/deliveries -> new create() retires it (no 409 deadlock)
    state.enqueue.mockRejectedValueOnce(new Error("Router rebooting again"));
    const third = await state.jobs.create(
      state.threadId,
      Buffer.from("audio-3"),
      "audio/webm",
      { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[third!.id]!.job.status).toBe("failed"));
    expect(state.store.data.voice[third!.id]!.sendInput).toBeDefined();

    const replacement = await state.jobs.create(
      state.threadId,
      Buffer.from("audio-4"),
      "audio/webm",
      { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
      1000,
    );
    expect(state.store.data.voice[third!.id]!.cancelled).toBe(true);
    expect(state.store.data.voice[third!.id]!.sendInput).toBeUndefined();
    await vi.waitFor(() => expect(state.store.data.voice[replacement!.id]!.applied).toBe(true));

    // 4. Failed job with sendInput THAT ACTUALLY reached queue/deliveries -> cancel() and create() return 409
    state.failNextEnqueue();
    const queued = await state.jobs.create(
      state.threadId,
      Buffer.from("audio-5"),
      "audio/webm",
      { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
      1000,
    );
    await vi.waitFor(() => expect(state.store.data.voice[queued!.id]!.job.status).toBe("failed"));

    await expect(state.jobs.cancel(state.threadId)).rejects.toMatchObject({
      status: 409,
      message: "Voice input is already being queued; manage its message in the queue",
    });
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("audio-6"),
        "audio/webm",
        { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
        1000,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: "Retry or reconcile the previous voice delivery before creating another",
    });

    // 5. Restart initialize() reconciles a failed record whose delivery is already accepted
    await state.store.update((data) => {
      const thread = data.threads[state.threadId]!;
      thread.queue = [];
      thread.deliveries[`voice:${queued!.id}`]!.accepted = true;
    });
    await state.jobs.close();
    const restarted = new UiVoiceJobs(state.ui, state.voice);
    fixtures.push({ directory: state.directory, jobs: restarted });
    await restarted.initialize();
    expect(state.store.data.voice[queued!.id]!.applied).toBe(true);
    expect(state.store.data.voice[queued!.id]!.job.status).toBe("completed");
    expect(state.store.data.voice[queued!.id]!.sendInput).toBeUndefined();
  });

  it("accepts draftUpdatedAt=none when thread.draft is a legacy empty object and still rejects non-empty drafts", async () => {
    const state = await fixture();
    // Non-empty draft with draftUpdatedAt=none still fails with 409 draft_conflict
    await expect(
      state.jobs.create(
        state.threadId,
        Buffer.from("conflict-audio"),
        "audio/webm",
        { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
        1000,
      ),
    ).rejects.toMatchObject({ code: "draft_conflict", status: 409 });

    // Legacy non-null empty draft with draftUpdatedAt=none succeeds and clears draft to null on apply
    await state.store.update((data) => {
      data.threads[state.threadId]!.draft = draft("", 777);
    });
    const job = await state.jobs.create(
      state.threadId,
      Buffer.from("legacy-empty-audio"),
      "audio/webm",
      { ...uploadQuery("send"), selectionStart: "0", selectionEnd: "0", draftUpdatedAt: "none" },
      1000,
    );
    expect(state.store.data.voice[job!.id]!.draftUpdatedAt).toBe(777);
    await vi.waitFor(() => expect(state.store.data.voice[job!.id]!.applied).toBe(true));
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.store.data.threads[state.threadId]!.draft).toBeNull();
  });
});
