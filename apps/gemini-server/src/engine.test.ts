import { buildApp } from "./app";
import { registerGeminiKanban } from "./kanban";
import {
  AUTO_FINISH_INACTIVITY_MS,
  AUTO_FINISH_INTERVAL_MS,
  type ServerFrame,
} from "@codexnest/protocol";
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
import { toToolActivityItem } from "./replay-guard";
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
      { generateTitle, rootIdleReleaseMs: 0 },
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
      { generateTitle, rootIdleReleaseMs: 0 },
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
      { generateTitle, rootIdleReleaseMs: 0 },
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

  it("streams the snapshot through recovery before journal activation", async () => {
    const f = await fixture();
    const saved = (await readJson<Engine["data"]>(f.statePath))!;
    const largeText = '🪺 "ответ" \\ {}\n'.repeat(100_000);
    saved.threads[f.thread.id]!.detail.turns[0]!.items[0]!.text = largeText;
    await writeJsonAtomic(f.statePath, saved);
    await writeFile(f.journalPath, Buffer.concat([f.header, frame(f.enqueue)]));

    const restored = f.newEngine();
    cleanups.push(() => restored.close());
    const write = vi.spyOn(DeliverySnapshot.prototype, "write");
    try {
      await restored.initialize();
      expect(write).toHaveBeenCalledWith(f.statePath, restored.data);
    } finally {
      write.mockRestore();
    }

    const checkpoint = (await readJson<Engine["data"]>(f.statePath))!;
    const detail = checkpoint.threads[f.thread.id]!.detail;
    expect(detail.turns[0]!.items[0]!.text).toBe(largeText);
    expect(detail.queuedMessages.map((message) => message.id)).toEqual(["unknown"]);
    expect(checkpoint.deliveryJournal?.seq).toBe(1);
    await expect(readFile(f.journalPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.fake.calls).toEqual([]);
  });

  it("does not replace an incomplete snapshot or retire its journal", async () => {
    const f = await fixture();
    const incomplete = (await readFile(f.statePath, "utf8")).trimEnd().slice(0, -1);
    await writeFile(f.statePath, incomplete);
    await writeFile(f.journalPath, f.header);
    await expect(f.newEngine().initialize()).rejects.toThrow();
    expect(await readFile(f.statePath, "utf8")).toBe(incomplete);
    expect(await readFile(f.journalPath)).toEqual(f.header);
  });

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
  it("round-trips Antigravity question forms as userInput with drafts, const mapping, and history", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    await engine.send(thread.id, { input: "Ask questions", clientMessageId: "questions" });
    // ACP field shapes emitted by the Antigravity 1.5.29 ask_question tool.
    const properties = {
      q1: {
        type: "string",
        title: "Which color?",
        oneOf: [
          { const: "1", title: "Warm red" },
          { const: "2", title: "Cool blue" },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Which color?",
      },
      q2: {
        type: "array",
        title: "Which toppings?",
        items: {
          anyOf: [
            { const: "1", title: "Green olives" },
            { const: "2", title: "Mushrooms" },
          ],
        },
      },
      q2_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Which toppings?",
      },
      q3: {
        type: "string",
        title: "Any notes?",
      },
    };
    const question = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-question",
        mode: "form",
        message: "The agent has 3 questions.",
        requestedSchema: { type: "object", properties },
      },
      1,
    );
    const refresh = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/refresh`,
      headers,
    });
    expect(refresh.statusCode).toBe(200);
    const [attention] = refresh.json().snapshot.attention;
    expect(attention).toMatchObject({
      kind: "userInput",
      itemId: "ask-question",
      isBlocking: true,
      autoResolutionMs: null,
      draftKey: attention.id,
      draft: null,
      questions: [
        {
          id: "q1",
          header: "",
          question: "Which color?",
          multiSelect: false,
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: true,
          required: false,
          otherRequired: false,
          options: [
            { label: "Warm red", description: "" },
            { label: "Cool blue", description: "" },
          ],
        },
        {
          id: "q2",
          header: "",
          question: "Which toppings?",
          multiSelect: true,
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: true,
          required: false,
          otherRequired: false,
          options: [
            { label: "Green olives", description: "" },
            { label: "Mushrooms", description: "" },
          ],
        },
        {
          id: "q3",
          header: "",
          question: "Any notes?",
          multiSelect: false,
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: false,
          required: false,
          otherRequired: false,
          options: null,
        },
      ],
    });

    const draftResponse = await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${attention.id}/draft`,
      headers,
      payload: {
        answers: { q1: ["Cool blue", "  slightly teal  "] },
        currentQuestionId: "q2",
      },
    });
    expect(draftResponse.statusCode).toBe(200);
    expect(draftResponse.json()).toMatchObject({
      answers: { q1: ["Cool blue", "  slightly teal  "] },
      currentQuestionId: "q2",
      revision: 1,
    });
    expect(engine.snapshot().attention[0]).toMatchObject({
      id: attention.id,
      draft: {
        answers: { q1: ["Cool blue", "  slightly teal  "] },
        currentQuestionId: "q2",
        revision: 1,
      },
    });

    const result = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${attention.id}/respond`,
      headers,
      payload: {
        kind: "userInput",
        answers: {
          q1: ["Cool blue", "  slightly teal  "],
          q2: ["Mushrooms", "Green olives", "Basil"],
          q3: ["  keep spaces  "],
        },
      },
    });
    expect(result.statusCode).toBe(200);
    await expect(question).resolves.toEqual({
      action: "accept",
      content: {
        q1: "2",
        q1_other: "  slightly teal  ",
        q2: ["2", "1"],
        q2_other: "Basil",
        q3: "  keep spaces  ",
      },
    });
    expect(engine.snapshot().attention).toEqual([]);
    expect(engine.data.userInputDrafts?.[attention.id]).toBeUndefined();
    const responseItem = engine
      .detail(thread.id)
      .turns.at(-1)!
      .items.find((item) => item.type === "userInputResponse");
    expect(responseItem).toMatchObject({
      type: "userInputResponse",
      id: "ask-question-response",
      status: "completed",
      afterItemId: null,
      entries: [
        { header: "", question: "Which color?", answers: ["Cool blue", "  slightly teal  "] },
        {
          header: "",
          question: "Which toppings?",
          answers: ["Mushrooms", "Green olives", "Basil"],
        },
        { header: "", question: "Any notes?", answers: ["  keep spaces  "] },
      ],
    });
    const staleDraft = await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${attention.id}/draft`,
      headers,
      payload: { answers: {}, currentQuestionId: null },
    });
    expect(staleDraft.statusCode).toBe(409);
  });

  it("supports only-other answers, decline compatibility, and rejects missing required fields with 400", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    await engine.send(thread.id, { input: "Ask required", clientMessageId: "ask-required" });

    // 1. Optional single-choice answered with only-other free text.
    const onlyOther = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-only-other",
        mode: "form",
        message: "Color?",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "Which color?",
              oneOf: [{ const: "1", title: "Warm red" }],
            },
            q1_other: { type: "string", title: "Other" },
          },
        },
      },
      1,
    );
    const firstId = engine.snapshot().attention[0]!.id;
    const onlyOtherRes = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${firstId}/respond`,
      headers,
      payload: { kind: "userInput", answers: { q1: ["Custom sunset"] } },
    });
    expect(onlyOtherRes.statusCode).toBe(200);
    await expect(onlyOther).resolves.toEqual({
      action: "accept",
      content: { q1_other: "Custom sunset" },
    });

    // 2. Required fields rejected with 400 while preserving request and draft.
    const requiredQ = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-req",
        mode: "form",
        message: "Required question",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "Pick one",
              oneOf: [{ const: "a", title: "Alpha" }],
            },
            q1_other: { type: "string", title: "Reason" },
          },
          required: ["q1", "q1_other"],
        },
      },
      2,
    );
    const reqAttention = engine.snapshot().attention[0]!;
    expect(reqAttention).toMatchObject({
      kind: "userInput",
      questions: [{ id: "q1", required: true, otherRequired: true }],
    });
    await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${reqAttention.id}/draft`,
      headers,
      payload: { answers: { q1: ["Alpha"] }, currentQuestionId: "q1" },
    });
    const missingOther = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${reqAttention.id}/respond`,
      headers,
      payload: { kind: "userInput", answers: { q1: ["Alpha"] } },
    });
    expect(missingOther.statusCode).toBe(400);
    expect(missingOther.json().error.code).toBe("invalid_request");
    expect(engine.snapshot().attention).toHaveLength(1);
    expect(engine.data.userInputDrafts?.[reqAttention.id]).toBeDefined();

    // Compatible decline clears draft without adding userInputResponse.
    const declined = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${reqAttention.id}/respond`,
      headers,
      payload: { kind: "elicitation", action: "decline", content: null },
    });
    expect(declined.statusCode).toBe(200);
    await expect(requiredQ).resolves.toEqual({ action: "decline", content: null });
    expect(engine.data.userInputDrafts?.[reqAttention.id]).toBeUndefined();
    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.some((item) => item.id === "ask-req-response"),
    ).toBe(false);
  });

  it("cancels userInput forms with ACP action=cancel and clears drafts on cancel and disconnect", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    await engine.send(thread.id, { input: "Cancel test", clientMessageId: "cancel-q" });

    const schema = {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Pick one",
          oneOf: [{ const: "1", title: "One" }],
        },
      },
    };

    const qCancel = fake.onRequest(
      "elicitation/create",
      { sessionId: "native-session", mode: "form", message: "Q1", requestedSchema: schema },
      1,
    );
    const cancelId = engine.snapshot().attention[0]!.id;
    await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${cancelId}/draft`,
      headers,
      payload: { answers: { q1: ["One"] }, currentQuestionId: "q1" },
    });
    expect(engine.data.userInputDrafts?.[cancelId]).toBeDefined();
    await engine.cancel(thread.id);
    await expect(qCancel).resolves.toEqual({ action: "cancel" });
    expect(engine.data.userInputDrafts?.[cancelId]).toBeUndefined();
    expect(engine.snapshot().attention).toEqual([]);

    // Finish interrupted prompt and test disconnect cleanup.
    fake.pending[0]!.resolve({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("interrupted"));

    await engine.send(thread.id, { input: "Disconnect test", clientMessageId: "disconnect-q" });
    const qDisconnect = fake.onRequest(
      "elicitation/create",
      { sessionId: "native-session", mode: "form", message: "Q2", requestedSchema: schema },
      2,
    );
    const disconnectId = engine.snapshot().attention[0]!.id;
    await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${disconnectId}/draft`,
      headers,
      payload: { answers: { q1: ["One"] }, currentQuestionId: "q1" },
    });
    expect(engine.data.userInputDrafts?.[disconnectId]).toBeDefined();
    fake.close();
    await expect(qDisconnect).resolves.toEqual({ action: "cancel" });
    expect(engine.data.userInputDrafts?.[disconnectId]).toBeUndefined();
    expect(engine.snapshot().attention).toEqual([]);
  });

  it("round-trips separate otherAnswers in drafts and responses even when matching option titles, and validates malformed otherAnswers", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    await engine.send(thread.id, { input: "Ask with otherAnswers", clientMessageId: "ask-other" });

    const schema = {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Confirm?",
          oneOf: [
            { const: "yes", title: "Да" },
            { const: "no", title: "Нет" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
        q2: {
          type: "array",
          title: "Which toppings?",
          items: {
            anyOf: [
              { const: "1", title: "Green olives" },
              { const: "2", title: "Mushrooms" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other" },
      },
    };

    // 1. Only otherAnswers matching an option title (no radio selected) -> only q1_other in ACP content
    const qOnlyOther = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-other-only",
        mode: "form",
        message: "Confirm?",
        requestedSchema: schema,
      },
      1,
    );
    const firstId = engine.snapshot().attention[0]!.id;

    // Invalid otherAnswers in draft -> 400 validation_failed
    for (const badOther of [null, ["Да"], "Да", { q1: 123 }]) {
      const badDraft = await app.inject({
        method: "PUT",
        url: `/api/v1/attention/${firstId}/draft`,
        headers,
        payload: {
          answers: {},
          otherAnswers: badOther,
          currentQuestionId: "q1",
        },
      });
      expect(badDraft.statusCode).toBe(400);
      expect(badDraft.json().error.code).toBe("validation_failed");
    }

    // Empty / whitespace-only otherAnswers omits the field in saved draft
    const emptyOtherDraft = await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${firstId}/draft`,
      headers,
      payload: {
        answers: {},
        otherAnswers: { q1: "   ", q2: "" },
        currentQuestionId: "q1",
      },
    });
    expect(emptyOtherDraft.statusCode).toBe(200);
    expect(emptyOtherDraft.json().otherAnswers).toBeUndefined();
    expect(engine.snapshot().attention[0]).toMatchObject({
      id: firstId,
      draft: { answers: {}, currentQuestionId: "q1", revision: 1 },
    });
    expect((engine.snapshot().attention[0] as any).draft.otherAnswers).toBeUndefined();

    // Non-empty otherAnswers preserves whitespace and strips blank keys
    const savedDraft = await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${firstId}/draft`,
      headers,
      payload: {
        answers: {},
        otherAnswers: { q1: "Да", q2: "   " },
        currentQuestionId: "q1",
      },
    });
    expect(savedDraft.statusCode).toBe(200);
    expect(savedDraft.json()).toMatchObject({
      answers: {},
      otherAnswers: { q1: "Да" },
      currentQuestionId: "q1",
      revision: 2,
    });
    expect(engine.snapshot().attention[0]).toMatchObject({
      id: firstId,
      draft: {
        answers: {},
        otherAnswers: { q1: "Да" },
        currentQuestionId: "q1",
        revision: 2,
      },
    });

    // Invalid otherAnswers in respond -> 400 invalid_request, preserving request and draft
    for (const badOther of [null, ["Да"], "Да", { q1: ["Да"] }]) {
      const badRespond = await app.inject({
        method: "POST",
        url: `/api/v1/attention/${firstId}/respond`,
        headers,
        payload: {
          kind: "userInput",
          answers: {},
          otherAnswers: badOther,
        },
      });
      expect(badRespond.statusCode).toBe(400);
      expect(badRespond.json().error.code).toBe("invalid_request");
    }
    expect(engine.snapshot().attention).toHaveLength(1);
    expect(engine.data.userInputDrafts?.[firstId]?.otherAnswers).toEqual({ q1: "Да" });

    // Submit only otherAnswers matching an option title
    const resOnlyOther = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${firstId}/respond`,
      headers,
      payload: {
        kind: "userInput",
        answers: {},
        otherAnswers: { q1: "Да" },
      },
    });
    expect(resOnlyOther.statusCode).toBe(200);
    await expect(qOnlyOther).resolves.toEqual({
      action: "accept",
      content: { q1_other: "Да" },
    });
    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.find((item) => item.id === "ask-other-only-response"),
    ).toMatchObject({
      type: "userInputResponse",
      entries: [
        { header: "", question: "Confirm?", answers: ["Да"] },
        { header: "", question: "Which toppings?", answers: [] },
      ],
    });

    // 2. Selected radio + otherAnswers matching the exact same option title, plus multi-select with spaces
    const qBoth = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-other-both",
        mode: "form",
        message: "Confirm again?",
        requestedSchema: schema,
      },
      2,
    );
    const secondId = engine.snapshot().attention[0]!.id;
    const draftBoth = await app.inject({
      method: "PUT",
      url: `/api/v1/attention/${secondId}/draft`,
      headers,
      payload: {
        answers: { q1: ["Да"], q2: ["Green olives"] },
        otherAnswers: { q1: "Да", q2: "  Mushrooms  " },
        currentQuestionId: "q2",
      },
    });
    expect(draftBoth.statusCode).toBe(200);
    expect(draftBoth.json().otherAnswers).toEqual({ q1: "Да", q2: "  Mushrooms  " });

    const resBoth = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${secondId}/respond`,
      headers,
      payload: {
        kind: "userInput",
        answers: { q1: ["Да"], q2: ["Green olives"] },
        otherAnswers: { q1: "Да", q2: "  Mushrooms  " },
      },
    });
    expect(resBoth.statusCode).toBe(200);
    await expect(qBoth).resolves.toEqual({
      action: "accept",
      content: {
        q1: "yes",
        q1_other: "Да",
        q2: ["1"],
        q2_other: "  Mushrooms  ",
      },
    });
    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.find((item) => item.id === "ask-other-both-response"),
    ).toMatchObject({
      type: "userInputResponse",
      entries: [
        { header: "", question: "Confirm?", answers: ["Да", "Да"] },
        { header: "", question: "Which toppings?", answers: ["Green olives", "  Mushrooms  "] },
      ],
    });
  });

  it("keeps ordinary MCP elicitation forms as kind=elicitation", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    await engine.send(thread.id, { input: "MCP form", clientMessageId: "mcp-form" });
    const properties = {
      file: { type: "string", title: "Target file" },
      confirm: { type: "boolean", title: "Confirm?" },
      mode: { type: "string", title: "Mode", enum: ["fast", "safe"] },
    };
    const question = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        mode: "form",
        message: "Configure MCP tool",
        requestedSchema: { type: "object", properties, required: ["file"] },
      },
      1,
    );
    const [attention] = engine.snapshot().attention;
    expect(attention).toMatchObject({
      kind: "elicitation",
      mode: "form",
      message: "Configure MCP tool",
      schema: { properties, required: ["file"] },
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/attention/${attention!.id}/respond`,
      headers,
      payload: {
        kind: "elicitation",
        action: "accept",
        content: { file: "src/index.ts", confirm: true, mode: "safe" },
      },
    });
    expect(res.statusCode).toBe(200);
    await expect(question).resolves.toEqual({
      action: "accept",
      content: { file: "src/index.ts", confirm: true, mode: "safe" },
    });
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

describe("rootWorkingAcp warm keep-alive and release-on-demand", () => {
  it("keeps the root working ACP client warm across consecutive turns and closes only after rootIdleReleaseMs (then runs deferred titles)", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-warm-keepalive-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
        GEMININEST_ROOT_WORKING_ACP: "1",
      }),
      token: "t".repeat(48),
    };
    await writeJsonAtomic(join(config.configDir, "connection.json"), {
      proxy: "http://unused.example:3128",
      authenticated: true,
    });
    const clients: Array<{ fake: FakeAcp; closed: boolean }> = [];
    const generateTitle = vi.fn(async () => "Тёплый клиент");
    const engine = new Engine(
      config,
      () => {
        const fake = new FakeAcp();
        const record = { fake, closed: false };
        const origClose = fake.close.bind(fake);
        fake.close = () => {
          record.closed = true;
          origClose();
        };
        clients.push(record);
        return fake as unknown as AcpClient;
      },
      { rootIdleReleaseMs: 140, generateTitle },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "warm-thread");

    await engine.send(thread.id, { input: "Первый ход", clientMessageId: "m1" });
    expect(clients).toHaveLength(1);
    const first = clients[0]!;
    first.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Client stays warm after end_turn and title generation does not kill it prematurely.
    await delay(50);
    expect(first.closed).toBe(false);
    expect(generateTitle).not.toHaveBeenCalled();

    // Second turn within rootIdleReleaseMs reuses the same warm ACP client without session/load!
    await engine.send(thread.id, { input: "Второй ход", clientMessageId: "m2" });
    expect(clients).toHaveLength(1);
    expect(first.fake.calls.filter((c) => c.method === "session/load")).toHaveLength(0);
    expect(first.fake.calls.filter((c) => c.method === "session/new")).toHaveLength(1);
    first.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(first.closed).toBe(false);

    // After rootIdleReleaseMs elapses with no activity, the client closes and deferred title runs.
    await vi.waitFor(() => expect(first.closed).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(engine.summary(thread.id).title).toBe("Тёплый клиент"));
    expect(generateTitle).toHaveBeenCalledTimes(1);
  });

  it("releases idle rootWorkingAcp client on demand for ordinary CLI (readUsage, warm, readModels), selectAccount, and relogin without killing busy clients", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-release-demand-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
        GEMININEST_ROOT_WORKING_ACP: "1",
      }),
      token: "t".repeat(48),
    };

    const clientsByAccount = new Map<string, Array<{ fake: FakeAcp; closed: boolean }>>();
    const latest = (accountId: string) => clientsByAccount.get(accountId)?.at(-1);
    const now = 1_800_000_000_000;
    const events: string[] = [];

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new FakeAcp();
        const record = { fake, closed: false };
        const origClose = fake.close.bind(fake);
        fake.close = () => {
          record.closed = true;
          origClose();
        };
        const list = clientsByAccount.get(connection.accountId) ?? [];
        list.push(record);
        clientsByAccount.set(connection.accountId, list);
        return fake as unknown as AcpClient;
      },
      {
        rootIdleReleaseMs: 60_000,
        pollRateLimits: false,
        pollModels: false,
        accounts: {
          poll: false,
          now: () => now,
          readVersion: async () => "1.5.9",
          verifyToken: async (token) => ({
            auth_method: "consumer",
            email: `${token.split("-")[0]}@example.test`,
            token: { access_token: `a-${token}`, refresh_token: token },
          }),
          readUsage: async (profile) => {
            events.push(`readUsage:${profile.id}:closed=${latest(profile.id)?.closed ?? true}`);
            return {
              primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + 5 * 3600_000 },
              secondary: {
                usedPercent: 10,
                windowDurationMins: 10_080,
                resetsAt: now + 5 * 86400_000,
              },
            };
          },
          warmAccount: async (profile) => {
            events.push(`warm:${profile.id}:closed=${latest(profile.id)?.closed ?? true}`);
          },
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    const add = (token: string, accountId?: string) =>
      engine.accounts.importRefreshToken({
        refreshToken: token,
        proxy: { enabled: false, protocol: "http", value: "" },
        accountId,
      });
    const acc1 = (await add("first-tok")).accounts[0]!.id;
    const acc2 = (await add("second-tok")).accounts[1]!.id;
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "demand-thread");

    // 1. Start and finish a turn on acc1 -> acc1 stays warm.
    await engine.send(thread.id, { input: "one", clientMessageId: "m1" });
    const c1 = latest(acc1)!;
    c1.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(c1.closed).toBe(false);

    // 2. accounts.refresh(acc1) releases idle acc1 BEFORE readUsage runs.
    events.length = 0;
    await engine.accounts.refresh(acc1);
    expect(c1.closed).toBe(true);
    expect(events).toEqual([`readUsage:${acc1}:closed=true`]);

    // 3. Re-warm acc1, then selectAccount(acc2) closes idle acc1 immediately!
    await engine.send(thread.id, { input: "two", clientMessageId: "m2" });
    const c2 = latest(acc1)!;
    expect(c2).not.toBe(c1);
    c2.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(c2.closed).toBe(false);

    await engine.selectAccount(acc2);
    expect(c2.closed).toBe(true);

    // 4. Warm acc2, then relogin on acc2 releases idle acc2 before credential replacement!
    await engine.send(thread.id, { input: "three", clientMessageId: "m3" });
    const c3 = latest(acc2)!;
    c3.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(c3.closed).toBe(false);

    await add("second-renewed", acc2);
    expect(c3.closed).toBe(true);

    // 5. Warm acc1 (slot 0 in warm schedule), then setWarmLimits + refresh releases idle acc1 before warm!
    await engine.selectAccount(acc1);
    await engine.send(thread.id, { input: "four", clientMessageId: "m4" });
    const c4 = latest(acc1)!;
    c4.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(c4.closed).toBe(false);

    events.length = 0;
    await engine.accounts.setWarmLimits(true);
    await engine.accounts.refresh(acc1);
    expect(c4.closed).toBe(true);
    expect(events).toContain(`warm:${acc1}:closed=true`);

    // 6. While acc1 is BUSY, releaseIdleRootClients({ immediate: true }) does NOT close it!
    await engine.send(thread.id, { input: "busy", clientMessageId: "m5" });
    const c5 = latest(acc1)!;
    await engine.releaseIdleRootClients({ immediate: true, accountId: acc1 });
    expect(c5.closed).toBe(false);
    c5.fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(c5.closed).toBe(false);

    // 7. withNativeConnection (readModels) releases idle acc1 immediately before ordinary CLI.
    await engine.readModels().catch(() => undefined);
    expect(c5.closed).toBe(true);
  });
});

describe("Non-blocking POST /api/v1/threads/:id/queue on cold start", () => {
  it("returns HTTP 200 immediately before slow cold load(), deduplicates retries, emits timing, and dispatches once load resolves", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-fast-queue-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
        GEMININEST_ROOT_WORKING_ACP: "1",
      }),
      token: "t".repeat(48),
    };
    await writeJsonAtomic(join(config.configDir, "connection.json"), {
      proxy: "http://unused.example:3128",
      authenticated: true,
    });

    const loadGate = Promise.withResolvers<void>();
    const clients: FakeAcp[] = [];
    const engine = new Engine(
      config,
      () => {
        const fake = new FakeAcp();
        const origRequest = fake.request.bind(fake);
        fake.request = async (method: string, params: any) => {
          if (method === "session/load") {
            await loadGate.promise;
          }
          return origRequest(method, params);
        };
        clients.push(fake);
        return fake as unknown as AcpClient;
      },
      { rootIdleReleaseMs: 60_000 },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "fast-queue-thread");
    await engine.enableDeliveryJournal();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());

    const headers = { authorization: `Bearer ${config.token}` };

    // Establish nativeId on turn 1, then release the client to simulate a cold start.
    await engine.send(thread.id, { input: "seed", clientMessageId: "seed" });
    clients[0]!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await engine.releaseIdleRootClients({ immediate: true });
    expect(clients).toHaveLength(1);

    // Cold start session/load is blocked on loadGate!
    const timings: Array<Record<string, unknown>> = [];
    engine.on("sendTiming", (event) => timings.push(event));

    const startedAt = performance.now();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "cold fast message", clientMessageId: "cold-1" },
    });
    const elapsedMs = performance.now() - startedAt;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "cold-1", status: "queued", text: "cold fast message" });
    expect(elapsedMs).toBeLessThan(500);

    // Background load() is in flight while HTTP already returned!
    await vi.waitFor(() => expect(clients).toHaveLength(2));
    expect(clients[1]!.pending).toHaveLength(0);
    expect(engine.activeCount).toBeGreaterThan(0);

    // Idempotent retry with the same clientMessageId returns immediately without double-sending.
    const retry = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "cold fast message", clientMessageId: "cold-1" },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ id: "cold-1", status: "queued" });

    // Conflicting clientMessageId still fails synchronously with 409.
    const conflict = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "different text", clientMessageId: "cold-1" },
    });
    expect(conflict.statusCode).toBe(409);

    // Unblock session/load after >1s so SendTiming captures both fast httpMs and slow dispatchMs!
    await delay(1_050);
    loadGate.resolve();
    await vi.waitFor(() => expect(clients[1]!.pending).toHaveLength(1));
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);
    expect(clients[1]!.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);

    clients[1]!.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    });
    await vi.waitFor(() => expect(timings).toHaveLength(1));
    expect(timings[0]).toMatchObject({
      event: "gemini.send.timing",
      route: "queue",
      status: 200,
      client: "cold",
      session: "load",
      observation: "activity",
    });
    expect(timings[0]!.httpMs as number).toBeLessThan(500);
    expect(timings[0]!.dispatchMs as number).toBeGreaterThanOrEqual(1_000);

    clients[1]!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Next POST /queue on the now-warm client dispatches inline immediately without queue delay!
    const warmRes = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "warm follow-up", clientMessageId: "warm-2" },
    });
    expect(warmRes.statusCode).toBe(200);
    expect(clients).toHaveLength(2);
    expect(clients[1]!.pending).toHaveLength(1);
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);
    clients[1]!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("rolls back safely to queued with retryable deliveryError when cold load() fails and allows clean retry without double-send", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-fast-queue-fail-"));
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

    let failLoad = true;
    const fake = new FakeAcp();
    const origRequest = fake.request.bind(fake);
    fake.request = async (method: string, params: any) => {
      if ((method === "session/new" || method === "session/load") && failLoad) {
        throw new Error("Simulated cold load failure");
      }
      return origRequest(method, params);
    };
    const engine = new Engine(config, () => fake as unknown as AcpClient);
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine);
    cleanups.push(() => app.close());

    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "fail-queue-thread");
    const headers = { authorization: `Bearer ${config.token}` };

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "retry me", clientMessageId: "fail-1" },
    });
    expect(res.statusCode).toBe(200);

    // Wait for background load() failure to mark message queued with retryable deliveryError.
    await vi.waitFor(() => {
      const queued = engine.detail(thread.id).queuedMessages;
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        id: "fail-1",
        status: "queued",
        deliveryError: { retryable: true },
      });
    });
    // No orphan/stuck inProgress turn was created!
    expect(engine.detail(thread.id).turns).toEqual([]);
    expect(engine.summary(thread.id).currentTurnId).toBeNull();
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(0);

    // Manual retry via POST /queue/:messageId/send succeeds cleanly once load works.
    failLoad = false;
    const retryRes = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue/fail-1/send`,
      headers,
    });
    expect(retryRes.statusCode).toBe(200);
    expect(fake.pending).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("rejects POST /queue synchronously with 503 when no authenticated account exists and cancels pending cold load on delete", async () => {
    const { engine, fake, config, thread } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };

    // Delete during blocked cold load prevents session/prompt from ever being sent.
    const loadGate = Promise.withResolvers<void>();
    const origRequest = fake.request.bind(fake);
    fake.request = async (method: string, params: any) => {
      if (method === "session/new") await loadGate.promise;
      return origRequest(method, params);
    };

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "delete before load", clientMessageId: "del-1" },
    });
    expect(res.statusCode).toBe(200);
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/threads/${thread.id}/queue/del-1`,
      headers,
    });
    expect(del.statusCode).toBe(200);
    loadGate.resolve();
    await vi.waitFor(() => expect(engine.activeCount).toBe(0));
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(0);

    // Removing the account causes synchronous 503 validation failure on POST /queue for a new thread.
    const { thread: freshThread } = await engine.createThread(
      engine.data.projects[0]!.id,
      "no-account-thread",
    );
    const accountId = engine.accounts.status().accounts[0]!.id;
    await engine.removeAccount(accountId);
    const noAcc = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${freshThread.id}/queue`,
      headers,
      payload: { input: "no account", clientMessageId: "no-acc" },
    });
    expect(noAcc.statusCode).toBe(503);
  });

  it("automatically dispatches M2 when M1 is deleted during blocked cold session/load and M2 is queued", async () => {
    const { engine, fake, config, thread } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };

    // Establish nativeId on turn 1, then reset connection so the next send hits cold session/load.
    await engine.send(thread.id, { input: "seed", clientMessageId: "seed-m2" });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await engine.resetConnection();

    const loadGate = Promise.withResolvers<void>();
    const origRequest = fake.request.bind(fake);
    fake.request = async (method: string, params: any) => {
      if (method === "session/load") await loadGate.promise;
      return origRequest(method, params);
    };

    // 1. Send M1 on cold start -> starts background dispatch blocked on session/load.
    const r1 = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "message one", clientMessageId: "m1-del" },
    });
    expect(r1.statusCode).toBe(200);

    // 2. While session/load is still pending, delete M1 and send M2!
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/threads/${thread.id}/queue/m1-del`,
      headers,
    });
    expect(del.statusCode).toBe(200);

    const r2 = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "message two", clientMessageId: "m2-next" },
    });
    expect(r2.statusCode).toBe(200);

    // 3. Unblock session/load -> M1 must NOT be prompted, M2 must be dispatched automatically!
    loadGate.resolve();
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1));
    const prompts = fake.calls.filter((c) => c.method === "session/prompt");
    expect(prompts.map((p) => p.params.prompt[0].text)).toEqual(["seed", "message two"]);
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });
});

describe("Checkpoint minimization in commitDelivery", () => {
  it("avoids full state.json checkpoints on sends with historical quotaRecovery, unchanged session_info_update, or unchanged cold session/load", async () => {
    const { engine, fake, config, thread } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    await engine.enableDeliveryJournal();
    const headers = { authorization: `Bearer ${config.token}` };

    // Turn 1 establishes nativeId & completes, then flush checkpoint.
    await engine.send(thread.id, { input: "initial", clientMessageId: "init-1" });
    fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await engine.save();

    // Simulate historical completed quotaRecovery on this thread (must NOT force checkpoint!).
    engine.thread(thread.id).quotaRecovery = {
      continuationId: "old-cont",
      failedAccountId: engine.thread(thread.id).accountId!,
      failedTurnId: engine.detail(thread.id).turns[0]!.id,
      reason: "quota",
      state: "continued",
    };
    await engine.save();

    const writeSpy = vi.spyOn(DeliverySnapshot.prototype, "write");
    const stageSpy = vi.spyOn(DeliverySnapshot.prototype, "stage");
    try {
      // Unchanged session_info_update while idle must NOT dirty checkpointThreads or schedule a save!
      const currentTitle = engine.summary(thread.id).title;
      fake.update({ sessionUpdate: "session_info_update", title: currentTitle });
      await delay(140);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(stageSpy).not.toHaveBeenCalled();

      // Warm POST /queue must use delivery.journal only (ZERO full state.json checkpoints!).
      const res1 = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/queue`,
        headers,
        payload: { input: "warm journal only", clientMessageId: "j-1" },
      });
      expect(res1.statusCode).toBe(200);
      expect(fake.pending).toHaveLength(1);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(stageSpy).not.toHaveBeenCalled();

      // Finish turn 2: finish() must clear the pending 100ms schedule timer so only 1 saveThread runs!
      fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "r2" } });
      fake.pending.shift()!.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
      await delay(150);
      // Only finish()'s single non-blocking stage() ran; no fallback full write()!
      expect(stageSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).not.toHaveBeenCalled();

      // Reset connection to simulate cold session/load with identical configOptions.
      await engine.resetConnection();
      stageSpy.mockClear();
      writeSpy.mockClear();

      const res2 = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/queue`,
        headers,
        payload: { input: "cold journal only", clientMessageId: "j-2" },
      });
      expect(res2.statusCode).toBe(200);
      await vi.waitFor(() => expect(fake.pending).toHaveLength(1));
      expect(writeSpy).not.toHaveBeenCalled();
      expect(stageSpy).not.toHaveBeenCalled();

      fake.pending.shift()!.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    } finally {
      writeSpy.mockRestore();
      stageSpy.mockRestore();
    }
  });
});

describe("GeminiNest worker memory sync", () => {
  it("records memory hash on initialWorkerContext turn, injects only on change, persists hash across restarts, and keeps UI text clean", async () => {
    const { engine, fake, config, project } = await setup();
    const { thread: workerThread } = await engine.createThread(
      project.id,
      "worker-sync-initial",
      undefined,
      { workerContext: "Ты работаешь как «Бэкенд»." },
    );
    let currentMemory = "Актуальные записи памяти работника Nest\nСейчас сохранённых записей нет.";
    const turnMemory = vi.fn(async () => currentMemory);
    engine.setWorkerSummaryProvider(
      (id) =>
        id === workerThread.id ? { workerSession: { workerId: "backend", name: "Бэкенд" } } : {},
      undefined,
      turnMemory,
    );
    const prompts = () => fake.calls.filter(({ method }) => method === "session/prompt");

    // Turn 1: initialWorkerContext already has the initial snapshot; hash is recorded on completion.
    await engine.send(workerThread.id, { input: "First task", clientMessageId: "t1" });
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]!.params.prompt[0].text).toContain("Ты работаешь как «Бэкенд».");
    expect(prompts()[0]!.params.prompt[0].text).not.toContain("<nest_worker_memory>");
    // Not committed before turn completes.
    expect(engine.thread(workerThread.id).lastWorkerMemoryHash).toBeUndefined();
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThread.id).state).toBe("completed"));
    const expectedHash1 = createHash("sha256").update(currentMemory).digest("hex");
    expect(engine.thread(workerThread.id).lastWorkerMemoryHash).toBe(expectedHash1);

    // Turn 2: unchanged memory -> nothing injected.
    await engine.send(workerThread.id, { input: "Second task", clientMessageId: "t2" });
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]!.params.prompt[0].text).toBe("Second task");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThread.id).state).toBe("completed"));

    // Turn 3: memory changed (including angle brackets) -> injected into ACP prompt, UI text unchanged.
    currentMemory =
      'Актуальные записи памяти работника Nest\nРабочие заметки, проект (25/2200 символов)\n"Use <npm test> cleanly"';
    await engine.send(workerThread.id, { input: "Third task", clientMessageId: "t3" });
    expect(prompts()).toHaveLength(3);
    const thirdPrompt = prompts()[2]!.params.prompt[0].text;
    expect(thirdPrompt).toContain("<nest_worker_memory>");
    expect(thirdPrompt).toContain("Use \\u003cnpm test\\u003e cleanly");
    expect(thirdPrompt).toContain("Сообщение пользователя:\nThird task");
    expect(engine.detail(workerThread.id).turns[2]?.items[0]).toMatchObject({
      type: "userMessage",
      text: "Third task",
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThread.id).state).toBe("completed"));
    const expectedHash2 = createHash("sha256").update(currentMemory).digest("hex");
    expect(engine.thread(workerThread.id).lastWorkerMemoryHash).toBe(expectedHash2);

    // Verify persisted state.json exported on close contains only the compact sha256 hash, not full memory text.
    await engine.close();
    const savedState = await readFile(join(config.stateDir, "state.json"), "utf8");
    expect(savedState).toContain(expectedHash2);
    expect(savedState).not.toContain("Use <npm test> cleanly");

    // Restart engine from disk: Turn 4 with same memory must NOT re-inject.
    const restarted = new Engine(config, () => fake as unknown as AcpClient);
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    restarted.setWorkerSummaryProvider(
      (id) =>
        id === workerThread.id ? { workerSession: { workerId: "backend", name: "Бэкенд" } } : {},
      undefined,
      turnMemory,
    );
    expect(restarted.thread(workerThread.id).lastWorkerMemoryHash).toBe(expectedHash2);
    await restarted.send(workerThread.id, { input: "Fourth task", clientMessageId: "t4" });
    expect(prompts()).toHaveLength(4);
    expect(prompts()[3]!.params.prompt[0].text).toBe("Fourth task");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(restarted.summary(workerThread.id).state).toBe("completed"));
  });

  it("records baseline hash on kanban:<id>:start via KanbanService and syncs changes on subsequent resume/direct turns", async () => {
    const { engine, fake, config, project } = await setup();
    engine.data.taskDefaults.classifyTasks = false;
    engine.data.models = [
      {
        id: "gemini",
        displayName: "Gemini",
        description: "",
        isDefault: true,
        reasoningEfforts: [],
      },
    ];
    const workers = new WorkerStore(join(config.stateDir, "kanban", "workers"));
    const projectKey = await workers.projectKey(project.path);
    const worker = await workers.create(
      {
        name: "Backend",
        role: "Backend engineer",
        instructions: "Check invariants.",
        settings: { gemini: { collaborationMode: "default", model: "gemini" } },
      },
      projectKey,
    );
    await workers.changeMemory(worker.id, projectKey, {
      action: "add",
      kind: "notes",
      scope: "project",
      text: "Initial fact v1",
    });

    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    const cardRes = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/cards`,
      headers,
      payload: {
        description: "Run board task",
        clientCreationId: randomUUID(),
        workerId: worker.id,
      },
    });
    expect(cardRes.statusCode).toBe(200);
    const cardId = cardRes.json().cards[0].id as string;
    const execRes = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/actions`,
      headers,
      payload: { action: "execute", cardIds: [cardId], clientActionId: randomUUID() },
    });
    expect(execRes.statusCode).toBe(200);

    const prompts = () => fake.calls.filter(({ method }) => method === "session/prompt");
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const workerThreadId = Object.keys(engine.data.threads).find(
      (id) => engine.summary(id).workerSession?.workerId === worker.id,
    )!;
    expect(workerThreadId).toBeTruthy();

    // Turn 1 (kanban:<id>:start): already has worker.context; no <nest_worker_memory> wrapper.
    expect(prompts()[0]!.params.prompt[0].text).toContain("Initial fact v1");
    expect(prompts()[0]!.params.prompt[0].text).not.toContain("<nest_worker_memory>");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThreadId).state).toBe("completed"));
    expect(engine.thread(workerThreadId).lastWorkerMemoryHash).toMatch(/^[0-9a-f]{64}$/);

    // Turn 2 (resume/follow-up) with unchanged memory: must NOT resend memory.
    await engine.send(workerThreadId, {
      input: "Follow-up without memory changes",
      clientMessageId: `kanban:${randomUUID()}:resume`,
    });
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]!.params.prompt[0].text).toBe("Follow-up without memory changes");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThreadId).state).toBe("completed"));

    // Update worker memory externally and send Turn 3 -> updated memory IS injected.
    await workers.changeMemory(worker.id, projectKey, {
      action: "add",
      kind: "notes",
      scope: "project",
      text: "Updated fact v2",
    });
    await engine.send(workerThreadId, {
      input: "Check after memory update",
      clientMessageId: "direct-after-update",
    });
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]!.params.prompt[0].text).toContain("<nest_worker_memory>");
    expect(prompts()[2]!.params.prompt[0].text).toContain("Updated fact v2");
    expect(prompts()[2]!.params.prompt[0].text).toContain(
      "Сообщение пользователя:\nCheck after memory update",
    );
    expect(engine.detail(workerThreadId).turns[2]?.items[0]).toMatchObject({
      text: "Check after memory update",
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(workerThreadId).state).toBe("completed"));
  });

  it("handles legacy threads without lastWorkerMemoryHash, failed turns, workerTurnMemory errors, non-worker threads, and commandWait continuations safely", async () => {
    const { engine, fake, config, project, thread: regularThread } = await setup();
    const { thread: legacyWorker } = await engine.createThread(project.id, "legacy-worker");
    let currentMemory = 'Актуальные записи памяти работника Nest\n"Legacy fact 1"';
    let failMemoryRead = false;
    const turnMemory = vi.fn(async () => {
      if (failMemoryRead) throw new Error("disk error");
      return currentMemory;
    });
    engine.setWorkerSummaryProvider(
      (id) =>
        id === legacyWorker.id ? { workerSession: { workerId: "legacy", name: "Legacy" } } : {},
      undefined,
      turnMemory,
    );
    const prompts = () => fake.calls.filter(({ method }) => method === "session/prompt");

    // 1. Non-worker thread never calls workerTurnMemory and never injects memory.
    await engine.send(regularThread.id, { input: "Regular message", clientMessageId: "reg-1" });
    expect(turnMemory).not.toHaveBeenCalled();
    expect(prompts()[0]!.params.prompt[0].text).toBe("Regular message");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(regularThread.id).state).toBe("completed"));
    // FakeAcp returns the same sessionId ("native-session") for every session/new call;
    // separate nativeId so fake.update() routes tool_call events to legacyWorker below.
    engine.thread(regularThread.id).nativeId = "regular-native-session";

    // 2. Legacy worker thread (no lastWorkerMemoryHash) receives current memory on first turn.
    expect(engine.thread(legacyWorker.id).lastWorkerMemoryHash).toBeUndefined();
    await engine.send(legacyWorker.id, { input: "Legacy turn 1", clientMessageId: "leg-1" });
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]!.params.prompt[0].text).toContain("<nest_worker_memory>");
    expect(prompts()[1]!.params.prompt[0].text).toContain("Legacy fact 1");

    // If this turn fails, lastWorkerMemoryHash must NOT be updated so the next turn retries delivery.
    fake.pending.shift()!.reject(new Error("transient network error"));
    await vi.waitFor(() => expect(engine.summary(legacyWorker.id).state).toBe("failed"));
    expect(engine.thread(legacyWorker.id).lastWorkerMemoryHash).toBeUndefined();

    // Retry turn succeeds and commits hash.
    await engine.send(legacyWorker.id, { input: "Legacy retry", clientMessageId: "leg-2" });
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]!.params.prompt[0].text).toContain("<nest_worker_memory>");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(legacyWorker.id).state).toBe("completed"));
    const committedHash = createHash("sha256").update(currentMemory).digest("hex");
    expect(engine.thread(legacyWorker.id).lastWorkerMemoryHash).toBe(committedHash);

    // 3. workerTurnMemory error must not block sending and must preserve lastWorkerMemoryHash.
    failMemoryRead = true;
    await engine.send(legacyWorker.id, { input: "Send despite error", clientMessageId: "leg-3" });
    expect(prompts()).toHaveLength(4);
    expect(prompts()[3]!.params.prompt[0].text).toBe("Send despite error");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(legacyWorker.id).state).toBe("completed"));
    expect(engine.thread(legacyWorker.id).lastWorkerMemoryHash).toBe(committedHash);
    failMemoryRead = false;

    // 4. commandWait continuation must NOT inject memory even if memory changed while waiting.
    await engine.send(legacyWorker.id, { input: "Run long command", clientMessageId: "leg-4" });
    expect(prompts()).toHaveLength(5);
    const turnId = engine.detail(legacyWorker.id).turns.at(-1)!.id;
    const exitFile = join(config.stateDir, "command-waits", turnId, "exit");
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "wait-call-1",
      name: "run_command",
      title: "Run command",
      status: "in_progress",
      rawInput: {
        CommandLine: `if ( true ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > '${exitFile}'); exit "$status"`,
        toolSummary: "Long command",
      },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() =>
      expect(engine.thread(legacyWorker.id).commandWait?.expiresAt).toBeDefined(),
    );

    // Change memory while background command is running.
    currentMemory = 'Актуальные записи памяти работника Nest\n"Changed during commandWait"';
    const callsBeforeContinuation = turnMemory.mock.calls.length;
    await mkdir(join(config.stateDir, "command-waits", turnId), { recursive: true });
    await writeFile(exitFile, "0\n");

    await vi.waitFor(() => expect(prompts()).toHaveLength(6), { timeout: 4_000 });
    expect(turnMemory.mock.calls.length).toBe(callsBeforeContinuation);
    expect(prompts()[5]!.params.prompt[0].text).not.toContain("<nest_worker_memory>");
    expect(prompts()[5]!.params.prompt[0].text).not.toContain("Changed during commandWait");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(legacyWorker.id).state).toBe("completed"));

    // Next real user turn DOES receive the memory changed during commandWait.
    await engine.send(legacyWorker.id, { input: "After wait", clientMessageId: "leg-5" });
    expect(prompts()).toHaveLength(7);
    expect(prompts()[6]!.params.prompt[0].text).toContain("<nest_worker_memory>");
    expect(prompts()[6]!.params.prompt[0].text).toContain("Changed during commandWait");
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(legacyWorker.id).state).toBe("completed"));
  });

  it("expands built-in /grilling in session/prompt without altering displayed user text and honors disabling", async () => {
    const { engine, fake, project, config } = await setup(undefined, {
      GEMININEST_ROOT_WORKING_ACP: "1",
    });
    const { thread } = await engine.createThread(project.id);
    const prompts = () => fake.calls.filter((call) => call.method === "session/prompt");

    await engine.send(thread.id, {
      input: "/grilling review my rollout plan",
      clientMessageId: "grill-1",
    });
    expect(prompts()).toHaveLength(1);
    const sentPrompt = prompts()[0]!.params.prompt[0].text as string;
    expect(sentPrompt).toContain(`Requested project directory: ${JSON.stringify(project.path)}`);
    expect(sentPrompt).toContain('<skill name="grilling"');
    expect(sentPrompt).toContain("design tree");
    expect(sentPrompt.endsWith("\n\n/grilling review my rollout plan")).toBe(true);
    expect(engine.detail(thread.id).turns[0]?.items[0]).toMatchObject({
      type: "userMessage",
      text: "/grilling review my rollout plan",
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    // Disable built-in grilling: prompt must not be sent and queued message gets retryable error.
    const builtinSkillPath = join(config.nativeDir, "nest-builtin-skills", "grilling", "SKILL.md");
    (engine.data.skillOverrides ??= {})[builtinSkillPath] = false;
    await expect(
      engine.send(thread.id, {
        input: "/grilling second try",
        clientMessageId: "grill-2",
      }),
    ).rejects.toMatchObject({ code: "validation_failed", statusCode: 400 });
    expect(prompts()).toHaveLength(1);
    expect(engine.detail(thread.id).queuedMessages[0]).toMatchObject({
      id: "grill-2",
      text: "/grilling second try",
      deliveryError: { retryable: true },
    });

    // Re-enable built-in grilling and retry from queue.
    engine.data.skillOverrides[builtinSkillPath] = true;
    await engine.sendQueued(thread.id, "grill-2");
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]!.params.prompt[0].text).toContain('<skill name="grilling"');
    expect(engine.detail(thread.id).turns[1]?.items[0]).toMatchObject({
      type: "userMessage",
      text: "/grilling second try",
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("includes IMAGE_DELIVERY_CONTEXT in new-turn prompts and authorizes completed tool image paths only", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "Show an image", clientMessageId: "img-ctx-1" });
    const promptParts = fake.calls.filter((c) => c.method === "session/prompt")[0]!.params.prompt;
    expect(promptParts[0].text).toBe("Show an image");
    expect(
      promptParts.some(
        (part: any) =>
          part.type === "text" &&
          part.text.includes("In GeminiNest, images returned by tools") &&
          part.text.includes("read_file") &&
          !part.text.includes("rootWorkingAcp"),
      ),
    ).toBe(true);

    // In-progress read_file must not authorize image path yet.
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "read-img-1",
      name: "read_file",
      title: "read_file",
      status: "in_progress",
      rawInput: { Path: "/tmp/external-shot.png" },
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/external-shot.png")).toBe(false);

    // Failed read_file must not authorize image path.
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "read-img-failed",
      name: "read_file",
      title: "read_file",
      status: "failed",
      rawInput: { Path: "/tmp/failed-shot.png" },
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/failed-shot.png")).toBe(false);

    // Non-image tool (run_command) printing an image path must not authorize it.
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-img",
      name: "run_command",
      title: "run_command",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "/tmp/from-shell.png" } }],
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/from-shell.png")).toBe(false);

    // Completed read_file authorizes the exact image path.
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "read-img-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "Image loaded" } }],
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/external-shot.png")).toBe(true);
    expect(engine.hasToolImagePath(thread.id, "/tmp/other.png")).toBe(false);
    expect(engine.hasToolImagePath("unknown-thread", "/tmp/external-shot.png")).toBe(false);

    // Completed image-generator subagent authorizes generated image path from content.
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "gen-img-1",
      name: "invoke_subagent",
      title: "invoke_subagent",
      status: "completed",
      rawInput: { TypeName: "image-generator", Prompt: "Draw a cat" },
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Subagent completed. Saved generated image to /tmp/generated-cat.webp",
          },
        },
      ],
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/generated-cat.webp")).toBe(true);

    // Non-image read_file does not populate images.
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "read-txt-1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      rawInput: { Path: "/tmp/notes.txt" },
    });
    expect(engine.hasToolImagePath(thread.id, "/tmp/notes.txt")).toBe(false);

    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Here are the images." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("dismisses pending userInput and form elicitation after writing session/prompt on steer, voice, and sendQueued without touching commandApproval", async () => {
    const { engine, fake, thread, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    const events: any[] = [];
    engine.on("frame", (frame) => events.push(frame.event));

    await engine.send(thread.id, { input: "Start", clientMessageId: "start-q" });

    const order: string[] = [];
    const originalRequest = fake.request.bind(fake);
    vi.spyOn(fake, "request").mockImplementation((method, params) => {
      if (method === "session/prompt") order.push(`prompt:${params.prompt[0]?.text}`);
      return originalRequest(method, params);
    });

    const userInputPromise = fake
      .onRequest(
        "elicitation/create",
        {
          sessionId: "native-session",
          toolCallId: "ask-1",
          mode: "form",
          message: "Pick an option",
          requestedSchema: {
            type: "object",
            properties: {
              q1: {
                type: "string",
                title: "Mode?",
                oneOf: [{ const: "1", title: "Fast" }],
              },
            },
          },
        },
        1,
      )
      .then((res) => {
        order.push(`userInput:${res.action}`);
        return res;
      });
    const formElicitationPromise = fake
      .onRequest(
        "elicitation/create",
        {
          sessionId: "native-session",
          mode: "form",
          message: "Provide file",
          requestedSchema: { properties: { file: { type: "string" } }, required: ["file"] },
        },
        2,
      )
      .then((res) => {
        order.push(`elicitation:${res.action}`);
        return res;
      });
    const [questionAttention, formAttention] = engine.snapshot().attention;
    expect(questionAttention!.kind).toBe("userInput");
    expect(formAttention!.kind).toBe("elicitation");
    await engine.updateUserInputDraft(questionAttention!.id, {
      answers: { q1: ["Fast"] },
      currentQuestionId: "q1",
    });
    expect(engine.data.userInputDrafts?.[questionAttention!.id]).toBeDefined();
    expect(engine.summary(thread.id).state).toBe("needsAttention");

    // Queuing does NOT dismiss pending questions.
    const queuedRes = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/queue`,
      headers,
      payload: { input: "Queued follow-up", clientMessageId: "queued-q" },
    });
    expect(queuedRes.statusCode).toBe(200);
    expect(engine.snapshot().attention).toHaveLength(2);
    expect(engine.summary(thread.id).state).toBe("needsAttention");

    // Steering writes session/prompt BEFORE declining pending questions and clears drafts without fake userInputResponse.
    const steerRes = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/steer`,
      headers,
      payload: { input: "Instead do X", clientMessageId: "steer-q" },
    });
    expect(steerRes.statusCode).toBe(200);
    await expect(userInputPromise).resolves.toEqual({ action: "decline", content: null });
    await expect(formElicitationPromise).resolves.toEqual({ action: "decline", content: null });
    expect(order[0]).toBe("prompt:Instead do X");
    expect(order.slice(1)).toEqual(["userInput:decline", "elicitation:decline"]);
    expect(engine.snapshot().attention).toEqual([]);
    expect(engine.data.userInputDrafts?.[questionAttention!.id]).toBeUndefined();
    expect(engine.summary(thread.id).state).toBe("running");
    expect(events.filter((e) => e.type === "attention.removed").map((e) => e.attentionId)).toEqual(
      expect.arrayContaining([questionAttention!.id, formAttention!.id]),
    );
    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.some((item) => item.type === "userInputResponse"),
    ).toBe(false);

    // When both commandApproval and userInput are open, sendQueued(!onlyWhenIdle) dismisses only userInput and preserves commandApproval + needsAttention.
    let approvalResolved = false;
    const approvalPromise = fake
      .onRequest(
        "session/request_permission",
        {
          sessionId: "native-session",
          toolCall: { toolCallId: "bash-1", title: "Run rm" },
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
        3,
      )
      .then((res) => {
        approvalResolved = true;
        return res;
      });
    const secondQuestionPromise = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-2",
        mode: "form",
        message: "Another question",
        requestedSchema: {
          type: "object",
          properties: { q1: { type: "string", title: "Any notes?" } },
        },
      },
      4,
    );
    expect(engine.snapshot().attention.map((a) => a.kind)).toEqual([
      "commandApproval",
      "userInput",
    ]);
    await engine.sendQueued(thread.id, "queued-q", false);
    await expect(secondQuestionPromise).resolves.toEqual({ action: "decline", content: null });
    await delay(10);
    expect(approvalResolved).toBe(false);
    expect(engine.snapshot().attention.map((a) => a.kind)).toEqual(["commandApproval"]);
    expect(engine.summary(thread.id).state).toBe("needsAttention");

    // Voice send/steer (engine.send(..., false)) also dismisses userInput without touching commandApproval.
    const voiceQuestionPromise = fake.onRequest(
      "elicitation/create",
      {
        sessionId: "native-session",
        toolCallId: "ask-3",
        mode: "form",
        message: "Voice question",
        requestedSchema: {
          type: "object",
          properties: { q1: { type: "string", title: "Confirm?" } },
        },
      },
      5,
    );
    await engine.send(
      thread.id,
      { input: "Voice override", clientMessageId: "voice:job-1", deliveryMode: "steer" },
      false,
    );
    await expect(voiceQuestionPromise).resolves.toEqual({ action: "decline", content: null });
    expect(approvalResolved).toBe(false);
    expect(engine.snapshot().attention.map((a) => a.kind)).toEqual(["commandApproval"]);
    expect(engine.summary(thread.id).state).toBe("needsAttention");

    // Clean up approval & active prompts.
    engine.respond(engine.snapshot().attention[0]!.id, { kind: "approval", decision: "accept" });
    await expect(approvalPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    while (fake.pending.length) fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("auto-retries standalone transient API warnings with hidden continuation and resets attempts on recovery", async () => {
    const { engine, fake, thread } = await setup({ transientRetryDelaysMs: [15, 25, 35] });
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerCompletionNotification: { state: "pending", updatedAt: 0 },
      }),
      (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Do work", clientMessageId: "work-1" });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ NOT_FOUND (code 404): Requested entity was not found.",
      },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });

    // While retry is scheduled: state stays running, unread/unseen stay false, no worker completion yet.
    expect(engine.summary(thread.id).state).toBe("running");
    expect(engine.summary(thread.id).unread).toBe(false);
    expect(engine.summary(thread.id).unseen).toBe(false);
    expect(engine.summary(thread.id).currentTurnId).toBeTruthy();
    expect(completions).toEqual([]);

    // Wait for automatic retry prompt.
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1));
    const retryCall = fake.calls.filter((c) => c.method === "session/prompt").at(-1)!;
    expect(retryCall.params.prompt[0].text).toContain("transient backend error");
    expect(retryCall.params.prompt[0].text).toContain("NOT_FOUND (code 404)");

    // Internal continuation message is hidden from public turns and queue.
    const publicItems = engine.detail(thread.id).turns.flatMap((t) => t.items);
    expect(
      publicItems.filter((item) => item.type === "userMessage").map((item) => item.id),
    ).toEqual(["work-1"]);
    expect(engine.detail(thread.id).queuedMessages).toEqual([]);

    // Retry succeeds normally.
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished the work cleanly." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.summary(thread.id).unread).toBe(true);
    expect(engine.summary(thread.id).unseen).toBe(true);
    expect(completions).toEqual([expect.objectContaining({ completed: true })]);

    // Counter was reset after recovery: a later transient error gets a full retry budget again.
    await engine.send(thread.id, { input: "Second task", clientMessageId: "work-2" });
    fake.pending.shift()!.reject(new Error("UNAVAILABLE (code 503): Service unavailable"));
    expect(engine.summary(thread.id).state).toBe("running");
    await vi.waitFor(() => expect(fake.pending).toHaveLength(1));
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Second task recovered." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("marks turn failed with Russian error and notifies worker completion false when transient retries are exhausted", async () => {
    const { engine, fake, thread } = await setup({ transientRetryDelaysMs: [10, 10, 10] });
    const completions: Array<{ id: string; completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerCompletionNotification: { state: "pending", updatedAt: 0 },
      }),
      (_threadId, turn) => {
        completions.push({ id: turn.id, completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Long task", clientMessageId: "exhaust-1" });
    for (let attempt = 0; attempt < 4; attempt++) {
      await vi.waitFor(() => expect(fake.pending).toHaveLength(1));
      fake.update({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "⚠ NOT_FOUND (code 404): Requested entity was not found.",
        },
      });
      fake.pending.shift()!.resolve({ stopReason: "end_turn" });
      if (attempt < 3) {
        expect(engine.summary(thread.id).state).toBe("running");
        expect(completions).toEqual([]);
      }
    }

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("failed"));
    expect(engine.summary(thread.id).unread).toBe(true);
    expect(engine.summary(thread.id).unseen).toBe(true);
    const lastTurn = engine.detail(thread.id).turns.at(-1)!;
    expect(lastTurn.status).toBe("failed");
    expect(lastTurn.items.find((i) => i.type === "error")).toMatchObject({
      type: "error",
      status: "failed",
      message: expect.stringContaining("Временная ошибка API Gemini"),
    });
    expect(completions).toEqual([expect.objectContaining({ completed: false })]);
    // Exactly 1 initial + 3 automatic retries = 4 session/prompt calls total.
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(4);
  });

  it("cancels scheduled transient retries on cancel, new user message, sendQueued, archive, and close, and rejects reserved retry IDs", async () => {
    const { engine, fake, thread } = await setup({ transientRetryDelaysMs: [200, 200, 200] });

    await expect(
      engine.send(thread.id, {
        input: "Spoof",
        clientMessageId: `gemini-transient-retry:${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ message: "Reserved client message ID" });

    // 1. Cancelled by cancel()
    await engine.send(thread.id, { input: "Task 1", clientMessageId: "t1" });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ INTERNAL (code 500): Internal error encountered." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.hasPendingTransientRetries).toBe(true));
    expect(engine.summary(thread.id).state).toBe("running");
    await engine.cancel(thread.id);
    expect(engine.hasPendingTransientRetries).toBe(false);
    expect(engine.summary(thread.id).state).toBe("interrupted");
    await delay(240);
    expect(fake.pending).toHaveLength(0);

    // 2. Cancelled by a new user message
    await engine.send(thread.id, { input: "Task 2", clientMessageId: "t2" });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ UNAVAILABLE (code 503): Service unavailable." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.hasPendingTransientRetries).toBe(true));
    expect(engine.summary(thread.id).state).toBe("running");
    await engine.send(thread.id, { input: "Manual continuation", clientMessageId: "t2-manual" });
    expect(engine.hasPendingTransientRetries).toBe(false);
    expect(fake.pending).toHaveLength(1);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Manual ok" },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await delay(240);
    expect(fake.pending).toHaveLength(0);

    // 3. Cancelled by sendQueued(!onlyWhenIdle)
    await engine.send(thread.id, { input: "Task 3", clientMessageId: "t3" });
    await engine.send(thread.id, { input: "Queued 3", clientMessageId: "t3-q" }, true);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ BAD_GATEWAY (code 502): Bad gateway." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.hasPendingTransientRetries).toBe(true));
    expect(engine.summary(thread.id).state).toBe("running");
    await engine.sendQueued(thread.id, "t3-q", false);
    expect(engine.hasPendingTransientRetries).toBe(false);
    expect(fake.pending).toHaveLength(1);
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Queued sent" },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    await delay(240);
    expect(fake.pending).toHaveLength(0);

    // 4. Cancelled by archive
    await engine.send(thread.id, { input: "Task 4", clientMessageId: "t4" });
    fake.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ DEADLINE_EXCEEDED (code 504): Timed out." },
    });
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.hasPendingTransientRetries).toBe(true));
    expect(engine.summary(thread.id).state).toBe("running");
    await engine.patchThread(thread.id, { archived: true });
    expect(engine.hasPendingTransientRetries).toBe(false);
    expect(engine.summary(thread.id).state).toBe("interrupted");
    await delay(240);
    expect(fake.pending).toHaveLength(0);
  });
});

describe("automatic session finishing", () => {
  const now = Date.UTC(2026, 8, 29, 12, 0, 0);
  const old = now - AUTO_FINISH_INACTIVITY_MS - 1_000;
  const boundary = now - AUTO_FINISH_INACTIVITY_MS;
  const fresh = now - 60_000;

  it("finishes even a single old completed session (including pinned), saves incrementally, publishes events, and persists across restart", async () => {
    const { engine, thread, config } = await setup();
    const summary = engine.thread(thread.id).detail.summary;
    summary.state = "completed";
    summary.unread = true;
    summary.unseen = true;
    summary.pinned = true;
    summary.updatedAt = old;
    await engine.saveThread(thread.id);

    const saveThreadsSpy = vi.spyOn(engine, "saveThreads");
    const upserted: string[] = [];
    engine.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(1);
    expect(engine.summary(thread.id)).toMatchObject({
      state: "completed",
      unread: false,
      unseen: false,
      pinned: true,
      archived: false,
    });
    expect(saveThreadsSpy).toHaveBeenCalledWith([thread.id]);
    expect(upserted).toEqual([thread.id]);
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);

    await engine.close();
    const restored = new Engine(config, () => new FakeAcp() as unknown as AcpClient);
    await restored.initialize();
    cleanups.push(() => restored.close());
    expect(restored.summary(thread.id)).toMatchObject({
      state: "completed",
      unread: false,
      unseen: false,
      pinned: true,
    });
  });

  it("enforces strict 72h boundary and skips active, queued, failed, interrupted, commandWait, backgroundFollowUp, transientRetry, and archived threads", async () => {
    const { engine, project, thread } = await setup();
    const s = engine.thread(thread.id).detail.summary;
    s.state = "completed";
    s.unread = true;
    s.unseen = true;
    s.updatedAt = boundary;

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);
    await expect(engine.finishInactiveSessions(now + 1)).resolves.toBe(1);
    expect(engine.summary(thread.id)).toMatchObject({ unread: false, unseen: false });

    const cases = [
      "failed",
      "interrupted",
      "idle",
      "needsAttention",
      "archived",
      "currentTurnId",
      "commandWait",
      "backgroundFollowUp",
      "transientRetry",
      "active",
      "queued",
    ] as const;

    for (const kind of cases) {
      const created = await engine.createThread(project.id, `skip-${kind}`);
      const stored = engine.thread(created.thread.id);
      stored.detail.summary.state =
        kind === "failed" || kind === "interrupted" || kind === "idle" || kind === "needsAttention"
          ? kind
          : "completed";
      stored.detail.summary.unread = true;
      stored.detail.summary.unseen = true;
      stored.detail.summary.updatedAt = old;
      if (kind === "archived") stored.detail.summary.archived = true;
      if (kind === "currentTurnId") stored.detail.summary.currentTurnId = "turn-live";
      if (kind === "commandWait") {
        stored.commandWait = {
          markerPath: "/tmp/nonexistent",
          turnId: "turn-cmd",
          startedAt: old,
        };
      }
      if (kind === "backgroundFollowUp") {
        (
          engine as unknown as { backgroundFollowUps: Map<string, unknown> }
        ).backgroundFollowUps.set(created.thread.id, { originTurnId: "turn-bg" });
      }
      if (kind === "transientRetry") {
        (engine as unknown as { transientRetries: Map<string, unknown> }).transientRetries.set(
          created.thread.id,
          { originTurnId: "turn-retry" },
        );
      }
      if (kind === "active") {
        (engine as unknown as { active: Map<string, number> }).active.set(created.thread.id, 1);
      }
      if (kind === "queued") {
        stored.detail.queuedMessages.push({
          id: "q-1",
          threadId: created.thread.id,
          text: "Next",
          createdAt: old,
          status: "queued",
        });
      }
    }

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);
  });

  it("holds parent while a nested worker child is active or fresh, cascades descendants before parent when branch >72h, and finishes orphaned worker children", async () => {
    const { engine, project, thread: parent } = await setup();
    const { thread: child } = await engine.createThread(project.id, "child-worker");
    const { thread: readParent } = await engine.createThread(project.id, "read-parent");
    const { thread: orphanChild } = await engine.createThread(project.id, "orphan-worker");

    engine.setWorkerSummaryProvider((id) => {
      if (id === child.id) {
        return {
          workerSession: { name: "Child", workerId: "w-child", parentThreadId: parent.id },
        };
      }
      if (id === orphanChild.id) {
        return {
          workerSession: { name: "Orphan", workerId: "w-orphan", parentThreadId: readParent.id },
        };
      }
      return {};
    });

    Object.assign(engine.thread(parent.id).detail.summary, {
      state: "completed",
      unread: true,
      unseen: true,
      updatedAt: old,
    });
    Object.assign(engine.thread(child.id).detail.summary, {
      state: "completed",
      unread: true,
      unseen: true,
      updatedAt: fresh,
    });
    Object.assign(engine.thread(readParent.id).detail.summary, {
      state: "completed",
      unread: false,
      unseen: false,
      updatedAt: fresh,
    });
    Object.assign(engine.thread(orphanChild.id).detail.summary, {
      state: "completed",
      unread: true,
      unseen: true,
      updatedAt: old,
    });

    // Fresh child holds parent, while orphaned child under read parent finishes immediately.
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(1);
    expect(engine.summary(orphanChild.id)).toMatchObject({ unread: false, unseen: false });
    expect(engine.summary(parent.id).unread).toBe(true);
    expect(engine.summary(child.id).unread).toBe(true);

    // Once child is also >72h old, child and parent cascade-finish with child published first.
    engine.thread(child.id).detail.summary.updatedAt = old;
    const upserted: string[] = [];
    engine.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(2);
    expect(engine.summary(parent.id)).toMatchObject({ unread: false, unseen: false });
    expect(engine.summary(child.id)).toMatchObject({ unread: false, unseen: false });
    expect(upserted).toEqual([child.id, parent.id]);
  });

  it("stays passive during startPaused draining and schedules periodic auto-finish on resumeAccepting until close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const root = await mkdtemp(join(tmpdir(), "gemininest-autofinish-paused-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
        GEMININEST_START_PAUSED: "1",
      }),
      token: "t".repeat(48),
    };
    await writeJsonAtomic(join(config.configDir, "connection.json"), {
      proxy: "http://unused.example:3128",
      authenticated: true,
    });
    const engine = new Engine(config, () => new FakeAcp() as unknown as AcpClient);
    cleanups.push(() => engine.close());
    try {
      await engine.initialize();
      const project = await engine.addProject(root);
      const { thread } = await engine.createThread(project.id, "paused-thread");
      Object.assign(engine.thread(thread.id).detail.summary, {
        state: "completed",
        unread: true,
        unseen: true,
        updatedAt: old,
      });

      const spy = vi.spyOn(engine, "finishInactiveSessions");
      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS * 2);
      expect(spy).not.toHaveBeenCalled();
      await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);
      expect(engine.summary(thread.id).unread).toBe(true);

      spy.mockClear();
      engine.resumeAccepting();
      await vi.advanceTimersByTimeAsync(0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(engine.summary(thread.id)).toMatchObject({ unread: false, unseen: false });

      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(2);

      await engine.close();
      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS * 2);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("planChecklist projection, live turn progress explanation, and readable tool titles", () => {
  it("projects live update_steps into a single updating planChecklist without junk tool items and completes it on finish", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "Implement feature", clientMessageId: "plan-1" });
    const activeTurn = () => engine.detail(thread.id).turns.at(-1)!;

    // First update_steps call (ACP parsed array format)
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "steps-1",
      name: "update_steps",
      title: "Run update_steps",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Inspect engine", status: "in_progress" },
          { title: "Write tests", status: "pending" },
          { title: "Skipped item", status: "skipped" },
          { title: "Failed item", status: "failed" },
        ],
      },
    });

    expect(activeTurn().progress.steps).toEqual([
      { step: "Inspect engine", status: "inProgress" },
      { step: "Write tests", status: "pending" },
      { step: "Skipped item", status: "pending" },
      { step: "Failed item", status: "pending" },
    ]);
    expect(activeTurn().progress.explanation).toBe("Inspect engine");
    expect(activeTurn().items.filter((item) => item.type === "tool")).toHaveLength(0);
    const checklistsAfterFirst = activeTurn().items.filter((item) => item.type === "planChecklist");
    expect(checklistsAfterFirst).toHaveLength(1);
    expect(checklistsAfterFirst[0]).toMatchObject({
      type: "planChecklist",
      id: `${activeTurn().id}:plan`,
      status: "inProgress",
      steps: [
        { step: "Inspect engine", status: "inProgress" },
        { step: "Write tests", status: "pending" },
        { step: "Skipped item", status: "pending" },
        { step: "Failed item", status: "pending" },
      ],
    });

    // Completing the same update_steps call must not duplicate or add a tool item
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps-1",
      status: "completed",
      content: [{ type: "content", content: { text: "OK" } }],
    });
    expect(activeTurn().items.filter((item) => item.type === "tool")).toHaveLength(0);
    expect(activeTurn().items.filter((item) => item.type === "planChecklist")).toHaveLength(1);

    // Interleaved tool call followed by second update_steps moves the single checklist forward
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "read-1",
      name: "read_file",
      title: "read_file",
      status: "completed",
      rawInput: { Path: "/repo/apps/gemini-server/src/engine.ts" },
    });
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "steps-2",
      name: "update_steps",
      title: "Run update_steps",
      status: "in_progress",
      rawInput: {
        steps: JSON.stringify([
          { step: "Inspect engine", status: "done" },
          { content: "Write tests", status: "inProgress" },
        ]),
      },
    });
    expect(activeTurn().items.filter((item) => item.type === "tool")).toHaveLength(1);
    const checklistsAfterSecond = activeTurn().items.filter(
      (item) => item.type === "planChecklist",
    );
    expect(checklistsAfterSecond).toHaveLength(1);
    expect(checklistsAfterSecond[0]).toMatchObject({
      id: `${activeTurn().id}:plan`,
      status: "inProgress",
      afterItemId: "read-1",
      steps: [
        { step: "Inspect engine", status: "completed" },
        { step: "Write tests", status: "inProgress" },
      ],
    });
    expect(activeTurn().progress.explanation).toBe("Write tests");

    // Finishing the turn completes planChecklist and clears explanation
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));

    const finishedTurn = activeTurn();
    expect(finishedTurn.progress.explanation).toBeNull();
    const finishedChecklist = finishedTurn.items.find((item) => item.type === "planChecklist");
    expect(finishedChecklist).toMatchObject({
      id: `${finishedTurn.id}:plan`,
      status: "completed",
    });
  });

  it("projects sessionUpdate === 'plan' into planChecklist, turn.progress.steps, and explanation", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "Plan task", clientMessageId: "acp-plan-1" });
    const activeTurn = () => engine.detail(thread.id).turns.at(-1)!;

    fake.update({
      sessionUpdate: "plan",
      entries: [
        { content: "Analyze schema", status: "completed" },
        { content: "Update projection", status: "in_progress" },
        { content: "Verify tests", status: "pending" },
      ],
    });

    expect(activeTurn().progress.steps).toEqual([
      { step: "Analyze schema", status: "completed" },
      { step: "Update projection", status: "inProgress" },
      { step: "Verify tests", status: "pending" },
    ]);
    expect(activeTurn().progress.explanation).toBe("Update projection");
    expect(activeTurn().items.filter((item) => item.type === "planChecklist")).toHaveLength(1);
    expect(activeTurn().items.find((item) => item.type === "planChecklist")).toMatchObject({
      id: `${activeTurn().id}:plan`,
      status: "inProgress",
      steps: [
        { step: "Analyze schema", status: "completed" },
        { step: "Update projection", status: "inProgress" },
        { step: "Verify tests", status: "pending" },
      ],
    });

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(activeTurn().items.find((item) => item.type === "planChecklist")?.status).toBe(
      "completed",
    );
    expect(activeTurn().progress.explanation).toBeNull();
  });

  it("updates live turn.progress.explanation for tools and reverts to active plan step when tools complete", async () => {
    const { engine, fake, thread } = await setup();
    await engine.send(thread.id, { input: "Run diagnostics", clientMessageId: "exp-1" });
    const activeTurn = () => engine.detail(thread.id).turns.at(-1)!;

    // Set an active plan step first
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-steps-1",
      name: "update_steps",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Check backend code", status: "in_progress" },
          { title: "Run tests", status: "pending" },
        ],
      },
    });
    expect(activeTurn().progress.explanation).toBe("Check backend code");

    // 1. read_file -> Чтение <basename>
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-read-1",
      name: "read_file",
      title: "Read /home/hon/git/nest-apps/apps/client/src/components/ThreadPage.tsx",
      status: "in_progress",
      rawInput: { Path: "/home/hon/git/nest-apps/apps/client/src/components/ThreadPage.tsx" },
    });
    expect(activeTurn().progress.explanation).toBe("Чтение ThreadPage.tsx");

    // Completing the identical update_steps while read_file is still running does not clobber explanation
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-steps-1",
      status: "completed",
    });
    expect(activeTurn().progress.explanation).toBe("Чтение ThreadPage.tsx");

    // Completing read_file reverts explanation back to active plan step
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-read-1",
      status: "completed",
    });
    expect(activeTurn().progress.explanation).toBe("Check backend code");

    // 2. edit_file -> Редактирование <basename>
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-edit-1",
      name: "edit_file",
      title: "edit_file",
      status: "in_progress",
      rawInput: { Path: "/home/hon/git/nest-apps/apps/gemini-server/src/engine.ts" },
    });
    expect(activeTurn().progress.explanation).toBe("Редактирование engine.ts");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-edit-1",
      status: "completed",
    });
    expect(activeTurn().progress.explanation).toBe("Check backend code");

    // 3. write_file -> Запись <basename>
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-write-1",
      name: "write_file",
      title: "write_file",
      status: "in_progress",
      rawInput: { Path: "/home/hon/git/nest-apps/notes.md" },
    });
    expect(activeTurn().progress.explanation).toBe("Запись notes.md");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-write-1",
      status: "completed",
    });

    // 4. run_command with toolSummary
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-cmd-1",
      name: "run_command",
      title: "Run cd /repo && npm test\necho done",
      status: "in_progress",
      rawInput: {
        CommandLine: "cd /repo && npm test\necho done",
        toolSummary: "Unit test execution",
      },
    });
    expect(activeTurn().progress.explanation).toBe("Unit test execution");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-cmd-1",
      status: "completed",
      rawOutput: { exit_code: 0 },
      content: [{ type: "content", content: { text: "Command exited with code 0." } }],
    });

    // 5. run_command without toolSummary and with command-wait wrapper
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-cmd-2",
      name: "run_command",
      title:
        "if ( npm run build -w @gemininest/server ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' \"$status\" > '/tmp/exit'); exit \"$status\"",
      status: "in_progress",
      rawInput: {
        CommandLine:
          "if ( npm run build -w @gemininest/server ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' \"$status\" > '/tmp/exit'); exit \"$status\"",
      },
    });
    expect(activeTurn().progress.explanation).toBe("npm run build -w @gemininest/server");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-cmd-2",
      status: "completed",
      rawOutput: { exit_code: 0 },
      content: [{ type: "content", content: { text: "Command exited with code 0." } }],
    });

    // 6. search_web -> truncated query
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-web-1",
      name: "search_web",
      title: "search_web",
      status: "in_progress",
      rawInput: { query: "vitest fake timers async" },
    });
    expect(activeTurn().progress.explanation).toBe("Поиск: vitest fake timers async");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-web-1",
      status: "completed",
    });

    // 7. invoke_subagent -> Role / TypeName
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-sub-1",
      name: "invoke_subagent",
      title: "invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Codebase Researcher", TypeName: "research" },
    });
    expect(activeTurn().progress.explanation).toBe("Codebase Researcher");
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exp-sub-1",
      status: "completed",
      content: [{ type: "content", content: { text: "Subagent finished with final result." } }],
    });
    expect(activeTurn().progress.explanation).toBe("Check backend code");

    // Marking all plan steps done clears explanation when no tools are active
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: "exp-steps-2",
      name: "update_steps",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Check backend code", status: "done" },
          { title: "Run tests", status: "done" },
        ],
      },
    });
    expect(activeTurn().progress.explanation).toBeNull();

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("formats readable tool titles from toolSummary or multiline scripts without losing full command in detail", () => {
    const withSummary = toToolActivityItem({
      toolCallId: "cmd-summary",
      name: "run_command",
      title: "Run set -e\ncd /home/hon/git/nest-apps\nnpm run test -w @gemininest/server",
      status: "completed",
      rawInput: {
        CommandLine: "set -e\ncd /home/hon/git/nest-apps\nnpm run test -w @gemininest/server",
        toolSummary: "Run gemini-server tests",
      },
      content: [{ type: "content", content: { text: "Command exited with code 0." } }],
    });
    expect(withSummary.title).toBe("Run gemini-server tests");
    expect(withSummary.detail).toContain(
      "$ set -e\ncd /home/hon/git/nest-apps\nnpm run test -w @gemininest/server",
    );
    expect(withSummary.detail).toContain("Command exited with code 0.");

    const longScript =
      "#!/usr/bin/env bash\nset -euo pipefail\n# check files\necho " +
      "x".repeat(200) +
      "\necho end";
    const withoutSummary = toToolActivityItem({
      toolCallId: "cmd-multiline",
      name: "run_command",
      title: longScript,
      status: "completed",
      content: [{ type: "content", content: { text: "done" } }],
    });
    expect(withoutSummary.title.length).toBeLessThanOrEqual(140);
    expect(withoutSummary.title).toMatch(/^echo x+…$/);
    expect(withoutSummary.title).not.toContain("\n");
    expect(withoutSummary.detail).toContain(longScript);
    expect(withoutSummary.detail).toContain("done");

    const wrappedCmd =
      "if ( cd /repo && npm run lint ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' \"$status\" > '/tmp/exit'); exit \"$status\"";
    const unwrappedItem = toToolActivityItem({
      toolCallId: "cmd-wrapped",
      name: "run_command",
      title: wrappedCmd,
      status: "in_progress",
    });
    expect(unwrappedItem.title).toBe("cd /repo && npm run lint");
    expect(unwrappedItem.detail).toContain(wrappedCmd);
  });

  it("steers an active GeminiNest turn non-blockingly and returns false on idle, commandApproval, or commandWait", async () => {
    const Fastify = (await import("fastify")).default;
    const { engine, fake, thread } = await setup();
    const kanbanApp = Fastify();
    const kanban = await registerGeminiKanban(kanbanApp, engine);
    cleanups.push(() => kanbanApp.close());

    // 1. Idle thread: returns false and sends no session/prompt.
    expect(
      await kanban.adapter.steer!({
        id: "gem-steer-idle",
        threadId: thread.id,
        prompt: "Idle steer",
        clientMessageId: "kanban:gem-steer-idle:resume",
      }),
    ).toBe(false);
    expect(fake.calls.filter((c) => c.method === "session/prompt")).toHaveLength(0);

    // 2. Start an active turn (ACP session/prompt remains pending / unresolved).
    await engine.send(thread.id, { input: "Start work", clientMessageId: "gem-turn-1" });
    expect(engine.summary(thread.id).state).toBe("running");
    expect(fake.pending).toHaveLength(1);

    // 3. Steer while turn is running: returns true IMMEDIATELY without waiting for ACP turn end,
    //    adds the user message to the active turn timeline, and sends session/prompt to ACP.
    const steered = await kanban.adapter.steer!({
      id: "gem-steer-active",
      threadId: thread.id,
      prompt: "Also cover edge cases",
      clientMessageId: "kanban:gem-steer-active:resume",
    });
    expect(steered).toBe(true);
    expect(fake.pending).toHaveLength(2);
    expect(
      engine
        .detail(thread.id)
        .turns.at(-1)!
        .items.some(
          (item) => item.type === "userMessage" && item.text.includes("Also cover edge cases"),
        ),
    ).toBe(true);

    // 4. Pending commandApproval: returns false and does not send another session/prompt.
    const promptCountBeforeApproval = fake.pending.length;
    void fake.onRequest(
      "session/request_permission",
      {
        sessionId: "native-session",
        toolCall: { toolCallId: "bash-approval", title: "Run dangerous cmd" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      },
      10,
    );
    expect(engine.summary(thread.id).state).toBe("needsAttention");
    expect(
      await kanban.adapter.steer!({
        id: "gem-steer-approval",
        threadId: thread.id,
        prompt: "Blocked by approval",
        clientMessageId: "kanban:gem-steer-approval:resume",
      }),
    ).toBe(false);
    expect(fake.pending).toHaveLength(promptCountBeforeApproval);

    // Resolve approval and finish turn, then test commandWait.
    await engine.respond(engine.snapshot().attention[0]!.id, {
      kind: "approval",
      decision: "decline",
    });
    expect(engine.summary(thread.id).state).toBe("running");

    // 5. Pending commandWait: returns false even while summary.state is "running".
    engine.thread(thread.id).commandWait = {
      turnId: engine.summary(thread.id).currentTurnId!,
      exitFile: "/tmp/nonexistent-exit",
      registeredAt: Date.now(),
    };
    expect(
      await kanban.adapter.steer!({
        id: "gem-steer-cmdwait",
        threadId: thread.id,
        prompt: "Blocked by commandWait",
        clientMessageId: "kanban:gem-steer-cmdwait:resume",
      }),
    ).toBe(false);
    expect(fake.pending).toHaveLength(promptCountBeforeApproval);
    delete engine.thread(thread.id).commandWait;

    // Cleanly settle pending prompts so engine closes cleanly.
    while (fake.pending.length) fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });
});
