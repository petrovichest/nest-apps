import { Agent, createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { isLoopbackAddress } from "./browser-extension";

export interface GatewayOptions {
  mcpRetryWindowMs?: number;
  mcpRetryDelayMs?: number;
}

const RETRYABLE_SOCKET_ERRORS = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET"]);

function isMcpRoute(path: string): boolean {
  return (
    path.startsWith("/api/v1/internal/session-mcp/") ||
    path.startsWith("/api/v1/internal/browser-mcp/")
  );
}

function sendUnavailable(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) res.writeHead(503, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      error: { code: "app_server_unavailable", message: "GeminiNest daemon is unavailable" },
    }),
  );
}

/** Restarting this public listener never closes the ACP owner or its pending decisions. */
export function createGateway(socketPath: string, options: GatewayOptions = {}) {
  const mcpRetryWindowMs = Math.max(0, options.mcpRetryWindowMs ?? 15_000);
  const mcpRetryDelayMs = Math.max(10, options.mcpRetryDelayMs ?? 100);
  let closing = false;
  const pendingCancels = new Set<() => void>();

  const connectMcpWithRetry = (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Socket | null> => {
    const deadline = Date.now() + mcpRetryWindowMs;
    return new Promise<Socket | null>((resolve) => {
      let finished = false;
      let retryTimer: NodeJS.Timeout | undefined;
      let activeAttempt: Socket | undefined;

      const finish = (socket: Socket | null) => {
        if (finished) {
          socket?.destroy();
          return;
        }
        finished = true;
        if (retryTimer) clearTimeout(retryTimer);
        pendingCancels.delete(cancel);
        req.off("aborted", cancel);
        res.off("close", onResClose);
        resolve(socket);
      };

      const cancel = () => {
        if (activeAttempt && !activeAttempt.destroyed) activeAttempt.destroy();
        finish(null);
      };

      const onResClose = () => {
        if (!res.writableEnded) cancel();
      };

      pendingCancels.add(cancel);
      req.once("aborted", cancel);
      res.once("close", onResClose);

      const attempt = () => {
        if (finished || closing) {
          finish(null);
          return;
        }
        const sock = connect(socketPath);
        activeAttempt = sock;
        sock.once("connect", () => {
          activeAttempt = undefined;
          if (finished || closing) {
            sock.destroy();
            finish(null);
            return;
          }
          finish(sock);
        });
        sock.once("error", (error: NodeJS.ErrnoException) => {
          if (activeAttempt === sock) activeAttempt = undefined;
          sock.destroy();
          if (finished || closing) {
            finish(null);
            return;
          }
          const remaining = deadline - Date.now();
          if (RETRYABLE_SOCKET_ERRORS.has(error.code ?? "") && remaining > 0) {
            retryTimer = setTimeout(attempt, Math.min(mcpRetryDelayMs, remaining));
            retryTimer.unref?.();
            return;
          }
          finish(null);
        });
      };

      attempt();
    });
  };

  const server = createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    if (
      path.startsWith("/api/v1/internal/") &&
      !isLoopbackAddress(req.socket.remoteAddress ?? "")
    ) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "forbidden", message: "Internal route" } }));
      return;
    }

    if (isMcpRoute(path) && mcpRetryWindowMs > 0) {
      req.pause();
      void connectMcpWithRetry(req, res).then((upstreamSocket) => {
        if (!upstreamSocket) {
          if (!req.destroyed && !res.destroyed && !res.writableEnded) {
            sendUnavailable(res);
          }
          return;
        }
        const agent = new Agent({ keepAlive: false });
        agent.createConnection = () => upstreamSocket;
        const upstream = request(
          {
            agent,
            path: req.url,
            method: req.method,
            headers: req.headers,
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
            response.once("end", () => agent.destroy());
            response.once("error", () => {
              agent.destroy();
              res.destroy();
            });
          },
        );
        upstream.on("error", () => {
          agent.destroy();
          sendUnavailable(res);
        });
        req.on("aborted", () => {
          upstream.destroy();
          agent.destroy();
        });
        req.pipe(upstream);
      });
      return;
    }

    const upstream = request(
      { socketPath, path: req.url, method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
        response.once("error", () => res.destroy());
      },
    );
    upstream.on("error", () => sendUnavailable(res));
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });
  const sockets = new Set<Socket>();
  server.on("upgrade", (req, socket, head) => {
    const upstream = connect(socketPath);
    sockets.add(upstream);
    upstream.once("connect", () => {
      const headers = req.rawHeaders.reduce((lines: string[], value, i) => {
        if (i % 2 === 0) lines.push(`${value}: ${req.rawHeaders[i + 1]}`);
        return lines;
      }, []);
      upstream.write(
        `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers.join("\r\n")}\r\n\r\n`,
      );
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.once("error", () => socket.destroy());
    upstream.once("close", () => socket.destroy());
    socket.once("error", () => upstream.destroy());
    socket.once("close", () => {
      upstream.destroy();
      sockets.delete(upstream);
    });
  });
  return {
    server,
    close: async () => {
      closing = true;
      for (const cancel of [...pendingCancels]) cancel();
      pendingCancels.clear();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
