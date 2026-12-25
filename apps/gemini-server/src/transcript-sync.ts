import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TurnView } from "@codexnest/protocol";

export type TranscriptFileInfo = {
  path: string;
  mtimeMs: number;
  size: number;
};

export type TranscriptPlannerToolCall = {
  name: string;
  args: unknown;
  rawInputJson?: string;
};

export type TranscriptPlannerStep = {
  stepIndex: number;
  createdAtMs: number;
  thinking: string;
  content: string;
  toolCalls: TranscriptPlannerToolCall[];
};

export type ParsedTranscriptStep = {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAtMs: number;
  thinking: string;
  content: string;
  toolCalls: TranscriptPlannerToolCall[];
};

const BACKGROUND_TOOL_NAMES = new Set([
  "run_command",
  "invoke_subagent",
  "run_workflow",
  "schedule",
  "swarm",
]);

const BACKGROUND_DETAIL_PATTERN =
  /Tool is running as a background task|running in the background|background task with task id/i;

function normalizeTranscriptToolArgs(name: string, rawArgs: unknown): unknown {
  let value = rawArgs;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        return rawArgs;
      }
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (name.trim().toLowerCase() === "update_steps" && typeof record.steps === "string") {
      const trimmedSteps = record.steps.trim();
      if (trimmedSteps.startsWith("[")) {
        try {
          const parsedSteps = JSON.parse(trimmedSteps);
          if (Array.isArray(parsedSteps)) {
            return { ...record, steps: parsedSteps };
          }
        } catch {
          // Keep original string if malformed.
        }
      }
    }
  }
  return value;
}

function stableArgsJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  try {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const sorted = Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((key) => [key, (value as Record<string, unknown>)[key]]),
      );
      return JSON.stringify(sorted);
    }
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export async function statNativeTranscript(
  nativeDir: string,
  nativeId: string | null | undefined,
): Promise<TranscriptFileInfo | null> {
  if (!nativeId || !/^[a-zA-Z0-9._-]+$/.test(nativeId)) return null;
  const logsDir = join(nativeDir, "gemininest", "brain", nativeId, ".system_generated", "logs");
  for (const filename of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = join(logsDir, filename);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return { path: candidate, mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      // File absent or unreadable (e.g. rootWorkingAcp nativeDir is root-owned 0700).
    }
  }
  return null;
}

export async function readTranscriptSteps(path: string): Promise<ParsedTranscriptStep[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const steps: ParsedTranscriptStep[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Tolerate a partially flushed trailing line; the next poll tick will re-read it.
      continue;
    }
    if (typeof parsed.step_index !== "number" || !Number.isInteger(parsed.step_index)) continue;
    const createdAtMs =
      typeof parsed.created_at === "string" && !Number.isNaN(Date.parse(parsed.created_at))
        ? Date.parse(parsed.created_at)
        : Date.now();
    const rawToolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    const toolCalls: TranscriptPlannerToolCall[] = [];
    for (const tc of rawToolCalls) {
      if (!tc || typeof tc !== "object") continue;
      const record = tc as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : "";
      if (!name) continue;
      const args = normalizeTranscriptToolArgs(name, record.args);
      toolCalls.push({
        name,
        args,
        rawInputJson: stableArgsJson(args),
      });
    }
    steps.push({
      stepIndex: parsed.step_index,
      source: typeof parsed.source === "string" ? parsed.source : "",
      type: typeof parsed.type === "string" ? parsed.type : "",
      status: typeof parsed.status === "string" ? parsed.status : "",
      createdAtMs,
      thinking: typeof parsed.thinking === "string" ? parsed.thinking : "",
      content: typeof parsed.content === "string" ? parsed.content : "",
      toolCalls,
    });
  }
  steps.sort((a, b) => a.stepIndex - b.stepIndex);
  return steps;
}

function turnTextSets(turn: TurnView | undefined) {
  const reasoningTexts: string[] = [];
  const messageTexts: string[] = [];
  if (!turn) return { reasoningTexts, messageTexts };
  for (const item of turn.items) {
    if (item.type === "reasoning" && item.text) reasoningTexts.push(item.text);
    else if (item.type === "agentMessage" && item.text) messageTexts.push(item.text);
  }
  return { reasoningTexts, messageTexts };
}

function stepMatchesTurn(
  step: ParsedTranscriptStep,
  sets: { reasoningTexts: string[]; messageTexts: string[] },
): boolean {
  const hasThinking = step.thinking.length > 0;
  const hasContent = step.content.length > 0;
  if (!hasThinking && !hasContent) return true;
  const thinkingOk =
    !hasThinking ||
    sets.reasoningTexts.some((text) => text === step.thinking || text.includes(step.thinking));
  const contentOk =
    !hasContent ||
    sets.messageTexts.some((text) => text === step.content || text.includes(step.content));
  return thinkingOk && contentOk;
}

/**
 * Determine the last transcript step_index belonging to a just-completed turn.
 * Stops before any unseen DONE PLANNER_RESPONSE that may already have landed
 * immediately after end_turn so fast background completions are never skipped.
 */
export function computeTurnWatermark(
  steps: ParsedTranscriptStep[],
  originTurn: TurnView,
  previousWatermark?: number,
): number | undefined {
  if (!steps.length) return previousWatermark;
  const floor = previousWatermark ?? -1;
  const sets = turnTextSets(originTurn);

  // Locate the last USER_INPUT step at or after floor as the start of originTurn.
  let startIdx = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.stepIndex <= floor) {
      startIdx = i + 1;
      break;
    }
    if (steps[i]!.type === "USER_INPUT") {
      startIdx = i;
      break;
    }
  }

  let watermark = floor;
  let sawOriginContent = false;
  for (let i = startIdx; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.stepIndex <= watermark) continue;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.status !== "DONE") break;
      const matchesOrigin = stepMatchesTurn(step, sets);
      if (matchesOrigin) {
        if (step.thinking || step.content) sawOriginContent = true;
        watermark = step.stepIndex;
        continue;
      }
      // Once we hit an unmatched DONE PLANNER_RESPONSE (with content/thinking not in
      // originTurn), stop before it so syncThreadTranscript immediately delivers it.
      if (sawOriginContent || sets.messageTexts.length > 0 || sets.reasoningTexts.length > 0) {
        break;
      }
    }
    watermark = step.stepIndex;
  }
  return watermark >= 0 ? watermark : previousWatermark;
}

/**
 * Extract new completed MODEL PLANNER_RESPONSE steps after afterStepIndex.
 * Does not block on GENERIC steps in RUNNING state (Antigravity leaves background
 * run_command GENERIC steps RUNNING indefinitely while appending DONE SYSTEM_MESSAGE
 * and PLANNER_RESPONSE steps afterward).
 */
export function extractPostTurnSteps(
  steps: ParsedTranscriptStep[],
  afterStepIndex: number,
  originTurn?: TurnView,
): { nextWatermark: number; plannerSteps: TranscriptPlannerStep[] } {
  const sets = turnTextSets(originTurn);
  let nextWatermark = afterStepIndex;
  const plannerSteps: TranscriptPlannerStep[] = [];

  for (const step of steps) {
    if (step.stepIndex <= afterStepIndex) continue;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.status !== "DONE") {
        // Wait for this planner response to finish generating before advancing past it.
        break;
      }
      // Skip a late-flushed final step of the originating turn itself.
      if (
        plannerSteps.length === 0 &&
        originTurn &&
        (step.thinking || step.content) &&
        stepMatchesTurn(step, sets)
      ) {
        nextWatermark = step.stepIndex;
        continue;
      }
      if (step.thinking || step.content || step.toolCalls.length > 0) {
        plannerSteps.push({
          stepIndex: step.stepIndex,
          createdAtMs: step.createdAtMs,
          thinking: step.thinking,
          content: step.content,
          toolCalls: step.toolCalls,
        });
      }
      nextWatermark = step.stepIndex;
      continue;
    }
    // Non-planner steps (SYSTEM_MESSAGE, GENERIC, USER_INPUT, etc.): advance watermark
    // so we do not re-scan them on every poll tick.
    nextWatermark = step.stepIndex;
  }

  return { nextWatermark, plannerSteps };
}

export function hasBackgroundToolActivity(
  turn: TurnView | undefined,
  tools: Iterable<any>,
  hadInProgressToolAtEnd: boolean,
): boolean {
  if (hadInProgressToolAtEnd) return true;
  for (const tool of tools) {
    if (typeof tool?.name === "string" && BACKGROUND_TOOL_NAMES.has(tool.name)) return true;
    const detail = typeof tool?.detail === "string" ? tool.detail : "";
    if (BACKGROUND_DETAIL_PATTERN.test(detail)) return true;
  }
  if (!turn) return false;
  for (const item of turn.items) {
    if (item.type !== "tool") continue;
    if (BACKGROUND_DETAIL_PATTERN.test(item.detail)) return true;
    if (/\b(run_command|invoke_subagent|run_workflow|schedule|swarm)\b/i.test(item.title)) {
      return true;
    }
  }
  return false;
}
