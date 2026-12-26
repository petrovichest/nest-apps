import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const TELEGRAM_CHAT_ID_RE = /^-?\d{1,20}$/;
export const MAX_TELEGRAM_TRACKED_THREADS = 50;
export const MAX_TELEGRAM_DELIVERED_TURNS = 100;
const MAX_TELEGRAM_TOKEN_LENGTH = 512;

export type TelegramPendingUpdate = {
  requestedAt: number;
  previousVersion: string;
  targetVersion: string | null;
};

export type TelegramBotState = {
  version: 1;
  enabled: boolean;
  botToken: string | null;
  chatId: string | null;
  selectedThreadId: string | null;
  lastUpdateId: number | null;
  trackedThreadIds: string[];
  deliveredTurns: Record<string, string>;
  pendingUpdate: TelegramPendingUpdate | null;
};

export function isValidTelegramChatId(value: string): boolean {
  return TELEGRAM_CHAT_ID_RE.test(value);
}

export function isValidTelegramBotToken(value: string): boolean {
  if (value.length === 0 || value.length > MAX_TELEGRAM_TOKEN_LENGTH || /\s/.test(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function defaultState(): TelegramBotState {
  return {
    version: 1,
    enabled: false,
    botToken: null,
    chatId: null,
    selectedThreadId: null,
    lastUpdateId: null,
    trackedThreadIds: [],
    deliveredTurns: {},
    pendingUpdate: null,
  };
}

function normalizeTrackedThreadIds(
  ids: readonly unknown[],
  selectedThreadId: string | null,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const item of ids) {
    if (typeof item !== "string" || !item.trim()) continue;
    const id = item.trim();
    if (seen.has(id)) {
      const idx = ordered.indexOf(id);
      if (idx >= 0) ordered.splice(idx, 1);
    } else {
      seen.add(id);
    }
    ordered.push(id);
  }
  if (selectedThreadId && !seen.has(selectedThreadId)) {
    ordered.push(selectedThreadId);
  }
  if (ordered.length <= MAX_TELEGRAM_TRACKED_THREADS) return ordered;
  const trimmed = ordered.slice(-MAX_TELEGRAM_TRACKED_THREADS);
  if (selectedThreadId && !trimmed.includes(selectedThreadId)) {
    trimmed[0] = selectedThreadId;
  }
  return trimmed;
}

function normalizeDeliveredTurns(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] =>
      entry[0].length > 0 && typeof entry[1] === "string" && entry[1].length > 0,
  );
  const sliced =
    entries.length > MAX_TELEGRAM_DELIVERED_TURNS
      ? entries.slice(-MAX_TELEGRAM_DELIVERED_TURNS)
      : entries;
  return Object.fromEntries(sliced);
}

function normalizePendingUpdate(raw: unknown): TelegramPendingUpdate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (
    typeof data.requestedAt !== "number" ||
    !Number.isFinite(data.requestedAt) ||
    data.requestedAt < 0
  ) {
    return null;
  }
  if (typeof data.previousVersion !== "string" || !data.previousVersion.trim()) {
    return null;
  }
  const targetVersion =
    typeof data.targetVersion === "string" && data.targetVersion.trim()
      ? data.targetVersion.trim()
      : null;
  return {
    requestedAt: Math.trunc(data.requestedAt),
    previousVersion: data.previousVersion.trim(),
    targetVersion,
  };
}

function normalizeState(raw: unknown): TelegramBotState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultState();
  const data = raw as Record<string, unknown>;
  const enabled = typeof data.enabled === "boolean" ? data.enabled : false;
  const botToken =
    typeof data.botToken === "string" && isValidTelegramBotToken(data.botToken.trim())
      ? data.botToken.trim()
      : null;
  const chatId =
    typeof data.chatId === "string" && isValidTelegramChatId(data.chatId.trim())
      ? data.chatId.trim()
      : null;
  const selectedThreadId =
    typeof data.selectedThreadId === "string" && data.selectedThreadId.trim()
      ? data.selectedThreadId.trim()
      : null;
  const lastUpdateId =
    typeof data.lastUpdateId === "number" && Number.isSafeInteger(data.lastUpdateId)
      ? data.lastUpdateId
      : null;
  const trackedThreadIds = normalizeTrackedThreadIds(
    Array.isArray(data.trackedThreadIds) ? data.trackedThreadIds : [],
    selectedThreadId,
  );
  const deliveredTurns = normalizeDeliveredTurns(data.deliveredTurns);
  const pendingUpdate = normalizePendingUpdate(data.pendingUpdate);
  return {
    version: 1,
    enabled,
    botToken,
    chatId,
    selectedThreadId,
    lastUpdateId,
    trackedThreadIds,
    deliveredTurns,
    pendingUpdate,
  };
}

async function writePrivateAtomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export class TelegramBotStore {
  private queue: Promise<unknown> = Promise.resolve();
  private cached: TelegramBotState | null = null;

  constructor(readonly statePath: string) {}

  async read(): Promise<TelegramBotState> {
    if (this.cached) return structuredClone(this.cached);
    try {
      const content = await readFile(this.statePath, "utf8");
      const parsed = normalizeState(JSON.parse(content));
      this.cached = parsed;
      return structuredClone(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const initial = defaultState();
        this.cached = initial;
        return structuredClone(initial);
      }
      throw error;
    }
  }

  async update<T>(
    mutate: (state: TelegramBotState) => T | Promise<T>,
  ): Promise<{ state: TelegramBotState; result: T }> {
    const operation = this.queue
      .catch(() => undefined)
      .then(async () => {
        const current = await this.read();
        const result = await mutate(current);
        const normalized = normalizeState(current);
        await writePrivateAtomicJson(this.statePath, normalized);
        this.cached = normalized;
        return { state: structuredClone(normalized), result };
      });
    this.queue = operation;
    return operation;
  }

  addTrackedThread(state: TelegramBotState, threadId: string): void {
    state.trackedThreadIds = normalizeTrackedThreadIds(
      [...state.trackedThreadIds.filter((id) => id !== threadId), threadId],
      state.selectedThreadId,
    );
  }

  recordDeliveredTurn(state: TelegramBotState, threadId: string, turnId: string): void {
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(state.deliveredTurns)) {
      if (key !== threadId) next[key] = value;
    }
    next[threadId] = turnId;
    state.deliveredTurns = normalizeDeliveredTurns(next);
  }
}
