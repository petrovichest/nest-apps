import type { ActivityItem, TurnView } from "@codexnest/protocol";

export type HistoryEntry =
  | {
      kind: "tool";
      turnIndex: number;
      itemIndex: number;
      toolCallId: string;
      status: ActivityItem["status"];
      title: string;
      detail: string;
    }
  | {
      kind: "reasoning";
      turnIndex: number;
      itemIndex: number;
      text: string;
    }
  | {
      kind: "agentMessage";
      turnIndex: number;
      itemIndex: number;
      text: string;
    };

export type SyncedReplayItem =
  | { kind: "reasoning"; text: string }
  | { kind: "agentMessage"; text: string }
  | { kind: "tool"; toolCallId?: string; name?: string; rawInputJson?: string };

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

type PriorToolEntry = Extract<HistoryEntry, { kind: "tool" }> & { historyIndex: number };

type ActiveCandidate =
  | { kind: "tool"; toolCallId?: string; name?: string; rawInputJson?: string }
  | { kind: "reasoning"; text: string }
  | { kind: "agentMessage"; text: string };

type PendingPrefixBuffer = {
  type: "reasoning" | "agentMessage";
  text: string;
  entryIndex: number;
};

const PASSIVE_REASONING_MIN_LEN = 20;
const PASSIVE_MESSAGE_MIN_LEN = 80;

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

export function formatToolDetail(tool: any): string {
  const content = extractToolContent(tool);
  return content || (tool.rawInput ? JSON.stringify(tool.rawInput, null, 2) : "");
}

export function toToolActivityItem(tool: any): Extract<ActivityItem, { type: "tool" }> {
  return {
    type: "tool",
    id: tool.toolCallId,
    status:
      tool.status === "completed"
        ? "completed"
        : tool.status === "failed"
          ? "failed"
          : "inProgress",
    title: tool.title || tool.kind || "Инструмент",
    detail: formatToolDetail(tool),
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

function buildHistorySnapshot(turns: TurnView[]): {
  entries: HistoryEntry[];
  priorTools: Map<string, PriorToolEntry>;
} {
  const entries: HistoryEntry[] = [];
  const priorTools = new Map<string, PriorToolEntry>();
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
    const items = turns[turnIndex]!.items;
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const item = items[itemIndex]!;
      if (item.type === "tool") {
        const entry: HistoryEntry = {
          kind: "tool",
          turnIndex,
          itemIndex,
          toolCallId: item.id,
          status: item.status,
          title: item.title,
          detail: item.detail,
        };
        const historyIndex = entries.push(entry) - 1;
        priorTools.set(item.id, { ...entry, historyIndex });
      } else if (item.type === "reasoning" && item.text) {
        entries.push({ kind: "reasoning", turnIndex, itemIndex, text: item.text });
      } else if (item.type === "agentMessage" && item.text) {
        entries.push({ kind: "agentMessage", turnIndex, itemIndex, text: item.text });
      }
    }
  }
  return { entries, priorTools };
}

/**
 * Guards a Gemini thread against historical session/update replay leaking from
 * agy 1.5.9's session/load (100ms/2s cutoff, un-fenced replay goroutine, missing
 * SkipHistory) and deduplicates warm-client flushes of post-end_turn messages
 * already synced from the native transcript.
 */
export class SessionReplayGuard {
  private historyEntries: HistoryEntry[] = [];
  private priorTools = new Map<string, PriorToolEntry>();

  // State gathered during session/load or session/resume before the next turn.
  private pendingLoadMethod: "session/load" | "session/resume" | null = null;
  private sawReplay = false;
  private sawTruncation = false;
  private replayedCursor = 0;
  private replayPartial: { entryIndex: number; offset: number } | null = null;

  // Post-end_turn items already synced into thread.detail.turns while idle.
  private syncedItems: SyncedReplayItem[] = [];

  // Active-turn state.
  private active = false;
  private syncedOnly = false;
  private replayConfirmed = false;
  private activeCandidates: ActiveCandidate[] = [];
  private cursor = 0;
  private pendingBuffer: PendingPrefixBuffer | null = null;
  private accumulatedReplayTools = new Map<string, any>();
  private droppedSyncedToolIds = new Set<string>();

  beginLoad(priorTurns: TurnView[], method: "session/load" | "session/resume") {
    const snapshot = buildHistorySnapshot(priorTurns);
    this.historyEntries = snapshot.entries;
    this.priorTools = snapshot.priorTools;
    this.pendingLoadMethod = method;
    this.sawReplay = false;
    this.sawTruncation = false;
    this.replayedCursor = 0;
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
    this.sawReplay = true;
    this.advanceReplayCursor(update);
  }

  recordSyncedPostTurnItems(items: SyncedReplayItem[]) {
    for (const item of items) this.syncedItems.push(item);
  }

  clearSyncedPostTurnItems() {
    this.syncedItems = [];
    this.droppedSyncedToolIds.clear();
  }

  /** Arm the guard for a brand-new turn (not steer). */
  beginTurn(priorTurns: TurnView[]) {
    const snapshot = buildHistorySnapshot(priorTurns);
    this.historyEntries = snapshot.entries;
    this.priorTools = snapshot.priorTools;
    this.accumulatedReplayTools.clear();
    this.droppedSyncedToolIds.clear();
    this.pendingBuffer = null;

    const loadMethod = this.pendingLoadMethod;
    const sawReplay = this.sawReplay;
    const sawTruncation = this.sawTruncation;
    const replayedCursor = this.replayedCursor;

    this.pendingLoadMethod = null;
    this.sawReplay = false;
    this.sawTruncation = false;
    this.replayedCursor = 0;
    this.replayPartial = null;

    if (loadMethod === "session/load" && this.historyEntries.length > 0) {
      const hasUnreplayedTail =
        sawTruncation || (sawReplay && replayedCursor < this.historyEntries.length);
      if (hasUnreplayedTail) {
        this.active = true;
        this.syncedOnly = false;
        this.replayConfirmed = sawTruncation;
        this.activeCandidates = this.historyEntries.slice(replayedCursor);
        this.cursor = 0;
        // Preserve sawReplay signal via replayConfirmed for exact cursor[0] matching
        // while keeping short-answer safety for later entries.
        this.sawReplayForTurn = sawReplay;
        return;
      }
      if (!sawReplay && !sawTruncation) {
        // Passive watch mode: catches 0-frame session/load timeout dumps starting
        // with a historical tool/reasoning/long message without suppressing short
        // legitimate answers in servers/tests that never replay on session/load.
        this.active = true;
        this.syncedOnly = false;
        this.replayConfirmed = false;
        this.activeCandidates = this.historyEntries;
        this.cursor = 0;
        this.sawReplayForTurn = false;
        return;
      }
    }

    if (this.syncedItems.length > 0) {
      this.active = true;
      this.syncedOnly = true;
      this.replayConfirmed = true;
      this.activeCandidates = this.syncedItems;
      this.syncedItems = [];
      this.cursor = 0;
      this.sawReplayForTurn = false;
      return;
    }

    this.active = false;
    this.syncedOnly = false;
    this.replayConfirmed = false;
    this.activeCandidates = [];
    this.cursor = 0;
    this.sawReplayForTurn = false;
  }

  private sawReplayForTurn = false;

  handleUpdate(update: any, inActiveTurn: boolean): ReplayDecision {
    const kind = update?.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      return this.handleToolUpdate(update, inActiveTurn);
    }
    if (
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
      update.content?.type === "text" &&
      typeof update.content.text === "string"
    ) {
      const type = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      return this.handleTextUpdate(type, update.content.text, inActiveTurn);
    }
    return { action: "accept" };
  }

  flushPending(): Array<{ type: "reasoning" | "agentMessage"; text: string }> {
    if (!this.pendingBuffer) return [];
    const flushed = [{ type: this.pendingBuffer.type, text: this.pendingBuffer.text }];
    this.pendingBuffer = null;
    this.disarm();
    return flushed;
  }

  private disarm() {
    this.active = false;
    this.syncedOnly = false;
    this.replayConfirmed = false;
    this.activeCandidates = [];
    this.cursor = 0;
    this.pendingBuffer = null;
    this.sawReplayForTurn = false;
  }

  private advanceReplayCursor(update: any): boolean {
    const kind = update?.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = update.toolCallId;
      if (typeof id !== "string") return false;
      const prior = this.priorTools.get(id);
      if (!prior) return false;
      this.replayPartial = null;
      this.replayedCursor = Math.max(this.replayedCursor, prior.historyIndex + 1);
      return true;
    }
    if (
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
      update.content?.type === "text" &&
      typeof update.content.text === "string" &&
      update.content.text.length > 0
    ) {
      const type = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      const text: string = update.content.text;
      if (this.replayPartial) {
        const entry = this.historyEntries[this.replayPartial.entryIndex];
        if (
          entry &&
          entry.kind === type &&
          entry.text.startsWith(text, this.replayPartial.offset)
        ) {
          const nextOffset = this.replayPartial.offset + text.length;
          if (nextOffset >= entry.text.length) {
            this.replayedCursor = Math.max(this.replayedCursor, this.replayPartial.entryIndex + 1);
            this.replayPartial = null;
          } else {
            this.replayPartial.offset = nextOffset;
          }
          return true;
        }
        this.replayPartial = null;
      }
      for (let i = this.replayedCursor; i < this.historyEntries.length; i++) {
        const entry = this.historyEntries[i]!;
        if (entry.kind !== type) continue;
        if (entry.text === text) {
          this.replayedCursor = i + 1;
          return true;
        }
        if (entry.text.startsWith(text)) {
          this.replayPartial = { entryIndex: i, offset: text.length };
          return true;
        }
      }
    }
    return false;
  }

  private handleToolUpdate(update: any, inActiveTurn: boolean): ReplayDecision {
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (toolCallId && this.droppedSyncedToolIds.has(toolCallId)) {
      return { action: "drop_replay" };
    }

    // Match against synced post-end_turn tool calls (by toolCallId or name+rawInput).
    if (inActiveTurn && this.active && this.syncedOnly && toolCallId) {
      const incomingRawJson = stableJson(update.rawInput);
      for (let i = this.cursor; i < this.activeCandidates.length; i++) {
        const candidate = this.activeCandidates[i]!;
        if (candidate.kind !== "tool") continue;
        const idMatch = candidate.toolCallId && candidate.toolCallId === toolCallId;
        const shapeMatch =
          update.sessionUpdate === "tool_call" &&
          candidate.name &&
          candidate.name === update.name &&
          (!candidate.rawInputJson ||
            !incomingRawJson ||
            candidate.rawInputJson === incomingRawJson);
        if (idMatch || shapeMatch) {
          this.droppedSyncedToolIds.add(toolCallId);
          this.cursor = i + 1;
          if (this.cursor >= this.activeCandidates.length) this.disarm();
          return { action: "drop_replay" };
        }
      }
    }

    // Check whether this toolCallId already belongs to a prior turn.
    const prior = toolCallId ? this.priorTools.get(toolCallId) : undefined;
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
        const item = toToolActivityItem(merged);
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
        this.advanceReplayCursor(update);
      } else if (inActiveTurn && this.active && !this.syncedOnly) {
        this.replayConfirmed = true;
        const matchedIdx = this.activeCandidates.findIndex(
          (candidate, index) =>
            index >= this.cursor &&
            candidate.kind === "tool" &&
            candidate.toolCallId === toolCallId,
        );
        if (matchedIdx >= 0) this.cursor = matchedIdx + 1;
      }
      return { action: "drop_replay" };
    }

    // Brand-new toolCallId: flush any tentative text prefix and accept.
    if (!inActiveTurn) return { action: "accept" };
    const flush = this.flushPending();
    this.disarm();
    return flush.length ? { action: "accept", flush } : { action: "accept" };
  }

  private handleTextUpdate(
    type: "reasoning" | "agentMessage",
    chunk: string,
    inActiveTurn: boolean,
  ): ReplayDecision {
    if (!chunk) return { action: "accept" };

    if (!inActiveTurn) {
      // Drop straggler replay notifications arriving right after session/load.
      if (
        this.pendingLoadMethod === "session/load" &&
        this.advanceReplayCursor({
          sessionUpdate: type === "agentMessage" ? "agent_message_chunk" : "agent_thought_chunk",
          content: { type: "text", text: chunk },
        })
      ) {
        return { action: "drop_replay" };
      }
      // Drop idle updates that duplicate items already synced from transcript.
      const dupIdx = this.syncedItems.findIndex(
        (item) => item.kind === type && item.text === chunk,
      );
      if (dupIdx >= 0) return { action: "drop_replay" };
      return { action: "accept" };
    }

    if (!this.active) return { action: "accept" };

    // Continue an active strict-prefix buffer if present.
    if (this.pendingBuffer) {
      if (this.pendingBuffer.type === type) {
        const combined = this.pendingBuffer.text + chunk;
        const candidate = this.activeCandidates[this.pendingBuffer.entryIndex];
        if (candidate && candidate.kind === type && candidate.text.startsWith(combined)) {
          if (combined.length === candidate.text.length) {
            this.cursor = this.pendingBuffer.entryIndex + 1;
            this.pendingBuffer = null;
            this.replayConfirmed = true;
            if (this.cursor >= this.activeCandidates.length) this.disarm();
            return { action: "drop_replay" };
          }
          this.pendingBuffer.text = combined;
          return { action: "buffer_replay" };
        }
      }
      const flush = this.flushPending();
      return { action: "accept", flush };
    }

    // Search forward from cursor for a matching candidate.
    for (let i = this.cursor; i < this.activeCandidates.length; i++) {
      const candidate = this.activeCandidates[i]!;
      if (candidate.kind !== type) continue;
      if (candidate.text === chunk) {
        if (!this.shouldSuppressExact(type, chunk, i)) break;
        this.cursor = i + 1;
        this.replayConfirmed = true;
        if (this.cursor >= this.activeCandidates.length) this.disarm();
        return { action: "drop_replay" };
      }
      if (candidate.text.startsWith(chunk)) {
        if (!this.shouldBufferPrefix(type, chunk, candidate.text, i)) break;
        this.pendingBuffer = { type, text: chunk, entryIndex: i };
        return { action: "buffer_replay" };
      }
    }

    // No historical match -> genuine new live content; disarm for the rest of the turn.
    this.disarm();
    return { action: "accept" };
  }

  private shouldSuppressExact(
    type: "reasoning" | "agentMessage",
    text: string,
    index: number,
  ): boolean {
    if (this.syncedOnly || this.replayConfirmed) return true;
    if (this.sawReplayForTurn && index === this.cursor) return true;
    if (type === "reasoning") return text.length >= PASSIVE_REASONING_MIN_LEN;
    return text.length >= PASSIVE_MESSAGE_MIN_LEN;
  }

  private shouldBufferPrefix(
    type: "reasoning" | "agentMessage",
    chunk: string,
    fullText: string,
    index: number,
  ): boolean {
    if (this.syncedOnly || this.replayConfirmed) return true;
    if (this.sawReplayForTurn && index === this.cursor) return true;
    if (type === "reasoning")
      return fullText.length >= PASSIVE_REASONING_MIN_LEN && chunk.length >= 1;
    return fullText.length >= PASSIVE_MESSAGE_MIN_LEN && chunk.length >= 1;
  }
}
