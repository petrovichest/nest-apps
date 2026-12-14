import { SESSION_MCP_NAME } from "@codexnest/protocol";
import { ensureBuiltinGrillingSkill } from "@nest-apps/kanban";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config";
import type { ClaudeAccounts, ClaudeLaunchAccount } from "./accounts";
import { listHistory, readHistory } from "./history";
import { readJson, writeJsonAtomic } from "./io";
import { artifactSessionKey } from "./artifact-tool";
import { RunnerConnection } from "./rpc";
import {
  AppError,
  assertUuid,
  RUNNER_PROTOCOL_VERSION,
  type RunnerDescriptor,
  type RunnerSnapshot,
  type RunnerAttachment,
  type ClaudePermissionMode,
  type CommandReceipt,
} from "./types";
import {
  AUTH_CONTINUATION_MESSAGE,
  QUOTA_CONTINUATION_MESSAGE,
  quotaModel,
} from "./quota-recovery";

const exec = promisify(execFile);
export interface SessionLauncher {
  available(): Promise<void>;
  start(descriptor: RunnerDescriptor, descriptorPath: string): Promise<void>;
  active(sessionId: string): Promise<boolean>;
  stop(sessionId: string): Promise<void>;
}

export class SystemdLauncher implements SessionLauncher {
  constructor(
    private readonly envFile: string,
    private readonly unitPrefix = "claudenest-session",
  ) {}
  async available(): Promise<void> {
    try {
      await exec("systemctl", ["--user", "show", "-p", "Version"], { timeout: 5_000 });
    } catch {
      throw new AppError(
        "unavailable",
        "A systemd user manager is required; enable linger for unattended sessions",
        503,
      );
    }
  }
  async active(sessionId: string): Promise<boolean> {
    try {
      const { stdout } = await exec(
        "systemctl",
        [
          "--user",
          "show",
          `${this.unitPrefix}-${sessionId}.service`,
          "-p",
          "ActiveState",
          "--value",
        ],
        { timeout: 5_000 },
      );
      return ["active", "activating", "reloading", "deactivating"].includes(stdout.trim());
    } catch {
      throw new AppError("unavailable", "Cannot verify the session service state", 503);
    }
  }
  private async cleanFailedUnit(sessionId: string): Promise<void> {
    const unit = `${this.unitPrefix}-${sessionId}.service`;
    const { stdout } = await exec(
      "systemctl",
      ["--user", "show", unit, "-p", "ActiveState", "-p", "ControlGroup"],
      { timeout: 5_000 },
    );
    const properties = Object.fromEntries(
      stdout
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    if (properties.ActiveState !== "failed") return;
    if (properties.ControlGroup) {
      const processes = await readFile(
        join("/sys/fs/cgroup", properties.ControlGroup, "cgroup.procs"),
        "utf8",
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (processes.trim())
        throw new AppError(
          "unavailable",
          "Session service still contains processes; privileged child processes may require cleanup",
          503,
        );
    }
    await exec("systemctl", ["--user", "reset-failed", unit], { timeout: 5_000 });
  }
  async stop(sessionId: string): Promise<void> {
    const unit = `${this.unitPrefix}-${sessionId}.service`;
    // Native interruption already had its grace period. Target this unit only.
    try {
      await exec("systemctl", ["--user", "stop", "--no-block", unit], { timeout: 5_000 });
    } catch (error) {
      if (await this.active(sessionId)) throw error;
    }
    if (await this.active(sessionId)) {
      try {
        await exec("systemctl", ["--user", "kill", "--signal=SIGKILL", "--kill-whom=all", unit], {
          timeout: 5_000,
        });
      } catch (error) {
        if (await this.active(sessionId)) throw error;
      }
    }
    const deadline = Date.now() + 5_000;
    while (await this.active(sessionId)) {
      if (Date.now() >= deadline)
        throw new AppError("unavailable", "Session service is still stopping", 503);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await this.cleanFailedUnit(sessionId);
  }
  async start(descriptor: RunnerDescriptor, descriptorPath: string): Promise<void> {
    if (await this.active(descriptor.sessionId)) return;
    await this.cleanFailedUnit(descriptor.sessionId);
    // ExecStart has systemd's own $ expansion even without a shell.
    const literal = (value: string) => value.replaceAll("$", "$$");
    try {
      await exec(
        "systemd-run",
        [
          "--user",
          "--collect",
          "--quiet",
          "--service-type=exec",
          `--unit=${this.unitPrefix}-${descriptor.sessionId}`,
          "--property=Restart=no",
          "--property=KillMode=control-group",
          "--property=UMask=0077",
          `--property=EnvironmentFile=${this.envFile}`,
          `--working-directory=${descriptor.releasePath}`,
          "--",
          literal(descriptor.nodeBin),
          literal(descriptor.runnerPath),
          "--descriptor",
          literal(descriptorPath),
        ],
        { timeout: 10_000 },
      );
    } catch {
      // A retry must reconnect to an existing owner, never replace its service.
      if (!(await this.active(descriptor.sessionId)))
        throw new AppError("unavailable", "Could not launch the Claude session service", 503);
    }
  }
}

type LaunchIntent = { sessionId: string; requestId: string; fingerprint: string };
type MessageContent = {
  files?: RunnerAttachment[];
  images?: RunnerAttachment[];
  workerMemory?: string;
  workerContext?: string;
};
type CreateSession = {
  endpoint?: string | null;
  sessionId: string;
  requestId: string;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  permissionMode?: ClaudePermissionMode;
} & MessageContent;

export class SessionManager {
  private connections = new Map<string, RunnerConnection>();
  private sessionMessagingMcp?: (id: string) => { url: string; headers: Record<string, string> };
  private workerSession?: (id: string) => boolean;
  private browserLaunch?: (
    id: string,
  ) => { bindingId: string; mcpConfig: Record<string, unknown> } | undefined;
  private locks = new Map<string, Promise<unknown>>();
  private stopping = new Set<string>();
  private closing = false;
  private paused = false;
  private lease?: NodeJS.Timeout;
  constructor(
    readonly config: Config,
    readonly launcher: SessionLauncher = new SystemdLauncher(
      config.serverEnvFile,
      config.openRouter ? "opennest-claude-session" : undefined,
    ),
    readonly accounts?: ClaudeAccounts,
  ) {}

  async initialize(): Promise<void> {
    await ensureBuiltinGrillingSkill(join(this.config.configDir, "skills"), {
      ifMissingOnly: true,
    }).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      const label = this.config.openRouter ? "OpenNest" : "ClaudeNest";
      process.stderr.write(`${label}: Could not materialize built-in grilling skill: ${detail}\n`);
    });
    await this.launcher.available();
    this.paused = this.config.startPaused ?? false;
    // A failed updater can leave the rollback API paused before it starts listening.
    // Cover startup too; prepare() only arms its lease after the API is reachable.
    if (this.paused) {
      this.lease = setTimeout(() => this.resume(), 5 * 60_000);
      this.lease.unref();
    }
  }

  /** Supplies the browser MCP configuration for owners launched from now on. */
  setBrowserLaunch(provider: NonNullable<SessionManager["browserLaunch"]>): void {
    this.browserLaunch = provider;
  }

  setSessionMessagingMcp(provider: NonNullable<SessionManager["sessionMessagingMcp"]>): void {
    this.sessionMessagingMcp = provider;
  }

  get artifactsEnabled(): boolean {
    return Boolean(this.config.openRouter && this.sessionMessagingMcp);
  }

  setWorkerMemorySessions(provider: NonNullable<SessionManager["workerSession"]>): void {
    this.workerSession = provider;
  }

  private directory(id: string): string {
    assertUuid(id, "sessionId");
    return join(this.config.stateDir, "sessions", id.toLowerCase());
  }
  private descriptorPath(id: string): string {
    return join(this.directory(id), "descriptor.json");
  }

  private withLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(operation);
    this.locks.set(id, result);
    void result
      .finally(() => {
        if (this.locks.get(id) === result) this.locks.delete(id);
      })
      .catch(() => undefined);
    return result;
  }

  private assertAccepting(): void {
    if (this.closing || this.paused)
      throw new AppError("unavailable", "ClaudeNest is preparing an application restart", 503);
  }

  async descriptor(id: string): Promise<RunnerDescriptor | undefined> {
    return readJson<RunnerDescriptor>(this.descriptorPath(id));
  }

  private async connect(id: string, timeoutMs = 1_000): Promise<RunnerConnection> {
    const saved = this.connections.get(id);
    if (saved) return saved;
    const descriptor = await this.descriptor(id);
    if (!descriptor) throw new AppError("not_found", "This session has no ClaudeNest owner", 404);
    const connection = await RunnerConnection.open(descriptor.socketPath, timeoutMs);
    try {
      const hello = await connection.request<RunnerSnapshot>("hello", undefined, timeoutMs);
      if (
        hello.sessionId !== id ||
        hello.protocolVersion !== RUNNER_PROTOCOL_VERSION ||
        hello.releasePath !== descriptor.releasePath ||
        !hello.runnerInstanceId
      ) {
        throw new AppError("conflict", "Runner ownership or protocol could not be verified", 409);
      }
    } catch (error) {
      connection.close();
      throw error;
    }
    if (this.closing) {
      connection.close();
      throw new AppError("unavailable", "Backend is closing", 503);
    }
    const other = this.connections.get(id);
    if (other) {
      connection.close();
      return other;
    }
    this.connections.set(id, connection);
    connection.once("close", () => {
      if (this.connections.get(id) === connection) this.connections.delete(id);
    });
    return connection;
  }

  private async launch(descriptor: RunnerDescriptor): Promise<RunnerConnection> {
    if (this.stopping.has(descriptor.sessionId))
      throw new AppError("unavailable", "Session is stopping", 503);
    if (!(await this.launcher.active(descriptor.sessionId))) {
      try {
        const existing = await RunnerConnection.open(descriptor.socketPath, 500);
        existing.close();
        throw new AppError("conflict", "An unverified owner still holds this socket", 409);
      } catch (error) {
        if (error instanceof AppError) throw error;
        await unlink(descriptor.socketPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
    await writeJsonAtomic(this.descriptorPath(descriptor.sessionId), descriptor);
    if (this.stopping.has(descriptor.sessionId))
      throw new AppError("unavailable", "Session is stopping", 503);
    await this.launcher.start(descriptor, this.descriptorPath(descriptor.sessionId));
    if (this.stopping.has(descriptor.sessionId)) {
      await this.launcher.stop(descriptor.sessionId);
      throw new AppError("unavailable", "Session is stopping", 503);
    }
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      if (this.stopping.has(descriptor.sessionId))
        throw new AppError("unavailable", "Session is stopping", 503);
      try {
        const connection = await this.connect(descriptor.sessionId);
        const snapshot = await connection.request<RunnerSnapshot>("snapshot");
        if (snapshot.state === "failed" || snapshot.state === "closed")
          throw new AppError("conflict", "Claude session failed during initialization", 409);
        if (snapshot.state !== "starting") return connection;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch (error) {
        if (error instanceof AppError && error.code === "conflict") throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new AppError(
      "unavailable",
      "Runner did not become ready; retry with the same IDs to reconcile",
      503,
    );
  }

  private async makeDescriptor(
    id: string,
    cwd: string,
    resume: boolean,
    model?: string,
    effort?: string,
    permissionMode?: ClaudePermissionMode,
    account?: ClaudeLaunchAccount,
    endpoint?: string | null,
  ): Promise<RunnerDescriptor> {
    const canonicalCwd = await realpath(cwd).catch(() => {
      throw new AppError("invalid_request", "Project directory does not exist");
    });
    if (!(await stat(canonicalCwd)).isDirectory())
      throw new AppError("invalid_request", "Project path must be a directory");
    const openRouter = this.config.openRouter;
    if (openRouter) {
      model ??= openRouter.models.find((item) => item.isDefault)?.id;
      if (!openRouter.models.some((item) => item.id === model))
        throw new AppError("invalid_request", "Model is not in the OpenRouter catalog");
      permissionMode ??= "manual";
    }
    const selected = account ?? (await this.accounts?.launchAccount());
    const browser = this.browserLaunch?.(id);
    const messaging = this.sessionMessagingMcp?.(id);
    const mcpConfigPath = join(this.directory(id), browser ? "browser-mcp.json" : "nest-mcp.json");
    if (browser || messaging) {
      // Endpoint credentials stay in the private file, not in process arguments.
      await writeJsonAtomic(mcpConfigPath, {
        mcpServers: {
          ...(browser?.mcpConfig.mcpServers as Record<string, unknown> | undefined),
          ...(messaging ? { [SESSION_MCP_NAME]: { type: "http", ...messaging } } : {}),
        },
      });
    }
    return {
      sessionId: id,
      cwd: canonicalCwd,
      claudeBin: this.config.claudeBin,
      nodeBin: this.config.nodeBin,
      releasePath: this.config.releasePath,
      runnerPath: this.config.runnerPath,
      configDir: selected?.configDir ?? this.config.configDir,
      ...(openRouter
        ? {
            proxy: openRouter.proxy,
            openRouter: {
              keyFile: openRouter.keyFile,
              ...(endpoint && model ? { endpoint: { model, slug: endpoint } } : {}),
            },
          }
        : {}),
      ...(selected
        ? {
            accountId: selected.accountId,
            proxy: selected.proxy,
            defaultConfig: selected.defaultConfig,
          }
        : {}),
      socketPath: join(this.config.runtimeDir, `${id}.sock`),
      stateDirectory: this.directory(id),
      resume,
      model,
      effort,
      permissionMode,
      attachmentRoot: join(this.config.stateDir, "attachments"),
      ...(browser ? { browser: { bindingId: browser.bindingId, configPath: mcpConfigPath } } : {}),
      ...(messaging ? { sessionMessagingConfigPath: mcpConfigPath } : {}),
      ...(openRouter && messaging
        ? { artifactSigningKey: artifactSessionKey(this.config.token, id) }
        : {}),
      ...(this.workerSession?.(id) ? { workerTurnMemory: true } : {}),
      protocolVersion: RUNNER_PROTOCOL_VERSION,
    };
  }

  private async assertNotExternallyActive(id: string): Promise<void> {
    let sessions: Array<Record<string, unknown>>;
    try {
      const account = await this.accounts?.launchAccount();
      const { stdout } = await exec(this.config.claudeBin, ["agents", "--json"], {
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: account?.defaultConfig
            ? undefined
            : (account?.configDir ?? this.config.configDir),
        },
      });
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) throw new Error("Invalid session roster");
      sessions = parsed as Array<Record<string, unknown>>;
    } catch {
      throw new AppError(
        "conflict",
        "Cannot verify whether the native session is already controlled elsewhere",
        409,
      );
    }
    const active = sessions.some((item) => {
      return [item.sessionId, item.session_id, item.id].some(
        (value) => typeof value === "string" && value.toLowerCase() === id,
      );
    });
    if (active)
      throw new AppError(
        "conflict",
        "This native session is controlled by another Claude process",
        409,
      );
  }

  async create(input: CreateSession): Promise<unknown> {
    this.assertAccepting();
    assertUuid(input.sessionId, "sessionId");
    assertUuid(input.requestId, "requestId");
    const id = input.sessionId.toLowerCase();
    return this.withLock(id, async () => {
      const descriptor = await this.makeDescriptor(
        id,
        input.cwd,
        false,
        input.model,
        input.effort,
        input.permissionMode,
        undefined,
        input.endpoint,
      );
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            cwd: descriptor.cwd,
            prompt: input.prompt,
            model: input.model ?? null,
            ...(input.endpoint ? { endpoint: input.endpoint } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
            ...(input.files?.length ? { files: input.files } : {}),
            ...(input.images?.length ? { images: input.images } : {}),
          }),
        )
        .digest("hex");
      const intentPath = join(this.directory(id), "launch.json");
      const intent = await readJson<LaunchIntent>(intentPath);
      if (intent && (intent.requestId !== input.requestId || intent.fingerprint !== fingerprint))
        throw new AppError(
          "conflict",
          "Session creation ID was already used for different input",
          409,
        );
      await mkdir(this.directory(id), { recursive: true, mode: 0o700 });
      let connection: RunnerConnection;
      if (intent) {
        try {
          connection = await this.connect(id);
        } catch (error) {
          if (error instanceof AppError && error.code === "conflict") throw error;
          if (await this.launcher.active(id))
            throw new AppError(
              "unavailable",
              "Existing owner is not reachable; it will not be replaced",
              503,
            );
          const state = await readJson<RunnerSnapshot>(
            join(this.directory(id), "runner-state.json"),
          );
          if (state || (await this.hasNativeHistory(id)))
            throw new AppError(
              "conflict",
              "The previous owner ended; explicitly resume with a new message ID",
              409,
            );
          connection = await this.launch(descriptor);
        }
      } else {
        if ((await this.hasNativeHistory(id)) || (await this.launcher.active(id)))
          throw new AppError("conflict", "Session ID already exists", 409);
        await writeJsonAtomic(intentPath, {
          sessionId: id,
          requestId: input.requestId,
          fingerprint,
        } satisfies LaunchIntent);
        connection = await this.launch(descriptor);
      }
      return connection.request("send", {
        requestId: input.requestId,
        text: input.prompt,
        ...(input.files?.length ? { files: input.files } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.workerMemory === undefined ? {} : { workerMemory: input.workerMemory }),
        ...(input.workerContext === undefined ? {} : { workerContext: input.workerContext }),
      });
    });
  }

  private async hasNativeHistory(id: string): Promise<boolean> {
    try {
      await readHistory(this.config.configDir, id);
      return true;
    } catch (error) {
      if ((error as any).code === "not_found" || (error as any).code === "ENOENT") return false;
      throw error;
    }
  }

  async send(
    id: string,
    requestId: string,
    prompt: string,
    content?: MessageContent,
    launch?: {
      model?: string;
      effort?: string;
      permissionMode?: ClaudePermissionMode;
      endpoint?: string | null;
    },
  ): Promise<unknown> {
    this.assertAccepting();
    assertUuid(id, "sessionId");
    assertUuid(requestId, "requestId");
    id = id.toLowerCase();
    return this.withLock(id, async () => {
      let connection: RunnerConnection;
      try {
        connection = await this.connect(id);
      } catch (error) {
        if (error instanceof AppError && error.code === "conflict") throw error;
        if (await this.launcher.active(id))
          throw new AppError("unavailable", "Existing session owner is not reachable", 503);
        const previous = await this.descriptor(id);
        const receipts = await readJson<Array<{ requestId: string }>>(
          join(this.directory(id), "commands.json"),
        );
        if (receipts?.some((receipt) => receipt.requestId === requestId))
          throw new AppError(
            "conflict",
            "Previous command outcome requires reconciliation; use a new ID only for an explicit new message",
            409,
          );
        const history = await readHistory(this.config.configDir, id);
        await this.assertNotExternallyActive(id);
        connection = await this.launch(
          await this.makeDescriptor(
            id,
            previous?.cwd ?? history.cwd,
            true,
            launch?.model ?? previous?.model,
            launch?.effort ?? previous?.effort,
            launch?.permissionMode ?? previous?.permissionMode,
            undefined,
            launch?.endpoint === undefined ? previous?.openRouter?.endpoint?.slug : launch.endpoint,
          ),
        );
      }
      return connection.request("send", { requestId, text: prompt, ...content });
    });
  }

  /** Busy input never starts or replaces a missing native owner. */
  async steer(
    id: string,
    requestId: string,
    prompt: string,
    content?: MessageContent,
  ): Promise<unknown> {
    this.assertAccepting();
    assertUuid(id, "sessionId");
    assertUuid(requestId, "requestId");
    id = id.toLowerCase();
    return this.withLock(id, async () =>
      (await this.connect(id)).request("steer", { requestId, text: prompt, ...content }),
    );
  }

  async command(
    id: string,
    method: "interrupt" | "respond" | "release" | "setModel" | "setPermissionMode",
    params: unknown,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    this.assertAccepting();
    assertUuid(id, "sessionId");
    id = id.toLowerCase();
    return this.withLock(id, async () =>
      (await this.connect(id)).request(method, params, timeoutMs),
    );
  }

  async snapshot(id: string): Promise<RunnerSnapshot> {
    assertUuid(id, "sessionId");
    return (await this.connect(id.toLowerCase())).request<RunnerSnapshot>("snapshot");
  }

  /** Explicit user stop only; serialize against admission and protect a replacement owner. */
  async stop(id: string, runnerInstanceId?: string): Promise<void> {
    assertUuid(id, "sessionId");
    this.stopping.add(id);
    try {
      const saved = await this.savedSnapshot(id);
      if (runnerInstanceId && saved && saved.runnerInstanceId !== runnerInstanceId)
        throw new AppError("conflict", "Session owner changed; stop the current task again", 409);
      // Closing pending RPC frees admission locks; service termination must not wait
      // behind an unresponsive command or a launch readiness timeout.
      this.connections.get(id)?.close();
      this.connections.delete(id);
      await this.launcher.stop(id);
      await this.locks.get(id)?.catch(() => undefined);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "unavailable",
        "Could not stop the session service; check its remaining processes and service permissions",
        503,
      );
    } finally {
      this.stopping.delete(id);
    }
  }

  /** Read-only recovery evidence when the API missed a terminal owner event. */
  async savedSnapshot(id: string): Promise<RunnerSnapshot | undefined> {
    return readJson<RunnerSnapshot>(join(this.directory(id), "runner-state.json"));
  }

  async recoverQuota(
    id: string,
    recovery: {
      reason?: "authentication";
      failedRunnerInstanceId: string;
      failedAccountId?: string;
      model?: string;
      failedResetAt?: number;
      wasWaiting?: boolean;
      continuationId: string;
    },
    allowed: () => boolean,
    options?: { targetAccountId?: string },
  ): Promise<{ state: "waiting" | "continued" | "cancelled"; receipt?: CommandReceipt }> {
    this.assertAccepting();
    assertUuid(id, "sessionId");
    assertUuid(recovery.continuationId, "continuationId");
    id = id.toLowerCase();
    const targetAccountId = options?.targetAccountId;
    const manual = Boolean(targetAccountId);
    return this.withLock(id, async () => {
      if (!allowed() || !this.accounts) return { state: "cancelled" };
      if (!manual && !this.accounts.status().autoSwitch) return { state: "waiting" };
      let connection = await this.connect(id).catch((error) => {
        if (error instanceof AppError && error.code === "conflict") throw error;
        return undefined;
      });
      const snapshot = await connection?.request<RunnerSnapshot>("snapshot");
      let previous = await this.descriptor(id);
      if (!previous) throw new AppError("conflict", "Missing failed session descriptor", 409);
      if (!snapshot) {
        if (await this.launcher.active(id))
          throw new AppError("unavailable", "Existing session owner is not reachable", 503);
        const receipts = await readJson<CommandReceipt[]>(
          join(this.directory(id), "commands.json"),
        );
        if (receipts?.some((item) => item.requestId === recovery.continuationId))
          throw new AppError(
            "conflict",
            "Continuation outcome requires reconciliation; it will not be resent",
            409,
          );
      }
      const existing = snapshot?.commands.find(
        (item) => item.requestId === recovery.continuationId,
      );
      if (existing) {
        if (existing.status === "unknown")
          throw new AppError(
            "conflict",
            "Continuation outcome requires reconciliation; it will not be resent",
            409,
          );
        return { state: "continued", receipt: existing };
      }
      if (
        (!snapshot && previous.quotaRecoveryId === recovery.continuationId) ||
        (snapshot && snapshot.runnerInstanceId !== recovery.failedRunnerInstanceId)
      ) {
        if (previous.quotaRecoveryId !== recovery.continuationId)
          throw new AppError("conflict", "A different owner has already resumed this session", 409);
        if (snapshot?.state === "failed")
          throw new AppError(
            "conflict",
            "The continuation owner failed before admitting the task",
            409,
          );
      } else {
        const failedAccountId =
          recovery.failedAccountId ??
          previous.accountId ??
          this.accounts.accountIdForConfigDir(previous.configDir);
        let next: ClaudeLaunchAccount | null;
        if (manual) {
          if (failedAccountId && targetAccountId === failedAccountId) return { state: "waiting" };
          next = await this.accounts.launchAccount(targetAccountId);
        } else {
          const canReuseFailed =
            recovery.wasWaiting &&
            (!recovery.failedResetAt || recovery.failedResetAt <= Date.now());
          next = await this.accounts.rotate(
            canReuseFailed ? undefined : failedAccountId,
            recovery.model ??
              quotaModel(snapshot?.model ?? previous.model, snapshot?.supportedModels),
            { refresh: !recovery.wasWaiting },
          );
        }
        if (!allowed()) return { state: "cancelled" };
        if (!manual && !this.accounts.status().autoSwitch) return { state: "waiting" };
        if (!next) return { state: "waiting" };
        if (snapshot) {
          if (
            snapshot.awaitingResult ||
            snapshot.pendingRequests.length ||
            !["idle", "interrupted", "failed", "closed"].includes(snapshot.state)
          )
            throw new AppError(
              "unavailable",
              "Failed task has not released its native result yet",
              503,
            );
          if (snapshot.state !== "closed")
            await connection!.request("release", { requestId: recovery.continuationId });
        }
        const deadline = Date.now() + 10_000;
        while (await this.launcher.active(id)) {
          if (Date.now() >= deadline)
            throw new AppError("unavailable", "Previous Claude owner is still stopping", 503);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        this.connections.get(id)?.close();
        this.connections.delete(id);
        if (!allowed()) return { state: "cancelled" };
        if (!manual && !this.accounts.status().autoSwitch) return { state: "waiting" };
        const nextDescriptor = await this.makeDescriptor(
          id,
          previous.cwd,
          true,
          previous.model,
          previous.effort,
          previous.permissionMode,
          next,
        );
        nextDescriptor.quotaRecoveryId = recovery.continuationId;
        connection = await this.launch(nextDescriptor);
        previous = nextDescriptor;
      }
      if (!allowed()) return { state: "cancelled" };
      if (!manual && !this.accounts.status().autoSwitch) return { state: "waiting" };
      if (!connection) {
        if (await this.launcher.active(id))
          throw new AppError("unavailable", "Existing session owner is not reachable", 503);
        // No command is replayed after an unacknowledged write to an old owner.
        const receipts = await readJson<CommandReceipt[]>(
          join(this.directory(id), "commands.json"),
        );
        if (receipts?.some((item) => item.requestId === recovery.continuationId))
          throw new AppError(
            "conflict",
            "Continuation outcome requires reconciliation; it will not be resent",
            409,
          );
        connection = await this.launch(previous);
      }
      const receipt = await connection.request<CommandReceipt>("send", {
        requestId: recovery.continuationId,
        text:
          recovery.reason === "authentication"
            ? AUTH_CONTINUATION_MESSAGE
            : QUOTA_CONTINUATION_MESSAGE,
      });
      return { state: "continued", receipt };
    });
  }

  async subscribe(id: string): Promise<RunnerConnection> {
    assertUuid(id, "sessionId");
    id = id.toLowerCase();
    const descriptor = await this.descriptor(id);
    if (!descriptor) throw new AppError("not_found", "No live ClaudeNest owner", 404);
    const connection = await RunnerConnection.open(descriptor.socketPath);
    try {
      const hello = await connection.request<RunnerSnapshot>("hello");
      if (
        hello.sessionId !== id ||
        hello.protocolVersion !== RUNNER_PROTOCOL_VERSION ||
        hello.releasePath !== descriptor.releasePath ||
        !hello.runnerInstanceId
      )
        throw new AppError("conflict", "Runner ownership could not be verified", 409);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async list(cwd?: string): Promise<unknown[]> {
    const history = await listHistory(this.config.configDir, cwd);
    const items = new Map(
      history.map((item) => [
        item.sessionId,
        { ...item, managed: false } as Record<string, unknown>,
      ]),
    );
    const dirs = await readdir(join(this.config.stateDir, "sessions")).catch(() => [] as string[]);
    await Promise.all(
      dirs
        .filter((id) => /^[0-9a-f-]{36}$/.test(id))
        .map(async (id) => {
          const descriptor = await this.descriptor(id);
          if (!descriptor || (cwd && descriptor.cwd !== cwd)) return;
          let snapshot: RunnerSnapshot | undefined;
          try {
            snapshot = await this.snapshot(id);
          } catch {
            snapshot = await readJson<RunnerSnapshot>(
              join(this.directory(id), "runner-state.json"),
            );
          }
          items.set(id, {
            ...items.get(id),
            sessionId: id,
            cwd: descriptor.cwd,
            managed: true,
            state: this.connections.has(id) ? snapshot?.state : "unavailable",
            releasePath: descriptor.releasePath,
          });
        }),
    );
    return [...items.values()];
  }

  async prepare(
    protocols: number[],
  ): Promise<{ supportedRunnerProtocols: number[]; runners: number; releasePaths: string[] }> {
    this.paused = true;
    try {
      await Promise.all([...this.locks.values()].map((pending) => pending.catch(() => undefined)));
      const dirs = await readdir(join(this.config.stateDir, "sessions")).catch(
        () => [] as string[],
      );
      const snapshots: RunnerSnapshot[] = [];
      for (const id of dirs) {
        if (!/^[0-9a-f-]{36}$/.test(id)) continue;
        try {
          snapshots.push(await this.snapshot(id));
        } catch (error) {
          if (await this.launcher.active(id)) throw error;
        }
      }
      if (snapshots.some((snapshot) => !protocols.includes(snapshot.protocolVersion)))
        throw new AppError(
          "conflict",
          "Target backend cannot recover all live runner protocols",
          409,
        );
      if (this.lease) clearTimeout(this.lease);
      this.lease = setTimeout(() => this.resume(), 120_000);
      this.lease.unref();
      return {
        supportedRunnerProtocols: [RUNNER_PROTOCOL_VERSION],
        runners: snapshots.length,
        releasePaths: [...new Set(snapshots.map((snapshot) => snapshot.releasePath))],
      };
    } catch (error) {
      this.resume();
      throw error;
    }
  }

  resume(): void {
    this.paused = false;
    if (this.lease) clearTimeout(this.lease);
    this.lease = undefined;
  }
  get accepting(): boolean {
    return !this.paused && !this.closing;
  }
  async close(): Promise<void> {
    this.closing = true;
    this.resume();
    await Promise.all([...this.locks.values()].map((pending) => pending.catch(() => undefined)));
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
  }
}
