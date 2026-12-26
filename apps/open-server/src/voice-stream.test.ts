import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { buildApp } from "./app";
import { cleanups, setup } from "./test-fixture";
import { OpenVoiceService } from "./voice";

const localCleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of localCleanups.splice(0).reverse()) {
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
    ws.send(JSON.stringify({ type: "ready", model: "open-test-onnx" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data as ArrayBuffer);
        received.push({ isBinary: true, data: buf });
        ws.send(JSON.stringify({ type: "interim", committed: "", interim: `bytes:${buf.length}` }));
      } else {
        const text = data.toString();
        received.push({ isBinary: false, data: text });
        if ((JSON.parse(text) as { type?: string }).type === "stop") {
          ws.send(JSON.stringify({ type: "done", committed: "open done", interim: "" }));
          ws.close(1000);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  localCleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { localUrl: `http://127.0.0.1:${port}/inference`, received };
}

async function createOpenApp() {
  const state = await setup();
  const app = await buildApp(state.engine);
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const port = (app.server.address() as { port: number }).port;
  return {
    ...state,
    app,
    token: state.config.token,
    headers: { authorization: `Bearer ${state.config.token}` },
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

describe("OpenNest realtime transcription stream and inputMode", () => {
  it("supports inputMode in config, settings, validation, and skips refinement in realtime mode", async () => {
    const refine = vi.fn(async () => "Should not refine");
    const service = new OpenVoiceService({
      settings: { inputMode: "realtime", refineLocal: true },
      refine,
      fetch: async () => Response.json({ text: "raw open text" }),
    });
    await expect(service.transcribe(Buffer.from("audio"), "audio/webm")).resolves.toBe(
      "raw open text",
    );
    expect(refine).not.toHaveBeenCalled();

    const { app, headers } = await createOpenApp();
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
        refinementModel: "default",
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
        refinementModel: "default",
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
        inputMode: "unknown",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "default",
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("enforces auth and local provider requirement on /api/v1/transcriptions/stream", async () => {
    const { app, headers, token, wsUrl } = await createOpenApp();

    const querySocket = new WebSocket(`${wsUrl}?token=${token}`);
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
        refinementModel: "default",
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

  it("proxies binary and JSON frames and handles upstream error", async () => {
    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createOpenApp();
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
        refinementModel: "default",
      },
    });

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const readyPromise = nextMessage(ws);
    ws.send(JSON.stringify({ type: "authenticate", token }));
    ws.send(Buffer.from([9, 8, 7, 6]));

    expect(JSON.parse((await readyPromise).data as string)).toEqual({
      type: "ready",
      model: "open-test-onnx",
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
      committed: "open done",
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
        refinementModel: "default",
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
    const service = new OpenVoiceService({
      settings: { refineLocal: false },
      fetch: async (_input, init) => {
        forms.push(init?.body as FormData);
        return Response.json({ text: "ok" });
      },
    });
    await service.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBeNull();
    await service.updateSettings({ vocabulary: "OpenNest = опен нест" });
    await service.transcribe(Buffer.from("audio"), "audio/webm");
    expect(forms.at(-1)?.get("vocabulary")).toBe("OpenNest = опен нест");

    const upstream = await startUpstreamStt();
    const { app, headers, token, wsUrl } = await createOpenApp();

    const initial = await app.inject({ url: "/api/v1/transcriptions/config", headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().vocabulary).toBe("");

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
        refineLocal: true,
        refinementModel: "default",
      },
    });
    expect(invalid.statusCode).toBe(400);

    const vocabulary = "OpenNest = опен нест\nOpenCode : 2.0";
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
        refinementModel: "default",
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
        refineLocal: true,
        refinementModel: "default",
      },
    });
    expect(preserved.statusCode).toBe(200);
    expect(preserved.json().vocabulary).toBe(vocabulary);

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
      payload: { entries: [123] },
    });
    expect(bad.statusCode).toBe(400);

    const merged = await app.inject({
      method: "POST",
      url: "/api/v1/settings/transcription/vocabulary",
      headers,
      payload: { text: "opennest = опеннест\nFastify = фастифай" },
    });
    expect(merged.statusCode).toBe(200);
    expect(merged.json().vocabulary).toBe(
      "OpenNest = опен нест, опеннест\nOpenCode : 2.0\nFastify = фастифай",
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
    const voice = new OpenVoiceService({
      settings: { refineLocal: false },
      fetch: async (_input, init) => {
        const form = init?.body as FormData;
        uploadedName = (form.get("file") as File).name;
        return Response.json({ text: "ogg open" });
      },
    });
    await expect(voice.transcribe(Buffer.from("ogg"), "audio/ogg; codecs=opus")).resolves.toBe(
      "ogg open",
    );
    expect(uploadedName).toBe("recording.ogg");

    const { app, headers } = await createOpenApp();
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
      payload: { enabled: false, botToken: "123:OPEN_SECRET", chatId: "789012" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain("OPEN_SECRET");
    expect(saved.json()).toMatchObject({ tokenConfigured: true, chatId: "789012" });
  });
});
