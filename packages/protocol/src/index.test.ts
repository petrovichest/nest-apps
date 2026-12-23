import { describe, expect, it } from "vitest";

import type {
  ActivityItem,
  CanonicalBrowserNetworkExchange,
  ForkOperationDetailResponse,
  ThreadArtifactsResponse,
  ThreadSummary,
  UpdateUserInputDraftRequest,
  UpdateThreadRequest,
  UserInputDraft,
} from "./index.js";
import {
  AUTO_FINISH_INACTIVITY_MS,
  AUTO_FINISH_INTERVAL_MS,
  BROWSER_EXTENSION_PROTOCOL,
  BROWSER_EXTENSION_PROTOCOL_VERSION,
  BROWSER_EXTENSION_PROTOCOL_VERSION_V1,
  BROWSER_EXTENSION_PROTOCOL_VERSION_V2,
  BROWSER_MAX_NETWORK_BODY_BYTES,
  BROWSER_NETWORK_CAPTURE_CHUNK_BYTES,
  BROWSER_TOOL_RESULT_CHUNK_BYTES,
  BROWSER_TOOL_NAMES,
  bearerHeader,
  canonicalServiceTier,
  deriveLocalTranscriptionStreamUrl,
  extractTranscriptionVocabularyMergeText,
  mergeTranscriptionVocabulary,
  modelServiceTier,
  fastServiceTier,
  isFastServiceTier,
  mergeProjectDraft,
  isActiveFeedEligible,
  isFinishableThread,
  collectAutoFinishThreadIds,
  collectFinishableDescendantThreadIds,
  isBrowserExtensionClientFrame,
  isBrowserExtensionServerFrame,
  isClientFrame,
  isServerFrame,
} from "./index.js";

describe("Fast service tiers", () => {
  it.each(["fast", "priority"])("recognizes the %s alias", (tier) => {
    expect(isFastServiceTier(tier)).toBe(true);
  });

  it.each([undefined, null, "", "auto", "standard", 1])("does not enable Fast for %j", (tier) => {
    expect(isFastServiceTier(tier)).toBe(false);
  });

  it.each([
    { tiers: ["fast", "priority"], expected: "priority" },
    { tiers: ["fast"], expected: "fast" },
    { tiers: ["standard"], expected: null },
    { tiers: [], expected: null },
  ])("resolves advertised tiers $tiers to $expected", ({ tiers, expected }) => {
    expect(fastServiceTier({ serviceTiers: tiers.map((id) => ({ id, displayName: id })) })).toBe(
      expected,
    );
  });

  it.each([
    {
      requested: "ultrafast",
      tiers: ["priority", "ultrafast"],
      saved: "ultrafast",
      wire: "ultrafast",
    },
    { requested: "ultrafast", tiers: ["priority"], saved: "ultrafast", wire: null },
    { requested: "priority", tiers: ["priority", "ultrafast"], saved: "fast", wire: "priority" },
    { requested: "fast", tiers: ["ultrafast"], saved: "fast", wire: null },
    { requested: null, tiers: ["ultrafast"], saved: undefined, wire: null },
    { requested: "unknown", tiers: ["unknown"], saved: undefined, wire: null },
  ])(
    "preserves $requested separately from other speed modes with $tiers",
    ({ requested, tiers, saved, wire }) => {
      expect(canonicalServiceTier(requested)).toBe(saved);
      expect(
        modelServiceTier({ serviceTiers: tiers.map((id) => ({ id, displayName: id })) }, requested),
      ).toBe(wire);
    },
  );

  it("treats an absent model as unsupported", () => {
    expect(fastServiceTier(undefined)).toBeNull();
  });
});

const activeFeedThread: ThreadSummary = {
  id: "thread",
  projectId: "project",
  title: "Thread",
  preview: "",
  cwd: "/work",
  state: "idle",
  unread: false,
  unseen: false,
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  currentTurnId: null,
  queuedMessageCount: 0,
  browserStatus: "disabled",
  settings: { collaborationMode: "default" },
  relation: { kind: "session", sessionId: "session" },
};

describe("active feed eligibility", () => {
  it.each([
    { name: "running", overrides: { state: "running" }, eligible: true },
    { name: "queued", overrides: { state: "queued" }, eligible: true },
    { name: "needs attention", overrides: { state: "needsAttention" }, eligible: true },
    {
      name: "queued message on an idle session",
      overrides: { queuedMessageCount: 1 },
      eligible: true,
    },
    {
      name: "unread completion",
      overrides: { state: "completed", unread: true },
      eligible: true,
    },
    {
      name: "unread failure",
      overrides: { state: "failed", unread: true },
      eligible: true,
    },
    {
      name: "unread interruption",
      overrides: { state: "interrupted", unread: true },
      eligible: true,
    },
    { name: "idle", overrides: {}, eligible: false },
    { name: "unavailable", overrides: { state: "unavailable" }, eligible: false },
    { name: "read completion", overrides: { state: "completed" }, eligible: false },
    { name: "read failure", overrides: { state: "failed" }, eligible: false },
    { name: "read interruption", overrides: { state: "interrupted" }, eligible: false },
    {
      name: "archived active session",
      overrides: { state: "running", queuedMessageCount: 1, unread: true, archived: true },
      eligible: false,
    },
  ] satisfies Array<{
    name: string;
    overrides: Partial<ThreadSummary>;
    eligible: boolean;
  }>)("returns $eligible for $name", ({ overrides, eligible }) => {
    expect(isActiveFeedEligible({ ...activeFeedThread, ...overrides })).toBe(eligible);
  });
});

describe("finishable thread descendants", () => {
  const makeThread = (id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
    ...activeFeedThread,
    id,
    relation: { kind: "session", sessionId: id },
    ...overrides,
  });

  const workerChild = (
    id: string,
    parentThreadId: string,
    overrides: Partial<ThreadSummary> = {},
  ): ThreadSummary =>
    makeThread(id, {
      workerSession: {
        name: `Worker ${id}`,
        workerId: `worker-${id}`,
        parentThreadId,
      },
      ...overrides,
    });

  const subagentChild = (
    id: string,
    parentThreadId: string,
    overrides: Partial<ThreadSummary> = {},
  ): ThreadSummary =>
    makeThread(id, {
      relation: {
        kind: "subagent",
        sessionId: id,
        parentThreadId,
        nickname: null,
        role: null,
      },
      ...overrides,
    });

  it.each([
    { name: "unread completed", overrides: { state: "completed", unread: true }, finishable: true },
    { name: "unread failed", overrides: { state: "failed", unread: true }, finishable: true },
    {
      name: "unread interrupted",
      overrides: { state: "interrupted", unread: true },
      finishable: true,
    },
    { name: "read completed", overrides: { state: "completed", unread: false }, finishable: false },
    {
      name: "completed with queued messages",
      overrides: { state: "completed", unread: true, queuedMessageCount: 1 },
      finishable: false,
    },
    { name: "running", overrides: { state: "running", unread: true }, finishable: false },
    { name: "queued", overrides: { state: "queued", unread: true }, finishable: false },
    {
      name: "needsAttention",
      overrides: { state: "needsAttention", unread: true },
      finishable: false,
    },
    { name: "idle", overrides: { state: "idle", unread: true }, finishable: false },
    { name: "unavailable", overrides: { state: "unavailable", unread: true }, finishable: false },
  ] satisfies Array<{
    name: string;
    overrides: Partial<ThreadSummary>;
    finishable: boolean;
  }>)("isFinishableThread returns $finishable for $name", ({ overrides, finishable }) => {
    expect(isFinishableThread(makeThread("t", overrides))).toBe(finishable);
  });

  it("collects direct worker and subagent finishable children without including root", () => {
    const root = makeThread("root", { state: "completed", unread: true });
    const workerDone = workerChild("worker-done", "root", { state: "completed", unread: true });
    const workerFailed = workerChild("worker-failed", "root", { state: "failed", unread: true });
    const subagentDone = subagentChild("sub-done", "root", { state: "interrupted", unread: true });
    const unrelated = makeThread("unrelated", { state: "completed", unread: true });

    expect(
      collectFinishableDescendantThreadIds("root", [
        root,
        workerDone,
        workerFailed,
        subagentDone,
        unrelated,
      ]),
    ).toEqual(["worker-done", "worker-failed", "sub-done"]);
  });

  it("traverses multi-level descendants through already-finished and idle intermediaries", () => {
    const root = makeThread("root", { state: "completed", unread: false });
    const finishedMid = workerChild("mid-finished", "root", {
      state: "completed",
      unread: false,
    });
    const idleMid = workerChild("mid-idle", "root", { state: "idle", unread: false });
    const grandchildA = workerChild("grand-a", "mid-finished", {
      state: "completed",
      unread: true,
    });
    const grandchildB = subagentChild("grand-b", "mid-idle", { state: "failed", unread: true });
    const greatGrandchild = workerChild("great-grand", "grand-a", {
      state: "interrupted",
      unread: true,
    });

    expect(
      collectFinishableDescendantThreadIds("root", [
        root,
        finishedMid,
        idleMid,
        grandchildA,
        grandchildB,
        greatGrandchild,
      ]),
    ).toEqual(["grand-a", "grand-b", "great-grand"]);
  });

  it("skips active, queued, pinned worker, and differently archived descendants", () => {
    const root = makeThread("root", { state: "completed", unread: true, archived: false });
    const running = workerChild("running", "root", { state: "running", unread: true });
    const queuedState = workerChild("queued-state", "root", { state: "queued", unread: true });
    const needsAttention = workerChild("attention", "root", {
      state: "needsAttention",
      unread: true,
    });
    const queuedMsg = workerChild("queued-msg", "root", {
      state: "completed",
      unread: true,
      queuedMessageCount: 1,
    });
    const pinnedWorker = workerChild("pinned-worker", "root", {
      state: "completed",
      unread: true,
      pinned: true,
    });
    const pinnedWorkerChild = workerChild("pinned-worker-child", "pinned-worker", {
      state: "completed",
      unread: true,
    });
    const archivedChild = workerChild("archived-child", "root", {
      state: "completed",
      unread: true,
      archived: true,
    });
    const archivedSubagent = subagentChild("archived-sub", "root", {
      state: "completed",
      unread: true,
      archived: true,
    });
    const finishable = workerChild("finishable", "root", { state: "completed", unread: true });

    expect(
      collectFinishableDescendantThreadIds("root", [
        root,
        running,
        queuedState,
        needsAttention,
        queuedMsg,
        pinnedWorker,
        pinnedWorkerChild,
        archivedChild,
        archivedSubagent,
        finishable,
      ]),
    ).toEqual(["finishable"]);
  });

  it("protects against parent cycles and self-parent links", () => {
    const root = workerChild("root", "child-b", { state: "completed", unread: true });
    const childA = workerChild("child-a", "root", { state: "completed", unread: true });
    const childB = workerChild("child-b", "child-a", { state: "completed", unread: true });
    const selfParent = workerChild("self", "self", { state: "completed", unread: true });

    expect(
      collectFinishableDescendantThreadIds("root", [root, childA, childB, selfParent]),
    ).toEqual(["child-a", "child-b"]);
  });
});

describe("automatic session finish selection", () => {
  const now = Date.UTC(2026, 8, 29, 12, 0, 0);
  const old = now - AUTO_FINISH_INACTIVITY_MS - 1;
  const boundary = now - AUTO_FINISH_INACTIVITY_MS;
  const fresh = now - 60_000;

  const makeThread = (id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
    ...activeFeedThread,
    id,
    state: "completed",
    unread: true,
    unseen: true,
    updatedAt: old,
    relation: { kind: "session", sessionId: id },
    ...overrides,
  });

  const workerChild = (
    id: string,
    parentThreadId: string,
    overrides: Partial<ThreadSummary> = {},
  ): ThreadSummary =>
    makeThread(id, {
      workerSession: {
        name: `Worker ${id}`,
        workerId: `worker-${id}`,
        parentThreadId,
      },
      ...overrides,
    });

  const subagentChild = (
    id: string,
    parentThreadId: string,
    overrides: Partial<ThreadSummary> = {},
  ): ThreadSummary =>
    makeThread(id, {
      relation: {
        kind: "subagent",
        sessionId: id,
        parentThreadId,
        nickname: null,
        role: null,
      },
      ...overrides,
    });

  it("exports 72-hour inactivity and 60-second polling constants", () => {
    expect(AUTO_FINISH_INACTIVITY_MS).toBe(72 * 60 * 60 * 1_000);
    expect(AUTO_FINISH_INTERVAL_MS).toBe(60_000);
  });

  it("selects even a single inactive completed session without any count threshold", () => {
    expect(collectAutoFinishThreadIds([makeThread("only")], now)).toEqual({
      rootIds: ["only"],
      descendantIds: [],
    });
  });

  it("enforces a strict > 72h inactivity boundary", () => {
    const exactBoundary = makeThread("exact", { updatedAt: boundary });
    const oneMsPast = makeThread("past", { updatedAt: boundary - 1 });
    expect(collectAutoFinishThreadIds([exactBoundary, oneMsPast], now)).toEqual({
      rootIds: ["past"],
      descendantIds: [],
    });
    expect(collectAutoFinishThreadIds([exactBoundary], now + 1)).toEqual({
      rootIds: ["exact"],
      descendantIds: [],
    });
  });

  it("includes pinned completed sessions older than 72h", () => {
    expect(collectAutoFinishThreadIds([makeThread("pinned", { pinned: true })], now)).toEqual({
      rootIds: ["pinned"],
      descendantIds: [],
    });
  });

  it.each([
    { name: "failed", overrides: { state: "failed" } },
    { name: "interrupted", overrides: { state: "interrupted" } },
    { name: "running", overrides: { state: "running" } },
    { name: "queued", overrides: { state: "queued" } },
    { name: "needsAttention", overrides: { state: "needsAttention" } },
    { name: "idle", overrides: { state: "idle" } },
    { name: "unavailable", overrides: { state: "unavailable" } },
    { name: "already read", overrides: { unread: false } },
    { name: "archived", overrides: { archived: true } },
    { name: "active turn id", overrides: { currentTurnId: "turn-1" } },
    { name: "queued messages", overrides: { queuedMessageCount: 1 } },
    { name: "awaiting plan response", overrides: { awaitingPlanResponse: true } },
    {
      name: "standalone subagent",
      overrides: {
        relation: {
          kind: "subagent",
          sessionId: "sub",
          parentThreadId: "missing-parent",
          nickname: null,
          role: null,
        },
      },
    },
  ] satisfies Array<{ name: string; overrides: Partial<ThreadSummary> }>)(
    "excludes $name threads from auto-finish",
    ({ overrides }) => {
      expect(collectAutoFinishThreadIds([makeThread("t", overrides)], now)).toEqual({
        rootIds: [],
        descendantIds: [],
      });
    },
  );

  it.each([
    { name: "running worker child", child: workerChild("c", "root", { state: "running" }) },
    { name: "queued worker child", child: workerChild("c", "root", { state: "queued" }) },
    {
      name: "needsAttention worker child",
      child: workerChild("c", "root", { state: "needsAttention" }),
    },
    {
      name: "worker child with queued messages",
      child: workerChild("c", "root", { queuedMessageCount: 1 }),
    },
    {
      name: "worker child with currentTurnId",
      child: workerChild("c", "root", { currentTurnId: "turn-1" }),
    },
    {
      name: "worker child awaiting plan response",
      child: workerChild("c", "root", { awaitingPlanResponse: true }),
    },
    { name: "recent worker child", child: workerChild("c", "root", { updatedAt: fresh }) },
    {
      name: "boundary-age worker child",
      child: workerChild("c", "root", { updatedAt: boundary }),
    },
    {
      name: "read but recent worker child",
      child: workerChild("c", "root", { unread: false, updatedAt: fresh }),
    },
    { name: "running subagent", child: subagentChild("c", "root", { state: "running" }) },
    { name: "recent subagent", child: subagentChild("c", "root", { updatedAt: fresh }) },
  ])("holds parent when it has a $name", ({ child }) => {
    const root = makeThread("root");
    expect(collectAutoFinishThreadIds([root, child], now)).toEqual({
      rootIds: [],
      descendantIds: [],
    });
  });

  it("holds parent when a deeply nested grandchild is active or recent", () => {
    const root = makeThread("root");
    const mid = workerChild("mid", "root", { unread: false });
    const freshGrandchild = subagentChild("grand", "mid", { updatedAt: fresh });
    expect(collectAutoFinishThreadIds([root, mid, freshGrandchild], now)).toEqual({
      rootIds: [],
      descendantIds: [],
    });
  });

  it("cascades finishable descendants once the entire branch is inactive >72h and ignores pinned/archived children", () => {
    const root = makeThread("root");
    const doneWorker = workerChild("worker-done", "root");
    const readMid = workerChild("mid-read", "root", { unread: false });
    const failedGrandchild = subagentChild("grand-failed", "mid-read", { state: "failed" });
    const pinnedFreshWorker = workerChild("worker-pinned", "root", {
      pinned: true,
      updatedAt: fresh,
    });
    const archivedFreshWorker = workerChild("worker-archived", "root", {
      archived: true,
      updatedAt: fresh,
    });

    expect(
      collectAutoFinishThreadIds(
        [root, doneWorker, readMid, failedGrandchild, pinnedFreshWorker, archivedFreshWorker],
        now,
      ),
    ).toEqual({
      rootIds: ["root"],
      descendantIds: ["worker-done", "grand-failed"],
    });
  });

  it("auto-finishes an orphaned non-pinned worker whose parent is already read or idle", () => {
    const readParent = makeThread("parent-read", {
      state: "completed",
      unread: false,
      updatedAt: fresh,
    });
    const orphanWorker = workerChild("worker-orphan", "parent-read");
    const orphanSubagent = subagentChild("sub-orphan", "worker-orphan");

    expect(collectAutoFinishThreadIds([readParent, orphanWorker, orphanSubagent], now)).toEqual({
      rootIds: ["worker-orphan"],
      descendantIds: ["sub-orphan"],
    });

    const idleParent = makeThread("parent-idle", { state: "idle", unread: false });
    const idleChild = workerChild("worker-idle-child", "parent-idle");
    expect(collectAutoFinishThreadIds([idleParent, idleChild], now)).toEqual({
      rootIds: ["worker-idle-child"],
      descendantIds: [],
    });
  });

  it("does not independently auto-finish a worker child while its parent is still unread or running", () => {
    const freshUnreadParent = makeThread("parent-fresh", { updatedAt: fresh });
    const oldWorker = workerChild("worker-old", "parent-fresh");
    expect(collectAutoFinishThreadIds([freshUnreadParent, oldWorker], now)).toEqual({
      rootIds: [],
      descendantIds: [],
    });

    const runningParent = makeThread("parent-running", { state: "running", unread: false });
    const oldWorkerOfRunning = workerChild("worker-old-running", "parent-running");
    expect(collectAutoFinishThreadIds([runningParent, oldWorkerOfRunning], now)).toEqual({
      rootIds: [],
      descendantIds: [],
    });
  });

  it("protects against parent cycles without looping", () => {
    const a = workerChild("a", "b");
    const b = workerChild("b", "a");
    expect(collectAutoFinishThreadIds([a, b], now)).toEqual({
      rootIds: [],
      descendantIds: [],
    });
  });
});

describe("protocol guards", () => {
  it("types fork-operation reload details as one pending-state response", () => {
    const detail: ForkOperationDetailResponse = {
      operation: {
        id: "operation",
        sourceThreadId: "source",
        lastTurnId: "turn",
        agentMessageId: "answer",
        mode: "compressed",
        status: "preparing",
        title: "Ответвление: Source",
        createdAt: 1,
        updatedAt: 1,
        targetThreadId: null,
        queuedMessageCount: 1,
        estimate: null,
        error: null,
      },
      queuedMessages: [
        {
          id: "queued",
          threadId: "operation",
          text: "Continue",
          createdAt: 1,
          status: "queued",
        },
      ],
      draft: {
        input: "Draft",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 1,
      },
    };
    expect(detail.operation.queuedMessageCount).toBe(detail.queuedMessages.length);
  });

  it("publishes the user-input draft snapshot types", () => {
    const update: UpdateUserInputDraftRequest = {
      answers: { choice: ["Yes"] },
      currentQuestionId: "choice",
    };
    const saved: UserInputDraft = { ...update, revision: 2, updatedAt: 123 };
    expect(saved).toEqual({
      answers: { choice: ["Yes"] },
      currentQuestionId: "choice",
      revision: 2,
      updatedAt: 123,
    });
  });

  it("carries browser opt-in on thread updates", () => {
    const update: UpdateThreadRequest = { browserEnabled: true };
    expect(update).toEqual({ browserEnabled: true });
  });

  it("accepts authentication and ping client frames", () => {
    expect(isClientFrame({ type: "authenticate", token: "secret" })).toBe(true);
    expect(isClientFrame({ type: "ping" })).toBe(true);
  });

  it("rejects malformed client frames", () => {
    expect(isClientFrame({ type: "authenticate", token: "" })).toBe(false);
    expect(isClientFrame({ type: "other" })).toBe(false);
  });

  it("recognizes server frames", () => {
    expect(isServerFrame({ type: "pong" })).toBe(true);
    expect(
      isServerFrame({
        type: "event",
        sequence: 1,
        version: { instanceId: "server", sequence: 1 },
        event: { type: "resync.required" },
      }),
    ).toBe(true);
    expect(isServerFrame({ type: "event", sequence: 1, event: { type: "resync.required" } })).toBe(
      true,
    );
    expect(
      isServerFrame({
        type: "event",
        sequence: 2,
        version: { instanceId: "server", sequence: 2 },
        event: { type: "projects.reordered", projects: [] },
      }),
    ).toBe(true);
    expect(
      isServerFrame({
        type: "event",
        sequence: 3,
        version: { instanceId: "server", sequence: 3 },
        event: { type: "skills.changed" },
      }),
    ).toBe(true);
    expect(
      isServerFrame({
        type: "event",
        sequence: 2,
        version: { instanceId: "server", sequence: 3 },
        event: { type: "skills.changed" },
      }),
    ).toBe(false);
    expect(isServerFrame({ type: "event", sequence: -1, event: { type: "resync.required" } })).toBe(
      false,
    );
  });

  it("formats bearer credentials without putting them in a URL", () => {
    expect(bearerHeader("abc")).toBe("Bearer abc");
  });

  it("guards the versioned browser-extension handshake and lifecycle requests", () => {
    expect(
      isBrowserExtensionClientFrame({
        type: "client.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION,
        token: "owner-token",
        instanceId: "extension-instance-1",
        extensionVersion: "0.1.6",
        browser: { name: "chrome", version: "128" },
        capabilities: {
          tools: BROWSER_TOOL_NAMES,
          maxProjectFileBytes: 100,
          screenshots: ["image/jpeg"],
        },
        bindings: [],
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "client.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION_V1,
        token: "owner-token",
        instanceId: "extension-instance-v1",
        extensionVersion: "0.1.6",
        browser: { name: "chrome", version: "128" },
        capabilities: { tools: BROWSER_TOOL_NAMES, maxProjectFileBytes: 100, screenshots: [] },
        bindings: [],
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "client.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION_V2,
        token: "owner-token",
        instanceId: "extension-instance-firefox",
        extensionVersion: "0.2.0",
        browser: { name: "firefox", version: "130" },
        capabilities: { tools: BROWSER_TOOL_NAMES, maxProjectFileBytes: 100, screenshots: [] },
        bindings: [],
      }),
    ).toBe(false);
    expect(
      isBrowserExtensionClientFrame({
        type: "session.request",
        requestId: "request-1",
        target: { kind: "new", projectId: "project-1" },
        tab: { id: 1, windowId: 1, groupId: -1, active: true, title: "Tab", url: "https://x" },
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "session.request",
        requestId: "request-2",
        target: { kind: "existing", threadId: "thread-1" },
        tab: { id: 1, windowId: 1, groupId: -1, active: true, title: "Tab", url: "https://x" },
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "client.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: 1,
        token: "owner-token",
        instanceId: "spaces are rejected",
        extensionVersion: "0.1.6",
        browser: { name: "chrome", version: "128" },
        capabilities: { tools: [], maxProjectFileBytes: 100, screenshots: [] },
        bindings: [],
      }),
    ).toBe(false);
  });

  it("guards browser binding updates and tool calls", () => {
    expect(BROWSER_TOOL_NAMES).toContain("tabs_context");
    expect(BROWSER_TOOL_NAMES).toContain("upload_file");
    expect(BROWSER_TOOL_NAMES).toContain("read_network_request");
    expect(BROWSER_TOOL_NAMES).toContain("read_network_body");
    expect(
      isBrowserExtensionServerFrame({
        type: "server.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION,
        locale: "en",
        projects: [],
        threads: [],
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionServerFrame({
        type: "server.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION_V1,
        locale: "en",
        projects: [],
        threads: [],
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionServerFrame({
        type: "tool.call",
        requestId: "call-1",
        threadId: "thread-1",
        tool: "navigate",
        arguments: { url: "https://example.com" },
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionServerFrame({
        type: "tool.call",
        requestId: "call-1",
        threadId: "thread-1",
        tool: "steal_credentials",
        arguments: {},
      }),
    ).toBe(false);
    expect(
      isBrowserExtensionClientFrame({
        type: "tool.result.chunk",
        requestId: "call-1",
        chunkIndex: 0,
        chunkCount: 2,
        data: "partial",
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "tool.result.chunk",
        requestId: "call-1",
        chunkIndex: 0,
        chunkCount: 2,
        data: "x".repeat(BROWSER_TOOL_RESULT_CHUNK_BYTES + 1),
      }),
    ).toBe(false);
  });

  it("accepts declared capture streams independently of the MCP result cap", () => {
    const sha256 = "a".repeat(64);
    expect(
      isBrowserExtensionClientFrame({
        type: "network.capture.start",
        captureId: "capture-1",
        threadId: "thread-1",
        tabId: 9,
        exchangeId: "exchange-1",
        provider: "chrome",
        parts: {
          metadata: { byteLength: 12_000, sha256 },
          requestBody: { byteLength: 0, sha256 },
          responseBody: { byteLength: BROWSER_MAX_NETWORK_BODY_BYTES, sha256 },
        },
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "responseBody",
        offset: BROWSER_MAX_NETWORK_BODY_BYTES - 1,
        data: "AA==",
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({ type: "network.capture.commit", captureId: "capture-1" }),
    ).toBe(true);
    expect(
      isBrowserExtensionClientFrame({
        type: "network.capture.abort",
        captureId: "capture-1",
        reason: "tab closed",
      }),
    ).toBe(true);
  });

  it.each([
    {
      name: "negative offset",
      frame: {
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "metadata",
        offset: -1,
        data: "e30=",
      },
    },
    {
      name: "unknown part",
      frame: {
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "headers",
        offset: 0,
        data: "e30=",
      },
    },
    {
      name: "malformed base64",
      frame: {
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "metadata",
        offset: 0,
        data: "not base64",
      },
    },
    {
      name: "oversized websocket chunk",
      frame: {
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "metadata",
        offset: 0,
        data: "A".repeat(BROWSER_NETWORK_CAPTURE_CHUNK_BYTES + 4),
      },
    },
    {
      name: "chunk beyond maximum body",
      frame: {
        type: "network.capture.chunk",
        captureId: "capture-1",
        part: "responseBody",
        offset: BROWSER_MAX_NETWORK_BODY_BYTES,
        data: "AA==",
      },
    },
  ])("rejects malformed capture chunks: $name", ({ frame }) => {
    expect(isBrowserExtensionClientFrame(frame)).toBe(false);
  });

  it("types a canonical exchange with separate redirect hops and untouched raw events", () => {
    const exchange: CanonicalBrowserNetworkExchange = {
      schemaVersion: 1,
      provider: "chrome",
      exchange: {
        exchangeId: "exchange-2",
        threadId: "thread-1",
        tabId: 3,
        redirect: {
          chainId: "redirect-chain-1",
          index: 1,
          redirectedFromExchangeId: "exchange-1",
          redirectedToExchangeId: null,
        },
        request: {
          url: "https://example.com/final",
          method: "POST",
          headers: [{ name: "content-type", value: "application/json" }],
          timestamp: 1,
          wallTime: 2,
          httpVersion: "h2",
          resourceType: "fetch",
          initiator: { type: "script" },
          body: {
            bodyId: "opaque-request-body",
            byteLength: 2,
            sha256: "a".repeat(64),
            mediaType: "application/json",
            encoding: "identity",
          },
        },
        response: null,
        failure: {
          timestamp: 3,
          errorText: "connection reset",
          canceled: false,
          blockedReason: null,
        },
        startedAt: 1,
        completedAt: 3,
      },
      rawEvents: [
        {
          event: "Network.requestWillBeSent",
          payload: { requestId: "provider-id", futureProviderField: { nested: true } },
          providerSequence: 17,
        },
      ],
    };
    expect(exchange.rawEvents[0]?.payload).toHaveProperty("futureProviderField");
    expect(exchange.exchange.redirect.index).toBe(1);
  });

  it("keeps v1 orchestration notices valid while carrying optional v2 results", () => {
    const v1 = {
      type: "orchestrationNotice",
      id: "v1",
      status: "completed",
      agents: [
        {
          threadId: "child-v1",
          title: "Legacy child",
          nickname: null,
          outcome: "completed",
        },
      ],
      timestamp: 1,
      afterItemId: null,
    } satisfies ActivityItem;
    const v2 = {
      type: "orchestrationNotice",
      id: "v2",
      status: "completed",
      agents: [
        {
          threadId: "child-v2",
          taskId: "task-v2",
          title: "Rich child",
          nickname: "reviewer",
          outcome: "completed",
          result: {
            outcome: "partial",
            summary: "Implemented the focused change.",
            checks: [{ name: "client tests", outcome: "passed", details: "12 passed" }],
          },
          budgetReason: "tokenBudget",
          changedPaths: ["apps/client/src/components/ThreadPage.tsx"],
          changedPathCount: 24,
          workspaceIntegrationStatus: "integrated",
        },
      ],
      timestamp: 2,
      afterItemId: "continuation",
    } satisfies ActivityItem;

    expect(v1.agents[0]).not.toHaveProperty("result");
    expect(v2.agents[0]!.result).toMatchObject({ outcome: "partial" });
  });

  it("exposes explicit and unavailable artifact capability responses", () => {
    const explicit = {
      capability: "explicit",
      artifacts: [
        {
          id: "artifact-id",
          label: "Final report",
          path: "/work/deliverables/report.txt",
          relativePath: "deliverables/report.txt",
          fileName: "report.txt",
          turnId: "turn-1",
          createdAt: 1,
        },
      ],
    } satisfies ThreadArtifactsResponse;
    const unavailable = {
      capability: "unavailable",
      artifacts: [],
    } satisfies ThreadArtifactsResponse;
    expect(explicit.artifacts[0]?.label).toBe("Final report");
    expect(unavailable.artifacts).toEqual([]);
  });
});

describe("shared project draft edits", () => {
  const empty = { input: "", images: [], goalMode: false, annotations: [] };
  const one = { id: "one", name: "one.png", url: "data:image/png;base64,b25l" };
  const two = { id: "two", name: "two.png", url: "data:image/png;base64,dHdv" };

  it("keeps pasted text coherent while merging attachments from another device", () => {
    const remote = {
      ...empty,
      input: "Read [Paste #1]",
      pasteBlocks: [{ id: "log", text: "long log" }],
      images: [one],
    };
    const merged = mergeProjectDraft(remote, empty, { ...empty, images: [two] });
    expect(merged).toMatchObject({
      input: remote.input,
      pasteBlocks: remote.pasteBlocks,
      images: [one, two],
    });
    expect(mergeProjectDraft(merged, { ...empty, images: [one] }, empty).images).toEqual([two]);
  });

  it("keeps a cleared draft empty when a stale editor adds only an image", () => {
    const old = { ...empty, input: "Already sent", images: [one] };
    expect(mergeProjectDraft(empty, old, { ...old, images: [one, two] })).toMatchObject({
      input: "",
      images: [two],
    });
  });
});

describe("deriveLocalTranscriptionStreamUrl", () => {
  it.each([
    ["http://127.0.0.1:8178/inference", "ws://127.0.0.1:8178/stream"],
    ["http://127.0.0.1:8178/inference/", "ws://127.0.0.1:8178/stream"],
    ["https://stt.example.com/api/inference?lang=ru#frag", "wss://stt.example.com/api/stream"],
    ["http://127.0.0.1:8178", "ws://127.0.0.1:8178/stream"],
    ["http://127.0.0.1:8178/", "ws://127.0.0.1:8178/stream"],
    ["https://stt.example.com/subpath", "wss://stt.example.com/subpath/stream"],
    ["ws://127.0.0.1:8178/stream", "ws://127.0.0.1:8178/stream"],
    ["wss://stt.example.com/prefix/stream/", "wss://stt.example.com/prefix/stream"],
    ["  http://127.0.0.1:8178/inference  ", "ws://127.0.0.1:8178/stream"],
  ])("maps %s to %s", (input, expected) => {
    expect(deriveLocalTranscriptionStreamUrl(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "not a url",
    "ftp://127.0.0.1:8178/inference",
    "file:///tmp",
  ])("returns null for invalid or unsupported input %j", (input) => {
    expect(deriveLocalTranscriptionStreamUrl(input)).toBeNull();
  });
});

describe("mergeTranscriptionVocabulary", () => {
  it("merges new aliases into existing entries in place, preserves comments/order, and appends new terms", () => {
    const existing = [
      "# Project terms",
      "CodexNest = кодекс нест",
      "# Runtime",
      "Fastify = фастифай : 2.0",
      "",
    ].join("\n");
    const incoming = [
      "# ignored comment",
      "codexnest = Кодекс Нест, кодекснест",
      "Fastify = фасти фай",
      "OpenNest = опен нест : 2.2",
      "opennest = опеннест",
    ].join("\n");

    const merged = mergeTranscriptionVocabulary(existing, incoming);
    expect(merged).toEqual({
      text: [
        "# Project terms",
        "CodexNest = кодекс нест, кодекснест",
        "# Runtime",
        "Fastify = фастифай, фасти фай : 2.0",
        "OpenNest = опен нест, опеннест : 2.2",
        "",
      ].join("\n"),
      added: 1,
      updated: 2,
      entries: 3,
    });
  });

  it("is idempotent on duplicate terms and updates boost when explicitly changed", () => {
    const existing = "CodexNest = кодекс нест : 1.8";
    expect(mergeTranscriptionVocabulary(existing, "codexnest = кодекс нест")).toEqual({
      text: "CodexNest = кодекс нест : 1.8",
      added: 0,
      updated: 0,
      entries: 1,
    });
    expect(mergeTranscriptionVocabulary(existing, "CodexNest : 2.5")).toEqual({
      text: "CodexNest = кодекс нест : 2.5",
      added: 0,
      updated: 1,
      entries: 1,
    });
  });

  it("handles empty existing vocabulary cleanly", () => {
    expect(mergeTranscriptionVocabulary("", "Vite = вайт\nVitest")).toEqual({
      text: "Vite = вайт\nVitest",
      added: 2,
      updated: 0,
      entries: 2,
    });
  });

  it("validates merge request payloads", () => {
    expect(extractTranscriptionVocabularyMergeText({ text: "CodexNest" })).toBe("CodexNest");
    expect(
      extractTranscriptionVocabularyMergeText({ entries: ["CodexNest = кодекс нест", "Vite"] }),
    ).toBe("CodexNest = кодекс нест\nVite");
    expect(extractTranscriptionVocabularyMergeText({ text: "A", entries: ["B"] })).toBe("A\nB");
    expect(extractTranscriptionVocabularyMergeText(null)).toBeNull();
    expect(extractTranscriptionVocabularyMergeText({})).toBeNull();
    expect(extractTranscriptionVocabularyMergeText({ text: "   \n# comment" })).toBeNull();
    expect(extractTranscriptionVocabularyMergeText({ entries: [] })).toBeNull();
    expect(extractTranscriptionVocabularyMergeText({ entries: [123] })).toBeNull();
    expect(extractTranscriptionVocabularyMergeText({ text: 42 })).toBeNull();
  });
});
