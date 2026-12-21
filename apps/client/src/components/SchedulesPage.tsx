import {
  SCHEDULED_TASK_MAX_INTERVAL_MINUTES,
  SCHEDULED_TASK_MEMORY_MAX_BYTES,
  SCHEDULED_TASK_MIN_INTERVAL_MINUTES,
  WORKER_ARCHITECT_ID,
  type ApproveScheduledTaskProposalRequest,
  type KanbanProvider,
  type ModelOption,
  type Project,
  type ScheduledTask,
  type ScheduledTaskAssignee,
  type ScheduledTaskDraft,
  type ScheduledTaskMissedPolicy,
  type ScheduledTaskNotificationPolicy,
  type ScheduledTaskProposalResponse,
  type ScheduledTaskRun,
  type ScheduledTaskSessionOption,
  type ScheduledTaskSpec,
  type ScheduledTasksProjectRef,
  type ScheduledTasksResponse,
  type SessionSettings,
  type UiLanguage,
  type WorkerCatalogue,
  type WorkerProfile,
} from "@codexnest/protocol";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { application } from "../application";
import { useConnection } from "../connection";
import { localizeKnownServerText, useI18n, type Translate } from "../i18n";
import { ActionLabel } from "./ActionLabel";
import { Dialog } from "./Dialog";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronRightIcon,
  ModelIcon,
  PlayIcon,
  PlusIcon,
  ScheduleIcon,
  SearchIcon,
  TrashIcon,
  WorkerIcon,
  XIcon,
} from "./Icons";
import { SearchablePicker, type SearchablePickerOption } from "./SearchablePicker";
import { WorkspaceHeader } from "./WorkspaceHeader";
import "./schedules.css";

const PROVIDER_NAMES: Record<KanbanProvider, string> = {
  codex: "CodexNest",
  claude: "ClaudeNest",
  gemini: "GeminiNest",
  open: "OpenNest",
};

type IntervalUnit = "minutes" | "hours" | "days";
type CronPreset = "daily" | "weekdays" | "weekly" | "custom";

type ScheduleFormState = {
  name: string;
  prompt: string;
  kind: ScheduledTaskSpec["kind"];
  onceLocal: string;
  intervalAmount: string;
  intervalUnit: IntervalUnit;
  cronPreset: CronPreset;
  cronTime: string;
  cronDays: number[];
  cronExpression: string;
  cronTimezone: string;
  missedPolicy: ScheduledTaskMissedPolicy;
  notificationPolicy: ScheduledTaskNotificationPolicy;
  enabled: boolean;
  assigneeKind: ScheduledTaskAssignee["kind"];
  model: string;
  reasoningEffort: string;
  workerId: string;
  threadId: string;
  threadTitle: string;
  memory: string;
};

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_KEYS: Record<number, string> = {
  1: "Пн",
  2: "Вт",
  3: "Ср",
  4: "Чт",
  5: "Пт",
  6: "Сб",
  0: "Вс",
};

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toDateTimeLocalValue(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function fromDateTimeLocalValue(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = new Date(value);
  const ms = parsed.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function defaultOnceLocalValue(): string {
  const inOneHour = Date.now() + 60 * 60 * 1000;
  const rounded = Math.ceil(inOneHour / (5 * 60 * 1000)) * (5 * 60 * 1000);
  return toDateTimeLocalValue(rounded);
}

function intervalPartsFromMinutes(everyMinutes: number): {
  amount: number;
  unit: IntervalUnit;
} {
  if (everyMinutes >= 1440 && everyMinutes % 1440 === 0) {
    return { amount: everyMinutes / 1440, unit: "days" };
  }
  if (everyMinutes >= 60 && everyMinutes % 60 === 0) {
    return { amount: everyMinutes / 60, unit: "hours" };
  }
  return { amount: everyMinutes, unit: "minutes" };
}

function minutesFromIntervalParts(amountText: string, unit: IntervalUnit): number | null {
  const parsed = Number(amountText);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  const multiplier = unit === "days" ? 1440 : unit === "hours" ? 60 : 1;
  const minutes = parsed * multiplier;
  if (
    minutes < SCHEDULED_TASK_MIN_INTERVAL_MINUTES ||
    minutes > SCHEDULED_TASK_MAX_INTERVAL_MINUTES
  ) {
    return null;
  }
  return minutes;
}

function parseCronPreset(expression: string): {
  preset: CronPreset;
  time: string;
  days: number[];
} {
  const trimmed = expression.trim().replace(/\s+/g, " ");
  const dailyMatch = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(trimmed);
  if (dailyMatch) {
    const minute = Number(dailyMatch[1]);
    const hour = Number(dailyMatch[2]);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      return { preset: "daily", time: `${pad2(hour)}:${pad2(minute)}`, days: [1, 2, 3, 4, 5] };
    }
  }
  const weekdaysMatch = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(trimmed);
  if (weekdaysMatch) {
    const minute = Number(weekdaysMatch[1]);
    const hour = Number(weekdaysMatch[2]);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      return { preset: "weekdays", time: `${pad2(hour)}:${pad2(minute)}`, days: [1, 2, 3, 4, 5] };
    }
  }
  const weeklyMatch = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7](?:,[0-7])*)$/.exec(trimmed);
  if (weeklyMatch) {
    const minute = Number(weeklyMatch[1]);
    const hour = Number(weeklyMatch[2]);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const days = Array.from(new Set(weeklyMatch[3]!.split(",").map((part) => Number(part) % 7)));
      return { preset: "weekly", time: `${pad2(hour)}:${pad2(minute)}`, days };
    }
  }
  return { preset: "custom", time: "09:00", days: [1, 3, 5] };
}

function buildCronExpression(preset: CronPreset, time: string, days: number[]): string {
  const [hourStr, minuteStr] = time.split(":");
  const hour = Math.max(0, Math.min(23, Number(hourStr ?? "9") || 0));
  const minute = Math.max(0, Math.min(59, Number(minuteStr ?? "0") || 0));
  if (preset === "daily") return `${minute} ${hour} * * *`;
  if (preset === "weekdays") return `${minute} ${hour} * * 1-5`;
  if (preset === "weekly") {
    const normalized = WEEKDAY_ORDER.filter((day) => days.includes(day));
    const dayField = normalized.length ? normalized.join(",") : "1";
    return `${minute} ${hour} * * ${dayField}`;
  }
  return `${minute} ${hour} * * *`;
}

function formatDateTime(ms: number | null, language: UiLanguage): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  try {
    return new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function describeSchedule(spec: ScheduledTaskSpec, t: Translate, language: UiLanguage): string {
  if (spec.kind === "once") {
    return t("Однократно · {{date}}", { date: formatDateTime(spec.runAt, language) });
  }
  if (spec.kind === "interval") {
    const { amount, unit } = intervalPartsFromMinutes(spec.everyMinutes);
    if (unit === "days") return t("Каждые {{count}} дн", { count: amount });
    if (unit === "hours") return t("Каждые {{count}} ч", { count: amount });
    return t("Каждые {{count}} мин", { count: amount });
  }
  const parsed = parseCronPreset(spec.expression);
  const tzSuffix = spec.timezone ? ` · ${spec.timezone}` : "";
  if (parsed.preset === "daily") {
    return `${t("Ежедневно в {{time}}", { time: parsed.time })}${tzSuffix}`;
  }
  if (parsed.preset === "weekdays") {
    return `${t("По будням в {{time}}", { time: parsed.time })}${tzSuffix}`;
  }
  if (parsed.preset === "weekly") {
    const daysText = WEEKDAY_ORDER.filter((day) => parsed.days.includes(day))
      .map((day) => t(WEEKDAY_KEYS[day]!))
      .join(", ");
    return `${t("По дням ({{days}}) в {{time}}", { days: daysText, time: parsed.time })}${tzSuffix}`;
  }
  return `${t("Cron: {{expression}}", { expression: spec.expression })}${tzSuffix}`;
}

function createEmptyFormState(): ScheduleFormState {
  const tz = defaultTimezone();
  return {
    name: "",
    prompt: "",
    kind: "cron",
    onceLocal: defaultOnceLocalValue(),
    intervalAmount: "60",
    intervalUnit: "minutes",
    cronPreset: "daily",
    cronTime: "09:00",
    cronDays: [1, 3, 5],
    cronExpression: "0 9 * * *",
    cronTimezone: tz,
    missedPolicy: "skip",
    notificationPolicy: "attention",
    enabled: true,
    assigneeKind: "session",
    model: "",
    reasoningEffort: "",
    workerId: "",
    threadId: "",
    threadTitle: "",
    memory: "",
  };
}

function formStateFromSpecAndFields(input: {
  name?: string;
  prompt?: string;
  schedule?: ScheduledTaskSpec;
  missedPolicy?: ScheduledTaskMissedPolicy;
  notificationPolicy?: ScheduledTaskNotificationPolicy;
  enabled?: boolean;
  assignee?: ScheduledTaskAssignee;
  memory?: string;
}): ScheduleFormState {
  const base = createEmptyFormState();
  const schedule = input.schedule;
  if (schedule?.kind === "once") {
    base.kind = "once";
    base.onceLocal = toDateTimeLocalValue(schedule.runAt);
  } else if (schedule?.kind === "interval") {
    base.kind = "interval";
    const parts = intervalPartsFromMinutes(schedule.everyMinutes);
    base.intervalAmount = String(parts.amount);
    base.intervalUnit = parts.unit;
  } else if (schedule?.kind === "cron") {
    base.kind = "cron";
    const parsed = parseCronPreset(schedule.expression);
    base.cronPreset = parsed.preset;
    base.cronTime = parsed.time;
    base.cronDays = parsed.days;
    base.cronExpression = schedule.expression;
    base.cronTimezone = schedule.timezone ?? defaultTimezone();
  }
  base.name = input.name ?? "";
  base.prompt = input.prompt ?? "";
  base.missedPolicy = input.missedPolicy ?? (schedule?.kind === "once" ? "catch_up_once" : "skip");
  base.notificationPolicy = input.notificationPolicy ?? "attention";
  base.enabled = input.enabled ?? true;
  if (input.assignee?.kind === "worker") {
    base.assigneeKind = "worker";
    base.workerId = input.assignee.workerId;
  } else if (input.assignee?.kind === "existing_session") {
    base.assigneeKind = "existing_session";
    base.threadId = input.assignee.threadId;
    base.threadTitle = input.assignee.threadTitle ?? "";
  } else if (input.assignee?.kind === "session") {
    base.assigneeKind = "session";
    base.model = input.assignee.settings?.model ?? "";
    base.reasoningEffort = input.assignee.settings?.reasoningEffort ?? "";
  } else {
    base.assigneeKind = "session";
    base.model = "";
    base.reasoningEffort = "";
  }
  base.memory = input.memory ?? "";
  return base;
}

function buildScheduleSpec(
  form: ScheduleFormState,
  t: Translate,
): { spec: ScheduledTaskSpec } | { error: string } {
  if (form.kind === "once") {
    const runAt = fromDateTimeLocalValue(form.onceLocal);
    if (runAt === null) {
      return { error: t("Укажите корректные дату и время запуска.") };
    }
    return { spec: { kind: "once", runAt } };
  }
  if (form.kind === "interval") {
    const everyMinutes = minutesFromIntervalParts(form.intervalAmount, form.intervalUnit);
    if (everyMinutes === null) {
      return {
        error: t("Интервал должен быть от 1 минуты до 30 дней (43 200 минут)."),
      };
    }
    return { spec: { kind: "interval", everyMinutes } };
  }
  const expression = form.cronExpression.trim().replace(/\s+/g, " ");
  if (expression.split(" ").length !== 5) {
    return {
      error: t("Cron-выражение должно содержать 5 полей (минута час день месяц день_недели)."),
    };
  }
  const timezone = form.cronTimezone.trim();
  return {
    spec: {
      kind: "cron",
      expression,
      ...(timezone ? { timezone } : {}),
    },
  };
}

function shortSessionId(threadId: string): string {
  const trimmed = threadId.trim();
  return trimmed.length > 16 ? `${trimmed.slice(0, 8)}…` : trimmed;
}

function resolveSessionTitle(
  threadId: string,
  threadTitle: string | undefined,
  sessions?: readonly ScheduledTaskSessionOption[],
): string {
  const live = sessions?.find((session) => session.id === threadId)?.title.trim();
  if (live) return live;
  const fallback = threadTitle?.trim();
  if (fallback) return fallback;
  return shortSessionId(threadId);
}

function buildAssignee(
  form: ScheduleFormState,
  t: Translate,
  baseSettings?: SessionSettings,
  sessions?: readonly ScheduledTaskSessionOption[],
): { assignee: ScheduledTaskAssignee } | { error: string } {
  if (form.assigneeKind === "worker") {
    if (!form.workerId.trim()) {
      return { error: t("Выберите работника проекта.") };
    }
    return { assignee: { kind: "worker", workerId: form.workerId.trim() } };
  }
  if (form.assigneeKind === "existing_session") {
    const threadId = form.threadId.trim();
    if (!threadId) {
      return { error: t("Выберите существующую сессию.") };
    }
    const matchedTitle =
      sessions?.find((session) => session.id === threadId)?.title.trim() ||
      form.threadTitle.trim() ||
      undefined;
    return {
      assignee: {
        kind: "existing_session",
        threadId,
        ...(matchedTitle ? { threadTitle: matchedTitle } : {}),
      },
    };
  }
  const hasBaseSettings = Boolean(baseSettings);
  if (!hasBaseSettings && !form.model && !form.reasoningEffort) {
    return { assignee: { kind: "session" } };
  }
  const settings: SessionSettings = {
    ...(baseSettings ?? {}),
    collaborationMode: baseSettings?.collaborationMode ?? "default",
  };
  if (form.model) settings.model = form.model;
  else delete settings.model;
  if (form.reasoningEffort) settings.reasoningEffort = form.reasoningEffort;
  else delete settings.reasoningEffort;
  return { assignee: { kind: "session", settings } };
}

function formatNumber(value: number, language: UiLanguage): string {
  return value.toLocaleString(language === "en" ? "en-US" : "ru-RU");
}

function specsEqual(a: ScheduledTaskSpec, b: ScheduledTaskSpec): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "once" && b.kind === "once") return a.runAt === b.runAt;
  if (a.kind === "interval" && b.kind === "interval") return a.everyMinutes === b.everyMinutes;
  if (a.kind === "cron" && b.kind === "cron") {
    return a.expression === b.expression && (a.timezone ?? "") === (b.timezone ?? "");
  }
  return false;
}

function sessionSettingsEqual(a?: SessionSettings, b?: SessionSettings): boolean {
  if (!a && !b) return true;
  if (!a || !b) {
    const defined = a ?? b;
    return (
      defined?.collaborationMode === "default" &&
      !defined.model &&
      !defined.reasoningEffort &&
      defined.openRouterEndpoint === undefined &&
      defined.serviceTier === undefined &&
      defined.personality === undefined
    );
  }
  return (
    a.collaborationMode === b.collaborationMode &&
    (a.model ?? "") === (b.model ?? "") &&
    (a.reasoningEffort ?? "") === (b.reasoningEffort ?? "") &&
    (a.openRouterEndpoint ?? null) === (b.openRouterEndpoint ?? null) &&
    (a.serviceTier ?? "") === (b.serviceTier ?? "") &&
    (a.personality ?? "") === (b.personality ?? "")
  );
}

function assigneesEqual(a: ScheduledTaskAssignee, b: ScheduledTaskAssignee): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "worker" && b.kind === "worker") return a.workerId === b.workerId;
  if (a.kind === "existing_session" && b.kind === "existing_session") {
    return a.threadId === b.threadId;
  }
  if (a.kind === "session" && b.kind === "session") {
    return sessionSettingsEqual(a.settings, b.settings);
  }
  return false;
}

function scheduleFormFieldsEqual(a: ScheduleFormState, b: ScheduleFormState): boolean {
  return (
    a.kind === b.kind &&
    a.onceLocal === b.onceLocal &&
    a.intervalAmount === b.intervalAmount &&
    a.intervalUnit === b.intervalUnit &&
    a.cronExpression.trim().replace(/\s+/g, " ") === b.cronExpression.trim().replace(/\s+/g, " ") &&
    a.cronTimezone.trim() === b.cronTimezone.trim()
  );
}

function formsEqual(a: ScheduleFormState, b: ScheduleFormState): boolean {
  return (
    a.name === b.name &&
    a.prompt === b.prompt &&
    a.kind === b.kind &&
    a.onceLocal === b.onceLocal &&
    a.intervalAmount === b.intervalAmount &&
    a.intervalUnit === b.intervalUnit &&
    a.cronPreset === b.cronPreset &&
    a.cronTime === b.cronTime &&
    a.cronDays.length === b.cronDays.length &&
    a.cronDays.every((day, index) => day === b.cronDays[index]) &&
    a.cronExpression === b.cronExpression &&
    a.cronTimezone === b.cronTimezone &&
    a.missedPolicy === b.missedPolicy &&
    a.notificationPolicy === b.notificationPolicy &&
    a.enabled === b.enabled &&
    a.assigneeKind === b.assigneeKind &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.workerId === b.workerId &&
    a.threadId === b.threadId
  );
}

function resolveInternalPath(url: string): string | null {
  if (url.startsWith("/")) return url;
  try {
    const parsed = new URL(url);
    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    return null;
  }
  return null;
}

function runStatusLabel(status: ScheduledTaskRun["status"], t: Translate): string {
  switch (status) {
    case "running":
      return t("Выполняется");
    case "completed":
      return t("Завершён");
    case "failed":
      return t("Ошибка");
    case "skipped":
      return t("Пропущен");
  }
}

function runTriggerLabel(trigger: ScheduledTaskRun["trigger"], t: Translate): string {
  switch (trigger) {
    case "schedule":
      return t("По расписанию");
    case "manual":
      return t("Вручную");
    case "catch_up":
      return t("Догоняющий");
  }
}

function missedPolicyLabel(policy: ScheduledTaskMissedPolicy, t: Translate): string {
  return policy === "catch_up_once"
    ? t("Выполнить один раз при возвращении")
    : t("Пропускать пропущенные");
}

function notificationPolicyLabel(policy: ScheduledTaskNotificationPolicy, t: Translate): string {
  switch (policy) {
    case "always":
      return t("Всегда");
    case "attention":
      return t("Только ошибки и внимание");
    case "never":
      return t("Не уведомлять");
  }
}

function SessionOpenLink({ url, label }: { url: string; label?: string }) {
  const { t } = useI18n();
  const internalPath = resolveInternalPath(url);
  const text = label ?? t("Открыть сессию");
  return internalPath ? (
    <Link className="schedules-run-link" to={internalPath}>
      <span>{text}</span>
      <ChevronRightIcon />
    </Link>
  ) : (
    <a className="schedules-run-link" href={url} target="_blank" rel="noopener noreferrer">
      <span>{text}</span>
      <ChevronRightIcon />
    </a>
  );
}

function buildSessionPickerOptions(
  projectSessions: readonly ScheduledTaskSessionOption[],
  allSessions: readonly ScheduledTaskSessionOption[],
  currentThreadId: string,
  currentThreadTitle: string,
  t: Translate,
  language: UiLanguage,
): SearchablePickerOption[] {
  const formatOption = (session: ScheduledTaskSessionOption): SearchablePickerOption => {
    const time = formatDateTime(session.updatedAt, language);
    return {
      value: session.id,
      label: session.title.trim() || shortSessionId(session.id),
      description: session.archived ? `${t("В архиве")} · ${time}` : time,
    };
  };
  const items = projectSessions.map(formatOption);
  const trimmedId = currentThreadId.trim();
  if (trimmedId && !projectSessions.some((session) => session.id === trimmedId)) {
    const inAll = allSessions.find((session) => session.id === trimmedId);
    if (inAll) {
      items.unshift(formatOption(inAll));
    } else {
      items.unshift({
        value: trimmedId,
        label: currentThreadTitle.trim() || shortSessionId(trimmedId),
        description: t("Выбранная сессия (не найдена в списке)"),
      });
    }
  }
  return items;
}

function localizedError(language: UiLanguage, cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return localizeKnownServerText(language, message) ?? message;
}

export function SchedulesPage({
  projects,
  onOpenNavigation,
}: {
  projects: Project[];
  onOpenNavigation(): void;
}) {
  const { api, state } = useConnection();
  const { language, t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedTaskId = searchParams.get("task");
  const proposalId = searchParams.get("proposal");
  const projectFilterId = searchParams.get("projectId");

  const [data, setData] = useState<ScheduledTasksResponse>();
  const [standaloneTask, setStandaloneTask] = useState<ScheduledTask>();
  const [catalogue, setCatalogue] = useState<WorkerCatalogue>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [refreshTick, setRefreshTick] = useState(0);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [focusTransferForId, setFocusTransferForId] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [listActionError, setListActionError] = useState<string>();

  const currentProvider: KanbanProvider = data?.provider ?? application.provider;
  const models = state.snapshot?.models ?? [];
  const projectIdsKey = JSON.stringify(projects.map(({ id }) => id));

  const reload = useCallback(() => {
    setRefreshTick((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading((prev) => (data ? prev : true));
    void api.listSchedules().then(
      (response) => {
        if (!active) return;
        setData(response);
        setError(undefined);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [api, refreshTick]);

  useEffect(() => {
    let active = true;
    const ids = JSON.parse(projectIdsKey) as string[];
    void api.workerCatalogue(ids).then(
      (value) => {
        if (active) setCatalogue(value);
      },
      () => {
        // Worker catalogue is optional if server has no workers yet.
      },
    );
    return () => {
      active = false;
    };
  }, [api, projectIdsKey]);

  const taskInList = useMemo(
    () => (selectedTaskId ? data?.tasks.find((task) => task.id === selectedTaskId) : undefined),
    [data?.tasks, selectedTaskId],
  );

  useEffect(() => {
    if (!selectedTaskId || taskInList || !data) {
      setStandaloneTask(undefined);
      return;
    }
    let active = true;
    void api.readSchedule(selectedTaskId).then(
      (task) => {
        if (active) setStandaloneTask(task);
      },
      () => {
        if (active) setStandaloneTask(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [api, data, selectedTaskId, taskInList]);

  const selectedTask =
    taskInList ?? (standaloneTask?.id === selectedTaskId ? standaloneTask : undefined);

  const workersByProjectKey = useMemo(() => {
    const map = new Map<string, WorkerProfile[]>();
    if (!catalogue) return map;
    for (const group of catalogue.projects) {
      const list = group.workers.filter((worker) => worker.id !== WORKER_ARCHITECT_ID);
      for (const worker of list) {
        const key = worker.projectKey;
        if (!key) continue;
        const existing = map.get(key) ?? [];
        if (!existing.some((item) => item.id === worker.id)) existing.push(worker);
        map.set(key, existing);
      }
    }
    return map;
  }, [catalogue]);

  const workersByProjectId = useMemo(() => {
    const map = new Map<string, WorkerProfile[]>();
    if (!catalogue) return map;
    for (const group of catalogue.projects) {
      map.set(
        group.projectId,
        group.workers.filter((worker) => worker.id !== WORKER_ARCHITECT_ID),
      );
    }
    return map;
  }, [catalogue]);

  const projectRefs = useMemo<ScheduledTasksProjectRef[]>(() => {
    const refs = new Map<string, ScheduledTasksProjectRef>();
    for (const ref of data?.projects ?? []) {
      refs.set(ref.projectKey, ref);
    }
    for (const project of projects) {
      const already = Array.from(refs.values()).some(
        (ref) => ref.projectId === project.id || ref.projectPath === project.path,
      );
      if (!already) {
        refs.set(`local:${project.id}`, {
          projectId: project.id,
          projectKey: `local:${project.id}`,
          projectPath: project.path,
          displayName: project.displayName,
        });
      }
    }
    return Array.from(refs.values());
  }, [data?.projects, projects]);

  const projectRefByKey = useMemo(() => {
    const map = new Map<string, ScheduledTasksProjectRef>();
    for (const ref of projectRefs) map.set(ref.projectKey, ref);
    return map;
  }, [projectRefs]);

  const activeProjectFilter = useMemo(
    () =>
      projectFilterId
        ? (projectRefs.find((ref) => ref.projectId === projectFilterId) ??
          projects
            .filter((project) => project.id === projectFilterId)
            .map((project) => ({
              projectId: project.id,
              projectKey: `local:${project.id}`,
              projectPath: project.path,
              displayName: project.displayName,
            }))[0])
        : undefined,
    [projectFilterId, projectRefs, projects],
  );

  const allSessions = useMemo(() => data?.sessions ?? [], [data?.sessions]);

  function sessionsForProject(
    projectKey: string,
    projectPath: string,
  ): ScheduledTaskSessionOption[] {
    return allSessions.filter(
      (session) =>
        (session.projectKey !== null && session.projectKey === projectKey) ||
        (session.projectPath !== null && session.projectPath === projectPath),
    );
  }

  function workersForProject(projectKey: string, projectId: string | null): WorkerProfile[] {
    if (projectId) {
      const byId = workersByProjectId.get(projectId);
      if (byId?.length) return byId;
    }
    return workersByProjectKey.get(projectKey) ?? [];
  }

  function workerNameFor(projectKey: string, workerId: string): string {
    const ref = projectRefByKey.get(projectKey);
    const workers = workersForProject(projectKey, ref?.projectId ?? null);
    return workers.find((worker) => worker.id === workerId)?.name ?? workerId;
  }

  function assigneeSummary(task: ScheduledTask): {
    icon: "worker" | "model" | "existing_session";
    text: string;
  } {
    if (task.assignee.kind === "worker") {
      return {
        icon: "worker",
        text: workerNameFor(task.projectKey, task.assignee.workerId),
      };
    }
    if (task.assignee.kind === "existing_session") {
      const title = resolveSessionTitle(
        task.assignee.threadId,
        task.assignee.threadTitle,
        task.provider === currentProvider ? allSessions : undefined,
      );
      return {
        icon: "existing_session",
        text: t("В сессию: {{title}}", { title }),
      };
    }
    const modelId = task.assignee.settings?.model;
    if (modelId) {
      const matched = models.find((option) => option.id === modelId);
      return { icon: "model", text: matched?.displayName ?? modelId };
    }
    return { icon: "model", text: t("Обычная сессия") };
  }

  function replaceTaskInState(updated: ScheduledTask) {
    setData((current) => {
      if (!current) return current;
      const exists = current.tasks.some((task) => task.id === updated.id);
      return {
        ...current,
        tasks: exists
          ? current.tasks.map((task) => (task.id === updated.id ? updated : task))
          : [updated, ...current.tasks],
      };
    });
    if (standaloneTask?.id === updated.id) setStandaloneTask(updated);
  }

  function removeTaskFromState(id: string) {
    setData((current) =>
      current ? { ...current, tasks: current.tasks.filter((task) => task.id !== id) } : current,
    );
    if (standaloneTask?.id === id) setStandaloneTask(undefined);
  }

  function setTaskBusy(id: string, busy: boolean) {
    setBusyTaskIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function toggleEnabled(task: ScheduledTask) {
    setListActionError(undefined);
    setTaskBusy(task.id, true);
    try {
      const updated = await api.updateSchedule(task.id, {
        enabled: !task.enabled,
        revision: task.revision,
      });
      replaceTaskInState(updated);
    } catch (cause) {
      setListActionError(localizedError(language, cause));
    } finally {
      setTaskBusy(task.id, false);
    }
  }

  async function runNow(task: ScheduledTask) {
    setListActionError(undefined);
    setTaskBusy(task.id, true);
    try {
      const updated = await api.runScheduleNow(task.id);
      replaceTaskInState(updated);
    } catch (cause) {
      setListActionError(localizedError(language, cause));
    } finally {
      setTaskBusy(task.id, false);
    }
  }

  function openTask(taskId: string, expandTransfer = false) {
    setCreating(false);
    setFocusTransferForId(expandTransfer ? taskId : null);
    const next = new URLSearchParams(searchParams);
    next.delete("proposal");
    next.set("task", taskId);
    setSearchParams(next);
  }

  function openCreate() {
    setCreating(true);
    setFocusTransferForId(null);
    const next = new URLSearchParams(searchParams);
    next.delete("proposal");
    next.delete("task");
    setSearchParams(next);
  }

  function closeDetail() {
    setCreating(false);
    setFocusTransferForId(null);
    const next = new URLSearchParams(searchParams);
    next.delete("proposal");
    next.delete("task");
    setSearchParams(next, { replace: true });
  }

  function clearProjectFilter() {
    const next = new URLSearchParams(searchParams);
    next.delete("projectId");
    setSearchParams(next, { replace: true });
  }

  const groupedProjects = useMemo(() => {
    const tasks = data?.tasks ?? [];
    const term = query.trim().toLowerCase();
    const groups = new Map<string, { ref: ScheduledTasksProjectRef; tasks: ScheduledTask[] }>();

    for (const task of tasks) {
      const ref: ScheduledTasksProjectRef = projectRefByKey.get(task.projectKey) ?? {
        projectId: null,
        projectKey: task.projectKey,
        projectPath: task.projectPath,
        displayName: task.projectPath.split("/").filter(Boolean).at(-1) ?? task.projectPath,
      };
      if (projectFilterId && ref.projectId !== projectFilterId) continue;
      if (term) {
        const matchesTask =
          task.name.toLowerCase().includes(term) ||
          ref.displayName.toLowerCase().includes(term) ||
          ref.projectPath.toLowerCase().includes(term);
        if (!matchesTask) continue;
      }
      const existing = groups.get(task.projectKey);
      if (existing) existing.tasks.push(task);
      else groups.set(task.projectKey, { ref, tasks: [task] });
    }

    return Array.from(groups.values());
  }, [data?.tasks, projectFilterId, projectRefByKey, query]);

  const hasDetailContent = Boolean(proposalId || creating || selectedTaskId);
  const mobileView = hasDetailContent ? "detail" : "list";

  return (
    <div className="thread-workspace schedules-workspace">
      <section className="conversation-pane">
        <WorkspaceHeader
          title={t("Расписание")}
          leadingIcon={<ScheduleIcon />}
          onOpenNavigation={onOpenNavigation}
          actions={
            <button type="button" className="primary" onClick={openCreate}>
              <PlusIcon />
              <span>{t("Новая задача")}</span>
            </button>
          }
        />
        <div className="schedules-body" data-mobile-view={mobileView}>
          <div className="schedules-list-pane" aria-label={t("Список задач по расписанию")}>
            <div className="schedules-list-toolbar">
              <div className="schedules-search">
                <SearchIcon />
                <input
                  type="search"
                  aria-label={t("Поиск задач по названию или проекту")}
                  placeholder={t("Поиск по названию или проекту")}
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                />
              </div>
              {activeProjectFilter && (
                <span className="schedules-project-filter-chip">
                  <span>{t("Проект: {{name}}", { name: activeProjectFilter.displayName })}</span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("Сбросить фильтр по проекту")}
                    onClick={clearProjectFilter}
                  >
                    <XIcon />
                  </button>
                </span>
              )}
            </div>

            {error && (
              <div className="schedules-notice danger" role="alert">
                <p>{localizeKnownServerText(language, error)}</p>
                <button type="button" onClick={reload}>
                  {t("Обновить")}
                </button>
              </div>
            )}

            {listActionError && (
              <p className="schedules-notice danger" role="alert">
                {listActionError}
              </p>
            )}

            {loading && !data && !error && (
              <p className="working-text" role="status">
                {t("Загружаем задачи по расписанию…")}
              </p>
            )}

            {data && groupedProjects.length === 0 && (
              <div className="schedules-empty">
                <h2>
                  {query.trim() || projectFilterId
                    ? t("Ничего не найдено")
                    : t("Задач по расписанию пока нет")}
                </h2>
                <p>
                  {query.trim() || projectFilterId
                    ? t("Измените запрос или сбросьте фильтр проекта.")
                    : t(
                        "Создайте первую задачу, чтобы агент запускался автоматически по расписанию и хранил свою память между запусками.",
                      )}
                </p>
                {!query.trim() && !projectFilterId && (
                  <button type="button" className="primary" onClick={openCreate}>
                    <PlusIcon />
                    <span>{t("Новая задача")}</span>
                  </button>
                )}
              </div>
            )}

            {groupedProjects.length > 0 && (
              <div className="schedules-project-groups">
                {groupedProjects.map(({ ref, tasks }) => (
                  <section
                    key={ref.projectKey}
                    className="schedules-project-group"
                    aria-label={ref.displayName}
                  >
                    <div className="schedules-project-heading">
                      <h2>{ref.displayName}</h2>
                      <span>{tasks.length}</span>
                    </div>
                    <ul className="schedules-task-list" role="list">
                      {tasks.map((task) => {
                        const isForeign = task.provider !== currentProvider;
                        const isBusy = busyTaskIds.has(task.id);
                        const isRunning = task.runningRunId !== null;
                        const assignee = assigneeSummary(task);
                        const selected = !creating && !proposalId && selectedTaskId === task.id;
                        return (
                          <li
                            key={task.id}
                            className="schedule-task-card"
                            data-selected={selected || undefined}
                            data-disabled={!task.enabled || undefined}
                          >
                            <div className="schedule-task-header">
                              <button
                                type="button"
                                className="schedule-task-select"
                                aria-current={selected ? "true" : undefined}
                                onClick={() => openTask(task.id)}
                              >
                                <span className="schedule-task-name">{task.name}</span>
                                <span className="schedule-task-spec">
                                  {describeSchedule(task.schedule, t, language)}
                                </span>
                              </button>
                              <label className="skill-switch">
                                <input
                                  type="checkbox"
                                  role="switch"
                                  checked={task.enabled}
                                  disabled={isBusy}
                                  aria-label={
                                    task.enabled
                                      ? t("Выключить задачу «{{name}}»", { name: task.name })
                                      : t("Включить задачу «{{name}}»", { name: task.name })
                                  }
                                  onChange={() => void toggleEnabled(task)}
                                />
                                <span aria-hidden="true" />
                              </label>
                            </div>

                            <div className="schedule-task-meta">
                              <span
                                className="schedule-provider-badge"
                                data-foreign={isForeign || undefined}
                              >
                                {PROVIDER_NAMES[task.provider]}
                              </span>
                              <span className="schedule-assignee-label">
                                {assignee.icon === "worker" ? (
                                  <WorkerIcon />
                                ) : assignee.icon === "existing_session" ? (
                                  <ArrowRightIcon />
                                ) : (
                                  <ModelIcon />
                                )}
                                <span>{assignee.text}</span>
                              </span>
                            </div>

                            <div className="schedule-task-runs-summary">
                              <span>
                                {!task.enabled
                                  ? t("Выключена")
                                  : task.completedAt && task.schedule.kind === "once"
                                    ? t("Завершена")
                                    : task.nextRunAt
                                      ? t("Следующий: {{date}}", {
                                          date: formatDateTime(task.nextRunAt, language),
                                        })
                                      : t("Следующий: не запланирован")}
                              </span>
                              {task.lastRunStatus && (
                                <span
                                  className="schedule-status-badge"
                                  data-status={task.lastRunStatus}
                                >
                                  {task.lastRunAt
                                    ? `${runStatusLabel(task.lastRunStatus, t)} · ${formatDateTime(task.lastRunAt, language)}`
                                    : runStatusLabel(task.lastRunStatus, t)}
                                </span>
                              )}
                            </div>

                            <div className="schedule-task-actions">
                              {isForeign ? (
                                <button type="button" onClick={() => openTask(task.id, true)}>
                                  {t("Перенести сюда")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isBusy || isRunning}
                                  aria-busy={isBusy || undefined}
                                  onClick={() => void runNow(task)}
                                >
                                  <PlayIcon width={14} height={14} />
                                  <ActionLabel
                                    idle={isRunning ? t("Выполняется") : t("Запустить сейчас")}
                                    busy={t("Запускаем…")}
                                    pending={isBusy}
                                  />
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </div>

          <div className="schedules-detail-pane">
            {proposalId ? (
              <ProposalReviewPanel
                key={proposalId}
                proposalId={proposalId}
                currentProvider={currentProvider}
                models={models}
                projectRefs={projectRefs}
                workersForProject={workersForProject}
                workerNameFor={workerNameFor}
                allSessions={allSessions}
                sessionsForProject={sessionsForProject}
                onBack={closeDetail}
                onApproved={(result) => {
                  reload();
                  if (result.action === "delete") {
                    removeTaskFromState(result.deletedId);
                    closeDetail();
                  } else {
                    replaceTaskInState(result.task);
                    openTask(result.task.id);
                  }
                }}
                onRejected={closeDetail}
              />
            ) : creating ? (
              <CreateSchedulePanel
                projects={projectRefs}
                defaultProjectId={projectFilterId ?? projectRefs[0]?.projectId ?? null}
                defaultProjectKey={
                  activeProjectFilter?.projectKey ?? projectRefs[0]?.projectKey ?? ""
                }
                currentProvider={currentProvider}
                models={models}
                workersForProject={workersForProject}
                allSessions={allSessions}
                sessionsForProject={sessionsForProject}
                onBack={closeDetail}
                onCreated={(task) => {
                  replaceTaskInState(task);
                  reload();
                  openTask(task.id);
                }}
              />
            ) : selectedTask ? (
              <ScheduleDetailPanel
                key={selectedTask.id}
                task={selectedTask}
                projectName={
                  projectRefByKey.get(selectedTask.projectKey)?.displayName ??
                  selectedTask.projectPath
                }
                currentProvider={currentProvider}
                models={models}
                workers={workersForProject(
                  selectedTask.projectKey,
                  projectRefByKey.get(selectedTask.projectKey)?.projectId ?? null,
                )}
                sessions={sessionsForProject(selectedTask.projectKey, selectedTask.projectPath)}
                allSessions={allSessions}
                workerNameFor={workerNameFor}
                initialTransferOpen={focusTransferForId === selectedTask.id}
                onBack={closeDetail}
                onUpdated={(updated) => {
                  replaceTaskInState(updated);
                }}
                onDeleted={(deletedId) => {
                  removeTaskFromState(deletedId);
                  closeDetail();
                }}
              />
            ) : selectedTaskId && !loading ? (
              <div className="schedules-detail-empty">
                <button type="button" className="schedules-back-button" onClick={closeDetail}>
                  <ArrowLeftIcon />
                  <span>{t("К списку")}</span>
                </button>
                <h2>{t("Задача не найдена")}</h2>
                <p>{t("Возможно, она была удалена или ссылка устарела.")}</p>
              </div>
            ) : (
              <div className="schedules-detail-empty">
                <h2>{t("Выберите задачу")}</h2>
                <p>
                  {t(
                    "Выберите задачу из списка слева, чтобы изменить расписание, память и историю запусков, или создайте новую.",
                  )}
                </p>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function ScheduleFields({
  idPrefix,
  form,
  onChange,
  models,
  workers,
  sessions,
  allSessions,
  disabled = false,
  lockSessionModel = false,
  allowForeignSessionReturn = false,
  allowForeignExistingSessionReturn = false,
  foreignProviderName,
  existingSessionUrl,
  initialExistingThreadId,
  includeMemory = false,
}: {
  idPrefix: string;
  form: ScheduleFormState;
  onChange(updater: (current: ScheduleFormState) => ScheduleFormState): void;
  models: ModelOption[];
  workers: WorkerProfile[];
  sessions: readonly ScheduledTaskSessionOption[];
  allSessions: readonly ScheduledTaskSessionOption[];
  disabled?: boolean;
  lockSessionModel?: boolean;
  allowForeignSessionReturn?: boolean;
  allowForeignExistingSessionReturn?: boolean;
  foreignProviderName?: string;
  existingSessionUrl?: string | null;
  initialExistingThreadId?: string;
  includeMemory?: boolean;
}) {
  const { language, t } = useI18n();
  const selectedModel = models.find((option) => option.id === form.model);

  const modelOptions: SearchablePickerOption[] = useMemo(() => {
    const items: SearchablePickerOption[] = [{ value: "", label: t("По умолчанию") }];
    if (form.model && !models.some((option) => option.id === form.model)) {
      items.push({
        value: form.model,
        label: `${form.model} · ${t("Недоступна")}`,
      });
    }
    for (const option of models) {
      items.push({ value: option.id, label: option.displayName });
    }
    return items;
  }, [form.model, models, t]);

  const workerOptions: SearchablePickerOption[] = useMemo(() => {
    const items: SearchablePickerOption[] = workers.map((worker) => ({
      value: worker.id,
      label: worker.name,
      description: worker.role,
    }));
    if (form.workerId && !workers.some((worker) => worker.id === form.workerId)) {
      items.unshift({ value: form.workerId, label: form.workerId });
    }
    return items;
  }, [form.workerId, workers]);

  const sessionOptions: SearchablePickerOption[] = useMemo(
    () =>
      buildSessionPickerOptions(
        sessions,
        allSessions,
        form.threadId,
        form.threadTitle,
        t,
        language,
      ),
    [allSessions, form.threadId, form.threadTitle, language, sessions, t],
  );

  const selectedSession = useMemo(
    () => (form.threadId ? allSessions.find((session) => session.id === form.threadId) : undefined),
    [allSessions, form.threadId],
  );

  const resolvedSessionLinkUrl = useMemo(() => {
    if (form.assigneeKind !== "existing_session" || !form.threadId.trim()) return null;
    if (lockSessionModel) return existingSessionUrl ?? null;
    if (existingSessionUrl && form.threadId === initialExistingThreadId) return existingSessionUrl;
    return `/threads/${encodeURIComponent(form.threadId.trim())}`;
  }, [
    existingSessionUrl,
    form.assigneeKind,
    form.threadId,
    initialExistingThreadId,
    lockSessionModel,
  ]);

  const memoryBytes = includeMemory ? utf8ByteLength(form.memory) : 0;

  return (
    <>
      <div className="schedules-field">
        <label htmlFor={`${idPrefix}-name`}>{t("Название")}</label>
        <input
          id={`${idPrefix}-name`}
          type="text"
          maxLength={200}
          disabled={disabled}
          value={form.name}
          placeholder={t("Например, утренняя проверка релизов")}
          onChange={(event) => {
            const value = event.currentTarget.value;
            onChange((current) => ({ ...current, name: value }));
          }}
        />
      </div>

      <div className="schedules-field">
        <label htmlFor={`${idPrefix}-prompt`}>{t("Промпт")}</label>
        <textarea
          id={`${idPrefix}-prompt`}
          rows={5}
          maxLength={40_000}
          disabled={disabled}
          value={form.prompt}
          placeholder={t("Что агент должен сделать при каждом запуске…")}
          onChange={(event) => {
            const value = event.currentTarget.value;
            onChange((current) => ({ ...current, prompt: value }));
          }}
        />
      </div>

      <div className="schedules-field">
        <span className="schedules-field-label">{t("Тип расписания")}</span>
        <div className="schedules-segmented" role="group" aria-label={t("Тип расписания")}>
          {(
            [
              ["once", t("Однократно")],
              ["interval", t("Периодически")],
              ["cron", t("По расписанию")],
            ] as const
          ).map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              disabled={disabled}
              aria-pressed={form.kind === kind}
              onClick={() =>
                onChange((current) => ({
                  ...current,
                  kind,
                  missedPolicy: kind === "once" ? "catch_up_once" : current.missedPolicy,
                }))
              }
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {form.kind === "once" && (
        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-once`}>{t("Дата и время запуска")}</label>
          <input
            id={`${idPrefix}-once`}
            type="datetime-local"
            disabled={disabled}
            value={form.onceLocal}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange((current) => ({ ...current, onceLocal: value }));
            }}
          />
        </div>
      )}

      {form.kind === "interval" && (
        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-interval-amount`}>{t("Интервал запуска")}</label>
          <div className="schedules-interval-inputs">
            <input
              id={`${idPrefix}-interval-amount`}
              type="number"
              min={1}
              max={form.intervalUnit === "days" ? 30 : form.intervalUnit === "hours" ? 720 : 43200}
              disabled={disabled}
              value={form.intervalAmount}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange((current) => ({ ...current, intervalAmount: value }));
              }}
            />
            <select
              aria-label={t("Единицы интервала")}
              disabled={disabled}
              value={form.intervalUnit}
              onChange={(event) => {
                const unit = event.currentTarget.value as IntervalUnit;
                onChange((current) => ({ ...current, intervalUnit: unit }));
              }}
            >
              <option value="minutes">{t("Минуты")}</option>
              <option value="hours">{t("Часы")}</option>
              <option value="days">{t("Дни")}</option>
            </select>
          </div>
          <p className="schedules-field-hint">{t("От 1 минуты до 30 дней (43 200 минут).")}</p>
        </div>
      )}

      {form.kind === "cron" && (
        <>
          <div className="schedules-field">
            <span className="schedules-field-label">{t("Шаблон расписания")}</span>
            <div className="schedules-segmented" role="group" aria-label={t("Шаблон расписания")}>
              {(
                [
                  ["daily", t("Ежедневно")],
                  ["weekdays", t("По будням")],
                  ["weekly", t("По дням недели")],
                  ["custom", t("Вручную")],
                ] as const
              ).map(([preset, label]) => (
                <button
                  key={preset}
                  type="button"
                  disabled={disabled}
                  aria-pressed={form.cronPreset === preset}
                  onClick={() =>
                    onChange((current) => ({
                      ...current,
                      cronPreset: preset,
                      cronExpression:
                        preset === "custom"
                          ? current.cronExpression
                          : buildCronExpression(preset, current.cronTime, current.cronDays),
                    }))
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {form.cronPreset !== "custom" && (
            <div className="schedules-field">
              <label htmlFor={`${idPrefix}-cron-time`}>{t("Время запуска")}</label>
              <input
                id={`${idPrefix}-cron-time`}
                type="time"
                disabled={disabled}
                value={form.cronTime}
                onChange={(event) => {
                  const nextTime = event.currentTarget.value;
                  onChange((current) => ({
                    ...current,
                    cronTime: nextTime,
                    cronExpression: buildCronExpression(
                      current.cronPreset,
                      nextTime,
                      current.cronDays,
                    ),
                  }));
                }}
              />
            </div>
          )}

          {form.cronPreset === "weekly" && (
            <div className="schedules-field">
              <span className="schedules-field-label">{t("Дни недели")}</span>
              <div className="schedules-weekday-picker" role="group" aria-label={t("Дни недели")}>
                {WEEKDAY_ORDER.map((day) => {
                  const active = form.cronDays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      disabled={disabled}
                      aria-pressed={active}
                      onClick={() =>
                        onChange((current) => {
                          const nextDays = active
                            ? current.cronDays.filter((item) => item !== day)
                            : [...current.cronDays, day];
                          const ensured = nextDays.length ? nextDays : [day];
                          return {
                            ...current,
                            cronDays: ensured,
                            cronExpression: buildCronExpression(
                              "weekly",
                              current.cronTime,
                              ensured,
                            ),
                          };
                        })
                      }
                    >
                      {t(WEEKDAY_KEYS[day]!)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="schedules-form-row">
            <div className="schedules-field">
              <label htmlFor={`${idPrefix}-cron-expr`}>{t("Cron-выражение (5 полей)")}</label>
              <input
                id={`${idPrefix}-cron-expr`}
                type="text"
                disabled={disabled}
                value={form.cronExpression}
                placeholder="0 9 * * 1-5"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onChange((current) => {
                    if (current.cronPreset === "custom") {
                      return { ...current, cronExpression: value };
                    }
                    const parsed = parseCronPreset(value);
                    return {
                      ...current,
                      cronExpression: value,
                      cronPreset: parsed.preset,
                      cronTime: parsed.preset === "custom" ? current.cronTime : parsed.time,
                      cronDays: parsed.preset === "weekly" ? parsed.days : current.cronDays,
                    };
                  });
                }}
              />
            </div>
            <div className="schedules-field">
              <label htmlFor={`${idPrefix}-cron-tz`}>{t("Часовой пояс")}</label>
              <input
                id={`${idPrefix}-cron-tz`}
                type="text"
                disabled={disabled}
                value={form.cronTimezone}
                placeholder="Europe/Moscow"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onChange((current) => ({ ...current, cronTimezone: value }));
                }}
              />
            </div>
          </div>
        </>
      )}

      <div className="schedules-form-row">
        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-missed`}>{t("Пропущенные запуски")}</label>
          <select
            id={`${idPrefix}-missed`}
            disabled={disabled}
            value={form.missedPolicy}
            onChange={(event) => {
              const value = event.currentTarget.value as ScheduledTaskMissedPolicy;
              onChange((current) => ({ ...current, missedPolicy: value }));
            }}
          >
            <option value="skip">{t("Пропускать пропущенные")}</option>
            <option value="catch_up_once">{t("Выполнить один раз при возвращении")}</option>
          </select>
        </div>

        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-notifications`}>{t("Уведомления")}</label>
          <select
            id={`${idPrefix}-notifications`}
            disabled={disabled}
            value={form.notificationPolicy}
            onChange={(event) => {
              const value = event.currentTarget.value as ScheduledTaskNotificationPolicy;
              onChange((current) => ({ ...current, notificationPolicy: value }));
            }}
          >
            <option value="attention">{t("Только ошибки и внимание")}</option>
            <option value="always">{t("Всегда")}</option>
            <option value="never">{t("Не уведомлять")}</option>
          </select>
        </div>
      </div>

      <div className="schedules-field">
        <span className="schedules-field-label">{t("Исполнитель задачи")}</span>
        <div className="schedules-segmented" role="group" aria-label={t("Исполнитель задачи")}>
          <button
            type="button"
            disabled={disabled || (lockSessionModel && !allowForeignSessionReturn)}
            aria-pressed={form.assigneeKind === "session"}
            onClick={() => onChange((current) => ({ ...current, assigneeKind: "session" }))}
          >
            {t("Обычная сессия")}
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={form.assigneeKind === "worker"}
            onClick={() =>
              onChange((current) => ({
                ...current,
                assigneeKind: "worker",
                workerId: current.workerId || workers[0]?.id || "",
              }))
            }
          >
            {t("Работник проекта")}
          </button>
          <button
            type="button"
            disabled={disabled || (lockSessionModel && !allowForeignExistingSessionReturn)}
            aria-pressed={form.assigneeKind === "existing_session"}
            onClick={() =>
              onChange((current) => {
                const fallbackSession = !lockSessionModel ? sessions[0] : undefined;
                return {
                  ...current,
                  assigneeKind: "existing_session",
                  threadId: current.threadId || fallbackSession?.id || "",
                  threadTitle: current.threadId
                    ? current.threadTitle
                    : (fallbackSession?.title ?? ""),
                };
              })
            }
          >
            {t("Существующая сессия")}
          </button>
        </div>
        {lockSessionModel && foreignProviderName && form.assigneeKind === "session" && (
          <p className="schedules-field-hint">
            {t(
              "Модель сессии настроена для {{app}}. Перенесите задачу в текущее приложение, чтобы выбрать локальную модель.",
              { app: foreignProviderName },
            )}
          </p>
        )}
      </div>

      {form.assigneeKind === "session" && !lockSessionModel && (
        <div className="schedules-form-row">
          <div className="schedules-field">
            <label htmlFor={`${idPrefix}-model`}>{t("Модель")}</label>
            <SearchablePicker
              id={`${idPrefix}-model`}
              label={t("Модель")}
              searchPlaceholder={t("Поиск моделей")}
              emptyText={t("Модели не найдены")}
              options={modelOptions}
              value={form.model}
              disabled={disabled}
              onChange={(model) =>
                onChange((current) => ({
                  ...current,
                  model,
                  reasoningEffort: "",
                }))
              }
            />
          </div>
          <div className="schedules-field">
            <label htmlFor={`${idPrefix}-effort`}>{t("Уровень рассуждений")}</label>
            <select
              id={`${idPrefix}-effort`}
              disabled={disabled || !selectedModel?.reasoningEfforts.length}
              value={form.reasoningEffort}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange((current) => ({ ...current, reasoningEffort: value }));
              }}
            >
              <option value="">{t("По умолчанию")}</option>
              {selectedModel?.reasoningEfforts.map(({ value }) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {form.assigneeKind === "worker" && (
        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-worker`}>{t("Работник проекта")}</label>
          {workerOptions.length > 0 ? (
            <SearchablePicker
              id={`${idPrefix}-worker`}
              label={t("Работник проекта")}
              searchPlaceholder={t("Найти работника")}
              emptyText={t("Работники не найдены")}
              options={workerOptions}
              value={form.workerId}
              placeholder={t("Выберите работника")}
              disabled={disabled}
              onChange={(workerId) => onChange((current) => ({ ...current, workerId }))}
            />
          ) : (
            <p className="schedules-field-hint">
              {t(
                "В этом проекте пока нет работников. Создайте работника или выберите обычную сессию.",
              )}
            </p>
          )}
        </div>
      )}

      {form.assigneeKind === "existing_session" &&
        (lockSessionModel ? (
          <div className="schedules-field">
            <div className="schedules-foreign-session">
              <span className="schedules-diff-field">
                {foreignProviderName
                  ? t("Целевая сессия ({{app}})", { app: foreignProviderName })
                  : t("Существующая сессия")}
              </span>
              <span className="schedules-diff-after">
                {resolveSessionTitle(form.threadId, form.threadTitle)}
              </span>
              {resolvedSessionLinkUrl && <SessionOpenLink url={resolvedSessionLinkUrl} />}
            </div>
            {foreignProviderName && (
              <p className="schedules-field-hint">
                {t(
                  "Сессия принадлежит {{app}}. Перенесите задачу в текущее приложение, чтобы выбрать локальную сессию.",
                  { app: foreignProviderName },
                )}
              </p>
            )}
          </div>
        ) : (
          <div className="schedules-field">
            <label htmlFor={`${idPrefix}-session`}>{t("Существующая сессия")}</label>
            {sessionOptions.length > 0 ? (
              <>
                <SearchablePicker
                  id={`${idPrefix}-session`}
                  label={t("Существующая сессия")}
                  searchPlaceholder={t("Найти сессию")}
                  emptyText={t("Сессии не найдены")}
                  options={sessionOptions}
                  value={form.threadId}
                  placeholder={t("Выберите сессию")}
                  disabled={disabled}
                  onChange={(threadId) => {
                    const matched = allSessions.find((session) => session.id === threadId);
                    onChange((current) => ({
                      ...current,
                      threadId,
                      threadTitle:
                        matched?.title ??
                        (threadId === current.threadId ? current.threadTitle : ""),
                    }));
                  }}
                />
                <div className="schedules-session-meta-row">
                  <p className="schedules-field-hint">
                    {selectedSession?.archived
                      ? t(
                          "Эта сессия в архиве. При срабатывании задача автоматически доставит сообщение и вернёт сессию из архива.",
                        )
                      : t(
                          "Сообщение будет доставлено в выбранную сессию. Если она окажется в архиве, задача автоматически разархивирует её.",
                        )}
                  </p>
                  {resolvedSessionLinkUrl && <SessionOpenLink url={resolvedSessionLinkUrl} />}
                </div>
              </>
            ) : (
              <p className="schedules-field-hint">
                {t(
                  "В этом проекте пока нет сессий. Создайте сессию или выберите другой тип исполнителя.",
                )}
              </p>
            )}
          </div>
        ))}

      <div className="schedules-toggle-row">
        <div className="schedules-toggle-copy">
          <span>{t("Задача включена")}</span>
          <small>{t("Выключенные задачи не запускаются по расписанию.")}</small>
        </div>
        <label className="skill-switch">
          <input
            type="checkbox"
            role="switch"
            checked={form.enabled}
            disabled={disabled}
            aria-label={t("Задача включена")}
            onChange={(event) => {
              const checked = event.currentTarget.checked;
              onChange((current) => ({ ...current, enabled: checked }));
            }}
          />
          <span aria-hidden="true" />
        </label>
      </div>

      {includeMemory && (
        <div className="schedules-field">
          <div className="schedules-section-header">
            <label htmlFor={`${idPrefix}-memory`}>{t("Память задачи")}</label>
            <span
              className="schedules-byte-meter"
              data-over={memoryBytes > SCHEDULED_TASK_MEMORY_MAX_BYTES || undefined}
            >
              {t("{{used}} / {{max}} байт (64 КБ)", {
                used: formatNumber(memoryBytes, language),
                max: formatNumber(SCHEDULED_TASK_MEMORY_MAX_BYTES, language),
              })}
            </span>
          </div>
          <textarea
            id={`${idPrefix}-memory`}
            rows={4}
            disabled={disabled}
            value={form.memory}
            placeholder={t("Markdown-память, доступная задаче между запусками…")}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange((current) => ({ ...current, memory: value }));
            }}
          />
        </div>
      )}
    </>
  );
}

function CreateSchedulePanel({
  projects,
  defaultProjectId,
  defaultProjectKey,
  currentProvider,
  models,
  workersForProject,
  allSessions,
  sessionsForProject,
  onBack,
  onCreated,
}: {
  projects: ScheduledTasksProjectRef[];
  defaultProjectId: string | null;
  defaultProjectKey: string;
  currentProvider: KanbanProvider;
  models: ModelOption[];
  workersForProject(projectKey: string, projectId: string | null): WorkerProfile[];
  allSessions: readonly ScheduledTaskSessionOption[];
  sessionsForProject(projectKey: string, projectPath: string): ScheduledTaskSessionOption[];
  onBack(): void;
  onCreated(task: ScheduledTask): void;
}) {
  const { api } = useConnection();
  const { language, t } = useI18n();
  const idPrefix = useId();
  const [selectedProjectKey, setSelectedProjectKey] = useState(defaultProjectKey);
  const [form, setForm] = useState<ScheduleFormState>(createEmptyFormState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const selectedProject =
    projects.find((project) => project.projectKey === selectedProjectKey) ??
    projects.find((project) => project.projectId === defaultProjectId) ??
    projects[0];

  const projectOptions: SearchablePickerOption[] = useMemo(
    () =>
      projects.map((project) => ({
        value: project.projectKey,
        label: project.displayName,
        description: project.projectPath,
      })),
    [projects],
  );

  const projectWorkers = selectedProject
    ? workersForProject(selectedProject.projectKey, selectedProject.projectId)
    : [];
  const projectSessions = selectedProject
    ? sessionsForProject(selectedProject.projectKey, selectedProject.projectPath)
    : [];

  async function submit() {
    if (!selectedProject) {
      setError(t("Сначала добавьте проект."));
      return;
    }
    if (!form.name.trim()) {
      setError(t("Укажите название задачи."));
      return;
    }
    if (!form.prompt.trim()) {
      setError(t("Укажите промпт задачи."));
      return;
    }
    const specResult = buildScheduleSpec(form, t);
    if ("error" in specResult) {
      setError(specResult.error);
      return;
    }
    const assigneeResult = buildAssignee(form, t, undefined, allSessions);
    if ("error" in assigneeResult) {
      setError(assigneeResult.error);
      return;
    }
    if (utf8ByteLength(form.memory) > SCHEDULED_TASK_MEMORY_MAX_BYTES) {
      setError(t("Память задачи превышает лимит 64 КБ (65 536 байт)."));
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      const created = await api.createSchedule({
        ...(selectedProject.projectId
          ? { projectId: selectedProject.projectId }
          : { projectPath: selectedProject.projectPath }),
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        schedule: specResult.spec,
        missedPolicy: form.missedPolicy,
        notificationPolicy: form.notificationPolicy,
        assignee: assigneeResult.assignee,
        enabled: form.enabled,
        ...(form.memory ? { memory: form.memory } : {}),
      });
      onCreated(created);
    } catch (cause) {
      setError(localizedError(language, cause));
      setBusy(false);
    }
  }

  return (
    <div className="schedules-panel">
      <button type="button" className="schedules-back-button" onClick={onBack}>
        <ArrowLeftIcon />
        <span>{t("К списку")}</span>
      </button>
      <div className="schedules-panel-header">
        <div className="schedules-panel-heading">
          <h2>{t("Новая задача по расписанию")}</h2>
          <p className="schedules-panel-subtitle">
            <span className="schedule-provider-badge">{PROVIDER_NAMES[currentProvider]}</span>
          </p>
        </div>
      </div>

      {error && (
        <p className="schedules-notice danger" role="alert">
          {error}
        </p>
      )}

      <form
        className="schedules-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="schedules-field">
          <label htmlFor={`${idPrefix}-project`}>{t("Проект")}</label>
          {projectOptions.length > 0 ? (
            <SearchablePicker
              id={`${idPrefix}-project`}
              label={t("Проект")}
              searchPlaceholder={t("Найти проект")}
              emptyText={t("Совпадений нет")}
              options={projectOptions}
              value={selectedProject?.projectKey ?? ""}
              placeholder={t("Выберите проект")}
              disabled={busy}
              onChange={(projectKey) => {
                setSelectedProjectKey(projectKey);
                setForm((current) => ({
                  ...current,
                  workerId: "",
                  threadId: "",
                  threadTitle: "",
                }));
              }}
            />
          ) : (
            <p className="schedules-field-hint">
              {t("Добавьте проект в боковой панели, чтобы создать задачу по расписанию.")}
            </p>
          )}
        </div>

        <ScheduleFields
          idPrefix={idPrefix}
          form={form}
          onChange={setForm}
          models={models}
          workers={projectWorkers}
          sessions={projectSessions}
          allSessions={allSessions}
          disabled={busy}
          includeMemory
        />

        <div className="schedules-actions-row">
          <button type="button" disabled={busy} onClick={onBack}>
            {t("Отмена")}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || !selectedProject}
            aria-busy={busy || undefined}
          >
            <ActionLabel idle={t("Создать задачу")} busy={t("Создаём…")} pending={busy} />
          </button>
        </div>
      </form>
    </div>
  );
}

function ScheduleDetailPanel({
  task,
  projectName,
  currentProvider,
  models,
  workers,
  sessions,
  allSessions,
  workerNameFor,
  initialTransferOpen,
  onBack,
  onUpdated,
  onDeleted,
}: {
  task: ScheduledTask;
  projectName: string;
  currentProvider: KanbanProvider;
  models: ModelOption[];
  workers: WorkerProfile[];
  sessions: readonly ScheduledTaskSessionOption[];
  allSessions: readonly ScheduledTaskSessionOption[];
  workerNameFor(projectKey: string, workerId: string): string;
  initialTransferOpen: boolean;
  onBack(): void;
  onUpdated(task: ScheduledTask): void;
  onDeleted(id: string): void;
}) {
  const { api } = useConnection();
  const { language, t } = useI18n();
  const idPrefix = useId();
  const deleteTitleId = useId();
  const transferRef = useRef<HTMLDivElement>(null);

  const [form, setFormState] = useState<ScheduleFormState>(() => formStateFromSpecAndFields(task));
  const [memoryDraft, setMemoryDraftState] = useState(task.memory);
  const baseFormRef = useRef<ScheduleFormState>(form);
  const baseMemoryRef = useRef<string>(task.memory);
  const formRef = useRef(form);
  const memoryDraftRef = useRef(memoryDraft);

  const setForm = useCallback(
    (updater: ScheduleFormState | ((current: ScheduleFormState) => ScheduleFormState)) => {
      setFormState((current) => {
        const next = typeof updater === "function" ? updater(current) : updater;
        formRef.current = next;
        return next;
      });
    },
    [],
  );

  const setMemoryDraft = useCallback((next: string) => {
    memoryDraftRef.current = next;
    setMemoryDraftState(next);
  }, []);
  const [saving, setSaving] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);
  const [running, setRunning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [transferOpen, setTransferOpen] = useState(initialTransferOpen);
  const [transferring, setTransferring] = useState(false);
  const [transferKind, setTransferKind] = useState<ScheduledTaskAssignee["kind"]>(
    task.assignee.kind === "worker" ? "worker" : "session",
  );
  const [transferModel, setTransferModel] = useState("");
  const [transferEffort, setTransferEffort] = useState("");
  const [transferWorkerId, setTransferWorkerId] = useState(
    task.assignee.kind === "worker" ? task.assignee.workerId : (workers[0]?.id ?? ""),
  );
  const [transferThreadId, setTransferThreadId] = useState(sessions[0]?.id ?? "");
  const [error, setError] = useState<string>();
  const [statusMessage, setStatusMessage] = useState<string>();
  const [memoryMessage, setMemoryMessage] = useState<string>();

  const isForeign = task.provider !== currentProvider;
  const memoryBytes = utf8ByteLength(memoryDraft);
  const memoryOverLimit = memoryBytes > SCHEDULED_TASK_MEMORY_MAX_BYTES;
  const memoryDirty = memoryDraft !== task.memory;

  useEffect(() => {
    const nextForm = formStateFromSpecAndFields(task);
    if (!formsEqual(nextForm, baseFormRef.current)) {
      const wasClean = formsEqual(formRef.current, baseFormRef.current);
      baseFormRef.current = nextForm;
      if (wasClean) setForm(nextForm);
    }
    if (task.memory !== baseMemoryRef.current) {
      const wasClean = memoryDraftRef.current === baseMemoryRef.current;
      baseMemoryRef.current = task.memory;
      if (wasClean) setMemoryDraft(task.memory);
    }
  }, [setForm, setMemoryDraft, task]);

  useEffect(() => {
    if (initialTransferOpen && isForeign) {
      setTransferOpen(true);
      transferRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [initialTransferOpen, isForeign]);

  const transferModelOptions: SearchablePickerOption[] = useMemo(
    () => [
      { value: "", label: t("По умолчанию") },
      ...models.map((option) => ({ value: option.id, label: option.displayName })),
    ],
    [models, t],
  );
  const transferSelectedModel = models.find((option) => option.id === transferModel);
  const transferWorkerOptions: SearchablePickerOption[] = useMemo(
    () =>
      workers.map((worker) => ({
        value: worker.id,
        label: worker.name,
        description: worker.role,
      })),
    [workers],
  );
  const transferSessionOptions: SearchablePickerOption[] = useMemo(
    () => buildSessionPickerOptions(sessions, allSessions, transferThreadId, "", t, language),
    [allSessions, language, sessions, t, transferThreadId],
  );
  const transferSelectedSession = useMemo(
    () =>
      transferThreadId ? allSessions.find((session) => session.id === transferThreadId) : undefined,
    [allSessions, transferThreadId],
  );

  async function saveTask() {
    if (!form.name.trim()) {
      setError(t("Укажите название задачи."));
      return;
    }
    if (!form.prompt.trim()) {
      setError(t("Укажите промпт задачи."));
      return;
    }
    const specResult = buildScheduleSpec(form, t);
    if ("error" in specResult) {
      setError(specResult.error);
      return;
    }

    let assigneePayload: ScheduledTaskAssignee | undefined;
    if (!isForeign || form.assigneeKind === "worker") {
      const baseSettings = task.assignee.kind === "session" ? task.assignee.settings : undefined;
      const assigneeResult = buildAssignee(form, t, baseSettings, allSessions);
      if ("error" in assigneeResult) {
        setError(assigneeResult.error);
        return;
      }
      if (!assigneesEqual(assigneeResult.assignee, task.assignee)) {
        assigneePayload = assigneeResult.assignee;
      }
    }

    const scheduleChanged =
      !scheduleFormFieldsEqual(form, baseFormRef.current) &&
      !specsEqual(specResult.spec, task.schedule);

    setSaving(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const updated = await api.updateSchedule(task.id, {
        revision: task.revision,
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        ...(scheduleChanged ? { schedule: specResult.spec } : {}),
        missedPolicy: form.missedPolicy,
        notificationPolicy: form.notificationPolicy,
        enabled: form.enabled,
        ...(assigneePayload ? { assignee: assigneePayload } : {}),
      });
      const nextForm = formStateFromSpecAndFields(updated);
      baseFormRef.current = nextForm;
      setForm(nextForm);
      onUpdated(updated);
      setStatusMessage(t("Изменения сохранены."));
    } catch (cause) {
      setError(localizedError(language, cause));
    } finally {
      setSaving(false);
    }
  }

  async function confirmTransfer() {
    let assignee: ScheduledTaskAssignee;
    if (transferKind === "worker") {
      if (!transferWorkerId) {
        setError(t("Выберите работника проекта."));
        return;
      }
      assignee = { kind: "worker", workerId: transferWorkerId };
    } else if (transferKind === "existing_session") {
      const threadId = transferThreadId.trim();
      if (!threadId) {
        setError(t("Выберите существующую сессию."));
        return;
      }
      const matchedTitle = allSessions.find((session) => session.id === threadId)?.title.trim();
      assignee = {
        kind: "existing_session",
        threadId,
        ...(matchedTitle ? { threadTitle: matchedTitle } : {}),
      };
    } else {
      const settings: SessionSettings | undefined =
        transferModel || transferEffort
          ? {
              collaborationMode: "default",
              ...(transferModel ? { model: transferModel } : {}),
              ...(transferEffort ? { reasoningEffort: transferEffort } : {}),
            }
          : undefined;
      assignee = settings ? { kind: "session", settings } : { kind: "session" };
    }

    setTransferring(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const updated = await api.transferSchedule(task.id, { assignee });
      const nextForm = formStateFromSpecAndFields(updated);
      baseFormRef.current = nextForm;
      setForm(nextForm);
      onUpdated(updated);
      setTransferOpen(false);
      setStatusMessage(t("Задача перенесена в {{app}}.", { app: PROVIDER_NAMES[currentProvider] }));
    } catch (cause) {
      setError(localizedError(language, cause));
    } finally {
      setTransferring(false);
    }
  }

  async function saveMemory(nextMemory: string) {
    if (utf8ByteLength(nextMemory) > SCHEDULED_TASK_MEMORY_MAX_BYTES) {
      setError(t("Память задачи превышает лимит 64 КБ (65 536 байт)."));
      return;
    }
    setSavingMemory(true);
    setError(undefined);
    setMemoryMessage(undefined);
    try {
      const updated = await api.updateScheduleMemory(task.id, { memory: nextMemory });
      baseMemoryRef.current = updated.memory;
      setMemoryDraft(updated.memory);
      onUpdated(updated);
      setMemoryMessage(nextMemory ? t("Память сохранена.") : t("Память очищена."));
    } catch (cause) {
      setError(localizedError(language, cause));
    } finally {
      setSavingMemory(false);
    }
  }

  async function triggerManualRun() {
    setRunning(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const updated = await api.runScheduleNow(task.id);
      onUpdated(updated);
      setStatusMessage(t("Запуск начат."));
    } catch (cause) {
      setError(localizedError(language, cause));
    } finally {
      setRunning(false);
    }
  }

  async function performDelete() {
    setDeleting(true);
    setError(undefined);
    try {
      await api.deleteSchedule(task.id);
      setConfirmDelete(false);
      onDeleted(task.id);
    } catch (cause) {
      setError(localizedError(language, cause));
      setDeleting(false);
      setConfirmDelete(false);
    }
  }

  return (
    <div className="schedules-panel">
      <button type="button" className="schedules-back-button" onClick={onBack}>
        <ArrowLeftIcon />
        <span>{t("К списку")}</span>
      </button>

      <div className="schedules-panel-header">
        <div className="schedules-panel-heading">
          <h2>{task.name}</h2>
          <p className="schedules-panel-subtitle">
            <span>{projectName}</span>
            <span className="schedule-provider-badge" data-foreign={isForeign || undefined}>
              {PROVIDER_NAMES[task.provider]}
            </span>
            {task.nextRunAt && task.enabled && (
              <span>
                {t("Следующий: {{date}}", { date: formatDateTime(task.nextRunAt, language) })}
              </span>
            )}
          </p>
        </div>
        <div className="schedules-panel-header-actions">
          {!isForeign && (
            <button
              type="button"
              disabled={running || task.runningRunId !== null}
              aria-busy={running || undefined}
              onClick={() => void triggerManualRun()}
            >
              <PlayIcon width={14} height={14} />
              <ActionLabel
                idle={task.runningRunId ? t("Выполняется") : t("Запустить сейчас")}
                busy={t("Запускаем…")}
                pending={running}
              />
            </button>
          )}
          <button
            type="button"
            className="danger"
            disabled={deleting}
            onClick={() => setConfirmDelete(true)}
          >
            <TrashIcon width={15} height={15} />
            <span>{t("Удалить")}</span>
          </button>
        </div>
      </div>

      {error && (
        <p className="schedules-notice danger" role="alert">
          {error}
        </p>
      )}
      {statusMessage && (
        <p className="schedules-notice success" role="status">
          {statusMessage}
        </p>
      )}

      {isForeign && (
        <div className="schedules-transfer-panel" ref={transferRef}>
          <h3>{t("Перенести в {{app}}", { app: PROVIDER_NAMES[currentProvider] })}</h3>
          <p>
            {t(
              "Сейчас задача выполняется в {{from}}. Перенесите её в {{to}} и выберите исполнителя этого приложения.",
              {
                from: PROVIDER_NAMES[task.provider],
                to: PROVIDER_NAMES[currentProvider],
              },
            )}
          </p>
          {!transferOpen ? (
            <div className="schedules-actions-row">
              <button type="button" className="primary" onClick={() => setTransferOpen(true)}>
                {t("Перенести в {{app}}", { app: PROVIDER_NAMES[currentProvider] })}
              </button>
            </div>
          ) : (
            <div className="schedules-form">
              <div className="schedules-field">
                <span className="schedules-field-label">{t("Новый исполнитель")}</span>
                <div
                  className="schedules-segmented"
                  role="group"
                  aria-label={t("Новый исполнитель")}
                >
                  <button
                    type="button"
                    disabled={transferring}
                    aria-pressed={transferKind === "session"}
                    onClick={() => setTransferKind("session")}
                  >
                    {t("Обычная сессия")}
                  </button>
                  <button
                    type="button"
                    disabled={transferring}
                    aria-pressed={transferKind === "worker"}
                    onClick={() => {
                      setTransferKind("worker");
                      if (!transferWorkerId && workers[0]) setTransferWorkerId(workers[0].id);
                    }}
                  >
                    {t("Работник проекта")}
                  </button>
                  <button
                    type="button"
                    disabled={transferring}
                    aria-pressed={transferKind === "existing_session"}
                    onClick={() => {
                      setTransferKind("existing_session");
                      if (!transferThreadId && sessions[0]) setTransferThreadId(sessions[0].id);
                    }}
                  >
                    {t("Существующая сессия")}
                  </button>
                </div>
              </div>

              {transferKind === "session" ? (
                <div className="schedules-form-row">
                  <div className="schedules-field">
                    <label htmlFor={`${idPrefix}-transfer-model`}>{t("Модель")}</label>
                    <SearchablePicker
                      id={`${idPrefix}-transfer-model`}
                      label={t("Модель")}
                      searchPlaceholder={t("Поиск моделей")}
                      emptyText={t("Модели не найдены")}
                      options={transferModelOptions}
                      value={transferModel}
                      disabled={transferring}
                      onChange={(value) => {
                        setTransferModel(value);
                        setTransferEffort("");
                      }}
                    />
                  </div>
                  <div className="schedules-field">
                    <label htmlFor={`${idPrefix}-transfer-effort`}>
                      {t("Уровень рассуждений")}
                    </label>
                    <select
                      id={`${idPrefix}-transfer-effort`}
                      disabled={transferring || !transferSelectedModel?.reasoningEfforts.length}
                      value={transferEffort}
                      onChange={(event) => setTransferEffort(event.currentTarget.value)}
                    >
                      <option value="">{t("По умолчанию")}</option>
                      {transferSelectedModel?.reasoningEfforts.map(({ value }) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : transferKind === "worker" ? (
                <div className="schedules-field">
                  <label htmlFor={`${idPrefix}-transfer-worker`}>{t("Работник проекта")}</label>
                  {transferWorkerOptions.length > 0 ? (
                    <SearchablePicker
                      id={`${idPrefix}-transfer-worker`}
                      label={t("Работник проекта")}
                      searchPlaceholder={t("Найти работника")}
                      emptyText={t("Работники не найдены")}
                      options={transferWorkerOptions}
                      value={transferWorkerId}
                      placeholder={t("Выберите работника")}
                      disabled={transferring}
                      onChange={setTransferWorkerId}
                    />
                  ) : (
                    <p className="schedules-field-hint">
                      {t("В этом проекте пока нет работников.")}
                    </p>
                  )}
                </div>
              ) : (
                <div className="schedules-field">
                  <label htmlFor={`${idPrefix}-transfer-session`}>{t("Существующая сессия")}</label>
                  {transferSessionOptions.length > 0 ? (
                    <>
                      <SearchablePicker
                        id={`${idPrefix}-transfer-session`}
                        label={t("Существующая сессия")}
                        searchPlaceholder={t("Найти сессию")}
                        emptyText={t("Сессии не найдены")}
                        options={transferSessionOptions}
                        value={transferThreadId}
                        placeholder={t("Выберите сессию")}
                        disabled={transferring}
                        onChange={setTransferThreadId}
                      />
                      <p className="schedules-field-hint">
                        {transferSelectedSession?.archived
                          ? t(
                              "Эта сессия в архиве. При срабатывании задача автоматически доставит сообщение и вернёт сессию из архива.",
                            )
                          : t(
                              "Сообщение будет доставлено в выбранную сессию. Если она окажется в архиве, задача автоматически разархивирует её.",
                            )}
                      </p>
                    </>
                  ) : (
                    <p className="schedules-field-hint">
                      {t(
                        "В этом проекте пока нет сессий. Создайте сессию или выберите другой тип исполнителя.",
                      )}
                    </p>
                  )}
                </div>
              )}

              <div className="schedules-actions-row">
                <button
                  type="button"
                  disabled={transferring}
                  onClick={() => setTransferOpen(false)}
                >
                  {t("Отмена")}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={transferring}
                  aria-busy={transferring || undefined}
                  onClick={() => void confirmTransfer()}
                >
                  <ActionLabel
                    idle={t("Подтвердить перенос")}
                    busy={t("Переносим…")}
                    pending={transferring}
                  />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <form
        className="schedules-form"
        onSubmit={(event) => {
          event.preventDefault();
          void saveTask();
        }}
      >
        <ScheduleFields
          idPrefix={idPrefix}
          form={form}
          onChange={setForm}
          models={models}
          workers={workers}
          sessions={sessions}
          allSessions={allSessions}
          disabled={saving}
          lockSessionModel={isForeign}
          allowForeignSessionReturn={task.assignee.kind === "session"}
          allowForeignExistingSessionReturn={task.assignee.kind === "existing_session"}
          foreignProviderName={PROVIDER_NAMES[task.provider]}
          existingSessionUrl={task.assigneeSessionUrl}
          initialExistingThreadId={
            task.assignee.kind === "existing_session" ? task.assignee.threadId : undefined
          }
        />
        <div className="schedules-actions-row">
          <button
            type="submit"
            className="primary"
            disabled={saving}
            aria-busy={saving || undefined}
          >
            <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={saving} />
          </button>
        </div>
      </form>

      <section className="schedules-section" aria-labelledby={`${idPrefix}-memory-heading`}>
        <div className="schedules-section-header">
          <h3 id={`${idPrefix}-memory-heading`}>{t("Память задачи")}</h3>
          <span className="schedules-byte-meter" data-over={memoryOverLimit || undefined}>
            {t("{{used}} / {{max}} байт (64 КБ)", {
              used: formatNumber(memoryBytes, language),
              max: formatNumber(SCHEDULED_TASK_MEMORY_MAX_BYTES, language),
            })}
          </span>
        </div>
        <textarea
          aria-label={t("Память задачи")}
          rows={6}
          disabled={savingMemory}
          value={memoryDraft}
          placeholder={t("Markdown-память задачи…")}
          onChange={(event) => {
            setMemoryDraft(event.currentTarget.value);
            setMemoryMessage(undefined);
          }}
        />
        {memoryMessage && (
          <p className="schedules-notice success" role="status">
            {memoryMessage}
          </p>
        )}
        <div className="schedules-actions-row">
          <button
            type="button"
            disabled={savingMemory || (!task.memory && !memoryDraft)}
            onClick={() => void saveMemory("")}
          >
            {t("Очистить")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={savingMemory || !memoryDirty || memoryOverLimit}
            aria-busy={savingMemory || undefined}
            onClick={() => void saveMemory(memoryDraft)}
          >
            <ActionLabel
              idle={t("Сохранить память")}
              busy={t("Сохраняем…")}
              pending={savingMemory}
            />
          </button>
        </div>
      </section>

      <section className="schedules-section" aria-labelledby={`${idPrefix}-runs-heading`}>
        <div className="schedules-section-header">
          <h3 id={`${idPrefix}-runs-heading`}>{t("История запусков")}</h3>
          <span className="schedules-byte-meter">{task.runs.length}</span>
        </div>
        {task.runs.length === 0 ? (
          <p className="schedules-field-hint">{t("Запусков пока не было.")}</p>
        ) : (
          <ul className="schedules-runs-list" role="list">
            {task.runs.map((run) => {
              const executorLabel = run.workerId
                ? workerNameFor(task.projectKey, run.workerId)
                : run.model
                  ? (models.find((option) => option.id === run.model)?.displayName ?? run.model)
                  : undefined;
              return (
                <li key={run.id} className="schedules-run-item">
                  <div className="schedules-run-top">
                    <span className="schedule-status-badge" data-status={run.status}>
                      {runStatusLabel(run.status, t)}
                    </span>
                    <div className="schedules-run-meta">
                      <span>{runTriggerLabel(run.trigger, t)}</span>
                      <span>·</span>
                      <span>{formatDateTime(run.startedAt, language)}</span>
                      <span>·</span>
                      <span>{PROVIDER_NAMES[run.provider]}</span>
                      {executorLabel && (
                        <>
                          <span>·</span>
                          <span>{executorLabel}</span>
                        </>
                      )}
                    </div>
                  </div>
                  {run.summary && <p className="schedules-run-summary">{run.summary}</p>}
                  {run.error && <p className="schedules-run-error">{run.error}</p>}
                  {run.sessionUrl && <SessionOpenLink url={run.sessionUrl} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {confirmDelete && (
        <Dialog
          titleId={deleteTitleId}
          className="chat-dialog compact"
          closeOnBackdrop={!deleting}
          closeOnEscape={!deleting}
          onClose={() => setConfirmDelete(false)}
        >
          <div className="dialog-header">
            <div className="dialog-heading">
              <h2 id={deleteTitleId}>{t("Удалить задачу по расписанию?")}</h2>
              <p>
                {t(
                  "Задача «{{name}}» и её история запусков будут удалены без возможности восстановления.",
                  {
                    name: task.name,
                  },
                )}
              </p>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label={t("Закрыть")}
              disabled={deleting}
              onClick={() => setConfirmDelete(false)}
            >
              <XIcon />
            </button>
          </div>
          <div className="dialog-actions">
            <button type="button" disabled={deleting} onClick={() => setConfirmDelete(false)}>
              {t("Отмена")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={deleting}
              aria-busy={deleting || undefined}
              onClick={() => void performDelete()}
            >
              <ActionLabel idle={t("Удалить")} busy={t("Удаляем…")} pending={deleting} />
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function ProposalReviewPanel({
  proposalId,
  currentProvider,
  models,
  projectRefs,
  workersForProject,
  workerNameFor,
  allSessions,
  sessionsForProject,
  onBack,
  onApproved,
  onRejected,
}: {
  proposalId: string;
  currentProvider: KanbanProvider;
  models: ModelOption[];
  projectRefs: ScheduledTasksProjectRef[];
  workersForProject(projectKey: string, projectId: string | null): WorkerProfile[];
  workerNameFor(projectKey: string, workerId: string): string;
  allSessions: readonly ScheduledTaskSessionOption[];
  sessionsForProject(projectKey: string, projectPath: string): ScheduledTaskSessionOption[];
  onBack(): void;
  onApproved(
    result:
      | { action: "create" | "update"; task: ScheduledTask }
      | { action: "delete"; deletedId: string },
  ): void;
  onRejected(): void;
}) {
  const { api } = useConnection();
  const { language, t } = useI18n();
  const languageRef = useRef(language);
  languageRef.current = language;
  const idPrefix = useId();
  const [loaded, setLoaded] = useState<ScheduledTaskProposalResponse>();
  const [form, setForm] = useState<ScheduleFormState>(createEmptyFormState);
  const initialFormRef = useRef<ScheduleFormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    void api.readScheduleProposal(proposalId).then(
      (response) => {
        if (!active) return;
        setLoaded(response);
        const target = response.targetTask;
        const draft = response.proposal.draft;
        const initial = formStateFromSpecAndFields({
          name: draft?.name ?? target?.name,
          prompt: draft?.prompt ?? target?.prompt,
          schedule: draft?.schedule ?? target?.schedule,
          missedPolicy: draft?.missedPolicy ?? target?.missedPolicy,
          notificationPolicy: draft?.notificationPolicy ?? target?.notificationPolicy,
          enabled: draft?.enabled ?? target?.enabled,
          assignee: draft?.assignee ?? target?.assignee,
          memory: draft?.memory ?? target?.memory,
        });
        initialFormRef.current = initial;
        setForm(initial);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!active) return;
        setError(localizedError(languageRef.current, cause));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [api, proposalId]);

  const proposal = loaded?.proposal;
  const targetTask = loaded?.targetTask;
  const projectRef = proposal
    ? projectRefs.find((ref) => ref.projectKey === proposal.projectKey)
    : undefined;
  const projectWorkers = proposal
    ? workersForProject(proposal.projectKey, projectRef?.projectId ?? null)
    : [];
  const projectSessions = proposal
    ? sessionsForProject(proposal.projectKey, projectRef?.projectPath ?? proposal.projectPath)
    : [];

  const effectiveProvider =
    proposal?.action === "update" && targetTask ? targetTask.provider : proposal?.provider;
  const isForeignProposal = Boolean(effectiveProvider && effectiveProvider !== currentProvider);

  const diffRows = useMemo(() => {
    if (!proposal || proposal.action !== "update" || !targetTask || !proposal.draft) return [];
    const rows: { field: string; before: string; after: string }[] = [];
    const draft: ScheduledTaskDraft = proposal.draft;
    if (draft.name !== undefined && draft.name !== targetTask.name) {
      rows.push({ field: t("Название"), before: targetTask.name, after: draft.name });
    }
    if (draft.schedule !== undefined) {
      const before = describeSchedule(targetTask.schedule, t, language);
      const after = describeSchedule(draft.schedule, t, language);
      if (
        before !== after ||
        JSON.stringify(targetTask.schedule) !== JSON.stringify(draft.schedule)
      ) {
        rows.push({ field: t("Расписание"), before, after });
      }
    }
    if (draft.prompt !== undefined && draft.prompt !== targetTask.prompt) {
      rows.push({ field: t("Промпт"), before: targetTask.prompt, after: draft.prompt });
    }
    if (draft.missedPolicy !== undefined && draft.missedPolicy !== targetTask.missedPolicy) {
      rows.push({
        field: t("Пропущенные запуски"),
        before: missedPolicyLabel(targetTask.missedPolicy, t),
        after: missedPolicyLabel(draft.missedPolicy, t),
      });
    }
    if (
      draft.notificationPolicy !== undefined &&
      draft.notificationPolicy !== targetTask.notificationPolicy
    ) {
      rows.push({
        field: t("Уведомления"),
        before: notificationPolicyLabel(targetTask.notificationPolicy, t),
        after: notificationPolicyLabel(draft.notificationPolicy, t),
      });
    }
    if (draft.enabled !== undefined && draft.enabled !== targetTask.enabled) {
      rows.push({
        field: t("Состояние"),
        before: targetTask.enabled ? t("Включена") : t("Выключена"),
        after: draft.enabled ? t("Включена") : t("Выключена"),
      });
    }
    if (draft.assignee !== undefined) {
      const formatAssignee = (assignee: ScheduledTaskAssignee, isLocalProvider: boolean) =>
        assignee.kind === "worker"
          ? `${t("Работник проекта")}: ${workerNameFor(targetTask.projectKey, assignee.workerId)}`
          : assignee.kind === "existing_session"
            ? t("В сессию: {{title}}", {
                title: resolveSessionTitle(
                  assignee.threadId,
                  assignee.threadTitle,
                  isLocalProvider ? allSessions : undefined,
                ),
              })
            : assignee.settings?.model
              ? `${t("Обычная сессия")}: ${assignee.settings.model}`
              : t("Обычная сессия");
      const before = formatAssignee(targetTask.assignee, targetTask.provider === currentProvider);
      const after = formatAssignee(draft.assignee, effectiveProvider === currentProvider);
      if (before !== after) {
        rows.push({ field: t("Исполнитель задачи"), before, after });
      }
    }
    if (draft.memory !== undefined && draft.memory !== targetTask.memory) {
      rows.push({
        field: t("Память задачи"),
        before: targetTask.memory || t("(пусто)"),
        after: draft.memory || t("(пусто)"),
      });
    }
    return rows;
  }, [
    allSessions,
    currentProvider,
    effectiveProvider,
    language,
    proposal,
    t,
    targetTask,
    workerNameFor,
  ]);

  const initialAssignee = proposal?.draft?.assignee ?? targetTask?.assignee;
  const updateMissingTarget = proposal?.action === "update" && !targetTask;

  async function approve() {
    if (!proposal) return;
    if (updateMissingTarget) return;
    let body: ApproveScheduledTaskProposalRequest | undefined;
    if (proposal.action !== "delete") {
      if (!form.name.trim()) {
        setError(t("Укажите название задачи."));
        return;
      }
      if (!form.prompt.trim()) {
        setError(t("Укажите промпт задачи."));
        return;
      }
      const specResult = buildScheduleSpec(form, t);
      if ("error" in specResult) {
        setError(specResult.error);
        return;
      }
      if (utf8ByteLength(form.memory) > SCHEDULED_TASK_MEMORY_MAX_BYTES) {
        setError(t("Память задачи превышает лимит 64 КБ (65 536 байт)."));
        return;
      }

      const initial = initialFormRef.current;
      const initialSpec = proposal.draft?.schedule ?? targetTask?.schedule;
      const overrides: ApproveScheduledTaskProposalRequest = {};
      if (!initial || form.name.trim() !== initial.name.trim()) {
        overrides.name = form.name.trim();
      }
      if (!initial || form.prompt.trim() !== initial.prompt.trim()) {
        overrides.prompt = form.prompt.trim();
      }
      if (
        !initial ||
        (!scheduleFormFieldsEqual(form, initial) &&
          (!initialSpec || !specsEqual(specResult.spec, initialSpec)))
      ) {
        overrides.schedule = specResult.spec;
      }
      if (!initial || form.missedPolicy !== initial.missedPolicy) {
        overrides.missedPolicy = form.missedPolicy;
      }
      if (!initial || form.notificationPolicy !== initial.notificationPolicy) {
        overrides.notificationPolicy = form.notificationPolicy;
      }
      if (!initial || form.enabled !== initial.enabled) {
        overrides.enabled = form.enabled;
      }
      if (!initial || form.memory !== initial.memory) {
        overrides.memory = form.memory;
      }
      if (!isForeignProposal || form.assigneeKind === "worker") {
        const baseSettings =
          initialAssignee?.kind === "session" ? initialAssignee.settings : undefined;
        const assigneeResult = buildAssignee(form, t, baseSettings, allSessions);
        if ("error" in assigneeResult) {
          setError(assigneeResult.error);
          return;
        }
        const effectiveInitialAssignee: ScheduledTaskAssignee = initialAssignee ?? {
          kind: "session",
        };
        if (!assigneesEqual(assigneeResult.assignee, effectiveInitialAssignee)) {
          overrides.assignee = assigneeResult.assignee;
        }
      }
      body = overrides;
    }

    setBusy("approve");
    setError(undefined);
    try {
      const result = await api.approveScheduleProposal(proposalId, body);
      onApproved(result);
    } catch (cause) {
      setError(localizedError(language, cause));
      setBusy(null);
    }
  }

  async function reject() {
    setBusy("reject");
    setError(undefined);
    try {
      await api.rejectScheduleProposal(proposalId);
      onRejected();
    } catch (cause) {
      setError(localizedError(language, cause));
      setBusy(null);
    }
  }

  const title =
    proposal?.action === "create"
      ? t("Предложение: новая задача")
      : proposal?.action === "update"
        ? t("Предложение: изменить задачу")
        : proposal?.action === "delete"
          ? t("Предложение: удалить задачу")
          : t("Предложение агента");

  return (
    <div className="schedules-panel">
      <button type="button" className="schedules-back-button" onClick={onBack}>
        <ArrowLeftIcon />
        <span>{t("К списку")}</span>
      </button>

      <div className="schedules-panel-header">
        <div className="schedules-panel-heading">
          <h2>{title}</h2>
          {proposal && (
            <p className="schedules-panel-subtitle">
              <span>{projectRef?.displayName ?? proposal.projectPath}</span>
              <span
                className="schedule-provider-badge"
                data-foreign={isForeignProposal || undefined}
              >
                {PROVIDER_NAMES[effectiveProvider ?? proposal.provider]}
              </span>
            </p>
          )}
        </div>
      </div>

      {loading && (
        <p className="working-text" role="status">
          {t("Загружаем предложение…")}
        </p>
      )}

      {error && (
        <p className="schedules-notice danger" role="alert">
          {error}
        </p>
      )}

      {proposal && (
        <>
          {proposal.reason && (
            <div className="schedules-proposal-reason">
              <span className="schedules-diff-field">{t("Причина от агента")}</span>
              <span>{proposal.reason}</span>
            </div>
          )}

          {proposal.action === "delete" ? (
            <div className="schedules-form">
              {targetTask ? (
                <div className="schedules-diff-item">
                  <span className="schedules-diff-field">{t("Удаляемая задача")}</span>
                  <span className="schedules-diff-after">{targetTask.name}</span>
                  <span className="schedules-field-hint">
                    {describeSchedule(targetTask.schedule, t, language)}
                  </span>
                  {targetTask.assignee.kind === "existing_session" && (
                    <span className="schedules-field-hint">
                      {t("В сессию: {{title}}", {
                        title: resolveSessionTitle(
                          targetTask.assignee.threadId,
                          targetTask.assignee.threadTitle,
                          targetTask.provider === currentProvider ? allSessions : undefined,
                        ),
                      })}
                    </span>
                  )}
                  <p className="schedules-run-summary">{targetTask.prompt}</p>
                  {targetTask.assigneeSessionUrl && (
                    <SessionOpenLink url={targetTask.assigneeSessionUrl} />
                  )}
                </div>
              ) : (
                <p className="schedules-field-hint">{t("Целевая задача больше не найдена.")}</p>
              )}
              <div className="schedules-actions-row">
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-busy={busy === "reject" || undefined}
                  onClick={() => void reject()}
                >
                  <ActionLabel
                    idle={t("Отклонить")}
                    busy={t("Отклоняем…")}
                    pending={busy === "reject"}
                  />
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy !== null || !targetTask}
                  aria-busy={busy === "approve" || undefined}
                  onClick={() => void approve()}
                >
                  <ActionLabel
                    idle={t("Подтвердить удаление")}
                    busy={t("Удаляем…")}
                    pending={busy === "approve"}
                  />
                </button>
              </div>
            </div>
          ) : (
            <form
              className="schedules-form"
              onSubmit={(event) => {
                event.preventDefault();
                void approve();
              }}
            >
              {updateMissingTarget && (
                <p className="schedules-notice danger" role="alert">
                  {t("Целевая задача больше не найдена.")}
                </p>
              )}

              {proposal.action === "update" && diffRows.length > 0 && (
                <div className="schedules-field">
                  <span className="schedules-field-label">{t("Предложенные изменения")}</span>
                  <ul className="schedules-diff-list" role="list">
                    {diffRows.map((row) => (
                      <li key={row.field} className="schedules-diff-item">
                        <span className="schedules-diff-field">{row.field}</span>
                        <span className="schedules-diff-before">{row.before}</span>
                        <span className="schedules-diff-after">{row.after}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <ScheduleFields
                idPrefix={idPrefix}
                form={form}
                onChange={setForm}
                models={models}
                workers={projectWorkers}
                sessions={projectSessions}
                allSessions={allSessions}
                disabled={busy !== null || updateMissingTarget}
                lockSessionModel={isForeignProposal}
                allowForeignSessionReturn={!initialAssignee || initialAssignee.kind === "session"}
                allowForeignExistingSessionReturn={initialAssignee?.kind === "existing_session"}
                foreignProviderName={
                  effectiveProvider ? PROVIDER_NAMES[effectiveProvider] : undefined
                }
                existingSessionUrl={
                  initialAssignee?.kind === "existing_session" &&
                  targetTask?.assignee.kind === "existing_session" &&
                  targetTask.assignee.threadId === initialAssignee.threadId
                    ? targetTask.assigneeSessionUrl
                    : null
                }
                initialExistingThreadId={
                  initialAssignee?.kind === "existing_session"
                    ? initialAssignee.threadId
                    : undefined
                }
                includeMemory
              />

              <div className="schedules-actions-row">
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-busy={busy === "reject" || undefined}
                  onClick={() => void reject()}
                >
                  <ActionLabel
                    idle={t("Отклонить")}
                    busy={t("Отклоняем…")}
                    pending={busy === "reject"}
                  />
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={busy !== null || updateMissingTarget}
                  aria-busy={busy === "approve" || undefined}
                >
                  <ActionLabel
                    idle={t("Подтвердить")}
                    busy={t("Применяем…")}
                    pending={busy === "approve"}
                  />
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}
