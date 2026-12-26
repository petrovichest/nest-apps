import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { buildApp } from "./app";
import { AttentionManager } from "./attention";
import { hashToken } from "./auth";
import type { CodexBridge } from "./codex/bridge";
import { loadConfig } from "./config";
import { AppProjection } from "./projection";
import { StateStore } from "./state/store";
import { TranscriptionService } from "./transcription";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

class MinimalBridge extends EventEmitter {
  state = "ready" as const;
  actualVersion = "0.1.0";
  async request(method: string) {
    if (method === "thread/list") return { data: [], nextCursor: null };
    if (method === "model/list") return { data: [], nextCursor: null };
    return {};
  }
}

async function startUpstreamStt(options: { rejectStream?: boolean } = {}) {
  const received: Array<{ isBinary: boolean; data: Buffer | string }> = [];
  let closedByClient = false;
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end("Not found");
  });
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    if (options.rejectStream || req.url !== "/stream") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "ready", model: "test-onnx" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data as ArrayBuffer);
        received.push({ isBinary: true, data: buf });
        ws.send(
          JSON.stringify({
            type: "interim",
            committed: "",
            interim: `pcm:${buf.length}`,
          }),
        );
      } else {
        const text = data.toString();
        received.push({ isBinary: false, data: text });
        const parsed = JSON.parse(text) as { type?: string };
        if (parsed.type === "stop") {
          ws.send(JSON.stringify({ type: "done", committed: "final text", interim: "" }));
          ws.close(1000);
        }
      }
    });
    ws.on("close", () => {
      closedByClient = true;
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    localUrl: `http://127.0.0.1:${port}/inference`,
    received,
    wasClosed: () => closedByClient,
  };
}

async function createStreamApp(
  transcriptionOptions: Partial<ConstructorParameters<typeof TranscriptionService>[0]> = {},
  authTimeoutMs = 5_000,
) {
  const directory = await mkdtemp(join(tmpdir(), "codexnest-stt-stream-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));

  const store = new StateStore(join(directory, "state.json"));
  await store.load();
  await store.update((state) => {
    state.auth.tokenSha256 = hashToken("secret-token");
  });

  const bridge = new MinimalBridge();
  const attention = new AttentionManager();
  const projection = new AppProjection(bridge as unknown as CodexBridge, store, attention);
  await projection.sync();

  const transcription = new TranscriptionService({
    provider: "local",
    localUrl: "http://127.0.0.1:8178/inference",
    openAiModel: "gpt-4o-transcribe",
    refineLocal: true,
    refinementModel: "gpt-5.6-luna",
    timeoutMs: 10_000,
    proxyEnvFile: join(directory, "proxy.env"),
    settingsEnvFile: join(directory, "server.env"),
    cwd: directory,
    ...transcriptionOptions,
  });

  const config = loadConfig({
    statePath: store.path,
    clientDist: join(directory, "missing"),
    allowedOrigins: new Set(["http://localhost"]),
    websocketAuthTimeoutMs: authTimeoutMs,
  });

  const app = await buildApp(config, {
    bridge: bridge as unknown as CodexBridge,
    store,
    projection,
    attention,
    transcription,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const port = (app.server.address() as { port: number }).port;
  return {
    app,
    store,
    transcription,
    wsUrl: `ws://127.0.0.1:${port}/api/v1/transcriptions/stream`,
    headers: { authorization: "Bearer secret-token" },
  };
}

function nextMessage(ws: WebSocket): Promise<{ data: Buffer | string; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      cleanup();
      resolve({
        data: isBinary ? Buffer.from(data as Buffer) : data.toString(),
        isBinary,
      });
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before message"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
      ws.off("error", onError);
    };
    ws.on("message", onMessage);
    ws.on("close", onClose);
    ws.on("error", onError);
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

describe("CodexNest realtime transcription stream and inputMode", () => {
  it("persists inputMode via settings API and rejects invalid values", async () => {
    const { app, headers } = await createStreamApp();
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
        refinementModel: "gpt-5.6-luna",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().inputMode).toBe("realtime");

    const omitted = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        openAiModel: "gpt-4o-transcribe",
        language: "en",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      },
    });
    expect(omitted.statusCode).toBe(200);
    expect(omitted.json().inputMode).toBe("realtime");

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "streaming",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("enforces origin, query token, auth token, and auth timeout on /api/v1/transcriptions/stream", async () => {
    const { wsUrl } = await createStreamApp({}, 40);

    // Disallowed origin rejected before upgrade
    const badOrigin = new WebSocket(wsUrl, { headers: { origin: "https://evil.example" } });
    await new Promise<void>((resolve) => badOrigin.once("error", () => resolve()));

    // Query token rejected
    const queryToken = new WebSocket(`${wsUrl}?token=secret-token`, {
      headers: { origin: "http://localhost" },
    });
    await new Promise<void>((resolve) => queryToken.once("error", () => resolve()));

    // Wrong token closes with 1008
    const badAuth = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => badAuth.once("open", resolve));
    const badAuthClosed = waitClose(badAuth);
    badAuth.send(JSON.stringify({ type: "authenticate", token: "wrong-token" }));
    expect((await badAuthClosed).code).toBe(1008);

    // Idle socket closes on auth timeout with 1008
    const idle = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => idle.once("open", resolve));
    expect((await waitClose(idle)).code).toBe(1008);
  });

  it("rejects realtime stream with error frame when local STT provider is not active", async () => {
    const { wsUrl } = await createStreamApp({
      provider: "openai",
      openAiApiKey: "sk-test",
    });

    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const msgPromise = nextMessage(ws);
    const closePromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "authenticate", token: "secret-token" }));

    const msg = await msgPromise;
    expect(msg.isBinary).toBe(false);
    expect(JSON.parse(msg.data as string)).toEqual({
      type: "error",
      message: "Realtime speech recognition requires a local STT server",
    });
    expect((await closePromise).code).toBe(1008);
  });

  it("proxies binary PCM and JSON frames bidirectionally without forwarding authenticate", async () => {
    const upstream = await startUpstreamStt();
    const { wsUrl } = await createStreamApp({
      provider: "local",
      localUrl: upstream.localUrl,
    });

    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => ws.once("open", resolve));

    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token: "secret-token", language: "ru" }));
    // Send frames immediately after authenticate to exercise pre-open buffering too
    ws.send(JSON.stringify({ type: "config", update_ms: 400 }));
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    ws.send(pcm);

    const ready = await readyPromise;
    expect(JSON.parse(ready.data as string)).toEqual({ type: "ready", model: "test-onnx" });

    const interim = await nextMessage(ws);
    expect(JSON.parse(interim.data as string)).toEqual({
      type: "interim",
      committed: "",
      interim: "pcm:8",
    });

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    const done = await donePromise;
    expect(JSON.parse(done.data as string)).toEqual({
      type: "done",
      committed: "final text",
      interim: "",
    });
    expect((await closedPromise).code).toBe(1000);

    // Authenticate frame must never reach upstream
    expect(upstream.received.map((f) => (f.isBinary ? "binary" : f.data))).toEqual([
      JSON.stringify({ type: "config", update_ms: 400 }),
      "binary",
      JSON.stringify({ type: "stop" }),
    ]);
    expect(upstream.received[1]?.data).toEqual(pcm);
  });

  it("reports upstream error cleanly when local STT server does not support /stream", async () => {
    const upstream = await startUpstreamStt({ rejectStream: true });
    const { wsUrl } = await createStreamApp({
      provider: "local",
      localUrl: upstream.localUrl,
    });

    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const msgPromise = nextMessage(ws);
    const closePromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "authenticate", token: "secret-token" }));

    const msg = await msgPromise;
    expect(JSON.parse(msg.data as string)).toEqual({
      type: "error",
      message: "Local STT server does not support realtime streaming",
    });
    await closePromise;
  });

  it("closes active stream sockets on auth token rotation", async () => {
    const upstream = await startUpstreamStt();
    const { wsUrl, store } = await createStreamApp({
      provider: "local",
      localUrl: upstream.localUrl,
    });

    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token: "secret-token" }));
    await readyPromise;

    const closePromise = waitClose(ws);
    store.emit("authRotated");
    expect((await closePromise).code).toBe(1008);
    await vi.waitFor(() => expect(upstream.wasClosed()).toBe(true));
  });

  it("injects server vocabulary config on upstream open and preserves client config frames", async () => {
    const upstream = await startUpstreamStt();
    const vocabulary = "CodexNest = кодекс нест\nFastify : 2.0";
    const { app, headers, wsUrl } = await createStreamApp({
      provider: "local",
      localUrl: upstream.localUrl,
      vocabulary,
    });

    const cfgRes = await app.inject({ url: "/api/v1/transcriptions/config", headers });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().vocabulary).toBe(vocabulary);

    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost" } });
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token: "secret-token" }));
    ws.send(JSON.stringify({ type: "config", update_ms: 400 }));
    ws.send(JSON.stringify({ type: "config", vocabulary: "Custom = кастом" }));
    await readyPromise;

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    await donePromise;
    await closedPromise;

    expect(upstream.received.map((f) => (f.isBinary ? "binary" : f.data))).toEqual([
      JSON.stringify({ type: "config", vocabulary }),
      JSON.stringify({ type: "config", update_ms: 400 }),
      JSON.stringify({ type: "config", vocabulary: "Custom = кастом" }),
      JSON.stringify({ type: "stop" }),
    ]);
  });

  it("validates vocabulary size on PUT /api/v1/settings/transcription", async () => {
    const { app, headers } = await createStreamApp();
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        vocabulary: "x".repeat(16 * 1024 + 1),
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("merges vocabulary via POST /api/v1/settings/transcription/vocabulary with auth and size checks", async () => {
    const { app, headers } = await createStreamApp({
      vocabulary: "# Shared\nCodexNest = кодекс нест\n",
    });

    const unauth = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      payload: { entries: ["Fastify = фастифай"] },
    });
    expect(unauth.statusCode).toBe(401);

    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { entries: [] },
    });
    expect(empty.statusCode).toBe(400);

    const merged1 = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { entries: ["codexnest = кодекснест", "Fastify = фастифай : 2.0"] },
    });
    expect(merged1.statusCode).toBe(200);
    expect(merged1.json().vocabulary).toBe(
      "# Shared\nCodexNest = кодекс нест, кодекснест\nFastify = фастифай : 2.0\n",
    );

    const merged2 = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "Fastify = фасти фай\nVite" },
    });
    expect(merged2.statusCode).toBe(200);
    expect(merged2.json().vocabulary).toBe(
      "# Shared\nCodexNest = кодекс нест, кодекснест\nFastify = фастифай, фасти фай : 2.0\nVite\n",
    );

    const tooLarge = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "Term = " + "я".repeat(8 * 1024) },
    });
    expect(tooLarge.statusCode).toBe(400);
  });

  it("exposes /api/v1/settings/telegram with masked token and validation", async () => {
    const { app, headers } = await createStreamApp();
    const initial = await app.inject({
      method: "GET",
      url: "/api/v1/settings/telegram",
      headers,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.headers["cache-control"]).toBe("no-store");
    expect(initial.json()).toEqual({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    });

    const bad = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      headers,
      payload: { chatId: "bad-chat-id" },
    });
    expect(bad.statusCode).toBe(400);

    const saved = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      headers,
      payload: { enabled: false, botToken: "123:CODEX_SECRET", chatId: "555777" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain("CODEX_SECRET");
    expect(saved.json()).toMatchObject({
      enabled: false,
      tokenConfigured: true,
      chatId: "555777",
      status: "disabled",
    });
  });
});
