import { extractToolContent } from "./replay-guard";

export type BackgroundToolName = "run_command" | "invoke_subagent" | "run_workflow" | "schedule";

export type PendingBackgroundTask = {
  toolCallId: string;
  toolName: BackgroundToolName;
  taskId?: string;
  summary: string;
};

const BACKGROUND_TASK_OUTPUT_PATTERN =
  /Tool is running as a background task|running in (?:the )?background|background task with task id|launched in (?:the )?background/i;

const EXIT_CODE_OUTPUT_PATTERN = /\bCommand exited with code\s+-?\d+/i;

const MANAGED_TERMINAL_STATUS_PATTERN =
  /\bStatus\s*:\s*(?:DONE|COMPLETED|FAILED|KILLED|CANCELLED|CANCELED|ERROR|STOPPED|EXITED)\b/i;

const MANAGED_RUNNING_STATUS_PATTERN =
  /\bStatus\s*:\s*(?:RUNNING|PENDING|IN_PROGRESS|QUEUED)\b/i;

const SUBAGENT_TERMINAL_PATTERN = /\b(?:subagent\s+(?:finished|completed)|final result)\b/i;

const KNOWN_TOOL_TITLE_PATTERN =
  /^(run_command|invoke_subagent|run_workflow|schedule|manage_task|manage_subagents)\b/i;

function normalizedToolName(tool: any): string {
  if (typeof tool?.name === "string" && tool.name.trim()) {
    return tool.name.trim().toLowerCase();
  }
  if (typeof tool?.title === "string") {
    const match = KNOWN_TOOL_TITLE_PATTERN.exec(tool.title.trim());
    if (match) return match[1]!.toLowerCase();
  }
  return "";
}

function extractToolOutputText(tool: any): string {
  const parts: string[] = [];
  const content = extractToolContent(tool);
  if (content) parts.push(content);
  if (typeof tool?.detail === "string" && tool.detail) parts.push(tool.detail);
  const rawOutput = tool?.rawOutput;
  if (typeof rawOutput === "string" && rawOutput) {
    parts.push(rawOutput);
  } else if (rawOutput && typeof rawOutput === "object") {
    for (const field of ["output", "stdout", "stderr", "text", "message", "status", "result"]) {
      if (typeof rawOutput[field] === "string" && rawOutput[field]) {
        parts.push(rawOutput[field]);
      }
    }
  }
  return parts.join("\n");
}

function cleanTaskId(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/[.,;:)]+$/, "");
  return cleaned || undefined;
}

function extractTaskId(tool: any, outputText: string): string | undefined {
  const rawOutput = tool?.rawOutput;
  if (rawOutput && typeof rawOutput === "object") {
    for (const key of ["taskId", "task_id", "conversationId", "conversation_id"]) {
      if (typeof rawOutput[key] === "string" && rawOutput[key].trim()) {
        return cleanTaskId(rawOutput[key]);
      }
    }
  }
  for (const pattern of [
    /background\s+task\s+with\s+task\s+id\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_./:-]*)["']?/i,
    /(?:task\s*id|conversation\s*id|conversationId)\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_./:-]*)["']?/i,
    /^\s*Task\s*:\s*([A-Za-z0-9][A-Za-z0-9_./:-]*)/im,
  ]) {
    const match = pattern.exec(outputText);
    if (match?.[1]) return cleanTaskId(match[1]);
  }
  return undefined;
}

function isDaemonInput(tool: any): boolean {
  return tool?.rawInput?.IsDaemon === true || tool?.rawInput?.isDaemon === true;
}

function hasTerminalExitCode(tool: any, outputText: string): boolean {
  return (
    Number.isInteger(tool?.rawOutput?.exit_code) ||
    Number.isInteger(tool?.rawOutput?.exitCode) ||
    EXIT_CODE_OUTPUT_PATTERN.test(outputText)
  );
}

function summarizeTool(tool: any, toolName: BackgroundToolName): string {
  const rawInput = tool?.rawInput;
  const candidate =
    toolName === "run_command"
      ? rawInput?.toolSummary || tool?.title || rawInput?.CommandLine
      : toolName === "invoke_subagent"
        ? rawInput?.Role || rawInput?.TypeName || tool?.title
        : toolName === "run_workflow"
          ? rawInput?.Description || tool?.title
          : rawInput?.Prompt || tool?.title;
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim().replace(/\s+/g, " ").slice(0, 120);
  }
  return toolName;
}

/**
 * Inspect ACP tool updates recorded during a single completed turn and return
 * unwrapped background tasks that still appear unfinished at end_turn.
 */
export function detectUnfinishedBackgroundTasks(
  tools: Iterable<any>,
  options?: { declinedToolCallIds?: ReadonlySet<string> },
): PendingBackgroundTask[] {
  const list = Array.from(tools);
  const declined = options?.declinedToolCallIds ?? new Set<string>();
  const resolvedTaskIds = new Set<string>();
  const daemonTaskIds = new Set<string>();
  const runningManagedTasks = new Map<string, PendingBackgroundTask>();
  let killedAllSubagentsAtIndex = -1;

  for (let i = 0; i < list.length; i++) {
    const tool = list[i];
    if (!tool || typeof tool !== "object") continue;
    const toolCallId = typeof tool.toolCallId === "string" ? tool.toolCallId : "";
    if ((toolCallId && declined.has(toolCallId)) || tool.status === "failed") continue;

    const name = normalizedToolName(tool);
    const outputText = extractToolOutputText(tool);

    if ((name === "run_command" || name === "schedule") && isDaemonInput(tool)) {
      const daemonTaskId = extractTaskId(tool, outputText);
      if (daemonTaskId) daemonTaskIds.add(daemonTaskId);
      continue;
    }

    if (name === "manage_task") {
      const action = String(tool.rawInput?.Action ?? tool.rawInput?.action ?? "")
        .trim()
        .toLowerCase();
      const inputTaskId = String(
        tool.rawInput?.TaskId ?? tool.rawInput?.taskId ?? tool.rawInput?.task_id ?? "",
      ).trim();
      const taskId = cleanTaskId(inputTaskId) ?? extractTaskId(tool, outputText);
      if (!taskId) continue;

      if (action === "kill") {
        resolvedTaskIds.add(taskId);
        runningManagedTasks.delete(taskId);
      } else if (action === "status") {
        if (
          MANAGED_TERMINAL_STATUS_PATTERN.test(outputText) ||
          hasTerminalExitCode(tool, outputText)
        ) {
          resolvedTaskIds.add(taskId);
          runningManagedTasks.delete(taskId);
        } else if (MANAGED_RUNNING_STATUS_PATTERN.test(outputText)) {
          runningManagedTasks.set(taskId, {
            toolCallId: toolCallId || `manage_task:${taskId}`,
            toolName: "run_command",
            taskId,
            summary: `manage_task (${taskId})`,
          });
        }
      }
    } else if (name === "manage_subagents") {
      const action = String(tool.rawInput?.Action ?? tool.rawInput?.action ?? "")
        .trim()
        .toLowerCase();
      if (action === "kill") {
        const ids = tool.rawInput?.ConversationIds ?? tool.rawInput?.conversationIds;
        if (Array.isArray(ids)) {
          for (const rawId of ids) {
            if (typeof rawId === "string" && rawId.trim()) {
              const cleaned = cleanTaskId(rawId);
              if (cleaned) resolvedTaskIds.add(cleaned);
            }
          }
        }
      } else if (action === "kill_all") {
        killedAllSubagentsAtIndex = i;
      }
    }
  }

  const pending: PendingBackgroundTask[] = [];
  const seenTaskIds = new Set<string>();

  for (let i = 0; i < list.length; i++) {
    const tool = list[i];
    if (!tool || typeof tool !== "object") continue;
    const toolCallId = typeof tool.toolCallId === "string" ? tool.toolCallId : `tool-${i}`;
    if (declined.has(toolCallId) || tool.status === "failed") continue;

    const name = normalizedToolName(tool);
    if (
      name !== "run_command" &&
      name !== "invoke_subagent" &&
      name !== "run_workflow" &&
      name !== "schedule"
    ) {
      continue;
    }

    const outputText = extractToolOutputText(tool);
    const taskId = extractTaskId(tool, outputText);
    const isInProgress = tool.status !== "completed" && tool.status !== "failed";
    const hasBackgroundHint = BACKGROUND_TASK_OUTPUT_PATTERN.test(outputText);

    if (name === "run_command") {
      if (isDaemonInput(tool)) continue;
      if (hasTerminalExitCode(tool, outputText)) continue;
      if (taskId && resolvedTaskIds.has(taskId)) continue;
      if (!isInProgress && !hasBackgroundHint) continue;
    } else if (name === "invoke_subagent") {
      if (i < killedAllSubagentsAtIndex) continue;
      if (taskId && resolvedTaskIds.has(taskId)) continue;
      const rawStatus =
        typeof tool.rawOutput?.status === "string" ? tool.rawOutput.status.toLowerCase() : "";
      const hasFinalResult =
        Boolean(tool.rawOutput?.finalResult) ||
        rawStatus === "done" ||
        rawStatus === "finished" ||
        rawStatus === "completed" ||
        (!hasBackgroundHint && SUBAGENT_TERMINAL_PATTERN.test(outputText));
      if (hasFinalResult) continue;
    } else if (name === "run_workflow") {
      if (hasTerminalExitCode(tool, outputText)) continue;
      if (taskId && resolvedTaskIds.has(taskId)) continue;
      if (!isInProgress && !hasBackgroundHint) continue;
    } else if (name === "schedule") {
      if (isDaemonInput(tool)) continue;
      if (taskId && resolvedTaskIds.has(taskId)) continue;
    }

    if (taskId) {
      seenTaskIds.add(taskId);
      runningManagedTasks.delete(taskId);
    }
    pending.push({
      toolCallId,
      toolName: name,
      ...(taskId ? { taskId } : {}),
      summary: summarizeTool(tool, name),
    });
  }

  for (const [taskId, task] of runningManagedTasks) {
    if (resolvedTaskIds.has(taskId) || daemonTaskIds.has(taskId) || seenTaskIds.has(taskId)) {
      continue;
    }
    pending.push(task);
  }

  return pending;
}

export function backgroundFollowUpMessage(
  tasks: PendingBackgroundTask[],
  attempt: number,
  maxAttempts: number,
): string {
  const details = tasks
    .map((task) => {
      const idPart = task.taskId ? ` (taskId: ${task.taskId})` : "";
      const summaryPart =
        task.summary && task.summary !== task.toolName ? ` — ${task.summary}` : "";
      return `- ${task.toolName}${idPart}${summaryPart}`;
    })
    .join("\n");
  return (
    `[GeminiNest] Background continuation (${attempt}/${maxAttempts}): ` +
    "GeminiNest ACP does not deliver automatic Reactive Wakeup after end_turn. " +
    "The following background task(s) from the previous turn did not report a final result:\n" +
    `${details}\n` +
    "Check their status and logs now (for example with manage_task / manage_subagents or the saved log file). " +
    "If finished, report the final result to the user. " +
    "If still running, either wait for completion, or restart/monitor it using the current turn's command-wait wrapper before ending the turn."
  );
}
