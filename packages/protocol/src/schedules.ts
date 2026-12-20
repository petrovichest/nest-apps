import type { SessionSettings } from "./index.js";
import type { KanbanProvider } from "./kanban.js";

export const SCHEDULED_TASK_MEMORY_MAX_BYTES = 65_536;
export const SCHEDULED_TASK_MAX_RUNS = 50;
export const SCHEDULED_TASK_MIN_INTERVAL_MINUTES = 1;
export const SCHEDULED_TASK_MAX_INTERVAL_MINUTES = 43_200;

export type ScheduledTaskSpec =
  | { kind: "once"; runAt: number }
  | { kind: "interval"; everyMinutes: number }
  | { kind: "cron"; expression: string; timezone?: string };

export type ScheduledTaskMissedPolicy = "skip" | "catch_up_once";
export type ScheduledTaskNotificationPolicy = "always" | "attention" | "never";

export type ScheduledTaskAssignee =
  { kind: "session"; settings?: SessionSettings } | { kind: "worker"; workerId: string };

export type ScheduledTaskRunStatus = "running" | "completed" | "failed" | "skipped";
export type ScheduledTaskRunTrigger = "schedule" | "manual" | "catch_up";

export type ScheduledTaskRun = {
  id: string;
  scheduleId: string;
  provider: KanbanProvider;
  threadId: string | null;
  sessionUrl: string | null;
  status: ScheduledTaskRunStatus;
  trigger: ScheduledTaskRunTrigger;
  workerId?: string;
  model?: string;
  startedAt: number;
  finishedAt: number | null;
  summary: string | null;
  error: string | null;
};

export type ScheduledTask = {
  id: string;
  projectKey: string;
  projectPath: string;
  name: string;
  prompt: string;
  schedule: ScheduledTaskSpec;
  missedPolicy: ScheduledTaskMissedPolicy;
  notificationPolicy: ScheduledTaskNotificationPolicy;
  provider: KanbanProvider;
  assignee: ScheduledTaskAssignee;
  enabled: boolean;
  completedAt: number | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: ScheduledTaskRunStatus | null;
  runningRunId: string | null;
  memory: string;
  memoryUpdatedAt: number | null;
  runs: ScheduledTaskRun[];
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type ScheduledTaskDraft = {
  name?: string;
  prompt?: string;
  schedule?: ScheduledTaskSpec;
  missedPolicy?: ScheduledTaskMissedPolicy;
  notificationPolicy?: ScheduledTaskNotificationPolicy;
  assignee?: ScheduledTaskAssignee;
  enabled?: boolean;
  memory?: string;
};

export type ScheduledTaskProposalAction = "create" | "update" | "delete";

export type ScheduledTaskProposal = {
  id: string;
  action: ScheduledTaskProposalAction;
  projectKey: string;
  projectPath: string;
  provider: KanbanProvider;
  createdByThreadId?: string;
  createdAt: number;
  target?: { id: string; revision: number };
  reason?: string;
  draft?: ScheduledTaskDraft;
};

export type ScheduledRunSummary = {
  scheduleId: string;
  scheduleName: string;
  runId: string;
};

export type CreateScheduledTaskRequest = {
  projectId?: string;
  projectPath?: string;
  name: string;
  prompt: string;
  schedule: ScheduledTaskSpec;
  missedPolicy?: ScheduledTaskMissedPolicy;
  notificationPolicy?: ScheduledTaskNotificationPolicy;
  assignee?: ScheduledTaskAssignee;
  enabled?: boolean;
  memory?: string;
};

export type UpdateScheduledTaskRequest = {
  revision?: number;
  name?: string;
  prompt?: string;
  schedule?: ScheduledTaskSpec;
  missedPolicy?: ScheduledTaskMissedPolicy;
  notificationPolicy?: ScheduledTaskNotificationPolicy;
  assignee?: ScheduledTaskAssignee;
  enabled?: boolean;
  memory?: string;
};

export type TransferScheduledTaskRequest = {
  assignee?: ScheduledTaskAssignee;
};

export type UpdateScheduledTaskMemoryRequest = {
  memory: string;
};

export type ApproveScheduledTaskProposalRequest = ScheduledTaskDraft & {
  draft?: ScheduledTaskDraft;
};

export type ApproveScheduledTaskProposalResponse =
  { action: "create" | "update"; task: ScheduledTask } | { action: "delete"; deletedId: string };

export type ScheduledTasksProjectRef = {
  projectId: string | null;
  projectKey: string;
  projectPath: string;
  displayName: string;
};

export type ScheduledTasksResponse = {
  provider: KanbanProvider;
  projects: ScheduledTasksProjectRef[];
  tasks: ScheduledTask[];
};

export type ScheduledTaskProposalResponse = {
  proposal: ScheduledTaskProposal;
  targetTask?: ScheduledTask;
};

const scheduleSpecPropertySchema = {
  type: "object",
  description:
    'Schedule specification. kind="once" requires runAt (UTC ms); kind="interval" requires everyMinutes (1..43200); kind="cron" requires 5-field expression and optional IANA timezone.',
  properties: {
    kind: { type: "string", enum: ["once", "interval", "cron"] },
    runAt: { type: "number", description: 'UTC timestamp in milliseconds for kind="once".' },
    everyMinutes: {
      type: "integer",
      minimum: SCHEDULED_TASK_MIN_INTERVAL_MINUTES,
      maximum: SCHEDULED_TASK_MAX_INTERVAL_MINUTES,
      description: 'Interval in minutes (1..43200) for kind="interval".',
    },
    expression: {
      type: "string",
      maxLength: 200,
      description: '5-field cron expression (min hour dom month dow) for kind="cron".',
    },
    timezone: {
      type: "string",
      maxLength: 100,
      description: 'Optional IANA timezone (e.g. "Europe/Moscow", "UTC") for kind="cron".',
    },
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

const sessionSettingsPropertySchema = {
  type: "object",
  properties: {
    collaborationMode: { type: "string", enum: ["default", "plan", "team"] },
    model: { type: "string", maxLength: 300 },
    openRouterEndpoint: { type: ["string", "null"], maxLength: 300 },
    reasoningEffort: { type: "string", maxLength: 100 },
    serviceTier: { type: "string", enum: ["fast", "ultrafast"] },
    personality: { type: "string", maxLength: 100 },
  },
  required: ["collaborationMode"],
  additionalProperties: false,
} as const;

const assigneePropertySchema = {
  type: "object",
  description:
    'Who runs the scheduled task: kind="session" (ordinary session with optional settings) or kind="worker" (project worker by workerId).',
  properties: {
    kind: { type: "string", enum: ["session", "worker"] },
    workerId: { type: "string", maxLength: 200 },
    settings: sessionSettingsPropertySchema,
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

export const SCHEDULE_LIST_TOOL = {
  name: "schedule_list",
  description:
    "List scheduled tasks for the current project, together with project workers and available models in this Nest application.",
  inputSchema: {
    type: "object",
    properties: {
      includeDisabled: {
        type: "boolean",
        description: "Include disabled or completed scheduled tasks. Defaults to true.",
      },
    },
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_GET_TOOL = {
  name: "schedule_get",
  description:
    "Read the full details of a scheduled task in the current project, including its Markdown memory and run history.",
  inputSchema: {
    type: "object",
    properties: {
      scheduleId: {
        type: "string",
        maxLength: 200,
        description: "Scheduled task ID.",
      },
    },
    required: ["scheduleId"],
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_PROPOSE_CREATE_TOOL = {
  name: "schedule_propose_create",
  description:
    "Create a proposal to add a new scheduled task for the current project. Requires user confirmation via the returned approvalUrl. Always show approvalUrl to the user as a clickable Markdown link [text](url) without backticks.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", maxLength: 200, description: "Short human-readable task name." },
      prompt: {
        type: "string",
        maxLength: 40_000,
        description: "Instructions executed on each scheduled run.",
      },
      schedule: scheduleSpecPropertySchema,
      missedPolicy: { type: "string", enum: ["skip", "catch_up_once"] },
      notificationPolicy: { type: "string", enum: ["always", "attention", "never"] },
      assignee: assigneePropertySchema,
      enabled: { type: "boolean" },
      memory: {
        type: "string",
        maxLength: SCHEDULED_TASK_MEMORY_MAX_BYTES,
        description: "Optional initial Markdown memory for the scheduled task (up to 64 KB UTF-8).",
      },
      reason: { type: "string", maxLength: 2_000, description: "Why this task is being proposed." },
    },
    required: ["name", "prompt", "schedule"],
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_PROPOSE_UPDATE_TOOL = {
  name: "schedule_propose_update",
  description:
    "Create a proposal to update an existing scheduled task in the current project. Requires user confirmation via the returned approvalUrl. Always show approvalUrl to the user as a clickable Markdown link [text](url) without backticks.",
  inputSchema: {
    type: "object",
    properties: {
      scheduleId: { type: "string", maxLength: 200, description: "ID of the task to update." },
      name: { type: "string", maxLength: 200 },
      prompt: { type: "string", maxLength: 40_000 },
      schedule: scheduleSpecPropertySchema,
      missedPolicy: { type: "string", enum: ["skip", "catch_up_once"] },
      notificationPolicy: { type: "string", enum: ["always", "attention", "never"] },
      assignee: assigneePropertySchema,
      enabled: { type: "boolean" },
      memory: { type: "string", maxLength: SCHEDULED_TASK_MEMORY_MAX_BYTES },
      reason: { type: "string", maxLength: 2_000, description: "Summary of proposed changes." },
    },
    required: ["scheduleId"],
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_PROPOSE_DELETE_TOOL = {
  name: "schedule_propose_delete",
  description:
    "Create a proposal to delete a scheduled task in the current project. Requires user confirmation via the returned approvalUrl. Always show approvalUrl to the user as a clickable Markdown link [text](url) without backticks.",
  inputSchema: {
    type: "object",
    properties: {
      scheduleId: { type: "string", maxLength: 200, description: "ID of the task to delete." },
      reason: { type: "string", maxLength: 2_000, description: "Why the task should be deleted." },
    },
    required: ["scheduleId"],
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_MEMORY_UPDATE_TOOL = {
  name: "schedule_memory_update",
  description:
    "Directly update a scheduled task's persistent Markdown memory (up to 64 KB) without user confirmation. Omit scheduleId when updating the current scheduled run's task, or pass a scheduleId belonging to the current project.",
  inputSchema: {
    type: "object",
    properties: {
      scheduleId: {
        type: "string",
        maxLength: 200,
        description:
          "Optional scheduled task ID. Omit to update the task of the current scheduled run.",
      },
      mode: {
        type: "string",
        enum: ["replace", "append", "patch"],
        description:
          "replace overwrites all memory; append adds content to the end; patch replaces one exact unique oldText substring with content.",
      },
      content: {
        type: "string",
        maxLength: SCHEDULED_TASK_MEMORY_MAX_BYTES,
        description: "New Markdown content, appended text, or patch replacement.",
      },
      oldText: {
        type: "string",
        maxLength: SCHEDULED_TASK_MEMORY_MAX_BYTES,
        description: 'Exact unique substring to replace when mode="patch".',
      },
    },
    required: ["mode", "content"],
    additionalProperties: false,
  },
} as const;

export const SCHEDULE_TOOLS = [
  SCHEDULE_LIST_TOOL,
  SCHEDULE_GET_TOOL,
  SCHEDULE_PROPOSE_CREATE_TOOL,
  SCHEDULE_PROPOSE_UPDATE_TOOL,
  SCHEDULE_PROPOSE_DELETE_TOOL,
  SCHEDULE_MEMORY_UPDATE_TOOL,
] as const;

export type ScheduleToolName = (typeof SCHEDULE_TOOLS)[number]["name"];

export const SCHEDULE_TOOL_NAMES: readonly ScheduleToolName[] = SCHEDULE_TOOLS.map(
  (tool) => tool.name,
);

const scheduleToolNameSet = new Set<string>(SCHEDULE_TOOL_NAMES);

export function isScheduleToolName(value: unknown): value is ScheduleToolName {
  return typeof value === "string" && scheduleToolNameSet.has(value);
}
