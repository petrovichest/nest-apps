import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, openSync } from "node:fs";
import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { clientSupportsSessionResume, RpcError } from "./acp";
import {
  ACCOUNT_RUNTIME_PROTOCOL_VERSION,
  accountRuntimeDirectory,
  accountRuntimeSocketPath,
  accountRuntimeUnitName,
  readPrivateJson,
  writePrivateJson,
  type AccountRuntimeDescriptor,
  type AccountRuntimeState,
  type RuntimeAttachResult,
  type RuntimeEvent,
  type RuntimePromptStartResult,
} from "./account-runtime-protocol";

const exec = promisify(execFile);
const MAX_FRAME_BUFFER_BYTES = 32 * 1024 * 1024;

export class AccountRuntimeError extends Error {
  constructor(message = "Could not connect to the Gemini account runtime") {
    super(message);
    this.name = "AccountRuntimeError";
  }
}

export interface AccountRuntimeLauncher {
  start(
    descriptor: AccountRuntimeDescriptor,
    descriptorPath: string,
    workerPath: string,
  ): Promise<void>;
  stop(descriptor: AccountRuntimeDescriptor): Promise<void>;
}

export async function isSystemdUserAvailable(): Promise<boolean> {
  try {
    await exec("systemctl", ["--user", "show", "--property=Version"], { timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

/** Transient systemd --user service launcher for production GeminiNest account runtimes. */
export class SystemdAccountRuntimeLauncher implements AccountRuntimeLauncher {
  constructor(
    private readonly options: {
      nodeBin: string;
      releasePath: string;
    },
  ) {}

  private unit(descriptor: AccountRuntimeDescriptor): string {
    return accountRuntimeUnitName(descriptor.stateDir, descriptor.id);
  }

  async start(
    descriptor: AccountRuntimeDescriptor,
    descriptorPath: string,
    workerPath: string,
  ): Promise<void> {
    const unit = this.unit(descriptor);
    try {
      const { stdout } = await exec(
        "systemctl",
        ["--user", "show", unit, "-p", "ActiveState", "-p", "ControlGroup"],
        { timeout: 5_000 },
      );
      const properties = Object.fromEntries(
        stdout
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      if (
        ["active", "activating", "reloading", "deactivating"].includes(properties.ActiveState ?? "")
      )
        return;
      if (properties.ControlGroup) {
        const members = await readFile(
          join("/sys/fs/cgroup", properties.ControlGroup, "cgroup.procs"),
          "utf8",
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        if (members.trim()) {
          throw new AccountRuntimeError("The previous Gemini account runtime has not stopped");
        }
      }
      if (properties.ActiveState === "failed") {
        await exec("systemctl", ["--user", "reset-failed", unit], { timeout: 5_000 });
      }
      await rm(join(descriptor.directory, "runtime.json"), { force: true });
      const literal = (value: string) => value.replaceAll("$", "$$");
      await exec(
        "systemd-run",
        [
          "--user",
          "--collect",
          "--quiet",
          "--service-type=exec",
          `--unit=${unit}`,
          "--property=Restart=no",
          "--property=KillMode=control-group",
          "--property=UMask=0077",
          `--working-directory=${this.options.releasePath}`,
          "--",
          literal(this.options.nodeBin),
          literal(workerPath),
          "--descriptor",
          literal(descriptorPath),
        ],
        { timeout: 10_000 },
      );
    } catch (error) {
      if (error instanceof AccountRuntimeError) throw error;
      throw new AccountRuntimeError("Could not launch the Gemini account runtime service");
    }
  }

  async stop(descriptor: AccountRuntimeDescriptor): Promise<void> {
    try {
      await exec("systemctl", ["--user", "stop", this.unit(descriptor)], { timeout: 15_000 });
    } catch {
      // Ignore if unit already exited and was collected.
    }
  }
}

/** Direct detached child-process launcher for tests and environments without systemd --user. */
export class DetachedAccountRuntimeLauncher implements AccountRuntimeLauncher {
  private processes = new Map<string, ReturnType<typeof spawn>>();

  async start(
    descriptor: AccountRuntimeDescriptor,
    descriptorPath: string,
    workerPath: string,
  ): Promise<void> {
    const previous = this.processes.get(descriptor.id);
    if (previous && previous.exitCode === null && previous.signalCode === null) return;
    const recorded = await readPrivateJson<AccountRuntimeState>(
      join(descriptor.directory, "runtime.json"),
    );
    if (
      recorded &&
      recorded.id === descriptor.id &&
      recorded.fingerprint === descriptor.fingerprint &&
      recorded.state !== "exited" &&
      recorded.pid > 1
    ) {
      try {
        const command = await readFile(`/proc/${recorded.pid}/cmdline`, "utf8");
        if (command.split("\0").includes(descriptorPath)) return;
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    await rm(join(descriptor.directory, "runtime.json"), { force: true });
    const log = openSync(join(descriptor.directory, "worker.log"), "a", 0o600);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [
          ...(workerPath.endsWith(".ts") ? ["--import", "tsx"] : []),
          workerPath,
          "--descriptor",
          descriptorPath,
        ],
        {
          detached: true,
          stdio: ["ignore", log, log],
          env: descriptor.environment ?? process.env,
        },
      );
    } finally {
      closeSync(log);
    }
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    this.processes.set(descriptor.id, child);
    child.unref();
  }

  async stop(descriptor: AccountRuntimeDescriptor): Promise<void> {
    const child = this.processes.get(descriptor.id);
    const descriptorPath = join(descriptor.directory, "descriptor.json");
    if (!child) {
      const recorded = await readPrivateJson<AccountRuntimeState>(
        join(descriptor.directory, "runtime.json"),
      );
      if (
        !recorded ||
        recorded.id !== descriptor.id ||
        recorded.fingerprint !== descriptor.fingerprint ||
        recorded.pid <= 1
      )
        return;
      const owns = async () => {
        try {
          const command = await readFile(`/proc/${recorded.pid}/cmdline`, "utf8");
          if (!command.split("\0").includes(descriptorPath)) return false;
          const procStat = await readFile(`/proc/${recorded.pid}/stat`, "utf8");
          return (
            Number(procStat.slice(procStat.lastIndexOf(")") + 2).split(" ")[2]) === recorded.pid
          );
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? ""))
            return false;
          throw error;
        }
      };
      if (!(await owns())) return;
      try {
        process.kill(-recorded.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
        throw error;
      }
      const deadline = Date.now() + 3_000;
      while (await owns()) {
        if (Date.now() >= deadline) {
          try {
            process.kill(-recorded.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return;
    }

    const pid = child.pid;
    this.processes.delete(descriptor.id);
    if (!pid) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Process group may have already exited.
        }
      }, 3_000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        process.kill(-pid, "SIGTERM");
      } catch (error) {
        clearTimeout(timer);
        if ((error as NodeJS.ErrnoException).code === "ESRCH") resolve();
        else reject(error);
      }
    });
  }
}

/**
 * Unix-socket JSON-RPC client for a detached `account-runtime-main` worker.
 * Compatible with `AcpClient`'s basic request/notify surface while supporting
 * non-destructive attach, idempotent prompts, held ACP requests, and clean detach.
 */
export class RemoteAcpClient extends EventEmitter {
  readonly runtimeId: string;
  readonly protocolVersion = ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  initializeResult: any;
  onRequest: (method: string, params: any, id: number | string) => Promise<any> = async () => {
    throw new RpcError(-32601, "Unsupported client method");
  };

  private socket?: Socket;
  private partial = "";
  private sequence = 0;
  private detached = false;
  private shuttingDown = false;
  private eventConsumer?: (event: RuntimeEvent) => void;
  private earlyEvents: RuntimeEvent[] = [];
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer?: NodeJS.Timeout;
    }
  >();

  constructor(
    readonly descriptor: AccountRuntimeDescriptor,
    private readonly launcher: AccountRuntimeLauncher,
  ) {
    super();
    this.runtimeId = descriptor.id;
  }

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.detached && !this.shuttingDown);
  }

  supportsSessionResume(): boolean {
    return clientSupportsSessionResume(this.initializeResult);
  }

  async connectSocket(timeoutMs = 5_000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    this.detached = false;
    this.shuttingDown = false;
    const sock = await new Promise<Socket>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        candidate.destroy();
        reject(new AccountRuntimeError("Timed out connecting to Gemini account runtime"));
      }, timeoutMs);
      timer.unref?.();
      const candidate = connect(this.descriptor.socketPath);
      candidate.once("connect", () => {
        if (settled) {
          candidate.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(candidate);
      });
      candidate.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        candidate.destroy();
        reject(error);
      });
    });

    this.socket = sock;
    this.partial = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.partial += chunk;
      if (Buffer.byteLength(this.partial) > MAX_FRAME_BUFFER_BYTES) {
        this.handleSocketLoss(new Error("Account runtime frame exceeded buffer limit"));
        return;
      }
      let end: number;
      while ((end = this.partial.indexOf("\n")) >= 0) {
        const line = this.partial.slice(0, end);
        this.partial = this.partial.slice(end + 1);
        if (!line.trim()) continue;
        try {
          this.receive(JSON.parse(line));
        } catch {
          this.handleSocketLoss(new Error("Invalid JSON frame from account runtime"));
          return;
        }
      }
    });
    sock.on("error", () => {
      this.handleSocketLoss(new Error("Gemini account runtime connection error"));
    });
    sock.on("close", () => {
      this.handleSocketLoss(new Error("Gemini account runtime disconnected"));
    });
  }

  async start(): Promise<any> {
    const result = await this.attach(0);
    return result.initializeResult;
  }

  async attach(afterSeq = 0): Promise<RuntimeAttachResult> {
    await this.connectSocket();
    const result = await this.rpc<RuntimeAttachResult>("runtime.attach", { afterSeq }, 15_000);
    if (
      result.protocolVersion !== ACCOUNT_RUNTIME_PROTOCOL_VERSION ||
      result.id !== this.descriptor.id ||
      result.accountId !== this.descriptor.accountId
    ) {
      this.detach();
      throw new AccountRuntimeError("Account runtime identity mismatch");
    }
    this.initializeResult = result.initializeResult;
    return result;
  }

  request<T = any>(
    method: string,
    params: unknown,
    timeoutMs = 30_000,
    threadId?: string,
  ): Promise<T> {
    return this.rpc<T>(
      "acp.request",
      {
        method,
        params,
        timeoutMs,
        ...(threadId ? { threadId } : {}),
      },
      timeoutMs > 0 ? timeoutMs + 5_000 : 0,
    );
  }

  notify(method: string, params: unknown): void {
    if (!this.connected) return;
    void this.rpc("acp.notify", { method, params }, 5_000).catch(() => undefined);
  }

  startPrompt(params: {
    promptId: string;
    sessionId: string;
    threadId?: string;
    prompt: any[];
  }): Promise<RuntimePromptStartResult> {
    return this.rpc<RuntimePromptStartResult>("prompt.start", params, 30_000);
  }

  async ackPrompt(promptId: string): Promise<void> {
    await this.rpc("prompt.ack", { promptId }, 10_000);
  }

  async respondAcpRequest(
    requestId: string,
    response: { result?: any; error?: { code?: number; message: string } },
  ): Promise<void> {
    await this.rpc("acp.respond", { requestId, ...response }, 10_000);
  }

  async setCommandWait(active: boolean): Promise<void> {
    if (!this.connected) return;
    await this.rpc("runtime.setCommandWait", { active }, 5_000);
  }

  /** Subscribes to live runtime events, first draining any events buffered before subscription. */
  consumeEvents(handler: (event: RuntimeEvent) => void): void {
    this.eventConsumer = handler;
    if (this.earlyEvents.length > 0) {
      const queued = this.earlyEvents.splice(0);
      for (const event of queued) {
        handler(event);
      }
    }
  }

  /** Disconnects the daemon socket without stopping the remote ACP runtime. */
  detach(): void {
    if (this.detached) return;
    this.detached = true;
    this.eventConsumer = undefined;
    this.earlyEvents = [];
    const sock = this.socket;
    this.socket = undefined;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error("Detached from Gemini account runtime"));
    }
    this.pending.clear();
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }

  /** Alias for detach() so accidental close() calls never kill a live runner. */
  close(): void {
    this.detach();
  }

  /** Gracefully shuts down the remote ACP runtime (flushing OAuth tokens & releasing flock). */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    try {
      if (this.socket && !this.socket.destroyed) {
        await this.rpc("runtime.shutdown", {}, 10_000).catch(() => undefined);
      }
    } finally {
      this.detach();
      await this.launcher.stop(this.descriptor).catch(() => undefined);
    }
  }

  private rpc<T = any>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    const sock = this.socket;
    if (!sock || sock.destroyed || this.detached) {
      return Promise.reject(new Error("Gemini account runtime is not connected"));
    }
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Account runtime RPC timed out: ${method}`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      if (sock.writableLength + Buffer.byteLength(line) > MAX_FRAME_BUFFER_BYTES) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        this.handleSocketLoss(new Error("Account runtime write buffer overflow"));
        reject(new Error("Account runtime write buffer overflow"));
        return;
      }
      sock.write(line);
    });
  }

  private receive(message: any): void {
    if (message.method === "runtime.event" && message.params?.event) {
      const event = message.params.event as RuntimeEvent;
      if (this.eventConsumer) {
        this.eventConsumer(event);
      } else {
        this.earlyEvents.push(event);
      }
      this.emit("runtimeEvent", event);
      return;
    }
    if (message.id === undefined) return;
    const task = this.pending.get(message.id);
    if (!task) return;
    this.pending.delete(message.id);
    if (task.timer) clearTimeout(task.timer);
    if (message.error) {
      task.reject(new RpcError(message.error.code ?? -32603, message.error.message ?? "RPC error"));
    } else {
      task.resolve(message.result);
    }
  }

  private handleSocketLoss(error: Error): void {
    const sock = this.socket;
    if (!sock) return;
    this.socket = undefined;
    if (!sock.destroyed) sock.destroy();
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.detached && !this.shuttingDown) {
      this.emit("disconnected");
    }
  }
}

export interface AccountRuntimeManagerOptions {
  configDir: string;
  stateDir: string;
  runtimeDir: string;
  nativeDir: string;
  agyBin: string;
  rootWorkingAcp: boolean;
  nodeBin: string;
  releasePath: string;
  launcher?: AccountRuntimeLauncher;
  workerPath?: string;
  socketRoot?: string;
  idleReleaseMs?: number;
}

export class AccountRuntimeManager {
  readonly launcher: AccountRuntimeLauncher;
  readonly workerPath: string;

  constructor(private readonly options: AccountRuntimeManagerOptions) {
    this.launcher =
      options.launcher ??
      new SystemdAccountRuntimeLauncher({
        nodeBin: options.nodeBin,
        releasePath: options.releasePath,
      });
    this.workerPath =
      options.workerPath ??
      fileURLToPath(
        new URL(
          import.meta.url.endsWith(".ts")
            ? "./account-runtime-main.ts"
            : "./account-runtime-main.js",
          import.meta.url,
        ),
      );
  }

  createDescriptor(params: {
    accountId: string;
    fingerprint: string;
    credentialPath: string | null;
    savedPath: string | null;
    registryPath: string;
    workingCredential?: { path: string; generation: string };
    proxy: AccountRuntimeDescriptor["proxy"];
    routeMode?: AccountRuntimeDescriptor["routeMode"];
    idleReleaseMs?: number;
  }): AccountRuntimeDescriptor {
    const id = randomUUID();
    const socketPath = this.options.socketRoot
      ? join(this.options.socketRoot, `${id}.sock`)
      : accountRuntimeSocketPath(this.options.runtimeDir, this.options.stateDir, id);
    const directory = accountRuntimeDirectory(this.options.stateDir, id);
    const idleReleaseMs = params.idleReleaseMs ?? this.options.idleReleaseMs;
    return {
      protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
      id,
      accountId: params.accountId,
      fingerprint: params.fingerprint,
      configDir: this.options.configDir,
      stateDir: this.options.stateDir,
      nativeDir: this.options.nativeDir,
      agyBin: this.options.agyBin,
      rootWorkingAcp: this.options.rootWorkingAcp,
      credentialPath: params.credentialPath,
      savedPath: params.savedPath,
      registryPath: params.registryPath,
      ...(params.workingCredential ? { workingCredential: params.workingCredential } : {}),
      proxy: params.proxy ? structuredClone(params.proxy) : null,
      routeMode: params.routeMode ?? "google-only",
      socketPath,
      directory,
      ...(idleReleaseMs !== undefined ? { idleReleaseMs } : {}),
    };
  }

  async launchAndAttach(
    descriptor: AccountRuntimeDescriptor,
    afterSeq = 0,
  ): Promise<{ client: RemoteAcpClient; attach: RuntimeAttachResult }> {
    await mkdir(descriptor.directory, { recursive: true, mode: 0o700 });
    await mkdir(dirname(descriptor.socketPath), { recursive: true, mode: 0o700 });
    const socketDirMeta = await stat(dirname(descriptor.socketPath));
    if (
      (socketDirMeta.mode & 0o077) !== 0 ||
      (process.getuid && socketDirMeta.uid !== process.getuid())
    ) {
      throw new AccountRuntimeError("Account runtime socket directory must be private");
    }
    const descriptorPath = join(descriptor.directory, "descriptor.json");
    await writePrivateJson(descriptorPath, descriptor);

    await this.launcher.start(descriptor, descriptorPath, this.workerPath);

    const statePath = join(descriptor.directory, "runtime.json");
    const deadline = Date.now() + 30_000;
    let state: AccountRuntimeState | undefined;
    while (Date.now() < deadline) {
      state = await readPrivateJson<AccountRuntimeState>(statePath);
      if (state?.id === descriptor.id && state.state === "ready") break;
      if (state?.id === descriptor.id && state.state === "exited") {
        throw new AccountRuntimeError(
          state.error || "Gemini account runtime exited during startup",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (
      !state ||
      state.id !== descriptor.id ||
      state.fingerprint !== descriptor.fingerprint ||
      state.state !== "ready"
    ) {
      await this.launcher.stop(descriptor).catch(() => undefined);
      throw new AccountRuntimeError("Gemini account runtime did not become ready");
    }

    const client = new RemoteAcpClient(descriptor, this.launcher);
    try {
      const attach = await client.attach(afterSeq);
      return { client, attach };
    } catch (error) {
      client.detach();
      await this.launcher.stop(descriptor).catch(() => undefined);
      throw error;
    }
  }

  async tryReattach(
    descriptor: AccountRuntimeDescriptor,
    afterSeq: number,
  ): Promise<{ client: RemoteAcpClient; attach: RuntimeAttachResult } | null> {
    if (descriptor.protocolVersion !== ACCOUNT_RUNTIME_PROTOCOL_VERSION) return null;
    const socketExists = await access(descriptor.socketPath).then(
      () => true,
      () => false,
    );
    if (!socketExists) return null;
    const state = await readPrivateJson<AccountRuntimeState>(
      join(descriptor.directory, "runtime.json"),
    );
    if (
      !state ||
      state.id !== descriptor.id ||
      state.fingerprint !== descriptor.fingerprint ||
      state.protocolVersion !== ACCOUNT_RUNTIME_PROTOCOL_VERSION ||
      state.state !== "ready"
    ) {
      return null;
    }
    const client = new RemoteAcpClient(descriptor, this.launcher);
    try {
      const attach = await client.attach(afterSeq);
      return { client, attach };
    } catch {
      client.detach();
      return null;
    }
  }
}
