import type { ActivityItem, SessionSettings } from "./index.js";
import type { KanbanProvider } from "./kanban.js";

export const WORKER_ARCHITECT_ID = "architect";
export const WORKER_MEMORY_SAVED_MARKER = "[nest:worker-memory-saved]";

export type WorkerMemorySaveTarget = "notes" | "user";
export type WorkerMemorySaveScope = "worker" | "project";
export type WorkerMemorySaveChange = {
  action: "add" | "patch" | "remove";
  text: string;
  previousText?: string;
};
export type WorkerMemorySaveDetails = {
  target?: WorkerMemorySaveTarget;
  scope?: WorkerMemorySaveScope;
  changes: WorkerMemorySaveChange[];
};

const WORKER_MEMORY_COMMAND_RE =
  /\/capabilities\/worker-[\w-]+\.json['"]?\s+['"]?(memory(?:_add)?)['"]?(?=\s|$)/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapMemoryTarget(value: unknown): WorkerMemorySaveTarget | undefined {
  if (value === "memory") return "notes";
  if (value === "user") return "user";
  return undefined;
}

function mapMemoryKindTarget(value: unknown): WorkerMemorySaveTarget | undefined {
  if (value === "notes" || value === "user") return value;
  return undefined;
}

function mapMemoryScope(value: unknown): WorkerMemorySaveScope | undefined {
  if (value === "worker" || value === "project") return value;
  return undefined;
}

function parseOperationIndex(key: string): number | null {
  if (!/^[1-9]\d*$/.test(key)) return null;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 1 ? index : null;
}

function readIndexedStrings(value: unknown): Map<number, string> {
  const entries = new Map<number, string>();
  if (!isRecord(value)) return entries;
  for (const [key, item] of Object.entries(value)) {
    const index = parseOperationIndex(key);
    if (index !== null && typeof item === "string" && item.length > 0) {
      entries.set(index, item);
    }
  }
  return entries;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isWorkerMemorySaveResult(value: Record<string, unknown>): boolean {
  return (
    value.success === true &&
    value.done === true &&
    (value.target === "memory" || value.target === "user")
  );
}

function extractBalancedJsonObject(
  text: string,
  start: number,
): { json: string; end: number } | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { json: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

function extractMemorySaveResult(output: string): Record<string, unknown> | null {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    const parsed = tryParseJsonObject(trimmed);
    if (parsed && isWorkerMemorySaveResult(parsed)) return parsed;
  }
  for (let i = output.indexOf("{"); i !== -1; i = output.indexOf("{", i + 1)) {
    let next = i + 1;
    while (next < output.length && /\s/.test(output[next]!)) next += 1;
    if (output[next] !== '"') continue;
    const candidate = extractBalancedJsonObject(output, i);
    if (!candidate) continue;
    const parsed = tryParseJsonObject(candidate.json);
    if (parsed && isWorkerMemorySaveResult(parsed)) return parsed;
  }
  return null;
}

function readShellWord(
  input: string,
  startIndex: number,
): { value: string; nextIndex: number } | null {
  let i = startIndex;
  while (i < input.length && /[ \t\r\n]/.test(input[i]!)) i += 1;
  if (i >= input.length || /[;|&<>()]/.test(input[i]!)) return null;

  let value = "";
  let quote: "none" | "single" | "double" = "none";
  let sawContent = false;

  while (i < input.length) {
    const ch = input[i]!;
    if (quote === "single") {
      if (ch === "'") {
        quote = "none";
        i += 1;
        continue;
      }
      value += ch;
      i += 1;
      continue;
    }
    if (quote === "double") {
      if (ch === '"') {
        quote = "none";
        i += 1;
        continue;
      }
      if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === "\n") {
          i += 2;
          continue;
        }
        if (next === "\r" && input[i + 2] === "\n") {
          i += 3;
          continue;
        }
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          value += next;
          i += 2;
          continue;
        }
      }
      value += ch;
      i += 1;
      continue;
    }
    if (/[ \t\r\n;|&<>()]/.test(ch)) break;
    if (ch === "$" && input[i + 1] === "'") {
      sawContent = true;
      i += 2;
      while (i < input.length && input[i] !== "'") {
        if (input[i] === "\\" && i + 1 < input.length) {
          const esc = input[i + 1]!;
          if (esc === "'" || esc === "\\" || esc === '"') value += esc;
          else if (esc === "n") value += "\n";
          else if (esc === "r") value += "\r";
          else if (esc === "t") value += "\t";
          else value += `\\${esc}`;
          i += 2;
        } else {
          value += input[i]!;
          i += 1;
        }
      }
      if (input[i] !== "'") return null;
      i += 1;
      continue;
    }
    if (ch === "'") {
      quote = "single";
      sawContent = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      sawContent = true;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1]!;
      sawContent = true;
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r" && input[i + 2] === "\n") {
        i += 3;
        continue;
      }
      value += next;
      i += 2;
      continue;
    }
    sawContent = true;
    value += ch;
    i += 1;
  }

  if (!sawContent || quote !== "none") return null;
  return { value, nextIndex: i };
}

function unwrapShellCommand(command: string): string {
  const first = readShellWord(command, 0);
  if (!first) return command;
  const shellName = first.value.split("/").at(-1) ?? "";
  if (!/^(?:ba|z)?sh$/.test(shellName)) return command;
  const second = readShellWord(command, first.nextIndex);
  if (!second || (second.value !== "-c" && second.value !== "-lc" && second.value !== "-cl")) {
    return command;
  }
  const third = readShellWord(command, second.nextIndex);
  if (!third) return command;
  return command.slice(third.nextIndex).trim() ? command : third.value;
}

function extractWorkerMemoryCommandInput(
  command: string,
): { commandName: "memory" | "memory_add"; payload: Record<string, unknown> } | null {
  const effective = unwrapShellCommand(command);
  const match = WORKER_MEMORY_COMMAND_RE.exec(effective);
  if (!match) return null;
  const commandName = match[1] as "memory" | "memory_add";
  const arg = readShellWord(effective, match.index + match[0].length);
  if (!arg) return null;
  const payload = tryParseJsonObject(arg.value);
  if (!payload) return null;
  return { commandName, payload };
}

export function isWorkerMemorySave(item: ActivityItem): boolean {
  if (item.status !== "completed") return false;
  let output: string;
  if (item.type === "command") {
    if (
      (item.exitCode !== null && item.exitCode !== 0) ||
      !item.command.includes("/agent.mjs") ||
      !/\/capabilities\/worker-[\w-]+\.json['"]?\s+['"]?memory(?:_add)?(?=\s|['"]|$)/u.test(
        item.command,
      )
    )
      return false;
    output = item.output;
  } else if (item.type === "tool") {
    output = item.detail;
  } else {
    return false;
  }
  return (
    output.includes(WORKER_MEMORY_SAVED_MARKER) &&
    output.split("\n").some((line) => line.trim() === WORKER_MEMORY_SAVED_MARKER)
  );
}

export function parseWorkerMemorySave(item: ActivityItem): WorkerMemorySaveDetails | null {
  if (!isWorkerMemorySave(item)) return null;

  const rawOutput = item.type === "command" ? item.output : item.type === "tool" ? item.detail : "";
  const result = extractMemorySaveResult(rawOutput);

  let target = result ? mapMemoryTarget(result.target) : undefined;
  let scope = result ? mapMemoryScope(result.scope) : undefined;

  const byIndex = new Map<number, WorkerMemorySaveChange>();
  const seenAddedTexts = new Set<string>();
  const hasAddedEntries = isRecord(result?.added_entries);

  if (result) {
    for (const [index, text] of readIndexedStrings(result.added_entries)) {
      byIndex.set(index, { action: "add", text });
      seenAddedTexts.add(text);
    }

    const patchedBefore = readIndexedStrings(result.patched_entries);
    const patchedAfter = readIndexedStrings(result.patched_entries_after);
    const patchedIndices = new Set([...patchedBefore.keys(), ...patchedAfter.keys()]);
    for (const index of patchedIndices) {
      const before = patchedBefore.get(index);
      const after = patchedAfter.get(index);
      if (after !== undefined) {
        byIndex.set(index, {
          action: "patch",
          text: after,
          ...(before !== undefined ? { previousText: before } : {}),
        });
      } else if (before !== undefined) {
        byIndex.set(index, { action: "patch", text: before });
      }
    }

    for (const [index, text] of readIndexedStrings(result.removed_entries)) {
      byIndex.set(index, { action: "remove", text });
    }
  }

  if (item.type === "command" && (!target || !scope || !hasAddedEntries)) {
    const commandInput = extractWorkerMemoryCommandInput(item.command);
    if (commandInput?.commandName === "memory") {
      const { payload } = commandInput;
      if (!target) target = mapMemoryTarget(payload.target);
      if (!scope) scope = mapMemoryScope(payload.scope);
      if (!hasAddedEntries) {
        const operations = Array.isArray(payload.operations) ? payload.operations : [payload];
        operations.forEach((rawOp, zeroBasedIndex) => {
          const opIndex = zeroBasedIndex + 1;
          if (!isRecord(rawOp) || rawOp.action !== "add") return;
          const rawText =
            typeof rawOp.content === "string" && rawOp.content
              ? rawOp.content
              : typeof rawOp.new_text === "string"
                ? rawOp.new_text
                : "";
          const text = rawText.trim();
          if (!text || byIndex.has(opIndex) || seenAddedTexts.has(text)) return;
          byIndex.set(opIndex, { action: "add", text });
          seenAddedTexts.add(text);
        });
      }
    } else if (commandInput?.commandName === "memory_add") {
      const { payload } = commandInput;
      if (!target) target = mapMemoryKindTarget(payload.kind);
      if (!scope) scope = mapMemoryScope(payload.scope);
      if (byIndex.size === 0 && typeof payload.text === "string") {
        const text = payload.text.trim();
        if (text) byIndex.set(1, { action: "add", text });
      }
    }
  }

  const changes = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, change]) => change);

  return {
    ...(target ? { target } : {}),
    ...(scope ? { scope } : {}),
    changes,
  };
}

export type WorkerProfile = {
  id: string;
  /** Canonical project identity. Null is reserved for the Architect and legacy profiles. */
  projectKey: string | null;
  name: string;
  role: string;
  instructions: string;
  /** Set by the operator when authorizing the worker to delegate Kanban tasks. */
  coordinates?: boolean;
  settings: Partial<Record<KanbanProvider, SessionSettings>>;
  revision: number;
};

export type WorkerMemoryEntry = {
  id: string;
  kind: "notes" | "user";
  projectKey: string | null;
  text: string;
};

export type WorkerCatalogue = {
  common: WorkerProfile[];
  projects: { projectId: string; workers: WorkerProfile[] }[];
};

export type WorkerDetails = { profile: WorkerProfile; memory: WorkerMemoryEntry[] };

export type UpdateWorkerRequest = Pick<
  WorkerProfile,
  "revision" | "name" | "role" | "instructions"
> & {
  settings?: SessionSettings | null;
};

export type WorkerProposal = {
  id: string;
  provider: KanbanProvider;
  projectId?: string;
  projectName?: string;
  projectKey: string | null;
  name: string;
  role: string;
  instructions: string;
  settings: SessionSettings;
  coordinates?: boolean;
  target?: {
    id: string;
    revision: number;
    previousInstructions: string;
    /** Apply proposal.settings to settings[proposal.provider] on approval (or clear it when clearSettings is true). */
    updateSettings?: boolean;
    /** Delete settings[proposal.provider] on approval when updateSettings is true. */
    clearSettings?: boolean;
  };
};

/** Identity and ancestry of a session launched through the worker registry. */
export type WorkerSessionSummary = {
  name: string;
  /** Started by another worker, even if its parent thread is unavailable. */
  delegated?: true;
  parentThreadId?: string;
  workerId?: string;
  projectKey?: string | null;
  /** ID used to fetch the worker process. */
  processId?: string;
  /** ID used by direct children as their parentId in the process. */
  sessionId?: string;
};

export type WorkerQueuedFollowUp = {
  id: string;
  senderName: string;
  message: string;
  createdAt: number;
};

export type WorkerProcessSession = {
  id: string;
  parentId: string | null;
  workerId: string;
  workerName: string;
  provider: KanbanProvider;
  threadId: string | null;
  sessionUrl?: string;
  title: string;
  kind: "session" | "question" | "assignment";
  description?: string;
  expectedResult?: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed";
  waitingFor: string[];
  signal?: "actionRequired" | "unseenCompletion";
  queuedFollowUps?: WorkerQueuedFollowUp[];
  result?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
};

export type WorkerProcess = {
  id: string;
  projectKey: string | null;
  projectName: string | null;
  sessions: WorkerProcessSession[];
};
