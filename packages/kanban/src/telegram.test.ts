import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SESSION_SETTINGS,
  type AppUpdateStatus,
  type AttentionRequest,
  type AttentionResponse,
  type Project,
  type ThreadSummary,
  type WorkerProfile,
} from "@codexnest/protocol";
import {
  splitTelegramText,
  TELEGRAM_MAX_DOWNLOAD_BYTES,
  TelegramApiClient,
  type TelegramInlineKeyboardButton,
  type TelegramUpdate,
} from "./telegram-api.js";
import { registerTelegramRoutes } from "./telegram-routes.js";
import {
  TelegramBotService,
  type TelegramBotAdapter,
  type TelegramBotKanban,
  type TelegramLastReply,
} from "./telegram-service.js";
import {
  MAX_TELEGRAM_DELIVERED_TURNS,
  MAX_TELEGRAM_TRACKED_THREADS,
  TelegramBotStore,
} from "./telegram-store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

type RecordedApiCall = {
  method: string;
  body: Record<string, unknown>;
  url: string;
};

function createFakeTelegramFetch(
  options: {
    botUsername?: string;
    failMethod?: { method: string; status?: number; description?: string; errorCode?: number };
    failHtmlParseEntities?: boolean;
    filePath?: string;
    fileBytes?: Buffer;
    updatesQueue?: TelegramUpdate[][];
  } = {},
) {
  const calls: RecordedApiCall[] = [];
  let messageSeq = 100;
  const botUsername = options.botUsername ?? "nest_test_bot";
  const updatesQueue = [...(options.updatesQueue ?? [])];

  const fetchMock: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);

    // File download endpoint
    if (url.includes("/file/bot")) {
      const bytes = options.fileBytes ?? Buffer.from("fake-ogg-bytes");
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { "content-length": String(bytes.length) },
      });
    }

    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, body, url });

    if (options.failMethod && options.failMethod.method === method) {
      return Response.json(
        {
          ok: false,
          error_code: options.failMethod.errorCode ?? 400,
          description: options.failMethod.description ?? "Bad Request: chat not found",
        },
        { status: options.failMethod.status ?? 400 },
      );
    }

    if (
      options.failHtmlParseEntities &&
      (method === "sendMessage" || method === "editMessageText") &&
      body.parse_mode === "HTML"
    ) {
      return Response.json(
        {
          ok: false,
          error_code: 400,
          description:
            "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 4",
        },
        { status: 400 },
      );
    }

    if (method === "getMe") {
      return Response.json({
        ok: true,
        result: { id: 42, is_bot: true, first_name: "Nest Bot", username: botUsername },
      });
    }
    if (
      method === "setMyCommands" ||
      method === "answerCallbackQuery" ||
      method === "sendChatAction"
    ) {
      return Response.json({ ok: true, result: true });
    }
    if (method === "getUpdates") {
      if (updatesQueue.length > 0) {
        return Response.json({ ok: true, result: updatesQueue.shift()! });
      }
      // Wait until aborted so the loop doesn't spin in tests.
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) {
          resolve();
          return;
        }
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("Aborted", "AbortError");
    }
    if (method === "sendMessage") {
      messageSeq += 1;
      return Response.json({
        ok: true,
        result: {
          message_id: messageSeq,
          chat: { id: Number(body.chat_id), type: "private" },
          text: String(body.text ?? ""),
        },
      });
    }
    if (method === "editMessageText") {
      return Response.json({
        ok: true,
        result: {
          message_id: Number(body.message_id ?? 1),
          chat: { id: Number(body.chat_id), type: "private" },
          text: String(body.text ?? ""),
        },
      });
    }
    if (method === "getFile") {
      return Response.json({
        ok: true,
        result: {
          file_id: String(body.file_id ?? "f1"),
          file_unique_id: "u1",
          file_path: options.filePath ?? "voice/file_1.ogg",
          file_size: (options.fileBytes ?? Buffer.from("fake-ogg-bytes")).length,
        },
      });
    }
    return Response.json({ ok: true, result: true });
  });

  return { fetchMock, calls };
}

function makeThread(overrides: Partial<ThreadSummary> & { id: string }): ThreadSummary {
  const { id, ...rest } = overrides;
  return {
    id,
    projectId: "proj-1",
    title: `Session ${id}`,
    preview: "",
    cwd: "/workspace/project-1",
    state: "completed",
    unread: false,
    unseen: false,
    pinned: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 2000,
    currentTurnId: null,
    queuedMessageCount: 0,
    browserStatus: "disabled",
    settings: DEFAULT_SESSION_SETTINGS,
    relation: { kind: "session", sessionId: id },
    ...rest,
  };
}

function buttonsFromCall(call: RecordedApiCall): TelegramInlineKeyboardButton[] {
  const markup = call.body.reply_markup as
    { inline_keyboard?: TelegramInlineKeyboardButton[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

function assertCallbackDataWithinLimit(calls: readonly RecordedApiCall[]): void {
  for (const call of calls) {
    for (const button of buttonsFromCall(call)) {
      if (button.callback_data !== undefined) {
        expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
    }
  }
}

async function createHarness(
  options: {
    projects?: Project[];
    threads?: ThreadSummary[];
    workers?: WorkerProfile[];
    attention?: AttentionRequest[];
    replies?: Record<string, TelegramLastReply>;
    transcribe?: TelegramBotAdapter["transcribe"];
    appUpdates?: TelegramBotAdapter["appUpdates"];
    updatePollIntervalMs?: number;
    fetchOptions?: Parameters<typeof createFakeTelegramFetch>[0];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "nest-telegram-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));

  const projects: Project[] = options.projects ?? [
    {
      id: "proj-1",
      displayName: "Nest Apps",
      path: dir,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];
  const threads = new Map<string, ThreadSummary>((options.threads ?? []).map((t) => [t.id, t]));
  const replies = new Map<string, TelegramLastReply>(Object.entries(options.replies ?? {}));
  const attentionList: AttentionRequest[] = [...(options.attention ?? [])];
  const sentMessages: Array<{ threadId: string; text: string; clientMessageId: string }> = [];
  const createdSessions: Array<{ projectId: string; thread: ThreadSummary }> = [];
  const interruptedThreads: string[] = [];
  const attentionResponses: Array<{ id: string; response: AttentionResponse }> = [];
  const startedWorkers: Array<{
    workerId: string;
    projectPath: string | null;
    creationId: string;
    threadId: string;
  }> = [];

  let sessionSeq = 0;
  const adapter: TelegramBotAdapter = {
    appName: "TestNest",
    projects: () => projects,
    listSessions: () => [...threads.values()],
    threadSummary: (id) => threads.get(id),
    createSession: vi.fn(async (projectId: string) => {
      sessionSeq += 1;
      const project = projects.find((p) => p.id === projectId);
      const thread = makeThread({
        id: `created-plain-${sessionSeq}`,
        projectId,
        cwd: project?.path ?? dir,
        title: `New plain ${sessionSeq}`,
        state: "idle",
        updatedAt: Date.now(),
      });
      threads.set(thread.id, thread);
      createdSessions.push({ projectId, thread });
      return thread;
    }),
    sendMessage: vi.fn(async (threadId: string, text: string, clientMessageId: string) => {
      sentMessages.push({ threadId, text, clientMessageId });
    }),
    interrupt: vi.fn(async (threadId: string) => {
      interruptedThreads.push(threadId);
    }),
    readLastReply: vi.fn(async (threadId: string) => replies.get(threadId) ?? null),
    listAttention: () => [...attentionList],
    respondAttention: vi.fn(async (id: string, response: AttentionResponse) => {
      attentionResponses.push({ id, response });
      const idx = attentionList.findIndex((item) => item.id === id);
      if (idx >= 0) attentionList.splice(idx, 1);
    }),
    ...(options.transcribe ? { transcribe: options.transcribe } : {}),
    ...(options.appUpdates ? { appUpdates: options.appUpdates } : {}),
  };

  const workers = options.workers ?? [
    {
      id: "worker-backend-uuid-1234567890-abcdef",
      name: "Бэкенд",
      role: "Бэкенд-инженер Nest Apps",
      instructions: "",
      settings: {},
      projectKey: "proj-key-1",
      revision: 1,
    },
  ];
  const kanban: TelegramBotKanban = {
    workers: {
      projectKey: vi.fn(async () => "proj-key-1"),
      list: vi.fn(async () => workers),
    } as unknown as TelegramBotKanban["workers"],
    startWorker: vi.fn(async (workerId: string, projectPath: string | null, creationId: string) => {
      sessionSeq += 1;
      const threadId = `created-worker-${sessionSeq}`;
      const worker = workers.find((w) => w.id === workerId);
      const thread = makeThread({
        id: threadId,
        cwd: projectPath ?? dir,
        title: worker?.name ?? "Worker",
        state: "idle",
        workerSession: { name: worker?.name ?? "Worker", workerId },
        updatedAt: Date.now(),
      });
      threads.set(threadId, thread);
      startedWorkers.push({ workerId, projectPath, creationId, threadId });
      return { threadId };
    }),
  };

  const fake = createFakeTelegramFetch(options.fetchOptions);
  const statePath = join(dir, "telegram.json");
  const service = new TelegramBotService({
    statePath,
    adapter,
    kanban,
    fetch: fake.fetchMock,
    pollTimeoutSeconds: 1,
    pollRetryDelayMs: 50,
    ...(options.updatePollIntervalMs !== undefined
      ? { updatePollIntervalMs: options.updatePollIntervalMs }
      : {}),
  });
  cleanups.push(() => service.close());

  return {
    dir,
    statePath,
    service,
    adapter,
    kanban,
    threads,
    replies,
    attentionList,
    sentMessages,
    createdSessions,
    interruptedThreads,
    attentionResponses,
    startedWorkers,
    calls: fake.calls,
    fetchMock: fake.fetchMock,
  };
}

describe("TelegramBotStore & HTTP routes", () => {
  it("persists state atomically with 0600 permissions, bounds tracked threads and delivered turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nest-tg-store-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const statePath = join(dir, "telegram.json");
    const store = new TelegramBotStore(statePath);

    await store.update((draft) => {
      draft.enabled = true;
      draft.botToken = "123456:SECRET_TOKEN_VALUE";
      draft.chatId = "-1001234567890";
      draft.selectedThreadId = "thread-selected";
      for (let i = 0; i < MAX_TELEGRAM_TRACKED_THREADS + 20; i++) {
        store.addTrackedThread(draft, `thread-${i}`);
      }
      for (let i = 0; i < MAX_TELEGRAM_DELIVERED_TURNS + 25; i++) {
        store.recordDeliveredTurn(draft, `thread-${i}`, `turn-${i}`);
      }
    });

    const info = await stat(statePath);
    expect(info.mode & 0o777).toBe(0o600);

    const fresh = new TelegramBotStore(statePath);
    const loaded = await fresh.read();
    expect(loaded.enabled).toBe(true);
    expect(loaded.botToken).toBe("123456:SECRET_TOKEN_VALUE");
    expect(loaded.chatId).toBe("-1001234567890");
    expect(loaded.trackedThreadIds.length).toBeLessThanOrEqual(MAX_TELEGRAM_TRACKED_THREADS);
    expect(loaded.trackedThreadIds).toContain("thread-selected");
    expect(Object.keys(loaded.deliveredTurns).length).toBe(MAX_TELEGRAM_DELIVERED_TURNS);
    expect(loaded.deliveredTurns["thread-0"]).toBeUndefined();
    expect(loaded.deliveredTurns[`thread-${MAX_TELEGRAM_DELIVERED_TURNS + 24}`]).toBe(
      `turn-${MAX_TELEGRAM_DELIVERED_TURNS + 24}`,
    );
  });

  it("registers GET/PATCH/POST test routes, never exposes botToken, validates inputs, and returns HTTP 200 on test failure", async () => {
    const h = await createHarness();
    const app = Fastify();
    registerTelegramRoutes(app, h.service);
    cleanups.push(() => app.close());
    await h.service.initialize();

    // Default state: disabled, no network calls.
    expect(h.calls).toHaveLength(0);
    const initial = await app.inject({ method: "GET", url: "/api/v1/settings/telegram" });
    expect(initial.statusCode).toBe(200);
    expect(initial.headers["cache-control"]).toBe("no-store");
    expect(initial.json()).toEqual({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    });

    // Validation errors.
    const badChat = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      payload: { chatId: "not-a-number" },
    });
    expect(badChat.statusCode).toBe(400);

    const badToken = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      payload: { botToken: "   " },
    });
    expect(badToken.statusCode).toBe(400);

    const enableMissing = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      payload: { enabled: true },
    });
    expect(enableMissing.statusCode).toBe(400);

    // Save valid settings & enable.
    const secretToken = "999888:TOP_SECRET_BOT_TOKEN";
    const patched = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      payload: { enabled: true, botToken: secretToken, chatId: "123456789" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.headers["cache-control"]).toBe("no-store");
    expect(patched.body).not.toContain(secretToken);
    expect(patched.json()).toMatchObject({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
    });

    // Wait for polling to verify getMe and setMyCommands.
    await vi.waitFor(() => {
      expect(h.calls.some((c) => c.method === "setMyCommands")).toBe(true);
    });
    const afterReady = await app.inject({ method: "GET", url: "/api/v1/settings/telegram" });
    expect(afterReady.body).not.toContain(secretToken);
    expect(afterReady.json()).toMatchObject({
      enabled: true,
      tokenConfigured: true,
      botUsername: "nest_test_bot",
      status: "connected",
      lastError: null,
    });

    // Test endpoint success (uses stored credentials).
    const testOk = await app.inject({
      method: "POST",
      url: "/api/v1/settings/telegram/test",
      payload: {},
    });
    expect(testOk.statusCode).toBe(200);
    expect(testOk.json()).toMatchObject({
      ok: true,
      botUsername: "nest_test_bot",
    });

    // Stored file has 0600 permissions.
    const info = await stat(h.statePath);
    expect(info.mode & 0o777).toBe(0o600);
    const rawFile = await readFile(h.statePath, "utf8");
    expect(rawFile).toContain(secretToken);
  });

  it("returns HTTP 200 with ok: false and redacted message when Telegram API rejects test", async () => {
    const h = await createHarness({
      fetchOptions: {
        failMethod: {
          method: "sendMessage",
          status: 400,
          errorCode: 400,
          description: "Bad Request: chat not found for bot123456:SECRET_LEAK",
        },
      },
    });
    const app = Fastify();
    registerTelegramRoutes(app, h.service);
    cleanups.push(() => app.close());
    await h.service.initialize();

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/settings/telegram/test",
      payload: { botToken: "123456:SECRET_LEAK", chatId: "111222" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.botUsername).toBe("nest_test_bot");
    expect(body.message).toContain("chat not found");
    expect(body.message).not.toContain("SECRET_LEAK");
  });
});

describe("TelegramBotService chatId authorization and navigation", () => {
  it("silently ignores messages and callback queries from unauthorized chat IDs", async () => {
    const h = await createHarness({
      threads: [makeThread({ id: "t-1", title: "Private work" })],
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });
    await vi.waitFor(() => expect(h.calls.some((c) => c.method === "setMyCommands")).toBe(true));
    const countBefore = h.calls.length;

    await h.service.processUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 999, type: "private" },
        text: "/sessions",
      },
    });
    await h.service.processUpdate({
      update_id: 2,
      callback_query: {
        id: "cb-foreign",
        from: { id: 999, is_bot: false, first_name: "Intruder" },
        message: { message_id: 1, chat: { id: 999, type: "private" } },
        data: "m:s:0",
      },
    });

    expect(h.calls.slice(countBefore).filter((c) => c.method !== "getUpdates")).toHaveLength(0);
    expect(h.sentMessages).toHaveLength(0);
  });

  it("paginates /sessions with active/attention on top, switches sessions, and keeps callback_data <= 64 bytes", async () => {
    const manyThreads: ThreadSummary[] = [];
    for (let i = 1; i <= 10; i++) {
      manyThreads.push(
        makeThread({
          id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
          title: `Completed ${i}`,
          state: "completed",
          updatedAt: 1000 + i,
        }),
      );
    }
    manyThreads.push(
      makeThread({
        id: "archived-thread",
        title: "Archived Old",
        archived: true,
        updatedAt: 99999,
      }),
      makeThread({
        id: "running-thread-long-uuid-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        title: "Active Build",
        state: "running",
        currentTurnId: "turn-run",
        updatedAt: 500,
      }),
      makeThread({
        id: "attention-thread-long-uuid-1111-2222-3333-4444-555555555555",
        title: "Needs Approval",
        state: "needsAttention",
        workerSession: { name: "Бэкенд", workerId: "w-1" },
        updatedAt: 400,
      }),
    );

    const h = await createHarness({
      threads: manyThreads,
      replies: {
        "attention-thread-long-uuid-1111-2222-3333-4444-555555555555": {
          turnId: "turn-old",
          text: "Готов к проверке.",
        },
      },
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Open /sessions
    await h.service.processUpdate({
      update_id: 10,
      message: { message_id: 10, chat: { id: 777, type: "private" }, text: "/sessions" },
    });

    const page1Call = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(String(page1Call.body.text)).toContain("стр. 1/2");
    const page1Buttons = buttonsFromCall(page1Call);
    // Archived must not appear.
    expect(page1Buttons.some((b) => b.text.includes("Archived Old"))).toBe(false);
    // Attention first, running second, then completed by updatedAt desc.
    expect(page1Buttons[0]?.text).toContain("Needs Approval");
    expect(page1Buttons[1]?.text).toContain("Active Build");
    expect(page1Buttons[2]?.text).toContain("Completed 10");
    // Has pagination Next + Refresh buttons.
    const nextBtn = page1Buttons.find((b) => b.text.includes("Вперёд"));
    expect(nextBtn?.callback_data).toBe("m:s:1");
    expect(page1Buttons.some((b) => b.text.includes("Обновить"))).toBe(true);

    // Go to page 2.
    await h.service.processUpdate({
      update_id: 11,
      callback_query: {
        id: "cb-next",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: nextBtn!.callback_data!,
      },
    });
    const page2Call = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(page2Call.body.text)).toContain("стр. 2/2");
    expect(buttonsFromCall(page2Call).some((b) => b.text.includes("Назад"))).toBe(true);

    // Select the attention thread from page 1.
    await h.service.processUpdate({
      update_id: 12,
      callback_query: {
        id: "cb-select",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: page1Buttons[0]!.callback_data!,
      },
    });

    const selectedCall = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(selectedCall.body.text)).toContain("Needs Approval");
    expect(String(selectedCall.body.text)).toContain("Работник: Бэкенд");
    expect(String(selectedCall.body.text)).toContain("Готов к проверке.");

    // Send a text message -> routed to selected thread.
    await h.service.processUpdate({
      update_id: 13,
      message: { message_id: 13, chat: { id: 777, type: "private" }, text: "Продолжай" },
    });
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]).toMatchObject({
      threadId: "attention-thread-long-uuid-1111-2222-3333-4444-555555555555",
      text: "Продолжай",
    });

    // /stop calls interrupt.
    await h.service.processUpdate({
      update_id: 14,
      message: { message_id: 14, chat: { id: 777, type: "private" }, text: "/stop" },
    });
    expect(h.interruptedThreads).toEqual([
      "attention-thread-long-uuid-1111-2222-3333-4444-555555555555",
    ]);

    assertCallbackDataWithinLimit(h.calls);
  });
});

describe("TelegramBotService /new lazy creation & voice messages", () => {
  it("lazily creates plain and worker sessions only upon receiving the first message", async () => {
    const h = await createHarness();
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Step 1: /new -> project list.
    await h.service.processUpdate({
      update_id: 20,
      message: { message_id: 20, chat: { id: 777, type: "private" }, text: "/new" },
    });
    const projMsg = h.calls.findLast((c) => c.method === "sendMessage")!;
    const projBtn = buttonsFromCall(projMsg).find((b) => b.text.includes("Nest Apps"))!;
    expect(projBtn).toBeDefined();

    // Step 2: select project -> shows plain session + project workers.
    await h.service.processUpdate({
      update_id: 21,
      callback_query: {
        id: "cb-proj",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: projBtn.callback_data!,
      },
    });
    const agentMsg = h.calls.findLast((c) => c.method === "editMessageText")!;
    const agentButtons = buttonsFromCall(agentMsg);
    const plainBtn = agentButtons.find((b) => b.text.includes("Обычная сессия"))!;
    const workerBtn = agentButtons.find(
      (b) => b.text.includes("Бэкенд") && b.text.includes("Бэкенд-инженер"),
    )!;
    expect(plainBtn).toBeDefined();
    expect(workerBtn).toBeDefined();
    expect(agentButtons.some((b) => b.text.includes("К проектам"))).toBe(true);

    // Step 3a: pick plain session -> must NOT create thread yet!
    await h.service.processUpdate({
      update_id: 22,
      callback_query: {
        id: "cb-plain",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: plainBtn.callback_data!,
      },
    });
    expect(h.createdSessions).toHaveLength(0);

    // First message triggers createSession + sendMessage.
    await h.service.processUpdate({
      update_id: 23,
      message: { message_id: 23, chat: { id: 777, type: "private" }, text: "Первое задание" },
    });
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0]!.projectId).toBe("proj-1");
    expect(h.sentMessages.at(-1)).toMatchObject({
      threadId: h.createdSessions[0]!.thread.id,
      text: "Первое задание",
    });

    // Step 3b: pick worker -> must NOT call startWorker yet!
    await h.service.processUpdate({
      update_id: 24,
      callback_query: {
        id: "cb-worker",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: workerBtn.callback_data!,
      },
    });
    expect(h.startedWorkers).toHaveLength(0);

    // First message triggers kanban.startWorker + sendMessage.
    await h.service.processUpdate({
      update_id: 25,
      message: { message_id: 25, chat: { id: 777, type: "private" }, text: "Сделай API" },
    });
    expect(h.startedWorkers).toHaveLength(1);
    expect(h.startedWorkers[0]).toMatchObject({
      workerId: "worker-backend-uuid-1234567890-abcdef",
      projectPath: h.dir,
    });
    expect(h.sentMessages.at(-1)).toMatchObject({
      threadId: h.startedWorkers[0]!.threadId,
      text: "Сделай API",
    });

    assertCallbackDataWithinLimit(h.calls);
  });

  it("downloads Telegram voice (.ogg), transcribes it, echoes transcript, and routes to active session", async () => {
    const transcribe = vi.fn<
      (audio: Buffer, contentType: string, durationMs?: number) => Promise<string>
    >(async () => "Запусти тесты");
    const h = await createHarness({
      threads: [makeThread({ id: "t-voice", title: "Voice Session" })],
      transcribe,
      fetchOptions: {
        filePath: "voice/ogg_sample.oga",
        fileBytes: Buffer.from("OggS-audio-data"),
      },
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Select t-voice via store.
    await h.service.store.update((draft) => {
      draft.selectedThreadId = "t-voice";
      h.service.store.addTrackedThread(draft, "t-voice");
    });
    // Reload selectedThreadId by re-initializing or selecting via UI.
    await h.service.processUpdate({
      update_id: 30,
      message: { message_id: 30, chat: { id: 777, type: "private" }, text: "/sessions" },
    });
    const pickBtn = buttonsFromCall(h.calls.findLast((c) => c.method === "sendMessage")!)[0]!;
    await h.service.processUpdate({
      update_id: 31,
      callback_query: {
        id: "cb-v",
        from: { id: 777, is_bot: false, first_name: "User" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: pickBtn.callback_data!,
      },
    });

    await h.service.processUpdate({
      update_id: 32,
      message: {
        message_id: 32,
        chat: { id: 777, type: "private" },
        voice: {
          file_id: "voice-file-1",
          file_unique_id: "uniq-1",
          duration: 4,
          mime_type: "audio/ogg",
        },
      },
    });

    expect(transcribe).toHaveBeenCalledWith(Buffer.from("OggS-audio-data"), "audio/ogg", 4000);
    expect(
      h.calls.some(
        (c) =>
          c.method === "sendMessage" && String(c.body.text).includes("🎙 Распознано: Запусти тесты"),
      ),
    ).toBe(true);
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]).toMatchObject({ threadId: "t-voice", text: "Запусти тесты" });
  });

  it("enforces the 24 MiB download limit in TelegramApiClient.downloadFile", async () => {
    const client = new TelegramApiClient({
      botToken: "111:TOKEN",
      fetch: async () =>
        new Response(new Uint8Array(16), {
          status: 200,
          headers: { "content-length": String(TELEGRAM_MAX_DOWNLOAD_BYTES + 1) },
        }),
    });
    await expect(client.downloadFile("voice/huge.ogg")).rejects.toThrow(/24/);
  });
});

describe("TelegramBotService reply delivery and interactive attention", () => {
  it("delivers completed replies once per turnId, splits >4096 chars, and adds Switch button for background threads", async () => {
    const longReply = `${"Абзац первый с текстом.\n\n".repeat(120)}${"Конец ответа.\n".repeat(150)}`;
    expect(longReply.length).toBeGreaterThan(4500);

    const selected = makeThread({ id: "t-sel", title: "Current" });
    const bg = makeThread({ id: "t-bg", title: "Background Task" });
    const h = await createHarness({
      threads: [selected, bg],
      replies: {
        "t-sel": { turnId: "turn-1", text: longReply },
        "t-bg": { turnId: "turn-bg-1", text: "Фоновая задача готова." },
      },
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Track both t-bg and t-sel (t-sel becomes selected).
    await h.service.processUpdate({
      update_id: 40,
      message: { message_id: 40, chat: { id: 777, type: "private" }, text: "/sessions" },
    });
    const listBtns = buttonsFromCall(h.calls.findLast((c) => c.method === "sendMessage")!);
    const bgBtn = listBtns.find((b) => b.text.includes("Background Task"))!;
    const selBtn = listBtns.find((b) => b.text.includes("Current"))!;
    // Make threads running when selecting so deliveredTurns isn't seeded yet.
    h.threads.set("t-bg", { ...bg, state: "running", currentTurnId: "turn-bg-1" });
    h.threads.set("t-sel", { ...selected, state: "running", currentTurnId: "turn-1" });

    await h.service.processUpdate({
      update_id: 41,
      callback_query: {
        id: "cb-bg",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: bgBtn.callback_data!,
      },
    });
    await h.service.processUpdate({
      update_id: 42,
      callback_query: {
        id: "cb-sel",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: selBtn.callback_data!,
      },
    });

    const beforeDeliver = h.calls.length;
    // Complete selected thread -> splits into multiple chunks <= 4000.
    await h.service.notifyThread({ ...selected, state: "completed", currentTurnId: null });
    // Duplicate notification with same turnId -> must be ignored!
    await h.service.notifyThread({ ...selected, state: "completed", currentTurnId: null });

    const deliveredChunks = h.calls.slice(beforeDeliver).filter((c) => c.method === "sendMessage");
    expect(deliveredChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of deliveredChunks) {
      expect(String(chunk.body.text).length).toBeLessThanOrEqual(4000);
    }

    // Complete background tracked thread -> includes title and Switch button.
    const beforeBg = h.calls.length;
    await h.service.notifyThread({ ...bg, state: "completed", currentTurnId: null });
    const bgSent = h.calls.slice(beforeBg).filter((c) => c.method === "sendMessage");
    expect(bgSent).toHaveLength(1);
    expect(String(bgSent[0]!.body.text)).toContain("Background Task");
    expect(String(bgSent[0]!.body.text)).toContain("Фоновая задача готова.");
    expect(buttonsFromCall(bgSent[0]!).some((b) => b.text.includes("Переключиться"))).toBe(true);

    // Direct helper check for splitTelegramText.
    const pieces = splitTelegramText("a".repeat(8500), 4000);
    expect(pieces).toHaveLength(3);
    expect(pieces.every((p) => p.length <= 4000)).toBe(true);
  });

  it("handles commandApproval, permissionApproval, and step-by-step userInput with custom Other answer", async () => {
    const thread = makeThread({
      id: "t-att",
      title: "Interactive",
      state: "running",
      currentTurnId: "t1",
    });
    const h = await createHarness({ threads: [thread] });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Select t-att.
    await h.service.processUpdate({
      update_id: 50,
      message: { message_id: 50, chat: { id: 777, type: "private" }, text: "/sessions" },
    });
    const pick = buttonsFromCall(h.calls.findLast((c) => c.method === "sendMessage")!)[0]!;
    await h.service.processUpdate({
      update_id: 51,
      callback_query: {
        id: "cb-p",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: pick.callback_data!,
      },
    });

    // 1. commandApproval with canAcceptForSession.
    const cmdApproval: AttentionRequest = {
      id: "att-cmd-1",
      threadId: "t-att",
      turnId: "t1",
      itemId: "i1",
      createdAt: 1,
      kind: "commandApproval",
      command: "npm test",
      cwd: "/repo",
      reason: "Run test suite",
      networkHost: null,
      canAcceptForSession: true,
      proposedPolicyChanges: [],
    };
    await h.service.notifyAttentionUpserted(cmdApproval);
    const cmdCard = h.calls.findLast((c) => c.method === "sendMessage")!;
    const cmdBtns = buttonsFromCall(cmdCard);
    const sessionApprove = cmdBtns.find((b) => b.text.includes("На всю сессию"))!;
    expect(sessionApprove).toBeDefined();
    await h.service.processUpdate({
      update_id: 52,
      callback_query: {
        id: "cb-cmd",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 102, chat: { id: 777, type: "private" } },
        data: sessionApprove.callback_data!,
      },
    });
    expect(h.attentionResponses.at(-1)).toEqual({
      id: "att-cmd-1",
      response: { kind: "approval", decision: "acceptForSession" },
    });

    // 2. permissionApproval.
    const permApproval: AttentionRequest = {
      id: "att-perm-1",
      threadId: "t-att",
      turnId: "t1",
      itemId: "i2",
      createdAt: 2,
      kind: "permissionApproval",
      cwd: "/repo",
      reason: "Need network access",
      permissions: { network: { enabled: true, domains: ["api.telegram.org"] } },
    };
    await h.service.notifyAttentionUpserted(permApproval);
    const permCard = h.calls.findLast((c) => c.method === "sendMessage")!;
    const permTurnBtn = buttonsFromCall(permCard).find((b) => b.text.includes("На ход"))!;
    await h.service.processUpdate({
      update_id: 53,
      callback_query: {
        id: "cb-perm",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 103, chat: { id: 777, type: "private" } },
        data: permTurnBtn.callback_data!,
      },
    });
    expect(h.attentionResponses.at(-1)).toEqual({
      id: "att-perm-1",
      response: {
        kind: "permission",
        permissions: { network: { enabled: true, domains: ["api.telegram.org"] } },
        scope: "turn",
      },
    });

    // 3. Step-by-step userInput (2 questions, allowOtherWithSelection + multiSelect).
    const userInput: AttentionRequest = {
      id: "att-ui-1",
      threadId: "t-att",
      turnId: "t1",
      itemId: "i3",
      createdAt: 3,
      kind: "userInput",
      autoResolutionMs: null,
      questions: [
        {
          id: "q1",
          header: "Архитектура",
          question: "Выберите режим хранения?",
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: true,
          required: true,
          options: [
            { label: "JSON", description: "Локальный файл" },
            { label: "SQLite", description: "База данных" },
          ],
        },
        {
          id: "q2",
          header: "Опции",
          question: "Какие функции включить?",
          multiSelect: true,
          isOther: true,
          isSecret: false,
          required: true,
          options: [
            { label: "Голос", description: "" },
            { label: "Кнопки", description: "" },
          ],
        },
      ],
    };
    await h.service.notifyAttentionUpserted(userInput);

    // Step 1 card ("Вопрос 1 из 2").
    const q1Card = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(String(q1Card.body.text)).toContain("Вопрос 1 из 2");
    const q1Btns = buttonsFromCall(q1Card);
    const jsonBtn = q1Btns.find((b) => b.text.includes("JSON"))!;
    const otherBtn = q1Btns.find((b) => b.text.includes("Свой ответ"))!;
    const nextQBtn = q1Btns.find((b) => b.text.includes("Далее"))!;

    // Select JSON option.
    await h.service.processUpdate({
      update_id: 54,
      callback_query: {
        id: "cb-q1-opt",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 104, chat: { id: 777, type: "private" } },
        data: jsonBtn.callback_data!,
      },
    });
    // Click "Свой ответ" and type custom detail (allowOtherWithSelection keeps JSON + adds otherAnswers).
    await h.service.processUpdate({
      update_id: 55,
      callback_query: {
        id: "cb-q1-other",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 104, chat: { id: 777, type: "private" } },
        data: otherBtn.callback_data!,
      },
    });
    await h.service.processUpdate({
      update_id: 56,
      message: { message_id: 56, chat: { id: 777, type: "private" }, text: "с правами 0600" },
    });

    // Advance to question 2.
    await h.service.processUpdate({
      update_id: 57,
      callback_query: {
        id: "cb-q2-next",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 105, chat: { id: 777, type: "private" } },
        data: nextQBtn.callback_data!,
      },
    });
    const q2Card = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(q2Card.body.text)).toContain("Вопрос 2 из 2");
    const q2Btns = buttonsFromCall(q2Card);
    const voiceOpt = q2Btns.find((b) => b.text.includes("Голос"))!;
    const buttonsOpt = q2Btns.find((b) => b.text.includes("Кнопки"))!;
    const submitBtn = q2Btns.find((b) => b.text.includes("Отправить ответы"))!;

    // Multi-select both options.
    await h.service.processUpdate({
      update_id: 58,
      callback_query: {
        id: "cb-q2-1",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 105, chat: { id: 777, type: "private" } },
        data: voiceOpt.callback_data!,
      },
    });
    await h.service.processUpdate({
      update_id: 59,
      callback_query: {
        id: "cb-q2-2",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 105, chat: { id: 777, type: "private" } },
        data: buttonsOpt.callback_data!,
      },
    });

    // Submit all answers explicitly.
    await h.service.processUpdate({
      update_id: 60,
      callback_query: {
        id: "cb-ui-submit",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 105, chat: { id: 777, type: "private" } },
        data: submitBtn.callback_data!,
      },
    });

    expect(h.attentionResponses.at(-1)).toEqual({
      id: "att-ui-1",
      response: {
        kind: "userInput",
        answers: {
          q1: ["JSON"],
          q2: ["Голос", "Кнопки"],
        },
        otherAnswers: {
          q1: "с правами 0600",
        },
      },
    });

    assertCallbackDataWithinLimit(h.calls);
  });
});

function makeUpdateStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    supported: true,
    canUpdateWithActiveTurns: true,
    currentVersion: "0.1.0",
    latestVersion: "0.1.0",
    updateAvailable: false,
    operation: "idle",
    result: "none",
    message: null,
    checkedAt: "2026-12-26T12:00:00.000Z",
    updatedAt: null,
    ...overrides,
  };
}

describe("TelegramBotService /update flow and outcome notifications", () => {
  it("normalizes legacy telegram.json without pendingUpdate to null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nest-tg-legacy-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const statePath = join(dir, "telegram.json");
    const store = new TelegramBotStore(statePath);
    await store.update((draft) => {
      draft.enabled = true;
      draft.botToken = "111:TOKEN";
      draft.chatId = "777";
    });
    const raw = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
    delete raw.pendingUpdate;
    await writeFile(statePath, JSON.stringify(raw, null, 2), { mode: 0o600 });

    const reloaded = await new TelegramBotStore(statePath).read();
    expect(reloaded.pendingUpdate).toBeNull();
  });

  it("handles /update when appUpdates is absent, unsupported, up-to-date, and available (cancel + start)", async () => {
    // 1. Without appUpdates adapter -> hidden from /menu and /update explains unavailability.
    const noUpdates = await createHarness();
    await noUpdates.service.initialize();
    await noUpdates.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });
    await noUpdates.service.processUpdate({
      update_id: 100,
      message: { message_id: 100, chat: { id: 777, type: "private" }, text: "/menu" },
    });
    const menuWithoutUpdate = noUpdates.calls.findLast((c) => c.method === "sendMessage")!;
    expect(buttonsFromCall(menuWithoutUpdate).some((b) => b.callback_data === "m:update")).toBe(
      false,
    );
    await noUpdates.service.processUpdate({
      update_id: 101,
      message: { message_id: 101, chat: { id: 777, type: "private" }, text: "/update" },
    });
    expect(
      String(noUpdates.calls.findLast((c) => c.method === "sendMessage")!.body.text),
    ).toContain("Обновления недоступны в этом режиме.");

    // 2. With appUpdates configured.
    let currentStatus = makeUpdateStatus({
      supported: false,
      currentVersion: "0.1.0",
      message: "Обновления доступны только для управляемой установки.",
    });
    const appUpdates = {
      status: vi.fn(async () => ({ ...currentStatus })),
      check: vi.fn(async () => ({ ...currentStatus })),
      update: vi.fn(async () => {
        currentStatus = {
          ...currentStatus,
          operation: "preparing",
          result: "none",
          message: "Обновление запущено.",
        };
        return { ...currentStatus };
      }),
    };

    const h = await createHarness({
      threads: [
        makeThread({
          id: "t-active",
          title: "Running Task",
          state: "running",
          currentTurnId: "turn-active",
        }),
      ],
      appUpdates,
      updatePollIntervalMs: 5_000,
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });
    await vi.waitFor(() => {
      const cmdCall = h.calls.find((c) => c.method === "setMyCommands");
      expect(cmdCall).toBeDefined();
      const commands = cmdCall!.body.commands as Array<{ command: string }>;
      expect(commands.some((c) => c.command === "update")).toBe(true);
    });

    // /menu includes 🔄 Обновление button.
    await h.service.processUpdate({
      update_id: 102,
      message: { message_id: 102, chat: { id: 777, type: "private" }, text: "/menu" },
    });
    const menuCall = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(buttonsFromCall(menuCall).some((b) => b.callback_data === "m:update")).toBe(true);

    // Case A: supported: false.
    await h.service.processUpdate({
      update_id: 103,
      message: { message_id: 103, chat: { id: 777, type: "private" }, text: "/update" },
    });
    const unsupportedCall = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(String(unsupportedCall.body.text)).toContain("0.1.0");
    expect(String(unsupportedCall.body.text)).toContain("управляемой установки");
    expect(buttonsFromCall(unsupportedCall).some((b) => b.callback_data === "m:menu")).toBe(true);
    expect(appUpdates.check).not.toHaveBeenCalled();

    // Case B: updateAvailable: false.
    currentStatus = makeUpdateStatus({
      supported: true,
      currentVersion: "0.1.0",
      latestVersion: "0.1.0",
      updateAvailable: false,
    });
    await h.service.processUpdate({
      update_id: 104,
      message: { message_id: 104, chat: { id: 777, type: "private" }, text: "/update" },
    });
    expect(appUpdates.check).toHaveBeenCalledTimes(1);
    const upToDateCall = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(String(upToDateCall.body.text)).toContain("0.1.0");
    expect(String(upToDateCall.body.text)).toContain("актуальная версия");
    expect(buttonsFromCall(upToDateCall).some((b) => b.callback_data === "m:update_confirm")).toBe(
      false,
    );
    expect(buttonsFromCall(upToDateCall).some((b) => b.callback_data === "m:update_check")).toBe(
      true,
    );

    // Case C: updateAvailable: true with active sessions and canUpdateWithActiveTurns: false.
    currentStatus = makeUpdateStatus({
      supported: true,
      canUpdateWithActiveTurns: false,
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      updateAvailable: true,
    });
    await h.service.processUpdate({
      update_id: 105,
      message: { message_id: 105, chat: { id: 777, type: "private" }, text: "/update" },
    });
    const availCall = h.calls.findLast((c) => c.method === "sendMessage")!;
    expect(String(availCall.body.text)).toContain("0.1.0");
    expect(String(availCall.body.text)).toContain("0.2.0");
    expect(String(availCall.body.text)).toContain("активные сессии");
    expect(buttonsFromCall(availCall).some((b) => b.callback_data === "m:update_confirm")).toBe(
      true,
    );

    // Confirm step -> Cancel.
    await h.service.processUpdate({
      update_id: 106,
      callback_query: {
        id: "cb-upd-confirm-1",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 120, chat: { id: 777, type: "private" } },
        data: "m:update_confirm",
      },
    });
    const confirmCall = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(confirmCall.body.text)).toContain("Обновить TestNest с 0.1.0 до 0.2.0?");
    expect(buttonsFromCall(confirmCall).some((b) => b.callback_data === "m:update_start")).toBe(
      true,
    );
    expect(buttonsFromCall(confirmCall).some((b) => b.callback_data === "m:update_cancel")).toBe(
      true,
    );

    await h.service.processUpdate({
      update_id: 107,
      callback_query: {
        id: "cb-upd-cancel",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 120, chat: { id: 777, type: "private" } },
        data: "m:update_cancel",
      },
    });
    expect(appUpdates.update).not.toHaveBeenCalled();
    const cancelCall = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(cancelCall.body.text)).toContain("🤖 TestNest");

    // Confirm step -> Start update.
    await h.service.processUpdate({
      update_id: 108,
      callback_query: {
        id: "cb-upd-confirm-2",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 120, chat: { id: 777, type: "private" } },
        data: "m:update_confirm",
      },
    });
    await h.service.processUpdate({
      update_id: 109,
      callback_query: {
        id: "cb-upd-start",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 120, chat: { id: 777, type: "private" } },
        data: "m:update_start",
      },
    });

    expect(appUpdates.update).toHaveBeenCalledTimes(1);
    const startCall = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(String(startCall.body.text)).toContain("🚀 Обновление TestNest запущено.");

    // Verify pendingUpdate persisted in telegram.json.
    const saved = await new TelegramBotStore(h.statePath).read();
    expect(saved.pendingUpdate).toMatchObject({
      previousVersion: "0.1.0",
      targetVersion: "0.2.0",
    });
    expect(typeof saved.pendingUpdate?.requestedAt).toBe("number");

    assertCallbackDataWithinLimit(h.calls);
  });

  it("notifies user after restart when pendingUpdate finishes successfully and clears pendingUpdate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nest-tg-restart-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const statePath = join(dir, "telegram.json");

    // Persist state as if update was triggered right before process restart.
    const store = new TelegramBotStore(statePath);
    await store.update((draft) => {
      draft.enabled = true;
      draft.botToken = "111:TOKEN";
      draft.chatId = "777";
      draft.pendingUpdate = {
        requestedAt: Date.now() - 10_000,
        previousVersion: "0.1.0",
        targetVersion: "0.2.0",
      };
    });

    const fake = createFakeTelegramFetch();
    const statusMock = vi.fn(async () =>
      makeUpdateStatus({
        supported: true,
        currentVersion: "0.2.0",
        latestVersion: "0.2.0",
        updateAvailable: false,
        operation: "idle",
        result: "updated",
        message: "TestNest обновлён до 0.2.0",
      }),
    );
    const adapter: TelegramBotAdapter = {
      appName: "TestNest",
      projects: () => [],
      listSessions: () => [],
      threadSummary: () => undefined,
      createSession: vi.fn(async () => makeThread({ id: "t-1" })),
      sendMessage: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => undefined),
      readLastReply: vi.fn(async () => null),
      listAttention: () => [],
      respondAttention: vi.fn(async () => undefined),
      appUpdates: {
        status: statusMock,
        check: statusMock,
        update: statusMock,
      },
    };

    const restartedService = new TelegramBotService({
      statePath,
      adapter,
      fetch: fake.fetchMock,
      pollTimeoutSeconds: 1,
      pollRetryDelayMs: 50,
      updatePollIntervalMs: 20,
    });
    cleanups.push(() => restartedService.close());

    await restartedService.initialize();

    await vi.waitFor(() => {
      expect(
        fake.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            String(c.body.text).includes("✅ TestNest обновлён: 0.1.0 → 0.2.0."),
        ),
      ).toBe(true);
    });

    const sentOutcomeCalls = fake.calls.filter(
      (c) => c.method === "sendMessage" && String(c.body.text).includes("обновлён"),
    );
    expect(sentOutcomeCalls).toHaveLength(1);

    const afterState = await new TelegramBotStore(statePath).read();
    expect(afterState.pendingUpdate).toBeNull();
  });

  it("notifies user without restart when update rolls back or fails via background watcher", async () => {
    for (const outcome of [
      {
        result: "rolled_back" as const,
        message: "Проверка готовности не пройдена.",
        expectedText: "⚠️ Обновление TestNest откатилось (активна версия 0.1.0).",
      },
      {
        result: "failed" as const,
        message: "Сборка завершилась с ошибкой.",
        expectedText: "❌ Обновление TestNest не удалось (активна версия 0.1.0).",
      },
    ]) {
      let pollCount = 0;
      let currentStatus = makeUpdateStatus({
        supported: true,
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        operation: "idle",
        result: "none",
      });
      const appUpdates = {
        status: vi.fn(async () => {
          if (currentStatus.operation !== "idle") {
            pollCount += 1;
            if (pollCount >= 2) {
              currentStatus = {
                ...currentStatus,
                operation: "idle",
                result: outcome.result,
                message: outcome.message,
              };
            }
          }
          return { ...currentStatus };
        }),
        check: vi.fn(async () => ({ ...currentStatus })),
        update: vi.fn(async () => {
          currentStatus = {
            ...currentStatus,
            operation: "building",
            result: "none",
            message: "Идёт сборка.",
          };
          return { ...currentStatus };
        }),
      };

      const h = await createHarness({
        appUpdates,
        updatePollIntervalMs: 20,
      });
      await h.service.initialize();
      await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });
      await vi.waitFor(() => expect(h.calls.some((c) => c.method === "getMe")).toBe(true));

      await h.service.processUpdate({
        update_id: 200,
        callback_query: {
          id: `cb-start-${outcome.result}`,
          from: { id: 777, is_bot: false, first_name: "U" },
          message: { message_id: 150, chat: { id: 777, type: "private" } },
          data: "m:update_start",
        },
      });

      await vi.waitFor(() => {
        expect(
          h.calls.some(
            (c) =>
              c.method === "sendMessage" &&
              String(c.body.text).includes(outcome.expectedText) &&
              String(c.body.text).includes(outcome.message),
          ),
        ).toBe(true);
      });

      const saved = await new TelegramBotStore(h.statePath).read();
      expect(saved.pendingUpdate).toBeNull();
      await h.service.close();
    }
  });
});

describe("TelegramBotService HTML formatting and fallback", () => {
  it("sends formatted Markdown replies with parse_mode HTML and link_preview_options disabled", async () => {
    const selected = makeThread({ id: "t-md", title: "Markdown Session" });
    const markdownReply = [
      "## Готово",
      "",
      "- Проверен [telegram-service.ts](file:///repo/packages/kanban/src/telegram-service.ts)",
      "- См. [документацию](https://example.com/docs?x=1&y=2)",
      "",
      "```ts",
      "const ok = a < b && c > d;",
      "```",
    ].join("\n");

    const h = await createHarness({
      threads: [selected],
      replies: {
        "t-md": { turnId: "turn-md-1", text: markdownReply },
      },
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Select thread while running so reply isn't marked delivered yet, and verify preview uses HTML on idle selection.
    await h.service.processUpdate({
      update_id: 300,
      message: { message_id: 300, chat: { id: 777, type: "private" }, text: "/sessions" },
    });
    const pickBtn = buttonsFromCall(h.calls.findLast((c) => c.method === "sendMessage")!)[0]!;
    await h.service.processUpdate({
      update_id: 301,
      callback_query: {
        id: "cb-md-preview",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: pickBtn.callback_data!,
      },
    });
    const previewCall = h.calls.findLast((c) => c.method === "editMessageText")!;
    expect(previewCall.body.parse_mode).toBe("HTML");
    expect(previewCall.body.link_preview_options).toEqual({ is_disabled: true });
    expect(String(previewCall.body.text)).toContain("<b>Готово</b>");
    expect(String(previewCall.body.text)).toContain("<code>telegram-service.ts</code>");

    // Deliver a new turn reply.
    h.replies.set("t-md", { turnId: "turn-md-2", text: markdownReply });
    const beforeDeliver = h.calls.length;
    await h.service.notifyThread({ ...selected, state: "completed", currentTurnId: null });

    const sent = h.calls.slice(beforeDeliver).filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.parse_mode).toBe("HTML");
    expect(sent[0]!.body.link_preview_options).toEqual({ is_disabled: true });
    expect(String(sent[0]!.body.text)).toContain("<b>Готово</b>");
    expect(String(sent[0]!.body.text)).toContain(
      '<a href="https://example.com/docs?x=1&amp;y=2">документацию</a>',
    );
    expect(String(sent[0]!.body.text)).toContain(
      '<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
    );
  });

  it("falls back to plain text without parse_mode when Telegram returns can't parse entities", async () => {
    const selected = makeThread({
      id: "t-fb",
      title: "Fallback Session",
      state: "running",
      currentTurnId: "turn-fb-1",
    });
    const rawReply = "**Важный ответ** с `кодом`";
    const h = await createHarness({
      threads: [selected],
      replies: {
        "t-fb": { turnId: "turn-fb-1", text: rawReply },
      },
      fetchOptions: {
        failHtmlParseEntities: true,
      },
    });
    await h.service.initialize();
    await h.service.updateConfig({ enabled: true, botToken: "111:TOKEN", chatId: "777" });

    // Select t-fb while running.
    await h.service.processUpdate({
      update_id: 310,
      message: { message_id: 310, chat: { id: 777, type: "private" }, text: "/sessions" },
    });
    const pickBtn = buttonsFromCall(h.calls.findLast((c) => c.method === "sendMessage")!)[0]!;
    await h.service.processUpdate({
      update_id: 311,
      callback_query: {
        id: "cb-fb-pick",
        from: { id: 777, is_bot: false, first_name: "U" },
        message: { message_id: 101, chat: { id: 777, type: "private" } },
        data: pickBtn.callback_data!,
      },
    });

    const beforeDeliver = h.calls.length;
    await h.service.notifyThread({ ...selected, state: "completed", currentTurnId: null });

    const sent = h.calls.slice(beforeDeliver).filter((c) => c.method === "sendMessage");
    // First attempt with HTML fails with 400 can't parse entities; second attempt succeeds in plain text.
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.parse_mode).toBe("HTML");
    expect(sent[1]!.body.parse_mode).toBeUndefined();
    expect(String(sent[1]!.body.text)).toBe(rawReply);

    // Turn is still recorded as delivered so duplicate notifyThread is ignored.
    const afterDeliver = h.calls.length;
    await h.service.notifyThread({ ...selected, state: "completed", currentTurnId: null });
    expect(h.calls.slice(afterDeliver).filter((c) => c.method === "sendMessage")).toHaveLength(0);
  });
});
