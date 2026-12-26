import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { buildApp } from "./app";
import { paths } from "./config";
import { Engine } from "./engine";
import { GeminiVoiceService } from "./voice";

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
    ws.send(JSON.stringify({ type: "ready", model: "gemini-test-onnx" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data as ArrayBuffer);
        received.push({ isBinary: true, data: buf });
        ws.send(JSON.stringify({ type: "interim", committed: "", interim: `bytes:${buf.length}` }));
      } else {
        const text = data.toString();
        received.push({ isBinary: false, data: text });
        if ((JSON.parse(text) as { type?: string }).type === "stop") {
          ws.send(JSON.stringify({ type: "done", committed: "gemini done", interim: "" }));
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

async function createGeminiApp(voice?: GeminiVoiceService) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-voice-stream-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const token = "g".repeat(48);
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token,
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine, voice ? { voice } : {});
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

describe("GeminiNest realtime transcription stream and inputMode", () => {
  it("supports inputMode in config, settings, validation, and skips refinement in realtime mode", async () => {
    const refine = vi.fn(async () => "Should not refine");
    const voice = new GeminiVoiceService({
      refine,
      fetch: async () => Response.json({ text: "raw gemini text" }),
    });
    const { app, headers } = await createGeminiApp(voice);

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
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().inputMode).toBe("realtime");

    const preserved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        openAiModel: "gpt-4o-transcribe",
        language: "en",
        refineLocal: true,
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(preserved.statusCode).toBe(200);
    expect(preserved.json().inputMode).toBe("realtime");

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "live",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(invalid.statusCode).toBe(400);

    await expect(voice.transcribe(Buffer.from("audio"), "audio/webm")).resolves.toBe(
      "raw gemini text",
    );
    expect(refine).not.toHaveBeenCalled();
  });

  it("enforces auth and local provider requirement on /api/v1/transcriptions/stream", async () => {
    const { app, headers, token, wsUrl } = await createGeminiApp();

    const querySocket = new WebSocket(`${wsUrl}?access_token=${token}`);
    expect((await waitClose(querySocket)).code).toBe(1008);

    const badAuth = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => badAuth.once("open", resolve));
    const badClosed = waitClose(badAuth);
    badAuth.send(JSON.stringify({ type: "authenticate", token: "wrong" }));
    expect((await badClosed).code).toBe(1008);

    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "openai",
        localUrl: "http://127.0.0.1:8178/inference",
        openAiApiKey: "sk-test",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gemini-3.8-flash",
      },
    });

    const nonLocal = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => nonLocal.once("open", resolve));
    const errMsg = nextMessage(nonLocal);
    const closed = waitClose(nonLocal);
    nonLocal.send(JSON.stringify({ type: "authenticate", token }));
    expect(JSON.parse((await errMsg).data as string)).toEqual({
      type: "error",
      message: "Realtime speech recognition requires a local STT server",
    });
    expect((await closed).code).toBe(1008);
  });

  it("proxies binary and JSON frames and reports upstream errors", async () => {
    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createGeminiApp();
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
        refinementModel: "gemini-3.8-flash",
      },
    });

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token }));
    ws.send(Buffer.from([1, 2, 3, 4, 5, 6]));

    expect(JSON.parse((await readyPromise).data as string)).toEqual({
      type: "ready",
      model: "gemini-test-onnx",
    });
    expect(JSON.parse((await nextMessage(ws)).data as string)).toEqual({
      type: "interim",
      committed: "",
      interim: "bytes:6",
    });

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    expect(JSON.parse((await donePromise).data as string)).toEqual({
      type: "done",
      committed: "gemini done",
      interim: "",
    });
    expect((await closedPromise).code).toBe(1000);
    expect(upstream.received).toHaveLength(2);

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
        refinementModel: "gemini-3.8-flash",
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

  it("persists vocabulary, validates >16KiB, forwards to local /inference, and injects WS config", async () => {
    const forms: FormData[] = [];
    const voice = new GeminiVoiceService({
      settings: { refineLocal: false },
      fetch: async (_input, init) => {
        forms.push(init?.body as FormData);
        return Response.json({ text: "ok" });
      },
    });
    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createGeminiApp(voice);

    const initial = await app.inject({ url: "/api/v1/transcriptions/config", headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().vocabulary).toBe("");

    await voice.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBeNull();

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: upstream.localUrl,
        vocabulary: "я".repeat(8 * 1024 + 1),
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: false,
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(invalid.statusCode).toBe(400);

    const vocabulary = "GeminiNest = джемини нест\nAntigravity : 2.3";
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
        refineLocal: false,
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().vocabulary).toBe(vocabulary);

    // Preserves vocabulary when omitted
    const preserved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: upstream.localUrl,
        openAiModel: "gpt-4o-transcribe",
        language: "en",
        refineLocal: false,
        refinementModel: "gemini-3.8-flash",
      },
    });
    expect(preserved.statusCode).toBe(200);
    expect(preserved.json().vocabulary).toBe(vocabulary);

    await voice.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBe(vocabulary);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token }));
    ws.send(JSON.stringify({ type: "config", update_ms: 450 }));
    await readyPromise;

    const donePromise = nextMessage(ws);
    const closedPromise = waitClose(ws);
    ws.send(JSON.stringify({ type: "stop" }));
    await donePromise;
    await closedPromise;

    expect(upstream.received.map((f) => (f.isBinary ? "binary" : f.data))).toEqual([
      JSON.stringify({ type: "config", vocabulary }),
      JSON.stringify({ type: "config", update_ms: 450 }),
      JSON.stringify({ type: "stop" }),
    ]);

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
      payload: {},
    });
    expect(bad.statusCode).toBe(400);

    const merged = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { entries: ["gemininest = гемини нест", "Fastify = фастифай"] },
    });
    expect(merged.statusCode).toBe(200);
    expect(merged.json().vocabulary).toBe(
      "GeminiNest = джемини нест, гемини нест\nAntigravity : 2.3\nFastify = фастифай",
    );

    const overflow = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "Overflow = " + "я".repeat(8 * 1024) },
    });
    expect(overflow.statusCode).toBe(400);
  });

  it("supports audio/ogg STT and exposes /api/v1/settings/telegram", async () => {
    let uploadedName = "";
    const voice = new GeminiVoiceService({
      settings: { refineLocal: false },
      fetch: async (_input, init) => {
        const form = init?.body as FormData;
        uploadedName = (form.get("file") as File).name;
        return Response.json({ text: "ogg gemini" });
      },
    });
    await expect(voice.transcribe(Buffer.from("ogg"), "audio/ogg; codecs=opus")).resolves.toBe(
      "ogg gemini",
    );
    expect(uploadedName).toBe("recording.ogg");

    const { app, headers } = await createGeminiApp();
    const initial = await app.inject({ url: "/api/v1/settings/telegram", headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      status: "disabled",
    });
    const saved = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      headers,
      payload: { enabled: false, botToken: "123:GEMINI_SECRET", chatId: "-100555" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain("GEMINI_SECRET");
    expect(saved.json()).toMatchObject({ tokenConfigured: true, chatId: "-100555" });
  });
});
