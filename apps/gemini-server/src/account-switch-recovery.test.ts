import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_CONTINUATION_MESSAGE,
  QUOTA_CONTINUATION_MESSAGE,
} from "../../claude-server/src/quota-recovery";
import type { AcpClient } from "./acp";
import { paths } from "./config";
import { Engine, type EngineOptions } from "./engine";
import type { GeminiUsageDetails } from "./rate-limits";

class RecoveryFakeAcp extends EventEmitter {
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
  private nextSession = 0;

  constructor(readonly accountId: string) {
    super();
  }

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
      sessionId: params.sessionId ?? `native-session-${++this.nextSession}`,
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-carbon",
          options: [{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
        },
      ],
    });
  }

  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }

  update(update: any, sessionId?: string) {
    this.emit("notification", "session/update", {
      sessionId: sessionId ?? this.pending.at(-1)?.sessionId ?? "native-session-1",
      update,
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("disconnected");
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupMultiAccount(
  options: {
    now?: number;
    rootWorkingAcp?: boolean;
    rootIdleReleaseMs?: number;
    readUsage?: (profileId: string, email: string | null) => Promise<GeminiUsageDetails>;
    canRefresh?: (accountId: string) => boolean;
  } = {},
) {
  const now = options.now ?? 1_800_000_000_000;
  const root = await mkdtemp(join(tmpdir(), "gemininest-recovery-"));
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

  const fakes = new Map<string, RecoveryFakeAcp[]>();
  const latestFake = (accountId: string) => fakes.get(accountId)?.at(-1);

  const engineOptions: EngineOptions = {
    pollRateLimits: false,
    pollModels: false,
    ...(options.rootIdleReleaseMs !== undefined
      ? { rootIdleReleaseMs: options.rootIdleReleaseMs }
      : {}),
    accounts: {
      now: () => now,
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: `${token}@gmail.com`,
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      readUsage: async (profile) => {
        if (options.readUsage) return options.readUsage(profile.id, profile.email);
        return {
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: now + 4 * 60 * 60_000 },
          secondary: {
            usedPercent: 10,
            windowDurationMins: 10_080,
            resetsAt: now + 5 * 24 * 60 * 60_000,
          },
        };
      },
      ...(options.canRefresh ? { canRefresh: options.canRefresh } : {}),
    },
  };

  const engine = new Engine(
    config,
    (connection) => {
      const fake = new RecoveryFakeAcp(connection.accountId);
      const list = fakes.get(connection.accountId) ?? [];
      list.push(fake);
      fakes.set(connection.accountId, list);
      return fake as unknown as AcpClient;
    },
    engineOptions,
  );
  await engine.initialize();
  cleanups.push(() => engine.close());

  await engine.accounts.importRefreshToken({
    refreshToken: "acc1",
    proxy: { enabled: false, protocol: "http", value: "" },
  });
  await engine.accounts.importRefreshToken({
    refreshToken: "acc2",
    proxy: { enabled: false, protocol: "http", value: "" },
  });
  const [acc1, acc2] = engine.accounts.status().accounts;
  const project = await engine.addProject(root);
  const { thread } = await engine.createThread(project.id, "recovery-thread");

  return {
    root,
    config,
    now,
    engine,
    project,
    thread,
    acc1: acc1!,
    acc2: acc2!,
    fakes,
    latestFake,
  };
}

function extractCommandWaitMarker(promptParts: any[]): { wrapper: string; markerPath: string } {
  const hint = promptParts.find(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.includes("if ( "),
  )?.text as string | undefined;
  if (!hint) throw new Error("Missing command-wait hint in prompt");
  const wrapper = hint.split("\n").at(-1)!;
  const markerPath = /> '([^']+)'/.exec(wrapper)?.[1];
  if (!markerPath) throw new Error("Missing marker path in command-wait wrapper");
  return { wrapper, markerPath };
}

describe("Gemini account switch and quota recovery", () => {
  it("detects standalone end_turn quota warning, fails turn without completing worker, and auto-switches", async () => {
    const { engine, thread, acc1, acc2, latestFake, now } = await setupMultiAccount();
    const completions: Array<{ threadId: string; completed: boolean; id: string }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (threadId, turn) => {
        completions.push({ threadId, completed: turn.completed, id: turn.id });
      },
    );

    await engine.send(thread.id, { input: "Implement feature", clientMessageId: "m1" });
    const fake1 = latestFake(acc1.id)!;
    expect(fake1.pending).toHaveLength(1);

    fake1.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 132h10m0s.",
      },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    // Worker completion must NOT be reported as completed: true for the quota-stopped turn.
    await vi.waitFor(() => expect(completions).toHaveLength(1));
    expect(completions[0]!.completed).toBe(false);
    expect(engine.detail(thread.id).turns[0]?.status).toBe("failed");
    expect(engine.detail(thread.id).turns[0]?.items).toContainEqual(
      expect.objectContaining({ type: "error" }),
    );
    expect(engine.thread(thread.id).quotaRecovery).toMatchObject({
      failedAccountId: acc1.id,
      reason: "quota",
      confirmed: true,
      failedResetAt: now + (132 * 60 + 10) * 60_000,
    });

    // Engine automatically switches to acc2 and continues the same native session.
    await vi.waitFor(() => expect(latestFake(acc2.id)?.pending).toHaveLength(1));
    const fake2 = latestFake(acc2.id)!;
    expect(fake2.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);
    expect(engine.accounts.status().currentAccountId).toBe(acc2.id);

    fake2.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done on account 2." },
    });
    fake2.pending[0]!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(completions).toHaveLength(2);
    expect(completions[1]!.completed).toBe(true);
  });

  it("detects standalone end_turn authentication warning, invalidates auth, and switches with AUTH_CONTINUATION_MESSAGE", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount();
    await engine.send(thread.id, { input: "Check auth", clientMessageId: "m-auth" });
    const fake1 = latestFake(acc1.id)!;
    fake1.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ OAuth token has expired. Please re-authenticate.",
      },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(latestFake(acc2.id)?.pending).toHaveLength(1));
    expect(latestFake(acc2.id)!.pending[0]!.promptText).toBe(AUTH_CONTINUATION_MESSAGE);
    expect(engine.accounts.status().accounts.find((a) => a.id === acc1.id)?.authenticated).toBe(
      false,
    );
  });

  it("does not misclassify an ordinary agent reply quoting Individual quota reached", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount();
    const completions: Array<{ completed: boolean }> = [];
    engine.setWorkerSummaryProvider(
      () => ({
        workerSession: { workerId: "w1", name: "Backend", role: "Backend" },
        workerCompletionNotification: null,
      }),
      async (_threadId, turn) => {
        completions.push({ completed: turn.completed });
      },
    );

    await engine.send(thread.id, { input: "Explain the bug", clientMessageId: "m-quote" });
    const fake1 = latestFake(acc1.id)!;
    fake1.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: 'When quota runs out, Antigravity CLI returns "⚠ Individual quota reached. Resets in 132h10m0s." as a regular message.',
      },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.detail(thread.id).turns[0]?.status).toBe("completed");
    expect(engine.thread(thread.id).quotaRecovery).toBeUndefined();
    expect(completions).toEqual([{ completed: true }]);
    expect(latestFake(acc2.id)).toBeUndefined();
    expect(engine.accounts.status().currentAccountId).toBe(acc1.id);
  });

  it("preserves armed commandWait on end_turn quota warning, switches account, and routes follow-ups and exit continuation to the new account", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount();
    await engine.send(thread.id, { input: "Run long build", clientMessageId: "m-wait" });
    const fake1 = latestFake(acc1.id)!;
    const { wrapper, markerPath } = extractCommandWaitMarker(fake1.pending[0]!.promptParts);
    const commandLine = wrapper.replace("YOUR_COMMAND", "sleep 10");

    fake1.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: commandLine, toolSummary: "Long build" },
    });
    fake1.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h12m.",
      },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    // commandWait stays armed on acc1 while currentAccountId rotates to acc2.
    await vi.waitFor(() => expect(engine.accounts.status().currentAccountId).toBe(acc2.id));
    expect(engine.thread(thread.id).commandWait).toMatchObject({
      toolCallId: "cmd-1",
      accountId: acc1.id,
      expiresAt: expect.any(Number),
    });
    expect(engine.summary(thread.id).state).toBe("running");
    expect(engine.detail(thread.id).turns[0]?.status).toBe("completed");
    expect(engine.detail(thread.id).turns[0]?.backgroundCommand?.state).toBe("waiting");
    expect(fake1.closed).toBe(false);
    expect(engine.isAccountBusy(acc1.id)).toBe(true);

    // A new user message sent while waiting goes to acc2, keeping acc1 alive.
    await engine.send(thread.id, { input: "Status check", clientMessageId: "m-status" });
    const fake2 = latestFake(acc2.id)!;
    expect(fake2.pending).toHaveLength(1);
    expect(fake2.pending[0]!.promptText).toBe("Status check");
    expect(fake1.closed).toBe(false);
    fake2.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.activeCount).toBe(0));
    expect(engine.summary(thread.id).state).toBe("running");
    expect(engine.isAccountBusy(acc1.id)).toBe(true);

    // Background command exits -> exit continuation goes to acc2.
    await writeFile(markerPath, "0\n");
    await vi.waitFor(() => expect(fake2.pending).toHaveLength(2), { timeout: 3_000 });
    expect(fake2.pending[1]!.promptText).toContain(
      'Background command "Long build" exited with status 0.',
    );
    expect(engine.thread(thread.id).commandWait).toBeUndefined();
    expect(engine.isAccountBusy(acc1.id)).toBe(false);

    fake2.pending[1]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("decouples target account from commandWait while keeping old root ACP alive until completion and scoping disconnect to owner", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount({
      rootWorkingAcp: true,
      rootIdleReleaseMs: 0,
    });
    await engine.accounts.setAutoSwitch(false);
    await engine.send(thread.id, { input: "Start bg task", clientMessageId: "m-bg" });
    const fake1 = latestFake(acc1.id)!;
    const { wrapper, markerPath } = extractCommandWaitMarker(fake1.pending[0]!.promptParts);
    const commandLine = wrapper.replace("YOUR_COMMAND", "sleep 10");

    fake1.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-root",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: commandLine, toolSummary: "Root bg task" },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.thread(thread.id).commandWait?.expiresAt).toBeDefined());
    expect(fake1.closed).toBe(false);
    expect(engine.isAccountBusy(acc1.id)).toBe(true);

    // Manually switch to acc2 while commandWait is waiting on acc1.
    await engine.accounts.select(acc2.id);

    // New user message routes to acc2; acc1 stays alive and busy; acc2 releases after finishing.
    await engine.send(thread.id, { input: "Work on acc2", clientMessageId: "m-acc2" });
    const fake2 = latestFake(acc2.id)!;
    expect(fake2.pending).toHaveLength(1);
    expect(fake2.pending[0]!.promptText).toContain("Work on acc2");
    expect(fake1.closed).toBe(false);

    fake2.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(fake2.closed).toBe(true));
    // Closing acc2's idle root ACP must NOT discard acc1's running commandWait!
    expect(engine.thread(thread.id).commandWait?.accountId).toBe(acc1.id);
    expect(fake1.closed).toBe(false);
    expect(engine.isAccountBusy(acc1.id)).toBe(true);

    // Command exits -> continuation runs on acc2 and then releases idle acc1!
    await writeFile(markerPath, "0\n");
    await vi.waitFor(
      () => {
        const currentFake2 = latestFake(acc2.id);
        expect(currentFake2 && currentFake2 !== fake2 && currentFake2.pending.length === 1).toBe(
          true,
        );
      },
      { timeout: 3_000 },
    );
    const fake2Next = latestFake(acc2.id)!;
    expect(fake2Next.pending[0]!.promptText).toContain(
      'Background command "Root bg task" exited with status 0.',
    );
    await vi.waitFor(() => expect(fake1.closed).toBe(true));
    expect(engine.isAccountBusy(acc1.id)).toBe(false);

    fake2Next.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("discards commandWait when its owning account disconnects even after thread.accountId moved to another account", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount();
    await engine.accounts.setAutoSwitch(false);
    await engine.send(thread.id, { input: "Start bg", clientMessageId: "m-disc" });
    const fake1 = latestFake(acc1.id)!;
    const { wrapper } = extractCommandWaitMarker(fake1.pending[0]!.promptParts);

    fake1.update({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-disc",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: wrapper.replace("YOUR_COMMAND", "sleep 10"), toolSummary: "BG" },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.thread(thread.id).commandWait?.expiresAt).toBeDefined());

    await engine.accounts.select(acc2.id);
    await engine.send(thread.id, { input: "Check", clientMessageId: "m-check" });
    const fake2 = latestFake(acc2.id)!;
    fake2.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.thread(thread.id).accountId).toBe(acc2.id));

    // Disconnecting acc2 must NOT cancel acc1's wait.
    fake2.close();
    expect(engine.thread(thread.id).commandWait?.accountId).toBe(acc1.id);

    // Disconnecting acc1 (the owner) MUST cancel the wait with reason: disconnected.
    fake1.close();
    expect(engine.thread(thread.id).commandWait).toBeUndefined();
    expect(engine.detail(thread.id).turns[0]?.backgroundCommand).toMatchObject({
      state: "cancelled",
      reason: "disconnected",
    });
    expect(engine.summary(thread.id).state).toBe("interrupted");
  });

  it("resumes a quota-stopped session on manual accounts.select() when autoSwitch is false, without resuming on failedAccountId or duplicating", async () => {
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount();
    await engine.accounts.setAutoSwitch(false);

    await engine.send(thread.id, { input: "Do work", clientMessageId: "m-manual" });
    const fake1 = latestFake(acc1.id)!;
    fake1.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 30m5s.",
      },
    });
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });

    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("failed"));
    expect(engine.thread(thread.id).quotaRecovery).toMatchObject({
      failedAccountId: acc1.id,
      state: "waiting",
      confirmed: true,
    });
    expect(latestFake(acc2.id)).toBeUndefined();

    // Selecting the same failed account must NOT resume.
    await engine.accounts.select(acc1.id);
    expect(fake1.pending).toHaveLength(1);
    expect(engine.thread(thread.id).quotaRecovery?.state).toBe("waiting");

    // Selecting another account automatically resumes the waiting session.
    await engine.accounts.select(acc2.id);
    await vi.waitFor(() => expect(latestFake(acc2.id)?.pending).toHaveLength(1));
    const fake2 = latestFake(acc2.id)!;
    expect(fake2.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);
    expect(engine.thread(thread.id).quotaRecovery?.state).toBe("continued");

    // Repeated select/refresh events must NOT duplicate the continuation.
    await engine.accounts.select(acc2.id);
    await engine.accounts.refresh(acc2.id);
    expect(fake2.pending).toHaveLength(1);

    fake2.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("keeps quotaRecovery waiting when autoSwitch is turned off mid-probe and immediately resumes on manual select without blocking on old account", async () => {
    const blockedUsage = Promise.withResolvers<GeminiUsageDetails>();
    cleanups.push(async () => blockedUsage.resolve({ primary: null, secondary: null }));
    const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount({
      readUsage: async (profileId) => {
        if (profileId === acc1.id) return blockedUsage.promise;
        return { primary: null, secondary: null };
      },
    });

    await engine.send(thread.id, { input: "Hit quota", clientMessageId: "m-blocked" });
    const fake1 = latestFake(acc1.id)!;
    // Unconfirmed reject triggers confirmQuotaExhausted(acc1) which hangs on blockedUsage.
    fake1.pending[0]!.reject(new Error("RESOURCE_EXHAUSTED: 5-hour quota exceeded"));

    await vi.waitFor(() => expect(engine.thread(thread.id).quotaRecovery?.state).toBe("pending"));

    // Turning off autoSwitch must convert pending -> waiting (NOT cancelled!).
    await engine.accounts.setAutoSwitch(false);
    expect(engine.thread(thread.id).quotaRecovery?.state).toBe("waiting");

    // Manual select of acc2 resumes immediately even while acc1's confirmQuotaExhausted is still blocked!
    await engine.accounts.select(acc2.id);
    await vi.waitFor(() => expect(latestFake(acc2.id)?.pending).toHaveLength(1));
    expect(latestFake(acc2.id)!.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);

    // Unblock old probe afterwards and verify it does not interfere or duplicate.
    blockedUsage.resolve({
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_003_600_000 },
      secondary: null,
    });
    latestFake(acc2.id)!.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(latestFake(acc2.id)!.pending).toHaveLength(1);
  });

  it("cancels waiting quotaRecovery on explicit cancel, archive, or new user message", async () => {
    const { engine, project, acc1, acc2, latestFake } = await setupMultiAccount();
    await engine.accounts.setAutoSwitch(false);

    const makeWaitingThread = async (tag: string) => {
      const { thread } = await engine.createThread(project.id, tag);
      await engine.send(thread.id, { input: `task ${tag}`, clientMessageId: `msg-${tag}` });
      const fake1 = latestFake(acc1.id)!;
      const pending = fake1.pending.at(-1)!;
      fake1.update(
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "⚠ Individual quota reached. Resets in 2h." },
        },
        pending.sessionId,
      );
      pending.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(engine.thread(thread.id).quotaRecovery?.state).toBe("waiting"));
      return thread;
    };

    const tCancel = await makeWaitingThread("cancel");
    const tArchive = await makeWaitingThread("archive");
    const tNewMsg = await makeWaitingThread("newmsg");

    await engine.cancel(tCancel.id);
    expect(engine.thread(tCancel.id).quotaRecovery?.state).toBe("cancelled");

    await engine.patchThread(tArchive.id, { archived: true });
    expect(engine.thread(tArchive.id).quotaRecovery?.state).toBe("cancelled");

    await engine.send(tNewMsg.id, { input: "manual follow up", clientMessageId: "manual-next" });
    expect(engine.thread(tNewMsg.id).quotaRecovery?.state).toBe("cancelled");
    latestFake(acc1.id)!.pending.at(-1)!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(tNewMsg.id).state).toBe("completed"));

    // Selecting acc2 must NOT resume any of the cancelled threads.
    await engine.accounts.select(acc2.id);
    expect(latestFake(acc2.id)).toBeUndefined();
  });

  it.each(["refreshError", "below100", "skippedRefresh"] as const)(
    "does not cancel confirmed quota recovery when /usage returns %s",
    async (mode) => {
      const now = 1_800_000_000_000;
      const { engine, thread, acc1, acc2, latestFake } = await setupMultiAccount({
        now,
        canRefresh: mode === "skippedRefresh" ? (id) => id !== acc1.id : undefined,
        readUsage: async (profileId) => {
          if (profileId === acc1.id) {
            if (mode === "refreshError") throw new Error("usage unavailable");
            // Aggregate bucket still shows <100% and even an earlier 5h reset than acc2!
            return {
              primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: now + 30 * 60_000 },
              secondary: {
                usedPercent: 20,
                windowDurationMins: 10_080,
                resetsAt: now + 5 * 24 * 60 * 60_000,
              },
            };
          }
          return {
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: now + 4 * 60 * 60_000 },
            secondary: {
              usedPercent: 10,
              windowDurationMins: 10_080,
              resetsAt: now + 5 * 24 * 60 * 60_000,
            },
          };
        },
      });

      await engine.send(thread.id, { input: `Confirmed ${mode}`, clientMessageId: `m-${mode}` });
      const fake1 = latestFake(acc1.id)!;
      fake1.update({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h12m.",
        },
      });
      fake1.pending[0]!.resolve({ stopReason: "end_turn" });

      await vi.waitFor(() => expect(latestFake(acc2.id)?.pending).toHaveLength(1));
      expect(latestFake(acc2.id)!.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);
      expect(engine.accounts.status().currentAccountId).toBe(acc2.id);
      expect(engine.thread(thread.id).quotaRecovery?.state).toBe("continued");

      // Refreshing accounts afterward must not bounce currentAccountId back to exhausted acc1.
      await engine.accounts.refresh();
      expect(engine.accounts.status().currentAccountId).toBe(acc2.id);

      latestFake(acc2.id)!.pending[0]!.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    },
  );
});
