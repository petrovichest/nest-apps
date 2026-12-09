import { buildApp } from "./app";
import { WorkerStore } from "@nest-apps/kanban";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blankDraft, Engine, type EngineOptions } from "./engine";
import { paths } from "./config";
import type { AcpClient } from "./acp";
import { DeliverySnapshot } from "./delivery-writer";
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
async function setup(options?: EngineOptions, envOverrides?: NodeJS.ProcessEnv) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      ...envOverrides,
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

it("opens an unconfigured worker empty and keeps ACP startup context out of messages and search", async () => {
  const { engine, fake, config, project } = await setup();
  const workers = new WorkerStore(join(config.stateDir, "kanban", "workers"));
  const projectKey = await workers.projectKey(project.path);
  const worker = await workers.create(
    {
      name: "Reviewer",
      role: "Review",
      instructions: "internal-review-instructions",
      settings: {},
    },
    projectKey,
  );
  const app = await buildApp(engine);
  cleanups.push(() => app.close());
  const headers = { authorization: `Bearer ${config.token}` };
  const upload = await app.inject({
    method: "POST",
    url: `/api/v1/projects/${project.id}/attachments?name=notes.txt&mediaType=text%2Fplain`,
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("Project notes"),
  });
  expect(upload.statusCode).toBe(200);
  expect(Object.keys(engine.data.threads)).toHaveLength(1);
  const draft = {
    input: "Review this report",
    images: [],
    files: [upload.json()],
    annotations: [],
    goalMode: false,
    pasteBlocks: [{ id: "paste", text: "Report contents" }],
  };
  const open = {
    method: "POST" as const,
    url: `/api/v1/projects/${project.id}/threads`,
    headers,
    payload: { clientCreationId: randomUUID(), workerId: worker.id, draft },
  };
  const bad = (workerId: unknown) =>
    app.inject({ ...open, payload: { ...open.payload, workerId } });
  expect((await bad(true)).statusCode).toBe(400);
  expect((await bad("unavailable-worker")).statusCode).toBe(404);
  const otherPath = join(project.path, "other-project");
  await mkdir(otherPath);
  const other = await engine.addProject(otherPath);
  expect(
    (await app.inject({ ...open, url: `/api/v1/projects/${other.id}/threads` })).statusCode,
  ).toBe(404);
  expect(Object.keys(engine.data.threads)).toHaveLength(1);
  const created = await app.inject(open);
  expect(created.statusCode).toBe(200);
  const threadId = created.json().thread.id;
  expect(created.json()).toMatchObject({
    thread: {
      id: threadId,
      title: "Новая сессия",
      workerSession: { workerId: worker.id, name: worker.name },
    },
    draft: { input: draft.input, pasteBlocks: draft.pasteBlocks, files: [{ name: "notes.txt" }] },
  });
  const file = created.json().draft.files[0];
  expect(file.path).not.toBe(upload.json().path);
  await expect(readFile(file.path, "utf8")).resolves.toBe("Project notes");
  expect((await app.inject({ url: `/api/v1/threads/${threadId}`, headers })).json()).toMatchObject({
    summary: { state: "idle", canAcceptDirectInput: true },
    turns: [],
    queuedMessages: [],
  });
  expect(fake.calls.some(({ method }) => method === "session/prompt")).toBe(false);
  await app.close();
  await engine.close();

  const generateTitle = vi.fn(async () => "Report review");
  const restored = new Engine(config, () => fake as unknown as AcpClient, { generateTitle });
  await restored.initialize();
  cleanups.push(() => restored.close());
  const next = await buildApp(restored);
  cleanups.push(() => next.close());
  expect((await next.inject(open)).json()).toMatchObject({
    thread: {
      id: threadId,
      title: "Новая сессия",
      workerSession: { workerId: worker.id, name: worker.name },
    },
    draft: { files: [file], pasteBlocks: draft.pasteBlocks },
  });
  expect(Object.keys(restored.data.threads)).toHaveLength(2);
  const send = (payload: Record<string, unknown>) =>
    next.inject({
      method: "POST",
      url: `/api/v1/threads/${threadId}/turns`,
      headers,
      payload,
    });
  const first = {
    input: "Review this report",
    clientMessageId: "first",
    pasteBlocks: draft.pasteBlocks,
    files: [file],
    images: ["data:image/png;base64,AA=="],
  };
  expect((await send(first)).statusCode).toBe(200);
  expect((await send(first)).statusCode).toBe(200);
  const prompts = () => fake.calls.filter(({ method }) => method === "session/prompt");
  expect(prompts()).toHaveLength(1);
  fake.update({ sessionUpdate: "session_info_update", title: worker.instructions });
  const prompt = prompts()[0]!.params.prompt;
  expect(prompt[0].text).toContain(worker.instructions);
  expect(prompt[0].text).toContain("agent.mjs");
  expect(prompt[0].text).toContain("Report contents");
  expect(generateTitle).toHaveBeenCalledExactlyOnceWith(first.input, undefined);
  await vi.waitFor(() =>
    expect(restored.summary(threadId)).toMatchObject({
      title: "Report review",
      workerSession: { name: worker.name },
    }),
  );
  expect(prompt).toContainEqual({ type: "image", mimeType: "image/png", data: "AA==" });
  expect(restored.detail(threadId).turns[0]?.items[0]).toMatchObject({
    text: first.input,
    pasteBlocks: first.pasteBlocks,
    images: first.images,
  });
  fake.pending.shift()!.resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(restored.summary(threadId).state).toBe("completed"));
  const logDir = join(
    config.nativeDir,
    "gemininest",
    "brain",
    "native-session",
    ".system_generated",
    "logs",
  );
  await mkdir(logDir, { recursive: true });
  await writeFile(
    join(logDir, "transcript.jsonl"),
    JSON.stringify({ content: prompt[0].text }) + "\n",
  );
  const searched = await next.inject({
    url: `/api/v1/threads/search?scope=messages&q=${worker.instructions}`,
    headers,
  });
  expect(searched.json().data).toEqual([]);
  expect((await send({ input: "Now check line two", clientMessageId: "second" })).statusCode).toBe(
    200,
  );
  expect(prompts()).toHaveLength(2);
  expect(prompts()[1]!.params.prompt[0].text).toBe("Now check line two");
});

it("keeps the long paste-only fallback when the title generator fails", async () => {
  const generateTitle = vi.fn(async () => {
    throw new Error("Unavailable");
  });
  const { engine, fake, thread } = await setup({ generateTitle });
  const pasted = "Analyze the wallet history. ".repeat(12).trim();
  const payload = {
    input: "",
    clientMessageId: "paste-only",
    pasteBlocks: [{ id: "pasted", text: pasted }],
  };
  await engine.send(thread.id, payload);
  await engine.send(thread.id, payload);
  expect(fake.calls.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  expect(generateTitle).toHaveBeenCalledExactlyOnceWith(pasted, undefined);
  expect(engine.summary(thread.id).title).toBe(pasted.slice(0, 100));
});

it("keeps a generated title when ACP sends a later session_info_update", async () => {
  const generateTitle = vi.fn(async () => "Домашняя чиабатта");
  const { engine, fake, thread } = await setup({ generateTitle });
  await engine.send(thread.id, { input: "Хочу печь домашнюю чиабатту", clientMessageId: "m1" });
  await vi.waitFor(() => expect(engine.summary(thread.id).title).toBe("Домашняя чиабатта"));
  fake.update({ sessionUpdate: "session_info_update", title: "Simple Homemade Ciabatta Recipe" });
  expect(engine.summary(thread.id).title).toBe("Домашняя чиабатта");
});

describe("rootWorkingAcp title generation", () => {
  it("defers worker and standard title generation until the root working ACP client closes", async () => {
    const generateTitle = vi.fn(async (prompt: string) =>
      prompt.includes("копитрейд") ? "Исследование копитрейдинга" : "Домашняя чиабатта",
    );
    const { engine, fake, thread, project } = await setup(
      { generateTitle },
      { GEMININEST_ROOT_WORKING_ACP: "1" },
    );
    const { thread: workerThread } = await engine.createThread(project.id, "worker-creation", {
      workerContext: "Ты работаешь как Тимлид исследований.",
    });
    engine.setWorkerSummaryProvider((id) =>
      id === workerThread.id
        ? { workerSession: { workerId: "lead", name: "Тимлид исследований" } }
        : {},
    );

    const workerInput = "Давай исследуем копитрейдинг свежих кошельков инсайдеров";
    await engine.send(workerThread.id, { input: workerInput, clientMessageId: "w1" });
    fake.update({ sessionUpdate: "session_info_update", title: "Worker system prompt title" });
    expect(generateTitle).not.toHaveBeenCalled();
    expect(engine.summary(workerThread.id).title).toBe(workerInput);

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(engine.summary(workerThread.id).title).toBe("Исследование копитрейдинга"),
    );
    expect(generateTitle).toHaveBeenCalledWith(workerInput, undefined, expect.any(AbortSignal));

    // Standard session: interim ACP title during active turn is upgraded once idle.
    await engine.send(thread.id, { input: "Хочу печь домашнюю чиабатту", clientMessageId: "s1" });
    fake.update({ sessionUpdate: "session_info_update", title: "Simple Homemade Ciabatta Recipe" });
    expect(engine.summary(thread.id).title).toBe("Simple Homemade Ciabatta Recipe");
    expect(generateTitle).toHaveBeenCalledTimes(1);

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).title).toBe("Домашняя чиабатта"));
    fake.update({ sessionUpdate: "session_info_update", title: "Late English ACP Title" });
    expect(engine.summary(thread.id).title).toBe("Домашняя чиабатта");
  });

  it("preempts in-flight deferred title generation when a new root turn starts and retries after it finishes", async () => {
    let firstSignal: AbortSignal | undefined;
    let resolveFirst!: (value: string | null) => void;
    const generateTitle = vi.fn(async (_prompt: string, _model?: string, signal?: AbortSignal) => {
      if (!firstSignal) {
        firstSignal = signal;
        return new Promise<string | null>((resolve) => {
          resolveFirst = resolve;
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        });
      }
      return "Анализ стратегий";
    });
    const { engine, fake, thread } = await setup(
      { generateTitle },
      { GEMININEST_ROOT_WORKING_ACP: "1" },
    );

    await engine.send(thread.id, { input: "Проанализируй стратегии", clientMessageId: "m1" });
    expect(generateTitle).not.toHaveBeenCalled();
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledTimes(1));
    expect(firstSignal?.aborted).toBe(false);

    // Starting the next turn aborts the helper prompt before launching the root working client.
    await engine.send(thread.id, { input: "Продолжай анализ", clientMessageId: "m2" });
    expect(firstSignal?.aborted).toBe(true);
    resolveFirst(null);

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).title).toBe("Анализ стратегий"));
    expect(generateTitle).toHaveBeenCalledTimes(2);
  });

  it("cancels deferred title generation if the user renames the thread during the turn", async () => {
    const generateTitle = vi.fn(async () => "Should not apply");
    const { engine, fake, thread } = await setup(
      { generateTitle },
      { GEMININEST_ROOT_WORKING_ACP: "1" },
    );

    await engine.send(thread.id, { input: "Первое сообщение", clientMessageId: "m1" });
    await engine.patchThread(thread.id, { title: "Своё название" });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await delay(30);
    expect(generateTitle).not.toHaveBeenCalled();
    expect(engine.summary(thread.id).title).toBe("Своё название");
  });
});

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

describe("Gemini delivery journal recovery", () => {
  function frame(record: unknown) {
    const payload = Buffer.from(JSON.stringify(record), "utf8");
    const length = Buffer.alloc(8);
    length.writeUInt32LE(payload.length);
    length.writeUInt32LE(~payload.length >>> 0, 4);
    return Buffer.concat([length, createHash("sha256").update(payload).digest(), payload]);
  }

  async function fixture() {
    const { engine, config, thread, project } = await setup();
    const epoch = "a".repeat(32);
    const statePath = join(config.stateDir, "state.json");
    const journalPath = join(config.stateDir, "delivery.journal");
    const draft = { ...blankDraft(), updatedAt: 44, input: "newer draft" };
    const stored = engine.thread(thread.id);
    stored.detail.draft = draft;
    engine.data.projectDrafts[project.id] = { ...draft, updatedAt: 23 };
    stored.detail.summary.settings.model = "fast";
    stored.browserBinding = { bindingId: "binding", instanceId: "browser", attachedAt: 5 };
    stored.detail.turns.push({
      id: "prior",
      status: "completed",
      startedAt: 2,
      completedAt: 4,
      durationMs: 2,
      items: [
        {
          type: "agentMessage",
          id: "old-answer",
          status: "completed",
          text: "prior response",
          phase: null,
        },
      ],
    });
    await engine.close();
    const snapshot = (await readJson<Engine["data"]>(statePath))!;
    snapshot.deliveryJournal = { epoch, seq: 0 };
    await writeJsonAtomic(statePath, snapshot);

    const makeEnqueue = (id: string, seq: number) => ({
      kind: "enqueue",
      seq,
      message: {
        id,
        threadId: thread.id,
        text: id,
        createdAt: 50,
        status: "queued",
        deliveryMode: "queue",
        images: [],
        files: [],
      },
      fingerprint: createHash("sha256")
        .update(JSON.stringify([id, undefined, undefined, [], [], true]))
        .digest("hex"),
      binding: {
        nativeId: "native-session",
        accountId: "native-account",
        options: [{ id: "model", currentValue: "fast" }],
        defaults: { model: "gemini" },
      },
      draftUpdatedAt: 40,
      projectDraft: { projectId: project.id, updatedAt: 23, clearedAt: 51 },
    });
    const header = frame({ format: 1, epoch });
    const enqueue = makeEnqueue("unknown", 1);
    const dispatch = {
      seq: 2,
      kind: "dispatch",
      threadId: thread.id,
      messageId: "unknown",
      turnId: "interrupted",
      startedAt: 56,
      updatedAt: 57,
    };
    const queued = makeEnqueue("queued", 3);
    const fake = new FakeAcp();
    const newEngine = (options?: EngineOptions) =>
      new Engine(config, () => fake as unknown as AcpClient, options);
    return {
      thread,
      project,
      draft,
      fake,
      newEngine,
      header,
      enqueue,
      dispatch,
      queued,
      statePath,
      journalPath,
    };
  }

  it("recovers a paste-only fallback title without rerunning the generator", async () => {
    const f = await fixture();
    const pasted = "Analyze the wallet history. ".repeat(12).trim();
    const enqueue = {
      ...f.enqueue,
      message: { ...f.enqueue.message, text: "", pasteBlocks: [{ id: "pasted", text: pasted }] },
    };
    await writeFile(f.journalPath, Buffer.concat([f.header, frame(enqueue)]));
    const generateTitle = vi.fn();
    const restored = f.newEngine({ generateTitle });
    await restored.initialize();
    cleanups.push(() => restored.close());
    expect(restored.summary(f.thread.id).title).toBe(pasted.slice(0, 100));
    expect(generateTitle).not.toHaveBeenCalled();
    expect(f.fake.calls).toEqual([]);
  });

  it("folds the durable prefix before startup, preserving history, binding and newer drafts without a prompt", async () => {
    const f = await fixture();
    await writeFile(
      f.journalPath,
      Buffer.concat([
        f.header,
        frame(f.enqueue),
        frame(f.dispatch),
        frame(f.queued),
        frame({ ...f.dispatch, seq: 4, messageId: "queued", turnId: "not-durable" }).subarray(
          0,
          58,
        ),
      ]),
    );
    const restored = f.newEngine();
    await restored.initialize();
    cleanups.push(() => restored.close());

    const thread = restored.thread(f.thread.id);
    expect(thread).toMatchObject({
      nativeId: "native-session",
      accountId: "native-account",
      defaults: { model: "gemini" },
      options: [{ id: "model", currentValue: "fast" }],
      browserBinding: { bindingId: "binding" },
      detail: {
        draft: f.draft,
        summary: {
          state: "interrupted",
          currentTurnId: null,
          queuedMessageCount: 2,
          settings: { model: "fast" },
        },
        turns: [
          { id: "prior", status: "completed", items: [{ text: "prior response" }] },
          { id: "interrupted", status: "interrupted", items: [{ id: "unknown", text: "unknown" }] },
        ],
        queuedMessages: [
          { id: "unknown", status: "dispatching", deliveryError: { retryable: false } },
          { id: "queued", status: "queued" },
        ],
      },
    });
    expect(restored.data.projectDrafts[f.project.id]).toMatchObject({ input: "", updatedAt: 51 });
    await expect(readFile(f.journalPath)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await readJson<Engine["data"]>(f.statePath);
    expect(snapshot).toMatchObject({ version: 1, deliveryJournal: { seq: 3 } });
    expect(snapshot?.threads[f.thread.id]).toEqual(JSON.parse(JSON.stringify(thread)));

    await expect(
      restored.send(f.thread.id, { input: "queued", clientMessageId: "queued" }, true),
    ).resolves.toMatchObject({ status: "queued" });
    await expect(
      restored.send(f.thread.id, { input: "unknown", clientMessageId: "unknown" }, true),
    ).resolves.toMatchObject({ status: "dispatching", deliveryError: { retryable: false } });
    await expect(
      restored.send(f.thread.id, { input: "different", clientMessageId: "queued" }, true),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(restored.sendQueued(f.thread.id, "unknown")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(f.fake.calls).toEqual([]);
  });

  it.each(["before", "after"])("can restart after a failure %s snapshot commit", async (phase) => {
    const f = await fixture();
    const journal = Buffer.concat([f.header, frame(f.enqueue), frame(f.dispatch)]);
    await writeFile(f.journalPath, journal);
    const original = await readFile(f.statePath);
    const failed = f.newEngine({
      writeState: async (path, value) => {
        if (phase === "after") await writeSerializedJsonAtomic(path, value);
        throw new Error("checkpoint interrupted");
      },
    });
    await expect(failed.initialize()).rejects.toThrow("checkpoint interrupted");
    expect(await readFile(f.journalPath)).toEqual(journal);
    if (phase === "before") expect(await readFile(f.statePath)).toEqual(original);

    const restored = f.newEngine();
    await restored.initialize();
    cleanups.push(() => restored.close());
    expect(restored.detail(f.thread.id).turns.map((turn) => turn.id)).toEqual([
      "prior",
      "interrupted",
    ]);
    expect(restored.thread(f.thread.id).receipts.unknown?.message.status).toBe("dispatching");
    expect(f.fake.calls).toEqual([]);
  });

  it.each([
    "checksum",
    "length",
    "gap",
    "duplicate frame",
    "duplicate receipt",
    "unknown delivery",
    "header",
    "epoch",
  ])("rejects %s and leaves the journal and snapshot intact", async (fault) => {
    const f = await fixture();
    const original = await readFile(f.statePath);
    const first = frame(f.enqueue);
    let bytes = Buffer.concat([f.header, first]);
    if (fault === "checksum") bytes[f.header.length + first.length - 1]! ^= 1;
    if (fault === "length") bytes[f.header.length]! ^= 1;
    if (fault === "gap") bytes = Buffer.concat([bytes, frame(f.queued)]);
    if (fault === "duplicate frame") bytes = Buffer.concat([bytes, first]);
    if (fault === "duplicate receipt")
      bytes = Buffer.concat([bytes, frame({ ...f.enqueue, seq: 2 })]);
    if (fault === "unknown delivery")
      bytes = Buffer.concat([bytes, frame({ ...f.dispatch, messageId: "missing" })]);
    if (fault === "header") bytes = f.header.subarray(0, 45);
    if (fault === "epoch") bytes = frame({ format: 1, epoch: "b".repeat(32) });
    await writeFile(f.journalPath, bytes);
    await expect(f.newEngine().initialize()).rejects.toThrow("Invalid GeminiNest delivery journal");
    expect(await readFile(f.statePath)).toEqual(original);
    expect(await readFile(f.journalPath)).toEqual(bytes);
    expect(f.fake.calls).toEqual([]);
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

describe("Gemini delivery writer", () => {
  it("prepares checkpoints off the append path while protecting the affected thread", async () => {
    const { engine, fake, config, project, thread } = await setup();
    const { thread: other } = await engine.createThread(project.id, "other");
    await engine.enableDeliveryJournal();
    const path = join(config.stateDir, "state.json");
    const original = DeliverySnapshot.prototype.stage;
    const captured = Promise.withResolvers<void>();
    const permit = Promise.withResolvers<void>();
    const stage = vi
      .spyOn(DeliverySnapshot.prototype, "stage")
      .mockImplementationOnce(async function (this: DeliverySnapshot, file, state) {
        const publish = await original.call(this, file, state);
        captured.resolve();
        await permit.promise;
        return publish;
      });
    const checkpoint = engine.patchThread(thread.id, { title: "durable title" });
    try {
      await captured.promise;
      await engine.send(other.id, { input: "independent", clientMessageId: "independent" });
      expect(fake.pending).toHaveLength(1);
      const saved = await readJson<Engine["data"]>(path);
      expect(saved?.deliveryJournal?.seq).toBe(0);
      expect(saved?.threads[thread.id]?.detail.summary.title).not.toBe("durable title");

      const dependent = engine.send(thread.id, {
        input: "dependent",
        clientMessageId: "dependent",
      });
      await vi.waitFor(() =>
        expect(fake.calls.filter((call) => call.method === "session/new")).toHaveLength(2),
      );
      expect(fake.pending).toHaveLength(1);
      permit.resolve();
      await Promise.all([checkpoint, dependent]);
      expect(fake.pending).toHaveLength(2);
      const folded = await readJson<Engine["data"]>(path);
      expect(folded?.deliveryJournal?.seq).toBe(0);
      expect(folded?.threads[thread.id]?.detail.summary.title).toBe("durable title");
    } finally {
      permit.resolve();
      stage.mockRestore();
    }
  });

  it("journals a cold admission and intent, and folds an edited queue and interrupted prompts", async () => {
    const { engine, fake, config, project, thread, root } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const draft = { ...blankDraft(), input: "draft", updatedAt: 123 };
    engine.thread(thread.id).detail.draft = draft;
    engine.data.projectDrafts[project.id] = draft;
    await engine.enableDeliveryJournal();

    const path = join(config.stateDir, "state.json");
    const send = (input: string, queue = false) =>
      engine.send(thread.id, { input, clientMessageId: input }, queue);
    const before = await readFile(path);
    await engine.send(thread.id, {
      input: "cold",
      clientMessageId: "cold",
      draftUpdatedAt: 123,
      projectDraft: { projectId: project.id, updatedAt: 123 },
    });
    expect(await readFile(path)).toEqual(before);
    expect(engine.detail(thread.id).draft).toBeNull();
    expect(engine.data.projectDrafts[project.id]?.input).toBe("");
    expect(fake.pending).toHaveLength(1);
    await send("cold");
    expect(fake.pending).toHaveLength(1);
    await send("edited", true);
    await send("deleted", true);
    const queue = `/api/v1/threads/${thread.id}/queue/`;
    const headers = { authorization: `Bearer ${config.token}` };
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: queue + "edited",
          headers,
          payload: { input: "new text" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "DELETE", url: queue + "deleted", headers })).statusCode,
    ).toBe(200);
    await engine.sendQueued(thread.id, "edited");
    expect(fake.calls.filter((c) => c.method === "session/prompt").at(-1)?.params.prompt).toEqual([
      { type: "text", text: "new text" },
    ]);
    await send("waiting", true);
    await engine.save(); // A background checkpoint during two outstanding ACP requests.
    const recoveryDir = join(root, "recovery");
    const journal = "delivery.journal";
    await writeJsonAtomic(join(recoveryDir, "state.json"), await readJson(path));
    await writeFile(join(recoveryDir, journal), await readFile(join(config.stateDir, journal)));
    const recoveredAcp = new FakeAcp();
    const recovered = new Engine(
      { ...config, stateDir: recoveryDir },
      () => recoveredAcp as unknown as AcpClient,
    );
    await recovered.initialize();
    cleanups.push(() => recovered.close());
    expect(recovered.detail(thread.id).turns.at(-1)?.status).toBe("interrupted");
    expect(recovered.summary(thread.id).queuedMessageCount).toBe(2);
    const entries = recovered.detail(thread.id).queuedMessages;
    expect(entries.map(({ id, status }) => [id, status])).toEqual([
      ["waiting", "queued"],
      ["cold", "dispatching"],
      ["edited", "dispatching"],
    ]);
    expect(entries.slice(1).every((m) => m.deliveryError?.retryable === false)).toBe(true);
    expect(
      await recovered.send(thread.id, { input: "cold", clientMessageId: "cold" }),
    ).toMatchObject({ status: "dispatching", deliveryError: { retryable: false } });
    await expect(recovered.sendQueued(thread.id, "cold")).rejects.toThrow();
    expect(recoveredAcp.calls).toHaveLength(0);
    await expect(readFile(join(recoveryDir, journal))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
