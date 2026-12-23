import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Config } from "./config";
import { spawnNative, type NativeConfig } from "./native-process";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function nativeArgs(config: Pick<Config, "nativeDir">) {
  return [
    "acp",
    "--disable-telemetry",
    "--gemini-dir",
    config.nativeDir,
    "--app-data-dir",
    "gemininest",
  ];
}

export function clientSupportsSessionResume(initializeResult: any): boolean {
  const caps = initializeResult?.agentCapabilities;
  return Boolean(caps?.sessionCapabilities?.resume || caps?.session_capabilities?.resume);
}

/** ACP v1 NDJSON. Protocol messages never appear in application logs. */
export class AcpClient extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private exitPromise?: Promise<void>;
  private pending = new Map<
    number,
    {
      method: string;
      resolve: (value: any) => void;
      reject: (e: Error) => void;
      timer?: NodeJS.Timeout;
    }
  >();
  private sequence = 0;
  private partial = "";
  initializeResult: any;
  onRequest: (method: string, params: any, id: number | string) => Promise<any> = async () => {
    throw new RpcError(-32601, "Unsupported client method");
  };

  constructor(
    private readonly config: NativeConfig,
    private readonly env: NodeJS.ProcessEnv,
    private readonly spawnWorking?: () => ChildProcessWithoutNullStreams,
  ) {
    super();
  }

  async start() {
    if (this.child) return this.initializeResult;
    const child =
      this.spawnWorking?.() ?? spawnNative(this.config, nativeArgs(this.config), this.env);
    this.child = child;
    this.exitPromise = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.partial += chunk;
      if (Buffer.byteLength(this.partial) > 32 * 1024 * 1024) {
        this.close();
        return;
      }
      let end: number;
      while ((end = this.partial.indexOf("\n")) >= 0) {
        const line = this.partial.slice(0, end);
        this.partial = this.partial.slice(end + 1);
        if (line.trim()) {
          try {
            this.receive(this.parseFrame(line));
          } catch {
            this.close();
          }
        }
      }
    });
    child.stdin.on("error", () => this.close());
    child.once("error", () => this.fail());
    child.once("exit", () => this.fail());
    this.initializeResult = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "gemininest", version: "0.1.0" },
      clientCapabilities: { elicitation: { form: true } },
    });
    return this.initializeResult;
  }

  supportsSessionResume(): boolean {
    return clientSupportsSessionResume(this.initializeResult);
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.child || this.child.exitCode !== null)
      return Promise.reject(new Error("Antigravity CLI is not running"));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error("Antigravity did not respond in time"));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: unknown) {
    const input = this.child?.stdin;
    const line = `${JSON.stringify(message)}\n`;
    if (
      !input ||
      input.destroyed ||
      input.writableLength + Buffer.byteLength(line) > 32 * 1024 * 1024
    ) {
      this.close();
      return;
    }
    input.write(line);
  }

  private parseFrame(line: string) {
    try {
      return JSON.parse(line);
    } catch (error) {
      // agy can stop replaying a history notification mid-write and append the
      // complete load response on the same line. The replay is already discarded by Nest.
      const envelope = '{"jsonrpc":"2.0",';
      if (line.startsWith(envelope + '"method":"session/update",')) {
        const start = line.lastIndexOf(envelope);
        if (start > 0) {
          const response = JSON.parse(line.slice(start));
          if (
            this.pending.get(response.id)?.method === "session/load" &&
            response.result &&
            typeof response.result === "object" &&
            !Object.hasOwn(response, "method")
          ) {
            const sessionId = /"sessionId":"([^"]+)"/.exec(line.slice(0, start))?.[1];
            this.emit("truncatedReplay", sessionId);
            return response;
          }
        }
      }
      throw error;
    }
  }

  private receive(message: any) {
    if (message.method) {
      if (message.id !== undefined) {
        void this.onRequest(message.method, message.params, message.id).then(
          (result) => this.write({ jsonrpc: "2.0", id: message.id, result }),
          (error) =>
            this.write({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: error instanceof RpcError ? error.code : -32603,
                message: "Client request failed",
              },
            }),
        );
      } else this.emit("notification", message.method, message.params);
      return;
    }
    const task = this.pending.get(message.id);
    if (!task) return;
    this.pending.delete(message.id);
    clearTimeout(task.timer);
    if (message.error) task.reject(new RpcError(message.error.code, message.error.message));
    else task.resolve(message.result);
  }

  private fail() {
    if (!this.child) return;
    this.child = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Antigravity CLI disconnected; the request was not replayed"));
    }
    this.pending.clear();
    this.emit("disconnected");
  }

  close() {
    if (this.spawnWorking) this.child?.stdin.destroy();
    this.child?.kill("SIGTERM");
    this.fail();
  }

  async closeAndWait(timeoutMs = 5_000): Promise<void> {
    const child = this.child;
    const exit = this.exitPromise;
    this.close();
    if (!child || !exit || child.exitCode !== null || child.signalCode !== null) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exit,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited.
            }
            if (child.pid !== undefined) {
              try {
                process.kill(-child.pid, "SIGKILL");
              } catch {
                // Ignore if not a process group leader or already exited.
              }
            }
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
