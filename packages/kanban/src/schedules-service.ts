import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import {
  SCHEDULED_TASK_MAX_RUNS,
  SCHEDULED_TASK_MEMORY_MAX_BYTES,
  WORKER_ARCHITECT_ID,
  type ApproveScheduledTaskProposalRequest,
  type ApproveScheduledTaskProposalResponse,
  type KanbanProvider,
  type ScheduledRunSummary,
  type ScheduledTask,
  type ScheduledTaskAssignee,
  type ScheduledTaskDraft,
  type ScheduledTaskDraftInput,
  type ScheduledTaskMissedPolicy,
  type ScheduledTaskNotificationPolicy,
  type ScheduledTaskProposal,
  type ScheduledTaskProposalResponse,
  type ScheduledTaskRun,
  type ScheduledTaskRunTrigger,
  type ScheduledTaskSessionOption,
  type ScheduledTaskSpec,
  type ScheduledTaskSpecInput,
  type ScheduleToolName,
  type SessionSettings,
  type ThreadSummary,
} from "@codexnest/protocol";
import { computeNextRunAt, validateScheduleSpec } from "./schedules-cron.js";
import { ScheduledTaskStore } from "./schedules-store.js";
import type { AdapterSessionSummary, KanbanProviderAdapter, KanbanService } from "./service.js";
import { KanbanError } from "./store.js";

const PROVIDER_NAMES: Record<KanbanProvider, string> = {
  codex: "CodexNest",
  claude: "ClaudeNest",
  gemini: "GeminiNest",
  open: "OpenNest",
};

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const DEFAULT_MISSED_GRACE_MS = 60_000;
const EXISTING_SESSION_RECONCILE_GRACE_MS = 30_000;
const MAX_NAME_LENGTH = 200;
const MAX_PROMPT_LENGTH = 40_000;
const MAX_REASON_LENGTH = 2_000;
const MAX_RUN_SUMMARY_LENGTH = 2_000;
const RECENT_RUNS_IN_PROMPT = 5;

export const scheduleDeliverMessageId = (runId: string): string => `schedule:${runId}:deliver`;

export type ScheduledTaskServiceOptions = {
  provider: KanbanProvider;
  kanban: KanbanService;
  adapter?: KanbanProviderAdapter;
  dataDir?: string;
  tickIntervalMs?: number;
  missedGraceMs?: number;
  watch?: boolean;
  now?: () => number;
  resolveThreadProjectPath?: (threadId: string) => string | undefined;
  onTaskChanged?: (task: ScheduledTask) => void;
  onError?: (error: unknown) => void;
};

type ThreadRunEntry = {
  scheduleId: string;
  scheduleName: string;
  runId: string;
  projectKey: string;
  running: boolean;
  existingSession: boolean;
  started: boolean;
  sawQueued: boolean;
  preExistingTurnId: string | null;
  preExistingState: string | null;
  runTurnId: string | null;
  startedAt: number;
};

type ObservedThread = Pick<ThreadSummary, "id" | "state" | "currentTurnId"> &
  Partial<Pick<ThreadSummary, "queuedMessageCount" | "archived" | "updatedAt">>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new KanbanError(
      "validation_failed",
      `${field} must be non-empty text (maximum ${maxLength} characters)`,
      400,
    );
  }
  return value.trim();
}

function optionalReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_REASON_LENGTH) {
    throw new KanbanError(
      "validation_failed",
      `reason must be text (maximum ${MAX_REASON_LENGTH} characters)`,
      400,
    );
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function validateMemoryText(value: unknown): string {
  if (typeof value !== "string") {
    throw new KanbanError("validation_failed", "memory must be a string", 400);
  }
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > SCHEDULED_TASK_MEMORY_MAX_BYTES) {
    throw new KanbanError(
      "memory_too_large",
      `Scheduled task memory is ${bytes} bytes, exceeding the ${SCHEDULED_TASK_MEMORY_MAX_BYTES}-byte limit`,
      400,
    );
  }
  return value;
}

function defaultMissedPolicy(spec: ScheduledTaskSpec): ScheduledTaskMissedPolicy {
  return spec.kind === "once" ? "catch_up_once" : "skip";
}

function validateMissedPolicy(value: unknown, spec: ScheduledTaskSpec): ScheduledTaskMissedPolicy {
  if (value === undefined) return defaultMissedPolicy(spec);
  if (value !== "skip" && value !== "catch_up_once") {
    throw new KanbanError(
      "validation_failed",
      'missedPolicy must be "skip" or "catch_up_once"',
      400,
    );
  }
  return value;
}

function validateNotificationPolicy(value: unknown): ScheduledTaskNotificationPolicy {
  if (value === undefined) return "attention";
  if (value !== "always" && value !== "attention" && value !== "never") {
    throw new KanbanError(
      "validation_failed",
      'notificationPolicy must be "always", "attention", or "never"',
      400,
    );
  }
  return value;
}

function validateSessionSettings(value: unknown): SessionSettings {
  if (!isRecord(value)) {
    throw new KanbanError("validation_failed", "settings must be an object", 400);
  }
  const mode = value.collaborationMode;
  if (mode !== "default" && mode !== "plan" && mode !== "team") {
    throw new KanbanError(
      "validation_failed",
      'settings.collaborationMode must be "default", "plan", or "team"',
      400,
    );
  }
  const result: SessionSettings = { collaborationMode: mode };
  if (value.model !== undefined) {
    if (typeof value.model !== "string" || !value.model.trim() || value.model.length > 300) {
      throw new KanbanError("validation_failed", "settings.model must be a non-empty string", 400);
    }
    result.model = value.model.trim();
  }
  if (value.openRouterEndpoint !== undefined) {
    if (
      value.openRouterEndpoint !== null &&
      (typeof value.openRouterEndpoint !== "string" || value.openRouterEndpoint.length > 300)
    ) {
      throw new KanbanError(
        "validation_failed",
        "settings.openRouterEndpoint must be a string or null",
        400,
      );
    }
    result.openRouterEndpoint = value.openRouterEndpoint;
  }
  if (value.reasoningEffort !== undefined) {
    if (
      typeof value.reasoningEffort !== "string" ||
      !value.reasoningEffort.trim() ||
      value.reasoningEffort.length > 100
    ) {
      throw new KanbanError(
        "validation_failed",
        "settings.reasoningEffort must be a non-empty string",
        400,
      );
    }
    result.reasoningEffort = value.reasoningEffort.trim();
  }
  if (value.serviceTier !== undefined) {
    if (value.serviceTier !== "fast" && value.serviceTier !== "ultrafast") {
      throw new KanbanError(
        "validation_failed",
        'settings.serviceTier must be "fast" or "ultrafast"',
        400,
      );
    }
    result.serviceTier = value.serviceTier;
  }
  if (value.personality !== undefined) {
    if (
      typeof value.personality !== "string" ||
      !value.personality.trim() ||
      value.personality.length > 100
    ) {
      throw new KanbanError(
        "validation_failed",
        "settings.personality must be a non-empty string",
        400,
      );
    }
    result.personality = value.personality.trim();
  }
  return result;
}

function truncateSummary(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_RUN_SUMMARY_LENGTH
    ? `${trimmed.slice(0, MAX_RUN_SUMMARY_LENGTH - 3)}...`
    : trimmed;
}

export function buildScheduledRunPrompt(
  task: ScheduledTask,
  run: ScheduledTaskRun,
  priorRuns: readonly ScheduledTaskRun[],
): string {
  const headerLines = [
    "[Запуск задачи по расписанию]",
    `Задача: ${task.name}`,
    `ID задачи: ${task.id}`,
    `ID запуска: ${run.id}`,
    `Триггер: ${run.trigger}`,
    `Время запуска (UTC): ${new Date(run.startedAt).toISOString()}`,
    ...(task.schedule.kind === "cron" && task.schedule.timezone
      ? [`Часовой пояс расписания: ${task.schedule.timezone}`]
      : []),
    "",
    "У этой задачи есть собственная постоянная Markdown-память (до 64 КБ). Используй инструмент `schedule_memory_update` (работает напрямую без подтверждения пользователя; режимы `replace`, `append`, `patch`), чтобы сохранять итоги запуска, курсоры, наблюдения и состояние для будущих запусков.",
  ];

  const sections: string[] = [headerLines.join("\n")];

  if (task.memory.trim()) {
    sections.push(`## Память задачи\n\n${task.memory.trim()}`);
  }

  const recent = priorRuns.slice(0, RECENT_RUNS_IN_PROMPT);
  if (recent.length > 0) {
    const runLines = recent.map((entry) => {
      const when = new Date(entry.startedAt).toISOString();
      const detail = entry.error
        ? `Ошибка: ${entry.error}`
        : entry.summary
          ? entry.summary.replace(/\s+/g, " ").slice(0, 300)
          : "(нет сводки)";
      return `- ${when} | ${entry.status} | ${detail}`;
    });
    sections.push(`## Последние запуски\n\n${runLines.join("\n")}`);
  }

  sections.push(`## Задание\n\n${task.prompt}`);
  return sections.join("\n\n");
}

/** Compact prompt delivered into an existing conversation without disrupting chat context. */
export function buildExistingSessionRunPrompt(task: ScheduledTask, run: ScheduledTaskRun): string {
  const headerLines = [
    `[Задача по расписанию: ${task.name}]`,
    `ID задачи: ${task.id} | Время срабатывания (UTC): ${new Date(run.startedAt).toISOString()}`,
  ];
  const sections: string[] = [headerLines.join("\n")];
  if (task.memory.trim()) {
    sections.push(
      `Память задачи (обновление без подтверждения через schedule_memory_update):\n${task.memory.trim()}`,
    );
  }
  sections.push(task.prompt);
  return sections.join("\n\n");
}

function extractDraftOverrides(body: unknown): ScheduledTaskDraftInput {
  if (!isRecord(body)) return {};
  const source = isRecord(body.draft) ? { ...body, ...body.draft } : body;
  const draft: ScheduledTaskDraftInput = {};
  if (source.name !== undefined) draft.name = source.name as string;
  if (source.prompt !== undefined) draft.prompt = source.prompt as string;
  if (source.schedule !== undefined) draft.schedule = source.schedule as ScheduledTaskSpecInput;
  if (source.missedPolicy !== undefined)
    draft.missedPolicy = source.missedPolicy as ScheduledTaskMissedPolicy;
  if (source.notificationPolicy !== undefined)
    draft.notificationPolicy = source.notificationPolicy as ScheduledTaskNotificationPolicy;
  if (source.assignee !== undefined) draft.assignee = source.assignee as ScheduledTaskAssignee;
  if (source.enabled !== undefined) draft.enabled = source.enabled as boolean;
  if (source.memory !== undefined) draft.memory = source.memory as string;
  return draft;
}

export class ScheduledTaskService {
  readonly store: ScheduledTaskStore;
  readonly provider: KanbanProvider;
  private readonly kanban: KanbanService;
  private readonly adapter: KanbanProviderAdapter;
  private readonly tickIntervalMs: number;
  private readonly missedGraceMs: number;
  private readonly watchEnabled: boolean;
  private readonly now: () => number;
  private readonly resolveThreadProjectPath?: (threadId: string) => string | undefined;
  private readonly onTaskChanged?: (task: ScheduledTask) => void;
  private readonly onError?: (error: unknown) => void;

  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = true;
  private ticking = false;
  private tickAgain = false;
  private activeTick: Promise<void> | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly launchingTasks = new Set<string>();
  private readonly finalizingRuns = new Set<string>();
  private readonly activeRunsByThread = new Map<string, ThreadRunEntry[]>();
  private readonly lastRunByThread = new Map<string, ThreadRunEntry>();

  constructor(options: ScheduledTaskServiceOptions) {
    this.provider = options.provider;
    this.kanban = options.kanban;
    this.adapter = options.adapter ?? options.kanban.adapter;
    this.store = new ScheduledTaskStore(options.dataDir);
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.missedGraceMs = options.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
    this.watchEnabled = options.watch ?? this.tickIntervalMs > 0;
    this.now = options.now ?? (() => Date.now());
    this.resolveThreadProjectPath = options.resolveThreadProjectPath;
    this.onTaskChanged = options.onTaskChanged;
    this.onError = options.onError;
  }

  async initialize(): Promise<void> {
    this.closed = false;
    await this.store.initialize();
    await this.refreshIndex();
    if (this.watchEnabled) this.startWatcher();
    if (this.tickIntervalMs > 0) {
      this.timer = setInterval(() => {
        this.wake();
      }, this.tickIntervalMs);
      this.timer.unref?.();
      this.wake();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    await Promise.allSettled([...this.pending]);
  }

  wake(): void {
    if (this.closed || (this.tickIntervalMs <= 0 && !this.watchEnabled)) return;
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    const work = this.runTickLoop();
    this.track(work);
  }

  /** Run a single serialized tick (waits for any active tick loop before executing). */
  async tick(): Promise<void> {
    while (this.activeTick) {
      await this.activeTick;
    }
    const run = this.tickOnce();
    this.activeTick = run;
    try {
      await run;
    } finally {
      if (this.activeTick === run) this.activeTick = null;
    }
  }

  private async tickOnce(): Promise<void> {
    const tasks = await this.store.readAll();
    this.syncIndex(tasks);
    const currentNow = this.now();

    for (const task of tasks) {
      if (task.provider !== this.provider) continue;
      if (this.launchingTasks.has(task.id)) continue;

      let activeTask = task;
      if (activeTask.runningRunId) {
        activeTask = await this.reconcileRunningRun(activeTask);
      }

      if (
        !activeTask.enabled ||
        activeTask.nextRunAt === null ||
        activeTask.nextRunAt > currentNow
      ) {
        continue;
      }

      if (activeTask.runningRunId) {
        await this.recordSkippedOverlap(activeTask.id, currentNow);
        continue;
      }

      const lateBy = currentNow - activeTask.nextRunAt;
      if (lateBy > this.missedGraceMs && activeTask.missedPolicy === "skip") {
        await this.recordSkippedMissed(activeTask.id, currentNow);
        continue;
      }

      if (this.adapter.available?.() === false) continue;

      const trigger: ScheduledTaskRunTrigger =
        lateBy > this.missedGraceMs ? "catch_up" : "schedule";
      try {
        await this.launchRun(activeTask.id, trigger);
      } catch (error) {
        this.onError?.(error);
      }
    }
  }

  scheduledRunSummary(threadId: string): { scheduledRun?: ScheduledRunSummary } {
    const active = this.activeRunsByThread.get(threadId)?.[0];
    const entry = active ?? this.lastRunByThread.get(threadId);
    if (!entry) return {};
    return {
      scheduledRun: {
        scheduleId: entry.scheduleId,
        scheduleName: entry.scheduleName,
        runId: entry.runId,
      },
    };
  }

  scheduleIdByThread(threadId: string): string | undefined {
    const active = this.activeRunsByThread.get(threadId)?.[0];
    return (active ?? this.lastRunByThread.get(threadId))?.scheduleId;
  }

  liveSessionTitle(threadId: string): string | undefined {
    const session = this.findSession(threadId);
    const title = session?.title?.trim();
    return title || undefined;
  }

  async listSessionOptions(): Promise<ScheduledTaskSessionOption[]> {
    const sessions = this.adapter.listSessions?.() ?? [];
    const projectsById = new Map((this.adapter.projects?.() ?? []).map((p) => [p.id, p]));
    const identityCache = new Map<string, { id: string; path: string } | null>();

    const resolvePathIdentity = async (rawPath: string | null) => {
      if (!rawPath) return null;
      if (identityCache.has(rawPath)) return identityCache.get(rawPath) ?? null;
      try {
        const identity = await this.store.projectIdentity(rawPath);
        identityCache.set(rawPath, identity);
        return identity;
      } catch {
        identityCache.set(rawPath, null);
        return null;
      }
    };

    const options: ScheduledTaskSessionOption[] = [];
    for (const session of sessions) {
      if (session.standalone === false || session.relation.kind !== "session") continue;
      const project = session.projectId ? projectsById.get(session.projectId) : undefined;
      const rawPath = project?.path || session.cwd || null;
      const identity = await resolvePathIdentity(rawPath);
      options.push({
        id: session.id,
        title: session.title || session.id,
        projectKey: identity?.id ?? null,
        projectPath: identity?.path ?? rawPath,
        archived: Boolean(session.archived),
        updatedAt: session.updatedAt,
      });
    }

    return options.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return b.updatedAt - a.updatedAt;
    });
  }

  async notifyThread(threadId: string, state: string, thread?: ObservedThread): Promise<void> {
    if (this.closed) return;
    const queue = this.activeRunsByThread.get(threadId);
    if (!queue || queue.length === 0) return;
    const entry = queue[0]!;
    if (!entry.running) return;

    const effectiveState =
      thread?.currentTurnId && (state === "completed" || state === "idle") ? "running" : state;
    const queuedCount = thread?.queuedMessageCount ?? 0;

    if (!entry.existingSession) {
      if (
        effectiveState === "completed" ||
        effectiveState === "failed" ||
        effectiveState === "interrupted"
      ) {
        await this.finalizeRun(entry.scheduleId, entry.runId, threadId, effectiveState);
      }
      return;
    }

    // Existing-session run completion tracking: wait until the scheduled prompt's turn
    // has actually started (not a pre-existing turn or stale pre-delivery state).
    if (effectiveState === "running") {
      const turnId = thread?.currentTurnId ?? null;
      if (entry.preExistingTurnId !== null) {
        if (turnId && turnId !== entry.preExistingTurnId) {
          entry.started = true;
          entry.runTurnId = turnId;
        }
      } else if (entry.preExistingState !== "running" || entry.sawQueued || turnId !== null) {
        entry.started = true;
        if (turnId) entry.runTurnId = turnId;
      }
      return;
    }

    if (effectiveState === "queued") {
      entry.sawQueued = true;
      return;
    }

    if (
      effectiveState === "completed" ||
      effectiveState === "failed" ||
      effectiveState === "interrupted"
    ) {
      if (queuedCount > 0) {
        entry.sawQueued = true;
        if (entry.preExistingTurnId !== null || entry.preExistingState === "running") {
          entry.preExistingTurnId = null;
          entry.preExistingState = effectiveState;
        }
        return;
      }
      if (entry.started) {
        await this.finalizeRun(entry.scheduleId, entry.runId, threadId, effectiveState);
        return;
      }
      if (entry.preExistingTurnId !== null) {
        // The pre-existing turn just ended; wait for our scheduled message to drain and run.
        entry.preExistingTurnId = null;
        entry.preExistingState = effectiveState;
        return;
      }
      if (thread === undefined) {
        // Direct notification without full ThreadSummary (e.g. unit test helper).
        await this.finalizeRun(entry.scheduleId, entry.runId, threadId, effectiveState);
      }
    }
  }

  async listTasks(filter?: { projectPath?: string }): Promise<ScheduledTask[]> {
    const tasks = await this.store.readAll();
    this.syncIndex(tasks);
    if (!filter?.projectPath) return tasks;
    const key = await this.resolveProjectKey(filter.projectPath);
    return tasks.filter(
      (task) => task.projectKey === key || task.projectPath === filter.projectPath,
    );
  }

  async getTask(id: string): Promise<ScheduledTask> {
    const task = await this.store.get(id);
    if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
    this.indexTask(task);
    return task;
  }

  async createTask(input: {
    projectPath: string;
    name: string;
    prompt: string;
    schedule: ScheduledTaskSpecInput;
    missedPolicy?: ScheduledTaskMissedPolicy;
    notificationPolicy?: ScheduledTaskNotificationPolicy;
    assignee?: ScheduledTaskAssignee;
    enabled?: boolean;
    memory?: string;
    provider?: KanbanProvider;
  }): Promise<ScheduledTask> {
    const identity = await this.store.projectIdentity(input.projectPath);
    const now = this.now();
    const provider = input.provider ?? this.provider;
    const name = requireText(input.name, "name", MAX_NAME_LENGTH);
    const prompt = requireText(input.prompt, "prompt", MAX_PROMPT_LENGTH);
    const schedule = validateScheduleSpec(input.schedule, now);
    const missedPolicy = validateMissedPolicy(input.missedPolicy, schedule);
    const notificationPolicy = validateNotificationPolicy(input.notificationPolicy);
    const assignee = await this.validateAssignee(input.assignee, identity.id, {
      targetProvider: provider,
    });
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const memory = input.memory === undefined ? "" : validateMemoryText(input.memory);

    const task: ScheduledTask = {
      id: randomUUID(),
      projectKey: identity.id,
      projectPath: identity.path,
      name,
      prompt,
      schedule,
      missedPolicy,
      notificationPolicy,
      provider,
      assignee,
      enabled,
      completedAt: null,
      nextRunAt: enabled ? computeNextRunAt(schedule, now) : null,
      lastRunAt: null,
      lastRunStatus: null,
      runningRunId: null,
      memory,
      memoryUpdatedAt: memory ? now : null,
      runs: [],
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.update((tasks) => {
      tasks[task.id] = task;
    });
    this.indexTask(task);
    this.onTaskChanged?.(task);
    if (task.enabled && task.provider === this.provider) this.wake();
    return task;
  }

  async updateTask(
    id: string,
    patch: {
      revision?: number;
      name?: string;
      prompt?: string;
      schedule?: ScheduledTaskSpecInput;
      missedPolicy?: ScheduledTaskMissedPolicy;
      notificationPolicy?: ScheduledTaskNotificationPolicy;
      assignee?: ScheduledTaskAssignee;
      enabled?: boolean;
      memory?: string;
    },
  ): Promise<ScheduledTask> {
    const existing = await this.getTask(id);
    const now = this.now();
    const nextName =
      patch.name !== undefined ? requireText(patch.name, "name", MAX_NAME_LENGTH) : undefined;
    const nextPrompt =
      patch.prompt !== undefined
        ? requireText(patch.prompt, "prompt", MAX_PROMPT_LENGTH)
        : undefined;
    const nextSchedule =
      patch.schedule !== undefined ? validateScheduleSpec(patch.schedule, now) : undefined;
    const effectiveSchedule = nextSchedule ?? existing.schedule;
    const nextMissedPolicy =
      patch.missedPolicy !== undefined
        ? validateMissedPolicy(patch.missedPolicy, effectiveSchedule)
        : undefined;
    const nextNotificationPolicy =
      patch.notificationPolicy !== undefined
        ? validateNotificationPolicy(patch.notificationPolicy)
        : undefined;
    const nextAssignee =
      patch.assignee !== undefined
        ? await this.validateAssignee(patch.assignee, existing.projectKey, {
            targetProvider: existing.provider,
          })
        : undefined;
    const nextMemory = patch.memory !== undefined ? validateMemoryText(patch.memory) : undefined;
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new KanbanError("validation_failed", "enabled must be a boolean", 400);
    }

    const updated = await this.store.update((tasks) => {
      const task = tasks[id];
      if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
      if (patch.revision !== undefined && task.revision !== patch.revision) {
        throw new KanbanError(
          "schedule_changed",
          "Scheduled task changed; reload before saving",
          409,
        );
      }

      const wasEnabled = task.enabled;
      if (nextName !== undefined) task.name = nextName;
      if (nextPrompt !== undefined) task.prompt = nextPrompt;
      if (nextSchedule !== undefined) {
        task.schedule = nextSchedule;
        if (nextSchedule.kind === "once") task.completedAt = null;
      }
      if (nextMissedPolicy !== undefined) task.missedPolicy = nextMissedPolicy;
      if (nextNotificationPolicy !== undefined) task.notificationPolicy = nextNotificationPolicy;
      if (nextAssignee !== undefined) task.assignee = nextAssignee;
      if (patch.enabled !== undefined) task.enabled = patch.enabled;
      if (nextMemory !== undefined) {
        task.memory = nextMemory;
        task.memoryUpdatedAt = now;
      }

      if (!task.enabled) {
        task.nextRunAt = null;
      } else if (nextSchedule !== undefined || !wasEnabled || task.nextRunAt === null) {
        if (task.schedule.kind === "once") task.completedAt = null;
        task.nextRunAt = computeNextRunAt(task.schedule, now);
      }

      task.revision++;
      task.updatedAt = now;
      return structuredClone(task);
    });

    this.indexTask(updated);
    this.onTaskChanged?.(updated);
    if (updated.enabled && updated.provider === this.provider) this.wake();
    return updated;
  }

  async transferTask(
    id: string,
    input?: { assignee?: ScheduledTaskAssignee },
  ): Promise<ScheduledTask> {
    const existing = await this.getTask(id);
    const now = this.now();
    let nextAssignee: ScheduledTaskAssignee;
    if (input?.assignee !== undefined) {
      nextAssignee = await this.validateAssignee(input.assignee, existing.projectKey, {
        targetProvider: this.provider,
      });
    } else if (existing.assignee.kind === "worker") {
      // Workers are shared across Nest apps; verify it is still valid for this project.
      nextAssignee = await this.validateAssignee(existing.assignee, existing.projectKey, {
        targetProvider: this.provider,
      });
    } else if (
      existing.assignee.kind === "existing_session" &&
      existing.provider === this.provider
    ) {
      nextAssignee = await this.validateAssignee(existing.assignee, existing.projectKey, {
        targetProvider: this.provider,
      });
    } else {
      // Previous app's session settings or thread ID do not apply to the new app.
      nextAssignee = { kind: "session" };
    }

    const updated = await this.store.update((tasks) => {
      const task = tasks[id];
      if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
      task.provider = this.provider;
      task.assignee = nextAssignee;
      if (task.enabled && task.nextRunAt === null && task.schedule.kind !== "once") {
        task.nextRunAt = computeNextRunAt(task.schedule, now);
      }
      task.revision++;
      task.updatedAt = now;
      return structuredClone(task);
    });

    this.indexTask(updated);
    this.onTaskChanged?.(updated);
    if (updated.enabled) this.wake();
    return updated;
  }

  async updateMemory(id: string, memory: string): Promise<ScheduledTask> {
    const validated = validateMemoryText(memory);
    const now = this.now();
    const updated = await this.store.update((tasks) => {
      const task = tasks[id];
      if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
      task.memory = validated;
      task.memoryUpdatedAt = now;
      task.revision++;
      task.updatedAt = now;
      return structuredClone(task);
    });
    this.onTaskChanged?.(updated);
    return updated;
  }

  async mutateMemory(
    id: string,
    input: { mode: "replace" | "append" | "patch"; content: string; oldText?: string },
  ): Promise<{
    scheduleId: string;
    bytes: number;
    maxBytes: number;
    memoryUpdatedAt: number;
  }> {
    if (input.mode !== "replace" && input.mode !== "append" && input.mode !== "patch") {
      throw new KanbanError(
        "validation_failed",
        'mode must be "replace", "append", or "patch"',
        400,
      );
    }
    if (typeof input.content !== "string") {
      throw new KanbanError("validation_failed", "content must be a string", 400);
    }
    const now = this.now();
    const result = await this.store.update((tasks) => {
      const task = tasks[id];
      if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
      let nextMemory: string;
      if (input.mode === "replace") {
        nextMemory = input.content;
      } else if (input.mode === "append") {
        if (!task.memory) {
          nextMemory = input.content;
        } else if (!input.content) {
          nextMemory = task.memory;
        } else {
          const separator = task.memory.endsWith("\n") ? "\n" : "\n\n";
          nextMemory = `${task.memory}${separator}${input.content}`;
        }
      } else {
        if (typeof input.oldText !== "string" || !input.oldText) {
          throw new KanbanError(
            "validation_failed",
            'oldText must be a non-empty string when mode="patch"',
            400,
          );
        }
        const first = task.memory.indexOf(input.oldText);
        if (first < 0) {
          throw new KanbanError(
            "memory_not_found",
            "oldText was not found in scheduled task memory",
            409,
          );
        }
        const second = task.memory.indexOf(input.oldText, first + 1);
        if (second >= 0) {
          throw new KanbanError(
            "memory_ambiguous",
            "oldText matched multiple locations in scheduled task memory; pass a more unique fragment",
            409,
          );
        }
        nextMemory =
          task.memory.slice(0, first) +
          input.content +
          task.memory.slice(first + input.oldText.length);
      }

      validateMemoryText(nextMemory);
      task.memory = nextMemory;
      task.memoryUpdatedAt = now;
      task.revision++;
      task.updatedAt = now;
      return {
        task: structuredClone(task),
        bytes: Buffer.byteLength(nextMemory, "utf8"),
      };
    });

    this.onTaskChanged?.(result.task);
    return {
      scheduleId: id,
      bytes: result.bytes,
      maxBytes: SCHEDULED_TASK_MEMORY_MAX_BYTES,
      memoryUpdatedAt: now,
    };
  }

  async deleteTask(id: string): Promise<{ deleted: true; id: string }> {
    await this.store.update((tasks) => {
      if (!Object.hasOwn(tasks, id)) {
        throw new KanbanError("not_found", "Scheduled task not found", 404);
      }
      delete tasks[id];
    });
    for (const [threadId, queue] of this.activeRunsByThread.entries()) {
      const filtered = queue.filter((entry) => entry.scheduleId !== id);
      if (filtered.length > 0) this.activeRunsByThread.set(threadId, filtered);
      else this.activeRunsByThread.delete(threadId);
    }
    for (const [threadId, entry] of this.lastRunByThread.entries()) {
      if (entry.scheduleId === id) this.lastRunByThread.delete(threadId);
    }
    return { deleted: true, id };
  }

  async runNow(id: string): Promise<ScheduledTask> {
    let task = await this.getTask(id);
    if (task.provider !== this.provider) {
      throw new KanbanError(
        "provider_mismatch",
        `This scheduled task belongs to ${PROVIDER_NAMES[task.provider]}. Transfer it to ${PROVIDER_NAMES[this.provider]} before running it here.`,
        409,
      );
    }
    if (task.runningRunId) {
      task = await this.reconcileRunningRun(task);
    }
    if (task.runningRunId || this.launchingTasks.has(id)) {
      throw new KanbanError("already_running", "Scheduled task is already running", 409);
    }
    if (this.adapter.available?.() === false) {
      throw new KanbanError("app_server_unavailable", "The session engine is not ready", 503);
    }
    return this.launchRun(id, "manual");
  }

  async createProposal(input: {
    action: "create" | "update" | "delete";
    projectPath: string;
    createdByThreadId?: string;
    targetId?: string;
    reason?: string;
    draft?: ScheduledTaskDraftInput;
  }): Promise<{ proposal: ScheduledTaskProposal; approvalUrl: string }> {
    const identity = await this.store.projectIdentity(input.projectPath);
    const now = this.now();
    const reason = optionalReason(input.reason);
    let target: { id: string; revision: number } | undefined;
    let validatedDraft: ScheduledTaskDraft | undefined;

    if (input.action === "create") {
      const raw = input.draft;
      if (!raw) throw new KanbanError("validation_failed", "draft is required for create", 400);
      const schedule = validateScheduleSpec(raw.schedule, now);
      const assignee =
        raw.assignee !== undefined
          ? await this.validateAssignee(raw.assignee, identity.id, {
              defaultThreadId: input.createdByThreadId,
              targetProvider: this.provider,
            })
          : { kind: "session" as const };
      validatedDraft = {
        name: requireText(raw.name, "name", MAX_NAME_LENGTH),
        prompt: requireText(raw.prompt, "prompt", MAX_PROMPT_LENGTH),
        schedule,
        missedPolicy: validateMissedPolicy(raw.missedPolicy, schedule),
        notificationPolicy: validateNotificationPolicy(raw.notificationPolicy),
        assignee,
        enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
        ...(raw.memory !== undefined ? { memory: validateMemoryText(raw.memory) } : {}),
      };
    } else {
      if (!input.targetId) {
        throw new KanbanError("validation_failed", "scheduleId is required", 400);
      }
      const existing = await this.getTask(input.targetId);
      if (existing.projectKey !== identity.id) {
        throw new KanbanError("not_found", "Scheduled task not found in the current project", 404);
      }
      target = { id: existing.id, revision: existing.revision };
      if (input.action === "update") {
        const raw = input.draft ?? {};
        validatedDraft = {};
        if (raw.name !== undefined) {
          validatedDraft.name = requireText(raw.name, "name", MAX_NAME_LENGTH);
        }
        if (raw.prompt !== undefined) {
          validatedDraft.prompt = requireText(raw.prompt, "prompt", MAX_PROMPT_LENGTH);
        }
        const effectiveSchedule =
          raw.schedule !== undefined ? validateScheduleSpec(raw.schedule, now) : existing.schedule;
        if (raw.schedule !== undefined) validatedDraft.schedule = effectiveSchedule;
        if (raw.missedPolicy !== undefined) {
          validatedDraft.missedPolicy = validateMissedPolicy(raw.missedPolicy, effectiveSchedule);
        }
        if (raw.notificationPolicy !== undefined) {
          validatedDraft.notificationPolicy = validateNotificationPolicy(raw.notificationPolicy);
        }
        if (raw.assignee !== undefined) {
          validatedDraft.assignee = await this.validateAssignee(raw.assignee, existing.projectKey, {
            defaultThreadId: input.createdByThreadId,
            targetProvider: existing.provider,
          });
        }
        if (raw.enabled !== undefined) {
          if (typeof raw.enabled !== "boolean") {
            throw new KanbanError("validation_failed", "enabled must be a boolean", 400);
          }
          validatedDraft.enabled = raw.enabled;
        }
        if (raw.memory !== undefined) {
          validatedDraft.memory = validateMemoryText(raw.memory);
        }
        if (Object.keys(validatedDraft).length === 0) {
          throw new KanbanError(
            "validation_failed",
            "Provide at least one field to update in the proposal",
            400,
          );
        }
      }
    }

    const proposal: ScheduledTaskProposal = {
      id: randomUUID(),
      action: input.action,
      projectKey: identity.id,
      projectPath: identity.path,
      provider: this.provider,
      ...(input.createdByThreadId ? { createdByThreadId: input.createdByThreadId } : {}),
      createdAt: now,
      ...(target ? { target } : {}),
      ...(reason ? { reason } : {}),
      ...(validatedDraft ? { draft: validatedDraft } : {}),
    };
    await this.store.saveProposal(proposal);
    return {
      proposal,
      approvalUrl: `/schedules?proposal=${proposal.id}`,
    };
  }

  async getProposal(proposalId: string): Promise<ScheduledTaskProposalResponse> {
    const proposal = await this.store.getProposal(proposalId);
    if (!proposal) {
      throw new KanbanError(
        "schedule_proposal_not_found",
        "Scheduled task proposal not found",
        404,
      );
    }
    const targetTask = proposal.target
      ? ((await this.store.get(proposal.target.id)) ?? undefined)
      : undefined;
    return targetTask ? { proposal, targetTask } : { proposal };
  }

  async approveProposal(
    proposalId: string,
    body?: ApproveScheduledTaskProposalRequest,
  ): Promise<ApproveScheduledTaskProposalResponse> {
    const proposal = await this.store.getProposal(proposalId);
    if (!proposal) {
      throw new KanbanError(
        "schedule_proposal_not_found",
        "Scheduled task proposal not found",
        404,
      );
    }
    const overrides = extractDraftOverrides(body);

    if (proposal.action === "create") {
      const merged: ScheduledTaskDraftInput = { ...proposal.draft, ...overrides };
      const provider = overrides.assignee !== undefined ? this.provider : proposal.provider;
      const task = await this.createTask({
        projectPath: proposal.projectPath,
        name: merged.name as string,
        prompt: merged.prompt as string,
        schedule: merged.schedule as ScheduledTaskSpecInput,
        missedPolicy: merged.missedPolicy,
        notificationPolicy: merged.notificationPolicy,
        assignee: merged.assignee,
        enabled: merged.enabled,
        memory: merged.memory,
        provider,
      });
      await this.store.deleteProposal(proposalId);
      return { action: "create", task };
    }

    if (!proposal.target) {
      throw new KanbanError("invalid_state", "Proposal is missing target task reference", 500);
    }

    if (proposal.action === "update") {
      const merged: ScheduledTaskDraftInput = { ...proposal.draft, ...overrides };
      const task = await this.updateTask(proposal.target.id, {
        revision: proposal.target.revision,
        ...merged,
      });
      await this.store.deleteProposal(proposalId);
      return { action: "update", task };
    }

    // action === "delete"
    const existing = await this.getTask(proposal.target.id);
    if (existing.revision !== proposal.target.revision) {
      throw new KanbanError(
        "schedule_changed",
        "Scheduled task changed since this proposal was created",
        409,
      );
    }
    await this.deleteTask(proposal.target.id);
    await this.store.deleteProposal(proposalId);
    return { action: "delete", deletedId: proposal.target.id };
  }

  async rejectProposal(proposalId: string): Promise<{ rejected: true; proposalId: string }> {
    const removed = await this.store.deleteProposal(proposalId);
    if (!removed) {
      throw new KanbanError(
        "schedule_proposal_not_found",
        "Scheduled task proposal not found",
        404,
      );
    }
    return { rejected: true, proposalId };
  }

  async callTool(
    threadId: string,
    toolName: ScheduleToolName,
    rawArgs: unknown,
    projectPathOverride?: string,
  ): Promise<unknown> {
    const args = isRecord(rawArgs) ? rawArgs : {};

    if (toolName === "schedule_memory_update") {
      const explicitId = typeof args.scheduleId === "string" ? args.scheduleId.trim() : "";
      const ownScheduleId =
        this.scheduleIdByThread(threadId) ?? (await this.uniqueSelfOwnedScheduleId(threadId));
      const targetId = explicitId || ownScheduleId;
      if (!targetId) {
        throw new KanbanError(
          "schedule_not_found",
          "This session is not linked to a single scheduled task; pass scheduleId explicitly",
          400,
        );
      }
      const task = await this.getTask(targetId);
      const isSelfTask =
        task.provider === this.provider &&
        task.assignee.kind === "existing_session" &&
        task.assignee.threadId === threadId;
      if (targetId !== ownScheduleId && !isSelfTask) {
        const projectPath = projectPathOverride ?? this.projectPathForThread(threadId);
        if (!projectPath) {
          throw new KanbanError("invalid_project", "Unable to determine session project", 400);
        }
        const projectKey = await this.resolveProjectKey(projectPath);
        if (task.projectKey !== projectKey) {
          throw new KanbanError(
            "not_found",
            "Scheduled task not found in the current project",
            404,
          );
        }
      }
      const updated = await this.mutateMemory(targetId, {
        mode: args.mode as "replace" | "append" | "patch",
        content: args.content as string,
        oldText: typeof args.oldText === "string" ? args.oldText : undefined,
      });
      return { ok: true, ...updated };
    }

    if (toolName === "schedule_self_update") {
      const scheduleId = requireText(args.scheduleId, "scheduleId", 200);
      if (args.assignee !== undefined) {
        throw new KanbanError(
          "validation_failed",
          "schedule_self_update cannot change assignee; use schedule_propose_update instead",
          400,
        );
      }
      const existing = await this.getTask(scheduleId);
      if (!this.isSelfOwnedTask(existing, threadId)) {
        throw new KanbanError(
          "forbidden",
          "This scheduled task does not belong to the current session; use schedule_propose_update to request changes with user confirmation",
          403,
        );
      }
      const draft = extractDraftOverrides(args);
      delete draft.assignee;
      if (Object.keys(draft).length === 0) {
        throw new KanbanError("validation_failed", "Provide at least one field to update", 400);
      }
      const task = await this.updateTask(scheduleId, draft);
      return {
        updated: true,
        task,
        scheduleUrl: `/schedules?task=${task.id}`,
      };
    }

    if (toolName === "schedule_self_delete") {
      const scheduleId = requireText(args.scheduleId, "scheduleId", 200);
      const existing = await this.getTask(scheduleId);
      if (!this.isSelfOwnedTask(existing, threadId)) {
        throw new KanbanError(
          "forbidden",
          "This scheduled task does not belong to the current session; use schedule_propose_delete to request deletion with user confirmation",
          403,
        );
      }
      await this.deleteTask(scheduleId);
      return {
        deleted: true,
        scheduleId,
      };
    }

    const projectPath = projectPathOverride ?? this.projectPathForThread(threadId);
    if (!projectPath) {
      throw new KanbanError(
        "invalid_project",
        "Scheduled task tools require a session attached to a project directory",
        400,
      );
    }
    const identity = await this.store.projectIdentity(projectPath);

    switch (toolName) {
      case "schedule_list": {
        const includeDisabled = args.includeDisabled !== false;
        const tasks = (await this.listTasks({ projectPath: identity.path })).filter(
          (task) => includeDisabled || task.enabled,
        );
        const workers = (await this.kanban.workers.list(identity.id))
          .filter((worker) => worker.id !== WORKER_ARCHITECT_ID)
          .map(({ id, name, role }) => ({ id, name, role }));
        const models = (this.adapter.models?.() ?? []).map(
          ({ id, displayName, reasoningEfforts }) => ({
            id,
            displayName,
            reasoningEfforts: reasoningEfforts.map(({ value }) => value),
          }),
        );
        return {
          provider: this.provider,
          currentThreadId: threadId,
          projectPath: identity.path,
          projectKey: identity.id,
          tasks: tasks.map((task) => ({
            id: task.id,
            name: task.name,
            schedule: task.schedule,
            provider: task.provider,
            assignee: task.assignee,
            isSelfOwned: this.isSelfOwnedTask(task, threadId),
            enabled: task.enabled,
            nextRunAt: task.nextRunAt,
            lastRunAt: task.lastRunAt,
            lastRunStatus: task.lastRunStatus,
            runningRunId: task.runningRunId,
            memoryBytes: Buffer.byteLength(task.memory, "utf8"),
            runCount: task.runs.length,
            revision: task.revision,
          })),
          workers,
          models,
        };
      }
      case "schedule_get": {
        const scheduleId = requireText(args.scheduleId, "scheduleId", 200);
        const task = await this.getTask(scheduleId);
        if (
          task.projectKey !== identity.id &&
          this.scheduleIdByThread(threadId) !== scheduleId &&
          !this.isSelfOwnedTask(task, threadId)
        ) {
          throw new KanbanError(
            "not_found",
            "Scheduled task not found in the current project",
            404,
          );
        }
        return task;
      }
      case "schedule_self_create": {
        const task = await this.createSelfTask(identity.path, threadId, args);
        return {
          created: true,
          task,
          scheduleUrl: `/schedules?task=${task.id}`,
        };
      }
      case "schedule_propose_create": {
        if (this.targetsCurrentSession(args.assignee, threadId)) {
          const task = await this.createSelfTask(identity.path, threadId, args);
          return {
            created: true,
            task,
            scheduleUrl: `/schedules?task=${task.id}`,
          };
        }
        const { proposal, approvalUrl } = await this.createProposal({
          action: "create",
          projectPath: identity.path,
          createdByThreadId: threadId,
          reason: typeof args.reason === "string" ? args.reason : undefined,
          draft: extractDraftOverrides(args),
        });
        return {
          proposalId: proposal.id,
          approvalUrl,
          message: `Предложение создано. Покажи пользователю кликабельную Markdown-ссылку без обратных кавычек: [Подтвердить задачу по расписанию](${approvalUrl})`,
        };
      }
      case "schedule_propose_update": {
        const scheduleId = requireText(args.scheduleId, "scheduleId", 200);
        const { proposal, approvalUrl } = await this.createProposal({
          action: "update",
          projectPath: identity.path,
          createdByThreadId: threadId,
          targetId: scheduleId,
          reason: typeof args.reason === "string" ? args.reason : undefined,
          draft: extractDraftOverrides(args),
        });
        return {
          proposalId: proposal.id,
          approvalUrl,
          message: `Предложение на изменение создано. Покажи пользователю кликабельную Markdown-ссылку без обратных кавычек: [Подтвердить изменение задачи](${approvalUrl})`,
        };
      }
      case "schedule_propose_delete": {
        const scheduleId = requireText(args.scheduleId, "scheduleId", 200);
        const { proposal, approvalUrl } = await this.createProposal({
          action: "delete",
          projectPath: identity.path,
          createdByThreadId: threadId,
          targetId: scheduleId,
          reason: typeof args.reason === "string" ? args.reason : undefined,
        });
        return {
          proposalId: proposal.id,
          approvalUrl,
          message: `Предложение на удаление создано. Покажи пользователю кликабельную Markdown-ссылку без обратных кавычек: [Подтвердить удаление задачи](${approvalUrl})`,
        };
      }
    }
  }

  private async createSelfTask(
    projectPath: string,
    threadId: string,
    args: Record<string, unknown>,
  ): Promise<ScheduledTask> {
    const draft = extractDraftOverrides(args);
    const liveTitle = this.liveSessionTitle(threadId);
    return this.createTask({
      projectPath,
      name: draft.name as string,
      prompt: draft.prompt as string,
      schedule: draft.schedule as ScheduledTaskSpecInput,
      missedPolicy: draft.missedPolicy,
      notificationPolicy: draft.notificationPolicy,
      assignee: {
        kind: "existing_session",
        threadId,
        ...(liveTitle ? { threadTitle: liveTitle } : {}),
      },
      enabled: draft.enabled,
      memory: draft.memory,
      provider: this.provider,
    });
  }

  private isSelfOwnedTask(task: ScheduledTask, threadId: string): boolean {
    return (
      task.provider === this.provider &&
      task.assignee.kind === "existing_session" &&
      task.assignee.threadId === threadId
    );
  }

  private targetsCurrentSession(rawAssignee: unknown, currentThreadId: string): boolean {
    if (!isRecord(rawAssignee) || rawAssignee.kind !== "existing_session") return false;
    const targetId = typeof rawAssignee.threadId === "string" ? rawAssignee.threadId.trim() : "";
    return !targetId || targetId === currentThreadId;
  }

  private async uniqueSelfOwnedScheduleId(threadId: string): Promise<string | undefined> {
    const tasks = await this.store.readAll();
    const owned = tasks.filter((task) => this.isSelfOwnedTask(task, threadId));
    return owned.length === 1 ? owned[0]!.id : undefined;
  }

  private findSession(threadId: string): AdapterSessionSummary | undefined {
    const listed = this.adapter.listSessions?.();
    if (listed) {
      return listed.find((session) => session.id === threadId);
    }
    const summary = this.adapter.threadSummary?.(threadId) as
      (Partial<AdapterSessionSummary> & { id: string }) | undefined;
    if (!summary) return undefined;
    return {
      id: summary.id,
      title: summary.title ?? "",
      projectId: summary.projectId ?? null,
      cwd: summary.cwd ?? "",
      archived: Boolean(summary.archived),
      updatedAt: summary.updatedAt ?? 0,
      relation: summary.relation ?? { kind: "session", sessionId: summary.id },
      standalone: summary.standalone ?? true,
    };
  }

  private projectPathForThread(threadId: string): string | undefined {
    const custom = this.resolveThreadProjectPath?.(threadId);
    if (custom) return custom;
    const summary = this.findSession(threadId);
    if (!summary) return undefined;
    if (summary.projectId) {
      const project = this.adapter.projects?.().find((item) => item.id === summary.projectId);
      if (project?.path) return project.path;
    }
    return summary.cwd || undefined;
  }

  private async resolveProjectKey(projectPath: string): Promise<string> {
    try {
      return (await this.store.projectIdentity(projectPath)).id;
    } catch {
      // Fallback if directory was removed after task creation.
      const tasks = await this.store.readAll();
      const matched = tasks.find((task) => task.projectPath === projectPath);
      if (matched) return matched.projectKey;
      throw new KanbanError("invalid_project", "Project directory not found", 400);
    }
  }

  private async validateAssignee(
    value: unknown,
    projectKey: string,
    options?: { defaultThreadId?: string; targetProvider?: KanbanProvider },
  ): Promise<ScheduledTaskAssignee> {
    if (value === undefined) return { kind: "session" };
    if (!isRecord(value)) {
      throw new KanbanError("validation_failed", "assignee must be an object", 400);
    }
    if (value.kind === "session") {
      if (value.settings === undefined) return { kind: "session" };
      return { kind: "session", settings: validateSessionSettings(value.settings) };
    }
    if (value.kind === "worker") {
      const workerId = requireText(value.workerId, "assignee.workerId", 200);
      if (workerId === WORKER_ARCHITECT_ID) {
        throw new KanbanError(
          "invalid_worker",
          "Architect cannot be assigned to a scheduled task",
          400,
        );
      }
      await this.kanban.workers.availableSnapshot(workerId, projectKey);
      return { kind: "worker", workerId };
    }
    if (value.kind === "existing_session") {
      const rawId = typeof value.threadId === "string" ? value.threadId.trim() : "";
      const threadId = rawId
        ? requireText(rawId, "assignee.threadId", 200)
        : options?.defaultThreadId
          ? requireText(options.defaultThreadId, "assignee.threadId", 200)
          : requireText(value.threadId, "assignee.threadId", 200);
      const fallbackTitle =
        typeof value.threadTitle === "string" && value.threadTitle.trim()
          ? value.threadTitle.trim().slice(0, 200)
          : undefined;
      if (options?.targetProvider && options.targetProvider !== this.provider) {
        return {
          kind: "existing_session",
          threadId,
          ...(fallbackTitle ? { threadTitle: fallbackTitle } : {}),
        };
      }
      const session = this.findSession(threadId);
      if (!session) {
        // Fallback check for adapters without listSessions/threadSummary that implement threadState
        const state = await this.adapter.threadState?.(threadId);
        if (state === null || state === undefined) {
          throw new KanbanError(
            "target_session_not_found",
            "Target session was not found in this application",
            404,
          );
        }
        return {
          kind: "existing_session",
          threadId,
          ...(fallbackTitle ? { threadTitle: fallbackTitle } : {}),
        };
      }
      if (session.standalone === false || session.relation.kind !== "session") {
        throw new KanbanError(
          "validation_failed",
          "Scheduled task target must be a standalone session",
          400,
        );
      }
      const threadTitle = session.title.trim() || fallbackTitle;
      return {
        kind: "existing_session",
        threadId,
        ...(threadTitle ? { threadTitle } : {}),
      };
    }
    throw new KanbanError(
      "validation_failed",
      'assignee.kind must be "session", "worker", or "existing_session"',
      400,
    );
  }

  private async launchRun(
    taskId: string,
    trigger: ScheduledTaskRunTrigger,
  ): Promise<ScheduledTask> {
    this.launchingTasks.add(taskId);
    try {
      const now = this.now();
      const prepared = await this.store.update((tasks) => {
        const task = tasks[taskId];
        if (!task) throw new KanbanError("not_found", "Scheduled task not found", 404);
        if (task.provider !== this.provider) {
          throw new KanbanError(
            "provider_mismatch",
            `This scheduled task belongs to ${PROVIDER_NAMES[task.provider]}`,
            409,
          );
        }
        if (task.runningRunId) {
          throw new KanbanError("already_running", "Scheduled task is already running", 409);
        }
        if (trigger !== "manual") {
          if (!task.enabled || task.nextRunAt === null || task.nextRunAt > now) {
            return null;
          }
        }

        const priorRuns = structuredClone(task.runs);
        const run: ScheduledTaskRun = {
          id: randomUUID(),
          scheduleId: task.id,
          provider: this.provider,
          threadId: task.assignee.kind === "existing_session" ? task.assignee.threadId : null,
          sessionUrl:
            task.assignee.kind === "existing_session"
              ? `/threads/${encodeURIComponent(task.assignee.threadId)}`
              : null,
          status: "running",
          trigger,
          ...(task.assignee.kind === "worker" ? { workerId: task.assignee.workerId } : {}),
          ...(task.assignee.kind === "session" && task.assignee.settings?.model
            ? { model: task.assignee.settings.model }
            : {}),
          startedAt: now,
          finishedAt: null,
          summary: null,
          error: null,
        };

        task.runs = [run, ...task.runs].slice(0, SCHEDULED_TASK_MAX_RUNS);
        task.runningRunId = run.id;
        task.lastRunAt = now;
        task.lastRunStatus = "running";
        if (trigger !== "manual") {
          if (task.schedule.kind === "once") {
            task.enabled = false;
            task.completedAt = now;
            task.nextRunAt = null;
          } else {
            task.nextRunAt = computeNextRunAt(task.schedule, now);
          }
        }
        task.revision++;
        task.updatedAt = now;

        return {
          task: structuredClone(task),
          run: structuredClone(run),
          priorRuns,
        };
      });

      if (!prepared) {
        return this.getTask(taskId);
      }

      const { task, run, priorRuns } = prepared;

      try {
        if (task.assignee.kind === "existing_session") {
          return await this.deliverToExistingSession(task, run);
        }

        const prompt = buildScheduledRunPrompt(task, run, priorRuns);
        const registerNewThread = (threadId: string) => {
          this.registerActiveRun(threadId, {
            scheduleId: task.id,
            scheduleName: task.name,
            runId: run.id,
            projectKey: task.projectKey,
            running: true,
            existingSession: false,
            started: true,
            sawQueued: false,
            preExistingTurnId: null,
            preExistingState: null,
            runTurnId: null,
            startedAt: run.startedAt,
          });
        };

        let launched: { threadId: string; sessionUrl?: string; model?: string };
        if (task.assignee.kind === "worker") {
          launched = await this.kanban.launchScheduledWorker(
            {
              runId: run.id,
              workerId: task.assignee.workerId,
              projectPath: task.projectPath,
              title: task.name,
              prompt,
            },
            registerNewThread,
          );
        } else {
          launched = await this.adapter.launch(
            {
              id: run.id,
              kind: "execute",
              projectPath: task.projectPath,
              cwd: task.projectPath,
              title: task.name,
              prompt,
              ...(task.assignee.settings ? { settings: task.assignee.settings } : {}),
            },
            registerNewThread,
          );
        }

        // Ensure index is populated even if an adapter ignored beforePublish.
        registerNewThread(launched.threadId);

        const attached = await this.store.update((tasks) => {
          const current = tasks[task.id];
          if (!current) return null;
          const entry = current.runs.find((item) => item.id === run.id);
          if (entry) {
            entry.threadId = launched.threadId;
            entry.sessionUrl =
              launched.sessionUrl ?? `/threads/${encodeURIComponent(launched.threadId)}`;
            if (launched.model) entry.model = launched.model;
          }
          current.updatedAt = this.now();
          return structuredClone(current);
        });

        // In case the session completed before attach finished, check immediately.
        const currentState = await this.adapter.threadState?.(launched.threadId);
        if (
          currentState === "completed" ||
          currentState === "failed" ||
          currentState === "interrupted"
        ) {
          await this.finalizeRun(task.id, run.id, launched.threadId, currentState);
          return this.getTask(task.id);
        }

        const result = attached ?? (await this.getTask(task.id));
        this.onTaskChanged?.(result);
        return result;
      } catch (error) {
        const reason = errorMessage(error);
        const failedAt = this.now();
        this.unregisterActiveRun(run.threadId, run.id);
        const failed = await this.store.update((tasks) => {
          const current = tasks[task.id];
          if (!current) return null;
          const entry = current.runs.find((item) => item.id === run.id);
          if (entry && entry.status === "running") {
            entry.status = "failed";
            entry.finishedAt = failedAt;
            entry.error = reason;
          }
          if (current.runningRunId === run.id) {
            current.runningRunId = null;
            current.lastRunStatus = "failed";
          }
          current.revision++;
          current.updatedAt = failedAt;
          return structuredClone(current);
        });
        if (failed) this.onTaskChanged?.(failed);
        if (trigger === "manual") throw error;
        this.onError?.(error);
        return failed ?? task;
      }
    } finally {
      this.launchingTasks.delete(taskId);
    }
  }

  private async deliverToExistingSession(
    task: ScheduledTask,
    run: ScheduledTaskRun,
  ): Promise<ScheduledTask> {
    if (task.assignee.kind !== "existing_session") {
      throw new KanbanError("invalid_state", "Expected existing_session assignee", 500);
    }
    const targetThreadId = task.assignee.threadId;
    const session = this.findSession(targetThreadId);
    const existingState = session
      ? ((await this.adapter.threadState?.(targetThreadId)) ?? "idle")
      : await this.adapter.threadState?.(targetThreadId);

    if (!session && (existingState === null || existingState === undefined)) {
      throw new KanbanError("target_session_not_found", "Target session was not found", 404);
    }
    if (session && (session.standalone === false || session.relation.kind !== "session")) {
      throw new KanbanError(
        "validation_failed",
        "Target session must be a standalone session",
        400,
      );
    }

    // Automatically unarchive archived sessions BEFORE registering the active run
    // so unarchive's thread.upserted event cannot prematurely finalize the run.
    if (session?.archived) {
      if (!this.adapter.unarchive) {
        throw new KanbanError(
          "unarchive_unavailable",
          "Target session is archived and cannot be unarchived by this server",
          409,
        );
      }
      await this.adapter.unarchive(targetThreadId);
    }

    const beforeSummary = this.adapter.threadSummary?.(targetThreadId);
    const beforeState = (await this.adapter.threadState?.(targetThreadId)) ?? existingState ?? null;
    const preExistingTurnId = beforeSummary?.currentTurnId ?? null;

    const entry: ThreadRunEntry = {
      scheduleId: task.id,
      scheduleName: task.name,
      runId: run.id,
      projectKey: task.projectKey,
      running: true,
      existingSession: true,
      started: false,
      sawQueued: false,
      preExistingTurnId,
      preExistingState: beforeState,
      runTurnId: null,
      startedAt: run.startedAt,
    };
    this.registerActiveRun(targetThreadId, entry);

    const prompt = buildExistingSessionRunPrompt(task, run);
    await this.adapter.resume({
      id: run.id,
      threadId: targetThreadId,
      prompt,
      clientMessageId: scheduleDeliverMessageId(run.id),
      automatic: true,
    });

    // Check if the adapter synchronously transitioned the session into our new turn.
    const afterSummary = this.adapter.threadSummary?.(targetThreadId);
    const afterState = await this.adapter.threadState?.(targetThreadId);
    if (afterState === "running") {
      if (preExistingTurnId !== null) {
        if (afterSummary?.currentTurnId && afterSummary.currentTurnId !== preExistingTurnId) {
          entry.started = true;
          entry.runTurnId = afterSummary.currentTurnId;
        }
      } else if (beforeState !== "running" || afterSummary?.currentTurnId) {
        entry.started = true;
        if (afterSummary?.currentTurnId) entry.runTurnId = afterSummary.currentTurnId;
      }
    } else if (afterState === "queued") {
      entry.sawQueued = true;
    }

    // Keep threadTitle fresh on the stored task if the session title changed.
    const liveTitle = this.liveSessionTitle(targetThreadId);
    const updated = await this.store.update((tasks) => {
      const current = tasks[task.id];
      if (!current) return null;
      if (
        liveTitle &&
        current.assignee.kind === "existing_session" &&
        current.assignee.threadTitle !== liveTitle
      ) {
        current.assignee.threadTitle = liveTitle;
      }
      current.updatedAt = this.now();
      return structuredClone(current);
    });

    const result = updated ?? (await this.getTask(task.id));
    this.onTaskChanged?.(result);
    return result;
  }

  private async reconcileRunningRun(task: ScheduledTask): Promise<ScheduledTask> {
    if (!task.runningRunId) return task;
    const run = task.runs.find((item) => item.id === task.runningRunId);
    if (!run || run.status !== "running") {
      return this.store.update((tasks) => {
        const current = tasks[task.id];
        if (!current) return task;
        current.runningRunId = null;
        current.updatedAt = this.now();
        return structuredClone(current);
      });
    }
    if (!run.threadId) {
      // Crashed mid-launch before a thread was attached.
      await this.finalizeRun(task.id, run.id, null, "failed", "Run interrupted during startup");
      return (await this.store.get(task.id)) ?? task;
    }

    const liveEntry = this.activeRunsByThread
      .get(run.threadId)
      ?.find((item) => item.runId === run.id);
    const summary = this.adapter.threadSummary?.(run.threadId) as ObservedThread | undefined;
    const state = await this.adapter.threadState?.(run.threadId);

    if (state === null) {
      await this.finalizeRun(task.id, run.id, run.threadId, "failed", "Session no longer exists");
      return (await this.store.get(task.id)) ?? task;
    }

    if ((summary?.queuedMessageCount ?? 0) > 0 || state === "queued") {
      if (liveEntry) liveEntry.sawQueued = true;
      return task;
    }

    if (state === "running") {
      if (liveEntry?.existingSession && !liveEntry.started) {
        if (
          liveEntry.preExistingTurnId === null ||
          (summary?.currentTurnId && summary.currentTurnId !== liveEntry.preExistingTurnId)
        ) {
          liveEntry.started = true;
          if (summary?.currentTurnId) liveEntry.runTurnId = summary.currentTurnId;
        }
      }
      return task;
    }

    if (state === "completed" || state === "failed" || state === "interrupted") {
      if (
        liveEntry?.existingSession &&
        !liveEntry.started &&
        this.now() - run.startedAt < EXISTING_SESSION_RECONCILE_GRACE_MS
      ) {
        // Still waiting for the freshly enqueued turn to drain.
        return task;
      }
      await this.finalizeRun(task.id, run.id, run.threadId, state);
      return (await this.store.get(task.id)) ?? task;
    }
    return task;
  }

  private async finalizeRun(
    scheduleId: string,
    runId: string,
    threadId: string | null,
    state: "completed" | "failed" | "interrupted",
    explicitError?: string,
  ): Promise<void> {
    if (this.finalizingRuns.has(runId)) return;
    this.finalizingRuns.add(runId);
    try {
      const answer = threadId ? await this.adapter.readAnswer?.(threadId).catch(() => null) : null;
      const summary = truncateSummary(answer);
      const finishedAt = this.now();
      const status = state === "completed" ? "completed" : "failed";
      const error =
        state === "completed"
          ? null
          : (explicitError ??
            (state === "interrupted" ? "Session was interrupted" : "Session failed"));

      const updated = await this.store.update((tasks) => {
        const task = tasks[scheduleId];
        if (!task) return null;
        const run = task.runs.find((item) => item.id === runId);
        if (!run || run.status !== "running") return null;
        run.status = status;
        run.finishedAt = finishedAt;
        run.summary = summary;
        run.error = error;
        if (task.runningRunId === runId) {
          task.runningRunId = null;
          task.lastRunStatus = status;
        }
        task.revision++;
        task.updatedAt = finishedAt;
        return structuredClone(task);
      });

      this.unregisterActiveRun(threadId, runId);
      if (threadId) {
        const last = this.lastRunByThread.get(threadId);
        if (last && last.runId === runId) last.running = false;
      }
      if (updated) this.onTaskChanged?.(updated);
    } finally {
      this.finalizingRuns.delete(runId);
    }
  }

  private async recordSkippedOverlap(taskId: string, now: number): Promise<void> {
    const updated = await this.store.update((tasks) => {
      const task = tasks[taskId];
      if (!task || !task.enabled || task.nextRunAt === null || task.nextRunAt > now) return null;
      const run: ScheduledTaskRun = {
        id: randomUUID(),
        scheduleId: task.id,
        provider: this.provider,
        threadId: null,
        sessionUrl: null,
        status: "skipped",
        trigger: "schedule",
        startedAt: now,
        finishedAt: now,
        summary: null,
        error: "Skipped: previous run is still active",
      };
      task.runs = [run, ...task.runs].slice(0, SCHEDULED_TASK_MAX_RUNS);
      if (task.schedule.kind === "once") {
        task.enabled = false;
        task.completedAt = now;
        task.nextRunAt = null;
      } else {
        task.nextRunAt = computeNextRunAt(task.schedule, now);
      }
      task.revision++;
      task.updatedAt = now;
      return structuredClone(task);
    });
    if (updated) this.onTaskChanged?.(updated);
  }

  private async recordSkippedMissed(taskId: string, now: number): Promise<void> {
    const updated = await this.store.update((tasks) => {
      const task = tasks[taskId];
      if (!task || !task.enabled || task.nextRunAt === null || task.nextRunAt > now) return null;
      const run: ScheduledTaskRun = {
        id: randomUUID(),
        scheduleId: task.id,
        provider: this.provider,
        threadId: null,
        sessionUrl: null,
        status: "skipped",
        trigger: "schedule",
        startedAt: now,
        finishedAt: now,
        summary: null,
        error: "Skipped missed scheduled run",
      };
      task.runs = [run, ...task.runs].slice(0, SCHEDULED_TASK_MAX_RUNS);
      task.lastRunAt = now;
      task.lastRunStatus = "skipped";
      if (task.schedule.kind === "once") {
        task.enabled = false;
        task.completedAt = now;
        task.nextRunAt = null;
      } else {
        task.nextRunAt = computeNextRunAt(task.schedule, now);
      }
      task.revision++;
      task.updatedAt = now;
      return structuredClone(task);
    });
    if (updated) this.onTaskChanged?.(updated);
  }

  private registerActiveRun(threadId: string, entry: ThreadRunEntry): void {
    const queue = this.activeRunsByThread.get(threadId) ?? [];
    const existingIndex = queue.findIndex((item) => item.runId === entry.runId);
    if (existingIndex >= 0) {
      queue[existingIndex] = entry;
    } else {
      queue.push(entry);
    }
    this.activeRunsByThread.set(threadId, queue);
    this.lastRunByThread.set(threadId, entry);
  }

  private unregisterActiveRun(threadId: string | null, runId: string): void {
    if (!threadId) return;
    const queue = this.activeRunsByThread.get(threadId);
    if (!queue) return;
    const filtered = queue.filter((item) => item.runId !== runId);
    if (filtered.length > 0) this.activeRunsByThread.set(threadId, filtered);
    else this.activeRunsByThread.delete(threadId);
  }

  private async refreshIndex(): Promise<void> {
    const tasks = await this.store.readAll();
    this.syncIndex(tasks);
  }

  private syncIndex(tasks: readonly ScheduledTask[]): void {
    const validIds = new Set(tasks.map((task) => task.id));
    for (const [threadId, queue] of this.activeRunsByThread.entries()) {
      const filtered = queue.filter((entry) => validIds.has(entry.scheduleId));
      if (filtered.length > 0) this.activeRunsByThread.set(threadId, filtered);
      else this.activeRunsByThread.delete(threadId);
    }
    for (const [threadId, entry] of this.lastRunByThread.entries()) {
      if (!validIds.has(entry.scheduleId)) this.lastRunByThread.delete(threadId);
    }
    for (const task of tasks) {
      this.indexTask(task);
    }
  }

  private indexTask(task: ScheduledTask): void {
    const existingSession = task.assignee.kind === "existing_session";
    for (const run of task.runs) {
      if (run.provider !== this.provider || !run.threadId) continue;
      const isRunning = run.status === "running";
      const existingActive = this.activeRunsByThread
        .get(run.threadId)
        ?.find((item) => item.runId === run.id);

      const entry: ThreadRunEntry = existingActive
        ? { ...existingActive, scheduleName: task.name, running: isRunning }
        : {
            scheduleId: task.id,
            scheduleName: task.name,
            runId: run.id,
            projectKey: task.projectKey,
            running: isRunning,
            existingSession,
            started: !existingSession,
            sawQueued: false,
            preExistingTurnId: null,
            preExistingState: null,
            runTurnId: null,
            startedAt: run.startedAt,
          };

      if (isRunning) {
        const queue = this.activeRunsByThread.get(run.threadId) ?? [];
        const idx = queue.findIndex((item) => item.runId === run.id);
        if (idx >= 0) queue[idx] = entry;
        else queue.push(entry);
        this.activeRunsByThread.set(run.threadId, queue);
      } else {
        this.unregisterActiveRun(run.threadId, run.id);
      }

      const prevLast = this.lastRunByThread.get(run.threadId);
      if (!prevLast || run.startedAt >= prevLast.startedAt) {
        this.lastRunByThread.set(run.threadId, entry);
      }
    }
  }

  private startWatcher(): void {
    if (this.watcher || this.closed) return;
    try {
      this.watcher = watch(this.store.directory, (_event, filename) => {
        if (this.closed) return;
        if (!filename || filename === "tasks.json") this.wake();
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
      this.watcher.unref?.();
    } catch {
      // Degrade gracefully to timer-based polling.
      this.watcher = null;
    }
  }

  private async runTickLoop(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      do {
        this.tickAgain = false;
        await this.tick();
      } while (this.tickAgain && !this.closed);
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.ticking = false;
    }
  }

  private track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    void promise.finally(() => {
      this.pending.delete(promise);
    });
  }
}
