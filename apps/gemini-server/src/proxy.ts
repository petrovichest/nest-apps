import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { Server } from "proxy-chain";
import {
  parseClaudeProxy as parseProxy,
  type ClaudeProxyInput,
  type ClaudeProxyStatus,
  type ClaudeProxyTestResult,
  type ParsedClaudeProxy,
} from "@codexnest/protocol";

export type GeminiProxyRouteMode = "all" | "google-only";

export type GeminiProxyEnvironment = {
  env: NodeJS.ProcessEnv;
  proxyUrl: string | null;
  close(): Promise<void>;
};

export const GOOGLE_PROXY_DOMAINS = [
  "google.com",
  "googleapis.com",
  "googleusercontent.com",
  "gstatic.com",
  "goog",
  "google",
  "google.dev",
  "ai.studio",
  "gvt1.com",
  "gvt2.com",
  "withgoogle.com",
  "1e100.net",
  "google-analytics.com",
  "googletagmanager.com",
  "googlesyndication.com",
  "ggpht.com",
  "appspot.com",
] as const;

const ANTIGRAVITY_UPDATER_RUN_APP_PATTERN =
  /^antigravity-cli-auto-updater-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/;

export function normalizeProxyTargetHost(rawHost: string): string {
  let value = rawHost.trim().toLowerCase();
  if (!value) return "";
  if (value.startsWith("[")) {
    const closeBracket = value.indexOf("]");
    if (closeBracket > 1) {
      value = value.slice(1, closeBracket);
    }
  } else {
    const firstColon = value.indexOf(":");
    if (firstColon !== -1 && firstColon === value.lastIndexOf(":")) {
      value = value.slice(0, firstColon);
    }
  }
  if (value.endsWith(".")) {
    value = value.slice(0, -1);
  }
  return value;
}

export function isGoogleProxyHost(rawHost: string): boolean {
  const host = normalizeProxyTargetHost(rawHost);
  if (!host) return false;
  if (ANTIGRAVITY_UPDATER_RUN_APP_PATTERN.test(host)) return true;
  return GOOGLE_PROXY_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function proxyAddress(value: string): ParsedClaudeProxy {
  try {
    return parseProxy(value, value.startsWith("socks") ? "socks5" : "http");
  } catch {
    throw new Error("Некорректный адрес прокси. Используйте http://, https:// или socks5://.");
  }
}

export function proxyFromInput(input: ClaudeProxyInput): ParsedClaudeProxy | null {
  if (
    !input ||
    typeof input.enabled !== "boolean" ||
    !["http", "https", "socks5"].includes(input.protocol)
  )
    throw new Error("Некорректные настройки прокси.");
  if (!input.enabled) return null;
  try {
    return parseProxy(input.value, input.protocol);
  } catch {
    throw new Error("Некорректный адрес прокси. Используйте http://, https:// или socks5://.");
  }
}

export function proxyStatus(proxy: ParsedClaudeProxy | null): ClaudeProxyStatus {
  return {
    enabled: proxy !== null,
    protocol: proxy?.protocol ?? "http",
    host: proxy?.host ?? null,
    port: proxy?.port ?? null,
    username: proxy?.username ?? null,
    hasPassword: Boolean(proxy?.password),
    url: proxy?.url ?? null,
  };
}

function cleanBaseEnvironment(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (
      /^(https?|all|no)_proxy$/i.test(key) ||
      /^(CODEXNEST_|CLAUDENEST_|GEMININEST_)/.test(key) ||
      /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_VERTEXAI|AGY_LLM_GATEWAY_PROXY_URL|ANTIGRAVITY_SIDECAR_UI_TOKEN)$/.test(
        key,
      )
    )
      delete env[key];
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

/**
 * Creates a sanitized child process environment.
 * When proxy is non-null:
 * - In "all" mode (default), all traffic goes through a loopback proxy-chain bridge with no direct fallback.
 * - In "google-only" mode, Google/Antigravity hosts strictly use the upstream proxy (no direct fallback),
 *   while all other hosts connect directly from the host. ALL_PROXY/all_proxy are omitted so non-HTTP CLI
 *   tools spawned by the session are not routed through the HTTP bridge.
 * When proxy is null (explicit user choice), direct traffic is permitted with clean proxy env vars.
 */
export async function createGeminiProxyEnvironment(
  proxy: ParsedClaudeProxy | null,
  inherited = process.env,
  options: { routeMode?: GeminiProxyRouteMode } = {},
): Promise<GeminiProxyEnvironment> {
  const env = cleanBaseEnvironment(inherited);
  if (proxy === null) {
    return {
      env,
      proxyUrl: null,
      close: async () => undefined,
    };
  }
  const routeMode: GeminiProxyRouteMode = options.routeMode ?? "all";
  const validated = parseProxy(proxy.url, proxy.protocol);
  const upstream = new URL(validated.url);
  if (validated.protocol === "socks5") upstream.protocol = "socks5h:";
  const upstreamProxyUrl = upstream.toString();
  const server = new Server({
    host: "127.0.0.1",
    port: 0,
    verbose: false,
    prepareRequestFunction: ({ hostname }) => {
      if (routeMode === "all") return { upstreamProxyUrl };
      return isGoogleProxyHost(hostname) ? { upstreamProxyUrl } : {};
    },
  });
  server.on("error", () => undefined);
  server.on("requestFailed", () => undefined);
  await server.listen();
  const url = `http://127.0.0.1:${server.port}`;
  Object.assign(env, {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    ...(routeMode === "all" ? { ALL_PROXY: url, all_proxy: url } : {}),
  });
  let closing: Promise<void> | undefined;
  return { env, proxyUrl: url, close: () => (closing ??= server.close(true)) };
}

/** No direct fallback. The bridge belongs to the daemon, not its HTTP gateway. */
export async function proxyEnvironment(value: string, inherited = process.env) {
  if (!value) throw new Error("Сначала настройте прокси в настройках Gemini.");
  return createGeminiProxyEnvironment(proxyAddress(value), inherited);
}

function openTlsThroughLoopbackProxy(
  targetHost: string,
  targetPort: number,
  proxyUrl: string | null,
  timeoutMs = 12_000,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    let settled = false;
    let destroyPending = () => {};
    const finish = (error?: Error, socket?: TLSSocket) => {
      if (settled) {
        socket?.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        destroyPending();
        socket?.destroy();
        reject(error);
      } else {
        resolve(socket!);
      }
    };
    const timer = setTimeout(() => finish(new Error("Connection timed out")), timeoutMs);
    const connectTls = (tunnel?: Socket) => {
      const tls = tlsConnect({
        host: tunnel ? undefined : targetHost,
        port: tunnel ? undefined : targetPort,
        socket: tunnel,
        servername: targetHost,
        rejectUnauthorized: true,
      });
      destroyPending = () => tls.destroy();
      tls.once("secureConnect", () => finish(undefined, tls));
      tls.once("error", (error) =>
        finish(error instanceof Error ? error : new Error("TLS failed")),
      );
    };
    if (!proxyUrl) {
      connectTls();
      return;
    }
    const proxy = new URL(proxyUrl);
    const req = httpRequest({
      hostname: proxy.hostname,
      port: proxy.port,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: { host: `${targetHost}:${targetPort}` },
    });
    destroyPending = () => req.destroy();
    req.on("error", () => finish(new Error("Proxy connection failed")));
    req.on("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        finish(new Error("Proxy refused connection"));
        return;
      }
      connectTls(socket);
    });
    req.end();
  });
}

export async function testGeminiProxyConnection(
  input: ClaudeProxyInput,
  options: { probe?: (proxyUrl: string | null) => Promise<void> } = {},
): Promise<ClaudeProxyTestResult> {
  const proxy = proxyFromInput(input);
  const started = performance.now();
  let connection: GeminiProxyEnvironment | undefined;
  try {
    connection = await createGeminiProxyEnvironment(proxy);
    if (options.probe) {
      await options.probe(connection.proxyUrl);
    } else {
      const tls = await openTlsThroughLoopbackProxy(
        "oauth2.googleapis.com",
        443,
        connection.proxyUrl,
      );
      tls.destroy();
    }
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      error: null,
      proxy: proxyStatus(proxy),
    };
  } catch {
    return {
      ok: false,
      latencyMs: null,
      error:
        "Не удалось подключиться к Google через выбранное подключение. Проверьте адрес и учётные данные прокси.",
      proxy: proxyStatus(proxy),
    };
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

export async function readGoogleUserInfo(
  accessToken: string,
  proxyUrl: string | null,
  timeoutMs = 10_000,
): Promise<{ email: string | null; subject: string | null }> {
  if (!accessToken.trim() || /[\r\n\0]/.test(accessToken)) {
    return { email: null, subject: null };
  }
  const tls = await openTlsThroughLoopbackProxy(
    "openidconnect.googleapis.com",
    443,
    proxyUrl,
    timeoutMs,
  );
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      let data = "";
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(data);
      };
      const timer = setTimeout(() => {
        tls.destroy();
        done(new Error("Timed out reading Google profile"));
      }, timeoutMs);
      tls.setEncoding("utf8");
      tls.on("data", (chunk: string) => {
        if (data.length < 64_000) data += chunk;
      });
      tls.once("end", () => done());
      tls.once("error", (error) => done(error instanceof Error ? error : new Error("TLS error")));
      tls.write(
        "GET /v1/userinfo HTTP/1.1\r\n" +
          "Host: openidconnect.googleapis.com\r\n" +
          `Authorization: Bearer ${accessToken}\r\n` +
          "Accept: application/json\r\n" +
          "Connection: close\r\n\r\n",
      );
    });
    const separator = raw.indexOf("\r\n\r\n");
    if (separator < 0) return { email: null, subject: null };
    const header = raw.slice(0, separator);
    if (!/^HTTP\/1\.[01]\s+200\b/.test(header)) return { email: null, subject: null };
    let body = raw.slice(separator + 4).trim();
    if (/transfer-encoding:\s*chunked/i.test(header)) {
      // Decode simple HTTP/1.1 chunked response body.
      let decoded = "";
      let offset = 0;
      while (offset < body.length) {
        const lineEnd = body.indexOf("\r\n", offset);
        if (lineEnd < 0) break;
        const size = Number.parseInt(body.slice(offset, lineEnd).split(";")[0]!.trim(), 16);
        if (!Number.isFinite(size) || size <= 0) break;
        const start = lineEnd + 2;
        decoded += body.slice(start, start + size);
        offset = start + size + 2;
      }
      body = decoded.trim();
    }
    const parsed = JSON.parse(body) as { email?: unknown; sub?: unknown };
    return {
      email: typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : null,
      subject: typeof parsed.sub === "string" && parsed.sub.trim() ? parsed.sub.trim() : null,
    };
  } catch {
    return { email: null, subject: null };
  } finally {
    tls.destroy();
  }
}
