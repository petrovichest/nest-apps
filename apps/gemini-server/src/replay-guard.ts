import { fileURLToPath } from "node:url";
import type { ActivityItem, TurnPlanStep, TurnView } from "@codexnest/protocol";

export type SyncedReplayItem =
  | { kind: "reasoning"; text: string; fromTranscript?: boolean }
  | { kind: "agentMessage"; text: string; fromTranscript?: boolean }
  | {
      kind: "tool";
      toolCallId?: string;
      name?: string;
      rawInputJson?: string;
      fromTranscript?: boolean;
    };

export type ReplayDecision =
  | { action: "drop_replay" }
  | { action: "buffer_replay" }
  | {
      action: "update_prior_tool";
      turnIndex: number;
      itemIndex: number;
      item: Extract<ActivityItem, { type: "tool" }>;
    }
  | {
      action: "accept";
      flush?: Array<{ type: "reasoning" | "agentMessage"; text: string }>;
    };

type TextKind = "reasoning" | "agentMessage";

type PriorToolEntry = {
  turnIndex: number;
  itemIndex: number;
  toolCallId: string;
  status: ActivityItem["status"];
  title: string;
  detail: string;
};

type HistorySnapshot = {
  hasHistory: boolean;
  priorTools: Map<string, PriorToolEntry>;
  priorPlanStepSignatures: Set<string>;
  longTexts: Record<TextKind, Set<string>>;
  shortCounts: Record<TextKind, Map<string, number>>;
  mergedReasonings: string[];
  reasoningParagraphs: Set<string>;
};

type PendingPrefixBuffer =
  | {
      mode: "synced";
      type: TextKind;
      text: string;
      candidateIndex: number;
    }
  | {
      mode: "history";
      type: TextKind;
      text: string;
    };

type CarryoverBoundary = {
  type: TextKind;
  /** Maps remaining suffix -> corresponding short fullText (or null if long/derived). */
  suffixes: Map<string, string | null>;
};

const PASSIVE_REASONING_MIN_LEN = 20;
const PASSIVE_MESSAGE_MIN_LEN = 80;
const IMAGE_PATH_EXT = /\.(?:avif|gif|jpe?g|png|webp)$/i;
const IMAGE_PATH_IN_TEXT =
  /(?:file:\/\/)?\/[^\s"'`<>()[\]{}]+?\.(?:avif|gif|jpe?g|png|webp)(?=$|[\s"'`<>()[\]{},;:])/gi;
const FILE_READ_WRITE_TOOLS = new Set([
  "read_file",
  "write_file",
  "view_file",
  "view_image",
  "read",
  "write",
]);
const STRUCTURED_IMAGE_PATH_KEYS = new Set([
  "path",
  "paths",
  "file_path",
  "filepath",
  "absolutepath",
  "targetfile",
  "savedpath",
  "saved_path",
  "imagepath",
  "image_path",
  "imagepaths",
  "image_paths",
  "outputpath",
  "output_path",
  "files",
  "images",
]);

function normalizeLocalImagePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("file://")) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }
  if (
    !candidate.startsWith("/") ||
    candidate.includes("\0") ||
    candidate.includes("\n") ||
    candidate.includes("\r") ||
    /(?:^|\/)\.\.(?:\/|$)/.test(candidate) ||
    !IMAGE_PATH_EXT.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

function collectStructuredImagePaths(value: unknown, out: Set<string>, depth = 0): void {
  if (!value || depth > 3) return;
  if (typeof value === "string") {
    const normalized = normalizeLocalImagePath(value);
    if (normalized) out.add(normalized);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const normalized = normalizeLocalImagePath(item);
        if (normalized) out.add(normalized);
      } else if (item && typeof item === "object") {
        collectStructuredImagePaths(item, out, depth + 1);
      }
    }
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase();
      if (STRUCTURED_IMAGE_PATH_KEYS.has(normalizedKey)) {
        collectStructuredImagePaths(entry, out, depth + 1);
      } else if (depth < 2 && entry && typeof entry === "object") {
        collectStructuredImagePaths(entry, out, depth + 1);
      }
    }
  }
}

function collectTextImagePaths(text: string, out: Set<string>): void {
  if (!text) return;
  for (const match of text.matchAll(IMAGE_PATH_IN_TEXT)) {
    const normalized = normalizeLocalImagePath(match[0]);
    if (normalized) out.add(normalized);
  }
}

function collectOutputStringsForImageScan(value: unknown, out: string[], depth = 0): void {
  if (!value || depth > 2) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectOutputStringsForImageScan(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectOutputStringsForImageScan(entry, out, depth + 1);
    }
  }
}

export function extractToolImages(tool: any): string[] {
  if (!tool || tool.status !== "completed") return [];
  const toolName = typeof tool.name === "string" ? tool.name.toLowerCase() : "";
  const toolKind = typeof tool.kind === "string" ? tool.kind.toLowerCase() : "";
  const toolTitle = typeof tool.title === "string" ? tool.title.toLowerCase() : "";
  const subagentType =
    tool.rawInput && typeof tool.rawInput === "object"
      ? String(tool.rawInput.TypeName ?? tool.rawInput.typeName ?? "").toLowerCase()
      : "";

  const isFileReadWriteTool =
    FILE_READ_WRITE_TOOLS.has(toolName) ||
    toolKind === "read" ||
    (!toolName && /^(?:read_file|write_file|view_file|view_image)\b/.test(toolTitle));
  const isImageTool =
    toolName.includes("image") ||
    toolName.includes("screenshot") ||
    (toolName === "invoke_subagent" && subagentType === "image-generator") ||
    (!toolName && (toolTitle.includes("image") || toolTitle.includes("screenshot")));

  if (!isFileReadWriteTool && !isImageTool) return [];

  const paths = new Set<string>();
  const addPath = (raw: unknown) => {
    const normalized = normalizeLocalImagePath(raw);
    if (normalized) paths.add(normalized);
  };

  if (tool.rawInput && typeof tool.rawInput === "object") {
    collectStructuredImagePaths(tool.rawInput, paths);
  }
  if (Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (loc && typeof loc === "object") addPath(loc.path);
    }
  }
  if (Array.isArray(tool.content)) {
    for (const block of tool.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "diff") {
        addPath(block.path);
      } else if (block.type === "content" && block.content && typeof block.content === "object") {
        addPath(block.content.uri);
        addPath(block.content.path);
      }
    }
  }
  if (tool.rawOutput !== undefined) {
    collectStructuredImagePaths(tool.rawOutput, paths);
  }
  if (isImageTool) {
    collectTextImagePaths(extractToolContent(tool), paths);
    if (tool.rawOutput !== undefined) {
      const texts: string[] = [];
      collectOutputStringsForImageScan(tool.rawOutput, texts);
      for (const t of texts) collectTextImagePaths(t, paths);
    }
  }
  return [...paths];
}

export function extractToolContent(tool: any): string {
  return (tool.content ?? [])
    .map((c: any) =>
      c.type === "content"
        ? (c.content?.text ?? "")
        : c.type === "diff"
          ? `${c.path}\n${c.newText ?? ""}`
          : "",
    )
    .join("\n");
}

const TOOL_TITLE_MAX_LEN = 140;
const TOOL_EXPLANATION_MAX_LEN = 100;
const COMMAND_WAIT_SUFFIX_REGEX =
  /\)\s*;\s*then\s+status=0\s*;\s*else\s+status=\$\?\s*;\s*fi\s*;\s*\(\s*umask\s+022\s*;\s*set\s+-C\s*;\s*printf\s+(?:'%s\\n'|"%s\\n")\s+(?:"\$status"|\$status)\s*>\s*(?:'[^']*'|"[^"]*")\s*\)\s*;\s*exit\s+(?:"\$status"|\$status)\s*$/;
const COMMAND_WAIT_MARKER_REGEX = /\)\s*;\s*then\s+status=0\s*;\s*else\s+status=\$\?\s*;\s*fi\b/;

export function parseRawInputObject(rawInput: unknown): Record<string, unknown> | null {
  if (!rawInput) return null;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  return null;
}

export function isUpdateStepsTool(toolOrName: unknown, title?: unknown): boolean {
  if (typeof toolOrName === "string") {
    const normalized = toolOrName.trim().toLowerCase();
    if (normalized === "update_steps") return true;
    if (!normalized && typeof title === "string") {
      const normalizedTitle = title.trim().toLowerCase();
      return normalizedTitle === "update_steps" || normalizedTitle === "run update_steps";
    }
    return false;
  }
  if (toolOrName && typeof toolOrName === "object") {
    const record = toolOrName as Record<string, unknown>;
    return isUpdateStepsTool(
      typeof record.name === "string" ? record.name : "",
      typeof record.title === "string" ? record.title : title,
    );
  }
  return false;
}

export function normalizePlanStepStatus(status: unknown): TurnPlanStep["status"] {
  const normalized = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (normalized === "done" || normalized === "completed") return "completed";
  if (normalized === "in_progress" || normalized === "inprogress") return "inProgress";
  return "pending";
}

export function parseUpdateSteps(input: unknown): TurnPlanStep[] | null {
  if (input === null || input === undefined) return null;
  let source: unknown = input;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return null;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  let rawSteps: unknown;
  if (Array.isArray(source)) {
    rawSteps = source;
  } else if (source && typeof source === "object") {
    const record = source as Record<string, unknown>;
    rawSteps = record.steps ?? record.entries;
    if (typeof rawSteps === "string") {
      const trimmed = rawSteps.trim();
      if (!trimmed) return null;
      try {
        rawSteps = JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
  }
  if (!Array.isArray(rawSteps)) return null;
  const steps: TurnPlanStep[] = [];
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const rawText =
      typeof record.title === "string"
        ? record.title
        : typeof record.step === "string"
          ? record.step
          : typeof record.content === "string"
            ? record.content
            : "";
    const step = rawText.trim();
    if (!step) continue;
    steps.push({
      step,
      status: normalizePlanStepStatus(record.status),
    });
  }
  if (rawSteps.length > 0 && steps.length === 0) return null;
  return steps;
}

export function planStepsSignature(steps: TurnPlanStep[]): string {
  return JSON.stringify(steps.map((step) => [step.step, step.status]));
}

export function unwrapCommandWait(text: string): string {
  const trimmed = text.trim();
  const runPrefixMatch = /^Run\s+/i.exec(trimmed);
  const body = runPrefixMatch ? trimmed.slice(runPrefixMatch[0].length).trimStart() : trimmed;
  const prefixMatch = /^if\s*\(\s*/.exec(body);
  if (!prefixMatch) return text;
  const suffixMatch = COMMAND_WAIT_SUFFIX_REGEX.exec(body) ?? COMMAND_WAIT_MARKER_REGEX.exec(body);
  if (suffixMatch && suffixMatch.index > prefixMatch[0].length) {
    const inner = body.slice(prefixMatch[0].length, suffixMatch.index).trim();
    if (inner) return inner;
  }
  return text;
}

function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!lines.length) return "";
  const meaningful = lines.find(
    (line) => !line.startsWith("#") && !/^set\s+-[a-zA-Z]+(?:\s+(?:-[a-zA-Z]+|\w+))*$/.test(line),
  );
  return meaningful ?? lines[0]!;
}

function truncateSingleLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function extractToolCommand(rawInput: Record<string, unknown> | null): string {
  if (!rawInput) return "";
  for (const key of ["CommandLine", "commandLine", "command", "cmd"]) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function extractFileBasename(tool: any, rawInput: Record<string, unknown> | null): string {
  const candidates: unknown[] = [];
  if (rawInput) {
    for (const key of [
      "Path",
      "path",
      "file_path",
      "filePath",
      "AbsolutePath",
      "TargetFile",
      "targetFile",
    ]) {
      candidates.push(rawInput[key]);
    }
  }
  if (Array.isArray(tool?.locations)) {
    for (const loc of tool.locations) {
      if (loc && typeof loc === "object") candidates.push(loc.path);
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim().replace(/[/\\]+$/, "");
    if (!trimmed) continue;
    const base = trimmed.split(/[/\\]/).pop()?.trim() ?? "";
    if (base) return base;
  }
  return "";
}

export function formatToolProgressExplanation(tool: any): string | null {
  if (!tool || typeof tool !== "object") return null;
  if (isUpdateStepsTool(tool)) return null;

  const rawInput = parseRawInputObject(tool.rawInput);
  const name = typeof tool.name === "string" ? tool.name.trim().toLowerCase() : "";
  const rawTitle = typeof tool.title === "string" ? tool.title.trim() : "";

  const toolSummary = typeof rawInput?.toolSummary === "string" ? rawInput.toolSummary.trim() : "";
  if (toolSummary) {
    return truncateSingleLine(
      firstMeaningfulLine(toolSummary) || toolSummary,
      TOOL_EXPLANATION_MAX_LEN,
    );
  }

  if (name === "run_command" || tool.kind === "execute") {
    const command = extractToolCommand(rawInput) || rawTitle;
    if (command) {
      const unwrapped = unwrapCommandWait(command);
      const line = firstMeaningfulLine(unwrapped) || unwrapped;
      const truncated = truncateSingleLine(line, TOOL_EXPLANATION_MAX_LEN);
      if (truncated) return truncated;
    }
  }

  const normalizedActionTool =
    name ||
    (rawTitle &&
      /^(read_file|view_file|edit_file|write_file|search_web|invoke_subagent)\b/i
        .exec(rawTitle)?.[1]
        ?.toLowerCase()) ||
    "";

  if (normalizedActionTool === "read_file" || normalizedActionTool === "view_file") {
    const base = extractFileBasename(tool, rawInput);
    return truncateSingleLine(base ? `Чтение ${base}` : "Чтение файла", TOOL_EXPLANATION_MAX_LEN);
  }
  if (normalizedActionTool === "edit_file") {
    const base = extractFileBasename(tool, rawInput);
    return truncateSingleLine(
      base ? `Редактирование ${base}` : "Редактирование файла",
      TOOL_EXPLANATION_MAX_LEN,
    );
  }
  if (normalizedActionTool === "write_file") {
    const base = extractFileBasename(tool, rawInput);
    return truncateSingleLine(base ? `Запись ${base}` : "Запись файла", TOOL_EXPLANATION_MAX_LEN);
  }
  if (normalizedActionTool === "search_web") {
    const query =
      (typeof rawInput?.query === "string" && rawInput.query.trim()) ||
      (typeof rawInput?.Query === "string" && rawInput.Query.trim()) ||
      (typeof rawInput?.q === "string" && rawInput.q.trim()) ||
      "";
    return query ? truncateSingleLine(`Поиск: ${query}`, TOOL_EXPLANATION_MAX_LEN) : "Поиск в сети";
  }
  if (normalizedActionTool === "invoke_subagent") {
    const role =
      (typeof rawInput?.Role === "string" && rawInput.Role.trim()) ||
      (typeof rawInput?.role === "string" && rawInput.role.trim()) ||
      "";
    const typeName =
      (typeof rawInput?.TypeName === "string" && rawInput.TypeName.trim()) ||
      (typeof rawInput?.typeName === "string" && rawInput.typeName.trim()) ||
      "";
    const label = role || typeName;
    return label ? truncateSingleLine(label, TOOL_EXPLANATION_MAX_LEN) : "Запуск субагента";
  }

  if (rawTitle) {
    const unwrapped = unwrapCommandWait(rawTitle);
    const line = firstMeaningfulLine(unwrapped) || rawTitle;
    const truncated = truncateSingleLine(line, TOOL_EXPLANATION_MAX_LEN);
    if (truncated) return truncated;
  }

  if (name) return truncateSingleLine(name, TOOL_EXPLANATION_MAX_LEN);
  if (typeof tool.kind === "string" && tool.kind.trim()) {
    return truncateSingleLine(tool.kind.trim(), TOOL_EXPLANATION_MAX_LEN);
  }
  return null;
}

export function formatToolDetail(tool: any): string {
  const content = extractToolContent(tool);
  if (content) return content;
  if (!tool?.rawInput) return "";
  return typeof tool.rawInput === "string" ? tool.rawInput : JSON.stringify(tool.rawInput, null, 2);
}

function formatReadableToolTitleAndDetail(tool: any): { title: string; detail: string } {
  const rawInputObj = parseRawInputObject(tool?.rawInput);
  const toolSummary =
    typeof rawInputObj?.toolSummary === "string" ? rawInputObj.toolSummary.trim() : "";
  const rawTitle = typeof tool?.title === "string" ? tool.title.trim() : "";
  const baseDetail = formatToolDetail(tool);

  if (toolSummary) {
    const title = truncateSingleLine(
      firstMeaningfulLine(toolSummary) || toolSummary,
      TOOL_TITLE_MAX_LEN,
    );
    const command = extractToolCommand(rawInputObj);
    let detail = baseDetail;
    if (command && !detail.includes(command)) {
      detail = detail ? `$ ${command}\n\n${detail}` : `$ ${command}`;
    } else if (
      !command &&
      rawTitle &&
      rawTitle !== title &&
      (/\r?\n/.test(rawTitle) || rawTitle.length > TOOL_TITLE_MAX_LEN) &&
      !detail.includes(rawTitle)
    ) {
      detail = detail ? `${rawTitle}\n\n${detail}` : rawTitle;
    }
    return { title, detail };
  }

  if (rawTitle) {
    const unwrapped = unwrapCommandWait(rawTitle);
    const isMultiline = /\r?\n/.test(rawTitle);
    const isTooLong = rawTitle.length > TOOL_TITLE_MAX_LEN;
    const wasUnwrapped = unwrapped !== rawTitle;
    if (isMultiline || isTooLong || wasUnwrapped) {
      const compactSource = firstMeaningfulLine(unwrapped) || rawTitle;
      const title = truncateSingleLine(compactSource, TOOL_TITLE_MAX_LEN);
      let detail = baseDetail;
      if (!detail.includes(rawTitle)) {
        detail = detail ? `${rawTitle}\n\n${detail}` : rawTitle;
      }
      return { title, detail };
    }
    return { title: rawTitle, detail: baseDetail };
  }

  const fallbackTitle =
    (typeof tool?.name === "string" && tool.name.trim()) ||
    (typeof tool?.kind === "string" && tool.kind.trim()) ||
    "Инструмент";
  return { title: fallbackTitle, detail: baseDetail };
}

export function toToolActivityItem(tool: any): Extract<ActivityItem, { type: "tool" }> {
  const images = extractToolImages(tool);
  const { title, detail } = formatReadableToolTitleAndDetail(tool);
  return {
    type: "tool",
    id: tool.toolCallId,
    status:
      tool.status === "completed"
        ? "completed"
        : tool.status === "failed"
          ? "failed"
          : "inProgress",
    title,
    detail,
    ...(images.length ? { images } : {}),
  };
}

function stableJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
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

function stripTrailingNewlines(text: string): string {
  return text.replace(/(?:\r?\n)+$/, "");
}

function stripEdgeNewlines(text: string): string {
  return text.replace(/^(?:\r?\n)+/, "").replace(/(?:\r?\n)+$/, "");
}

function emptyHistorySnapshot(): HistorySnapshot {
  return {
    hasHistory: false,
    priorTools: new Map(),
    priorPlanStepSignatures: new Set(),
    longTexts: { reasoning: new Set(), agentMessage: new Set() },
    shortCounts: { reasoning: new Map(), agentMessage: new Map() },
    mergedReasonings: [],
    reasoningParagraphs: new Set(),
  };
}

function indexReasoningLongAndParagraphs(snapshot: HistorySnapshot, text: string) {
  const trimmed = stripTrailingNewlines(text);
  const edgeTrimmed = stripEdgeNewlines(text);
  if (text.length >= PASSIVE_REASONING_MIN_LEN) {
    snapshot.longTexts.reasoning.add(text);
    if (trimmed.length >= PASSIVE_REASONING_MIN_LEN) {
      snapshot.longTexts.reasoning.add(trimmed);
      snapshot.longTexts.reasoning.add(`${trimmed}\n\n`);
    }
    if (edgeTrimmed.length >= PASSIVE_REASONING_MIN_LEN) {
      snapshot.longTexts.reasoning.add(edgeTrimmed);
      snapshot.longTexts.reasoning.add(`${edgeTrimmed}\n\n`);
    }
  }
  if (edgeTrimmed && !/(?:\r?\n){2,}/.test(edgeTrimmed)) {
    snapshot.reasoningParagraphs.add(edgeTrimmed);
  }
  if (/(?:\r?\n){2,}/.test(text)) {
    snapshot.mergedReasonings.push(text);
    for (const rawSeg of text.split(/(?:\r?\n){2,}/)) {
      if (!rawSeg) continue;
      const seg = stripEdgeNewlines(rawSeg);
      if (seg) {
        snapshot.reasoningParagraphs.add(seg);
      }
      if (rawSeg.length >= PASSIVE_REASONING_MIN_LEN) {
        snapshot.longTexts.reasoning.add(rawSeg);
      }
      if (seg.length >= PASSIVE_REASONING_MIN_LEN) {
        snapshot.longTexts.reasoning.add(seg);
        snapshot.longTexts.reasoning.add(`${seg}\n\n`);
      }
    }
  }
}

function indexReasoningItem(snapshot: HistorySnapshot, text: string) {
  indexReasoningLongAndParagraphs(snapshot, text);
  if (text.length < PASSIVE_REASONING_MIN_LEN) {
    snapshot.shortCounts.reasoning.set(text, (snapshot.shortCounts.reasoning.get(text) ?? 0) + 1);
  }
}

function indexAgentMessageItem(snapshot: HistorySnapshot, text: string) {
  if (text.length >= PASSIVE_MESSAGE_MIN_LEN) {
    snapshot.longTexts.agentMessage.add(text);
  } else {
    snapshot.shortCounts.agentMessage.set(
      text,
      (snapshot.shortCounts.agentMessage.get(text) ?? 0) + 1,
    );
  }
}

function indexSteerConcatenations(snapshot: HistorySnapshot, kind: TextKind, runTexts: string[]) {
  const maxWindow = Math.min(runTexts.length, 8);
  const seen = new Set<string>();
  const addConcat = (combined: string) => {
    if (!combined || seen.has(combined)) return;
    seen.add(combined);
    if (kind === "reasoning") {
      indexReasoningLongAndParagraphs(snapshot, combined);
      if (combined.length < PASSIVE_REASONING_MIN_LEN) {
        snapshot.shortCounts.reasoning.set(
          combined,
          (snapshot.shortCounts.reasoning.get(combined) ?? 0) + 1,
        );
      }
    } else {
      if (combined.length >= PASSIVE_MESSAGE_MIN_LEN) {
        snapshot.longTexts.agentMessage.add(combined);
      } else {
        snapshot.shortCounts.agentMessage.set(
          combined,
          (snapshot.shortCounts.agentMessage.get(combined) ?? 0) + 1,
        );
      }
    }
  };
  for (let start = 0; start < runTexts.length; start++) {
    let acc = runTexts[start]!;
    const endLimit = Math.min(runTexts.length, start + maxWindow);
    for (let end = start + 1; end < endLimit; end++) {
      acc += runTexts[end]!;
      addConcat(acc);
    }
  }
  if (runTexts.length > maxWindow) {
    addConcat(runTexts.join(""));
  }
}

function buildHistorySnapshot(turns: TurnView[]): HistorySnapshot {
  const snapshot = emptyHistorySnapshot();
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
    const turn = turns[turnIndex]!;
    if (turn.progress?.steps?.length) {
      snapshot.priorPlanStepSignatures.add(planStepsSignature(turn.progress.steps));
    }
    const items = turn.items;
    let runKind: TextKind | null = null;
    let runTexts: string[] = [];
    const flushRun = () => {
      if (runKind && runTexts.length >= 2) {
        indexSteerConcatenations(snapshot, runKind, runTexts);
      }
      runKind = null;
      runTexts = [];
    };
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const item = items[itemIndex]!;
      if (item.type === "userMessage") {
        // Steer inserts a userMessage mid-stream; keep concatenating surrounding chunks of the same kind.
        continue;
      }
      if (item.type === "tool") {
        flushRun();
        snapshot.hasHistory = true;
        // Keep the latest occurrence for update_prior_tool targeting.
        snapshot.priorTools.set(item.id, {
          turnIndex,
          itemIndex,
          toolCallId: item.id,
          status: item.status,
          title: item.title,
          detail: item.detail,
        });
      } else if (item.type === "planChecklist") {
        flushRun();
        snapshot.hasHistory = true;
        if (item.steps.length > 0) {
          snapshot.priorPlanStepSignatures.add(planStepsSignature(item.steps));
        }
      } else if (item.type === "reasoning" && item.text) {
        if (runKind !== "reasoning") {
          flushRun();
          runKind = "reasoning";
        }
        runTexts.push(item.text);
        snapshot.hasHistory = true;
        indexReasoningItem(snapshot, item.text);
      } else if (item.type === "agentMessage" && item.text) {
        if (runKind !== "agentMessage") {
          flushRun();
          runKind = "agentMessage";
        }
        runTexts.push(item.text);
        snapshot.hasHistory = true;
        indexAgentMessageItem(snapshot, item.text);
      } else {
        flushRun();
      }
    }
    flushRun();
  }
  return snapshot;
}

/**
 * Guards a Gemini thread against historical session/update replay leaking from
 * agy 1.5.9's session/load (100ms/2s cutoff, un-fenced replay goroutine, missing
 * SkipHistory, out-of-order steps, and previously damaged/merged history) and
 * deduplicates warm-client flushes of post-end_turn messages already synced from
 * the native transcript.
 */
export class SessionReplayGuard {
  private snapshot: HistorySnapshot = emptyHistorySnapshot();

  // State gathered during session/load or session/resume before the next turn.
  private pendingLoadMethod: "session/load" | "session/resume" | null = null;
  private sawTruncation = false;
  private observedShortCounts: Record<TextKind, Map<string, number>> = {
    reasoning: new Map(),
    agentMessage: new Map(),
  };
  private replayPartial: { type: TextKind; text: string } | null = null;

  // Post-end_turn items already synced into thread.detail.turns while idle.
  private syncedItems: SyncedReplayItem[] = [];

  // Active-turn state.
  private active = false;
  private syncedOnly = false;
  private replayConfirmed = false;
  private syncedCandidates: SyncedReplayItem[] = [];
  private syncedCursor = 0;
  private shortBudgets: Record<TextKind, Map<string, number>> = {
    reasoning: new Map(),
    agentMessage: new Map(),
  };
  private carryover: CarryoverBoundary | null = null;
  private pendingBuffer: PendingPrefixBuffer | null = null;
  private accumulatedReplayTools = new Map<string, any>();
  private droppedSyncedToolIds = new Set<string>();
  private observedLoadToolIds = new Set<string>();
  private acceptedTurnToolIds = new Set<string>();
  private priorHiddenToolIds = new Set<string>();
  private currentTurnHiddenToolIds = new Set<string>();

  private promoteCurrentHiddenTools() {
    for (const toolCallId of this.currentTurnHiddenToolIds) {
      this.priorHiddenToolIds.add(toolCallId);
    }
    this.currentTurnHiddenToolIds.clear();
  }

  recordHiddenToolCall(toolCallId: string) {
    if (toolCallId) {
      this.currentTurnHiddenToolIds.add(toolCallId);
    }
  }

  beginLoad(priorTurns: TurnView[], method: "session/load" | "session/resume") {
    this.promoteCurrentHiddenTools();
    this.snapshot = buildHistorySnapshot(priorTurns);
    this.pendingLoadMethod = method;
    this.sawTruncation = false;
    this.observedShortCounts = { reasoning: new Map(), agentMessage: new Map() };
    this.replayPartial = null;
    this.syncedItems = [];
    this.disarm();
    this.accumulatedReplayTools.clear();
    this.droppedSyncedToolIds.clear();
  }

  markTruncatedReplay() {
    if (this.pendingLoadMethod === "session/load") {
      this.sawTruncation = true;
    }
  }

  /** Track replay progress while session/load is in flight (this.replaying). */
  observeReplay(update: any) {
    if (this.pendingLoadMethod !== "session/load") return;
    const kind = update?.sessionUpdate;
    if (
      kind !== "tool_call" &&
      kind !== "tool_call_update" &&
      kind !== "agent_thought_chunk" &&
      kind !== "agent_message_chunk"
    ) {
      return;
    }
    this.observeLoadUpdate(update);
  }

  recordSyncedPostTurnItems(items: SyncedReplayItem[]) {
    for (const item of items) this.syncedItems.push(item);
  }

  recordSyncedPostTurnText(
    kind: "reasoning" | "agentMessage",
    text: string,
    mergeWithLast = false,
  ) {
    if (!text) return;
    const last = this.syncedItems.at(-1);
    if (mergeWithLast && last && last.kind === kind && !last.fromTranscript) {
      last.text += text;
      return;
    }
    this.syncedItems.push({ kind, text });
  }

  clearSyncedPostTurnItems() {
    this.syncedItems = [];
    this.droppedSyncedToolIds.clear();
  }

  /** Arm the guard for a brand-new turn (not steer). */
  beginTurn(priorTurns: TurnView[]) {
    this.promoteCurrentHiddenTools();
    const loadMethod = this.pendingLoadMethod;
    const sawTruncation = this.sawTruncation;
    const observedShortCounts = this.observedShortCounts;
    const replayPartial = this.replayPartial;
    const observedLoadToolIds = new Set(this.observedLoadToolIds);

    this.snapshot = buildHistorySnapshot(priorTurns);
    this.accumulatedReplayTools.clear();
    this.droppedSyncedToolIds.clear();
    this.disarm();

    this.pendingLoadMethod = null;
    this.sawTruncation = false;
    this.observedShortCounts = { reasoning: new Map(), agentMessage: new Map() };
    this.replayPartial = null;

    if (
      loadMethod === "session/load" &&
      (this.snapshot.hasHistory || observedLoadToolIds.size > 0)
    ) {
      this.syncedItems = [];
      const shortBudgets: Record<TextKind, Map<string, number>> = {
        reasoning: new Map(),
        agentMessage: new Map(),
      };
      for (const type of ["reasoning", "agentMessage"] as const) {
        for (const [text, total] of this.snapshot.shortCounts[type]) {
          const observed = observedShortCounts[type].get(text) ?? 0;
          const remaining = total - observed;
          if (remaining > 0) {
            shortBudgets[type].set(text, remaining);
          }
        }
      }
      const carryover = replayPartial ? this.buildCarryover(replayPartial, shortBudgets) : null;
      this.active = true;
      this.syncedOnly = false;
      this.shortBudgets = shortBudgets;
      this.carryover = carryover;
      this.observedLoadToolIds = observedLoadToolIds;
      this.replayConfirmed = sawTruncation || Boolean(carryover);
      return;
    }

    if (this.syncedItems.length > 0) {
      this.active = true;
      this.syncedOnly = true;
      this.replayConfirmed = true;
      this.syncedCandidates = this.syncedItems;
      this.syncedItems = [];
      this.syncedCursor = 0;
    }
  }

  handleUpdate(update: any, inActiveTurn: boolean): ReplayDecision {
    const kind = update?.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      return this.handleToolUpdate(update, inActiveTurn);
    }
    if (kind === "plan" && !inActiveTurn && this.pendingLoadMethod === "session/load") {
      return { action: "drop_replay" };
    }
    if (
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
      update.content?.type === "text" &&
      typeof update.content.text === "string"
    ) {
      const type: TextKind = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      return this.handleTextUpdate(type, update.content.text, inActiveTurn);
    }
    return { action: "accept" };
  }

  /** Flush any buffered tentative prefix and disarm at turn completion or on a new tool call. */
  flushPending(): Array<{ type: "reasoning" | "agentMessage"; text: string }> {
    const flushed = this.takePendingBuffer();
    this.disarm();
    return flushed;
  }

  private takePendingBuffer(): Array<{ type: "reasoning" | "agentMessage"; text: string }> {
    if (!this.pendingBuffer) return [];
    const flushed = [{ type: this.pendingBuffer.type, text: this.pendingBuffer.text }];
    this.pendingBuffer = null;
    return flushed;
  }

  private disarm() {
    this.active = false;
    this.syncedOnly = false;
    this.replayConfirmed = false;
    this.syncedCandidates = [];
    this.syncedCursor = 0;
    this.shortBudgets = { reasoning: new Map(), agentMessage: new Map() };
    this.carryover = null;
    this.pendingBuffer = null;
    this.observedLoadToolIds.clear();
    this.acceptedTurnToolIds.clear();
  }

  private isReasoningSegmentSpan(text: string): boolean {
    if (!this.snapshot.mergedReasonings.length || !text.includes("\n\n")) return false;
    const trimmed = stripTrailingNewlines(text);
    if (trimmed.length < PASSIVE_REASONING_MIN_LEN) return false;
    for (const merged of this.snapshot.mergedReasonings) {
      let pos = merged.indexOf(trimmed);
      while (pos !== -1) {
        const atStart =
          pos === 0 || (pos >= 2 && merged[pos - 1] === "\n" && merged[pos - 2] === "\n");
        const end = pos + trimmed.length;
        const atEnd =
          end === merged.length ||
          merged.startsWith("\n\n", end) ||
          /^(?:\r?\n)+$/.test(merged.slice(end));
        if (atStart && atEnd) return true;
        pos = merged.indexOf(trimmed, pos + 1);
      }
    }
    return false;
  }

  private hasReasoningSegmentSpanPrefix(prefix: string): boolean {
    if (!this.snapshot.mergedReasonings.length || !prefix.includes("\n\n")) return false;
    for (const merged of this.snapshot.mergedReasonings) {
      let pos = merged.indexOf(prefix);
      while (pos !== -1) {
        const atStart =
          pos === 0 || (pos >= 2 && merged[pos - 1] === "\n" && merged[pos - 2] === "\n");
        if (
          atStart &&
          merged.length - pos >= PASSIVE_REASONING_MIN_LEN &&
          merged.length - pos > prefix.length
        ) {
          return true;
        }
        pos = merged.indexOf(prefix, pos + 1);
      }
    }
    return false;
  }

  private isHistoricalReasoningParagraphPrefix(tail: string, longOnly: boolean): boolean {
    if (!tail) return false;
    const source = longOnly ? this.snapshot.longTexts.reasoning : this.snapshot.reasoningParagraphs;
    for (const para of source) {
      if (para.length > tail.length && para.startsWith(tail)) {
        return true;
      }
    }
    return false;
  }

  private matchesMultiParagraphReasoning(text: string): boolean {
    if (!this.snapshot.reasoningParagraphs.size || !/(?:\r?\n){2,}/.test(text)) return false;
    const trimmed = stripEdgeNewlines(text);
    if (trimmed.length < PASSIVE_REASONING_MIN_LEN) return false;
    const rawSegments = trimmed.split(/(?:\r?\n){2,}/);
    if (rawSegments.length < 2) return false;
    let hasLongParagraph = false;
    for (const rawSeg of rawSegments) {
      const para = stripEdgeNewlines(rawSeg);
      if (!para) continue;
      if (!this.snapshot.reasoningParagraphs.has(para)) return false;
      if (para.length >= PASSIVE_REASONING_MIN_LEN) {
        hasLongParagraph = true;
      }
    }
    return hasLongParagraph;
  }

  private splitLastParagraphBoundary(text: string): { head: string; tail: string } | null {
    const sepRegex = /(?:\r?\n){2,}/g;
    let lastSepStart = -1;
    let lastSepEnd = -1;
    for (const match of text.matchAll(sepRegex)) {
      lastSepStart = match.index!;
      lastSepEnd = lastSepStart + match[0].length;
    }
    if (lastSepStart < 0) return null;
    return { head: text.slice(0, lastSepStart), tail: text.slice(lastSepEnd) };
  }

  private hasMultiParagraphReasoningPrefix(prefix: string): boolean {
    if (!this.snapshot.reasoningParagraphs.size) return false;
    if (!prefix.includes("\n\n") && !prefix.includes("\r\n\r\n")) return false;
    const split = this.splitLastParagraphBoundary(prefix);
    if (!split) return false;
    const { head, tail } = split;
    const headParas = head
      .split(/(?:\r?\n){2,}/)
      .map((seg) => stripEdgeNewlines(seg))
      .filter((seg) => seg.length > 0);
    if (!headParas.length) {
      if (!tail) return false;
      return this.isHistoricalReasoningParagraphPrefix(tail, true);
    }
    let hasLongHead = false;
    for (const para of headParas) {
      if (!this.snapshot.reasoningParagraphs.has(para)) return false;
      if (para.length >= PASSIVE_REASONING_MIN_LEN) hasLongHead = true;
    }
    if (!tail) {
      return hasLongHead || this.snapshot.longTexts.reasoning.size > 0;
    }
    const normalizedTail = stripTrailingNewlines(tail);
    if (normalizedTail && this.snapshot.reasoningParagraphs.has(normalizedTail)) {
      return true;
    }
    return this.isHistoricalReasoningParagraphPrefix(tail, false);
  }

  private matchesLongHistory(type: TextKind, text: string): boolean {
    const minLen = type === "reasoning" ? PASSIVE_REASONING_MIN_LEN : PASSIVE_MESSAGE_MIN_LEN;
    if (text.length < minLen) return false;
    if (this.snapshot.longTexts[type].has(text)) return true;
    if (type === "reasoning") {
      const trimmed = stripEdgeNewlines(text);
      if (
        trimmed.length >= PASSIVE_REASONING_MIN_LEN &&
        this.snapshot.longTexts.reasoning.has(trimmed)
      ) {
        return true;
      }
      if (this.isReasoningSegmentSpan(text)) return true;
      if (this.matchesMultiParagraphReasoning(text)) return true;
    }
    return false;
  }

  private hasLongHistoryPrefix(type: TextKind, prefix: string): boolean {
    for (const fullText of this.snapshot.longTexts[type]) {
      if (fullText.length > prefix.length && fullText.startsWith(prefix)) {
        return true;
      }
    }
    if (type === "reasoning") {
      if (/^(?:\r?\n)+/.test(prefix)) {
        const strippedLeading = prefix.replace(/^(?:\r?\n)+/, "");
        if (
          strippedLeading.length > 0 &&
          this.isHistoricalReasoningParagraphPrefix(strippedLeading, true)
        ) {
          return true;
        }
      }
      if (this.hasReasoningSegmentSpanPrefix(prefix)) {
        return true;
      }
      if (this.hasMultiParagraphReasoningPrefix(prefix)) {
        return true;
      }
    }
    return false;
  }

  private matchAndRecordLoadExact(type: TextKind, text: string): boolean {
    if (this.matchesLongHistory(type, text)) return true;
    const totalShort = this.snapshot.shortCounts[type].get(text) ?? 0;
    if (totalShort > 0) {
      const observed = this.observedShortCounts[type].get(text) ?? 0;
      if (observed >= totalShort) return false;
      this.observedShortCounts[type].set(text, observed + 1);
      return true;
    }
    return false;
  }

  private hasLoadStrictPrefix(type: TextKind, prefix: string): boolean {
    if (this.hasLongHistoryPrefix(type, prefix)) return true;
    for (const [text, total] of this.snapshot.shortCounts[type]) {
      if ((this.observedShortCounts[type].get(text) ?? 0) >= total) continue;
      if (text.length > prefix.length && text.startsWith(prefix)) return true;
    }
    return false;
  }

  private observeLoadUpdate(update: any): boolean {
    const kind = update?.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = update.toolCallId;
      if (typeof id !== "string" || !id) return false;
      this.observedLoadToolIds.add(id);
      this.replayPartial = null;
      return this.snapshot.priorTools.has(id) || this.priorHiddenToolIds.has(id);
    }
    if (
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
      update.content?.type === "text" &&
      typeof update.content.text === "string" &&
      update.content.text.length > 0
    ) {
      const type: TextKind = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      const chunk: string = update.content.text;
      if (this.replayPartial) {
        if (this.replayPartial.type === type) {
          const combined = this.replayPartial.text + chunk;
          if (this.matchAndRecordLoadExact(type, combined)) {
            this.replayPartial = null;
            return true;
          }
          if (this.hasLoadStrictPrefix(type, combined)) {
            this.replayPartial = { type, text: combined };
            return true;
          }
        }
        this.replayPartial = null;
      }
      if (this.matchAndRecordLoadExact(type, chunk)) {
        return true;
      }
      if (this.hasLoadStrictPrefix(type, chunk)) {
        this.replayPartial = { type, text: chunk };
        return true;
      }
    }
    return false;
  }

  private buildCarryover(
    partial: { type: TextKind; text: string },
    shortBudgets: Record<TextKind, Map<string, number>>,
  ): CarryoverBoundary | null {
    const { type, text: prefix } = partial;
    const suffixes = new Map<string, string | null>();
    for (const fullText of this.snapshot.longTexts[type]) {
      if (fullText.length > prefix.length && fullText.startsWith(prefix)) {
        suffixes.set(fullText.slice(prefix.length), null);
      }
    }
    for (const [fullText, remaining] of shortBudgets[type]) {
      if (remaining > 0 && fullText.length > prefix.length && fullText.startsWith(prefix)) {
        const suffix = fullText.slice(prefix.length);
        if (!suffixes.has(suffix)) {
          suffixes.set(suffix, fullText);
        }
      }
    }
    if (type === "reasoning" && this.snapshot.mergedReasonings.length && prefix.includes("\n\n")) {
      for (const merged of this.snapshot.mergedReasonings) {
        let pos = merged.indexOf(prefix);
        while (pos !== -1) {
          const atStart =
            pos === 0 || (pos >= 2 && merged[pos - 1] === "\n" && merged[pos - 2] === "\n");
          if (atStart && merged.length - pos > prefix.length) {
            const rest = merged.slice(pos + prefix.length);
            const trimmedRest = stripTrailingNewlines(rest);
            if (rest) suffixes.set(rest, null);
            if (trimmedRest) suffixes.set(trimmedRest, null);
            let boundary = rest.indexOf("\n\n");
            while (boundary !== -1) {
              const sub = rest.slice(0, boundary);
              if (sub) {
                suffixes.set(sub, null);
                suffixes.set(`${sub}\n\n`, null);
              }
              boundary = rest.indexOf("\n\n", boundary + 2);
            }
          }
          pos = merged.indexOf(prefix, pos + 1);
        }
      }
    }
    if (type === "reasoning" && this.hasMultiParagraphReasoningPrefix(prefix)) {
      const split = this.splitLastParagraphBoundary(prefix);
      if (split?.tail) {
        for (const para of this.snapshot.reasoningParagraphs) {
          if (para.length > split.tail.length && para.startsWith(split.tail)) {
            const suffix = para.slice(split.tail.length);
            if (!suffixes.has(suffix)) suffixes.set(suffix, null);
            const withSep = `${suffix}\n\n`;
            if (!suffixes.has(withSep)) suffixes.set(withSep, null);
          }
        }
      }
    }
    return suffixes.size > 0 ? { type, suffixes } : null;
  }

  private matchExactHistory(type: TextKind, text: string): "carryover" | "long" | "short" | null {
    if (this.carryover && this.carryover.type === type) {
      if (this.carryover.suffixes.has(text)) {
        return "carryover";
      }
      if (type === "reasoning" && /(?:\r?\n){2,}/.test(text)) {
        const sep = /(?:\r?\n){2,}/.exec(text);
        if (sep && sep.index !== undefined) {
          const first = text.slice(0, sep.index);
          const rest = text.slice(sep.index + sep[0].length);
          if (this.carryover.suffixes.has(first)) {
            if (
              !rest ||
              this.matchesLongHistory("reasoning", rest) ||
              rest
                .split(/(?:\r?\n){2,}/)
                .map((seg) => stripEdgeNewlines(seg))
                .filter((seg) => seg.length > 0)
                .every((para) => this.snapshot.reasoningParagraphs.has(para))
            ) {
              return "carryover";
            }
          }
        }
      }
    }
    if (this.matchesLongHistory(type, text)) {
      return "long";
    }
    if (this.replayConfirmed && (this.shortBudgets[type].get(text) ?? 0) > 0) {
      return "short";
    }
    return null;
  }

  private hasHistoryStrictPrefix(type: TextKind, prefix: string): boolean {
    if (this.carryover && this.carryover.type === type) {
      for (const suffix of this.carryover.suffixes.keys()) {
        if (suffix.length > prefix.length && suffix.startsWith(prefix)) {
          return true;
        }
      }
    }
    if (this.hasLongHistoryPrefix(type, prefix)) {
      return true;
    }
    if (this.replayConfirmed) {
      for (const [fullText, remaining] of this.shortBudgets[type]) {
        if (remaining > 0 && fullText.length > prefix.length && fullText.startsWith(prefix)) {
          return true;
        }
      }
    }
    return false;
  }

  private decrementShortBudget(type: TextKind, text: string) {
    const remaining = this.shortBudgets[type].get(text) ?? 0;
    if (remaining <= 1) {
      this.shortBudgets[type].delete(text);
    } else {
      this.shortBudgets[type].set(text, remaining - 1);
    }
  }

  private consumeExactHistoryMatch(
    type: TextKind,
    text: string,
    matchKind: "carryover" | "long" | "short",
  ) {
    if (matchKind === "carryover") {
      let shortFullText = this.carryover?.suffixes.get(text) ?? null;
      if (!shortFullText && type === "reasoning" && this.carryover) {
        const sep = /(?:\r?\n){2,}/.exec(text);
        if (sep && sep.index !== undefined) {
          shortFullText = this.carryover.suffixes.get(text.slice(0, sep.index)) ?? null;
        }
      }
      this.carryover = null;
      if (shortFullText) {
        this.decrementShortBudget(type, shortFullText);
      }
      return;
    }
    this.carryover = null;
    if (matchKind === "short") {
      this.decrementShortBudget(type, text);
    }
  }

  private handleToolUpdate(update: any, inActiveTurn: boolean): ReplayDecision {
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (toolCallId && this.droppedSyncedToolIds.has(toolCallId)) {
      return { action: "drop_replay" };
    }

    // Match against synced post-end_turn tool calls (by toolCallId or name+rawInput).
    if (inActiveTurn && this.active && this.syncedOnly && toolCallId) {
      const incomingRawJson = stableJson(update.rawInput);
      const incomingUpdateStepsSig = isUpdateStepsTool(update)
        ? (() => {
            const parsed = parseUpdateSteps(update.rawInput);
            return parsed ? planStepsSignature(parsed) : null;
          })()
        : null;
      for (let i = this.syncedCursor; i < this.syncedCandidates.length; i++) {
        const candidate = this.syncedCandidates[i]!;
        if (candidate.kind !== "tool") continue;
        const idMatch = candidate.toolCallId && candidate.toolCallId === toolCallId;
        const updateStepsMatch =
          update.sessionUpdate === "tool_call" &&
          incomingUpdateStepsSig !== null &&
          isUpdateStepsTool(candidate.name) &&
          (() => {
            const candidateSteps = parseUpdateSteps(candidate.rawInputJson);
            return candidateSteps
              ? planStepsSignature(candidateSteps) === incomingUpdateStepsSig
              : false;
          })();
        const shapeMatch =
          update.sessionUpdate === "tool_call" &&
          candidate.name &&
          candidate.name === update.name &&
          (!candidate.rawInputJson ||
            !incomingRawJson ||
            candidate.rawInputJson === incomingRawJson);
        if (idMatch || shapeMatch || updateStepsMatch) {
          this.droppedSyncedToolIds.add(toolCallId);
          this.pendingBuffer = null;
          this.syncedCursor = i + 1;
          if (this.syncedCursor >= this.syncedCandidates.length) this.disarm();
          return { action: "drop_replay" };
        }
      }
    }

    // Check whether this toolCallId already belongs to a prior turn.
    const prior = toolCallId ? this.snapshot.priorTools.get(toolCallId) : undefined;
    if (prior) {
      const merged = { ...this.accumulatedReplayTools.get(toolCallId), ...update };
      this.accumulatedReplayTools.set(toolCallId, merged);
      const content = extractToolContent(merged);
      const hasNewOutput =
        content.length > 0 && content !== prior.detail && !prior.detail.includes(content);
      const isProgressUpdate =
        hasNewOutput &&
        (update.sessionUpdate === "tool_call_update" ||
          merged.status === "completed" ||
          merged.status === "failed");
      if (isProgressUpdate) {
        if (inActiveTurn && this.active && !this.syncedOnly) {
          this.replayConfirmed = true;
          this.pendingBuffer = null;
          this.carryover = null;
        }
        const mergedForItem = merged.title ? merged : { ...merged, title: prior.title };
        const item = toToolActivityItem(mergedForItem);
        prior.detail = item.detail;
        prior.status = item.status;
        prior.title = item.title;
        return {
          action: "update_prior_tool",
          turnIndex: prior.turnIndex,
          itemIndex: prior.itemIndex,
          item,
        };
      }
      if (!inActiveTurn && this.pendingLoadMethod === "session/load") {
        this.observeLoadUpdate(update);
      } else if (inActiveTurn && this.active && !this.syncedOnly) {
        this.replayConfirmed = true;
        // Confirmed prior-tool replay invalidates any partial text prefix held from an earlier step.
        this.pendingBuffer = null;
        this.carryover = null;
      }
      return { action: "drop_replay" };
    }

    // Prior hidden tools (e.g. update_steps projected into planChecklist instead of type: "tool")
    // are still prior tools and must be dropped on replay without triggering a live update.
    if (toolCallId && this.priorHiddenToolIds.has(toolCallId)) {
      if (!inActiveTurn && this.pendingLoadMethod === "session/load") {
        this.observeLoadUpdate(update);
      } else if (inActiveTurn && this.active && !this.syncedOnly) {
        this.replayConfirmed = true;
        this.pendingBuffer = null;
        this.carryover = null;
      }
      return { action: "drop_replay" };
    }

    // Any toolCallId already observed during session/load replay is guaranteed replay even if absent
    // from state.json (e.g. a failed/post-end_turn historical step never persisted to priorTools).
    if (toolCallId && this.observedLoadToolIds.has(toolCallId)) {
      if (inActiveTurn && this.active && !this.syncedOnly) {
        this.replayConfirmed = true;
        this.pendingBuffer = null;
        this.carryover = null;
      }
      return { action: "drop_replay" };
    }

    if (!inActiveTurn) {
      // Straggler tool updates arriving between session/load and the first session/prompt are
      // always historical replay; drop them and remember their IDs instead of creating phantom turns.
      if (this.pendingLoadMethod === "session/load") {
        if (toolCallId) this.observedLoadToolIds.add(toolCallId);
        this.replayPartial = null;
        return { action: "drop_replay" };
      }
      return { action: "accept" };
    }

    if (this.active && !this.syncedOnly) {
      // An orphan tool_call_update without a preceding tool_call in this turn comes from a
      // truncated/unrecorded historical tool step, never from a brand-new live tool call.
      if (
        update.sessionUpdate === "tool_call_update" &&
        (!toolCallId || !this.acceptedTurnToolIds.has(toolCallId))
      ) {
        if (toolCallId) this.observedLoadToolIds.add(toolCallId);
        this.replayConfirmed = true;
        this.pendingBuffer = null;
        this.carryover = null;
        return { action: "drop_replay" };
      }
      if (
        update.sessionUpdate === "tool_call" &&
        isUpdateStepsTool(update) &&
        this.snapshot.priorPlanStepSignatures.size > 0
      ) {
        const steps = parseUpdateSteps(update.rawInput);
        if (
          steps &&
          steps.length > 0 &&
          this.snapshot.priorPlanStepSignatures.has(planStepsSignature(steps))
        ) {
          if (toolCallId) this.observedLoadToolIds.add(toolCallId);
          this.replayConfirmed = true;
          this.pendingBuffer = null;
          this.carryover = null;
          return { action: "drop_replay" };
        }
      }
      if (toolCallId && update.sessionUpdate === "tool_call") {
        this.acceptedTurnToolIds.add(toolCallId);
      }
      // Keep the history replay guard armed until end_turn so an unrecorded historical
      // tool_call mid-tail cannot disarm long-text and prior-tool filtering for the rest of replay.
      const flush = this.takePendingBuffer();
      this.carryover = null;
      this.replayConfirmed = false;
      return flush.length ? { action: "accept", flush } : { action: "accept" };
    }

    // Brand-new toolCallId in warm syncedOnly mode (or inactive): flush and disarm.
    const flush = this.flushPending();
    return flush.length ? { action: "accept", flush } : { action: "accept" };
  }

  private handleTextUpdate(type: TextKind, chunk: string, inActiveTurn: boolean): ReplayDecision {
    if (!chunk) return { action: "accept" };

    if (!inActiveTurn) {
      // Drop straggler replay notifications arriving right after session/load.
      if (
        this.pendingLoadMethod === "session/load" &&
        this.observeLoadUpdate({
          sessionUpdate: type === "agentMessage" ? "agent_message_chunk" : "agent_thought_chunk",
          content: { type: "text", text: chunk },
        })
      ) {
        return { action: "drop_replay" };
      }
      // Drop idle updates that duplicate items already synced from transcript.
      const dupIdx = this.syncedItems.findIndex(
        (item) => item.fromTranscript && item.kind === type && item.text === chunk,
      );
      if (dupIdx >= 0) return { action: "drop_replay" };
      return { action: "accept" };
    }

    if (!this.active) return { action: "accept" };

    if (this.syncedOnly) {
      return this.handleSyncedTextUpdate(type, chunk);
    }
    return this.handleHistoryTextUpdate(type, chunk);
  }

  private handleSyncedTextUpdate(type: TextKind, chunk: string): ReplayDecision {
    if (this.pendingBuffer && this.pendingBuffer.mode === "synced") {
      if (this.pendingBuffer.type === type) {
        const combined = this.pendingBuffer.text + chunk;
        const candidate = this.syncedCandidates[this.pendingBuffer.candidateIndex];
        if (candidate && candidate.kind === type && candidate.text.startsWith(combined)) {
          if (combined.length === candidate.text.length) {
            this.syncedCursor = this.pendingBuffer.candidateIndex + 1;
            this.pendingBuffer = null;
            if (this.syncedCursor >= this.syncedCandidates.length) this.disarm();
            return { action: "drop_replay" };
          }
          this.pendingBuffer.text = combined;
          return { action: "buffer_replay" };
        }
      }
      const flush = this.flushPending();
      return { action: "accept", flush };
    }

    for (let i = this.syncedCursor; i < this.syncedCandidates.length; i++) {
      const candidate = this.syncedCandidates[i]!;
      if (candidate.kind !== type) continue;
      if (candidate.text === chunk) {
        this.syncedCursor = i + 1;
        if (this.syncedCursor >= this.syncedCandidates.length) this.disarm();
        return { action: "drop_replay" };
      }
      if (candidate.text.startsWith(chunk)) {
        this.pendingBuffer = { mode: "synced", type, text: chunk, candidateIndex: i };
        return { action: "buffer_replay" };
      }
    }

    this.disarm();
    return { action: "accept" };
  }

  private handleHistoryTextUpdate(type: TextKind, chunk: string): ReplayDecision {
    if (this.pendingBuffer && this.pendingBuffer.mode === "history") {
      if (this.pendingBuffer.type === type) {
        const combined = this.pendingBuffer.text + chunk;
        const exact = this.matchExactHistory(type, combined);
        if (exact) {
          this.consumeExactHistoryMatch(type, combined, exact);
          this.pendingBuffer = null;
          this.replayConfirmed = true;
          return { action: "drop_replay" };
        }
        if (this.hasHistoryStrictPrefix(type, combined)) {
          this.pendingBuffer.text = combined;
          return { action: "buffer_replay" };
        }
        if (this.matchesLongHistory(type, chunk)) {
          this.pendingBuffer = null;
          this.carryover = null;
          this.replayConfirmed = true;
          return { action: "drop_replay" };
        }
        const flush = this.takePendingBuffer();
        this.carryover = null;
        this.replayConfirmed = false;
        return { action: "accept", flush };
      }

      if (this.matchesLongHistory(type, chunk)) {
        this.pendingBuffer = null;
        this.carryover = null;
        this.replayConfirmed = true;
        return { action: "drop_replay" };
      }
      const flush = this.takePendingBuffer();
      this.carryover = null;
      this.replayConfirmed = false;
      return { action: "accept", flush };
    }

    const exact = this.matchExactHistory(type, chunk);
    if (exact) {
      this.consumeExactHistoryMatch(type, chunk, exact);
      this.replayConfirmed = true;
      return { action: "drop_replay" };
    }
    if (this.hasHistoryStrictPrefix(type, chunk)) {
      this.pendingBuffer = { mode: "history", type, text: chunk };
      return { action: "buffer_replay" };
    }

    // No match before a brand-new tool_call: accept this text and clear replayConfirmed so
    // short live replies are not suppressed, while keeping priorTools and long historical
    // text matching active in case a replay tail resumes.
    this.carryover = null;
    this.replayConfirmed = false;
    return { action: "accept" };
  }
}
