import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  ActivityItem,
  AppCapabilities,
  AppSnapshot,
  AttentionRequest,
  AttentionResponse,
  BrowserThreadStatus,
  ClaudeProxyInput,
  CodexRateLimitsResponse,
  CodexRateLimitsState,
  ElicitationSchema,
  GeminiAccountsStatus,
  GeminiQuestionSchema,
  ModelOption,
  Project,
  QueuedMessage,
  QueueMessageRequest,
  ServerEvent,
  SessionSettings,
  TaskDefaults,
  ThreadDetail,
  ThreadDraft,
  ThreadSummary,
  TurnPlanStep,
  TurnView,
  UiLanguage,
  UpdateUserInputDraftRequest,
  UserInputDraft,
} from "@codexnest/protocol";
import type { WorkerCompletionObserver } from "@nest-apps/kanban";
import {
  AUTO_FINISH_INTERVAL_MS,
  buildGeminiElicitationContent,
  collectAutoFinishThreadIds,
  geminiQuestionsToUserInput,
  parseGeminiQuestionSchema,
  pastedText,
  serializePastedMessage,
  validPastedText,
} from "@codexnest/protocol";
import type { writeSerializedJsonAtomic } from "../../claude-server/src/io";
import { AttachmentStore } from "../../claude-server/src/attachments";
import {
  AUTH_CONTINUATION_MESSAGE,
  QUOTA_CONTINUATION_MESSAGE,
} from "../../claude-server/src/quota-recovery";
import {
  classifyGeminiTransientWarningMessage,
  classifyGeminiTurnFailure,
  classifyGeminiWarningMessage,
  GeminiAccountError,
  GeminiAccounts,
  isGeminiTransientTurnError,
  isTerminalGeminiOAuthError,
  type AccountNativeConnection,
  type GeminiAccountsOptions,
  type GeminiAuthRecoveryOutcome,
} from "./accounts";
import { AcpClient, clientSupportsSessionResume, RpcError } from "./acp";
import {
  AccountRuntimeManager,
  type AccountRuntimeLauncher,
  type RemoteAcpClient,
} from "./account-runtime";
import {
  ACCOUNT_RUNTIME_PROTOCOL_VERSION,
  daemonRuntimeStatePath,
  readPrivateJson,
  writePrivateJson,
  type AccountRuntimeDescriptor,
  type DaemonRuntimeState,
  type PersistedActivePrompt,
  type RuntimeAttachResult,
  type RuntimeEvent,
  type RuntimePendingRequest,
  type RuntimePromptSummary,
  type SettledPromptResult,
} from "./account-runtime-protocol";
import type { StoredArtifactRecord } from "./artifacts";
import type { Config } from "./config";
import {
  backgroundFollowUpMessageId,
  commandWaitDurationMs,
  commandWaitHint,
  createCommandMarkerDirectory,
  isBackgroundFollowUpMessageId,
  isInternalContinuationMessageId,
  isTransientRetryMessageId,
  isWaitCommand,
  isWaitMessageId,
  publicQueue,
  publicTurn,
  readCommandExit,
  readCommandExitSync,
  removeCommandMarkerSync,
  transientRetryMessageId,
  waitMessageId,
  waitOriginTurnId,
  type CommandWait,
} from "./command-wait";
import {
  backgroundFollowUpMessage,
  detectUnfinishedBackgroundTasks,
  type PendingBackgroundTask,
} from "./background-followup";
import {
  applyDispatchIntent,
  journalName,
  replayDeliveryJournal,
  retireDeliveryJournal,
  type DeliveryWatermark,
} from "./delivery-journal";
import { DeliverySnapshot, DeliveryWriter, type DeliveryEntry } from "./delivery-writer";
import {
  GeminiStateStore,
  pathExists,
  readLegacyFingerprint,
  type SaveThreadOptions,
  type StoreWriteStats,
} from "./state-store";
import { readGeminiModels } from "./models";
import { readGeminiUsage } from "./rate-limits";
import {
  formatToolProgressExplanation,
  isUpdateStepsTool,
  parseUpdateSteps,
  planStepsSignature,
  SessionReplayGuard,
  toToolActivityItem,
  type SyncedReplayItem,
} from "./replay-guard";
import { sendPhase, type SendTiming } from "./send-timing";
import { ensureGeminiBuiltinSkills, expandGeminiSkill } from "./skills";
import {
  confirmInvocation,
  readSystemdService,
  reportedRunning,
  serviceExit,
  serviceObservation,
  type CommandExit,
  type ServiceObservation,
} from "./systemd-command-wait";
import {
  ROOT_ACP_WORKSPACE,
  rootWorkingAcpSupportsSessionResume,
  spawnRootWorkingAcp,
} from "./root-working-acp";
import {
  chooseFastGeminiModel,
  chooseTitleModel,
  classifyHelperError,
  extractTitleFromOutput,
  geminiReplyCheck,
  geminiTitleGenerator,
  messageTitleText,
  runOneShotAcpPrompt,
  runOneShotAcpPromptDetailed,
  sessionTitlePrompt,
  TitleHelperError,
  WarmAcpHelperPool,
  type GeminiPrompt,
  type ReplyCheck,
  type TitleDiagnosticEvent,
  type TitleGenerator,
} from "./title";
import {
  computeTurnWatermark,
  extractPostTurnSteps,
  hasBackgroundToolActivity,
  readTranscriptSteps,
  statNativeTranscript,
  type TranscriptPlannerStep,
} from "./transcript-sync";
import type { StoredVoice, VoiceSettings, VoiceTimingSample } from "./voice";

const RATE_LIMITS_POLL_MS = 300_000;
const MODELS_POLL_MS = 30 * 60_000;
const TRANSCRIPT_POLL_MS = 1_500;
const DEFAULT_TITLE_RETRY_DELAYS_MS = [1_000, 2_500, 5_000, 10_000];
const DEFAULT_ORDINARY_TITLE_RETRY_DELAYS_MS = [1_500, 4_000];
const MAX_CONCURRENT_READONLY_TITLES = 3;
const TITLE_PROMPT_TIMEOUT_MS = 20_000;
const TRANSCRIPT_WATCH_DEFAULT_MS = 15 * 60_000;
const TRANSCRIPT_WATCH_BACKGROUND_MS = 60 * 60_000;
const BACKGROUND_FOLLOW_UP_DELAYS_MS = [15_000, 30_000, 60_000];
const BACKGROUND_FOLLOW_UP_TTL_MS = 10 * 60_000;
const BACKGROUND_IDLE_SETTLE_MS = 1_500;
const TRANSIENT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const DEFAULT_ROOT_IDLE_RELEASE_MS = 120_000;

export const IMAGE_DELIVERY_CONTEXT = [
  "In GeminiNest, images returned by tools (including image viewing and generation) appear only in expandable technical details, not in the main conversation.",
  "To show an image to the user, explicitly include a Markdown image or a labeled image-file link in your commentary, plan, or final message, using an absolute local path or an HTTPS image URL.",
  "Prefer files in the thread's working directory. Before linking a local image outside that directory, open it with read_file in this session, then link its exact path.",
  "Do not claim to have shown an image unless you have included it in a user-facing message.",
].join(" ");

export const ROOT_ACP_IMAGE_DELIVERY_CONTEXT = [
  IMAGE_DELIVERY_CONTEXT,
  "In rootWorkingAcp mode, the GeminiNest UI server runs as an unprivileged user and cannot read files inside /var/lib/gemininest-root/... (unless mirrored by an updated host launcher) or root-only 0600 files.",
  "Before showing generated (including image-generator) or root-created images, save or copy them into the requested project directory (or another readable path opened with read_file) with read permissions (chmod a+r and traversable parent directories).",
].join(" ");

export const capabilities: AppCapabilities = {
  codexManagement: false,
  rateLimits: true,
  plan: false,
  team: false,
  goal: false,
  forks: false,
  browserIntegration: true,
  fullTextSearch: true,
  sessionApprovalGrants: true,
  skills: true,
  gitChanges: true,
  artifacts: true,
  appUpdates: true,
  reasoningEffort: true,
};

export interface BrowserBindingState {
  bindingId: string;
  instanceId: string;
  attachedAt: number;
  detachedAt?: number;
}

export interface StoredQuotaRecovery {
  continuationId: string;
  failedAccountId: string;
  failedCredentialPath?: string | null;
  failedTurnId: string;
  reason: "quota" | "authentication";
  terminalAuthError?: boolean;
  model?: string;
  state: "pending" | "waiting" | "resuming" | "continued" | "cancelled" | "failed";
  confirmed?: boolean;
  wasWaiting?: boolean;
  failedResetAt?: number;
  error?: string;
}

type TurnQuotaRecovery = {
  failedAccountId: string;
  failedCredentialPath?: string | null;
  reason: "quota" | "authentication";
  terminalAuthError?: boolean;
  confirmed?: boolean;
  failedResetAt?: number;
};

type ThreadCreationOptions = {
  cwd?: string;
  title?: string;
  model?: string;
  workerContext?: string;
  settings?: SessionSettings;
};

export type StoredThread = {
  detail: ThreadDetail;
  nativeId?: string;
  accountId?: string;
  quotaRecovery?: StoredQuotaRecovery;
  commandWait?: CommandWait;
  receipts: Record<string, { fingerprint: string; message: QueuedMessage }>;
  options?: any[];
  defaults?: Pick<SessionSettings, "model" | "reasoningEffort">;
  browserEnabled?: boolean;
  browserBinding?: BrowserBindingState;
  artifacts?: StoredArtifactRecord[];
  customTitle?: boolean;
  generatedTitle?: boolean;
  /** Highest native transcript step_index already reflected in detail.turns. */
  transcriptStepIndex?: number;
  /** Null after delivery. The raw ACP transcript may still contain this private context. */
  initialWorkerContext?: string | null;
  /** SHA-256 hex digest of the last worker memory snapshot delivered to ACP. */
  lastWorkerMemoryHash?: string | null;
};

export type State = {
  version: 1;
  deliveryJournal?: DeliveryWatermark;
  projects: Project[];
  threads: Record<string, StoredThread>;
  creations: Record<string, string>;
  projectDrafts: Record<string, ThreadDraft>;
  models: ModelOption[];
  taskDefaults: TaskDefaults;
  language: UiLanguage;
  uiLanguage: UiLanguage;
  permission: "ask" | "full-access";
  permissionVersion: number;
  voice?: Record<string, StoredVoice>;
  voiceUploads?: Record<string, string>;
  voiceSettings?: Partial<VoiceSettings>;
  voiceTimings?: Record<string, VoiceTimingSample[]>;
  skillOverrides?: Record<string, boolean>;
  userInputDrafts?: Record<string, UserInputDraft>;
};

const initial = (): State => ({
  version: 1,
  projects: [],
  threads: {},
  creations: {},
  projectDrafts: {},
  models: [],
  taskDefaults: {},
  language: "ru",
  uiLanguage: "ru",
  permission: "ask",
  permissionVersion: 1,
  voice: {},
  voiceUploads: {},
  voiceTimings: {},
  skillOverrides: {},
  userInputDrafts: {},
});

export const blankDraft = (): ThreadDraft => ({
  input: "",
  images: [],
  annotations: [],
  goalMode: false,
  updatedAt: Date.now(),
});

type DraftContent = Pick<
  ThreadDraft,
  "input" | "images" | "files" | "pasteBlocks" | "inlinePastes" | "goalMode" | "annotations"
>;

export function draftHasContent(value: DraftContent | null | undefined): boolean {
  if (!value) return false;
  return (
    value.input !== "" ||
    value.images.length > 0 ||
    (value.files?.length ?? 0) > 0 ||
    (value.pasteBlocks?.length ?? 0) > 0 ||
    (value.inlinePastes?.length ?? 0) > 0 ||
    Boolean(value.goalMode) ||
    value.annotations.length > 0
  );
}

export function sameDraftContent(
  left: DraftContent | null | undefined,
  right: DraftContent | null | undefined,
): boolean {
  if (!left || !right) return !draftHasContent(left) && !draftHasContent(right);
  return isDeepStrictEqual(
    {
      input: left.input,
      ...pastedText(left),
      images: left.images,
      files: left.files ?? [],
      goalMode: Boolean(left.goalMode),
      annotations: left.annotations,
    },
    {
      input: right.input,
      ...pastedText(right),
      images: right.images,
      files: right.files ?? [],
      goalMode: Boolean(right.goalMode),
      annotations: right.annotations,
    },
  );
}

const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const KANBAN_START_MESSAGE_ID = /^kanban:[\da-f-]{36}:start$/i;
const hashWorkerMemory = (snapshot: string) => createHash("sha256").update(snapshot).digest("hex");

const KNOWN_ERROR_CODES = new Set([
  "invalid_request",
  "validation_failed",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "draft_conflict",
  "unavailable",
  "timeout",
  "failed",
  "internal_error",
]);

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(
    first: string,
    second: number | string = 400,
    third: string | number = "validation_failed",
  ) {
    if (typeof second === "string" && KNOWN_ERROR_CODES.has(first)) {
      super(second);
      this.code = first;
      this.statusCode =
        typeof third === "number"
          ? third
          : first === "not_found"
            ? 404
            : first === "conflict" || first === "draft_conflict"
              ? 409
              : first === "forbidden"
                ? 403
                : first === "unauthorized"
                  ? 401
                  : first === "unavailable"
                    ? 503
                    : 400;
    } else {
      super(first);
      this.statusCode = typeof second === "number" ? second : 400;
      this.code = typeof third === "string" ? third : "validation_failed";
    }
  }
}

export const object = (value: any): Record<string, any> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AppError("Invalid object");
  return value;
};

export function text(value: any, name = "input", limit = 200_000): string {
  if (typeof value !== "string" || value.length > limit) throw new AppError(`Invalid ${name}`);
  return value;
}

export interface EngineOptions {
  generateTitle?: TitleGenerator;
  generateTitleReadOnly?: (
    prompt: string,
    model?: string,
    signal?: AbortSignal,
    accountId?: string,
  ) => Promise<string | null>;
  titleRetryDelaysMs?: number[];
  titleHelperIdleMs?: number;
  checkReply?: ReplyCheck;
  readRateLimits?: () => Promise<CodexRateLimitsResponse>;
  pollRateLimits?: boolean;
  readModels?: (preferredDefaultModelId?: string | null) => Promise<ModelOption[]>;
  pollModels?: boolean;
  accounts?: Omit<GeminiAccountsOptions, "instanceId">;
  writeState?: typeof writeSerializedJsonAtomic;
  readSystemdService?: typeof readSystemdService;
  transcriptPollMs?: number;
  backgroundFollowUpDelaysMs?: number[];
  backgroundFollowUpTtlMs?: number;
  backgroundIdleSettleMs?: number;
  transientRetryDelaysMs?: number[];
  rootIdleReleaseMs?: number;
  rootWorkingAcpSupportsResume?: boolean | (() => boolean);
  accountRuntime?: {
    enabled?: boolean;
    launcher?: AccountRuntimeLauncher;
    workerPath?: string;
    socketRoot?: string;
    idleReleaseMs?: number;
  };
}

type CommandWaitOutcome = Omit<NonNullable<TurnView["backgroundCommand"]>, "startedAt">;

type ServiceCheck = { turnId: string; done: Promise<void> };
type CommandWaitRuntime = {
  wait: CommandWait;
  saved: Promise<void>;
  nextReadAt?: number;
  exit?: CommandExit;
};

type BackgroundFollowUp = {
  originTurnId: string;
  accountId: string;
  tasks: PendingBackgroundTask[];
  attempt: number;
  startedAt: number;
  expiresAt: number;
  expireOnly?: boolean;
  timer?: NodeJS.Timeout;
  settleTimer?: NodeJS.Timeout;
  dispatching?: boolean;
};

type BackgroundFollowUpChain = {
  attempt: number;
  startedAt: number;
  expiresAt: number;
  accountId: string;
};

type TransientRetry = {
  originTurnId: string;
  accountId: string;
  attempt: number;
  errorDetail: string;
  timer?: NodeJS.Timeout;
  dispatching?: boolean;
};

type EngineAcpClient = AcpClient | RemoteAcpClient;

type RemoteRuntimeEntry = {
  client: RemoteAcpClient;
  runtimeId: string;
  protocolVersion: typeof ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  descriptor: AccountRuntimeDescriptor;
  lastSeq: number;
  replayingAttach: boolean;
  deferredEvents: RuntimeEvent[];
  deferredPendingRequests: RuntimePendingRequest[];
  deferredSettledPrompts: RuntimePromptSummary[];
  deferredAcpDisconnected: boolean;
  deferredAttachLatestSeq: number;
};

type AccountClientEntry = {
  accountId: string;
  client: EngineAcpClient;
  connection: AccountNativeConnection;
  loaded: Set<string>;
  runtime?: RemoteRuntimeEntry;
};

type ReattachResult = {
  recoveredThreadIds: Set<string>;
  liveAccountIds: Set<string>;
  attachedEntries: Array<{ entry: AccountClientEntry; attach: RuntimeAttachResult }>;
  hadStaleBindings: boolean;
};

/** The daemon owns ACP and durable admissions. The HTTP gateway can restart independently. */
export class Engine extends EventEmitter {
  data = initial();
  readonly instanceId = randomUUID();
  sequence = 0;
  accepting: boolean;
  readonly accounts: GeminiAccounts;
  readonly attachments: AttachmentStore;
  generateTitle?: TitleGenerator;
  checkReply?: ReplyCheck;
  private rateLimits: CodexRateLimitsState = {
    limits: null,
    updatedAt: null,
    refreshing: false,
    refreshError: false,
  };
  private rateLimitsRequest?: Promise<CodexRateLimitsResponse>;
  private rateLimitsTimer?: NodeJS.Timeout;
  private readonly customReadRateLimits?: () => Promise<CodexRateLimitsResponse>;
  private readonly pollRateLimitsEnabled: boolean;
  private modelsRequest?: Promise<ModelOption[]>;
  private modelsTimer?: NodeJS.Timeout;
  private readonly customReadModels?: (
    preferredDefaultModelId?: string | null,
  ) => Promise<ModelOption[]>;
  private readonly pollModelsEnabled: boolean;
  private browserStatusProvider?: (threadId: string) => BrowserThreadStatus;
  private sessionMessagingMcpProvider?: (threadId: string) => Record<string, unknown>;
  private browserMcpProvider?: (threadId: string) => Array<Record<string, unknown>>;
  private clients = new Map<string, AccountClientEntry>();
  private clientStarts = new Map<string, Promise<AccountClientEntry>>();
  private loading = new Map<string, Promise<void>>();
  private readonly loadingAccount = new Map<string, string>();
  private admissions = new Map<string, Promise<unknown>>();
  private readonly backgroundDispatches = new Map<
    string,
    { accountId: string; messageId: string; cancelled: boolean; promise: Promise<void> }
  >();
  private readonly rootIdleTimers = new Map<string, NodeJS.Timeout>();
  private readonly rootIdleReleaseMs: number;
  private readonly rootWorkingAcpResumeCheck: () => boolean;
  private readonly unsavedAdmissions = new WeakSet<QueuedMessage>();
  private readonly deliveryBindings = new Set<string>();
  private readonly checkpointThreads = new Map<string, symbol>();
  private stagingCheckpoint?: { captured: boolean; done: Promise<void> };
  private publishing = Promise.resolve();
  private deliveryWriter?: DeliveryWriter;
  private stateStore?: GeminiStateStore;
  private hasResumedAccepting = false;
  private readonly commandWaits = new Map<string, CommandWaitRuntime>();
  private readonly serviceChecks = new Map<string, ServiceCheck>();
  private readonly readSystemdService: typeof readSystemdService;
  private commandWaitTimer?: NodeJS.Timeout;
  private readonly commandWaitPrompts = new Map<string, CommandWait>();
  private readonly backgroundFollowUps = new Map<string, BackgroundFollowUp>();
  private readonly backgroundFollowUpChains = new Map<string, BackgroundFollowUpChain>();
  private readonly backgroundFollowUpDelaysMs: number[];
  private readonly backgroundFollowUpTtlMs: number;
  private readonly backgroundIdleSettleMs: number;
  private readonly transientRetries = new Map<string, TransientRetry>();
  private readonly transientRetryAttempts = new Map<string, number>();
  private readonly transientRetryDelaysMs: number[];
  private readonly declinedToolCalls = new Map<string, Set<string>>();
  private readonly journalPrompts = new Map<string, Set<QueuedMessage>>();
  private readonly deliverySnapshot = new DeliverySnapshot();
  private storageFailure?: Error;
  private activatingDelivery = false;
  private creations = new Map<
    string,
    Promise<{ thread: ThreadSummary; draft: ThreadDraft | null }>
  >();
  private settingThreads = new Set<string>();
  private changingAccounts = new Set<string>();
  private rootQuotaWaiters = new Set<string>();
  private pendingTitles = new Map<
    string,
    {
      titleText: string;
      model?: string;
      accountId?: string;
      readOnlyAttempts: number;
      ordinaryAttempts: number;
      awaitingOrdinaryFallback: boolean;
      retryTimer?: NodeJS.Timeout;
    }
  >();
  private activeTitleGeneration?: {
    threadId: string;
    accountId?: string;
    controller: AbortController;
    preempted: boolean;
    done: Promise<void>;
  };
  private activeReadOnlyTitles = new Map<
    string,
    {
      threadId: string;
      accountId?: string;
      controller: AbortController;
      preempted: boolean;
      done: Promise<void>;
    }
  >();
  private readonly hasCustomGenerateTitle: boolean;
  private readonly customTitleRetryDelaysProvided: boolean;
  private readonly generateTitleReadOnly?: (
    prompt: string,
    model?: string,
    signal?: AbortSignal,
    accountId?: string,
  ) => Promise<string | null>;
  private readonly useBuiltInTitleRunner: boolean;
  private readonly titleHelperPool: WarmAcpHelperPool;
  private readonly titleRetryDelaysMs: number[];
  private flushingTitles = false;
  private flushTitlesAgain = false;
  private changingConnection = false;
  private closing = false;
  private outcomes = new Map<
    string,
    {
      status: "failed" | "interrupted";
      error?: string;
      recovery?: TurnQuotaRecovery;
      transientError?: string;
    }
  >();
  private replaying = new Set<string>();
  private readonly replayGuards = new Map<string, SessionReplayGuard>();
  private readonly backgroundTurnIds = new Map<string, string>();
  private readonly transcriptWatches = new Map<
    string,
    { originTurnId: string; expiresAt: number; lastStatKey?: string; checking?: Promise<void> }
  >();
  private transcriptWatchTimer?: NodeJS.Timeout;
  private readonly transcriptPollMs: number;
  private autoFinishTimer?: NodeJS.Timeout;
  private autoFinishRunning = false;
  private autoFinishPromise?: Promise<number>;
  private recoveries = new Map<string, Promise<void>>();
  private manualRecoveries = new Map<string, Promise<void>>();
  private accountFailureTasks = new Set<Promise<void>>();
  private writing = Promise.resolve();
  private pendingWrite?: Promise<void>;
  private readonly writeState: EngineOptions["writeState"];
  private timers = new Map<string, NodeJS.Timeout>();
  private active = new Map<string, number>();
  private readonly sendObservations = new Map<
    string,
    { client: EngineAcpClient; timing: SendTiming }
  >();
  private readonly accountRuntimeManager?: AccountRuntimeManager;
  private readonly activePrompts = new Map<string, PersistedActivePrompt>();
  private readonly activePromptTimings = new Map<string, SendTiming>();
  private readonly activePromptMessages = new Map<string, QueuedMessage>();
  private readonly pendingPromptSettlements = new Set<Promise<void>>();
  private daemonStateWriting: Promise<void> = Promise.resolve();
  private activeAccount = new Map<string, string>();
  private activeCredentialPath = new Map<string, string | null>();
  private requests = new Map<
    string,
    {
      attention: AttentionRequest;
      params: any;
      resolve: (response: any) => void;
      acpKind: "permission" | "elicitation";
      geminiQuestions?: GeminiQuestionSchema;
    }
  >();
  private tools = new Map<string, any>();

  constructor(
    readonly config: Config,
    private readonly clientFactory = (connection: AccountNativeConnection) =>
      new AcpClient(
        connection.native,
        connection.env,
        config.rootWorkingAcp ? () => spawnRootWorkingAcp(connection) : undefined,
      ),
    options: EngineOptions = {},
  ) {
    super();
    this.accepting = !config.startPaused;
    this.writeState = options.writeState;
    this.readSystemdService = options.readSystemdService ?? readSystemdService;
    this.transcriptPollMs = options.transcriptPollMs ?? TRANSCRIPT_POLL_MS;
    this.backgroundFollowUpDelaysMs = options.backgroundFollowUpDelaysMs
      ? [...options.backgroundFollowUpDelaysMs]
      : [...BACKGROUND_FOLLOW_UP_DELAYS_MS];
    this.backgroundFollowUpTtlMs = options.backgroundFollowUpTtlMs ?? BACKGROUND_FOLLOW_UP_TTL_MS;
    this.backgroundIdleSettleMs = options.backgroundIdleSettleMs ?? BACKGROUND_IDLE_SETTLE_MS;
    this.transientRetryDelaysMs = options.transientRetryDelaysMs
      ? [...options.transientRetryDelaysMs]
      : [...TRANSIENT_RETRY_DELAYS_MS];
    this.rootIdleReleaseMs = Math.max(0, options.rootIdleReleaseMs ?? DEFAULT_ROOT_IDLE_RELEASE_MS);
    const enableAccountRuntime =
      options.accountRuntime?.enabled ?? Boolean(options.accountRuntime?.launcher);
    if (enableAccountRuntime) {
      this.accountRuntimeManager = new AccountRuntimeManager({
        configDir: config.configDir,
        stateDir: config.stateDir,
        runtimeDir: config.runtimeDir,
        nativeDir: config.nativeDir,
        agyBin: config.agyBin,
        rootWorkingAcp: config.rootWorkingAcp,
        nodeBin: config.nodeBin,
        releasePath: config.releasePath,
        launcher: options.accountRuntime?.launcher,
        workerPath: options.accountRuntime?.workerPath,
        socketRoot: options.accountRuntime?.socketRoot,
        idleReleaseMs:
          options.accountRuntime?.idleReleaseMs ??
          (config.rootWorkingAcp ? this.rootIdleReleaseMs : undefined),
      });
    }
    this.rootWorkingAcpResumeCheck =
      typeof options.rootWorkingAcpSupportsResume === "function"
        ? options.rootWorkingAcpSupportsResume
        : typeof options.rootWorkingAcpSupportsResume === "boolean"
          ? () => options.rootWorkingAcpSupportsResume as boolean
          : () => rootWorkingAcpSupportsSessionResume();
    const isTestFake = config.agyBin === "/bin/true";
    this.customReadRateLimits = options.readRateLimits;
    this.pollRateLimitsEnabled = options.pollRateLimits ?? !isTestFake;
    this.customReadModels = options.readModels;
    this.pollModelsEnabled = options.pollModels ?? !isTestFake;
    this.accounts = new GeminiAccounts(config, {
      poll: this.pollRateLimitsEnabled && !this.customReadRateLimits,
      canWarm: (accountId) =>
        !this.isDrainingPaused &&
        !this.isAccountBusy(accountId) &&
        this.activeTitleGeneration?.accountId !== accountId,
      beforeOrdinaryCli: config.rootWorkingAcp
        ? async (accountId) => {
            if (!this.isDrainingPaused && !this.isAccountBusy(accountId)) {
              await this.releaseIdleRootClients({
                immediate: true,
                accountId,
                forOrdinaryCli: true,
              });
            }
          }
        : undefined,
      replaceCredential: (accountId, commit) => this.replaceWorkingCredential(accountId, commit),
      canRefresh: (accountId) => {
        if (this.isDrainingPaused) return false;
        if (!config.rootWorkingAcp) return true;
        return (
          (!this.clients.has(accountId) || !this.isAccountBusy(accountId)) &&
          this.activeTitleGeneration?.accountId !== accountId
        );
      },
      warmupModel: () => this.chooseWarmupModel(),
      ...options.accounts,
      instanceId: this.instanceId,
    });
    this.accounts.on("changed", (status: GeminiAccountsStatus) => {
      this.onAccountsChanged(status);
    });
    this.attachments = new AttachmentStore(join(config.stateDir, "attachments"));
    this.customTitleRetryDelaysProvided = options.titleRetryDelaysMs !== undefined;
    this.titleRetryDelaysMs = options.titleRetryDelaysMs
      ? [...options.titleRetryDelaysMs]
      : [...DEFAULT_TITLE_RETRY_DELAYS_MS];
    this.hasCustomGenerateTitle = Boolean(options.generateTitle);
    this.generateTitleReadOnly = options.generateTitleReadOnly;
    this.useBuiltInTitleRunner =
      !isTestFake && !options.generateTitle && !options.generateTitleReadOnly;
    this.titleHelperPool = new WarmAcpHelperPool({
      inspectKey: (accountId) => this.accounts.readOnlySnapshotKey(accountId),
      openConnection: (accountId) =>
        this.accounts.openReadOnlyConnection(accountId, { prefix: "title-readonly-" }),
      idleMs: options.titleHelperIdleMs,
    });
    const runPrompt = (prompt: GeminiPrompt) => this.runPrompt(prompt);
    this.generateTitle =
      options.generateTitle ?? (isTestFake ? undefined : geminiTitleGenerator(runPrompt));
    this.checkReply = options.checkReply ?? (isTestFake ? undefined : geminiReplyCheck(runPrompt));
  }

  private chooseWarmupModel(): string | undefined {
    return chooseFastGeminiModel(this.data.models, { allowNonFlashFallback: true });
  }

  private chooseTitleModel(): string | undefined {
    return chooseTitleModel(this.data.models, this.data.taskDefaults.titleModel);
  }

  private hasTitleGenerator(): boolean {
    return Boolean(this.generateTitle || this.generateTitleReadOnly || this.useBuiltInTitleRunner);
  }

  private canRunReadOnlyTitle(): boolean {
    return Boolean(this.generateTitleReadOnly || this.useBuiltInTitleRunner);
  }

  private onAccountsChanged(status: GeminiAccountsStatus): void {
    this.emit("account");
    if (!this.closing) {
      this.publish({ type: "geminiAccounts.changed", geminiAccounts: status });
      if (this.config.rootWorkingAcp && !this.isDrainingPaused) {
        void this.releaseIdleRootClients({
          immediate: true,
          ...(status.currentAccountId ? { excludeAccountId: status.currentAccountId } : {}),
        });
      }
      if (!this.customReadRateLimits) {
        const nextLimits = this.accounts.currentRateLimits();
        if (JSON.stringify(this.rateLimits) !== JSON.stringify(nextLimits)) {
          this.setRateLimits(nextLimits);
        }
      }
      if (!status.autoSwitch) {
        const updatedRecoveryIds: string[] = [];
        for (const [id, thread] of Object.entries(this.data.threads)) {
          const recovery = thread.quotaRecovery;
          if (!recovery || thread.detail.summary.archived) continue;
          if (
            recovery.state === "pending" ||
            (recovery.state === "resuming" && !this.manualRecoveries.has(id))
          ) {
            recovery.state = "waiting";
            this.rootQuotaWaiters.delete(id);
            updatedRecoveryIds.push(id);
          }
        }
        if (updatedRecoveryIds.length) {
          void this.saveThreads(updatedRecoveryIds).catch(() => undefined);
        }
        const current = this.accounts.currentAccount();
        if (!this.changingConnection && current?.authenticated && current.proxyConfigured) {
          for (const [id, thread] of Object.entries(this.data.threads)) {
            const recovery = thread.quotaRecovery;
            if (
              !recovery ||
              recovery.state !== "waiting" ||
              thread.detail.summary.archived ||
              this.active.has(id) ||
              this.settingThreads.has(id) ||
              thread.commandWait ||
              this.backgroundFollowUps.has(id) ||
              this.transientRetries.has(id) ||
              current.id === recovery.failedAccountId
            ) {
              continue;
            }
            this.resumeQuotaManually(id, current.id);
          }
        }
      } else {
        for (const [id, thread] of Object.entries(this.data.threads)) {
          const recovery = thread.quotaRecovery;
          if (
            recovery &&
            (recovery.state === "waiting" || recovery.state === "pending") &&
            !thread.detail.summary.archived &&
            !this.active.has(id) &&
            !thread.commandWait &&
            !this.backgroundFollowUps.has(id) &&
            !this.transientRetries.has(id)
          ) {
            this.recoverQuota(id);
          }
        }
      }
      if (
        !this.changingConnection &&
        !this.isDrainingPaused &&
        this.pollModelsEnabled &&
        !this.data.models.length
      ) {
        this.pollModels();
      }
      if (!this.isDrainingPaused && this.pendingTitles.size) {
        void this.flushPendingTitles();
      }
    }
  }

  private commandWaitOwnerAccountId(id: string, wait: CommandWait): string | undefined {
    if (wait.service) return undefined;
    return wait.accountId ?? this.data.threads[id]?.accountId;
  }

  isAccountBusy(accountId: string): boolean {
    if (this.clientStarts.has(accountId)) return true;
    for (const [threadId, owner] of this.activeAccount) {
      if (owner === accountId && this.active.has(threadId)) return true;
    }
    for (const owner of this.loadingAccount.values()) {
      if (owner === accountId) return true;
    }
    for (const dispatch of this.backgroundDispatches.values()) {
      if (dispatch.accountId === accountId) return true;
    }
    for (const threadId of [
      ...this.loading.keys(),
      ...this.admissions.keys(),
      ...this.settingThreads,
    ]) {
      const thread = this.data.threads[threadId];
      if (thread?.accountId === accountId) return true;
    }
    for (const [id, { wait }] of this.commandWaits) {
      if (this.commandWaitOwnerAccountId(id, wait) === accountId) return true;
    }
    for (const followUp of this.backgroundFollowUps.values()) {
      if (followUp.accountId === accountId) return true;
    }
    for (const retry of this.transientRetries.values()) {
      if (retry.accountId === accountId) return true;
    }
    return this.changingAccounts.has(accountId);
  }

  async selectAccount(accountId: string): Promise<GeminiAccountsStatus> {
    const status = await this.accounts.select(accountId);
    if (this.config.rootWorkingAcp) {
      await this.releaseIdleRootClients({ immediate: true, excludeAccountId: accountId });
    }
    return status;
  }

  private pollAccount() {
    if (this.changingConnection || this.isDrainingPaused) return;
    if (this.pollRateLimitsEnabled) this.pollRateLimits();
    if (this.pollModelsEnabled) this.pollModels();
  }

  private startBackgroundPolling() {
    if (this.closing || this.isDrainingPaused) return;
    if (this.customReadRateLimits && this.pollRateLimitsEnabled && !this.rateLimitsTimer) {
      this.rateLimitsTimer = setInterval(() => this.pollRateLimits(), RATE_LIMITS_POLL_MS);
      this.rateLimitsTimer.unref?.();
      this.pollRateLimits();
    }
    if (this.pollModelsEnabled && !this.modelsTimer) {
      this.modelsTimer = setInterval(() => this.pollModels(), MODELS_POLL_MS);
      this.modelsTimer.unref?.();
      this.pollModels();
    }
  }

  private async withNativeConnection<T>(
    action: (connection: AccountNativeConnection) => Promise<T>,
    accountId?: string,
  ): Promise<T> {
    if (this.changingConnection || this.closing)
      throw new AppError("Настройки подключения меняются. Повторите попытку.", 409, "conflict");
    const targetId = accountId ?? this.accounts.currentAccount()?.id;
    if (targetId && this.changingAccounts.has(targetId))
      throw new AppError("Настройки подключения меняются. Повторите попытку.", 409, "conflict");
    if (this.config.rootWorkingAcp && targetId) {
      await this.releaseIdleRootClients({
        immediate: true,
        accountId: targetId,
        forOrdinaryCli: true,
      });
    }
    const existing =
      !this.config.rootWorkingAcp && !this.usesAccountRuntime && targetId
        ? this.clients.get(targetId)
        : undefined;
    if (existing) return action(existing.connection);
    let connection: AccountNativeConnection;
    try {
      connection = await this.accounts.connection(targetId);
    } catch (error) {
      if (error instanceof GeminiAccountError)
        throw new AppError(error.code, error.message, error.statusCode);
      throw error;
    }
    try {
      return await action(connection);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  runPrompt(prompt: GeminiPrompt, accountId?: string): Promise<string> {
    return this.withNativeConnection(
      ({ native, env }) => runOneShotAcpPrompt(native, env, prompt),
      accountId,
    );
  }

  async chooseWorkerModel(prompt: string): Promise<string> {
    return this.runPrompt({ prompt, model: this.data.taskDefaults.model });
  }

  get usesAccountRuntime(): boolean {
    return Boolean(this.accountRuntimeManager);
  }

  private get isDrainingPaused(): boolean {
    return this.config.startPaused && !this.hasResumedAccepting;
  }

  private normalizeLoadedState(
    state: State,
    recoveredJournal: boolean,
    recovery?: Pick<ReattachResult, "recoveredThreadIds" | "liveAccountIds">,
  ): { mutated: boolean; lostCommandWait: boolean } {
    const recoveredThreadIds = recovery?.recoveredThreadIds ?? new Set<string>();
    const liveAccountIds = recovery?.liveAccountIds ?? new Set<string>();
    let mutated = false;
    let lostCommandWait = false;
    for (const thread of Object.values(state.threads)) {
      const summary = thread.detail.summary;
      const threadRecovered = recoveredThreadIds.has(summary.id);
      if (summary.currentTurnId && !threadRecovered) {
        const turn = thread.detail.turns.find((turn) => turn.id === summary.currentTurnId);
        if (turn) {
          turn.status = "interrupted";
          turn.completedAt = Date.now();
          turn.progress = { ...turn.progress, explanation: null };
          for (const item of turn.items) {
            if (item.type === "planChecklist" && item.status === "inProgress") {
              item.status = "failed";
            }
          }
          const internal = turn.items.find(
            (item) => item.type === "userMessage" && isWaitMessageId(item.id),
          );
          if (internal) {
            const origin = waitOriginTurnId(internal.id)!;
            this.setBackgroundCommand(thread, origin, { state: "cancelled", reason: "restart" });
            lostCommandWait = true;
          }
        }
        summary.state = "interrupted";
        summary.currentTurnId = null;
        mutated = true;
      }
      if (
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      ) {
        thread.quotaRecovery.state = "cancelled";
        mutated = true;
      }
      if (thread.commandWait) {
        const wait = thread.commandWait;
        const ownerAccountId = wait.service ? undefined : (wait.accountId ?? thread.accountId);
        const canSurvive =
          this.usesAccountRuntime &&
          (threadRecovered ||
            (wait.expiresAt !== undefined &&
              (Boolean(wait.service) ||
                Boolean(ownerAccountId && liveAccountIds.has(ownerAccountId)))));
        if (canSurvive) {
          if (!this.commandWaits.has(summary.id)) {
            this.commandWaits.set(summary.id, { wait, saved: Promise.resolve() });
          }
        } else {
          this.discardCommandWait(summary.id, { state: "cancelled", reason: "restart" });
          lostCommandWait = true;
          mutated = true;
        }
      } else if (!summary.currentTurnId && summary.state === "running" && !threadRecovered) {
        // In-memory background follow-ups do not survive a daemon restart.
        summary.state = "interrupted";
        lostCommandWait = true;
        mutated = true;
      }
      for (const message of [...thread.detail.queuedMessages]) {
        if (message.status !== "dispatching") continue;
        if (
          threadRecovered &&
          [...this.activePrompts.values()].some(
            (prompt) => prompt.threadId === summary.id && prompt.messageId === message.id,
          )
        ) {
          thread.detail.queuedMessages = thread.detail.queuedMessages.filter(
            (queued) => queued.id !== message.id,
          );
          mutated = true;
          continue;
        }
        const originId = waitOriginTurnId(message.id);
        const origin = originId && thread.detail.turns.find((turn) => turn.id === originId);
        if (origin && origin.backgroundCommand?.state === "exited") {
          this.setBackgroundCommand(thread, origin.id, { state: "cancelled", reason: "restart" });
          lostCommandWait = true;
          mutated = true;
        }
        const nextError = {
          message: "Доставка прервана. Сообщение автоматически повторно не отправлялось.",
          retryable: false,
        };
        if (
          !message.deliveryError ||
          message.deliveryError.message !== nextError.message ||
          message.deliveryError.retryable !== nextError.retryable
        ) {
          message.deliveryError = nextError;
          mutated = true;
        }
        if (recoveredJournal && Object.hasOwn(thread.receipts, message.id)) {
          thread.receipts[message.id]!.message.deliveryError = message.deliveryError;
          mutated = true;
        }
      }
    }
    return { mutated, lostCommandWait };
  }

  async initialize() {
    await ensureGeminiBuiltinSkills(this.config.nativeDir).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `GeminiNest: Could not materialize built-in grilling skill: ${detail}\n`,
      );
    });
    const statePath = join(this.config.stateDir, "state.json");
    const journalPath = join(this.config.stateDir, journalName);
    let reattachResult: ReattachResult | undefined;
    const ensureReattached = async () => {
      reattachResult ??= await this.reattachAccountRuntimes();
      return reattachResult;
    };
    if (this.writeState || (await pathExists(journalPath))) {
      const saved = await DeliverySnapshot.read(statePath);
      if (saved) {
        const lang = saved.language ?? saved.uiLanguage ?? "ru";
        this.data = {
          ...initial(),
          ...saved,
          language: lang,
          uiLanguage: lang,
        };
      }
      const recoveredJournal = await replayDeliveryJournal(this.config.stateDir, this.data);
      const recovery = await ensureReattached();
      const { lostCommandWait } = this.normalizeLoadedState(this.data, recoveredJournal, recovery);
      if (recoveredJournal || lostCommandWait) {
        if (this.writeState) {
          await this.save();
        } else {
          this.data.uiLanguage = this.data.language;
          await new DeliverySnapshot().write(statePath, this.data);
        }
      }
      if (recoveredJournal) await retireDeliveryJournal(this.config.stateDir);
      if (!this.writeState) {
        const fingerprint = await readLegacyFingerprint(statePath);
        const { store, state } = await GeminiStateStore.openOrImport({
          stateDir: this.config.stateDir,
          initial,
          ...(fingerprint ? { recoveredState: { state: this.data, fingerprint } } : {}),
          normalizeState: async (loaded) => {
            this.data = loaded;
            const currentRecovery = await ensureReattached();
            return this.normalizeLoadedState(loaded, false, currentRecovery).mutated;
          },
          startPaused: this.config.startPaused,
        });
        this.data = state;
        this.stateStore = store;
      }
    } else {
      const { store, state } = await GeminiStateStore.openOrImport({
        stateDir: this.config.stateDir,
        initial,
        normalizeState: async (loaded) => {
          this.data = loaded;
          const currentRecovery = await ensureReattached();
          return this.normalizeLoadedState(loaded, false, currentRecovery).mutated;
        },
        startPaused: this.config.startPaused,
      });
      this.data = state;
      this.stateStore = store;
    }
    const recovery = await ensureReattached();
    await this.accounts.initialize();
    if (!this.customReadRateLimits) {
      this.rateLimits = this.accounts.currentRateLimits();
    }
    if (!this.isDrainingPaused) {
      this.startBackgroundPolling();
    }
    await this.finishAccountRuntimeRecovery(recovery);
    if (!this.isDrainingPaused && !this.closing) {
      this.scheduleAutoFinish();
    }
  }

  get activeCount() {
    return (
      this.active.size +
      this.loading.size +
      this.admissions.size +
      this.settingThreads.size +
      this.backgroundDispatches.size
    );
  }

  get hasPendingCommandWaits() {
    return this.commandWaits.size !== 0;
  }

  get hasPendingBackgroundFollowUps() {
    return this.backgroundFollowUps.size !== 0;
  }

  get hasPendingTransientRetries() {
    return this.transientRetries.size !== 0;
  }

  hasActiveRuns(projectId?: string): boolean {
    for (const [id, thread] of Object.entries(this.data.threads)) {
      if (projectId !== undefined && thread.detail.summary.projectId !== projectId) continue;
      if (
        thread.detail.summary.currentTurnId ||
        thread.commandWait ||
        this.backgroundFollowUps.has(id) ||
        this.transientRetries.has(id) ||
        this.backgroundDispatches.has(id)
      ) {
        return true;
      }
    }
    return false;
  }

  canAcceptWork(): boolean {
    return this.accepting && !this.closing;
  }

  async prepareRestart(supportedRunnerProtocols?: number[]) {
    const previousAccepting = this.accepting;
    this.accepting = false;
    await Promise.allSettled([...this.pendingPromptSettlements]);
    await this.writing.catch(() => undefined);
    if (this.usesAccountRuntime && !this.isDrainingPaused) {
      await this.persistDaemonState().catch(() => undefined);
    }
    const liveRuntimes = [...this.clients.values()].filter((entry) => entry.runtime);
    const hasActive = liveRuntimes.length > 0 || this.active.size > 0;
    const activeRunnerSessionIds = this.usesAccountRuntime
      ? [
          ...new Set([
            ...liveRuntimes.map((entry) => entry.runtime!.runtimeId),
            ...this.active.keys(),
          ]),
        ]
      : [...this.active.keys()];
    if (Array.isArray(supportedRunnerProtocols) && hasActive) {
      const supported = new Set(supportedRunnerProtocols);
      const unsupportedSessionIds = this.usesAccountRuntime
        ? liveRuntimes
            .filter((entry) => !supported.has(entry.runtime!.protocolVersion))
            .map((entry) => entry.runtime!.runtimeId)
        : supported.has(ACCOUNT_RUNTIME_PROTOCOL_VERSION)
          ? []
          : [...this.active.keys()];
      if (
        unsupportedSessionIds.length > 0 ||
        (!this.usesAccountRuntime && !supported.has(ACCOUNT_RUNTIME_PROTOCOL_VERSION))
      ) {
        this.accepting = previousAccepting;
        return {
          canRestart: false,
          reason: "protocol_incompatible",
          activeRunnerSessionIds,
          unsupportedSessionIds:
            unsupportedSessionIds.length > 0 ? unsupportedSessionIds : activeRunnerSessionIds,
        };
      }
    }
    return {
      canRestart: true,
      reason: null,
      activeRunnerSessionIds,
      unsupportedSessionIds: [],
    };
  }

  resumeAccepting() {
    const wasDrainingPaused = this.isDrainingPaused;
    this.accepting = true;
    this.hasResumedAccepting = true;
    if (wasDrainingPaused) {
      if (this.usesAccountRuntime) {
        for (const entry of [...this.clients.values()]) {
          if (!entry.runtime) continue;
          const rt = entry.runtime;
          const deferredEvents = rt.deferredEvents.splice(0);
          const deferredPending = rt.deferredPendingRequests.splice(0);
          const deferredSettled = rt.deferredSettledPrompts.splice(0);
          const deferredDisconnected = rt.deferredAcpDisconnected;
          const attachLatestSeq = rt.deferredAttachLatestSeq;
          rt.deferredAcpDisconnected = false;
          this.replayRuntimeEventsAndState(
            entry,
            deferredEvents,
            deferredPending,
            deferredSettled,
            !deferredDisconnected,
            attachLatestSeq,
          );
        }
        if (this.commandWaits.size > 0) this.scheduleCommandWaits();
        void this.persistDaemonState().catch(() => undefined);
      }
      this.startBackgroundPolling();
      this.accountActivityChanged();
    }
    this.scheduleAutoFinish();
  }

  private scheduleAutoFinish(delayMs = 0): void {
    if (
      this.closing ||
      this.isDrainingPaused ||
      !this.accepting ||
      this.autoFinishTimer ||
      this.autoFinishRunning
    ) {
      return;
    }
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
    this.autoFinishTimer.unref?.();
  }

  async finishInactiveSessions(now = Date.now()): Promise<number> {
    if (this.closing || this.isDrainingPaused || !this.accepting) return 0;
    const threadIds = Object.keys(this.data.threads);
    if (threadIds.length === 0) return 0;
    const pendingAttentionThreadIds = new Set<string>();
    for (const request of this.requests.values()) {
      if (request.attention.threadId) pendingAttentionThreadIds.add(request.attention.threadId);
    }
    const summaries = threadIds.map((id) => {
      const thread = this.data.threads[id]!;
      const summary = this.summary(id);
      if (pendingAttentionThreadIds.has(id)) {
        return { ...summary, state: "needsAttention" as const };
      }
      const hasRuntimeActivity =
        Boolean(thread.detail.summary.currentTurnId) ||
        Boolean(thread.commandWait) ||
        this.backgroundFollowUps.has(id) ||
        this.transientRetries.has(id) ||
        this.active.has(id) ||
        this.backgroundDispatches.has(id) ||
        this.settingThreads.has(id) ||
        this.loading.has(id) ||
        this.admissions.has(id) ||
        thread.detail.queuedMessages.length > 0 ||
        Boolean(
          thread.quotaRecovery &&
          ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state),
        );
      if (hasRuntimeActivity) {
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

    const selection = collectAutoFinishThreadIds(summaries, now);
    const orderedIds = [...selection.descendantIds, ...selection.rootIds];
    if (orderedIds.length === 0) return 0;

    const finishedIds: string[] = [];
    for (const id of orderedIds) {
      const thread = this.data.threads[id];
      if (!thread) continue;
      const summary = thread.detail.summary;
      if (!summary.unread && !summary.unseen) continue;
      summary.unread = false;
      summary.unseen = false;
      finishedIds.push(id);
    }
    if (finishedIds.length === 0) return 0;
    await this.saveThreads(finishedIds);
    if (this.closing) return finishedIds.length;
    for (const id of finishedIds) {
      if (this.data.threads[id]) this.changed(id);
    }
    return finishedIds.length;
  }

  get stateStoreStats(): StoreWriteStats | undefined {
    return this.stateStore?.stats;
  }

  private onWorkerCompletion?: WorkerCompletionObserver;
  private workerSummaryProvider?: (
    id: string,
  ) => Pick<ThreadSummary, "workerSession" | "workerCompletionNotification" | "scheduledRun">;
  private workerTurnMemoryProvider?: (id: string, cwd: string) => Promise<string | undefined>;
  private readonly pendingWorkerMemoryHashes = new Map<string, string>();

  setWorkerSummaryProvider(
    provider: (
      id: string,
    ) => Pick<ThreadSummary, "workerSession" | "workerCompletionNotification" | "scheduledRun">,
    onCompletion?: WorkerCompletionObserver,
    turnMemory?: (id: string, cwd: string) => Promise<string | undefined>,
  ): void {
    this.workerSummaryProvider = provider;
    this.onWorkerCompletion = onCompletion;
    this.workerTurnMemoryProvider = turnMemory;
  }

  setBrowserStatusProvider(provider: (threadId: string) => BrowserThreadStatus) {
    this.browserStatusProvider = provider;
  }

  setSessionMessagingMcpProvider(provider: (threadId: string) => Record<string, unknown>) {
    this.sessionMessagingMcpProvider = provider;
  }

  setBrowserMcpProvider(provider: (threadId: string) => Array<Record<string, unknown>>) {
    this.browserMcpProvider = provider;
  }

  async mutateBrowser(id: string, fn: (thread: StoredThread) => void): Promise<void> {
    const thread = this.thread(id);
    fn(thread);
    thread.detail.summary.browserStatus =
      this.browserStatusProvider?.(id) ?? (thread.browserEnabled ? "disconnected" : "disabled");
    await this.saveThread(id);
  }

  resetOwner(id: string): void {
    if (!this.active.has(id)) {
      for (const entry of this.clients.values()) entry.loaded.delete(id);
    }
  }

  async mutateVoice(
    fn: (voice: Record<string, StoredVoice>, uploads: Record<string, string>) => void,
  ): Promise<void> {
    this.data.voice ??= {};
    this.data.voiceUploads ??= {};
    fn(this.data.voice, this.data.voiceUploads);
    await this.saveVoice();
  }

  async patchThread(
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; projectId?: string | null },
  ): Promise<ThreadSummary> {
    const thread = this.thread(id);
    const summary = thread.detail.summary;
    if (patch.title !== undefined) {
      summary.title = text(patch.title, "title", 200);
      thread.customTitle = true;
      this.cancelPendingTitle(id);
    }
    if (typeof patch.pinned === "boolean") summary.pinned = patch.pinned;
    if (typeof patch.archived === "boolean") summary.archived = patch.archived;
    if (patch.archived) {
      this.transcriptWatches.delete(id);
      this.backgroundTurnIds.delete(id);
      this.rootQuotaWaiters.delete(id);
      this.cancelPendingTitle(id);
      const pendingDispatch = this.backgroundDispatches.get(id);
      if (pendingDispatch) pendingDispatch.cancelled = true;
      if (
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      ) {
        thread.quotaRecovery.state = "cancelled";
      }
    }
    const cancelledWait =
      Boolean(patch.archived) &&
      this.discardCommandWait(id, { state: "cancelled", reason: "archived" });
    const cancelledFollowUp =
      Boolean(patch.archived) && this.discardBackgroundFollowUp(id, "interrupted");
    const cancelledRetry = Boolean(patch.archived) && this.discardTransientRetry(id, "interrupted");
    if (cancelledWait || cancelledFollowUp || cancelledRetry) this.accountActivityChanged();
    if (patch.projectId !== undefined) {
      if (patch.projectId !== null) this.project(patch.projectId);
      summary.projectId = patch.projectId;
    }
    summary.updatedAt = Date.now();
    await this.saveThread(id);
    this.changed(id);
    return this.summary(id);
  }

  assertIdle() {
    if (
      this.activeCount ||
      this.requests.size ||
      this.hasPendingCommandWaits ||
      this.hasPendingBackgroundFollowUps ||
      this.hasPendingTransientRetries
    )
      throw new AppError("Сначала дождитесь завершения задач.", 409, "conflict");
  }

  thread(id: string) {
    const result = this.data.threads[id];
    if (!result) throw new AppError("Сессия не найдена.", 404, "not_found");
    return result;
  }

  hasToolImagePath(threadId: string, path: string): boolean {
    const thread = this.data.threads[threadId];
    if (!thread) return false;
    return thread.detail.turns.some((turn) =>
      turn.items.some(
        (item) =>
          item.type === "tool" &&
          item.status === "completed" &&
          Boolean(item.images?.includes(path)),
      ),
    );
  }

  summary(id: string): ThreadSummary {
    const thread = this.thread(id);
    thread.detail.summary.browserStatus =
      this.browserStatusProvider?.(id) ?? (thread.browserEnabled ? "disconnected" : "disabled");
    const summary = thread.detail.summary;
    summary.queuedMessageCount = thread.detail.queuedMessages.filter(
      (message) => message.deliveryMode !== "steer" && !isInternalContinuationMessageId(message.id),
    ).length;
    const worker = this.workerSummaryProvider?.(id);
    // The composer needs a turn reference to offer Stop. Keep the reference in
    // the projection so ACP and journal dispatch still start a separate turn.
    const pendingTurnId =
      thread.commandWait?.turnId ??
      this.backgroundFollowUps.get(id)?.originTurnId ??
      this.transientRetries.get(id)?.originTurnId;
    if (summary.state === "running" && !summary.currentTurnId && pendingTurnId)
      return {
        ...summary,
        currentTurnId: pendingTurnId,
        ...worker,
      };
    return worker?.workerSession || worker?.scheduledRun ? { ...summary, ...worker } : summary;
  }

  project(id: string) {
    const result = this.data.projects.find((project) => project.id === id);
    if (!result) throw new AppError("Проект не найден.", 404, "not_found");
    return result;
  }

  detail(id: string): ThreadDetail {
    const detail = this.thread(id).detail;
    return {
      ...detail,
      turns: detail.turns.map(publicTurn),
      queuedMessages: publicQueue(detail.queuedMessages),
      summary: this.summary(id),
      version: { instanceId: this.instanceId, sequence: this.sequence },
    };
  }

  snapshot(): AppSnapshot {
    const voiceTranscriptions = Object.values(this.data.voice ?? {})
      .filter((record) => !record.cancelled && !record.applied)
      .map((record) => structuredClone(record.job))
      .sort((a, b) => a.createdAt - b.createdAt);
    return {
      provider: "gemini",
      capabilities,
      instanceId: this.instanceId,
      sequence: this.sequence,
      uiLanguage: this.data.language,
      connection: {
        state: this.accepting ? "ready" : "starting",
        message: this.accepting ? null : "GeminiNest перезапускается",
        syncedAt: new Date().toISOString(),
      },
      permissionSettings: this.permissions(),
      projects: this.data.projects,
      threads: Object.keys(this.data.threads).map((id) => this.summary(id)),
      attention: [...this.requests.values()].map((r) => this.publicAttention(r.attention)),
      models: this.data.models,
      taskDefaults: this.data.taskDefaults,
      codexRateLimits: this.rateLimits,
      geminiAccounts: this.accounts.status(),
      forkOperations: [],
      voiceTranscriptions,
    };
  }

  async readRateLimits(): Promise<CodexRateLimitsResponse> {
    if (this.customReadRateLimits) return this.customReadRateLimits();
    const current = this.accounts.currentAccount();
    if (current) {
      await this.accounts.refresh(current.id, { manual: true });
      const updated = this.accounts.currentRateLimits();
      if (updated.refreshError) {
        throw new AppError("unavailable", "Не удалось обновить лимиты Gemini.", 503);
      }
      return updated.limits ?? { primary: null, secondary: null };
    }
    return this.withNativeConnection(({ native, env }) => readGeminiUsage(native, env));
  }

  private setRateLimits(state: CodexRateLimitsState): void {
    this.rateLimits = state;
    this.publish({ type: "codexRateLimits.changed", codexRateLimits: state });
  }

  refreshRateLimits(): Promise<CodexRateLimitsResponse> {
    if (this.rateLimitsRequest) return this.rateLimitsRequest;
    if (this.closing)
      return Promise.reject(new AppError("unavailable", "GeminiNest перезапускается.", 503));
    if (!this.customReadRateLimits) {
      this.rateLimitsRequest = this.readRateLimits().finally(() => {
        this.rateLimitsRequest = undefined;
      });
      return this.rateLimitsRequest;
    }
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

  pollRateLimits(): void {
    if (this.closing || this.accounts.loggingIn) return;
    if (this.customReadRateLimits) {
      void this.refreshRateLimits().catch(() => undefined);
      return;
    }
    const current = this.accounts.currentAccount();
    if (!current || !current.authenticated || !current.proxyConfigured) return;
    void this.accounts.refresh(current.id).catch(() => undefined);
  }

  async readModels(): Promise<ModelOption[]> {
    const preferredDefault = this.data.models.find((item) => item.isDefault)?.id ?? null;
    if (this.customReadModels) return this.customReadModels(preferredDefault);
    return this.withNativeConnection(({ native, env }) =>
      readGeminiModels(native, env, preferredDefault),
    );
  }

  refreshModels(): Promise<ModelOption[]> {
    if (this.modelsRequest) return this.modelsRequest;
    if (this.closing)
      return Promise.reject(new AppError("unavailable", "GeminiNest перезапускается.", 503));
    this.modelsRequest = this.readModels()
      .then(async (models) => {
        if (!models.length || this.closing) return this.data.models;
        if (JSON.stringify(this.data.models) !== JSON.stringify(models)) {
          this.data.models = models;
          await this.saveRootKeys(["models"]);
          this.publish({ type: "models.changed", models });
        }
        return models;
      })
      .finally(() => {
        this.modelsRequest = undefined;
      });
    return this.modelsRequest;
  }

  pollModels(): void {
    if (this.closing) return;
    const current = this.accounts.currentAccount();
    if (!this.customReadModels && (!current || !current.authenticated || !current.proxyConfigured))
      return;
    void this.refreshModels().catch(() => undefined);
  }

  permissions() {
    return {
      preset: this.data.permission,
      version: String(this.data.permissionVersion),
      overridden: false,
      message: null,
    };
  }

  publish(event: ServerEvent) {
    this.emit("frame", {
      type: "event",
      version: { instanceId: this.instanceId, sequence: this.sequence + 1 },
      sequence: ++this.sequence,
      event,
    });
  }

  changed(id: string) {
    const thread = this.thread(id);
    const detail = thread.detail;
    detail.summary.browserStatus =
      this.browserStatusProvider?.(id) ?? (thread.browserEnabled ? "disconnected" : "disabled");
    this.publish({ type: "thread.upserted", thread: this.summary(id) });
    const turn = detail.turns.at(-1);
    if (turn) this.publish({ type: "turn.replaced", threadId: id, turn: publicTurn(turn) });
    this.publish({
      type: "queue.changed",
      threadId: id,
      messages: publicQueue(detail.queuedMessages),
    });
  }

  private clearSchedule(id: string) {
    const timer = this.timers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(id);
  }

  private schedule(id: string) {
    if (this.timers.has(id)) return;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.changed(id);
        void this.saveThread(id)
          .then(() => {
            if (this.usesAccountRuntime && !this.isDrainingPaused) {
              void this.persistDaemonState().catch(() => undefined);
            }
          })
          .catch(() => this.emit("storageError"));
      }, 100),
    );
  }

  private failDeliveryStorage(error: unknown) {
    if (this.storageFailure) return;
    this.storageFailure = new Error("GeminiNest delivery storage requires recovery", {
      cause: error,
    });
    this.accepting = false;
    this.emit("deliveryStorageFailed", this.storageFailure);
  }

  private commit(action: () => Promise<void>, isJournalOperation = false): Promise<void> {
    const result = this.writing
      .catch(() => undefined)
      .then(async () => {
        if (this.storageFailure) throw this.storageFailure;
        try {
          await action();
        } catch (error) {
          if (isJournalOperation || this.deliveryWriter) this.failDeliveryStorage(error);
          throw error;
        }
      });
    this.writing = result;
    return result;
  }

  private publishStorage(action: () => Promise<void>) {
    const result = this.publishing.then(() => {
      if (this.storageFailure) throw this.storageFailure;
      return action();
    });
    this.publishing = result.catch(() => undefined);
    return result;
  }

  private checkpointState() {
    this.data.uiLanguage = this.data.language;
    let snapshot = this.data;
    if (this.journalPrompts.size) {
      // Live clients see the usual removal after ACP handoff. Until ACP
      // resolves, snapshots retain the intent so recovery can show ambiguity.
      snapshot = { ...this.data, threads: { ...this.data.threads } };
      for (const [id, pending] of this.journalPrompts) {
        const thread = this.data.threads[id]!;
        const detail = thread.detail;
        const queuedMessages = [...detail.queuedMessages];
        for (const message of pending)
          if (!queuedMessages.includes(message)) queuedMessages.push(message);
        snapshot.threads[id] = {
          ...thread,
          detail: {
            ...detail,
            summary: {
              ...detail.summary,
              queuedMessageCount: queuedMessages.filter(
                (message) => message.deliveryMode !== "steer",
              ).length,
            },
            queuedMessages,
          },
        };
      }
    }
    return snapshot;
  }

  private capturedCheckpoint() {
    return this.stagingCheckpoint?.captured ? this.stagingCheckpoint.done : undefined;
  }

  private async writeCheckpoint(journal = Boolean(this.deliveryWriter)) {
    const staged = this.capturedCheckpoint();
    if (staged) await staged;
    this.deliveryBindings.clear();
    this.checkpointThreads.clear();
    const path = join(this.config.stateDir, "state.json");
    const snapshot = this.checkpointState();
    if (this.writeState) return this.writeState(path, JSON.stringify(snapshot));
    // Recovery saves before journal activation. Keep the turn cache scoped to journal mode.
    const writer = journal ? this.deliverySnapshot : new DeliverySnapshot();
    await writer.write(path, snapshot);
  }

  private useSqliteStore(): boolean {
    return Boolean(this.stateStore && !this.deliveryWriter && !this.writeState);
  }

  saveThread(id: string, options?: SaveThreadOptions): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveThread(this.data, id, options);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    if (this.deliveryWriter) this.checkpointThreads.set(id, Symbol());
    if (
      !this.deliveryWriter ||
      this.writeState ||
      this.stagingCheckpoint ||
      this.pendingWrite ||
      this.deliveryWriter.needsRetirement
    )
      return this.save();

    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const staged = { captured: false, done: promise };
    this.stagingCheckpoint = staged;
    const finish = () => {
      this.stagingCheckpoint = undefined;
    };
    const fail = (error: unknown) => {
      this.failDeliveryStorage(error);
      finish();
      reject(error);
    };
    void this.commit(async () => {
      const covered = new Map(this.checkpointThreads);
      staged.captured = true;
      // Bytes are captured within the state order. Preparing the temporary file
      // cannot publish a watermark, so replay-safe appends may proceed meanwhile.
      void this.deliverySnapshot
        .stage(join(this.config.stateDir, "state.json"), this.checkpointState())
        .then((publish) => this.publishStorage(() => publish()))
        .then(() => {
          for (const [threadId, version] of covered)
            if (this.checkpointThreads.get(threadId) === version)
              this.checkpointThreads.delete(threadId);
          finish();
          resolve();
        }, fail);
    }, true).catch(fail);
    return promise;
  }

  saveThreads(ids: Iterable<string>, rootKeys?: readonly string[]): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      const targetIds = [...ids];
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveThreads(this.data, targetIds, rootKeys);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    return this.save();
  }

  saveRootKeys(keys: readonly string[]): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      const targetKeys = [...keys];
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveRootKeys(this.data, targetKeys);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    return this.save();
  }

  saveProjectDraft(projectId: string): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveProjectDraft(this.data, projectId);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    return this.save();
  }

  saveUserInputDraft(attentionId: string): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveUserInputDraft(this.data, attentionId);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    return this.save();
  }

  async updateUserInputDraft(
    attentionId: string,
    body: UpdateUserInputDraftRequest,
  ): Promise<UserInputDraft> {
    const request = this.requests.get(attentionId);
    if (!request || request.attention.kind !== "userInput") {
      throw new AppError("conflict", "Запрос уже закрыт.", 409);
    }
    const rawAnswers = body.answers ?? {};
    if (
      !rawAnswers ||
      typeof rawAnswers !== "object" ||
      Array.isArray(rawAnswers) ||
      !Object.values(rawAnswers).every(
        (answer) => Array.isArray(answer) && answer.every((item) => typeof item === "string"),
      )
    ) {
      throw new AppError("validation_failed", "Некорректные ответы черновика.", 400);
    }
    let normalizedOtherAnswers: Record<string, string> | undefined;
    if (body.otherAnswers !== undefined) {
      if (
        !body.otherAnswers ||
        typeof body.otherAnswers !== "object" ||
        Array.isArray(body.otherAnswers) ||
        !Object.values(body.otherAnswers).every((value) => typeof value === "string")
      ) {
        throw new AppError("validation_failed", "Некорректные свои ответы черновика.", 400);
      }
      const entries = Object.entries(body.otherAnswers).filter(
        ([, value]) => value.trim().length > 0,
      );
      if (entries.length > 0) {
        normalizedOtherAnswers = Object.fromEntries(entries);
      }
    }
    if (
      body.appliedRecordingIds !== undefined &&
      (!Array.isArray(body.appliedRecordingIds) ||
        !body.appliedRecordingIds.every((item) => typeof item === "string"))
    ) {
      throw new AppError("validation_failed", "Некорректный список записей черновика.", 400);
    }
    const previous = this.data.userInputDrafts?.[attentionId];
    const saved: UserInputDraft = {
      answers: structuredClone(rawAnswers),
      ...(normalizedOtherAnswers ? { otherAnswers: normalizedOtherAnswers } : {}),
      currentQuestionId: typeof body.currentQuestionId === "string" ? body.currentQuestionId : null,
      ...(body.appliedRecordingIds ? { appliedRecordingIds: [...body.appliedRecordingIds] } : {}),
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    (this.data.userInputDrafts ??= {})[attentionId] = saved;
    await this.saveUserInputDraft(attentionId);
    if (this.requests.get(attentionId) === request) {
      this.publish({
        type: "attention.upserted",
        attention: this.publicAttention(request.attention),
      });
    }
    return saved;
  }

  private publicAttention(attention: AttentionRequest): AttentionRequest {
    if (attention.kind !== "userInput") return attention;
    return {
      ...attention,
      draft: this.data.userInputDrafts?.[attention.id] ?? null,
    };
  }

  private isAcpElicitation(request: {
    attention: AttentionRequest;
    acpKind?: "permission" | "elicitation";
    geminiQuestions?: GeminiQuestionSchema;
  }): boolean {
    return (
      request.acpKind === "elicitation" ||
      Boolean(request.geminiQuestions) ||
      request.attention.kind === "elicitation" ||
      request.attention.kind === "userInput"
    );
  }

  private clearUserInputDraft(attentionId: string) {
    if (!this.data.userInputDrafts || !Object.hasOwn(this.data.userInputDrafts, attentionId))
      return;
    delete this.data.userInputDrafts[attentionId];
    void this.saveUserInputDraft(attentionId).catch(() => this.emit("storageError"));
  }

  saveVoice(): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.useSqliteStore()) {
      return this.commit(async () => {
        if (this.useSqliteStore()) {
          this.stateStore!.saveVoice(this.data);
        } else {
          await this.writeCheckpoint();
        }
      });
    }
    return this.save();
  }

  save(): Promise<void> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.pendingWrite) return this.pendingWrite;
    this.pendingWrite = this.commit(async () => {
      this.pendingWrite = undefined;
      if (this.useSqliteStore()) {
        this.stateStore!.saveAll(this.data);
        return;
      }
      await this.writeCheckpoint();
      if (this.deliveryWriter?.needsRetirement) await this.deliveryWriter.retire();
    });
    return this.pendingWrite;
  }

  async enableDeliveryJournal() {
    if (this.activatingDelivery || this.deliveryWriter || this.closing) return;
    this.activatingDelivery = true;
    const writer = new DeliveryWriter(this.config.stateDir);
    await this.commit(async () => {
      if (this.closing) return;
      if (this.stateStore) {
        this.stateStore.close();
        this.stateStore = undefined;
      }
      await this.startJournal(writer);
      this.deliveryWriter = writer;
    }, true);
  }

  private startJournal(writer: DeliveryWriter) {
    return writer.start((watermark) => {
      this.data.deliveryJournal = watermark;
      return this.writeCheckpoint(true);
    });
  }

  private commitDelivery(
    id: string,
    change: () => { entry: DeliveryEntry; checkpoint?: boolean } | undefined,
  ) {
    return this.commit(async () => {
      const writer = this.deliveryWriter!;
      const staged = this.capturedCheckpoint();
      if (staged && this.checkpointThreads.has(id)) await staged;
      if (!writer.started) await this.startJournal(writer);
      const delivery = change();
      if (!delivery) return;
      const watermark = this.data.deliveryJournal!;
      const bytes =
        !delivery.checkpoint && !this.checkpointThreads.has(id)
          ? writer.encode(delivery.entry, watermark)
          : undefined;
      if (bytes) {
        await this.publishStorage(() => writer.append(bytes));
        this.data.deliveryJournal = { ...watermark, seq: watermark.seq + 1 };
      } else {
        // The change is represented only by this full snapshot.
        await this.writeCheckpoint();
        if (writer.needsRetirement) await writer.retire();
      }
    }, true);
  }

  async addProject(path: string, displayName?: string) {
    const cwd = await realpath(path);
    if (!(await stat(cwd)).isDirectory()) throw new AppError("Выберите каталог проекта.");
    const existing = this.data.projects.find((p) => p.path === cwd);
    if (existing) return existing;
    const time = new Date().toISOString();
    const project = {
      id: randomUUID(),
      path: cwd,
      displayName: displayName?.trim() || basename(cwd),
      createdAt: time,
      updatedAt: time,
    };
    this.data.projects.push(project);
    await this.saveRootKeys(["projects"]);
    this.publish({ type: "project.upserted", project });
    return project;
  }

  createThread(
    projectId: string,
    clientId: string,
    draft?: ThreadDraft,
    options?: ThreadCreationOptions,
    beforePublish?: (threadId: string) => void,
  ) {
    const key = `${projectId}:${clientId}`;
    const pending = this.creations.get(key);
    if (pending) return pending;
    const task = this.createThreadOnce(projectId, clientId, draft, options, beforePublish).finally(
      () => this.creations.delete(key),
    );
    this.creations.set(key, task);
    return task;
  }

  private async createThreadOnce(
    projectId: string,
    clientId: string,
    draft?: ThreadDraft,
    options?: ThreadCreationOptions,
    beforePublish?: (threadId: string) => void,
  ) {
    const key = `${projectId}:${clientId}`;
    const existing = this.data.creations[key];
    if (existing) {
      beforePublish?.(existing);
      return {
        thread: this.summary(existing),
        draft: this.thread(existing).detail.draft ?? null,
      };
    }
    const project = projectId ? this.project(projectId) : null;
    if (!project && (!options?.cwd || draft?.files?.length))
      throw new AppError("Project not found");
    const id = randomUUID();
    if (draft?.files?.length) {
      const files = await this.attachments.validate(projectId, draft.files);
      try {
        const copied = [];
        for (const file of files)
          copied.push(
            await this.attachments.save(
              id,
              file.name,
              file.mediaType,
              createReadStream(file.path),
              file.size,
            ),
          );
        draft = { ...draft, files: copied };
      } catch (error) {
        await this.attachments.removeThread(id);
        throw error;
      }
    }
    const now = Date.now();
    const customTitle = Boolean(options?.title?.trim());
    const overrideModel = options?.model
      ? this.data.models.find((item) => item.id === options.model)
      : undefined;
    const initialSettings: SessionSettings = {
      collaborationMode: "default",
      ...this.data.taskDefaults,
      ...(options?.model ? { model: options.model } : {}),
    };
    if (
      options?.model &&
      options.model !== this.data.taskDefaults.model &&
      overrideModel &&
      overrideModel.reasoningEfforts.length === 0
    ) {
      delete initialSettings.reasoningEffort;
    }
    if (options?.settings) {
      const { model, reasoningEffort } = options.settings;
      if (model && model !== initialSettings.model) {
        initialSettings.model = model;
        delete initialSettings.reasoningEffort;
      }
      if (reasoningEffort) initialSettings.reasoningEffort = reasoningEffort;
    }
    const summary: ThreadSummary = {
      id,
      projectId: project?.id ?? null,
      title: options?.title?.trim().slice(0, 200) || "Новая сессия",
      preview: "",
      cwd: options?.cwd || project!.path,
      state: "idle",
      unread: false,
      unseen: false,
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      currentTurnId: null,
      queuedMessageCount: 0,
      browserStatus: "disabled",
      settings: initialSettings,
      relation: { kind: "session", sessionId: id },
      canAcceptDirectInput: true,
    };
    beforePublish?.(id);
    this.data.threads[id] = {
      detail: {
        summary,
        turns: [],
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: draft ?? null,
      },
      receipts: {},
      ...(customTitle ? { customTitle: true } : {}),
      ...(options?.workerContext ? { initialWorkerContext: options.workerContext } : {}),
    };
    this.data.creations[key] = id;
    await this.saveThread(id, { creationKey: key });
    this.changed(id);
    return { thread: summary, draft: draft ?? null };
  }

  private clearRootIdleTimer(accountId?: string): void {
    if (accountId !== undefined) {
      const timer = this.rootIdleTimers.get(accountId);
      if (timer) {
        clearTimeout(timer);
        this.rootIdleTimers.delete(accountId);
      }
      return;
    }
    for (const timer of this.rootIdleTimers.values()) clearTimeout(timer);
    this.rootIdleTimers.clear();
  }

  private scheduleRootIdleRelease(accountId: string): void {
    if (
      this.closing ||
      this.isDrainingPaused ||
      !this.clients.has(accountId) ||
      this.isAccountBusy(accountId)
    ) {
      this.clearRootIdleTimer(accountId);
      return;
    }
    this.clearRootIdleTimer(accountId);
    const timer = setTimeout(() => {
      this.rootIdleTimers.delete(accountId);
      if (this.closing || this.isAccountBusy(accountId)) return;
      void this.releaseIdleRootClients({ immediate: true, accountId });
    }, this.rootIdleReleaseMs);
    timer.unref?.();
    this.rootIdleTimers.set(accountId, timer);
  }

  private async resetAccountClient(accountId: string) {
    this.clearRootIdleTimer(accountId);
    const entry = this.clients.get(accountId);
    if (!entry) return;
    this.clients.delete(accountId);
    for (const [id, followUp] of [...this.backgroundFollowUps]) {
      if (followUp.accountId === accountId) {
        this.discardBackgroundFollowUp(id, "interrupted");
        this.changed(id);
        void this.saveThread(id).catch(() => this.emit("storageError"));
      }
    }
    for (const [id, retry] of [...this.transientRetries]) {
      if (retry.accountId === accountId) {
        this.discardTransientRetry(id, "interrupted");
        this.changed(id);
        void this.saveThread(id).catch(() => this.emit("storageError"));
      }
    }
    for (const threadId of entry.loaded) this.transcriptWatches.delete(threadId);
    entry.loaded.clear();
    if (entry.runtime) {
      for (const [promptId, prompt] of [...this.activePrompts]) {
        if (prompt.runtimeId === entry.runtime.runtimeId) {
          this.activePrompts.delete(promptId);
          this.activePromptTimings.delete(promptId);
          this.activePromptMessages.delete(promptId);
        }
      }
      await entry.runtime.client.shutdown().catch(() => undefined);
      await this.persistDaemonState().catch(() => undefined);
    } else {
      entry.client.close();
      await entry.connection.close().catch(() => undefined);
    }
  }

  async releaseIdleRootClients(
    options: {
      immediate?: boolean;
      accountId?: string;
      excludeAccountId?: string;
      forOrdinaryCli?: boolean;
    } = {},
  ): Promise<void> {
    if (!this.config.rootWorkingAcp || this.isDrainingPaused) return;
    const { immediate = false, accountId, excludeAccountId, forOrdinaryCli = false } = options;
    const candidates = accountId
      ? this.clients.has(accountId)
        ? [accountId]
        : []
      : [...this.clients.keys()].filter((id) => id !== excludeAccountId);
    const currentAccountId = this.accounts.currentAccount()?.id;
    const resets: Promise<void>[] = [];
    for (const id of candidates) {
      if (this.isAccountBusy(id)) {
        this.clearRootIdleTimer(id);
        continue;
      }
      const isNonSelected = Boolean(currentAccountId && id !== currentAccountId);
      if (immediate || this.rootIdleReleaseMs <= 0 || isNonSelected) {
        this.clearRootIdleTimer(id);
        resets.push(this.resetAccountClient(id).catch(() => undefined));
      } else {
        this.scheduleRootIdleRelease(id);
      }
    }
    if (resets.length) await Promise.all(resets);
    if (this.closing || forOrdinaryCli) return;
    for (const threadId of [...this.rootQuotaWaiters]) {
      const recovery = this.data.threads[threadId]?.quotaRecovery;
      if (!recovery || !this.isAccountBusy(recovery.failedAccountId)) {
        this.rootQuotaWaiters.delete(threadId);
        if (recovery) this.recoverQuota(threadId);
      }
    }
    this.accounts.accountActivityChanged();
    if (this.pendingTitles.size) {
      void this.flushPendingTitles();
    }
  }

  private titleTargetAccountId(accountId?: string): string | undefined {
    return this.accounts.currentAccount()?.id ?? accountId;
  }

  private emitTitleDiagnostic(event: TitleDiagnosticEvent): void {
    this.emit("titleDiagnostic", event);
  }

  private isRootTitleBlocked(accountId?: string): boolean {
    if (!this.config.rootWorkingAcp) return false;
    if (this.loading.size || this.clientStarts.size || this.changingConnection) return true;
    const targetId = this.titleTargetAccountId(accountId);
    if (!targetId) return false;
    return (
      this.changingAccounts.has(targetId) ||
      this.clients.has(targetId) ||
      this.isAccountBusy(targetId)
    );
  }

  private cancelPendingTitle(id: string): void {
    const pending = this.pendingTitles.get(id);
    if (pending?.retryTimer) {
      clearTimeout(pending.retryTimer);
      pending.retryTimer = undefined;
    }
    this.pendingTitles.delete(id);
    const activeRo = this.activeReadOnlyTitles.get(id);
    if (activeRo) {
      activeRo.controller.abort();
    }
    if (this.activeTitleGeneration?.threadId === id) {
      this.activeTitleGeneration.controller.abort();
    }
  }

  private clearPendingTitleTimer(id: string): void {
    const pending = this.pendingTitles.get(id);
    if (pending?.retryTimer) {
      clearTimeout(pending.retryTimer);
      pending.retryTimer = undefined;
    }
  }

  private async preemptActiveTitleGeneration(
    accountId?: string,
    options: { includeReadOnly?: boolean } = {},
  ): Promise<void> {
    const tasks: Promise<void>[] = [];
    const active = this.activeTitleGeneration;
    if (active && (!accountId || !active.accountId || active.accountId === accountId)) {
      active.preempted = true;
      active.controller.abort();
      tasks.push(active.done.catch(() => undefined));
    }
    if (options.includeReadOnly) {
      for (const ro of this.activeReadOnlyTitles.values()) {
        if (!accountId || !ro.accountId || ro.accountId === accountId) {
          ro.preempted = true;
          ro.controller.abort();
          tasks.push(ro.done.catch(() => undefined));
        }
      }
    }
    if (tasks.length) {
      await Promise.all(tasks);
    }
    if (options.includeReadOnly) {
      await this.titleHelperPool.invalidate(accountId);
    }
  }

  private async applyGeneratedTitle(id: string, generated: string | null): Promise<void> {
    const current = this.data.threads[id];
    if (
      !generated ||
      !current ||
      current.customTitle ||
      current.generatedTitle ||
      current.detail.summary.archived
    ) {
      return;
    }
    current.detail.summary.title = generated;
    current.generatedTitle = true;
    await this.saveThread(id);
    this.changed(id);
  }

  private scheduleTitleGeneration(
    id: string,
    titleText: string,
    model: string | undefined,
    accountId: string | undefined,
  ) {
    if (!this.hasTitleGenerator()) return;
    this.clearPendingTitleTimer(id);
    this.pendingTitles.set(id, {
      titleText,
      model,
      accountId,
      readOnlyAttempts: 0,
      ordinaryAttempts: 0,
      awaitingOrdinaryFallback: !this.canRunReadOnlyTitle(),
    });
    void this.flushPendingTitles();
  }

  private scheduleTitleRetry(
    id: string,
    pending: {
      retryTimer?: NodeJS.Timeout;
    },
    delayMs: number,
  ): void {
    if (pending.retryTimer) clearTimeout(pending.retryTimer);
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = undefined;
      if (this.closing || !this.pendingTitles.has(id)) return;
      void this.flushPendingTitles();
    }, delayMs);
    pending.retryTimer.unref?.();
  }

  private startReadOnlyTitleTask(
    id: string,
    pending: {
      titleText: string;
      model?: string;
      accountId?: string;
      readOnlyAttempts: number;
      ordinaryAttempts: number;
      awaitingOrdinaryFallback: boolean;
      retryTimer?: NodeJS.Timeout;
    },
    targetId: string | undefined,
  ): void {
    const controller = new AbortController();
    const active = {
      threadId: id,
      accountId: targetId,
      controller,
      preempted: false,
      done: Promise.resolve(),
    };
    active.done = (async () => {
      const startedAt = performance.now();
      const attempt = pending.readOnlyAttempts + 1;
      const model = pending.model ?? this.chooseTitleModel();
      let resolvedModel: string | null = model ?? null;
      let resolvedEffort: string | null = null;
      let warmReused = false;
      try {
        let title: string;
        if (this.generateTitleReadOnly) {
          const raw = await this.generateTitleReadOnly(
            pending.titleText,
            model,
            controller.signal,
            targetId,
          );
          if (!raw) {
            throw new TitleHelperError("generator", "empty_output", true, false);
          }
          title = extractTitleFromOutput(raw);
        } else {
          const result = await this.titleHelperPool.runPrompt(targetId, {
            prompt: sessionTitlePrompt(pending.titleText),
            ...(model ? { model } : {}),
            timeoutMs: TITLE_PROMPT_TIMEOUT_MS,
            signal: controller.signal,
          });
          resolvedModel = result.model ?? resolvedModel;
          resolvedEffort = result.effort;
          warmReused = result.warmReused;
          title = extractTitleFromOutput(result.output);
        }

        if (this.closing || !this.pendingTitles.has(id)) return;
        this.clearPendingTitleTimer(id);
        this.pendingTitles.delete(id);
        this.emitTitleDiagnostic({
          event: "title_generation",
          outcome: "succeeded",
          mode: "readonly",
          threadId: id,
          accountId: targetId ?? null,
          stage: "prompt",
          reason: "ok",
          attempt,
          durationMs: Math.round(performance.now() - startedAt),
          model: resolvedModel,
          effort: resolvedEffort,
          warmReused,
        });
        await this.applyGeneratedTitle(id, title).catch(() => undefined);
      } catch (error) {
        if (
          this.closing ||
          !this.pendingTitles.has(id) ||
          active.preempted ||
          controller.signal.aborted
        ) {
          return;
        }
        const classified = classifyHelperError("generator", error, controller.signal);
        if (classified.invalidateHelper) {
          this.titleHelperPool.retire(targetId);
        }
        const durationMs = Math.round(performance.now() - startedAt);
        const isSnapshotOrAuth =
          classified.reason === "missing_snapshot" ||
          classified.reason === "expired_snapshot" ||
          classified.reason === "auth_error";

        // When no root client is blocking the account and the read-only snapshot is missing or
        // expired, fall back straight to the ordinary unprivileged connection which can refresh OAuth.
        if (isSnapshotOrAuth && this.generateTitle && !this.isRootTitleBlocked(targetId)) {
          pending.readOnlyAttempts++;
          pending.awaitingOrdinaryFallback = true;
          this.emitTitleDiagnostic({
            event: "title_generation",
            outcome: "deferred_fallback",
            mode: "readonly",
            threadId: id,
            accountId: targetId ?? null,
            stage: classified.stage,
            reason: classified.reason,
            attempt,
            durationMs,
            model: resolvedModel,
            effort: resolvedEffort,
            warmReused,
          });
          return;
        }

        const retryDelayMs = classified.retryable
          ? this.titleRetryDelaysMs[pending.readOnlyAttempts]
          : undefined;
        pending.readOnlyAttempts++;

        if (retryDelayMs !== undefined) {
          this.scheduleTitleRetry(id, pending, retryDelayMs);
          this.emitTitleDiagnostic({
            event: "title_generation",
            outcome: "retry_scheduled",
            mode: "readonly",
            threadId: id,
            accountId: targetId ?? null,
            stage: classified.stage,
            reason: classified.reason,
            attempt,
            durationMs,
            model: resolvedModel,
            effort: resolvedEffort,
            warmReused,
            retryDelayMs,
          });
          return;
        }

        const canFallbackToOrdinary =
          Boolean(this.generateTitle) &&
          classified.reason !== "quota_error" &&
          classified.reason !== "closed" &&
          classified.reason !== "no_account" &&
          classified.reason !== "unauthenticated" &&
          classified.reason !== "proxy_unconfigured";

        if (canFallbackToOrdinary) {
          pending.awaitingOrdinaryFallback = true;
          this.emitTitleDiagnostic({
            event: "title_generation",
            outcome: "deferred_fallback",
            mode: "readonly",
            threadId: id,
            accountId: targetId ?? null,
            stage: classified.stage,
            reason: classified.reason,
            attempt,
            durationMs,
            model: resolvedModel,
            effort: resolvedEffort,
            warmReused,
          });
          return;
        }

        this.clearPendingTitleTimer(id);
        this.pendingTitles.delete(id);
        this.emitTitleDiagnostic({
          event: "title_generation",
          outcome: "failed",
          mode: "readonly",
          threadId: id,
          accountId: targetId ?? null,
          stage: classified.stage,
          reason: classified.reason,
          attempt,
          durationMs,
          model: resolvedModel,
          effort: resolvedEffort,
          warmReused,
        });
      } finally {
        if (this.activeReadOnlyTitles.get(id) === active) {
          this.activeReadOnlyTitles.delete(id);
        }
        if (!this.closing && this.pendingTitles.size) {
          void this.flushPendingTitles();
        }
      }
    })();
    this.activeReadOnlyTitles.set(id, active);
  }

  private async runOrdinaryTitleAttempt(
    id: string,
    pending: {
      titleText: string;
      model?: string;
      accountId?: string;
      readOnlyAttempts: number;
      ordinaryAttempts: number;
      awaitingOrdinaryFallback: boolean;
      retryTimer?: NodeJS.Timeout;
    },
    targetId: string | undefined,
  ): Promise<boolean> {
    if (!this.generateTitle) return false;
    const controller = new AbortController();
    const startedAt = performance.now();
    const attempt = pending.ordinaryAttempts + 1;
    const model = pending.model ?? this.chooseTitleModel();
    let resolvedModel: string | null = model ?? null;
    let resolvedEffort: string | null = null;
    let generated: string | null = null;
    let caughtError: unknown = null;
    const run = (async () => {
      try {
        if (this.useBuiltInTitleRunner) {
          const result = await this.withNativeConnection(
            ({ native, env }) =>
              runOneShotAcpPromptDetailed(native, env, {
                prompt: sessionTitlePrompt(pending.titleText),
                ...(model ? { model } : {}),
                timeoutMs: TITLE_PROMPT_TIMEOUT_MS,
                signal: controller.signal,
              }),
            targetId,
          );
          resolvedModel = result.model ?? resolvedModel;
          resolvedEffort = result.effort;
          generated = extractTitleFromOutput(result.output);
        } else if (this.hasCustomGenerateTitle && !this.config.rootWorkingAcp) {
          generated = await this.generateTitle!(pending.titleText, model);
        } else {
          generated = await this.generateTitle!(pending.titleText, model, controller.signal);
        }
      } catch (error) {
        caughtError = error;
        generated = null;
      }
    })();
    const active = {
      threadId: id,
      accountId: targetId,
      controller,
      preempted: false,
      done: run,
    };
    this.activeTitleGeneration = active;
    try {
      await run;
    } finally {
      if (this.activeTitleGeneration === active) this.activeTitleGeneration = undefined;
    }
    if (this.closing || !this.pendingTitles.has(id)) return false;
    if (active.preempted || controller.signal.aborted) {
      return false;
    }
    if (!generated && this.isRootTitleBlocked(targetId)) {
      return false;
    }
    const durationMs = Math.round(performance.now() - startedAt);
    if (generated) {
      this.clearPendingTitleTimer(id);
      this.pendingTitles.delete(id);
      this.emitTitleDiagnostic({
        event: "title_generation",
        outcome: "succeeded",
        mode: "ordinary",
        threadId: id,
        accountId: targetId ?? null,
        stage: "prompt",
        reason: "ok",
        attempt,
        durationMs,
        model: resolvedModel,
        effort: resolvedEffort,
        warmReused: false,
      });
      await this.applyGeneratedTitle(id, generated).catch(() => undefined);
      return true;
    }

    const classified =
      caughtError !== null
        ? classifyHelperError("generator", caughtError, controller.signal)
        : new TitleHelperError("parse", "empty_output", true, false);
    const ordinaryDelays =
      this.customTitleRetryDelaysProvided || this.hasCustomGenerateTitle
        ? this.titleRetryDelaysMs
        : DEFAULT_ORDINARY_TITLE_RETRY_DELAYS_MS;
    const retryDelayMs = classified.retryable
      ? ordinaryDelays[pending.ordinaryAttempts]
      : undefined;
    pending.ordinaryAttempts++;

    if (retryDelayMs !== undefined) {
      this.scheduleTitleRetry(id, pending, retryDelayMs);
      this.emitTitleDiagnostic({
        event: "title_generation",
        outcome: "retry_scheduled",
        mode: "ordinary",
        threadId: id,
        accountId: targetId ?? null,
        stage: classified.stage,
        reason: classified.reason,
        attempt,
        durationMs,
        model: resolvedModel,
        effort: resolvedEffort,
        warmReused: false,
        retryDelayMs,
      });
      return true;
    }

    this.clearPendingTitleTimer(id);
    this.pendingTitles.delete(id);
    this.emitTitleDiagnostic({
      event: "title_generation",
      outcome: "failed",
      mode: "ordinary",
      threadId: id,
      accountId: targetId ?? null,
      stage: classified.stage,
      reason: classified.reason,
      attempt,
      durationMs,
      model: resolvedModel,
      effort: resolvedEffort,
      warmReused: false,
    });
    return true;
  }

  private async flushPendingTitles(): Promise<void> {
    if (
      !this.hasTitleGenerator() ||
      this.closing ||
      this.isDrainingPaused ||
      !this.pendingTitles.size
    )
      return;
    if (this.flushingTitles) {
      this.flushTitlesAgain = true;
      return;
    }
    this.flushingTitles = true;
    let ranOrdinary = false;
    try {
      do {
        this.flushTitlesAgain = false;
        for (const [id, pending] of [...this.pendingTitles]) {
          if (this.closing || this.isDrainingPaused) return;
          const current = this.data.threads[id];
          if (
            !current ||
            current.customTitle ||
            current.generatedTitle ||
            current.detail.summary.archived
          ) {
            this.cancelPendingTitle(id);
            continue;
          }
          if (pending.retryTimer) continue;
          if (this.activeReadOnlyTitles.has(id) || this.activeTitleGeneration?.threadId === id) {
            continue;
          }
          const targetId = this.titleTargetAccountId(pending.accountId);
          if (this.changingConnection || (targetId && this.changingAccounts.has(targetId))) {
            continue;
          }

          if (this.canRunReadOnlyTitle() && !pending.awaitingOrdinaryFallback) {
            if (this.activeReadOnlyTitles.size < MAX_CONCURRENT_READONLY_TITLES) {
              this.startReadOnlyTitleTask(id, pending, targetId);
            }
            continue;
          }

          if (!this.generateTitle) continue;
          if (this.isRootTitleBlocked(targetId)) continue;
          if (this.activeTitleGeneration) continue;

          const ran = await this.runOrdinaryTitleAttempt(id, pending, targetId);
          ranOrdinary = ranOrdinary || ran;
          if (this.closing) return;
          if (!ran && this.isRootTitleBlocked(targetId)) {
            break;
          }
        }
      } while (
        this.flushTitlesAgain &&
        !this.closing &&
        !this.isDrainingPaused &&
        this.pendingTitles.size
      );
    } finally {
      this.flushingTitles = false;
      if (ranOrdinary && !this.closing) this.accounts.accountActivityChanged();
    }
  }

  async resetConnection() {
    this.assertIdle();
    const ids = [...this.clients.keys()];
    await Promise.all(ids.map((id) => this.resetAccountClient(id)));
  }

  async reconfigure<T>(action: () => Promise<T>): Promise<T> {
    if (this.changingConnection)
      throw new AppError("Настройки подключения уже изменяются.", 409, "conflict");
    this.assertIdle();
    this.changingConnection = true;
    let changed = false;
    try {
      await this.preemptActiveTitleGeneration(undefined, { includeReadOnly: true });
      await this.resetConnection();
      await this.accounts.disconnectAll();
      await Promise.all([
        this.modelsRequest?.catch(() => undefined),
        this.rateLimitsRequest?.catch(() => undefined),
      ]);
      const result = await action();
      changed = true;
      return result;
    } finally {
      this.changingConnection = false;
      if (changed) this.pollAccount();
      if (this.pendingTitles.size) void this.flushPendingTitles();
    }
  }

  async updateAccountProxy(
    accountId: string,
    proxy: ClaudeProxyInput,
  ): Promise<GeminiAccountsStatus> {
    if (this.changingAccounts.has(accountId)) {
      throw new AppError("Настройки подключения аккаунта уже изменяются.", 409, "conflict");
    }
    if (this.isAccountBusy(accountId)) {
      throw new AppError(
        "Дождитесь завершения задач этого аккаунта перед изменением прокси.",
        409,
        "conflict",
      );
    }
    this.changingAccounts.add(accountId);
    try {
      await this.preemptActiveTitleGeneration(accountId, { includeReadOnly: true });
      await this.resetAccountClient(accountId);
      return await this.accounts.updateProxy(accountId, proxy);
    } finally {
      this.changingAccounts.delete(accountId);
      if (this.pendingTitles.size) void this.flushPendingTitles();
    }
  }

  private async replaceWorkingCredential<T>(accountId: string, commit: () => Promise<T>) {
    if (this.isAccountBusy(accountId) || this.clientStarts.has(accountId)) {
      throw new GeminiAccountError(
        "conflict",
        "Дождитесь завершения задач аккаунта перед повторным входом.",
        409,
      );
    }
    this.changingAccounts.add(accountId);
    try {
      await this.preemptActiveTitleGeneration(accountId, { includeReadOnly: true });
      await this.resetAccountClient(accountId);
      return await commit();
    } finally {
      this.changingAccounts.delete(accountId);
      if (this.pendingTitles.size) void this.flushPendingTitles();
    }
  }

  async removeAccount(accountId: string): Promise<GeminiAccountsStatus> {
    await this.preemptActiveTitleGeneration(accountId, { includeReadOnly: true });
    const status = await this.accounts.remove(accountId);
    if (!this.isAccountBusy(accountId)) {
      await this.resetAccountClient(accountId);
    }
    return status;
  }

  private persistDaemonState(): Promise<void> {
    if (!this.usesAccountRuntime || this.isDrainingPaused) return Promise.resolve();
    const snapshot: DaemonRuntimeState = {
      version: 1,
      runtimes: {},
      activePrompts: {},
    };
    for (const entry of this.clients.values()) {
      if (!entry.runtime) continue;
      snapshot.runtimes[entry.runtime.runtimeId] = {
        runtimeId: entry.runtime.runtimeId,
        accountId: entry.accountId,
        fingerprint: entry.runtime.descriptor.fingerprint,
        protocolVersion: entry.runtime.protocolVersion,
        descriptor: entry.runtime.descriptor,
        lastSeq: entry.runtime.lastSeq,
      };
    }
    for (const [promptId, prompt] of this.activePrompts) {
      snapshot.activePrompts[promptId] = prompt;
    }
    const write = this.daemonStateWriting
      .catch(() => undefined)
      .then(() => writePrivateJson(daemonRuntimeStatePath(this.config.stateDir), snapshot));
    this.daemonStateWriting = write;
    return write;
  }

  private syncRunnerCommandWait(accountId?: string): void {
    if (!this.usesAccountRuntime || !accountId) return;
    const entry = this.clients.get(accountId);
    if (!entry?.runtime || !entry.runtime.client.connected) return;
    let hasWait = false;
    for (const [id, { wait }] of this.commandWaits) {
      if (!wait.service && this.commandWaitOwnerAccountId(id, wait) === accountId) {
        hasWait = true;
        break;
      }
    }
    void entry.runtime.client.setCommandWait(hasWait).catch(() => undefined);
  }

  private createRemoteConnectionStub(
    descriptor: AccountRuntimeDescriptor,
  ): AccountNativeConnection {
    return {
      env: {},
      proxyUrl: null,
      native: {
        agyBin: descriptor.agyBin,
        nativeDir: descriptor.nativeDir,
      },
      close: async () => undefined,
      accountId: descriptor.accountId,
      credentialPath: descriptor.credentialPath,
      fingerprint: descriptor.fingerprint,
      ...(descriptor.workingCredential ? { workingCredential: descriptor.workingCredential } : {}),
    };
  }

  private wireRemoteRuntimeEntry(
    accountId: string,
    client: RemoteAcpClient,
    descriptor: AccountRuntimeDescriptor,
    attach: RuntimeAttachResult,
    initialLastSeq: number,
    options: { replayingAttach?: boolean } = {},
  ): AccountClientEntry {
    const connection = this.createRemoteConnectionStub(descriptor);
    const entry: AccountClientEntry = {
      accountId,
      client,
      connection,
      loaded: new Set<string>(),
      runtime: {
        client,
        runtimeId: descriptor.id,
        protocolVersion: attach.protocolVersion,
        descriptor,
        lastSeq: initialLastSeq,
        replayingAttach: Boolean(options.replayingAttach),
        deferredEvents: [],
        deferredPendingRequests: [],
        deferredSettledPrompts: [],
        deferredAcpDisconnected: false,
        deferredAttachLatestSeq: attach.latestSeq,
      },
    };
    client.consumeEvents((event: RuntimeEvent) => {
      this.handleRuntimeEvent(entry, event);
    });
    client.once("disconnected", () => {
      this.handleAccountClientDisconnected(accountId, entry);
    });
    return entry;
  }

  private handleRuntimeEvent(entry: AccountClientEntry, event: RuntimeEvent): void {
    const rt = entry.runtime;
    if (!rt) return;
    if (event.seq <= rt.lastSeq) return;
    if (rt.replayingAttach || this.isDrainingPaused) {
      if (!rt.deferredEvents.some((existing) => existing.seq === event.seq)) {
        rt.deferredEvents.push(event);
      }
      return;
    }
    this.applyRuntimeEvent(entry, event);
  }

  private applyRuntimeEvent(entry: AccountClientEntry, event: RuntimeEvent): void {
    const rt = entry.runtime;
    if (!rt) return;
    if (event.seq <= rt.lastSeq) return;
    rt.lastSeq = event.seq;
    const { payload } = event;
    switch (payload.kind) {
      case "acp.notification":
        if (payload.method === "session/update") {
          this.update(payload.params, entry.client);
        }
        break;
      case "acp.truncatedReplay":
        this.markTruncatedReplay(payload.sessionId);
        break;
      case "acp.request":
        this.handleRemoteAcpRequest(entry, payload.request);
        break;
      case "prompt.settled":
        void this.handleRemotePromptSettled(entry, payload.promptId, payload.outcome);
        break;
      case "acp.disconnected":
        this.handleAccountClientDisconnected(entry.accountId, entry);
        break;
    }
  }

  private markTruncatedReplay(sessionId?: string): void {
    for (const thread of Object.values(this.data.threads)) {
      if (
        thread.nativeId &&
        (sessionId ? thread.nativeId === sessionId : this.replaying.has(thread.nativeId))
      ) {
        this.replayGuard(thread.detail.summary.id).markTruncatedReplay();
      }
    }
  }

  private handleRemoteAcpRequest(entry: AccountClientEntry, pending: RuntimePendingRequest): void {
    if (!entry.runtime) return;
    if (this.requests.has(pending.requestId)) return;
    const runtimeClient = entry.runtime.client;
    void this.openAcpRequest(pending.method, pending.params, {
      requestId: pending.requestId,
      autoApprovePermissions: !this.isDrainingPaused,
    }).then(
      (result) => {
        if (!this.closing) {
          void runtimeClient
            .respondAcpRequest(pending.requestId, { result })
            .catch(() => undefined);
        }
      },
      (error: unknown) => {
        if (!this.closing) {
          void runtimeClient
            .respondAcpRequest(pending.requestId, {
              error: {
                code: error instanceof RpcError ? error.code : -32603,
                message: error instanceof Error ? error.message : "Client request failed",
              },
            })
            .catch(() => undefined);
        }
      },
    );
  }

  private handleRemotePromptSettled(
    entry: AccountClientEntry,
    promptId: string,
    outcome: SettledPromptResult,
  ): Promise<void> {
    const task = (async () => {
      const tracked = this.activePrompts.get(promptId);
      const timing = this.activePromptTimings.get(promptId);
      const message = this.activePromptMessages.get(promptId);
      this.activePrompts.delete(promptId);
      this.activePromptTimings.delete(promptId);
      this.activePromptMessages.delete(promptId);

      if (tracked) {
        const thread = this.data.threads[tracked.threadId];
        if (thread) {
          if (message) {
            const pending = this.journalPrompts.get(tracked.threadId);
            if (pending?.delete(message) && pending.size === 0) {
              this.journalPrompts.delete(tracked.threadId);
            }
          }
          if (outcome.ok) {
            await this.settlePromptSuccess({
              id: tracked.threadId,
              turnId: tracked.turnId,
              result: outcome.result,
              clearInitialWorkerContext: Boolean(tracked.clearInitialWorkerContext),
              timing,
            });
          } else {
            const err =
              outcome.error.code !== undefined
                ? new RpcError(outcome.error.code, outcome.error.message)
                : new Error(outcome.error.message);
            this.settlePromptFailure({
              id: tracked.threadId,
              turnId: tracked.turnId,
              thread,
              failedAccountId: tracked.accountId,
              failedCredentialPath: tracked.credentialPath,
              commandWait: tracked.commandWait,
              error: err,
              timing,
            });
          }
        }
      }

      if (!this.isDrainingPaused) {
        await this.writing.catch(() => undefined);
        await this.persistDaemonState().catch(() => undefined);
        if (entry.runtime?.client.connected) {
          await entry.runtime.client.ackPrompt(promptId).catch(() => undefined);
        }
      }
    })().finally(() => {
      this.pendingPromptSettlements.delete(task);
    });
    this.pendingPromptSettlements.add(task);
    return task;
  }

  private replayRuntimeEventsAndState(
    entry: AccountClientEntry,
    events: RuntimeEvent[],
    pendingRequests: RuntimePendingRequest[],
    settledPrompts: RuntimePromptSummary[],
    acpConnected: boolean,
    attachLatestSeq: number,
  ): void {
    const rt = entry.runtime;
    if (!rt) return;
    const openPendingIds = new Set(pendingRequests.map((req) => req.requestId));
    const settledPromptIds = new Set<string>();
    let sawDisconnected = false;

    const bySeq = new Map<number, RuntimeEvent>();
    for (const event of events) bySeq.set(event.seq, event);
    for (const event of rt.deferredEvents.splice(0)) bySeq.set(event.seq, event);

    const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    for (const event of sorted) {
      if (event.seq <= rt.lastSeq) continue;
      if (
        event.payload.kind === "acp.request" &&
        event.seq <= attachLatestSeq &&
        !openPendingIds.has(event.payload.request.requestId)
      ) {
        rt.lastSeq = event.seq;
        continue;
      }
      if (event.payload.kind === "acp.disconnected") {
        rt.lastSeq = event.seq;
        sawDisconnected = true;
        continue;
      }
      if (event.payload.kind === "prompt.settled") {
        settledPromptIds.add(event.payload.promptId);
      }
      this.applyRuntimeEvent(entry, event);
    }

    if (attachLatestSeq > rt.lastSeq) {
      rt.lastSeq = attachLatestSeq;
    }

    rt.replayingAttach = false;
    while (rt.deferredEvents.length > 0 && !this.isDrainingPaused) {
      const extra = rt.deferredEvents.splice(0).sort((a, b) => a.seq - b.seq);
      for (const event of extra) {
        if (event.seq <= rt.lastSeq) continue;
        if (event.payload.kind === "acp.disconnected") {
          rt.lastSeq = event.seq;
          sawDisconnected = true;
          continue;
        }
        if (event.payload.kind === "prompt.settled") {
          settledPromptIds.add(event.payload.promptId);
        }
        this.applyRuntimeEvent(entry, event);
      }
    }

    for (const pending of pendingRequests) {
      this.handleRemoteAcpRequest(entry, pending);
    }

    for (const [threadId, owner] of this.activeAccount.entries()) {
      if (owner !== entry.accountId || !this.active.has(threadId)) continue;
      const thread = this.data.threads[threadId];
      if (
        thread &&
        thread.detail.summary.state === "needsAttention" &&
        ![...this.requests.values()].some((req) => req.attention.threadId === threadId)
      ) {
        thread.detail.summary.state = "running";
      }
    }

    for (const summary of settledPrompts) {
      if (
        summary.state === "settled" &&
        summary.outcome &&
        !settledPromptIds.has(summary.promptId)
      ) {
        void this.handleRemotePromptSettled(entry, summary.promptId, summary.outcome);
      }
    }

    if (sawDisconnected || !acpConnected) {
      const pending = [...this.pendingPromptSettlements];
      if (pending.length > 0) {
        void Promise.allSettled(pending).then(() => {
          this.handleAccountClientDisconnected(entry.accountId, entry);
        });
      } else {
        this.handleAccountClientDisconnected(entry.accountId, entry);
      }
    } else {
      this.syncRunnerCommandWait(entry.accountId);
    }
  }

  private async reattachAccountRuntimes(): Promise<ReattachResult> {
    const empty: ReattachResult = {
      recoveredThreadIds: new Set<string>(),
      liveAccountIds: new Set<string>(),
      attachedEntries: [],
      hadStaleBindings: false,
    };
    if (!this.accountRuntimeManager) return empty;
    const daemonState = await readPrivateJson<DaemonRuntimeState>(
      daemonRuntimeStatePath(this.config.stateDir),
    ).catch(() => undefined);
    if (!daemonState || daemonState.version !== 1) return empty;

    const result: ReattachResult = {
      recoveredThreadIds: new Set<string>(),
      liveAccountIds: new Set<string>(),
      attachedEntries: [],
      hadStaleBindings: false,
    };

    const reattachedRuntimeIds = new Set<string>();
    for (const binding of Object.values(daemonState.runtimes ?? {})) {
      if (binding.protocolVersion !== ACCOUNT_RUNTIME_PROTOCOL_VERSION) {
        result.hadStaleBindings = true;
        continue;
      }
      const reattached = await this.accountRuntimeManager
        .tryReattach(binding.descriptor, binding.lastSeq)
        .catch(() => null);
      if (!reattached) {
        result.hadStaleBindings = true;
        continue;
      }
      reattachedRuntimeIds.add(binding.runtimeId);
      const entry = this.wireRemoteRuntimeEntry(
        binding.accountId,
        reattached.client,
        binding.descriptor,
        reattached.attach,
        binding.lastSeq,
        { replayingAttach: true },
      );
      this.clients.set(binding.accountId, entry);
      for (const loaded of reattached.attach.loadedSessions) {
        const thread =
          (loaded.threadId && Object.hasOwn(this.data.threads, loaded.threadId)
            ? this.data.threads[loaded.threadId]
            : undefined) ??
          Object.values(this.data.threads).find((t) => t.nativeId === loaded.sessionId);
        if (thread) entry.loaded.add(thread.detail.summary.id);
      }
      if (reattached.attach.acpConnected) {
        result.liveAccountIds.add(binding.accountId);
      }
      const runnerPrompts = new Map(
        reattached.attach.activePrompts.map((prompt) => [prompt.promptId, prompt]),
      );
      for (const persisted of Object.values(daemonState.activePrompts ?? {})) {
        if (persisted.runtimeId !== binding.runtimeId) continue;
        const runnerPrompt = runnerPrompts.get(persisted.promptId);
        const thread = Object.hasOwn(this.data.threads, persisted.threadId)
          ? this.data.threads[persisted.threadId]
          : undefined;
        if (!runnerPrompt || !thread || thread.detail.summary.currentTurnId !== persisted.turnId) {
          result.hadStaleBindings = true;
          continue;
        }
        result.recoveredThreadIds.add(persisted.threadId);
        this.activePrompts.set(persisted.promptId, persisted);
        this.active.set(persisted.threadId, (this.active.get(persisted.threadId) ?? 0) + 1);
        this.activeAccount.set(persisted.threadId, binding.accountId);
        this.activeCredentialPath.set(persisted.threadId, persisted.credentialPath);
        if (persisted.commandWait) {
          this.commandWaitPrompts.set(persisted.threadId, persisted.commandWait);
        }
        entry.loaded.add(persisted.threadId);
      }
      result.attachedEntries.push({ entry, attach: reattached.attach });
    }

    for (const persisted of Object.values(daemonState.activePrompts ?? {})) {
      if (!reattachedRuntimeIds.has(persisted.runtimeId)) {
        result.hadStaleBindings = true;
      }
    }

    // Pre-register surviving commandWaits so accounts.initialize() sees busy accounts immediately.
    for (const thread of Object.values(this.data.threads)) {
      const wait = thread.commandWait;
      if (!wait) continue;
      const id = thread.detail.summary.id;
      const ownerAccountId = wait.service ? undefined : (wait.accountId ?? thread.accountId);
      const canSurvive =
        result.recoveredThreadIds.has(id) ||
        (wait.expiresAt !== undefined &&
          (Boolean(wait.service) ||
            Boolean(ownerAccountId && result.liveAccountIds.has(ownerAccountId))));
      if (canSurvive) {
        this.commandWaits.set(id, { wait, saved: Promise.resolve() });
      }
    }

    return result;
  }

  private async finishAccountRuntimeRecovery(recovery: ReattachResult): Promise<void> {
    if (!this.usesAccountRuntime) return;
    if (this.isDrainingPaused) {
      for (const { entry, attach } of recovery.attachedEntries) {
        const rt = entry.runtime;
        if (!rt) continue;
        for (const event of attach.events) {
          if (!rt.deferredEvents.some((existing) => existing.seq === event.seq)) {
            rt.deferredEvents.push(event);
          }
        }
        rt.deferredPendingRequests = [...attach.pendingRequests];
        rt.deferredSettledPrompts = attach.activePrompts.filter((p) => p.state === "settled");
        rt.deferredAcpDisconnected = !attach.acpConnected;
        rt.deferredAttachLatestSeq = attach.latestSeq;
      }
      return;
    }

    for (const { entry, attach } of recovery.attachedEntries) {
      this.replayRuntimeEventsAndState(
        entry,
        attach.events,
        attach.pendingRequests,
        attach.activePrompts.filter((p) => p.state === "settled"),
        attach.acpConnected,
        attach.latestSeq,
      );
    }

    if (this.commandWaits.size > 0) {
      this.scheduleCommandWaits();
    }

    if (recovery.attachedEntries.length > 0 || recovery.hadStaleBindings) {
      await Promise.allSettled([...this.pendingPromptSettlements]);
      await this.persistDaemonState().catch(() => undefined);
    }
  }

  private handleAccountClientDisconnected(accountId: string, entry: AccountClientEntry): void {
    if (this.closing && this.usesAccountRuntime) return;
    this.clearRootIdleTimer(accountId);
    const wasCurrent = this.clients.get(accountId) === entry;
    if (wasCurrent) {
      this.clients.delete(accountId);
      if (!this.closing) {
        for (const [id, { wait }] of [...this.commandWaits]) {
          if (
            this.commandWaitOwnerAccountId(id, wait) === accountId &&
            this.discardCommandWait(id, { state: "cancelled", reason: "disconnected" })
          ) {
            this.changed(id);
            void this.saveThread(id).catch(() => this.emit("storageError"));
          }
        }
        for (const [id, followUp] of [...this.backgroundFollowUps]) {
          if (
            followUp.accountId === accountId &&
            this.discardBackgroundFollowUp(id, "interrupted")
          ) {
            this.changed(id);
            void this.saveThread(id).catch(() => this.emit("storageError"));
          }
        }
      }
    }
    if (entry.runtime) {
      for (const [promptId, prompt] of [...this.activePrompts]) {
        if (prompt.runtimeId === entry.runtime.runtimeId) {
          this.activePrompts.delete(promptId);
          this.activePromptTimings.delete(promptId);
          this.activePromptMessages.delete(promptId);
        }
      }
      if (!this.closing && !this.isDrainingPaused) {
        void this.persistDaemonState().catch(() => undefined);
      }
    } else {
      void entry.connection.close().catch(() => undefined);
    }
    for (const threadId of entry.loaded) this.transcriptWatches.delete(threadId);
    entry.loaded.clear();
    for (const [threadId, owner] of [...this.activeAccount.entries()]) {
      if (owner !== accountId) continue;
      if (this.active.has(threadId)) {
        this.markUnknownPrompts(threadId);
        const wait = this.commandWaitPrompts.get(threadId);
        if (wait && !this.closing)
          this.setBackgroundCommand(this.thread(threadId), wait.turnId, {
            state: "failed",
            reason: "disconnected",
          });
        this.finish(
          threadId,
          "interrupted",
          wait
            ? undefined
            : "Соединение с Antigravity прервано. Задача автоматически не перезапускалась.",
        );
      }
      for (const [key, request] of [...this.requests.entries()]) {
        if (request.attention.threadId !== threadId) continue;
        request.resolve(
          this.isAcpElicitation(request)
            ? { action: "cancel" }
            : { outcome: { outcome: "cancelled" } },
        );
        this.requests.delete(key);
        this.clearUserInputDraft(key);
        this.publish({ type: "attention.removed", attentionId: key });
      }
    }
    if (this.config.rootWorkingAcp && !this.closing) void this.releaseIdleRootClients();
  }

  private async getClient(accountId: string, timing?: SendTiming): Promise<AccountClientEntry> {
    if (this.changingAccounts.has(accountId)) {
      throw new AppError("Настройки подключения меняются. Повторите попытку.", 409, "conflict");
    }
    this.clearRootIdleTimer(accountId);
    const existing = this.clients.get(accountId);
    if (existing) {
      if (timing) timing.client = "warm";
      return existing;
    }
    const pending = this.clientStarts.get(accountId);
    if (pending) {
      if (timing) timing.client = "starting";
      return pending;
    }
    if (timing) timing.client = "cold";

    const task = (async () => {
      if (this.config.rootWorkingAcp) {
        await this.preemptActiveTitleGeneration(accountId);
      }
      if (this.accountRuntimeManager) {
        let profile: Awaited<ReturnType<GeminiAccounts["runtimeProfile"]>>;
        try {
          profile = await sendPhase(timing, "acquisition", () =>
            this.accounts.runtimeProfile(accountId),
          );
        } catch (error) {
          if (error instanceof GeminiAccountError)
            throw new AppError(error.code, error.message, error.statusCode);
          throw error;
        }
        const descriptor = this.accountRuntimeManager.createDescriptor({
          accountId: profile.accountId,
          fingerprint: profile.fingerprint,
          credentialPath: profile.credentialPath,
          savedPath: profile.savedPath,
          registryPath: profile.registryPath,
          workingCredential: profile.workingCredential,
          proxy: profile.proxy,
          routeMode: "google-only",
        });
        const { client, attach } = await sendPhase(timing, "initialize", () =>
          this.accountRuntimeManager!.launchAndAttach(descriptor, 0),
        );
        const entry = this.wireRemoteRuntimeEntry(
          accountId,
          client,
          descriptor,
          attach,
          attach.latestSeq,
        );
        this.clients.set(accountId, entry);
        await this.persistDaemonState().catch(() => undefined);
        return entry;
      }

      let connection: AccountNativeConnection;
      try {
        connection = await sendPhase(timing, "acquisition", () =>
          this.accounts.connection(accountId),
        );
      } catch (error) {
        if (error instanceof GeminiAccountError)
          throw new AppError(error.code, error.message, error.statusCode);
        throw error;
      }
      const client = this.clientFactory(connection);
      const entry: AccountClientEntry = {
        accountId,
        client,
        connection,
        loaded: new Set<string>(),
      };
      client.onRequest = (method, params) => this.request(method, params);
      client.on("notification", (method: string, params: any) => {
        if (method === "session/update") this.update(params, client);
      });
      client.on("truncatedReplay", (sessionId?: string) => {
        this.markTruncatedReplay(sessionId);
      });
      client.once("disconnected", () => {
        this.handleAccountClientDisconnected(accountId, entry);
      });
      try {
        await sendPhase(timing, "initialize", () => client.start());
        this.clients.set(accountId, entry);
        return entry;
      } catch (error) {
        client.close();
        await connection.close().catch(() => undefined);
        throw error;
      }
    })().finally(() => {
      this.clientStarts.delete(accountId);
      if (this.config.rootWorkingAcp && !this.closing && !this.clients.has(accountId)) {
        void this.releaseIdleRootClients();
      }
    });
    this.clientStarts.set(accountId, task);
    return task;
  }

  private registerCommandWait(id: string, tool: any, client: EngineAcpClient) {
    const thread = this.thread(id);
    const turnId = thread.detail.summary.currentTurnId;
    const ownerAccountId = this.activeAccount.get(id) ?? thread.accountId;
    if (
      tool.name !== "run_command" ||
      typeof tool.toolCallId !== "string" ||
      !turnId ||
      thread.commandWait ||
      this.outcomes.has(id) ||
      this.closedOrStopping ||
      thread.detail.summary.archived ||
      !ownerAccountId ||
      this.clients.get(ownerAccountId)?.client !== client ||
      !isWaitCommand(this.config.stateDir, turnId, tool.rawInput?.CommandLine)
    )
      return;

    const wait: CommandWait = {
      toolCallId: tool.toolCallId,
      turnId,
      label:
        typeof tool.rawInput.toolSummary === "string"
          ? tool.rawInput.toolSummary.slice(0, 200)
          : "run_command",
      accountId: ownerAccountId,
    };
    try {
      // ACP reports the call before permission or launch. Reserve the private
      // directory now so the approved shell can write the result independently.
      createCommandMarkerDirectory(this.config.stateDir, wait);
      this.reserveCommandWait(thread, wait);
    } catch {
      this.setBackgroundCommand(
        thread,
        turnId,
        { state: "failed", reason: "storageFailed" },
        Date.now(),
      );
    }
  }

  private reserveCommandWait(thread: StoredThread, wait: CommandWait) {
    const id = thread.detail.summary.id;
    thread.commandWait = wait;
    const saved = this.saveThread(id);
    this.commandWaits.set(id, { wait, saved });
    this.syncRunnerCommandWait(this.commandWaitOwnerAccountId(id, wait));
    void saved.catch(() => {
      if (thread.commandWait === wait) {
        this.discardCommandWait(id, { state: "failed", reason: "storageFailed" });
        this.changed(id);
      }
      this.emit("storageError");
    });
  }

  private verifyServiceWait(
    thread: StoredThread,
    turnId: string,
    toolCallId: string,
    observation: ServiceObservation,
    reported: { invocationId?: string },
    client: EngineAcpClient,
  ) {
    const id = thread.detail.summary.id;
    const ownerAccountId = this.activeAccount.get(id) ?? thread.accountId ?? "";
    if (
      thread.commandWait ||
      this.serviceChecks.has(id) ||
      this.closedOrStopping ||
      thread.detail.summary.archived ||
      (this.config.rootWorkingAcp && observation.manager === "user") ||
      this.clients.get(ownerAccountId)?.client !== client
    )
      return;
    const done = (async () => {
      const state = await this.readSystemdService(observation);
      const service = confirmInvocation(observation, reported, state);
      if (
        !service ||
        this.closedOrStopping ||
        thread.commandWait ||
        thread.detail.summary.archived ||
        this.outcomes.has(id) ||
        !this.active.has(id) ||
        thread.detail.summary.currentTurnId !== turnId ||
        this.clients.get(this.activeAccount.get(id) ?? thread.accountId ?? "")?.client !== client
      )
        return;
      this.reserveCommandWait(thread, { toolCallId, turnId, label: service.name, service });
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.serviceChecks.get(id)?.done === done) this.serviceChecks.delete(id);
      });
    this.serviceChecks.set(id, { turnId, done });
  }

  private setBackgroundCommand(
    thread: StoredThread,
    turnId: string,
    outcome?: CommandWaitOutcome,
    startedAt?: number,
  ) {
    const index = thread.detail.turns.findIndex((candidate) => candidate.id === turnId);
    let turn = thread.detail.turns[index];
    if (!turn) return;
    // The delivery snapshot caches serialized finished turns by object identity.
    if (turn.status !== "inProgress") {
      turn = { ...turn };
      thread.detail.turns[index] = turn;
    }
    const visibleStartedAt =
      outcome?.state === "waiting" ? startedAt : (turn.backgroundCommand?.startedAt ?? startedAt);
    if (!outcome) delete turn.backgroundCommand;
    else if (visibleStartedAt !== undefined)
      turn.backgroundCommand = { startedAt: visibleStartedAt, ...outcome };
    if (turn !== thread.detail.turns.at(-1))
      this.publish({
        type: "turn.replaced",
        threadId: thread.detail.summary.id,
        turn: publicTurn(turn),
      });
  }

  private discardCommandWait(id: string, outcome?: CommandWaitOutcome): boolean {
    const thread = this.thread(id);
    const wait = thread.commandWait;
    if (!wait) return false;
    if (outcome?.reason === "storageFailed") {
      this.setBackgroundCommand(thread, wait.turnId, outcome, Date.now());
    } else {
      this.setBackgroundCommand(
        thread,
        wait.turnId,
        wait.expiresAt === undefined ? undefined : outcome,
      );
    }
    delete thread.commandWait;
    this.commandWaits.delete(id);
    this.syncRunnerCommandWait(this.commandWaitOwnerAccountId(id, wait));
    if (!wait.service) removeCommandMarkerSync(this.config.stateDir, wait);
    const messageId = waitMessageId(wait);
    const detail = thread.detail;
    if (
      detail.queuedMessages.some(
        (message) => message.id === messageId && message.status === "queued",
      )
    ) {
      detail.queuedMessages = detail.queuedMessages.filter((message) => message.id !== messageId);
      delete thread.receipts[messageId];
      detail.summary.queuedMessageCount = detail.queuedMessages.filter(
        (message) =>
          message.deliveryMode !== "steer" && !isInternalContinuationMessageId(message.id),
      ).length;
    }
    if (
      outcome &&
      (outcome.state === "cancelled" || outcome.state === "failed") &&
      !detail.summary.currentTurnId
    ) {
      detail.summary.state = outcome.state === "failed" ? "failed" : "interrupted";
      detail.summary.currentTurnId = null;
      detail.summary.updatedAt = Date.now();
      detail.summary.unread = true;
      detail.summary.unseen = true;
    }
    return true;
  }

  private accountActivityChanged() {
    if (this.config.rootWorkingAcp) void this.releaseIdleRootClients();
    else this.accounts.accountActivityChanged();
  }

  private scheduleCommandWaits() {
    if (this.closing || this.commandWaitTimer) return;
    if (![...this.commandWaits.values()].some(({ wait }) => wait.expiresAt !== undefined)) return;
    this.commandWaitTimer = setTimeout(() => {
      void Promise.allSettled(
        [...this.commandWaits].map(([id, runtime]) => this.checkCommandWait(id, runtime)),
      ).then(() => {
        this.commandWaitTimer = undefined;
        this.scheduleCommandWaits();
      });
    }, 500);
    this.commandWaitTimer.unref();
  }

  private async checkCommandWait(id: string, runtime: CommandWaitRuntime) {
    const { wait } = runtime;
    const thread = this.thread(id);
    if (this.closedOrStopping || thread.commandWait !== wait || wait.expiresAt === undefined)
      return;
    let reason: CommandWaitOutcome["reason"] = "deliveryFailed";
    const busy = () =>
      this.active.has(id) || this.admissions.has(id) || this.settingThreads.has(id);
    try {
      if (!wait.service && busy()) return;
      if (Date.now() >= wait.expiresAt) {
        reason = "expired";
        throw new Error("Command wait expired");
      }
      if (wait.service && !runtime.exit && (runtime.nextReadAt ?? 0) <= Date.now()) {
        runtime.nextReadAt = Date.now() + 2_000;
        const state = await this.readSystemdService(wait.service).catch(() => undefined);
        if (state) runtime.exit = serviceExit(wait.service, state);
      }
      if (busy()) return;
      const turn = thread.detail.turns.find((turn) => turn.id === wait.turnId);
      if (turn?.status !== "completed") throw new Error("Originating turn did not complete");
      let exit = runtime.exit;
      if (!wait.service) {
        reason = "invalidMarker";
        const exitCode = await readCommandExit(this.config.stateDir, wait);
        if (exitCode !== undefined) {
          exit = {
            description: `Background command ${JSON.stringify(wait.label)} exited with status ${exitCode}.`,
            exitCode,
          };
        }
      }
      reason = "deliveryFailed";
      if (!exit || this.closedOrStopping || thread.commandWait !== wait) return;
      const { description, exitCode } = exit;
      await this.admission(id, async () => {
        if (this.closedOrStopping || thread.commandWait !== wait || this.active.has(id)) return;
        await this.admit(
          id,
          {
            clientMessageId: waitMessageId(wait),
            input: `[GeminiNest] ${description} Continue the original task using the saved output or result artifact. Do not rerun the command automatically.`,
          },
          true,
          { isContinuation: true, commandWait: { wait, exitCode } },
        );
      });
    } catch {
      if (thread.commandWait !== wait || this.closing) return;
      this.discardCommandWait(id, {
        state: "failed",
        reason: this.storageFailure ? "storageFailed" : reason,
      });
      this.changed(id);
      this.accountActivityChanged();
      await this.saveThread(id).catch(() => this.emit("storageError"));
    }
  }

  private clearBackgroundFollowUpTimer(followUp: BackgroundFollowUp) {
    if (followUp.timer) {
      clearTimeout(followUp.timer);
      followUp.timer = undefined;
    }
    if (followUp.settleTimer) {
      clearTimeout(followUp.settleTimer);
      followUp.settleTimer = undefined;
    }
  }

  private deferBackgroundFollowUp(id: string) {
    const followUp = this.backgroundFollowUps.get(id);
    if (!followUp || followUp.dispatching) return;
    this.clearBackgroundFollowUpTimer(followUp);
    const now = Date.now();
    const remainingMs = Math.max(0, followUp.expiresAt - now);
    const rawDelay =
      this.backgroundFollowUpDelaysMs[followUp.attempt] ??
      this.backgroundFollowUpDelaysMs.at(-1) ??
      BACKGROUND_FOLLOW_UP_DELAYS_MS[0]!;
    const expireOnly = rawDelay >= remainingMs;
    followUp.expireOnly = expireOnly || undefined;
    const delayMs = expireOnly ? remainingMs : Math.max(0, rawDelay);
    followUp.timer = setTimeout(() => {
      followUp.timer = undefined;
      void this.runBackgroundFollowUp(id, followUp);
    }, delayMs);
    followUp.timer.unref?.();
  }

  private scheduleBackgroundIdleSettle(id: string) {
    const followUp = this.backgroundFollowUps.get(id);
    if (!followUp || followUp.dispatching) return;
    this.clearBackgroundFollowUpTimer(followUp);
    const remainingMs = Math.max(0, followUp.expiresAt - Date.now());
    const delayMs = Math.min(Math.max(0, this.backgroundIdleSettleMs), remainingMs);
    followUp.settleTimer = setTimeout(() => {
      followUp.settleTimer = undefined;
      if (this.closing || this.backgroundFollowUps.get(id) !== followUp || followUp.dispatching) {
        return;
      }
      const thread = this.data.threads[id];
      const bgTurnId = this.backgroundTurnIds.get(id);
      const bgTurn =
        thread && bgTurnId
          ? thread.detail.turns.find((candidate) => candidate.id === bgTurnId)
          : undefined;
      const completion = this.completeBackgroundFollowUp(id, bgTurn);
      this.changed(id);
      void (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
        () => this.emit("storageError"),
      );
    }, delayMs);
    followUp.settleTimer.unref?.();
  }

  private discardBackgroundFollowUp(id: string, finalState?: "completed" | "interrupted"): boolean {
    const followUp = this.backgroundFollowUps.get(id);
    this.backgroundFollowUpChains.delete(id);
    if (!followUp) return false;
    this.clearBackgroundFollowUpTimer(followUp);
    this.backgroundFollowUps.delete(id);
    const thread = this.data.threads[id];
    if (!thread) return true;
    const detail = thread.detail;
    if (
      detail.queuedMessages.some(
        (message) => isBackgroundFollowUpMessageId(message.id) && message.status === "queued",
      )
    ) {
      detail.queuedMessages = detail.queuedMessages.filter(
        (message) => !(isBackgroundFollowUpMessageId(message.id) && message.status === "queued"),
      );
      detail.summary.queuedMessageCount = detail.queuedMessages.filter(
        (message) =>
          message.deliveryMode !== "steer" && !isInternalContinuationMessageId(message.id),
      ).length;
    }
    if (finalState && !detail.summary.currentTurnId && !thread.commandWait) {
      detail.summary.state = finalState;
      detail.summary.currentTurnId = null;
      detail.summary.updatedAt = Date.now();
      detail.summary.unread = true;
      detail.summary.unseen = true;
    }
    return true;
  }

  private completeBackgroundFollowUp(
    id: string,
    completionTurn?: TurnView,
  ): Promise<void> | undefined {
    const followUp = this.backgroundFollowUps.get(id);
    if (!followUp) return undefined;
    const originTurnId = followUp.originTurnId;
    this.discardBackgroundFollowUp(id, "completed");
    this.accountActivityChanged();
    const thread = this.data.threads[id];
    if (!thread || this.workerSummaryProvider?.(id).workerCompletionNotification === undefined) {
      return undefined;
    }
    const originTurn = thread.detail.turns.find((candidate) => candidate.id === originTurnId);
    const originInputIds =
      originTurn?.items.filter((item) => item.type === "userMessage").map(({ id }) => id) ?? [];
    const targetId = completionTurn?.id ?? `${originTurnId}:bg-complete`;
    const completedAt = completionTurn?.completedAt ?? Date.now();
    const inputIds = originInputIds.length ? originInputIds : [targetId];
    return this.onWorkerCompletion?.(id, {
      id: targetId,
      completedAt,
      completed: true,
      inputIds,
    });
  }

  private scheduleBackgroundFollowUp(
    id: string,
    originTurnId: string,
    accountId: string,
    tasks: PendingBackgroundTask[],
    chain?: BackgroundFollowUpChain,
  ): boolean {
    const maxAttempts = this.backgroundFollowUpDelaysMs.length;
    if (!tasks.length || maxAttempts === 0 || this.backgroundFollowUpTtlMs <= 0) return false;
    const now = Date.now();
    const attempt = chain?.attempt ?? 0;
    const startedAt = chain?.startedAt ?? now;
    const expiresAt = chain?.expiresAt ?? startedAt + this.backgroundFollowUpTtlMs;
    if (attempt >= maxAttempts || now >= expiresAt) return false;

    const rawDelay = this.backgroundFollowUpDelaysMs[attempt]!;
    const remainingMs = Math.max(0, expiresAt - now);
    const expireOnly = rawDelay >= remainingMs;
    const delayMs = expireOnly ? remainingMs : Math.max(0, rawDelay);
    const followUp: BackgroundFollowUp = {
      originTurnId,
      accountId,
      tasks,
      attempt,
      startedAt,
      expiresAt,
      ...(expireOnly ? { expireOnly: true } : {}),
    };
    const existing = this.backgroundFollowUps.get(id);
    if (existing) this.clearBackgroundFollowUpTimer(existing);
    followUp.timer = setTimeout(() => {
      followUp.timer = undefined;
      void this.runBackgroundFollowUp(id, followUp);
    }, delayMs);
    followUp.timer.unref?.();
    this.backgroundFollowUps.set(id, followUp);
    return true;
  }

  private async runBackgroundFollowUp(id: string, followUp: BackgroundFollowUp) {
    const thread = this.data.threads[id];
    if (this.backgroundFollowUps.get(id) !== followUp || followUp.dispatching) return;
    if (this.closedOrStopping || !thread || thread.detail.summary.archived || thread.commandWait) {
      if (thread && !this.closing && !thread.commandWait && !thread.detail.summary.archived) {
        const completion = this.completeBackgroundFollowUp(id);
        this.changed(id);
        await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
          () => this.emit("storageError"),
        );
      } else {
        this.discardBackgroundFollowUp(id);
      }
      return;
    }
    const now = Date.now();
    const entry = this.clients.get(followUp.accountId);
    const clientLive = Boolean(entry?.loaded.has(id));
    const maxAttempts = this.backgroundFollowUpDelaysMs.length;
    if (
      followUp.expireOnly ||
      now >= followUp.expiresAt ||
      followUp.attempt >= maxAttempts ||
      !clientLive
    ) {
      const completion = this.completeBackgroundFollowUp(id);
      this.changed(id);
      await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
        () => this.emit("storageError"),
      );
      return;
    }
    if (this.active.has(id) || this.admissions.has(id) || this.settingThreads.has(id)) {
      const remaining = followUp.expiresAt - Date.now();
      if (remaining > 0) {
        followUp.timer = setTimeout(
          () => {
            followUp.timer = undefined;
            void this.runBackgroundFollowUp(id, followUp);
          },
          Math.min(250, remaining),
        );
        followUp.timer.unref?.();
        return;
      }
      const completion = this.completeBackgroundFollowUp(id);
      this.changed(id);
      await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
        () => this.emit("storageError"),
      );
      return;
    }

    const nextAttempt = followUp.attempt + 1;
    followUp.dispatching = true;
    const prompt = backgroundFollowUpMessage(followUp.tasks, nextAttempt, maxAttempts);
    const clientMessageId = backgroundFollowUpMessageId(randomUUID());
    try {
      await this.admission(id, async () => {
        if (
          this.closedOrStopping ||
          this.backgroundFollowUps.get(id) !== followUp ||
          this.active.has(id) ||
          thread.commandWait ||
          thread.detail.summary.archived
        ) {
          return;
        }
        const liveEntry = this.clients.get(followUp.accountId);
        if (!liveEntry?.loaded.has(id)) {
          const completion = this.completeBackgroundFollowUp(id);
          this.changed(id);
          await (
            completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)
          ).catch(() => this.emit("storageError"));
          return;
        }
        this.backgroundFollowUpChains.set(id, {
          attempt: nextAttempt,
          startedAt: followUp.startedAt,
          expiresAt: followUp.expiresAt,
          accountId: followUp.accountId,
        });
        await this.admit(id, { clientMessageId, input: prompt }, true, {
          forcedAccountId: followUp.accountId,
          isContinuation: true,
          backgroundFollowUp: true,
        });
      });
    } catch {
      this.backgroundFollowUpChains.delete(id);
      if (this.backgroundFollowUps.get(id) === followUp) {
        const completion = this.completeBackgroundFollowUp(id);
        this.changed(id);
        await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
          () => this.emit("storageError"),
        );
      } else if (
        !this.closing &&
        !this.active.has(id) &&
        !thread.commandWait &&
        !this.backgroundFollowUps.has(id) &&
        thread.detail.summary.state === "running" &&
        !thread.detail.summary.currentTurnId
      ) {
        thread.detail.summary.state = "completed";
        thread.detail.summary.updatedAt = Date.now();
        thread.detail.summary.unread = true;
        thread.detail.summary.unseen = true;
        this.changed(id);
        this.accountActivityChanged();
        await this.saveThread(id).catch(() => this.emit("storageError"));
      }
    }
  }

  private clearTransientRetryTimer(retry: TransientRetry) {
    if (retry.timer) {
      clearTimeout(retry.timer);
      retry.timer = undefined;
    }
  }

  private discardTransientRetry(id: string, finalState?: "failed" | "interrupted"): boolean {
    const retry = this.transientRetries.get(id);
    this.transientRetryAttempts.delete(id);
    if (!retry) return false;
    this.clearTransientRetryTimer(retry);
    this.transientRetries.delete(id);
    const thread = this.data.threads[id];
    if (!thread) return true;
    const detail = thread.detail;
    if (
      detail.queuedMessages.some(
        (message) => isTransientRetryMessageId(message.id) && message.status === "queued",
      )
    ) {
      detail.queuedMessages = detail.queuedMessages.filter(
        (message) => !(isTransientRetryMessageId(message.id) && message.status === "queued"),
      );
      detail.summary.queuedMessageCount = detail.queuedMessages.filter(
        (message) =>
          message.deliveryMode !== "steer" && !isInternalContinuationMessageId(message.id),
      ).length;
    }
    if (
      finalState &&
      !detail.summary.currentTurnId &&
      !thread.commandWait &&
      !this.backgroundFollowUps.has(id)
    ) {
      detail.summary.state = finalState;
      detail.summary.currentTurnId = null;
      detail.summary.updatedAt = Date.now();
      detail.summary.unread = true;
      detail.summary.unseen = true;
    }
    return true;
  }

  private transientFailureMessage(detail: string): string {
    const trimmed = detail.trim();
    const suffix = trimmed ? ` (${trimmed})` : "";
    return this.transientRetryDelaysMs.length > 0
      ? `Временная ошибка API Gemini не исчезла после автоматических повторов${suffix}. Отправьте сообщение, чтобы продолжить.`
      : `Запрос прерван временной ошибкой API Gemini${suffix}. Отправьте сообщение, чтобы продолжить.`;
  }

  private transientRetryPrompt(errorDetail: string, attempt: number, maxAttempts: number): string {
    return (
      `[GeminiNest] The previous turn was interrupted by a transient backend error (${errorDetail}). ` +
      `Continue the task from where you stopped without repeating already completed work ` +
      `(automatic retry ${attempt}/${maxAttempts}).`
    );
  }

  private failTransientRetry(id: string, retry: TransientRetry): Promise<void> | undefined {
    const thread = this.data.threads[id];
    const errorMessage = this.transientFailureMessage(retry.errorDetail);
    if (this.transientRetries.get(id) === retry) {
      this.clearTransientRetryTimer(retry);
      this.transientRetries.delete(id);
    }
    this.transientRetryAttempts.delete(id);
    if (
      !thread ||
      this.closing ||
      this.active.has(id) ||
      thread.commandWait ||
      this.backgroundFollowUps.has(id) ||
      this.transientRetries.has(id)
    ) {
      return undefined;
    }
    const detail = thread.detail;
    const originIndex = detail.turns.findIndex((candidate) => candidate.id === retry.originTurnId);
    let completionTurn: TurnView | undefined;
    if (originIndex >= 0) {
      const origin = detail.turns[originIndex]!;
      const updatedTurn: TurnView = {
        ...origin,
        status: "failed",
        completedAt: origin.completedAt ?? Date.now(),
        items: [
          ...origin.items,
          { type: "error", id: randomUUID(), status: "failed", message: errorMessage },
        ],
      };
      detail.turns[originIndex] = updatedTurn;
      completionTurn = updatedTurn;
      if (originIndex !== detail.turns.length - 1) {
        this.publish({ type: "turn.replaced", threadId: id, turn: publicTurn(updatedTurn) });
      }
    }
    if (!detail.summary.currentTurnId) {
      detail.summary.state = "failed";
      detail.summary.currentTurnId = null;
      detail.summary.updatedAt = Date.now();
      detail.summary.unread = true;
      detail.summary.unseen = true;
    }
    this.accountActivityChanged();
    if (this.workerSummaryProvider?.(id).workerCompletionNotification === undefined) {
      return undefined;
    }
    const targetId = completionTurn?.id ?? retry.originTurnId;
    const completedAt = completionTurn?.completedAt ?? Date.now();
    const inputIds =
      completionTurn?.items.filter((item) => item.type === "userMessage").map(({ id }) => id) ?? [];
    return this.onWorkerCompletion?.(id, {
      id: targetId,
      completedAt,
      completed: false,
      inputIds: inputIds.length ? inputIds : [targetId],
    });
  }

  private scheduleTransientRetry(
    id: string,
    originTurnId: string,
    accountId: string,
    errorDetail: string,
  ): boolean {
    const maxAttempts = this.transientRetryDelaysMs.length;
    const attempt = this.transientRetryAttempts.get(id) ?? 0;
    if (maxAttempts === 0 || attempt >= maxAttempts) return false;
    const delayMs = Math.max(0, this.transientRetryDelaysMs[attempt]!);
    const retry: TransientRetry = {
      originTurnId,
      accountId,
      attempt,
      errorDetail,
    };
    const existing = this.transientRetries.get(id);
    if (existing) this.clearTransientRetryTimer(existing);
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      void this.runTransientRetry(id, retry);
    }, delayMs);
    retry.timer.unref?.();
    this.transientRetries.set(id, retry);
    return true;
  }

  private async runTransientRetry(id: string, retry: TransientRetry) {
    const thread = this.data.threads[id];
    if (this.transientRetries.get(id) !== retry || retry.dispatching) return;
    if (this.closedOrStopping || !thread || thread.detail.summary.archived || thread.commandWait) {
      if (thread && !this.closing && !thread.commandWait && !thread.detail.summary.archived) {
        const completion = this.failTransientRetry(id, retry);
        this.changed(id);
        await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
          () => this.emit("storageError"),
        );
      } else {
        this.discardTransientRetry(id);
      }
      return;
    }
    if (this.active.has(id) || this.admissions.has(id) || this.settingThreads.has(id)) {
      retry.timer = setTimeout(() => {
        retry.timer = undefined;
        void this.runTransientRetry(id, retry);
      }, 100);
      retry.timer.unref?.();
      return;
    }

    const maxAttempts = this.transientRetryDelaysMs.length;
    const nextAttempt = retry.attempt + 1;
    retry.dispatching = true;
    const prompt = this.transientRetryPrompt(retry.errorDetail, nextAttempt, maxAttempts);
    const clientMessageId = transientRetryMessageId(randomUUID());
    try {
      await this.admission(id, async () => {
        if (
          this.closedOrStopping ||
          this.transientRetries.get(id) !== retry ||
          this.active.has(id) ||
          thread.commandWait ||
          thread.detail.summary.archived
        ) {
          return;
        }
        this.transientRetryAttempts.set(id, nextAttempt);
        await this.admit(id, { clientMessageId, input: prompt }, true, {
          forcedAccountId: retry.accountId,
          isContinuation: true,
          transientRetry: true,
        });
      });
    } catch {
      const completion = this.failTransientRetry(id, retry);
      this.changed(id);
      await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
        () => this.emit("storageError"),
      );
    }
  }

  private resolveTargetAccountId(thread: StoredThread, forcedAccountId?: string): string {
    if (forcedAccountId) return forcedAccountId;
    const threadId = thread.detail.summary.id;
    if (this.active.has(threadId) && thread.accountId) {
      return thread.accountId;
    }
    const current = this.accounts.currentAccount();
    if (current?.authenticated && current.proxyConfigured) {
      return current.id;
    }
    if (thread.accountId) {
      const existing = this.accounts.profileFor(thread.accountId);
      if (existing) return existing.id;
    }
    try {
      return this.accounts.resolveLaunchAccount().id;
    } catch (error) {
      if (error instanceof GeminiAccountError)
        throw new AppError(error.code, error.message, error.statusCode);
      throw error;
    }
  }

  private async load(
    id: string,
    forcedAccountId?: string,
    timing?: SendTiming,
    bindingInAdmission = false,
  ): Promise<AccountClientEntry> {
    const thread = this.thread(id);
    const targetAccountId = this.resolveTargetAccountId(thread, forcedAccountId);
    this.clearRootIdleTimer(targetAccountId);
    const existingClient = this.clients.get(targetAccountId);
    if (existingClient?.loaded.has(id) && thread.accountId === targetAccountId) {
      if (timing) timing.client = "warm";
      return existingClient;
    }
    const loading = this.loading.get(id);
    if (loading) {
      await sendPhase(timing, "sessionWait", () => loading);
      const loadedClient = this.clients.get(thread.accountId ?? targetAccountId);
      if (
        loadedClient?.loaded.has(id) &&
        (!forcedAccountId || thread.accountId === forcedAccountId)
      ) {
        return loadedClient;
      }
    }
    let resolvedEntry!: AccountClientEntry;
    this.loadingAccount.set(id, targetAccountId);
    const task = (async () => {
      const entry = await sendPhase(timing, "clientWait", () =>
        this.getClient(targetAccountId, timing),
      );
      const cwd = this.config.rootWorkingAcp ? ROOT_ACP_WORKSPACE : thread.detail.summary.cwd;
      const mcpServers = this.browserMcpProvider?.(id) ?? [];
      const messaging = this.sessionMessagingMcpProvider?.(id);
      if (messaging) mcpServers.push(messaging);
      const workspace = {
        cwd,
        mcpServers,
        ...(this.config.rootWorkingAcp ? { _meta: { threadId: id } } : {}),
      };
      const bindingChanged = !thread.nativeId || thread.accountId !== targetAccountId;
      let result: any;
      if (timing) timing.session = thread.nativeId ? "load" : "new";
      if (thread.nativeId) {
        // Sync any post-end_turn messages written to the native transcript before
        // resuming/reloading so session/resume (SkipHistory) never hides them.
        if (
          !this.active.has(id) &&
          !thread.commandWait &&
          thread.transcriptStepIndex !== undefined
        ) {
          await this.syncThreadTranscript(id);
        }
        const guard = this.replayGuard(id);
        const canResume =
          (!this.config.rootWorkingAcp || this.rootWorkingAcpResumeCheck()) &&
          clientSupportsSessionResume(entry.client.initializeResult);
        let resumed = false;
        if (canResume) {
          try {
            result = await sendPhase(timing, "sessionLoad", () =>
              entry.runtime
                ? entry.runtime.client.request(
                    "session/resume",
                    { ...workspace, sessionId: thread.nativeId },
                    90_000,
                    id,
                  )
                : entry.client.request(
                    "session/resume",
                    { ...workspace, sessionId: thread.nativeId },
                    90_000,
                  ),
            );
            guard.beginLoad(thread.detail.turns, "session/resume");
            resumed = true;
          } catch (error) {
            if (!(error instanceof RpcError && error.code === -32601)) throw error;
          }
        }
        if (!resumed) {
          guard.beginLoad(thread.detail.turns, "session/load");
          this.replaying.add(thread.nativeId);
          try {
            result = await sendPhase(timing, "sessionLoad", () =>
              entry.runtime
                ? entry.runtime.client.request(
                    "session/load",
                    { ...workspace, sessionId: thread.nativeId },
                    90_000,
                    id,
                  )
                : entry.client.request(
                    "session/load",
                    { ...workspace, sessionId: thread.nativeId },
                    90_000,
                  ),
            );
          } finally {
            this.replaying.delete(thread.nativeId);
          }
        }
      } else {
        result = await sendPhase(timing, "sessionLoad", () =>
          entry.runtime
            ? entry.runtime.client.request("session/new", workspace, 90_000, id)
            : entry.client.request("session/new", workspace, 90_000),
        );
        if (typeof result.sessionId !== "string")
          throw new Error("Antigravity did not return a session ID");
        thread.nativeId = result.sessionId;
      }
      const { defaults, options } = thread;
      const models = this.data.models;
      this.configure(thread, result);
      for (const other of this.clients.values()) {
        if (other !== entry) other.loaded.delete(id);
      }
      entry.loaded.add(id);
      thread.accountId = targetAccountId;
      resolvedEntry = entry;
      // Reopening an unchanged session only changes the in-memory loaded set.
      if (
        bindingChanged ||
        !isDeepStrictEqual(defaults, thread.defaults) ||
        models !== this.data.models ||
        !isDeepStrictEqual(options, thread.options)
      ) {
        if (this.deliveryWriter) this.deliveryBindings.add(id);
        if (!bindingInAdmission) {
          const modelsChanged = models !== this.data.models;
          await sendPhase(timing, "sessionSave", () =>
            this.saveThread(id, modelsChanged ? { models: true } : undefined),
          );
        }
      }
    })().finally(() => {
      this.loading.delete(id);
      this.loadingAccount.delete(id);
    });
    this.loading.set(id, task);
    await task;
    return resolvedEntry;
  }

  private configure(thread: StoredThread, result: any): boolean {
    const { options: oldOptions, defaults: oldDefaults } = thread;
    if (Array.isArray(result.configOptions)) thread.options = result.configOptions;
    const options = thread.options ?? [];
    const model = options.find((o) => o.category === "model" || o.id === "model");
    const effort = options.find(
      (o) => o.category === "thought_level" || /^(thought_level|thinking_level|effort)$/.test(o.id),
    );
    thread.defaults ??= {
      model: model?.currentValue ?? result.models?.currentModelId,
      reasoningEffort: effort?.currentValue,
    };
    const bindingChanged =
      !isDeepStrictEqual(oldOptions, thread.options) ||
      !isDeepStrictEqual(oldDefaults, thread.defaults);
    if (this.deliveryWriter && bindingChanged) this.deliveryBindings.add(thread.detail.summary.id);
    const values = (option: any): any[] =>
      (option?.options ?? []).flatMap((o: any) => o.options ?? [o]);
    const existingById = new Map(this.data.models.map((item) => [item.id, item]));
    const existingDefaultId = this.data.models.find((item) => item.isDefault)?.id ?? null;
    const effortValues = values(effort);
    const models: ModelOption[] = model
      ? values(model).map((o) => {
          const existing = existingById.get(o.value);
          const existingDefaultEffort =
            existing?.reasoningEfforts.find((item) => item.isDefault)?.value ?? null;
          const preserveDefaultEffort = Boolean(
            existingDefaultEffort && effortValues.some((e) => e.value === existingDefaultEffort),
          );
          const reasoningEfforts =
            o.value === model.currentValue
              ? effort
                ? effortValues.map((e) => ({
                    value: e.value,
                    description: e.name,
                    isDefault: preserveDefaultEffort
                      ? e.value === existingDefaultEffort
                      : e.value === effort.currentValue,
                  }))
                : []
              : (existing?.reasoningEfforts ?? []);
          return {
            id: o.value,
            displayName: o.name,
            description: o.description || existing?.description || "",
            isDefault: false,
            reasoningEfforts,
            serviceTiers: existing?.serviceTiers ?? [],
            supportsPersonality: existing?.supportsPersonality ?? false,
          };
        })
      : (result.models?.availableModels ?? []).map((m: any) => {
          const existing = existingById.get(m.modelId);
          return {
            id: m.modelId,
            displayName: m.name,
            description: m.description || existing?.description || "",
            isDefault: false,
            reasoningEfforts: existing?.reasoningEfforts ?? [],
            serviceTiers: existing?.serviceTiers ?? [],
            supportsPersonality: existing?.supportsPersonality ?? false,
          };
        });
    let modelsChanged = false;
    if (models.length) {
      const preferredId =
        existingDefaultId && models.some((item) => item.id === existingDefaultId)
          ? existingDefaultId
          : (model?.currentValue ?? result.models?.currentModelId ?? models[0]!.id);
      const defaultIndex = models.findIndex((item) => item.id === preferredId);
      models[defaultIndex >= 0 ? defaultIndex : 0]!.isDefault = true;
      if (JSON.stringify(this.data.models) !== JSON.stringify(models)) {
        this.data.models = models;
        this.publish({ type: "models.changed", models });
        modelsChanged = true;
      }
    }
    return bindingChanged || modelsChanged;
  }

  async settings(id: string, patch: Record<string, any>) {
    const thread = this.thread(id);
    if (
      this.changingConnection ||
      this.settingThreads.has(id) ||
      this.active.has(id) ||
      this.admissions.has(id) ||
      this.backgroundDispatches.has(id)
    )
      throw new AppError("Измените модель после завершения текущего ответа.", 409, "conflict");
    this.settingThreads.add(id);
    try {
      if (patch.collaborationMode && patch.collaborationMode !== "default")
        throw new AppError("Этот режим пока недоступен для Gemini.");
      const next: SessionSettings = { ...thread.detail.summary.settings };
      for (const key of ["model", "reasoningEffort"] as const)
        if (Object.hasOwn(patch, key)) {
          if (patch[key] === null) delete next[key];
          else next[key] = text(patch[key], key, 200);
        }
      const strictEffort =
        typeof patch.reasoningEffort === "string" && patch.reasoningEffort.length > 0;
      if (
        Object.hasOwn(patch, "model") &&
        !Object.hasOwn(patch, "reasoningEffort") &&
        next.model &&
        this.data.models.find((item) => item.id === next.model)?.reasoningEfforts.length === 0
      ) {
        delete next.reasoningEffort;
      }
      const loadedEntry = thread.accountId ? this.clients.get(thread.accountId) : undefined;
      if (loadedEntry?.loaded.has(id)) {
        this.clearRootIdleTimer(loadedEntry.accountId);
        await this.applySettings(thread, loadedEntry.client, next, strictEffort);
      }
      thread.detail.summary.settings = next;
      await this.saveThread(id, { models: true });
      this.changed(id);
      return thread.detail.summary;
    } finally {
      this.settingThreads.delete(id);
      void this.releaseIdleRootClients();
    }
  }

  private needsApplySettings(thread: StoredThread, settings: SessionSettings): boolean {
    for (const [key, category] of [
      ["model", "model"],
      ["reasoningEffort", "thought_level"],
    ] as const) {
      const value =
        key === "reasoningEffort"
          ? (settings.reasoningEffort ??
            (settings.model && settings.model !== thread.defaults?.model
              ? undefined
              : thread.defaults?.reasoningEffort))
          : (settings.model ?? thread.defaults?.model);
      if (!value) continue;
      const option = thread.options?.find((o) => o.category === category || o.id === category);
      if (option) {
        if (option.currentValue === value) continue;
        if (key === "reasoningEffort") {
          const allowed = (option.options ?? []).flatMap((o: any) => o.options ?? [o]);
          if (allowed.length > 0 && !allowed.some((o: any) => o.value === value)) continue;
        }
        return true;
      } else if (key === "model") {
        return true;
      }
    }
    return false;
  }

  private async applySettings(
    thread: StoredThread,
    client: EngineAcpClient,
    settings: SessionSettings,
    strictEffort = false,
  ) {
    for (const [key, category] of [
      ["model", "model"],
      ["reasoningEffort", "thought_level"],
    ] as const) {
      const value =
        key === "reasoningEffort"
          ? (settings.reasoningEffort ??
            (settings.model && settings.model !== thread.defaults?.model
              ? undefined
              : thread.defaults?.reasoningEffort))
          : (settings.model ?? thread.defaults?.model);
      if (!value) continue;
      const option = thread.options?.find((o) => o.category === category || o.id === category);
      if (option) {
        if (option.currentValue === value) continue;
        if (key === "reasoningEffort" && !strictEffort) {
          const allowed = (option.options ?? []).flatMap((o: any) => o.options ?? [o]);
          if (allowed.length > 0 && !allowed.some((o: any) => o.value === value)) continue;
        }
        const result = await client.request("session/set_config_option", {
          sessionId: thread.nativeId,
          configId: option.id,
          value,
        });
        this.configure(thread, result);
      } else if (key === "model")
        await client.request("session/set_model", { sessionId: thread.nativeId, modelId: value });
      else if (strictEffort)
        throw new AppError("CLI не предоставляет настройку уровня рассуждений для этой сессии.");
    }
  }

  private validateLaunchAccount(targetAccountId: string): void {
    if (this.changingAccounts.has(targetAccountId)) {
      throw new AppError("Настройки подключения меняются. Повторите попытку.", 409, "conflict");
    }
    try {
      this.accounts.resolveLaunchAccount(targetAccountId);
    } catch (error) {
      if (error instanceof GeminiAccountError)
        throw new AppError(error.code, error.message, error.statusCode);
      throw error;
    }
  }

  private async loadAndApplySettings(
    id: string,
    forcedAccountId: string | undefined,
    timing: SendTiming | undefined,
    bindingInAdmission: boolean,
  ): Promise<AccountClientEntry> {
    const thread = this.thread(id);
    const hadBinding = this.deliveryBindings.has(id);
    const savedNativeId = thread.nativeId;
    const savedAccountId = thread.accountId;
    const savedOptions = thread.options;
    const savedDefaults = thread.defaults;
    const savedModels = this.data.models;
    const entry = await this.load(id, forcedAccountId, timing, bindingInAdmission);
    if (!this.active.has(id)) {
      await sendPhase(timing, "settings", () =>
        this.applySettings(thread, entry.client, thread.detail.summary.settings),
      );
    }
    if (
      this.deliveryWriter &&
      !hadBinding &&
      savedNativeId === thread.nativeId &&
      savedAccountId === thread.accountId &&
      savedModels === this.data.models &&
      isDeepStrictEqual(savedOptions, thread.options) &&
      isDeepStrictEqual(savedDefaults, thread.defaults)
    ) {
      this.deliveryBindings.delete(id);
    }
    return entry;
  }

  send(
    id: string,
    input: QueueMessageRequest,
    queue = false,
    timing?: SendTiming,
    options?: { nonBlocking?: boolean },
  ): Promise<QueuedMessage> {
    return this.admission(id, () =>
      this.admit(id, input, queue, { timing, nonBlocking: options?.nonBlocking }),
    );
  }

  steerActive(id: string, input: QueueMessageRequest): Promise<boolean> {
    if (
      this.storageFailure ||
      !this.accepting ||
      this.closing ||
      this.changingConnection ||
      this.settingThreads.has(id) ||
      !this.data.threads[id]
    ) {
      return Promise.resolve(false);
    }
    return this.admission(id, async () => {
      if (!this.accepting || this.closing || !this.data.threads[id]) return false;
      const thread = this.thread(id);
      if (
        !this.active.has(id) ||
        thread.commandWait ||
        this.commandWaitPrompts.has(id) ||
        !thread.detail.summary.currentTurnId ||
        this.summary(id).state !== "running"
      ) {
        return false;
      }
      if (
        [...this.requests.values()].some(
          (request) =>
            request.attention.threadId === id && request.attention.kind === "commandApproval",
        )
      ) {
        return false;
      }
      const activeAccountId = this.activeAccount.get(id) ?? thread.accountId;
      const warmEntry = activeAccountId ? this.clients.get(activeAccountId) : undefined;
      if (!warmEntry?.loaded.has(id)) return false;
      await this.admit(id, input, false, { forcedAccountId: activeAccountId });
      return true;
    });
  }

  private admission<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.storageFailure) return Promise.reject(this.storageFailure);
    if (this.changingConnection || this.settingThreads.has(id) || this.closing)
      return Promise.reject(
        new AppError("Дождитесь завершения изменения настроек.", 409, "conflict"),
      );
    const previous = this.admissions.get(id) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(action);
    this.admissions.set(id, task);
    void task
      .finally(() => {
        if (this.admissions.get(id) === task) this.admissions.delete(id);
        void this.releaseIdleRootClients();
      })
      .catch(() => undefined);
    return task;
  }

  private async saveAdmission(id: string, message: QueuedMessage, projectDraftId?: string) {
    // Keep the receipt on failure so a retry can persist the same queue entry.
    this.unsavedAdmissions.add(message);
    await this.saveThread(id, projectDraftId ? { projectDraftId } : undefined);
    this.unsavedAdmissions.delete(message);
  }

  private startBackgroundDispatch(
    id: string,
    message: QueuedMessage,
    targetAccountId: string,
    timing?: SendTiming,
  ) {
    const state = {
      accountId: targetAccountId,
      messageId: message.id,
      cancelled: false,
      promise: Promise.resolve(),
    };
    const run = (async () => {
      try {
        if (this.closing || state.cancelled) return;
        const thread = this.data.threads[id];
        if (
          !thread ||
          thread.detail.summary.archived ||
          message.status !== "queued" ||
          !thread.detail.queuedMessages.includes(message)
        ) {
          return;
        }
        const effectiveAccountId = this.resolveTargetAccountId(thread);
        state.accountId = effectiveAccountId;
        const entry = await this.loadAndApplySettings(
          id,
          effectiveAccountId,
          timing,
          Boolean(this.deliveryWriter),
        );
        if (
          this.closing ||
          state.cancelled ||
          thread.detail.summary.archived ||
          message.status !== "queued" ||
          !thread.detail.queuedMessages.includes(message)
        ) {
          if (this.deliveryBindings.has(id) && !this.closing) {
            void this.saveThread(id).catch(() => this.emit("storageError"));
          }
          return;
        }
        await this.admission(id, async () => {
          if (
            this.closing ||
            state.cancelled ||
            this.active.has(id) ||
            this.commandWaitPrompts.has(id) ||
            thread.detail.summary.archived ||
            message.status !== "queued" ||
            !thread.detail.queuedMessages.includes(message)
          ) {
            if (this.deliveryBindings.has(id) && !this.closing) {
              void this.saveThread(id).catch(() => this.emit("storageError"));
            }
            return;
          }
          await this.dispatch(id, message, entry, timing);
        });
      } catch (error) {
        if (this.closing || state.cancelled) return;
        const thread = this.data.threads[id];
        if (
          thread &&
          message.status === "queued" &&
          thread.detail.queuedMessages.includes(message)
        ) {
          message.deliveryError = {
            message:
              error instanceof AppError || error instanceof GeminiAccountError
                ? error.message
                : "Не удалось запустить сессию Gemini. Повторите отправку из очереди.",
            retryable: true,
          };
          const receipt = thread.receipts[message.id];
          if (receipt) receipt.message.deliveryError = message.deliveryError;
          this.changed(id);
          await this.saveThread(id).catch(() => this.emit("storageError"));
        }
      } finally {
        timing?.dispatchFinished();
        if (this.backgroundDispatches.get(id) === state) {
          this.backgroundDispatches.delete(id);
        }
        let startedNext = false;
        if (
          !this.closing &&
          !state.cancelled &&
          !this.active.has(id) &&
          !this.commandWaitPrompts.has(id) &&
          !this.backgroundDispatches.has(id)
        ) {
          const thread = this.data.threads[id];
          if (thread && !thread.detail.summary.archived && !thread.commandWait) {
            const next = thread.detail.queuedMessages.find(
              (queued) =>
                queued.status === "queued" &&
                !queued.deliveryError &&
                !isInternalContinuationMessageId(queued.id),
            );
            const previousStillAhead =
              thread.detail.queuedMessages.includes(message) && message.status === "queued";
            if (next && next !== message && !previousStillAhead) {
              try {
                const nextAccountId = this.resolveTargetAccountId(thread);
                this.validateLaunchAccount(nextAccountId);
                this.startBackgroundDispatch(id, next, nextAccountId);
                startedNext = true;
              } catch {
                // Leave next queued if no launchable account is currently available.
              }
            }
          }
        }
        if (!this.closing && !startedNext) void this.releaseIdleRootClients();
      }
    })();
    state.promise = run;
    this.backgroundDispatches.set(id, state);
  }

  private async admit(
    id: string,
    input: QueueMessageRequest,
    queue: boolean,
    options: {
      forcedAccountId?: string;
      isContinuation?: boolean;
      commandWait?: { wait: CommandWait; exitCode?: number };
      backgroundFollowUp?: boolean;
      transientRetry?: boolean;
      timing?: SendTiming;
      nonBlocking?: boolean;
    } = {},
  ) {
    const thread = this.thread(id);
    if (!validPastedText(input, input.input)) throw new AppError("Invalid pasted input");
    const rawText = text(input.input);
    const clientId = input.clientMessageId || randomUUID();
    text(clientId, "clientMessageId", 200);
    if (
      (!options.commandWait && isWaitMessageId(clientId)) ||
      (!options.backgroundFollowUp && isBackgroundFollowUpMessageId(clientId)) ||
      (!options.transientRetry && isTransientRetryMessageId(clientId))
    )
      throw new AppError("Reserved client message ID");
    if (
      !rawText.trim() &&
      !input.pasteBlocks?.length &&
      !input.images?.length &&
      !input.files?.length
    )
      throw new AppError("Введите сообщение.");
    const hash = fingerprint([
      rawText,
      input.pasteBlocks,
      input.inlinePastes,
      input.images ?? [],
      input.files ?? [],
      queue,
    ]);
    const timing = options.timing;
    const receipt = thread.receipts[clientId];
    if (receipt) {
      if (receipt.fingerprint !== hash)
        throw new AppError("Этот ID уже использован для другого сообщения.", 409, "conflict");
      if (!this.unsavedAdmissions.has(receipt.message)) {
        timing?.validate();
        return receipt.message;
      }
    }
    const files = receipt
      ? receipt.message.files
      : await this.attachments.validate(id, input.files ?? []);
    const images = input.images ?? [];
    if (
      !Array.isArray(images) ||
      images.length > 12 ||
      images.some(
        (image) =>
          typeof image !== "string" ||
          !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image) ||
          image.length > 8 * 1024 * 1024,
      )
    )
      throw new AppError("Invalid image attachment");
    if (!this.accepting)
      throw new AppError(
        "GeminiNest перезапускается. Повторите попытку через несколько секунд.",
        503,
        "unavailable",
      );
    const targetAccountId = options.nonBlocking
      ? this.resolveTargetAccountId(thread, options.forcedAccountId)
      : undefined;
    if (targetAccountId) this.validateLaunchAccount(targetAccountId);
    timing?.validate();
    let cancelledFollowUpForUser = false;
    let quotaRecoveryCancelled = false;
    if (!options.isContinuation) {
      this.accounts.markUserWork();
      const discardedFollowUp = this.discardBackgroundFollowUp(id);
      const discardedRetry = this.discardTransientRetry(id);
      this.transientRetryAttempts.delete(id);
      if (discardedFollowUp || discardedRetry) {
        cancelledFollowUpForUser = true;
        if (
          !thread.detail.summary.currentTurnId &&
          !thread.commandWait &&
          thread.detail.summary.state === "running"
        ) {
          thread.detail.summary.state = "completed";
        }
      }
      if (
        thread.quotaRecovery &&
        ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
      ) {
        thread.quotaRecovery.state = "cancelled";
        this.rootQuotaWaiters.delete(id);
        quotaRecoveryCancelled = true;
      }
    }
    const journalAdmission = Boolean(this.deliveryWriter) && !receipt;
    let entry: AccountClientEntry | undefined;
    if (!options.nonBlocking) {
      try {
        entry = await this.loadAndApplySettings(
          id,
          options.forcedAccountId,
          timing,
          journalAdmission,
        );
      } catch (error) {
        if (cancelledFollowUpForUser) {
          this.changed(id);
          this.accountActivityChanged();
        }
        throw error;
      }
    }
    if (options.commandWait && thread.commandWait !== options.commandWait.wait)
      throw new Error("Command wait was cancelled");
    const queueBehindCommandWait = this.commandWaitPrompts.has(id);
    const message: QueuedMessage = receipt?.message ?? {
      id: clientId,
      threadId: id,
      text: rawText,
      images,
      files,
      ...pastedText(input),
      createdAt: Date.now(),
      status: "queued",
      deliveryMode: queue || queueBehindCommandWait ? "queue" : "steer",
    };
    let titleText: string | undefined;
    let clearedProject: { projectId: string; updatedAt: number; clearedAt: number } | undefined;
    const admitMessage = () => {
      if (receipt) return;
      const draftUpdatedAt = thread.detail.draft?.updatedAt;
      const projectDraft = input.projectDraft;
      thread.receipts[clientId] = { fingerprint: hash, message };
      thread.detail.queuedMessages.push(message);
      const currentDraft = thread.detail.draft;
      const clearDraft = Boolean(
        currentDraft &&
        (input.draftUpdatedAt === currentDraft.updatedAt || !draftHasContent(currentDraft)),
      );
      if (clearDraft) thread.detail.draft = null;
      if (
        projectDraft &&
        projectDraft.projectId === thread.detail.summary.projectId &&
        this.data.projectDrafts[projectDraft.projectId]?.updatedAt === projectDraft.updatedAt
      ) {
        const cleared = blankDraft();
        this.data.projectDrafts[projectDraft.projectId] = cleared;
        clearedProject = {
          projectId: projectDraft.projectId,
          updatedAt: projectDraft.updatedAt,
          clearedAt: cleared.updatedAt,
        };
      }
      if (
        !options.commandWait &&
        !options.isContinuation &&
        thread.detail.summary.title === "Новая сессия" &&
        !thread.customTitle
      ) {
        titleText = messageTitleText(message.text, message);
        thread.detail.summary.title = titleText.slice(0, 100) || "Вложения";
      }
      const hasBinding = Boolean(thread.nativeId && thread.accountId);
      return {
        kind: "enqueue" as const,
        message: message as Extract<DeliveryEntry, { kind: "enqueue" }>["message"],
        fingerprint: hash,
        ...(hasBinding
          ? {
              binding: {
                nativeId: thread.nativeId!,
                accountId: thread.accountId!,
                options: thread.options,
                defaults: thread.defaults,
              },
            }
          : {}),
        models: this.data.models,
        draftUpdatedAt:
          clearDraft &&
          typeof draftUpdatedAt === "number" &&
          Number.isSafeInteger(draftUpdatedAt) &&
          draftUpdatedAt >= 0
            ? draftUpdatedAt
            : undefined,
        projectDraft: clearedProject,
      };
    };
    if (journalAdmission) {
      await sendPhase(timing, "queueSave", () =>
        this.commitDelivery(id, () => {
          if (options.commandWait && thread.commandWait !== options.commandWait.wait) return;
          const deliveryEntry = admitMessage()!;
          thread.detail.summary.queuedMessageCount = thread.detail.queuedMessages.filter(
            (queued) => queued.deliveryMode !== "steer",
          ).length;
          const hasBinding = Boolean(deliveryEntry.binding);
          if (hasBinding) this.deliveryBindings.delete(id);
          // Quota recovery state and unbound first-turn admissions are outside the format-1 record.
          return { entry: deliveryEntry, checkpoint: quotaRecoveryCancelled || !hasBinding };
        }),
      );
    } else {
      admitMessage();
      await sendPhase(timing, "queueSave", () =>
        this.saveAdmission(id, message, clearedProject?.projectId),
      );
    }
    if (clearedProject) {
      this.publish({
        type: "projectDraft.changed",
        projectId: clearedProject.projectId,
        draft: this.data.projectDrafts[clearedProject.projectId]!,
      });
    }
    this.changed(id);
    const scheduleTitle = (ownerAccountId: string | undefined) => {
      if (titleText && this.hasTitleGenerator() && !options.isContinuation) {
        this.scheduleTitleGeneration(id, titleText, this.chooseTitleModel(), ownerAccountId);
      }
    };
    if (options.nonBlocking) {
      const effectiveAccountId = targetAccountId!;
      if (!this.active.has(id) && !queueBehindCommandWait && !this.backgroundDispatches.has(id)) {
        const warmEntry = this.clients.get(effectiveAccountId);
        const isWarmReady =
          Boolean(warmEntry?.loaded.has(id) && thread.accountId === effectiveAccountId) &&
          !this.needsApplySettings(thread, thread.detail.summary.settings);
        this.clearRootIdleTimer(effectiveAccountId);
        if (isWarmReady) {
          if (timing) timing.client = "warm";
          scheduleTitle(effectiveAccountId);
          await this.dispatch(id, message, warmEntry!, timing, options.commandWait);
        } else {
          timing?.deferDispatch();
          this.startBackgroundDispatch(id, message, effectiveAccountId, timing);
          scheduleTitle(effectiveAccountId);
        }
      } else {
        scheduleTitle(effectiveAccountId);
      }
      return message;
    }
    scheduleTitle(entry!.accountId);
    if ((!queue && !queueBehindCommandWait) || !this.active.has(id))
      await this.dispatch(id, message, entry!, timing, options.commandWait);
    return message;
  }

  private markUnknownPrompts(id: string) {
    const pending = this.journalPrompts.get(id);
    if (!pending) return;
    const { detail, receipts } = this.thread(id);
    for (const message of pending) {
      message.deliveryError = {
        message: "Доставка прервана. Сообщение автоматически повторно не отправлялось.",
        retryable: false,
      };
      const receipt = receipts[message.id];
      if (receipt) receipt.message.deliveryError = message.deliveryError;
      if (!detail.queuedMessages.includes(message)) detail.queuedMessages.push(message);
    }
    this.journalPrompts.delete(id);
  }

  private async dispatch(
    id: string,
    message: QueuedMessage,
    entry: AccountClientEntry,
    timing?: SendTiming,
    continuation?: { wait: CommandWait; exitCode?: number },
  ) {
    const commandWait = continuation?.wait;
    const thread = this.thread(id);
    const detail = thread.detail;
    if (this.unsavedAdmissions.has(message))
      await sendPhase(timing, "queueSave", () => this.saveAdmission(id, message));
    let skillPrefix = "";
    if (
      !commandWait &&
      !isInternalContinuationMessageId(message.id) &&
      message.status === "queued" &&
      detail.queuedMessages.includes(message)
    ) {
      try {
        const expanded = await expandGeminiSkill({
          input: message.text,
          cwd: detail.summary.cwd,
          configDir: this.config.configDir,
          nativeDir: this.config.nativeDir,
          overrides: this.data.skillOverrides,
        });
        if (expanded !== message.text) {
          skillPrefix = expanded.slice(0, expanded.length - message.text.length);
        }
      } catch (error) {
        if (error instanceof AppError) {
          message.deliveryError = { message: error.message, retryable: true };
          const receipt = Object.hasOwn(thread.receipts, message.id)
            ? thread.receipts[message.id]
            : undefined;
          if (receipt) receipt.message.deliveryError = message.deliveryError;
          this.changed(id);
          await this.saveThread(id).catch(() => this.emit("storageError"));
        }
        throw error;
      }
    }
    let turn: TurnView | undefined;
    let promptText = "";
    let workerContext: string | undefined;
    let disconnected = false;
    let newTurn = false;
    const journaled = Boolean(this.deliveryWriter);
    const prepare = () => {
      if (commandWait && (thread.commandWait !== commandWait || this.closing)) return;
      if (message.status !== "queued" || !detail.queuedMessages.includes(message)) return;
      if (!entry.loaded.has(id)) {
        disconnected = true;
        return;
      }
      const current = detail.turns.find(
        (candidate) => candidate.id === detail.summary.currentTurnId,
      );
      newTurn = !current;
      const startedAt = current?.startedAt ?? Date.now();
      const updatedAt = Date.now();
      const receipt = Object.hasOwn(thread.receipts, message.id)
        ? thread.receipts[message.id]
        : undefined;
      const checkpoint = this.deliveryBindings.has(id) || receipt?.message.status !== "queued";
      promptText = skillPrefix + serializePastedMessage(message.text, message);
      if (
        thread.initialWorkerContext &&
        !detail.turns.some(
          (turn) =>
            (turn.status === "inProgress" || turn.status === "completed") &&
            turn.items.some((item) => item.type === "userMessage" && item.id !== message.id),
        )
      )
        workerContext = thread.initialWorkerContext;
      turn = applyDispatchIntent(
        thread,
        message,
        current?.id ?? randomUUID(),
        startedAt,
        updatedAt,
        current,
      );
      if ([...this.requests.values()].some((request) => request.attention.threadId === id)) {
        detail.summary.state = "needsAttention";
      }
      if (journaled) {
        if (receipt) {
          receipt.message.status = "dispatching";
          delete receipt.message.deliveryError;
        }
        const pending = this.journalPrompts.get(id) ?? new Set();
        pending.add(message);
        this.journalPrompts.set(id, pending);
      }
      this.active.set(id, (this.active.get(id) ?? 0) + 1);
      if (commandWait) this.commandWaitPrompts.set(id, commandWait);
      const pendingFollowUp = this.backgroundFollowUps.get(id);
      if (pendingFollowUp) {
        this.clearBackgroundFollowUpTimer(pendingFollowUp);
        this.backgroundFollowUps.delete(id);
      }
      const pendingRetry = this.transientRetries.get(id);
      if (pendingRetry) {
        this.clearTransientRetryTimer(pendingRetry);
        this.transientRetries.delete(id);
      }
      this.clearRootIdleTimer(entry.accountId);
      this.activeAccount.set(id, entry.accountId);
      this.activeCredentialPath.set(id, entry.connection.credentialPath);
      this.transcriptWatches.delete(id);
      this.backgroundTurnIds.delete(id);
      if (newTurn) {
        this.declinedToolCalls.delete(id);
        this.replayGuard(id).beginTurn(detail.turns.slice(0, -1));
      }
      return {
        entry: {
          kind: "dispatch" as const,
          threadId: id,
          messageId: message.id,
          turnId: turn.id,
          startedAt,
          updatedAt,
        },
        checkpoint,
      };
    };
    if (journaled) {
      await sendPhase(timing, "dispatchSave", () => this.commitDelivery(id, prepare));
    } else if (prepare()) {
      try {
        await sendPhase(timing, "dispatchSave", () => this.saveThread(id));
      } catch (error) {
        message.status = "queued";
        message.deliveryError = {
          message: "Не удалось сохранить сообщение. Оно не отправлено в Gemini.",
          retryable: true,
        };
        turn!.items = turn!.items.filter((item) => item.id !== message.id);
        if (commandWait && thread.commandWait === commandWait)
          this.discardCommandWait(id, { state: "failed", reason: "storageFailed" });
        this.completePrompt(
          id,
          turn!.id,
          "failed",
          commandWait ? undefined : message.deliveryError.message,
        );
        throw error;
      }
    }
    if (disconnected)
      throw new AppError("Соединение прервано. Повторите отправку из очереди.", 409, "conflict");
    if (!turn) return;
    if (commandWait && (thread.commandWait !== commandWait || this.closing)) {
      // On shutdown keep the registered wait for restart diagnostics.
      this.journalPrompts.get(id)?.delete(message);
      if (!this.journalPrompts.get(id)?.size) this.journalPrompts.delete(id);
      detail.queuedMessages = detail.queuedMessages.filter((queued) => queued !== message);
      turn.items = turn.items.filter((item) => item.id !== message.id);
      this.completePrompt(id, turn.id, "interrupted");
      return;
    }
    if (journaled && !entry.loaded.has(id)) {
      this.markUnknownPrompts(id);
      await this.saveThread(id);
      throw new AppError(
        "Доставка прервана. Сообщение автоматически повторно не отправлялось.",
        409,
        "conflict",
      );
    }
    this.changed(id);
    let workerMemory: string | undefined;
    let deliveredWorkerMemoryHash: string | undefined;
    const kanbanStart = KANBAN_START_MESSAGE_ID.test(message.id);
    if (
      newTurn &&
      !commandWait &&
      !isInternalContinuationMessageId(message.id) &&
      this.workerTurnMemoryProvider &&
      (workerContext || this.workerSummaryProvider?.(id).workerSession)
    ) {
      const snapshot = await this.workerTurnMemoryProvider(id, detail.summary.cwd).catch(() => {
        process.stderr.write("GeminiNest: Worker memory is unavailable.\n");
        return undefined;
      });
      if (snapshot !== undefined) {
        const hash = hashWorkerMemory(snapshot);
        if (workerContext || kanbanStart) {
          deliveredWorkerMemoryHash = hash;
        } else if (hash !== thread.lastWorkerMemoryHash) {
          workerMemory = snapshot;
          deliveredWorkerMemoryHash = hash;
        }
      }
    }
    // ACP has no system-context field on session/prompt. Its user chunks are not
    // imported; the delivery journal and projection use the original message.
    if (workerContext) promptText = `${workerContext}\n\nСообщение пользователя:\n${promptText}`;
    else if (workerMemory) {
      const snapshot = workerMemory.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      promptText = `Справочные данные для текущего хода.\n<nest_worker_memory>\n${snapshot}\n</nest_worker_memory>\n\nСообщение пользователя:\n${promptText}`;
    }
    const prompt: any[] = [
      {
        type: "text",
        text: this.config.rootWorkingAcp
          ? `Requested project directory: ${JSON.stringify(detail.summary.cwd)}\n\n${promptText}`
          : promptText,
      },
    ];
    if (newTurn && (!thread.commandWait || commandWait) && !detail.summary.archived) {
      prompt.push({ type: "text", text: commandWaitHint(this.config.stateDir, turn.id) });
    }
    if (newTurn && !detail.summary.archived) {
      prompt.push({
        type: "text",
        text: this.config.rootWorkingAcp ? ROOT_ACP_IMAGE_DELIVERY_CONTEXT : IMAGE_DELIVERY_CONTEXT,
      });
    }
    for (const image of message.images ?? []) {
      const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/.exec(image)!;
      prompt.push({ type: "image", mimeType, data });
    }
    if (message.files?.length)
      prompt.push({
        type: "text",
        text:
          "Attached local files:\n" +
          JSON.stringify(message.files.map((f) => ({ name: f.name, path: f.path }))),
      });
    this.observeSend(id, entry.client, timing);
    const failedAccountId = entry.accountId;
    const failedCredentialPath = entry.connection.credentialPath;
    const turnId = turn.id;
    const settleDelivery = () => {
      const pending = this.journalPrompts.get(id);
      if (pending?.delete(message) && pending.size === 0) this.journalPrompts.delete(id);
    };
    const finalizeDispatched = () => {
      if (!commandWait && !isInternalContinuationMessageId(message.id)) {
        this.dismissPendingQuestions(id);
      }
      if (deliveredWorkerMemoryHash !== undefined)
        this.pendingWorkerMemoryHashes.set(id, deliveredWorkerMemoryHash);
      if (continuation) {
        this.discardCommandWait(id, {
          state: "exited",
          ...(continuation.exitCode !== undefined && { exitCode: continuation.exitCode }),
        });
        this.accountActivityChanged();
      }
      timing?.promptWritten();
      detail.queuedMessages = detail.queuedMessages.filter((m) => m.id !== message.id);
      this.changed(id);
    };

    if (entry.runtime) {
      const promptId = randomUUID();
      const persistedPrompt: PersistedActivePrompt = {
        promptId,
        threadId: id,
        turnId,
        messageId: message.id,
        accountId: failedAccountId,
        runtimeId: entry.runtime.runtimeId,
        credentialPath: failedCredentialPath,
        ...(commandWait ? { commandWait } : {}),
        ...(workerContext ? { clearInitialWorkerContext: true } : {}),
      };
      this.activePrompts.set(promptId, persistedPrompt);
      if (timing) this.activePromptTimings.set(promptId, timing);
      this.activePromptMessages.set(promptId, message);
      await this.persistDaemonState().catch(() => undefined);
      try {
        const started = await entry.runtime.client.startPrompt({
          promptId,
          sessionId: thread.nativeId!,
          threadId: id,
          prompt,
        });
        finalizeDispatched();
        if (started.state === "settled" && started.outcome) {
          void this.handleRemotePromptSettled(entry, promptId, started.outcome);
        }
      } catch (error) {
        this.activePrompts.delete(promptId);
        this.activePromptTimings.delete(promptId);
        this.activePromptMessages.delete(promptId);
        await this.persistDaemonState().catch(() => undefined);
        finalizeDispatched();
        settleDelivery();
        this.settlePromptFailure({
          id,
          turnId,
          thread,
          failedAccountId,
          failedCredentialPath,
          commandWait,
          error,
          timing,
        });
      }
      return;
    }

    const request = entry.client.request(
      "session/prompt",
      { sessionId: thread.nativeId, prompt },
      0,
    );
    finalizeDispatched();
    void request.then(
      async (result) => {
        settleDelivery();
        await this.settlePromptSuccess({
          id,
          turnId,
          result,
          clearInitialWorkerContext: Boolean(workerContext),
          timing,
        });
      },
      (error: unknown) => {
        settleDelivery();
        this.settlePromptFailure({
          id,
          turnId,
          thread,
          failedAccountId,
          failedCredentialPath,
          commandWait,
          error,
          timing,
        });
      },
    );
  }

  private async settlePromptSuccess(params: {
    id: string;
    turnId: string;
    result: any;
    clearInitialWorkerContext: boolean;
    timing?: SendTiming;
  }): Promise<void> {
    const { id, turnId, result, clearInitialWorkerContext, timing } = params;
    const check = this.serviceChecks.get(id);
    if (result?.stopReason === "end_turn" && check?.turnId === turnId) await check.done;
    this.completePrompt(
      id,
      turnId,
      result?.stopReason === "cancelled" ? "interrupted" : "completed",
      undefined,
      undefined,
      result?.stopReason === "end_turn",
      clearInitialWorkerContext,
    );
    timing?.stop("ended");
  }

  private settlePromptFailure(params: {
    id: string;
    turnId: string;
    thread: StoredThread;
    failedAccountId: string;
    failedCredentialPath: string | null;
    commandWait?: CommandWait;
    error: unknown;
    timing?: SendTiming;
  }): void {
    const {
      id,
      turnId,
      thread,
      failedAccountId,
      failedCredentialPath,
      commandWait,
      error,
      timing,
    } = params;
    timing?.stop("failed");
    if (
      commandWait &&
      !this.closing &&
      this.commandWaitPrompts.get(id) === commandWait &&
      this.outcomes.get(id)?.status !== "interrupted"
    )
      this.setBackgroundCommand(thread, commandWait.turnId, {
        state: "failed",
        reason: "deliveryFailed",
      });
    const failure = classifyGeminiTurnFailure(error);
    const autoSwitch = this.accounts.status().autoSwitch;
    const shouldRecover =
      !commandWait &&
      failure !== null &&
      !this.closing &&
      !thread.detail.summary.archived &&
      this.outcomes.get(id)?.status !== "interrupted";
    const transientError =
      !commandWait &&
      failure === null &&
      !this.closing &&
      !thread.detail.summary.archived &&
      this.outcomes.get(id)?.status !== "interrupted" &&
      isGeminiTransientTurnError(error)
        ? (error instanceof Error ? error.message : String(error)).trim() ||
          "Temporary Gemini API error"
        : undefined;
    this.completePrompt(
      id,
      turnId,
      "failed",
      commandWait
        ? undefined
        : shouldRecover
          ? this.quotaFailureMessage(failure, autoSwitch)
          : transientError
            ? undefined
            : "Gemini не завершил запрос. Проверьте вход, прокси и доступ к модели. Запрос автоматически не повторялся.",
      shouldRecover
        ? {
            failedAccountId,
            failedCredentialPath,
            reason: failure,
            ...(failure === "authentication" && isTerminalGeminiOAuthError(error)
              ? { terminalAuthError: true }
              : {}),
          }
        : undefined,
      false,
      false,
      transientError,
    );
  }

  private quotaFailureMessage(reason: "quota" | "authentication", autoSwitch: boolean): string {
    if (reason === "authentication") {
      return autoSwitch
        ? "Авторизация аккаунта Google истекла. Пробуем переключиться на другой аккаунт…"
        : "Авторизация аккаунта Google истекла. Выберите другой аккаунт или выполните вход заново.";
    }
    return autoSwitch
      ? "Достигнут лимит аккаунта Google. Пробуем переключиться на другой аккаунт…"
      : "Достигнут лимит аккаунта Google. Выберите другой аккаунт или включите автопереключение, чтобы продолжить.";
  }

  private observeSend(id: string, client: EngineAcpClient, timing?: SendTiming) {
    // ACP updates have a session ID but no prompt ID. A concurrent steer
    // makes attribution unsafe even if one of the sends is internal.
    this.sendObservations.get(id)?.timing.stop("overlap");
    if (!timing) return;
    timing.promptStarted();
    if ((this.active.get(id) ?? 0) > 1) {
      timing.stop("overlap");
      return;
    }
    const observation = { client, timing };
    this.sendObservations.set(id, observation);
    timing.watch(() => this.sendObservations.delete(id));
  }

  private completePrompt(
    id: string,
    turnId: string,
    status: "completed" | "failed" | "interrupted",
    error?: string,
    recovery?: TurnQuotaRecovery,
    endedNormally = false,
    clearInitialWorkerContext = false,
    transientError?: string,
  ) {
    if (!this.active.has(id) || this.thread(id).detail.summary.currentTurnId !== turnId) return;
    if (status !== "completed") {
      const existing = this.outcomes.get(id);
      if (existing?.status !== "interrupted") {
        this.outcomes.set(id, {
          status,
          error,
          ...(recovery ? { recovery } : existing?.recovery ? { recovery: existing.recovery } : {}),
          ...(transientError
            ? { transientError }
            : existing?.transientError
              ? { transientError: existing.transientError }
              : {}),
        });
      }
    }
    const count = this.active.get(id)! - 1;
    if (count > 0) this.active.set(id, count);
    else {
      const outcome = this.outcomes.get(id);
      const effectiveStatus = outcome?.status ?? status;
      const effectiveError = outcome?.error ?? error;
      const effectiveRecovery =
        effectiveStatus === "failed" ? (outcome?.recovery ?? recovery) : undefined;
      const effectiveTransientError =
        effectiveStatus === "failed" && !effectiveRecovery
          ? (outcome?.transientError ?? transientError)
          : undefined;
      this.finish(
        id,
        effectiveStatus,
        effectiveError,
        endedNormally,
        effectiveRecovery,
        clearInitialWorkerContext,
        effectiveTransientError,
      );
    }
  }

  private async handleAccountAuthFailure(
    accountId: string,
    options?: { credentialPath?: string | null; terminal?: boolean },
  ): Promise<GeminiAuthRecoveryOutcome> {
    const credentialPath =
      options && "credentialPath" in options && options.credentialPath !== undefined
        ? options.credentialPath
        : (this.clients.get(accountId)?.connection.credentialPath ??
          this.accounts.profileFor(accountId)?.credentialPath);
    const outcome = await this.accounts.invalidateAuth(accountId, {
      ...(credentialPath !== undefined ? { credentialPath } : {}),
      ...(options?.terminal ? { terminal: true } : {}),
    });
    if (outcome === "recovered" && !this.isAccountBusy(accountId)) {
      await this.resetAccountClient(accountId);
    }
    return outcome;
  }

  private trackAccountFailure(
    failure: TurnQuotaRecovery,
    model: string | undefined,
    rotate: boolean,
  ): Promise<void> {
    if (this.closedOrStopping) return Promise.resolve();
    if (failure.reason === "quota" && failure.confirmed) {
      this.accounts.markQuotaExhausted(failure.failedAccountId, model, failure.failedResetAt);
    }
    const task = (async () => {
      try {
        if (failure.reason === "authentication") {
          const outcome = await this.handleAccountAuthFailure(failure.failedAccountId, {
            credentialPath: failure.failedCredentialPath,
            terminal: failure.terminalAuthError,
          });
          if (
            outcome !== "recovered" &&
            rotate &&
            this.accounts.status().autoSwitch &&
            !this.closedOrStopping
          ) {
            await this.accounts.rotate(failure.failedAccountId, model);
          }
          return;
        }
        if (failure.confirmed) {
          if (this.config.rootWorkingAcp && !this.isAccountBusy(failure.failedAccountId)) {
            await this.releaseIdleRootClients({
              immediate: true,
              accountId: failure.failedAccountId,
              forOrdinaryCli: true,
            });
          }
          const check = await this.accounts
            .confirmQuotaExhausted(failure.failedAccountId, model)
            .catch(() => undefined);
          if (this.closedOrStopping) return;
          if (check?.authFailed) {
            await this.handleAccountAuthFailure(failure.failedAccountId, {
              credentialPath: failure.failedCredentialPath,
            });
          } else if (check?.resetAt && !failure.failedResetAt) {
            this.accounts.markQuotaExhausted(failure.failedAccountId, model, check.resetAt);
          }
          if (rotate && this.accounts.status().autoSwitch && !this.closedOrStopping) {
            await this.accounts.rotate(failure.failedAccountId, model);
          }
        } else if (rotate && this.accounts.status().autoSwitch) {
          if (this.config.rootWorkingAcp && !this.isAccountBusy(failure.failedAccountId)) {
            await this.releaseIdleRootClients({
              immediate: true,
              accountId: failure.failedAccountId,
              forOrdinaryCli: true,
            });
          }
          const check = await this.accounts
            .confirmQuotaExhausted(failure.failedAccountId, model)
            .catch(() => undefined);
          if (this.closedOrStopping) return;
          if (check?.authFailed) {
            await this.handleAccountAuthFailure(failure.failedAccountId, {
              credentialPath: failure.failedCredentialPath,
            });
          } else if (check?.exhausted && this.accounts.status().autoSwitch) {
            await this.accounts.rotate(failure.failedAccountId, model);
          }
        }
      } catch {
        // Best-effort account status update.
      }
    })().finally(() => {
      this.accountFailureTasks.delete(task);
    });
    this.accountFailureTasks.add(task);
    return task;
  }

  private async continueQuotaRecovery(
    id: string,
    recovery: StoredQuotaRecovery,
    targetAccountId: string,
  ): Promise<void> {
    const thread = this.data.threads[id];
    if (
      !thread ||
      this.closedOrStopping ||
      this.active.has(id) ||
      thread.detail.summary.archived ||
      thread.commandWait ||
      this.backgroundFollowUps.has(id) ||
      this.transientRetries.has(id) ||
      thread.quotaRecovery?.continuationId !== recovery.continuationId ||
      recovery.state !== "resuming"
    ) {
      return;
    }
    if (Object.hasOwn(thread.receipts, recovery.continuationId)) {
      recovery.state = "continued";
      delete recovery.error;
      await this.saveThread(id);
      return;
    }
    recovery.state = "continued";
    delete recovery.error;
    await this.saveThread(id);

    const continuationText =
      recovery.reason === "authentication" ? AUTH_CONTINUATION_MESSAGE : QUOTA_CONTINUATION_MESSAGE;
    try {
      await this.admission(id, () =>
        this.admit(
          id,
          { input: continuationText, clientMessageId: recovery.continuationId },
          false,
          { forcedAccountId: targetAccountId, isContinuation: true },
        ),
      );
    } catch (error) {
      if (
        !this.closedOrStopping &&
        this.data.threads[id]?.quotaRecovery?.continuationId === recovery.continuationId &&
        !Object.hasOwn(thread.receipts, recovery.continuationId)
      ) {
        recovery.state = "failed";
        recovery.error =
          error instanceof Error
            ? error.message
            : "Не удалось продолжить задачу на другом аккаунте.";
        await this.saveThread(id).catch(() => undefined);
      }
      throw error;
    }
  }

  private resumeQuotaManually(id: string, targetAccountId: string): void {
    if (this.closedOrStopping || this.manualRecoveries.has(id)) return;
    const thread = this.data.threads[id];
    const recovery = thread?.quotaRecovery;
    if (
      !thread ||
      !recovery ||
      recovery.state !== "waiting" ||
      thread.detail.summary.archived ||
      this.active.has(id) ||
      thread.commandWait ||
      this.backgroundFollowUps.has(id) ||
      this.transientRetries.has(id) ||
      targetAccountId === recovery.failedAccountId
    ) {
      return;
    }
    this.rootQuotaWaiters.delete(id);
    recovery.state = "resuming";
    const task = (async () => {
      try {
        await this.continueQuotaRecovery(id, recovery, targetAccountId);
      } catch (error) {
        if (
          !this.closedOrStopping &&
          this.data.threads[id]?.quotaRecovery?.continuationId === recovery.continuationId &&
          recovery.state === "resuming"
        ) {
          recovery.state = "failed";
          recovery.error =
            error instanceof Error
              ? error.message
              : "Не удалось продолжить задачу на другом аккаунте.";
          await this.saveThread(id).catch(() => undefined);
        }
      }
    })().finally(() => {
      if (this.manualRecoveries.get(id) === task) this.manualRecoveries.delete(id);
    });
    this.manualRecoveries.set(id, task);
  }

  private recoverQuota(id: string): void {
    if (this.closedOrStopping || this.recoveries.has(id) || this.manualRecoveries.has(id)) return;
    const thread = this.data.threads[id];
    const recovery = thread?.quotaRecovery;
    if (
      !thread ||
      !recovery ||
      thread.detail.summary.archived ||
      this.active.has(id) ||
      thread.commandWait ||
      this.backgroundFollowUps.has(id) ||
      this.transientRetries.has(id) ||
      !["pending", "waiting", "resuming"].includes(recovery.state)
    ) {
      return;
    }
    if (!this.accounts.status().autoSwitch) {
      if (recovery.state === "pending" || recovery.state === "resuming") {
        recovery.state = "waiting";
        void this.saveThread(id).catch(() => undefined);
      }
      return;
    }
    // An unconfirmed quota probe uses the ordinary CLI and the same credential lock as the working ACP.
    if (
      this.config.rootWorkingAcp &&
      !recovery.confirmed &&
      !recovery.wasWaiting &&
      recovery.reason === "quota" &&
      this.isAccountBusy(recovery.failedAccountId)
    ) {
      this.rootQuotaWaiters.add(id);
      return;
    }
    const allowed = () =>
      !this.closedOrStopping &&
      !this.active.has(id) &&
      !thread.detail.summary.archived &&
      !thread.commandWait &&
      !this.backgroundFollowUps.has(id) &&
      !this.transientRetries.has(id) &&
      !this.manualRecoveries.has(id) &&
      this.data.threads[id]?.quotaRecovery?.continuationId === recovery.continuationId &&
      ["pending", "waiting", "resuming"].includes(this.data.threads[id]!.quotaRecovery!.state);

    const pauseForManualSwitch = async () => {
      const state: StoredQuotaRecovery["state"] = recovery.state;
      if (state !== "waiting") {
        recovery.state = "waiting";
        await this.saveThread(id).catch(() => undefined);
      }
    };

    const task = (async () => {
      try {
        if (!this.accounts.status().autoSwitch) {
          await pauseForManualSwitch();
          return;
        }
        let authOutcome: GeminiAuthRecoveryOutcome | undefined;
        if (recovery.state === "pending" || (!recovery.confirmed && !recovery.wasWaiting)) {
          if (recovery.reason === "authentication") {
            authOutcome = await this.handleAccountAuthFailure(recovery.failedAccountId, {
              credentialPath: recovery.failedCredentialPath,
              terminal: recovery.terminalAuthError,
            });
            if (!allowed()) return;
          } else if (recovery.confirmed) {
            this.accounts.markQuotaExhausted(
              recovery.failedAccountId,
              recovery.model,
              recovery.failedResetAt,
            );
            if (!this.isAccountBusy(recovery.failedAccountId)) {
              if (this.config.rootWorkingAcp) {
                await this.releaseIdleRootClients({
                  immediate: true,
                  accountId: recovery.failedAccountId,
                  forOrdinaryCli: true,
                });
              }
              const check = await this.accounts
                .confirmQuotaExhausted(recovery.failedAccountId, recovery.model)
                .catch(() => undefined);
              if (!allowed()) return;
              if (check?.authFailed) {
                recovery.reason = "authentication";
                authOutcome = await this.handleAccountAuthFailure(recovery.failedAccountId, {
                  credentialPath: recovery.failedCredentialPath,
                });
                if (!allowed()) return;
              } else if (check?.resetAt && !recovery.failedResetAt) {
                recovery.failedResetAt = check.resetAt;
                this.accounts.markQuotaExhausted(
                  recovery.failedAccountId,
                  recovery.model,
                  recovery.failedResetAt,
                );
              }
            }
          } else {
            if (this.config.rootWorkingAcp && !this.isAccountBusy(recovery.failedAccountId)) {
              await this.releaseIdleRootClients({
                immediate: true,
                accountId: recovery.failedAccountId,
                forOrdinaryCli: true,
              });
            }
            const check = await this.accounts.confirmQuotaExhausted(
              recovery.failedAccountId,
              recovery.model,
            );
            if (!allowed()) return;
            if (check.authFailed) {
              recovery.reason = "authentication";
              authOutcome = await this.handleAccountAuthFailure(recovery.failedAccountId, {
                credentialPath: recovery.failedCredentialPath,
              });
              if (!allowed()) return;
            } else if (!check.exhausted) {
              recovery.state = "cancelled";
              await this.saveThread(id);
              return;
            } else {
              recovery.confirmed = true;
              if (check.resetAt) recovery.failedResetAt = check.resetAt;
            }
          }
        }
        if (!allowed()) return;
        if (!this.accounts.status().autoSwitch) {
          await pauseForManualSwitch();
          return;
        }
        recovery.state = "resuming";
        await this.saveThread(id);

        const canReuseFailed =
          authOutcome === "recovered" ||
          (recovery.wasWaiting &&
            (!recovery.failedResetAt || recovery.failedResetAt <= this.accounts.currentTime()));
        const next = await this.accounts.rotate(
          canReuseFailed ? undefined : recovery.failedAccountId,
          recovery.model,
          { refresh: !recovery.wasWaiting },
        );
        if (!allowed()) return;
        if (!this.accounts.status().autoSwitch) {
          await pauseForManualSwitch();
          return;
        }
        if (!next) {
          recovery.state = "waiting";
          recovery.wasWaiting = true;
          await this.saveThread(id);
          return;
        }
        if (
          recovery.reason === "authentication" &&
          next.id === recovery.failedAccountId &&
          !this.isAccountBusy(next.id)
        ) {
          await this.resetAccountClient(next.id);
        }
        await this.continueQuotaRecovery(id, recovery, next.id);
      } catch (error) {
        if (!allowed()) return;
        if (!this.accounts.status().autoSwitch) {
          await pauseForManualSwitch();
          return;
        }
        recovery.state = "failed";
        recovery.error =
          error instanceof Error
            ? error.message
            : "Не удалось продолжить задачу на другом аккаунте.";
        await this.saveThread(id).catch(() => undefined);
      }
    })().finally(() => {
      this.recoveries.delete(id);
    });
    this.recoveries.set(id, task);
  }

  private get closedOrStopping(): boolean {
    return this.closing || !this.accepting;
  }

  private finish(
    id: string,
    status: "completed" | "failed" | "interrupted",
    error?: string,
    endedNormally = false,
    recovery?: TurnQuotaRecovery,
    clearInitialWorkerContext = false,
    transientError?: string,
  ) {
    this.active.delete(id);
    this.commandWaitPrompts.delete(id);
    const thread = this.thread(id);
    const { detail, commandWait } = thread;
    const turnId = detail.summary.currentTurnId;
    const ownerAccountId = this.activeAccount.get(id);
    const ownerCredentialPath = this.activeCredentialPath.has(id)
      ? this.activeCredentialPath.get(id)
      : ownerAccountId
        ? (this.clients.get(ownerAccountId)?.connection.credentialPath ??
          this.accounts.profileFor(ownerAccountId)?.credentialPath)
        : undefined;
    this.activeAccount.delete(id);
    this.activeCredentialPath.delete(id);
    this.outcomes.delete(id);
    const prevFollowUpChain = this.backgroundFollowUpChains.get(id);
    this.backgroundFollowUpChains.delete(id);
    const declinedToolCallIds = new Set(this.declinedToolCalls.get(id));
    this.declinedToolCalls.delete(id);
    for (const { attention } of this.requests.values()) {
      if (attention.kind === "commandApproval" && attention.threadId === id && attention.itemId) {
        declinedToolCallIds.add(attention.itemId);
      }
    }
    const threadTools: any[] = [];
    for (const [key, value] of this.tools.entries()) {
      if (key.startsWith(`${id}:`)) {
        threadTools.push(value);
        this.tools.delete(key);
      }
    }
    const turn = detail.turns.find((t) => t.id === turnId);
    const hadInProgressTool = Boolean(
      turn?.items.some((item) => item.type === "tool" && item.status === "inProgress"),
    );
    const flushedPending = this.replayGuard(id).flushPending();
    if (turn) {
      for (const flushed of flushedPending) {
        this.appendTextToTurn(turn, flushed.type, flushed.text);
      }
    }
    let resolvedCommandWaitToolCallId: string | undefined;
    if (!this.closing && commandWait && commandWait.turnId === turnId) {
      const awaitingApproval = [...this.requests.values()].some(
        ({ attention }) =>
          attention.kind === "commandApproval" &&
          attention.threadId === id &&
          attention.itemId === commandWait.toolCallId,
      );
      if (status === "completed" && endedNormally && !awaitingApproval) {
        // In antigravity 1.5.15+, session/prompt stays open until non-daemon
        // background tasks finish and delivers <SYSTEM_MESSAGE> inside the same
        // turn. If the exit marker already exists before end_turn, the command
        // already finished during the active turn — avoid duplicate continuation.
        const exitedDuringTurn =
          !commandWait.service &&
          readCommandExitSync(this.config.stateDir, commandWait) !== undefined;
        if (exitedDuringTurn) {
          resolvedCommandWaitToolCallId = commandWait.toolCallId;
          this.discardCommandWait(id);
        } else {
          // Antigravity reports the same in_progress state before approval and
          // when a command has only just started. A successful end_turn without
          // a terminal tool result is where Nest takes over waiting.
          const startedAt = Date.now();
          commandWait.expiresAt = startedAt + commandWaitDurationMs;
          this.setBackgroundCommand(thread, commandWait.turnId, { state: "waiting" }, startedAt);
          this.scheduleCommandWaits();
        }
      } else {
        this.discardCommandWait(id, { state: "cancelled" });
      }
    }
    const commandWaiting = thread.commandWait?.expiresAt !== undefined;
    let waitingWarning: TurnQuotaRecovery | undefined;
    let transientErrorDetail: string | undefined =
      status === "failed" && !recovery ? transientError : undefined;
    if (
      status === "completed" &&
      endedNormally &&
      !this.closing &&
      !detail.summary.archived &&
      turn &&
      ownerAccountId
    ) {
      const lastAgent = [...turn.items].reverse().find((i) => i.type === "agentMessage");
      const warning =
        lastAgent && lastAgent.type === "agentMessage"
          ? classifyGeminiWarningMessage(lastAgent.text, this.accounts.currentTime())
          : null;
      if (warning) {
        const warningInfo: TurnQuotaRecovery = {
          failedAccountId: ownerAccountId,
          ...(ownerCredentialPath !== undefined
            ? { failedCredentialPath: ownerCredentialPath }
            : {}),
          reason: warning.reason,
          ...(warning.reason === "authentication" &&
          lastAgent?.type === "agentMessage" &&
          isTerminalGeminiOAuthError(lastAgent.text)
            ? { terminalAuthError: true }
            : {}),
          confirmed: true,
          ...(warning.resetAt !== undefined ? { failedResetAt: warning.resetAt } : {}),
        };
        if (commandWaiting) {
          waitingWarning = warningInfo;
        } else {
          status = "failed";
          error = this.quotaFailureMessage(warning.reason, this.accounts.status().autoSwitch);
          recovery = warningInfo;
        }
      } else if (lastAgent && lastAgent.type === "agentMessage") {
        const transientWarning = classifyGeminiTransientWarningMessage(lastAgent.text);
        if (transientWarning) {
          transientErrorDetail = transientWarning.summary;
        }
      }
    }
    if (
      transientErrorDetail &&
      !this.closedOrStopping &&
      !detail.summary.archived &&
      !commandWaiting &&
      !waitingWarning &&
      !recovery &&
      turn &&
      ownerAccountId
    ) {
      const scheduled = this.scheduleTransientRetry(
        id,
        turn.id,
        ownerAccountId,
        transientErrorDetail,
      );
      if (!scheduled) {
        this.transientRetryAttempts.delete(id);
        status = "failed";
        error = this.transientFailureMessage(transientErrorDetail);
      }
    } else if (transientErrorDetail) {
      this.transientRetryAttempts.delete(id);
      if (!commandWaiting && status === "completed") {
        status = "failed";
        error = this.transientFailureMessage(transientErrorDetail);
      } else if (status === "failed" && !error) {
        error = this.transientFailureMessage(transientErrorDetail);
      }
    } else if (status === "completed" && endedNormally && !waitingWarning && !recovery) {
      this.transientRetryAttempts.delete(id);
    }
    const hasQueuedUserMessages = detail.queuedMessages.some(
      (m) => m.status === "queued" && !m.deliveryError && !isInternalContinuationMessageId(m.id),
    );
    if (
      status === "completed" &&
      endedNormally &&
      !this.closedOrStopping &&
      !detail.summary.archived &&
      !thread.commandWait &&
      !waitingWarning &&
      !recovery &&
      !transientErrorDetail &&
      !hasQueuedUserMessages &&
      turn &&
      ownerAccountId &&
      this.clients.get(ownerAccountId)?.loaded.has(id)
    ) {
      const pendingTasks = detectUnfinishedBackgroundTasks(
        resolvedCommandWaitToolCallId
          ? threadTools.filter((tool) => tool?.toolCallId !== resolvedCommandWaitToolCallId)
          : threadTools,
        { declinedToolCallIds },
      );
      if (pendingTasks.length > 0) {
        this.scheduleBackgroundFollowUp(
          id,
          turn.id,
          ownerAccountId,
          pendingTasks,
          prevFollowUpChain,
        );
      }
    }
    const transientRetrying = this.transientRetries.has(id);
    const waiting = commandWaiting || this.backgroundFollowUps.has(id) || transientRetrying;
    if (clearInitialWorkerContext && status === "completed") {
      thread.initialWorkerContext = null;
    }
    const deliveredWorkerMemoryHash = this.pendingWorkerMemoryHashes.get(id);
    this.pendingWorkerMemoryHashes.delete(id);
    if (deliveredWorkerMemoryHash !== undefined && status === "completed") {
      thread.lastWorkerMemoryHash = deliveredWorkerMemoryHash;
    }
    this.sendObservations.get(id)?.timing.stop(status === "completed" ? "ended" : "failed");
    if (turn) {
      turn.status = status;
      turn.completedAt = Date.now();
      turn.durationMs = turn.startedAt ? turn.completedAt - turn.startedAt : null;
      turn.progress = { ...turn.progress, explanation: null };
      for (const item of turn.items)
        if (item.status === "inProgress")
          item.status = status === "completed" ? "completed" : "failed";
      const last = [...turn.items].reverse().find((i) => i.type === "agentMessage");
      if (last && last.type === "agentMessage") {
        last.phase = "final_answer";
        detail.summary.preview = last.text.slice(0, 240);
      }
      if (error)
        turn.items.push({ type: "error", id: randomUUID(), status: "failed", message: error });
    }
    detail.summary.state = waiting ? "running" : status;
    detail.summary.currentTurnId = null;
    detail.summary.updatedAt = Date.now();
    if (!waiting) {
      detail.summary.unread = true;
      detail.summary.unseen = true;
    }
    const pendingRecovery =
      !waiting && !this.closing && !detail.summary.archived && status === "failed" && turnId
        ? recovery
        : undefined;
    if (pendingRecovery) {
      const autoSwitch = this.accounts.status().autoSwitch;
      thread.quotaRecovery = {
        continuationId: randomUUID(),
        failedAccountId: pendingRecovery.failedAccountId,
        ...(pendingRecovery.failedCredentialPath !== undefined
          ? { failedCredentialPath: pendingRecovery.failedCredentialPath }
          : {}),
        failedTurnId: turnId!,
        reason: pendingRecovery.reason,
        ...(pendingRecovery.terminalAuthError ? { terminalAuthError: true } : {}),
        model: thread.detail.summary.settings.model,
        state: autoSwitch ? "pending" : "waiting",
        ...(pendingRecovery.confirmed ? { confirmed: true } : {}),
        ...(pendingRecovery.failedResetAt !== undefined
          ? { failedResetAt: pendingRecovery.failedResetAt }
          : {}),
      };
    }
    this.clearSchedule(id);
    this.clearRequests(id);
    this.changed(id);
    this.accountActivityChanged();
    if (
      status === "completed" &&
      endedNormally &&
      !this.closing &&
      !transientRetrying &&
      turn &&
      thread.nativeId &&
      !thread.commandWait &&
      !detail.summary.archived
    ) {
      const watchTtlMs = hasBackgroundToolActivity(turn, threadTools, hadInProgressTool)
        ? TRANSCRIPT_WATCH_BACKGROUND_MS
        : TRANSCRIPT_WATCH_DEFAULT_MS;
      void this.startTranscriptWatch(id, turn.id, watchTtlMs);
    }
    if (
      ownerAccountId &&
      !this.accounts.status().accounts.some((a) => a.id === ownerAccountId) &&
      !this.isAccountBusy(ownerAccountId)
    ) {
      void this.resetAccountClient(ownerAccountId).catch(() => undefined);
    }
    let waitingAccountTask: Promise<void> | undefined;
    if (pendingRecovery) {
      if (thread.quotaRecovery?.state === "pending") {
        this.recoverQuota(id);
      } else if (thread.quotaRecovery?.state === "waiting") {
        this.trackAccountFailure(pendingRecovery, thread.detail.summary.settings.model, false);
      }
    } else if (waitingWarning) {
      waitingAccountTask = this.trackAccountFailure(
        waitingWarning,
        thread.detail.summary.settings.model,
        this.accounts.status().autoSwitch,
      );
    } else if (waiting && status === "failed" && recovery) {
      waitingAccountTask = this.trackAccountFailure(
        recovery,
        thread.detail.summary.settings.model,
        this.accounts.status().autoSwitch,
      );
    }
    const completion =
      !transientRetrying &&
      turn?.completedAt != null &&
      this.workerSummaryProvider?.(id).workerCompletionNotification !== undefined
        ? this.onWorkerCompletion?.(id, {
            id: turn.id,
            completedAt: turn.completedAt,
            completed: !waiting && status === "completed",
            inputIds: turn.items.filter((item) => item.type === "userMessage").map(({ id }) => id),
          })
        : undefined;
    const saved = completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id);
    const afterAccount = waitingAccountTask ? saved.then(() => waitingAccountTask) : saved;
    void afterAccount
      .then(async () => {
        if (status !== "completed" || transientRetrying || this.closing) return;
        const next = detail.queuedMessages.find(
          (m) =>
            m.status === "queued" && !m.deliveryError && !isInternalContinuationMessageId(m.id),
        );
        if (next && !this.active.has(id)) await this.sendQueued(id, next.id, true);
      })
      .catch(() => this.emit("storageError"));
  }

  private replayGuard(id: string): SessionReplayGuard {
    let guard = this.replayGuards.get(id);
    if (!guard) {
      guard = new SessionReplayGuard();
      this.replayGuards.set(id, guard);
    }
    return guard;
  }

  private appendTextToTurn(
    turn: TurnView,
    type: "agentMessage" | "reasoning",
    chunk: string,
    completed = false,
  ) {
    let item = turn.items.at(-1);
    if (item?.type !== type) {
      item = {
        id: randomUUID(),
        type,
        status: completed ? "completed" : "inProgress",
        text: "",
        images: [],
        timestamp: Date.now(),
        phase: type === "agentMessage" ? (completed ? "final_answer" : "commentary") : null,
      };
      turn.items.push(item);
    }
    if (item.type === "agentMessage" || item.type === "reasoning") {
      item.text += chunk;
    }
  }

  private activePlanStep(steps: TurnPlanStep[]): string | null {
    return steps.find((step) => step.status === "inProgress")?.step.trim() || null;
  }

  private applyPlanSteps(turn: TurnView, steps: TurnPlanStep[], timestamp = Date.now()): boolean {
    const normalizedSteps = steps.map((step) => ({ ...step }));
    const id = `${turn.id}:plan`;
    const existingIndex = turn.items.findIndex((item) => item.id === id);
    const existing = existingIndex >= 0 ? turn.items[existingIndex] : undefined;
    const status: "inProgress" | "completed" =
      turn.status === "inProgress" ? "inProgress" : "completed";
    const sameSteps =
      existing?.type === "planChecklist" &&
      planStepsSignature(existing.steps) === planStepsSignature(normalizedSteps);

    turn.progress = { ...turn.progress, steps: normalizedSteps };

    if (normalizedSteps.length === 0) {
      if (existingIndex >= 0) {
        turn.items.splice(existingIndex, 1);
        return true;
      }
      return false;
    }

    if (sameSteps && existing?.type === "planChecklist") {
      if (existing.status !== status) {
        turn.items[existingIndex] = { ...existing, status };
      }
      return false;
    }

    if (existingIndex >= 0) turn.items.splice(existingIndex, 1);
    turn.items.push({
      type: "planChecklist",
      id,
      status,
      explanation: null,
      steps: normalizedSteps,
      timestamp,
      afterItemId: turn.items.at(-1)?.id ?? null,
    });
    return true;
  }

  private activeToolProgressExplanation(id: string, excludeToolCallId?: string): string | null {
    const prefix = `${id}:`;
    let latest: string | null = null;
    for (const [key, tool] of this.tools.entries()) {
      if (!key.startsWith(prefix) || key.startsWith(`${id}:bg:`)) continue;
      if (excludeToolCallId && tool?.toolCallId === excludeToolCallId) continue;
      if (isUpdateStepsTool(tool)) continue;
      if (tool?.status === "completed" || tool?.status === "failed") continue;
      const explanation = formatToolProgressExplanation(tool);
      if (explanation) latest = explanation;
    }
    return latest;
  }

  private updateTurnProgressForTool(id: string, turn: TurnView, tool: any, sessionUpdate: string) {
    if (turn.status !== "inProgress") return;
    const isTerminal = tool?.status === "completed" || tool?.status === "failed";
    const isRunningStartOrUpdate =
      !isTerminal &&
      (sessionUpdate === "tool_call" ||
        (sessionUpdate === "tool_call_update" && tool?.status === "in_progress"));
    if (isRunningStartOrUpdate) {
      const explanation = formatToolProgressExplanation(tool);
      if (explanation) {
        turn.progress = { ...turn.progress, explanation };
      }
      return;
    }
    if (isTerminal) {
      const nextExplanation =
        this.activeToolProgressExplanation(id, tool?.toolCallId) ??
        this.activePlanStep(turn.progress.steps);
      turn.progress = { ...turn.progress, explanation: nextExplanation };
    }
  }

  private ensureBackgroundTurn(thread: StoredThread, timestamp = Date.now()): TurnView {
    const id = thread.detail.summary.id;
    const existingId = this.backgroundTurnIds.get(id);
    if (existingId) {
      const index = thread.detail.turns.findIndex((candidate) => candidate.id === existingId);
      if (index >= 0) {
        const current = thread.detail.turns[index]!;
        // DeliverySnapshot caches finished turns by object identity.
        const cloned: TurnView = {
          ...current,
          progress: {
            ...current.progress,
            steps: current.progress.steps.map((step) => ({ ...step })),
          },
          items: current.items.map((item) => ({ ...item })),
          completedAt: timestamp,
          durationMs: current.startedAt ? Math.max(0, timestamp - current.startedAt) : null,
        };
        thread.detail.turns[index] = cloned;
        return cloned;
      }
    }
    const turn: TurnView = {
      id: randomUUID(),
      status: "completed",
      startedAt: timestamp,
      completedAt: timestamp,
      durationMs: 0,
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
    thread.detail.turns.push(turn);
    this.backgroundTurnIds.set(id, turn.id);
    return turn;
  }

  private finalizeBackgroundTurnSummary(thread: StoredThread, turn: TurnView, markUnread = true) {
    let lastAgentIndex = -1;
    for (let i = 0; i < turn.items.length; i++) {
      if (turn.items[i]!.type === "agentMessage") lastAgentIndex = i;
    }
    for (let i = 0; i < turn.items.length; i++) {
      const item = turn.items[i]!;
      if (item.type === "agentMessage") {
        item.phase = i === lastAgentIndex ? "final_answer" : "commentary";
      }
    }
    if (lastAgentIndex >= 0) {
      const last = turn.items[lastAgentIndex]!;
      if (last.type === "agentMessage") {
        thread.detail.summary.preview = last.text.slice(0, 240);
      }
    }
    thread.detail.summary.updatedAt = Date.now();
    if (markUnread) {
      thread.detail.summary.unread = true;
      thread.detail.summary.unseen = true;
    }
  }

  private applyIdleUpdate(thread: StoredThread, update: any) {
    if (!thread.detail.turns.length || thread.detail.summary.archived) return;
    const id = thread.detail.summary.id;
    const guard = this.replayGuard(id);
    const turn = this.ensureBackgroundTurn(thread);
    let updated = false;
    if (
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk") &&
      update.content?.type === "text" &&
      typeof update.content.text === "string" &&
      update.content.text.length > 0
    ) {
      const type = update.sessionUpdate === "agent_message_chunk" ? "agentMessage" : "reasoning";
      const mergedIntoLast = turn.items.at(-1)?.type === type;
      this.appendTextToTurn(turn, type, update.content.text, true);
      guard.recordSyncedPostTurnText(type, update.content.text, mergedIntoLast);
      updated = true;
    } else if (
      (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
      typeof update.toolCallId === "string" &&
      update.toolCallId
    ) {
      const key = `${id}:bg:${update.toolCallId}`;
      const previous = this.tools.get(key);
      const tool = { ...previous, ...update };
      this.tools.set(key, tool);
      const parsedUpdateSteps = isUpdateStepsTool(tool) ? parseUpdateSteps(tool.rawInput) : null;
      if (parsedUpdateSteps !== null) {
        const staleToolIndex = turn.items.findIndex(
          (candidate) => candidate.type === "tool" && candidate.id === update.toolCallId,
        );
        if (staleToolIndex >= 0) turn.items.splice(staleToolIndex, 1);
        this.applyPlanSteps(turn, parsedUpdateSteps);
        if (!previous) {
          guard.recordSyncedPostTurnItems([
            { kind: "tool", toolCallId: update.toolCallId, name: tool.name },
          ]);
        }
        guard.recordHiddenToolCall(update.toolCallId);
      } else {
        const item = toToolActivityItem(tool);
        const index = turn.items.findIndex((candidate) => candidate.id === item.id);
        if (index < 0) {
          turn.items.push(item);
          guard.recordSyncedPostTurnItems([{ kind: "tool", toolCallId: update.toolCallId }]);
        } else {
          turn.items[index] = item;
        }
      }
      updated = true;
    } else if (update.sessionUpdate === "plan") {
      const steps = parseUpdateSteps(update.entries);
      if (steps !== null) {
        this.applyPlanSteps(turn, steps);
        updated = true;
      }
    }
    if (updated) {
      if (this.backgroundFollowUps.has(id)) {
        this.finalizeBackgroundTurnSummary(thread, turn, false);
        if (update.sessionUpdate === "agent_message_chunk") {
          this.scheduleBackgroundIdleSettle(id);
        } else {
          this.deferBackgroundFollowUp(id);
        }
      } else {
        this.finalizeBackgroundTurnSummary(thread, turn, true);
      }
      this.schedule(id);
    }
  }

  private isThreadClientConnected(id: string): boolean {
    const thread = this.data.threads[id];
    if (!thread?.accountId) return false;
    return Boolean(this.clients.get(thread.accountId)?.loaded.has(id));
  }

  private async startTranscriptWatch(id: string, originTurnId: string, ttlMs: number) {
    const thread = this.data.threads[id];
    if (
      this.closing ||
      !thread?.nativeId ||
      this.active.has(id) ||
      thread.commandWait ||
      thread.detail.summary.archived ||
      !this.isThreadClientConnected(id)
    ) {
      return;
    }
    const info = await statNativeTranscript(this.config.nativeDir, thread.nativeId);
    if (
      this.closing ||
      this.active.has(id) ||
      thread.commandWait ||
      thread.detail.summary.archived ||
      thread.detail.turns.at(-1)?.id !== originTurnId ||
      !this.isThreadClientConnected(id)
    ) {
      return;
    }
    let lastStatKey: string | undefined;
    if (info) {
      const steps = await readTranscriptSteps(info.path);
      if (
        this.closing ||
        this.active.has(id) ||
        thread.commandWait ||
        thread.detail.turns.at(-1)?.id !== originTurnId
      ) {
        return;
      }
      const originTurn = thread.detail.turns.find((candidate) => candidate.id === originTurnId);
      if (originTurn) {
        const watermark = computeTurnWatermark(steps, originTurn, thread.transcriptStepIndex);
        if (watermark !== undefined && watermark !== thread.transcriptStepIndex) {
          thread.transcriptStepIndex = watermark;
          const saveWatermark = () => {
            if (!this.closing) void this.saveThread(id).catch(() => this.emit("storageError"));
          };
          if (this.stagingCheckpoint)
            void this.stagingCheckpoint.done.then(saveWatermark, () => undefined);
          else saveWatermark();
        }
        // Immediately sync if a fast background completion already landed after end_turn.
        if (thread.transcriptStepIndex !== undefined) {
          const { nextWatermark, plannerSteps } = extractPostTurnSteps(
            steps,
            thread.transcriptStepIndex,
            originTurn,
          );
          if (plannerSteps.length > 0) {
            thread.transcriptStepIndex = nextWatermark;
            await this.applyTranscriptSteps(id, plannerSteps);
          } else if (nextWatermark !== thread.transcriptStepIndex) {
            thread.transcriptStepIndex = nextWatermark;
          }
        }
      }
      lastStatKey = `${info.mtimeMs}:${info.size}`;
    }
    this.transcriptWatches.set(id, {
      originTurnId,
      expiresAt: Date.now() + ttlMs,
      lastStatKey,
    });
    this.scheduleTranscriptWatches();
  }

  private scheduleTranscriptWatches() {
    if (this.closing || this.transcriptWatchTimer || !this.transcriptWatches.size) return;
    this.transcriptWatchTimer = setTimeout(() => {
      this.transcriptWatchTimer = undefined;
      void this.pollTranscriptWatches().finally(() => {
        if (!this.closing && this.transcriptWatches.size) this.scheduleTranscriptWatches();
      });
    }, this.transcriptPollMs);
    this.transcriptWatchTimer.unref?.();
  }

  private async pollTranscriptWatches() {
    const now = Date.now();
    const tasks: Array<Promise<void>> = [];
    for (const [id, watch] of [...this.transcriptWatches.entries()]) {
      const thread = this.data.threads[id];
      if (
        this.closing ||
        !thread?.nativeId ||
        now >= watch.expiresAt ||
        this.active.has(id) ||
        thread.commandWait ||
        thread.detail.summary.archived ||
        !this.isThreadClientConnected(id)
      ) {
        this.transcriptWatches.delete(id);
        continue;
      }
      if (watch.checking) continue;
      const check = (async () => {
        const info = await statNativeTranscript(this.config.nativeDir, thread.nativeId);
        if (!info || this.closing || this.active.has(id) || thread.commandWait) return;
        const statKey = `${info.mtimeMs}:${info.size}`;
        if (statKey === watch.lastStatKey) return;
        watch.lastStatKey = statKey;
        await this.syncThreadTranscript(id, watch.originTurnId);
      })()
        .catch(() => undefined)
        .finally(() => {
          if (this.transcriptWatches.get(id) === watch) watch.checking = undefined;
        });
      watch.checking = check;
      tasks.push(check);
    }
    if (tasks.length) await Promise.allSettled(tasks);
  }

  private async syncThreadTranscript(id: string, originTurnId?: string) {
    const thread = this.data.threads[id];
    if (
      this.closing ||
      !thread?.nativeId ||
      this.active.has(id) ||
      thread.commandWait ||
      thread.detail.summary.archived
    ) {
      return;
    }
    const info = await statNativeTranscript(this.config.nativeDir, thread.nativeId);
    if (!info) return;
    const steps = await readTranscriptSteps(info.path);
    if (!steps.length || this.closing || this.active.has(id) || thread.commandWait) return;
    const originTurn = originTurnId
      ? thread.detail.turns.find((candidate) => candidate.id === originTurnId)
      : thread.detail.turns.at(-1);
    if (thread.transcriptStepIndex === undefined) {
      if (!originTurn) return;
      const watermark = computeTurnWatermark(steps, originTurn);
      if (watermark === undefined) return;
      thread.transcriptStepIndex = watermark;
    }
    const { nextWatermark, plannerSteps } = extractPostTurnSteps(
      steps,
      thread.transcriptStepIndex,
      originTurn,
    );
    if (nextWatermark !== thread.transcriptStepIndex) {
      thread.transcriptStepIndex = nextWatermark;
    }
    if (plannerSteps.length > 0) {
      await this.applyTranscriptSteps(id, plannerSteps);
    }
  }

  private async applyTranscriptSteps(id: string, plannerSteps: TranscriptPlannerStep[]) {
    const thread = this.data.threads[id];
    if (!thread || this.closing || this.active.has(id)) return;
    const firstTs = plannerSteps[0]?.createdAtMs ?? Date.now();
    const lastTs = plannerSteps.at(-1)?.createdAtMs ?? firstTs;
    const turn = this.ensureBackgroundTurn(thread, lastTs);
    if (!turn.items.length) {
      turn.startedAt = firstTs;
      turn.durationMs = Math.max(0, lastTs - firstTs);
    }
    const syncedForReplay: SyncedReplayItem[] = [];
    for (const step of plannerSteps) {
      if (step.thinking) {
        turn.items.push({
          id: randomUUID(),
          type: "reasoning",
          status: "completed",
          text: step.thinking,
          images: [],
          timestamp: step.createdAtMs,
          phase: null,
        });
        syncedForReplay.push({ kind: "reasoning", text: step.thinking, fromTranscript: true });
      }
      for (const tc of step.toolCalls) {
        const parsedSteps = isUpdateStepsTool(tc.name) ? parseUpdateSteps(tc.args) : null;
        if (parsedSteps !== null) {
          this.applyPlanSteps(turn, parsedSteps, step.createdAtMs);
          syncedForReplay.push({
            kind: "tool",
            name: tc.name,
            rawInputJson: tc.rawInputJson,
            fromTranscript: true,
          });
          continue;
        }
        const item = toToolActivityItem({
          toolCallId: randomUUID(),
          name: tc.name,
          title: tc.name,
          status: "completed",
          rawInput: tc.args,
        });
        turn.items.push(item);
        syncedForReplay.push({
          kind: "tool",
          name: tc.name,
          rawInputJson: tc.rawInputJson,
          fromTranscript: true,
        });
      }
      if (step.content) {
        turn.items.push({
          id: randomUUID(),
          type: "agentMessage",
          status: "completed",
          text: step.content,
          images: [],
          timestamp: step.createdAtMs,
          phase: "final_answer",
        });
        syncedForReplay.push({ kind: "agentMessage", text: step.content, fromTranscript: true });
      }
    }
    if (!syncedForReplay.length) return;
    this.replayGuard(id).recordSyncedPostTurnItems(syncedForReplay);
    const lastStep = plannerSteps.at(-1);
    const hasFinalTranscriptAnswer = Boolean(
      lastStep && lastStep.content.trim().length > 0 && lastStep.toolCalls.length === 0,
    );
    let completion: Promise<void> | undefined;
    if (this.backgroundFollowUps.has(id)) {
      if (hasFinalTranscriptAnswer) {
        this.finalizeBackgroundTurnSummary(thread, turn, true);
        completion = this.completeBackgroundFollowUp(id, turn);
      } else {
        this.finalizeBackgroundTurnSummary(thread, turn, false);
        this.deferBackgroundFollowUp(id);
      }
    } else {
      this.finalizeBackgroundTurnSummary(thread, turn, true);
    }
    this.changed(id);
    await (completion ? completion.then(() => this.saveThread(id)) : this.saveThread(id)).catch(
      () => this.emit("storageError"),
    );
  }

  private update(params: any, client: EngineAcpClient) {
    const thread = Object.values(this.data.threads).find((t) => t.nativeId === params.sessionId);
    if (!thread) return;
    const update = params.update;
    const id = thread.detail.summary.id;
    const guard = this.replayGuard(id);
    if (this.replaying.has(params.sessionId)) {
      guard.observeReplay(update);
      return;
    }
    const observation = this.sendObservations.get(id);
    const isActivityUpdate =
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update";
    if (!isActivityUpdate && observation?.client === client) {
      observation.timing.update(false);
    }
    let metaChanged = false;
    if (update.sessionUpdate === "config_option_update") {
      metaChanged = this.configure(thread, update) || metaChanged;
    }
    // ACP sees worker startup instructions as part of the prompt. Worker titles
    // come from the original composer message at admission.
    if (
      update.sessionUpdate === "session_info_update" &&
      update.title &&
      !thread.customTitle &&
      !thread.generatedTitle &&
      !this.workerSummaryProvider?.(id).workerSession
    ) {
      const nextTitle = String(update.title).slice(0, 200);
      if (thread.detail.summary.title !== nextTitle) {
        thread.detail.summary.title = nextTitle;
        if (this.deliveryWriter) this.checkpointThreads.set(id, Symbol());
        metaChanged = true;
      }
    }
    const turn = thread.detail.turns.find((t) => t.id === thread.detail.summary.currentTurnId);
    if (isActivityUpdate) {
      const decision = guard.handleUpdate(update, Boolean(turn));
      if (decision.action === "drop_replay" || decision.action === "buffer_replay") {
        return;
      }
      if (decision.action === "update_prior_tool") {
        const priorTurn = thread.detail.turns[decision.turnIndex];
        if (priorTurn && priorTurn.items[decision.itemIndex]) {
          // Clone finished TurnView so DeliverySnapshot cache is invalidated.
          const updatedItems = [...priorTurn.items];
          updatedItems[decision.itemIndex] = decision.item;
          const updatedTurn: TurnView = { ...priorTurn, items: updatedItems };
          thread.detail.turns[decision.turnIndex] = updatedTurn;
          this.publish({
            type: "turn.replaced",
            threadId: id,
            turn: publicTurn(updatedTurn),
          });
          void this.saveThread(id).catch(() => this.emit("storageError"));
        }
        return;
      }
      if (!turn) {
        this.applyIdleUpdate(thread, update);
        return;
      }
      if (observation?.client === client) {
        observation.timing.update(
          update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk" ||
            update.sessionUpdate === "tool_call",
        );
      }
      if (decision.flush?.length) {
        for (const flushed of decision.flush) {
          this.appendTextToTurn(turn, flushed.type, flushed.text);
        }
      }
    } else if (!turn) {
      if (update.sessionUpdate === "plan") {
        const decision = guard.handleUpdate(update, false);
        if (decision.action === "accept") {
          this.applyIdleUpdate(thread, update);
          return;
        }
      }
      if (metaChanged) this.schedule(id);
      return;
    }
    if (["agent_message_chunk", "agent_thought_chunk"].includes(update.sessionUpdate)) {
      const type = update.sessionUpdate === "agent_message_chunk" ? "agentMessage" : "reasoning";
      if (update.content?.type === "text") {
        this.appendTextToTurn(turn, type, update.content.text);
      }
    } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
      const key = `${id}:${update.toolCallId}`;
      const previous = this.tools.get(key);
      const tool = { ...previous, ...update };
      const parsedUpdateSteps = isUpdateStepsTool(tool) ? parseUpdateSteps(tool.rawInput) : null;
      if (parsedUpdateSteps !== null) {
        this.tools.set(key, tool);
        if (typeof tool.toolCallId === "string" && tool.toolCallId) {
          guard.recordHiddenToolCall(tool.toolCallId);
          const staleToolIndex = turn.items.findIndex(
            (i) => i.type === "tool" && i.id === tool.toolCallId,
          );
          if (staleToolIndex >= 0) turn.items.splice(staleToolIndex, 1);
        }
        const stepsChanged = this.applyPlanSteps(turn, parsedUpdateSteps);
        if (stepsChanged || update.sessionUpdate === "tool_call") {
          const activeStep = this.activePlanStep(parsedUpdateSteps);
          turn.progress = {
            ...turn.progress,
            explanation: activeStep ?? this.activeToolProgressExplanation(id),
          };
        }
      } else {
        const observed =
          previous?.observedService ??
          (update.sessionUpdate === "tool_call" &&
          tool.name === "run_command" &&
          typeof tool.toolCallId === "string" &&
          tool.toolCallId
            ? serviceObservation(tool.rawInput?.CommandLine)
            : undefined);
        tool.observedService = observed;
        this.tools.set(key, tool);
        if (
          observed &&
          update.sessionUpdate === "tool_call_update" &&
          tool.status === "completed" &&
          !previous?.checkedService
        ) {
          const reported = reportedRunning(update.rawOutput);
          if (reported) {
            tool.checkedService = true;
            this.verifyServiceWait(thread, turn.id, tool.toolCallId, observed, reported, client);
          }
        }
        if (tool.name === "run_command" && tool.status === "in_progress")
          this.registerCommandWait(id, tool, client);
        const wait = thread.commandWait;
        if (
          wait?.turnId === turn.id &&
          !wait.service &&
          wait.toolCallId === update.toolCallId &&
          this.clients.get(this.commandWaitOwnerAccountId(id, wait) ?? "")?.client === client &&
          (tool.status === "failed" ||
            (tool.status === "completed" && Number.isInteger(update.rawOutput?.exit_code)))
        ) {
          // The original turn already gets the native failure or numeric exit status.
          this.discardCommandWait(id);
        }
        const item = toToolActivityItem(tool);
        const index = turn.items.findIndex((i) => i.id === item.id);
        if (index < 0) turn.items.push(item);
        else turn.items[index] = item;
        this.updateTurnProgressForTool(id, turn, tool, update.sessionUpdate);
      }
    } else if (update.sessionUpdate === "plan") {
      const steps = parseUpdateSteps(update.entries) ?? [];
      this.applyPlanSteps(turn, steps);
      const activeStep = this.activePlanStep(steps);
      turn.progress = {
        ...turn.progress,
        explanation: activeStep ?? this.activeToolProgressExplanation(id),
      };
    }
    this.schedule(id);
  }

  private request(method: string, params: any): Promise<any> {
    return this.openAcpRequest(method, params);
  }

  private openAcpRequest(
    method: string,
    params: any,
    options: { requestId?: string; autoApprovePermissions?: boolean } = {},
  ): Promise<any> {
    const thread = Object.values(this.data.threads).find((t) => t.nativeId === params.sessionId);
    if (!thread) return Promise.reject(new RpcError(-32602, "Unknown session"));
    const id = options.requestId ?? randomUUID();
    const summary = thread.detail.summary;
    const base = {
      id,
      threadId: summary.id,
      turnId: summary.currentTurnId,
      itemId: params.toolCall?.toolCallId ?? params.toolCallId ?? null,
      createdAt: Date.now(),
    };
    let attention: AttentionRequest;
    let acpKind: "permission" | "elicitation" = "permission";
    let geminiQuestions: GeminiQuestionSchema | undefined;
    const wait = this.commandWaits.get(summary.id);
    const afterWaitSaved = (response: any) =>
      wait &&
      wait.wait.toolCallId === base.itemId &&
      params.options?.some(
        (option: any) =>
          (option.kind === "allow_once" || option.kind === "allow_always") &&
          option.optionId === response.outcome?.optionId,
      )
        ? wait.saved.then(
            () =>
              thread.commandWait === wait.wait ? response : { outcome: { outcome: "cancelled" } },
            () => ({ outcome: { outcome: "cancelled" } }),
          )
        : response;
    if (method === "session/request_permission") {
      if (this.data.permission === "full-access" && options.autoApprovePermissions !== false) {
        const choice = params.options?.find((o: any) => o.kind === "allow_once");
        if (choice)
          return Promise.resolve(
            afterWaitSaved({ outcome: { outcome: "selected", optionId: choice.optionId } }),
          );
      }
      attention = {
        ...base,
        kind: "commandApproval",
        command: params.toolCall?.title ?? "Инструмент Gemini",
        cwd: summary.cwd,
        reason: null,
        networkHost: null,
        canAcceptForSession: Boolean(params.options?.some((o: any) => o.kind === "allow_always")),
        proposedPolicyChanges: [],
      };
    } else if (method === "elicitation/create" && params.mode === "form") {
      acpKind = "elicitation";
      const schema: ElicitationSchema = {
        properties: params.requestedSchema?.properties ?? {},
        required: params.requestedSchema?.required ?? [],
      };
      const parsed = parseGeminiQuestionSchema(schema);
      if (parsed) {
        geminiQuestions = parsed;
        attention = {
          ...base,
          kind: "userInput",
          isBlocking: true,
          autoResolutionMs: null,
          draftKey: base.id,
          draft: this.data.userInputDrafts?.[base.id] ?? null,
          questions: geminiQuestionsToUserInput(parsed),
        };
      } else {
        attention = {
          ...base,
          kind: "elicitation",
          mode: "form",
          message: params.message || "Gemini запрашивает информацию",
          url: null,
          schema,
        };
      }
    } else return Promise.reject(new RpcError(-32601, "Unsupported client method"));
    summary.state = "needsAttention";
    return new Promise((resolve) => {
      this.requests.set(id, {
        attention,
        params,
        acpKind,
        geminiQuestions,
        resolve: (response) =>
          resolve(attention.kind === "commandApproval" ? afterWaitSaved(response) : response),
      });
      this.publish({ type: "attention.upserted", attention: this.publicAttention(attention) });
      this.changed(summary.id);
    });
  }

  respond(id: string, response: AttentionResponse) {
    const request = this.requests.get(id);
    if (!request) throw new AppError("Запрос уже закрыт.", 409, "conflict");
    let userInputResponseItem: Extract<ActivityItem, { type: "userInputResponse" }> | null = null;
    if (request.attention.kind === "commandApproval" && response.kind === "approval") {
      const kind =
        response.decision === "accept"
          ? "allow_once"
          : response.decision === "acceptForSession"
            ? "allow_always"
            : "reject_once";
      const choice = request.params.options.find((o: any) => o.kind === kind);
      if (response.decision === "cancel") request.resolve({ outcome: { outcome: "cancelled" } });
      else if (choice)
        request.resolve({ outcome: { outcome: "selected", optionId: choice.optionId } });
      else throw new AppError("CLI не предложил это действие.");
    } else if (request.attention.kind === "userInput" && request.geminiQuestions) {
      if (response.kind === "userInput") {
        if (
          !response.answers ||
          typeof response.answers !== "object" ||
          Array.isArray(response.answers) ||
          !Object.values(response.answers).every(
            (answer) => Array.isArray(answer) && answer.every((item) => typeof item === "string"),
          )
        ) {
          throw new AppError("invalid_request", "Некорректные ответы на вопросы.", 400);
        }
        if (
          response.otherAnswers !== undefined &&
          (!response.otherAnswers ||
            typeof response.otherAnswers !== "object" ||
            Array.isArray(response.otherAnswers) ||
            !Object.values(response.otherAnswers).every((value) => typeof value === "string"))
        ) {
          throw new AppError("invalid_request", "Некорректные свои ответы на вопросы.", 400);
        }
        const { content, missingRequired } = buildGeminiElicitationContent(
          request.geminiQuestions,
          response.answers,
          response.otherAnswers,
        );
        if (missingRequired.length > 0) {
          throw new AppError(
            "invalid_request",
            `Не заполнены обязательные ответы: ${missingRequired.join(", ")}.`,
            400,
          );
        }
        request.resolve({ action: "accept", content });
        userInputResponseItem = {
          type: "userInputResponse",
          id: `${request.attention.itemId ?? request.attention.id}-response`,
          status: "completed",
          entries: request.attention.questions.map((question) => {
            const answers = (
              Object.hasOwn(response.answers, question.id)
                ? (response.answers[question.id] ?? [])
                : []
            ).filter((value) => value.trim().length > 0);
            const other =
              response.otherAnswers && Object.hasOwn(response.otherAnswers, question.id)
                ? response.otherAnswers[question.id]
                : undefined;
            if (typeof other === "string" && other.trim().length > 0) {
              answers.push(other);
            }
            return {
              header: question.header,
              question: question.question,
              answers,
            };
          }),
          timestamp: Date.now(),
          afterItemId: null,
        };
      } else if (
        response.kind === "elicitation" &&
        (response.action === "decline" || response.action === "cancel")
      ) {
        request.resolve({ action: response.action, content: null });
      } else {
        throw new AppError("Invalid response kind");
      }
      this.clearUserInputDraft(id);
    } else if (request.attention.kind === "elicitation" && response.kind === "elicitation")
      request.resolve({ action: response.action, content: response.content });
    else throw new AppError("Invalid response kind");
    this.requests.delete(id);
    this.publish({ type: "attention.removed", attentionId: id });
    const threadId = request.attention.threadId!;
    const thread = this.thread(threadId);
    let saveThreadNeeded = false;
    if (userInputResponseItem) {
      const targetTurnId = request.attention.turnId ?? thread.detail.summary.currentTurnId;
      const turnIndex = targetTurnId
        ? thread.detail.turns.findIndex((t) => t.id === targetTurnId)
        : thread.detail.turns.length - 1;
      if (turnIndex >= 0) {
        const turn = thread.detail.turns[turnIndex]!;
        const existingIndex = turn.items.findIndex((item) => item.id === userInputResponseItem.id);
        const items = [...turn.items];
        if (existingIndex < 0) items.push(userInputResponseItem);
        else items[existingIndex] = userInputResponseItem;
        const updatedTurn: TurnView = { ...turn, items };
        thread.detail.turns[turnIndex] = updatedTurn;
        saveThreadNeeded = true;
        if (turnIndex !== thread.detail.turns.length - 1) {
          this.publish({
            type: "turn.replaced",
            threadId,
            turn: publicTurn(updatedTurn),
          });
        }
      }
    }
    if (
      response.kind === "approval" &&
      (response.decision === "decline" || response.decision === "cancel")
    ) {
      if (request.attention.itemId) {
        let declined = this.declinedToolCalls.get(threadId);
        if (!declined) {
          declined = new Set();
          this.declinedToolCalls.set(threadId, declined);
        }
        declined.add(request.attention.itemId);
      }
      if (
        thread.commandWait?.toolCallId === request.attention.itemId &&
        this.discardCommandWait(threadId)
      )
        saveThreadNeeded = true;
    }
    const summary = thread.detail.summary;
    summary.state = [...this.requests.values()].some((r) => r.attention.threadId === threadId)
      ? "needsAttention"
      : "running";
    this.changed(threadId);
    if (saveThreadNeeded) void this.saveThread(threadId).catch(() => this.emit("storageError"));
  }

  private dismissPendingQuestions(id: string) {
    let dismissed = false;
    for (const [key, request] of [...this.requests.entries()]) {
      if (request.attention.threadId !== id) continue;
      if (
        request.attention.kind !== "userInput" &&
        !(request.attention.kind === "elicitation" && request.attention.mode === "form")
      ) {
        continue;
      }
      request.resolve({ action: "decline", content: null });
      this.requests.delete(key);
      this.clearUserInputDraft(key);
      this.publish({ type: "attention.removed", attentionId: key });
      dismissed = true;
    }
    if (dismissed) {
      const thread = this.data.threads[id];
      if (thread && thread.detail.summary.state === "needsAttention") {
        thread.detail.summary.state = [...this.requests.values()].some(
          (r) => r.attention.threadId === id,
        )
          ? "needsAttention"
          : "running";
      }
    }
  }

  private clearRequests(id: string) {
    for (const [key, request] of [...this.requests.entries()])
      if (request.attention.threadId === id) {
        request.resolve(
          this.isAcpElicitation(request)
            ? { action: "cancel" }
            : { outcome: { outcome: "cancelled" } },
        );
        this.requests.delete(key);
        this.clearUserInputDraft(key);
        this.publish({ type: "attention.removed", attentionId: key });
      }
  }

  async cancel(id: string) {
    const thread = this.thread(id);
    const pendingDispatch = this.backgroundDispatches.get(id);
    if (pendingDispatch) pendingDispatch.cancelled = true;
    if (
      thread.quotaRecovery &&
      ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
    ) {
      thread.quotaRecovery.state = "cancelled";
      this.rootQuotaWaiters.delete(id);
      void this.saveThread(id).catch(() => undefined);
    }
    const cancelledWait = this.discardCommandWait(id, { state: "cancelled", reason: "stopped" });
    const cancelledFollowUp = this.discardBackgroundFollowUp(id, "interrupted");
    const cancelledRetry = this.discardTransientRetry(id, "interrupted");
    if (cancelledWait || cancelledFollowUp || cancelledRetry) {
      this.changed(id);
      this.accountActivityChanged();
    }
    this.clearRequests(id);
    if (thread.nativeId && this.active.has(id)) {
      this.outcomes.set(id, { status: "interrupted" });
      const ownerId = this.activeAccount.get(id) ?? thread.accountId;
      const entry = ownerId ? this.clients.get(ownerId) : undefined;
      entry?.client.notify("session/cancel", { sessionId: thread.nativeId });
    }
    if (cancelledWait || cancelledFollowUp || cancelledRetry) await this.saveThread(id);
  }

  sendQueued(id: string, messageId: string, onlyWhenIdle = false, timing?: SendTiming) {
    return this.admission(id, async () => {
      const thread = this.thread(id);
      const message = thread.detail.queuedMessages.find((m) => m.id === messageId);
      if (isInternalContinuationMessageId(messageId))
        throw new AppError("Результат команды доставляется автоматически.", 409, "conflict");
      if (!onlyWhenIdle && this.commandWaitPrompts.has(id))
        throw new AppError("Дождитесь обработки результата команды.", 409, "conflict");
      if (onlyWhenIdle && (!message || this.active.has(id))) return message!;
      if (!message || message.status !== "queued")
        throw new AppError(
          "Сообщение уже отправлено или доставка не подтверждена.",
          409,
          "conflict",
        );
      let cancelledFollowUpForUser = false;
      if (!onlyWhenIdle) {
        const discardedFollowUp = this.discardBackgroundFollowUp(id);
        const discardedRetry = this.discardTransientRetry(id);
        this.transientRetryAttempts.delete(id);
        if (discardedFollowUp || discardedRetry) {
          cancelledFollowUpForUser = true;
          if (
            !thread.detail.summary.currentTurnId &&
            !thread.commandWait &&
            thread.detail.summary.state === "running"
          ) {
            thread.detail.summary.state = "completed";
          }
        }
        if (
          thread.quotaRecovery &&
          ["pending", "waiting", "resuming"].includes(thread.quotaRecovery.state)
        ) {
          thread.quotaRecovery.state = "cancelled";
          this.rootQuotaWaiters.delete(id);
        }
      }
      timing?.validate();
      let entry: AccountClientEntry;
      try {
        entry = await this.loadAndApplySettings(
          id,
          undefined,
          timing,
          Boolean(this.deliveryWriter),
        );
      } catch (error) {
        if (cancelledFollowUpForUser) {
          this.changed(id);
          this.accountActivityChanged();
        }
        throw error;
      }
      await this.dispatch(id, message, entry, timing);
      return message;
    });
  }

  async close() {
    this.closing = true;
    this.clearRootIdleTimer();
    for (const bg of this.backgroundDispatches.values()) bg.cancelled = true;
    for (const pending of this.pendingTitles.values()) {
      if (pending.retryTimer) clearTimeout(pending.retryTimer);
    }
    this.pendingTitles.clear();
    this.activeTitleGeneration?.controller.abort();
    for (const ro of this.activeReadOnlyTitles.values()) {
      ro.controller.abort();
    }
    if (this.commandWaitTimer) clearTimeout(this.commandWaitTimer);
    for (const id of [...this.backgroundFollowUps.keys()]) {
      this.discardBackgroundFollowUp(id, "interrupted");
    }
    this.backgroundFollowUpChains.clear();
    for (const id of [...this.transientRetries.keys()]) {
      this.discardTransientRetry(id, "interrupted");
    }
    this.transientRetryAttempts.clear();
    this.declinedToolCalls.clear();
    if (this.transcriptWatchTimer) clearTimeout(this.transcriptWatchTimer);
    this.transcriptWatchTimer = undefined;
    this.transcriptWatches.clear();
    if (this.rateLimitsTimer) clearInterval(this.rateLimitsTimer);
    this.rateLimitsTimer = undefined;
    if (this.modelsTimer) clearInterval(this.modelsTimer);
    this.modelsTimer = undefined;
    if (this.autoFinishTimer) clearTimeout(this.autoFinishTimer);
    this.autoFinishTimer = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.usesAccountRuntime) {
      await Promise.allSettled([...this.pendingPromptSettlements]);
      for (const entry of this.clients.values()) {
        if (entry.runtime) entry.runtime.client.detach();
        else entry.client.close();
      }
    } else {
      for (const entry of this.clients.values()) {
        entry.client.close();
      }
    }
    await Promise.allSettled([
      ...this.recoveries.values(),
      ...this.manualRecoveries.values(),
      ...this.accountFailureTasks,
      ...Array.from(this.backgroundDispatches.values(), (entry) => entry.promise),
      this.activeTitleGeneration?.done,
      ...Array.from(this.activeReadOnlyTitles.values(), (entry) => entry.done),
      this.rateLimitsRequest,
      this.modelsRequest,
      this.autoFinishPromise,
    ]);
    await this.titleHelperPool.close();
    await this.accounts.close();
    for (const entry of this.clients.values()) {
      if (!entry.runtime) await entry.connection.close().catch(() => undefined);
    }
    if (this.useSqliteStore()) {
      const store = this.stateStore!;
      try {
        if (!this.isDrainingPaused) {
          await this.save();
        }
        await this.commit(async () => {
          await store.closeAndExportLegacy({
            skipExportIfClean: this.isDrainingPaused,
          });
        });
      } finally {
        store.close();
        if (this.stateStore === store) this.stateStore = undefined;
      }
    } else {
      if (!this.isDrainingPaused) {
        await this.save();
      }
      if (this.deliveryWriter) await this.commit(() => this.deliveryWriter!.retire(), true);
      if (this.stateStore) {
        this.stateStore.close();
        this.stateStore = undefined;
      }
    }
    if (this.usesAccountRuntime && !this.isDrainingPaused) {
      await this.persistDaemonState().catch(() => undefined);
    }
    this.clients.clear();
  }
}
