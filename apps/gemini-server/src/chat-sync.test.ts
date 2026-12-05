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
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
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
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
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
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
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
