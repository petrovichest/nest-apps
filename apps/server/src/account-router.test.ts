import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { CodexAccountRouter } from "./account-router";
import type { AccountRuntimePool } from "./account-runtime";
import type { CodexBridge } from "./codex/bridge";
import type { ServerRequest } from "./codex/generated/index";
import type { JsonlTransport } from "./codex/transport";
import { AttentionManager } from "./attention";
import { RpcError } from "./codex/transport";

const legacyRecoveryCases = [
  "loaded",
  "unloaded",
  "archived",
  "unloaded-after-list",
  "active-unloaded-after-list",
  "read-failed",
];
it.each(legacyRecoveryCases)(
  "returns an idle owner to Native without changing its saved state (%s)",
  async (stateKind) => {
    const archived = stateKind === "archived";
    const unloaded = stateKind === "unloaded";
    const active = stateKind === "active-unloaded-after-list";
    const readFailed = stateKind === "read-failed";
    const unloadedAfterList = stateKind.endsWith("unloaded-after-list");
    const state = { threadOwners: { chat: "worker" }, legacyAccountId: "account" };
    const original = Object.assign(new EventEmitter(), {
      setRequestRouter: vi.fn(),
      setNativeNotificationFilter: vi.fn(),
      requestNative: vi.fn(async (method: string) => ({ method })),
      threadActive: () => false,
    });
    const worker = {
      threadActive: () => active,
      request: vi.fn(async (method: string) => {
        if (method === "thread/read") {
          if (unloadedAfterList) throw new RpcError(-32600, "thread not loaded: chat");
          if (readFailed) throw new RpcError(-32000, "Native connection failed");
        }
        return method === "thread/loaded/list"
          ? { data: archived || unloaded ? [] : ["chat"], nextCursor: null }
          : method === "thread/read"
            ? {
                thread: {
                  status: { type: unloaded ? "notLoaded" : "idle" },
                  path: archived
                    ? "/fixture/archived_sessions/chat.jsonl"
                    : "/fixture/sessions/chat.jsonl",
                },
              }
            : {};
      }),
    };
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => worker,
      close: async () => undefined,
    });
    const router = new CodexAccountRouter(
      original as unknown as CodexBridge,
      pool as unknown as AccountRuntimePool,
      {
        state,
        selected: () => null,
        save: async () => undefined,
        observe: () => undefined,
        userWork: () => undefined,
        account: () => null,
        beforeStart: () => undefined,
      },
    );
    try {
      if (active || readFailed) {
        await expect(router.restoreNativeOwnership()).rejects.toThrow(
          active ? "thread not loaded" : "Native connection failed",
        );
        expect(state.threadOwners.chat).toBe("worker");
        expect(original.requestNative).not.toHaveBeenCalled();
        return;
      }
      await router.restoreNativeOwnership();
      expect(state.threadOwners.chat).toBe("native");
      expect(worker.request.mock.calls.map(([method]) => method)).toEqual(
        archived || unloaded
          ? ["thread/loaded/list"]
          : unloadedAfterList
            ? ["thread/loaded/list", "thread/read"]
            : ["thread/loaded/list", "thread/read", "thread/archive"],
      );
      expect(original.requestNative.mock.calls.map((call) => call[0])).toEqual(
        archived || unloaded || unloadedAfterList ? [] : ["thread/unarchive", "thread/resume"],
      );
    } finally {
      await router.close();
    }
  },
);

it.each(
  ["none", "resume", "save"].flatMap((failure) =>
    [false, true].map((unloaded) => ({ failure, unloaded })),
  ),
)(
  "preserves live history during a handover ($failure failure, unloaded=$unloaded)",
  async ({ failure, unloaded }) => {
    const state = { threadOwners: { chat: "native" }, legacyAccountId: "account" };
    let writer: string | null = unloaded ? null : "native";
    let archived = false;
    let failedSave = false;
    let filter: (notice: any) => boolean;
    const bridge = Object.assign(new EventEmitter(), {
      setRequestRouter: vi.fn(),
      setNativeNotificationFilter: (next: any) => {
        filter = next;
      },
      threadActive: () => false,
      acceptNotification: vi.fn(),
      requestNative: vi.fn(async (method: string) => {
        if (method === "thread/read")
          return {
            thread: {
              status: { type: unloaded ? "notLoaded" : "idle" },
              path: archived
                ? "/fixture/archived_sessions/chat.jsonl"
                : "/fixture/sessions/chat.jsonl",
            },
          };
        if (method === "thread/archive") {
          writer = null;
          archived = true;
          for (const method of ["thread/archived", "thread/closed"]) {
            const notice = { method, params: { threadId: "chat" } };
            if (filter(notice)) bridge.acceptNotification(notice);
          }
        }
        if (method === "thread/unarchive") archived = false;
        if (method === "thread/resume") {
          expect(writer).toBeNull();
          writer = "native";
        }
        return {};
      }),
    });
    const target = {
      request: vi.fn(async (method: string) => {
        if (method === "thread/archive") {
          writer = null;
          archived = true;
        }
        if (method === "thread/unarchive") {
          archived = false;
          pool.emit(
            "notification",
            { id: "next" },
            {
              method: "thread/unarchived",
              params: { threadId: "chat" },
            },
          );
        }
        if (method === "thread/resume") {
          expect(writer).toBeNull();
          if (failure === "resume") throw new Error("target resume failed");
          writer = "next";
        }
        return {};
      }),
    };
    const pool = Object.assign(new EventEmitter(), {
      ensure: async () => ({ descriptor: { id: "next" }, bridge: target }),
      close: async () => undefined,
    });
    const router = new CodexAccountRouter(
      bridge as unknown as CodexBridge,
      pool as unknown as AccountRuntimePool,
      {
        state,
        selected: () => null,
        save: async () => {
          if (failure === "save" && !failedSave && state.threadOwners.chat === "next") {
            failedSave = true;
            throw new Error("metadata write failed");
          }
        },
        observe: () => undefined,
        userWork: () => undefined,
        account: () => null,
        beforeStart: () => undefined,
      },
    );
    try {
      const transfer = router.move("chat", {
        id: "account",
        native: false,
        home: "/fixture",
        proxy: null,
      });
      if (failure === "none") await transfer;
      else
        await expect(transfer).rejects.toThrow(
          failure === "save" ? "metadata write failed" : "target resume failed",
        );
      expect(archived).toBe(false);
      expect(writer).toBe(failure === "none" ? "next" : "native");
      expect(state.threadOwners.chat).toBe(writer);
      expect(bridge.acceptNotification).not.toHaveBeenCalled();
    } finally {
      await router.close();
    }
  },
);

it("blocks background dispatch and keeps legacy resumes on Native before update confirmation", async () => {
  let admitted = false;
  const nativeRequest = vi.fn(async () => ({ thread: { id: "legacy" } }));
  const bridge = Object.assign(new EventEmitter(), {
    setRequestRouter: vi.fn(),
    setNativeNotificationFilter: vi.fn(),
    requestNative: nativeRequest,
  });
  const pool = Object.assign(new EventEmitter(), {
    ensure: vi.fn(),
    close: vi.fn(async () => undefined),
  });
  const router = new CodexAccountRouter(
    bridge as unknown as CodexBridge,
    pool as unknown as AccountRuntimePool,
    {
      state: { threadOwners: {}, legacyAccountId: "account" },
      selected: () => ({ id: "account", native: true, home: "/fixture", proxy: null }),
      save: async () => undefined,
      observe: () => undefined,
      userWork: () => undefined,
      account: () => null,
      beforeStart: () => undefined,
      workAllowed: () => admitted,
    },
  );
  const route = bridge.setRequestRouter.mock.calls[0]![0] as (
    method: string,
    params: unknown,
    timeout: number,
  ) => Promise<unknown>;
  try {
    for (const method of [
      "turn/start",
      "thread/start",
      "thread/fork",
      "thread/compact/start",
      "thread/goal/set",
    ]) {
      await expect(route(method, { threadId: "legacy" }, 1000)).rejects.toThrow(
        "finalizing the update",
      );
    }
    expect(nativeRequest).not.toHaveBeenCalled();
    expect(pool.ensure).not.toHaveBeenCalled();
    await route("thread/resume", { threadId: "legacy", excludeTurns: true }, 1000);
    expect(nativeRequest).toHaveBeenCalledOnce();
    for (const method of ["model/list", "account/read", "getAuthStatus"]) {
      await route(method, {}, 1000);
      expect(nativeRequest).toHaveBeenLastCalledWith(method, {}, 1000);
    }
    expect(pool.ensure).not.toHaveBeenCalled();
    admitted = true;
    const request = vi.fn(async () => ({ data: ["account-model"] }));
    pool.ensure.mockResolvedValue({ descriptor: { id: "runtime" }, bridge: { request } });
    await expect(route("model/list", {}, 1000)).resolves.toEqual({ data: ["account-model"] });
    expect(pool.ensure).toHaveBeenCalledOnce();
  } finally {
    await router.close();
  }
});

it("refuses to replace a connection when an active native turn is beyond the first loaded page", async () => {
  const bridge = Object.assign(new EventEmitter(), {
    setRequestRouter: vi.fn(),
    setNativeNotificationFilter: vi.fn(),
    threadActive: () => false,
  });
  const client = {
    request: vi.fn(async (method: string, params: { cursor?: string; threadId?: string }) => {
      if (method === "thread/loaded/list")
        return params.cursor
          ? { data: ["live"], nextCursor: null }
          : { data: Array.from({ length: 100 }, (_, i) => `idle-${i}`), nextCursor: "page-2" };
      return { thread: { status: { type: params.threadId === "live" ? "active" : "idle" } } };
    }),
  };
  const descriptor = { id: "old", accountId: "account", retired: false };
  const pool = Object.assign(new EventEmitter(), {
    descriptors: () => [descriptor],
    matches: () => false,
    connect: async () => client,
    active: () => false,
    ensure: vi.fn(),
    stop: vi.fn(),
    close: async () => undefined,
  });
  const router = new CodexAccountRouter(
    bridge as unknown as CodexBridge,
    pool as unknown as AccountRuntimePool,
    {
      state: { threadOwners: { live: "old" }, legacyAccountId: null },
      selected: () => null,
      save: async () => undefined,
      observe: () => undefined,
      userWork: () => undefined,
      account: () => null,
      beforeStart: () => undefined,
    },
  );
  try {
    await expect(
      router.replaceAccountConnection({
        id: "account",
        home: "/fixture",
        native: false,
        proxy: null,
      }),
    ).rejects.toThrow("active responses");
    expect(client.request).toHaveBeenCalledWith("thread/loaded/list", {
      limit: 100,
      cursor: "page-2",
    });
    expect(pool.stop).not.toHaveBeenCalled();
    expect(pool.ensure).not.toHaveBeenCalled();
    expect(descriptor.retired).toBe(false);
  } finally {
    await router.close();
  }
});

it("isolates identical native approval IDs and their resolution across account connections", async () => {
  const bridge = Object.assign(new EventEmitter(), {
    setRequestRouter: vi.fn(),
    setNativeNotificationFilter: vi.fn(),
    acceptNotification: vi.fn((notice) => {
      if (notice.method === "serverRequest/resolved")
        attention.expireByRpcId(notice.params.requestId);
    }),
  });
  const pool = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
  const attention = new AttentionManager();
  bridge.on("request", (request, transport) => attention.receive(request, transport));
  const router = new CodexAccountRouter(
    bridge as unknown as CodexBridge,
    pool as unknown as AccountRuntimePool,
    {
      state: { threadOwners: {}, legacyAccountId: null },
      selected: () => null,
      save: async () => undefined,
      observe: () => undefined,
      userWork: () => undefined,
      account: () => null,
      beforeStart: () => undefined,
    },
  );
  const transportA = { respond: vi.fn(), respondError: vi.fn() },
    transportB = { respond: vi.fn(), respondError: vi.fn() };
  const request = (threadId: string): ServerRequest =>
    ({
      id: 0,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId,
        turnId: "turn",
        itemId: "item",
        command: "pwd",
        cwd: "/tmp",
        reason: null,
      },
    }) as ServerRequest;
  pool.emit(
    "request",
    { id: "runtime-A" },
    request("thread-A"),
    transportA as unknown as JsonlTransport,
  );
  pool.emit(
    "request",
    { id: "runtime-B" },
    request("thread-B"),
    transportB as unknown as JsonlTransport,
  );
  expect(attention.list()).toHaveLength(2);
  pool.emit(
    "notification",
    { id: "runtime-A" },
    { method: "serverRequest/resolved", params: { threadId: "thread-A", requestId: 0 } },
  );
  expect(attention.list().map((request) => request.threadId)).toEqual(["thread-B"]);
  attention.resolve(attention.list()[0]!.id, { kind: "approval", decision: "accept" });
  expect(transportA.respond).not.toHaveBeenCalled();
  expect(transportB.respond).toHaveBeenCalledWith(
    0,
    expect.objectContaining({ decision: "accept" }),
  );
  bridge.emit("request", request("legacy-thread"), transportA);
  pool.emit(
    "notification",
    { id: "runtime-A" },
    {
      method: "thread/started",
      params: { thread: { id: "helper", ephemeral: true } },
    },
  );
  pool.emit(
    "notification",
    { id: "runtime-A" },
    {
      method: "serverRequest/resolved",
      params: { threadId: "helper", requestId: 0 },
    },
  );
  expect(attention.list().map((request) => request.threadId)).toEqual(["legacy-thread"]);
  await router.close();
});

it.each(["turn/start", "thread/goal/set", "review/start", "thread/compact/start"] as const)(
  "migrates an idle account-owned thread to the newly selected account on %s without interrupting active turns",
  async (method) => {
    const accountA = { id: "acc-A", native: false, home: "/fixture/a", proxy: null };
    const accountB = { id: "acc-B", native: false, home: "/fixture/b", proxy: null };
    const descriptorA = { id: "rt-A", accountId: "acc-A", proxyUrl: null };
    const descriptorB = { id: "rt-B", accountId: "acc-B", proxyUrl: null };
    let selected = accountB;
    let activeOnA = false;
    const state = { threadOwners: { chat: "rt-A" }, legacyAccountId: null };
    const bridge = Object.assign(new EventEmitter(), {
      setRequestRouter: vi.fn(),
      setNativeNotificationFilter: vi.fn(),
      acceptNotification: vi.fn(),
      threadActive: () => false,
    });
    const clientA = {
      threadActive: () => activeOnA,
      request: vi.fn(async (reqMethod: string) =>
        reqMethod === "thread/read"
          ? {
              thread: {
                status: { type: activeOnA ? "active" : "idle" },
                path: "/fixture/chat.jsonl",
              },
            }
          : { ok: "A" },
      ),
    };
    const clientB = {
      threadActive: () => false,
      request: vi.fn(async () => ({ ok: "B" })),
    };
    const descriptors = new Map<string, any>([
      ["rt-A", descriptorA],
      ["rt-B", descriptorB],
    ]);
    const pool = Object.assign(new EventEmitter(), {
      descriptor: (id: string) => descriptors.get(id),
      connect: vi.fn(async (id: string) => (id === "rt-A" ? clientA : clientB)),
      ensure: vi.fn(async (account: typeof accountA) => ({
        descriptor: account.id === "acc-A" ? descriptorA : descriptorB,
        bridge: account.id === "acc-A" ? clientA : clientB,
      })),
      matches: (descriptor: { accountId: string }, account: { id: string }) =>
        descriptor.accountId === account.id,
      close: vi.fn(async () => undefined),
    });
    const beforeStart = vi.fn((id: string) => {
      if (id === "acc-A" && !activeOnA) {
        throw new Error("Old account auth expired");
      }
    });
    const router = new CodexAccountRouter(
      bridge as unknown as CodexBridge,
      pool as unknown as AccountRuntimePool,
      {
        state,
        selected: () => selected,
        save: async () => undefined,
        observe: () => undefined,
        userWork: () => undefined,
        account: (id) => (id === "acc-A" ? accountA : accountB),
        beforeStart,
      },
    );
    const route = bridge.setRequestRouter.mock.calls[0]![0] as (
      reqMethod: string,
      params: unknown,
      timeout: number,
    ) => Promise<unknown>;
    try {
      // 1. Active turn stays on rt-A and does NOT migrate to selected acc-B.
      activeOnA = true;
      await expect(route(method, { threadId: "chat" }, 5_000)).resolves.toEqual({ ok: "A" });
      expect(state.threadOwners.chat).toBe("rt-A");
      expect(clientB.request).not.toHaveBeenCalled();

      // 2. Idle thread migrates to selected acc-B even if old acc-A fails beforeStart.
      activeOnA = false;
      await expect(route(method, { threadId: "chat" }, 5_000)).resolves.toEqual({ ok: "B" });
      expect(state.threadOwners.chat).toBe("rt-B");
      expect(clientA.request).toHaveBeenCalledWith("thread/archive", { threadId: "chat" }, 30_000);
      expect(clientB.request).toHaveBeenCalledWith(
        "thread/unarchive",
        { threadId: "chat" },
        30_000,
      );
      expect(clientB.request).toHaveBeenCalledWith(method, { threadId: "chat" }, 5_000);
      expect(beforeStart).toHaveBeenLastCalledWith("acc-B");

      // 3. Selecting acc-A again does not migrate back on non-work read requests.
      selected = accountA;
      clientB.request.mockClear();
      await expect(route("thread/read", { threadId: "chat" }, 5_000)).resolves.toEqual({ ok: "B" });
      expect(state.threadOwners.chat).toBe("rt-B");
    } finally {
      await router.close();
    }
  },
);
