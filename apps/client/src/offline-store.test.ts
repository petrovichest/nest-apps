import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkpointWorkerDraftText,
  discardConsumedLocalDraft,
  listPendingVoiceRecordings,
  loadBoardTaskDraft,
  loadLocalDraft,
  loadNewSessionDraft,
  loadPendingVoiceRecording,
  putOutboxMessage,
  putPendingVoiceRecording,
  saveBoardTaskDraft,
  saveLocalDraft,
  saveNewSessionDraft,
  connectionCacheKey,
  type OutboxMessage,
  type PendingVoiceRecording,
} from "./offline-store";

const settings = { baseUrl: "https://nest.test", token: "token" };
const draft = { input: "", images: [], goalMode: false, annotations: [] };

type Row = Record<string, unknown>;

/** Just enough of IndexedDB for the offline store; `refuseBlobs` mimics WebKit failing such writes. */
function installIndexedDb({ refuseBlobs }: { refuseBlobs: boolean }) {
  const keyPaths: Record<string, string> = {
    meta: "key",
    threads: "key",
    drafts: "key",
    outbox: "id",
    recordings: "id",
  };
  const stores = new Map(Object.keys(keyPaths).map((name) => [name, new Map<unknown, Row>()]));
  const holdsBlob = (value: unknown): boolean =>
    value instanceof Blob ||
    (typeof value === "object" && value !== null && Object.values(value).some(holdsBlob));
  const request = <T>(result: T) => {
    const target = Object.assign(new EventTarget(), {
      result,
      onsuccess: null as ((event: Event) => void) | null,
    });
    queueMicrotask(() => {
      const event = new Event("success");
      target.onsuccess?.(event);
      target.dispatchEvent(event);
    });
    return target;
  };
  vi.stubGlobal("indexedDB", {
    open: () =>
      request({
        transaction: () => {
          let refused = false;
          const writes: Array<() => void> = [];
          const transaction = Object.assign(new EventTarget(), {
            error: null,
            objectStore: (name: string) => ({
              put: (value: Row) => {
                if (refuseBlobs && holdsBlob(value)) refused = true;
                else
                  writes.push(() =>
                    stores.get(name)!.set(value[keyPaths[name]!], structuredClone(value)),
                  );
                return request(undefined);
              },
              get: (key: unknown) => request(stores.get(name)!.get(key)),
              getAll: () => request([...stores.get(name)!.values()]),
              delete: (key: unknown) => request(stores.get(name)!.delete(key)),
            }),
          });
          queueMicrotask(() =>
            queueMicrotask(() => {
              if (refused) transaction.dispatchEvent(new Event("abort"));
              else {
                for (const write of writes) write();
                transaction.dispatchEvent(new Event("complete"));
              }
            }),
          );
          return transaction;
        },
        close: () => undefined,
      }),
  });
  return stores;
}

function pendingRecording(audio: Blob, id = "recording"): PendingVoiceRecording {
  return {
    id,
    connectionKey: connectionCacheKey(settings),
    threadId: "thread",
    audio,
    durationMs: 1_000,
    mode: "send",
    selectionStart: 0,
    selectionEnd: 0,
    draftUpdatedAt: null,
    draft,
    localDraftUpdatedAt: 1,
    createdAt: 1,
    attempts: 0,
    lastError: null,
  };
}

const preparation = {
  phase: "creating" as const,
  threadId: null,
  thread: null,
  revision: 1,
};

describe("offline store recordings", () => {
  beforeEach(() => {
    vi.stubGlobal("Blob", NodeBlob);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a recording as bytes so a browser that refuses Blobs still saves it", async () => {
    installIndexedDb({ refuseBlobs: true });
    const recording = pendingRecording(new Blob(["voice"], { type: "audio/mp4" }));

    expect(await putPendingVoiceRecording(recording)).toBe(true);
    const loaded = await loadPendingVoiceRecording(recording.id);
    expect(loaded?.audio.type).toBe("audio/mp4");
    expect(await loaded?.audio.text()).toBe("voice");
    // A failed upload rewrites the record it read back.
    expect(await putPendingVoiceRecording({ ...loaded!, attempts: 1 })).toBe(true);
    expect(await listPendingVoiceRecordings(settings)).toHaveLength(1);
  });

  it("keeps a board task draft per project and drops it once the field is empty", async () => {
    const stores = installIndexedDb({ refuseBlobs: false });
    const task = {
      input: "Fix login",
      images: [{ id: "image", name: "shot.png", url: "data:image/png;base64,AA==" }],
      settings: { collaborationMode: "plan" as const, model: "gpt-b" },
    };
    await saveBoardTaskDraft(settings, "project", task);
    expect(await loadBoardTaskDraft(settings, "project")).toEqual(task);
    expect(await loadBoardTaskDraft(settings, "other")).toBeNull();
    await saveBoardTaskDraft(settings, "project", { input: "", images: [] });
    expect(await loadBoardTaskDraft(settings, "project")).toBeNull();
    expect(stores.get("drafts")!.size).toBe(0);
  });

  it("drops the local draft a voice message consumed, but not one edited since", async () => {
    installIndexedDb({ refuseBlobs: false });
    await saveLocalDraft(settings, "thread", draft, 5);
    await discardConsumedLocalDraft(settings, "thread", 5);
    expect(await loadLocalDraft(settings, "thread")).toBeNull();
    await saveLocalDraft(settings, "thread", { ...draft, input: "typed meanwhile" }, 6);
    await discardConsumedLocalDraft(settings, "thread", 5);
    expect(await loadLocalDraft(settings, "thread")).toMatchObject({ updatedAt: 6 });
    await discardConsumedLocalDraft(settings, "thread", null);
    expect(await loadLocalDraft(settings, "thread")).toMatchObject({ updatedAt: 6 });
  });

  it("saves and restores a new-session preparation with its recording", async () => {
    installIndexedDb({ refuseBlobs: true });
    const voiceSubmission = {
      recording: {
        id: "recording",
        audio: new Blob(["voice"], { type: "audio/webm" }),
        durationMs: 1_000,
        selection: { start: 0, end: 0 },
      },
      draft,
    };
    expect(
      await saveNewSessionDraft(settings, "project", draft, {
        ...preparation,
        voiceSubmission,
      }),
    ).toBe(true);
    const loaded = await loadNewSessionDraft(settings, "project");
    expect(await loaded?.voiceSubmission?.recording.audio.text()).toBe("voice");
    expect(loaded?.voiceSubmission?.recording.audio.type).toBe("audio/webm");
    // Opening the page saves the preparation it just read back.
    expect(
      await saveNewSessionDraft(settings, "project", draft, {
        ...preparation,
        voiceSubmission: loaded?.voiceSubmission,
      }),
    ).toBe(true);
  });

  it("recovers only newer text for the same unsent worker draft", async () => {
    installIndexedDb({ refuseBlobs: false });
    const worker = { ...preparation, workerId: "frontend", clientCreationId: "creation" };
    const save = (input: string, updatedAt: number) =>
      saveNewSessionDraft(settings, "project", { ...draft, input }, worker, updatedAt);
    const load = () => loadNewSessionDraft(settings, "project", worker.workerId);
    const checkpoint = (input: string, updatedAt: number) =>
      checkpointWorkerDraftText(settings, "project", worker.workerId, {
        input,
        updatedAt,
        clientCreationId: worker.clientCreationId,
      });
    await save("saved prefix", 10);
    checkpoint("saved prefix NOW", 11);
    expect(await load()).toMatchObject({ value: { input: "saved prefix NOW" }, updatedAt: 11 });
    expect(await loadNewSessionDraft(settings, "project")).toBeNull();
    expect(await loadNewSessionDraft(settings, "project", "backend")).toBeNull();
    expect(Object.keys(localStorage).join()).not.toContain(settings.token);
    await save("fresher IndexedDB draft", 12);
    checkpoint("older tab", 11);
    expect(await load()).toMatchObject({
      value: { input: "fresher IndexedDB draft" },
      updatedAt: 12,
    });
    await saveNewSessionDraft(
      settings,
      "project",
      draft,
      {
        ...worker,
        phase: "transferring",
        threadId: "accepted",
      },
      13,
    );
    checkpoint("old composer after outbox transfer", 14);
    await save("old composer after outbox transfer", 14);
    expect(await load()).toMatchObject({
      threadId: "accepted",
      value: { input: "" },
      updatedAt: 13,
    });
  });

  it("copies a Blob stored by an earlier version out of the database", async () => {
    const stores = installIndexedDb({ refuseBlobs: false });
    const legacy = pendingRecording(new Blob(["old"], { type: "audio/mp4" }));
    stores.get("recordings")!.set(legacy.id, legacy);

    const [loaded] = await listPendingVoiceRecordings(settings);
    expect(await loaded?.audio.text()).toBe("old");
    expect(loaded?.audio).not.toBe(legacy.audio);
  });

  it("hands out an earlier Blob that cannot be copied as it is instead of dropping it", async () => {
    const stores = installIndexedDb({ refuseBlobs: false });
    const unreadable = Object.assign(new Blob(["gone"], { type: "audio/mp4" }), {
      arrayBuffer: () => Promise.reject(new Error("unreadable")),
    });
    const legacy = pendingRecording(unreadable);
    stores.get("recordings")!.set(legacy.id, legacy);
    const key = `${connectionCacheKey(settings)}\0new-session:project`;
    stores.get("drafts")!.set(key, {
      key,
      connectionKey: connectionCacheKey(settings),
      projectId: "project",
      value: draft,
      ...preparation,
      voiceSubmission: {
        recording: {
          id: "recording",
          audio: unreadable,
          durationMs: 1,
          selection: { start: 0, end: 0 },
        },
        draft,
      },
      updatedAt: 1,
    });

    expect((await listPendingVoiceRecordings(settings))[0]?.audio).toBe(unreadable);
    expect((await loadPendingVoiceRecording(legacy.id))?.audio).toBe(unreadable);
    const loaded = await loadNewSessionDraft(settings, "project");
    expect(loaded?.voiceSubmission?.recording.audio).toBe(unreadable);
  });

  it("removes a saved earlier prefix draft when putOutboxMessage stages the completed message, while preserving newer edits", async () => {
    installIndexedDb({ refuseBlobs: false });
    const prefixDraft = {
      ...draft,
      input: "Длинное сообщение без",
    };
    const submittedDraft = {
      ...draft,
      input: "Длинное сообщение без последних трёх слов",
    };
    const outboxMessage = (id: string, input: string): OutboxMessage => ({
      id,
      connectionKey: connectionCacheKey(settings),
      threadId: "thread",
      input,
      images: [],
      files: [],
      goal: false,
      createdAt: 10,
      attempts: 0,
      lastError: null,
    });

    // Prefix R1 in IndexedDB is removed when completed message R2 is staged in outbox.
    await saveLocalDraft(settings, "thread", prefixDraft, 100);
    expect(
      await putOutboxMessage(outboxMessage("m1", submittedDraft.input), { draft: submittedDraft }),
    ).toBe(true);
    expect(await loadLocalDraft(settings, "thread")).toBeNull();

    // Exact match is also removed.
    await saveLocalDraft(settings, "thread", submittedDraft, 200);
    expect(
      await putOutboxMessage(outboxMessage("m2", submittedDraft.input), { draft: submittedDraft }),
    ).toBe(true);
    expect(await loadLocalDraft(settings, "thread")).toBeNull();

    // A newer draft typed beyond the submitted text is preserved.
    const newerDraft = {
      ...draft,
      input: "Длинное сообщение без последних трёх слов и новый хвост",
    };
    await saveLocalDraft(settings, "thread", newerDraft, 300);
    expect(
      await putOutboxMessage(outboxMessage("m3", submittedDraft.input), { draft: submittedDraft }),
    ).toBe(true);
    expect(await loadLocalDraft(settings, "thread")).toMatchObject({
      value: { input: newerDraft.input },
      updatedAt: 300,
    });
  });
});
