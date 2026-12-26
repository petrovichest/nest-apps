import { validOpenRouterSlug } from "./openrouter-gateway";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { ReplyCheck, TitleGenerator } from "./title";
import {
  AUTO_FINISH_INTERVAL_MS,
  collectAutoFinishThreadIds,
  copyPastedMessage,
  pastedText,
  serializePastedMessage,
  sessionTitleSource,
  trimPastedMessage,
  validPastedText,
} from "@codexnest/protocol";
import type { WorkerCompletionObserver } from "@nest-apps/kanban";
import type {
  AppSnapshot,
  AttentionRequest,
  CodexRateLimitsResponse,
  CodexRateLimitsState,
  ClaudeAccountsStatus,
  AttentionResponse,
  GlobalPermissionSettings,
  ModelOption,
  Project,
  QueuedMessage,
  QueueMessageRequest,
  ServerEvent,
  ServerFrame,
  SessionSettings,
  ThreadDetail,
  ThreadDraft,
  ThreadFileAttachment,
  BrowserThreadStatus,
  ThreadSummary,
  UpdateThreadDraftRequest,
  UpdateQueuedMessageRequest,
  UpdateUserInputDraftRequest,
} from "@codexnest/protocol";
import { AttachmentStore } from "./attachments";
import { ClaudeProcess } from "./claude";
import { readHistory, readSubagentHistory } from "./history";
import type { SessionManager } from "./manager";
import { NativeView, type SubagentLaunch } from "./native-view";
import { parseClaudeUsage } from "./rate-limits";
import type { RunnerConnection } from "./rpc";
import { forkOperation, forkTarget, touchFork, UiStore, type UiThread } from "./ui-store";
import { writeJsonAtomic } from "./io";
import { isMainNativeEvent, nativeQuotaFailure, quotaModel } from "./quota-recovery";
import {
  AppError,
  assertUuid,
  record,
  type CommandReceipt,
  type PendingRequest,
  type RpcMessage,
  type RunnerEvent,
  type RunnerSnapshot,
  type ClaudePermissionMode,
  stableUuid,
  subagentThreadId,
} from "./types";

const RATE_LIMITS_POLL_MS = 300_000;
const MAX_PLAN_TEXTS = 20;
const PLAN_REVIEW_MESSAGE =
  "ClaudeNest is showing this plan to the user for review. End your turn now without further " +
  "tool calls or a summary of the plan. The user will either approve it or reply with changes.";
const QUESTIONS_SKIPPED_MESSAGE =
  "The user did not answer these questions and sent a message instead. Read that message and " +
  "respond to it first; ask a question again only if it is still needed.";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function commandId(value: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    return value.toLowerCase();
  return stableUuid(value);
}
export function emptyDraft(): ThreadDraft {
  return { input: "", images: [], goalMode: false, annotations: [], updatedAt: Date.now() };
}
export function validateDraft(value: UpdateThreadDraftRequest): void {
  if (
    typeof value.input !== "string" ||
    !Array.isArray(value.images) ||
    !Array.isArray(value.annotations) ||
    !validPastedText(value, value.input) ||
    (value.files !== undefined && !Array.isArray(value.files)) ||
    value.images.some(
      (image) =>
        !image ||
        typeof image.id !== "string" ||
        typeof image.name !== "string" ||
        typeof image.url !== "string",
    )
  )
    throw new AppError("invalid_request", "Invalid draft");
}
function blankThread(
  id: string,
  cwd: string,
  projectId: string | null,
  title = "Новая сессия",
  updatedAt = Date.now(),
): UiThread {
  return {
    id,
    cwd,
    projectId,
    title,
    createdAt: updatedAt,
    updatedAt,
    readAt: updatedAt,
    viewedAt: updatedAt,
    pinned: false,
    archived: false,
    settings: { collaborationMode: "default" },
    draft: null,
    queue: [],
    deliveries: {},
  };
}

/** Adapts independent Claude owners to the existing Nest UI contract. */
type ThreadWorkspace = {
  cwd: string;
  title?: string;
  model?: string;
  workerContext?: string;
  settings?: SessionSettings;
};

export class UiService extends EventEmitter {
  readonly store: UiStore;
  readonly attachments: AttachmentStore;
  readonly instanceId = randomUUID();
  sequence = 0;
  forksEnabled = false;
  private views = new Map<string, NativeView>();
  private owners = new Map<string, RunnerSnapshot>();
  /** Disconnected owners cannot be assumed idle until their subscription is restored. */
  private unobservedAccounts = new Map<string, string | undefined>();
  private warmupReady = false;
  private subscriptions = new Map<string, RunnerConnection>();
  private attaching = new Map<string, Promise<void>>();
  private dispatches = new Map<string, Promise<void>>();
  private stops = new Map<string, Promise<void>>();
  private permissionUpdates = new Map<string, Promise<void>>();
  private approving = new Set<string>();
  /** Highest known subtree cost per thread; keeps the shown amount monotonic. */
  private readonly costHighWater = new Map<
    string,
    { usd: number; estimated: boolean; seen: boolean }
  >();
  /** Bumped whenever the effective permission mode of any session may change. */
  private permissionEpoch = 0;
  private creations = new Map<
    string,
    { fingerprint: string; promise: Promise<{ thread: ThreadSummary; draft: ThreadDraft | null }> }
  >();
  private closed = false;
  private dispatchDeferred = false;
  private reconnect?: NodeJS.Timeout;
  private rateLimits: CodexRateLimitsState = {
    limits: null,
    updatedAt: null,
    refreshing: false,
    refreshError: false,
  };
  private rateLimitsRequest?: Promise<CodexRateLimitsResponse>;
  private rateLimitsTimer?: NodeJS.Timeout;
  private autoFinishTimer?: NodeJS.Timeout;
  private autoFinishRunning = false;
  private autoFinishPromise?: Promise<number>;
  private readonly quotaEvents = new Map<string, Record<string, unknown>[]>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly manualRecoveries = new Map<string, Promise<void>>();
  private manualRecoveryTarget(status: ClaudeAccountsStatus | undefined): string | undefined {
    if (!status || status.autoSwitch) return undefined;
    const selected = status.accounts.find((account) => account.id === status.currentAccountId);
    return selected && selected.authenticated && !selected.connectionError
      ? selected.id
      : undefined;
  }
  private readonly accountsChanged = (status: ClaudeAccountsStatus): void => {
    this.publish({ type: "claudeAccounts.changed", claudeAccounts: status });
    const selected = status.accounts.find((account) => account.id === status.currentAccountId);
    this.setRateLimits(
      selected?.rateLimits ?? {
        limits: null,
        updatedAt: null,
        refreshing: false,
        refreshError: false,
      },
    );
    if (!status.autoSwitch) {
      const manualTarget = this.manualRecoveryTarget(status);
      for (const thread of Object.values(this.store.data.threads)) {
        if (thread.archived || thread.subagent) continue;
        const recovery = thread.quotaRecovery;
        if (!recovery) continue;
        if (
          recovery.state === "pending" ||
          (recovery.state === "resuming" && !this.manualRecoveries.has(thread.id))
        ) {
          const continuationId = recovery.continuationId;
          const failedAccountId = recovery.failedAccountId;
          void this.store
            .update((data) => {
              const current = data.threads[thread.id]?.quotaRecovery;
              if (
                current?.continuationId === continuationId &&
                (current.state === "pending" ||
                  (current.state === "resuming" && !this.manualRecoveries.has(thread.id)))
              )
                current.state = "waiting";
            })
            .then(() => {
              if (this.closed) return;
              this.publish({ type: "thread.upserted", thread: this.summary(thread.id) });
              if (manualTarget && manualTarget !== failedAccountId)
                this.recoverQuotaManual(thread.id, manualTarget);
            });
          continue;
        }
        if (
          recovery.state === "waiting" &&
          manualTarget &&
          manualTarget !== recovery.failedAccountId
        )
          this.recoverQuotaManual(thread.id, manualTarget);
      }
      return;
    }
    for (const thread of Object.values(this.store.data.threads))
      if (
        !thread.archived &&
        !thread.subagent &&
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      )
        this.recoverQuota(thread.id);
  };
  constructor(
    readonly manager: SessionManager,
    private readonly generateTitle?: TitleGenerator,
    /** Tells a finished board task's question from a done result. */
    readonly checkReply?: ReplyCheck,
    readonly chooseWorkerModel?: (
      prompt: string,
      model?: string,
      endpoint?: string,
    ) => Promise<string>,
  ) {
    super();
    this.store = new UiStore(
      manager.config.stateDir,
      manager.config.openRouter ? "manual" : undefined,
    );
    this.attachments = new AttachmentStore(join(manager.config.stateDir, "attachments"));
  }
  async initialize(
    options: {
      probeModels?: boolean;
      pollRateLimits?: boolean;
      deferDispatch?: boolean;
      seed?: Parameters<UiStore["initialize"]>[0];
    } = {},
  ): Promise<void> {
    this.dispatchDeferred = options.deferDispatch ?? false;
    await this.store.initialize(options.seed);
    if (this.manager.accounts) {
      this.manager.accounts.on("changed", this.accountsChanged);
      this.accountsChanged(this.manager.accounts.status());
    }
    const pendingForks = new Set(this.unpublishedForkTargetIds());
    const sessions = ((await this.manager.list()) as Array<Record<string, unknown>>).filter(
      (session) => !pendingForks.has(String(session.sessionId)),
    );
    await this.store.update((data) => {
      for (const session of sessions) {
        const id = String(session.sessionId),
          cwd = String(session.cwd ?? "");
        if (!cwd || data.threads[id]) continue;
        const project = data.projects.find((item) => item.path === cwd);
        data.threads[id] = blankThread(
          id,
          cwd,
          project?.id ?? null,
          String(session.title ?? `Claude ${id.slice(0, 8)}`),
          Number(session.updatedAt) || Date.now(),
        );
        data.threads[id]!.readAt = 0;
        data.threads[id]!.viewedAt = 0;
        data.threads[id]!.nativeHistory = typeof session.title === "string";
      }
    });
    for (const session of sessions) {
      if (!session.managed) continue;
      const id = String(session.sessionId);
      if (this.manager.accounts) {
        const descriptor = await this.manager.descriptor(id);
        this.unobservedAccounts.set(
          id,
          descriptor?.accountId ??
            (descriptor
              ? this.manager.accounts.accountIdForConfigDir(descriptor.configDir)
              : undefined),
        );
      }
      if (session.state !== "unavailable") await this.attach(id).catch(() => undefined);
      else if (this.manager.accounts) {
        const saved = await this.manager.savedSnapshot(id);
        if (saved?.state === "closed") this.unobservedAccounts.delete(id);
        if (saved) await this.observeQuotaFailure(id, saved);
      }
      if (!this.subscriptions.has(id)) await this.reconcileDeadOwner(id).catch(() => undefined);
    }
    this.warmupReady = true;
    this.manager.accounts?.accountActivityChanged();
    if (options.probeModels !== false && !this.store.data.models.length)
      await this.probeModels().catch(() => undefined);
    if (!this.manager.accounts && (options.pollRateLimits ?? options.probeModels !== false)) {
      this.rateLimitsTimer = setInterval(() => this.pollRateLimits(), RATE_LIMITS_POLL_MS);
      this.rateLimitsTimer.unref();
      this.pollRateLimits();
    }
    this.reconnect = setInterval(() => {
      for (const thread of Object.values(this.store.data.threads)) {
        if (!this.subscriptions.has(thread.id))
          void this.manager
            .descriptor(thread.id)
            .then((descriptor) => (descriptor ? this.attach(thread.id) : undefined))
            .catch(() => this.reconcileDeadOwner(thread.id).catch(() => undefined));
        if (thread.queue.length) this.schedule(thread.id);
        if (
          !thread.archived &&
          !thread.subagent &&
          thread.quotaRecovery &&
          ["pending", "resuming"].includes(thread.quotaRecovery.state) &&
          this.manager.accounts?.status().autoSwitch
        )
          this.recoverQuota(thread.id);
      }
    }, 5_000);
    this.reconnect.unref();
    const accountsStatus = this.manager.accounts?.status();
    const manualTarget = this.manualRecoveryTarget(accountsStatus);
    for (const thread of Object.values(this.store.data.threads))
      if (
        !thread.archived &&
        !thread.subagent &&
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      ) {
        if (accountsStatus?.autoSwitch) this.recoverQuota(thread.id);
        else if (manualTarget && manualTarget !== thread.quotaRecovery.failedAccountId)
          this.recoverQuotaManual(thread.id, manualTarget);
      } else if (thread.queue.length) this.schedule(thread.id);
    this.scheduleAutoFinish(
      this.manager.accepting && !this.dispatchDeferred ? 0 : AUTO_FINISH_INTERVAL_MS,
    );
  }
  /** Uses subscription state only; a warm-up must never delay a user's message with extra RPC. */
  accountIdle(accountId: string): boolean {
    if (!this.warmupReady || this.closed || !this.manager.accepting) return false;
    if ([...this.unobservedAccounts.values()].some((id) => !id || id === accountId)) return false;
    for (const owner of this.owners.values()) {
      const id = owner.accountId;
      if (
        (!id || id === accountId) &&
        (owner.awaitingResult ||
          owner.pendingRequests.length ||
          !["idle", "interrupted", "failed", "closed"].includes(owner.state))
      )
        return false;
    }
    // Queued deliveries cover the gap before the owner's running event arrives.
    const selectedId = this.manager.accounts?.status().currentAccountId;
    return !Object.values(this.store.data.threads).some((thread) => {
      if (thread.subagent || !thread.queue.length) return false;
      const ownerId = this.owners.get(thread.id)?.accountId;
      return thread.queue.some((message) => {
        const targetId = message.deliveryMode === "steer" ? ownerId : selectedId;
        return !targetId || targetId === accountId;
      });
    });
  }
  /** Runs a short-lived CLI that never receives a prompt or persists a session. */
  private async withProbe<T>(use: (process: ClaudeProcess) => Promise<T>): Promise<T> {
    const cwd = join(this.manager.config.stateDir, "model-probe");
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const account = await this.manager.accounts?.launchAccount();
    const process = new ClaudeProcess({
      claudeBin: this.manager.config.claudeBin,
      cwd,
      sessionId: randomUUID(),
      resume: false,
      noSessionPersistence: true,
      env: {
        CLAUDE_CONFIG_DIR: account?.defaultConfig
          ? undefined
          : (account?.configDir ?? this.manager.config.configDir),
      },
      proxy: account?.proxy,
    });
    process.on("error", () => undefined);
    try {
      await process.start();
      return await use(process);
    } finally {
      await process.stop();
    }
  }
  async probeModels(): Promise<void> {
    await this.withProbe(async (process) => {
      if (process.supportedModels.length)
        await this.store.update((data) => {
          data.models = process.supportedModels;
        });
    });
  }
  async readRateLimits(): Promise<CodexRateLimitsResponse> {
    if (this.manager.accounts) {
      const status = this.manager.accounts.status();
      await this.manager.accounts.refresh(status.currentAccountId ?? undefined);
      const updated = this.manager.accounts.status();
      const limits = updated.accounts.find((account) => account.id === updated.currentAccountId)
        ?.rateLimits.limits;
      if (!limits) throw new AppError("unavailable", "Selected account usage is unavailable", 503);
      return limits;
    }
    return parseClaudeUsage(await this.withProbe((process) => process.readUsage()));
  }
  private setRateLimits(state: CodexRateLimitsState): void {
    this.rateLimits = state;
    this.publish({ type: "codexRateLimits.changed", codexRateLimits: state });
  }
  refreshRateLimits(): Promise<CodexRateLimitsResponse> {
    if (this.manager.accounts) return this.readRateLimits();
    if (this.rateLimitsRequest) return this.rateLimitsRequest;
    if (this.closed) return Promise.reject(new AppError("unavailable", "Service is closing", 503));
    this.setRateLimits({ ...this.rateLimits, refreshing: true, refreshError: false });
    this.rateLimitsRequest = this.readRateLimits()
      .then((limits) => {
        this.setRateLimits({
          limits,
          updatedAt: Date.now(),
          refreshing: false,
          refreshError: false,
        });
        return limits;
      })
      .catch((error: unknown) => {
        this.setRateLimits({ ...this.rateLimits, refreshing: false, refreshError: true });
        throw error;
      })
      .finally(() => {
        this.rateLimitsRequest = undefined;
      });
    return this.rateLimitsRequest;
  }
  private pollRateLimits(): void {
    if (!this.closed) void this.refreshRateLimits().catch(() => undefined);
  }
  private browserStatus?: (threadId: string) => BrowserThreadStatus;
  private onWorkerCompletion?: WorkerCompletionObserver;
  private workerSummaryProvider?: (
    id: string,
  ) => Pick<ThreadSummary, "workerSession" | "workerCompletionNotification" | "scheduledRun">;
  private workerTurnMemory?: (id: string, cwd: string) => Promise<string | undefined>;

  setWorkerSummaryProvider(
    provider: (
      id: string,
    ) => Pick<ThreadSummary, "workerSession" | "workerCompletionNotification" | "scheduledRun">,
    onCompletion: WorkerCompletionObserver,
    turnMemory?: NonNullable<UiService["workerTurnMemory"]>,
  ): void {
    this.workerSummaryProvider = provider;
    this.onWorkerCompletion = onCompletion;
    this.workerTurnMemory = turnMemory;
    this.manager.setWorkerMemorySessions((id) =>
      Boolean(
        this.store.data.threads[id]?.initialWorkerContext ||
        (turnMemory && provider(id).workerSession),
      ),
    );
  }

  setBrowserStatusProvider(provider: (threadId: string) => BrowserThreadStatus): void {
    this.browserStatus = provider;
  }
  publish(event: ServerEvent): void {
    if (this.closed) return;
    const sequence = ++this.sequence;
    this.emit("frame", {
      type: "event",
      sequence,
      version: { instanceId: this.instanceId, sequence },
      event,
    } satisfies ServerFrame);
  }
  *unpublishedForkTargetIds(): Iterable<string> {
    for (const operation of Object.values(this.store.data.forkOperations ?? {}))
      if (operation.summary.status !== "ready") yield operation.targetId;
  }
  get threadIds(): string[] {
    return Object.keys(this.store.data.threads);
  }
  thread(id: string): UiThread {
    assertUuid(id);
    const thread = this.store.data.threads[id.toLowerCase()];
    if (!thread) throw new AppError("not_found", "Session not found", 404);
    return thread;
  }
  project(id: string): Project {
    const project = this.store.data.projects.find((item) => item.id === id);
    if (!project) throw new AppError("not_found", "Project not found", 404);
    return project;
  }
  modelOptions(): ModelOption[] {
    if (this.manager.config.openRouter) return this.manager.config.openRouter.models;
    return this.store.data.models.map((model) => ({
      id: model.value,
      displayName: model.displayName,
      description: model.description,
      isDefault: model.value === "default",
      reasoningEfforts: (model.supportedEffortLevels ?? []).map((value) => ({
        value,
        description: null,
        isDefault: value === "high",
      })),
      serviceTiers: [],
      supportsPersonality: false,
    }));
  }
  summary(id: string): ThreadSummary {
    const thread = this.thread(id),
      owner = this.owners.get(id),
      view = this.views.get(id);
    if (thread.subagent) return this.subagentSummary(thread);
    const last = view?.turns().at(-1);
    // An unconfirmed steer is never resent and is hidden from the queue, so nothing waits on it.
    const waiting = thread.queue.some(
      (message) => message.deliveryMode !== "steer" || !message.deliveryError,
    );
    const state = owner?.pendingRequests.length
      ? "needsAttention"
      : thread.quotaRecovery && ["pending", "resuming"].includes(thread.quotaRecovery.state)
        ? "running"
        : thread.quotaRecovery?.state === "waiting"
          ? "queued"
          : thread.quotaRecovery?.state === "cancelled" &&
              thread.quotaRecovery.cancelledByUser &&
              last?.status === "failed"
            ? "interrupted"
            : owner?.state === "running" || owner?.state === "starting"
              ? "running"
              : waiting
                ? "queued"
                : owner?.state === "failed"
                  ? "failed"
                  : owner?.state === "interrupted"
                    ? "interrupted"
                    : last?.status === "failed"
                      ? "failed"
                      : last?.status === "interrupted"
                        ? "interrupted"
                        : last
                          ? "completed"
                          : "idle";
    const summary: ThreadSummary = {
      id,
      ...this.workerSummaryProvider?.(id),
      projectId: thread.projectId,
      title: thread.title,
      preview: thread.queue.at(-1)?.text ?? "",
      cwd: thread.cwd,
      state,
      unread: thread.updatedAt > thread.readAt,
      unseen: thread.updatedAt > thread.viewedAt,
      pinned: thread.pinned,
      archived: thread.archived,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      currentTurnId: view?.currentTurnId ?? null,
      queuedMessageCount: thread.queue.filter((message) => message.deliveryMode !== "steer").length,
      browserStatus: this.browserStatus?.(id) ?? "disabled",
      settings: thread.settings,
      ...(thread.awaitingPlanResponse ? { awaitingPlanResponse: true } : {}),
      ...(thread.dismissedPlanTurnId ? { dismissedPlanTurnId: thread.dismissedPlanTurnId } : {}),
      ...(thread.quotaRecovery &&
      ["pending", "waiting", "resuming", "failed"].includes(thread.quotaRecovery.state)
        ? {
            quotaRecovery: {
              state:
                thread.quotaRecovery.state === "waiting"
                  ? ("waiting" as const)
                  : thread.quotaRecovery.state === "failed"
                    ? ("failed" as const)
                    : ("resuming" as const),
              message:
                thread.quotaRecovery.state === "waiting"
                  ? thread.quotaRecovery.reason === "authentication"
                    ? "Нет доступного аккаунта Claude. Войдите в аккаунт в настройках; задача продолжится автоматически."
                    : this.manager.accounts?.status().autoSwitch === false
                      ? "Лимит аккаунта исчерпан. Выберите другой аккаунт в настройках — задача продолжится автоматически."
                      : "Нет аккаунта с доступной квотой. Ожидаем восстановления лимитов."
                  : thread.quotaRecovery.state === "failed"
                    ? (thread.quotaRecovery.error ??
                      "Не удалось продолжить сессию после переключения аккаунта.")
                    : "Переключаем аккаунт и продолжаем незавершённую задачу…",
            },
          }
        : {}),
      permissionPreset:
        this.store.data.permissionMode === "bypassPermissions" ||
        owner?.permissionMode === "bypassPermissions"
          ? "full-access"
          : (owner?.permissionMode ?? this.store.data.permissionMode) === "acceptEdits"
            ? "auto"
            : "ask",
      relation: {
        kind: "session",
        sessionId: id,
        ...(thread.forkedFromId ? { forkedFromId: thread.forkedFromId } : {}),
      },
      canAcceptDirectInput: true,
      codexSettings: {
        model: owner?.model ?? view?.model ?? thread.settings.model ?? null,
        reasoningEffort: thread.settings.reasoningEffort ?? null,
      },
      ...this.contextUsage(view, [thread.settings.model, owner?.model, view?.model]),
    };
    this.addCostUsage(summary, id);
    return summary;
  }
  /** The window comes from a finished turn; without one the model name and the size decide. */
  private contextUsage(
    view: NativeView | undefined,
    models: Array<string | undefined>,
  ): Pick<ThreadSummary, "contextUsage"> {
    const context = view?.context;
    if (!context) return {};
    const million =
      models.some((model) => /\[1m\]/i.test(model ?? "")) || (context.used ?? 0) > 200_000;
    return {
      contextUsage: {
        usedTokens: context.used,
        windowTokens: context.window ?? (million ? 1_000_000 : 200_000),
      },
    };
  }
  /** Prices come from the OpenRouter catalog; the Claude CLI reports tokens, not USD. */
  private modelPrice(model: string): ModelOption["openRouter"] | undefined {
    const options = this.modelOptions(),
      normalized = model.replace(/\[1m\]$/i, ""),
      bare = normalized.startsWith("openrouter/")
        ? normalized.slice("openrouter/".length)
        : normalized;
    return (
      options.find((option) => option.id === model)?.openRouter ??
      options.find((option) => option.id === normalized || option.id === bare)?.openRouter
    );
  }
  /** Estimated cost of the tokens this view billed, or none when no model price is known. */
  private directCost(id: string): { usd: number; estimated: boolean; hasUsage: boolean } {
    let usd = 0,
      billed = false;
    for (const entry of this.views.get(id)?.usage ?? []) {
      if (!entry.input && !entry.output && !entry.cacheRead && !entry.cacheWrite) continue;
      const price = this.modelPrice(entry.model);
      if (!price) continue;
      billed = true;
      // A model that publishes no cache rate handles cached input at its prompt rate.
      usd +=
        (entry.input * price.inputPrice +
          entry.output * price.outputPrice +
          entry.cacheRead * (price.cacheReadPrice ?? price.inputPrice) +
          entry.cacheWrite * (price.cacheWritePrice ?? price.inputPrice)) /
        1_000_000;
    }
    return { usd, estimated: billed, hasUsage: billed };
  }
  /** A session's own cost plus every native subagent it launched. */
  private subtreeCost(
    id: string,
    seen = new Set<string>(),
  ): { usd: number; estimated: boolean; hasUsage: boolean } {
    if (seen.has(id)) return { usd: 0, estimated: false, hasUsage: false };
    seen.add(id);
    const own = this.directCost(id);
    let usd = own.usd,
      estimated = own.estimated,
      hasUsage = own.hasUsage;
    for (const child of Object.values(this.store.data.threads)) {
      if (child.subagent?.parentId !== id) continue;
      const cost = this.subtreeCost(child.id, seen);
      usd += cost.usd;
      estimated ||= cost.estimated;
      hasUsage ||= cost.hasUsage;
    }
    return { usd, estimated, hasUsage };
  }
  /** Adds the monotonic subtree cost once any priced usage has been observed. */
  private addCostUsage(summary: ThreadSummary, id: string): void {
    const cost = this.subtreeCost(id),
      previous = this.costHighWater.get(id);
    if (!cost.hasUsage && previous?.seen !== true) return;
    const usd = Math.max(cost.usd, previous?.usd ?? 0),
      estimated = previous && previous.usd >= cost.usd ? previous.estimated : cost.estimated;
    this.costHighWater.set(id, { usd, estimated, seen: true });
    summary.costUsage = { usd, estimated };
  }
  private subagentLaunch(thread: UiThread): SubagentLaunch | undefined {
    const subagent = thread.subagent;
    return subagent
      ? this.views
          .get(subagent.parentId)
          ?.subagents()
          .find((launch) => launch.toolUseId === subagent.toolUseId)
      : undefined;
  }
  private subagentStatus(thread: UiThread): SubagentLaunch["status"] {
    const status = this.subagentLaunch(thread)?.status ?? thread.subagent!.status;
    // A subagent runs inside its parent's CLI; without that owner it can no longer run.
    return status === "running" && !this.owners.has(thread.subagent!.parentId)
      ? "interrupted"
      : status;
  }
  private subagentSummary(thread: UiThread): ThreadSummary {
    const subagent = thread.subagent!,
      view = this.views.get(thread.id);
    const summary: ThreadSummary = {
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      preview: "",
      cwd: thread.cwd,
      state: this.subagentStatus(thread),
      unread: false,
      unseen: false,
      pinned: false,
      archived: thread.archived,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      currentTurnId: view?.currentTurnId ?? null,
      queuedMessageCount: 0,
      browserStatus: "disabled",
      settings: thread.settings,
      relation: {
        kind: "subagent",
        sessionId: thread.id,
        parentThreadId: subagent.parentId,
        nickname: null,
        role: subagent.agentType,
      },
      canAcceptDirectInput: false,
      codexSettings: { model: view?.model ?? null, reasoningEffort: null },
    };
    this.addCostUsage(summary, thread.id);
    return summary;
  }
  /** Registers native subagents launched by a session as read-only child threads. */
  private async syncSubagents(parentId: string): Promise<void> {
    const parent = this.store.data.threads[parentId],
      view = this.views.get(parentId);
    if (!parent || parent.subagent || !view) return;
    const changed = view.subagents().filter((launch) => {
      const saved = this.store.data.threads[launch.threadId];
      return saved?.subagent?.status !== launch.status || saved.title !== launch.title;
    });
    if (!changed.length) return;
    await this.store.update((data) => {
      for (const launch of changed) {
        const thread =
          data.threads[launch.threadId] ??
          blankThread(
            launch.threadId,
            parent.cwd,
            parent.projectId,
            launch.title,
            launch.startedAt ?? Date.now(),
          );
        thread.title = launch.title;
        thread.subagent = {
          parentId,
          toolUseId: launch.toolUseId,
          agentType: launch.agentType,
          status: launch.status,
        };
        data.threads[launch.threadId] = thread;
      }
    });
    for (const launch of changed) {
      if (launch.status !== "running")
        for (const event of this.views.get(launch.threadId)?.settle(launch.status) ?? [])
          this.publish(event);
      this.publish({ type: "thread.upserted", thread: this.summary(launch.threadId) });
    }
  }
  /**
   * Loads every registered subagent so the parent's cost covers its native subtree.
   * Open subagent views replay their turns to connected clients as before.
   */
  private async loadSubagentViews(parentId: string): Promise<void> {
    for (const thread of Object.values(this.store.data.threads)) {
      if (thread.subagent?.parentId !== parentId) continue;
      const open = this.views.has(thread.id);
      this.views.delete(thread.id);
      for (const turn of (await this.view(thread.id)).turns())
        if (open) this.publish({ type: "turn.replaced", threadId: thread.id, turn });
    }
  }
  snapshot(): AppSnapshot {
    return {
      provider: this.manager.config.openRouter ? "open" : "claude",
      capabilities: {
        codexManagement: false,
        rateLimits: !this.manager.config.openRouter,
        plan: true,
        team: false,
        goal: false,
        forks: this.forksEnabled,
        browserIntegration: Boolean(this.browserStatus),
        fullTextSearch: true,
        sessionApprovalGrants: true,
        skills: true,
        gitChanges: true,
        artifacts: this.manager.artifactsEnabled,
        appUpdates: !this.manager.config.openRouter || this.manager.config.managedInstall === true,
        reasoningEffort: true,
      },
      instanceId: this.instanceId,
      sequence: this.sequence,
      uiLanguage: this.store.data.uiLanguage,
      connection: { state: "ready", message: null, syncedAt: new Date().toISOString() },
      codexRateLimits: this.rateLimits,
      ...(this.manager.accounts ? { claudeAccounts: this.manager.accounts.status() } : {}),
      projects: this.store.data.projects,
      threads: this.threadIds.map((id) => this.summary(id)),
      attention: this.attention(),
      models: this.modelOptions(),
      taskDefaults: this.store.data.taskDefaults,
      permissionSettings: this.permissionSettings(),
      forkOperations: this.forksEnabled
        ? Object.values(this.store.data.forkOperations ?? {})
            .filter((operation) => !operation.removed)
            .map((operation) => operation.summary)
        : [],
      voiceTranscriptions: Object.values(this.store.data.voice)
        .filter((value) => !value.cancelled && !value.applied)
        .map((value) => value.job),
    };
  }
  permissionSettings(): GlobalPermissionSettings {
    return {
      preset:
        this.store.data.permissionMode === "bypassPermissions"
          ? "full-access"
          : this.store.data.permissionMode === "acceptEdits"
            ? "auto"
            : "ask",
      version: String(this.store.data.permissionVersion),
      overridden: false,
      message: null,
    };
  }
  async setPermissions(mode: ClaudePermissionMode, expectedVersion?: unknown): Promise<void> {
    await this.store.update((data) => {
      if (expectedVersion !== undefined && expectedVersion !== String(data.permissionVersion))
        throw new AppError("conflict", "Permission settings changed", 409);
      data.permissionMode = mode;
      data.permissionVersion++;
    });
    this.permissionEpoch++;
    this.publish({ type: "permissions.changed", permissionSettings: this.permissionSettings() });
    await Promise.all([...this.owners.keys()].map((id) => this.applyPermissions(id)));
  }
  private applyPermissions(id: string): Promise<void> {
    const existing = this.permissionUpdates.get(id);
    if (existing) return existing;
    const task = (async () => {
      let epoch: number;
      do {
        epoch = this.permissionEpoch;
        await this.applyPermissionsOnce(id);
      } while (!this.closed && epoch !== this.permissionEpoch);
    })().finally(() => this.permissionUpdates.delete(id));
    this.permissionUpdates.set(id, task);
    return task;
  }
  private async applyPermissionsOnce(id: string): Promise<void> {
    const owner = this.owners.get(id);
    if (!owner) return;
    const mode = this.permissionMode(this.thread(id));
    if (
      owner.capabilities?.livePermissionMode &&
      owner.permissionMode !== mode &&
      !["starting", "failed", "closed"].includes(owner.state)
    ) {
      try {
        await this.manager.command(id, "setPermissionMode", {
          requestId: randomUUID(),
          permissionMode: mode,
        });
        owner.permissionMode = mode;
      } catch {
        // Legacy CLI owners finish their work without being replaced or interrupted.
      }
    }
    for (const request of [...owner.pendingRequests])
      if (!(await this.presentPlan(id, request))) await this.autoApprove(id, request);
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
  }
  /** Plan mode follows the session; every other session uses the global permission mode. */
  permissionMode(thread: UiThread): ClaudePermissionMode {
    return thread.settings.collaborationMode === "plan" ? "plan" : this.store.data.permissionMode;
  }
  /**
   * ExitPlanMode would approve the plan inside Claude's turn. Like Codex, the plan instead
   * ends the turn and waits for the user to implement it or reply with revisions.
   */
  private async presentPlan(id: string, request: PendingRequest): Promise<boolean> {
    if (request.toolName !== "ExitPlanMode") return false;
    const key = `${id}:${request.requestId}`;
    if (this.approving.has(key)) return true;
    this.approving.add(key);
    try {
      await this.manager.command(id, "respond", {
        requestId: commandId(`plan:${key}`),
        targetRequestId: request.requestId,
        response: { behavior: "deny", message: PLAN_REVIEW_MESSAGE },
      });
      const owner = this.owners.get(id);
      if (owner)
        owner.pendingRequests = owner.pendingRequests.filter(
          (item) => item.requestId !== request.requestId,
        );
      const text = typeof request.input.plan === "string" ? request.input.plan : "",
        presented = text ? this.views.get(id)?.presentPlan(request.toolUseId, text) : undefined;
      await this.store.update((data) => {
        const thread = data.threads[id];
        if (!thread) return;
        thread.awaitingPlanResponse = true;
        delete thread.dismissedPlanTurnId;
        if (presented)
          thread.planTexts = Object.fromEntries(
            [
              ...Object.entries(thread.planTexts ?? {}).filter(
                ([toolUseId]) => toolUseId !== presented.toolUseId,
              ),
              [presented.toolUseId, text] as const,
            ].slice(-MAX_PLAN_TEXTS),
          );
      });
      for (const event of presented?.events ?? []) this.publish(event);
      this.publish({ type: "attention.removed", attentionId: key });
      return true;
    } catch {
      // Keep the native request visible so the user can still answer it.
      return !this.owners
        .get(id)
        ?.pendingRequests.some((item) => item.requestId === request.requestId);
    } finally {
      this.approving.delete(key);
    }
  }
  async dismissPlan(id: string, turnId: string): Promise<ThreadSummary> {
    this.thread(id);
    await this.store.update((data) => {
      const thread = data.threads[id]!;
      if (!thread.awaitingPlanResponse)
        throw new AppError("conflict", "The plan no longer awaits a response", 409);
      thread.awaitingPlanResponse = false;
      thread.dismissedPlanTurnId = turnId;
      thread.settings = { ...thread.settings, collaborationMode: "default" };
    });
    this.permissionEpoch++;
    await this.applyPermissions(id);
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
    return this.summary(id);
  }
  private async autoApprove(id: string, request: PendingRequest): Promise<boolean> {
    if (
      this.store.data.permissionMode !== "bypassPermissions" ||
      request.toolName === "AskUserQuestion" ||
      (request.kind !== "toolApproval" &&
        !(request.kind === undefined && /^(?:[A-Z]|mcp__)/.test(request.toolName)))
    )
      return false;
    const key = `${id}:${request.requestId}`;
    if (this.approving.has(key)) return true;
    this.approving.add(key);
    try {
      await this.manager.command(id, "respond", {
        requestId: commandId(`full-access:${key}`),
        targetRequestId: request.requestId,
        response: { behavior: "allow", updatedInput: request.input },
      });
      const owner = this.owners.get(id);
      if (owner)
        owner.pendingRequests = owner.pendingRequests.filter(
          (item) => item.requestId !== request.requestId,
        );
      this.publish({ type: "attention.removed", attentionId: key });
      return true;
    } catch {
      // Cancellation can race a grant; keep unresolved requests visible for recovery.
      return !this.owners
        .get(id)
        ?.pendingRequests.some((item) => item.requestId === request.requestId);
    } finally {
      this.approving.delete(key);
    }
  }
  private async view(id: string): Promise<NativeView> {
    const saved = this.views.get(id);
    if (saved) return saved;
    const thread = this.thread(id);
    if (thread.subagent) {
      const { parentId, toolUseId } = thread.subagent;
      const view = new NativeView(id, thread.cwd, toolUseId);
      const history = await readSubagentHistory(
        this.manager.config.configDir,
        parentId,
        toolUseId,
      ).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const live = (this.owners.get(parentId)?.currentEvents ?? []).filter(
        (event) => event.parent_tool_use_id === toolUseId,
      );
      view.reset([...history, ...live], { live: this.subagentStatus(thread) === "running" });
      this.views.set(id, view);
      return view;
    }
    const view = new NativeView(id, thread.cwd, undefined, thread.inheritedThrough);
    for (const continuationId of thread.quotaContinuationIds ?? [])
      view.rememberQuotaContinuation(continuationId);
    for (const [toolUseId, text] of Object.entries(thread.planTexts ?? {}))
      view.rememberPlanText(toolUseId, text);
    const history = await readHistory(this.manager.config.configDir, id).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    view.reset(history?.messages ?? [], { interruptedTurns: thread.interruptedTurns });
    this.views.set(id, view);
    await this.syncSubagents(id);
    await this.loadSubagentViews(id);
    return view;
  }
  async detail(id: string): Promise<ThreadDetail> {
    const view = await this.view(id);
    return {
      version: { instanceId: this.instanceId, sequence: this.sequence },
      summary: this.summary(id),
      turns: view.turns(),
      queuedMessages: this.thread(id).queue,
      olderTurnsCursor: null,
      draft: this.thread(id).draft,
    };
  }
  async hasToolImagePath(id: string, path: string): Promise<boolean> {
    return (await this.view(id)).hasToolImagePath(path);
  }
  async refresh(id: string): Promise<ThreadDetail> {
    if (!this.subscriptions.has(id)) {
      this.views.delete(id);
      await this.view(id);
      await this.attach(id).catch(() => undefined);
    }
    return this.detail(id);
  }
  attach(id: string): Promise<void> {
    if (this.closed || this.subscriptions.has(id)) return Promise.resolve();
    const current = this.attaching.get(id);
    if (current) return current;
    const task = this.attachOnce(id).finally(() => this.attaching.delete(id));
    this.attaching.set(id, task);
    return task;
  }
  private async attachOnce(id: string): Promise<void> {
    const view = await this.view(id),
      connection = await this.manager.subscribe(id);
    if (this.closed) {
      connection.close();
      return;
    }
    this.subscriptions.set(id, connection);
    let incoming = Promise.resolve();
    connection.on("message", (message: RpcMessage) => {
      incoming = incoming
        .then(async () => {
          if ("snapshot" in message) {
            const owner = message.snapshot;
            owner.accountId ??= this.unobservedAccounts.get(id);
            this.owners.set(id, owner);
            this.unobservedAccounts.delete(id);
            this.manager.accounts?.accountActivityChanged();
            this.quotaEvents.set(id, this.quotaEvidence(owner.currentEvents));
            await this.applyPermissions(id);
            const history = await readHistory(this.manager.config.configDir, id).catch(() => null);
            view.reset([...(history?.messages ?? []), ...owner.currentEvents], {
              live: ["running", "waiting"].includes(owner.state),
              preserveInputs: true,
              interruptedTurns: this.thread(id).interruptedTurns,
            });
            if (["failed", "closed"].includes(owner.state)) await this.settleStoppedTurn(id, owner);
            if (
              !this.manager.config.openRouter &&
              owner.supportedModels?.length &&
              !isDeepStrictEqual(this.store.data.models, owner.supportedModels)
            )
              await this.store.update((data) => {
                data.models = owner.supportedModels!;
              });
            // A short turn can finish before the first subscription reaches the owner.
            if (
              owner.currentEvents.some(
                (event) => event.type === "result" && isMainNativeEvent(event),
              )
            ) {
              const completion = this.observeWorkerCompletion(id, view, owner);
              if (completion) await completion;
            }
            this.publish({ type: "models.changed", models: this.modelOptions() });
            for (const turn of view.turns())
              this.publish({ type: "turn.replaced", threadId: id, turn });
            await this.syncSubagents(id);
            await this.loadSubagentViews(id);
            for (const attention of this.attention().filter((item) => item.threadId === id))
              this.publish({ type: "attention.upserted", attention });
            this.publish({ type: "thread.upserted", thread: this.summary(id) });
            await this.observeQuotaFailure(id, owner);
            this.schedule(id);
          } else if ("event" in message) await this.ingest(id, view, message.event);
        })
        .catch(() => this.publish({ type: "resync.required" }));
    });
    connection.once("close", () => {
      if (this.subscriptions.get(id) === connection) {
        this.subscriptions.delete(id);
        const owner = this.owners.get(id);
        if (owner?.state !== "closed") this.unobservedAccounts.set(id, owner?.accountId);
        for (const request of owner?.pendingRequests ?? [])
          this.publish({ type: "attention.removed", attentionId: `${id}:${request.requestId}` });
        this.owners.delete(id);
        this.manager.accounts?.accountActivityChanged();
        if (!this.closed) void this.reconcileDeadOwner(id).catch(() => undefined);
      }
      if (!this.closed) this.publish({ type: "thread.upserted", thread: this.summary(id) });
    });
    await connection.request("subscribe", {});
    await incoming;
  }
  private async ingest(id: string, view: NativeView, event: RunnerEvent): Promise<void> {
    const owner = this.owners.get(id);
    if (!owner) return;
    owner.sequence = event.sequence;
    if (event.kind === "native") {
      let native = record(event.data);
      // Older live owners omit timestamps. Stamp only newly received events,
      // never historical/currentEvents replay during subscription recovery.
      if (
        !(typeof native.timestamp === "number" && Number.isFinite(native.timestamp)) &&
        !(typeof native.timestamp === "string" && Number.isFinite(Date.parse(native.timestamp)))
      )
        native = { ...native, timestamp: Date.now() };
      const childToolUseId =
        typeof native.parent_tool_use_id === "string" ? native.parent_tool_use_id : "";
      if (isMainNativeEvent(native)) {
        const nativeModel =
          native.type === "system" && native.subtype === "init"
            ? native.model
            : native.type === "assistant" &&
                native.message &&
                typeof native.message === "object" &&
                !Array.isArray(native.message)
              ? (native.message as Record<string, unknown>).model
              : undefined;
        if (typeof nativeModel === "string" && quotaModel(nativeModel)) owner.model = nativeModel;
        let evidence = this.quotaEvents.get(id) ?? [];
        if (native.type === "user" && native.claudenest_delivery !== "steer") evidence = [];
        evidence.push(...this.quotaEvidence([native]));
        this.quotaEvents.set(id, evidence.slice(-50));
      }
      const usageBefore = view.usageVersion;
      if (childToolUseId) {
        const childId = subagentThreadId(id, childToolUseId);
        // Cost and status stay live even if the user never opened the subagent thread.
        let childView = this.views.get(childId);
        const loaded = !childView && Boolean(this.store.data.threads[childId]);
        if (loaded) childView = await this.view(childId);
        const childUsageBefore = childView?.usageVersion;
        for (const update of childView?.apply(native) ?? []) this.publish(update);
        if (childView && (loaded || childView.usageVersion !== childUsageBefore)) {
          this.publish({ type: "thread.upserted", thread: this.summary(childId) });
          this.publish({ type: "thread.upserted", thread: this.summary(id) });
        }
      }
      const contextBefore = view.context?.used;
      for (const update of view.apply(native)) this.publish(update);
      if (native.type !== "stream_event") await this.syncSubagents(id);
      if (
        (view.context?.used !== contextBefore || view.usageVersion !== usageBefore) &&
        native.type !== "result"
      )
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
      if (native.type === "result" && isMainNativeEvent(native)) {
        const failure = nativeQuotaFailure(this.quotaEvents.get(id) ?? []);
        owner.quotaFailure = failure ? { terminalSequence: event.sequence, ...failure } : undefined;
        await this.observeQuotaFailure(id, owner);
        if (owner.state === "interrupted") owner.awaitingResult = false;
        await this.touch(id);
        const completion = this.observeWorkerCompletion(id, view, owner);
        if (completion) await completion;
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
        this.schedule(id);
      }
    } else if (event.kind === "state") {
      const data = record(event.data);
      owner.state = data.state as RunnerSnapshot["state"];
      if (typeof data.awaitingResult === "boolean") owner.awaitingResult = data.awaitingResult;
      if (["failed", "closed"].includes(owner.state)) await this.settleStoppedTurn(id, owner);
      this.publish({ type: "thread.upserted", thread: this.summary(id) });
      this.schedule(id);
    } else if (event.kind === "request") {
      const request = event.data as PendingRequest;
      owner.pendingRequests = [
        ...owner.pendingRequests.filter((item) => item.requestId !== request.requestId),
        request,
      ];
      if (!(await this.presentPlan(id, request)) && !(await this.autoApprove(id, request))) {
        const attention = this.toAttention(id, request);
        this.publish({ type: "attention.upserted", attention });
      }
      this.publish({ type: "thread.upserted", thread: this.summary(id) });
    } else if (event.kind === "request.cancelled") {
      const requestId = String(record(event.data).requestId);
      owner.pendingRequests = owner.pendingRequests.filter((item) => item.requestId !== requestId);
      this.publish({ type: "attention.removed", attentionId: `${id}:${requestId}` });
    } else if (event.kind === "command") {
      const receipt = event.data as CommandReceipt;
      owner.commands = [
        ...owner.commands.filter((item) => item.requestId !== receipt.requestId),
        receipt,
      ];
      const pending = this.thread(id).queue.find((message) => message.id === receipt.requestId);
      if (pending?.deliveryMode === "steer") {
        if (receipt.status === "completed") await this.accepted(id, pending.id);
        else if (receipt.status === "unknown")
          await this.deliveryError(
            id,
            pending.id,
            "Claude receipt has an unknown outcome; automatic resend is disabled",
            false,
          );
      }
      this.schedule(id);
    }
    if (
      ["state", "request", "request.cancelled"].includes(event.kind) ||
      (event.kind === "native" && record(event.data).type === "result")
    )
      this.manager.accounts?.accountActivityChanged();
  }
  private observeWorkerCompletion(id: string, view: NativeView, owner: RunnerSnapshot) {
    if (this.workerSummaryProvider?.(id).workerCompletionNotification === undefined) return;
    const turn = view.turns().at(-1);
    if (!turn || turn.completedAt === null || turn.status === "inProgress") return;
    return this.onWorkerCompletion?.(id, {
      id: turn.id,
      completedAt: turn.completedAt,
      completed:
        turn.status === "completed" &&
        !this.thread(id).awaitingPlanResponse &&
        !owner.pendingRequests.length,
      inputIds: turn.items.filter((item) => item.type === "userMessage").map(({ id }) => id),
    });
  }

  private async touch(id: string): Promise<void> {
    await this.store.update((data) => {
      const thread = data.threads[id]!;
      thread.updatedAt = Math.max(Date.now(), thread.updatedAt + 1);
    });
  }

  private quotaEvidence(events: Record<string, unknown>[]): Record<string, unknown>[] {
    return events.filter(
      (event) =>
        isMainNativeEvent(event) &&
        (event.type === "rate_limit_event" ||
          event.type === "result" ||
          (event.type === "assistant" && typeof event.error === "string")),
    );
  }

  private async observeQuotaFailure(id: string, owner: RunnerSnapshot): Promise<void> {
    if (!this.manager.accounts || this.thread(id).subagent || this.thread(id).archived) return;
    const failure =
      owner.quotaFailure ??
      (() => {
        const detected = nativeQuotaFailure(owner.currentEvents);
        return detected ? { ...detected, terminalSequence: owner.sequence } : undefined;
      })();
    if (!failure) return;
    const saved = this.thread(id).quotaRecovery;
    if (
      saved?.failedRunnerInstanceId === owner.runnerInstanceId &&
      saved.terminalSequence === failure.terminalSequence
    )
      return;
    const descriptor = await this.manager.descriptor(id);
    const failedAccountId =
      owner.accountId ??
      descriptor?.accountId ??
      (descriptor ? this.manager.accounts.accountIdForConfigDir(descriptor.configDir) : undefined);
    if (failure.reason === "authentication" && failedAccountId)
      await this.manager.accounts.invalidateAuth(failedAccountId, descriptor?.configDir);
    const autoSwitch = this.manager.accounts.status().autoSwitch;
    await this.store.update((data) => {
      const thread = data.threads[id]!;
      const continuationId = stableUuid(
        `quota:${id}:${owner.runnerInstanceId}:${failure.terminalSequence}`,
      );
      thread.quotaContinuationIds = [
        ...new Set([...(thread.quotaContinuationIds ?? []), continuationId]),
      ];
      thread.quotaRecovery = {
        ...(failure.reason ? { reason: failure.reason } : {}),
        failedRunnerInstanceId: owner.runnerInstanceId,
        terminalSequence: failure.terminalSequence,
        failedAccountId,
        model: quotaModel(owner.model ?? descriptor?.model, owner.supportedModels),
        continuationId,
        confirmed: failure.confirmed,
        failedResetAt: failure.resetAt,
        state: autoSwitch ? "pending" : "waiting",
      };
    });
    this.views.get(id)?.rememberQuotaContinuation(this.thread(id).quotaRecovery!.continuationId);
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
    if (autoSwitch) this.recoverQuota(id);
  }

  private recoverQuota(id: string): void {
    if (
      this.closed ||
      !this.manager.accepting ||
      this.recoveries.has(id) ||
      this.manualRecoveries.has(id) ||
      !this.manager.accounts
    )
      return;
    const thread = this.thread(id);
    if (thread.archived || thread.subagent) return;
    const recovery = thread.quotaRecovery;
    if (!recovery || !["pending", "waiting", "resuming"].includes(recovery.state)) return;
    const allowed = () =>
      !this.closed &&
      !this.thread(id).archived &&
      this.thread(id).quotaRecovery?.continuationId === recovery.continuationId &&
      ["pending", "waiting", "resuming"].includes(this.thread(id).quotaRecovery!.state);
    const autoAllowed = () =>
      allowed() &&
      Boolean(this.manager.accounts?.status().autoSwitch) &&
      !this.manualRecoveries.has(id);
    const task = (async () => {
      try {
        if (!this.manager.accounts!.status().autoSwitch) {
          await this.store.update((data) => {
            const current = data.threads[id]?.quotaRecovery;
            if (
              current?.continuationId === recovery.continuationId &&
              (current.state === "pending" ||
                (current.state === "resuming" && !this.manualRecoveries.has(id)))
            )
              current.state = "waiting";
          });
          return;
        }
        if (!recovery.confirmed) {
          const exhausted = recovery.failedAccountId
            ? await this.manager.accounts!.confirmQuotaExhausted(
                recovery.failedAccountId,
                recovery.model,
              )
            : false;
          if (!autoAllowed()) return;
          await this.store.update((data) => {
            const current = data.threads[id]!.quotaRecovery!;
            current.confirmed = exhausted;
            if (!exhausted) current.state = "cancelled";
          });
          if (!exhausted) return;
        }
        if (!autoAllowed()) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          if (
            current.continuationId === recovery.continuationId &&
            current.state !== "cancelled" &&
            autoAllowed()
          )
            current.state = "resuming";
        });
        if (!autoAllowed()) return;
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
        const result = await this.manager.recoverQuota(id, recovery, allowed);
        if (this.closed || !allowed() || this.manualRecoveries.has(id)) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          current.state = result.state;
          if (result.state === "waiting" && this.manager.accounts!.status().autoSwitch)
            current.wasWaiting = true;
          delete current.error;
          if (result.state === "continued") data.threads[id]!.nativeHistory = true;
        });
        if (result.state === "continued") {
          this.subscriptions.get(id)?.close();
          this.subscriptions.delete(id);
          this.owners.delete(id);
          await this.attach(id).catch(() => undefined);
        }
      } catch (error) {
        if (this.closed || !allowed() || this.manualRecoveries.has(id)) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          current.state =
            error instanceof AppError && error.code === "unavailable"
              ? this.manager.accounts?.status().autoSwitch
                ? "pending"
                : "waiting"
              : "failed";
          current.error =
            error instanceof Error ? error.message : "Failed to resume Claude session";
        });
      } finally {
        if (!this.closed) this.publish({ type: "thread.upserted", thread: this.summary(id) });
      }
    })().finally(() => {
      this.recoveries.delete(id);
      if (!this.closed) this.schedule(id);
    });
    this.recoveries.set(id, task);
  }

  private recoverQuotaManual(id: string, targetAccountId: string): void {
    if (
      this.closed ||
      !this.manager.accepting ||
      this.manualRecoveries.has(id) ||
      !this.manager.accounts
    )
      return;
    const thread = this.thread(id);
    if (thread.archived || thread.subagent) return;
    const recovery = thread.quotaRecovery;
    if (!recovery || recovery.state !== "waiting") return;
    if (recovery.failedAccountId && targetAccountId === recovery.failedAccountId) return;
    const owner = this.owners.get(id);
    if (
      owner &&
      (owner.awaitingResult ||
        owner.pendingRequests.length ||
        !["idle", "interrupted", "failed", "closed"].includes(owner.state))
    )
      return;
    const allowed = () =>
      !this.closed &&
      !this.thread(id).archived &&
      this.thread(id).quotaRecovery?.continuationId === recovery.continuationId &&
      ["pending", "waiting", "resuming"].includes(this.thread(id).quotaRecovery!.state);
    const task = (async () => {
      try {
        if (!allowed()) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          if (current.continuationId === recovery.continuationId && current.state !== "cancelled")
            current.state = "resuming";
        });
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
        const result = await this.manager.recoverQuota(id, recovery, allowed, {
          targetAccountId,
        });
        if (this.closed || !allowed()) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          current.state = result.state;
          delete current.error;
          if (result.state === "continued") data.threads[id]!.nativeHistory = true;
        });
        if (result.state === "continued") {
          this.subscriptions.get(id)?.close();
          this.subscriptions.delete(id);
          this.owners.delete(id);
          await this.attach(id).catch(() => undefined);
        }
      } catch (error) {
        if (this.closed || !allowed()) return;
        await this.store.update((data) => {
          const current = data.threads[id]!.quotaRecovery!;
          current.state =
            error instanceof AppError && error.code === "unavailable" ? "waiting" : "failed";
          current.error =
            error instanceof Error ? error.message : "Failed to resume Claude session";
        });
      } finally {
        if (!this.closed) this.publish({ type: "thread.upserted", thread: this.summary(id) });
      }
    })().finally(() => {
      this.manualRecoveries.delete(id);
      if (!this.closed) this.schedule(id);
    });
    this.manualRecoveries.set(id, task);
  }

  async setArchived(id: string, archived: boolean): Promise<ThreadSummary> {
    this.thread(id);
    await this.store.update((data) => {
      const thread = data.threads[id]!;
      thread.archived = archived;
      if (
        archived &&
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      ) {
        thread.quotaRecovery.state = "cancelled";
        thread.quotaRecovery.cancelledByUser = true;
      }
    });
    const summary = this.summary(id);
    this.publish({ type: "thread.upserted", thread: summary });
    return summary;
  }

  /** Persist presentation repair without rewriting history or replaying commands. */
  private async settleStoppedTurn(id: string, owner?: RunnerSnapshot): Promise<void> {
    if (owner && ["failed", "closed"].includes(owner.state)) {
      for (const request of owner.pendingRequests)
        this.publish({ type: "attention.removed", attentionId: `${id}:${request.requestId}` });
      owner.pendingRequests = [];
    }
    const view = await this.view(id);
    const turnId =
      view.currentTurnId ??
      (owner?.awaitingResult || owner?.interrupted ? view.turns().at(-1)?.id : undefined);
    if (!turnId) return;
    let at = this.thread(id).interruptedTurns?.[turnId];
    if (at === undefined) {
      at = Date.now();
      const interruptedAt = at;
      await this.store.update((data) => {
        const thread = data.threads[id]!;
        thread.interruptedTurns ??= {};
        thread.interruptedTurns[turnId] ??= interruptedAt;
        delete thread.awaitingPlanResponse;
      });
    }
    for (const update of view.settle("interrupted", turnId, at)) this.publish(update);
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
  }

  private async reconcileDeadOwner(id: string): Promise<boolean> {
    if (this.closed || this.thread(id).subagent || this.subscriptions.has(id)) return false;
    const saved = await this.manager.savedSnapshot(id);
    if (!saved) return false;
    const view = this.views.get(id);
    const idle = !view?.currentTurnId && !saved.awaitingResult && !saved.interrupted;
    const settled =
      idle ||
      (!view?.currentTurnId &&
        Boolean(this.thread(id).interruptedTurns?.[view?.turns().at(-1)?.id ?? ""]));
    // A settled dead owner has nothing to stop, but must still release its account for warm-ups.
    if (settled && !this.unobservedAccounts.has(id)) return !idle;
    // A lost socket is not evidence of death; failures to inspect state stay unavailable.
    if (await this.manager.launcher.active(id)) return false;
    if (this.closed || this.subscriptions.has(id) || this.owners.has(id)) return false;
    if (!settled) await this.settleStoppedTurn(id, saved);
    this.unobservedAccounts.delete(id);
    this.manager.accounts?.accountActivityChanged();
    return !idle;
  }

  /** Explicit stop is idempotent for dead owners and bounded for unresponsive ones. */
  interrupt(id: string): Promise<void> {
    const existing = this.stops.get(id);
    if (existing) return existing;
    const task = this.interruptOnce(id).finally(() => this.stops.delete(id));
    this.stops.set(id, task);
    return task;
  }
  private async interruptOnce(id: string): Promise<void> {
    const thread = this.thread(id);
    if (thread.subagent)
      throw new AppError("conflict", "A subagent is controlled by its parent session", 409);
    const deadline = Date.now() + 15_000;
    const bounded = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Stop grace period expired")),
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const instance =
      this.owners.get(id)?.runnerInstanceId ??
      (await this.manager.savedSnapshot(id))?.runnerInstanceId;
    const turnId = this.views.get(id)?.currentTurnId;
    const activeRecovery =
      thread.quotaRecovery &&
      ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state);
    if (activeRecovery) {
      await this.store.update((data) => {
        const recovery = data.threads[id]!.quotaRecovery!;
        recovery.state = "cancelled";
        recovery.cancelledByUser = true;
      });
      this.publish({ type: "thread.upserted", thread: this.summary(id) });
      await bounded(
        Promise.allSettled([
          this.recoveries.get(id) ?? Promise.resolve(),
          this.manualRecoveries.get(id) ?? Promise.resolve(),
        ]),
      ).catch(() => undefined);
    }
    try {
      let owner = await bounded(this.manager.snapshot(id));
      if (instance && owner.runnerInstanceId !== instance)
        throw new AppError("conflict", "Session owner changed; stop the current task again", 409);
      if (turnId && this.views.get(id)?.currentTurnId !== turnId) return;
      if (["running", "waiting", "starting"].includes(owner.state))
        await bounded(
          this.manager.command(
            id,
            "interrupt",
            { requestId: randomUUID() },
            Math.max(1, deadline - Date.now()),
          ),
        );
      while (Date.now() < deadline) {
        if (turnId && this.views.get(id)?.currentTurnId !== turnId) return;
        if (
          !owner.awaitingResult &&
          ["idle", "interrupted", "failed", "closed"].includes(owner.state)
        ) {
          await this.settleStoppedTurn(id, owner);
          return;
        }
        await bounded(new Promise((resolve) => setTimeout(resolve, 100)));
        owner = await bounded(this.manager.snapshot(id));
        if (instance && owner.runnerInstanceId !== instance)
          throw new AppError("conflict", "Session owner changed; stop the current task again", 409);
      }
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === "conflict" &&
        error.message.includes("owner changed")
      )
        throw error;
      if (!(await this.manager.launcher.active(id))) {
        await this.reconcileDeadOwner(id);
        return;
      }
      const current = await bounded(this.manager.snapshot(id)).catch(() => undefined);
      if (current && instance && current.runnerInstanceId !== instance)
        throw new AppError("conflict", "Session owner changed; stop the current task again", 409);
      if (
        current &&
        !current.awaitingResult &&
        ["idle", "interrupted", "failed", "closed"].includes(current.state)
      ) {
        await this.settleStoppedTurn(id, current);
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    }
    if (turnId && this.views.get(id)?.currentTurnId !== turnId) return;
    await this.manager.stop(id, instance);
    const saved = await this.manager.savedSnapshot(id);
    await this.settleStoppedTurn(id, saved);
  }
  async createProject(path: string): Promise<Project> {
    const cwd = await realpath(path);
    if (!(await stat(cwd)).isDirectory())
      throw new AppError("invalid_request", "Project must be a directory");
    const project = await this.store.update((data) => {
      const saved = data.projects.find((item) => item.path === cwd);
      if (saved) return saved;
      const project: Project = {
        id: randomUUID(),
        displayName: basename(cwd) || cwd,
        path: cwd,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      data.projects.push(project);
      for (const thread of Object.values(data.threads))
        if (thread.cwd === cwd) thread.projectId = project.id;
      return project;
    });
    this.publish({ type: "project.upserted", project });
    for (const thread of Object.values(this.store.data.threads))
      if (thread.projectId === project.id)
        this.publish({ type: "thread.upserted", thread: this.summary(thread.id) });
    return project;
  }
  async createThread(
    projectId: string,
    clientCreationId: string,
    draft?: UpdateThreadDraftRequest,
    workspace?: ThreadWorkspace,
    beforePublish?: (threadId: string) => void,
  ): Promise<{ thread: ThreadSummary; draft: ThreadDraft | null }> {
    assertUuid(clientCreationId, "clientCreationId");
    const fingerprint = hash({
      projectId,
      draft: draft ?? null,
      ...(workspace ? { workspace } : {}),
    });
    const previous = this.creations.get(clientCreationId);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new AppError("conflict", "Creation ID was reused with different input", 409);
      return previous.promise;
    }
    const promise = this.createThreadOnce(
      projectId,
      clientCreationId,
      fingerprint,
      draft,
      workspace,
      beforePublish,
    ).finally(() => this.creations.delete(clientCreationId));
    this.creations.set(clientCreationId, { fingerprint, promise });
    return promise;
  }
  private async createThreadOnce(
    projectId: string,
    clientCreationId: string,
    fingerprint: string,
    draft?: UpdateThreadDraftRequest,
    workspace?: ThreadWorkspace,
    beforePublish?: (threadId: string) => void,
  ): Promise<{ thread: ThreadSummary; draft: ThreadDraft | null }> {
    const project = projectId ? this.project(projectId) : null,
      prior = this.store.data.creations[clientCreationId];
    if (prior) {
      if (prior.projectId !== projectId || (prior.fingerprint && prior.fingerprint !== fingerprint))
        throw new AppError("conflict", "Creation ID was reused with different input", 409);
      beforePublish?.(prior.threadId);
      return { thread: this.summary(prior.threadId), draft: this.thread(prior.threadId).draft };
    }
    if (!project && (!workspace?.cwd || draft?.files?.length))
      throw new AppError("not_found", "Project not found", 404);
    if (draft) validateDraft(draft);
    const id = randomUUID(),
      refs: ThreadFileAttachment[] = [];
    try {
      if (draft?.files?.length) {
        await this.attachments.validate(projectId, draft.files);
        const { createReadStream } = await import("node:fs");
        for (const ref of draft.files)
          refs.push(
            await this.attachments.save(
              id,
              ref.name,
              ref.mediaType,
              createReadStream(ref.path),
              ref.size,
            ),
          );
      }
      await this.store.update((data) => {
        if (projectId && !data.projects.some((item) => item.id === projectId))
          throw new AppError("conflict", "Project was removed during session creation", 409);
        const thread = blankThread(
          id,
          workspace?.cwd ?? project!.path,
          project?.id ?? null,
          workspace?.title,
        );
        if (workspace?.title) thread.customTitle = true;
        const model = workspace?.model ?? data.taskDefaults.model;
        const defaultEffort = data.taskDefaults.reasoningEffort;
        const defaultModel = this.modelOptions().find((item) => item.id === (model ?? "default"));
        thread.settings = {
          collaborationMode: "default",
          ...(model ? { model } : {}),
          ...(defaultEffort &&
          defaultModel?.reasoningEfforts.some((option) => option.value === defaultEffort)
            ? { reasoningEffort: defaultEffort }
            : {}),
        };
        if (workspace?.workerContext) {
          thread.initialWorkerContext = workspace.workerContext;
          if (workspace.settings) {
            const { model, reasoningEffort, openRouterEndpoint, collaborationMode } =
              workspace.settings;
            thread.settings = {
              ...thread.settings,
              collaborationMode: collaborationMode === "plan" ? "plan" : "default",
              ...(model === undefined ? {} : { model }),
              ...(openRouterEndpoint === undefined ? {} : { openRouterEndpoint }),
              reasoningEffort,
            };
          }
        }
        if (draft)
          thread.draft = {
            ...draft,
            ...(refs.length ? { files: refs } : {}),
            updatedAt: Date.now(),
            goalMode: false,
          };
        beforePublish?.(id);
        data.threads[id] = thread;
        data.creations[clientCreationId] = { projectId, threadId: id, fingerprint };
      });
    } catch (error) {
      await this.attachments.removeThread(id).catch(() => undefined);
      throw error;
    }
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
    return { thread: this.summary(id), draft: this.thread(id).draft };
  }
  createForkTarget(source: UiThread, title: string, inheritedThrough: string): UiThread {
    return {
      ...blankThread(randomUUID(), source.cwd, source.projectId, title),
      settings: structuredClone(source.settings),
      nativeHistory: true,
      forkedFromId: source.id,
      inheritedThrough,
    };
  }
  publishForkOperation(id: string): void {
    const operation = forkOperation(this.store.data, id);
    this.publish({ type: "forkOperation.upserted", operation: operation.summary });
  }
  async setDraft(
    id: string,
    value: UpdateThreadDraftRequest,
    expected?: string,
    forFork = false,
  ): Promise<ThreadDraft> {
    const target = forFork ? forkTarget(this.store.data, id) : this.thread(id);
    validateDraft(value);
    if (value.files?.length) await this.attachments.validate(target.id, value.files);
    const draft = await this.store.update((data) => {
      const thread = forFork ? forkTarget(data, id) : data.threads[id]!,
        current = thread.draft?.updatedAt ?? null;
      // Voice preparation and autosave can save the same draft from one client.
      // A no-op must neither reject an older revision nor invalidate an admitted upload.
      const unchanged = isDeepStrictEqual(
        {
          input: value.input,
          ...pastedText(value),
          images: value.images,
          files: value.files ?? [],
          annotations: value.annotations,
        },
        {
          input: thread.draft?.input ?? "",
          ...pastedText(thread.draft ?? {}),
          images: thread.draft?.images ?? [],
          files: thread.draft?.files ?? [],
          annotations: thread.draft?.annotations ?? [],
        },
      );
      if (
        !unchanged &&
        expected !== undefined &&
        (expected === "none" ? null : Number(expected)) !== current
      )
        throw new AppError("draft_conflict", "The draft changed before voice upload", 409);
      if (unchanged && thread.draft) return thread.draft;
      thread.draft = {
        ...value,
        goalMode: false,
        updatedAt: Math.max(Date.now(), (current ?? 0) + 1),
      };
      if (forFork) touchFork(forkOperation(data, id));
      return thread.draft;
    });
    if (forFork) this.publishForkOperation(id);
    return draft;
  }
  async enqueue(
    scopeId: string,
    body: QueueMessageRequest,
    forFork = false,
  ): Promise<QueuedMessage> {
    const thread = forFork ? forkTarget(this.store.data, scopeId) : this.thread(scopeId),
      id = thread.id,
      text = typeof body.input === "string" ? body.input : "";
    if (thread.subagent)
      throw new AppError("conflict", "A subagent is controlled by its parent session", 409);
    if (!validPastedText(body, text))
      throw new AppError("invalid_request", "Invalid pasted text metadata");
    if (!text.trim() && !body.pasteBlocks?.length && !body.images?.length && !body.files?.length)
      throw new AppError("invalid_request", "Message is empty");
    if (body.replyToUserInput || body.goal)
      throw new AppError("invalid_request", "Use the Claude attention response for questions");
    if (body.planImplementationMode !== undefined && body.planImplementationMode !== "default")
      throw new AppError("invalid_request", "Claude implements plans in the standard mode");
    const implementingPlan = body.planImplementationMode === "default";
    if (
      forFork &&
      (implementingPlan ||
        body.deliveryMode === "steer" ||
        body.projectDraft ||
        body.replyToAsyncQuestion ||
        body.dismissUserInput)
    )
      throw new AppError("invalid_request", "This message action requires an existing session");
    if (body.deliveryMode !== undefined && !["queue", "steer"].includes(body.deliveryMode))
      throw new AppError("invalid_request", "Invalid message delivery mode");
    const steering = body.deliveryMode === "steer";
    const clientId = body.clientMessageId ?? randomUUID();
    if (
      typeof clientId !== "string" ||
      !clientId.trim() ||
      clientId.length > 300 ||
      clientId === "__proto__"
    )
      throw new AppError("invalid_request", "Invalid client message ID");
    const fingerprint = hash({
      input: text,
      ...pastedText(body),
      images: body.images ?? [],
      files: body.files ?? [],
      ...(steering ? { deliveryMode: "steer" } : {}),
    });
    const publicMessage = (message: QueuedMessage): QueuedMessage =>
      forFork && forkOperation(this.store.data, scopeId).pending
        ? { ...message, threadId: scopeId }
        : message;
    const saved = Object.hasOwn(thread.deliveries, clientId)
      ? thread.deliveries[clientId]
      : undefined;
    if (saved) {
      if (saved.fingerprint !== fingerprint)
        throw new AppError("conflict", "Message ID was reused with different input", 409);
      return publicMessage(
        thread.queue.find((item) => item.id === saved.messageId) ?? {
          id: saved.messageId,
          threadId: id,
          text,
          createdAt: thread.createdAt,
          status: "dispatching",
          deliveryVersion: 1,
          ...(saved.mode ? { deliveryMode: saved.mode } : {}),
        },
      );
    }
    if (body.files?.length) await this.attachments.validate(id, body.files);
    const imageFiles: ThreadFileAttachment[] = [];
    let provisionalTitle = "",
      fresh = false,
      durable = false;
    let clearedProject: { projectId: string; draft: ThreadDraft } | undefined;
    try {
      for (const url of body.images ?? []) {
        const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(
          url,
        );
        if (!match)
          throw new AppError("invalid_request", "Images must be supported image data URLs");
        const buffer = Buffer.from(match[2]!, "base64");
        if (buffer.length > 5 * 1024 * 1024)
          throw new AppError("invalid_request", "Image exceeds 5 MiB");
        imageFiles.push(
          await this.attachments.save(
            id,
            `image-${imageFiles.length + 1}`,
            match[1]!,
            Readable.from(buffer),
            buffer.length,
          ),
        );
      }
      const message = await this.store.update((data) => {
        const current = forFork ? forkTarget(data, scopeId) : data.threads[id]!,
          prior = Object.hasOwn(current.deliveries, clientId)
            ? current.deliveries[clientId]
            : undefined;
        if (prior) {
          if (prior.fingerprint !== fingerprint)
            throw new AppError("conflict", "Message ID conflict", 409);
          return (
            current.queue.find((item) => item.id === prior.messageId) ?? {
              id: prior.messageId,
              threadId: id,
              text,
              createdAt: current.createdAt,
              status: "dispatching" as const,
              deliveryVersion: 1 as const,
              ...(prior.mode ? { deliveryMode: prior.mode } : {}),
            }
          );
        }
        const message: QueuedMessage = {
          id: commandId(clientId),
          threadId: id,
          text,
          ...pastedText(body),
          ...(body.images?.length ? { images: body.images } : {}),
          ...(body.files?.length ? { files: body.files } : {}),
          createdAt: Date.now(),
          status: "queued",
          deliveryVersion: 1,
          ...(steering ? { deliveryMode: "steer" as const } : {}),
        };
        fresh = true;
        current.queue.push(message);
        delete current.awaitingPlanResponse;
        if (implementingPlan)
          current.settings = { ...current.settings, collaborationMode: "default" };
        current.deliveries[clientId] = {
          fingerprint,
          messageId: message.id,
          accepted: false,
          ...(steering ? { mode: "steer" as const } : {}),
          ...(imageFiles.length ? { imageFiles } : {}),
        };
        if (!current.customTitle && current.title === "Новая сессия") {
          const shown = text.trim() ? text : copyPastedMessage(text, body);
          current.title = shown.replace(/\s+/g, " ").trim().slice(0, 100) || "Вложения";
          provisionalTitle = current.title;
        }
        current.updatedAt = Date.now();
        if (forFork) touchFork(forkOperation(data, scopeId));
        const sentDraft = current.draft,
          expectedDraft = (body as QueueMessageRequest & { draftUpdatedAt?: number | null })
            .draftUpdatedAt;
        if (sentDraft) {
          const draftText = trimPastedMessage(sentDraft.input, sentDraft),
            messageText = trimPastedMessage(text, body);
          const matches =
            expectedDraft !== undefined
              ? expectedDraft === sentDraft.updatedAt
              : !sentDraft.annotations.length &&
                serializePastedMessage(draftText.input, draftText) ===
                  serializePastedMessage(messageText.input, messageText) &&
                JSON.stringify(sentDraft.images.map((image) => image.url)) ===
                  JSON.stringify(body.images ?? []) &&
                JSON.stringify(sentDraft.files ?? []) === JSON.stringify(body.files ?? []);
          if (matches) current.draft = null;
        }
        const projectDraft = body.projectDraft;
        if (
          projectDraft &&
          current.projectId === projectDraft.projectId &&
          data.projectDrafts[projectDraft.projectId]?.updatedAt === projectDraft.updatedAt
        ) {
          const draft = emptyDraft();
          data.projectDrafts[projectDraft.projectId] = draft;
          clearedProject = { projectId: projectDraft.projectId, draft };
        }
        return message;
      });
      durable = true;
      if (forFork) {
        this.publishForkOperation(scopeId);
        if (forkOperation(this.store.data, scopeId).pending) return publicMessage(message);
      }
      if (clearedProject) this.publish({ type: "projectDraft.changed", ...clearedProject });
      if (fresh) {
        if (implementingPlan) {
          this.permissionEpoch++;
          await this.applyPermissions(id);
        }
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
        if (provisionalTitle)
          void this.refineTitle(
            id,
            provisionalTitle,
            sessionTitleSource(text, body, body.files),
            body.images ?? [],
          );
      }
      this.publishQueue(id);
      this.schedule(id);
      return message;
    } finally {
      if (!fresh || !durable)
        await Promise.allSettled(imageFiles.map((file) => this.attachments.remove(id, file.id)));
    }
  }
  async updateQueued(
    id: string,
    messageId: string,
    body: UpdateQueuedMessageRequest,
    forFork = false,
  ): Promise<QueuedMessage> {
    if (typeof body.input !== "string")
      throw new AppError("invalid_request", "input must be nonempty text");
    if (!validPastedText(body, body.input))
      throw new AppError("invalid_request", "Invalid pasted text metadata");
    if (!forFork) this.thread(id);
    const entry = await this.store.update((data) => {
      const thread = forFork ? forkTarget(data, id) : data.threads[id]!,
        entry = thread.queue.find((item) => item.id === messageId);
      if (!entry) throw new AppError("not_found", "Queued message not found", 404);
      if (entry.status !== "queued" || entry.deliveryError)
        throw new AppError("conflict", "Cannot edit a message after dispatch began", 409);
      if (
        forFork &&
        !body.input.trim() &&
        !body.pasteBlocks?.length &&
        !entry.images?.length &&
        !entry.files?.length
      )
        throw new AppError("invalid_request", "Message is empty");
      entry.text = body.input;
      delete entry.inlinePastes;
      delete entry.pasteBlocks;
      Object.assign(entry, pastedText(body));
      for (const value of Object.values(thread.deliveries))
        if (value.messageId === entry.id)
          value.fingerprint = hash({
            input: entry.text,
            ...pastedText(entry),
            images: entry.images ?? [],
            files: entry.files ?? [],
            ...(value.mode ? { deliveryMode: value.mode } : {}),
          });
      if (forFork) touchFork(forkOperation(data, id));
      return entry;
    });
    if (forFork) {
      this.publishForkOperation(id);
      if (forkOperation(this.store.data, id).pending) return { ...entry, threadId: id };
    }
    this.publishQueue(entry.threadId);
    return entry;
  }
  async deleteQueued(id: string, messageId: string, forFork = false): Promise<void> {
    if (!forFork) this.thread(id);
    const target = await this.store.update((data) => {
      const thread = forFork ? forkTarget(data, id) : data.threads[id]!,
        entry = thread.queue.find((item) => item.id === messageId);
      if (
        entry?.status === "dispatching" ||
        (entry?.deliveryError && !entry.deliveryError.retryable)
      )
        throw new AppError("conflict", "Delivery outcome must be reconciled first", 409);
      thread.queue = thread.queue.filter((item) => item.id !== messageId);
      if (forFork) touchFork(forkOperation(data, id));
      return thread.id;
    });
    if (forFork) {
      this.publishForkOperation(id);
      if (forkOperation(this.store.data, id).pending) return;
    }
    this.publishQueue(target);
  }
  private async refineTitle(
    id: string,
    provisional: string,
    text: string,
    images: readonly string[],
  ): Promise<void> {
    if (!this.generateTitle) return;
    try {
      const title = await this.generateTitle(
        text,
        this.store.data.taskDefaults.titleModel,
        images,
        this.effectiveEndpoint(this.thread(id)) ?? undefined,
      );
      let changed = false;
      await this.store.update((data) => {
        const thread = data.threads[id];
        if (thread && !thread.customTitle && thread.title === provisional) {
          thread.title = title;
          changed = true;
        }
      });
      if (changed && !this.closed)
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
    } catch {
      /* The first message stays as the title. */
    }
  }
  canSteerActiveTurn(id: string): boolean {
    if (this.closed || !this.manager.accepting) return false;
    const thread = this.store.data.threads[id];
    if (!thread) return false;
    const owner = this.owners.get(id);
    if (!owner || owner.state !== "running" || owner.pendingRequests.length > 0) return false;
    if (!owner.capabilities?.steer) return false;
    const worker = this.workerTurnMemory && this.workerSummaryProvider?.(id).workerSession;
    const needsWorkerContext = Boolean(worker || thread.initialWorkerContext);
    if (needsWorkerContext && !owner.capabilities.workerTurnMemory) return false;
    if (thread.quotaRecovery && ["pending", "resuming"].includes(thread.quotaRecovery.state))
      return false;
    return this.summary(id).state === "running";
  }
  steer(id: string, body: QueueMessageRequest): Promise<QueuedMessage> {
    return this.enqueue(id, { ...body, deliveryMode: "steer" });
  }
  private nextMessage(thread: UiThread): QueuedMessage | undefined {
    const owner = this.owners.get(thread.id);
    return (
      thread.queue.find(
        (message) =>
          message.deliveryMode === "steer" &&
          !message.deliveryError &&
          !owner?.commands.some(
            (receipt) => receipt.requestId === message.id && receipt.status === "accepted",
          ),
      ) ??
      thread.queue.find((message) => message.deliveryMode !== "steer") ??
      thread.queue[0]
    );
  }
  publishQueue(id: string): void {
    this.publish({ type: "queue.changed", threadId: id, messages: this.thread(id).queue });
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
  }
  startDispatch(): void {
    if (!this.dispatchDeferred) return;
    this.dispatchDeferred = false;
    for (const thread of Object.values(this.store.data.threads))
      if (thread.queue.length) this.schedule(thread.id);
    this.resumeAutoFinish();
  }
  private scheduleAutoFinish(delayMs = 0): void {
    if (this.closed || this.autoFinishTimer || this.autoFinishRunning) return;
    this.autoFinishTimer = setTimeout(() => {
      this.autoFinishTimer = undefined;
      this.autoFinishRunning = true;
      const run = this.finishInactiveSessions().catch(() => 0);
      this.autoFinishPromise = run;
      void run.finally(() => {
        if (this.autoFinishPromise === run) this.autoFinishPromise = undefined;
        this.autoFinishRunning = false;
        this.scheduleAutoFinish(AUTO_FINISH_INTERVAL_MS);
      });
    }, delayMs);
    this.autoFinishTimer.unref();
  }
  resumeAutoFinish(): void {
    if (this.closed || this.dispatchDeferred || !this.manager.accepting || this.autoFinishRunning)
      return;
    if (this.autoFinishTimer) {
      clearTimeout(this.autoFinishTimer);
      this.autoFinishTimer = undefined;
    }
    this.scheduleAutoFinish(0);
  }
  async finishInactiveSessions(now = Date.now()): Promise<number> {
    if (this.closed || this.dispatchDeferred || !this.manager.accepting) return 0;
    const buildSummaries = () =>
      this.threadIds.map((id) => {
        const summary = this.summary(id);
        const owner = this.owners.get(id);
        if (
          this.dispatches.has(id) ||
          this.stops.has(id) ||
          this.recoveries.has(id) ||
          this.manualRecoveries.has(id) ||
          this.attaching.has(id) ||
          owner?.awaitingResult
        ) {
          return {
            ...summary,
            state:
              summary.state === "needsAttention" || summary.state === "queued"
                ? summary.state
                : ("running" as const),
          };
        }
        return summary;
      });
    const preview = collectAutoFinishThreadIds(buildSummaries(), now);
    if (preview.rootIds.length === 0) return 0;
    const finishedIds = await this.store.update((data) => {
      if (this.closed || this.dispatchDeferred || !this.manager.accepting) return [] as string[];
      const selection = collectAutoFinishThreadIds(buildSummaries(), now);
      const finished: string[] = [];
      for (const id of [...selection.descendantIds, ...selection.rootIds]) {
        const thread = data.threads[id];
        if (!thread || thread.subagent || thread.awaitingPlanResponse) continue;
        const nextReadAt = Math.max(thread.readAt, thread.updatedAt);
        const nextViewedAt = Math.max(thread.viewedAt, thread.updatedAt);
        if (nextReadAt === thread.readAt && nextViewedAt === thread.viewedAt) continue;
        thread.readAt = nextReadAt;
        thread.viewedAt = nextViewedAt;
        finished.push(id);
      }
      return finished;
    });
    if (this.closed) return finishedIds.length;
    for (const id of finishedIds) {
      if (this.store.data.threads[id]) {
        this.publish({ type: "thread.upserted", thread: this.summary(id) });
      }
    }
    return finishedIds.length;
  }
  schedule(id: string): void {
    if (
      this.dispatchDeferred ||
      this.closed ||
      !this.manager.accepting ||
      this.dispatches.has(id) ||
      this.stops.has(id)
    )
      return;
    if (
      this.thread(id).quotaRecovery &&
      ["pending", "waiting", "resuming"].includes(this.thread(id).quotaRecovery!.state)
    )
      return;
    const initial = this.nextMessage(this.thread(id))?.id,
      initialState = this.owners.get(id)?.state;
    const task = this.dispatch(id)
      .catch(() => undefined)
      .finally(() => {
        this.dispatches.delete(id);
        const first = this.nextMessage(this.thread(id)),
          owner = this.owners.get(id);
        if (
          first &&
          !first.deliveryError &&
          (first.id !== initial ||
            (owner?.state !== initialState &&
              owner &&
              ["idle", "interrupted"].includes(owner.state)))
        )
          queueMicrotask(() => this.schedule(id));
      });
    this.dispatches.set(id, task);
  }
  /** Unconfirmed messages that Claude later echoed into the transcript were delivered after all. */
  private async settleEchoed(id: string): Promise<void> {
    const unconfirmed = this.thread(id).queue.filter((message) => message.deliveryError);
    if (!unconfirmed.length) return;
    const view = await this.view(id);
    for (const message of unconfirmed)
      if (view.hasUserMessage(message.id)) await this.accepted(id, message.id);
  }
  private async dispatch(id: string): Promise<void> {
    await this.settleEchoed(id);
    if (!this.thread(id).queue.length) return;
    if (
      this.thread(id).quotaRecovery &&
      ["pending", "waiting", "resuming"].includes(this.thread(id).quotaRecovery!.state)
    )
      return;
    const descriptor = await this.manager.descriptor(id);
    if (descriptor && !this.owners.has(id)) {
      try {
        await this.attach(id);
      } catch {
        if (await this.manager.launcher.active(id)) return;
      }
    }
    let owner = this.owners.get(id);
    const candidate = this.nextMessage(this.thread(id));
    if (!candidate || candidate.deliveryError) return;
    const receipt = owner?.commands.find((item) => item.requestId === candidate.id);
    if (receipt?.status === "unknown") {
      await this.deliveryError(
        id,
        candidate.id,
        "Claude receipt has an unknown outcome; automatic resend is disabled",
        false,
      );
      return;
    }
    if (receipt) {
      if (receipt.status === "completed" || candidate.deliveryMode !== "steer")
        await this.accepted(id, candidate.id);
      return;
    }
    if (owner?.state === "interrupted" && owner.awaitingResult) return;
    const idle = owner && ["idle", "interrupted", "failed", "closed"].includes(owner.state);
    const worker = this.workerTurnMemory && this.workerSummaryProvider?.(id).workerSession;
    const needsWorkerContext = Boolean(worker || this.thread(id).initialWorkerContext);
    const requestedModel = this.manager.config.openRouter
      ? (this.thread(id).settings.model ??
        this.manager.config.openRouter.models.find((item) => item.isDefault)?.id)
      : undefined;
    const requestedEndpoint = this.effectiveEndpoint(this.thread(id));
    const openRouterConnectionChanged =
      requestedModel !== undefined &&
      ((owner?.model ?? descriptor?.model) !== requestedModel ||
        (requestedEndpoint !== undefined &&
          (descriptor?.openRouter?.endpoint?.slug ?? null) !== requestedEndpoint) ||
        descriptor?.proxy?.url !== this.manager.config.openRouter?.proxy?.url);
    const currentAccountId = this.manager.accounts?.status().currentAccountId;
    const selectedAccount =
      idle && currentAccountId ? await this.manager.accounts?.launchAccount() : undefined;
    const ownerAccountId =
      owner?.accountId ??
      descriptor?.accountId ??
      (descriptor ? this.manager.accounts?.accountIdForConfigDir(descriptor.configDir) : undefined);
    const accountConnectionChanged =
      selectedAccount &&
      descriptor &&
      (descriptor.configDir !== selectedAccount.configDir ||
        Boolean(descriptor.defaultConfig) !== Boolean(selectedAccount.defaultConfig) ||
        (descriptor.proxy === undefined) !== (selectedAccount.proxy === undefined) ||
        descriptor.proxy?.protocol !== selectedAccount.proxy?.protocol ||
        descriptor.proxy?.url !== selectedAccount.proxy?.url);
    // Browser tools are fixed at launch; attaching or detaching takes effect at the next idle admission.
    const browserChanged =
      (descriptor?.browser?.bindingId ?? undefined) !==
      (this.thread(id).browserEnabled ? this.thread(id).browserBinding?.bindingId : undefined);
    if (
      owner &&
      !idle &&
      !(
        candidate.deliveryMode === "steer" &&
        owner.capabilities?.steer &&
        (!needsWorkerContext || owner.capabilities.workerTurnMemory) &&
        ["running", "waiting"].includes(owner.state)
      )
    )
      return;
    // A backend update never replaces active session owners. Upgrade older owners
    // at their next idle admission, preserving their native session history.
    if (
      owner &&
      idle &&
      owner.state !== "closed" &&
      (owner.state === "failed" ||
        owner.releasePath !== this.manager.config.releasePath ||
        !owner.capabilities?.steer ||
        (needsWorkerContext && !owner.capabilities.workerTurnMemory) ||
        browserChanged ||
        openRouterConnectionChanged ||
        accountConnectionChanged ||
        (currentAccountId && ownerAccountId && currentAccountId !== ownerAccountId))
    ) {
      try {
        await this.manager.command(id, "release", { requestId: randomUUID() });
        const deadline = Date.now() + 10_000;
        while (await this.manager.launcher.active(id)) {
          if (Date.now() >= deadline)
            throw new AppError("unavailable", "Previous Claude owner is still stopping", 503);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        this.subscriptions.get(id)?.close();
        this.subscriptions.delete(id);
        this.owners.delete(id);
        owner = undefined;
      } catch {
        // An interruption can still be awaiting its native result; the final
        // owner event will schedule admission again without cancelling work.
        return;
      }
    }
    const admission = await this.store.update((data) => {
      if (this.closed || !this.manager.accepting) return null;
      const thread = data.threads[id]!,
        message = this.nextMessage(thread);
      if (!message || message.deliveryError) return null;
      const delivery = Object.entries(thread.deliveries).find(
        ([, item]) => item.messageId === message.id,
      );
      if (!delivery) throw new AppError("conflict", "Queued message receipt is missing", 409);
      message.status = "dispatching";
      return { thread, message, delivery };
    });
    if (!admission) return;
    const {
      thread,
      message,
      delivery: [clientMessageId, delivery],
    } = admission;
    this.publishQueue(id);
    const known = owner?.commands.find((item) => item.requestId === message.id);
    if (known?.status === "unknown") {
      await this.deliveryError(
        id,
        message.id,
        "Claude receipt has an unknown outcome; reconcile before sending another message",
        false,
      );
      return;
    }
    if (known) {
      if (known.status === "completed" || message.deliveryMode !== "steer")
        await this.accepted(id, message.id);
      if (known.status === "completed") queueMicrotask(() => this.schedule(id));
      return;
    }
    try {
      if (
        descriptor &&
        owner &&
        ((delivery.imageFiles?.length && !owner.capabilities?.uploadedImages) ||
          (message.files?.length && !owner.capabilities?.contentBlocks))
      )
        throw new AppError(
          "conflict",
          "The existing owner cannot accept these attachments; finish and release it before using attachments",
          409,
        );
      // The launch message already contains the initial snapshot. Read later snapshots
      // at dispatch, so time spent waiting in the queue does not leave them stale.
      const workerContext = thread.initialWorkerContext;
      const workerMemory =
        worker && !workerContext && !/^kanban:[\da-f-]{36}:start$/i.test(clientMessageId)
          ? await this.workerTurnMemory?.(id, thread.cwd).catch(() => {
              process.stderr.write("OpenNest: Worker memory is unavailable.\n");
              return undefined;
            })
          : undefined;
      const content = {
        ...(message.files?.length ? { files: message.files } : {}),
        ...(delivery.imageFiles?.length ? { images: delivery.imageFiles } : {}),
        ...(workerMemory === undefined ? {} : { workerMemory }),
        ...(workerContext === undefined ? {} : { workerContext }),
      };
      const prompt = serializePastedMessage(message.text, pastedText(message));
      const result =
        message.deliveryMode === "steer" && owner?.capabilities?.steer && owner.state !== "closed"
          ? await this.manager.steer(id, message.id, prompt, content)
          : descriptor || thread.nativeHistory || this.views.get(id)?.turns().length
            ? await this.manager.send(id, message.id, prompt, content, {
                model: thread.settings.model,
                endpoint: this.effectiveEndpoint(thread),
                effort: thread.settings.reasoningEffort,
                permissionMode: this.permissionMode(thread),
              })
            : await this.manager.create({
                sessionId: id,
                requestId: message.id,
                cwd: thread.cwd,
                prompt,
                model: thread.settings.model,
                endpoint: this.effectiveEndpoint(thread),
                effort: thread.settings.reasoningEffort,
                permissionMode: this.permissionMode(thread),
                ...content,
              });
      const returned = result as CommandReceipt;
      const currentOwner = this.owners.get(id);
      const cached = currentOwner?.commands.find((entry) => entry.requestId === message.id);
      if (currentOwner && !cached) currentOwner.commands.push(returned);
      const receipt = cached && cached.status !== "accepted" ? cached : returned;
      if (receipt.status === "unknown")
        throw new AppError(
          "conflict",
          "Unknown delivery outcome; automatic resend is disabled",
          409,
        );
      if (message.deliveryMode === "steer") await this.skipQuestions(id);
      if (receipt.status === "completed" || message.deliveryMode !== "steer")
        await this.accepted(id, message.id);
      await this.attach(id);
    } catch (error) {
      const snapshot = await this.manager.snapshot(id).catch(() => undefined);
      if (snapshot) this.owners.set(id, snapshot);
      const receipt = snapshot?.commands.find((item) => item.requestId === message.id);
      if (receipt && receipt.status !== "unknown") {
        if (message.deliveryMode === "steer") await this.skipQuestions(id);
        if (receipt.status === "completed" || message.deliveryMode !== "steer")
          await this.accepted(id, message.id);
        await this.attach(id).catch(() => undefined);
      } else if (
        snapshot &&
        !receipt &&
        ["running", "waiting", "interrupted"].includes(snapshot.state) &&
        error instanceof AppError &&
        error.code === "conflict"
      ) {
        await this.store.update((data) => {
          const entry = data.threads[id]!.queue.find((item) => item.id === message.id);
          if (entry) entry.status = "queued";
        });
        this.publishQueue(id);
      } else
        await this.deliveryError(
          id,
          message.id,
          receipt?.status === "unknown"
            ? "Claude receipt has an unknown outcome; automatic resend is disabled"
            : error instanceof Error
              ? error.message
              : "Claude delivery failed",
          receipt?.status !== "unknown" && error instanceof AppError && error.code !== "conflict",
        );
    }
  }
  /**
   * Claude reads nothing while it waits for an answer. A message sent instead of the answer
   * closes the open questions; it is already on Claude's input, so it is read right after.
   */
  private async skipQuestions(id: string): Promise<void> {
    const questions =
      this.owners
        .get(id)
        ?.pendingRequests.filter(
          (item) => item.toolName === "AskUserQuestion" || item.kind === "userQuestion",
        ) ?? [];
    for (const request of questions) {
      try {
        await this.manager.command(id, "respond", {
          requestId: commandId(`skip-question:${id}:${request.requestId}`),
          targetRequestId: request.requestId,
          response: { behavior: "deny", message: QUESTIONS_SKIPPED_MESSAGE },
        });
      } catch {
        // Answered or cancelled in the meantime; a question that stays open can still be answered.
      }
    }
  }
  private async accepted(id: string, messageId: string): Promise<void> {
    const message = this.thread(id).queue.find((item) => item.id === messageId);
    if (message) {
      const view = await this.view(id);
      for (const update of view.recordUserMessage(message)) this.publish(update);
    }
    await this.store.update((data) => {
      const thread = data.threads[id]!;
      thread.nativeHistory = true;
      delete thread.initialWorkerContext;
      thread.queue = thread.queue.filter((item) => item.id !== messageId);
      for (const delivery of Object.values(thread.deliveries))
        if (delivery.messageId === messageId) {
          delivery.accepted = true;
          delete delivery.imageFiles;
        }
    });
    this.publishQueue(id);
  }
  private async deliveryError(
    id: string,
    messageId: string,
    message: string,
    retryable: boolean,
  ): Promise<void> {
    await this.store.update((data) => {
      const entry = data.threads[id]!.queue.find((item) => item.id === messageId);
      if (entry) {
        entry.status = "queued";
        entry.deliveryError = { message, retryable };
      }
    });
    this.publishQueue(id);
  }
  /** The provider this thread uses now: its explicit choice, else the global default. */
  effectiveEndpoint(thread: Pick<UiThread, "settings">): string | null {
    const explicit = thread.settings.openRouterEndpoint;
    return explicit !== undefined
      ? explicit
      : (this.store.data.taskDefaults.openRouterEndpoint ?? null);
  }
  async settings(id: string, patch: Partial<SessionSettings>): Promise<ThreadSummary> {
    patch = { ...patch };
    if (patch.model === null)
      patch.model =
        this.manager.config.openRouter?.models.find((item) => item.isDefault)?.id ?? "default";
    if (patch.reasoningEffort === null) patch.reasoningEffort = undefined;
    const thread = this.thread(id);
    if (thread.subagent)
      throw new AppError("conflict", "A subagent is controlled by its parent session", 409);
    if (patch.collaborationMode && !["default", "plan"].includes(patch.collaborationMode))
      throw new AppError("invalid_request", "Claude supports standard and plan sessions");
    const planChanged =
      patch.collaborationMode !== undefined &&
      patch.collaborationMode !== (thread.settings.collaborationMode ?? "default");
    if (patch.model && !this.modelOptions().some((item) => item.id === patch.model))
      throw new AppError("invalid_request", "Model is not in Claude's available catalog");
    const descriptor = await this.manager.descriptor(id),
      owner = this.owners.get(id);
    if (
      descriptor &&
      patch.reasoningEffort !== undefined &&
      patch.reasoningEffort !== thread.settings.reasoningEffort
    )
      throw new AppError("conflict", "Effort can be selected before the first message", 409);
    const openRouter = this.manager.config.openRouter;
    const priorModel =
      thread.settings.model ?? openRouter?.models.find((item) => item.isDefault)?.id;
    const nextModel = patch.model ?? priorModel;
    if (
      patch.openRouterEndpoint !== undefined &&
      (!openRouter ||
        (patch.openRouterEndpoint !== null && !validOpenRouterSlug(patch.openRouterEndpoint)))
    )
      throw new AppError("invalid_request", "Invalid OpenRouter endpoint");
    const priorEndpoint = this.effectiveEndpoint(thread);
    if (
      openRouter &&
      nextModel !== priorModel &&
      patch.openRouterEndpoint === undefined &&
      thread.settings.openRouterEndpoint !== null
    )
      // A model change drops an explicit pin in favour of the global default; explicit Auto stays.
      patch.openRouterEndpoint = this.store.data.taskDefaults.openRouterEndpoint ?? null;
    const nextEndpoint =
      patch.openRouterEndpoint === undefined ? priorEndpoint : patch.openRouterEndpoint;
    const endpointChanged = nextEndpoint !== priorEndpoint;
    const restartForModel =
      openRouter && nextModel !== (owner?.model ?? descriptor?.model ?? priorModel);
    if (
      restartForModel &&
      owner &&
      (!["idle", "closed", "interrupted", "failed"].includes(owner.state) || owner.awaitingResult)
    )
      throw new AppError("conflict", "The model can change only while the session is idle", 409);
    if (
      descriptor &&
      !restartForModel &&
      (!openRouter || (owner && owner.state !== "closed")) &&
      nextModel &&
      ((patch.model && patch.model !== thread.settings.model) || endpointChanged)
    ) {
      if (!owner?.capabilities?.setModel)
        throw new AppError("conflict", "This owner cannot change its model", 409);
      await this.manager.command(id, "setModel", {
        requestId: randomUUID(),
        model: nextModel,
        ...(openRouter ? { endpoint: nextEndpoint } : {}),
      });
      owner.model = nextModel;
      await writeJsonAtomic(join(this.manager.config.stateDir, "sessions", id, "descriptor.json"), {
        ...descriptor,
        model: nextModel,
        ...(openRouter
          ? {
              openRouter: {
                keyFile: openRouter.keyFile,
                ...(nextEndpoint ? { endpoint: { model: nextModel, slug: nextEndpoint } } : {}),
              },
            }
          : {}),
      });
    }
    await this.store.update((data) => {
      const current = data.threads[id]!;
      current.settings = {
        ...current.settings,
        ...patch,
        collaborationMode:
          patch.collaborationMode ?? current.settings.collaborationMode ?? "default",
      };
      if (current.settings.collaborationMode !== "plan") delete current.awaitingPlanResponse;
    });
    if (planChanged) {
      this.permissionEpoch++;
      await this.applyPermissions(id);
    }
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
    return this.summary(id);
  }
  attention(): AttentionRequest[] {
    return [...this.owners].flatMap(([id, owner]) =>
      owner.pendingRequests.map((request) => this.toAttention(id, request)),
    );
  }
  /** Native rules and directories offered by the CLI, scoped to this session only. */
  private sessionGrants(request: PendingRequest): Record<string, unknown>[] {
    return (request.suggestions ?? [])
      .filter((value) => value.type === "addRules" || value.type === "addDirectories")
      .map((value) => ({ ...value, destination: "session" }));
  }
  /** Native rules the CLI offers to keep in the project's local settings. */
  private persistentRules(request: PendingRequest): Array<Record<string, unknown>> {
    return (request.suggestions ?? []).filter(
      (value) => value.type === "addRules" && value.destination !== "session",
    );
  }
  private toAttention(id: string, request: PendingRequest): AttentionRequest {
    const key = `${id}:${request.requestId}`,
      base = {
        id: key,
        threadId: id,
        turnId: this.views.get(id)?.currentTurnId ?? null,
        itemId: null,
        createdAt: this.thread(id).updatedAt,
      };
    if (request.toolName === "AskUserQuestion" && Array.isArray(request.input.questions))
      return {
        ...base,
        kind: "userInput",
        isBlocking: true,
        autoResolutionMs: null,
        draftKey: key,
        draft: this.store.data.questionDrafts[key] ?? null,
        questions: request.input.questions.map((raw, index) => {
          const question = record(raw);
          return {
            id: `question-${index}`,
            header: String(question.header ?? ""),
            question: String(question.question ?? ""),
            isOther: true,
            isSecret: false,
            multiSelect: question.multiSelect === true,
            options: Array.isArray(question.options)
              ? question.options.map((raw) => {
                  const option = record(raw);
                  return {
                    label: String(option.label ?? ""),
                    description: String(option.description ?? ""),
                  };
                })
              : null,
          };
        }),
      };
    if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(request.toolName))
      return {
        ...base,
        kind: "fileChangeApproval",
        reason: `${request.toolName}: ${String(request.input.file_path ?? request.input.notebook_path ?? "")}`,
        grantRoot: null,
        canAcceptForSession: this.sessionGrants(request).length > 0,
      };
    return {
      ...base,
      kind: "commandApproval",
      command:
        request.toolName === "Bash"
          ? String(request.input.command ?? "")
          : `${request.toolName}: ${JSON.stringify(request.input)}`,
      cwd: this.thread(id).cwd,
      reason: `Claude requests ${request.toolName}`,
      networkHost: null,
      canAcceptForSession: this.sessionGrants(request).length > 0,
      proposedPolicyChanges: this.persistentRules(request).map((suggestion, index) => ({
        id: String(index),
        type: "exec" as const,
        label: `Всегда разрешать в проекте: ${(Array.isArray(suggestion.rules)
          ? suggestion.rules
          : []
        )
          .map((rule: { toolName?: unknown; ruleContent?: unknown }) =>
            typeof rule.ruleContent === "string"
              ? `${String(rule.toolName)}(${rule.ruleContent})`
              : String(rule.toolName),
          )
          .join(", ")}`,
      })),
    };
  }
  async respond(attentionId: string, answer: AttentionResponse): Promise<void> {
    const attention = this.attention().find((item) => item.id === attentionId);
    if (!attention?.threadId) throw new AppError("conflict", "Request is no longer pending", 409);
    const id = attention.threadId,
      targetRequestId = attentionId.slice(id.length + 1),
      request = this.owners
        .get(id)!
        .pendingRequests.find((item) => item.requestId === targetRequestId)!;
    let response: Record<string, unknown>;
    if (answer.kind === "userInput" && attention.kind === "userInput") {
      const answers: Record<string, string> = {};
      for (const question of attention.questions) {
        const selected = answer.answers[question.id];
        if (!Array.isArray(selected) || !selected.length)
          throw new AppError("invalid_request", "All questions require an answer");
        answers[question.question] = selected.join(", ");
      }
      response = { behavior: "allow", updatedInput: { ...request.input, answers } };
    } else if (answer.kind === "approvalAmendment") {
      const rule = this.persistentRules(request)[Number(answer.amendmentId)];
      if (!rule || !/^\d+$/.test(answer.amendmentId))
        throw new AppError("invalid_request", "Unknown permission rule");
      response = { behavior: "allow", updatedInput: request.input, updatedPermissions: [rule] };
    } else if (answer.kind === "approval") {
      const grants = this.sessionGrants(request);
      if (answer.decision === "acceptForSession" && !grants.length)
        throw new AppError("invalid_request", "Claude offered no session-wide grant");
      if (answer.decision === "cancel") {
        await this.manager.command(id, "interrupt", { requestId: randomUUID() });
        return;
      }
      response =
        answer.decision === "accept"
          ? { behavior: "allow", updatedInput: request.input }
          : answer.decision === "acceptForSession"
            ? { behavior: "allow", updatedInput: request.input, updatedPermissions: grants }
            : { behavior: "deny", message: "User declined this tool request" };
    } else throw new AppError("invalid_request", "Unsupported attention response");
    await this.manager.command(id, "respond", {
      requestId: randomUUID(),
      targetRequestId,
      response,
    });
  }
  async questionDraft(key: string, value: UpdateUserInputDraftRequest): Promise<void> {
    const attention = this.attention().find((item) => item.id === key);
    if (attention?.kind !== "userInput")
      throw new AppError("conflict", "Question is no longer pending", 409);
    await this.store.update((data) => {
      const prior = data.questionDrafts[key];
      data.questionDrafts[key] = {
        ...value,
        revision: (prior?.revision ?? 0) + 1,
        updatedAt: Date.now(),
      };
    });
    this.publish({
      type: "attention.upserted",
      attention: this.attention().find((item) => item.id === key)!,
    });
  }
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.reconnect);
    clearInterval(this.rateLimitsTimer);
    clearTimeout(this.autoFinishTimer);
    this.autoFinishTimer = undefined;
    this.manager.accounts?.off("changed", this.accountsChanged);
    for (const connection of this.subscriptions.values()) connection.close();
    await Promise.allSettled([
      ...this.dispatches.values(),
      ...this.permissionUpdates.values(),
      ...this.recoveries.values(),
      ...this.manualRecoveries.values(),
      ...this.stops.values(),
      this.autoFinishPromise,
    ]);
    await this.store.flush();
  }
}
