import { createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGeminiProxyEnvironment,
  isGoogleProxyHost,
  normalizeProxyTargetHost,
  proxyAddress,
  proxyEnvironment,
} from "./proxy";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function httpViaProxy(
  proxyUrl: string,
  targetUrl: string,
): Promise<{ statusCode: number | undefined; body: string }> {
  const url = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        method: "GET",
        path: targetUrl,
        headers: { host: new URL(targetUrl).host },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ statusCode: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function connectViaProxy(
  proxyUrl: string,
  authority: string,
): Promise<{ statusCode: number | undefined; payload: string }> {
  const url = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = request({
      host: url.hostname,
      port: url.port,
      method: "CONNECT",
      path: authority,
      headers: { host: authority },
    });
    req.on("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        resolve({ statusCode: response.statusCode, payload: "" });
        return;
      }
      let payload = head.toString("utf8");
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        payload += chunk;
      });
      socket.on("end", () => resolve({ statusCode: response.statusCode, payload }));
      socket.on("error", () => resolve({ statusCode: response.statusCode, payload }));
    });
    req.on("error", reject);
    req.end();
  });
}

it("requires a proxy and removes inherited provider credentials and bypasses", async () => {
  await expect(proxyEnvironment("")).rejects.toThrow("прокси");
  const proxy = await proxyEnvironment("http://user:secret@127.0.0.1:9", {
    HTTPS_PROXY: "http://old",
    ALL_PROXY: "socks5://old-all",
    NO_PROXY: "*",
    GEMINI_API_KEY: "key",
    GOOGLE_APPLICATION_CREDENTIALS: "/private",
    CODEXNEST_TOKEN: "parent-owner-token",
    GEMININEST_TOKEN: "gemini-owner-token",
  });
  cleanups.push(proxy.close);
  expect(proxy.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:/);
  expect(proxy.env.ALL_PROXY).toBe(proxy.env.HTTPS_PROXY);
  expect(proxy.env.all_proxy).toBe(proxy.env.HTTPS_PROXY);
  expect(proxy.env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
  expect(proxy.env.GEMINI_API_KEY).toBeUndefined();
  expect(proxy.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  expect(proxy.env.CODEXNEST_TOKEN).toBeUndefined();
  expect(proxy.env.GEMININEST_TOKEN).toBeUndefined();
  expect(JSON.stringify(proxy.env)).not.toContain("secret");
});

it("tunnels to the configured authenticated upstream and never falls back on rejection", async () => {
  const server = createServer();
  const calls: string[] = [];
  server.on("connect", (req, socket) => {
    calls.push(req.url!);
    expect(req.headers["proxy-authorization"]).toBe(
      `Basic ${Buffer.from("user:secret").toString("base64")}`,
    );
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address() as { port: number };
  const proxy = await proxyEnvironment(`http://user:secret@127.0.0.1:${address.port}`);
  cleanups.push(proxy.close);
  const { statusCode } = await connectViaProxy(proxy.env.HTTPS_PROXY!, "oauth2.googleapis.com:443");
  expect(statusCode).not.toBe(200);
  expect(calls).toEqual(["oauth2.googleapis.com:443"]);
});

describe("Google/Antigravity host matching and route modes", () => {
  it("normalizes hosts and guards against spoofed domains", () => {
    expect(normalizeProxyTargetHost("OAUTH2.GOOGLEAPIS.COM.")).toBe("oauth2.googleapis.com");
    expect(normalizeProxyTargetHost("Antigravity.Google.:443")).toBe("antigravity.google");
    expect(normalizeProxyTargetHost("[::1]:443")).toBe("::1");
    expect(normalizeProxyTargetHost("[2001:4860:4860::8888]")).toBe("2001:4860:4860::8888");
    expect(normalizeProxyTargetHost("  ")).toBe("");

    for (const host of [
      "google.com",
      "accounts.google.com",
      "OAUTH2.GOOGLEAPIS.COM",
      "oauth2.googleapis.com.",
      "aicode.googleapis.com:443",
      "cloudcode-pa.googleapis.com",
      "daily-cloudcode-pa.googleapis.com",
      "generativelanguage.googleapis.com",
      "lh3.googleusercontent.com",
      "fonts.gstatic.com",
      "antigravity.goog",
      "antigravity.google",
      "ANTIGRAVITY.GOOGLE.",
      "auth.cloud.google",
      "ai.google.dev",
      "ai.studio",
      "dl.gvt1.com",
      "r1.gvt2.com",
      "csp.withgoogle.com",
      "lga25s71-in-f14.1e100.net",
      "www.google-analytics.com",
      "www.googletagmanager.com",
      "pagead2.googlesyndication.com",
      "yt3.ggpht.com",
      "demo.appspot.com",
      "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
      "ANTIGRAVITY-CLI-AUTO-UPDATER-974169037036.US-CENTRAL1.RUN.APP.",
      "antigravity-cli-auto-updater-staging.run.app",
    ]) {
      expect(isGoogleProxyHost(host), `expected Google host: ${host}`).toBe(true);
    }

    for (const host of [
      "",
      "notgoogle.com",
      "notgoogle",
      "google.com.evil.org",
      "googleapis.com.evil.org",
      "antigravity.google.evil.org",
      "my-app.run.app",
      "run.app",
      "evil-antigravity-cli-auto-updater-1.run.app",
      "antigravity-cli-auto-updater-.run.app",
      "antigravity-cli-auto-updater-974169037036.us-central1.run.app.evil.org",
      "github.com",
      "example.com.",
      "127.0.0.1",
      "[::1]:443",
      "localhost",
    ]) {
      expect(isGoogleProxyHost(host), `expected non-Google host: ${host}`).toBe(false);
    }
  });

  it("omits ALL_PROXY/all_proxy in google-only mode while keeping HTTP(S)_PROXY", async () => {
    const proxy = await createGeminiProxyEnvironment(
      proxyAddress("http://user:secret@127.0.0.1:9"),
      {
        ALL_PROXY: "http://inherited-all:8080",
        all_proxy: "http://inherited-all:8080",
        HTTPS_PROXY: "http://inherited-https:8080",
      },
      { routeMode: "google-only" },
    );
    cleanups.push(proxy.close);
    expect(proxy.env.HTTP_PROXY).toBe(proxy.proxyUrl);
    expect(proxy.env.HTTPS_PROXY).toBe(proxy.proxyUrl);
    expect(proxy.env.http_proxy).toBe(proxy.proxyUrl);
    expect(proxy.env.https_proxy).toBe(proxy.proxyUrl);
    expect(proxy.env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(proxy.env.no_proxy).toBe("localhost,127.0.0.1,::1");
    expect(proxy.env.ALL_PROXY).toBeUndefined();
    expect(proxy.env.all_proxy).toBeUndefined();
  });

  it("in google-only mode routes Google/Antigravity HTTP and CONNECT strictly via upstream without direct fallback", async () => {
    const upstreamHttp: string[] = [];
    const upstreamConnect: string[] = [];
    const upstream = createServer((req, res) => {
      upstreamHttp.push(req.url ?? "");
      expect(req.headers["proxy-authorization"]).toBe(
        `Basic ${Buffer.from("u1:p1").toString("base64")}`,
      );
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`upstream:${req.url}`);
    });
    upstream.on("connect", (req, socket) => {
      upstreamConnect.push(req.url ?? "");
      expect(req.headers["proxy-authorization"]).toBe(
        `Basic ${Buffer.from("u1:p1").toString("base64")}`,
      );
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.end(`tunnel:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const bridge = await createGeminiProxyEnvironment(
      proxyAddress(`http://u1:p1@127.0.0.1:${upstreamPort}`),
      {},
      { routeMode: "google-only" },
    );
    cleanups.push(bridge.close);

    const http1 = await httpViaProxy(bridge.proxyUrl!, "http://oauth2.googleapis.com/token");
    expect(http1).toEqual({ statusCode: 200, body: "upstream:http://oauth2.googleapis.com/token" });

    const http2 = await httpViaProxy(bridge.proxyUrl!, "http://ANTIGRAVITY.GOOGLE./check");
    expect(http2.statusCode).toBe(200);
    expect(http2.body).toContain("upstream:");

    const http3 = await httpViaProxy(
      bridge.proxyUrl!,
      "http://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifest",
    );
    expect(http3.statusCode).toBe(200);

    const conn1 = await connectViaProxy(bridge.proxyUrl!, "OAUTH2.GOOGLEAPIS.COM.:443");
    expect(conn1).toEqual({ statusCode: 200, payload: "tunnel:OAUTH2.GOOGLEAPIS.COM.:443" });

    const conn2 = await connectViaProxy(bridge.proxyUrl!, "ai.google.dev:443");
    expect(conn2).toEqual({ statusCode: 200, payload: "tunnel:ai.google.dev:443" });

    expect(upstreamHttp).toHaveLength(3);
    expect(upstreamConnect).toEqual(["OAUTH2.GOOGLEAPIS.COM.:443", "ai.google.dev:443"]);

    // Verify dead/unreachable upstream fails closed for Google hosts (no direct fallback).
    const closedServer = createTcpServer();
    await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const deadPort = (closedServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const deadBridge = await createGeminiProxyEnvironment(
      proxyAddress(`http://127.0.0.1:${deadPort}`),
      {},
      { routeMode: "google-only" },
    );
    cleanups.push(deadBridge.close);

    const deadHttp = await httpViaProxy(deadBridge.proxyUrl!, "http://oauth2.googleapis.com/token");
    expect(deadHttp.statusCode).toBeGreaterThanOrEqual(500);

    const deadConnect = await connectViaProxy(deadBridge.proxyUrl!, "oauth2.googleapis.com:443");
    expect(deadConnect.statusCode).not.toBe(200);
  });

  it("in google-only mode connects non-Google hosts directly without touching upstream", async () => {
    const upstreamCalls: string[] = [];
    const upstream = createServer((req, res) => {
      upstreamCalls.push(`HTTP ${req.url}`);
      res.writeHead(502);
      res.end("should-not-hit-upstream");
    });
    upstream.on("connect", (req, socket) => {
      upstreamCalls.push(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const directHttp = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`direct-http:${req.url}`);
    });
    await new Promise<void>((resolve) => directHttp.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => directHttp.close(() => resolve())));
    const directHttpPort = (directHttp.address() as { port: number }).port;

    const directTcp = createTcpServer((socket) => {
      socket.end("direct-tcp-ok");
    });
    await new Promise<void>((resolve) => directTcp.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => directTcp.close(() => resolve())));
    const directTcpPort = (directTcp.address() as { port: number }).port;

    const bridge = await createGeminiProxyEnvironment(
      proxyAddress(`http://127.0.0.1:${upstreamPort}`),
      {},
      { routeMode: "google-only" },
    );
    cleanups.push(bridge.close);

    const httpResp = await httpViaProxy(
      bridge.proxyUrl!,
      `http://127.0.0.1:${directHttpPort}/hello`,
    );
    expect(httpResp).toEqual({ statusCode: 200, body: "direct-http:/hello" });

    const localhostResp = await httpViaProxy(
      bridge.proxyUrl!,
      `http://LOCALHOST:${directHttpPort}/case`,
    );
    expect(localhostResp).toEqual({ statusCode: 200, body: "direct-http:/case" });

    const tcpResp = await connectViaProxy(bridge.proxyUrl!, `127.0.0.1:${directTcpPort}`);
    expect(tcpResp).toEqual({ statusCode: 200, payload: "direct-tcp-ok" });

    // Spoofed/non-Google hosts (including uppercase + trailing dot) must never be sent to upstream in google-only mode.
    for (const spoofed of [
      "http://notgoogle.invalid./a",
      "http://GOOGLE.COM.EVIL.INVALID./b",
      "http://my-app.run.app.invalid/c",
    ]) {
      const resp = await httpViaProxy(bridge.proxyUrl!, spoofed);
      expect(resp.statusCode).not.toBe(200);
    }

    expect(upstreamCalls).toEqual([]);
  });

  it("in all mode routes every domain (including non-Google) through upstream for HTTP and CONNECT", async () => {
    const upstreamCalls: string[] = [];
    const upstream = createServer((req, res) => {
      upstreamCalls.push(`HTTP ${req.url}`);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("all-mode-upstream");
    });
    upstream.on("connect", (req, socket) => {
      upstreamCalls.push(`CONNECT ${req.url}`);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.end("all-mode-tunnel");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const directCalls: string[] = [];
    const directServer = createServer((req, res) => {
      directCalls.push(req.url ?? "");
      res.end("direct-should-not-be-reached");
    });
    await new Promise<void>((resolve) => directServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => directServer.close(() => resolve())));
    const directPort = (directServer.address() as { port: number }).port;

    const bridge = await createGeminiProxyEnvironment(
      proxyAddress(`http://127.0.0.1:${upstreamPort}`),
      {},
      { routeMode: "all" },
    );
    cleanups.push(bridge.close);

    const httpResp = await httpViaProxy(bridge.proxyUrl!, `http://127.0.0.1:${directPort}/test`);
    expect(httpResp).toEqual({ statusCode: 200, body: "all-mode-upstream" });

    const connectResp = await connectViaProxy(bridge.proxyUrl!, "example.invalid:443");
    expect(connectResp).toEqual({ statusCode: 200, payload: "all-mode-tunnel" });

    expect(directCalls).toEqual([]);
    expect(upstreamCalls).toEqual([
      `HTTP http://127.0.0.1:${directPort}/test`,
      "CONNECT example.invalid:443",
    ]);
  });
});
