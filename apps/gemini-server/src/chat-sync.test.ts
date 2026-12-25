import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "./acp";
import { RpcError } from "./acp";
import { paths } from "./config";
import { Engine, type EngineOptions } from "./engine";
import { SendTiming } from "./send-timing";
import { writeJsonAtomic } from "../../claude-server/src/io";

class ReplayFakeAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  initializeResult: any;
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{ resolve(value: any): void; reject(error: Error): void }> = [];
  onLoad?: (client: ReplayFakeAcp, params: any) => Promise<void> | void;
  failResumeWithMethodNotFound = false;

  constructor(private readonly advertiseResume = false) {
    super();
  }

  async start() {
    this.initializeResult = this.advertiseResume
      ? {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, load: {} },
          },
        }
      : { protocolVersion: 1 };
    return this.initializeResult;
  }

  async request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/resume" && this.failResumeWithMethodNotFound) {
      throw new RpcError(-32601, "Method not found");
    }
    if (method === "session/load" && this.onLoad) {
      await this.onLoad(this, params);
    }
    if (method === "session/prompt") {
      return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    }
    return {
      sessionId: "native-session",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini",
          options: [{ value: "gemini", name: "Gemini" }],
        },
      ],
    };
  }

  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }

  close() {
    this.emit("disconnected");
  }

  update(update: any, sessionId = "native-session") {
    this.emit("notification", "session/update", { sessionId, update });
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupHarness(
  options: {
    advertiseResume?: boolean;
    rootWorkingAcp?: boolean;
    engineOptions?: EngineOptions;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-sync-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      ...(options.rootWorkingAcp ? { GEMININEST_ROOT_WORKING_ACP: "1" } : {}),
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });
  const clients: ReplayFakeAcp[] = [];
  const engine = new Engine(
    config,
    () => {
      const client = new ReplayFakeAcp(options.advertiseResume);
      clients.push(client);
      return client as unknown as AcpClient;
    },
    {
      pollRateLimits: false,
      pollModels: false,
      transcriptPollMs: 25,
      ...options.engineOptions,
    },
  );
  await engine.initialize();
  cleanups.push(() => engine.close());
  const project = await engine.addProject(root);
  const { thread } = await engine.createThread(project.id, "sync-thread");
  return {
    engine,
    clients,
    currentClient: () => clients.at(-1)!,
    thread,
    config,
    root,
  };
}

async function writeTranscript(nativeDir: string, nativeId: string, entries: unknown[]) {
  const logsDir = join(nativeDir, "gemininest", "brain", nativeId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, "transcript_full.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
}

describe("Scenario 1: session/load replay leak protection and session/resume", () => {
  it("uses session/resume when advertised on non-root ACP and falls back to session/load on -32601", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: true,
    });
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "m1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Answer 1" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Disconnect and send Turn 2 -> should use session/resume instead of session/load.
    currentClient().close();
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "m2" });
    expect(clients).toHaveLength(2);
    expect(clients[1]!.calls.map((c) => c.method)).toEqual(["session/resume", "session/prompt"]);
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Answer 2" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // If an ACP server rejects session/resume with -32601, seamlessly fall back to session/load.
    currentClient().close();
    const fallbackClient = new ReplayFakeAcp(true);
    fallbackClient.failResumeWithMethodNotFound = true;
    const origFactory = (engine as any).clientFactory;
    (engine as any).clientFactory = () => {
      clients.push(fallbackClient);
      return fallbackClient as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 3", clientMessageId: "m3" });
    (engine as any).clientFactory = origFactory;
    expect(fallbackClient.calls.map((c) => c.method)).toEqual([
      "session/resume",
      "session/load",
      "session/prompt",
    ]);
    fallbackClient.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("stays on session/load on old rootWorkingAcp launchers and uses session/resume (with -32601 fallback) on updated launchers", async () => {
    // 1. Old host launcher without session/resume -> MUST stay on session/load even when agy advertises resume.
    const oldHarness = await setupHarness({
      advertiseResume: true,
      rootWorkingAcp: true,
      engineOptions: {
        rootIdleReleaseMs: 0,
        rootWorkingAcpSupportsResume: false,
      },
    });
    await oldHarness.engine.send(oldHarness.thread.id, { input: "Turn 1", clientMessageId: "r1" });
    oldHarness.currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(oldHarness.engine.summary(oldHarness.thread.id).state).toBe("completed"),
    );
    oldHarness.currentClient().close();

    await oldHarness.engine.send(oldHarness.thread.id, { input: "Turn 2", clientMessageId: "r2" });
    expect(oldHarness.currentClient().calls.map((c) => c.method)).toEqual([
      "session/load",
      "session/prompt",
    ]);
    oldHarness.currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(oldHarness.engine.summary(oldHarness.thread.id).state).toBe("completed"),
    );

    // 2. Updated host launcher with session/resume -> uses session/resume and falls back on -32601.
    const newHarness = await setupHarness({
      advertiseResume: true,
      rootWorkingAcp: true,
      engineOptions: {
        rootIdleReleaseMs: 0,
        rootWorkingAcpSupportsResume: true,
      },
    });
    await newHarness.engine.send(newHarness.thread.id, { input: "Turn 1", clientMessageId: "u1" });
    newHarness.currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(newHarness.engine.summary(newHarness.thread.id).state).toBe("completed"),
    );
    newHarness.currentClient().close();

    await newHarness.engine.send(newHarness.thread.id, { input: "Turn 2", clientMessageId: "u2" });
    expect(newHarness.currentClient().calls.map((c) => c.method)).toEqual([
      "session/resume",
      "session/prompt",
    ]);
    newHarness.currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(newHarness.engine.summary(newHarness.thread.id).state).toBe("completed"),
    );

    newHarness.currentClient().close();
    const fallbackClient = new ReplayFakeAcp(true);
    fallbackClient.failResumeWithMethodNotFound = true;
    const origFactory = (newHarness.engine as any).clientFactory;
    (newHarness.engine as any).clientFactory = () => {
      newHarness.clients.push(fallbackClient);
      return fallbackClient as unknown as AcpClient;
    };
    await newHarness.engine.send(newHarness.thread.id, { input: "Turn 3", clientMessageId: "u3" });
    (newHarness.engine as any).clientFactory = origFactory;
    expect(fallbackClient.calls.map((c) => c.method)).toEqual([
      "session/resume",
      "session/load",
      "session/prompt",
    ]);
    fallbackClient.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(newHarness.engine.summary(newHarness.thread.id).state).toBe("completed"),
    );
  });

  it("drops un-replayed historical tail (including 285KB tool + reasoning + messages) dumped at the start of session/prompt after session/load cutoff", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });
    const bigPayload = "X".repeat(285 * 1024);

    // Turn 1
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "t1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_early",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "small file" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 reply" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Turn 2 with a 285KB tool output at item [89]-equivalent + reasoning + message
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "t2" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_5198168367052122555",
      name: "run_command",
      title: "run_command",
      status: "completed",
      content: [{ type: "content", content: { text: bigPayload } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Historical reasoning from Turn 2 after huge frame." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Historical reply from Turn 2." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold client reload: session/load only replays up to Turn 1, then cuts off before call_5198168367052122555
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const coldClient = new ReplayFakeAcp(false);
    coldClient.onLoad = (client) => {
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_early",
        name: "read_file",
        title: "read_file",
        status: "completed",
        content: [{ type: "content", content: { text: "small file" } }],
      });
      client.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn 1 reply" },
      });
      // Simulate agy stopping replay mid-stream before Turn 2's 285KB item!
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(coldClient);
      return coldClient as unknown as AcpClient;
    };

    const records = vi.fn();
    const timing = new SendTiming(0, "turns", records);
    await engine.send(thread.id, { input: "Turn 3", clientMessageId: "t3" }, false, timing);
    (engine as any).clientFactory = origFactory;

    // Immediately after session/prompt, agy 1.5.9 dumps the un-replayed tail from Turn 2!
    coldClient.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_5198168367052122555",
      name: "run_command",
      title: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "cat huge.log" },
    });
    coldClient.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_5198168367052122555",
      status: "completed",
      content: [{ type: "content", content: { text: bigPayload } }],
    });
    coldClient.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Historical reasoning from Turn 2 after huge frame." },
    });
    coldClient.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Historical reply from Turn 2." },
    });

    // SendTiming must NOT have observed activity on the leaked replay!
    expect((timing as any).observation).toBeUndefined();

    // Now the real Turn 3 response arrives.
    coldClient.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Fresh reasoning for Turn 3." },
    });
    coldClient.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Fresh answer for Turn 3." },
    });
    expect((timing as any).observation).toBe("activity");

    coldClient.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn3 = engine.detail(thread.id).turns[2]!;
    expect(
      turn3.items.map((item) => ({ type: item.type, text: "text" in item ? item.text : item.id })),
    ).toEqual([
      { type: "userMessage", text: "Turn 3" },
      { type: "reasoning", text: "Fresh reasoning for Turn 3." },
      { type: "agentMessage", text: "Fresh answer for Turn 3." },
    ]);
  });

  it("drops post-session/load stragglers and 0-frame session/load timeout dumps without losing short repeated or prefix-matching real replies", async () => {
    const { engine, currentClient, thread } = await setupHarness({ advertiseResume: false });

    // Turn 1 with a tool + short reply "Готово."
    await engine.send(thread.id, { input: "Do step 1", clientMessageId: "s1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_t1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "ok" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload with 0 replay notifications (FakeAcp default): Turn 2 legitimately answers "Готово."
    currentClient().close();
    await engine.send(thread.id, { input: "Say Готово.", clientMessageId: "s2" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(
      engine.detail(thread.id).turns[1]!.items.find((i) => i.type === "agentMessage"),
    ).toMatchObject({ text: "Готово." });

    // Cold reload with 0 replay notifications (e.g. 2s timeout before first frame),
    // then agy dumps historical tool call_t1 + "Готово." before Turn 3's real reply "Готово."!
    currentClient().close();
    await engine.send(thread.id, { input: "Step 3", clientMessageId: "s3" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_t1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "ok" } }],
    });
    // Leaked historical "Готово." from Turn 1 and Turn 2:
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    // Real new Turn 3 answer is ALSO "Готово." -> must be delivered!
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    const turn3Items = engine.detail(thread.id).turns[2]!.items;
    expect(turn3Items.filter((i) => i.type === "tool")).toHaveLength(0);
    expect(turn3Items.filter((i) => i.type === "agentMessage").map((i) => (i as any).text)).toEqual(
      ["Готово."],
    );
  });

  it("flushes tentative prefix buffer if a real reply diverges or ends as a strict prefix of prior history", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "p1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово, всё собрано и запущено." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload with truncatedReplay so the guard buffers prefixes of Turn 1's message.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold1 = new ReplayFakeAcp(false);
    cold1.onLoad = (client) => client.emit("truncatedReplay", "native-session");
    (engine as any).clientFactory = () => {
      clients.push(cold1);
      return cold1 as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "p2" });
    (engine as any).clientFactory = origFactory;

    // Real Turn 2 streams a prefix that then diverges!
    cold1.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово, " },
    });
    cold1.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "новая задача выполнена." },
    });
    cold1.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(
      engine.detail(thread.id).turns[1]!.items.find((i) => i.type === "agentMessage"),
    ).toMatchObject({ text: "Готово, новая задача выполнена." });

    // Now test a real reply that ends as a strict prefix ("Готово") right at end_turn!
    cold1.close();
    const cold2 = new ReplayFakeAcp(false);
    cold2.onLoad = (client) => client.emit("truncatedReplay", "native-session");
    (engine as any).clientFactory = () => {
      clients.push(cold2);
      return cold2 as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 3", clientMessageId: "p3" });
    (engine as any).clientFactory = origFactory;
    cold2.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово" },
    });
    cold2.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(
      engine.detail(thread.id).turns[2]!.items.find((i) => i.type === "agentMessage"),
    ).toMatchObject({ text: "Готово" });
  });
});

describe("Scenario 2: post-end_turn background agent messages and warm-client deduplication", () => {
  it("delivers post-end_turn background run_command completion immediately from transcript_full.jsonl and avoids duplicating it into the next user turn", async () => {
    const { engine, currentClient, thread, config } = await setupHarness({
      advertiseResume: true,
    });
    const frames: any[] = [];
    engine.on("frame", (frame) => frames.push(frame));

    // Turn 4: unwrapped background run_command + initial reply -> end_turn
    await engine.send(thread.id, { input: "Запусти сборку", clientMessageId: "t4" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_435298010629561514",
      name: "run_command",
      title: "cargo build --release",
      status: "in_progress",
      rawInput: { CommandLine: "cargo build --release", WaitMsBeforeAsync: 500 },
    });
    currentClient().update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_435298010629561514",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            text: "Tool is running as a background task with task id: native-session/task-4",
          },
        },
      ],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Сейчас собирается релизный бинарник..." },
    });

    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 10,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:00:00Z",
        content: "Запусти сборку",
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-05T21:00:01Z",
        content: "Tool is running as a background task with task id: native-session/task-4",
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:00:02Z",
        content: "Сейчас собирается релизный бинарник...",
      },
    ]);

    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    expect(engine.summary(thread.id).state).toBe("running");
    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(12));

    // Background command finishes 35s later while ACP stays idle -> Antigravity appends reactive wakeup steps.
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 10,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:00:00Z",
        content: "Запусти сборку",
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-05T21:00:01Z",
        content: "Tool is running as a background task with task id: native-session/task-4",
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:00:02Z",
        content: "Сейчас собирается релизный бинарник...",
      },
      {
        step_index: 13,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-05T21:00:35Z",
        content: "Task id native-session/task-4 finished with result: Command exited with code 0",
      },
      {
        step_index: 14,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:00:36Z",
        thinking: "Сборка завершилась успешно, сообщаю пользователю.",
        content: "Всё обновлено, собрано, задеплоено и запущено в LIVE.",
      },
    ]);

    // Real agent message must appear automatically WITHOUT user sending anything!
    await vi.waitFor(() => expect(engine.detail(thread.id).turns).toHaveLength(2));
    expect(engine.summary(thread.id).state).toBe("completed");
    const bgTurn = engine.detail(thread.id).turns[1]!;
    expect(bgTurn.items.map((i) => ({ type: i.type, text: (i as any).text }))).toEqual([
      { type: "reasoning", text: "Сборка завершилась успешно, сообщаю пользователю." },
      { type: "agentMessage", text: "Всё обновлено, собрано, задеплоено и запущено в LIVE." },
    ]);
    expect(engine.summary(thread.id).preview).toBe(
      "Всё обновлено, собрано, задеплоено и запущено в LIVE.",
    );
    expect(
      frames.some(
        (frame) =>
          frame.event.type === "turn.replaced" &&
          frame.event.turn.id === bgTurn.id &&
          frame.event.turn.items.some(
            (i: any) => i.text === "Всё обновлено, собрано, задеплоено и запущено в LIVE.",
          ),
      ),
    ).toBe(true);

    // Later the user writes "ну что там?" on the SAME warm client -> agy 1.5.9 flushes
    // call_435298010629561514 completion + step 14 at the start of Turn 5!
    await engine.send(thread.id, { input: "ну что там?", clientMessageId: "t5" });
    currentClient().update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_435298010629561514",
      status: "completed",
      content: [{ type: "content", content: { text: "Command exited with code 0\nBuild OK" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Сборка завершилась успешно, сообщаю пользователю." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Всё обновлено, собрано, задеплоено и запущено в LIVE." },
    });
    // Now Turn 5's actual answer arrives.
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Уже готово, см. сообщение выше." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turns = engine.detail(thread.id).turns;
    expect(turns).toHaveLength(3);
    // Turn 4's tool item was updated in place with the final exit output!
    expect(turns[0]!.items.find((i) => i.id === "call_435298010629561514")).toMatchObject({
      type: "tool",
      status: "completed",
      detail: "Command exited with code 0\nBuild OK",
    });
    // Turn 5 contains ONLY the user's question and Turn 5's real reply (zero duplication!).
    expect(
      turns[2]!.items.map((i) => ({ type: i.type, text: "text" in i ? i.text : i.id })),
    ).toEqual([
      { type: "userMessage", text: "ну что там?" },
      { type: "agentMessage", text: "Уже готово, см. сообщение выше." },
    ]);
  });

  it("handles late transcript flush of originating turn and pre-syncs unseen invoke_subagent reply before cold session/resume", async () => {
    const { engine, currentClient, thread, config } = await setupHarness({
      advertiseResume: true,
    });

    await engine.send(thread.id, { input: "Нарисуй макет", clientMessageId: "c6" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_subagent_1",
      name: "invoke_subagent",
      title: "invoke_subagent",
      status: "completed",
      content: [{ type: "content", content: { text: "Subagent launched in background" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Генерирую картинку-макет..." },
    });

    // At end_turn, only USER_INPUT + tool step have flushed (final PLANNER_RESPONSE flushes slightly later).
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 59,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:10:00Z",
        content: "Нарисуй макет",
      },
    ]);
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    expect(engine.summary(thread.id).state).toBe("running");
    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(59));

    // Late flush of Turn 6's own message (step 60) must NOT duplicate into a new turn!
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 59,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:10:00Z",
        content: "Нарисуй макет",
      },
      {
        step_index: 60,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:10:01Z",
        content: "Генерирую картинку-макет...",
      },
    ]);
    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(60));
    expect(engine.detail(thread.id).turns).toHaveLength(1);

    // Now simulate client disconnect BEFORE poll tick sees step 62 from image-generator subagent!
    currentClient().close();
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 59,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:10:00Z",
        content: "Нарисуй макет",
      },
      {
        step_index: 60,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:10:01Z",
        content: "Генерирую картинку-макет...",
      },
      {
        step_index: 61,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-05T21:10:40Z",
        content: "Subagent image-generator finished",
      },
      {
        step_index: 62,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:10:41Z",
        content: "Вот визуальный макет предлагаемого варианта...",
      },
    ]);

    // User sends Turn 7 -> load() pre-syncs step 62 BEFORE session/resume calls SkipHistory!
    await engine.send(thread.id, { input: "Можешь сюда вывести?", clientMessageId: "c7" });
    expect(currentClient().calls.map((c) => c.method)).toEqual([
      "session/resume",
      "session/prompt",
    ]);
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Он уже выше в сообщении." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turns = engine.detail(thread.id).turns;
    expect(turns).toHaveLength(3);
    expect(turns[1]!.items.map((i) => (i as any).text)).toEqual([
      "Вот визуальный макет предлагаемого варианта...",
    ]);
    expect(turns[2]!.items.map((i) => (i as any).text)).toEqual([
      "Можешь сюда вывести?",
      "Он уже выше в сообщении.",
    ]);
  });

  it("delivers non-replay idle session/update chunks arriving after end_turn and deduplicates them on next turn", async () => {
    const { engine, currentClient, thread } = await setupHarness({ advertiseResume: false });

    await engine.send(thread.id, { input: "Start async", clientMessageId: "i1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Running..." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Non-replay live update arrives while currentTurnId is null.
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Async task completed." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Async result is ready." },
    });

    const turnsAfterIdle = engine.detail(thread.id).turns;
    expect(turnsAfterIdle).toHaveLength(2);
    expect(turnsAfterIdle[1]!.items.map((i) => ({ type: i.type, text: (i as any).text }))).toEqual([
      { type: "reasoning", text: "Async task completed." },
      { type: "agentMessage", text: "Async result is ready." },
    ]);

    // Next turn on warm client flushes the same text -> deduplicated cleanly.
    await engine.send(thread.id, { input: "Thanks", clientMessageId: "i2" });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Async task completed." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Async result is ready." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "You are welcome!" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns[2]!.items.map((i) => (i as any).text)).toEqual([
      "Thanks",
      "You are welcome!",
    ]);
  });

  it("drops post-session/load straggler notifications arriving while idle (before session/prompt) instead of creating a phantom turn", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "strag-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 historical message" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    let sentStraggler = false;
    const origRequest = cold.request.bind(cold);
    cold.request = async (method: string, params: any) => {
      if (method === "session/prompt" && !sentStraggler) {
        sentStraggler = true;
      }
      const res = await origRequest(method, params);
      if (method === "session/load") {
        // Schedule a straggler notification immediately after session/load resolves
        // while currentTurnId is still null (before dispatch prepares Turn 2).
        queueMicrotask(() => {
          cold.update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Turn 1 historical message" },
          });
        });
      }
      return res;
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "strag-2" });
    (engine as any).clientFactory = origFactory;

    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 2 fresh reply" },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns).toHaveLength(2);
    expect(engine.detail(thread.id).turns[1]!.items.map((i) => (i as any).text)).toEqual([
      "Turn 2",
      "Turn 2 fresh reply",
    ]);
  });

  it("persists updated prior-turn tools and multi-step background turns cleanly with DeliverySnapshot active, without disrupting steering", async () => {
    const { engine, currentClient, thread, config } = await setupHarness({
      advertiseResume: false,
    });
    await engine.enableDeliveryJournal();

    await engine.send(thread.id, { input: "Run build", clientMessageId: "dj-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_bg_dj",
      name: "run_command",
      title: "build",
      status: "completed",
      content: [{ type: "content", content: { text: "Tool is running as a background task" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Building..." },
    });
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:20:00Z",
        content: "Run build",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:01Z",
        content: "Building...",
      },
    ]);
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    expect(engine.summary(thread.id).state).toBe("running");
    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(2));

    // Step 3 arrives first, then Step 4 appends to the same background turn.
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:20:00Z",
        content: "Run build",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:01Z",
        content: "Building...",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:10Z",
        content: "Step 1 done.",
      },
    ]);
    await vi.waitFor(() => expect(engine.detail(thread.id).turns).toHaveLength(2));
    expect(engine.summary(thread.id).state).toBe("completed");

    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T21:20:00Z",
        content: "Run build",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:01Z",
        content: "Building...",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:10Z",
        content: "Step 1 done.",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T21:20:15Z",
        content: "All steps deployed.",
      },
    ]);
    await vi.waitFor(() =>
      expect(
        engine
          .detail(thread.id)
          .turns[1]!.items.filter((i) => i.type === "agentMessage")
          .map((i) => (i as any).text),
      ).toEqual(["Step 1 done.", "All steps deployed."]),
    );

    // Start Turn 3, update prior tool in place, and steer while Turn 3 is active.
    await engine.send(thread.id, { input: "Check logs", clientMessageId: "dj-2" });
    currentClient().update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_bg_dj",
      status: "completed",
      content: [{ type: "content", content: { text: "Exit code 0" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Step 1 done." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "All steps deployed." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Logs look clean." },
    });
    // Steer the active turn: must not re-arm ReplayGuard or drop subsequent text.
    await engine.send(thread.id, { input: "Also check metrics", clientMessageId: "dj-3" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " Metrics look good too." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Reload from persisted state.json to verify DeliverySnapshot wrote fresh turns!
    await engine.save();
    const { readFile } = await import("node:fs/promises");
    const persisted = JSON.parse(await readFile(join(config.stateDir, "state.json"), "utf8"));
    const savedTurns = persisted.threads[thread.id].detail.turns;
    expect(savedTurns[0].items.find((i: any) => i.id === "call_bg_dj").detail).toBe("Exit code 0");
    expect(
      savedTurns[1].items.filter((i: any) => i.type === "agentMessage").map((i: any) => i.text),
    ).toEqual(["Step 1 done.", "All steps deployed."]);
    expect(
      savedTurns[2].items.filter((i: any) => i.type === "agentMessage").map((i: any) => i.text),
    ).toEqual(["Logs look clean.", " Metrics look good too."]);
  });

  it("advances replay cursor monotonically when a damaged thread already contains duplicate toolCallIds across multiple turns", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    // Establish nativeId on Turn 1.
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "dup-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 reply" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Simulate an already-affected thread in state.json where call_dup was previously
    // leaked into Turn 3 after originally appearing in Turn 2.
    const stored = engine.thread(thread.id);
    const makeTurn = (id: string, items: any[]) => ({
      id,
      status: "completed" as const,
      startedAt: Date.now(),
      completedAt: Date.now(),
      durationMs: 10,
      progress: {
        startedAt: null,
        explanation: null,
        steps: [],
        filesChanged: 0,
        additions: 0,
        deletions: 0,
      },
      items,
    });
    stored.detail.turns.push(
      makeTurn("turn-2", [
        {
          type: "tool",
          id: "call_dup",
          status: "completed",
          title: "run_command",
          detail: "payload",
        },
        {
          type: "reasoning",
          id: "r-t2",
          status: "completed",
          text: "Intermediate reasoning from Turn 2.",
          images: [],
          timestamp: Date.now(),
          phase: null,
        },
        {
          type: "agentMessage",
          id: "m-t2",
          status: "completed",
          text: "Turn 2 reply",
          images: [],
          timestamp: Date.now(),
          phase: "final_answer",
        },
      ]),
      makeTurn("turn-3", [
        {
          type: "tool",
          id: "call_dup",
          status: "completed",
          title: "run_command",
          detail: "payload",
        },
        {
          type: "agentMessage",
          id: "m-t3",
          status: "completed",
          text: "Turn 3 reply",
          images: [],
          timestamp: Date.now(),
          phase: "final_answer",
        },
      ]),
    );

    // Cold reload: session/load replays Turn 1 + Turn 2's call_dup (tool_call + tool_call_update)
    // and then cuts off BEFORE Turn 2's intermediate reasoning/reply!
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn 1 reply" },
      });
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_dup",
        name: "run_command",
        title: "run_command",
        status: "in_progress",
      });
      client.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_dup",
        status: "completed",
        content: [{ type: "content", content: { text: "payload" } }],
      });
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 4", clientMessageId: "dup-4" });
    (engine as any).clientFactory = origFactory;

    // At session/prompt start, agy dumps Turn 2's remaining items + Turn 3's items.
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Intermediate reasoning from Turn 2." },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 2 reply" },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 3 reply" },
    });
    // Then Turn 4's real answer arrives.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 4 fresh reply" },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.map((i) => ({
          type: i.type,
          text: "text" in i ? i.text : i.id,
        })),
    ).toEqual([
      { type: "userMessage", text: "Turn 4" },
      { type: "agentMessage", text: "Turn 4 fresh reply" },
    ]);
  });

  it("carries mid-entry partial text replay across the session/load -> session/prompt boundary", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    // Turn 1 has a merged agentMessage ("Part 1Part 2") followed by a reasoning + second message.
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "split-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Part 1" },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Part 2" },
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Follow-up thought after merged text." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "After merged message." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload: session/load replays only "Part 1" of "Part 1Part 2", then cuts off!
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Part 1" },
      });
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "split-2" });
    (engine as any).clientFactory = origFactory;

    // session/prompt immediately emits the remaining suffix "Part 2" + subsequent history tail!
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Part 2" },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Follow-up thought after merged text." },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "After merged message." },
    });
    // Followed by Turn 2's genuine reply.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Fresh Turn 2." },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[1]!.items.map((i) => ({
        type: i.type,
        text: "text" in i ? i.text : i.id,
      })),
    ).toEqual([
      { type: "userMessage", text: "Turn 2" },
      { type: "agentMessage", text: "Fresh Turn 2." },
    ]);
  });

  it("clears a stale pending text prefix buffer when a confirmed prior tool replay arrives mid-tail", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "buf-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Prefix A plus the rest of the first message." },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_mid",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "file content" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Tail message after tool." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "buf-2" });
    (engine as any).clientFactory = origFactory;

    // Partial historical prefix buffered at index 0, then prior tool at index 1 confirms replay!
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Prefix A" },
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_mid",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "file content" } }],
    });
    // Subsequent historical tail message must still be dropped (not fail on stale pendingBuffer).
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Tail message after tool." },
    });
    // Real Turn 2 answer arrives cleanly.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Real answer." },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[1]!.items.map((i) => ({
        type: i.type,
        text: "text" in i ? i.text : i.id,
      })),
    ).toEqual([
      { type: "userMessage", text: "Turn 2" },
      { type: "agentMessage", text: "Real answer." },
    ]);
  });

  it("merges streamed multi-chunk idle updates into one SyncedReplayItem so a single-chunk warm flush is deduplicated", async () => {
    const { engine, currentClient, thread } = await setupHarness({ advertiseResume: false });

    await engine.send(thread.id, { input: "Start async", clientMessageId: "idle-merge-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Working..." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Idle updates arrive streamed across multiple chunks (including repeated tokens).
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Async " },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "result " },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "is ready." },
    });

    expect(
      engine
        .detail(thread.id)
        .turns[1]!.items.filter((i) => i.type === "agentMessage")
        .map((i) => (i as any).text),
    ).toEqual(["Async result is ready."]);

    // Warm next turn receives the entire post-end_turn text in ONE single chunk -> must be deduplicated!
    await engine.send(thread.id, { input: "Got it?", clientMessageId: "idle-merge-2" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Async result is ready." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "All set!" },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[2]!.items.map((i) => ({
        type: i.type,
        text: "text" in i ? i.text : i.id,
      })),
    ).toEqual([
      { type: "userMessage", text: "Got it?" },
      { type: "agentMessage", text: "All set!" },
    ]);
  });
});

describe("Scenario 3: Meteora T16-T18 full-history replay guard regressions", () => {
  const makeStoredTurn = (id: string, items: any[]) => ({
    id,
    status: "completed" as const,
    startedAt: Date.now(),
    completedAt: Date.now(),
    durationMs: 10,
    progress: {
      startedAt: null,
      explanation: null,
      steps: [],
      filesChanged: 0,
      additions: 0,
      deletions: 0,
    },
    items,
  });

  it("drops out-of-order replay steps even when session/load or early updates jump ahead of earlier reasoning and messages", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    const t7Reasoning =
      "Inspecting Meteora DAMM v2 pool reserves before recalculating price impact.\n\n";
    const t7Message =
      "Pool parameters verified across active bins: fee tier 25bps, reserves balanced, ready for swap execution.";
    const t8Reasoning = "Checking live RPC latency and priority fees for Solana swap submission.";

    await engine.send(thread.id, { input: "Turn 7", clientMessageId: "ooo-7" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_102738973118547",
      name: "run_command",
      title: "check_pool",
      status: "completed",
      content: [{ type: "content", content: { text: "pool ok" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: t7Reasoning },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: t7Message },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_164169648929137",
      name: "read_file",
      title: "config.toml",
      status: "completed",
      content: [{ type: "content", content: { text: "slippage = 50" } }],
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    await engine.send(thread.id, { input: "Turn 8", clientMessageId: "ooo-8" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_507743601588250",
      name: "run_command",
      title: "check_rpc",
      status: "completed",
      content: [{ type: "content", content: { text: "rpc 18ms" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: t8Reasoning },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Swap parameters confirmed." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload: session/load replays LATER Turn 8 items first, then cuts off before Turn 7 items.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_507743601588250",
        name: "run_command",
        title: "check_rpc",
        status: "completed",
        content: [{ type: "content", content: { text: "rpc 18ms" } }],
      });
      client.update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: t8Reasoning },
      });
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    const timing = new SendTiming(0, "turns", vi.fn());
    await engine.send(thread.id, { input: "Turn 9", clientMessageId: "ooo-9" }, false, timing);
    (engine as any).clientFactory = origFactory;

    // Out-of-order replay tail: Turn 8 tool first, then earlier Turn 7 items (including chunked text
    // and trailing-\n\n-stripped reasoning), then Turn 8 short message.
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_507743601588250",
      name: "run_command",
      title: "check_rpc",
      status: "completed",
      content: [{ type: "content", content: { text: "rpc 18ms" } }],
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_102738973118547",
      name: "run_command",
      title: "check_pool",
      status: "completed",
      content: [{ type: "content", content: { text: "pool ok" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: t7Reasoning.trimEnd() },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: t7Message.slice(0, 40) },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: t7Message.slice(40) },
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_164169648929137",
      name: "read_file",
      title: "config.toml",
      status: "completed",
      content: [{ type: "content", content: { text: "slippage = 50" } }],
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Swap parameters confirmed." },
    });

    // Filtered out-of-order replay must not trigger SendTiming activity.
    expect((timing as any).observation).toBeUndefined();

    // Brand-new tool disarms the guard; live work follows cleanly.
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_new_turn9",
      name: "run_command",
      title: "execute_swap",
      status: "completed",
      content: [{ type: "content", content: { text: "tx confirmed" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Transaction landed cleanly on-chain." },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 9 completed successfully." },
    });
    expect((timing as any).observation).toBe("activity");

    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[2]!.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Turn 9" },
      { type: "tool", value: "call_new_turn9" },
      { type: "reasoning", value: "Transaction landed cleanly on-chain." },
      { type: "agentMessage", value: "Turn 9 completed successfully." },
    ]);
  });

  it("drops 100% of historical reasoning, messages, and tools in an already-damaged thread with duplicate turns and \\n\\n-merged reasoning blocks", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    await engine.send(thread.id, { input: "Init bot", clientMessageId: "dmg-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Bot initialized." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const seg1 = "Analyzing Meteora DAMM v2 position state across active liquidity ticks.";
    const seg2 = "Comparing current pool price against configured lower and upper bounds.";
    const seg3 = "Checking recent swap execution logs for partial fills or RPC timeouts.";
    const seg4 = "Verifying Jito bundle tip ceiling and remaining SOL balance for gas fees.";
    const seg5 = "Preparing concise status report with current PnL and active orders.";
    const mergedBlock = `${seg1}\n\n${seg2}\n\n${seg3}\n\n${seg4}\n\n${seg5}\n\n`;
    const m15 =
      "Текущий статус Meteora DAMM v2 бота: позиция активна, баланс в норме, ошибок исполнения транзакций за последний час нет.";

    // Seed already-damaged turns (duplicate toolCallIds + merged \n\n reasoning block).
    const stored = engine.thread(thread.id);
    stored.detail.turns.push(
      makeStoredTurn("turn-damaged-7", [
        {
          type: "tool",
          id: "call_damaged_t7",
          status: "completed",
          title: "read_logs",
          detail: "ok",
        },
        {
          type: "reasoning",
          id: "r-dmg-7",
          status: "completed",
          text: seg1,
          images: [],
          timestamp: Date.now(),
          phase: null,
        },
        {
          type: "agentMessage",
          id: "m-dmg-7",
          status: "completed",
          text: "Готово.",
          images: [],
          timestamp: Date.now(),
          phase: "final_answer",
        },
      ]),
      makeStoredTurn("turn-damaged-15", [
        {
          type: "tool",
          id: "call_damaged_t7",
          status: "completed",
          title: "read_logs",
          detail: "ok",
        },
        {
          type: "reasoning",
          id: "r-dmg-15-merged",
          status: "completed",
          text: mergedBlock,
          images: [],
          timestamp: Date.now(),
          phase: null,
        },
        {
          type: "tool",
          id: "call_damaged_t15",
          status: "completed",
          title: "check_balance",
          detail: "1.5 SOL",
        },
        {
          type: "agentMessage",
          id: "m-dmg-15",
          status: "completed",
          text: m15,
          images: [],
          timestamp: Date.now(),
          phase: "final_answer",
        },
      ]),
    );

    // Cold reload: session/load sees the late tool from Turn 15, then cuts off.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_damaged_t15",
        name: "run_command",
        title: "check_balance",
        status: "completed",
        content: [{ type: "content", content: { text: "1.5 SOL" } }],
      });
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    const timing = new SendTiming(0, "turns", vi.fn());
    await engine.send(
      thread.id,
      { input: "Проверь статус бота сейчас", clientMessageId: "dmg-16" },
      false,
      timing,
    );
    (engine as any).clientFactory = origFactory;

    // Replay dumps tools + individual segments from the \n\n-merged block (with/without trailing \n\n,
    // chunked, and multi-segment span) + old short & long replies.
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_damaged_t7",
      name: "read_logs",
      title: "read_logs",
      status: "completed",
      content: [{ type: "content", content: { text: "ok" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: seg2 },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${seg3}\n\n` },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: seg4.slice(0, 22) },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${seg4.slice(22)}\n\n` },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${seg3}\n\n${seg4}` },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${seg5}\n\n` },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_damaged_t15",
      name: "run_command",
      title: "check_balance",
      status: "completed",
      content: [{ type: "content", content: { text: "1.5 SOL" } }],
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: m15 },
    });

    expect((timing as any).observation).toBeUndefined();

    // Real Turn 16 answer (no tools!) arrives cleanly right after userMessage.
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Fresh T16 check: everything is healthy right now." },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Бот работает штатно, последняя сделка 2 минуты назад." },
    });
    expect((timing as any).observation).toBe("activity");

    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn16 = engine.detail(thread.id).turns.at(-1)!;
    expect(
      turn16.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Проверь статус бота сейчас" },
      { type: "reasoning", value: "Fresh T16 check: everything is healthy right now." },
      { type: "agentMessage", value: "Бот работает штатно, последняя сделка 2 минуты назад." },
    ]);
  });

  it("does not irreversibly disarm when an unmatched text arrives mid-replay tail before continuing priorTools and old messages", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    const reasoningA = "First historical reasoning step from earlier turn in Meteora chat.";
    const reasoningB = "Second historical reasoning step that arrives after an unmatched line.";
    const longMsg =
      "Historical detailed response from Turn 1 that must never leak into Turn 2 even after a mid-tail mismatch.";

    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "mid-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_tail_1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "a" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasoningA },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_tail_2",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "b" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasoningB },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_tail_3",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "c" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: longMsg },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => client.emit("truncatedReplay", "native-session");
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "mid-2" });
    (engine as any).clientFactory = origFactory;

    // Replay tail starts...
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_tail_1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "a" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasoningA },
    });
    // One unmatched/missed text arrives mid-tail (e.g. unrecorded post-end_turn message).
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Missed intermediate note." },
    });
    // Replay tail CONTINUES with priorTool + old reasoning + old short "OK" -> MUST be re-confirmed & dropped!
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_tail_2",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "b" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasoningB },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    });
    // Second unmatched text resets replayConfirmed=false, then a long historical reasoning WITHOUT a tool
    // re-confirms replay and drops the remaining long message!
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Another unrecorded thought." },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasoningA },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: longMsg },
    });
    // Real Turn 2 final reply.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Fresh Turn 2 reply." },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn2Items = engine.detail(thread.id).turns[1]!.items;
    expect(turn2Items.filter((i) => i.type === "tool")).toHaveLength(0);
    expect(turn2Items.map((i) => ({ type: i.type, text: "text" in i ? i.text : i.id }))).toEqual([
      { type: "userMessage", text: "Turn 2" },
      { type: "agentMessage", text: "Missed intermediate note." },
      { type: "reasoning", text: "Another unrecorded thought." },
      { type: "agentMessage", text: "Fresh Turn 2 reply." },
    ]);
  });

  it("tracks short-reply budgets across observeReplay so real «Готово.» passes both with and without replay", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    // Turn 1 & Turn 2 both end with short "Готово."
    await engine.send(thread.id, { input: "Step 1", clientMessageId: "short-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_short_1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "1" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    await engine.send(thread.id, { input: "Step 2", clientMessageId: "short-2" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_short_2",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "2" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Case A: 0-frame session/load (unconfirmed replay), tool-less Turn 3 replies "Готово." -> passes.
    currentClient().close();
    await engine.send(thread.id, { input: "Step 3", clientMessageId: "short-3" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.detail(thread.id).turns[2]!.items.map((i) => (i as any).text)).toEqual([
      "Step 3",
      "Готово.",
    ]);

    // Case B: session/load observes 1 of the 3 prior "Готово." and emits truncatedReplay -> budget is 2.
    // Turn 4 receives priorTool + 2 leaked "Готово." + 1 genuine "Готово." (no tools!).
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const coldPartial = new ReplayFakeAcp(false);
    coldPartial.onLoad = (client) => {
      client.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Готово." },
      });
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(coldPartial);
      return coldPartial as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Step 4", clientMessageId: "short-4" });
    (engine as any).clientFactory = origFactory;

    coldPartial.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_short_2",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "2" } }],
    });
    coldPartial.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    coldPartial.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    // 3rd "Готово." exceeds remaining budget (2) -> real Turn 4 answer!
    coldPartial.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    coldPartial.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[3]!.items.map((i) => ({
        type: i.type,
        value: "text" in i ? i.text : i.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Step 4" },
      { type: "agentMessage", value: "Готово." },
    ]);

    // Case C: session/load observes ALL 4 prior "Готово." -> remaining budget is 0 even with truncatedReplay.
    coldPartial.close();
    const coldAllObserved = new ReplayFakeAcp(false);
    coldAllObserved.onLoad = (client) => {
      for (let i = 0; i < 4; i++) {
        client.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Готово." },
        });
      }
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(coldAllObserved);
      return coldAllObserved as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Step 5", clientMessageId: "short-5" });
    (engine as any).clientFactory = origFactory;

    coldAllObserved.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    coldAllObserved.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns[4]!.items.map((i) => (i as any).text)).toEqual([
      "Step 5",
      "Готово.",
    ]);
  });

  it("matches multi-chunk replay across shared prefixes, flushes on divergence and end_turn, and disarms on tool-less turn finish", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    const long1 =
      "Отчёт по Meteora DAMM v2: пул проверен, комиссии в норме, состояние стабильное и без ошибок.";
    const long2 =
      "Отчёт по Meteora DAMM v2: пул проверен, комиссии в норме, состояние стабильное и без ошибок. Дополнительно обновлена конфигурация.";

    await engine.send(thread.id, { input: "Report 1", clientMessageId: "pfx-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: long1 },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    await engine.send(thread.id, { input: "Report 2", clientMessageId: "pfx-2" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: long2 },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload (0-frame session/load): replay sends long2 in 3 chunks (colliding with long1's prefix!),
    // then real Turn 3 streams a prefix that diverges.
    currentClient().close();
    await engine.send(thread.id, { input: "Report 3", clientMessageId: "pfx-3" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Отчёт по Meteora DAMM v2: " },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "пул проверен, комиссии в норме, состояние стабильное и без ошибок. ",
      },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Дополнительно обновлена конфигурация." },
    });
    // Real diverging Turn 3 reply (no tools!).
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Отчёт по Meteora " },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "DAMM v2 обновлён по новым метрикам." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns[2]!.items.map((i) => (i as any).text)).toEqual([
      "Report 3",
      "Отчёт по Meteora DAMM v2 обновлён по новым метрикам.",
    ]);

    // Cold reload with truncatedReplay: tool-less Turn 4 ends as a strict prefix right at end_turn.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => client.emit("truncatedReplay", "native-session");
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Short prefix", clientMessageId: "pfx-4" });
    (engine as any).clientFactory = origFactory;

    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Отчёт по Meteora" },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns[3]!.items.map((i) => (i as any).text)).toEqual([
      "Short prefix",
      "Отчёт по Meteora",
    ]);

    // Turn 5 on the SAME warm client (no session/load): guard was disarmed on Turn 4 finish,
    // so repeating long1 verbatim on a tool-less turn passes through intact.
    await engine.send(thread.id, { input: "Repeat report 1", clientMessageId: "pfx-5" });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: long1 },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(engine.detail(thread.id).turns[4]!.items.map((i) => (i as any).text)).toEqual([
      "Repeat report 1",
      long1,
    ]);
  });
});

describe("Scenario 4: Replay guard leak regressions (unrecorded tools, observedLoadToolIds, steer-split & multi-paragraph reasoning)", () => {
  it("keeps history replay guard armed across an unrecorded historical tool_call (failed/completed) so subsequent old reasoning/messages drop while real short and long replies pass", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    const r1 =
      "Inspecting Solana pool state and recent arbitrage routes across Raydium and Meteora.";
    const r2 = "Cross-checking wallet balances, Jito bundle tips, and recent failed transactions.";
    const r3 = "Verifying priority fee schedule before composing the final research summary.";
    const oldLongReply =
      "Полный отчёт по исследованию Solana (Turn 295): проверены пулы ликвидности, комиссии, проскальзывание и задержки RPC — критических отклонений нет.";

    // Turn 1: establishes priorTools, multiple reasoning blocks, short reply + long reply.
    await engine.send(thread.id, { input: "Turn 295", clientMessageId: "unrec-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_known_295_a",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "config ok" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: r1 },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_known_295_b",
      name: "run_command",
      title: "check_rpc",
      status: "completed",
      content: [{ type: "content", content: { text: "14ms" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: r2 },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_known_295_c",
      name: "run_command",
      title: "check_fees",
      status: "completed",
      content: [{ type: "content", content: { text: "5000 microlamports" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: r3 },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: oldLongReply },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Turn 2: establishes a historical short reply "Готово."
    await engine.send(thread.id, { input: "Confirm", clientMessageId: "unrec-2" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload: Turn 296 starts after session/load cutoff.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 296", clientMessageId: "unrec-3" });
    (engine as any).clientFactory = origFactory;

    // 1) Unrecorded failed post-end_turn tool_call (never persisted in state.json) arrives first!
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_377278847474874226",
      name: "read_file",
      title: "read_file",
      status: "in_progress",
    });
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_377278847474874226",
      status: "failed",
      content: [{ type: "content", content: { text: "interrupted on restart" } }],
    });

    // 2) Replay tail continues with priorTools + single & multi-block historical reasoning + old 4KB-style reply!
    // None of these historical blocks may leak into Turn 296.
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_known_295_a",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "config ok" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: r1 },
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_known_295_b",
      name: "run_command",
      title: "check_rpc",
      status: "completed",
      content: [{ type: "content", content: { text: "14ms" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${r2}\n\n${r3}` },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: oldLongReply },
    });

    // 3) Second unrecorded completed tool mid-tail + orphan tool_call_update (never had a tool_call in this turn).
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_unrecorded_completed_mid",
      name: "read_file",
      title: "read_file",
      status: "completed",
      content: [{ type: "content", content: { text: "mid" } }],
    });
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_orphan_unrecorded_update",
      status: "failed",
      content: [{ type: "content", content: { text: "orphan failure" } }],
    });
    // Another historical long reply after the second unrecorded tool must STILL be dropped!
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: oldLongReply },
    });

    // 4) Real Turn 296 tool + real SHORT reply "Готово." (must NOT be suppressed!) + real LONG reply.
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_live_296",
      name: "run_command",
      title: "live_check",
      status: "in_progress",
    });
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_live_296",
      status: "completed",
      content: [{ type: "content", content: { text: "live ok" } }],
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Готово." },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Fresh Turn 296 reasoning after live tool check." },
    });
    const freshLongReply =
      "Свежий подробный ответ для Turn 296: проверка актуального состояния выполнена успешно, все показатели в норме и задержек нет.";
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: freshLongReply },
    });

    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn296 = engine.detail(thread.id).turns[2]!;
    expect(
      turn296.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Turn 296" },
      { type: "tool", value: "call_377278847474874226" },
      { type: "tool", value: "call_unrecorded_completed_mid" },
      { type: "tool", value: "call_live_296" },
      { type: "agentMessage", value: "Готово." },
      { type: "reasoning", value: "Fresh Turn 296 reasoning after live tool check." },
      { type: "agentMessage", value: freshLongReply },
    ]);
  });

  it("drops tool_call and tool_call_update for unrecorded toolCallIds observed during session/load replaying both while idle and during the active turn", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    const histReasoning = "Historical Turn 1 reasoning that must not leak after observed tool.";
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "obs-1" });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: histReasoning },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 done." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Cold reload: during session/load (this.replaying), agy emits an unrecorded tool_call
    // ("call_obs_unrecorded") that was NEVER persisted in state.json.
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_obs_unrecorded",
        name: "read_file",
        title: "read_file",
        status: "in_progress",
      });
    };
    const origRequest = cold.request.bind(cold);
    cold.request = async (method: string, params: any) => {
      const res = await origRequest(method, params);
      if (method === "session/load") {
        // Right after session/load resolves while idle (!inActiveTurn, before dispatch/beginTurn),
        // agy emits a straggler tool_call_update for the observed unrecorded tool AND another
        // unrecorded straggler tool_call ("call_idle_straggler"). Neither may create a phantom turn!
        queueMicrotask(() => {
          cold.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_obs_unrecorded",
            status: "failed",
            content: [{ type: "content", content: { text: "idle straggler update" } }],
          });
          cold.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_idle_straggler",
            name: "read_file",
            title: "read_file",
            status: "in_progress",
          });
        });
      }
      return res;
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    const timing = new SendTiming(0, "turns", vi.fn());
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "obs-2" }, false, timing);
    (engine as any).clientFactory = origFactory;

    // Now inside the active Turn 2, agy emits tool_call_update for both observed unrecorded tools
    // plus historical reasoning + short historical reply -> ALL must be dropped!
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_obs_unrecorded",
      status: "failed",
      content: [{ type: "content", content: { text: "failed after restart" } }],
    });
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_idle_straggler",
      status: "completed",
      content: [{ type: "content", content: { text: "straggler finished" } }],
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: histReasoning },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 done." },
    });

    expect((timing as any).observation).toBeUndefined();

    // Real Turn 2 response arrives cleanly.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Fresh Turn 2 answer." },
    });
    expect((timing as any).observation).toBe("activity");

    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // No phantom background turn was created, and Turn 2 has zero leaked tools or old text.
    const turns = engine.detail(thread.id).turns;
    expect(turns).toHaveLength(2);
    expect(
      turns[1]!.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Turn 2" },
      { type: "agentMessage", value: "Fresh Turn 2 answer." },
    ]);
  });

  it("drops steer-split reasoning/agentMessage concatenations and cross-item multi-paragraph reasoning (single-chunk and streamed) without losing live reasoning", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    // Turn 1: user steers mid-reasoning AND mid-agentMessage!
    const reasonPartA = "Checking PumpSwap pool reserves ";
    const reasonPartB = "and comparing against Raydium CLMM quotes across recent slots.";
    const reasonOtherHeading = "**Summary**";
    const reasonOtherBody =
      "Calculating net spread after Jito priority fees and AMM protocol fees.";
    const msgPartA = "Первая половина ответа по пулам PumpSwap с расчётом ";
    const msgPartB = "текущей ликвидности, проскальзывания и комиссий за последние десять минут.";

    await engine.send(thread.id, { input: "Analyze PumpSwap", clientMessageId: "steer-1" });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasonPartA },
    });
    // Steer arrives while reasoning is streaming -> splits PLANNER_RESPONSE.thinking across userMessage!
    await engine.send(thread.id, { input: "Also check fees", clientMessageId: "steer-1b" });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasonPartB },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_pumpswap_1",
      name: "run_command",
      title: "check_fees",
      status: "completed",
      content: [{ type: "content", content: { text: "0.25%" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${reasonOtherHeading}\n\n${reasonOtherBody}` },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: msgPartA },
    });
    // Steer mid-agentMessage splits a long reply into two <80-char agentMessage items.
    await engine.send(thread.id, { input: "Add slippage too", clientMessageId: "steer-1c" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: msgPartB },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Verify state.json actually contains split reasoning and split agentMessage items.
    const turn1Items = engine.detail(thread.id).turns[0]!.items;
    expect(turn1Items.filter((i) => i.type === "reasoning")).toHaveLength(3);
    expect(turn1Items.filter((i) => i.type === "agentMessage")).toHaveLength(2);

    // Cold reload -> Turn 2 receives:
    // 1) steer-concatenated reasoning (A + B) as ONE chunk
    // 2) steer-concatenated reasoning (A + B) streamed in 2 pieces
    // 3) cross-item multi-paragraph reasoning: (A + B) + \n\n + heading + \n\n + body in ONE chunk
    // 4) cross-item multi-paragraph reasoning streamed across chunk boundaries
    // 5) steer-concatenated agentMessage (msgPartA + msgPartB) as ONE chunk
    // 6) live reasoning that starts with a historical paragraph/heading and then diverges -> MUST flush cleanly!
    // 7) live reasoning consisting only of short headings -> MUST NOT be dropped!
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => client.emit("truncatedReplay", "native-session");
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    const timing = new SendTiming(0, "turns", vi.fn());
    await engine.send(
      thread.id,
      { input: "Next check", clientMessageId: "steer-2" },
      false,
      timing,
    );
    (engine as any).clientFactory = origFactory;

    // 1) Steer-merged reasoning in one chunk
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${reasonPartA}${reasonPartB}` },
    });
    // 2) Steer-merged reasoning streamed in two chunks split at a different offset
    const fullSteered = `${reasonPartA}${reasonPartB}`;
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: fullSteered.slice(0, 20) },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: fullSteered.slice(20) },
    });
    // 3) Cross-item multi-paragraph reasoning (including short heading "**Summary**") in one chunk
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: {
        type: "text",
        text: `${fullSteered}\n\n${reasonOtherHeading}\n\n${reasonOtherBody}`,
      },
    });
    // 4) Cross-item multi-paragraph reasoning streamed across paragraph boundaries
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: fullSteered.slice(0, 15) },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: {
        type: "text",
        text: `${fullSteered.slice(15)}\n\n${reasonOtherBody.slice(0, 25)}`,
      },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasonOtherBody.slice(25) },
    });
    // 5) Steer-merged agentMessage in one chunk
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `${msgPartA}${msgPartB}` },
    });

    expect((timing as any).observation).toBeUndefined();

    // 6) Live reasoning that begins with historical heading "**Summary**\n\n" and diverges -> must flush intact!
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${reasonOtherHeading}\n\n` },
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Fresh Turn 2 analysis: live spread is now 0.42%." },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Новый спред составляет 0.42%." },
    });

    expect((timing as any).observation).toBe("activity");

    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn2 = engine.detail(thread.id).turns[1]!;
    expect(
      turn2.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Next check" },
      {
        type: "reasoning",
        value: `${reasonOtherHeading}\n\nFresh Turn 2 analysis: live spread is now 0.42%.`,
      },
      { type: "agentMessage", value: "Новый спред составляет 0.42%." },
    ]);

    // Turn 3: carryover across session/load -> session/prompt mid-paragraph on a cross-item
    // multi-paragraph reasoning block, plus verifying short-heading-only live pairs are NOT dropped.
    cold.close();
    const coldCarry = new ReplayFakeAcp(false);
    coldCarry.onLoad = (client) => {
      client.update({
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: `${fullSteered}\n\n${reasonOtherBody.slice(0, 22)}`,
        },
      });
    };
    (engine as any).clientFactory = () => {
      clients.push(coldCarry);
      return coldCarry as unknown as AcpClient;
    };
    await engine.send(thread.id, { input: "Turn 3", clientMessageId: "steer-3" });
    (engine as any).clientFactory = origFactory;

    // Carryover suffix finishes the cross-item multi-paragraph reasoning -> dropped!
    coldCarry.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: reasonOtherBody.slice(22) },
    });
    // Live reasoning consisting of only short headings (< PASSIVE_REASONING_MIN_LEN each)
    // must NOT be falsely suppressed by multi-paragraph reasoning matching.
    coldCarry.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `${reasonOtherHeading}\n\n${reasonOtherHeading}` },
    });
    coldCarry.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 3 ok." },
    });
    coldCarry.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    expect(
      engine.detail(thread.id).turns[2]!.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Turn 3" },
      { type: "reasoning", value: `${reasonOtherHeading}\n\n${reasonOtherHeading}` },
      { type: "agentMessage", value: "Turn 3 ok." },
    ]);
  });

  it("protects async nonBlocking cold-load dispatches (warm root ACP path) from replay leaks", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
      rootWorkingAcp: true,
      engineOptions: { rootIdleReleaseMs: 0 },
    });

    const oldReasoning =
      "Root ACP Turn 1 reasoning block that must be filtered on cold background dispatch.";
    const oldReply =
      "Подробный ответ Turn 1 в режиме rootWorkingAcp, который не должен повторно появиться в Turn 2 после холодного session/load.";

    await engine.send(thread.id, { input: "Root Turn 1", clientMessageId: "root-1" });
    currentClient().update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: oldReasoning },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: oldReply },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Wait for rootIdleReleaseMs=0 to release the root ACP client so Turn 2 hits cold startBackgroundDispatch.
    await vi.waitFor(() => expect((engine as any).clients.size).toBe(0));

    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = (client) => {
      client.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_root_obs_unrec",
        name: "read_file",
        title: "read_file",
        status: "in_progress",
      });
      client.emit("truncatedReplay", "native-session");
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    await engine.send(
      thread.id,
      { input: "Root Turn 2", clientMessageId: "root-2" },
      true,
      undefined,
      { nonBlocking: true },
    );
    await vi.waitFor(() => expect(cold.pending).toHaveLength(1));
    (engine as any).clientFactory = origFactory;

    // Replay tail arrives on the cold-dispatched turn: observed unrecorded tool + unrecorded tool + old text.
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_root_obs_unrec",
      status: "failed",
      content: [{ type: "content", content: { text: "aborted" } }],
    });
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_root_unrec_2",
      name: "read_file",
      title: "read_file",
      status: "failed",
    });
    cold.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: oldReasoning },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: oldReply },
    });
    // Real Turn 2 answer.
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Root Turn 2 fresh answer." },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn2 = engine.detail(thread.id).turns[1]!;
    expect(
      turn2.items.map((item) => ({
        type: item.type,
        value: "text" in item ? item.text : item.id,
      })),
    ).toEqual([
      { type: "userMessage", value: "Root Turn 2" },
      { type: "tool", value: "call_root_unrec_2" },
      { type: "agentMessage", value: "Root Turn 2 fresh answer." },
    ]);
  });

  it("restores update_steps (with JSON-string args.steps) and toolSummary run_command from transcript.jsonl and deduplicates warm replay", async () => {
    const { engine, currentClient, thread, config } = await setupHarness({
      advertiseResume: false,
    });

    await engine.send(thread.id, { input: "Run background job", clientMessageId: "tr-steps-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_bg_tr",
      name: "run_command",
      title: "bg job",
      status: "completed",
      content: [{ type: "content", content: { text: "Tool is running as a background task" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Started background work..." },
    });

    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-25T10:00:00Z",
        content: "Run background job",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T10:00:01Z",
        content: "Started background work...",
      },
    ]);
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    await vi.waitFor(() => expect(engine.thread(thread.id).transcriptStepIndex).toBe(2));

    // Background completion writes update_steps (JSON string in args.steps) and run_command (JSON string args with toolSummary)
    await writeTranscript(config.nativeDir, "native-session", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-25T10:00:00Z",
        content: "Run background job",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T10:00:01Z",
        content: "Started background work...",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T10:00:20Z",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Collect logs", status: "done" },
                { title: "Verify deployment", status: "in_progress" },
              ]),
            },
          },
          {
            name: "run_command",
            args: JSON.stringify({
              CommandLine: "systemctl status demo\necho ok",
              toolSummary: "Check demo service status",
            }),
          },
        ],
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T10:00:25Z",
        tool_calls: [
          {
            name: "update_steps",
            args: JSON.stringify({
              steps: JSON.stringify([
                { title: "Collect logs", status: "done" },
                { title: "Verify deployment", status: "done" },
              ]),
            }),
          },
        ],
        content: "Background verification complete.",
      },
    ]);

    await vi.waitFor(() => expect(engine.detail(thread.id).turns).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        engine
          .detail(thread.id)
          .turns[1]!.items.some(
            (i) => i.type === "agentMessage" && i.text === "Background verification complete.",
          ),
      ).toBe(true),
    );

    const bgTurn = engine.detail(thread.id).turns[1]!;
    const bgChecklists = bgTurn.items.filter((i) => i.type === "planChecklist");
    expect(bgChecklists).toHaveLength(1);
    expect(bgChecklists[0]).toMatchObject({
      type: "planChecklist",
      id: `${bgTurn.id}:plan`,
      status: "completed",
      steps: [
        { step: "Collect logs", status: "completed" },
        { step: "Verify deployment", status: "completed" },
      ],
    });
    expect(bgTurn.progress.steps).toEqual([
      { step: "Collect logs", status: "completed" },
      { step: "Verify deployment", status: "completed" },
    ]);
    const bgTools = bgTurn.items.filter((i) => i.type === "tool");
    expect(bgTools).toHaveLength(1);
    expect(bgTools[0]).toMatchObject({
      type: "tool",
      title: "Check demo service status",
    });
    expect((bgTools[0] as any).detail).toContain("systemctl status demo\necho ok");

    // Next turn on warm client: flushing already-synced update_steps & run_command must be dropped!
    await engine.send(thread.id, { input: "Follow up", clientMessageId: "tr-steps-2" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "warm_steps_1",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Collect logs", status: "done" },
          { title: "Verify deployment", status: "in_progress" },
        ],
      },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "warm_cmd_1",
      name: "run_command",
      title: "systemctl status demo\necho ok",
      status: "completed",
      rawInput: {
        CommandLine: "systemctl status demo\necho ok",
        toolSummary: "Check demo service status",
      },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "warm_steps_2",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Collect logs", status: "done" },
          { title: "Verify deployment", status: "done" },
        ],
      },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Background verification complete." },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Fresh follow-up reply." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn3 = engine.detail(thread.id).turns[2]!;
    expect(turn3.items.filter((i) => i.type === "planChecklist")).toHaveLength(0);
    expect(turn3.items.filter((i) => i.type === "tool")).toHaveLength(0);
    expect(turn3.progress.steps).toEqual([]);
    expect(
      turn3.items.filter((i) => i.type === "agentMessage").map((i) => (i as any).text),
    ).toEqual(["Fresh follow-up reply."]);
  });

  it("preserves SessionReplayGuard matching for toolSummary run_command and drops replayed update_steps after session/load cutoff", async () => {
    const { engine, clients, currentClient, thread } = await setupHarness({
      advertiseResume: false,
    });

    // Turn 1 uses both update_steps and a run_command with toolSummary
    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "rg-plan-1" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_steps_t1",
      name: "update_steps",
      title: "Run update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Step A", status: "done" },
          { title: "Step B", status: "done" },
        ],
      },
    });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "call_cmd_t1",
      name: "run_command",
      title: "Run echo line1\necho line2",
      status: "in_progress",
      rawInput: {
        CommandLine: "echo line1\necho line2",
        toolSummary: "Print greeting lines",
      },
      content: [{ type: "content", content: { text: "line1" } }],
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 finished." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));

    const turn1Tool = engine.detail(thread.id).turns[0]!.items.find((i) => i.id === "call_cmd_t1");
    expect(turn1Tool).toMatchObject({
      type: "tool",
      title: "Print greeting lines",
    });

    // Cold reload where session/load cuts off before Turn 1's tools
    currentClient().close();
    const origFactory = (engine as any).clientFactory;
    const cold = new ReplayFakeAcp(false);
    cold.onLoad = () => {
      // Cutoff before Turn 1 tools
    };
    (engine as any).clientFactory = () => {
      clients.push(cold);
      return cold as unknown as AcpClient;
    };

    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "rg-plan-2" });
    (engine as any).clientFactory = origFactory;

    // Replay Turn 1's update_steps -> must be dropped (not leak into Turn 2)
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_steps_t1",
      name: "update_steps",
      title: "Run update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Step A", status: "done" },
          { title: "Step B", status: "done" },
        ],
      },
    });
    // Replay Turn 1's run_command with same content -> must be dropped, not duplicated or spuriously updated
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_cmd_t1",
      name: "run_command",
      title: "Run echo line1\necho line2",
      status: "completed",
      rawInput: {
        CommandLine: "echo line1\necho line2",
        toolSummary: "Print greeting lines",
      },
      content: [{ type: "content", content: { text: "line1" } }],
    });
    // Late progress update with new output for prior Turn 1 run_command -> updates prior tool in place and keeps readable title
    cold.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_cmd_t1",
      status: "completed",
      content: [{ type: "content", content: { text: "line1\nline2" } }],
    });
    // Fresh Turn 2 update_steps and reply
    cold.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_steps_t2",
      name: "update_steps",
      title: "Run update_steps",
      status: "in_progress",
      rawInput: {
        steps: [{ title: "Turn 2 step", status: "in_progress" }],
      },
    });
    cold.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 2 answer." },
    });
    cold.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const updatedTurn1Tool = engine
      .detail(thread.id)
      .turns[0]!.items.find((i) => i.id === "call_cmd_t1");
    expect(updatedTurn1Tool).toMatchObject({
      type: "tool",
      title: "Print greeting lines",
      status: "completed",
    });
    expect((updatedTurn1Tool as any).detail).toContain("line1\nline2");

    const turn2 = engine.detail(thread.id).turns[1]!;
    expect(turn2.items.filter((i) => i.type === "tool")).toHaveLength(0);
    expect(turn2.items.filter((i) => i.type === "planChecklist")).toHaveLength(1);
    expect(turn2.items.find((i) => i.type === "planChecklist")).toMatchObject({
      status: "completed",
      steps: [{ step: "Turn 2 step", status: "inProgress" }],
    });
  });

  it("handles idle update_steps without creating junk tool items and drops warm flush on next turn", async () => {
    const { engine, currentClient, thread } = await setupHarness({ advertiseResume: false });

    await engine.send(thread.id, { input: "Turn 1", clientMessageId: "idle-steps-1" });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 1 done." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Idle update_steps arrives between turns
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "idle_steps_call",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [{ title: "Background step", status: "done" }],
      },
    });
    const bgTurn = engine.detail(thread.id).turns[1]!;
    expect(bgTurn.items.filter((i) => i.type === "tool")).toHaveLength(0);
    expect(bgTurn.items.filter((i) => i.type === "planChecklist")).toHaveLength(1);
    expect(bgTurn.items.find((i) => i.type === "planChecklist")).toMatchObject({
      status: "completed",
      steps: [{ step: "Background step", status: "completed" }],
    });

    // Warm flush of the idle update_steps on Turn 2 is dropped cleanly
    await engine.send(thread.id, { input: "Turn 2", clientMessageId: "idle-steps-2" });
    currentClient().update({
      sessionUpdate: "tool_call",
      toolCallId: "idle_steps_call",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [{ title: "Background step", status: "done" }],
      },
    });
    currentClient().update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Turn 2 done." },
    });
    currentClient().pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const turn2 = engine.detail(thread.id).turns[2]!;
    expect(turn2.items.filter((i) => i.type === "planChecklist")).toHaveLength(0);
    expect(turn2.items.filter((i) => i.type === "tool")).toHaveLength(0);
  });
});
