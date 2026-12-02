import { buildApp } from "./app";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blankDraft, Engine, type EngineOptions } from "./engine";
import { paths } from "./config";
import type { AcpClient } from "./acp";
import { SendTiming } from "./send-timing";
import { readJson, writeJsonAtomic, writeSerializedJsonAtomic } from "../../claude-server/src/io";

class FakeAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{ resolve(value: any): void; reject(error: Error): void }> = [];
  model = "gemini";
  async start() {
    return { protocolVersion: 1 };
  }
  request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/prompt")
      return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    if (method === "session/set_config_option") this.model = params.value;
    return Promise.resolve({
      sessionId: "native-session",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: this.model,
          options: [
            { value: "gemini", name: "Gemini" },
            { value: "fast", name: "Fast" },
          ],
        },
      ],
    });
  }
  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }
  close() {
    this.emit("disconnected");
  }
  update(update: any) {
    this.emit("notification", "session/update", { sessionId: "native-session", update });
  }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup(options?: EngineOptions) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });
  const fake = new FakeAcp();
  const engine = new Engine(config, () => fake as unknown as AcpClient, options);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const project = await engine.addProject(root);
  const { thread } = await engine.createThread(project.id, "creation");
  return { engine, fake, thread, project, root, config };
}

describe("Gemini send timing", () => {
  it("cleans up an unanswered observation after 60 seconds and reports only once", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const records = vi.fn();
      const cleanup = vi.fn();
      const timing = new SendTiming(0, "turns", records);
      timing.validate();
      timing.promptStarted();
      timing.watch(cleanup);
      timing.response(20, 200);
      timing.handlerFinished();
      vi.advanceTimersByTime(59_999);
      expect(records).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      timing.update(true);
      timing.stop("ended");
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(records).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          observation: "timeout",
          observedMs: 60_000,
          firstUpdateMs: undefined,
        }),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports slow ACP activity after HTTP finish and keeps an earlier metadata update distinct", async () => {
    const { engine, fake, config, thread, root } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const records = vi.fn();
    engine.on("sendTiming", records);
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/turns`,
      headers: { authorization: `Bearer ${config.token}` },
      payload: { input: "private-message", clientMessageId: "private-client-id" },
    });
    expect(response.statusCode).toBe(200);
    fake.update({ sessionUpdate: "session_info_update", title: "private-title" });
    expect(records).not.toHaveBeenCalled();
    await delay(1_050);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "private-output" },
    });
    expect(records).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "gemini.send.timing",
        id: expect.stringMatching(/^[a-f0-9-]{36}$/),
        route: "turns",
        status: 200,
        client: "cold",
        session: "new",
        phasesMs: expect.objectContaining({
          acquisition: expect.any(Number),
          initialize: expect.any(Number),
          sessionLoad: expect.any(Number),
          sessionSave: expect.any(Number),
          settings: expect.any(Number),
          queueSave: expect.any(Number),
          dispatchSave: expect.any(Number),
        }),
        observation: "activity",
      }),
    );
    const record = records.mock.calls[0]![0];
    expect(record.promptAtMs).toBeLessThanOrEqual(record.httpMs);
    expect(record.firstUpdateMs).toBeLessThan(1_000);
    expect(record.observedMs).toBeGreaterThanOrEqual(1_000);
    const serialized = JSON.stringify(record);
    for (const value of ["private-", root, config.token, thread.id, "native-session"])
      expect(serialized).not.toContain(value);
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(records).toHaveBeenCalledTimes(1);
  });

  it("marks an overlap without attaching the shared ACP stream to either steer or a deferred queue entry", async () => {
    const { engine, fake, config, thread } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const records = vi.fn();
    engine.on("sendTiming", records);
    const send = (route: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/${route}`,
        headers: { authorization: `Bearer ${config.token}` },
        payload: { input: route, clientMessageId: route },
      });

    expect((await send("turns")).statusCode).toBe(200);
    expect((await send("queue")).json()).toMatchObject({ status: "queued" });
    expect(fake.pending).toHaveLength(1);
    await delay(1_050);
    expect((await send("steer")).statusCode).toBe(200);
    expect(fake.pending).toHaveLength(2);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "shared" },
    });
    expect(records).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        route: "turns",
        observation: "overlap",
        firstUpdateMs: undefined,
      }),
    );
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    fake.pending[1]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(fake.pending).toHaveLength(3));
    expect(records).toHaveBeenCalledTimes(1);
  });

  it("reports a slow failed persistence phase and never hands that prompt to ACP", async () => {
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, config, thread } = await setup({ writeState });
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const records = vi.fn();
    engine.on("sendTiming", records);
    writeState.mockImplementation(async (path, json) => {
      const state = JSON.parse(json) as Engine["data"];
      if (state.threads[thread.id]?.detail.queuedMessages[0]?.status === "dispatching") {
        await delay(1_050);
        throw new Error("private-storage-error");
      }
      await writeSerializedJsonAtomic(path, json);
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/turns`,
      headers: { authorization: `Bearer ${config.token}` },
      payload: { input: "failed-write" },
    });
    expect(response.statusCode).toBe(500);
    expect(fake.pending).toHaveLength(0);
    expect(records).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: 500,
        promptAtMs: undefined,
        phasesMs: expect.objectContaining({ dispatchSave: expect.any(Number) }),
      }),
    );
    expect(records.mock.calls[0]![0].phasesMs.dispatchSave).toBeGreaterThanOrEqual(1_000);
    expect(JSON.stringify(records.mock.calls)).not.toContain("private-storage-error");
  });
});

describe("Gemini state persistence", () => {
  it("shares the next snapshot across overlapping saves and waits for it during close", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, config } = await setup({ writeState });
    const path = join(config.stateDir, "state.json");
    writeState.mockClear();
    writeState
      .mockImplementationOnce(async (path, value) => {
        await first.promise;
        await writeSerializedJsonAtomic(path, value);
      })
      .mockImplementationOnce(async (path, value) => {
        await second.promise;
        await writeSerializedJsonAtomic(path, value);
      });

    try {
      engine.data.permissionVersion = 2;
      const active = engine.save();
      await vi.waitFor(() => expect(writeState).toHaveBeenCalledTimes(1));
      engine.data.permissionVersion = 3;
      const pending = engine.save();
      engine.data.permissionVersion = 4;
      engine.data.language = "en";
      const later = engine.save();
      const flush = vi.spyOn(engine, "save");
      const closing = engine.close();
      const pendingCommitted = vi.fn();
      const laterCommitted = vi.fn();
      const closed = vi.fn();
      const committed = Promise.all([
        pending.then(pendingCommitted),
        later.then(laterCommitted),
        closing.then(closed),
      ]);
      await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());

      first.resolve();
      await active;
      await vi.waitFor(() => expect(writeState).toHaveBeenCalledTimes(2));
      expect(await readJson(path)).toMatchObject({ version: 1, permissionVersion: 2 });
      expect(pendingCommitted).not.toHaveBeenCalled();
      expect(laterCommitted).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();

      second.resolve();
      await committed;
      expect(writeState).toHaveBeenCalledTimes(2);
      expect(await readJson(path)).toMatchObject({
        version: 1,
        permissionVersion: 4,
        language: "en",
        uiLanguage: "en",
      });
    } finally {
      first.resolve();
      second.resolve();
    }
  });

  it("rejects each waiter for a failed snapshot and writes newer state afterward", async () => {
    const blocked = Promise.withResolvers<void>();
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, config } = await setup({ writeState });
    const error = new Error("state write failed");
    writeState.mockClear();
    writeState.mockImplementationOnce(() => blocked.promise);

    try {
      const active = engine.save();
      const first = expect(active).rejects.toBe(error);
      const second = expect(engine.save()).rejects.toBe(error);
      await vi.waitFor(() => expect(writeState).toHaveBeenCalledTimes(1));
      const path = join(config.stateDir, "state.json");
      expect(await readJson(path)).toMatchObject({ permissionVersion: 1 });
      engine.data.permissionVersion = 5;
      const pending = engine.save();
      blocked.reject(error);
      await Promise.all([first, second, pending]);
      expect(writeState).toHaveBeenCalledTimes(2);
      expect(await readJson(path)).toMatchObject({ permissionVersion: 5 });
    } finally {
      blocked.resolve();
    }
  });

  it("starts a turn when /turns retries a failed queue write and deduplicates concurrent repeats", async () => {
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, config, thread } = await setup({ writeState });
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    writeState.mockImplementation(async (path, value) => {
      if ((JSON.parse(value) as Engine["data"]).threads[thread.id]?.detail.queuedMessages.length) {
        writeState.mockImplementation(writeSerializedJsonAtomic);
        throw new Error("queue write failed");
      }
      await writeSerializedJsonAtomic(path, value);
    });
    const send = () =>
      app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/turns`,
        headers: { authorization: `Bearer ${config.token}` },
        payload: { input: "retry normally", clientMessageId: "retry-turn" },
      });

    expect((await send()).statusCode).toBe(500);
    expect(fake.pending).toHaveLength(0);
    const [first, repeat] = await Promise.all([send(), send()]);
    expect(first.statusCode).toBe(200);
    expect(repeat.statusCode).toBe(200);
    expect(first.json().turnId).toEqual(expect.any(String));
    expect(repeat.json()).toEqual(first.json());
    expect(fake.pending).toHaveLength(1);
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);
  });

  it("saves a new native binding but skips the extra write when reloading unchanged metadata", async () => {
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, thread } = await setup({ writeState });
    writeState.mockClear();
    await engine.send(thread.id, { input: "first" });
    expect(writeState).toHaveBeenCalledTimes(3);

    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await engine.save();
    await engine.resetConnection();
    writeState.mockClear();

    await engine.send(thread.id, { input: "second" });
    expect(fake.calls.filter(({ method }) => method === "session/load")).toHaveLength(1);
    expect(writeState).toHaveBeenCalledTimes(2);
    expect(fake.pending).toHaveLength(2);
  });

  it("retries an explicit queue write without sending while a chat is busy", async () => {
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, config, thread } = await setup({ writeState });
    await engine.send(thread.id, { input: "first", clientMessageId: "first" });
    const queued = { input: "wait for first", clientMessageId: "queued-retry" };
    writeState.mockRejectedValueOnce(new Error("queue write failed"));
    await expect(engine.send(thread.id, queued, true)).rejects.toThrow("queue write failed");
    await expect(engine.send(thread.id, queued, true)).resolves.toMatchObject({ status: "queued" });
    await engine.send(thread.id, queued, true);

    const saved = (await readJson<Engine["data"]>(join(config.stateDir, "state.json")))!;
    expect(saved.threads[thread.id]!.detail.queuedMessages).toEqual([
      expect.objectContaining({ id: "queued-retry", status: "queued", deliveryMode: "queue" }),
    ]);
    expect(fake.pending).toHaveLength(1);
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(fake.pending).toHaveLength(2));
    await engine.send(thread.id, queued, true);
    expect(fake.pending).toHaveLength(2);
  });

  it("keeps a retried message queued if ACP disconnects after the queue write", async () => {
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, thread } = await setup({ writeState });
    const message = { input: "persist before disconnect", clientMessageId: "disconnect" };
    writeState.mockImplementation(async (path, value) => {
      if ((JSON.parse(value) as Engine["data"]).threads[thread.id]?.detail.queuedMessages.length) {
        writeState.mockImplementation(writeSerializedJsonAtomic);
        throw new Error("queue write failed");
      }
      await writeSerializedJsonAtomic(path, value);
    });
    await expect(engine.send(thread.id, message)).rejects.toThrow("queue write failed");
    writeState.mockImplementationOnce(async (path, value) => {
      await writeSerializedJsonAtomic(path, value);
      fake.close();
    });
    await expect(engine.send(thread.id, message)).rejects.toMatchObject({ code: "conflict" });
    await expect(engine.send(thread.id, message)).resolves.toMatchObject({ status: "queued" });
    expect(fake.pending).toHaveLength(0);
    await engine.sendQueued(thread.id, message.clientMessageId);
    expect(fake.pending).toHaveLength(1);
  });

  it("requires durable queue and dispatch writes before prompting and never replays a dispatched message after restart", async () => {
    const dispatchWrite = Promise.withResolvers<void>();
    const writeState = vi.fn(writeSerializedJsonAtomic);
    const { engine, fake, config, thread } = await setup({ writeState });
    const path = join(config.stateDir, "state.json");
    const readThread = async () => (await readJson<Engine["data"]>(path))!.threads[thread.id]!;
    let queueFailure = true;
    let dispatchFailure = true;
    let dispatchAttempts = 0;
    writeState.mockImplementation(async (path, value) => {
      const status = (JSON.parse(value) as Engine["data"]).threads[thread.id]?.detail
        .queuedMessages[0]?.status;
      if (status === "queued" && queueFailure) {
        throw new Error("queue write failed");
      }
      if (status === "dispatching") {
        dispatchAttempts++;
        if (dispatchFailure) {
          dispatchFailure = false;
          throw new Error("dispatch write failed");
        }
        await dispatchWrite.promise;
      }
      await writeSerializedJsonAtomic(path, value);
    });
    const message = { input: "persist first", clientMessageId: "durable" };
    const prompts = () => fake.calls.filter(({ method }) => method === "session/prompt");

    try {
      await expect(engine.send(thread.id, message)).rejects.toThrow("queue write failed");
      await expect(engine.send(thread.id, message)).rejects.toThrow("queue write failed");
      expect((await readThread()).receipts).toEqual({});
      expect(prompts()).toHaveLength(0);
      queueFailure = false;
      await expect(engine.send(thread.id, message)).rejects.toThrow("dispatch write failed");
      const queued = await readThread();
      expect(queued.receipts.durable?.message.status).toBe("queued");
      expect(queued.detail.queuedMessages.map(({ id }) => id)).toEqual(["durable"]);

      await expect(engine.send(thread.id, message)).resolves.toMatchObject({ status: "queued" });
      expect(dispatchAttempts).toBe(1);
      expect(prompts()).toHaveLength(0);
      expect(engine.detail(thread.id).queuedMessages[0]).toMatchObject({
        status: "queued",
        deliveryError: { retryable: true },
      });

      const sending = engine.sendQueued(thread.id, "durable");
      await vi.waitFor(() => expect(dispatchAttempts).toBe(2));
      expect(prompts()).toHaveLength(0);
      expect((await readThread()).detail.queuedMessages[0]?.status).toBe("queued");
      dispatchWrite.resolve();
      await sending;
      expect(prompts()).toHaveLength(1);
      expect((await readThread()).detail.queuedMessages[0]?.status).toBe("dispatching");

      // Restore the last durable snapshot while the first ACP prompt is still in flight.
      const resumed = new FakeAcp();
      const restored = new Engine(config, () => resumed as unknown as AcpClient);
      await restored.initialize();
      cleanups.push(() => restored.close());
      expect(restored.detail(thread.id).queuedMessages[0]).toMatchObject({
        status: "dispatching",
        deliveryError: { retryable: false },
      });
      await restored.send(thread.id, message);
      await expect(restored.sendQueued(thread.id, "durable")).rejects.toMatchObject({
        code: "conflict",
      });
      expect(resumed.calls).toEqual([]);
      expect(restored.detail(thread.id).turns.flatMap((turn) => turn.items)).toContainEqual(
        expect.objectContaining({ type: "userMessage", id: "durable", text: message.input }),
      );
    } finally {
      dispatchWrite.resolve();
    }
  });
});

describe("Gemini session ownership", () => {
  it("loads the session tool and queues a message addressed to another chat by its copied native ID", async () => {
    const { engine, fake, thread, project, config } = await setup();
    const app = await buildApp(engine);
    try {
      await engine.send(thread.id, { input: "Start the recipient", clientMessageId: "first" });
      const sender = (await engine.createThread(project.id, "sender")).thread;
      await engine.send(sender.id, { input: "Start the sender", clientMessageId: "second" });
      const loaded = fake.calls.filter(({ method }) => method === "session/new").at(-1)!.params
        .mcpServers as Array<{
        name: string;
        url: string;
        headers: Array<{ name: string; value: string }>;
      }>;
      const messaging = loaded.find(({ name }) => name === "nest_sessions")!;
      expect(messaging.url).toContain(
        `127.0.0.1:${config.port}/api/v1/internal/session-mcp/${sender.id}`,
      );
      const response = await app.inject({
        method: "POST",
        url: new URL(messaging.url).pathname,
        headers: Object.fromEntries(messaging.headers.map(({ name, value }) => [name, value])),
        payload: {
          jsonrpc: "2.0",
          method: "tools/call",
          id: 1,
          params: {
            name: "send_message",
            arguments: {
              session: "Сессия: GeminiNest\nID: native-session",
              message: "Уточни результат",
            },
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(JSON.parse(response.json().result.content[0].text)).toMatchObject({
        status: "queued",
      });
      expect(engine.detail(thread.id).queuedMessages).toEqual([
        expect.objectContaining({ text: expect.stringContaining("Уточни результат") }),
      ]);
      expect(fake.calls.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it("admits an input once, streams native events and rejects ID reuse", async () => {
    const { engine, fake, thread } = await setup();
    const message = { input: "hello", clientMessageId: "one" };
    await Promise.all([engine.send(thread.id, message), engine.send(thread.id, message)]);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
    await expect(engine.send(thread.id, { ...message, input: "different" })).rejects.toThrow("ID");
    fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " world" },
    });
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
    expect(engine.detail(thread.id).turns[0]!.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "agentMessage",
          text: "Hello world",
          phase: "final_answer",
        }),
      ]),
    );
    expect(engine.detail(thread.id).turns[0]!.items[0]).toMatchObject({
      deliveryReceipt: { version: 0, clientId: "one" },
    });
  });
  it("steers through prompt while explicit queued input waits for all active prompts", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "first", clientMessageId: "first" });
    await engine.send(thread.id, { input: "later", clientMessageId: "later" }, true);
    await engine.send(thread.id, { input: "steer", clientMessageId: "steer" });
    expect(fake.pending).toHaveLength(2);
    fake.pending[1]!.resolve({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(engine.detail(thread.id).summary.state).toBe("running");
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(fake.pending).toHaveLength(3));
    expect(fake.calls.filter((c) => c.method === "session/prompt")[2]!.params.prompt[0].text).toBe(
      "later",
    );
  });
  it("retains permissions for reconnect, selects the native option and cancels requests", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "edit", clientMessageId: "edit" });
    const decision = fake.onRequest(
      "session/request_permission",
      {
        sessionId: "native-session",
        toolCall: { toolCallId: "tool", title: "Write file" },
        options: [
          { optionId: "ok", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ],
      },
      1,
    );
    const attention = engine.snapshot().attention[0]!;
    expect(engine.detail(thread.id).summary.state).toBe("needsAttention");
    engine.respond(attention.id, { kind: "approval", decision: "accept" });
    await expect(decision).resolves.toEqual({ outcome: { outcome: "selected", optionId: "ok" } });
    const question = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        mode: "form",
        message: "Which file?",
        requestedSchema: { properties: { file: { type: "string" } }, required: ["file"] },
      },
      2,
    );
    expect(engine.snapshot().attention[0]!.kind).toBe("elicitation");
    engine.cancel(thread.id);
    await expect(question).resolves.toEqual({ action: "cancel" });
    expect(fake.calls.at(-1)!.method).toBe("session/cancel");
  });
  it("rejects another session's files and preserves native IDs across a daemon restart", async () => {
    const { engine, fake, thread, config, root } = await setup();
    await writeFile(join(root, "private.txt"), "private");
    await expect(
      engine.send(thread.id, {
        input: "read",
        files: [
          {
            id: "other",
            name: "private.txt",
            path: join(root, "private.txt"),
            size: 7,
            mediaType: "text/plain",
          },
        ],
      }),
    ).rejects.toThrow();
    await engine.send(thread.id, { input: "hello", clientMessageId: "persist" });
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
    await engine.close();
    const resumed = new FakeAcp();
    const restored = new Engine(config, () => resumed as unknown as AcpClient);
    await restored.initialize();
    cleanups.push(() => restored.close());
    await restored.send(thread.id, { input: "continue", clientMessageId: "next" });
    expect(resumed.calls[0]).toMatchObject({
      method: "session/load",
      params: { sessionId: "native-session" },
    });
    expect(restored.detail(thread.id).turns).toHaveLength(2);
  });
  it("does not launch a CLI before proxy and Google sign-in are configured", async () => {
    const { engine, fake, thread } = await setup();
    const accountId = engine.accounts.status().accounts[0]!.id;
    await engine.removeAccount(accountId);
    await expect(engine.send(thread.id, { input: "hello" })).rejects.toThrow(
      /аккаунт Google|Войдите/,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("serializes manual queue sends and waits for remaining work after a steer fails", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "first", clientMessageId: "first" });
    await engine.send(thread.id, { input: "queued", clientMessageId: "queued" }, true);
    const deliveries = await Promise.allSettled([
      engine.sendQueued(thread.id, "queued"),
      engine.sendQueued(thread.id, "queued"),
    ]);
    expect(deliveries.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(fake.pending).toHaveLength(2);
    await engine.send(thread.id, { input: "next", clientMessageId: "next" }, true);
    fake.pending[1]!.reject(new Error("steer rejected"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(engine.detail(thread.id).summary.state).toBe("running");
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("failed"));
    expect(fake.pending).toHaveLength(2);
    expect(engine.detail(thread.id).queuedMessages[0]!.id).toBe("next");
  });

  it("excludes message admissions while changing the connection and refuses changes during work", async () => {
    const { engine, thread } = await setup();
    let entered = false;
    let release!: () => void;
    const change = engine.reconfigure(async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    await expect(engine.send(thread.id, { input: "wait" })).rejects.toThrow("настроек");
    await expect(engine.reconfigure(async () => undefined)).rejects.toThrow("изменяются");
    release();
    await change;
    await engine.send(thread.id, { input: "go" });
    await expect(engine.reconfigure(async () => undefined)).rejects.toThrow("задач");
  });

  it("transfers project attachments exactly once and clears only the admitted shared draft", async () => {
    const { engine, project } = await setup();
    const file = await engine.attachments.save(
      project.id,
      "note.txt",
      "text/plain",
      Readable.from(["note"]),
      4,
    );
    const draft = { ...blankDraft(), input: "Read note", files: [file] };
    engine.data.projectDrafts[project.id] = draft;
    const [first, second] = await Promise.all([
      engine.createThread(project.id, "attachment-creation", draft),
      engine.createThread(project.id, "attachment-creation", draft),
    ]);
    expect(first.thread.id).toBe(second.thread.id);
    expect(first.draft!.files![0]!.path).not.toBe(file.path);
    await expect(
      engine.attachments.validate(first.thread.id, first.draft!.files!),
    ).resolves.toHaveLength(1);
    await engine.send(first.thread.id, {
      input: "Read note",
      files: first.draft!.files,
      projectDraft: { projectId: project.id, updatedAt: draft.updatedAt },
    });
    expect(engine.data.projectDrafts[project.id]!.input).toBe("");
  });

  it("restores the native session's initial model when the override is cleared", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "first" });
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
    await engine.settings(thread.id, { model: "fast" });
    expect(fake.model).toBe("fast");
    await engine.settings(thread.id, { model: null });
    expect(fake.model).toBe("gemini");
  });

  it("refreshes models on startup, preserves per-model efforts across singleton sessions, and allows helper threads without thought_level", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-models-engine-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
      }),
      token: "t".repeat(48),
    };
    await writeJsonAtomic(join(config.configDir, "connection.json"), {
      proxy: "http://unused.example:3128",
      authenticated: true,
    });

    const catalog = [
      {
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        description: "",
        isDefault: true,
        reasoningEfforts: [
          { value: "low", description: "Low", isDefault: false },
          { value: "medium", description: "Medium", isDefault: true },
          { value: "high", description: "High", isDefault: false },
        ],
        serviceTiers: [],
        supportsPersonality: false,
      },
      {
        id: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        description: "",
        isDefault: false,
        reasoningEfforts: [
          { value: "low", description: "Low", isDefault: false },
          { value: "medium", description: "Medium", isDefault: false },
          { value: "high", description: "High", isDefault: true },
          { value: "xhigh", description: "XHigh", isDefault: false },
        ],
        serviceTiers: [],
        supportsPersonality: false,
      },
      {
        id: "gpt-oss-120b-medium",
        displayName: "GPT-OSS 120B (Medium)",
        description: "",
        isDefault: false,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ];

    class MultiModelAcp extends EventEmitter {
      onRequest!: AcpClient["onRequest"];
      calls: Array<{ method: string; params: any }> = [];
      pending: Array<{ resolve(value: any): void; reject(error: Error): void }> = [];
      currentModel = "gemini-4-carbon";
      currentEffort = "medium";
      async start() {
        return { protocolVersion: 1 };
      }
      private configOptions() {
        const modelOption = {
          id: "model",
          category: "model",
          currentValue: this.currentModel,
          options: [
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        };
        if (this.currentModel === "gpt-oss-120b-medium") {
          return [modelOption];
        }
        return [
          modelOption,
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: this.currentEffort,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ];
      }
      request(method: string, params: any): Promise<any> {
        this.calls.push({ method, params });
        if (method === "session/prompt")
          return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
        if (method === "session/set_config_option") {
          if (params.configId === "model") this.currentModel = params.value;
          if (params.configId === "thought_level") this.currentEffort = params.value;
          return Promise.resolve({ configOptions: this.configOptions() });
        }
        return Promise.resolve({
          sessionId: `native-${this.calls.length}`,
          configOptions: this.configOptions(),
        });
      }
      notify() {}
      close() {
        this.emit("disconnected");
      }
    }

    const fake = new MultiModelAcp();
    const engine = new Engine(config, () => fake as unknown as AcpClient, {
      pollModels: true,
      readModels: async () => structuredClone(catalog),
    });
    await engine.initialize();
    cleanups.push(() => engine.close());

    await vi.waitFor(() => expect(engine.snapshot().models).toHaveLength(3));
    expect(fake.calls).toHaveLength(0);

    engine.data.taskDefaults = { model: "gemini-4-carbon", reasoningEffort: "high" };
    const project = await engine.addProject(root);
    const { thread: classifyThread } = await engine.createThread(
      project.id,
      "classify:card-1",
      undefined,
      {
        title: "Классификация",
        model: "gpt-oss-120b-medium",
      },
    );
    expect(classifyThread.settings.reasoningEffort).toBeUndefined();

    await engine.send(classifyThread.id, { input: "classify task", clientMessageId: "c1" });
    fake.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(engine.detail(classifyThread.id).summary.state).toBe("completed"),
    );

    // Singleton session must not wipe Hydrogen's xhigh or hijack global isDefault
    const afterSingleton = engine.snapshot().models;
    expect(afterSingleton.find((item) => item.isDefault)?.id).toBe("gemini-4-carbon");
    expect(
      afterSingleton
        .find((item) => item.id === "gemini-4-hydrogen")
        ?.reasoningEfforts.map((e) => e.value),
    ).toEqual(["low", "medium", "high", "xhigh"]);
    expect(
      afterSingleton.find((item) => item.id === "gpt-oss-120b-medium")?.reasoningEfforts,
    ).toEqual([]);

    // Explicit reasoningEffort patch on a model without thought_level still rejects
    await expect(engine.settings(classifyThread.id, { reasoningEffort: "high" })).rejects.toThrow(
      "уровня рассуждений",
    );
  });
});
