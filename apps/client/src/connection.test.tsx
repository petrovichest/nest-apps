import { useEffect } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppSnapshot, ThreadDetail, ThreadSummary } from "@codexnest/protocol";

import { ConnectionProvider, useConnection } from "./connection";
import type { CachedMeta, OutboxMessage, PendingVoiceRecording } from "./offline-store";

const capacitor = vi.hoisted(() => ({ native: false }));
const addAppListener = vi.hoisted(() => vi.fn());
const listPendingVoiceRecordings = vi.hoisted(() =>
  vi.fn<() => Promise<PendingVoiceRecording[]>>(() => Promise.resolve([])),
);
const deletePendingVoiceRecording = vi.hoisted(() =>
  vi.fn<(id: string) => Promise<void>>(() => Promise.resolve()),
);
const loadPendingVoiceRecording = vi.hoisted(() =>
  vi.fn<(id: string) => Promise<PendingVoiceRecording | null>>(() => Promise.resolve(null)),
);
const putPendingVoiceRecording = vi.hoisted(() =>
  vi.fn<(recording: PendingVoiceRecording) => Promise<boolean>>(() => Promise.resolve(true)),
);
const discardConsumedLocalDraft = vi.hoisted(() =>
  vi.fn<(settings: unknown, threadId: string, updatedAt: number | null) => Promise<void>>(() =>
    Promise.resolve(),
  ),
);
const confirmLocalDraft = vi.hoisted(() =>
  vi.fn<
    (
      settings: unknown,
      threadId: string,
      confirmed: unknown,
      localUpdatedAt: number,
    ) => Promise<void>
  >(() => Promise.resolve()),
);
const saveLocalDraft = vi.hoisted(() =>
  vi.fn<(settings: unknown, threadId: string, value: unknown, updatedAt?: number) => Promise<null>>(
    () => Promise.resolve(null),
  ),
);
const observeNativeNotificationEvent = vi.hoisted(() => vi.fn());
const observeNativeNotificationSnapshot = vi.hoisted(() => vi.fn());
const setNativeNotificationAppActive = vi.hoisted(() => vi.fn());
const loadCachedMeta = vi.hoisted(() =>
  vi.fn<() => Promise<CachedMeta | null>>(() => Promise.resolve(null)),
);
const listOutboxMessages = vi.hoisted(() =>
  vi.fn<() => Promise<OutboxMessage[]>>(() => Promise.resolve([])),
);
const putOutboxMessage = vi.hoisted(() =>
  vi.fn<(message: OutboxMessage) => Promise<boolean>>(() => Promise.resolve(true)),
);
const deleteOutboxMessage = vi.hoisted(() =>
  vi.fn<(id: string) => Promise<void>>(() => Promise.resolve()),
);
const acknowledgeOutboxMessage = vi.hoisted(() => vi.fn().mockResolvedValue(true));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => capacitor.native },
}));
vi.mock("@capacitor/app", () => ({ App: { addListener: addAppListener } }));
vi.mock("./push", () => ({
  observeNativeNotificationEvent,
  observeNativeNotificationSnapshot,
  setNativeNotificationAppActive,
}));
vi.mock("./offline-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadCachedMeta,
  listPendingVoiceRecordings,
  deletePendingVoiceRecording,
  loadPendingVoiceRecording,
  putPendingVoiceRecording,
  discardConsumedLocalDraft,
  confirmLocalDraft,
  saveLocalDraft,
  listOutboxMessages,
  putOutboxMessage,
  deleteOutboxMessage,
  acknowledgeOutboxMessage,
}));

const summary: ThreadSummary = {
  id: "thread",
  relation: { kind: "session", sessionId: "session" },
  projectId: null,
  title: "Thread",
  preview: "",
  cwd: "/work",
  state: "idle",
  unread: false,
  unseen: false,
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  currentTurnId: null,
  queuedMessageCount: 0,
  browserStatus: "disabled",
  settings: { collaborationMode: "default" },
};

describe("ConnectionProvider", () => {
  beforeEach(() => {
    capacitor.native = false;
    addAppListener.mockReset();
    listPendingVoiceRecordings.mockReset();
    listPendingVoiceRecordings.mockResolvedValue([]);
    deletePendingVoiceRecording.mockReset();
    deletePendingVoiceRecording.mockResolvedValue();
    loadPendingVoiceRecording.mockReset();
    loadPendingVoiceRecording.mockResolvedValue(null);
    putPendingVoiceRecording.mockReset();
    putPendingVoiceRecording.mockResolvedValue(true);
    discardConsumedLocalDraft.mockReset();
    discardConsumedLocalDraft.mockResolvedValue();
    confirmLocalDraft.mockReset();
    confirmLocalDraft.mockResolvedValue();
    saveLocalDraft.mockReset();
    saveLocalDraft.mockResolvedValue(null);
    observeNativeNotificationEvent.mockReset();
    observeNativeNotificationSnapshot.mockReset();
    setNativeNotificationAppActive.mockReset();
    loadCachedMeta.mockReset();
    loadCachedMeta.mockResolvedValue(null);
    listOutboxMessages.mockReset();
    listOutboxMessages.mockResolvedValue([]);
    putOutboxMessage.mockReset();
    putOutboxMessage.mockResolvedValue(true);
    deleteOutboxMessage.mockReset();
    deleteOutboxMessage.mockResolvedValue();
    acknowledgeOutboxMessage.mockReset().mockResolvedValue(true);
    FakeWebSocket.instances = [];
  });

  afterEach(() => vi.useRealTimers());

  it("does not hydrate stale cached metadata over a newer stream snapshot", async () => {
    const stale = { ...summary, title: "Старый заголовок", updatedAt: 2 };
    const fresh = { ...summary, title: "Актуальный заголовок", updatedAt: 5 };
    let resolveCached!: (cached: CachedMeta | null) => void;
    loadCachedMeta.mockReturnValueOnce(
      new Promise<CachedMeta | null>((resolve) => {
        resolveCached = resolve;
      }),
    );
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", FakeWebSocket);

    function Probe() {
      const { state } = useConnection();
      return <span>{state.snapshot?.threads[0]?.title ?? "Ожидание"}</span>;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(5, [fresh]) });
    });
    expect(await screen.findByText("Актуальный заголовок")).toBeInTheDocument();

    await act(async () => {
      resolveCached({ snapshot: snapshot(1, [stale]), goals: {}, updatedAt: 1 });
      await Promise.resolve();
    });

    expect(screen.getByText("Актуальный заголовок")).toBeInTheDocument();
    view.unmount();
  });

  it("commits a reliable message as soon as its outbox record is durable", async () => {
    const stored = deferred<boolean>();
    const accepted = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>(() => accepted.promise);
    putOutboxMessage.mockReturnValueOnce(stored.promise);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const committed = vi.fn();
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    const delivery = controls!.sendReliable(
      "thread",
      {
        input: "Не потерять",
        clientMessageId: "message",
        dismissUserInput: { turnId: "turn", itemId: "question" },
      },
      committed,
    );
    expect(committed).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => stored.resolve(true));

    expect(committed).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(putOutboxMessage.mock.calls[0]?.[0]).toMatchObject({
      dismissUserInput: { turnId: "turn", itemId: "question" },
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toMatchObject({
      dismissUserInput: { turnId: "turn", itemId: "question" },
    });
    expect(deleteOutboxMessage).not.toHaveBeenCalled();

    accepted.resolve(
      new Response(
        JSON.stringify({
          id: "message",
          threadId: "thread",
          text: "Не потерять",
          createdAt: 1,
          status: "queued",
        }),
        { status: 202 },
      ),
    );
    await expect(delivery).resolves.toBe("delivered");
    expect(committed).toHaveBeenCalledOnce();
    expect(acknowledgeOutboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "message", accepted: true }),
    );
    expect(deleteOutboxMessage).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(controls!.state.optimisticMessages.thread).toEqual([
        expect.objectContaining({ id: "message", serverAccepted: true }),
      ]),
    );
    view.unmount();
  });

  it("preserves async question delivery metadata through outbox restoration and retries", async () => {
    const reference = { turnId: "question-turn", itemId: "question-item" };
    const message: OutboxMessage = {
      id: "answer",
      threadId: "thread",
      connectionKey: "https://codexnest.example",
      input: "Ответ",
      images: [],
      goal: false,
      createdAt: 1,
      attempts: 0,
      lastError: null,
      replyToAsyncQuestion: reference,
    };
    const actual = await import("./offline-store");
    message.connectionKey = actual.connectionCacheKey({
      baseUrl: "https://codexnest.example",
      token: "token",
    });
    listOutboxMessages.mockResolvedValue([message]);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "answer",
            threadId: "thread",
            text: "Ответ",
            status: "queued",
            createdAt: 1,
            replyToAsyncQuestion: reference,
          }),
          { status: 202 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(putOutboxMessage).toHaveBeenCalledWith(
        expect.objectContaining({ replyToAsyncQuestion: reference, attempts: 1 }),
      ),
    );
    await act(async () => {
      await controls!.retryReliableMessage("thread", "answer");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, request] of fetchMock.mock.calls)
      expect(JSON.parse(request.body)).toMatchObject({
        clientMessageId: "answer",
        replyToAsyncQuestion: reference,
      });
    expect(acknowledgeOutboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "answer", accepted: true, replyToAsyncQuestion: reference }),
    );
    view.unmount();
  });

  it("preserves plan implementation mode through outbox restoration and retries", async () => {
    const planImplementationMode = "team" as const;
    const message: OutboxMessage = {
      id: "answer",
      threadId: "thread",
      connectionKey: "https://codexnest.example",
      input: "Ответ",
      images: [],
      goal: false,
      createdAt: 1,
      attempts: 0,
      lastError: null,
      planImplementationMode,
    };
    const actual = await import("./offline-store");
    message.connectionKey = actual.connectionCacheKey({
      baseUrl: "https://codexnest.example",
      token: "token",
    });
    listOutboxMessages.mockResolvedValue([message]);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "answer",
            threadId: "thread",
            text: "Ответ",
            status: "queued",
            createdAt: 1,
            planImplementationMode,
          }),
          { status: 202 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(putOutboxMessage).toHaveBeenCalledWith(
        expect.objectContaining({ planImplementationMode, attempts: 1 }),
      ),
    );
    await act(async () => {
      await controls!.retryReliableMessage("thread", "answer");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, request] of fetchMock.mock.calls)
      expect(JSON.parse(request.body)).toMatchObject({
        clientMessageId: "answer",
        planImplementationMode,
      });
    expect(acknowledgeOutboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "answer", accepted: true, planImplementationMode }),
    );
    view.unmount();
  });

  it("preserves paste provenance through offline outbox restoration and retries", async () => {
    const pastes = {
      inlinePastes: [{ id: "short", start: 0, end: 5 }],
      pasteBlocks: [{ id: "log", text: "one\ntwo" }],
    };
    const message: OutboxMessage = {
      id: "answer",
      threadId: "thread",
      connectionKey: "https://codexnest.example",
      input: "Ответ",
      images: [],
      goal: false,
      createdAt: 1,
      attempts: 0,
      lastError: null,
      ...pastes,
    };
    const actual = await import("./offline-store");
    message.connectionKey = actual.connectionCacheKey({
      baseUrl: "https://codexnest.example",
      token: "token",
    });
    listOutboxMessages.mockResolvedValue([message]);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "answer",
            threadId: "thread",
            text: "Ответ",
            status: "queued",
            createdAt: 1,
            ...pastes,
          }),
          { status: 202 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(putOutboxMessage).toHaveBeenCalledWith(
        expect.objectContaining({ ...pastes, attempts: 1 }),
      ),
    );
    await act(async () => {
      await controls!.retryReliableMessage("thread", "answer");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, request] of fetchMock.mock.calls)
      expect(JSON.parse(request.body)).toMatchObject({
        clientMessageId: "answer",
        ...pastes,
      });
    expect(acknowledgeOutboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "answer", accepted: true, ...pastes }),
    );
    expect(controls!.state.optimisticMessages.thread).toEqual([expect.objectContaining(pastes)]);
    view.unmount();
  });

  it.each([null, 42])(
    "retains submitted draft revision %s through durable staging and HTTP delivery",
    async (draftUpdatedAt) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 202 }));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("WebSocket", FakeWebSocket);
      let controls: ReturnType<typeof useConnection> | undefined;
      const view = render(
        <ConnectionProvider settings={{ baseUrl: "https://claudenest.example", token: "token" }}>
          <ConnectionProbe onConnection={(value) => (controls = value)} />
        </ConnectionProvider>,
      );
      await act(async () => {
        await controls!.sendReliable("thread", {
          input: "Submitted draft",
          clientMessageId: "message",
          draftUpdatedAt,
        });
      });
      expect(putOutboxMessage.mock.calls[0]?.[0]).toMatchObject({ id: "message", draftUpdatedAt });
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({
        clientMessageId: "message",
        draftUpdatedAt,
      });
      view.unmount();
    },
  );

  it("preserves active-turn steering through durable staging and places its acknowledgement in the turn", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://claudenest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({
        type: "snapshot",
        snapshot: snapshot(5, [{ ...summary, state: "running", currentTurnId: "active" }]),
      });
    });
    await act(async () => {
      await controls!.sendReliable("thread", {
        input: "Уточнение текущего хода",
        clientMessageId: "steered",
        deliveryMode: "steer",
        draftUpdatedAt: 42,
      });
    });
    expect(putOutboxMessage.mock.calls[0]?.[0]).toMatchObject({
      id: "steered",
      deliveryMode: "steer",
      steerTurnId: "active",
      draftUpdatedAt: 42,
    });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject({
      clientMessageId: "steered",
      deliveryMode: "steer",
      draftUpdatedAt: 42,
    });
    expect(controls!.state.optimisticMessages.thread).toEqual([
      expect.objectContaining({ id: "steered", destination: "turn", turnId: "active" }),
    ]);
    await expect(
      controls!.sendReliable("thread", {
        input: "Уточнение текущего хода",
        clientMessageId: "steered",
        deliveryMode: "queue",
        draftUpdatedAt: 42,
      }),
    ).rejects.toThrow("Идентификатор сообщения уже использован");
    view.unmount();
  });

  it("does not send or clear the composer when the outbox write fails", async () => {
    putOutboxMessage.mockResolvedValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const committed = vi.fn();
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    await expect(
      controls!.sendReliable(
        "thread",
        { input: "Сохранить сначала", clientMessageId: "message" },
        committed,
      ),
    ).rejects.toThrow("Не удалось сохранить сообщение на устройстве");
    expect(committed).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    view.unmount();
  });

  it("serializes each thread without blocking delivery in another thread", async () => {
    const firstResponse = deferred<Response>();
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, options: RequestInit) => {
        const body = JSON.parse(options.body as string) as { clientMessageId: string };
        calls.push(body.clientMessageId);
        return body.clientMessageId === "a1"
          ? firstResponse.promise
          : Promise.resolve(new Response("{}", { status: 202 }));
      }),
    );
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    const first = controls!.sendReliable("a", { input: "First", clientMessageId: "a1" });
    await waitFor(() => expect(calls).toEqual(["a1"]));
    const second = controls!.sendReliable("a", { input: "Second", clientMessageId: "a2" });
    const independent = controls!.sendReliable("b", {
      input: "Independent",
      clientMessageId: "b1",
    });
    await act(async () => {
      await independent;
    });
    expect(calls).toEqual(["a1", "b1"]);
    await act(async () => {
      firstResponse.resolve(new Response("{}", { status: 202 }));
      await Promise.all([first, second]);
    });
    expect(calls).toEqual(["a1", "b1", "a2"]);
    expect(acknowledgeOutboxMessage).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it("keeps a rejected message visible and retries its original id only on request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "invalid", message: "Rejected" } }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    const body = { input: "Keep me", clientMessageId: "rejected" };
    await act(async () => {
      expect(
        await controls!.sendReliable("thread", body, () =>
          controls!.dispatch({
            type: "optimistic.add",
            message: {
              id: body.clientMessageId,
              threadId: "thread",
              text: body.input,
              images: [],
              createdAt: 1,
              destination: "queue",
              turnId: null,
            },
          }),
        ),
      ).toBe("pending");
    });
    expect(controls!.state.optimisticMessages.thread).toEqual([
      expect.objectContaining({
        id: "rejected",
        deliveryError: { message: "Rejected", retryable: false },
      }),
    ]);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushPromises();
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    await act(async () => {
      await controls!.retryReliableMessage("thread", "rejected");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => JSON.parse(call[1].body))).toEqual([body, body]);
    expect(controls!.state.optimisticMessages.thread?.[0]).toMatchObject({ serverAccepted: true });
    view.unmount();
  });

  it("does not resend an accepted fallback after a reload without history", async () => {
    const { connectionCacheKey } = await import("./offline-store");
    const settings = { baseUrl: "https://codexnest.example", token: "token" };
    listOutboxMessages.mockResolvedValue([
      {
        id: "accepted",
        connectionKey: connectionCacheKey(settings),
        threadId: "thread",
        input: "Safe fallback",
        images: [],
        goal: false,
        createdAt: 1,
        attempts: 0,
        lastError: null,
        accepted: true,
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={settings}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );
    await waitFor(() =>
      expect(controls!.state.optimisticMessages.thread?.[0]).toMatchObject({
        id: "accepted",
        text: "Safe fallback",
        serverAccepted: true,
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    view.unmount();
  });

  it("does not commit when neither the outbox nor the server accepts the message", async () => {
    putOutboxMessage.mockResolvedValue(false);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const committed = vi.fn();
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    await expect(
      controls!.sendReliable(
        "thread",
        { input: "Оставить в поле", clientMessageId: "message" },
        committed,
      ),
    ).rejects.toThrow("Не удалось сохранить сообщение на устройстве");
    expect(committed).not.toHaveBeenCalled();
    expect(putOutboxMessage).toHaveBeenCalledOnce();
    view.unmount();
  });

  it.each(["draft", "queue"] as const)(
    "uploads a persisted %s voice recording after reload and deletes it only after acceptance",
    async (mode) => {
      const dismissUserInput = { turnId: "original-turn", itemId: "original-question" };
      listPendingVoiceRecordings.mockResolvedValue([
        {
          id: "stale-recording",
          connectionKey: "saved-connection",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_000,
          mode,
          ...(mode === "queue" ? { dismissUserInput } : {}),
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: null,
          draft: { input: "", images: [], goalMode: false, annotations: [] },
          localDraftUpdatedAt: 1,
          serverDraftUpdatedAt: 7,
          createdAt: 1,
          attempts: 1,
          lastError: "offline",
        },
      ]);
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("WebSocket", FakeWebSocket);

      const view = render(
        <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
          <span>ready</span>
        </ConnectionProvider>,
      );

      await waitFor(() =>
        expect(deletePendingVoiceRecording).toHaveBeenCalledWith("stale-recording"),
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      const url = fetchMock.mock.calls[0]![0] as URL;
      expect(url.searchParams.get("dismissUserInput")).toBe(
        mode === "queue" ? JSON.stringify(dismissUserInput) : null,
      );
      // A sent voice message consumes the draft behind it; a draft-mode recording only adds to it.
      if (mode === "queue")
        expect(discardConsumedLocalDraft).toHaveBeenCalledWith(expect.anything(), "thread", 7);
      else expect(discardConsumedLocalDraft).not.toHaveBeenCalled();
      view.unmount();
    },
  );

  it("leaves first-message voice recovery to its persisted new-session preparation", async () => {
    listPendingVoiceRecordings.mockResolvedValue([
      {
        id: "first-voice",
        connectionKey: "saved-connection",
        threadId: "thread",
        newSessionProjectId: "project",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 60_000,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
        localDraftUpdatedAt: 1,
        serverDraftUpdatedAt: null,
        createdAt: 1,
        attempts: 1,
        lastError: "offline",
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread"]));
    act(() => window.dispatchEvent(new Event("online")));
    await act(async () => Promise.resolve());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deletePendingVoiceRecording).not.toHaveBeenCalled();
    view.unmount();
  });

  it("restores question recordings before submitting answers without touching the composer", async () => {
    const { connectionCacheKey } = await import("./offline-store");
    const settings = { baseUrl: "https://codexnest.example", token: "token" };
    const draftKey = "a".repeat(64);
    const recording: PendingVoiceRecording = {
      id: "question-clip",
      connectionKey: connectionCacheKey(settings),
      threadId: "thread",
      audio: new Blob(["audio"], { type: "audio/webm" }),
      durationMs: 1000,
      mode: "draft",
      userInput: { draftKey, questionId: "first", order: 1 },
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      draft: { input: "", images: [], annotations: [], goalMode: false },
      localDraftUpdatedAt: 1,
      createdAt: 1,
      attempts: 0,
      lastError: null,
    };
    listPendingVoiceRecordings.mockResolvedValue([recording]);
    deletePendingVoiceRecording.mockImplementation(async () => {
      listPendingVoiceRecordings.mockResolvedValue([]);
    });
    const submission = {
      draftKey,
      draft: { answers: { first: ["Edited"] }, currentQuestionId: "first" },
      recordingIds: [recording.id],
    };
    listOutboxMessages.mockResolvedValue([
      {
        id: "question-reply",
        connectionKey: connectionCacheKey(settings),
        threadId: "thread",
        input: "",
        images: [],
        goal: false,
        createdAt: 2,
        attempts: 0,
        lastError: null,
        userInputSubmission: submission,
      },
    ]);
    let finishUpload!: () => void;
    const paths: string[] = [];
    const fetchMock = vi.fn((url: URL) => {
      paths.push(url.pathname);
      if (url.pathname.endsWith("/voice-transcriptions")) {
        expect(JSON.parse(url.searchParams.get("userInput")!)).toEqual(recording.userInput);
        return new Promise<Response>((resolve) => {
          finishUpload = () => resolve(new Response(null, { status: 204 }));
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ accepted: true }), { status: 202 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let context: ReturnType<typeof useConnection> | undefined;
    function Probe() {
      context = useConnection();
      return null;
    }
    const view = render(
      <ConnectionProvider settings={settings}>
        <Probe />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(finishUpload).toBeTypeOf("function"));
    expect(paths).toEqual(["/api/v1/threads/thread/voice-transcriptions"]);
    expect(context!.pendingVoiceRecordingThreadIds).toEqual([]);
    expect(context!.pendingQuestionRecordings).toHaveLength(1);
    await act(async () => {
      finishUpload();
    });
    await waitFor(() => expect(acknowledgeOutboxMessage).toHaveBeenCalled());
    expect(paths).toEqual([
      "/api/v1/threads/thread/voice-transcriptions",
      `/api/v1/threads/thread/user-input/${draftKey}/submit`,
    ]);
    expect(context!.state.optimisticMessages.thread ?? []).toEqual([]);
    view.unmount();
  });

  it.each([false, true])("recovers voice on conflict (prepared=%s)", async (prepared) => {
    listPendingVoiceRecordings.mockResolvedValue([
      {
        id: "conflicted-recording",
        connectionKey: "saved-connection",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "draft",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: 10,
        draft: { input: "Старый черновик", images: [], goalMode: false, annotations: [] },
        localDraftUpdatedAt: 1,
        ...(prepared ? { serverDraftUpdatedAt: 11 } : {}),
        createdAt: 1,
        attempts: 1,
        lastError: "offline",
      },
    ]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: "draft_conflict", message: "The draft changed before voice upload" },
        }),
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let pendingThreadIds: readonly string[] = [];
    let pendingErrors: Readonly<Record<string, string>> = {};
    let retryRecording: ReturnType<typeof useConnection>["retryPendingVoiceRecording"] | undefined;

    function Probe() {
      const connection = useConnection();
      pendingThreadIds = connection.pendingVoiceRecordingThreadIds;
      pendingErrors = connection.pendingVoiceRecordingErrors;
      retryRecording = connection.retryPendingVoiceRecording;
      return null;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise((resolve) => window.setTimeout(resolve, 1_500));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(putPendingVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "conflicted-recording",
        attempts: 2,
        lastError: "The draft changed before voice upload",
      }),
    );
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("conflicted-recording");
    expect(pendingThreadIds).toEqual(["thread"]);
    expect(pendingErrors).toEqual({
      thread: "The draft changed before voice upload",
    });

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            updatedAt: 21,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await act(async () => {
      await retryRecording!({
        threadId: "thread",
        mode: "draft",
        draft: { input: "Текущий черновик", images: [], goalMode: false, annotations: [] },
        draftUpdatedAt: 20,
      });
    });

    // Already failed with draft_conflict and received fresher context: rebase directly without a wasted retry.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=20&response=meta",
      ),
    );
    expect(
      putPendingVoiceRecording.mock.calls.some(
        ([recording]) =>
          recording.draft.input === "Текущий черновик" &&
          !Object.prototype.hasOwnProperty.call(recording, "serverDraftUpdatedAt"),
      ),
    ).toBe(true);
    await waitFor(() => expect(pendingThreadIds).toEqual([]));
    expect(pendingErrors).toEqual({});
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("conflicted-recording");
    view.unmount();
  });

  it("persists a new voice recording before upload, queues background auto-retry on 5xx, and wakes on online", async () => {
    let stored: PendingVoiceRecording[] = [];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    loadPendingVoiceRecording.mockImplementation(
      async (id: string) => stored.find((item) => item.id === id) ?? null,
    );
    putPendingVoiceRecording.mockImplementation(async (recording: PendingVoiceRecording) => {
      stored = [...stored.filter((item) => item.id !== recording.id), recording];
      return true;
    });
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("null", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: "transcription_unavailable", message: "offline" } }),
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await expect(
        controls!.queueVoiceRecording({
          id: "recording",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_000,
          mode: "draft",
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: null,
          draft: { input: "", images: [], goalMode: false, annotations: [] },
        }),
      ).rejects.toThrow("offline");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=none&response=meta",
      ),
    );
    expect(putPendingVoiceRecording).toHaveBeenCalled();
    expect(putPendingVoiceRecording.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]!,
    );
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("recording");
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "retrying" });
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});

    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(deletePendingVoiceRecording).toHaveBeenCalledWith("recording"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
    view.unmount();
  });

  it("auto-retries a failed voice upload on backoff, visibilitychange, and WebSocket reconnect", async () => {
    let stored: PendingVoiceRecording[] = [];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    loadPendingVoiceRecording.mockImplementation(
      async (id: string) => stored.find((item) => item.id === id) ?? null,
    );
    putPendingVoiceRecording.mockImplementation(async (recording: PendingVoiceRecording) => {
      stored = [...stored.filter((item) => item.id !== recording.id), recording];
      return true;
    });
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    let visibilityState: DocumentVisibilityState = "hidden";
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    const fetchMock = vi
      .fn()
      // 1st attempt: network failure (connection_failed)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      // 2nd attempt (visibilitychange): 503
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "unavailable", message: "busy" } }), {
          status: 503,
        }),
      )
      // 3rd attempt (WebSocket snapshot reconnect): succeeds
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    try {
      const view = render(
        <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
          <ConnectionProbe
            onConnection={(value) => {
              controls = value;
            }}
          />
        </ConnectionProvider>,
      );

      await act(async () => {
        await expect(
          controls!.queueVoiceRecording({
            id: "voice-bg",
            threadId: "thread",
            audio: new Blob(["audio"], { type: "audio/webm" }),
            durationMs: 1_500,
            mode: "send",
            selectionStart: 0,
            selectionEnd: 0,
            draftUpdatedAt: 42,
            serverDraftUpdatedAt: 42,
            draft: {
              input: "",
              images: [{ id: "img-1", name: "photo.jpg", url: "data:image/jpeg;base64,AAA=" }],
              goalMode: false,
              annotations: [],
            },
          }),
        ).rejects.toThrow();
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0]?.[0] as URL).pathname).toBe(
        "/api/v1/threads/thread/voice-transcriptions",
      );
      expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "offline" });
      expect(controls!.pendingVoiceRecordingErrors).toEqual({});

      // Returning to foreground wakes recovery immediately.
      visibilityState = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "retrying" }),
      );
      expect(controls!.pendingVoiceRecordingErrors).toEqual({});

      // WebSocket reconnect snapshot wakes recovery and delivers the recording.
      const socket = FakeWebSocket.instances.at(-1)!;
      act(() => {
        socket.open();
        socket.receive({ type: "snapshot", snapshot: snapshot(1) });
      });
      await waitFor(() => expect(deletePendingVoiceRecording).toHaveBeenCalledWith("voice-bg"));
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(discardConsumedLocalDraft).toHaveBeenCalledWith(expect.anything(), "thread", 42);
      expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
      expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
      view.unmount();
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    }
  });

  it("retries a failed voice upload automatically on exponential backoff timer", async () => {
    vi.useFakeTimers();
    let stored: PendingVoiceRecording[] = [];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    loadPendingVoiceRecording.mockImplementation(
      async (id: string) => stored.find((item) => item.id === id) ?? null,
    );
    putPendingVoiceRecording.mockImplementation(async (recording: PendingVoiceRecording) => {
      stored = [...stored.filter((item) => item.id !== recording.id), recording];
      return true;
    });
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "unavailable", message: "retry 1" } }), {
          status: 503,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "unavailable", message: "retry 2" } }), {
          status: 503,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await expect(
        controls!.queueVoiceRecording({
          id: "voice-backoff",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_000,
          mode: "send",
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: 10,
          serverDraftUpdatedAt: 10,
          draft: { input: "", images: [], goalMode: false, annotations: [] },
        }),
      ).rejects.toThrow("retry 1");
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "retrying" });

    // First backoff (~1s with jitter up to 1.2s) triggers second attempt -> 503.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_300);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "retrying" });

    // Second backoff (~2s with jitter up to 2.4s) triggers third attempt -> 204 success.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("voice-backoff");
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
    view.unmount();
  });

  it("keeps offline retry status stable without flickering while a background backoff attempt is in flight", async () => {
    vi.useFakeTimers();
    let stored: PendingVoiceRecording[] = [];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    loadPendingVoiceRecording.mockImplementation(
      async (id: string) => stored.find((item) => item.id === id) ?? null,
    );
    putPendingVoiceRecording.mockImplementation(async (recording: PendingVoiceRecording) => {
      stored = [...stored.filter((item) => item.id !== recording.id), recording];
      return true;
    });
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    let rejectSecondAttempt!: (error: Error) => void;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectSecondAttempt = reject;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const observedStatuses: Array<string | undefined> = [];
    let controls: ReturnType<typeof useConnection> | undefined;

    function StatusProbe() {
      const conn = useConnection();
      controls = conn;
      observedStatuses.push(conn.pendingVoiceRecordingRetrying?.thread);
      return null;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <StatusProbe />
      </ConnectionProvider>,
    );

    await act(async () => {
      await expect(
        controls!.queueVoiceRecording({
          id: "voice-offline-stable",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_000,
          mode: "send",
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: 10,
          serverDraftUpdatedAt: 10,
          draft: { input: "", images: [], goalMode: false, annotations: [] },
        }),
      ).rejects.toThrow();
    });

    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "offline" });
    observedStatuses.length = 0;

    // Advance into the in-flight second backoff attempt: status must remain "offline", never flicker to "retrying".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_300);
    });
    expect(rejectSecondAttempt).toBeTypeOf("function");
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "offline" });
    expect(observedStatuses.every((status) => status === "offline")).toBe(true);

    await act(async () => {
      rejectSecondAttempt(new TypeError("Failed to fetch"));
      await Promise.resolve();
    });
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "offline" });
    expect(observedStatuses.every((status) => status === "offline")).toBe(true);
    view.unmount();
  });

  it.each(["Draft changed on another device", "Черновик изменился на другом устройстве."])(
    "rebases directly on manual retry when persisted conflict message is %s",
    async (conflictMessage) => {
      const conflicted: PendingVoiceRecording = {
        id: "legacy-conflict",
        connectionKey: "saved-connection",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "draft",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: 10,
        draft: { input: "Старый", images: [], goalMode: false, annotations: [] },
        localDraftUpdatedAt: 1,
        createdAt: 1,
        attempts: 1,
        lastError: conflictMessage,
      };
      // Mount with empty list so initial mount does not auto-upload, then return the persisted conflict on manual retry.
      listPendingVoiceRecordings.mockResolvedValueOnce([]).mockResolvedValue([conflicted]);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ updatedAt: 21 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("WebSocket", FakeWebSocket);
      let controls: ReturnType<typeof useConnection> | undefined;

      const view = render(
        <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
          <ConnectionProbe
            onConnection={(value) => {
              controls = value;
            }}
          />
        </ConnectionProvider>,
      );

      await act(async () => {
        await controls!.retryPendingVoiceRecording({
          threadId: "thread",
          mode: "draft",
          draft: { input: "Новый", images: [], goalMode: false, annotations: [] },
          draftUpdatedAt: 20,
        });
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[0]).toEqual(
        new URL(
          "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=20&response=meta",
        ),
      );
      expect(deletePendingVoiceRecording).toHaveBeenCalledWith("legacy-conflict");
      view.unmount();
    },
  );

  it("syncs saved draft into client state when uploadVoiceRecording updates the server draft", async () => {
    const draft = {
      input: "Фото с комментарием",
      images: [{ id: "img-1", name: "photo.png", url: "data:image/png;base64,AAA=" }],
      goalMode: false,
      annotations: [],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ updatedAt: 77 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(1) });
      controls!.dispatch({
        type: "detail",
        detail: {
          version: { instanceId: "server-instance", sequence: 1 },
          summary,
          turns: [],
          queuedMessages: [],
          olderTurnsCursor: null,
          draft: null,
        },
      });
    });

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "voice-sync-draft",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft,
      });
    });

    expect(controls!.state.details.thread?.draft).toEqual({ ...draft, updatedAt: 77 });
    expect((fetchMock.mock.calls[1]?.[0] as URL).searchParams.get("draftUpdatedAt")).toBe("77");
    view.unmount();
  });

  it("auto-resolves a safe self draft_conflict on send when server draft matches content without showing an error", async () => {
    const draft = {
      input: "",
      images: [{ id: "img-1", name: "photo.jpg", url: "data:image/jpeg;base64,AAA=" }],
      goalMode: false,
      annotations: [],
    };
    const serverDraft = { ...draft, updatedAt: 55 };
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: serverDraft,
    };
    const fetchMock = vi
      .fn()
      // Initial PUT /draft?expectedUpdatedAt=10 -> 409 draft_conflict
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      // Auto-resolution reads fresh thread detail
      .mockResolvedValueOnce(Response.json(freshDetail))
      // Adopts serverDraftUpdatedAt=55 and posts voice directly without re-uploading 9 MB draft
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "self-conflict-same",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_200,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: 10,
        draft,
      });
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[0]?.[0] as URL).pathname).toBe("/api/v1/threads/thread/draft");
    expect((fetchMock.mock.calls[1]?.[0] as URL).pathname).toBe("/api/v1/threads/thread");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ cache: "no-store" });
    expect((fetchMock.mock.calls[2]?.[0] as URL).pathname).toBe(
      "/api/v1/threads/thread/voice-transcriptions",
    );
    expect((fetchMock.mock.calls[2]?.[0] as URL).searchParams.get("draftUpdatedAt")).toBe("55");
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("self-conflict-same");
    view.unmount();
  });

  it("auto-resolves draft_conflict on send when server draft is empty and uploads local attachments", async () => {
    const draft = {
      input: "",
      images: [{ id: "img-1", name: "photo.jpg", url: "data:image/jpeg;base64,AAA=" }],
      goalMode: false,
      annotations: [],
    };
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(freshDetail))
      .mockResolvedValueOnce(Response.json({ updatedAt: 88 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "self-conflict-empty",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_200,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: 10,
        draft,
      });
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=none&response=meta",
      ),
    );
    expect((fetchMock.mock.calls[3]?.[0] as URL).searchParams.get("draftUpdatedAt")).toBe("88");
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("self-conflict-empty");
    view.unmount();
  });

  it("keeps manual recovery when draft_conflict reveals a different non-empty draft from another device", async () => {
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: {
        input: "Черновик с другого устройства",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 99,
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(freshDetail));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await expect(
        controls!.queueVoiceRecording({
          id: "other-device-conflict",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_200,
          mode: "send",
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: 10,
          draft: { input: "Мой черновик", images: [], goalMode: false, annotations: [] },
        }),
      ).rejects.toThrow("The draft changed before voice upload");
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("other-device-conflict");
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
    expect(controls!.pendingVoiceRecordingErrors).toEqual({
      thread: "The draft changed before voice upload",
    });
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread"]);
    view.unmount();
  });

  it("auto-resolves draft_conflict on send when local draft is empty and server returns a non-null empty draft", async () => {
    const emptyServerDraft = {
      input: "",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 77,
    };
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: emptyServerDraft,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(freshDetail))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(1) });
      controls!.dispatch({
        type: "detail",
        detail: {
          version: { instanceId: "server-instance", sequence: 1 },
          summary,
          turns: [],
          queuedMessages: [],
          olderTurnsCursor: null,
          draft: null,
        },
      });
    });

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "self-conflict-empty-server-draft",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_200,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        serverDraftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
      });
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[0]?.[0] as URL).pathname).toBe(
      "/api/v1/threads/thread/voice-transcriptions",
    );
    expect((fetchMock.mock.calls[1]?.[0] as URL).pathname).toBe("/api/v1/threads/thread");
    expect((fetchMock.mock.calls[2]?.[0] as URL).pathname).toBe(
      "/api/v1/threads/thread/voice-transcriptions",
    );
    expect((fetchMock.mock.calls[2]?.[0] as URL).searchParams.get("draftUpdatedAt")).toBe("77");
    expect(controls!.state.details.thread?.draft).toEqual(emptyServerDraft);
    expect(confirmLocalDraft).toHaveBeenCalledWith(
      expect.anything(),
      "thread",
      emptyServerDraft,
      expect.any(Number),
    );
    expect(discardConsumedLocalDraft).toHaveBeenCalledWith(expect.anything(), "thread", 77);
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("self-conflict-empty-server-draft");
    view.unmount();
  });

  it("auto-resolves draft_conflict on send when local draft has content and server returns a non-null empty draft", async () => {
    const draft = {
      input: "",
      images: [{ id: "img-1", name: "photo.jpg", url: "data:image/jpeg;base64,AAA=" }],
      goalMode: false,
      annotations: [],
    };
    const emptyServerDraft = {
      input: "",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 77,
    };
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: emptyServerDraft,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(freshDetail))
      .mockResolvedValueOnce(Response.json({ updatedAt: 88 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "self-conflict-non-empty-local-empty-server",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_200,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: 10,
        draft,
      });
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=77&response=meta",
      ),
    );
    expect((fetchMock.mock.calls[3]?.[0] as URL).pathname).toBe(
      "/api/v1/threads/thread/voice-transcriptions",
    );
    expect((fetchMock.mock.calls[3]?.[0] as URL).searchParams.get("draftUpdatedAt")).toBe("88");
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith(
      "self-conflict-non-empty-local-empty-server",
    );
    view.unmount();
  });

  it("updates thread draft state before failing when draft_conflict reveals another device's non-empty draft", async () => {
    const serverDraft = {
      input: "Черновик с другого устройства",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 99,
    };
    const freshDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 2 },
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: serverDraft,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "draft_conflict", message: "The draft changed before voice upload" },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(freshDetail));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(1) });
      controls!.dispatch({
        type: "detail",
        detail: {
          version: { instanceId: "server-instance", sequence: 1 },
          summary,
          turns: [],
          queuedMessages: [],
          olderTurnsCursor: null,
          draft: {
            input: "Мой черновик",
            images: [],
            goalMode: false,
            annotations: [],
            updatedAt: 10,
          },
        },
      });
    });

    await act(async () => {
      await expect(
        controls!.queueVoiceRecording({
          id: "other-device-conflict-sync-state",
          threadId: "thread",
          audio: new Blob(["audio"], { type: "audio/webm" }),
          durationMs: 1_200,
          mode: "send",
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: 10,
          draft: { input: "Мой черновик", images: [], goalMode: false, annotations: [] },
        }),
      ).rejects.toThrow("The draft changed before voice upload");
    });

    expect(controls!.state.details.thread?.draft).toEqual(serverDraft);
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith(
      "other-device-conflict-sync-state",
    );
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
    expect(controls!.pendingVoiceRecordingErrors).toEqual({
      thread: "The draft changed before voice upload",
    });
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread"]);
    view.unmount();
  });

  it("does not call saveLocalDraft when queueVoiceRecording receives an empty draft", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("null", { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await act(async () => {
      await controls!.queueVoiceRecording({
        id: "empty-draft-voice",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
      });
    });

    expect(saveLocalDraft).not.toHaveBeenCalled();
    view.unmount();
  });

  it("discards pending composer recordings for a thread while keeping question recordings and other threads", async () => {
    const composerRecording: PendingVoiceRecording = {
      id: "composer-stuck",
      connectionKey: "saved-connection",
      threadId: "thread",
      audio: new Blob(["audio"], { type: "audio/webm" }),
      durationMs: 1_000,
      mode: "send",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      draft: { input: "", images: [], goalMode: false, annotations: [] },
      localDraftUpdatedAt: 1,
      serverDraftUpdatedAt: null,
      createdAt: 1,
      attempts: 1,
      lastError: "Voice upload ID was reused for a different recording",
    };
    const questionRecording: PendingVoiceRecording = {
      ...composerRecording,
      id: "question-pending",
      mode: "draft",
      userInput: { draftKey: "a".repeat(64), questionId: "q1", order: 1 },
      lastError: "offline",
    };
    const otherThreadRecording: PendingVoiceRecording = {
      ...composerRecording,
      id: "other-thread-recording",
      threadId: "other-thread",
      lastError: "offline",
    };
    let stored: PendingVoiceRecording[] = [
      composerRecording,
      questionRecording,
      otherThreadRecording,
    ];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "conflict",
            message: "Voice upload ID was reused for a different recording",
          },
        }),
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await waitFor(() =>
      expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread", "other-thread"]),
    );
    expect(controls!.pendingQuestionRecordings).toHaveLength(1);

    await act(async () => {
      await controls!.discardPendingVoiceRecording("thread");
    });

    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("composer-stuck");
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("question-pending");
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("other-thread-recording");
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["other-thread"]);
    expect(controls!.pendingVoiceRecordingIds).toEqual(["other-thread-recording"]);
    expect(controls!.isVoiceRecordingPersisted("composer-stuck")).toBe(false);
    expect(controls!.isVoiceRecordingPersisted("other-thread-recording")).toBe(true);
    expect(controls!.pendingVoiceRecordingErrors).not.toHaveProperty("thread");
    expect(controls!.pendingQuestionRecordings).toHaveLength(1);
    view.unmount();
  });

  it("skips recordings with an active upload lock when discarding pending voice recordings", async () => {
    const stuckRecording: PendingVoiceRecording = {
      id: "stuck-old",
      connectionKey: "saved-connection",
      threadId: "thread",
      audio: new Blob(["old"], { type: "audio/webm" }),
      durationMs: 1_000,
      mode: "send",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      draft: { input: "", images: [], goalMode: false, annotations: [] },
      localDraftUpdatedAt: 1,
      serverDraftUpdatedAt: null,
      createdAt: 1,
      attempts: 1,
      lastError: "Voice upload ID was reused for a different recording",
    };
    let stored: PendingVoiceRecording[] = [stuckRecording];
    listPendingVoiceRecordings.mockImplementation(async () => stored);
    putPendingVoiceRecording.mockImplementation(async (recording: PendingVoiceRecording) => {
      stored = [...stored.filter((item) => item.id !== recording.id), recording];
      return true;
    });
    deletePendingVoiceRecording.mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.id !== id);
    });
    let finishActiveUpload!: (response: Response) => void;
    const fetchMock = vi.fn((url: URL) => {
      if (url.searchParams.get("clientUploadId") === "stuck-old") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: "conflict",
                message: "Voice upload ID was reused for a different recording",
              },
            }),
            { status: 409 },
          ),
        );
      }
      if (url.pathname.endsWith("/draft")) {
        return Promise.resolve(new Response("null", { status: 200 }));
      }
      return new Promise<Response>((resolve) => {
        finishActiveUpload = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await waitFor(() => expect(controls!.pendingVoiceRecordingIds).toEqual(["stuck-old"]));

    let activeUpload!: Promise<void>;
    await act(async () => {
      activeUpload = controls!.queueVoiceRecording({
        id: "active-new",
        threadId: "thread",
        audio: new Blob(["new"], { type: "audio/webm" }),
        durationMs: 1_200,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
      });
    });
    await waitFor(() => expect(finishActiveUpload).toBeTypeOf("function"));
    expect(controls!.isVoiceRecordingPersisted("active-new")).toBe(true);

    await act(async () => {
      await controls!.discardPendingVoiceRecording("thread");
    });

    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("stuck-old");
    expect(deletePendingVoiceRecording).not.toHaveBeenCalledWith("active-new");
    expect(controls!.pendingVoiceRecordingIds).toEqual(["active-new"]);
    expect(controls!.isVoiceRecordingPersisted("active-new")).toBe(true);

    await act(async () => {
      finishActiveUpload(
        new Response(JSON.stringify({ error: { code: "unavailable", message: "offline" } }), {
          status: 503,
        }),
      );
      await expect(activeUpload).rejects.toThrow("offline");
    });
    // Because active-new was not marked discarded, its retryable failure is queued for background auto-retry.
    expect(controls!.pendingVoiceRecordingIds).toEqual(["active-new"]);
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({ thread: "retrying" });
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(putPendingVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({ id: "active-new", lastError: "offline" }),
    );
    view.unmount();
  });

  it("clears stale in-memory pending voice state when retry finds no recording in IndexedDB", async () => {
    const staleRecording: PendingVoiceRecording = {
      id: "deleted-in-other-tab",
      connectionKey: "saved-connection",
      threadId: "thread",
      audio: new Blob(["audio"], { type: "audio/webm" }),
      durationMs: 1_000,
      mode: "send",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      draft: { input: "", images: [], goalMode: false, annotations: [] },
      localDraftUpdatedAt: 1,
      serverDraftUpdatedAt: null,
      createdAt: 1,
      attempts: 1,
      lastError: "Voice upload ID was reused for a different recording",
    };
    listPendingVoiceRecordings.mockResolvedValueOnce([staleRecording]).mockResolvedValue([]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "conflict",
            message: "Voice upload ID was reused for a different recording",
          },
        }),
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await waitFor(() =>
      expect(controls!.pendingVoiceRecordingIds).toEqual(["deleted-in-other-tab"]),
    );
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread"]);

    await act(async () => {
      await controls!.retryPendingVoiceRecording({
        threadId: "thread",
        mode: "send",
        draft: { input: "", images: [], goalMode: false, annotations: [] },
        draftUpdatedAt: null,
      });
    });

    expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]);
    expect(controls!.pendingVoiceRecordingIds).toEqual([]);
    expect(controls!.pendingVoiceRecordingErrors).toEqual({});
    expect(controls!.isVoiceRecordingPersisted("deleted-in-other-tab")).toBe(false);
    view.unmount();
  });

  it.each([
    "Voice upload ID was reused for a different recording",
    "Voice upload id belongs to another thread",
    "Retry or reconcile the previous voice delivery before creating another",
    "Voice input is already being queued; manage its message in the queue",
    "Unexpected voice conflict",
  ])("does not auto-retry non-whitelisted 409 conflict: %s", async (message) => {
    listPendingVoiceRecordings.mockResolvedValue([
      {
        id: "reused-recording",
        connectionKey: "saved-connection",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
        localDraftUpdatedAt: 1,
        serverDraftUpdatedAt: null,
        createdAt: 1,
        attempts: 1,
        lastError: null,
      },
    ]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "conflict", message } }), {
        status: 409,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise((resolve) => window.setTimeout(resolve, 1_500));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(controls!.pendingVoiceRecordingThreadIds).toEqual(["thread"]);
    expect(controls!.pendingVoiceRecordingErrors).toEqual({ thread: message });
    expect(controls!.pendingVoiceRecordingRetrying).toEqual({});
    view.unmount();
  });

  it.each([
    "Voice transcription is already active in this session",
    "Voice transcription queue is full",
  ])("still auto-retries whitelisted temporary 409 conflict: %s", async (message) => {
    listPendingVoiceRecordings.mockResolvedValue([
      {
        id: "queued-conflict-recording",
        connectionKey: "saved-connection",
        threadId: "thread",
        audio: new Blob(["audio"], { type: "audio/webm" }),
        durationMs: 1_000,
        mode: "send",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        draft: { input: "", images: [], goalMode: false, annotations: [] },
        localDraftUpdatedAt: 1,
        serverDraftUpdatedAt: null,
        createdAt: 1,
        attempts: 1,
        lastError: null,
      },
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "conflict",
              message,
            },
          }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ConnectionProbe
          onConnection={(value) => {
            controls = value;
          }}
        />
      </ConnectionProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    await waitFor(() => expect(controls!.pendingVoiceRecordingThreadIds).toEqual([]));
    expect(deletePendingVoiceRecording).toHaveBeenCalledWith("queued-conflict-recording");
    view.unmount();
  });

  it("deduplicates concurrent reads of the same thread page", async () => {
    const detail: ThreadDetail = {
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(detail), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const requests: Array<Promise<ThreadDetail>> = [];

    function Probe() {
      const { refreshDetail } = useConnection();
      useEffect(() => {
        requests.push(refreshDetail("thread"), refreshDetail("thread"));
      }, [refreshDetail]);
      return null;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(Promise.all(requests)).resolves.toEqual([detail, detail]);
    view.unmount();
  });

  it("applies a versioned detail and rejects a late response after disconnect", async () => {
    const responses: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let refresh!: () => Promise<ThreadDetail>;

    function Probe() {
      const connection = useConnection();
      refresh = () => connection.refreshDetail("thread", { force: true });
      return <span>{connection.state.details.thread?.summary.title ?? "Ожидание"}</span>;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(3) });
    });

    let pending!: Promise<ThreadDetail>;
    act(() => {
      pending = refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const accepted: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 3 },
      summary: { ...summary, title: "Версия backend" },
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
    };
    await act(async () => {
      responses[0]?.(new Response(JSON.stringify(accepted), { status: 200 }));
      await pending;
    });
    expect(screen.getByText("Версия backend")).toBeInTheDocument();

    act(() => {
      pending = refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    act(() => socket.close());
    const late: ThreadDetail = {
      ...accepted,
      version: { instanceId: "server-instance", sequence: 4 },
      summary: { ...summary, title: "Поздний ответ" },
    };
    await act(async () => {
      responses[1]?.(new Response(JSON.stringify(late), { status: 200 }));
      await pending;
    });
    expect(screen.getByText("Версия backend")).toBeInTheDocument();
    expect(screen.queryByText("Поздний ответ")).toBeNull();
    view.unmount();
  });

  it("rejects an HTTP detail older than a target-thread stream event", async () => {
    let resolveResponse!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let refresh!: () => Promise<ThreadDetail>;

    function Probe() {
      const connection = useConnection();
      refresh = () => connection.refreshDetail("thread", { force: true });
      return <span>{connection.state.snapshot?.threads[0]?.title ?? "Ожидание"}</span>;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(3) });
    });

    let pending!: Promise<ThreadDetail>;
    act(() => {
      pending = refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    act(() => {
      socket.receive({
        type: "event",
        sequence: 4,
        version: { instanceId: "server-instance", sequence: 4 },
        event: {
          type: "thread.upserted",
          thread: { ...summary, title: "Событие новее", updatedAt: 4 },
        },
      });
    });
    expect(screen.getByText("Событие новее")).toBeInTheDocument();

    const rejection = expect(pending).rejects.toMatchObject({
      code: "projection_advanced",
      status: 425,
    });
    await act(async () => {
      resolveResponse(
        new Response(
          JSON.stringify({
            version: { instanceId: "server-instance", sequence: 3 },
            summary: { ...summary, title: "Устаревший HTTP" },
            turns: [],
            queuedMessages: [],
            olderTurnsCursor: null,
          } satisfies ThreadDetail),
          { status: 200 },
        ),
      );
      await rejection;
    });
    expect(screen.getByText("Событие новее")).toBeInTheDocument();
    expect(screen.queryByText("Устаревший HTTP")).toBeNull();
    view.unmount();
  });

  it("starts a new detail read after disconnect and ignores the old request", async () => {
    const responses: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let refresh!: () => Promise<ThreadDetail>;

    function Probe() {
      const connection = useConnection();
      refresh = () => connection.refreshDetail("thread", { force: true });
      return <span>{connection.state.details.thread?.summary.title ?? "Ожидание"}</span>;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(3) });
    });

    let oldRequest!: Promise<ThreadDetail>;
    let newRequest!: Promise<ThreadDetail>;
    act(() => {
      oldRequest = refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    act(() => {
      socket.close();
      newRequest = refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      responses[1]?.(
        new Response(
          JSON.stringify({
            version: { instanceId: "server-instance", sequence: 3 },
            summary: { ...summary, title: "Новый запрос" },
            turns: [],
            queuedMessages: [],
            olderTurnsCursor: null,
          } satisfies ThreadDetail),
          { status: 200 },
        ),
      );
      await newRequest;
    });
    expect(screen.getByText("Новый запрос")).toBeInTheDocument();

    await act(async () => {
      responses[0]?.(
        new Response(
          JSON.stringify({
            version: { instanceId: "server-instance", sequence: 4 },
            summary: { ...summary, title: "Старый запрос" },
            turns: [],
            queuedMessages: [],
            olderTurnsCursor: null,
          } satisfies ThreadDetail),
          { status: 200 },
        ),
      );
      await oldRequest;
    });
    expect(screen.getByText("Новый запрос")).toBeInTheDocument();
    expect(screen.queryByText("Старый запрос")).toBeNull();
    view.unmount();
  });

  it("deduplicates concurrent technical item reads", async () => {
    let resolveResponse!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const requests: Array<Promise<void>> = [];

    function Probe() {
      const { loadTurnItems } = useConnection();
      useEffect(() => {
        requests.push(loadTurnItems("thread", "turn"), loadTurnItems("thread", "turn"));
      }, [loadTurnItems]);
      return null;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await act(async () => {
      resolveResponse(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      await Promise.all(requests);
    });
    view.unmount();
  });

  it("rebases a changed history cursor once and applies the new page atomically", async () => {
    const refreshedSummary = { ...summary, title: "После rebase", updatedAt: 4 };
    const rebasedDetail: ThreadDetail = {
      version: { instanceId: "server-instance", sequence: 4 },
      summary: refreshedSummary,
      turns: [detailTurn("rebased")],
      queuedMessages: [],
      olderTurnsCursor: "new-cursor",
    };
    const fetchMock = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith("/history") && url.searchParams.get("cursor") === "stale-cursor") {
        return new Response(
          JSON.stringify({ error: { code: "history_changed", message: "changed" } }),
          { status: 409 },
        );
      }
      if (url.pathname.endsWith("/refresh")) {
        return new Response(
          JSON.stringify({
            snapshot: snapshot(4, [refreshedSummary]),
            detail: rebasedDetail,
          }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/history") && url.searchParams.get("cursor") === "new-cursor") {
        return new Response(
          JSON.stringify({
            instanceId: "server-instance",
            anchorTurnId: "rebased",
            turns: [detailTurn("older")],
            olderTurnsCursor: null,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;

    function Probe() {
      const connection = useConnection();
      controls = connection;
      return (
        <span>{`${connection.state.snapshot?.sequence ?? "none"}:${
          connection.state.details.thread?.turns.map((turn) => turn.id).join(",") ?? "none"
        }`}</span>
      );
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(3) });
      controls!.dispatch({
        type: "detail",
        detail: {
          version: { instanceId: "server-instance", sequence: 3 },
          summary,
          turns: [detailTurn("latest")],
          queuedMessages: [],
          olderTurnsCursor: "stale-cursor",
        },
      });
    });
    expect(await screen.findByText("3:latest")).toBeInTheDocument();

    await act(async () => {
      await controls!.loadOlderDetail("thread", "stale-cursor");
    });

    expect(screen.getByText("4:older,rebased")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      fetchMock.mock.calls.filter(([url]) => (url as URL).pathname.endsWith("/refresh")),
    ).toHaveLength(1);
    view.unmount();
  });

  it("reconnects a native app on resume without starting a global sync", async () => {
    capacitor.native = true;
    let appStateListener: ((state: { isActive: boolean }) => void) | undefined;
    addAppListener.mockImplementation((_event, listener) => {
      appStateListener = listener;
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) });
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <SnapshotProbe />
        <ForegroundProbe />
        <AppActiveProbe />
      </ConnectionProvider>,
    );
    await waitFor(() =>
      expect(addAppListener).toHaveBeenCalledWith("appStateChange", expect.any(Function)),
    );

    act(() => appStateListener?.({ isActive: false }));
    expect(setNativeNotificationAppActive).toHaveBeenLastCalledWith(false);
    expect(screen.getByText("foreground:0")).toBeInTheDocument();
    expect(screen.getByText("active:false")).toBeInTheDocument();
    act(() => appStateListener?.({ isActive: true }));
    expect(setNativeNotificationAppActive).toHaveBeenLastCalledWith(true);
    expect(await screen.findByText("foreground:1")).toBeInTheDocument();
    expect(screen.getByText("active:true")).toBeInTheDocument();

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const resumed = FakeWebSocket.instances[1]!;
    act(() => {
      resumed.open();
      resumed.receive({ type: "snapshot", snapshot: snapshot(2, []) });
    });
    expect(await screen.findByText("snapshot:2")).toBeInTheDocument();
    view.unmount();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("tracks whether the web app is actually visible", () => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", FakeWebSocket);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <AppActiveProbe />
      </ConnectionProvider>,
    );
    expect(screen.getByText("active:true")).toBeInTheDocument();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(screen.getByText("active:false")).toBeInTheDocument();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(screen.getByText("active:true")).toBeInTheDocument();
    view.unmount();
  });

  it("requests detail recovery only after a subsequent stream snapshot", () => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", FakeWebSocket);

    function Probe() {
      const { streamRecoveryEpoch } = useConnection();
      return <span>{`recovery:${streamRecoveryEpoch}`}</span>;
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <Probe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    expect(screen.getByText("recovery:0")).toBeInTheDocument();

    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(1) });
    });
    expect(screen.getByText("recovery:0")).toBeInTheDocument();

    act(() => {
      socket.receive({ type: "snapshot", snapshot: snapshot(2) });
    });
    expect(screen.getByText("recovery:1")).toBeInTheDocument();
    view.unmount();
  });

  it("forwards only accepted native stream frames to the notification bridge", () => {
    capacitor.native = true;
    addAppListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <SnapshotProbe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    const initial = snapshot(1);

    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: initial });
      socket.receive({
        type: "event",
        sequence: 2,
        version: { instanceId: "server-instance", sequence: 2 },
        event: { type: "thread.upserted", thread: summary },
      });
      socket.receive({
        type: "event",
        sequence: 2,
        version: { instanceId: "server-instance", sequence: 2 },
        event: { type: "attention.removed", attentionId: "late-duplicate" },
      });
    });

    expect(observeNativeNotificationSnapshot).toHaveBeenCalledOnce();
    expect(observeNativeNotificationSnapshot).toHaveBeenCalledWith(initial);
    expect(observeNativeNotificationEvent).toHaveBeenCalledOnce();
    expect(observeNativeNotificationEvent).toHaveBeenCalledWith(2, {
      type: "thread.upserted",
      thread: summary,
    });
    view.unmount();
  });

  it.each([false, true])(
    "reconnects when the initial snapshot never arrives (socket open: %s)",
    (opened) => {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", vi.fn());
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const view = render(
        <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
          <SnapshotProbe />
        </ConnectionProvider>,
      );
      const first = FakeWebSocket.instances[0]!;
      if (opened) act(() => first.open());
      act(() => vi.advanceTimersByTime(15_000));
      expect(first.readyState).toBe(FakeWebSocket.CLOSED);
      act(() => vi.advanceTimersByTime(1_300));
      const second = FakeWebSocket.instances[1]!;
      act(() => {
        second.open();
        second.receive({ type: "snapshot", snapshot: snapshot(2) });
        first.receive({ type: "snapshot", snapshot: snapshot(1) });
      });
      expect(screen.getByText("snapshot:2")).toBeInTheDocument();
      // The initial watchdog must be cleared after a successful snapshot.
      act(() => vi.advanceTimersByTime(15_000));
      expect(second.readyState).toBe(FakeWebSocket.OPEN);
      expect(second.sent.at(-1)).toBe(JSON.stringify({ type: "ping" }));
      view.unmount();
    },
  );

  it("closes an unresponsive socket after a heartbeat and isolates its late events", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <SnapshotProbe />
      </ConnectionProvider>,
    );
    const first = FakeWebSocket.instances[0]!;

    act(() => {
      first.open();
      first.receive({ type: "snapshot", snapshot: snapshot(1) });
    });
    expect(first.sent).toContain(JSON.stringify({ type: "authenticate", token: "token" }));

    act(() => vi.advanceTimersByTime(15_000));
    expect(first.sent.at(-1)).toBe(JSON.stringify({ type: "ping" }));
    act(() => vi.advanceTimersByTime(10_000));
    expect(first.readyState).toBe(FakeWebSocket.CLOSED);

    act(() => vi.advanceTimersByTime(1_300));
    const second = FakeWebSocket.instances[1]!;
    act(() => {
      second.open();
      second.receive({ type: "snapshot", snapshot: snapshot(2) });
      first.receive({ invalid: true });
    });
    expect(second.readyState).toBe(FakeWebSocket.OPEN);
    expect(screen.getByText("snapshot:2")).toBeInTheDocument();
    view.unmount();
  });

  it("ignores late events from the socket replaced on resume", async () => {
    capacitor.native = true;
    let appStateListener: ((state: { isActive: boolean }) => void) | undefined;
    addAppListener.mockImplementation((_event, listener) => {
      appStateListener = listener;
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) });
    });
    const synced = { ...summary, title: "Синхронизировано" };
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <ThreadTitleProbe />
      </ConnectionProvider>,
    );
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive({ type: "snapshot", snapshot: snapshot(1) });
    });
    await waitFor(() =>
      expect(addAppListener).toHaveBeenCalledWith("appStateChange", expect.any(Function)),
    );

    act(() => appStateListener?.({ isActive: true }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const resumedSocket = FakeWebSocket.instances[1]!;
    act(() => {
      resumedSocket.open();
      resumedSocket.receive({ type: "snapshot", snapshot: snapshot(3, [synced]) });
    });
    expect(await screen.findByText("Синхронизировано")).toBeInTheDocument();
    act(() => {
      socket.receive({
        type: "event",
        sequence: 2,
        version: { instanceId: "server-instance", sequence: 2 },
        event: { type: "thread.upserted", thread: { ...summary, title: "Устарело" } },
      });
    });

    expect(screen.getByText("Синхронизировано")).toBeInTheDocument();
    expect(screen.queryByText("Устарело")).toBeNull();
    view.unmount();
  });

  it("persists choices immediately, debounces typing, and flushes pending text on pagehide", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        answers: Record<string, string[]>;
        currentQuestionId: string | null;
      };
      return new Response(
        JSON.stringify({ ...body, revision: fetchMock.mock.calls.length, updatedAt: Date.now() }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <DraftProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["Да"] }, currentQuestionId: "first" },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", keepalive: true });

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["Да"], second: ["т"] }, currentQuestionId: "second" },
        "debounced",
      ),
    );
    act(() => vi.advanceTimersByTime(499));
    expect(fetchMock).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(1));
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { second: ["готово"] }, currentQuestionId: "second" },
        "debounced",
      ),
    );
    act(() => window.dispatchEvent(new Event("pagehide")));
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      answers: { second: ["готово"] },
      currentQuestionId: "second",
    });
    view.unmount();
  });

  it("preserves multiple values per question when saving and diffing user-input drafts", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async (_url: URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        answers: Record<string, string[]>;
        currentQuestionId: string | null;
      };
      return new Response(JSON.stringify({ ...body, revision: 1, updatedAt: 1 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <DraftProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { q1: ["Shared policy"] }, currentQuestionId: "q1" },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledOnce();

    // Appending a second value ("Other" text or a second checkbox) must not be ignored or truncated.
    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { q1: ["Shared policy", "  Qualifier  ", "   "] }, currentQuestionId: "q1" },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      answers: { q1: ["Shared policy", "  Qualifier  "] },
      currentQuestionId: "q1",
    });
    view.unmount();
  });

  it("normalizes, preserves, and diffs otherAnswers in user-input drafts without trimming", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async (_url: URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        answers: Record<string, string[]>;
        otherAnswers?: Record<string, string>;
        currentQuestionId: string | null;
      };
      return new Response(
        JSON.stringify({ ...body, revision: fetchMock.mock.calls.length, updatedAt: 1 }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <DraftProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        {
          answers: { q1: ["Нет"] },
          otherAnswers: { q1: "  Да  ", q2: "   " },
          currentQuestionId: "q1",
        },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      answers: { q1: ["Нет"] },
      otherAnswers: { q1: "  Да  " },
      currentQuestionId: "q1",
    });

    // Identical normalized draft must not trigger another PUT.
    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        {
          answers: { q1: ["Нет"] },
          otherAnswers: { q1: "  Да  " },
          currentQuestionId: "q1",
        },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledOnce();

    // Clearing otherAnswers (or leaving only whitespace) must trigger a PUT and omit otherAnswers.
    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        {
          answers: { q1: ["Нет"] },
          otherAnswers: { q1: "   " },
          currentQuestionId: "q1",
        },
        "immediate",
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(secondBody).toEqual({
      answers: { q1: ["Нет"] },
      currentQuestionId: "q1",
    });
    expect("otherAnswers" in secondBody).toBe(false);
    view.unmount();
  });

  it("coalesces sequential saves and sends only the newest pending snapshot", async () => {
    const responses: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <DraftProbe onConnection={(value) => (controls = value)} />
      </ConnectionProvider>,
    );

    act(() => {
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["A"] }, currentQuestionId: "first" },
        "immediate",
      );
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["C"] }, currentQuestionId: "third" },
        "immediate",
      );
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["D"] }, currentQuestionId: "fourth" },
        "immediate",
      );
    });
    expect(fetchMock).toHaveBeenCalledOnce();

    act(() =>
      responses[0]?.(
        new Response(
          JSON.stringify({
            answers: { first: ["A"] },
            currentQuestionId: "first",
            revision: 1,
            updatedAt: 1,
          }),
        ),
      ),
    );
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      answers: { first: ["D"] },
      currentQuestionId: "fourth",
    });
    act(() =>
      responses[1]?.(
        new Response(
          JSON.stringify({
            answers: { first: ["D"] },
            currentQuestionId: "fourth",
            revision: 2,
            updatedAt: 2,
          }),
        ),
      ),
    );
    await flushPromises();
    view.unmount();
  });

  it("keeps an optimistic draft across route unmount and retries a failure on the next edit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "offline", message: "offline" } }), {
          status: 503,
        }),
      )
      .mockImplementation(async (_url: URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ...body, revision: 1, updatedAt: 1 }));
      });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let controls: ReturnType<typeof useConnection> | undefined;
    const settings = { baseUrl: "https://codexnest.example", token: "token" };
    const content = (show: boolean) => (
      <ConnectionProvider settings={settings}>
        {show && <DraftProbe onConnection={(value) => (controls = value)} flushOnUnmount />}
      </ConnectionProvider>
    );
    const view = render(content(true));

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["Локально"] }, currentQuestionId: "first" },
        "immediate",
      ),
    );
    await flushPromises();
    expect(screen.getByRole("status")).toHaveTextContent("offline");
    expect(screen.getByText("Локально")).toBeInTheDocument();

    act(() =>
      controls!.updateUserInputDraft(
        "questions",
        { answers: { first: ["Исправлено"] }, currentQuestionId: "first" },
        "debounced",
      ),
    );
    view.rerender(content(false));
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    view.rerender(content(true));
    expect(screen.getByText("Исправлено")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("ok");
    view.unmount();
  });

  it("preserves steering and voice attention dismissals across child remounts and clears them on instance reset or settings change", async () => {
    const attention = [
      {
        id: "q-1",
        threadId: "thread",
        turnId: "turn",
        itemId: "question",
        createdAt: 1,
        kind: "userInput" as const,
        questions: [],
        autoResolutionMs: null,
      },
    ];
    let currentSnapshot: AppSnapshot = { ...snapshot(1), attention };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(currentSnapshot))),
    );
    vi.stubGlobal("WebSocket", FakeWebSocket);

    let latest: ReturnType<typeof useConnection> | undefined;
    function DismissalProbe({
      onConnection,
    }: {
      onConnection(value: ReturnType<typeof useConnection>): void;
    }) {
      const conn = useConnection();
      onConnection(conn);
      return (
        <div>
          <span data-testid="steering-count">{conn.steeringAttentionDismissals?.length ?? 0}</span>
          <span data-testid="voice-count">
            {Object.keys(conn.voiceAttentionDismissals ?? {}).length}
          </span>
        </div>
      );
    }

    const settingsA = { baseUrl: "https://codexnest.example", token: "token-a" };
    const settingsB = { baseUrl: "https://codexnest.example", token: "token-b" };
    const renderTree = (settings: typeof settingsA, showChild: boolean) => (
      <ConnectionProvider settings={settings}>
        {showChild && <DismissalProbe onConnection={(value) => (latest = value)} />}
      </ConnectionProvider>
    );

    const view = render(renderTree(settingsA, true));
    act(() => {
      const socket = FakeWebSocket.instances.at(-1)!;
      socket.open();
      socket.receive({ type: "snapshot", snapshot: currentSnapshot });
    });
    await waitFor(() => expect(latest?.state.snapshot?.attention).toHaveLength(1));

    act(() => {
      latest!.setSteeringAttentionDismissals!([
        {
          threadId: "thread",
          messageId: "m-1",
          attentionIds: ["q-1"],
          status: "inFlight",
          tracksOptimistic: true,
        },
      ]);
      latest!.setVoiceAttentionDismissals!({
        thread: {
          uploadId: "v-1",
          jobId: null,
          previousVoiceRemovalJobId: null,
          attentionIds: ["q-1"],
          uploading: true,
          awaitingJob: false,
        },
      });
    });
    expect(screen.getByTestId("steering-count")).toHaveTextContent("1");
    expect(screen.getByTestId("voice-count")).toHaveTextContent("1");

    // Unmount and remount child consumer (simulates ThreadPage route key change).
    view.rerender(renderTree(settingsA, false));
    view.rerender(renderTree(settingsA, true));
    expect(screen.getByTestId("steering-count")).toHaveTextContent("1");
    expect(screen.getByTestId("voice-count")).toHaveTextContent("1");

    // Switching connection settings resets dismissals.
    currentSnapshot = { ...snapshot(2), instanceId: "server-instance-2", attention };
    view.rerender(renderTree(settingsB, true));
    act(() => {
      const socket = FakeWebSocket.instances.at(-1)!;
      socket.open();
      socket.receive({ type: "snapshot", snapshot: currentSnapshot });
    });
    await waitFor(() => {
      expect(screen.getByTestId("steering-count")).toHaveTextContent("0");
      expect(screen.getByTestId("voice-count")).toHaveTextContent("0");
    });
    view.unmount();
  });

  it("clears stale pendingVoiceRecordingErrors synchronously on retry so voiceAttentionDismissals survive listPendingVoiceRecordings", async () => {
    const attention = [
      {
        id: "q-retry",
        threadId: "thread",
        turnId: "turn",
        itemId: "question",
        createdAt: 1,
        kind: "userInput" as const,
        questions: [],
        autoResolutionMs: null,
      },
    ];
    const failedRecording: PendingVoiceRecording = {
      id: "rec-retry",
      connectionKey: "https://codexnest.example|token",
      threadId: "thread",
      audio: new Blob(["audio"], { type: "audio/webm" }),
      durationMs: 1200,
      mode: "steer",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      localDraftUpdatedAt: 1,
      draft: { input: "", images: [], goalMode: false, annotations: [] },
      createdAt: 1,
      attempts: 1,
      lastError: "Upload failed",
    };
    const pendingList = deferred<PendingVoiceRecording[]>();
    let interceptRetryList = false;
    listPendingVoiceRecordings.mockImplementation(() =>
      interceptRetryList ? pendingList.promise : Promise.resolve([failedRecording]),
    );
    const voiceJob = {
      id: "rec-retry",
      threadId: "thread",
      mode: "steer" as const,
      status: "transcribing" as const,
      createdAt: 2,
      startedAt: 2,
      audioDurationMs: 1200,
      estimatedTotalSeconds: null,
      error: null,
    };
    let rejectInitialRecovery = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (rejectInitialRecovery) {
          return new Response(JSON.stringify({ error: { message: "Upload failed" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.endsWith("/draft")) {
          return new Response(JSON.stringify({ updatedAt: 10 }), {
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.endsWith("/voice-transcriptions")) {
          return new Response(JSON.stringify({ job: voiceJob }), {
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ...snapshot(1), attention }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    vi.stubGlobal("WebSocket", FakeWebSocket);

    let latest: ReturnType<typeof useConnection> | undefined;
    function RetryProbe({
      onConnection,
    }: {
      onConnection(value: ReturnType<typeof useConnection>): void;
    }) {
      const conn = useConnection();
      onConnection(conn);
      return (
        <div>
          <span data-testid="voice-dismissals">
            {Object.keys(conn.voiceAttentionDismissals ?? {}).length}
          </span>
          <span data-testid="voice-error">{conn.pendingVoiceRecordingErrors.thread ?? ""}</span>
        </div>
      );
    }

    const view = render(
      <ConnectionProvider settings={{ baseUrl: "https://codexnest.example", token: "token" }}>
        <RetryProbe onConnection={(value) => (latest = value)} />
      </ConnectionProvider>,
    );
    act(() => {
      const socket = FakeWebSocket.instances.at(-1)!;
      socket.open();
      socket.receive({ type: "snapshot", snapshot: { ...snapshot(1), attention } });
    });
    await waitFor(() =>
      expect(screen.getByTestId("voice-error")).toHaveTextContent("Upload failed"),
    );

    rejectInitialRecovery = false;
    interceptRetryList = true;
    let retryPromise!: Promise<void>;
    act(() => {
      latest!.setVoiceAttentionDismissals!({
        thread: {
          uploadId: "retry:1",
          jobId: null,
          previousVoiceRemovalJobId: null,
          previousPendingError: latest!.pendingVoiceRecordingErrors.thread ?? null,
          attentionIds: ["q-retry"],
          uploading: true,
          awaitingJob: false,
        },
      });
      retryPromise = latest!.retryPendingVoiceRecording({
        threadId: "thread",
        mode: "steer",
        draft: { input: "", images: [], goalMode: false, annotations: [] },
        draftUpdatedAt: null,
      });
    });

    // While listPendingVoiceRecordings is still pending, stale error is cleared and dismissal stays alive.
    expect(screen.getByTestId("voice-error")).toHaveTextContent("");
    expect(screen.getByTestId("voice-dismissals")).toHaveTextContent("1");

    await act(async () => {
      pendingList.resolve([failedRecording]);
      await retryPromise;
      latest!.setVoiceAttentionDismissals!((current) => {
        const existing = current.thread;
        if (!existing) return current;
        return {
          ...current,
          thread: { ...existing, uploading: false, awaitingJob: true, previousPendingError: null },
        };
      });
    });

    // After acceptance into voiceJob (transcribing), dismissal remains bound and active.
    await waitFor(() =>
      expect(latest!.voiceAttentionDismissals?.thread).toMatchObject({
        jobId: "rec-retry",
        uploading: false,
        awaitingJob: false,
      }),
    );
    expect(screen.getByTestId("voice-dismissals")).toHaveTextContent("1");
    view.unmount();
  });
});

function snapshot(sequence: number, threads: ThreadSummary[] = [summary]): AppSnapshot {
  return {
    instanceId: "server-instance",
    sequence,
    uiLanguage: "ru",
    connection: { state: "ready", message: null, syncedAt: "2026-08-03T00:00:00.000Z" },
    projects: [],
    threads,
    forkOperations: [],
    attention: [],
    models: [],
  };
}

function detailTurn(id: string): ThreadDetail["turns"][number] {
  return {
    id,
    status: "completed",
    startedAt: 1,
    completedAt: 2,
    durationMs: 1,
    progress: {
      startedAt: 1,
      explanation: null,
      steps: [],
      filesChanged: 0,
      additions: 0,
      deletions: 0,
    },
    items: [],
    itemsLoaded: false,
  };
}

function SnapshotProbe() {
  const { state } = useConnection();
  return <span>snapshot:{state.snapshot?.sequence ?? "none"}</span>;
}

function ForegroundProbe() {
  const { foregroundEpoch } = useConnection();
  return <span>foreground:{foregroundEpoch}</span>;
}

function AppActiveProbe() {
  const { appActive } = useConnection();
  return <span>active:{String(appActive)}</span>;
}

function ConnectionProbe({
  onConnection,
}: {
  onConnection(value: ReturnType<typeof useConnection>): void;
}) {
  onConnection(useConnection());
  return null;
}

function ThreadTitleProbe() {
  const { state } = useConnection();
  return <span>{state.snapshot?.threads[0]?.title ?? "none"}</span>;
}

function DraftProbe({
  onConnection,
  flushOnUnmount = false,
}: {
  onConnection(value: ReturnType<typeof useConnection>): void;
  flushOnUnmount?: boolean;
}) {
  const connection = useConnection();
  const flush = connection.flushUserInputDraft;
  onConnection(connection);
  useEffect(
    () => () => {
      if (flushOnUnmount) flush("questions");
    },
    [flush, flushOnUnmount],
  );
  const draft = connection.state.userInputDrafts.questions;
  return (
    <>
      <span>{draft?.answers.first?.[0] ?? "empty"}</span>
      <span role="status">{draft?.error ?? "ok"}</span>
    </>
  );
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}
