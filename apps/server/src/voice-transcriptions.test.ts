import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { QueuedMessage } from "@codexnest/protocol";

import { StateStore } from "./state/store";
import { TranscriptionError } from "./transcription";
import {
  insertTranscript,
  VoiceTranscriptionDraftConflictError,
  VoiceTranscriptionManager,
} from "./voice-transcriptions";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("VoiceTranscriptionManager", () => {
  it("preserves the original question reference through durable audio and transcript delivery", async () => {
    const { store } = await createStore("");
    let finish!: (text: string) => void;
    const transcribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const queue = queueMock(store);
    const projection = projectionMock();
    const manager = new VoiceTranscriptionManager({
      store,
      queue,
      projection,
      transcription: { transcribe },
    });
    const dismissUserInput = { turnId: "original-turn", itemId: "original-question" };
    try {
      const job = await manager.accept({
        threadId: "thread",
        clientUploadId: "voice-dismissal",
        mode: "queue",
        dismissUserInput,
        audio: Buffer.from("audio"),
        contentType: "audio/webm",
        audioDurationMs: 1000,
        estimatedTotalSeconds: 1,
        selectionStart: 0,
        selectionEnd: 0,
        expectedDraftUpdatedAt: store.view().threadMeta.thread!.draft?.updatedAt ?? null,
        timingProfile: null,
      });
      expect(job).toMatchObject({ dismissUserInput });
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
      const reopened = new StateStore(store.path);
      await reopened.load();
      expect(reopened.view().voiceTranscriptions?.thread).toMatchObject({ dismissUserInput });
      finish("Новое указание");
      await vi.waitFor(() =>
        expect(queue.enqueue).toHaveBeenCalledWith(
          "thread",
          "Новое указание",
          [],
          "voice-dismissal",
          expect.objectContaining({ dismissUserInput }),
        ),
      );
      await vi.waitFor(() =>
        expect(projection.removeVoiceTranscription).toHaveBeenCalledWith(
          "thread",
          "voice-dismissal",
          "send",
        ),
      );
    } finally {
      manager.stop();
    }
  });

  it("acknowledges durable audio before transcription and inserts the result into the draft", async () => {
    const { store, directory } = await createStore("Начало конец");
    let resolveTranscript: ((value: string) => void) | undefined;
    const transcribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    const projection = projectionMock();
    const manager = new VoiceTranscriptionManager({
      store,
      projection,
      transcription: { transcribe },
      queue: queueMock(store),
    });
    await manager.start();

    const job = await manager.accept({
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 2_000,
      estimatedTotalSeconds: 5,
      selectionStart: 7,
      selectionEnd: 7,
      expectedDraftUpdatedAt: store.snapshot().threadMeta.thread!.draft!.updatedAt,
      timingProfile: "local:test",
    });

    expect(job.status).toBe("queued");
    const stored = store.snapshot().voiceTranscriptions?.thread;
    expect(stored?.audioFile).toBe(`${job.id}.webm`);
    await expect(
      readFile(join(directory, "state.json.voice-transcriptions", `${job.id}.webm`), "utf8"),
    ).resolves.toBe("audio");
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    expect(store.snapshot().voiceTranscriptions?.thread?.status).toBe("transcribing");

    resolveTranscript?.("голос");
    await vi.waitFor(() => {
      expect(store.snapshot().voiceTranscriptions?.thread).toBeUndefined();
    });
    expect(store.snapshot().threadMeta.thread?.draft?.input).toBe("Начало голос конец");
    expect(store.snapshot().transcriptionTimings?.["local:test"]).toHaveLength(1);
    await expect(
      stat(join(directory, "state.json.voice-transcriptions", `${job.id}.webm`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(projection.removeVoiceTranscription).toHaveBeenCalledWith("thread", job.id, "draft");
  });

  it("deduplicates a repeated upload id before and after transcription", async () => {
    const { store } = await createStore("");
    let resolveTranscript: ((value: string) => void) | undefined;
    const transcribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe },
      queue: queueMock(store),
    });
    await manager.start();
    const input = {
      clientUploadId: "voice-upload",
      threadId: "thread",
      mode: "draft" as const,
      audio: Buffer.from("audio"),
      contentType: "audio/webm" as const,
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    };

    const first = await manager.accept(input);
    const duplicate = await manager.accept(input);
    expect(duplicate).toEqual(first);
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());

    resolveTranscript?.("готово");
    await vi.waitFor(() => expect(store.snapshot().voiceReceipts?.["voice-upload"]).toBeDefined());
    await expect(manager.accept(input)).resolves.toBeNull();
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it("keeps audio queued and schedules another attempt after a transient provider error", async () => {
    const { store, directory } = await createStore("");
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: {
        transcribe: vi.fn(async () => {
          throw new TranscriptionError("unavailable", "provider offline");
        }),
      },
      queue: queueMock(store),
    });
    await manager.start();
    const job = await manager.accept({
      clientUploadId: "retry-voice",
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });

    await vi.waitFor(() =>
      expect(store.snapshot().voiceTranscriptions?.thread).toMatchObject({
        status: "queued",
        attempts: 1,
        error: "provider offline",
        nextAttemptAt: expect.any(Number),
      }),
    );
    expect(manager.active("thread")).toBe(true);
    await expect(
      stat(join(directory, "state.json.voice-transcriptions", `${job.id}.webm`)),
    ).resolves.toMatchObject({ size: 5 });
    manager.stop();
  });

  it("fails a no-speech recording immediately without scheduling another attempt", async () => {
    const { store, directory } = await createStore("");
    const transcribe = vi.fn(async () => {
      throw new TranscriptionError("validation", "No speech was detected in the recording");
    });
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe },
      queue: queueMock(store),
    });
    await manager.start();
    const job = await manager.accept({
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });

    await vi.waitFor(() =>
      expect(store.snapshot().voiceTranscriptions?.thread).toMatchObject({
        status: "failed",
        attempts: 0,
        error: "No speech was detected in the recording",
      }),
    );
    expect(store.snapshot().voiceTranscriptions?.thread?.nextAttemptAt).toBeUndefined();
    expect(manager.active("thread")).toBe(false);
    expect(transcribe).toHaveBeenCalledOnce();
    await expect(
      stat(join(directory, "state.json.voice-transcriptions", `${job.id}.webm`)),
    ).resolves.toMatchObject({ size: 5 });
  });

  it("recovers an interrupted transcription from disk after restart", async () => {
    const { store } = await createStore("");
    const never = new Promise<string>(() => undefined);
    const first = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe: vi.fn(() => never) },
      queue: queueMock(store),
    });
    await first.start();
    await first.accept({
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });
    await vi.waitFor(() => {
      expect(store.snapshot().voiceTranscriptions?.thread?.status).toBe("transcribing");
    });
    first.stop();

    const recoveredTranscribe = vi.fn(async () => "после рестарта");
    const second = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe: recoveredTranscribe },
      queue: queueMock(store),
    });
    await second.start();

    await vi.waitFor(() => {
      expect(store.snapshot().voiceTranscriptions?.thread).toBeUndefined();
    });
    expect(recoveredTranscribe).toHaveBeenCalledOnce();
    expect(store.snapshot().threadMeta.thread?.draft?.input).toBe("после рестарта");
  });

  it("accepts recordings from other threads while processing them serially", async () => {
    const { store } = await createStore("");
    await store.update((state) => {
      state.threadMeta.other = { pinned: false, lastReadUpdatedAt: 0 };
    });
    const resolvers: Array<(value: string) => void> = [];
    const transcribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe },
      queue: queueMock(store),
    });
    await manager.start();

    await manager.accept({
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("first"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    await manager.accept({
      threadId: "other",
      mode: "draft",
      audio: Buffer.from("second"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });

    expect(Object.keys(store.snapshot().voiceTranscriptions ?? {}).sort()).toEqual([
      "other",
      "thread",
    ]);
    expect(transcribe).toHaveBeenCalledOnce();
    resolvers[0]?.("первая");
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
    resolvers[1]?.("вторая");
    await vi.waitFor(() => {
      expect(store.snapshot().voiceTranscriptions).toEqual({});
    });
    expect(store.snapshot().threadMeta.thread?.draft?.input).toBe("первая");
    expect(store.snapshot().threadMeta.other?.draft?.input).toBe("вторая");
  });

  it("queues an automatic result with the complete draft while the agent is running", async () => {
    const { store } = await createStore("Проверь");
    await store.update((state) => {
      state.threadMeta.thread!.draft!.images = [
        { id: "image", name: "shot.png", url: "data:image/png;base64,AA==" },
      ];
      state.threadMeta.thread!.draft!.goalMode = true;
      state.threadMeta.thread!.draft!.annotations = [
        {
          id: "annotation",
          messageId: "agent",
          source: "agentMessage",
          quote: "фрагмент",
          startOffset: 0,
          endOffset: 8,
          comment: "учти это",
          createdAt: 1,
        },
      ];
    });
    const queue = queueMock(store);
    const { enqueue } = queue;
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe: vi.fn(async () => "голос") },
      queue,
    });
    await manager.start();
    const updatedAt = store.snapshot().threadMeta.thread!.draft!.updatedAt;

    const job = await manager.accept({
      threadId: "thread",
      mode: "queue",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 7,
      selectionEnd: 7,
      expectedDraftUpdatedAt: updatedAt,
      timingProfile: null,
    });

    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    expect(enqueue).toHaveBeenCalledWith(
      "thread",
      expect.stringContaining("Проверь голос"),
      ["data:image/png;base64,AA=="],
      job.id,
      { goal: true, completeVoiceTranscriptionId: job.id },
    );
    expect(enqueue.mock.calls[0]?.[1]).toContain("## Annotations");
    expect(queue.sendNow).not.toHaveBeenCalled();
    expect(store.snapshot().voiceTranscriptions?.thread).toBeUndefined();
    expect(store.snapshot().threadMeta.thread?.draft).toBeUndefined();
  });

  it("steers a durable automatic result and leaves failed delivery in the queue", async () => {
    const { store } = await createStore("Проверь");
    const queue = queueMock(store);
    queue.sendNow.mockRejectedValueOnce(new Error("Turn already completed"));
    const projection = projectionMock();
    const onWarning = vi.fn();
    const manager = new VoiceTranscriptionManager({
      store,
      projection,
      transcription: { transcribe: vi.fn(async () => "голос") },
      queue,
      onWarning,
    });
    await manager.start();
    const updatedAt = store.snapshot().threadMeta.thread!.draft!.updatedAt;

    const job = await manager.accept({
      threadId: "thread",
      mode: "steer",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 7,
      selectionEnd: 7,
      expectedDraftUpdatedAt: updatedAt,
      timingProfile: null,
    });

    await vi.waitFor(() =>
      expect(projection.removeVoiceTranscription).toHaveBeenCalledWith("thread", job.id, "send"),
    );
    expect(queue.sendNow).toHaveBeenCalledWith("thread", job.id);
    expect(store.snapshot().messageQueues?.thread?.[0]?.text).toBe("Проверь голос");
    expect(onWarning).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Turn already completed" }),
      "Voice steering failed; the message remains in the queue",
    );
  });

  it("keeps a failed job and its audio visible but unlocks the thread", async () => {
    const { store, directory } = await createStore("");
    const projection = projectionMock();
    const manager = new VoiceTranscriptionManager({
      store,
      projection,
      transcription: { transcribe: vi.fn(async () => Promise.reject(new Error("STT failed"))) },
      queue: queueMock(store),
    });
    await manager.start();
    const job = await manager.accept({
      threadId: "thread",
      mode: "draft",
      audio: Buffer.from("audio"),
      contentType: "audio/webm",
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      selectionStart: 0,
      selectionEnd: 0,
      expectedDraftUpdatedAt: null,
      timingProfile: null,
    });

    await vi.waitFor(() => {
      expect(store.snapshot().voiceTranscriptions?.thread?.status).toBe("failed");
    });
    expect(manager.active("thread")).toBe(false);
    expect(store.snapshot().voiceTranscriptions?.thread?.error).toBe("STT failed");
    await expect(
      stat(join(directory, "state.json.voice-transcriptions", `${job.id}.webm`)),
    ).resolves.toMatchObject({ size: 5 });
  });

  it("accepts expectedDraftUpdatedAt=null when a legacy empty draft object exists and rejects non-empty drafts", async () => {
    const { store } = await createStore("");
    await store.update((state) => {
      state.threadMeta.thread!.draft = {
        input: "non-empty",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 500,
      };
    });
    const queue = queueMock(store);
    const manager = new VoiceTranscriptionManager({
      store,
      projection: projectionMock(),
      transcription: { transcribe: vi.fn(async () => "голос") },
      queue,
    });
    await manager.start();
    try {
      await expect(
        manager.accept({
          threadId: "thread",
          mode: "send",
          audio: Buffer.from("audio-conflict"),
          contentType: "audio/webm",
          audioDurationMs: 1_000,
          estimatedTotalSeconds: 1,
          selectionStart: 0,
          selectionEnd: 0,
          expectedDraftUpdatedAt: null,
          timingProfile: null,
        }),
      ).rejects.toBeInstanceOf(VoiceTranscriptionDraftConflictError);

      await store.update((state) => {
        state.threadMeta.thread!.draft = {
          input: "",
          images: [],
          goalMode: false,
          annotations: [],
          updatedAt: 501,
        };
      });

      const job = await manager.accept({
        threadId: "thread",
        mode: "send",
        audio: Buffer.from("audio-legacy-empty"),
        contentType: "audio/webm",
        audioDurationMs: 1_000,
        estimatedTotalSeconds: 1,
        selectionStart: 0,
        selectionEnd: 0,
        expectedDraftUpdatedAt: null,
        timingProfile: null,
      });
      expect(job).not.toBeNull();
      await vi.waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
      expect(store.snapshot().threadMeta.thread?.draft).toBeUndefined();
    } finally {
      manager.stop();
    }
  });
});

describe("insertTranscript", () => {
  it("rebases surviving pasted ranges around a voice insertion and retains cards", () => {
    const pasteBlocks = [{ id: "block", text: "a\nb" }];
    const result = insertTranscript(
      {
        input: "abcdef",
        inlinePastes: [{ id: "paste", start: 0, end: 6 }],
        pasteBlocks,
        images: [],
        goalMode: false,
        annotations: [],
      },
      3,
      3,
      "spoken",
    );
    expect(result.input).toBe("abc spoken def");
    expect(result.inlinePastes).toEqual([
      { id: "paste", start: 0, end: 3 },
      { id: "paste", start: 11, end: 14 },
    ]);
    expect(result.pasteBlocks).toEqual(pasteBlocks);
  });
  it("preserves spacing and the goal input limit", () => {
    expect(
      insertTranscript(
        { input: "до после", images: [], goalMode: false, annotations: [] },
        3,
        3,
        "текст",
      ).input,
    ).toBe("до текст после");
    expect(
      insertTranscript(
        { input: "x".repeat(3_999), images: [], goalMode: true, annotations: [] },
        3_999,
        3_999,
        "long",
      ).input,
    ).toHaveLength(4_000);
  });
});

async function createStore(input: string) {
  const directory = await mkdtemp(join(tmpdir(), "codexnest-voice-test-"));
  directories.push(directory);
  const store = new StateStore(join(directory, "state.json"));
  await store.load();
  await store.update((state) => {
    state.threadMeta.thread = {
      pinned: false,
      lastReadUpdatedAt: 0,
      ...(input
        ? {
            draft: {
              input,
              images: [],
              goalMode: false,
              annotations: [],
              updatedAt: Date.now(),
            },
          }
        : {}),
    };
  });
  return { store, directory };
}

function projectionMock() {
  return {
    publishVoiceTranscription: vi.fn(),
    removeVoiceTranscription: vi.fn(),
  };
}

function queueMock(store: StateStore) {
  return {
    enqueue: vi.fn(
      async (
        threadId: string,
        text: string,
        images: string[],
        messageId: string,
        options: { goal?: boolean; completeVoiceTranscriptionId?: string },
      ): Promise<QueuedMessage> => {
        const message: QueuedMessage = {
          id: messageId,
          threadId,
          text,
          images,
          ...(options.goal ? { goal: true } : {}),
          createdAt: Date.now(),
          status: "queued",
        };
        await store.update((state) => {
          state.messageQueues ??= {};
          (state.messageQueues[threadId] ??= []).push(message);
          const meta = state.threadMeta[threadId];
          if (meta) delete meta.draft;
          if (
            options.completeVoiceTranscriptionId &&
            state.voiceTranscriptions?.[threadId]?.id === options.completeVoiceTranscriptionId
          ) {
            delete state.voiceTranscriptions[threadId];
          }
        });
        return message;
      },
    ),
    sendNow: vi.fn(async () => "turn"),
  };
}
