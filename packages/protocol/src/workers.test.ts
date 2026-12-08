import { describe, expect, it } from "vitest";

import {
  WORKER_MEMORY_SAVED_MARKER,
  isWorkerMemorySave,
  parseWorkerMemorySave,
  type ActivityItem,
  type WorkerMemorySaveChange,
  type WorkerMemorySaveDetails,
  type WorkerMemorySaveScope,
  type WorkerMemorySaveTarget,
} from "./index.js";

const BASE_COMMAND = "node '/work/agent.mjs' '/work/capabilities/worker-codex-abc.json'";

function memoryCommand(
  args: string,
  output: string,
  overrides: Partial<Extract<ActivityItem, { type: "command" }>> = {},
): Extract<ActivityItem, { type: "command" }> {
  return {
    type: "command",
    id: "cmd-1",
    status: "completed",
    kind: "command",
    command: `${BASE_COMMAND} ${args}`,
    cwd: "/work",
    output,
    exitCode: 0,
    ...overrides,
  };
}

describe("worker memory save parsing", () => {
  it("exports workerMemorySaved detail types and keeps legacy items valid", () => {
    const target: WorkerMemorySaveTarget = "notes";
    const scope: WorkerMemorySaveScope = "project";
    const changes: WorkerMemorySaveChange[] = [
      { action: "add", text: "Fact" },
      { action: "patch", text: "Updated", previousText: "Old" },
      { action: "remove", text: "Removed" },
    ];
    const details: WorkerMemorySaveDetails = { target, scope, changes };
    const legacyNotice: ActivityItem = {
      type: "workerMemorySaved",
      id: "memory-saved:1",
      status: "completed",
      timestamp: 1,
      afterItemId: null,
    };
    const richNotice: ActivityItem = {
      ...legacyNotice,
      id: "memory-saved:2",
      target: details.target,
      scope: details.scope,
      changes: details.changes,
    };
    expect(legacyNotice.type).toBe("workerMemorySaved");
    expect(richNotice.changes).toHaveLength(3);
  });

  it("returns null for items that are not completed worker memory saves", () => {
    const notSaved: ActivityItem[] = [
      memoryCommand("memory '{}'", '{"success":true}'),
      memoryCommand("memory '{}'", WORKER_MEMORY_SAVED_MARKER, { exitCode: 1 }),
      memoryCommand("memory '{}'", WORKER_MEMORY_SAVED_MARKER, { status: "inProgress" }),
      memoryCommand("memory_read '{}'", WORKER_MEMORY_SAVED_MARKER),
      {
        type: "tool",
        id: "tool-1",
        status: "completed",
        title: "run_shell_command",
        detail: '{"success":true}',
      },
      {
        type: "workerMemorySaved",
        id: "memory-saved:1",
        status: "completed",
        timestamp: 1,
        afterItemId: null,
      },
    ];
    for (const item of notSaved) {
      expect(isWorkerMemorySave(item)).toBe(false);
      expect(parseWorkerMemorySave(item)).toBeNull();
    }
  });

  it("parses mixed add, patch, and remove operations in numeric index order", () => {
    const payload = {
      success: true,
      done: true,
      target: "memory",
      scope: "project",
      usage: "120/2200",
      entry_count: 3,
      saved: true,
      added_entries: { 10: "Tenth fact", 1: "First fact" },
      patched_entries: { 2: "Old command" },
      patched_entries_after: { 2: "New command" },
      removed_entries: { 3: "Stale note" },
    };
    const item = memoryCommand(
      `memory '${JSON.stringify({
        target: "memory",
        scope: "project",
        operations: [
          { action: "add", content: "First fact" },
          { action: "add", content: "Already existed" },
        ],
      })}'`,
      `${WORKER_MEMORY_SAVED_MARKER}\n${JSON.stringify(payload)}\n`,
    );

    expect(isWorkerMemorySave(item)).toBe(true);
    expect(parseWorkerMemorySave(item)).toEqual({
      target: "notes",
      scope: "project",
      changes: [
        { action: "add", text: "First fact" },
        { action: "patch", text: "New command", previousText: "Old command" },
        { action: "remove", text: "Stale note" },
        { action: "add", text: "Tenth fact" },
      ],
    });
  });

  it("parses Gemini tool details with CRLF line endings, external headers, and reversed order", () => {
    const result = {
      success: true,
      done: true,
      target: "user",
      scope: "worker",
      usage: "25/1375",
      entry_count: 1,
      saved: true,
      added_entries: { 1: "Answer concisely in Russian" },
    };
    const item: ActivityItem = {
      type: "tool",
      id: "gemini-tool-1",
      status: "completed",
      title: "run_shell_command",
      detail: `Command output:\r\n${JSON.stringify(result)}\r\n${WORKER_MEMORY_SAVED_MARKER}\r\n`,
    };

    expect(isWorkerMemorySave(item)).toBe(true);
    expect(parseWorkerMemorySave(item)).toEqual({
      target: "user",
      scope: "worker",
      changes: [{ action: "add", text: "Answer concisely in Russian" }],
    });
  });

  it("extracts JSON when prefixed inline or formatted across multiple lines", () => {
    const inlineItem: ActivityItem = {
      type: "tool",
      id: "tool-inline",
      status: "completed",
      title: "run_shell_command",
      detail: `Command output: ${JSON.stringify({
        success: true,
        done: true,
        target: "memory",
        scope: "worker",
        patched_entries_after: { 1: 'Contains {braces} and "quotes"' },
      })}\r\n${WORKER_MEMORY_SAVED_MARKER}\r\n`,
    };
    expect(parseWorkerMemorySave(inlineItem)).toEqual({
      target: "notes",
      scope: "worker",
      changes: [{ action: "patch", text: 'Contains {braces} and "quotes"' }],
    });

    const multilineItem: ActivityItem = {
      type: "tool",
      id: "tool-multiline",
      status: "completed",
      title: "run_shell_command",
      detail: `${WORKER_MEMORY_SAVED_MARKER}\n${JSON.stringify(
        {
          success: true,
          done: true,
          target: "user",
          scope: "project",
          removed_entries: { 1: "Deprecated preference" },
        },
        null,
        2,
      )}`,
    };
    expect(parseWorkerMemorySave(multilineItem)).toEqual({
      target: "user",
      scope: "project",
      changes: [{ action: "remove", text: "Deprecated preference" }],
    });
  });

  it("recovers legacy memory add operations from single-quoted and double-quoted shell arguments", () => {
    const legacyOutput =
      `${WORKER_MEMORY_SAVED_MARKER}\n` +
      JSON.stringify({
        success: true,
        done: true,
        target: "memory",
        scope: "project",
        usage: "90/2200",
        entry_count: 2,
        saved: true,
        patched_entries: { 2: "Run npm test" },
        patched_entries_after: { 2: "Run npm test -- --run" },
        removed_entries: { 3: "Old note" },
      });
    const singleQuotedWithEscape = memoryCommand(
      `memory '{"target":"memory","scope":"project","operations":[{"action":"add","content":"Don'"'"'t push to main"},{"action":"patch","old_text":"npm test","content":"npm test -- --run"},{"action":"remove","old_text":"Old note"},{"action":"add","content":"Don'"'"'t push to main"}]}'`,
      legacyOutput,
    );

    expect(parseWorkerMemorySave(singleQuotedWithEscape)).toEqual({
      target: "notes",
      scope: "project",
      changes: [
        { action: "add", text: "Don't push to main" },
        { action: "patch", text: "Run npm test -- --run", previousText: "Run npm test" },
        { action: "remove", text: "Old note" },
      ],
    });

    const doubleQuoted = memoryCommand(
      'memory "{\\"target\\":\\"user\\",\\"scope\\":\\"worker\\",\\"operations\\":[{\\"action\\":\\"add\\",\\"content\\":\\"Prefer short diffs\\"}]}"',
      `${WORKER_MEMORY_SAVED_MARKER}\n{"success":true}\n`,
    );
    expect(parseWorkerMemorySave(doubleQuoted)).toEqual({
      target: "user",
      scope: "worker",
      changes: [{ action: "add", text: "Prefer short diffs" }],
    });

    const wrappedInBash = memoryCommand("", `${WORKER_MEMORY_SAVED_MARKER}\n{"success":true}\n`, {
      command: `/bin/bash -lc "${BASE_COMMAND} memory '{\\"target\\":\\"memory\\",\\"scope\\":\\"project\\",\\"action\\":\\"add\\",\\"content\\":\\"Keep API compatible\\"}'"`,
    });
    expect(parseWorkerMemorySave(wrappedInBash)).toEqual({
      target: "notes",
      scope: "project",
      changes: [{ action: "add", text: "Keep API compatible" }],
    });
  });

  it("parses legacy memory_add command arguments", () => {
    const item = memoryCommand(
      `memory_add '{"kind":"user","scope":"worker","text":"Use Russian in chat"}'`,
      `${WORKER_MEMORY_SAVED_MARKER}\n[{"id":"1","kind":"user","projectKey":null,"text":"Use Russian in chat"}]\n`,
    );

    expect(parseWorkerMemorySave(item)).toEqual({
      target: "user",
      scope: "worker",
      changes: [{ action: "add", text: "Use Russian in chat" }],
    });
  });

  it("never throws on corrupted or truncated JSON and returns empty changes when details are unavailable", () => {
    const brokenCommand = memoryCommand(
      `memory '{"target":"memory","operations":[{"action":"add","content":"unterminated`,
      `${WORKER_MEMORY_SAVED_MARKER}\n{"success":true,"done":true,"target":"memory","added_entries":{"1":"cut`,
    );
    expect(parseWorkerMemorySave(brokenCommand)).toEqual({ changes: [] });

    const markerOnlyTool: ActivityItem = {
      type: "tool",
      id: "tool-marker-only",
      status: "completed",
      title: "run_shell_command",
      detail: `${WORKER_MEMORY_SAVED_MARKER}\n{not valid json}`,
    };
    expect(parseWorkerMemorySave(markerOnlyTool)).toEqual({ changes: [] });

    const partialTargetOnly = memoryCommand(
      `memory '{"target":"user","scope":"project"}'`,
      `${WORKER_MEMORY_SAVED_MARKER}\n{"success":true}\n`,
    );
    expect(parseWorkerMemorySave(partialTargetOnly)).toEqual({
      target: "user",
      scope: "project",
      changes: [],
    });
  });
});
