import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { QueuedMessage, TurnView } from "@codexnest/protocol";
import { DeliverySnapshot } from "./delivery-writer";
import type { State, StoredThread } from "./engine";
import type { StoredVoice } from "./voice";

const SCHEMA_VERSION = 1;
export const STATE_DB_NAME = "state.sqlite";
export const LEGACY_STATE_NAME = "state.json";
const STORE_META_FINGERPRINT = "legacy_state_fingerprint";
const STORE_META_LEGACY_DIRTY = "legacy_dirty";
const EXPORT_CHUNK_BYTES = 4 * 1024 * 1024;
const EXPORT_CHUNK_COUNT = 512;

const DEDICATED_ROOT_KEYS = new Set([
  "threads",
  "creations",
  "projectDrafts",
  "userInputDrafts",
  "voice",
  "voiceUploads",
]);

export interface LegacyStateFingerprint {
  ino: string;
  size: number;
  mtimeMs: number;
  mtimeNs: string;
}

export interface SaveThreadOptions {
  creationKey?: string;
  projectDraftId?: string;
  models?: boolean;
}

export interface StoreWriteStats {
  transactions: number;
  metaRowsWritten: number;
  creationRowsWritten: number;
  projectDraftRowsWritten: number;
  userInputDraftRowsWritten: number;
  voiceRowsWritten: number;
  threadMetaRowsWritten: number;
  receiptRowsWritten: number;
  turnRowsWritten: number;
  legacyExports: number;
  legacyImports: number;
  sqliteLoads: number;
}

interface TrackedTurn {
  /** Set only when turn is immutable (not currentTurnId and status !== "inProgress"). */
  ref: TurnView | null;
  turnId: string;
}

interface TrackedReceipt {
  receiptRef: { fingerprint: string; message: QueuedMessage };
  messageRef: QueuedMessage;
  fingerprint: string;
  status: string;
  text: string;
  deliveryErrorKey: string;
  pasteBlocksRef: unknown;
  inlinePastesRef: unknown;
}

interface TrackedThread {
  metaJson: string;
  detailMetaJson: string;
  turns: TrackedTurn[];
  receipts: Map<string, TrackedReceipt>;
}

interface TrackedVoice {
  /** Set only when the previously persisted record was finalized (applied || cancelled). */
  finalizedRef: StoredVoice | null;
  jobRef: StoredVoice["job"] | null;
  applied: boolean;
  cancelled: boolean;
  status: string;
  error: string | null;
  transcript: string | undefined;
  sendInputRef: unknown;
  hasSendInput: boolean;
  sendDraftUpdatedAt: number | null | undefined;
  audioFingerprint: string | undefined;
  fingerprint: string | undefined;
  /** Retained only for non-finalized records; null when finalized to avoid holding redundant JSON strings. */
  json: string | null;
}

interface PreparedStatements {
  getStoreMeta: StatementSync;
  upsertStoreMeta: StatementSync;
  upsertMeta: StatementSync;
  deleteMeta: StatementSync;
  upsertCreation: StatementSync;
  deleteCreation: StatementSync;
  upsertProjectDraft: StatementSync;
  deleteProjectDraft: StatementSync;
  upsertUserInputDraft: StatementSync;
  deleteUserInputDraft: StatementSync;
  upsertVoiceRecord: StatementSync;
  deleteVoiceRecord: StatementSync;
  upsertVoiceUpload: StatementSync;
  deleteVoiceUpload: StatementSync;
  upsertThread: StatementSync;
  deleteThread: StatementSync;
  upsertReceipt: StatementSync;
  deleteReceipt: StatementSync;
  deleteThreadReceipts: StatementSync;
  upsertTurn: StatementSync;
  deleteTurnsFrom: StatementSync;
  deleteThreadTurns: StatementSync;
}

function setProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function deliveryErrorKey(error: QueuedMessage["deliveryError"]): string {
  if (!error) return "";
  return `${error.retryable ? "1" : "0"}:${error.message}`;
}

function makeTrackedReceipt(receipt: {
  fingerprint: string;
  message: QueuedMessage;
}): TrackedReceipt {
  return {
    receiptRef: receipt,
    messageRef: receipt.message,
    fingerprint: receipt.fingerprint,
    status: receipt.message.status,
    text: receipt.message.text,
    deliveryErrorKey: deliveryErrorKey(receipt.message.deliveryError),
    pasteBlocksRef: receipt.message.pasteBlocks,
    inlinePastesRef: receipt.message.inlinePastes,
  };
}

function receiptMatches(
  tracked: TrackedReceipt,
  receipt: { fingerprint: string; message: QueuedMessage },
): boolean {
  return (
    tracked.receiptRef === receipt &&
    tracked.messageRef === receipt.message &&
    tracked.fingerprint === receipt.fingerprint &&
    tracked.status === receipt.message.status &&
    tracked.text === receipt.message.text &&
    tracked.deliveryErrorKey === deliveryErrorKey(receipt.message.deliveryError) &&
    tracked.pasteBlocksRef === receipt.message.pasteBlocks &&
    tracked.inlinePastesRef === receipt.message.inlinePastes
  );
}

function isTurnImmutable(thread: StoredThread, turn: TurnView): boolean {
  return turn.id !== thread.detail.summary.currentTurnId && turn.status !== "inProgress";
}

function isVoiceFinalized(record: StoredVoice): boolean {
  return Boolean(record.applied || record.cancelled);
}

function hasDefinedSendInput(record: StoredVoice): boolean {
  return Object.hasOwn(record, "sendInput") && record.sendInput !== undefined;
}

function makeTrackedVoice(record: StoredVoice, json: string | null): TrackedVoice {
  const finalized = isVoiceFinalized(record);
  return {
    finalizedRef: finalized ? record : null,
    jobRef: finalized ? record.job : null,
    applied: Boolean(record.applied),
    cancelled: Boolean(record.cancelled),
    status: record.job?.status ?? "",
    error: record.job?.error ?? null,
    transcript: record.job?.transcript,
    sendInputRef: record.sendInput,
    hasSendInput: hasDefinedSendInput(record),
    sendDraftUpdatedAt: record.sendDraftUpdatedAt,
    audioFingerprint: record.audioFingerprint,
    fingerprint: record.fingerprint,
    json: finalized ? null : json,
  };
}

function voiceFinalizedMatches(tracked: TrackedVoice, record: StoredVoice): boolean {
  return (
    tracked.finalizedRef === record &&
    tracked.jobRef === record.job &&
    tracked.applied === Boolean(record.applied) &&
    tracked.cancelled === Boolean(record.cancelled) &&
    tracked.status === (record.job?.status ?? "") &&
    tracked.error === (record.job?.error ?? null) &&
    tracked.transcript === record.job?.transcript &&
    tracked.sendInputRef === record.sendInput &&
    tracked.hasSendInput === hasDefinedSendInput(record) &&
    tracked.sendDraftUpdatedAt === record.sendDraftUpdatedAt &&
    tracked.audioFingerprint === record.audioFingerprint &&
    tracked.fingerprint === record.fingerprint
  );
}

function serializeThreadMeta(thread: StoredThread): { metaJson: string; detailMetaJson: string } {
  const threadMeta: Record<string, unknown> = { ...thread };
  delete threadMeta.detail;
  delete threadMeta.receipts;
  const detailMeta: Record<string, unknown> = { ...thread.detail };
  delete detailMeta.turns;
  return {
    metaJson: JSON.stringify(threadMeta),
    detailMetaJson: JSON.stringify(detailMeta),
  };
}

export async function readLegacyFingerprint(
  path: string,
): Promise<LegacyStateFingerprint | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return {
      ino: String(info.ino),
      size: Number(info.size),
      mtimeMs: Number(info.mtimeMs),
      mtimeNs: String(info.mtimeNs),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function fingerprintsEqual(
  left: LegacyStateFingerprint | undefined,
  right: LegacyStateFingerprint | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.mtimeNs === right.mtimeNs,
  );
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function unlinkIfExists(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function writeChunks(file: FileHandle, chunks: Buffer[]): Promise<void> {
  for (let start = 0; start < chunks.length; start += 1024) {
    const batch = chunks.slice(start, start + 1024);
    let expected = 0;
    for (const part of batch) expected += part.length;
    const { bytesWritten } = await file.writev(batch);
    if (bytesWritten !== expected) throw new Error("Short GeminiNest state export write");
  }
}

function createSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE creations (
      creation_key TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE project_drafts (
      project_id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE user_input_drafts (
      attention_id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE voice_records (
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE voice_uploads (
      upload_id TEXT PRIMARY KEY,
      voice_id TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      meta_json TEXT NOT NULL,
      detail_meta_json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE thread_receipts (
      thread_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, receipt_id)
    ) WITHOUT ROWID;

    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      turn_id TEXT NOT NULL,
      turn_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, seq)
    ) WITHOUT ROWID;

    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

function prepareStatements(database: DatabaseSync): PreparedStatements {
  return {
    getStoreMeta: database.prepare("SELECT value FROM store_meta WHERE key = ?"),
    upsertStoreMeta: database.prepare(
      "INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)",
    ),
    upsertMeta: database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
    deleteMeta: database.prepare("DELETE FROM meta WHERE key = ?"),
    upsertCreation: database.prepare(
      "INSERT OR REPLACE INTO creations (creation_key, thread_id) VALUES (?, ?)",
    ),
    deleteCreation: database.prepare("DELETE FROM creations WHERE creation_key = ?"),
    upsertProjectDraft: database.prepare(
      "INSERT OR REPLACE INTO project_drafts (project_id, json) VALUES (?, ?)",
    ),
    deleteProjectDraft: database.prepare("DELETE FROM project_drafts WHERE project_id = ?"),
    upsertUserInputDraft: database.prepare(
      "INSERT OR REPLACE INTO user_input_drafts (attention_id, json) VALUES (?, ?)",
    ),
    deleteUserInputDraft: database.prepare("DELETE FROM user_input_drafts WHERE attention_id = ?"),
    upsertVoiceRecord: database.prepare(
      "INSERT OR REPLACE INTO voice_records (id, json) VALUES (?, ?)",
    ),
    deleteVoiceRecord: database.prepare("DELETE FROM voice_records WHERE id = ?"),
    upsertVoiceUpload: database.prepare(
      "INSERT OR REPLACE INTO voice_uploads (upload_id, voice_id) VALUES (?, ?)",
    ),
    deleteVoiceUpload: database.prepare("DELETE FROM voice_uploads WHERE upload_id = ?"),
    upsertThread: database.prepare(
      "INSERT OR REPLACE INTO threads (id, meta_json, detail_meta_json) VALUES (?, ?, ?)",
    ),
    deleteThread: database.prepare("DELETE FROM threads WHERE id = ?"),
    upsertReceipt: database.prepare(
      "INSERT OR REPLACE INTO thread_receipts (thread_id, receipt_id, json) VALUES (?, ?, ?)",
    ),
    deleteReceipt: database.prepare(
      "DELETE FROM thread_receipts WHERE thread_id = ? AND receipt_id = ?",
    ),
    deleteThreadReceipts: database.prepare("DELETE FROM thread_receipts WHERE thread_id = ?"),
    upsertTurn: database.prepare(
      "INSERT OR REPLACE INTO thread_turns (thread_id, seq, turn_id, turn_json) VALUES (?, ?, ?, ?)",
    ),
    deleteTurnsFrom: database.prepare("DELETE FROM thread_turns WHERE thread_id = ? AND seq >= ?"),
    deleteThreadTurns: database.prepare("DELETE FROM thread_turns WHERE thread_id = ?"),
  };
}

function populateDatabase(
  database: DatabaseSync,
  stmts: PreparedStatements,
  state: State,
  fingerprint: LegacyStateFingerprint | undefined,
  legacyDirty: boolean,
): void {
  state.uiLanguage = state.language;
  database.exec("BEGIN IMMEDIATE");
  try {
    if (fingerprint) {
      stmts.upsertStoreMeta.run(STORE_META_FINGERPRINT, JSON.stringify(fingerprint));
    }
    stmts.upsertStoreMeta.run(STORE_META_LEGACY_DIRTY, legacyDirty ? "1" : "0");

    for (const [key, value] of Object.entries(state)) {
      if (DEDICATED_ROOT_KEYS.has(key) || value === undefined) continue;
      stmts.upsertMeta.run(key, JSON.stringify(value));
    }
    for (const [key, threadId] of Object.entries(state.creations)) {
      stmts.upsertCreation.run(key, threadId);
    }
    for (const [projectId, draft] of Object.entries(state.projectDrafts)) {
      stmts.upsertProjectDraft.run(projectId, JSON.stringify(draft));
    }
    for (const [attentionId, draft] of Object.entries(state.userInputDrafts ?? {})) {
      stmts.upsertUserInputDraft.run(attentionId, JSON.stringify(draft));
    }
    for (const [voiceId, record] of Object.entries(state.voice ?? {})) {
      stmts.upsertVoiceRecord.run(voiceId, JSON.stringify(record));
    }
    for (const [uploadId, voiceId] of Object.entries(state.voiceUploads ?? {})) {
      stmts.upsertVoiceUpload.run(uploadId, voiceId);
    }
    for (const [threadId, thread] of Object.entries(state.threads)) {
      const { metaJson, detailMetaJson } = serializeThreadMeta(thread);
      stmts.upsertThread.run(threadId, metaJson, detailMetaJson);
      for (const [receiptId, receipt] of Object.entries(thread.receipts)) {
        stmts.upsertReceipt.run(threadId, receiptId, JSON.stringify(receipt));
      }
      for (let seq = 0; seq < thread.detail.turns.length; seq++) {
        const turn = thread.detail.turns[seq]!;
        stmts.upsertTurn.run(threadId, seq, turn.id, JSON.stringify(turn));
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure.
    }
    throw error;
  }
}

function openExistingDatabase(dbPath: string): DatabaseSync {
  const database = new DatabaseSync(dbPath);
  try {
    database.exec("PRAGMA busy_timeout = 5000;");
    const version = database.prepare("PRAGMA user_version").get() as
      { user_version?: number } | undefined;
    if (version?.user_version !== SCHEMA_VERSION) {
      throw new Error(`Unsupported GeminiNest SQLite schema version ${version?.user_version ?? 0}`);
    }
    const check = database.prepare("PRAGMA quick_check").get() as
      { quick_check?: string } | undefined;
    if (check?.quick_check !== "ok") {
      throw new Error(`Corrupt GeminiNest SQLite database: ${check?.quick_check ?? "unknown"}`);
    }
    database.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000;",
    );
    database.prepare("SELECT key, value FROM store_meta LIMIT 1").get();
    database.prepare("SELECT id, meta_json, detail_meta_json FROM threads LIMIT 1").get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

async function buildFreshDatabase(
  dbPath: string,
  state: State,
  fingerprint: LegacyStateFingerprint | undefined,
  legacyDirty: boolean,
): Promise<DatabaseSync> {
  const dir = dirname(dbPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${dbPath}.${randomUUID()}.tmp`;
  let tempDb: DatabaseSync | undefined;
  try {
    tempDb = new DatabaseSync(tempPath);
    tempDb.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF;",
    );
    createSchema(tempDb);
    const tempStmts = prepareStatements(tempDb);
    populateDatabase(tempDb, tempStmts, state, fingerprint, legacyDirty);
    tempDb.close();
    tempDb = undefined;
    await chmod(tempPath, 0o600);
    await syncPath(tempPath);
    await unlinkIfExists(`${dbPath}-wal`);
    await unlinkIfExists(`${dbPath}-shm`);
    await rename(tempPath, dbPath);
    await syncPath(dir);
  } catch (error) {
    try {
      tempDb?.close();
    } catch {
      // Ignore close error during cleanup.
    }
    await unlinkIfExists(tempPath);
    throw error;
  }
  return openExistingDatabase(dbPath);
}

function readStoredFingerprint(database: DatabaseSync): LegacyStateFingerprint | undefined {
  const row = database
    .prepare("SELECT value FROM store_meta WHERE key = ?")
    .get(STORE_META_FINGERPRINT) as { value?: string } | undefined;
  if (!row?.value) return undefined;
  try {
    const parsed = JSON.parse(row.value) as Partial<LegacyStateFingerprint>;
    if (
      typeof parsed.ino === "string" &&
      typeof parsed.size === "number" &&
      typeof parsed.mtimeMs === "number" &&
      typeof parsed.mtimeNs === "string"
    ) {
      return parsed as LegacyStateFingerprint;
    }
  } catch {
    // Malformed fingerprint triggers a clean re-import if state.json exists.
  }
  return undefined;
}

function readStoredLegacyDirty(database: DatabaseSync): boolean {
  const row = database
    .prepare("SELECT value FROM store_meta WHERE key = ?")
    .get(STORE_META_LEGACY_DIRTY) as { value?: string } | undefined;
  return row?.value === "1";
}

export class GeminiStateStore {
  readonly dbPath: string;
  readonly legacyPath: string;
  readonly stats: StoreWriteStats = {
    transactions: 0,
    metaRowsWritten: 0,
    creationRowsWritten: 0,
    projectDraftRowsWritten: 0,
    userInputDraftRowsWritten: 0,
    voiceRowsWritten: 0,
    threadMetaRowsWritten: 0,
    receiptRowsWritten: 0,
    turnRowsWritten: 0,
    legacyExports: 0,
    legacyImports: 0,
    sqliteLoads: 0,
  };

  private db: DatabaseSync;
  private stmts: PreparedStatements;
  private closed = false;
  private legacyDirty: boolean;
  private storedFingerprint?: LegacyStateFingerprint;

  private readonly trackedMeta = new Map<string, string>();
  private readonly trackedCreations = new Map<string, string>();
  private readonly trackedProjectDrafts = new Map<string, string>();
  private readonly trackedUserInputDrafts = new Map<string, string>();
  private readonly trackedVoice = new Map<string, TrackedVoice>();
  private readonly trackedVoiceUploads = new Map<string, string>();
  private readonly trackedThreads = new Map<string, TrackedThread>();

  private constructor(
    readonly stateDir: string,
    db: DatabaseSync,
    legacyDirty: boolean,
    storedFingerprint: LegacyStateFingerprint | undefined,
  ) {
    this.dbPath = join(stateDir, STATE_DB_NAME);
    this.legacyPath = join(stateDir, LEGACY_STATE_NAME);
    this.db = db;
    this.stmts = prepareStatements(db);
    this.legacyDirty = legacyDirty;
    this.storedFingerprint = storedFingerprint;
  }

  get isLegacyDirty(): boolean {
    return this.legacyDirty;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  static async openOrImport(options: {
    stateDir: string;
    initial: () => State;
    recoveredState?: { state: State; fingerprint: LegacyStateFingerprint };
    normalizeState: (state: State) => boolean | Promise<boolean>;
    startPaused: boolean;
  }): Promise<{ store: GeminiStateStore; state: State; fromSqlite: boolean }> {
    const { stateDir, initial, recoveredState, normalizeState, startPaused } = options;
    const dbPath = join(stateDir, STATE_DB_NAME);
    const legacyPath = join(stateDir, LEGACY_STATE_NAME);

    // Case 4a: delivery.journal was already replayed and saved to state.json.
    if (recoveredState) {
      const db = await GeminiStateStore.replaceOrCreateDatabase(
        dbPath,
        recoveredState.state,
        recoveredState.fingerprint,
        false,
      );
      const store = new GeminiStateStore(stateDir, db, false, recoveredState.fingerprint);
      store.rebuildTracking(recoveredState.state);
      store.stats.legacyImports = 1;
      return { store, state: recoveredState.state, fromSqlite: false };
    }

    const legacyFp = await readLegacyFingerprint(legacyPath);
    const dbExists = await pathExists(dbPath);

    // Case 4b: state.sqlite exists, and either state.json is absent or its fingerprint matches.
    if (dbExists) {
      let existingDb: DatabaseSync | undefined;
      try {
        existingDb = openExistingDatabase(dbPath);
      } catch (error) {
        if (!legacyFp) throw error;
        // Corrupt sqlite when a valid legacy state.json exists: fall through to re-import.
      }
      if (existingDb) {
        const storedFp = readStoredFingerprint(existingDb);
        const canUseSqlite = legacyFp === undefined || fingerprintsEqual(legacyFp, storedFp);
        if (canUseSqlite) {
          const legacyDirty = readStoredLegacyDirty(existingDb);
          const store = new GeminiStateStore(stateDir, existingDb, legacyDirty, storedFp);
          const state = store.loadFromSqlite(initial);
          store.stats.sqliteLoads = 1;
          const mutated = await normalizeState(state);
          if (mutated) {
            store.saveAll(state);
          }
          return { store, state, fromSqlite: true };
        }
        // Case 4c with existing valid sqlite: state.json changed (e.g. rollback A->B->A->B).
        const saved = await DeliverySnapshot.read(legacyPath);
        const state = GeminiStateStore.mergeInitial(initial, saved);
        const normalizedMutated = await normalizeState(state);
        const legacyDirty = !startPaused && normalizedMutated;
        const store = new GeminiStateStore(stateDir, existingDb, legacyDirty, legacyFp);
        store.replaceAllInTransaction(state, legacyFp, legacyDirty);
        store.stats.legacyImports = 1;
        return { store, state, fromSqlite: false };
      }
    }

    // Case 4c: first upgrade from state.json (no state.sqlite yet).
    if (legacyFp) {
      const saved = await DeliverySnapshot.read(legacyPath);
      const state = GeminiStateStore.mergeInitial(initial, saved);
      const normalizedMutated = await normalizeState(state);
      const legacyDirty = !startPaused && normalizedMutated;
      const db = await buildFreshDatabase(dbPath, state, legacyFp, legacyDirty);
      const store = new GeminiStateStore(stateDir, db, legacyDirty, legacyFp);
      store.rebuildTracking(state);
      store.stats.legacyImports = 1;
      return { store, state, fromSqlite: false };
    }

    // Fresh state directory (neither state.sqlite nor state.json exists).
    const state = initial();
    const db = await buildFreshDatabase(dbPath, state, undefined, !startPaused);
    const store = new GeminiStateStore(stateDir, db, !startPaused, undefined);
    store.rebuildTracking(state);
    return { store, state, fromSqlite: true };
  }

  private static mergeInitial(initial: () => State, saved: State | undefined): State {
    if (!saved) return initial();
    const lang = saved.language ?? saved.uiLanguage ?? "ru";
    return {
      ...initial(),
      ...saved,
      language: lang,
      uiLanguage: lang,
    };
  }

  private static async replaceOrCreateDatabase(
    dbPath: string,
    state: State,
    fingerprint: LegacyStateFingerprint,
    legacyDirty: boolean,
  ): Promise<DatabaseSync> {
    if (await pathExists(dbPath)) {
      try {
        const db = openExistingDatabase(dbPath);
        const stmts = prepareStatements(db);
        GeminiStateStore.clearAndPopulate(db, stmts, state, fingerprint, legacyDirty);
        return db;
      } catch {
        // Fall through to rebuild from scratch.
      }
    }
    return buildFreshDatabase(dbPath, state, fingerprint, legacyDirty);
  }

  private static clearAndPopulate(
    database: DatabaseSync,
    stmts: PreparedStatements,
    state: State,
    fingerprint: LegacyStateFingerprint | undefined,
    legacyDirty: boolean,
  ): void {
    state.uiLanguage = state.language;
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(`
        DELETE FROM store_meta;
        DELETE FROM meta;
        DELETE FROM creations;
        DELETE FROM project_drafts;
        DELETE FROM user_input_drafts;
        DELETE FROM voice_records;
        DELETE FROM voice_uploads;
        DELETE FROM threads;
        DELETE FROM thread_receipts;
        DELETE FROM thread_turns;
      `);
      if (fingerprint) {
        stmts.upsertStoreMeta.run(STORE_META_FINGERPRINT, JSON.stringify(fingerprint));
      }
      stmts.upsertStoreMeta.run(STORE_META_LEGACY_DIRTY, legacyDirty ? "1" : "0");
      for (const [key, value] of Object.entries(state)) {
        if (DEDICATED_ROOT_KEYS.has(key) || value === undefined) continue;
        stmts.upsertMeta.run(key, JSON.stringify(value));
      }
      for (const [key, threadId] of Object.entries(state.creations)) {
        stmts.upsertCreation.run(key, threadId);
      }
      for (const [projectId, draft] of Object.entries(state.projectDrafts)) {
        stmts.upsertProjectDraft.run(projectId, JSON.stringify(draft));
      }
      for (const [attentionId, draft] of Object.entries(state.userInputDrafts ?? {})) {
        stmts.upsertUserInputDraft.run(attentionId, JSON.stringify(draft));
      }
      for (const [voiceId, record] of Object.entries(state.voice ?? {})) {
        stmts.upsertVoiceRecord.run(voiceId, JSON.stringify(record));
      }
      for (const [uploadId, voiceId] of Object.entries(state.voiceUploads ?? {})) {
        stmts.upsertVoiceUpload.run(uploadId, voiceId);
      }
      for (const [threadId, thread] of Object.entries(state.threads)) {
        const { metaJson, detailMetaJson } = serializeThreadMeta(thread);
        stmts.upsertThread.run(threadId, metaJson, detailMetaJson);
        for (const [receiptId, receipt] of Object.entries(thread.receipts)) {
          stmts.upsertReceipt.run(threadId, receiptId, JSON.stringify(receipt));
        }
        for (let seq = 0; seq < thread.detail.turns.length; seq++) {
          const turn = thread.detail.turns[seq]!;
          stmts.upsertTurn.run(threadId, seq, turn.id, JSON.stringify(turn));
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  private replaceAllInTransaction(
    state: State,
    fingerprint: LegacyStateFingerprint,
    legacyDirty: boolean,
  ): void {
    GeminiStateStore.clearAndPopulate(this.db, this.stmts, state, fingerprint, legacyDirty);
    this.storedFingerprint = fingerprint;
    this.legacyDirty = legacyDirty;
    this.rebuildTracking(state);
  }

  private rebuildTracking(state: State): void {
    this.trackedMeta.clear();
    this.trackedCreations.clear();
    this.trackedProjectDrafts.clear();
    this.trackedUserInputDrafts.clear();
    this.trackedVoice.clear();
    this.trackedVoiceUploads.clear();
    this.trackedThreads.clear();

    for (const [key, value] of Object.entries(state)) {
      if (DEDICATED_ROOT_KEYS.has(key) || value === undefined) continue;
      this.trackedMeta.set(key, JSON.stringify(value));
    }
    for (const [key, threadId] of Object.entries(state.creations)) {
      this.trackedCreations.set(key, threadId);
    }
    for (const [projectId, draft] of Object.entries(state.projectDrafts)) {
      this.trackedProjectDrafts.set(projectId, JSON.stringify(draft));
    }
    for (const [attentionId, draft] of Object.entries(state.userInputDrafts ?? {})) {
      this.trackedUserInputDrafts.set(attentionId, JSON.stringify(draft));
    }
    for (const [voiceId, record] of Object.entries(state.voice ?? {})) {
      const finalized = isVoiceFinalized(record);
      this.trackedVoice.set(
        voiceId,
        makeTrackedVoice(record, finalized ? null : JSON.stringify(record)),
      );
    }
    for (const [uploadId, voiceId] of Object.entries(state.voiceUploads ?? {})) {
      this.trackedVoiceUploads.set(uploadId, voiceId);
    }
    for (const [threadId, thread] of Object.entries(state.threads)) {
      const { metaJson, detailMetaJson } = serializeThreadMeta(thread);
      const receipts = new Map<string, TrackedReceipt>();
      for (const [receiptId, receipt] of Object.entries(thread.receipts)) {
        receipts.set(receiptId, makeTrackedReceipt(receipt));
      }
      const turns: TrackedTurn[] = [];
      for (const turn of thread.detail.turns) {
        turns.push({
          ref: isTurnImmutable(thread, turn) ? turn : null,
          turnId: turn.id,
        });
      }
      this.trackedThreads.set(threadId, { metaJson, detailMetaJson, turns, receipts });
    }
  }

  private loadFromSqlite(initial: () => State): State {
    const state = initial() as unknown as Record<string, unknown>;
    this.trackedMeta.clear();
    this.trackedCreations.clear();
    this.trackedProjectDrafts.clear();
    this.trackedUserInputDrafts.clear();
    this.trackedVoice.clear();
    this.trackedVoiceUploads.clear();
    this.trackedThreads.clear();

    for (const row of this.db.prepare("SELECT key, value FROM meta").all() as Array<{
      key: string;
      value: string;
    }>) {
      setProp(state, row.key, JSON.parse(row.value));
      this.trackedMeta.set(row.key, row.value);
    }
    const lang = (state.language ?? state.uiLanguage ?? "ru") as State["language"];
    state.language = lang;
    state.uiLanguage = lang;

    const creations = (state.creations = {} as Record<string, string>);
    for (const row of this.db
      .prepare("SELECT creation_key, thread_id FROM creations")
      .all() as Array<{ creation_key: string; thread_id: string }>) {
      setProp(creations, row.creation_key, row.thread_id);
      this.trackedCreations.set(row.creation_key, row.thread_id);
    }

    const projectDrafts = (state.projectDrafts = {} as Record<string, unknown>);
    for (const row of this.db
      .prepare("SELECT project_id, json FROM project_drafts")
      .all() as Array<{ project_id: string; json: string }>) {
      setProp(projectDrafts, row.project_id, JSON.parse(row.json));
      this.trackedProjectDrafts.set(row.project_id, row.json);
    }

    const userInputDrafts = (state.userInputDrafts = {} as Record<string, unknown>);
    for (const row of this.db
      .prepare("SELECT attention_id, json FROM user_input_drafts")
      .all() as Array<{ attention_id: string; json: string }>) {
      setProp(userInputDrafts, row.attention_id, JSON.parse(row.json));
      this.trackedUserInputDrafts.set(row.attention_id, row.json);
    }

    const voice = (state.voice = {} as Record<string, StoredVoice>);
    for (const row of this.db.prepare("SELECT id, json FROM voice_records").all() as Array<{
      id: string;
      json: string;
    }>) {
      const record = JSON.parse(row.json) as StoredVoice;
      setProp(voice, row.id, record);
      this.trackedVoice.set(row.id, makeTrackedVoice(record, row.json));
    }

    const voiceUploads = (state.voiceUploads = {} as Record<string, string>);
    for (const row of this.db
      .prepare("SELECT upload_id, voice_id FROM voice_uploads")
      .all() as Array<{ upload_id: string; voice_id: string }>) {
      setProp(voiceUploads, row.upload_id, row.voice_id);
      this.trackedVoiceUploads.set(row.upload_id, row.voice_id);
    }

    const threads = (state.threads = {} as Record<string, StoredThread>);
    for (const row of this.db
      .prepare("SELECT id, meta_json, detail_meta_json FROM threads")
      .iterate() as Iterable<{ id: string; meta_json: string; detail_meta_json: string }>) {
      const threadMeta = JSON.parse(row.meta_json) as Record<string, unknown>;
      const detailMeta = JSON.parse(row.detail_meta_json) as Record<string, unknown>;
      const thread = {
        ...threadMeta,
        detail: {
          ...detailMeta,
          turns: [],
        },
        receipts: {},
      } as unknown as StoredThread;
      setProp(threads, row.id, thread);
      this.trackedThreads.set(row.id, {
        metaJson: row.meta_json,
        detailMetaJson: row.detail_meta_json,
        turns: [],
        receipts: new Map(),
      });
    }

    for (const row of this.db
      .prepare("SELECT thread_id, receipt_id, json FROM thread_receipts")
      .iterate() as Iterable<{ thread_id: string; receipt_id: string; json: string }>) {
      if (!Object.hasOwn(threads, row.thread_id)) continue;
      const thread = threads[row.thread_id]!;
      const receipt = JSON.parse(row.json) as { fingerprint: string; message: QueuedMessage };
      setProp(thread.receipts, row.receipt_id, receipt);
      this.trackedThreads
        .get(row.thread_id)!
        .receipts.set(row.receipt_id, makeTrackedReceipt(receipt));
    }

    for (const row of this.db
      .prepare(
        "SELECT thread_id, seq, turn_id, turn_json FROM thread_turns ORDER BY thread_id, seq",
      )
      .iterate() as Iterable<{
      thread_id: string;
      seq: number;
      turn_id: string;
      turn_json: string;
    }>) {
      if (!Object.hasOwn(threads, row.thread_id)) continue;
      const thread = threads[row.thread_id]!;
      const turn = JSON.parse(row.turn_json) as TurnView;
      thread.detail.turns.push(turn);
      this.trackedThreads.get(row.thread_id)!.turns.push({
        ref: isTurnImmutable(thread, turn) ? turn : null,
        turnId: turn.id,
      });
    }

    return state as unknown as State;
  }

  private runTransaction(fn: (onCommit: Array<() => void>) => boolean): void {
    if (this.closed) throw new Error("GeminiNest SQLite state store is closed");
    const onCommit: Array<() => void> = [];
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const mutated = fn(onCommit);
      if (mutated && !this.legacyDirty) {
        this.stmts.upsertStoreMeta.run(STORE_META_LEGACY_DIRTY, "1");
      }
      this.db.exec("COMMIT");
      committed = true;
      for (const apply of onCommit) apply();
      if (mutated) {
        this.legacyDirty = true;
        this.stats.transactions++;
      }
    } catch (error) {
      if (!committed) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
      }
      throw error;
    }
  }

  private syncRootKeyInTx(state: State, key: string, onCommit: Array<() => void>): boolean {
    const value = (state as unknown as Record<string, unknown>)[key];
    const prev = this.trackedMeta.get(key);
    if (value === undefined) {
      if (prev === undefined) return false;
      this.stmts.deleteMeta.run(key);
      onCommit.push(() => {
        this.trackedMeta.delete(key);
        this.stats.metaRowsWritten++;
      });
      return true;
    }
    const next = JSON.stringify(value);
    if (prev === next) return false;
    this.stmts.upsertMeta.run(key, next);
    onCommit.push(() => {
      this.trackedMeta.set(key, next);
      this.stats.metaRowsWritten++;
    });
    return true;
  }

  private syncCreationKeyInTx(
    state: State,
    creationKey: string,
    onCommit: Array<() => void>,
  ): boolean {
    const hasKey = Object.hasOwn(state.creations, creationKey);
    const next = hasKey ? state.creations[creationKey] : undefined;
    const prev = this.trackedCreations.get(creationKey);
    if (next === undefined) {
      if (prev === undefined) return false;
      this.stmts.deleteCreation.run(creationKey);
      onCommit.push(() => {
        this.trackedCreations.delete(creationKey);
        this.stats.creationRowsWritten++;
      });
      return true;
    }
    if (prev === next) return false;
    this.stmts.upsertCreation.run(creationKey, next);
    onCommit.push(() => {
      this.trackedCreations.set(creationKey, next);
      this.stats.creationRowsWritten++;
    });
    return true;
  }

  private syncProjectDraftKeyInTx(
    state: State,
    projectId: string,
    onCommit: Array<() => void>,
  ): boolean {
    const hasKey = Object.hasOwn(state.projectDrafts, projectId);
    const value = hasKey ? state.projectDrafts[projectId] : undefined;
    const prev = this.trackedProjectDrafts.get(projectId);
    if (value === undefined) {
      if (prev === undefined) return false;
      this.stmts.deleteProjectDraft.run(projectId);
      onCommit.push(() => {
        this.trackedProjectDrafts.delete(projectId);
        this.stats.projectDraftRowsWritten++;
      });
      return true;
    }
    const next = JSON.stringify(value);
    if (prev === next) return false;
    this.stmts.upsertProjectDraft.run(projectId, next);
    onCommit.push(() => {
      this.trackedProjectDrafts.set(projectId, next);
      this.stats.projectDraftRowsWritten++;
    });
    return true;
  }

  private syncUserInputDraftKeyInTx(
    state: State,
    attentionId: string,
    onCommit: Array<() => void>,
  ): boolean {
    const drafts = state.userInputDrafts;
    const value = drafts && Object.hasOwn(drafts, attentionId) ? drafts[attentionId] : undefined;
    const prev = this.trackedUserInputDrafts.get(attentionId);
    if (value === undefined) {
      if (prev === undefined) return false;
      this.stmts.deleteUserInputDraft.run(attentionId);
      onCommit.push(() => {
        this.trackedUserInputDrafts.delete(attentionId);
        this.stats.userInputDraftRowsWritten++;
      });
      return true;
    }
    const next = JSON.stringify(value);
    if (prev === next) return false;
    this.stmts.upsertUserInputDraft.run(attentionId, next);
    onCommit.push(() => {
      this.trackedUserInputDrafts.set(attentionId, next);
      this.stats.userInputDraftRowsWritten++;
    });
    return true;
  }

  private syncThreadInTx(state: State, id: string, onCommit: Array<() => void>): boolean {
    const hasThread = Object.hasOwn(state.threads, id);
    const tracked = this.trackedThreads.get(id);
    if (!hasThread) {
      if (!tracked) return false;
      this.stmts.deleteThread.run(id);
      this.stmts.deleteThreadReceipts.run(id);
      this.stmts.deleteThreadTurns.run(id);
      onCommit.push(() => {
        this.trackedThreads.delete(id);
        this.stats.threadMetaRowsWritten++;
      });
      return true;
    }

    const thread = state.threads[id]!;
    let mutated = false;
    const { metaJson, detailMetaJson } = serializeThreadMeta(thread);

    const nextTracked: TrackedThread = tracked ?? {
      metaJson: "",
      detailMetaJson: "",
      turns: [],
      receipts: new Map(),
    };

    if (!tracked || tracked.metaJson !== metaJson || tracked.detailMetaJson !== detailMetaJson) {
      this.stmts.upsertThread.run(id, metaJson, detailMetaJson);
      mutated = true;
      onCommit.push(() => {
        nextTracked.metaJson = metaJson;
        nextTracked.detailMetaJson = detailMetaJson;
        if (!tracked) this.trackedThreads.set(id, nextTracked);
        this.stats.threadMetaRowsWritten++;
      });
    }

    // Sync receipts incrementally (no JSON.stringify for unchanged historical receipts).
    const receiptEntries = Object.entries(thread.receipts);
    for (const [receiptId, receipt] of receiptEntries) {
      const prevReceipt = nextTracked.receipts.get(receiptId);
      if (prevReceipt && receiptMatches(prevReceipt, receipt)) continue;
      this.stmts.upsertReceipt.run(id, receiptId, JSON.stringify(receipt));
      mutated = true;
      const updatedTracked = makeTrackedReceipt(receipt);
      onCommit.push(() => {
        nextTracked.receipts.set(receiptId, updatedTracked);
        this.stats.receiptRowsWritten++;
      });
    }
    if (nextTracked.receipts.size > 0) {
      for (const existingId of nextTracked.receipts.keys()) {
        if (Object.hasOwn(thread.receipts, existingId)) continue;
        this.stmts.deleteReceipt.run(id, existingId);
        mutated = true;
        onCommit.push(() => {
          nextTracked.receipts.delete(existingId);
          this.stats.receiptRowsWritten++;
        });
      }
    }

    // Sync turns incrementally (skip unchanged immutable turns by object identity).
    const turns = thread.detail.turns;
    for (let seq = 0; seq < turns.length; seq++) {
      const turn = turns[seq]!;
      const immutable = isTurnImmutable(thread, turn);
      const prevTurn = nextTracked.turns[seq];
      if (immutable && prevTurn?.ref === turn) continue;
      this.stmts.upsertTurn.run(id, seq, turn.id, JSON.stringify(turn));
      mutated = true;
      const nextTurnEntry: TrackedTurn = { ref: immutable ? turn : null, turnId: turn.id };
      onCommit.push(() => {
        nextTracked.turns[seq] = nextTurnEntry;
        this.stats.turnRowsWritten++;
      });
    }
    if (nextTracked.turns.length > turns.length) {
      this.stmts.deleteTurnsFrom.run(id, turns.length);
      mutated = true;
      const newLength = turns.length;
      onCommit.push(() => {
        nextTracked.turns.length = newLength;
        this.stats.turnRowsWritten++;
      });
    }

    return mutated;
  }

  saveThread(state: State, id: string, options?: SaveThreadOptions): void {
    this.runTransaction((onCommit) => {
      let mutated = this.syncThreadInTx(state, id, onCommit);
      if (options?.creationKey) {
        mutated = this.syncCreationKeyInTx(state, options.creationKey, onCommit) || mutated;
      }
      if (options?.projectDraftId) {
        mutated = this.syncProjectDraftKeyInTx(state, options.projectDraftId, onCommit) || mutated;
      }
      if (options?.models) {
        mutated = this.syncRootKeyInTx(state, "models", onCommit) || mutated;
      }
      return mutated;
    });
  }

  saveThreads(state: State, ids: Iterable<string>, rootKeys?: readonly string[]): void {
    this.runTransaction((onCommit) => {
      let mutated = false;
      if (rootKeys) {
        for (const key of rootKeys) {
          mutated = this.syncRootKeyInTx(state, key, onCommit) || mutated;
        }
      }
      for (const id of ids) {
        mutated = this.syncThreadInTx(state, id, onCommit) || mutated;
      }
      return mutated;
    });
  }

  saveRootKeys(state: State, keys: readonly string[]): void {
    state.uiLanguage = state.language;
    this.runTransaction((onCommit) => {
      let mutated = false;
      for (const key of keys) {
        mutated = this.syncRootKeyInTx(state, key, onCommit) || mutated;
      }
      return mutated;
    });
  }

  saveProjectDraft(state: State, projectId: string): void {
    this.runTransaction((onCommit) => this.syncProjectDraftKeyInTx(state, projectId, onCommit));
  }

  saveUserInputDraft(state: State, attentionId: string): void {
    this.runTransaction((onCommit) => this.syncUserInputDraftKeyInTx(state, attentionId, onCommit));
  }

  saveVoice(state: State): void {
    this.runTransaction((onCommit) => this.syncVoiceInTx(state, onCommit));
  }

  private syncVoiceInTx(state: State, onCommit: Array<() => void>): boolean {
    let mutated = false;
    const voice = state.voice ?? {};
    for (const [id, record] of Object.entries(voice)) {
      const prev = this.trackedVoice.get(id);
      if (prev && isVoiceFinalized(record) && voiceFinalizedMatches(prev, record)) continue;
      const next = JSON.stringify(record);
      if (prev && prev.json !== null && prev.json === next) continue;
      this.stmts.upsertVoiceRecord.run(id, next);
      mutated = true;
      const nextTracked = makeTrackedVoice(record, next);
      onCommit.push(() => {
        this.trackedVoice.set(id, nextTracked);
        this.stats.voiceRowsWritten++;
      });
    }
    for (const id of this.trackedVoice.keys()) {
      if (Object.hasOwn(voice, id)) continue;
      this.stmts.deleteVoiceRecord.run(id);
      mutated = true;
      onCommit.push(() => {
        this.trackedVoice.delete(id);
        this.stats.voiceRowsWritten++;
      });
    }

    const uploads = state.voiceUploads ?? {};
    for (const [uploadId, voiceId] of Object.entries(uploads)) {
      if (this.trackedVoiceUploads.get(uploadId) === voiceId) continue;
      this.stmts.upsertVoiceUpload.run(uploadId, voiceId);
      mutated = true;
      onCommit.push(() => {
        this.trackedVoiceUploads.set(uploadId, voiceId);
        this.stats.voiceRowsWritten++;
      });
    }
    for (const uploadId of this.trackedVoiceUploads.keys()) {
      if (Object.hasOwn(uploads, uploadId)) continue;
      this.stmts.deleteVoiceUpload.run(uploadId);
      mutated = true;
      onCommit.push(() => {
        this.trackedVoiceUploads.delete(uploadId);
        this.stats.voiceRowsWritten++;
      });
    }
    return mutated;
  }

  saveAll(state: State): void {
    state.uiLanguage = state.language;
    this.runTransaction((onCommit) => {
      let mutated = false;

      // Root meta keys.
      const seenRootKeys = new Set<string>();
      for (const key of Object.keys(state)) {
        if (DEDICATED_ROOT_KEYS.has(key)) continue;
        seenRootKeys.add(key);
        mutated = this.syncRootKeyInTx(state, key, onCommit) || mutated;
      }
      for (const key of this.trackedMeta.keys()) {
        if (seenRootKeys.has(key)) continue;
        mutated = this.syncRootKeyInTx(state, key, onCommit) || mutated;
      }

      // Creations.
      for (const key of Object.keys(state.creations)) {
        mutated = this.syncCreationKeyInTx(state, key, onCommit) || mutated;
      }
      for (const key of this.trackedCreations.keys()) {
        if (Object.hasOwn(state.creations, key)) continue;
        mutated = this.syncCreationKeyInTx(state, key, onCommit) || mutated;
      }

      // Project drafts.
      for (const projectId of Object.keys(state.projectDrafts)) {
        mutated = this.syncProjectDraftKeyInTx(state, projectId, onCommit) || mutated;
      }
      for (const projectId of this.trackedProjectDrafts.keys()) {
        if (Object.hasOwn(state.projectDrafts, projectId)) continue;
        mutated = this.syncProjectDraftKeyInTx(state, projectId, onCommit) || mutated;
      }

      // User input drafts.
      const userInputDrafts = state.userInputDrafts ?? {};
      for (const attentionId of Object.keys(userInputDrafts)) {
        mutated = this.syncUserInputDraftKeyInTx(state, attentionId, onCommit) || mutated;
      }
      for (const attentionId of this.trackedUserInputDrafts.keys()) {
        if (Object.hasOwn(userInputDrafts, attentionId)) continue;
        mutated = this.syncUserInputDraftKeyInTx(state, attentionId, onCommit) || mutated;
      }

      // Voice.
      mutated = this.syncVoiceInTx(state, onCommit) || mutated;

      // Threads (including deletions).
      for (const threadId of Object.keys(state.threads)) {
        mutated = this.syncThreadInTx(state, threadId, onCommit) || mutated;
      }
      for (const threadId of this.trackedThreads.keys()) {
        if (Object.hasOwn(state.threads, threadId)) continue;
        mutated = this.syncThreadInTx(state, threadId, onCommit) || mutated;
      }

      return mutated;
    });
  }

  /** Streams a v1-compatible state.json directly from SQLite without re-stringifying turns or receipts. */
  async exportLegacyStateJson(): Promise<LegacyStateFingerprint> {
    if (this.closed) throw new Error("GeminiNest SQLite state store is closed");
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.legacyPath}.${randomUUID()}.tmp`;
    const cleanup = async () => {
      await unlinkIfExists(temporary);
    };
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        let chunks: Buffer[] = [];
        let bufferedBytes = 0;
        const flush = async () => {
          if (!chunks.length) return;
          const batch = chunks;
          chunks = [];
          bufferedBytes = 0;
          await writeChunks(file, batch);
        };
        const pushText = async (value: string) => {
          const buf = Buffer.from(value, "utf8");
          chunks.push(buf);
          bufferedBytes += buf.length;
          if (bufferedBytes >= EXPORT_CHUNK_BYTES || chunks.length >= EXPORT_CHUNK_COUNT) {
            await flush();
          }
        };

        await pushText("{");
        let rootSep = "";
        const metaRows = this.db
          .prepare(
            "SELECT key, value FROM meta ORDER BY CASE WHEN key = 'version' THEN 0 ELSE 1 END, key",
          )
          .all() as Array<{ key: string; value: string }>;
        for (const row of metaRows) {
          await pushText(`${rootSep}${JSON.stringify(row.key)}:${row.value}`);
          rootSep = ",";
        }

        await pushText(`${rootSep}"creations":{`);
        rootSep = ",";
        let mapSep = "";
        for (const row of this.db
          .prepare("SELECT creation_key, thread_id FROM creations ORDER BY creation_key")
          .iterate() as Iterable<{ creation_key: string; thread_id: string }>) {
          await pushText(
            `${mapSep}${JSON.stringify(row.creation_key)}:${JSON.stringify(row.thread_id)}`,
          );
          mapSep = ",";
        }

        await pushText('},"projectDrafts":{');
        mapSep = "";
        for (const row of this.db
          .prepare("SELECT project_id, json FROM project_drafts ORDER BY project_id")
          .iterate() as Iterable<{ project_id: string; json: string }>) {
          await pushText(`${mapSep}${JSON.stringify(row.project_id)}:${row.json}`);
          mapSep = ",";
        }

        await pushText('},"voice":{');
        mapSep = "";
        for (const row of this.db
          .prepare("SELECT id, json FROM voice_records ORDER BY id")
          .iterate() as Iterable<{ id: string; json: string }>) {
          await pushText(`${mapSep}${JSON.stringify(row.id)}:${row.json}`);
          mapSep = ",";
        }

        await pushText('},"voiceUploads":{');
        mapSep = "";
        for (const row of this.db
          .prepare("SELECT upload_id, voice_id FROM voice_uploads ORDER BY upload_id")
          .iterate() as Iterable<{ upload_id: string; voice_id: string }>) {
          await pushText(
            `${mapSep}${JSON.stringify(row.upload_id)}:${JSON.stringify(row.voice_id)}`,
          );
          mapSep = ",";
        }

        await pushText('},"userInputDrafts":{');
        mapSep = "";
        for (const row of this.db
          .prepare("SELECT attention_id, json FROM user_input_drafts ORDER BY attention_id")
          .iterate() as Iterable<{ attention_id: string; json: string }>) {
          await pushText(`${mapSep}${JSON.stringify(row.attention_id)}:${row.json}`);
          mapSep = ",";
        }

        await pushText('},"threads":{');
        const threadRows = this.db
          .prepare("SELECT id, meta_json, detail_meta_json FROM threads ORDER BY id")
          .all() as Array<{ id: string; meta_json: string; detail_meta_json: string }>;
        const receiptsStmt = this.db.prepare(
          "SELECT receipt_id, json FROM thread_receipts WHERE thread_id = ? ORDER BY receipt_id",
        );
        const turnsStmt = this.db.prepare(
          "SELECT turn_json FROM thread_turns WHERE thread_id = ? ORDER BY seq",
        );

        let threadSep = "";
        for (const row of threadRows) {
          const metaPrefix = row.meta_json === "{}" ? "{" : `${row.meta_json.slice(0, -1)},`;
          await pushText(`${threadSep}${JSON.stringify(row.id)}:${metaPrefix}"receipts":{`);
          threadSep = ",";

          let receiptSep = "";
          for (const receipt of receiptsStmt.iterate(row.id) as Iterable<{
            receipt_id: string;
            json: string;
          }>) {
            await pushText(`${receiptSep}${JSON.stringify(receipt.receipt_id)}:${receipt.json}`);
            receiptSep = ",";
          }

          const detailPrefix =
            row.detail_meta_json === "{}" ? "{" : `${row.detail_meta_json.slice(0, -1)},`;
          await pushText(`},"detail":${detailPrefix}"turns":[`);

          let turnSep = "";
          for (const turn of turnsStmt.iterate(row.id) as Iterable<{ turn_json: string }>) {
            await pushText(`${turnSep}${turn.turn_json}`);
            turnSep = ",";
          }

          await pushText("]}}");
        }

        await pushText("}}\n");
        await flush();
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.legacyPath);
      await syncPath(this.stateDir);
    } catch (error) {
      await cleanup();
      throw error;
    }

    const fingerprint = await readLegacyFingerprint(this.legacyPath);
    if (!fingerprint) throw new Error("Exported GeminiNest state.json disappeared before stat");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmts.upsertStoreMeta.run(STORE_META_FINGERPRINT, JSON.stringify(fingerprint));
      this.stmts.upsertStoreMeta.run(STORE_META_LEGACY_DIRTY, "0");
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
    this.storedFingerprint = fingerprint;
    this.legacyDirty = false;
    this.stats.legacyExports++;
    return fingerprint;
  }

  async closeAndExportLegacy(options: { skipExportIfClean?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    try {
      let shouldExport = this.legacyDirty;
      if (!shouldExport && !options.skipExportIfClean) {
        const currentFp = await readLegacyFingerprint(this.legacyPath);
        if (!currentFp || !fingerprintsEqual(currentFp, this.storedFingerprint)) {
          shouldExport = true;
        }
      }
      if (shouldExport) {
        await this.exportLegacyStateJson();
      }
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Best-effort WAL checkpoint on close.
      }
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
