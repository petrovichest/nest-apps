import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { buildApp } from "./app";
import type { Config } from "./config";
import type { SessionManager } from "./manager";
import { UiService } from "./ui-service";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startUpstreamStt(options: { rejectStream?: boolean } = {}) {
  const received: Array<{ isBinary: boolean; data: Buffer | string }> = [];
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (options.rejectStream || req.url !== "/stream") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "ready", model: "claude-test-onnx" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data as ArrayBuffer);
        received.push({ isBinary: true, data: buf });
        ws.send(JSON.stringify({ type: "interim", committed: "", interim: `bytes:${buf.length}` }));
      } else {
        const text = data.toString();
        received.push({ isBinary: false, data: text });
        if ((JSON.parse(text) as { type?: string }).type === "stop") {
          ws.send(JSON.stringify({ type: "done", committed: "done text", interim: "" }));
          ws.close(1000);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { localUrl: `http://127.0.0.1:${port}/inference`, received };
}

async function createClaudeApp() {
  const directory = await mkdtemp(join(tmpdir(), "claudenest-voice-stream-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "state"), { recursive: true });
  await mkdir(join(directory, "native"), { recursive: true });

  const token = "claude-stream-test-token-with-at-least-32-chars";
  const config: Config = {
    host: "127.0.0.1",
    port: 1,
    stateDir: join(directory, "state"),
    runtimeDir: join(directory, "runtime"),
    configDir: join(directory, "native"),
    claudeBin: "/bin/true",
    nodeBin: process.execPath,
    releasePath: "/test/release",
    runnerPath: "/test/release/runner.js",
    serverEnvFile: join(directory, "server.env"),
    token,
    allowedOrigins: new Set(["http://localhost"]),
    clientDist: join(directory, "missing"),
  };

  const manager = {
    config,
    accepting: true,
    list: async () => [],
    descriptor: async () => undefined,
    create: async () => {
      throw new Error("unused");
    },
    send: async () => {
      throw new Error("unused");
    },
    subscribe: async () => {
      throw new Error("unused");
    },
    snapshot: async () => {
      throw new Error("unused");
    },
    command: async () => {
      throw new Error("unused");
    },
    close: async () => {},
    setSessionMessagingMcp: () => {},
    setBrowserLaunch: () => {},
    setWorkerMemorySessions: () => {},
  } as unknown as SessionManager;

  const ui = new UiService(manager);
  await ui.initialize();
  const app = await buildApp(manager, ui);
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const port = (app.server.address() as { port: number }).port;
  return {
    app,
    token,
    headers: { authorization: `Bearer ${token}` },
    wsUrl: `ws://127.0.0.1:${port}/api/v1/transcriptions/stream`,
  };
}

function nextMessage(ws: WebSocket): Promise<{ data: Buffer | string; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    ws.once("message", (data, isBinary) =>
      resolve({
        data: isBinary ? Buffer.from(data as Buffer) : data.toString(),
        isBinary,
      }),
    );
    ws.once("error", reject);
  });
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1006, reason: "" });
      return;
    }
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

describe("ClaudeNest realtime transcription stream and inputMode", () => {
  it("supports inputMode in config and settings with validation", async () => {
    const { app, headers } = await createClaudeApp();
    const initial = await app.inject({ url: "/api/v1/transcriptions/config", headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().inputMode).toBe("record");

    const updated = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "realtime",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().inputMode).toBe("realtime");

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "bad",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("rejects auth failure, URL query token, and missing local provider", async () => {
    const { app, headers, token, wsUrl } = await createClaudeApp();

    // Query token rejected
    const querySocket = new WebSocket(`${wsUrl}?token=${token}`);
    expect((await waitClose(querySocket)).code).toBe(1008);

    // Invalid token rejected
    const badAuth = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => badAuth.once("open", resolve));
    const badClosed = waitClose(badAuth);
    badAuth.send(JSON.stringify({ type: "authenticate", token: "wrong" }));
    expect((await badClosed).code).toBe(1008);

    // Disable local provider
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: null,
        localUrl: null,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });

    const noLocal = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => noLocal.once("open", resolve));
    const errMsg = nextMessage(noLocal);
    const closed = waitClose(noLocal);
    noLocal.send(JSON.stringify({ type: "authenticate", token }));
    expect(JSON.parse((await errMsg).data as string)).toEqual({
      type: "error",
      message: "Realtime speech recognition requires a local STT server",
    });
    expect((await closed).code).toBe(1008);
  });

  it("proxies binary and JSON frames and handles upstream failure", async () => {
    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createClaudeApp();
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: upstream.localUrl,
        inputMode: "realtime",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token }));
    const pcm = Buffer.from([10, 20, 30, 40]);
    ws.send(pcm);

    expect(JSON.parse((await readyPromise).data as string)).toEqual({
      type: "ready",
      model: "claude-test-onnx",
    });
    expect(JSON.parse((await nextMessage(ws)).data as string)).toEqual({
      type: "interim",
      committed: "",
      interim: "bytes:4",
    });

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    expect(JSON.parse((await donePromise).data as string)).toEqual({
      type: "done",
      committed: "done text",
      interim: "",
    });
    expect((await closedPromise).code).toBe(1000);
    expect(upstream.received).toHaveLength(2);

    // Now test upstream 404 rejection
    const broken = await startUpstreamStt({ rejectStream: true });
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: broken.localUrl,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });

    const wsErr = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => wsErr.once("open", resolve));
    const errPromise = nextMessage(wsErr);
    const errClosed = waitClose(wsErr);
    wsErr.send(JSON.stringify({ type: "authenticate", token }));
    expect(JSON.parse((await errPromise).data as string)).toEqual({
      type: "error",
      message: "Local STT server does not support realtime streaming",
    });
    await errClosed;
  });

  it("persists vocabulary, validates >16KiB, and injects config.vocabulary on upstream WS open", async () => {
    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createClaudeApp();
    const vocabulary = "ClaudeNest = клод нест\nKanban : 2.1";

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: upstream.localUrl,
        vocabulary: "x".repeat(16 * 1024 + 1),
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });
    expect(invalid.statusCode).toBe(400);

    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: upstream.localUrl,
        inputMode: "realtime",
        vocabulary,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "haiku",
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().vocabulary).toBe(vocabulary);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token }));
    ws.send(JSON.stringify({ type: "config", update_ms: 350 }));
    ws.send(JSON.stringify({ type: "config", vocabulary: "Override = оверрайд" }));
    await readyPromise;

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    await donePromise;
    await closedPromise;

    expect(upstream.received.map((f) => (f.isBinary ? "binary" : f.data))).toEqual([
      JSON.stringify({ type: "config", vocabulary }),
      JSON.stringify({ type: "config", update_ms: 350 }),
      JSON.stringify({ type: "config", vocabulary: "Override = оверрайд" }),
      JSON.stringify({ type: "stop" }),
    ]);

    // Merge additional terms and aliases without overwriting existing vocabulary
    const unauth = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      payload: { entries: ["Vitest"] },
    });
    expect(unauth.statusCode).toBe(401);

    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "   " },
    });
    expect(bad.statusCode).toBe(400);

    const merged = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { entries: ["claudenest = клауд нест", "Vitest = вайтест"] },
    });
    expect(merged.statusCode).toBe(200);
    expect(merged.json().vocabulary).toBe(
      "ClaudeNest = клод нест, клауд нест\nKanban : 2.1\nVitest = вайтест",
    );

    const overflow = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "Big = " + "a".repeat(16 * 1024) },
    });
    expect(overflow.statusCode).toBe(400);
  });
});
