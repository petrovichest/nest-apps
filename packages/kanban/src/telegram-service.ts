import { randomUUID } from "node:crypto";
import type {
  AttentionRequest,
  AttentionResponse,
  Project,
  TelegramBotConfigResponse,
  TelegramBotConnectionState,
  TelegramBotTestRequest,
  TelegramBotTestResponse,
  ThreadSummary,
  UpdateTelegramBotConfigRequest,
  UserInputQuestion,
  WorkerProfile,
} from "@codexnest/protocol";
import type { KanbanService } from "./service.js";
import { KanbanError } from "./store.js";
import {
  sanitizeTelegramError,
  splitTelegramText,
  TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  TelegramApiClient,
  TelegramApiError,
  type TelegramBotCommand,
  type TelegramCallbackQuery,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramUpdate,
} from "./telegram-api.js";
import {
  isValidTelegramBotToken,
  isValidTelegramChatId,
  TelegramBotStore,
  type TelegramBotState,
} from "./telegram-store.js";

const PAGE_SIZE = 8;
const MAX_CALLBACK_ENTRIES = 2000;
const DEFAULT_POLL_RETRY_DELAY_MS = 2_000;
const MAX_POLL_RETRY_DELAY_MS = 15_000;

const BOT_COMMANDS: TelegramBotCommand[] = [
  { command: "menu", description: "Главное меню" },
  { command: "sessions", description: "Список сессий" },
  { command: "new", description: "Новая сессия" },
  { command: "status", description: "Статус текущей сессии" },
  { command: "stop", description: "Остановить текущий ход" },
];

export type TelegramLastReply = {
  turnId: string;
  text: string;
};

export interface TelegramBotAdapter {
  appName: string;
  projects(): readonly Project[];
  listSessions(): ThreadSummary[];
  threadSummary(id: string): ThreadSummary | undefined;
  createSession(projectId: string): Promise<ThreadSummary>;
  sendMessage(threadId: string, text: string, clientMessageId: string): Promise<void>;
  interrupt(threadId: string): Promise<void>;
  readLastReply(threadId: string): Promise<TelegramLastReply | null>;
  listAttention(): AttentionRequest[];
  respondAttention(id: string, response: AttentionResponse): Promise<void>;
  transcribe?(audio: Buffer, contentType: string, durationMs?: number): Promise<string>;
}

export type TelegramBotKanban = Pick<KanbanService, "workers" | "startWorker">;

export interface TelegramBotServiceOptions {
  statePath: string;
  adapter: TelegramBotAdapter;
  kanban?: TelegramBotKanban;
  fetch?: typeof fetch;
  apiBaseUrl?: string;
  pollTimeoutSeconds?: number;
  pollRetryDelayMs?: number;
  onError?: (error: unknown) => void;
}

type PendingNewSession = {
  projectId: string;
  projectPath: string;
  projectName: string;
  workerId?: string;
  workerName?: string;
};

type AttentionCardRecord = {
  attentionId: string;
  threadId: string | null;
  chatId: string;
  messageId: number | null;
  baseText: string;
  resolvedByTelegram: boolean;
};

type UserInputWizardState = {
  attention: Extract<AttentionRequest, { kind: "userInput" }>;
  chatId: string;
  messageId: number | null;
  stepIndex: number;
  answers: Record<string, string[]>;
  otherAnswers: Record<string, string>;
  customByQuestion: Record<string, string>;
};

type AwaitingOtherInput = {
  attentionId: string;
  questionIndex: number;
};

type CallbackAction =
  | { kind: "selectThread"; threadId: string }
  | { kind: "newProject"; projectId: string }
  | { kind: "newPlain"; projectId: string }
  | { kind: "newWorker"; projectId: string; workerId: string; workerName: string }
  | {
      kind: "approval";
      attentionId: string;
      decision: "accept" | "acceptForSession" | "decline";
    }
  | {
      kind: "permission";
      attentionId: string;
      decision: "turn" | "session" | "decline";
    }
  | { kind: "uiOption"; attentionId: string; questionIndex: number; optionIndex: number }
  | { kind: "uiOther"; attentionId: string; questionIndex: number }
  | { kind: "uiStep"; attentionId: string; stepIndex: number }
  | { kind: "uiSubmit"; attentionId: string };

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function isThreadBusy(thread: Pick<ThreadSummary, "state" | "currentTurnId">): boolean {
  return (
    Boolean(thread.currentTurnId) ||
    thread.state === "running" ||
    thread.state === "queued" ||
    thread.state === "needsAttention"
  );
}

function threadStatusLabel(thread: Pick<ThreadSummary, "state" | "currentTurnId">): string {
  if (thread.state === "needsAttention") return "🔔 Ожидает внимания";
  if (thread.state === "running" || thread.currentTurnId) return "🟢 Выполняется";
  if (thread.state === "queued") return "🟡 В очереди";
  if (thread.state === "completed") return "✅ Завершён";
  if (thread.state === "failed") return "❌ Ошибка";
  if (thread.state === "interrupted") return "⏹ Остановлен";
  if (thread.state === "unavailable") return "⚠️ Недоступен";
  return "⚪ Ожидает";
}

function threadStatusEmoji(
  thread: Pick<ThreadSummary, "state" | "currentTurnId">,
  hasAttention: boolean,
): string {
  if (hasAttention || thread.state === "needsAttention") return "🔔";
  if (thread.state === "running" || thread.currentTurnId) return "🟢";
  if (thread.state === "queued") return "🟡";
  if (thread.state === "failed") return "❌";
  if (thread.state === "interrupted") return "⏹";
  if (thread.state === "completed") return "✅";
  return "⚪";
}

function formatPermissionsSummary(
  attention: Extract<AttentionRequest, { kind: "permissionApproval" }>,
): string {
  const parts: string[] = [];
  if (attention.permissions.network?.enabled) {
    const domains = attention.permissions.network.domains;
    parts.push(domains?.length ? `Сеть: ${domains.join(", ")}` : "Сеть: доступ разрешён");
  }
  if (attention.permissions.fileSystem?.read?.length) {
    parts.push(`Чтение: ${attention.permissions.fileSystem.read.join(", ")}`);
  }
  if (attention.permissions.fileSystem?.write?.length) {
    parts.push(`Запись: ${attention.permissions.fileSystem.write.join(", ")}`);
  }
  return parts.join("\n");
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class TelegramBotService {
  readonly store: TelegramBotStore;
  private readonly adapter: TelegramBotAdapter;
  private readonly kanban?: TelegramBotKanban;
  private readonly fetchImpl?: typeof fetch;
  private readonly apiBaseUrl?: string;
  private readonly pollTimeoutSeconds: number;
  private readonly pollRetryDelayMs: number;
  private readonly onError?: (error: unknown) => void;

  private state: TelegramBotState | null = null;
  private status: TelegramBotConnectionState = "disabled";
  private botUsername: string | null = null;
  private lastError: string | null = null;

  private api: TelegramApiClient | null = null;
  private pollController: AbortController | null = null;
  private pollTask: Promise<void> | null = null;
  private closed = false;
  private lifecycleLock: Promise<unknown> = Promise.resolve();

  private callbackSeq = 0;
  private readonly callbacks = new Map<string, CallbackAction>();
  private pendingNewSession: PendingNewSession | null = null;
  private awaitingOtherInput: AwaitingOtherInput | null = null;
  private readonly attentionCards = new Map<string, AttentionCardRecord>();
  private readonly attentionRequests = new Map<string, AttentionRequest>();
  private readonly wizards = new Map<string, UserInputWizardState>();
  private readonly deliveryQueues = new Map<string, Promise<void>>();

  constructor(options: TelegramBotServiceOptions) {
    this.store = new TelegramBotStore(options.statePath);
    this.adapter = options.adapter;
    this.kanban = options.kanban;
    this.fetchImpl = options.fetch;
    this.apiBaseUrl = options.apiBaseUrl;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS;
    this.pollRetryDelayMs = options.pollRetryDelayMs ?? DEFAULT_POLL_RETRY_DELAY_MS;
    this.onError = options.onError;
  }

  private async ensureLoaded(): Promise<TelegramBotState> {
    if (!this.state) {
      this.state = await this.store.read();
    }
    return this.state;
  }

  async initialize(): Promise<void> {
    await this.serializedLifecycle(async () => {
      this.closed = false;
      const state = await this.ensureLoaded();
      if (state.enabled && state.botToken && state.chatId) {
        this.startPollingLocked(state);
      } else {
        this.status = "disabled";
        this.botUsername = null;
        this.lastError = null;
      }
    });
  }

  async close(): Promise<void> {
    await this.serializedLifecycle(async () => {
      this.closed = true;
      await this.stopPollingLocked();
      this.status = "disabled";
      this.api = null;
      this.callbacks.clear();
      this.attentionCards.clear();
      this.attentionRequests.clear();
      this.wizards.clear();
      this.pendingNewSession = null;
      this.awaitingOtherInput = null;
    });
    await Promise.allSettled([...this.deliveryQueues.values()]);
  }

  async getConfig(): Promise<TelegramBotConfigResponse> {
    const state = await this.ensureLoaded();
    return this.publicConfig(state);
  }

  async updateConfig(patch: UpdateTelegramBotConfigRequest): Promise<TelegramBotConfigResponse> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new KanbanError("validation_failed", "Request body must be an object", 400);
    }
    const allowedKeys = new Set(["enabled", "botToken", "chatId"]);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) {
        throw new KanbanError("validation_failed", `Unknown field: ${key}`, 400);
      }
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new KanbanError("validation_failed", "enabled must be a boolean", 400);
    }
    let nextBotTokenInput: string | null | undefined;
    if (patch.botToken !== undefined) {
      if (patch.botToken === null) {
        nextBotTokenInput = null;
      } else if (typeof patch.botToken === "string") {
        const trimmed = patch.botToken.trim();
        if (!trimmed || !isValidTelegramBotToken(trimmed)) {
          throw new KanbanError(
            "validation_failed",
            "botToken must be a valid non-empty token",
            400,
          );
        }
        nextBotTokenInput = trimmed;
      } else {
        throw new KanbanError("validation_failed", "botToken must be a string or null", 400);
      }
    }
    let nextChatIdInput: string | null | undefined;
    if (patch.chatId !== undefined) {
      if (patch.chatId === null) {
        nextChatIdInput = null;
      } else if (typeof patch.chatId === "string") {
        const trimmed = patch.chatId.trim();
        if (!isValidTelegramChatId(trimmed)) {
          throw new KanbanError(
            "validation_failed",
            "chatId must be a numeric Telegram chat ID (1 to 20 digits, optional leading minus)",
            400,
          );
        }
        nextChatIdInput = trimmed;
      } else {
        throw new KanbanError("validation_failed", "chatId must be a string or null", 400);
      }
    }

    return this.serializedLifecycle(async () => {
      const previous = await this.ensureLoaded();
      const nextBotToken = nextBotTokenInput !== undefined ? nextBotTokenInput : previous.botToken;
      const nextChatId = nextChatIdInput !== undefined ? nextChatIdInput : previous.chatId;
      let nextEnabled = patch.enabled !== undefined ? patch.enabled : previous.enabled;

      if (patch.enabled === true && (!nextBotToken || !nextChatId)) {
        throw new KanbanError(
          "validation_failed",
          "Bot token and chat ID are required to enable the Telegram bot",
          400,
        );
      }
      if (patch.enabled === undefined && (!nextBotToken || !nextChatId)) {
        nextEnabled = false;
      }

      const credentialsChanged =
        nextBotToken !== previous.botToken || nextChatId !== previous.chatId;

      const { state } = await this.store.update((draft) => {
        draft.enabled = nextEnabled;
        draft.botToken = nextBotToken;
        draft.chatId = nextChatId;
        if (credentialsChanged) {
          draft.lastUpdateId = null;
        }
      });
      this.state = state;

      await this.stopPollingLocked();
      if (credentialsChanged) {
        this.botUsername = null;
        this.callbacks.clear();
        this.attentionCards.clear();
        this.attentionRequests.clear();
        this.wizards.clear();
        this.pendingNewSession = null;
        this.awaitingOtherInput = null;
      }

      if (!this.closed && state.enabled && state.botToken && state.chatId) {
        this.startPollingLocked(state);
      } else {
        this.status = "disabled";
        this.botUsername = null;
        this.lastError = null;
      }

      return this.publicConfig(state);
    });
  }

  async testConfig(input?: TelegramBotTestRequest): Promise<TelegramBotTestResponse> {
    if (
      input !== undefined &&
      (typeof input !== "object" || input === null || Array.isArray(input))
    ) {
      throw new KanbanError("validation_failed", "Request body must be an object", 400);
    }
    const state = await this.ensureLoaded();

    let token = state.botToken;
    if (input?.botToken !== undefined) {
      if (input.botToken === null) {
        token = null;
      } else if (typeof input.botToken === "string") {
        const trimmed = input.botToken.trim();
        token = trimmed.length > 0 ? trimmed : state.botToken;
      } else {
        throw new KanbanError("validation_failed", "botToken must be a string or null", 400);
      }
    }

    let chatId = state.chatId;
    if (input?.chatId !== undefined) {
      if (input.chatId === null) {
        chatId = null;
      } else if (typeof input.chatId === "string") {
        const trimmed = input.chatId.trim();
        chatId = trimmed.length > 0 ? trimmed : state.chatId;
      } else {
        throw new KanbanError("validation_failed", "chatId must be a string or null", 400);
      }
    }

    if (!token || !isValidTelegramBotToken(token)) {
      return {
        ok: false,
        botUsername: null,
        message: "Укажите корректный токен Telegram-бота.",
      };
    }
    if (!chatId || !isValidTelegramChatId(chatId)) {
      return {
        ok: false,
        botUsername: null,
        message: "Укажите корректный числовой chatId.",
      };
    }

    const client = this.createApiClient(token);
    let botUsername: string | null = null;
    try {
      const me = await client.getMe();
      botUsername = me.username ?? null;
      await client.sendMessage({
        chat_id: chatId,
        text: `✅ Подключение к ${this.adapter.appName} работает. Используйте /menu для управления сессиями.`,
      });
      return {
        ok: true,
        botUsername,
        message: botUsername
          ? `Тестовое сообщение отправлено от @${botUsername}.`
          : "Тестовое сообщение успешно отправлено.",
      };
    } catch (error) {
      return {
        ok: false,
        botUsername,
        message: sanitizeTelegramError(error, token),
      };
    }
  }

  /** Called by server event observers when a thread changes state. */
  async notifyThread(thread: ThreadSummary): Promise<void> {
    if (this.closed) return;
    const state = this.state ?? (await this.ensureLoaded());
    if (!state.enabled || !state.botToken || !state.chatId) return;
    if (!this.isTrackedThread(state, thread.id)) return;
    if (thread.currentTurnId || (thread.state !== "completed" && thread.state !== "idle")) return;

    const prior = this.deliveryQueues.get(thread.id) ?? Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.deliverThreadReply(thread);
        } catch (error) {
          this.reportError(error);
        }
      });
    this.deliveryQueues.set(thread.id, next);
    await next;
    if (this.deliveryQueues.get(thread.id) === next) {
      this.deliveryQueues.delete(thread.id);
    }
  }

  /** Called by server event observers when an attention item is created or updated. */
  async notifyAttentionUpserted(attention: AttentionRequest): Promise<void> {
    if (this.closed) return;
    const state = this.state ?? (await this.ensureLoaded());
    if (!state.enabled || !state.botToken || !state.chatId) return;
    if (!attention.threadId || !this.isTrackedThread(state, attention.threadId)) return;

    this.attentionRequests.set(attention.id, attention);
    if (this.attentionCards.has(attention.id)) return;

    await this.sendAttentionCard(attention, state.chatId);
  }

  /** Called by server event observers when an attention item is resolved or removed. */
  async notifyAttentionRemoved(attentionId: string): Promise<void> {
    this.attentionRequests.delete(attentionId);
    this.wizards.delete(attentionId);
    if (this.awaitingOtherInput?.attentionId === attentionId) {
      this.awaitingOtherInput = null;
    }
    const card = this.attentionCards.get(attentionId);
    if (!card) return;
    this.attentionCards.delete(attentionId);
    if (card.resolvedByTelegram || card.messageId === null || this.closed) return;

    const api = this.activeApi();
    if (!api) return;
    try {
      await api.editMessageText({
        chat_id: card.chatId,
        message_id: card.messageId,
        text: `${card.baseText}\n\nℹ️ Запрос закрыт.`,
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      // Best-effort cleanup; ignore if message was already edited or deleted.
    }
  }

  /** Exposed for tests to feed updates deterministically without relying on network timing. */
  async processUpdate(update: TelegramUpdate): Promise<void> {
    const state = await this.ensureLoaded();
    if (!state.enabled || !state.botToken || !state.chatId) return;
    await this.handleUpdate(update);
  }

  private publicConfig(state: TelegramBotState): TelegramBotConfigResponse {
    return {
      enabled: state.enabled,
      tokenConfigured: Boolean(state.botToken),
      chatId: state.chatId,
      botUsername: this.botUsername,
      status: this.status,
      lastError: this.lastError,
    };
  }

  private serializedLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.lifecycleLock.catch(() => undefined).then(operation);
    this.lifecycleLock = next;
    return next;
  }

  private createApiClient(botToken: string): TelegramApiClient {
    return new TelegramApiClient({
      botToken,
      fetch: this.fetchImpl,
      baseUrl: this.apiBaseUrl,
    });
  }

  private activeApi(): TelegramApiClient | null {
    const state = this.state;
    if (!state?.enabled || !state.botToken || !state.chatId) return null;
    if (!this.api) {
      this.api = this.createApiClient(state.botToken);
    }
    return this.api;
  }

  private isTrackedThread(state: TelegramBotState, threadId: string): boolean {
    return state.selectedThreadId === threadId || state.trackedThreadIds.includes(threadId);
  }

  private startPollingLocked(state: TelegramBotState): void {
    if (!state.botToken || !state.chatId) return;
    this.api = this.createApiClient(state.botToken);
    this.status = "starting";
    this.lastError = null;
    const controller = new AbortController();
    this.pollController = controller;
    const api = this.api;
    const token = state.botToken;
    this.pollTask = this.runPollingLoop(api, token, controller.signal).catch((error) => {
      if (!controller.signal.aborted) {
        this.status = "error";
        this.lastError = sanitizeTelegramError(error, token);
        this.reportError(error);
      }
    });
  }

  private async stopPollingLocked(): Promise<void> {
    const controller = this.pollController;
    const task = this.pollTask;
    this.pollController = null;
    this.pollTask = null;
    if (controller) controller.abort();
    if (task) await task.catch(() => undefined);
    this.api = null;
  }

  private async runPollingLoop(
    api: TelegramApiClient,
    botToken: string,
    signal: AbortSignal,
  ): Promise<void> {
    let commandsRegistered = false;
    let verified = false;
    let backoffMs = this.pollRetryDelayMs;

    while (!signal.aborted && !this.closed) {
      try {
        if (!verified) {
          const me = await api.getMe(signal);
          if (signal.aborted) return;
          this.botUsername = me.username ?? null;
          verified = true;
          this.status = "connected";
          this.lastError = null;
          backoffMs = this.pollRetryDelayMs;
        }

        if (!commandsRegistered) {
          try {
            await api.setMyCommands(BOT_COMMANDS, signal);
            commandsRegistered = true;
          } catch (error) {
            if (signal.aborted) return;
            this.reportError(error);
          }
        }

        const currentState = await this.ensureLoaded();
        const offset =
          currentState.lastUpdateId !== null ? currentState.lastUpdateId + 1 : undefined;
        const updates = await api.getUpdates({
          offset,
          timeout: this.pollTimeoutSeconds,
          signal,
        });
        if (signal.aborted) return;

        if (this.status !== "connected") {
          this.status = "connected";
          this.lastError = null;
        }
        backoffMs = this.pollRetryDelayMs;

        for (const update of updates) {
          if (signal.aborted) return;
          try {
            await this.handleUpdate(update);
          } catch (error) {
            this.reportError(error);
          }
          try {
            const { state } = await this.store.update((draft) => {
              if (draft.lastUpdateId === null || update.update_id > draft.lastUpdateId) {
                draft.lastUpdateId = update.update_id;
              }
            });
            this.state = state;
          } catch (error) {
            this.reportError(error);
          }
        }
      } catch (error) {
        if (signal.aborted || this.closed) return;
        this.status = "error";
        this.lastError = sanitizeTelegramError(error, botToken);
        this.reportError(error);
        await sleepAbortable(backoffMs, signal);
        backoffMs = Math.min(MAX_POLL_RETRY_DELAY_MS, Math.max(backoffMs * 2, 500));
      }
    }
  }

  private registerCallback(action: CallbackAction): string {
    this.callbackSeq += 1;
    const token = `t:${this.callbackSeq.toString(36)}`;
    this.callbacks.set(token, action);
    if (this.callbacks.size > MAX_CALLBACK_ENTRIES) {
      const oldest = this.callbacks.keys().next().value;
      if (oldest !== undefined) this.callbacks.delete(oldest);
    }
    return token;
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const state = await this.ensureLoaded();
    const configuredChatId = state.chatId;
    if (!configuredChatId) return;

    if (update.message) {
      if (String(update.message.chat.id) !== configuredChatId) {
        // Strict chatId authorization: silently ignore foreign chats.
        return;
      }
      await this.handleMessage(update.message, configuredChatId);
      return;
    }

    if (update.callback_query) {
      const queryChatId = update.callback_query.message
        ? String(update.callback_query.message.chat.id)
        : null;
      if (queryChatId !== configuredChatId) {
        // Strict chatId authorization: silently ignore foreign callback queries.
        return;
      }
      await this.handleCallbackQuery(update.callback_query, configuredChatId);
    }
  }

  private async handleMessage(message: TelegramMessage, chatId: string): Promise<void> {
    if (message.voice) {
      await this.handleVoiceMessage(message, chatId);
      return;
    }
    const rawText = typeof message.text === "string" ? message.text.trim() : "";
    if (!rawText) return;

    if (rawText.startsWith("/")) {
      const command = rawText.split(/\s+/, 1)[0]!.split("@", 1)[0]!.toLowerCase();
      if (command === "/start" || command === "/menu") {
        this.awaitingOtherInput = null;
        await this.sendMenu(chatId);
        return;
      }
      if (command === "/sessions") {
        this.awaitingOtherInput = null;
        await this.sendSessionsList(chatId, 0);
        return;
      }
      if (command === "/new") {
        this.awaitingOtherInput = null;
        await this.sendProjectList(chatId, 0);
        return;
      }
      if (command === "/status") {
        await this.sendStatus(chatId);
        return;
      }
      if (command === "/stop") {
        await this.stopSelectedSession(chatId);
        return;
      }
      if (command === "/cancel") {
        this.pendingNewSession = null;
        this.awaitingOtherInput = null;
        await this.sendMenu(chatId);
        return;
      }
    }

    await this.handleUserText(rawText, chatId, message.message_id);
  }

  private async handleVoiceMessage(message: TelegramMessage, chatId: string): Promise<void> {
    const api = this.activeApi();
    if (!api || !message.voice) return;

    if (!this.adapter.transcribe) {
      await api.sendMessage({
        chat_id: chatId,
        text: "⚠️ Распознавание речи не настроено в этом приложении.",
      });
      return;
    }

    void api.sendChatAction({ chat_id: chatId, action: "typing" }).catch(() => undefined);

    try {
      const file = await api.getFile(message.voice.file_id);
      if (!file.file_path) {
        throw new Error("Telegram не вернул путь к аудиофайлу");
      }
      const audio = await api.downloadFile(file.file_path);
      const contentType = message.voice.mime_type || "audio/ogg";
      const durationMs = Math.max(1, message.voice.duration || 1) * 1000;
      const transcript = (await this.adapter.transcribe(audio, contentType, durationMs)).trim();
      if (!transcript) {
        await api.sendMessage({
          chat_id: chatId,
          text: "⚠️ Не удалось распознать речь в голосовом сообщении.",
        });
        return;
      }

      await api.sendMessage({
        chat_id: chatId,
        text: `🎙 Распознано: ${transcript}`,
      });
      await this.handleUserText(transcript, chatId, message.message_id);
    } catch (error) {
      const reason = sanitizeTelegramError(error, this.state?.botToken);
      await api.sendMessage({
        chat_id: chatId,
        text: `❌ Не удалось обработать голосовое сообщение: ${reason}`,
      });
    }
  }

  private async handleUserText(text: string, chatId: string, messageId?: number): Promise<void> {
    const api = this.activeApi();
    if (!api) return;

    // 1. Custom "Other" answer for an active userInput question.
    if (this.awaitingOtherInput) {
      const pendingOther = this.awaitingOtherInput;
      this.awaitingOtherInput = null;
      const wizard = this.wizards.get(pendingOther.attentionId);
      if (wizard) {
        const question = wizard.attention.questions[pendingOther.questionIndex];
        if (question) {
          this.applyOtherAnswer(wizard, question, text);
          wizard.stepIndex = pendingOther.questionIndex;
          await this.renderWizard(wizard, false);
          return;
        }
      }
      // If the question already disappeared, inform user and continue cleanly.
      await api.sendMessage({
        chat_id: chatId,
        text: "ℹ️ Вопрос уже закрыт. Откройте /menu или выберите сессию.",
      });
      return;
    }

    // 2. Lazy session creation on first message for /new.
    if (this.pendingNewSession) {
      const pending = this.pendingNewSession;
      this.pendingNewSession = null;
      const clientMessageId = `tg:${messageId ?? randomUUID()}`;
      try {
        let threadId: string;
        if (pending.workerId && this.kanban) {
          const started = await this.kanban.startWorker(
            pending.workerId,
            pending.projectPath,
            randomUUID(),
          );
          threadId = started.threadId;
        } else {
          const created = await this.adapter.createSession(pending.projectId);
          threadId = created.id;
        }

        await this.selectAndTrackThread(threadId);
        await this.adapter.sendMessage(threadId, text, clientMessageId);

        const label = pending.workerName ? `работника «${pending.workerName}»` : "обычную";
        await api.sendMessage({
          chat_id: chatId,
          text: `✅ Создал ${label} сессию в проекте «${pending.projectName}» и отправил сообщение.`,
          reply_markup: {
            inline_keyboard: [
              [
                { text: "📊 Статус", callback_data: "m:status" },
                { text: "⏹ Стоп", callback_data: "m:stop" },
              ],
            ],
          },
        });
      } catch (error) {
        this.pendingNewSession = pending;
        await api.sendMessage({
          chat_id: chatId,
          text: `❌ Не удалось создать сессию: ${sanitizeTelegramError(error, this.state?.botToken)}`,
        });
      }
      return;
    }

    // 3. Send to currently selected session.
    const state = await this.ensureLoaded();
    const selectedId = state.selectedThreadId;
    const summary = selectedId ? this.adapter.threadSummary(selectedId) : undefined;
    if (selectedId && summary) {
      const wasBusy = isThreadBusy(summary);
      const clientMessageId = `tg:${messageId ?? randomUUID()}`;
      try {
        await this.selectAndTrackThread(selectedId);
        await this.adapter.sendMessage(selectedId, text, clientMessageId);
        await api.sendMessage({
          chat_id: chatId,
          text: wasBusy ? "📥 Сообщение поставлено в очередь." : "📨 Сообщение отправлено.",
        });
      } catch (error) {
        await api.sendMessage({
          chat_id: chatId,
          text: `❌ Не удалось отправить сообщение: ${sanitizeTelegramError(error, this.state?.botToken)}`,
        });
      }
      return;
    }

    // 4. No session selected.
    await api.sendMessage({
      chat_id: chatId,
      text: "Сессия не выбрана. Выберите существующую или создайте новую:",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "📋 Сессии", callback_data: "m:s:0" },
            { text: "➕ Новая сессия", callback_data: "m:p:0" },
          ],
        ],
      },
    });
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery, chatId: string): Promise<void> {
    const api = this.activeApi();
    if (!api) return;
    const data = query.data ?? "";
    const messageId = query.message?.message_id;

    const answer = async (text?: string, showAlert = false) => {
      try {
        await api.answerCallbackQuery({
          callback_query_id: query.id,
          ...(text ? { text } : {}),
          ...(showAlert ? { show_alert: true } : {}),
        });
      } catch {
        // Ignore expired callback query ack errors.
      }
    };

    // Static navigation callbacks.
    if (data === "m:menu") {
      this.pendingNewSession = null;
      this.awaitingOtherInput = null;
      await answer();
      await this.sendMenu(chatId, messageId);
      return;
    }
    if (data === "m:cancel-new") {
      this.pendingNewSession = null;
      await answer("Отменено");
      await this.sendMenu(chatId, messageId);
      return;
    }
    if (data === "m:status") {
      await answer();
      await this.sendStatus(chatId, messageId);
      return;
    }
    if (data === "m:stop") {
      await answer();
      await this.stopSelectedSession(chatId);
      return;
    }
    if (data.startsWith("m:s:")) {
      const page = Math.max(0, Number.parseInt(data.slice(4), 10) || 0);
      await answer();
      await this.sendSessionsList(chatId, page, messageId);
      return;
    }
    if (data.startsWith("m:p:")) {
      const page = Math.max(0, Number.parseInt(data.slice(4), 10) || 0);
      await answer();
      await this.sendProjectList(chatId, page, messageId);
      return;
    }

    const action = this.callbacks.get(data);
    if (!action) {
      await answer("Кнопка устарела. Откройте /menu.", true);
      return;
    }

    switch (action.kind) {
      case "selectThread": {
        await answer();
        await this.selectSessionFromUi(chatId, action.threadId, messageId);
        return;
      }
      case "newProject": {
        await answer();
        await this.sendAgentPicker(chatId, action.projectId, messageId);
        return;
      }
      case "newPlain": {
        const project = this.adapter.projects().find((item) => item.id === action.projectId);
        if (!project) {
          await answer("Проект не найден", true);
          return;
        }
        this.pendingNewSession = {
          projectId: project.id,
          projectPath: project.path,
          projectName: project.displayName,
        };
        await answer();
        await this.sendOrEdit(
          chatId,
          `➕ Новая обычная сессия\nПроект: ${project.displayName}\n\nНапишите или надиктуйте первое сообщение — сессия будет создана автоматически.`,
          {
            inline_keyboard: [[{ text: "❌ Отмена", callback_data: "m:cancel-new" }]],
          },
          messageId,
        );
        return;
      }
      case "newWorker": {
        const project = this.adapter.projects().find((item) => item.id === action.projectId);
        if (!project) {
          await answer("Проект не найден", true);
          return;
        }
        this.pendingNewSession = {
          projectId: project.id,
          projectPath: project.path,
          projectName: project.displayName,
          workerId: action.workerId,
          workerName: action.workerName,
        };
        await answer();
        await this.sendOrEdit(
          chatId,
          `➕ Новая сессия работника\nПроект: ${project.displayName}\nРаботник: ${action.workerName}\n\nНапишите или надиктуйте первое сообщение — сессия будет создана автоматически.`,
          {
            inline_keyboard: [[{ text: "❌ Отмена", callback_data: "m:cancel-new" }]],
          },
          messageId,
        );
        return;
      }
      case "approval": {
        await this.handleApprovalCallback(action, chatId, messageId, answer);
        return;
      }
      case "permission": {
        await this.handlePermissionCallback(action, chatId, messageId, answer);
        return;
      }
      case "uiOption": {
        const wizard = this.wizards.get(action.attentionId);
        if (!wizard) {
          await answer("Вопрос уже закрыт.", true);
          return;
        }
        const question = wizard.attention.questions[action.questionIndex];
        const option = question?.options?.[action.optionIndex];
        if (!question || !option) {
          await answer("Вариант не найден.", true);
          return;
        }
        this.toggleOption(wizard, question, option.label);
        wizard.stepIndex = action.questionIndex;
        await answer();
        await this.renderWizard(wizard, true);
        return;
      }
      case "uiOther": {
        const wizard = this.wizards.get(action.attentionId);
        if (!wizard) {
          await answer("Вопрос уже закрыт.", true);
          return;
        }
        const question = wizard.attention.questions[action.questionIndex];
        if (!question) {
          await answer("Вопрос не найден.", true);
          return;
        }
        this.awaitingOtherInput = {
          attentionId: action.attentionId,
          questionIndex: action.questionIndex,
        };
        await answer("Введите свой ответ сообщением");
        await api.sendMessage({
          chat_id: chatId,
          text: `✏️ Напишите или надиктуйте свой ответ на вопрос:\n«${question.question}»`,
        });
        return;
      }
      case "uiStep": {
        const wizard = this.wizards.get(action.attentionId);
        if (!wizard) {
          await answer("Вопрос уже закрыт.", true);
          return;
        }
        const bounded = Math.max(
          0,
          Math.min(wizard.attention.questions.length - 1, action.stepIndex),
        );
        wizard.stepIndex = bounded;
        await answer();
        await this.renderWizard(wizard, true);
        return;
      }
      case "uiSubmit": {
        await this.handleUserInputSubmit(action.attentionId, answer);
        return;
      }
    }
  }

  private async handleApprovalCallback(
    action: Extract<CallbackAction, { kind: "approval" }>,
    chatId: string,
    messageId: number | undefined,
    answer: (text?: string, showAlert?: boolean) => Promise<void>,
  ): Promise<void> {
    const card = this.attentionCards.get(action.attentionId);
    const response: AttentionResponse = { kind: "approval", decision: action.decision };
    try {
      if (card) card.resolvedByTelegram = true;
      await this.adapter.respondAttention(action.attentionId, response);
      const verdict =
        action.decision === "accept"
          ? "✅ Разрешено"
          : action.decision === "acceptForSession"
            ? "✅ Разрешено на всю сессию"
            : "❌ Отклонено";
      await answer(verdict);
      const targetMsgId = card?.messageId ?? messageId;
      if (targetMsgId !== undefined && targetMsgId !== null) {
        const base = card?.baseText ?? "Запрос разрешения";
        await this.sendOrEdit(
          chatId,
          `${base}\n\n${verdict}`,
          { inline_keyboard: [] },
          targetMsgId,
        );
      }
      this.attentionCards.delete(action.attentionId);
      this.attentionRequests.delete(action.attentionId);
    } catch (error) {
      if (card) card.resolvedByTelegram = false;
      await answer(
        `Ошибка: ${truncate(sanitizeTelegramError(error, this.state?.botToken), 180)}`,
        true,
      );
    }
  }

  private async handlePermissionCallback(
    action: Extract<CallbackAction, { kind: "permission" }>,
    chatId: string,
    messageId: number | undefined,
    answer: (text?: string, showAlert?: boolean) => Promise<void>,
  ): Promise<void> {
    const request =
      this.attentionRequests.get(action.attentionId) ??
      this.adapter.listAttention().find((item) => item.id === action.attentionId);
    if (!request || request.kind !== "permissionApproval") {
      await answer("Запрос уже закрыт.", true);
      return;
    }
    const card = this.attentionCards.get(action.attentionId);
    const response: AttentionResponse =
      action.decision === "decline"
        ? { kind: "permission", permissions: {}, scope: "turn" }
        : {
            kind: "permission",
            permissions: request.permissions,
            scope: action.decision === "session" ? "session" : "turn",
          };
    try {
      if (card) card.resolvedByTelegram = true;
      await this.adapter.respondAttention(action.attentionId, response);
      const verdict =
        action.decision === "turn"
          ? "✅ Права выданы на ход"
          : action.decision === "session"
            ? "✅ Права выданы на всю сессию"
            : "❌ В правах отказано";
      await answer(verdict);
      const targetMsgId = card?.messageId ?? messageId;
      if (targetMsgId !== undefined && targetMsgId !== null) {
        const base = card?.baseText ?? "Запрос прав доступа";
        await this.sendOrEdit(
          chatId,
          `${base}\n\n${verdict}`,
          { inline_keyboard: [] },
          targetMsgId,
        );
      }
      this.attentionCards.delete(action.attentionId);
      this.attentionRequests.delete(action.attentionId);
    } catch (error) {
      if (card) card.resolvedByTelegram = false;
      await answer(
        `Ошибка: ${truncate(sanitizeTelegramError(error, this.state?.botToken), 180)}`,
        true,
      );
    }
  }

  private toggleOption(
    wizard: UserInputWizardState,
    question: UserInputQuestion,
    label: string,
  ): void {
    const current = wizard.answers[question.id] ?? [];
    if (question.multiSelect) {
      if (current.includes(label)) {
        wizard.answers[question.id] = current.filter((item) => item !== label);
      } else {
        wizard.answers[question.id] = [...current, label];
      }
    } else {
      wizard.answers[question.id] = [label];
    }
  }

  private applyOtherAnswer(
    wizard: UserInputWizardState,
    question: UserInputQuestion,
    text: string,
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (question.allowOtherWithSelection) {
      wizard.otherAnswers[question.id] = trimmed;
      return;
    }
    if (question.multiSelect) {
      const prevCustom = wizard.customByQuestion[question.id];
      const base = (wizard.answers[question.id] ?? []).filter((item) => item !== prevCustom);
      wizard.customByQuestion[question.id] = trimmed;
      wizard.answers[question.id] = [...base, trimmed];
      return;
    }
    wizard.answers[question.id] = [trimmed];
  }

  private async handleUserInputSubmit(
    attentionId: string,
    answer: (text?: string, showAlert?: boolean) => Promise<void>,
  ): Promise<void> {
    const wizard = this.wizards.get(attentionId);
    if (!wizard) {
      await answer("Вопрос уже закрыт.", true);
      return;
    }

    for (let index = 0; index < wizard.attention.questions.length; index++) {
      const q = wizard.attention.questions[index]!;
      const selected = (wizard.answers[q.id] ?? []).filter((value) => value.trim().length > 0);
      const other = (wizard.otherAnswers[q.id] ?? "").trim();
      const needsSelection = q.required === true || (q.required === undefined && !other);
      if (needsSelection && selected.length === 0) {
        wizard.stepIndex = index;
        await answer(`Ответьте на вопрос ${index + 1}: ${truncate(q.question, 100)}`, true);
        await this.renderWizard(wizard, true);
        return;
      }
      if (q.otherRequired && !other) {
        wizard.stepIndex = index;
        await answer(`Заполните «Свой ответ» для вопроса ${index + 1}`, true);
        await this.renderWizard(wizard, true);
        return;
      }
    }

    const otherAnswers: Record<string, string> = {};
    for (const [key, value] of Object.entries(wizard.otherAnswers)) {
      if (value.trim()) otherAnswers[key] = value.trim();
    }
    const response: AttentionResponse = {
      kind: "userInput",
      answers: { ...wizard.answers },
      ...(Object.keys(otherAnswers).length > 0 ? { otherAnswers } : {}),
    };

    const card = this.attentionCards.get(attentionId);
    try {
      if (card) card.resolvedByTelegram = true;
      await this.adapter.respondAttention(attentionId, response);
      await answer("✅ Ответы отправлены");

      const summaryLines = wizard.attention.questions.map((q, idx) => {
        const parts = [...(wizard.answers[q.id] ?? [])];
        if (otherAnswers[q.id]) parts.push(otherAnswers[q.id]!);
        return `${idx + 1}. ${q.question}\n→ ${parts.join(", ") || "—"}`;
      });
      const text = `✅ Ответы отправлены\n\n${summaryLines.join("\n\n")}`;
      if (wizard.messageId !== null) {
        await this.sendOrEdit(wizard.chatId, text, { inline_keyboard: [] }, wizard.messageId);
      } else {
        await this.sendOrEdit(wizard.chatId, text);
      }
      this.wizards.delete(attentionId);
      this.attentionCards.delete(attentionId);
      this.attentionRequests.delete(attentionId);
      if (this.awaitingOtherInput?.attentionId === attentionId) {
        this.awaitingOtherInput = null;
      }
    } catch (error) {
      if (card) card.resolvedByTelegram = false;
      await answer(
        `Ошибка отправки: ${truncate(sanitizeTelegramError(error, this.state?.botToken), 160)}`,
        true,
      );
    }
  }

  private async renderWizard(wizard: UserInputWizardState, preferEdit: boolean): Promise<void> {
    const api = this.activeApi();
    if (!api) return;
    const total = wizard.attention.questions.length;
    const index = Math.max(0, Math.min(total - 1, wizard.stepIndex));
    const question = wizard.attention.questions[index];
    if (!question) return;

    const thread = wizard.attention.threadId
      ? this.adapter.threadSummary(wizard.attention.threadId)
      : undefined;

    const lines: string[] = [];
    lines.push(`❓ Вопрос ${index + 1} из ${total}`);
    if (thread) lines.push(`Сессия: ${thread.title || thread.id}`);
    if (question.header.trim()) lines.push(question.header.trim());
    lines.push("");
    lines.push(question.question);

    const options = question.options ?? [];
    const described = options.filter((opt) => opt.description.trim().length > 0);
    if (described.length > 0) {
      lines.push("");
      for (const opt of described) {
        lines.push(`• ${opt.label} — ${opt.description.trim()}`);
      }
    }

    const selected = wizard.answers[question.id] ?? [];
    const otherText = wizard.otherAnswers[question.id]?.trim() ?? "";
    if (selected.length > 0 || otherText) {
      lines.push("");
      if (selected.length > 0) lines.push(`Выбрано: ${selected.join(", ")}`);
      if (otherText) lines.push(`Свой ответ: ${otherText}`);
    }

    const rows: TelegramInlineKeyboardButton[][] = [];
    for (let optIdx = 0; optIdx < options.length; optIdx++) {
      const opt = options[optIdx]!;
      const isSelected = selected.includes(opt.label);
      const prefix = question.multiSelect
        ? isSelected
          ? "☑️ "
          : "☐ "
        : isSelected
          ? "✅ "
          : "🔘 ";
      rows.push([
        {
          text: `${prefix}${truncate(opt.label, 52)}`,
          callback_data: this.registerCallback({
            kind: "uiOption",
            attentionId: wizard.attention.id,
            questionIndex: index,
            optionIndex: optIdx,
          }),
        },
      ]);
    }

    if (question.isOther || options.length === 0) {
      rows.push([
        {
          text:
            otherText || (!options.length && selected.length)
              ? "✏️ Изменить свой ответ"
              : "✏️ Свой ответ",
          callback_data: this.registerCallback({
            kind: "uiOther",
            attentionId: wizard.attention.id,
            questionIndex: index,
          }),
        },
      ]);
    }

    if (total > 1) {
      const navRow: TelegramInlineKeyboardButton[] = [];
      if (index > 0) {
        navRow.push({
          text: "◀ Назад",
          callback_data: this.registerCallback({
            kind: "uiStep",
            attentionId: wizard.attention.id,
            stepIndex: index - 1,
          }),
        });
      }
      if (index < total - 1) {
        navRow.push({
          text: "Далее ▶",
          callback_data: this.registerCallback({
            kind: "uiStep",
            attentionId: wizard.attention.id,
            stepIndex: index + 1,
          }),
        });
      }
      if (navRow.length > 0) rows.push(navRow);
    }

    rows.push([
      {
        text: "📤 Отправить ответы",
        callback_data: this.registerCallback({
          kind: "uiSubmit",
          attentionId: wizard.attention.id,
        }),
      },
    ]);

    const text = truncate(lines.join("\n"), TELEGRAM_MAX_MESSAGE_LENGTH);
    const markup: TelegramInlineKeyboardMarkup = { inline_keyboard: rows };

    if (preferEdit && wizard.messageId !== null) {
      await this.sendOrEdit(wizard.chatId, text, markup, wizard.messageId);
      return;
    }

    const sent = await api.sendMessage({
      chat_id: wizard.chatId,
      text,
      reply_markup: markup,
    });
    wizard.messageId = sent.message_id;
    const card = this.attentionCards.get(wizard.attention.id);
    if (card) {
      card.messageId = sent.message_id;
      card.baseText = text;
    }
  }

  private async sendAttentionCard(attention: AttentionRequest, chatId: string): Promise<void> {
    const api = this.activeApi();
    if (!api) return;
    if (
      attention.kind !== "commandApproval" &&
      attention.kind !== "fileChangeApproval" &&
      attention.kind !== "permissionApproval" &&
      attention.kind !== "userInput"
    ) {
      return;
    }

    const record: AttentionCardRecord = {
      attentionId: attention.id,
      threadId: attention.threadId,
      chatId,
      messageId: null,
      baseText: "",
      resolvedByTelegram: false,
    };
    this.attentionCards.set(attention.id, record);

    try {
      if (attention.kind === "userInput") {
        const answers: Record<string, string[]> = {};
        const otherAnswers: Record<string, string> = {};
        if (attention.draft) {
          for (const [key, value] of Object.entries(attention.draft.answers ?? {})) {
            answers[key] = [...value];
          }
          for (const [key, value] of Object.entries(attention.draft.otherAnswers ?? {})) {
            if (value.trim()) otherAnswers[key] = value;
          }
        }
        const wizard: UserInputWizardState = {
          attention,
          chatId,
          messageId: null,
          stepIndex: 0,
          answers,
          otherAnswers,
          customByQuestion: {},
        };
        this.wizards.set(attention.id, wizard);
        await this.renderWizard(wizard, false);
        return;
      }

      const thread = attention.threadId
        ? this.adapter.threadSummary(attention.threadId)
        : undefined;
      const lines: string[] = [];
      const rows: TelegramInlineKeyboardButton[][] = [];

      if (attention.kind === "commandApproval") {
        lines.push("🔐 Запрос разрешения (команда)");
        if (thread) lines.push(`Сессия: ${thread.title || thread.id}`);
        if (attention.command) lines.push(`Команда: ${truncate(attention.command, 800)}`);
        if (attention.cwd) lines.push(`Каталог: ${attention.cwd}`);
        if (attention.networkHost) lines.push(`Сеть: ${attention.networkHost}`);
        if (attention.reason) lines.push(`Причина: ${attention.reason}`);

        const approveRow: TelegramInlineKeyboardButton[] = [
          {
            text: "✅ Разрешить",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "accept",
            }),
          },
        ];
        if (attention.canAcceptForSession) {
          approveRow.push({
            text: "✅ На всю сессию",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "acceptForSession",
            }),
          });
        }
        rows.push(approveRow);
        rows.push([
          {
            text: "❌ Отклонить",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "decline",
            }),
          },
        ]);
      } else if (attention.kind === "fileChangeApproval") {
        lines.push("📝 Запрос разрешения (изменение файлов)");
        if (thread) lines.push(`Сессия: ${thread.title || thread.id}`);
        if (attention.grantRoot) lines.push(`Каталог: ${attention.grantRoot}`);
        if (attention.reason) lines.push(`Причина: ${attention.reason}`);

        const approveRow: TelegramInlineKeyboardButton[] = [
          {
            text: "✅ Разрешить",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "accept",
            }),
          },
        ];
        if (attention.canAcceptForSession) {
          approveRow.push({
            text: "✅ На всю сессию",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "acceptForSession",
            }),
          });
        }
        rows.push(approveRow);
        rows.push([
          {
            text: "❌ Отклонить",
            callback_data: this.registerCallback({
              kind: "approval",
              attentionId: attention.id,
              decision: "decline",
            }),
          },
        ]);
      } else if (attention.kind === "permissionApproval") {
        lines.push("🔑 Запрос прав доступа");
        if (thread) lines.push(`Сессия: ${thread.title || thread.id}`);
        if (attention.cwd) lines.push(`Каталог: ${attention.cwd}`);
        if (attention.reason) lines.push(`Причина: ${attention.reason}`);
        const summary = formatPermissionsSummary(attention);
        if (summary) lines.push(summary);

        rows.push([
          {
            text: "✅ На ход",
            callback_data: this.registerCallback({
              kind: "permission",
              attentionId: attention.id,
              decision: "turn",
            }),
          },
          {
            text: "✅ На всю сессию",
            callback_data: this.registerCallback({
              kind: "permission",
              attentionId: attention.id,
              decision: "session",
            }),
          },
        ]);
        rows.push([
          {
            text: "❌ Отклонить",
            callback_data: this.registerCallback({
              kind: "permission",
              attentionId: attention.id,
              decision: "decline",
            }),
          },
        ]);
      }

      const text = truncate(lines.join("\n"), TELEGRAM_MAX_MESSAGE_LENGTH);
      record.baseText = text;
      const sent = await api.sendMessage({
        chat_id: chatId,
        text,
        reply_markup: { inline_keyboard: rows },
      });
      record.messageId = sent.message_id;
    } catch (error) {
      this.attentionCards.delete(attention.id);
      this.wizards.delete(attention.id);
      this.reportError(error);
    }
  }

  private async deliverThreadReply(thread: ThreadSummary): Promise<void> {
    const state = await this.ensureLoaded();
    if (!state.enabled || !state.botToken || !state.chatId) return;
    if (!this.isTrackedThread(state, thread.id)) return;

    const reply = await this.adapter.readLastReply(thread.id);
    if (!reply || !reply.text.trim()) return;
    if (state.deliveredTurns[thread.id] === reply.turnId) return;

    const api = this.activeApi();
    if (!api) return;

    const isSelected = state.selectedThreadId === thread.id;
    const fullText = isSelected
      ? reply.text.trim()
      : `💬 ${thread.title || "Сессия"}\n\n${reply.text.trim()}`;
    const chunks = splitTelegramText(fullText, TELEGRAM_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) return;

    const switchMarkup: TelegramInlineKeyboardMarkup | undefined = isSelected
      ? undefined
      : {
          inline_keyboard: [
            [
              {
                text: "🔀 Переключиться",
                callback_data: this.registerCallback({
                  kind: "selectThread",
                  threadId: thread.id,
                }),
              },
            ],
          ],
        };

    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      await api.sendMessage({
        chat_id: state.chatId,
        text: chunks[i]!,
        ...(isLast && switchMarkup ? { reply_markup: switchMarkup } : {}),
      });
    }

    const { state: updated } = await this.store.update((draft) => {
      this.store.recordDeliveredTurn(draft, thread.id, reply.turnId);
    });
    this.state = updated;
  }

  private projectNameForThread(thread: ThreadSummary): string | null {
    const projects = this.adapter.projects();
    if (thread.projectId) {
      const byId = projects.find((project) => project.id === thread.projectId);
      if (byId) return byId.displayName;
    }
    const byPath = projects.find((project) => project.path === thread.cwd);
    return byPath?.displayName ?? null;
  }

  private async selectAndTrackThread(threadId: string, deliveredTurnId?: string): Promise<void> {
    const { state } = await this.store.update((draft) => {
      draft.selectedThreadId = threadId;
      this.store.addTrackedThread(draft, threadId);
      if (deliveredTurnId) {
        this.store.recordDeliveredTurn(draft, threadId, deliveredTurnId);
      }
    });
    this.state = state;
  }

  private async sendMenu(chatId: string, editMessageId?: number): Promise<void> {
    const state = await this.ensureLoaded();
    const selected = state.selectedThreadId
      ? this.adapter.threadSummary(state.selectedThreadId)
      : undefined;

    const lines = [`🤖 ${this.adapter.appName}`];
    if (selected) {
      const projectName = this.projectNameForThread(selected);
      lines.push("");
      lines.push(`Текущая сессия: ${selected.title || selected.id}`);
      if (projectName) lines.push(`Проект: ${projectName}`);
      if (selected.workerSession?.name) {
        lines.push(`Работник: ${selected.workerSession.name}`);
      }
      lines.push(`Статус: ${threadStatusLabel(selected)}`);
    } else {
      lines.push("");
      lines.push("Сессия не выбрана.");
    }

    const row2: TelegramInlineKeyboardButton[] = [{ text: "📊 Статус", callback_data: "m:status" }];
    if (selected && isThreadBusy(selected)) {
      row2.push({ text: "⏹ Стоп", callback_data: "m:stop" });
    }

    await this.sendOrEdit(
      chatId,
      lines.join("\n"),
      {
        inline_keyboard: [
          [
            { text: "📋 Сессии", callback_data: "m:s:0" },
            { text: "➕ Новая сессия", callback_data: "m:p:0" },
          ],
          row2,
        ],
      },
      editMessageId,
    );
  }

  private async sendSessionsList(
    chatId: string,
    page: number,
    editMessageId?: number,
  ): Promise<void> {
    const state = await this.ensureLoaded();
    const attentionList = this.adapter.listAttention();
    const attentionThreadIds = new Set(
      attentionList.map((item) => item.threadId).filter((id): id is string => Boolean(id)),
    );

    const priority = (thread: ThreadSummary): number => {
      if (thread.state === "needsAttention" || attentionThreadIds.has(thread.id)) return 0;
      if (
        Boolean(thread.currentTurnId) ||
        thread.state === "running" ||
        thread.state === "queued"
      ) {
        return 1;
      }
      return 2;
    };

    const sessions = this.adapter
      .listSessions()
      .filter((thread) => !thread.archived && thread.relation.kind === "session")
      .sort((a, b) => {
        const diff = priority(a) - priority(b);
        if (diff !== 0) return diff;
        return b.updatedAt - a.updatedAt;
      });

    if (sessions.length === 0) {
      await this.sendOrEdit(
        chatId,
        "📋 Активных сессий пока нет.",
        {
          inline_keyboard: [
            [
              { text: "➕ Новая сессия", callback_data: "m:p:0" },
              { text: "🏠 Меню", callback_data: "m:menu" },
            ],
          ],
        },
        editMessageId,
      );
      return;
    }

    const totalPages = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
    const currentPage = Math.max(0, Math.min(totalPages - 1, page));
    const slice = sessions.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

    const rows: TelegramInlineKeyboardButton[][] = slice.map((thread) => {
      const emoji = threadStatusEmoji(thread, attentionThreadIds.has(thread.id));
      const marker = state.selectedThreadId === thread.id ? "• " : "";
      const workerPrefix = thread.workerSession?.name
        ? `[${truncate(thread.workerSession.name, 16)}] `
        : "";
      const label = `${marker}${emoji} ${workerPrefix}${truncate(thread.title || thread.id, 38)}`;
      return [
        {
          text: label,
          callback_data: this.registerCallback({ kind: "selectThread", threadId: thread.id }),
        },
      ];
    });

    const navRow: TelegramInlineKeyboardButton[] = [];
    if (currentPage > 0) {
      navRow.push({ text: "◀ Назад", callback_data: `m:s:${currentPage - 1}` });
    }
    navRow.push({ text: "🔄 Обновить", callback_data: `m:s:${currentPage}` });
    if (currentPage < totalPages - 1) {
      navRow.push({ text: "Вперёд ▶", callback_data: `m:s:${currentPage + 1}` });
    }
    rows.push(navRow);
    rows.push([
      { text: "➕ Новая сессия", callback_data: "m:p:0" },
      { text: "🏠 Меню", callback_data: "m:menu" },
    ]);

    const header =
      totalPages > 1
        ? `📋 Сессии (стр. ${currentPage + 1}/${totalPages}, всего ${sessions.length}):`
        : `📋 Сессии (${sessions.length}):`;

    await this.sendOrEdit(chatId, header, { inline_keyboard: rows }, editMessageId);
  }

  private async selectSessionFromUi(
    chatId: string,
    threadId: string,
    editMessageId?: number,
  ): Promise<void> {
    const thread = this.adapter.threadSummary(threadId);
    if (!thread) {
      await this.sendOrEdit(
        chatId,
        "⚠️ Сессия не найдена.",
        { inline_keyboard: [[{ text: "📋 Сессии", callback_data: "m:s:0" }]] },
        editMessageId,
      );
      return;
    }

    this.pendingNewSession = null;
    if (this.awaitingOtherInput) {
      const wizard = this.wizards.get(this.awaitingOtherInput.attentionId);
      if (wizard?.attention.threadId !== threadId) {
        this.awaitingOtherInput = null;
      }
    }

    const last = await this.adapter.readLastReply(threadId).catch(() => null);
    const deliveredTurnId = !isThreadBusy(thread) && last ? last.turnId : undefined;
    await this.selectAndTrackThread(threadId, deliveredTurnId);

    const projectName = this.projectNameForThread(thread);
    const activeAttentions = this.adapter
      .listAttention()
      .filter((item) => item.threadId === threadId);

    const lines: string[] = [`💬 ${thread.title || thread.id}`];
    if (projectName) lines.push(`Проект: ${projectName}`);
    if (thread.workerSession?.name) {
      lines.push(`Работник: ${thread.workerSession.name}`);
    }
    lines.push(`Статус: ${threadStatusLabel(thread)}`);
    if (thread.queuedMessageCount > 0) {
      lines.push(`В очереди сообщений: ${thread.queuedMessageCount}`);
    }
    if (activeAttentions.length > 0) {
      lines.push(`🔔 Ожидает ответов/разрешений: ${activeAttentions.length}`);
    }
    if (last?.text.trim()) {
      lines.push("");
      lines.push(`Последний ответ:\n${truncate(last.text.trim(), 700)}`);
    }

    const row1: TelegramInlineKeyboardButton[] = [{ text: "📊 Статус", callback_data: "m:status" }];
    if (isThreadBusy(thread)) {
      row1.push({ text: "⏹ Стоп", callback_data: "m:stop" });
    }
    const markup: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        row1,
        [
          { text: "📋 Сессии", callback_data: "m:s:0" },
          { text: "🏠 Меню", callback_data: "m:menu" },
        ],
      ],
    };

    await this.sendOrEdit(chatId, lines.join("\n"), markup, editMessageId);

    // Push any active attention cards for this thread that haven't been shown yet.
    for (const item of activeAttentions) {
      this.attentionRequests.set(item.id, item);
      if (!this.attentionCards.has(item.id)) {
        await this.sendAttentionCard(item, chatId);
      }
    }
  }

  private async sendProjectList(
    chatId: string,
    page: number,
    editMessageId?: number,
  ): Promise<void> {
    const projects = this.adapter.projects();
    if (projects.length === 0) {
      await this.sendOrEdit(
        chatId,
        "⚠️ Нет доступных проектов. Сначала добавьте проект в веб-интерфейсе.",
        { inline_keyboard: [[{ text: "🏠 Меню", callback_data: "m:menu" }]] },
        editMessageId,
      );
      return;
    }

    const totalPages = Math.max(1, Math.ceil(projects.length / PAGE_SIZE));
    const currentPage = Math.max(0, Math.min(totalPages - 1, page));
    const slice = projects.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

    const rows: TelegramInlineKeyboardButton[][] = slice.map((project) => [
      {
        text: `📁 ${truncate(project.displayName, 50)}`,
        callback_data: this.registerCallback({ kind: "newProject", projectId: project.id }),
      },
    ]);

    if (totalPages > 1) {
      const navRow: TelegramInlineKeyboardButton[] = [];
      if (currentPage > 0) {
        navRow.push({ text: "◀ Назад", callback_data: `m:p:${currentPage - 1}` });
      }
      if (currentPage < totalPages - 1) {
        navRow.push({ text: "Вперёд ▶", callback_data: `m:p:${currentPage + 1}` });
      }
      if (navRow.length > 0) rows.push(navRow);
    }
    rows.push([{ text: "🏠 Меню", callback_data: "m:menu" }]);

    const header =
      totalPages > 1
        ? `➕ Новая сессия — выберите проект (стр. ${currentPage + 1}/${totalPages}):`
        : "➕ Новая сессия — выберите проект:";
    await this.sendOrEdit(chatId, header, { inline_keyboard: rows }, editMessageId);
  }

  private async sendAgentPicker(
    chatId: string,
    projectId: string,
    editMessageId?: number,
  ): Promise<void> {
    const project = this.adapter.projects().find((item) => item.id === projectId);
    if (!project) {
      await this.sendProjectList(chatId, 0, editMessageId);
      return;
    }

    let workers: WorkerProfile[] = [];
    if (this.kanban) {
      try {
        const key = await this.kanban.workers.projectKey(project.path);
        workers = await this.kanban.workers.list(key);
      } catch {
        workers = [];
      }
    }

    const rows: TelegramInlineKeyboardButton[][] = [
      [
        {
          text: "💬 Обычная сессия",
          callback_data: this.registerCallback({ kind: "newPlain", projectId: project.id }),
        },
      ],
    ];

    for (const worker of workers) {
      const shortRole = worker.role.trim();
      const label = shortRole
        ? `🤖 ${truncate(worker.name, 24)} — ${truncate(shortRole, 28)}`
        : `🤖 ${truncate(worker.name, 48)}`;
      rows.push([
        {
          text: label,
          callback_data: this.registerCallback({
            kind: "newWorker",
            projectId: project.id,
            workerId: worker.id,
            workerName: worker.name,
          }),
        },
      ]);
    }

    rows.push([{ text: "◀ К проектам", callback_data: "m:p:0" }]);

    await this.sendOrEdit(
      chatId,
      `➕ Новая сессия\nПроект: ${project.displayName}\n\nВыберите тип сессии или работника:`,
      { inline_keyboard: rows },
      editMessageId,
    );
  }

  private async sendStatus(chatId: string, editMessageId?: number): Promise<void> {
    const state = await this.ensureLoaded();
    const selected = state.selectedThreadId
      ? this.adapter.threadSummary(state.selectedThreadId)
      : undefined;

    if (!selected) {
      await this.sendOrEdit(
        chatId,
        `📊 ${this.adapter.appName}\n\nСессия не выбрана.`,
        {
          inline_keyboard: [
            [
              { text: "📋 Сессии", callback_data: "m:s:0" },
              { text: "➕ Новая сессия", callback_data: "m:p:0" },
            ],
            [{ text: "🏠 Меню", callback_data: "m:menu" }],
          ],
        },
        editMessageId,
      );
      return;
    }

    const projectName = this.projectNameForThread(selected);
    const activeAttentions = this.adapter
      .listAttention()
      .filter((item) => item.threadId === selected.id);

    const lines = [
      `📊 Статус — ${this.adapter.appName}`,
      "",
      `Сессия: ${selected.title || selected.id}`,
      ...(projectName ? [`Проект: ${projectName}`] : []),
      ...(selected.workerSession?.name ? [`Работник: ${selected.workerSession.name}`] : []),
      `Состояние: ${threadStatusLabel(selected)}`,
      ...(selected.queuedMessageCount > 0 ? [`В очереди: ${selected.queuedMessageCount}`] : []),
      ...(activeAttentions.length > 0 ? [`Ожидает внимания: ${activeAttentions.length}`] : []),
    ];

    const row1: TelegramInlineKeyboardButton[] = [
      { text: "🔄 Обновить", callback_data: "m:status" },
    ];
    if (isThreadBusy(selected)) {
      row1.push({ text: "⏹ Стоп", callback_data: "m:stop" });
    }

    await this.sendOrEdit(
      chatId,
      lines.join("\n"),
      {
        inline_keyboard: [
          row1,
          [
            { text: "📋 Сессии", callback_data: "m:s:0" },
            { text: "🏠 Меню", callback_data: "m:menu" },
          ],
        ],
      },
      editMessageId,
    );
  }

  private async stopSelectedSession(chatId: string): Promise<void> {
    const api = this.activeApi();
    if (!api) return;
    const state = await this.ensureLoaded();
    const selectedId = state.selectedThreadId;
    if (!selectedId || !this.adapter.threadSummary(selectedId)) {
      await api.sendMessage({
        chat_id: chatId,
        text: "⚠️ Сессия не выбрана.",
      });
      return;
    }

    try {
      await this.adapter.interrupt(selectedId);
      await api.sendMessage({
        chat_id: chatId,
        text: "⏹ Отправлена команда остановки текущего хода.",
      });
    } catch (error) {
      await api.sendMessage({
        chat_id: chatId,
        text: `❌ Не удалось остановить сессию: ${sanitizeTelegramError(error, this.state?.botToken)}`,
      });
    }
  }

  private async sendOrEdit(
    chatId: string,
    text: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    editMessageId?: number,
  ): Promise<void> {
    const api = this.activeApi();
    if (!api) return;
    if (editMessageId !== undefined) {
      try {
        await api.editMessageText({
          chat_id: chatId,
          message_id: editMessageId,
          text,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        return;
      } catch (error) {
        if (error instanceof TelegramApiError && error.isNotModified()) return;
        // Fall through to sendMessage if original message cannot be edited.
      }
    }
    await api.sendMessage({
      chat_id: chatId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  private reportError(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // Never let error reporting throw.
    }
  }
}
