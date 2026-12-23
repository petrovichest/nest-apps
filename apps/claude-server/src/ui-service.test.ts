import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  AUTO_FINISH_INACTIVITY_MS,
  AUTO_FINISH_INTERVAL_MS,
  type ClaudeAccountsStatus,
  type ServerFrame,
} from "@codexnest/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config";
import type { SessionManager } from "./manager";
import type { RunnerConnection } from "./rpc";
import {
  AppError,
  type ClaudePermissionMode,
  type CommandReceipt,
  type PendingRequest,
  type RunnerDescriptor,
  type RunnerEvent,
  type RunnerAttachment,
  type RunnerSnapshot,
} from "./types";
import { UiService, commandId } from "./ui-service";
import { boardThreadState } from "./kanban";
import { subagentThreadId } from "./types";
import { parseClaudeUsage } from "./rate-limits";
import type { UiData } from "./ui-store";
import type { ClaudeLaunchAccount } from "./accounts";

type Delivery = {
  sessionId: string;
  requestId: string;
  cwd: string;
  prompt: string;
  files?: RunnerAttachment[];
  images?: RunnerAttachment[];
  permissionMode?: ClaudePermissionMode;
  model?: string;
  effort?: string;
  endpoint?: string | null;
};
class FakeAccounts extends EventEmitter {
  readonly invalidateAuth = vi.fn(async () => {});
  readonly accountActivityChanged = vi.fn();
  autoSwitch = true;
  available = true;
  currentAccountId: string | null = "a";
  accountsList: ClaudeAccountsStatus["accounts"] = [
    {
      id: "a",
      email: "a@example.com",
      plan: "max",
      authenticated: true,
      proxy: {
        enabled: false,
        protocol: "http",
        host: null,
        port: null,
        username: null,
        hasPassword: false,
      },
      rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
      connectionError: null,
    },
  ];
  readonly confirm = vi.fn(async () => true);
  selected: ClaudeLaunchAccount = { accountId: "a", configDir: "/native", proxy: null };
  async launchAccount(accountId?: string): Promise<ClaudeLaunchAccount> {
    if (accountId && accountId !== this.selected.accountId)
      return { accountId, configDir: `/accounts/${accountId}`, proxy: null };
    return this.selected;
  }
  status(): ClaudeAccountsStatus {
    return {
      cliVersion: "fake",
      autoSwitch: this.autoSwitch,
      warmLimits: false,
      currentAccountId: this.currentAccountId,
      accounts: this.accountsList,
    };
  }
  accountIdForConfigDir(): string {
    return "a";
  }
  confirmQuotaExhausted(): Promise<boolean> {
    return this.confirm();
  }
  async refresh(): Promise<void> {
    this.emit("changed", this.status());
  }
}
class FakeConnection extends EventEmitter {
  closed = false;
  constructor(private readonly snapshot: () => RunnerSnapshot) {
    super();
  }
  async request(method: string): Promise<unknown> {
    if (method !== "subscribe") throw new Error(`Unexpected RPC ${method}`);
    this.emit("message", { type: "snapshot", snapshot: structuredClone(this.snapshot()) });
    return { sequence: this.snapshot().sequence };
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.emit("close");
    }
  }
}

/** Never invokes a CLI, starts a service, or uses the installed application's state. */
class FakeManager {
  accepting = false;
  accounts?: FakeAccounts;
  readonly recoveries: Array<{
    id: string;
    continuationId: string;
    failedRunnerInstanceId: string;
    targetAccountId?: string;
  }> = [];
  recoveryHook?: () => Promise<void>;
  readonly owners = new Map<string, RunnerSnapshot>();
  readonly savedOwners = new Map<string, RunnerSnapshot>();
  readonly stops: string[] = [];
  readonly connections = new Map<string, FakeConnection[]>();
  readonly external: Array<Record<string, unknown>> = [];
  readonly creates: Delivery[] = [];
  readonly sends: Delivery[] = [];
  readonly steers: Delivery[] = [];
  readonly commands: Array<{ id: string; method: string; params: Record<string, unknown> }> = [];
  readonly launcher = { active: async (id: string) => this.owners.has(id) };
  setWorkerMemorySessions(): void {}
  outcome: "completed" | "accepted" | "unknown" | "lostAck" | "lostAcceptedAck" | "lostUnknownAck" =
    "completed";
  constructor(readonly config: Config) {}
  async list(): Promise<unknown[]> {
    return [
      ...this.external,
      ...[...this.owners.values()].map((owner) => ({
        sessionId: owner.sessionId,
        cwd: owner.cwd,
        managed: true,
        state: owner.state,
      })),
    ];
  }
  async descriptor(id: string): Promise<RunnerDescriptor | undefined> {
    if (!this.owners.has(id)) return undefined;
    return {
      sessionId: id,
      cwd: this.owners.get(id)!.cwd,
      claudeBin: this.config.claudeBin,
      nodeBin: this.config.nodeBin,
      configDir: this.config.configDir,
      runnerPath: this.config.runnerPath,
      releasePath: this.config.releasePath,
      stateDirectory: join(this.config.stateDir, id),
      socketPath: join(this.config.runtimeDir, `${id}.sock`),
      resume: true,
      protocolVersion: 1,
    };
  }
  async create(input: Delivery): Promise<CommandReceipt> {
    this.creates.push(input);
    return this.deliver(input);
  }
  async send(
    id: string,
    requestId: string,
    prompt: string,
    content?: Pick<Delivery, "files" | "images">,
    launch?: Pick<Delivery, "permissionMode" | "model" | "effort" | "endpoint">,
  ): Promise<CommandReceipt> {
    const delivery = {
      sessionId: id,
      requestId,
      prompt,
      cwd: this.owners.get(id)?.cwd ?? this.config.stateDir,
      ...content,
      ...launch,
    };
    this.sends.push(delivery);
    if (["running", "waiting"].includes(this.owners.get(id)?.state ?? ""))
      throw new AppError("conflict", "Native session is busy", 409);
    return this.deliver(delivery);
  }
  async steer(
    id: string,
    requestId: string,
    prompt: string,
    content?: Pick<Delivery, "files" | "images">,
  ): Promise<CommandReceipt> {
    const delivery = {
      sessionId: id,
      requestId,
      prompt,
      cwd: this.owners.get(id)!.cwd,
      ...content,
    };
    this.steers.push(delivery);
    return this.deliver(delivery, "steer");
  }
  private deliver(input: Delivery, kind: "send" | "steer" = "send"): CommandReceipt {
    const owner = this.owners.get(input.sessionId) ?? snapshot(input.sessionId, input.cwd);
    const receipt: CommandReceipt = {
      requestId: input.requestId,
      kind,
      fingerprint: `native-${input.requestId}`,
      status:
        this.outcome === "unknown" || this.outcome === "lostUnknownAck"
          ? "unknown"
          : this.outcome === "accepted" || this.outcome === "lostAcceptedAck"
            ? "accepted"
            : "completed",
    };
    owner.commands.push(receipt);
    owner.state = receipt.status === "unknown" ? "failed" : "running";
    const user = {
      type: "user",
      uuid: input.requestId,
      message: { role: "user", content: input.prompt },
    };
    if (receipt.status === "completed")
      owner.currentEvents = kind === "steer" ? [...owner.currentEvents, user] : [user];
    if (input.permissionMode) owner.permissionMode = input.permissionMode;
    this.owners.set(input.sessionId, owner);
    if (
      this.outcome === "lostAck" ||
      this.outcome === "lostAcceptedAck" ||
      this.outcome === "lostUnknownAck"
    )
      throw new AppError("unavailable", "Owner response disconnected", 503);
    return receipt;
  }
  async snapshot(id: string): Promise<RunnerSnapshot> {
    const owner = this.owners.get(id);
    if (!owner) throw new AppError("not_found", "No owner", 404);
    return structuredClone(owner);
  }
  async savedSnapshot(id: string): Promise<RunnerSnapshot | undefined> {
    const owner = this.owners.get(id) ?? this.savedOwners.get(id);
    return owner ? structuredClone(owner) : undefined;
  }
  async stop(id: string): Promise<void> {
    this.stops.push(id);
    const owner = this.owners.get(id);
    if (owner) this.savedOwners.set(id, { ...structuredClone(owner), state: "closed" });
    this.owners.delete(id);
    for (const connection of this.connections.get(id) ?? []) connection.close();
  }
  async recoverQuota(
    id: string,
    recovery: {
      continuationId: string;
      failedRunnerInstanceId: string;
      failedAccountId?: string;
    },
    allowed: () => boolean,
    options?: { targetAccountId?: string },
  ) {
    this.recoveries.push({ id, ...recovery, targetAccountId: options?.targetAccountId });
    await this.recoveryHook?.();
    if (!allowed() || !this.accounts) return { state: "cancelled" as const };
    if (options?.targetAccountId) {
      if (recovery.failedAccountId && options.targetAccountId === recovery.failedAccountId)
        return { state: "waiting" as const };
    } else {
      if (!this.accounts.autoSwitch) return { state: "waiting" as const };
      if (!this.accounts.available) return { state: "waiting" as const };
    }
    const owner = this.owners.get(id)!;
    const receipt: CommandReceipt = {
      requestId: recovery.continuationId,
      kind: "send",
      fingerprint: "continuation",
      status: "completed",
    };
    if (!owner.commands.some((item) => item.requestId === recovery.continuationId)) {
      owner.runnerInstanceId = randomUUID();
      if (options?.targetAccountId) owner.accountId = options.targetAccountId;
      owner.state = "running";
      owner.awaitingResult = true;
      owner.commands.push(receipt);
      owner.currentEvents = [];
      delete owner.quotaFailure;
    }
    return { state: "continued" as const, receipt };
  }
  async subscribe(id: string): Promise<RunnerConnection> {
    if (!this.owners.has(id)) throw new AppError("not_found", "No owner", 404);
    const connection = new FakeConnection(() => this.owners.get(id)!);
    this.connections.set(id, [...(this.connections.get(id) ?? []), connection]);
    return connection as unknown as RunnerConnection;
  }
  async command(
    id: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<CommandReceipt> {
    this.commands.push({ id, method, params });
    const owner = this.owners.get(id);
    if (owner && method === "setPermissionMode")
      owner.permissionMode = params.permissionMode as ClaudePermissionMode;
    if (owner && method === "respond") {
      owner.pendingRequests = owner.pendingRequests.filter(
        (request) => request.requestId !== params.targetRequestId,
      );
      this.emit(id, "request.cancelled", { requestId: params.targetRequestId });
    }
    if (method === "release") this.owners.delete(id);
    return {
      requestId: String(params.requestId),
      kind: method as CommandReceipt["kind"],
      fingerprint: "control",
      status: "completed",
    };
  }
  emit(id: string, kind: RunnerEvent["kind"], data: unknown): void {
    const owner = this.owners.get(id)!;
    if (kind === "state") {
      const state = data as { state: RunnerSnapshot["state"]; awaitingResult?: boolean };
      owner.state = state.state;
      if (typeof state.awaitingResult === "boolean") owner.awaitingResult = state.awaitingResult;
    }
    if (kind === "native" && (data as { type?: string }).type === "result")
      owner.awaitingResult = false;
    if (kind === "command") {
      const receipt = data as CommandReceipt;
      owner.commands = [
        ...owner.commands.filter((entry) => entry.requestId !== receipt.requestId),
        receipt,
      ];
    }
    const event: RunnerEvent = {
      sessionId: id,
      runnerInstanceId: owner.runnerInstanceId,
      sequence: ++owner.sequence,
      kind,
      data,
    };
    for (const connection of this.connections.get(id) ?? [])
      if (!connection.closed) connection.emit("message", { type: "event", event });
  }
}
function snapshot(id: string, cwd: string, pendingRequests: PendingRequest[] = []): RunnerSnapshot {
  return {
    sessionId: id,
    cwd,
    runnerInstanceId: randomUUID(),
    protocolVersion: 1,
    releasePath: "/test/release",
    claudeVersion: "test",
    runnerPid: 999999,
    state: pendingRequests.length ? "waiting" : "idle",
    sequence: 0,
    pendingRequests,
    currentEvents: [],
    commands: [],
    permissionMode: "bypassPermissions",
    capabilities: {
      contentBlocks: true,
      uploadedImages: true,
      setModel: true,
      setPermissionMode: true,
      steer: true,
      livePermissionMode: true,
    },
  };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
async function fixture() {
  const directory = await mkdtemp("/tmp/claude-ui-test-");
  const config: Config = {
    host: "127.0.0.1",
    port: 1,
    stateDir: join(directory, "state"),
    runtimeDir: join(directory, "runtime"),
    configDir: join(directory, "native"),
    claudeBin: "/fake/never-executed-claude",
    nodeBin: process.execPath,
    releasePath: "/test/release",
    runnerPath: "/test/release/runner.js",
    serverEnvFile: join(directory, "server.env"),
    token: "test-only-token",
    allowedOrigins: new Set(),
  };
  await mkdir(config.stateDir, { recursive: true });
  const manager = new FakeManager(config);
  const services: UiService[] = [];
  cleanup.push(async () => {
    for (const service of services) await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const start = async (permissionMode?: ClaudePermissionMode) => {
    const service = new UiService(manager as unknown as SessionManager);
    services.push(service);
    if (permissionMode) {
      await service.store.initialize();
      await service.store.update((data) => {
        data.permissionMode = permissionMode;
      });
      for (const owner of manager.owners.values()) owner.permissionMode = permissionMode;
    }
    await service.initialize({ probeModels: false });
    return service;
  };
  const reserve = async (service: UiService) => {
    const project = await service.createProject(directory);
    const result = await service.createThread(project.id, randomUUID());
    return result.thread.id;
  };
  return { directory, config, manager, start, reserve };
}
async function waitForQueue(service: UiService, id: string, count: number): Promise<void> {
  await expect.poll(() => service.thread(id).queue.length).toBe(count);
}

describe("Claude UI durable session facade", () => {
  it("persists a changed model catalog only once while reattaching owners", async () => {
    const { manager, directory, start, reserve } = await fixture();
    const service = await start();
    const ids = await Promise.all([reserve(service), reserve(service), reserve(service)]);
    const models = [{ value: "sonnet", displayName: "Sonnet", description: "" }];
    for (const id of ids)
      manager.owners.set(id, {
        ...snapshot(id, directory),
        supportedModels: structuredClone(models),
      });
    const update = vi.spyOn(service.store, "update");
    await service.attach(ids[0]!);
    await service.attach(ids[1]!);
    expect(update).toHaveBeenCalledTimes(1);
    expect(service.store.data.models).toEqual(models);
    const changed = [...models, { value: "opus", displayName: "Opus", description: "" }];
    manager.owners.get(ids[2]!)!.supportedModels = changed;
    await service.attach(ids[2]!);
    expect(update).toHaveBeenCalledTimes(2);
    expect(service.store.data.models).toEqual(changed);
  });
  it.each(["closed", "failed"] as const)(
    "repairs a %s owner across reloads without replaying its work",
    async (terminalState) => {
      const { manager, config, directory, start, reserve } = await fixture();
      const service = await start(),
        id = await reserve(service),
        turnId = randomUUID();
      const events = [
        { type: "user", uuid: turnId, message: { content: "Original task" } },
        {
          type: "assistant",
          message: { id: "partial", content: [{ type: "text", text: "Still working" }] },
        },
      ];
      const history = join(config.configDir, "projects", "crash");
      await mkdir(history, { recursive: true });
      await writeFile(
        join(history, `${id}.jsonl`),
        events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      );
      const owner = {
        ...snapshot(id, directory),
        state: "running" as const,
        awaitingResult: true,
        currentEvents: events,
      };
      manager.owners.set(id, owner);
      await service.attach(id);
      expect((await service.detail(id)).turns.at(-1)?.status).toBe("inProgress");
      manager.savedOwners.set(id, {
        ...owner,
        state: terminalState,
        awaitingResult: terminalState === "closed",
        interrupted: terminalState === "failed",
        currentEvents: [],
      });
      manager.owners.delete(id);
      for (const connection of manager.connections.get(id) ?? []) connection.close();
      await expect
        .poll(async () => (await service.detail(id)).turns.at(-1)?.status)
        .toBe("interrupted");
      expect(service.summary(id)).toMatchObject({ state: "interrupted", currentTurnId: null });
      expect(
        (await service.detail(id)).turns.at(-1)?.items.find((item) => item.type === "agentMessage"),
      ).toMatchObject({ phase: "commentary" });
      await service.interrupt(id);
      await service.interrupt(id);
      await service.close();
      manager.external.push({ sessionId: id, cwd: directory, managed: true, state: "unavailable" });
      const restarted = await start();
      expect((await restarted.refresh(id)).turns.at(-1)?.status).toBe("interrupted");
      expect(restarted.summary(id).currentTurnId).toBeNull();
      expect(manager.creates).toEqual([]);
      expect(manager.sends).toEqual([]);
      expect(manager.steers).toEqual([]);
      expect(manager.stops).toEqual([]);
    },
  );

  it("keeps a live turn intact when only its owner socket disconnects", async () => {
    const { manager, directory, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = {
      ...snapshot(id, directory),
      state: "running" as const,
      awaitingResult: true,
      currentEvents: [{ type: "user", uuid: randomUUID(), message: { content: "Long task" } }],
    };
    manager.owners.set(id, owner);
    await service.attach(id);
    for (const connection of manager.connections.get(id) ?? []) connection.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.detail(id)).turns.at(-1)?.status).toBe("inProgress");
    expect(service.thread(id).interruptedTurns).toBeUndefined();
    expect(manager.stops).toEqual([]);
  });

  it("settles a terminal owner state even when no native result arrives", async () => {
    const { manager, directory, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    manager.owners.set(id, {
      ...snapshot(id, directory),
      state: "running",
      awaitingResult: true,
      currentEvents: [{ type: "user", uuid: randomUUID(), message: { content: "Task" } }],
    });
    await service.attach(id);
    manager.emit(id, "state", { state: "closed", awaitingResult: true });
    await expect.poll(() => service.summary(id).currentTurnId).toBeNull();
    expect((await service.detail(id)).turns.at(-1)?.status).toBe("interrupted");
  });

  it("forces only the explicitly stopped session after fifteen seconds without a native result", async () => {
    const { manager, directory, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    manager.owners.set(id, {
      ...snapshot(id, directory),
      state: "running",
      awaitingResult: true,
      currentEvents: [{ type: "user", uuid: randomUUID(), message: { content: "Stuck task" } }],
    });
    await service.attach(id);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const stopping = service.interrupt(id);
      await vi.advanceTimersByTimeAsync(14_900);
      expect(manager.stops).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      await stopping;
      expect(manager.stops).toEqual([id]);
      expect(service.summary(id)).toMatchObject({ state: "interrupted", currentTurnId: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not force a session which returns its native interruption result during grace", async () => {
    const { manager, directory, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    manager.owners.set(id, {
      ...snapshot(id, directory),
      state: "running",
      awaitingResult: true,
      currentEvents: [{ type: "user", uuid: randomUUID(), message: { content: "Task" } }],
    });
    await service.attach(id);
    const stopping = service.interrupt(id);
    await expect
      .poll(() => manager.commands.some((command) => command.method === "interrupt"))
      .toBe(true);
    manager.emit(id, "native", { type: "result", subtype: "interrupted" });
    manager.emit(id, "state", { state: "interrupted", awaitingResult: false });
    await stopping;
    expect(manager.stops).toEqual([]);
    expect(service.summary(id).currentTurnId).toBeNull();
  });

  it("checks warm-up activity per account, including attention and unreleased results", async () => {
    const { manager, directory, start } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accepting = true;
    const id = randomUUID();
    const secondId = randomUUID();
    manager.owners.set(id, { ...snapshot(id, directory), accountId: "a" });
    manager.owners.set(secondId, {
      ...snapshot(secondId, directory),
      accountId: "b",
      state: "running",
      awaitingResult: true,
    });
    const service = await start("manual");
    const rpc = vi.spyOn(manager, "snapshot");
    expect(service.accountIdle("a")).toBe(true);
    expect(service.accountIdle("b")).toBe(false);

    manager.emit(id, "state", { state: "interrupted", awaitingResult: true });
    await expect.poll(() => service.accountIdle("a")).toBe(false);
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => service.accountIdle("a")).toBe(true);
    const requestId = randomUUID();
    manager.emit(id, "request", { requestId, kind: "toolApproval", toolName: "Bash", input: {} });
    await expect.poll(() => service.accountIdle("a")).toBe(false);
    manager.emit(id, "request.cancelled", { requestId });
    await expect.poll(() => service.accountIdle("a")).toBe(true);
    expect(service.accountIdle("b")).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(manager.accounts.accountActivityChanged).toHaveBeenCalled();
  });

  it("blocks warming disconnected accounts until their owner is observed again", async () => {
    const { manager, directory, start } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accepting = true;
    const id = randomUUID();
    manager.owners.set(id, { ...snapshot(id, directory), accountId: "a" });
    const service = await start();
    expect(service.accountIdle("a")).toBe(true);
    manager.connections.get(id)!.at(-1)!.close();
    expect(service.accountIdle("a")).toBe(false);
    expect(service.accountIdle("b")).toBe(true);
    await service.attach(id);
    expect(service.accountIdle("a")).toBe(true);
    const activityChanges = manager.accounts.accountActivityChanged.mock.calls.length;
    manager.emit(id, "state", { state: "closed", awaitingResult: false });
    await expect
      .poll(() => manager.accounts!.accountActivityChanged.mock.calls.length)
      .toBeGreaterThan(activityChanges);
    manager.connections.get(id)!.at(-1)!.close();
    expect(service.accountIdle("a")).toBe(true);
  });

  it("releases a dead owner's account for warm-ups when its last turn already ended", async () => {
    const { manager, directory, start } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accepting = true;
    const id = randomUUID();
    manager.savedOwners.set(id, {
      ...snapshot(id, directory),
      accountId: "b",
      state: "interrupted",
    });
    manager.external.push({ sessionId: id, cwd: directory, managed: true, state: "unavailable" });
    vi.spyOn(manager, "descriptor").mockImplementation(async (sessionId) =>
      sessionId === id
        ? ({ sessionId, cwd: directory, configDir: "/b", accountId: "b" } as RunnerDescriptor)
        : undefined,
    );
    const service = await start();
    expect(service.accountIdle("b")).toBe(true);
    expect(manager.stops).toEqual([]);
  });

  it("never shows the board a new session as finished while its first turn starts", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start();
    const id = await reserve(service);
    const states: Array<{ state: string; board: string }> = [];
    service.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted")
        states.push({
          state: frame.event.thread.state,
          board: boardThreadState(frame.event.thread),
        });
    });
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Classify", images: [] });
    await waitForQueue(service, id, 0);
    await expect.poll(() => service.summary(id).state).toBe("running");
    // The message is accepted before the runner attaches: the summary looks finished then.
    expect(states.map((item) => item.state)).toContain("completed");
    expect(states.map((item) => item.board)).not.toContain("completed");
  });
  it("keeps the selected account free for a queued message before its owner starts", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    const service = await start();
    const id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Queued work", images: [] });
    manager.accepting = true;
    expect(service.accountIdle("a")).toBe(false);
    expect(service.accountIdle("b")).toBe(true);
  });

  it("renames a new session with the generated title from the configured title model", async () => {
    const { manager, reserve } = await fixture();
    manager.accepting = true;
    const generate = vi.fn(async () => "Fix session titles");
    const service = new UiService(manager as unknown as SessionManager, generate);
    await service.initialize({ probeModels: false });
    await service.store.update((data) => {
      data.taskDefaults = { titleModel: "sonnet" };
    });
    const id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Fix titles", images: [] });
    await expect.poll(() => service.summary(id).title).toBe("Fix session titles");
    expect(generate).toHaveBeenCalledWith("Fix titles", "sonnet", [], undefined);
    await service.close();
  });
  it("titles a session by its pasted text when the first message has no typed text", async () => {
    const { manager, reserve } = await fixture();
    let finish!: (title: string) => void;
    const generate = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const service = new UiService(manager as unknown as SessionManager, generate);
    await service.initialize({ probeModels: false });
    const id = await reserve(service);
    const pasted = "\n\nI want to check one idea.\n  Analyze   the deals.";
    await service.enqueue(id, {
      clientMessageId: randomUUID(),
      input: "",
      pasteBlocks: [{ id: "paste", text: pasted }],
    });
    expect(service.summary(id).title).toBe("I want to check one idea. Analyze the deals.");
    expect(generate).toHaveBeenCalledWith(`Pasted text 1:\n${pasted}`, undefined, [], undefined);
    finish("Idea analysis");
    await expect.poll(() => service.summary(id).title).toBe("Idea analysis");
    await service.close();
  });
  it("generates the title from the typed text, files, pasted text and images together", async () => {
    const { manager, reserve } = await fixture();
    const generate = vi.fn(async () => "Build failure");
    const service = new UiService(manager as unknown as SessionManager, generate);
    await service.initialize({ probeModels: false });
    const id = await reserve(service);
    const file = await service.attachments.save(
      id,
      "report.pdf",
      "application/pdf",
      Readable.from("report"),
    );
    const image = "data:image/png;base64,aW1hZ2U=";
    await service.enqueue(id, {
      clientMessageId: randomUUID(),
      input: "Why does this fail?",
      pasteBlocks: [{ id: "log", text: "TS2304: Cannot find name" }],
      images: [image],
      files: [file],
    });
    expect(service.summary(id).title).toBe("Why does this fail?");
    expect(generate).toHaveBeenCalledWith(
      `Why does this fail?\n\nAttached files: ${file.name}\n\nPasted text 1:\nTS2304: Cannot find name`,
      undefined,
      [image],
      undefined,
    );
    await expect.poll(() => service.summary(id).title).toBe("Build failure");
    await service.close();
  });
  it("titles an attachments-only session by its images and keeps the generic title on failure", async () => {
    const { manager, reserve } = await fixture();
    const generate = vi
      .fn<(text: string, model?: string, images?: readonly string[]) => Promise<string>>()
      .mockResolvedValueOnce("Screenshot review")
      .mockRejectedValueOnce(new Error("unavailable"));
    const service = new UiService(manager as unknown as SessionManager, generate);
    await service.initialize({ probeModels: false });
    const image = "data:image/png;base64,aW1hZ2U=";
    const first = await reserve(service);
    await service.enqueue(first, { clientMessageId: randomUUID(), input: "", images: [image] });
    expect(service.summary(first).title).toBe("Вложения");
    expect(generate).toHaveBeenCalledWith("", undefined, [image], undefined);
    await expect.poll(() => service.summary(first).title).toBe("Screenshot review");
    const second = await reserve(service);
    await service.enqueue(second, { clientMessageId: randomUUID(), input: "", images: [image] });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.summary(second).title).toBe("Вложения");
    await service.close();
  });
  it("applies the default reasoning effort to new sessions when the model supports it", async () => {
    const { manager, reserve } = await fixture();
    const service = new UiService(manager as unknown as SessionManager);
    await service.initialize({ probeModels: false });
    await service.store.update((data) => {
      data.models = [
        {
          value: "default",
          displayName: "Default",
          description: "",
          supportedEffortLevels: ["high", "max"],
        },
      ] as typeof data.models;
      data.taskDefaults = { reasoningEffort: "max" };
    });
    expect(service.thread(await reserve(service)).settings.reasoningEffort).toBe("max");
    await service.store.update((data) => {
      data.taskDefaults = { reasoningEffort: "xhigh" };
    });
    expect(service.thread(await reserve(service)).settings.reasoningEffort).toBeUndefined();
    await service.close();
  });
  it.each(["configuration and proxy", "native default configuration"])(
    "releases an idle owner when %s changes for the same account",
    async (change) => {
      const { manager, start, reserve } = await fixture();
      manager.accounts = new FakeAccounts();
      manager.accounts.selected.configDir = manager.config.configDir;
      manager.accounts.selected.proxy = undefined;
      manager.accepting = true;
      const service = await start(),
        id = await reserve(service);
      await service.enqueue(id, { clientMessageId: randomUUID(), input: "First task", images: [] });
      await waitForQueue(service, id, 0);
      manager.emit(id, "native", { type: "result", is_error: false });
      manager.emit(id, "state", { state: "idle", awaitingResult: false });
      await expect.poll(() => service.summary(id).state).toBe("completed");
      manager.accounts.selected =
        change === "native default configuration"
          ? { ...manager.accounts.selected, defaultConfig: true }
          : {
              accountId: "a",
              configDir: "/new/native/auth",
              proxy: {
                protocol: "https",
                host: "proxy.example",
                port: 443,
                url: "https://proxy.example:443",
              },
            };
      await service.enqueue(id, {
        clientMessageId: randomUUID(),
        input: "Second task",
        images: [],
      });
      await waitForQueue(service, id, 0);
      expect(manager.commands.filter((command) => command.method === "release")).toHaveLength(1);
      expect(manager.sends.map((delivery) => delivery.prompt)).toEqual(["Second task"]);
    },
  );
  it("reports how full the context is from native answers and sizes the window from the model", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "First task", images: [] });
    await waitForQueue(service, id, 0);
    expect(service.summary(id).contextUsage).toBeUndefined();
    const answer = (messageId: string, usage: Record<string, number>) => ({
      type: "assistant",
      uuid: randomUUID(),
      message: {
        id: messageId,
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: messageId }],
        usage,
      },
    });
    manager.emit(id, "native", answer("one", { input_tokens: 50_000, output_tokens: 1_000 }));
    await expect
      .poll(() => service.summary(id).contextUsage)
      .toEqual({ usedTokens: 51_000, windowTokens: 200_000 });
    await service.store.update((data) => {
      data.threads[id]!.settings.model = "sonnet[1m]";
    });
    expect(service.summary(id).contextUsage?.windowTokens).toBe(1_000_000);
    manager.emit(id, "native", {
      type: "result",
      is_error: false,
      modelUsage: { "claude-sonnet-5-5": { contextWindow: 400_000 } },
    });
    await expect.poll(() => service.summary(id).contextUsage?.windowTokens).toBe(400_000);
    manager.emit(id, "native", {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 51_000, post_tokens: 6_000 },
    });
    await expect.poll(() => service.summary(id).contextUsage?.usedTokens).toBeNull();
    expect(service.summary(id).contextUsage?.windowTokens).toBe(400_000);
  });
  it("reports estimated cumulative session cost from native usage, including subagents", async () => {
    const { manager, config, directory, start } = await fixture();
    config.openRouter = {
      keyFile: join(config.stateDir, "openrouter-key.json"),
      runtimeVersion: "2.1.289",
      endpoints: async () => [],
      models: [
        {
          id: "deepseek/flash",
          displayName: "Flash",
          description: "",
          isDefault: true,
          reasoningEfforts: [],
          serviceTiers: [],
          supportsPersonality: false,
          openRouter: {
            developer: "deepseek",
            inputPrice: 1,
            outputPrice: 2,
            cacheReadPrice: 0.1,
            cacheWritePrice: 1.25,
          },
        },
      ],
    };
    const id = randomUUID(),
      projectRoot = join(config.configDir, "projects", "test-project"),
      subagents = join(projectRoot, id, "subagents");
    await mkdir(subagents, { recursive: true });
    const user = { type: "user", uuid: randomUUID(), message: { content: "Go" } };
    const launch = {
      type: "assistant",
      uuid: randomUUID(),
      timestamp: 20,
      message: {
        id: "launch",
        content: [
          {
            type: "tool_use",
            id: "agent-tool",
            name: "Agent",
            input: { description: "Inspect repo", subagent_type: "Explore", prompt: "Look" },
          },
        ],
      },
    };
    const answer = (messageId: string, usage: Record<string, number>) => ({
      type: "assistant",
      uuid: messageId,
      timestamp: 30,
      message: {
        id: messageId,
        model: "deepseek/flash",
        content: [{ type: "text", text: messageId }],
        usage,
      },
    });
    const mainUsage = {
      input_tokens: 1_000,
      cache_creation_input_tokens: 2_000,
      cache_read_input_tokens: 3_000,
      output_tokens: 4_000,
    };
    await writeFile(
      join(projectRoot, `${id}.jsonl`),
      [user, launch, answer("main-1", mainUsage)].map((entry) => JSON.stringify(entry)).join("\n"),
    );
    await writeFile(
      join(subagents, "agent-a1.meta.json"),
      JSON.stringify({ agentType: "Explore", toolUseId: "agent-tool" }),
    );
    await writeFile(
      join(subagents, "agent-a1.jsonl"),
      JSON.stringify(answer("child-1", { input_tokens: 500, output_tokens: 100 })),
    );
    manager.owners.set(id, snapshot(id, directory));
    const service = await start();
    // Attaching the session backfills usage from its transcript and its subagents.
    const detail = await service.detail(id);
    expect(detail.summary.costUsage?.estimated).toBe(true);
    expect(detail.summary.costUsage?.usd).toBeCloseTo(0.0125, 10);
    expect(service.summary(subagentThreadId(id, "agent-tool")).costUsage?.usd).toBeCloseTo(
      0.0007,
      10,
    );
    manager.emit(id, "native", answer("main-2", { input_tokens: 100_000 }));
    await expect.poll(() => service.summary(id).costUsage?.usd).toBeCloseTo(0.1125, 10);
    // The transcript repeats this message for each content block; it must not bill twice.
    manager.emit(id, "native", answer("main-1", mainUsage));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.summary(id).costUsage?.usd).toBeCloseTo(0.1125, 10);
  });
  it("relaunches an idle owner at the next message after its browser binding changes", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "First task", images: [] });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", { type: "result", is_error: false });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => service.summary(id).state).toBe("completed");
    expect(service.snapshot().capabilities.browserIntegration).toBe(false);
    service.setBrowserStatusProvider(() => "connected");
    expect(service.snapshot().capabilities.browserIntegration).toBe(true);
    expect(service.summary(id).browserStatus).toBe("connected");
    await service.store.update((data) => {
      data.threads[id]!.browserEnabled = true;
      data.threads[id]!.browserBinding = {
        bindingId: "binding-1",
        instanceId: "extension",
        attachedAt: 1,
      };
    });
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Second task", images: [] });
    await waitForQueue(service, id, 0);
    expect(manager.commands.filter((command) => command.method === "release")).toHaveLength(1);
    expect(manager.sends.map((delivery) => delivery.prompt)).toEqual(["Second task"]);
  });
  it.each(["quota", "authentication"])(
    "recovers %s once and blocks later queued input until continuation",
    async (reason) => {
      const { manager, start, reserve } = await fixture();
      manager.accounts = new FakeAccounts();
      manager.accepting = true;
      const service = await start(),
        id = await reserve(service);
      await service.enqueue(id, {
        clientMessageId: randomUUID(),
        input: "Original task",
        images: [],
      });
      await waitForQueue(service, id, 0);
      manager.accounts.available = false;
      manager.emit(id, "native", {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "five_hour",
          resetsAt: Date.now() + 60_000,
        },
      });
      manager.emit(id, "native", {
        type: "assistant",
        error: reason === "authentication" ? "authentication_failed" : "rate_limit",
      });
      manager.emit(id, "native", { type: "result", is_error: true });
      manager.emit(id, "state", { state: "idle", awaitingResult: false });
      await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");
      if (reason === "authentication") {
        expect(manager.accounts.invalidateAuth).toHaveBeenCalled();
        expect(manager.accounts.confirm).not.toHaveBeenCalled();
        expect(service.thread(id).quotaRecovery?.reason).toBe("authentication");
      }
      const token = service.thread(id).quotaRecovery!.continuationId;
      await service.enqueue(id, {
        clientMessageId: randomUUID(),
        input: "Later user input",
        images: [],
      });
      expect(service.thread(id).queue).toHaveLength(1);
      expect(manager.sends).toHaveLength(0);
      manager.accounts.available = true;
      manager.accounts.emit("changed", manager.accounts.status());
      await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("continued");
      expect(manager.recoveries.map((item) => item.continuationId)).toEqual([token, token]);
      expect(manager.creates).toHaveLength(1);
      expect(manager.sends).toHaveLength(0);
      await service.refresh(id);
      expect(manager.recoveries).toHaveLength(2);
    },
  );

  it("marks an expired account and keeps waiting recovery with auto-switch off", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.autoSwitch = false;
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", { type: "assistant", error: "authentication_failed" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => manager.accounts!.invalidateAuth.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");
    expect(service.thread(id).quotaRecovery?.reason).toBe("authentication");
    expect(service.thread(id).quotaRecovery?.failedAccountId).toBe("a");
    expect(manager.recoveries).toHaveLength(0);
  });

  it("preserves the same recovery token across API restart and cancels quota waiting", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.available = false;
    manager.accepting = true;
    const first = await start(),
      id = await reserve(first);
    await first.enqueue(id, { clientMessageId: randomUUID(), input: "Original", images: [] });
    await waitForQueue(first, id, 0);
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => first.thread(id).quotaRecovery?.state).toBe("waiting");
    const token = first.thread(id).quotaRecovery!.continuationId;
    await first.close();
    const restarted = await start();
    await expect.poll(() => manager.recoveries.length).toBe(2);
    await expect.poll(() => restarted.thread(id).quotaRecovery?.state).toBe("waiting");
    expect(restarted.thread(id).quotaRecovery!.continuationId).toBe(token);
    await restarted.interrupt(id);
    expect(restarted.thread(id).quotaRecovery?.state).toBe("cancelled");
    manager.accounts.available = true;
    manager.accounts.emit("changed", manager.accounts.status());
    expect(manager.recoveries).toHaveLength(2);
  });

  it("does not recover false quota errors, subagent errors, or errors with automation off", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.confirm.mockResolvedValue(false);
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", {
      type: "assistant",
      parent_tool_use_id: "child",
      error: "rate_limit",
    });
    manager.emit(id, "native", { type: "result", parent_tool_use_id: "child", is_error: true });
    await service.refresh(id);
    expect(manager.recoveries).toHaveLength(0);
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("cancelled");
    expect(manager.recoveries).toHaveLength(0);
    expect(service.summary(id).state).toBe("failed");
    manager.accounts.autoSwitch = false;
    manager.emit(id, "native", { type: "user", uuid: randomUUID() });
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    expect(manager.recoveries).toHaveLength(0);
  });
  it("cancels an in-flight account rotation before any continuation can be admitted", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accepting = true;
    let release!: () => void;
    manager.recoveryHook = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    const instance = manager.owners.get(id)!.runnerInstanceId;
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => manager.recoveries.length).toBe(1);
    const cancellation = service.interrupt(id);
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("cancelled");
    release();
    await cancellation;
    expect(manager.owners.get(id)!.runnerInstanceId).toBe(instance);
    expect(manager.owners.get(id)!.commands).toHaveLength(1);
  });

  it("turning automation off keeps durable waiting without probing or continuing until manual switch", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.available = false;
    manager.accounts.accountsList.push({
      id: "b",
      email: "b@example.com",
      plan: "max",
      authenticated: true,
      proxy: {
        enabled: false,
        protocol: "http",
        host: null,
        port: null,
        username: null,
        hasPassword: false,
      },
      rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
      connectionError: null,
    });
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");
    const token = service.thread(id).quotaRecovery!.continuationId;
    manager.accounts.autoSwitch = false;
    manager.accounts.emit("changed", manager.accounts.status());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(service.thread(id).quotaRecovery?.state).toBe("waiting");
    expect(manager.recoveries).toHaveLength(1);
    expect(manager.accounts.confirm).toHaveBeenCalledTimes(1);

    manager.accounts.currentAccountId = "b";
    manager.accounts.emit("changed", manager.accounts.status());
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("continued");
    expect(manager.recoveries).toHaveLength(2);
    expect(manager.recoveries[1]).toMatchObject({ continuationId: token, targetAccountId: "b" });
    expect(manager.accounts.confirm).toHaveBeenCalledTimes(1);
  });

  it.each(["rate_limit", "authentication"] as const)(
    "resumes a waiting %s session on manual account switch with auto-switch off without confirming quota",
    async (reason) => {
      const { manager, start, reserve } = await fixture();
      manager.accounts = new FakeAccounts();
      manager.accounts.autoSwitch = false;
      manager.accounts.confirm.mockResolvedValue(false);
      manager.accounts.accountsList.push(
        {
          id: "b",
          email: "b@example.com",
          plan: "max",
          authenticated: true,
          proxy: {
            enabled: false,
            protocol: "http",
            host: null,
            port: null,
            username: null,
            hasPassword: false,
          },
          rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
          connectionError: null,
        },
        {
          id: "c",
          email: "c@example.com",
          plan: "max",
          authenticated: false,
          proxy: {
            enabled: false,
            protocol: "http",
            host: null,
            port: null,
            username: null,
            hasPassword: false,
          },
          rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
          connectionError: null,
        },
      );
      manager.accepting = true;
      const service = await start(),
        id = await reserve(service);
      await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
      await waitForQueue(service, id, 0);
      manager.emit(id, "native", {
        type: "assistant",
        error: reason === "authentication" ? "authentication_failed" : "rate_limit",
      });
      manager.emit(id, "native", { type: "result", is_error: true });
      manager.emit(id, "state", { state: "idle", awaitingResult: false });
      await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");
      const token = service.thread(id).quotaRecovery!.continuationId;
      expect(manager.recoveries).toHaveLength(0);
      expect(manager.accounts.confirm).not.toHaveBeenCalled();

      // Re-emitting on the failed account or switching to an unauthenticated account stays waiting.
      manager.accounts.emit("changed", manager.accounts.status());
      manager.accounts.currentAccountId = "c";
      manager.accounts.emit("changed", manager.accounts.status());
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(service.thread(id).quotaRecovery?.state).toBe("waiting");
      expect(manager.recoveries).toHaveLength(0);

      // Selecting another authenticated account resumes immediately without probing the old account.
      manager.accounts.currentAccountId = "b";
      manager.accounts.emit("changed", manager.accounts.status());
      await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("continued");
      expect(manager.recoveries).toEqual([
        expect.objectContaining({ id, continuationId: token, targetAccountId: "b" }),
      ]);
      expect(manager.accounts.confirm).not.toHaveBeenCalled();

      // Repeated account status broadcasts never duplicate the continuation.
      manager.accounts.emit("changed", manager.accounts.status());
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(manager.recoveries).toHaveLength(1);
    },
  );

  it("turning auto-switch off mid-probe keeps waiting and lets manual switch resume without late probe cancellation", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.accountsList.push({
      id: "b",
      email: "b@example.com",
      plan: "max",
      authenticated: true,
      proxy: {
        enabled: false,
        protocol: "http",
        host: null,
        port: null,
        username: null,
        hasPassword: false,
      },
      rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
      connectionError: null,
    });
    let resolveConfirm!: (exhausted: boolean) => void;
    manager.accounts.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    manager.accepting = true;
    const service = await start(),
      id = await reserve(service);
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
    manager.emit(id, "native", { type: "result", is_error: true });
    manager.emit(id, "state", { state: "idle", awaitingResult: false });
    await expect.poll(() => manager.accounts!.confirm.mock.calls.length).toBe(1);

    manager.accounts.autoSwitch = false;
    manager.accounts.emit("changed", manager.accounts.status());
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");

    manager.accounts.currentAccountId = "b";
    manager.accounts.emit("changed", manager.accounts.status());
    await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("continued");
    expect(manager.recoveries).toEqual([expect.objectContaining({ id, targetAccountId: "b" })]);

    resolveConfirm(false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(service.thread(id).quotaRecovery?.state).toBe("continued");
  });

  it("does not resume archived, interrupted, or active sessions on manual account switch", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accounts = new FakeAccounts();
    manager.accounts.autoSwitch = false;
    manager.accounts.accountsList.push({
      id: "b",
      email: "b@example.com",
      plan: "max",
      authenticated: true,
      proxy: {
        enabled: false,
        protocol: "http",
        host: null,
        port: null,
        username: null,
        hasPassword: false,
      },
      rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
      connectionError: null,
    });
    manager.accepting = true;
    const service = await start(),
      archivedId = await reserve(service),
      interruptedId = await reserve(service),
      activeId = await reserve(service);
    for (const id of [archivedId, interruptedId, activeId]) {
      await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
      await waitForQueue(service, id, 0);
    }
    for (const id of [archivedId, interruptedId]) {
      manager.emit(id, "native", { type: "assistant", error: "rate_limit" });
      manager.emit(id, "native", { type: "result", is_error: true });
      manager.emit(id, "state", { state: "idle", awaitingResult: false });
      await expect.poll(() => service.thread(id).quotaRecovery?.state).toBe("waiting");
    }
    await service.setArchived(archivedId, true);
    expect(service.thread(archivedId).quotaRecovery?.state).toBe("cancelled");
    await service.interrupt(interruptedId);
    expect(service.thread(interruptedId).quotaRecovery?.state).toBe("cancelled");

    manager.accounts.currentAccountId = "b";
    manager.accounts.emit("changed", manager.accounts.status());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(manager.recoveries).toHaveLength(0);
    expect(service.thread(archivedId).quotaRecovery?.state).toBe("cancelled");
    expect(service.thread(interruptedId).quotaRecovery?.state).toBe("cancelled");
    expect(manager.owners.get(activeId)?.state).toBe("running");
  });
  it("reserves a thread and draft without starting a native owner", async () => {
    const { manager, start, directory, config } = await fixture();
    const service = await start(),
      project = await service.createProject(directory),
      creationId = randomUUID();
    const draft = { input: "Unsent text", images: [], goalMode: false, annotations: [] };
    const first = await service.createThread(project.id, creationId, draft);
    const repeated = await service.createThread(project.id, creationId, draft);
    expect(first.thread.settings.collaborationMode).toBe("default");
    expect(repeated.thread.id).toBe(first.thread.id);
    expect((await service.detail(first.thread.id)).draft?.input).toBe("Unsent text");
    expect(manager.creates).toEqual([]);
    expect(manager.owners.size).toBe(0);
    const saved = JSON.parse(await readFile(join(config.stateDir, "ui.json"), "utf8")) as UiData;
    expect(saved.creations[creationId]?.threadId).toBe(first.thread.id);
    expect(saved.threads[first.thread.id]?.draft?.input).toBe("Unsent text");
  });

  it("keeps a shared project draft when reserving a blank thread", async () => {
    const { manager, start, directory } = await fixture();
    const service = await start(),
      project = await service.createProject(directory);
    const draft = {
      input: "Shared unsent input",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 41,
    };
    await service.store.update((data) => {
      data.projectDrafts[project.id] = draft;
    });
    const result = await service.createThread(project.id, randomUUID());
    expect(result.draft).toBeNull();
    expect(service.store.data.projectDrafts[project.id]).toEqual(draft);
    expect(manager.creates).toEqual([]);
  });

  it.each(["", "Draft with text"])(
    "keeps the revision of an unchanged draft during voice preparation: %j",
    async (input) => {
      const { start, reserve } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const value = { input, images: [], goalMode: false, annotations: [] };
      const saved = await service.setDraft(id, value, "none");
      // Autosave must not invalidate the revision the voice upload is about to use.
      expect(
        await service.setDraft(id, { ...value, files: [], pasteBlocks: [], inlinePastes: [] }),
      ).toEqual(saved);
      // Voice can still carry the revision from before this client's own autosave.
      expect(await service.setDraft(id, value, "none")).toEqual(saved);
      expect(await service.setDraft(id, value, String(saved.updatedAt - 1))).toEqual(saved);
      expect(service.thread(id).draft).toEqual(saved);
    },
  );

  it("accepts an empty voice draft after the previous send consumed its revision", async () => {
    const { start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const value = { input: "", images: [], goalMode: false, annotations: [] };
    const saved = await service.setDraft(id, value);
    await service.enqueue(id, { input: "Previous voice message", draftUpdatedAt: saved.updatedAt });
    expect(service.thread(id).draft).toBeNull();
    expect(await service.setDraft(id, value, String(saved.updatedAt))).toMatchObject(value);
  });

  it.each([
    { input: "Newer text" },
    { images: [{ id: "image", name: "image.png", url: "data:image/png;base64,AA==" }] },
    {
      files: [
        {
          id: "file",
          name: "notes.txt",
          path: "/saved/notes.txt",
          mediaType: "text/plain",
          size: 1,
        },
      ],
    },
    { pasteBlocks: [{ id: "paste", text: "Pasted context" }] },
    { annotations: [{ id: "annotation", comment: "Keep this comment" }] },
  ])("preserves changed draft content on a stale voice save: %j", async (changed) => {
    const { start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const value = { input: "", images: [], goalMode: false, annotations: [] };
    const saved = await service.setDraft(id, value);
    await service.store.update((data) => {
      Object.assign(data.threads[id]!.draft!, changed, { updatedAt: saved.updatedAt + 1 });
    });
    const current = structuredClone(service.thread(id).draft);
    await expect(service.setDraft(id, value, String(saved.updatedAt))).rejects.toMatchObject({
      code: "draft_conflict",
      status: 409,
    });
    expect(service.thread(id).draft).toEqual(current);
  });

  it.each(["exactContent", "draftUpdatedAt"] as const)(
    "consumes the sent thread draft on durable enqueue using %s",
    async (guard) => {
      const { manager, start, reserve } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const pasteBlocks = [{ id: "draft-context", text: "Supplied context from the composer" }];
      const draft = await service.setDraft(id, {
        input: "Ready to send",
        images: [],
        pasteBlocks,
        goalMode: false,
        annotations: [],
      });
      await service.enqueue(id, {
        input: draft.input,
        pasteBlocks,
        clientMessageId: randomUUID(),
        ...(guard === "draftUpdatedAt" ? { draftUpdatedAt: draft.updatedAt } : {}),
      });
      expect(service.thread(id).draft).toBeNull();
      expect((await service.detail(id)).draft).toBeNull();
      const saved = JSON.parse(await readFile(service.store.path, "utf8")) as UiData;
      expect(saved.threads[id]?.draft).toBeNull();
      expect(saved.threads[id]?.queue[0]).toMatchObject({ text: "Ready to send", pasteBlocks });
      expect(manager.creates).toEqual([]);
    },
  );

  it("preserves a newer thread draft when a send carries an older draft revision", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const old = await service.setDraft(id, {
      input: "Older input",
      images: [],
      goalMode: false,
      annotations: [],
    });
    const current = await service.setDraft(
      id,
      { input: "Newer input from another device", images: [], goalMode: false, annotations: [] },
      String(old.updatedAt),
    );
    expect(current.updatedAt).toBeGreaterThan(old.updatedAt);
    await service.enqueue(id, {
      input: old.input,
      clientMessageId: randomUUID(),
      draftUpdatedAt: old.updatedAt,
    });
    expect(service.thread(id).draft).toEqual(current);
    // The revision guard takes precedence even when the message matches the new content.
    await service.enqueue(id, {
      input: current.input,
      clientMessageId: randomUUID(),
      draftUpdatedAt: old.updatedAt,
    });
    expect((await service.detail(id)).draft).toEqual(current);
    expect(service.thread(id).queue).toHaveLength(2);
    expect(manager.creates).toEqual([]);
  });

  it.each(["missing", "invalid"] as const)(
    "does not reserve a thread or lose a project draft when its %s attachment cannot migrate",
    async (problem) => {
      const { manager, start, directory } = await fixture();
      const service = await start(),
        project = await service.createProject(directory),
        clientCreationId = randomUUID();
      const original = await service.attachments.save(
        project.id,
        "source.txt",
        "text/plain",
        Readable.from("Project attachment"),
      );
      const attachment =
        problem === "invalid" ? { ...original, path: join(directory, "outside.txt") } : original;
      if (problem === "missing") await rm(original.path);
      const draft = {
        input: "Keep this draft",
        images: [],
        files: [attachment],
        goalMode: false,
        annotations: [],
        updatedAt: 42,
      };
      await service.store.update((data) => {
        data.projectDrafts[project.id] = draft;
      });
      await expect(service.createThread(project.id, clientCreationId, draft)).rejects.toThrow();
      expect(service.threadIds).toEqual([]);
      expect(service.store.data.creations[clientCreationId]).toBeUndefined();
      expect(service.store.data.projectDrafts[project.id]).toEqual(draft);
      expect(manager.creates).toEqual([]);
    },
  );

  it("copies a project attachment once for simultaneous retries of the same thread reservation", async () => {
    const { start, directory } = await fixture();
    const service = await start(),
      project = await service.createProject(directory),
      clientCreationId = randomUUID();
    const contents = "One project attachment";
    const original = await service.attachments.save(
      project.id,
      "source.txt",
      "text/plain",
      Readable.from(contents),
    );
    const draft = {
      input: "Use attached file",
      images: [],
      files: [original],
      goalMode: false,
      annotations: [],
      updatedAt: 43,
    };
    await service.store.update((data) => {
      data.projectDrafts[project.id] = draft;
    });
    const save = vi.spyOn(service.attachments, "save");
    try {
      const results = await Promise.all([
        service.createThread(project.id, clientCreationId, draft),
        service.createThread(project.id, clientCreationId, draft),
      ]);
      expect(results[0]!.thread.id).toBe(results[1]!.thread.id);
      expect(service.threadIds).toHaveLength(1);
      expect(save).toHaveBeenCalledTimes(1);
      expect(results[0]!.draft?.files).toEqual(results[1]!.draft?.files);
      const copied = results[0]!.draft!.files![0]!;
      expect(copied.path).not.toBe(original.path);
      expect(await readFile(copied.path, "utf8")).toBe(contents);
      expect(await service.attachments.validate(results[0]!.thread.id, [copied])).toEqual([copied]);
      expect(await readFile(original.path, "utf8")).toBe(contents);
    } finally {
      save.mockRestore();
    }
  });

  it.each(["matching", "stale", "differentProject"] as const)(
    "clears only the matching project draft version on enqueue (%s reference)",
    async (reference) => {
      const { manager, start, directory } = await fixture();
      const service = await start(),
        project = await service.createProject(directory);
      const { thread } = await service.createThread(project.id, randomUUID());
      let draftProjectId = project.id;
      if (reference === "differentProject") {
        const otherDirectory = join(directory, "other");
        await mkdir(otherDirectory);
        draftProjectId = (await service.createProject(otherDirectory)).id;
      }
      const draft = {
        input: "Shared source draft",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 44,
      };
      await service.store.update((data) => {
        data.projectDrafts[draftProjectId] = draft;
      });
      const frames: ServerFrame[] = [];
      service.on("frame", (frame) => frames.push(frame));
      await service.enqueue(thread.id, {
        input: "Accepted message",
        clientMessageId: randomUUID(),
        projectDraft: { projectId: draftProjectId, updatedAt: reference === "stale" ? 43 : 44 },
      });
      const clearedEvents = frames.filter(
        (frame) => frame.type === "event" && frame.event.type === "projectDraft.changed",
      );
      if (reference === "matching") {
        expect(service.store.data.projectDrafts[project.id]).toMatchObject({
          input: "",
          images: [],
          annotations: [],
          goalMode: false,
        });
        expect(service.store.data.projectDrafts[project.id]!.updatedAt).toBeGreaterThan(44);
        expect(clearedEvents).toEqual([
          expect.objectContaining({
            event: {
              type: "projectDraft.changed",
              projectId: project.id,
              draft: expect.objectContaining({ input: "", images: [], annotations: [] }),
            },
          }),
        ]);
      } else {
        expect(service.store.data.projectDrafts[draftProjectId]).toEqual(draft);
        expect(clearedEvents).toEqual([]);
      }
      expect(service.thread(thread.id).queue).toHaveLength(1);
      expect(manager.creates).toEqual([]);
    },
  );

  it("persists FIFO messages before acknowledging and recovers their IDs after a backend reboot", async () => {
    const { manager, start, reserve, config } = await fixture();
    const service = await start(),
      id = await reserve(service),
      firstId = randomUUID(),
      secondId = "browser-message-2";
    const first = await service.enqueue(id, { input: "First", clientMessageId: firstId });
    const second = await service.enqueue(id, { input: "Second", clientMessageId: secondId });
    const saved = JSON.parse(await readFile(join(config.stateDir, "ui.json"), "utf8")) as UiData;
    expect(saved.threads[id]?.queue.map((message) => message.id)).toEqual([first.id, second.id]);
    expect(manager.creates).toEqual([]);
    await service.close();
    const restarted = await start();
    expect((await restarted.detail(id)).queuedMessages.map((message) => message.text)).toEqual([
      "First",
      "Second",
    ]);
    expect(
      await restarted.enqueue(id, { input: "Second", clientMessageId: secondId }),
    ).toMatchObject({ id: commandId(secondId) });
    expect(restarted.thread(id).queue).toHaveLength(2);
    expect(manager.creates).toEqual([]);
  });

  it("persists a quoted-paste-only message and sends its full context after reboot", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service),
      clientMessageId = randomUUID();
    const pasteBlocks = [
      { id: "quoted-block", text: "Supplied document\nKeep every line of this context." },
    ];
    const message = await service.enqueue(id, { input: "", pasteBlocks, clientMessageId });
    expect(message).toMatchObject({ text: "", pasteBlocks });
    await service.close();
    const restarted = await start();
    expect(restarted.thread(id).queue[0]?.pasteBlocks).toEqual(pasteBlocks);
    await expect(
      restarted.enqueue(id, {
        input: "",
        pasteBlocks: [{ ...pasteBlocks[0]!, text: "Changed context" }],
        clientMessageId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    manager.accepting = true;
    restarted.schedule(id);
    await waitForQueue(restarted, id, 0);
    expect(manager.creates).toHaveLength(1);
    expect(manager.creates[0]?.prompt).toContain("Pasted text is quoted context");
    expect(manager.creates[0]?.prompt).toContain("Pasted context 1:");
    expect(manager.creates[0]?.prompt).toContain(pasteBlocks[0]!.text);
    expect(manager.creates[0]?.requestId).toBe(clientMessageId);
  });

  it("pins the default OpenRouter provider, honours overrides, and resets on model changes", async () => {
    const { manager, config, start, reserve } = await fixture();
    config.openRouter = {
      keyFile: join(config.stateDir, "openrouter-key.json"),
      runtimeVersion: "2.1.289",
      endpoints: async () => [],
      models: [
        {
          id: "deepseek/flash",
          displayName: "Flash",
          description: "",
          isDefault: true,
          reasoningEfforts: [],
          serviceTiers: [],
          supportsPersonality: false,
        },
        {
          id: "openai/gpt",
          displayName: "GPT",
          description: "",
          isDefault: false,
          reasoningEfforts: [],
          serviceTiers: [],
          supportsPersonality: false,
        },
      ],
    };
    const service = await start();
    await service.store.update((data) => {
      data.taskDefaults.openRouterEndpoint = "novita";
    });
    manager.accepting = true;

    const inherited = await reserve(service);
    await service.enqueue(inherited, { input: "Inherited", clientMessageId: randomUUID() });
    await waitForQueue(service, inherited, 0);
    expect(manager.creates[0]?.endpoint).toBe("novita");

    const automatic = await reserve(service);
    await service.settings(automatic, { openRouterEndpoint: null });
    await service.enqueue(automatic, { input: "Auto", clientMessageId: randomUUID() });
    await waitForQueue(service, automatic, 0);
    expect(manager.creates[1]?.endpoint).toBeNull();

    const pinned = await reserve(service);
    await service.settings(pinned, { openRouterEndpoint: "deepseek" });
    await service.enqueue(pinned, { input: "Pinned", clientMessageId: randomUUID() });
    await waitForQueue(service, pinned, 0);
    expect(manager.creates[2]?.endpoint).toBe("deepseek");

    // A model change falls back to the global default, except for an explicit Auto choice.
    const changed = await reserve(service);
    await service.settings(changed, { model: "openai/gpt" });
    expect(service.thread(changed).settings.openRouterEndpoint).toBe("novita");
    const automaticChange = await reserve(service);
    await service.settings(automaticChange, { openRouterEndpoint: null });
    await service.settings(automaticChange, { model: "openai/gpt" });
    expect(service.thread(automaticChange).settings.openRouterEndpoint).toBeNull();
  });

  it("dispatches the next FIFO entry only when the current native turn finishes", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service),
      firstId = randomUUID(),
      secondId = randomUUID();
    await service.enqueue(id, { input: "First", clientMessageId: firstId });
    await service.enqueue(id, { input: "Second", clientMessageId: secondId });
    manager.accepting = true;
    service.schedule(id);
    await waitForQueue(service, id, 1);
    expect(manager.creates.map((input) => input.requestId)).toEqual([firstId]);
    await service.attach(id);
    service.schedule(id);
    await service.store.flush();
    expect(manager.sends).toEqual([]);
    manager.emit(id, "native", { type: "result", subtype: "success", is_error: false });
    manager.emit(id, "state", { state: "idle" });
    await waitForQueue(service, id, 0);
    expect(manager.sends.map((input) => [input.requestId, input.prompt])).toEqual([
      [secondId, "Second"],
    ]);
    expect(service.thread(id).deliveries[firstId]?.accepted).toBe(true);
    expect(service.thread(id).deliveries[secondId]?.accepted).toBe(true);
  });

  it("steers an active owner without interrupting it or releasing an explicit FIFO message", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    owner.currentEvents = [{ type: "user", uuid: randomUUID(), message: { content: "Original" } }];
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    const queued = await service.enqueue(id, {
      input: "Later",
      deliveryMode: "queue",
      clientMessageId: randomUUID(),
    });
    const clientMessageId = randomUUID();
    await service.steer(id, { input: "Adjust the active task", clientMessageId });
    await expect.poll(() => service.thread(id).deliveries[clientMessageId]?.accepted).toBe(true);
    expect(manager.steers.map((delivery) => delivery.prompt)).toEqual(["Adjust the active task"]);
    expect(manager.sends).toEqual([]);
    expect(manager.creates).toEqual([]);
    expect(manager.commands).toEqual([]);
    expect(manager.owners.get(id)?.currentEvents).toHaveLength(2);
    expect(service.thread(id).queue.map((message) => message.id)).toEqual([queued.id]);
    expect(service.summary(id).queuedMessageCount).toBe(1);
    manager.emit(id, "state", { state: "idle" });
    await waitForQueue(service, id, 0);
    expect(manager.sends.map((delivery) => delivery.prompt)).toEqual(["Later"]);
  });

  it("skips the open questions after delivering a steering message sent instead of an answer", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start("manual"),
      id = await reserve(service);
    const owner = snapshot(id, directory, [
      { requestId: "question", toolName: "AskUserQuestion", input: { questions: [] } },
      { requestId: "bash", toolName: "Bash", input: { command: "pwd" } },
    ]);
    owner.permissionMode = "manual";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    const order: string[] = [];
    const steer = manager.steer.bind(manager),
      command = manager.command.bind(manager);
    vi.spyOn(manager, "steer").mockImplementation(async (...args) => {
      order.push("steer");
      return steer(...args);
    });
    vi.spyOn(manager, "command").mockImplementation(async (...args) => {
      order.push(`command:${args[1]}`);
      return command(...args);
    });
    const queued = await service.enqueue(id, {
      input: "Later",
      deliveryMode: "queue",
      clientMessageId: randomUUID(),
    });
    expect(manager.commands).toEqual([]);
    const clientMessageId = randomUUID();
    await service.steer(id, {
      input: "Explain first, then we discuss the questions",
      clientMessageId,
    });
    await expect.poll(() => service.thread(id).deliveries[clientMessageId]?.accepted).toBe(true);
    expect(order).toEqual(["steer", "command:respond"]);
    expect(manager.commands).toEqual([
      {
        id,
        method: "respond",
        params: expect.objectContaining({
          targetRequestId: "question",
          response: { behavior: "deny", message: expect.stringContaining("did not answer") },
        }),
      },
    ]);
    expect(service.attention().map((item) => item.id)).toEqual([`${id}:bash`]);
    expect(service.thread(id).queue.map((message) => message.id)).toEqual([queued.id]);
  });

  it("skips userQuestion requests regardless of toolName on steer, voice steer, and send-now while preserving toolApproval", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start("manual"),
      id = await reserve(service);
    const owner = snapshot(id, directory, [
      {
        requestId: "question-by-name",
        toolName: "AskUserQuestion",
        input: { questions: [] },
      },
      {
        requestId: "question-by-kind",
        toolName: "mcp__custom__ask",
        kind: "userQuestion",
        input: { questions: [] },
      },
      {
        requestId: "bash-approval",
        toolName: "Bash",
        kind: "toolApproval",
        input: { command: "pwd" },
      },
    ]);
    owner.permissionMode = "manual";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;

    // 1. Direct steer skips both AskUserQuestion and kind=userQuestion, keeping toolApproval.
    const steerId = randomUUID();
    await service.steer(id, { input: "Continue without questions", clientMessageId: steerId });
    await expect.poll(() => service.thread(id).deliveries[steerId]?.accepted).toBe(true);
    expect(
      manager.commands.map((command) => [command.method, command.params.targetRequestId]),
    ).toEqual([
      ["respond", "question-by-name"],
      ["respond", "question-by-kind"],
    ]);
    expect(service.attention().map((item) => item.id)).toEqual([`${id}:bash-approval`]);

    // 2. Voice steer (enqueue with deliveryMode="steer") skips a newly arrived userQuestion, keeping toolApproval.
    manager.commands.length = 0;
    const voiceQuestion = {
      requestId: "voice-question",
      toolName: "AskUserQuestion",
      kind: "userQuestion" as const,
      input: { questions: [] },
    };
    owner.pendingRequests.push(voiceQuestion);
    manager.emit(id, "request", voiceQuestion);
    await expect
      .poll(() => service.attention().map((item) => item.id))
      .toEqual([`${id}:bash-approval`, `${id}:voice-question`]);
    const voiceId = `voice:${randomUUID()}`;
    await service.enqueue(id, {
      input: "Voice steer message",
      clientMessageId: voiceId,
      deliveryMode: "steer",
    });
    await expect.poll(() => service.thread(id).deliveries[voiceId]?.accepted).toBe(true);
    expect(
      manager.commands.map((command) => [command.method, command.params.targetRequestId]),
    ).toEqual([["respond", "voice-question"]]);
    expect(service.attention().map((item) => item.id)).toEqual([`${id}:bash-approval`]);

    // 3. Promoting a queued message to steer (send-now / sendQueued flow) skips kind=userQuestion, keeping toolApproval.
    manager.commands.length = 0;
    const queuedQuestion = {
      requestId: "queued-question",
      toolName: "mcp__custom__ask",
      kind: "userQuestion" as const,
      input: { questions: [] },
    };
    owner.pendingRequests.push(queuedQuestion);
    manager.emit(id, "request", queuedQuestion);
    await expect
      .poll(() => service.attention().map((item) => item.id))
      .toEqual([`${id}:bash-approval`, `${id}:queued-question`]);
    const queuedId = randomUUID();
    const queued = await service.enqueue(id, {
      input: "Promoted queued message",
      clientMessageId: queuedId,
      deliveryMode: "queue",
    });
    expect(manager.commands).toEqual([]);
    await service.store.update((data) => {
      const entry = data.threads[id]!.queue.find((item) => item.id === queued.id)!;
      entry.deliveryMode = "steer";
    });
    service.schedule(id);
    await expect.poll(() => service.thread(id).deliveries[queuedId]?.accepted).toBe(true);
    expect(
      manager.commands.map((command) => [command.method, command.params.targetRequestId]),
    ).toEqual([["respond", "queued-question"]]);
    expect(service.attention().map((item) => item.id)).toEqual([`${id}:bash-approval`]);
  });

  it("keeps acknowledged steering in the timeline before later replies and preserves its send time", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    owner.currentEvents = [
      {
        type: "user",
        uuid: "original",
        timestamp: Date.now() - 5000,
        message: { content: "Original task" },
      },
    ];
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    const input = await service.steer(id, {
      input: "Show the variants",
      clientMessageId: randomUUID(),
    });
    await waitForQueue(service, id, 0);
    manager.emit(id, "native", {
      type: "assistant",
      timestamp: input.createdAt + 2000,
      message: { id: "later", content: [{ type: "text", text: "Checking screenshots" }] },
    });
    await expect.poll(async () => (await service.detail(id)).turns[0]?.items.length).toBe(3);
    manager.emit(id, "native", {
      type: "user",
      uuid: input.id,
      timestamp: input.createdAt + 3000,
      claudenest_delivery: "steer",
      message: { content: input.text },
    });
    await service.store.flush();
    const detail = await service.detail(id);
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]!.items.map((item) => item.id)).toEqual([
      "original",
      input.id,
      "later:0",
    ]);
    expect(detail.turns[0]!.items[1]).toMatchObject({ timestamp: input.createdAt });
    expect(detail.queuedMessages).toEqual([]);
  });

  it("preserves attachments, pasted context, and a newer draft during steering admission", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    const file = await service.attachments.save(
      id,
      "notes.txt",
      "text/plain",
      Readable.from("attachment"),
    );
    const images = ["data:image/png;base64,aW1hZ2U="];
    const draft = await service.setDraft(id, {
      input: "Different new draft",
      images: [],
      goalMode: false,
      annotations: [],
    });
    const clientMessageId = randomUUID();
    await service.steer(id, {
      input: "Steer with context",
      images,
      files: [file],
      pasteBlocks: [{ id: "context", text: "Exact supplied context" }],
      clientMessageId,
    });
    manager.accepting = true;
    service.schedule(id);
    await waitForQueue(service, id, 0);
    expect(manager.steers[0]).toMatchObject({
      requestId: clientMessageId,
      files: [file],
      images: [expect.objectContaining({ mediaType: "image/png", size: 5 })],
    });
    expect(manager.steers[0]?.prompt).toContain("Exact supplied context");
    expect(service.thread(id).draft).toEqual(draft);
    expect(await service.attachments.validate(id, [file])).toEqual([file]);
  });

  it("retains accepted input and its attachments when the owner snapshot precedes its native echo", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    manager.accepting = true;
    manager.outcome = "accepted";
    const input = await service.enqueue(id, {
      input: "Inspect the image",
      clientMessageId: randomUUID(),
      images: ["data:image/png;base64,aW1hZ2U="],
    });
    await waitForQueue(service, id, 0);
    await service.attach(id);
    const first = await service.detail(id);
    expect(first.turns).toHaveLength(1);
    expect(first.turns[0]!.items[0]).toMatchObject({
      id: input.id,
      timestamp: input.createdAt,
      images: ["data:image/png;base64,aW1hZ2U="],
    });
    const connection = manager.connections.get(id)!.at(-1)!;
    await connection.request("subscribe", {});
    manager.emit(id, "native", {
      type: "assistant",
      message: {
        id: "response",
        content: [{ type: "text", text: "Image received" }],
      },
    });
    await expect.poll(async () => (await service.detail(id)).turns[0]?.items.length).toBe(2);
    manager.emit(id, "native", {
      type: "user",
      uuid: input.id,
      message: { content: "Inspect the image" },
    });
    await service.store.flush();
    const after = await service.detail(id);
    expect(after.turns).toHaveLength(1);
    expect(after.turns[0]!.items.map((item) => item.id)).toEqual([input.id, "response:0"]);
    expect(after.turns[0]!.items[0]).toMatchObject({
      timestamp: input.createdAt,
      images: ["data:image/png;base64,aW1hZ2U="],
    });
    expect(after.turns[0]!.items[1]).toMatchObject({ timestamp: expect.any(Number) });
  });

  it("deduplicates steering after a lost acknowledgement and after backend recovery", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    manager.outcome = "lostAck";
    const body = { input: "Accepted steering", clientMessageId: randomUUID() };
    await Promise.all([service.steer(id, body), service.steer(id, body)]);
    await waitForQueue(service, id, 0);
    await service.close();
    const restarted = await start();
    await restarted.steer(id, body);
    await restarted.store.flush();
    expect(manager.steers).toHaveLength(1);
    expect(manager.steers[0]?.requestId).toBe(body.clientMessageId);
    expect(manager.sends).toEqual([]);
    expect(manager.commands).toEqual([]);
    expect(restarted.thread(id).deliveries[body.clientMessageId]?.accepted).toBe(true);
    await expect(restarted.steer(id, { ...body, input: "Changed intent" })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it.each(["unknown", "lostUnknownAck"] as const)(
    "does not resend steering with an %s outcome after recovery",
    async (outcome) => {
      const { manager, start, reserve, directory } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const owner = snapshot(id, directory);
      owner.state = "running";
      manager.owners.set(id, owner);
      await service.attach(id);
      manager.accepting = true;
      manager.outcome = outcome;
      const body = { input: "Uncertain steering", clientMessageId: randomUUID() };
      await service.steer(id, body);
      await expect.poll(() => service.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
      await service.close();
      const restarted = await start();
      await restarted.steer(id, body);
      restarted.schedule(id);
      await restarted.close();
      expect(manager.steers).toHaveLength(1);
      expect(manager.sends).toEqual([]);
      expect(restarted.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
    },
  );

  it("settles unconfirmed steering once Claude echoes it into the transcript", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    manager.outcome = "unknown";
    const message = await service.steer(id, {
      input: "Acknowledged after the interruption",
      clientMessageId: randomUUID(),
    });
    await expect.poll(() => service.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
    manager.emit(id, "native", {
      type: "user",
      uuid: message.id,
      claudenest_delivery: "steer",
      message: { content: message.text },
    });
    await expect.poll(async () => (await service.detail(id)).turns.length).toBe(1);
    service.schedule(id);
    await waitForQueue(service, id, 0);
    const detail = await service.detail(id);
    expect(detail.turns.flatMap((turn) => turn.items.map((item) => item.id))).toEqual([message.id]);
    expect(service.thread(id).deliveries[message.id]?.accepted).toBe(true);
    expect(manager.steers).toHaveLength(1);
    expect(manager.sends).toEqual([]);
  });

  it("keeps unconfirmed steering that is missing from the transcript and never reports it as queued", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    manager.outcome = "unknown";
    const message = await service.steer(id, {
      input: "Cancelled before it was read",
      clientMessageId: randomUUID(),
    });
    await expect.poll(() => service.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
    service.schedule(id);
    await service.store.flush();
    expect(service.thread(id).queue.map((entry) => entry.id)).toEqual([message.id]);
    expect(service.summary(id)).toMatchObject({ state: "failed", queuedMessageCount: 0 });
    expect(manager.steers).toHaveLength(1);
    expect(manager.sends).toEqual([]);
  });

  it("keeps a legacy active owner intact and upgrades it only after the active turn finishes", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    delete owner.capabilities;
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    const message = await service.steer(id, {
      input: "Steer after safe upgrade",
      clientMessageId: randomUUID(),
    });
    await service.store.flush();
    expect(service.thread(id).queue[0]).toMatchObject({ id: message.id, deliveryMode: "steer" });
    expect(service.thread(id).queue[0]?.deliveryError).toBeUndefined();
    expect(manager.commands).toEqual([]);
    expect(manager.steers).toEqual([]);
    expect(manager.sends).toEqual([]);
    manager.emit(id, "state", { state: "idle" });
    await waitForQueue(service, id, 0);
    expect(manager.commands.map((command) => command.method)).toEqual(["release"]);
    expect(manager.sends).toMatchObject([
      { requestId: message.id, permissionMode: "bypassPermissions" },
    ]);
    expect(manager.owners.get(id)?.capabilities?.steer).toBe(true);
  });

  it("waits for the native terminal result after interruption before admitting input", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "interrupted";
    owner.awaitingResult = true;
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    const message = await service.steer(id, {
      input: "Continue after interruption",
      clientMessageId: randomUUID(),
    });
    await service.store.flush();
    expect(manager.steers).toEqual([]);
    expect(manager.sends).toEqual([]);
    expect(manager.commands).toEqual([]);
    expect(service.thread(id).queue[0]).toMatchObject({ id: message.id, status: "queued" });
    manager.emit(id, "native", {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
    });
    await waitForQueue(service, id, 0);
    expect(manager.steers.map((delivery) => delivery.requestId)).toEqual([message.id]);
    expect(service.thread(id).deliveries[message.id]?.accepted).toBe(true);
  });

  it("retries a busy interruption admission only after its terminal event even when the old snapshot omits awaitingResult", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "interrupted";
    manager.owners.set(id, owner);
    await service.attach(id);
    const transport = vi
      .spyOn(manager, "steer")
      .mockRejectedValueOnce(
        new AppError("conflict", "Native interrupt is still awaiting its result", 409),
      );
    manager.accepting = true;
    const message = await service.steer(id, {
      input: "After terminal",
      clientMessageId: randomUUID(),
    });
    await expect.poll(() => transport.mock.calls.length).toBe(1);
    await expect.poll(() => service.thread(id).queue[0]?.status).toBe("queued");
    expect(service.thread(id).queue[0]?.deliveryError).toBeUndefined();
    expect(manager.commands).toEqual([]);
    manager.emit(id, "native", {
      type: "result",
      subtype: "error_during_execution",
      terminal_reason: "aborted_tools",
      is_error: true,
    });
    await waitForQueue(service, id, 0);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(manager.steers.map((delivery) => delivery.requestId)).toEqual([message.id]);
    expect(manager.sends).toEqual([]);
  });

  it("launches new sessions with full access by default and persists an explicit manual choice", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      first = await reserve(service);
    expect(service.permissionSettings()).toMatchObject({ preset: "full-access", version: "1" });
    manager.accepting = true;
    await service.steer(first, { input: "First", clientMessageId: randomUUID() });
    await waitForQueue(service, first, 0);
    expect(manager.creates[0]?.permissionMode).toBe("bypassPermissions");
    await service.setPermissions("manual", "1");
    expect(manager.commands).toMatchObject([
      { id: first, method: "setPermissionMode", params: { permissionMode: "manual" } },
    ]);
    await service.close();
    const restarted = await start(),
      second = await reserve(restarted);
    expect(restarted.permissionSettings()).toMatchObject({ preset: "ask", version: "2" });
    await restarted.steer(second, { input: "Second", clientMessageId: randomUUID() });
    await waitForQueue(restarted, second, 0);
    expect(manager.creates[1]?.permissionMode).toBe("manual");
    await expect(restarted.setPermissions("bypassPermissions", "1")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(restarted.permissionSettings().preset).toBe("ask");
  });

  it("runs plan sessions in Claude plan mode and hands ExitPlanMode plans to the user", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service);
    await service.settings(id, { collaborationMode: "plan" });
    manager.accepting = true;
    await service.enqueue(id, { input: "Plan it", clientMessageId: randomUUID() });
    await waitForQueue(service, id, 0);
    expect(manager.creates[0]?.permissionMode).toBe("plan");
    await expect.poll(() => manager.connections.get(id)?.length ?? 0).toBeGreaterThan(0);

    manager.emit(id, "native", {
      type: "assistant",
      uuid: "plan-uuid",
      message: {
        id: "plan-message",
        content: [{ type: "tool_use", id: "plan-tool", name: "ExitPlanMode", input: {} }],
        stop_reason: "tool_use",
      },
    });
    manager.emit(id, "request", {
      requestId: "exit-plan",
      toolName: "ExitPlanMode",
      kind: "toolApproval",
      toolUseId: "plan-tool",
      input: { plan: "1. Do it", planFilePath: "/home/user/.claude/plans/plan.md" },
    });
    await expect.poll(() => service.summary(id).awaitingPlanResponse).toBe(true);
    expect(service.thread(id).planTexts).toEqual({ "plan-tool": "1. Do it" });
    expect((await service.detail(id)).turns.at(-1)?.items.at(-1)).toMatchObject({
      type: "plan",
      id: "plan-tool",
      text: "1. Do it",
    });
    expect(manager.commands).toMatchObject([
      {
        id,
        method: "respond",
        params: { targetRequestId: "exit-plan", response: { behavior: "deny" } },
      },
    ]);
    expect(service.attention()).toEqual([]);

    await expect(
      service.enqueue(id, {
        input: "Team",
        clientMessageId: randomUUID(),
        planImplementationMode: "team",
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await service.enqueue(id, {
      input: "Да, реализуй этот план",
      clientMessageId: randomUUID(),
      planImplementationMode: "default",
    });
    const summary = service.summary(id);
    expect(summary.settings.collaborationMode).toBe("default");
    expect(summary.awaitingPlanResponse).toBeUndefined();
    expect(manager.commands.at(-1)).toMatchObject({
      method: "setPermissionMode",
      params: { permissionMode: "bypassPermissions" },
    });
  });

  it("switches a live owner into plan mode and back when the plan is dismissed", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID();
    manager.owners.set(id, snapshot(id, directory));
    const service = await start();
    await service.store.update((data) => {
      data.threads[id] = {
        ...data.threads[id]!,
        id,
        cwd: directory,
        projectId: null,
        title: "Plan",
        createdAt: 1,
        updatedAt: 1,
        readAt: 0,
        viewedAt: 0,
        pinned: false,
        archived: false,
        settings: { collaborationMode: "default" },
        draft: null,
        queue: [],
        deliveries: {},
      };
    });
    await service.attach(id);
    await service.settings(id, { collaborationMode: "plan" });
    expect(manager.commands.at(-1)).toMatchObject({
      method: "setPermissionMode",
      params: { permissionMode: "plan" },
    });
    await expect(service.dismissPlan(id, "turn")).rejects.toMatchObject({ code: "conflict" });
    await service.store.update((data) => {
      data.threads[id]!.awaitingPlanResponse = true;
    });
    const dismissed = await service.dismissPlan(id, "turn");
    expect(dismissed).toMatchObject({
      settings: { collaborationMode: "default" },
      dismissedPlanTurnId: "turn",
    });
    expect(dismissed.awaitingPlanResponse).toBeUndefined();
    expect(manager.commands.at(-1)).toMatchObject({
      method: "setPermissionMode",
      params: { permissionMode: "bypassPermissions" },
    });
    await expect(service.settings(id, { collaborationMode: "team" })).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("autoallows ordinary legacy approvals under full access while keeping questions and other controls pending", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID(),
      question = {
        requestId: "question",
        toolName: "AskUserQuestion",
        input: { questions: [{ question: "Choose" }] },
        kind: "userQuestion" as const,
      };
    const owner = snapshot(id, directory, [
      { requestId: "legacy-bash", toolName: "Bash", input: { command: "pwd" } },
      question,
      { requestId: "other", toolName: "elicitation", input: {}, kind: "other" },
    ]);
    delete owner.capabilities;
    owner.permissionMode = "manual";
    manager.owners.set(id, owner);
    const service = await start();
    expect(
      manager.commands.map((command) => [command.method, command.params.targetRequestId]),
    ).toEqual([["respond", "legacy-bash"]]);
    expect(manager.commands[0]?.params.response).toEqual({
      behavior: "allow",
      updatedInput: { command: "pwd" },
    });
    expect(service.attention().map((request) => request.id)).toEqual(
      expect.arrayContaining([`${id}:question`, `${id}:other`]),
    );
    expect(manager.owners.get(id)?.pendingRequests).toEqual([
      question,
      expect.objectContaining({ requestId: "other" }),
    ]);
    manager.emit(id, "request", {
      requestId: "new-edit",
      toolName: "Edit",
      kind: "toolApproval",
      input: { file_path: "a.ts" },
    });
    await expect.poll(() => manager.commands.length).toBe(2);
    expect(manager.commands[1]?.params.targetRequestId).toBe("new-edit");
    expect(service.attention().some((request) => request.id === `${id}:question`)).toBe(true);
    expect(manager.commands.some((command) => command.method === "interrupt")).toBe(false);
  });

  it("rejects reused IDs with different input before and after delivery without resending", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service),
      requestId = randomUUID();
    await service.enqueue(id, { input: "Original", clientMessageId: requestId });
    await expect(
      service.enqueue(id, { input: "Changed", clientMessageId: requestId }),
    ).rejects.toMatchObject({ code: "conflict" });
    manager.accepting = true;
    service.schedule(id);
    await waitForQueue(service, id, 0);
    expect(
      await service.enqueue(id, { input: "Original", clientMessageId: requestId }),
    ).toMatchObject({ id: requestId });
    await expect(
      service.enqueue(id, { input: "Changed", clientMessageId: requestId }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(manager.creates).toHaveLength(1);
    expect(manager.sends).toEqual([]);
  });

  it("admits simultaneous retries of one browser message once", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service),
      clientMessageId = randomUUID();
    const body = { input: "Retried concurrently", clientMessageId };
    const results = await Promise.all([service.enqueue(id, body), service.enqueue(id, body)]);
    expect(results.map((message) => message.id)).toEqual([clientMessageId, clientMessageId]);
    expect(service.thread(id).queue).toHaveLength(1);
    expect(Object.keys(service.thread(id).deliveries)).toEqual([clientMessageId]);
    expect(manager.creates).toEqual([]);
  });

  it("reconciles a completed first receipt after reboot and immediately advances FIFO", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service),
      firstId = randomUUID(),
      secondId = randomUUID();
    await service.enqueue(id, { input: "Already completed", clientMessageId: firstId });
    await service.enqueue(id, { input: "Next", clientMessageId: secondId });
    await service.close();
    const owner = snapshot(id, directory);
    owner.commands = [
      { requestId: firstId, kind: "send", fingerprint: "persisted", status: "completed" },
    ];
    manager.owners.set(id, owner);
    manager.accepting = true;
    const restarted = await start();
    await expect.poll(() => restarted.thread(id).queue.length, { timeout: 1_000 }).toBe(0);
    expect(manager.creates).toEqual([]);
    expect(manager.sends.map((delivery) => delivery.requestId)).toEqual([secondId]);
    expect(restarted.thread(id).deliveries[firstId]?.accepted).toBe(true);
  });

  it("reconciles a lost acknowledgement from the owner's receipt instead of sending twice", async () => {
    const { manager, start, reserve } = await fixture();
    const service = await start(),
      id = await reserve(service),
      requestId = randomUUID();
    manager.outcome = "lostAck";
    manager.accepting = true;
    await service.enqueue(id, { input: "Already delivered", clientMessageId: requestId });
    await waitForQueue(service, id, 0);
    await service.enqueue(id, { input: "Already delivered", clientMessageId: requestId });
    expect(manager.creates).toHaveLength(1);
    expect(manager.sends).toEqual([]);
    expect(service.thread(id).deliveries[requestId]?.accepted).toBe(true);
  });

  it("reattaches a disconnected waiting owner before considering queued delivery", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID();
    manager.owners.set(
      id,
      snapshot(id, directory, [
        { requestId: "still-pending", toolName: "Bash", input: { command: "pwd" } },
      ]),
    );
    const service = await start("manual");
    await service.enqueue(id, {
      input: "Wait until approval completes",
      clientMessageId: randomUUID(),
    });
    for (const connection of manager.connections.get(id) ?? []) connection.close();
    manager.accepting = true;
    service.schedule(id);
    await expect.poll(() => service.summary(id).state).toBe("needsAttention");
    await service.close();
    expect(manager.sends).toEqual([]);
    expect(service.thread(id).queue).toHaveLength(1);
    expect(service.thread(id).queue[0]?.deliveryError).toBeUndefined();
  });

  it.each(["edit", "delete"] as const)(
    "honors a queued %s that commits before dispatch admission",
    async (mutation) => {
      const { manager, start, reserve } = await fixture();
      const service = await start(),
        id = await reserve(service);
      await service.enqueue(id, { input: "Original", clientMessageId: randomUUID() });
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocker = service.store.update(async () => {
        enter();
        await gate;
      });
      await entered;
      const update = service.store.update((data) => {
        if (mutation === "edit") data.threads[id]!.queue[0]!.text = "Edited before admission";
        else data.threads[id]!.queue = [];
      });
      manager.accepting = true;
      service.schedule(id);
      release();
      await blocker;
      await update;
      if (mutation === "edit") await waitForQueue(service, id, 0);
      await service.close();
      expect(manager.creates.map((delivery) => delivery.prompt)).toEqual(
        mutation === "edit" ? ["Edited before admission"] : [],
      );
    },
  );

  it.each(["unknown", "lostUnknownAck"] as const)(
    "stops automatic delivery for an ambiguous %s receipt, including after reboot",
    async (outcome) => {
      const { manager, start, reserve } = await fixture();
      const service = await start(),
        id = await reserve(service),
        requestId = randomUUID();
      manager.outcome = outcome;
      manager.accepting = true;
      await service.enqueue(id, { input: "Uncertain delivery", clientMessageId: requestId });
      await expect
        .poll(() => service.thread(id).queue[0]?.deliveryError)
        .toMatchObject({ retryable: false });
      await service.enqueue(id, { input: "Uncertain delivery", clientMessageId: requestId });
      service.schedule(id);
      await service.close();
      const restarted = await start();
      await restarted.enqueue(id, { input: "Uncertain delivery", clientMessageId: requestId });
      restarted.schedule(id);
      await restarted.store.flush();
      expect(restarted.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
      expect(manager.creates).toHaveLength(1);
      expect(manager.sends).toEqual([]);
    },
  );

  it("recovers a persisted dispatch with an existing unknown owner receipt without invoking Claude", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service),
      firstId = randomUUID();
    await service.enqueue(id, { input: "Previously attempted", clientMessageId: firstId });
    await service.enqueue(id, {
      input: "Must remain behind uncertain delivery",
      clientMessageId: randomUUID(),
    });
    await service.store.update((data) => {
      data.threads[id]!.queue[0]!.status = "dispatching";
    });
    await service.close();
    const owner = snapshot(id, directory);
    owner.state = "failed";
    owner.commands = [
      { requestId: firstId, kind: "send", fingerprint: "persisted", status: "unknown" },
    ];
    manager.owners.set(id, owner);
    manager.accepting = true;
    const restarted = await start();
    await expect
      .poll(() => restarted.thread(id).queue[0]?.deliveryError)
      .toMatchObject({ retryable: false });
    expect(restarted.thread(id).queue).toHaveLength(2);
    expect(manager.creates).toEqual([]);
    expect(manager.sends).toEqual([]);
  });

  it("merges an older owner's compact SDK replay with canonical transcript block metadata", async () => {
    const { manager, config, directory, start } = await fixture();
    const id = randomUUID();
    const user = {
      type: "user",
      uuid: "original-input",
      cwd: directory,
      timestamp: "2026-10-05T22:43:06.493Z",
      message: { content: "Show the screenshots" },
    };
    const thinking = {
      type: "assistant",
      uuid: "thinking-record",
      cwd: directory,
      apiBlockIndex: 0,
      timestamp: "2026-10-05T22:47:23.396Z",
      message: {
        id: "reply",
        content: [{ type: "thinking", thinking: "Inspecting" }],
        stop_reason: null,
      },
    };
    const answer = {
      ...thinking,
      uuid: "answer-record",
      apiBlockIndex: 1,
      timestamp: "2026-10-05T22:47:28.511Z",
      message: {
        id: "reply",
        content: [{ type: "text", text: "Here are the screenshots" }],
        stop_reason: null,
      },
    };
    const companion = {
      ...user,
      uuid: "image-companion",
      isMeta: true,
      turnCompanion: true,
      message: { content: "[Image: original 2880x1800]" },
    };
    const events = [user, thinking, answer, companion];
    const transcript = join(config.configDir, "projects", "compact-sdk");
    await mkdir(transcript, { recursive: true });
    await writeFile(
      join(transcript, `${id}.jsonl`),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    const owner = snapshot(id, directory);
    owner.currentEvents = [
      user,
      { type: "stream_event", event: { type: "message_start", message: { id: "reply" } } },
      ...events.slice(1).map((event) => {
        const sdk = { ...event } as Record<string, unknown>;
        delete sdk.apiBlockIndex;
        delete sdk.isMeta;
        delete sdk.turnCompanion;
        return sdk;
      }),
      { type: "result", subtype: "success", timestamp: "2026-10-05T22:47:29Z" },
    ];
    manager.owners.set(id, owner);
    const service = await start();
    await expect.poll(async () => (await service.detail(id)).turns[0]?.status).toBe("completed");
    const turns = (await service.detail(id)).turns;
    expect(turns).toHaveLength(1);
    expect(turns[0]?.items.map((item) => [item.id, item.type])).toEqual([
      ["original-input", "userMessage"],
      ["reply:0", "reasoning"],
      ["reply:1", "agentMessage"],
    ]);
    expect(turns[0]?.items[2]).toMatchObject({
      text: "Here are the screenshots",
      timestamp: Date.parse(answer.timestamp),
      phase: "final_answer",
    });
    expect(manager.sends).toEqual([]);
    expect(manager.creates).toEqual([]);
  });

  it("suppresses background notifications across native history, live echo and recovery", async () => {
    const { manager, config, directory, start } = await fixture();
    const id = randomUUID();
    const user = {
      type: "user",
      uuid: "original-input",
      cwd: directory,
      timestamp: 10,
      message: { content: "Check the CI run" },
    };
    const comment = {
      type: "assistant",
      uuid: "comment-record",
      timestamp: 20,
      message: {
        id: "comment",
        content: [{ type: "text", text: "Waiting for CI" }],
        stop_reason: "tool_use",
      },
    };
    const steer = {
      type: "attachment",
      uuid: "steer-record",
      renderedRole: "system",
      attachment: {
        type: "queued_command",
        source_uuid: "genuine-steer",
        commandMode: "prompt",
        origin: null,
        timestamp: 30,
        prompt: "Also check the repository contributors",
      },
    };
    const origin = { kind: "task-notification", producer: "session-task" };
    const notification = {
      type: "attachment",
      uuid: "notification-record",
      renderedRole: "system",
      attachment: {
        type: "queued_command",
        source_uuid: "notification-input",
        commandMode: "task-notification",
        origin,
        timestamp: 40,
        prompt:
          '<task-notification><summary>Background command "Wait for CI run to finish" completed (exit code 0)</summary></task-notification>',
      },
    };
    const echo = {
      type: "user",
      uuid: notification.attachment.source_uuid,
      timestamp: 40,
      origin,
      isReplay: true,
      message: { content: [{ type: "text", text: notification.attachment.prompt }] },
    };
    const history = [user, comment, steer, notification];
    const transcript = join(config.configDir, "projects", "background-notification");
    await mkdir(transcript, { recursive: true });
    await writeFile(
      join(transcript, `${id}.jsonl`),
      history.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    const owner = snapshot(id, directory);
    owner.state = "running";
    owner.awaitingResult = true;
    owner.currentEvents = [user, comment, echo];
    manager.owners.set(id, owner);
    const service = await start();
    const expectedItems = [
      ["original-input", "userMessage"],
      ["comment:0", "agentMessage"],
      ["genuine-steer", "userMessage"],
    ];
    await expect.poll(async () => (await service.detail(id)).turns[0]?.status).toBe("inProgress");
    const initial = (await service.detail(id)).turns;
    expect(initial).toHaveLength(1);
    expect(initial[0]?.id).toBe(user.uuid);
    expect(initial[0]?.items.map((item) => [item.id, item.type])).toEqual(expectedItems);

    const reply = {
      type: "assistant",
      uuid: "reply-record",
      timestamp: 50,
      message: {
        id: "reply",
        content: [{ type: "text", text: "CI completed; checking contributors" }],
        stop_reason: "end_turn",
      },
    };
    manager.emit(id, "native", reply);
    expectedItems.push(["reply:0", "agentMessage"]);
    await expect
      .poll(async () =>
        (await service.detail(id)).turns[0]?.items.map((item) => [item.id, item.type]),
      )
      .toEqual(expectedItems);
    expect((await service.detail(id)).turns).toMatchObject([
      { id: user.uuid, status: "inProgress" },
    ]);

    await service.close();
    const strippedEcho = { ...echo } as Record<string, unknown>;
    delete strippedEcho.origin;
    owner.currentEvents = [user, comment, strippedEcho, reply];
    const recovered = await start();
    await expect
      .poll(async () =>
        (await recovered.detail(id)).turns[0]?.items.map((item) => [item.id, item.type]),
      )
      .toEqual(expectedItems);
    expect((await recovered.detail(id)).turns).toMatchObject([
      { id: user.uuid, status: "inProgress" },
    ]);
    expect(manager.creates).toEqual([]);
    expect(manager.sends).toEqual([]);
    expect(manager.steers).toEqual([]);
  });

  it("projects external native history read-only and resumes its existing session UUID", async () => {
    const { manager, config, directory, start } = await fixture();
    const id = randomUUID(),
      userId = randomUUID(),
      projectRoot = join(config.configDir, "projects", "test-project");
    await mkdir(projectRoot, { recursive: true });
    const path = join(projectRoot, `${id}.jsonl`);
    const contents =
      [
        {
          type: "user",
          uuid: userId,
          cwd: directory,
          message: { role: "user", content: "Native question" },
        },
        {
          type: "assistant",
          uuid: randomUUID(),
          cwd: directory,
          message: {
            id: "msg-native",
            role: "assistant",
            content: [{ type: "text", text: "Native answer" }],
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n";
    await writeFile(path, contents);
    const before = await stat(path);
    manager.external.push({
      sessionId: id,
      cwd: directory,
      title: "Imported native session",
      managed: false,
    });
    const service = await start(),
      detail = await service.detail(id);
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]?.status).toBe("completed");
    expect(JSON.stringify(detail.turns)).toContain("Native answer");
    expect(manager.creates).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(contents);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
    await service.close();
    const restarted = await start();
    manager.accepting = true;
    // A backend can resume imported history before a browser loads thread detail.
    await restarted.enqueue(id, { input: "Resume", clientMessageId: randomUUID() });
    await waitForQueue(restarted, id, 0);
    expect(manager.creates).toEqual([]);
    expect(manager.sends[0]?.sessionId).toBe(id);
    expect(await readFile(path, "utf8")).toBe(contents);
  });

  it("projects native subagents as read-only child threads with history and live events", async () => {
    const { manager, config, directory, start } = await fixture();
    const id = randomUUID(),
      projectRoot = join(config.configDir, "projects", "test-project"),
      subagents = join(projectRoot, id, "subagents");
    await mkdir(subagents, { recursive: true });
    const user = { type: "user", uuid: randomUUID(), cwd: directory, message: { content: "Go" } };
    const launch = {
      type: "assistant",
      uuid: randomUUID(),
      timestamp: 20,
      message: {
        id: "launch",
        content: [
          {
            type: "tool_use",
            id: "agent-tool",
            name: "Agent",
            input: { description: "Inspect repo", subagent_type: "Explore", prompt: "Look" },
          },
        ],
      },
    };
    await writeFile(
      join(projectRoot, `${id}.jsonl`),
      [user, launch].map((e) => JSON.stringify(e)).join("\n"),
    );
    await writeFile(
      join(subagents, "agent-a1.meta.json"),
      JSON.stringify({ agentType: "Explore", toolUseId: "agent-tool" }),
    );
    await writeFile(
      join(subagents, "agent-a1.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "prompt",
        isSidechain: true,
        message: { content: "Look" },
      }),
    );
    const owner = snapshot(id, directory);
    owner.state = "running";
    owner.currentEvents = [user, launch];
    manager.owners.set(id, owner);
    const service = await start();
    const childId = subagentThreadId(id, "agent-tool");
    await expect
      .poll(() => service.snapshot().threads.find((thread) => thread.id === childId))
      .toMatchObject({
        title: "Inspect repo",
        state: "running",
        canAcceptDirectInput: false,
        relation: { kind: "subagent", parentThreadId: id, role: "Explore" },
      });
    expect((await service.detail(childId)).turns[0]!.items.map((item) => item.id)).toEqual([
      "prompt",
    ]);
    const frames: ServerFrame[] = [];
    service.on("frame", (frame: ServerFrame) => frames.push(frame));
    manager.emit(id, "native", {
      type: "assistant",
      parent_tool_use_id: "agent-tool",
      message: { id: "child-reply", content: [{ type: "text", text: "Found it" }] },
    });
    await expect
      .poll(async () => (await service.detail(childId)).turns[0]!.items.map((item) => item.id))
      .toEqual(["prompt", "child-reply:0"]);
    expect((await service.detail(id)).turns[0]!.items.map((item) => item.id)).not.toContain(
      "child-reply:0",
    );
    manager.emit(id, "native", {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "agent-tool", content: "Done" }] },
    });
    await expect.poll(() => service.summary(childId).state).toBe("completed");
    await expect
      .poll(async () => (await service.detail(childId)).turns[0]!.status)
      .toBe("completed");
    expect(
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event.type === "thread.upserted" &&
          frame.event.thread.id === childId,
      ),
    ).toBe(true);
    await expect(service.enqueue(childId, { input: "Hi" })).rejects.toMatchObject({ status: 409 });
  });

  it("maps pending CLI questions and tool approvals, persists drafts, and sends native responses", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID(),
      originalQuestions = [
        {
          header: "Backend",
          question: "Which mode?",
          multiSelect: true,
          options: [
            { label: "Local", description: "On this PC" },
            { label: "Remote", description: "Elsewhere" },
          ],
        },
      ];
    manager.owners.set(
      id,
      snapshot(id, directory, [
        {
          requestId: "question-request",
          toolName: "AskUserQuestion",
          input: { questions: originalQuestions },
        },
        { requestId: "bash-request", toolName: "Bash", input: { command: "pwd" } },
        {
          requestId: "edit-request",
          toolName: "Edit",
          input: { file_path: "/test/a.ts", old_string: "a", new_string: "b" },
        },
      ]),
    );
    const service = await start("manual"),
      questionKey = `${id}:question-request`;
    expect(service.summary(id).state).toBe("needsAttention");
    expect(service.attention()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: questionKey,
          kind: "userInput",
          questions: [
            expect.objectContaining({
              id: "question-0",
              multiSelect: true,
              question: "Which mode?",
            }),
          ],
        }),
        expect.objectContaining({
          id: `${id}:bash-request`,
          kind: "commandApproval",
          command: "pwd",
          cwd: directory,
          canAcceptForSession: false,
        }),
        expect.objectContaining({
          id: `${id}:edit-request`,
          kind: "fileChangeApproval",
          reason: "Edit: /test/a.ts",
          canAcceptForSession: false,
        }),
      ]),
    );
    await service.questionDraft(questionKey, {
      answers: { "question-0": ["Local"] },
      currentQuestionId: "question-0",
    });
    await service.close();
    const restarted = await start();
    expect(restarted.attention().find((item) => item.id === questionKey)).toMatchObject({
      draft: { answers: { "question-0": ["Local"] }, revision: 1 },
    });
    await restarted.respond(questionKey, {
      kind: "userInput",
      answers: { "question-0": ["Local", "Remote"] },
    });
    expect(manager.commands.at(-1)).toMatchObject({
      id,
      method: "respond",
      params: {
        targetRequestId: "question-request",
        response: {
          behavior: "allow",
          updatedInput: {
            questions: originalQuestions,
            answers: { "Which mode?": "Local, Remote" },
          },
        },
      },
    });
    await restarted.respond(`${id}:bash-request`, { kind: "approval", decision: "accept" });
    expect(manager.commands.at(-1)).toMatchObject({
      method: "respond",
      params: {
        targetRequestId: "bash-request",
        response: { behavior: "allow", updatedInput: { command: "pwd" } },
      },
    });
    await restarted.respond(`${id}:edit-request`, { kind: "approval", decision: "decline" });
    expect(manager.commands.at(-1)).toMatchObject({
      method: "respond",
      params: { targetRequestId: "edit-request", response: { behavior: "deny" } },
    });
    manager.emit(id, "request.cancelled", { requestId: "question-request" });
    await expect
      .poll(() => restarted.attention().some((item) => item.id === questionKey))
      .toBe(false);
    await expect(
      restarted.respond(questionKey, { kind: "userInput", answers: { "question-0": ["Local"] } }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("keeps an accepted steering intent visible across the original result and admits a second steering intent", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    manager.outcome = "accepted";
    const fifo = await service.enqueue(id, {
      input: "FIFO after both native inputs",
      clientMessageId: randomUUID(),
    });
    const first = await service.steer(id, {
      input: "First saved intent",
      clientMessageId: randomUUID(),
    });
    await expect.poll(() => manager.steers.length).toBe(1);
    await expect
      .poll(() => service.thread(id).queue.find((message) => message.id === first.id)?.status)
      .toBe("dispatching");
    expect(service.thread(id).deliveries[first.id]?.accepted).toBe(false);
    manager.emit(id, "native", { type: "result", subtype: "success", is_error: false });
    await service.store.flush();
    expect(service.thread(id).queue.map((message) => message.id)).toEqual([fifo.id, first.id]);
    expect(manager.sends).toEqual([]);
    const second = await service.steer(id, {
      input: "Second saved intent",
      clientMessageId: randomUUID(),
    });
    await expect.poll(() => manager.steers.length).toBe(2);
    await expect
      .poll(() => service.thread(id).queue.find((message) => message.id === second.id)?.status)
      .toBe("dispatching");
    expect(service.summary(id).queuedMessageCount).toBe(1);
    manager.emit(id, "command", {
      ...owner.commands.find((receipt) => receipt.requestId === first.id)!,
      status: "completed",
    });
    await expect.poll(() => service.thread(id).deliveries[first.id]?.accepted).toBe(true);
    expect(service.thread(id).queue.map((message) => message.id)).toEqual([fifo.id, second.id]);
    expect(manager.sends).toEqual([]);
    manager.emit(id, "command", {
      ...owner.commands.find((receipt) => receipt.requestId === second.id)!,
      status: "completed",
    });
    await expect.poll(() => service.thread(id).deliveries[second.id]?.accepted).toBe(true);
    expect(service.thread(id).queue.map((message) => message.id)).toEqual([fifo.id]);
    expect(manager.sends).toEqual([]);
    manager.outcome = "completed";
    manager.emit(id, "state", { state: "idle" });
    await waitForQueue(service, id, 0);
    expect(manager.sends.map((delivery) => delivery.requestId)).toEqual([fifo.id]);
    expect(manager.commands).toEqual([]);
  });

  it.each(["accepted", "lostAcceptedAck"] as const)(
    "preserves an %s steering intent across backend recovery without resending until native confirmation",
    async (outcome) => {
      const { manager, start, reserve, directory } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const owner = snapshot(id, directory);
      owner.state = "running";
      manager.owners.set(id, owner);
      await service.attach(id);
      manager.accepting = true;
      manager.outcome = outcome;
      const body = { input: "Saved but not echoed", clientMessageId: randomUUID() };
      await service.steer(id, body);
      await expect.poll(() => manager.steers.length).toBe(1);
      await expect.poll(() => service.thread(id).queue[0]?.status).toBe("dispatching");
      await service.close();
      const restarted = await start();
      await restarted.steer(id, body);
      restarted.schedule(id);
      await restarted.store.flush();
      expect(manager.steers).toHaveLength(1);
      expect(restarted.thread(id).queue[0]).toMatchObject({
        id: body.clientMessageId,
        text: body.input,
        status: "dispatching",
      });
      expect(restarted.thread(id).deliveries[body.clientMessageId]?.accepted).toBe(false);
      manager.emit(id, "command", {
        ...owner.commands.find((receipt) => receipt.requestId === body.clientMessageId)!,
        status: "completed",
      });
      await waitForQueue(restarted, id, 0);
      expect(restarted.thread(id).deliveries[body.clientMessageId]?.accepted).toBe(true);
      expect(manager.steers).toHaveLength(1);
      expect(manager.sends).toEqual([]);
    },
  );

  it("retains the original text when a saved steering intent becomes unknown and never automatically resends it after recovery", async () => {
    const { manager, start, reserve, directory } = await fixture();
    const service = await start(),
      id = await reserve(service);
    const owner = snapshot(id, directory);
    owner.state = "running";
    manager.owners.set(id, owner);
    await service.attach(id);
    manager.accepting = true;
    manager.outcome = "accepted";
    const body = {
      input: "Preserve this uncertain clarification",
      clientMessageId: randomUUID(),
      pasteBlocks: [{ id: "paste", text: "Original quoted context" }],
    };
    await service.steer(id, body);
    await expect.poll(() => service.thread(id).queue[0]?.status).toBe("dispatching");
    manager.emit(id, "command", {
      ...owner.commands.find((receipt) => receipt.requestId === body.clientMessageId)!,
      status: "unknown",
    });
    await expect.poll(() => service.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
    expect(service.thread(id).queue[0]).toMatchObject({
      text: body.input,
      pasteBlocks: body.pasteBlocks,
    });
    await service.close();
    const restarted = await start();
    await restarted.steer(id, body);
    restarted.schedule(id);
    await restarted.close();
    expect(restarted.thread(id).queue[0]).toMatchObject({
      id: body.clientMessageId,
      text: body.input,
      pasteBlocks: body.pasteBlocks,
      deliveryError: { retryable: false },
    });
    expect(restarted.thread(id).deliveries[body.clientMessageId]?.accepted).toBe(false);
    expect(manager.steers).toHaveLength(1);
    expect(manager.sends).toEqual([]);
  });

  it.each(["completed", "unknown"] as const)(
    "does not overwrite a newer %s command event with a delayed accepted steering response",
    async (status) => {
      const { manager, start, reserve, directory } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const owner = snapshot(id, directory);
      owner.state = "running";
      manager.owners.set(id, owner);
      await service.attach(id);
      manager.accepting = true;
      manager.outcome = "accepted";
      const nativeSteer = manager.steer.bind(manager);
      let acknowledge!: () => void;
      const ack = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      vi.spyOn(manager, "steer").mockImplementation(async (...args) => {
        const receipt = await nativeSteer(...args);
        manager.emit(id, "command", { ...receipt, status });
        await ack;
        return receipt;
      });
      const body = { input: "Race with native event", clientMessageId: randomUUID() };
      await service.steer(id, body);
      if (status === "completed")
        await expect
          .poll(() => service.thread(id).deliveries[body.clientMessageId]?.accepted)
          .toBe(true);
      else
        await expect.poll(() => service.thread(id).queue[0]?.deliveryError?.retryable).toBe(false);
      acknowledge();
      await service.close();
      const restarted = await start();
      await restarted.steer(id, body);
      await restarted.close();
      expect(manager.steers).toHaveLength(1);
      if (status === "completed") expect(restarted.thread(id).queue).toEqual([]);
      else
        expect(restarted.thread(id).queue[0]).toMatchObject({
          text: body.input,
          deliveryError: { retryable: false },
        });
      expect(
        owner.commands.find((receipt) => receipt.requestId === body.clientMessageId)?.status,
      ).toBe(status);
    },
  );

  it("requires answers and avoids inventing session-wide approval grants", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID();
    manager.owners.set(
      id,
      snapshot(id, directory, [
        {
          requestId: "question",
          toolName: "AskUserQuestion",
          input: { questions: [{ question: "Choose" }] },
        },
        { requestId: "tool", toolName: "Bash", input: { command: "pwd" } },
      ]),
    );
    const service = await start("manual");
    await expect(
      service.respond(`${id}:question`, { kind: "userInput", answers: {} }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      service.respond(`${id}:tool`, { kind: "approval", decision: "acceptForSession" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(manager.commands).toEqual([]);
    await service.respond(`${id}:tool`, { kind: "approval", decision: "cancel" });
    expect(manager.commands.at(-1)).toMatchObject({ id, method: "interrupt" });
  });
  it("offers native session grants and project rules from the CLI's permission suggestions", async () => {
    const { manager, start, directory } = await fixture();
    const id = randomUUID();
    const rule = {
      type: "addRules",
      rules: [{ toolName: "Bash", ruleContent: "mkdir -p /work/dir" }],
      behavior: "allow",
      destination: "localSettings",
    };
    const suggestions = [
      rule,
      { type: "addDirectories", directories: ["/work"], destination: "session" },
      { type: "setMode", mode: "acceptEdits", destination: "session" },
    ];
    const input = { command: "mkdir -p /work/dir" };
    manager.owners.set(
      id,
      snapshot(id, directory, [
        { requestId: "session", toolName: "Bash", input, kind: "toolApproval", suggestions },
        { requestId: "rule", toolName: "Bash", input, kind: "toolApproval", suggestions },
      ]),
    );
    const service = await start("manual");
    expect(service.attention().find((item) => item.id === `${id}:session`)).toMatchObject({
      kind: "commandApproval",
      canAcceptForSession: true,
      proposedPolicyChanges: [
        { id: "0", type: "exec", label: "Всегда разрешать в проекте: Bash(mkdir -p /work/dir)" },
      ],
    });
    await service.respond(`${id}:session`, { kind: "approval", decision: "acceptForSession" });
    expect(manager.commands.at(-1)?.params.response).toEqual({
      behavior: "allow",
      updatedInput: input,
      // Mode changes stay with ClaudeNest's own permission settings.
      updatedPermissions: [
        { ...rule, destination: "session" },
        { type: "addDirectories", directories: ["/work"], destination: "session" },
      ],
    });
    await expect(
      service.respond(`${id}:rule`, { kind: "approvalAmendment", amendmentId: "1" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await service.respond(`${id}:rule`, { kind: "approvalAmendment", amendmentId: "0" });
    expect(manager.commands.at(-1)?.params.response).toEqual({
      behavior: "allow",
      updatedInput: input,
      updatedPermissions: [rule],
    });
  });
});

describe("Claude plan rate limits", () => {
  it("shares one CLI usage read, publishes progress, and keeps the last limits after a failure", async () => {
    const { start } = await fixture();
    const service = await start();
    expect(service.snapshot().capabilities?.rateLimits).toBe(true);
    const limits = {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_000 },
      secondary: null,
    };
    let finish!: (value: typeof limits) => void;
    const read = vi
      .spyOn(service, "readRateLimits")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockImplementationOnce(async () =>
        parseClaudeUsage({ rate_limits_available: true, rate_limits: null }),
      );
    const frames: ServerFrame[] = [];
    service.on("frame", (frame: ServerFrame) => frames.push(frame));

    const first = service.refreshRateLimits();
    expect(service.refreshRateLimits()).toBe(first);
    expect(service.snapshot().codexRateLimits).toMatchObject({ limits: null, refreshing: true });
    finish(limits);
    await expect(first).resolves.toEqual(limits);
    expect(read).toHaveBeenCalledTimes(1);
    expect(service.snapshot().codexRateLimits).toMatchObject({
      limits,
      refreshing: false,
      refreshError: false,
    });

    await expect(service.refreshRateLimits()).rejects.toThrow("usage is currently unavailable");
    expect(service.snapshot().codexRateLimits).toMatchObject({
      limits,
      refreshing: false,
      refreshError: true,
    });
    expect(
      frames.map((frame) =>
        frame.type === "event" && frame.event.type === "codexRateLimits.changed"
          ? [frame.event.codexRateLimits.refreshing, frame.event.codexRateLimits.refreshError]
          : null,
      ),
    ).toEqual([
      [true, false],
      [false, false],
      [true, false],
      [false, true],
    ]);
  });
});

describe("Claude owner release upgrades", () => {
  it.each(["running", "waiting"] as const)(
    "keeps a steer-capable prior-release %s owner alive and resumes its UUID at the next idle admission",
    async (state) => {
      const { manager, start, reserve, directory, config } = await fixture();
      const service = await start(),
        id = await reserve(service);
      const owner = snapshot(id, directory);
      owner.releasePath = "/test/previous-release";
      owner.state = state;
      manager.owners.set(id, owner);
      await service.attach(id);
      manager.accepting = true;
      const first = await service.enqueue(id, {
        input: "Next turn with current delivery guidance",
        clientMessageId: randomUUID(),
      });
      await service.store.flush();
      expect(manager.commands).toEqual([]);
      expect(manager.sends).toEqual([]);
      expect(manager.owners.get(id)).toBe(owner);
      expect(service.thread(id).queue[0]).toMatchObject({ id: first.id, status: "queued" });

      manager.emit(id, "state", { state: "idle" });
      await waitForQueue(service, id, 0);
      expect(manager.commands.map((command) => command.method)).toEqual(["release"]);
      expect(manager.creates).toEqual([]);
      expect(manager.sends).toMatchObject([{ sessionId: id, requestId: first.id }]);
      expect(manager.owners.get(id)?.releasePath).toBe(config.releasePath);
      expect(manager.owners.get(id)?.runnerInstanceId).not.toBe(owner.runnerInstanceId);

      manager.emit(id, "state", { state: "idle" });
      const next = await service.enqueue(id, {
        input: "Another turn on the upgraded owner",
        clientMessageId: randomUUID(),
      });
      await waitForQueue(service, id, 0);
      expect(manager.commands.map((command) => command.method)).toEqual(["release"]);
      expect(manager.sends.map((delivery) => [delivery.sessionId, delivery.requestId])).toEqual([
        [id, first.id],
        [id, next.id],
      ]);
    },
  );
});

describe("automatic session finishing", () => {
  const now = Date.UTC(2026, 8, 29, 12, 0, 0);
  const old = now - AUTO_FINISH_INACTIVITY_MS - 1_000;
  const boundary = now - AUTO_FINISH_INACTIVITY_MS;
  const fresh = now - 60_000;

  async function seedCompleted(
    service: UiService,
    manager: FakeManager,
    id: string,
    updatedAt: number,
    overrides: Partial<{
      pinned: boolean;
      archived: boolean;
      awaitingPlanResponse: boolean;
      isError: boolean;
      interrupted: boolean;
    }> = {},
  ): Promise<void> {
    await service.enqueue(id, { clientMessageId: randomUUID(), input: "Task", images: [] });
    await waitForQueue(service, id, 0);
    if (overrides.interrupted) {
      manager.emit(id, "native", { type: "result", subtype: "interrupted" });
      manager.emit(id, "state", { state: "interrupted", awaitingResult: false });
    } else {
      manager.emit(id, "native", { type: "result", is_error: Boolean(overrides.isError) });
      manager.emit(id, "state", {
        state: overrides.isError ? "failed" : "idle",
        awaitingResult: false,
      });
    }
    const expectedState = overrides.interrupted
      ? "interrupted"
      : overrides.isError
        ? "failed"
        : "completed";
    await expect.poll(() => service.summary(id).state).toBe(expectedState);
    await service.store.update((data) => {
      const thread = data.threads[id]!;
      thread.updatedAt = updatedAt;
      thread.readAt = 0;
      thread.viewedAt = 0;
      if (overrides.pinned !== undefined) thread.pinned = overrides.pinned;
      if (overrides.archived !== undefined) thread.archived = overrides.archived;
      if (overrides.awaitingPlanResponse !== undefined) {
        thread.awaitingPlanResponse = overrides.awaitingPlanResponse;
      }
    });
  }

  it("finishes an inactive completed session (including pinned), enforces strict 72h boundary, publishes thread.upserted, and persists readAt/viewedAt", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start();
    const id = await reserve(service);
    await seedCompleted(service, manager, id, boundary, { pinned: true });

    const upserted: string[] = [];
    service.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });

    await expect(service.finishInactiveSessions(now)).resolves.toBe(0);
    expect(service.summary(id)).toMatchObject({ unread: true, unseen: true, pinned: true });

    await expect(service.finishInactiveSessions(now + 1)).resolves.toBe(1);
    expect(service.summary(id)).toMatchObject({
      state: "completed",
      unread: false,
      unseen: false,
      pinned: true,
    });
    expect(service.thread(id)).toMatchObject({ readAt: boundary, viewedAt: boundary });
    expect(upserted).toEqual([id]);
    await expect(service.finishInactiveSessions(now + 1)).resolves.toBe(0);
  });

  it("skips failed, interrupted, running, queued, needsAttention, awaitingPlanResponse, archived, and paused/deferred sessions", async () => {
    const { manager, directory, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start();

    const failedId = await reserve(service);
    await seedCompleted(service, manager, failedId, old, { isError: true });

    const interruptedId = await reserve(service);
    await seedCompleted(service, manager, interruptedId, old, { interrupted: true });

    const planId = await reserve(service);
    await seedCompleted(service, manager, planId, old, { awaitingPlanResponse: true });

    const archivedId = await reserve(service);
    await seedCompleted(service, manager, archivedId, old, { archived: true });

    const attentionId = await reserve(service);
    await seedCompleted(service, manager, attentionId, old);
    manager.emit(attentionId, "request", {
      requestId: randomUUID(),
      toolName: "AskUserQuestion",
      toolUseId: "tu-1",
      input: {
        questions: [
          {
            question: "Proceed?",
            header: "Confirm",
            options: [{ label: "Yes", description: "Continue" }],
            multiSelect: false,
          },
        ],
      },
      createdAt: old,
    });
    await expect.poll(() => service.summary(attentionId).state).toBe("needsAttention");

    const runningId = await reserve(service);
    await seedCompleted(service, manager, runningId, old);
    manager.emit(runningId, "state", { state: "running", awaitingResult: true });

    const queuedId = await reserve(service);
    await seedCompleted(service, manager, queuedId, old);
    await service.store.update((data) => {
      data.threads[queuedId]!.queue.push({
        id: randomUUID(),
        threadId: queuedId,
        text: "Next",
        createdAt: old,
        status: "queued",
      });
    });

    const idleId = await reserve(service);
    await service.store.update((data) => {
      data.threads[idleId]!.updatedAt = old;
      data.threads[idleId]!.readAt = 0;
    });

    await expect(service.finishInactiveSessions(now)).resolves.toBe(0);

    // Also verify pause / draining skips an otherwise eligible completed thread.
    const eligibleId = await reserve(service);
    await seedCompleted(service, manager, eligibleId, old);
    manager.accepting = false;
    await expect(service.finishInactiveSessions(now)).resolves.toBe(0);
    expect(service.summary(eligibleId).unread).toBe(true);

    manager.accepting = true;
    expect(directory).toBeTruthy();
    await expect(service.finishInactiveSessions(now)).resolves.toBe(1);
    expect(service.summary(eligibleId)).toMatchObject({ unread: false, unseen: false });
  });

  it("holds parent while a nested worker child is fresh, cascades descendants before parent once >72h, and finishes orphaned worker children", async () => {
    const { manager, start, reserve } = await fixture();
    manager.accepting = true;
    const service = await start();
    const parentId = await reserve(service);
    const childId = await reserve(service);
    const readParentId = await reserve(service);
    const orphanId = await reserve(service);

    service.setWorkerSummaryProvider(
      (id) => {
        if (id === childId) {
          return {
            workerSession: { name: "Child", workerId: "w-child", parentThreadId: parentId },
          };
        }
        if (id === orphanId) {
          return {
            workerSession: { name: "Orphan", workerId: "w-orphan", parentThreadId: readParentId },
          };
        }
        return {};
      },
      () => undefined,
    );

    await seedCompleted(service, manager, parentId, old);
    await seedCompleted(service, manager, childId, fresh);
    await seedCompleted(service, manager, readParentId, fresh);
    await seedCompleted(service, manager, orphanId, old);
    await service.store.update((data) => {
      data.threads[readParentId]!.readAt = fresh;
      data.threads[readParentId]!.viewedAt = fresh;
    });

    await expect(service.finishInactiveSessions(now)).resolves.toBe(1);
    expect(service.summary(orphanId)).toMatchObject({ unread: false, unseen: false });
    expect(service.summary(parentId).unread).toBe(true);
    expect(service.summary(childId).unread).toBe(true);

    await service.store.update((data) => {
      data.threads[childId]!.updatedAt = old;
    });
    const upserted: string[] = [];
    service.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });
    await expect(service.finishInactiveSessions(now)).resolves.toBe(2);
    expect(service.summary(parentId)).toMatchObject({ unread: false, unseen: false });
    expect(service.summary(childId)).toMatchObject({ unread: false, unseen: false });
    expect(upserted).toEqual([childId, parentId]);
  });

  it("runs periodic auto-finish after initialize/resume and stops cleanly on close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { manager, start, reserve } = await fixture();
    const service = await start();
    const id = await reserve(service);
    manager.accepting = true;
    await seedCompleted(service, manager, id, old);
    manager.accepting = false;

    try {
      const spy = vi.spyOn(service, "finishInactiveSessions");
      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(service.summary(id).unread).toBe(true);

      manager.accepting = true;
      service.resumeAutoFinish();
      await vi.advanceTimersByTimeAsync(0);
      expect(spy).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(service.summary(id).unread).toBe(false));

      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS);
      expect(spy).toHaveBeenCalledTimes(3);

      await service.close();
      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS * 2);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
