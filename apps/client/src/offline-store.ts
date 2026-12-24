import { application } from "./application";
import { pastedText, type PastedText } from "@codexnest/protocol";
import type {
  AppSnapshot,
  AsyncQuestionReference,
  UserInputReply,
  SessionSettings,
  PlanImplementationMode,
  ThreadDetail,
  ThreadDraft,
  ThreadDraftImage,
  ThreadGoal,
  ThreadFileAttachment,
  ThreadSummary,
  UpdateThreadDraftRequest,
  VoiceTranscriptionMode,
  UserInputVoiceTarget,
  UpdateUserInputDraftRequest,
  WorkerSessionSummary,
} from "@codexnest/protocol";

import { subtractSubmittedDraft } from "./composer-draft";
import type { ConnectionSettings } from "./storage";

const DATABASE_NAME = `${application.storagePrefix}-offline`;
const DATABASE_VERSION = 1;
const THREAD_CACHE_LIMIT_BYTES = 250 * 1024 * 1024;
const THREAD_CACHE_CLEANUP_INTERVAL_MS = 30_000;

const META_STORE = "meta";
const THREAD_STORE = "threads";
const DRAFT_STORE = "drafts";
const OUTBOX_STORE = "outbox";
const RECORDING_STORE = "recordings";

export type CachedMeta = {
  snapshot: AppSnapshot | null;
  goals: Record<string, ThreadGoal | null>;
  updatedAt: number;
};

type CachedThread = {
  key: string;
  connectionKey: string;
  threadId: string;
  detail: ThreadDetail;
  accessedAt: number;
  bytes: number;
  formatVersion?: number;
};

export type LocalDraft = {
  key: string;
  connectionKey: string;
  threadId: string;
  value: UpdateThreadDraftRequest;
  updatedAt: number;
};

export type LocalNewSessionDraft = {
  key: string;
  connectionKey: string;
  projectId: string;
  workerId?: string;
  selectedWorkerId?: string;
  selectedWorkerSession?: WorkerSessionSummary;
  clientCreationId?: string;
  value: UpdateThreadDraftRequest;
  phase?: "creating" | "transferring";
  threadId?: string | null;
  thread?: ThreadSummary | null;
  threadDraftUpdatedAt?: number | null;
  revision?: number;
  settings?: SessionSettings;
  submission?: NewSessionSubmission;
  voiceSubmission?: NewSessionVoiceSubmission;
  sharedDraftUpdatedAt?: number;
  attachments?: NewSessionAttachment[];
  updatedAt: number;
};

export type NewSessionAttachment<FileData = Blob> = {
  attachment: ThreadFileAttachment;
  file: FileData;
};

type StoredNewSessionDraft = Omit<LocalNewSessionDraft, "attachments" | "voiceSubmission"> & {
  attachments?: NewSessionAttachment<Blob | StoredBlob>[];
  voiceSubmission?: NewSessionVoiceSubmission<Blob | StoredBlob>;
};

export type NewSessionVoiceSubmission<Audio = Blob> = {
  recording: {
    id: string;
    audio: Audio;
    durationMs: number;
    selection: { start: number; end: number };
  };
  draft: UpdateThreadDraftRequest;
  draftUpdatedAt?: number | null;
  deliveryError?: { message: string; retryable: boolean };
};

export type NewSessionSubmission = {
  id: string;
  intent: "queue" | "immediate";
  input: string;
  draft: UpdateThreadDraftRequest;
  /** The submitted draft has been separated from the next composer draft. */
  staged?: boolean;
  deliveryError?: { message: string; retryable: boolean };
};

export type OutboxMessage = PastedText & {
  deliveryMode?: "steer" | "queue";
  steerTurnId?: string;
  draftUpdatedAt?: number | null;
  projectDraft?: { projectId: string; updatedAt: number };
  id: string;
  connectionKey: string;
  threadId: string;
  input: string;
  images: string[];
  files?: ThreadFileAttachment[];
  goal: boolean;
  planImplementationMode?: PlanImplementationMode;
  createdAt: number;
  attempts: number;
  lastError: string | null;
  retryable?: boolean;
  accepted?: boolean;
  replyToAsyncQuestion?: AsyncQuestionReference;
  replyToUserInput?: UserInputReply;
  dismissUserInput?: AsyncQuestionReference;
  userInputSubmission?: {
    draftKey: string;
    draft: UpdateUserInputDraftRequest;
    recordingIds: string[];
  };
};

export type MessageDraftSource = {
  draft: UpdateThreadDraftRequest;
  projectId?: string;
  workerId?: string;
};

export type PendingVoiceRecording = {
  id: string;
  connectionKey: string;
  threadId: string;
  /** The persisted new-session preparation owns recovery until server acceptance. */
  newSessionProjectId?: string;
  audio: Blob;
  durationMs: number;
  mode: VoiceTranscriptionMode;
  userInput?: UserInputVoiceTarget;
  dismissUserInput?: AsyncQuestionReference;
  selectionStart: number;
  selectionEnd: number;
  draftUpdatedAt: number | null;
  draft: UpdateThreadDraftRequest;
  localDraftUpdatedAt: number;
  serverDraftUpdatedAt?: number | null;
  createdAt: number;
  attempts: number;
  lastError: string | null;
  lastErrorCode?: string | null;
};

let cleanupStartedAt = 0;

/**
 * WebKit can silently fail a transaction that stores a Blob, or one that was read back from
 * IndexedDB. Local attachments and voice recordings are kept as bytes and rebuilt on read.
 * Records written before this hold the Blob itself; it is copied out of the database when read,
 * and handed out unchanged when that copy fails, so a stored recording is never dropped.
 */
type StoredBlob = { data: ArrayBuffer; type: string };

async function storedBlob(blob: Blob): Promise<StoredBlob> {
  return { data: await blob.arrayBuffer(), type: blob.type };
}

async function restoredBlob(stored: Blob | StoredBlob): Promise<Blob> {
  if (!(stored instanceof Blob)) return new Blob([stored.data], { type: stored.type });
  try {
    return new Blob([await stored.arrayBuffer()], { type: stored.type });
  } catch {
    return stored;
  }
}

export function connectionCacheKey(settings: ConnectionSettings): string {
  return `${settings.baseUrl.replace(/\/+$/u, "")}\0${tokenFingerprint(settings.token)}`;
}

export async function loadCachedMeta(settings: ConnectionSettings): Promise<CachedMeta | null> {
  return readValue<CachedMeta>(META_STORE, connectionCacheKey(settings));
}

export async function saveCachedMeta(
  settings: ConnectionSettings,
  snapshot: AppSnapshot | null,
  goals: Record<string, ThreadGoal | null>,
): Promise<void> {
  await writeValue(META_STORE, {
    key: connectionCacheKey(settings),
    snapshot,
    goals,
    updatedAt: Date.now(),
  });
}

export async function loadCachedThread(
  settings: ConnectionSettings,
  threadId: string,
): Promise<ThreadDetail | null> {
  const key = scopedKey(connectionCacheKey(settings), threadId);
  const cached = await readValue<CachedThread>(THREAD_STORE, key);
  if (!cached) return null;
  void writeValue(THREAD_STORE, { ...cached, accessedAt: Date.now() });
  if (cached.formatVersion === 2) return cached.detail;
  const detail = lightweightCachedDetail(cached.detail);
  void saveCachedThread(settings, detail);
  return detail;
}

export async function saveCachedThread(
  settings: ConnectionSettings,
  detail: ThreadDetail,
): Promise<boolean> {
  const connectionKey = connectionCacheKey(settings);
  const serialized = JSON.stringify(detail);
  const cached = {
    key: scopedKey(connectionKey, detail.summary.id),
    connectionKey,
    threadId: detail.summary.id,
    detail,
    accessedAt: Date.now(),
    bytes: new Blob([serialized]).size,
    formatVersion: 2,
  } satisfies CachedThread;
  const confirmed = cachedUserMessageIds(detail);
  const saved = await writeTransaction([THREAD_STORE, OUTBOX_STORE], (transaction) => {
    transaction.objectStore(THREAD_STORE).put(cached);
    const outbox = transaction.objectStore(OUTBOX_STORE);
    const cursor = outbox.openCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      const message = entry.value as OutboxMessage;
      if (
        message.connectionKey === connectionKey &&
        message.threadId === detail.summary.id &&
        message.accepted &&
        confirmed.has(message.id)
      )
        entry.delete();
      entry.continue();
    };
  });
  void cleanupThreadCache();
  return saved;
}

function lightweightCachedDetail(detail: ThreadDetail): ThreadDetail {
  return {
    ...detail,
    turns: detail.turns.map((turn) => ({
      ...turn,
      itemsLoaded: false,
      items: turn.items.filter(
        (item) =>
          item.type !== "reasoning" &&
          item.type !== "command" &&
          item.type !== "fileChange" &&
          item.type !== "tool",
      ),
    })),
  };
}

export async function deleteCachedThread(
  settings: ConnectionSettings,
  threadId: string,
): Promise<void> {
  await deleteValue(THREAD_STORE, scopedKey(connectionCacheKey(settings), threadId));
}

export async function loadLocalDraft(
  settings: ConnectionSettings,
  threadId: string,
): Promise<LocalDraft | null> {
  return readValue<LocalDraft>(DRAFT_STORE, scopedKey(connectionCacheKey(settings), threadId));
}

export async function saveLocalDraft(
  settings: ConnectionSettings,
  threadId: string,
  value: UpdateThreadDraftRequest,
  updatedAt = Date.now(),
): Promise<LocalDraft | null> {
  const draft: LocalDraft = {
    key: scopedKey(connectionCacheKey(settings), threadId),
    connectionKey: connectionCacheKey(settings),
    threadId,
    value,
    updatedAt,
  };
  return (await writeValue(DRAFT_STORE, draft)) ? draft : null;
}

export async function deleteLocalDraft(
  settings: ConnectionSettings,
  threadId: string,
): Promise<void> {
  await deleteValue(DRAFT_STORE, scopedKey(connectionCacheKey(settings), threadId));
}

/** The server took a confirmed draft into a voice message; a copy edited since is another draft. */
export async function discardConsumedLocalDraft(
  settings: ConnectionSettings,
  threadId: string,
  confirmedUpdatedAt: number | null,
): Promise<void> {
  const current = await loadLocalDraft(settings, threadId);
  if (current && current.updatedAt === confirmedUpdatedAt)
    await deleteValue(DRAFT_STORE, current.key);
}

type WorkerDraftCheckpoint = PastedText & {
  clientCreationId: string;
  updatedAt: number;
  input: string;
};

function workerDraftCheckpointKey(
  settings: ConnectionSettings,
  projectId: string,
  workerId: string,
) {
  return `${application.storagePrefix}.worker-draft:${scopedKey(
    connectionCacheKey(settings),
    newSessionScopeKey(projectId, workerId),
  )}`;
}

function readWorkerDraftCheckpoint(key: string): WorkerDraftCheckpoint | null {
  try {
    const checkpoint: WorkerDraftCheckpoint | null = JSON.parse(
      localStorage.getItem(key) ?? "null",
    );
    return checkpoint &&
      typeof checkpoint.input === "string" &&
      typeof checkpoint.clientCreationId === "string" &&
      Number.isFinite(checkpoint.updatedAt)
      ? checkpoint
      : null;
  } catch {
    return null;
  }
}

export function checkpointWorkerDraftText(
  settings: ConnectionSettings,
  projectId: string,
  workerId: string,
  checkpoint: WorkerDraftCheckpoint,
): void {
  const key = workerDraftCheckpointKey(settings, projectId, workerId);
  try {
    if ((readWorkerDraftCheckpoint(key)?.updatedAt ?? 0) < checkpoint.updatedAt) {
      localStorage.setItem(key, JSON.stringify(checkpoint));
    }
  } catch {
    // IndexedDB is still the primary store.
  }
}

export async function loadNewSessionDraft(
  settings: ConnectionSettings,
  projectId: string,
  workerId?: string,
): Promise<LocalNewSessionDraft | null> {
  const draft = await readValue<StoredNewSessionDraft>(
    DRAFT_STORE,
    scopedKey(connectionCacheKey(settings), newSessionScopeKey(projectId, workerId)),
  );
  // A missing preparation can mean the outbox already took ownership.
  if (!draft) return null;
  const { attachments, voiceSubmission: voice, ...base } = draft;
  const checkpoint =
    workerId && !draft.submission && !voice && !draft.threadId
      ? readWorkerDraftCheckpoint(workerDraftCheckpointKey(settings, projectId, workerId))
      : null;
  if (
    checkpoint &&
    checkpoint.clientCreationId === draft.clientCreationId &&
    checkpoint.updatedAt > draft.updatedAt
  ) {
    base.updatedAt = checkpoint.updatedAt;
    base.value = {
      ...base.value,
      input: checkpoint.input,
      inlinePastes: checkpoint.inlinePastes,
      pasteBlocks: checkpoint.pasteBlocks,
    };
  }
  return {
    ...base,
    ...(attachments
      ? {
          attachments: await Promise.all(
            attachments.map(async ({ attachment, file }) => ({
              attachment,
              file: await restoredBlob(file),
            })),
          ),
        }
      : {}),
    ...(voice
      ? {
          voiceSubmission: {
            ...voice,
            recording: { ...voice.recording, audio: await restoredBlob(voice.recording.audio) },
          },
        }
      : {}),
  };
}

export async function saveNewSessionDraft(
  connectionSettings: ConnectionSettings,
  projectId: string,
  value: UpdateThreadDraftRequest,
  preparation: {
    workerId?: string;
    selectedWorkerId?: string;
    selectedWorkerSession?: WorkerSessionSummary;
    clientCreationId?: string;
    phase: "creating" | "transferring";
    threadId: string | null;
    thread: ThreadSummary | null;
    threadDraftUpdatedAt?: number | null;
    revision: number;
    settings?: SessionSettings;
    submission?: NewSessionSubmission;
    voiceSubmission?: NewSessionVoiceSubmission;
    sharedDraftUpdatedAt?: number;
    attachments?: NewSessionAttachment[];
  },
  updatedAt = Date.now(),
): Promise<boolean> {
  const connectionKey = connectionCacheKey(connectionSettings);
  const draft: LocalNewSessionDraft = {
    key: scopedKey(connectionKey, newSessionScopeKey(projectId, preparation.workerId)),
    connectionKey,
    projectId,
    value,
    ...preparation,
    updatedAt,
  };
  try {
    const { attachments, voiceSubmission: voice, ...base } = draft;
    const stored: StoredNewSessionDraft = {
      ...base,
      ...(attachments
        ? {
            attachments: await Promise.all(
              attachments.map(async ({ attachment, file }) => ({
                attachment,
                file: await storedBlob(file),
              })),
            ),
          }
        : {}),
      ...(voice
        ? {
            voiceSubmission: {
              ...voice,
              recording: { ...voice.recording, audio: await storedBlob(voice.recording.audio) },
            },
          }
        : {}),
    };
    const workerId = preparation.workerId;
    if (!workerId) return await writeValue(DRAFT_STORE, stored);

    const saved = await writeTransaction([DRAFT_STORE], (transaction) => {
      const drafts = transaction.objectStore(DRAFT_STORE);
      if (stored.submission || stored.voiceSubmission || stored.threadId) {
        drafts.put(stored);
        return;
      }
      const request = drafts.get(stored.key);
      request.addEventListener("success", () => {
        const current = request.result as StoredNewSessionDraft | undefined;
        if (
          current &&
          (current.updatedAt > stored.updatedAt ||
            (current.clientCreationId === stored.clientCreationId && current.threadId))
        )
          return;
        drafts.put(stored);
      });
    });
    if (saved) {
      const key = workerDraftCheckpointKey(connectionSettings, projectId, workerId);
      const checkpoint = readWorkerDraftCheckpoint(key);
      if (
        checkpoint &&
        checkpoint.clientCreationId === stored.clientCreationId &&
        checkpoint.updatedAt <= stored.updatedAt
      ) {
        try {
          localStorage.removeItem(key);
        } catch {
          // A leftover checkpoint cannot supersede this IndexedDB revision.
        }
      }
    }
    return saved;
  } catch {
    return false;
  }
}

export async function deleteNewSessionDraft(
  settings: ConnectionSettings,
  projectId: string,
  workerId?: string,
): Promise<void> {
  await deleteValue(
    DRAFT_STORE,
    scopedKey(connectionCacheKey(settings), newSessionScopeKey(projectId, workerId)),
  );
}

/** An unsent board task: the text, pictures and settings of its task field. */
export type BoardTaskDraft = PastedText & {
  input: string;
  images: ThreadDraftImage[];
  settings?: SessionSettings;
  workerId?: string;
};

type LocalBoardTaskDraft = {
  key: string;
  connectionKey: string;
  projectId: string;
  value: BoardTaskDraft;
  updatedAt: number;
};

export async function loadBoardTaskDraft(
  settings: ConnectionSettings,
  projectId: string,
): Promise<BoardTaskDraft | null> {
  const draft = await readValue<LocalBoardTaskDraft>(
    DRAFT_STORE,
    boardTaskDraftKey(connectionCacheKey(settings), projectId),
  );
  return draft?.value ?? null;
}

/** An empty field removes the draft. */
export async function saveBoardTaskDraft(
  settings: ConnectionSettings,
  projectId: string,
  value: BoardTaskDraft,
): Promise<void> {
  const connectionKey = connectionCacheKey(settings);
  const key = boardTaskDraftKey(connectionKey, projectId);
  if (
    !value.input &&
    !value.images.length &&
    !value.pasteBlocks?.length &&
    !value.settings &&
    !value.workerId
  ) {
    await deleteValue(DRAFT_STORE, key);
    return;
  }
  await writeValue(DRAFT_STORE, {
    key,
    connectionKey,
    projectId,
    value,
    updatedAt: Date.now(),
  } satisfies LocalBoardTaskDraft);
}

export async function confirmLocalDraft(
  settings: ConnectionSettings,
  threadId: string,
  confirmed: ThreadDraft | null,
  localUpdatedAt: number,
): Promise<void> {
  const current = await loadLocalDraft(settings, threadId);
  if (!current || current.updatedAt !== localUpdatedAt) return;
  if (
    confirmed &&
    (confirmed.input ||
      confirmed.pasteBlocks?.length ||
      confirmed.images.length ||
      (confirmed.files?.length ?? 0) > 0 ||
      confirmed.goalMode ||
      confirmed.annotations.length)
  ) {
    await saveLocalDraft(
      settings,
      threadId,
      {
        input: confirmed.input,
        ...pastedText(confirmed),
        images: confirmed.images,
        ...(confirmed.files?.length ? { files: confirmed.files } : {}),
        goalMode: confirmed.goalMode,
        annotations: confirmed.annotations,
      },
      confirmed.updatedAt,
    );
    return;
  }
  await deleteValue(DRAFT_STORE, current.key);
}

export function outboxMessageIntent(value: OutboxMessage): string {
  return JSON.stringify([
    value.connectionKey,
    value.threadId,
    value.input,
    value.images,
    value.files ?? [],
    value.goal,
    value.replyToAsyncQuestion,
    value.replyToUserInput,
    value.dismissUserInput,
    pastedText(value),
    value.planImplementationMode,
    value.userInputSubmission,
    value.projectDraft,
    ...(value.draftUpdatedAt !== undefined ? [value.draftUpdatedAt] : []),
    ...(value.deliveryMode !== undefined ? [value.deliveryMode] : []),
  ]);
}

export async function putOutboxMessage(
  message: OutboxMessage,
  source?: MessageDraftSource,
): Promise<boolean> {
  return writeTransaction([OUTBOX_STORE, DRAFT_STORE], (transaction) => {
    const outbox = transaction.objectStore(OUTBOX_STORE);
    const existing = outbox.get(message.id);
    existing.onsuccess = () => {
      const previous = existing.result as OutboxMessage | undefined;
      if (previous && outboxMessageIntent(previous) !== outboxMessageIntent(message))
        transaction.abort();
      else outbox.put(message);
    };
    if (!source) return;
    const drafts = transaction.objectStore(DRAFT_STORE);
    const key = source.projectId
      ? scopedKey(message.connectionKey, newSessionScopeKey(source.projectId, source.workerId))
      : scopedKey(message.connectionKey, message.threadId);
    const request = drafts.get(key);
    request.onsuccess = () => {
      const current = request.result as LocalDraft | StoredNewSessionDraft | undefined;
      if (!current) return;
      if (source.projectId) {
        const preparation = current as StoredNewSessionDraft;
        if (preparation.submission?.id !== message.id) return;
        // The URL can switch to this thread immediately after this transaction. Keep
        // the next composer draft at that URL, even if the HTTP acknowledgement is lost.
        if (preparation.submission.staged) {
          const targetKey = scopedKey(message.connectionKey, message.threadId);
          const target = drafts.get(targetKey);
          target.onsuccess = () => {
            const existing = target.result as LocalDraft | undefined;
            if (existing && existing.updatedAt > preparation.updatedAt) return;
            drafts.put({
              key: targetKey,
              connectionKey: message.connectionKey,
              threadId: message.threadId,
              value: preparation.value,
              updatedAt: Math.max(Date.now(), preparation.updatedAt),
            } satisfies LocalDraft);
          };
        }
        delete preparation.submission;
        drafts.put(preparation);
      } else if (!draftHasContent(subtractSubmittedDraft(current.value, source.draft))) {
        drafts.delete(key);
      }
    };
  });
}

function draftHasContent(draft: UpdateThreadDraftRequest): boolean {
  return Boolean(
    draft.input ||
    draft.pasteBlocks?.length ||
    draft.images.length ||
    draft.files?.length ||
    draft.goalMode ||
    draft.annotations.length,
  );
}

function cachedUserMessageIds(detail: ThreadDetail): Set<string> {
  return new Set(
    detail.turns.flatMap((turn) =>
      turn.items
        .filter(
          (item) =>
            item.type === "userMessage" &&
            (item.deliveryReceipt?.version === 1 || item.deliveryReceipt?.version === 0) &&
            item.deliveryReceipt.clientId === item.id &&
            item.deliveryReceipt.threadId === detail.summary.id &&
            item.deliveryReceipt.turnId === turn.id,
        )
        .map((item) => item.id),
    ),
  );
}

/** Keep an accepted fallback until the canonical message is safely in the history cache. */
export async function acknowledgeOutboxMessage(message: OutboxMessage): Promise<boolean> {
  return writeTransaction([THREAD_STORE, OUTBOX_STORE], (transaction) => {
    const outbox = transaction.objectStore(OUTBOX_STORE);
    const request = transaction
      .objectStore(THREAD_STORE)
      .get(scopedKey(message.connectionKey, message.threadId));
    request.onsuccess = () => {
      const cached = request.result as CachedThread | undefined;
      if (cached && cachedUserMessageIds(cached.detail).has(message.id)) outbox.delete(message.id);
      else outbox.put({ ...message, accepted: true, lastError: null, retryable: undefined });
    };
  });
}

export async function listOutboxMessages(settings: ConnectionSettings): Promise<OutboxMessage[]> {
  return (await readAll<OutboxMessage>(OUTBOX_STORE))
    .filter((message) => message.connectionKey === connectionCacheKey(settings))
    .sort((left, right) => left.createdAt - right.createdAt);
}

export async function deleteOutboxMessage(id: string): Promise<void> {
  await deleteValue(OUTBOX_STORE, id);
}

export async function listPendingVoiceRecordings(
  settings: ConnectionSettings,
): Promise<PendingVoiceRecording[]> {
  const stored = (await readAll<PendingVoiceRecording>(RECORDING_STORE))
    .filter((recording) => recording.connectionKey === connectionCacheKey(settings))
    .sort((left, right) => left.createdAt - right.createdAt);
  return Promise.all(stored.map(restoredRecording));
}

export async function loadPendingVoiceRecording(id: string): Promise<PendingVoiceRecording | null> {
  const stored = await readValue<PendingVoiceRecording>(RECORDING_STORE, id);
  return stored ? restoredRecording(stored) : null;
}

export async function putPendingVoiceRecording(recording: PendingVoiceRecording): Promise<boolean> {
  try {
    return await writeValue(RECORDING_STORE, {
      ...recording,
      audio: await storedBlob(recording.audio),
    });
  } catch {
    return false;
  }
}

async function restoredRecording(stored: PendingVoiceRecording): Promise<PendingVoiceRecording> {
  return { ...stored, audio: await restoredBlob(stored.audio) };
}

export async function deletePendingVoiceRecording(id: string): Promise<void> {
  await deleteValue(RECORDING_STORE, id);
}

async function cleanupThreadCache(): Promise<void> {
  const now = Date.now();
  if (now - cleanupStartedAt < THREAD_CACHE_CLEANUP_INTERVAL_MS) return;
  cleanupStartedAt = now;
  const cached = await readAll<CachedThread>(THREAD_STORE);
  let total = cached.reduce((sum, entry) => sum + entry.bytes, 0);
  if (total <= THREAD_CACHE_LIMIT_BYTES) return;
  cached.sort((left, right) => left.accessedAt - right.accessedAt);
  for (const entry of cached) {
    if (total <= THREAD_CACHE_LIMIT_BYTES) break;
    await deleteValue(THREAD_STORE, entry.key);
    total -= entry.bytes;
  }
}

function scopedKey(connectionKey: string, id: string): string {
  return `${connectionKey}\0${id}`;
}

export function newSessionScopeKey(projectId: string, workerId?: string): string {
  return workerId
    ? `new-worker-session:${JSON.stringify([projectId, workerId])}`
    : `new-session:${projectId}`;
}

function boardTaskDraftKey(connectionKey: string, projectId: string): string {
  return scopedKey(connectionKey, `board-task:${projectId}`);
}

function tokenFingerprint(token: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < token.length; index += 1) {
    const code = token.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
}

async function openDatabase(): Promise<IDBDatabase | null> {
  if (!("indexedDB" in globalThis)) return null;
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      const database = request.result;
      for (const name of [META_STORE, THREAD_STORE, DRAFT_STORE, OUTBOX_STORE, RECORDING_STORE]) {
        if (!database.objectStoreNames.contains(name)) {
          database.createObjectStore(name, {
            keyPath: name === OUTBOX_STORE || name === RECORDING_STORE ? "id" : "key",
          });
        }
      }
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () => resolve(null));
  }).catch(() => null);
}

async function readValue<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
  const database = await openDatabase();
  if (!database) return null;
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readonly");
      const request = transaction.objectStore(storeName).get(key);
      request.addEventListener("success", () => resolve((request.result as T | undefined) ?? null));
      request.addEventListener("error", () => reject(request.error));
    });
  } catch {
    return null;
  } finally {
    database.close();
  }
}

async function readAll<T>(storeName: string): Promise<T[]> {
  const database = await openDatabase();
  if (!database) return [];
  try {
    return await new Promise<T[]>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readonly");
      const request = transaction.objectStore(storeName).getAll();
      request.addEventListener("success", () => resolve(request.result as T[]));
      request.addEventListener("error", () => reject(request.error));
    });
  } catch {
    return [];
  } finally {
    database.close();
  }
}

async function writeValue(storeName: string, value: object): Promise<boolean> {
  return writeTransaction([storeName], (transaction) => {
    transaction.objectStore(storeName).put(value);
  });
}

async function writeTransaction(
  stores: string[],
  write: (transaction: IDBTransaction) => void,
): Promise<boolean> {
  const database = await openDatabase();
  if (!database) return false;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(stores, "readwrite");
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
      transaction.addEventListener("error", () => reject(transaction.error));
      try {
        write(transaction);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
    return true;
  } catch {
    // Offline persistence must never make the active UI fail.
    return false;
  } finally {
    database.close();
  }
}

async function deleteValue(storeName: string, key: IDBValidKey): Promise<void> {
  const database = await openDatabase();
  if (!database) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).delete(key);
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
      transaction.addEventListener("error", () => reject(transaction.error));
    });
  } catch {
    // A later write or server sync can repair a failed cache deletion.
  } finally {
    database.close();
  }
}
