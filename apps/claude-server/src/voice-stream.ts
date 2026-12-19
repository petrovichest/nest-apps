import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import WebSocket, { type RawData } from "ws";
import {
  deriveLocalTranscriptionStreamUrl,
  type TranscriptionConfigResponse,
  type TranscriptionStreamServerFrame,
} from "@codexnest/protocol";

const MAX_PENDING_FRAMES = 256;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

export interface VoiceStreamRouteOptions {
  token: string;
  configuration: () => Pick<TranscriptionConfigResponse, "provider" | "localUrl" | "vocabulary">;
  authTimeoutMs?: number;
}

function equalToken(value: unknown, expected: string): boolean {
  if (typeof value !== "string") return false;
  const left = Buffer.from(value);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function registerVoiceStreamRoute(
  app: FastifyInstance,
  options: VoiceStreamRouteOptions,
): () => void {
  const authTimeoutMs = options.authTimeoutMs ?? 5_000;
  const clientSockets = new Set<WebSocket>();
  const upstreamSockets = new Set<WebSocket>();

  const closeAll = () => {
    for (const socket of clientSockets) {
      closeClient(socket, 1001, "Server shutting down");
    }
    for (const upstream of upstreamSockets) {
      closeUpstream(upstream);
    }
  };

  app.addHook("onClose", async () => {
    closeAll();
  });

  app.get("/api/v1/transcriptions/stream", { websocket: true }, (socket, request) => {
    clientSockets.add(socket);

    const url = new URL(request.url, "http://localhost");
    if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
      socket.close(1008, "Token must not be passed in URL");
      return;
    }

    let authenticated = false;
    let closing = false;
    let upstream: WebSocket | null = null;
    let upstreamOpened = false;
    let connectTimer: NodeJS.Timeout | undefined;
    const pendingFrames: Array<{ data: Buffer | string; isBinary: boolean }> = [];
    let pendingBytes = 0;

    const authTimer = setTimeout(() => {
      closeClient(socket, 1008, "Authentication timeout");
    }, authTimeoutMs);
    authTimer.unref();

    const cleanup = () => {
      clearTimeout(authTimer);
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      pendingFrames.length = 0;
      pendingBytes = 0;
      clientSockets.delete(socket);
      if (upstream) {
        upstreamSockets.delete(upstream);
      }
    };

    const failUpstream = (message: string, code = 1011, reason = "Upstream STT error") => {
      if (closing) return;
      closing = true;
      sendJson(socket, { type: "error", message });
      closeClient(socket, code, reason);
      if (upstream) {
        closeUpstream(upstream);
      }
      cleanup();
    };

    socket.on("message", (data, isBinary) => {
      if (closing) return;

      if (!authenticated) {
        if (isBinary) {
          closing = true;
          closeClient(socket, 1008, "Authentication required");
          return;
        }
        let frame: unknown;
        try {
          frame = JSON.parse(rawToString(data));
        } catch {
          closing = true;
          closeClient(socket, 1008, "Invalid frame");
          return;
        }
        if (!isAuthenticateFrame(frame) || !equalToken(frame.token, options.token)) {
          closing = true;
          closeClient(socket, 1008, "Authentication required");
          return;
        }

        authenticated = true;
        clearTimeout(authTimer);

        const config = options.configuration();
        const streamUrl =
          config.provider === "local" ? deriveLocalTranscriptionStreamUrl(config.localUrl) : null;
        if (!streamUrl) {
          closing = true;
          sendJson(socket, {
            type: "error",
            message: "Realtime speech recognition requires a local STT server",
          });
          closeClient(socket, 1008, "Local STT required");
          return;
        }
        const serverVocabulary =
          typeof config.vocabulary === "string" && config.vocabulary.trim().length > 0
            ? config.vocabulary
            : null;

        const nextUpstream = new WebSocket(streamUrl);
        upstream = nextUpstream;
        upstreamSockets.add(nextUpstream);

        connectTimer = setTimeout(() => {
          failUpstream("Local STT server does not support realtime streaming");
        }, UPSTREAM_CONNECT_TIMEOUT_MS);
        connectTimer.unref();

        nextUpstream.on("open", () => {
          if (closing || socket.readyState !== WebSocket.OPEN) {
            closeUpstream(nextUpstream);
            return;
          }
          upstreamOpened = true;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = undefined;
          }
          if (serverVocabulary !== null && nextUpstream.readyState === WebSocket.OPEN) {
            nextUpstream.send(JSON.stringify({ type: "config", vocabulary: serverVocabulary }));
          }
          for (const queued of pendingFrames) {
            if (nextUpstream.readyState !== WebSocket.OPEN) break;
            nextUpstream.send(queued.data, { binary: queued.isBinary });
          }
          pendingFrames.length = 0;
          pendingBytes = 0;
        });

        nextUpstream.on("message", (upstreamData, upstreamIsBinary) => {
          if (closing || socket.readyState !== WebSocket.OPEN) return;
          socket.send(upstreamIsBinary ? upstreamData : rawToString(upstreamData), {
            binary: upstreamIsBinary,
          });
        });

        nextUpstream.on("error", () => {
          failUpstream("Local STT server does not support realtime streaming");
        });

        nextUpstream.on("close", (code) => {
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = undefined;
          }
          upstreamSockets.delete(nextUpstream);
          if (closing) return;
          if (!upstreamOpened) {
            failUpstream("Local STT server does not support realtime streaming");
            return;
          }
          closing = true;
          closeClient(socket, safeCloseCode(code));
          cleanup();
        });
        return;
      }

      if (!upstream) return;
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(isBinary ? data : rawToString(data), { binary: isBinary });
        return;
      }
      if (upstream.readyState === WebSocket.CONNECTING) {
        const copied = copyRawData(data, isBinary);
        const bytes = typeof copied === "string" ? Buffer.byteLength(copied) : copied.byteLength;
        if (
          pendingFrames.length >= MAX_PENDING_FRAMES ||
          pendingBytes + bytes > MAX_PENDING_BYTES
        ) {
          failUpstream("Local STT server does not support realtime streaming", 1013, "Buffer full");
          return;
        }
        pendingFrames.push({ data: copied, isBinary });
        pendingBytes += bytes;
      }
    });

    const handleClientEnd = () => {
      if (closing) {
        cleanup();
        return;
      }
      closing = true;
      if (upstream) {
        closeUpstream(upstream);
      }
      cleanup();
    };

    socket.on("close", handleClientEnd);
    socket.on("error", handleClientEnd);
  });

  return closeAll;
}

function isAuthenticateFrame(value: unknown): value is { type: "authenticate"; token: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "authenticate" &&
    typeof (value as Record<string, unknown>).token === "string" &&
    ((value as Record<string, unknown>).token as string).length > 0
  );
}

function sendJson(socket: WebSocket, frame: TranscriptionStreamServerFrame): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(frame));
  }
}

function closeClient(socket: WebSocket, code: number, reason?: string): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(code, reason);
  }
}

function closeUpstream(upstream: WebSocket): void {
  if (upstream.readyState === WebSocket.OPEN) {
    upstream.close(1000);
  } else if (upstream.readyState === WebSocket.CONNECTING) {
    upstream.terminate();
  }
}

function safeCloseCode(code: number): number {
  if (
    code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1000;
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function copyRawData(data: RawData, isBinary: boolean): Buffer | string {
  if (!isBinary) return rawToString(data);
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(new Uint8Array(data));
}
