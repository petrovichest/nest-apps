import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "@codexnest/protocol";
import { writeJsonAtomic } from "../../claude-server/src/io";
import type { AcpClient } from "./acp";
import { buildApp } from "./app";
import { backgroundFollowUpMessage, detectUnfinishedBackgroundTasks } from "./background-followup";
import { commandWaitHint, isWaitCommand } from "./command-wait";
import { paths } from "./config";
import { Engine, type EngineOptions } from "./engine";

class FakeAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{
    promptText: string;
    promptParts: any[];
    sessionId: string;
    resolve(value: any): void;
    reject(error: Error): void;
  }> = [];
  closed = false;

  async start() {
    return { protocolVersion: 1 };
  }

  request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/prompt") {
      const promptParts = params.prompt ?? [];
      const promptText = promptParts[0]?.text ?? "";
      return new Promise((resolve, reject) =>
        this.pending.push({
          promptText,
          promptParts,
          sessionId: params.sessionId,
          resolve,
          reject,
        }),
      );
    }
    return Promise.resolve({
      sessionId: params.sessionId ?? "native-bg-session",
      configOptions: [],
    });
  }

  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }

  update(update: any, sessionId = "native-bg-session") {
    this.emit("notification", "session/update", { sessionId, update });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("disconnected");
  }
}

function extractWrapper(promptParts: any[]): { wrapper: string; markerPath: string } {
  const hint = promptParts.find(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.includes("if ( "),
  )?.text as string | undefined;
  if (!hint) throw new Error("Missing command-wait hint");
  const wrapper = hint.split("\n").at(-1)!;
  const markerPath = /> '([^']+)'/.exec(wrapper)?.[1];
  if (!markerPath) throw new Error("Missing marker path in wrapper");
  return { wrapper, markerPath };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupEngine(
  options: {
    rootWorkingAcp?: boolean;
    engineOptions?: EngineOptions;
    withApp?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-bg-followup-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      GEMININEST_ROOT_WORKING_ACP: options.rootWorkingAcp ? "1" : "0",
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });

  const clients: FakeAcp[] = [];
  const createEngine = () =>
    new Engine(
      config,
      () => {
        const fake = new FakeAcp();
        clients.push(fake);
        return fake as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        rootIdleReleaseMs: 0,
        ...options.engineOptions,
      },
    );
  const engine = createEngine();
  await engine.initialize();
  cleanups.push(() => engine.close());

  const app = options.withApp ? await buildApp(engine) : undefined;
  if (app) cleanups.push(() => app.close());

  const project = await engine.addProject(root);
  const { thread } = await engine.createThread(project.id, "bg-thread");
  return {
    root,
    config,
    engine,
    app,
    project,
    thread,
    clients,
    currentClient: () => clients.at(-1)!,
    createEngine,
  };
}

describe("Layer 1: strengthened commandWaitHint", () => {
  it("explicitly overrides Antigravity Reactive Wakeup while preserving the wrapper on the last line", () => {
    const turnId = "11111111-2222-3333-4444-555555555555";
    const hint = commandWaitHint("/tmp/gemininest-state", turnId);
    expect(hint).toContain("Reactive Wakeup after end_turn does NOT work");
    expect(hint).toContain("schedule");
    expect(hint).toContain("Never end a turn promising to return");
    expect(hint).toContain(">10s");
    expect(hint).toContain("WaitMsBeforeAsync=500");
    expect(hint).toContain("Tool is running as a background task");
    expect(hint).toContain("manage_task");
    const lastLine = hint.split("\n").at(-1)!;
    expect(
      isWaitCommand("/tmp/gemininest-state", turnId, lastLine.replace("YOUR_COMMAND", "npm test")),
    ).toBe(true);
  });
});

describe("Layer 3: flexible & safe isWaitCommand", () => {
  const turnId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const safeDir = "/var/lib/gemininest/state dir";
  const safeMarker = join(safeDir, "command-waits", turnId, "exit");

  it("accepts whitespace/newline variations, safe double-quoted marker, and unquoted exit $status", () => {
    const canonical = commandWaitHint(safeDir, turnId).split("\n").at(-1)!;
    expect(isWaitCommand(safeDir, turnId, canonical.replace("YOUR_COMMAND", "cargo build"))).toBe(
      true,
    );
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `\n  if (cargo build --release);then status=0;else status=$?;fi;\n  ( umask 022 ; set -C ; printf "%s\\n" $status > "${safeMarker}" ) ; exit $status \n`,
      ),
    ).toBe(true);
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `if (\n  npm run build\n); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"`,
      ),
    ).toBe(true);
  });

  it("rejects unsafe double-quoted marker paths, wrong markers, missing safety flags, or trailing code", () => {
    const unsafeDir = "/tmp/state$HOME";
    const unsafeMarker = join(unsafeDir, "command-waits", turnId, "exit");
    // Single-quoted works even with $HOME
    expect(
      isWaitCommand(
        unsafeDir,
        turnId,
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${unsafeMarker}'); exit "$status"`,
      ),
    ).toBe(true);
    // Double-quoted MUST be rejected when stateDir has $
    expect(
      isWaitCommand(
        unsafeDir,
        turnId,
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > "${unsafeMarker}"); exit "$status"`,
      ),
    ).toBe(false);
    // Trailing code after exit MUST be rejected
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"; echo pwned`,
      ),
    ).toBe(false);
    // Missing set -C MUST be rejected
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 022; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"`,
      ),
    ).toBe(false);
    // Wrong umask MUST be rejected
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 000; set -C; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"`,
      ),
    ).toBe(false);
    // Wrong turnId MUST be rejected
    expect(
      isWaitCommand(
        safeDir,
        "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
        `if ( sleep 5 ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"`,
      ),
    ).toBe(false);
    // Empty inner command MUST be rejected
    expect(
      isWaitCommand(
        safeDir,
        turnId,
        `if (   ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${safeMarker}'); exit "$status"`,
      ),
    ).toBe(false);
  });

  it("handles a fast wrapped command followed immediately by a second wrapped command in the same turn without stale marker race", async () => {
    const { engine, thread, currentClient } = await setupEngine();
    await engine.send(thread.id, { input: "run two wrapped commands", clientMessageId: "m-two" });
    const fake = currentClient();
    const { wrapper, markerPath } = extractWrapper(fake.pending[0]!.promptParts);

    // Command 1 starts, writes exit marker, and finishes fast in foreground
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: wrapper.replace("YOUR_COMMAND", "echo fast"), toolSummary: "Fast" },
    });
    await writeFile(markerPath, "0\n");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: { exit_code: 0, output: "fast" },
    });
    expect(engine.thread(thread.id).commandWait).toBeUndefined();
    expect(existsSync(markerPath)).toBe(false);

    // Command 2 starts immediately in the SAME turn using double-quoted marker & exit $status
    const relaxedCmd2 = `if (sleep 10); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' $status > "${markerPath}"); exit $status`;
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-2",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: relaxedCmd2, toolSummary: "Slow" },
    });
    expect(engine.thread(thread.id).commandWait?.toolCallId).toBe("cmd-2");
    expect(existsSync(markerPath)).toBe(false);

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.thread(thread.id).commandWait?.expiresAt).toBeDefined());
    expect(engine.summary(thread.id).state).toBe("running");

    // Command 2 exits with status 7 -> triggers continuation
    await writeFile(markerPath, "7\n");
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 3_000 });
    expect(fake.pending[0]!.promptText).toContain(
      'Background command "Slow" exited with status 7.',
    );
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });
});

describe("Layer 2: detectUnfinishedBackgroundTasks unit rules", () => {
  it("detects unwrapped background run_command, in_progress run_command, invoke_subagent, run_workflow, non-daemon schedule, and RUNNING manage_task", () => {
    const tasks = detectUnfinishedBackgroundTasks([
      {
        toolCallId: "c1",
        name: "run_command",
        status: "completed",
        rawInput: { CommandLine: "cargo build", toolSummary: "Cargo build" },
        content: [
          {
            type: "content",
            content: { text: "Tool is running as a background task with task id: sess/task-1" },
          },
        ],
      },
      {
        toolCallId: "c2",
        name: "run_command",
        status: "in_progress",
        rawInput: { CommandLine: "ssh host deploy.sh" },
      },
      {
        toolCallId: "c3",
        name: "invoke_subagent",
        status: "completed",
        rawInput: { Role: "Researcher", TypeName: "research" },
        content: [
          { type: "content", content: { text: "Launched subagent conversationId: sub-9" } },
        ],
      },
      {
        toolCallId: "c4",
        name: "run_workflow",
        status: "completed",
        rawInput: { Description: "Fan-out audit" },
        content: [{ type: "content", content: { text: "Workflow running in the background" } }],
      },
      {
        toolCallId: "c5",
        name: "schedule",
        status: "completed",
        rawInput: { DurationSeconds: 30, Prompt: "Check build" },
        content: [{ type: "content", content: { text: "Scheduled timer task id: sess/timer-1" } }],
      },
      {
        toolCallId: "c6",
        name: "manage_task",
        status: "completed",
        rawInput: { Action: "status", TaskId: "sess/task-prev" },
        content: [{ type: "content", content: { text: "Task: sess/task-prev\nStatus: RUNNING" } }],
      },
    ]);

    expect(tasks).toEqual([
      { toolCallId: "c1", toolName: "run_command", taskId: "sess/task-1", summary: "Cargo build" },
      { toolCallId: "c2", toolName: "run_command", summary: "ssh host deploy.sh" },
      { toolCallId: "c3", toolName: "invoke_subagent", taskId: "sub-9", summary: "Researcher" },
      { toolCallId: "c4", toolName: "run_workflow", summary: "Fan-out audit" },
      { toolCallId: "c5", toolName: "schedule", taskId: "sess/timer-1", summary: "Check build" },
      {
        toolCallId: "c6",
        toolName: "run_command",
        taskId: "sess/task-prev",
        summary: "manage_task (sess/task-prev)",
      },
    ]);

    const message = backgroundFollowUpMessage(tasks.slice(0, 1), 1, 3);
    expect(message).toContain("sess/task-1");
    expect(message).toContain("Reactive Wakeup");
    expect(message).toContain("manage_task");
    expect(message).toContain("command-wait wrapper");
  });

  it("avoids false positives for fast commands, exit_code results, daemons, killed/done tasks, and declined approvals", () => {
    const tasks = detectUnfinishedBackgroundTasks(
      [
        // Fast completed run_command without exit_code
        {
          toolCallId: "fast",
          name: "run_command",
          status: "completed",
          content: [{ type: "content", content: { text: "ok" } }],
        },
        // Completed run_command with exit_code
        {
          toolCallId: "with-exit",
          name: "run_command",
          status: "completed",
          rawOutput: {
            exit_code: 0,
            output: "Tool is running as a background task\nCommand exited with code 0",
          },
        },
        // Daemon run_command
        {
          toolCallId: "daemon-cmd",
          name: "run_command",
          status: "completed",
          rawInput: { CommandLine: "vite", IsDaemon: true },
          content: [
            {
              type: "content",
              content: { text: "Tool is running as a background task with task id: sess/daemon-1" },
            },
          ],
        },
        // Status check on daemon task
        {
          toolCallId: "daemon-status",
          name: "manage_task",
          status: "completed",
          rawInput: { Action: "status", TaskId: "sess/daemon-1" },
          content: [{ type: "content", content: { text: "Task: sess/daemon-1\nStatus: RUNNING" } }],
        },
        // Daemon schedule
        {
          toolCallId: "daemon-sched",
          name: "schedule",
          status: "completed",
          rawInput: { CronExpression: "*/5 * * * *", IsDaemon: true, Prompt: "Monitor" },
        },
        // Background command killed in same turn
        {
          toolCallId: "killed-cmd",
          name: "run_command",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                text: "Tool is running as a background task with task id: sess/task-kill",
              },
            },
          ],
        },
        {
          toolCallId: "kill-call",
          name: "manage_task",
          status: "completed",
          rawInput: { Action: "kill", TaskId: "sess/task-kill" },
        },
        // Background command confirmed DONE in same turn
        {
          toolCallId: "done-cmd",
          name: "run_command",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                text: "Tool is running as a background task with task id: sess/task-done",
              },
            },
          ],
        },
        {
          toolCallId: "status-done",
          name: "manage_task",
          status: "completed",
          rawInput: { Action: "status", TaskId: "sess/task-done" },
          content: [{ type: "content", content: { text: "Task: sess/task-done\nStatus: DONE" } }],
        },
        // Subagent killed via manage_subagents
        {
          toolCallId: "sub-killed",
          name: "invoke_subagent",
          status: "completed",
          content: [{ type: "content", content: { text: "conversationId: sub-kill-1" } }],
        },
        {
          toolCallId: "sub-kill-call",
          name: "manage_subagents",
          status: "completed",
          rawInput: { Action: "kill", ConversationIds: ["sub-kill-1"] },
        },
        // Declined run_command
        {
          toolCallId: "declined-cmd",
          name: "run_command",
          status: "in_progress",
          rawInput: { CommandLine: "rm -rf /tmp/foo" },
        },
        // Synchronous run_workflow
        {
          toolCallId: "sync-wf",
          name: "run_workflow",
          status: "completed",
          content: [{ type: "content", content: { text: '{"ok":true}' } }],
        },
        // Failed tool
        {
          toolCallId: "failed-cmd",
          name: "run_command",
          status: "failed",
        },
      ],
      { declinedToolCallIds: new Set(["declined-cmd"]) },
    );

    expect(tasks).toEqual([]);
  });
});

describe("Layer 2: server-side safety net for unwrapped background tasks", () => {
  it("keeps rootWorkingAcp alive on end_turn with unwrapped background run_command, sends hidden continuation into the same ACP process, and releases slot after clean completion", async () => {
    const { engine, app, config, project, thread, currentClient } = await setupEngine({
      rootWorkingAcp: true,
      withApp: true,
      engineOptions: {
        backgroundFollowUpDelaysMs: [300, 500, 700],
        backgroundFollowUpTtlMs: 5_000,
      },
    });
    const frames: ServerFrame[] = [];
    engine.on("frame", (frame: ServerFrame) => frames.push(frame));
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Собери проект", clientMessageId: "u1" });
    const fake = currentClient();
    const accountId = engine.thread(thread.id).accountId!;

    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "bg-cmd-1",
      name: "run_command",
      title: "npm run build",
      status: "completed",
      rawInput: { CommandLine: "npm run build", toolSummary: "Project build" },
      content: [
        {
          type: "content",
          content: { text: "Tool is running as a background task with task id: native/task-42" },
        },
      ],
    });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Сборка пошла в фоне, вернусь когда закончится." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    // Turn 1 finished, but thread stays running, root ACP stays alive & busy, no premature completion!
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    const originTurnId = engine.detail(thread.id).turns[0]!.id;
    expect(engine.summary(thread.id).state).toBe("running");
    expect(engine.summary(thread.id).currentTurnId).toBe(originTurnId);
    expect(engine.detail(thread.id).summary.state).toBe("running");
    expect(engine.detail(thread.id).summary.unread).toBe(false);
    expect(engine.isAccountBusy(accountId)).toBe(true);
    expect(engine.hasPendingBackgroundFollowUps).toBe(true);
    expect(engine.hasActiveRuns(project.id)).toBe(true);
    expect(fake.closed).toBe(false);
    expect(completions).toEqual([{ id: originTurnId, completed: false }]);

    // Deleting project while background follow-up is active must be rejected with 409.
    const deleteRes = await app!.inject({
      method: "DELETE",
      url: `/api/v1/projects/${project.id}`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(deleteRes.statusCode).toBe(409);

    // Wait for automatic hidden continuation into the SAME live ACP client!
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 2_000 });
    expect(fake.closed).toBe(false);
    expect(fake.pending[0]!.sessionId).toBe("native-bg-session");
    expect(fake.pending[0]!.promptText).toContain("Background continuation (1/3)");
    expect(fake.pending[0]!.promptText).toContain("native/task-42");
    expect(fake.pending[0]!.promptText).toContain("manage_task");
    // Fresh command-wait hint is also included for this continuation turn
    expect(fake.pending[0]!.promptParts.some((p: any) => p.text?.includes("if ( "))).toBe(true);

    // Continuation prompt must stay hidden from UI detail, snapshot, frames, and search.
    const detailDuring = engine.detail(thread.id);
    expect(JSON.stringify(detailDuring)).not.toContain("Background continuation (1/3)");
    expect(JSON.stringify(frames)).not.toContain("Background continuation (1/3)");
    const searchRes = await app!.inject({
      method: "GET",
      url: `/api/v1/threads/${thread.id}/search?q=Background%20continuation`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(searchRes.json().data).toEqual([]);

    // Agent checks manage_task -> DONE and delivers final result
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "check-1",
      name: "manage_task",
      status: "completed",
      rawInput: { Action: "status", TaskId: "native/task-42" },
      content: [{ type: "content", content: { text: "Task: native/task-42\nStatus: DONE" } }],
    });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Сборка успешно завершена." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.summary(thread.id).currentTurnId).toBeNull();
    expect(engine.summary(thread.id).unread).toBe(true);
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    expect(engine.isAccountBusy(accountId)).toBe(false);
    // Root working ACP client is released once work finishes cleanly!
    await vi.waitFor(() => expect(fake.closed).toBe(true));
    expect(completions.at(-1)?.completed).toBe(true);
  });

  it("applies backoff up to 3 continuations and cleanly finishes + releases rootWorkingAcp when limit is reached", async () => {
    const { engine, thread, currentClient } = await setupEngine({
      rootWorkingAcp: true,
      engineOptions: {
        backgroundFollowUpDelaysMs: [150, 250, 350],
        backgroundFollowUpTtlMs: 5_000,
      },
    });

    await engine.send(thread.id, { input: "Long job", clientMessageId: "m-chain" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "long-1",
      name: "run_command",
      status: "completed",
      content: [
        {
          type: "content",
          content: { text: "Tool is running as a background task with task id: native/task-long" },
        },
      ],
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    for (let attempt = 1; attempt <= 3; attempt++) {
      await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 2_000 });
      expect(fake.pending[0]!.promptText).toContain(`Background continuation (${attempt}/3)`);
      expect(fake.closed).toBe(false);
      // Agent checks manage_task and sees it is STILL RUNNING, then ends turn again.
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: `poll-${attempt}`,
        name: "manage_task",
        status: "completed",
        rawInput: { Action: "status", TaskId: "native/task-long" },
        content: [
          { type: "content", content: { text: "Task: native/task-long\nStatus: RUNNING" } },
        ],
      });
      fake.pending.shift()!.resolve({ stopReason: "end_turn" });
      if (attempt < 3) {
        await vi.waitFor(() => expect(engine.hasPendingBackgroundFollowUps).toBe(true));
        expect(engine.summary(thread.id).state).toBe("running");
      }
    }

    // After 3rd continuation ends, no 4th attempt is scheduled; thread completes and root ACP closes.
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    await vi.waitFor(() => expect(fake.closed).toBe(true));
    await delay(100);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(4);
  });

  it("stops waiting cleanly and releases rootWorkingAcp when chain TTL expires", async () => {
    const { engine, thread, currentClient } = await setupEngine({
      rootWorkingAcp: true,
      engineOptions: {
        backgroundFollowUpDelaysMs: [100, 1500, 1500],
        backgroundFollowUpTtlMs: 450,
      },
    });

    await engine.send(thread.id, { input: "Short TTL job", clientMessageId: "m-ttl" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "ttl-cmd",
      name: "schedule",
      status: "completed",
      rawInput: { DurationSeconds: 60, Prompt: "Wake later" },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    // Continuation #1 fires at ~100ms
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 2_000 });
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "ttl-cmd-2",
      name: "schedule",
      status: "completed",
      rawInput: { DurationSeconds: 60, Prompt: "Wake later 2" },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    // TTL expires at ~450ms -> thread transitions to completed and releases root ACP without sending #2
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"), {
      timeout: 2_000,
    });
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    await vi.waitFor(() => expect(fake.closed).toBe(true));
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(2);
  });

  it("hands off cleanly to commandWait when the agent wraps the task during a continuation turn", async () => {
    const { engine, thread, currentClient } = await setupEngine({
      rootWorkingAcp: true,
      engineOptions: {
        backgroundFollowUpDelaysMs: [40, 80, 120],
        backgroundFollowUpTtlMs: 5_000,
      },
    });

    await engine.send(thread.id, { input: "Deploy", clientMessageId: "m-handoff" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "unwrapped",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "deploy.sh" },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 2_000 });
    const { wrapper, markerPath } = extractWrapper(fake.pending[0]!.promptParts);
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "wrapped-handoff",
      name: "run_command",
      status: "in_progress",
      rawInput: {
        CommandLine: wrapper.replace("YOUR_COMMAND", "deploy.sh"),
        toolSummary: "Deploy",
      },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.thread(thread.id).commandWait?.expiresAt).toBeDefined());
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");
    expect(fake.closed).toBe(false);

    await writeFile(markerPath, "0\n");
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1), { timeout: 3_000 });
    expect(fake.pending[0]!.promptText).toContain(
      'Background command "Deploy" exited with status 0.',
    );
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await vi.waitFor(() => expect(fake.closed).toBe(true));
  });

  it("cancels background follow-up after settle when Antigravity self-wakes via idle session/update", async () => {
    const { engine, thread, currentClient } = await setupEngine({
      rootWorkingAcp: false,
      engineOptions: {
        backgroundFollowUpDelaysMs: [300, 500, 700],
        backgroundFollowUpTtlMs: 5_000,
        backgroundIdleSettleMs: 60,
      },
    });
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Run tests", clientMessageId: "m-idle" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "bg-idle",
      name: "run_command",
      status: "completed",
      content: [
        {
          type: "content",
          content: { text: "Tool is running as a background task with task id: sess/t1" },
        },
      ],
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.hasPendingBackgroundFollowUps).toBe(true));
    expect(engine.summary(thread.id).state).toBe("running");

    // Antigravity wakes up on its own and sends idle agent_message_chunk before 300ms timer
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Все тесты прошли." },
    });

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    expect(engine.summary(thread.id).unread).toBe(true);
    expect(completions.at(-1)?.completed).toBe(true);

    // Wait past the original 300ms delay -> no continuation prompt is sent!
    await delay(380);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
  });

  it("keeps rootWorkingAcp alive through a multi-chunk idle stream (thought -> chunks -> tool -> final chunks) and releases only after settle", async () => {
    const { engine, thread, currentClient } = await setupEngine({
      rootWorkingAcp: true,
      engineOptions: {
        backgroundFollowUpDelaysMs: [800, 1200, 1600],
        backgroundFollowUpTtlMs: 10_000,
        backgroundIdleSettleMs: 350,
      },
    });
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Build and summarize", clientMessageId: "m-stream" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "bg-stream",
      name: "run_command",
      status: "completed",
      content: [
        {
          type: "content",
          content: { text: "Tool is running as a background task with task id: sess/stream-1" },
        },
      ],
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.hasPendingBackgroundFollowUps).toBe(true));
    expect(fake.closed).toBe(false);

    // Step 1: idle thought chunk must NOT complete or close rootWorkingAcp, and defers follow-up timer.
    await delay(250);
    fake.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Анализирую результат сборки..." },
    });
    expect(fake.closed).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");
    expect(completions.some((c) => c.completed)).toBe(false);

    // Step 2: first message chunk starts settle timer, client stays alive.
    await delay(150);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Сборка завершена. " },
    });
    expect(fake.closed).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");

    // Step 3: mid-stream tool call cancels pending 350ms settle and defers follow-up timer.
    await delay(100);
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "idle-check-log",
      name: "read_file",
      title: "build.log",
      status: "completed",
      content: [{ type: "content", content: { text: "0 warnings" } }],
    });
    // Wait longer than settle (350ms) and past the original 800ms follow-up timer:
    // neither premature completion nor continuation should fire!
    await delay(400);
    expect(fake.closed).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");
    expect(completions.some((c) => c.completed)).toBe(false);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);

    // Step 4: final message chunks arrive and debounce settle timer.
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Предупреждений нет, " },
    });
    await delay(100);
    expect(fake.closed).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");

    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "артефакт готов." },
    });
    expect(fake.closed).toBe(false);
    expect(engine.summary(thread.id).state).toBe("running");

    // After settle elapses with no more chunks, thread completes with ALL chunks and root ACP closes.
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"), {
      timeout: 3_000,
    });
    await vi.waitFor(() => expect(fake.closed).toBe(true));
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    expect(completions.at(-1)?.completed).toBe(true);
    const bgTurn = engine.detail(thread.id).turns[1]!;
    expect(
      bgTurn.items
        .filter((item) => item.type === "agentMessage")
        .map((item) => (item as { text: string }).text),
    ).toEqual(["Сборка завершена. ", "Предупреждений нет, артефакт готов."]);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
  });

  it("defers background follow-up on intermediate transcript thinking/toolCalls steps and completes only on a final text step without toolCalls", async () => {
    const { engine, config, thread, currentClient } = await setupEngine({
      rootWorkingAcp: false,
      engineOptions: {
        transcriptPollMs: 25,
        backgroundFollowUpDelaysMs: [1200, 1500, 2000],
        backgroundFollowUpTtlMs: 10_000,
      },
    });
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    const writeSteps = async (steps: Array<Record<string, unknown>>) => {
      const logsDir = join(
        config.nativeDir,
        "gemininest",
        "brain",
        "native-bg-session",
        ".system_generated",
        "logs",
      );
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        join(logsDir, "transcript_full.jsonl"),
        steps.map((step) => JSON.stringify(step)).join("\n") + "\n",
      );
    };

    await engine.send(thread.id, { input: "Собери и проверь", clientMessageId: "m-tr" });
    const fake = currentClient();
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "bg-tr",
      name: "run_command",
      status: "completed",
      content: [
        {
          type: "content",
          content: { text: "Tool is running as a background task with task id: sess/tr-1" },
        },
      ],
    });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Запустил сборку..." },
    });
    const baseSteps: Array<Record<string, unknown>> = [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-10T08:00:00Z",
        content: "Собери и проверь",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T08:00:01Z",
        content: "Запустил сборку...",
      },
    ];
    await writeSteps(baseSteps);
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(2), {
      timeout: 3_000,
    });
    expect(engine.hasPendingBackgroundFollowUps).toBe(true);
    expect(engine.summary(thread.id).state).toBe("running");

    // Intermediate post-turn step with thinking + toolCalls (even with commentary text) must NOT complete!
    await delay(600);
    const intermediateStep = {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-10T08:00:10Z",
      thinking: "Сборка завершилась, теперь прочитаю артефакт.",
      content: "Проверяю лог...",
      tool_calls: [{ name: "read_file", args: { Path: "/tmp/build.log" } }],
    };
    await writeSteps([...baseSteps, intermediateStep]);

    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(3), {
      interval: 20,
      timeout: 3_000,
    });
    expect(engine.summary(thread.id).state).toBe("running");
    expect(engine.hasPendingBackgroundFollowUps).toBe(true);
    expect(completions.some((c) => c.completed)).toBe(false);

    // Wait past the original 1200ms timer (deferral pushed it forward by another 1200ms) -> still no continuation!
    await delay(650);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
    expect(engine.summary(thread.id).state).toBe("running");

    // Final post-turn step with text and no tool_calls -> completes immediately!
    const finalStep = {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-10T08:00:12Z",
      content: "Сборка и проверка полностью успешны.",
      tool_calls: [],
    };
    await writeSteps([...baseSteps, intermediateStep, finalStep]);

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"), {
      timeout: 3_000,
    });
    expect(engine.hasPendingBackgroundFollowUps).toBe(false);
    expect(engine.summary(thread.id).unread).toBe(true);
    expect(completions.at(-1)?.completed).toBe(true);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
  });

  it.each(["cancel", "archive", "userSend", "disconnect", "restart"] as const)(
    "immediately cancels pending background follow-up on %s",
    async (action) => {
      const { engine, thread, currentClient, createEngine } = await setupEngine({
        rootWorkingAcp: true,
        engineOptions: {
          backgroundFollowUpDelaysMs: [250, 500, 750],
          backgroundFollowUpTtlMs: 5_000,
        },
      });

      await engine.send(thread.id, { input: "Start work", clientMessageId: `m-${action}` });
      const fake = currentClient();
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: `bg-${action}`,
        name: "run_command",
        status: "completed",
        content: [
          {
            type: "content",
            content: { text: "Tool is running as a background task with task id: sess/bg" },
          },
        ],
      });
      fake.pending.shift()!.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(engine.hasPendingBackgroundFollowUps).toBe(true));
      expect(engine.summary(thread.id).state).toBe("running");

      if (action === "cancel") {
        await engine.cancel(thread.id);
        expect(engine.hasPendingBackgroundFollowUps).toBe(false);
        expect(engine.summary(thread.id).state).toBe("interrupted");
        await vi.waitFor(() => expect(fake.closed).toBe(true));
      } else if (action === "archive") {
        await engine.patchThread(thread.id, { archived: true });
        expect(engine.hasPendingBackgroundFollowUps).toBe(false);
        expect(engine.summary(thread.id).state).toBe("interrupted");
        await vi.waitFor(() => expect(fake.closed).toBe(true));
      } else if (action === "userSend") {
        await engine.send(thread.id, {
          input: "Nevermind, check git status",
          clientMessageId: "u-override",
        });
        expect(engine.hasPendingBackgroundFollowUps).toBe(false);
        expect(fake.pending).toHaveLength(1);
        expect(fake.pending[0]!.promptText).toContain("Nevermind, check git status");
        fake.pending.shift()!.resolve({ stopReason: "end_turn" });
        await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
      } else if (action === "disconnect") {
        fake.close();
        expect(engine.hasPendingBackgroundFollowUps).toBe(false);
        expect(engine.summary(thread.id).state).toBe("interrupted");
      } else if (action === "restart") {
        await engine.close();
        const restored = createEngine();
        try {
          await restored.initialize();
          expect(restored.summary(thread.id).state).toBe("interrupted");
          expect(restored.summary(thread.id).currentTurnId).toBeNull();
        } finally {
          await restored.close();
        }
        return;
      }

      await delay(320);
      expect(
        fake.calls.filter(
          (c) =>
            c.method === "session/prompt" &&
            String(c.params?.prompt?.[0]?.text ?? "").includes("Background continuation"),
        ),
      ).toHaveLength(0);
    },
  );
});
