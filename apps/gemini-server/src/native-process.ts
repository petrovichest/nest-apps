import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ParsedClaudeProxy } from "@codexnest/protocol";
import type { Config } from "./config";
import { createGeminiProxyEnvironment, proxyAddress, type GeminiProxyRouteMode } from "./proxy";

export type NativeConfig = Pick<Config, "agyBin" | "nativeDir"> & {
  credentialLock?: string;
  credentialRegistry?: { path: string; accountId: string; savedPath: string | null };
  isolation?: {
    credential?: string;
    socket?: string;
    disableDbus?: boolean;
    /** Fallback copy+sync isolation when bubblewrap mount namespaces are unavailable. */
    direct?: boolean;
  };
};

export function nativeCredentialPath(nativeDir: string) {
  return join(nativeDir, "gemininest", "antigravity-oauth-token");
}

let cachedBwrapSupport: { net: boolean; mount: boolean } | undefined;

export function bwrapSupport(): { net: boolean; mount: boolean } {
  if (cachedBwrapSupport) return cachedBwrapSupport;
  const net =
    spawnSync("/usr/bin/bwrap", [
      "--unshare-net",
      "--bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--",
      "/bin/true",
    ]).status === 0;
  const mount = net
    ? true
    : spawnSync("/usr/bin/bwrap", ["--bind", "/", "/", "--proc", "/proc", "--", "/bin/true"])
        .status === 0;
  cachedBwrapSupport = { net, mount };
  return cachedBwrapSupport;
}

function buildIsolatedChildCommand(
  config: NativeConfig & { isolation: NonNullable<NativeConfig["isolation"]> },
  args: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const { isolation } = config;
  if (isolation.socket) {
    const port = new URL(env.HTTPS_PROXY!).port;
    const relay = fileURLToPath(new URL("../scripts/native-proxy.mjs", import.meta.url));
    return [process.execPath, relay, isolation.socket, port, config.agyBin, ...args];
  }
  return [config.agyBin, ...args];
}

export function buildBwrapArgs(
  config: NativeConfig & { isolation: NonNullable<NativeConfig["isolation"]> },
  args: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const { isolation } = config;
  const bwrapArgs: string[] = [];
  if (isolation.socket) bwrapArgs.push("--unshare-net");
  bwrapArgs.push(
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--proc",
    "/proc",
    // The inherited /dev is nodev. Shell commands need a private devpts mount.
    "--dev",
    "/dev",
  );
  if (isolation.credential || isolation.disableDbus) {
    bwrapArgs.push("--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:path=/dev/null");
  }
  // Credential isolation uses a private directory mount + in-place sync in
  // native-oauth-supervisor.py rather than a single-file bind mount over
  // antigravity-oauth-token (which fails with EBUSY on atomic rename in 1.5.29+).
  bwrapArgs.push("--", ...buildIsolatedChildCommand(config, args, env));
  return bwrapArgs;
}

export function spawnNative(config: NativeConfig, args: string[], env: NodeJS.ProcessEnv) {
  const options = { env, stdio: "pipe" as const };
  const isolation = config.isolation;
  if (!isolation) return spawn(config.agyBin, args, options);

  const credential = config.credentialLock ?? isolation.credential;
  const child = credential
    ? (() => {
        const supervisor = fileURLToPath(
          new URL("../scripts/native-oauth-supervisor.py", import.meta.url),
        );
        const childCommand = buildIsolatedChildCommand({ ...config, isolation }, args, env);
        const supervisorArgs = [
          "-I",
          supervisor,
          "--mode",
          isolation.direct ? "direct" : "bwrap",
          "--credential",
          credential,
          "--native-dir",
          config.nativeDir,
        ];
        if (config.credentialLock) supervisorArgs.push("--hold-lock");
        if (isolation.socket && !isolation.direct) supervisorArgs.push("--unshare-net");
        if (isolation.credential || isolation.disableDbus) supervisorArgs.push("--disable-dbus");
        if (config.credentialRegistry) {
          supervisorArgs.push(
            "--registry-path",
            config.credentialRegistry.path,
            "--account-id",
            config.credentialRegistry.accountId,
            "--saved-path-json",
            JSON.stringify(config.credentialRegistry.savedPath ?? null),
          );
        }
        supervisorArgs.push("--", ...childCommand);
        return spawn("/usr/bin/python3", supervisorArgs, { ...options, detached: true });
      })()
    : spawn("/usr/bin/bwrap", buildBwrapArgs({ ...config, isolation }, args, env), {
        ...options,
        detached: true,
      });
  // systemctl --user needs the host PID of the manager. Clean up the
  // dedicated process group when the supervisor or bubblewrap exits.
  child.once("exit", () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  });
  return child;
}

export async function nativeConnection(
  proxy: string | ParsedClaudeProxy | null,
  config: NativeConfig,
  credential?: string,
  options: {
    isolateNetwork?: boolean;
    disableDbus?: boolean;
    requireBwrap?: boolean;
    routeMode?: GeminiProxyRouteMode;
  } = {},
): Promise<{
  env: NodeJS.ProcessEnv;
  proxyUrl: string | null;
  native: NativeConfig;
  close: () => Promise<void>;
}> {
  const parsedProxy = typeof proxy === "string" ? (proxy ? proxyAddress(proxy) : null) : proxy;
  const bridge = await createGeminiProxyEnvironment(parsedProxy, process.env, {
    routeMode: options.routeMode,
  });
  const support = bwrapSupport();
  const wantNetIsolation = Boolean(parsedProxy && (options.isolateNetwork ?? Boolean(credential)));
  const useNetBwrap = wantNetIsolation && (support.net || options.requireBwrap);
  const useMountBwrap = Boolean(
    (credential || options.disableDbus) && (support.mount || options.requireBwrap),
  );

  if (!useNetBwrap && !useMountBwrap) {
    const env =
      credential || options.disableDbus
        ? { ...bridge.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null" }
        : bridge.env;
    if (credential) {
      return {
        ...bridge,
        env,
        native: {
          ...config,
          isolation: {
            credential,
            disableDbus: true,
            direct: true,
          },
        },
      };
    }
    return { ...bridge, env, native: config };
  }

  if (credential) {
    await mkdir(dirname(nativeCredentialPath(config.nativeDir)), {
      recursive: true,
      mode: 0o700,
    }).catch(() => undefined);
  }

  if (!useNetBwrap) {
    return {
      ...bridge,
      native: {
        ...config,
        isolation: {
          ...(credential ? { credential } : {}),
          ...(options.disableDbus ? { disableDbus: true } : {}),
        },
      },
    };
  }

  let directory: string | undefined;
  const sockets = new Set<Socket>();
  const port = Number(new URL(bridge.env.HTTPS_PROXY!).port);
  const listener = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");
    sockets.add(client);
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      for (const socket of sockets) socket.destroy();
      if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
      try {
        await bridge.close();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    })());
  try {
    directory = await mkdtemp(join(tmpdir(), "gemini-proxy-"));
    const socket = join(directory, "proxy.sock");
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(socket, resolve);
    });
    return {
      env: bridge.env,
      proxyUrl: bridge.proxyUrl,
      native: {
        ...config,
        isolation: {
          ...(credential ? { credential } : {}),
          socket,
          ...(options.disableDbus ? { disableDbus: true } : {}),
        },
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withNativeCredentialLock<T>(path: string, operation: () => Promise<T>) {
  const child = spawn(
    "/usr/bin/flock",
    ["--timeout", "10", "--close", path, "/bin/sh", "-c", "printf x; exec /bin/cat >/dev/null"],
    { stdio: "pipe" },
  );
  child.stdin.on("error", () => undefined);
  child.stderr.resume();
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve());
        child.once("error", reject);
      }),
      exited.then(() => {
        throw new Error("Gemini OAuth credential is busy");
      }),
    ]);
    return await operation();
  } finally {
    child.stdin.end();
    await exited;
  }
}
