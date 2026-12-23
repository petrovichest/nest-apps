import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { AcpClient, RpcError } from "./acp";
import {
  ACCOUNT_RUNTIME_PROTOCOL_VERSION,
  DEFAULT_DETACHED_IDLE_RELEASE_MS,
  MAX_EVENT_BUFFER_BYTES,
  readPrivateJson,
  writePrivateJson,
  type AccountRuntimeDescriptor,
  type AccountRuntimeState,
  type RuntimeAttachResult,
  type RuntimeEvent,
  type RuntimeEventPayload,
  type RuntimePendingRequest,
  type RuntimePromptSummary,
  type SettledPromptResult,
} from "./account-runtime-protocol";
import { nativeConnection, type NativeConfig } from "./native-process";
import { spawnRootWorkingAcp } from "./root-working-acp";

const MAX_FRAME_BUFFER_BYTES = 32 * 1024 * 1024;
const UUID_PATTERN = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

type TrackedPrompt = {
  promptId: string;
  sessionId: string;
  threadId?: string;
  state: "running" | "settled";
  outcome?: SettledPromptResult;
  startedAt: number;
  settledAt?: number;
};

type PendingAcpRequest = {
  request: RuntimePendingRequest;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
};

async function main() {
  const flag = process.argv.indexOf("--descriptor");
  const descriptorPath = flag < 0 ? undefined : process.argv[flag + 1];
  if (!descriptorPath) throw new Error("Account runtime descriptor is required");

  const descriptor = await readPrivateJson<AccountRuntimeDescriptor>(descriptorPath);
  if (
    !descriptor ||
    descriptor.protocolVersion !== ACCOUNT_RUNTIME_PROTOCOL_VERSION ||
    !UUID_PATTERN.test(descriptor.id) ||
    !descriptor.socketPath ||
    !descriptor.directory
  ) {
    throw new Error("Account runtime descriptor is invalid");
  }

  process.umask(0o077);
  const startedAt = Date.now();
  const statePath = join(descriptor.directory, "runtime.json");
  const runtimeState: AccountRuntimeState = {
    id: descriptor.id,
    accountId: descriptor.accountId,
    fingerprint: descriptor.fingerprint,
    state: "starting",
    pid: process.pid,
    protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
    socketPath: descriptor.socketPath,
    startedAt,
  };
  await writePrivateJson(statePath, runtimeState);

  const nativeConfig: NativeConfig = descriptor.workingCredential
    ? {
        agyBin: descriptor.agyBin,
        nativeDir: descriptor.nativeDir,
        credentialLock: descriptor.workingCredential.path,
        credentialRegistry: {
          path: descriptor.registryPath,
          accountId: descriptor.accountId,
          savedPath: descriptor.savedPath,
        },
      }
    : {
        agyBin: descriptor.agyBin,
        nativeDir: descriptor.nativeDir,
      };

  let connection: Awaited<ReturnType<typeof nativeConnection>> | undefined;
  let acpClient: AcpClient | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  const attachedSockets = new Set<Socket>();
  const allSockets = new Set<Socket>();
  const loadedSessions = new Map<string, { threadId?: string }>();
  const activePrompts = new Map<string, TrackedPrompt>();
  const pendingRequests = new Map<string, PendingAcpRequest>();
  const eventRing: Array<{ event: RuntimeEvent; bytes: number }> = [];
  let bufferedBytes = 0;
  let seq = 0;
  let acpConnected = false;
  let hasCommandWait = false;
  let initializeResult: any;

  const effectiveIdleMs =
    descriptor.idleReleaseMs !== undefined && descriptor.idleReleaseMs > 0
      ? descriptor.idleReleaseMs
      : descriptor.rootWorkingAcp
        ? DEFAULT_DETACHED_IDLE_RELEASE_MS
        : undefined;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const toPromptSummary = (tracked: TrackedPrompt): RuntimePromptSummary => ({
    promptId: tracked.promptId,
    sessionId: tracked.sessionId,
    ...(tracked.threadId ? { threadId: tracked.threadId } : {}),
    state: tracked.state,
    ...(tracked.outcome ? { outcome: tracked.outcome } : {}),
    startedAt: tracked.startedAt,
    ...(tracked.settledAt !== undefined ? { settledAt: tracked.settledAt } : {}),
  });

  const pushEvent = (payload: RuntimeEventPayload): RuntimeEvent => {
    const event: RuntimeEvent = { seq: ++seq, ts: Date.now(), payload };
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "runtime.event", params: { event } })}\n`;
    const bytes = Buffer.byteLength(line);
    eventRing.push({ event, bytes });
    bufferedBytes += bytes;
    while (eventRing.length > 1 && bufferedBytes > MAX_EVENT_BUFFER_BYTES) {
      const removed = eventRing.shift()!;
      bufferedBytes -= removed.bytes;
    }
    for (const sock of attachedSockets) {
      if (!sock.destroyed && sock.writable) {
        sock.write(line);
      }
    }
    return event;
  };

  const shutdown = async (
    reason: string,
    replyTarget?: { socket: Socket; id: number | string },
    exitCode = 0,
    errorMessage?: string,
  ): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdleTimer();

    if (server?.listening) {
      // Stop accepting new connections without blocking on the caller's socket.
      server.close();
    }

    for (const pending of pendingRequests.values()) {
      pending.reject(new RpcError(-32000, `Account runtime shutting down (${reason})`));
    }
    pendingRequests.clear();

    if (acpClient) {
      await acpClient.closeAndWait(5_000).catch(() => undefined);
    }
    if (connection) {
      await connection.close().catch(() => undefined);
    }

    runtimeState.state = "exited";
    runtimeState.exitCode = exitCode;
    if (errorMessage) runtimeState.error = errorMessage;
    await writePrivateJson(statePath, runtimeState).catch(() => undefined);

    if (replyTarget && !replyTarget.socket.destroyed && replyTarget.socket.writable) {
      await new Promise<void>((resolve) => {
        replyTarget.socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: replyTarget.id, result: { ok: true } })}\n`,
          () => resolve(),
        );
      });
    }

    for (const sock of allSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    allSockets.clear();
    attachedSockets.clear();

    await rm(descriptor.socketPath, { force: true }).catch(() => undefined);
    process.exit(exitCode);
  };

  const evaluateIdleTimer = () => {
    clearIdleTimer();
    if (shuttingDown) return;
    if (attachedSockets.size > 0) return;

    const completelyEmpty =
      activePrompts.size === 0 && pendingRequests.size === 0 && !hasCommandWait;

    if (completelyEmpty && effectiveIdleMs !== undefined) {
      idleTimer = setTimeout(() => {
        void shutdown("idle");
      }, effectiveIdleMs);
      idleTimer.unref?.();
      return;
    }

    if (!acpConnected) {
      // Underlying ACP process already exited while daemon is detached.
      // Keep unacked prompt results available for a grace window so a restarting daemon can recover them.
      const graceMs =
        activePrompts.size === 0 ? 5_000 : Math.max(effectiveIdleMs ?? 60_000, 60_000);
      idleTimer = setTimeout(() => {
        void shutdown("acp_disconnected_idle");
      }, graceMs);
      idleTimer.unref?.();
    }
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  try {
    connection = await nativeConnection(
      descriptor.proxy,
      nativeConfig,
      descriptor.workingCredential?.path ?? descriptor.credentialPath ?? undefined,
      {
        requireBwrap: Boolean(descriptor.workingCredential),
        isolateNetwork: false,
        disableDbus: Boolean(descriptor.workingCredential || descriptor.credentialPath),
        routeMode: descriptor.routeMode,
      },
    );

    const activeConnection = connection;
    acpClient = new AcpClient(
      activeConnection.native,
      activeConnection.env,
      descriptor.rootWorkingAcp
        ? () =>
            spawnRootWorkingAcp({
              ...activeConnection,
              accountId: descriptor.accountId,
              credentialPath: descriptor.credentialPath,
              fingerprint: descriptor.fingerprint,
              workingCredential: descriptor.workingCredential,
            })
        : undefined,
    );

    acpClient.on("notification", (method: string, params: any) => {
      if (shuttingDown) return;
      pushEvent({ kind: "acp.notification", method, params });
    });

    acpClient.on("truncatedReplay", (sessionId?: string) => {
      if (shuttingDown) return;
      pushEvent({ kind: "acp.truncatedReplay", sessionId });
    });

    acpClient.onRequest = (method: string, params: any, acpId: number | string) => {
      if (shuttingDown) {
        return Promise.reject(new RpcError(-32000, "Account runtime is shutting down"));
      }
      if (method !== "session/request_permission" && method !== "elicitation/create") {
        return Promise.reject(new RpcError(-32601, "Unsupported client method"));
      }
      const requestId = randomUUID();
      const request: RuntimePendingRequest = {
        requestId,
        acpId,
        method,
        params,
        ...(typeof params?.sessionId === "string" ? { sessionId: params.sessionId } : {}),
        createdAt: Date.now(),
      };
      return new Promise((resolve, reject) => {
        pendingRequests.set(requestId, { request, resolve, reject });
        clearIdleTimer();
        pushEvent({ kind: "acp.request", request });
      });
    };

    acpClient.once("disconnected", () => {
      acpConnected = false;
      if (shuttingDown) return;
      for (const pending of pendingRequests.values()) {
        pending.reject(new RpcError(-32000, "Antigravity CLI disconnected"));
      }
      pendingRequests.clear();
      pushEvent({ kind: "acp.disconnected" });
      evaluateIdleTimer();
    });

    initializeResult = await acpClient.start();
    acpConnected = true;

    const sendFrame = (socket: Socket, frame: unknown) => {
      if (socket.destroyed || !socket.writable) return;
      socket.write(`${JSON.stringify(frame)}\n`);
    };

    const handleRpc = async (socket: Socket, message: any) => {
      const { id, method, params = {} } = message;
      const replyResult = (result: unknown) => {
        if (id !== undefined) sendFrame(socket, { jsonrpc: "2.0", id, result });
      };
      const replyError = (code: number, msg: string) => {
        if (id !== undefined)
          sendFrame(socket, { jsonrpc: "2.0", id, error: { code, message: msg } });
      };

      if (shuttingDown && method !== "runtime.ping") {
        replyError(-32000, "Account runtime is shutting down");
        return;
      }

      try {
        if (method === "runtime.ping") {
          replyResult({
            ok: true,
            protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
            acpConnected,
          });
          return;
        }

        if (method === "runtime.attach") {
          const afterSeq =
            typeof params.afterSeq === "number" && Number.isFinite(params.afterSeq)
              ? Math.max(0, Math.floor(params.afterSeq))
              : 0;
          const oldestBufferedSeq = eventRing.length > 0 ? eventRing[0]!.event.seq : 0;
          const gap = afterSeq > 0 && oldestBufferedSeq > 0 && afterSeq + 1 < oldestBufferedSeq;
          const events = eventRing
            .filter((entry) => entry.event.seq > afterSeq)
            .map((entry) => entry.event);
          attachedSockets.add(socket);
          clearIdleTimer();
          const result: RuntimeAttachResult = {
            protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
            id: descriptor.id,
            accountId: descriptor.accountId,
            fingerprint: descriptor.fingerprint,
            pid: process.pid,
            startedAt,
            initializeResult,
            acpConnected,
            latestSeq: seq,
            oldestBufferedSeq,
            gap,
            events,
            loadedSessions: [...loadedSessions.entries()].map(([sessionId, meta]) => ({
              sessionId,
              ...(meta.threadId ? { threadId: meta.threadId } : {}),
            })),
            activePrompts: [...activePrompts.values()].map(toPromptSummary),
            pendingRequests: [...pendingRequests.values()].map((entry) => entry.request),
            hasCommandWait,
          };
          replyResult(result);
          return;
        }

        if (method === "acp.request") {
          const rpcMethod = String(params.method ?? "");
          const rpcParams = params.params;
          const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 30_000;
          const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
          const result = await acpClient!.request(rpcMethod, rpcParams, timeoutMs);
          if (rpcMethod === "session/new" && typeof result?.sessionId === "string") {
            loadedSessions.set(result.sessionId, { ...(threadId ? { threadId } : {}) });
          } else if (
            (rpcMethod === "session/load" || rpcMethod === "session/resume") &&
            typeof rpcParams?.sessionId === "string"
          ) {
            loadedSessions.set(rpcParams.sessionId, { ...(threadId ? { threadId } : {}) });
          }
          replyResult(result);
          return;
        }

        if (method === "acp.notify") {
          acpClient!.notify(String(params.method ?? ""), params.params);
          replyResult({ ok: true });
          return;
        }

        if (method === "prompt.start") {
          const promptId = typeof params.promptId === "string" ? params.promptId : "";
          const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
          const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
          const prompt = Array.isArray(params.prompt) ? params.prompt : [];
          if (!promptId || !sessionId) {
            replyError(-32602, "promptId and sessionId are required");
            return;
          }
          const existing = activePrompts.get(promptId);
          if (existing) {
            replyResult({
              promptId: existing.promptId,
              state: existing.state,
              ...(existing.outcome ? { outcome: existing.outcome } : {}),
            });
            return;
          }
          if (!acpConnected) {
            replyError(-32000, "Antigravity CLI is not running");
            return;
          }
          const tracked: TrackedPrompt = {
            promptId,
            sessionId,
            ...(threadId ? { threadId } : {}),
            state: "running",
            startedAt: Date.now(),
          };
          activePrompts.set(promptId, tracked);
          clearIdleTimer();
          const settle = (outcome: SettledPromptResult) => {
            if (tracked.state === "settled") return;
            tracked.state = "settled";
            tracked.outcome = outcome;
            tracked.settledAt = Date.now();
            if (!shuttingDown) {
              pushEvent({
                kind: "prompt.settled",
                promptId: tracked.promptId,
                sessionId: tracked.sessionId,
                outcome,
              });
              evaluateIdleTimer();
            }
          };
          void acpClient!.request("session/prompt", { sessionId, prompt }, 0).then(
            (result) => settle({ ok: true, result }),
            (error: unknown) =>
              settle({
                ok: false,
                error: {
                  ...(error instanceof RpcError ? { code: error.code } : {}),
                  message: error instanceof Error ? error.message : String(error),
                },
              }),
          );
          replyResult({ promptId, state: "running" });
          return;
        }

        if (method === "prompt.ack") {
          const promptId = typeof params.promptId === "string" ? params.promptId : "";
          const tracked = activePrompts.get(promptId);
          const acked = Boolean(tracked && tracked.state === "settled");
          if (acked) activePrompts.delete(promptId);
          evaluateIdleTimer();
          replyResult({ acked });
          return;
        }

        if (method === "acp.respond") {
          const requestId = typeof params.requestId === "string" ? params.requestId : "";
          const pending = pendingRequests.get(requestId);
          if (!pending) {
            replyResult({ resolved: false });
            return;
          }
          pendingRequests.delete(requestId);
          if (params.error) {
            pending.reject(
              new RpcError(
                typeof params.error.code === "number" ? params.error.code : -32603,
                typeof params.error.message === "string"
                  ? params.error.message
                  : "Client request failed",
              ),
            );
          } else {
            pending.resolve(params.result);
          }
          evaluateIdleTimer();
          replyResult({ resolved: true });
          return;
        }

        if (method === "runtime.setCommandWait") {
          hasCommandWait = Boolean(params.active);
          evaluateIdleTimer();
          replyResult({ ok: true });
          return;
        }

        if (method === "runtime.shutdown") {
          await shutdown("rpc", id !== undefined ? { socket, id } : undefined, 0);
          return;
        }

        replyError(-32601, `Unknown method: ${String(method)}`);
      } catch (error) {
        replyError(
          error instanceof RpcError ? error.code : -32603,
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    await mkdir(dirname(descriptor.socketPath), { recursive: true, mode: 0o700 });
    await rm(descriptor.socketPath, { force: true });

    server = createServer((socket) => {
      allSockets.add(socket);
      let partial = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        partial += chunk;
        if (Buffer.byteLength(partial) > MAX_FRAME_BUFFER_BYTES) {
          socket.destroy();
          return;
        }
        let end: number;
        while ((end = partial.indexOf("\n")) >= 0) {
          const line = partial.slice(0, end);
          partial = partial.slice(end + 1);
          if (!line.trim()) continue;
          let parsed: any;
          try {
            parsed = JSON.parse(line);
          } catch {
            socket.destroy();
            return;
          }
          void handleRpc(socket, parsed);
        }
      });
      socket.on("error", () => {
        socket.destroy();
      });
      socket.on("close", () => {
        allSockets.delete(socket);
        attachedSockets.delete(socket);
        evaluateIdleTimer();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(descriptor.socketPath, resolve);
    });
    await chmod(descriptor.socketPath, 0o600);

    runtimeState.state = "ready";
    await writePrivateJson(statePath, runtimeState);
    evaluateIdleTimer();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await shutdown("startup_error", undefined, 1, detail);
  }
}

void main().catch((error) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`GeminiNest account runtime fatal error: ${detail}\n`);
  process.exit(1);
});
