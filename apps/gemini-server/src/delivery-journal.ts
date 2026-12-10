import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  pastedText,
  validPastedText,
  type ModelOption,
  type QueuedMessage,
  type TurnView,
} from "@codexnest/protocol";
import { isInternalContinuationMessageId } from "./command-wait";
import { messageTitleText } from "./title";
import type { State, StoredThread } from "./engine";

export const journalName = "delivery.journal";
const frameHeaderBytes = 40;
export const maxPayloadBytes = 128 * 1024 * 1024;
export const maxJournalBytes = 256 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type DeliveryWatermark = { epoch: string; seq: number };

export type DeliveryRecord =
  | {
      seq: number;
      kind: "enqueue";
      message: QueuedMessage & { status: "queued"; deliveryMode: "queue" | "steer" };
      fingerprint: string;
      binding?: Pick<StoredThread, "options" | "defaults"> & {
        nativeId: string;
        accountId: string;
      };
      models?: ModelOption[];
      draftUpdatedAt?: number;
      projectDraft?: { projectId: string; updatedAt: number; clearedAt: number };
    }
  | {
      seq: number;
      kind: "dispatch";
      threadId: string;
      messageId: string;
      turnId: string;
      startedAt: number;
      updatedAt: number;
    };

function requireJournal(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`Invalid GeminiNest delivery journal: ${reason}`);
}

function recordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Object.hasOwn(Object.prototype, value);
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isDeliveryRecord(value: Record<string, unknown>): value is DeliveryRecord {
  if (value.kind === "dispatch") {
    return (
      validId(value.threadId) &&
      validId(value.messageId) &&
      validId(value.turnId) &&
      timestamp(value.startedAt) &&
      timestamp(value.updatedAt)
    );
  }
  const { message, fingerprint, binding, models, draftUpdatedAt, projectDraft } = value;
  return (
    value.kind === "enqueue" &&
    recordObject(message) &&
    validId(message.id) &&
    message.id.length <= 200 &&
    validId(message.threadId) &&
    message.status === "queued" &&
    message.deliveryError === undefined &&
    (message.deliveryMode === "queue" || message.deliveryMode === "steer") &&
    timestamp(message.createdAt) &&
    typeof message.text === "string" &&
    validPastedText(message, message.text) &&
    (message.images === undefined ||
      (Array.isArray(message.images) &&
        message.images.every(
          (image) =>
            typeof image === "string" &&
            /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image),
        ))) &&
    (message.files === undefined ||
      (Array.isArray(message.files) &&
        message.files.every(
          (file) =>
            recordObject(file) && typeof file.name === "string" && typeof file.path === "string",
        ))) &&
    typeof fingerprint === "string" &&
    /^[0-9a-f]{64}$/.test(fingerprint) &&
    (binding === undefined ||
      (recordObject(binding) &&
        validId(binding.nativeId) &&
        validId(binding.accountId) &&
        (binding.defaults === undefined || recordObject(binding.defaults)) &&
        (binding.options === undefined ||
          (Array.isArray(binding.options) && binding.options.every(recordObject))))) &&
    (models === undefined ||
      (Array.isArray(models) &&
        models.every(
          (model) =>
            recordObject(model) && validId(model.id) && Array.isArray(model.reasoningEfforts),
        ))) &&
    (draftUpdatedAt === undefined || timestamp(draftUpdatedAt)) &&
    (projectDraft === undefined ||
      (recordObject(projectDraft) &&
        validId(projectDraft.projectId) &&
        timestamp(projectDraft.updatedAt) &&
        timestamp(projectDraft.clearedAt)))
  );
}

export function applyDispatchIntent(
  thread: StoredThread,
  message: QueuedMessage,
  turnId: string,
  startedAt: number,
  updatedAt: number,
  turn: TurnView | undefined,
) {
  const { detail } = thread;
  message.status = "dispatching";
  delete message.deliveryError;
  if (!turn) {
    turn = {
      id: turnId,
      status: "inProgress",
      startedAt,
      completedAt: null,
      durationMs: null,
      progress: {
        startedAt: null,
        explanation: null,
        steps: [],
        filesChanged: 0,
        additions: 0,
        deletions: 0,
      },
      items: [],
    };
    detail.turns.push(turn);
    detail.summary.currentTurnId = turnId;
  }
  turn.items.push({
    type: "userMessage",
    id: message.id,
    status: "completed",
    text: message.text,
    ...pastedText(message),
    images: message.images ?? [],
    files: message.files,
    timestamp: message.createdAt,
    phase: null,
    deliveryReceipt: { version: 0, clientId: message.id, threadId: detail.summary.id, turnId },
  });
  detail.summary.state = "running";
  detail.summary.updatedAt = updatedAt;
  return turn;
}

function applyRecord(state: State, entry: DeliveryRecord) {
  const threadId = entry.kind === "enqueue" ? entry.message.threadId : entry.threadId;
  const thread = Object.hasOwn(state.threads, threadId) && state.threads[threadId];
  requireJournal(thread && thread.detail.summary.id === threadId, "unknown thread");
  const { detail, receipts } = thread;
  if (entry.kind === "enqueue") {
    const { message, fingerprint, binding, models, draftUpdatedAt, projectDraft } = entry;
    requireJournal(
      !Object.hasOwn(receipts, message.id) &&
        !detail.queuedMessages.some((queued) => queued.id === message.id),
      "duplicate admission",
    );
    if (binding) {
      thread.nativeId = binding.nativeId;
      thread.accountId = binding.accountId;
      if (binding.options !== undefined) thread.options = binding.options;
      if (binding.defaults !== undefined) thread.defaults = binding.defaults;
    }
    if (models !== undefined) state.models = models;
    requireJournal(thread.nativeId && thread.accountId, "missing session binding");
    receipts[message.id] = { fingerprint, message };
    detail.queuedMessages.push(message);
    if (detail.draft && detail.draft.updatedAt === draftUpdatedAt) detail.draft = null;
    if (
      projectDraft &&
      detail.summary.projectId === projectDraft.projectId &&
      state.projectDrafts[projectDraft.projectId]?.updatedAt === projectDraft.updatedAt
    ) {
      state.projectDrafts[projectDraft.projectId] = {
        input: "",
        images: [],
        annotations: [],
        goalMode: false,
        updatedAt: projectDraft.clearedAt,
      };
    }
    if (
      !isInternalContinuationMessageId(message.id) &&
      !thread.customTitle &&
      detail.summary.title === "Новая сессия"
    )
      detail.summary.title = messageTitleText(message.text, message).slice(0, 100) || "Вложения";
  } else {
    const message = detail.queuedMessages.find((queued) => queued.id === entry.messageId);
    const receipt = Object.hasOwn(receipts, entry.messageId) && receipts[entry.messageId];
    requireJournal(
      message?.status === "queued" && receipt && receipt.message.status === "queued",
      "dispatch without queued receipt",
    );
    const turn = detail.turns.find((candidate) => candidate.id === entry.turnId);
    requireJournal(
      turn
        ? detail.summary.currentTurnId === turn.id &&
            turn.status === "inProgress" &&
            turn.startedAt === entry.startedAt &&
            !turn.items.some((item) => item.type === "userMessage" && item.id === message.id)
        : !detail.summary.currentTurnId,
      "dispatch conflicts with turn",
    );
    applyDispatchIntent(thread, message, entry.turnId, entry.startedAt, entry.updatedAt, turn);
    receipt.message.status = "dispatching";
    delete receipt.message.deliveryError;
  }
  detail.summary.queuedMessageCount = detail.queuedMessages.filter(
    (message) => message.deliveryMode !== "steer",
  ).length;
}

export async function replayDeliveryJournal(stateDir: string, state: State): Promise<boolean> {
  const path = join(stateDir, journalName);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return false;
  let bytes: Buffer;
  try {
    const info = await file.stat();
    requireJournal(info.isFile() && info.size <= maxJournalBytes, "invalid file size or type");
    bytes = await file.readFile();
    requireJournal(bytes.length === info.size, "file changed during recovery");
  } finally {
    await file.close();
  }
  let offset = 0;
  function nextFrame() {
    if (bytes.length - offset < 8) return;
    const size = bytes.readUInt32LE(offset);
    requireJournal(
      size > 0 && size <= maxPayloadBytes && bytes.readUInt32LE(offset + 4) === ~size >>> 0,
      "invalid frame length",
    );
    const end = offset + frameHeaderBytes + size;
    if (end > bytes.length) return;
    const payload = bytes.subarray(offset + frameHeaderBytes, end);
    const checksum = bytes.subarray(offset + 8, offset + frameHeaderBytes);
    requireJournal(
      createHash("sha256").update(payload).digest().equals(checksum),
      "checksum mismatch",
    );
    offset = end;
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(payload));
    } catch {
      requireJournal(false, "invalid UTF-8 or JSON");
    }
    requireJournal(recordObject(value), "expected an object frame");
    return value;
  }

  const header = nextFrame();
  const watermark = state.deliveryJournal;
  requireJournal(
    header?.format === 1 &&
      typeof header.epoch === "string" &&
      /^[0-9a-f]{32}$/.test(header.epoch) &&
      watermark?.epoch === header.epoch &&
      timestamp(watermark.seq),
    "missing or incompatible journal header or snapshot watermark",
  );
  let seq = 0;
  for (let entry = nextFrame(); entry; entry = nextFrame()) {
    requireJournal(entry.seq === ++seq && isDeliveryRecord(entry), "invalid record or sequence");
    if (seq > watermark.seq) applyRecord(state, entry);
  }
  requireJournal(seq >= watermark.seq, "journal ends before snapshot watermark");
  state.deliveryJournal = { epoch: watermark.epoch, seq };
  return true;
}

export async function retireDeliveryJournal(stateDir: string): Promise<void> {
  await unlink(join(stateDir, journalName));
  const directory = await open(stateDir, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
