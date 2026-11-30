import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, rename, rm, symlink, unlink } from "node:fs/promises";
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

const SHARED_NATIVE_ENTRIES = [
  "annotations",
  "bin",
  "brain",
  "builtin",
  "cache",
  "conversations",
  "conversation_summaries.db",
  "implicit",
  "installation_id",
  "jetbox_summaries_proto.pb",
  "jetski_state.pbtxt",
] as const;

/**
 * Fallback credential isolation when bubblewrap user namespaces are unavailable in the host
 * environment: shares conversation history/artifacts via symlinks while isolating the OAuth token.
 */
async function prepareSymlinkedNativeDir(
  sharedNativeDir: string,
  credential: string,
): Promise<string> {
  const hash = createHash("sha256").update(credential).digest("hex").slice(0, 16);
  const isolatedRoot = join(dirname(sharedNativeDir), "account-native", hash);
  const sharedAppDir = join(sharedNativeDir, "gemininest");
  const isolatedAppDir = join(isolatedRoot, "gemininest");
  await mkdir(sharedAppDir, { recursive: true, mode: 0o700 });
  await mkdir(isolatedAppDir, { recursive: true, mode: 0o700 });

  // Share top-level config directory if present (e.g. skills/settings).
  const sharedConfigDir = join(sharedNativeDir, "config");
  const isolatedConfigDir = join(isolatedRoot, "config");
  await mkdir(sharedConfigDir, { recursive: true, mode: 0o700 });
  const hasConfigLink = await lstat(isolatedConfigDir).then(
    () => true,
    () => false,
  );
  if (!hasConfigLink) {
    await symlink(sharedConfigDir, isolatedConfigDir).catch(() => undefined);
  }

  for (const name of SHARED_NATIVE_ENTRIES) {
    const target = join(sharedAppDir, name);
    if (["brain", "conversations", "annotations", "implicit"].includes(name)) {
      await mkdir(target, { recursive: true, mode: 0o700 });
    }
    const exists = await access(target).then(
      () => true,
      () => false,
    );
    if (!exists) continue;
    const linkPath = join(isolatedAppDir, name);
    const linkExists = await lstat(linkPath).then(
      () => true,
      () => false,
    );
    if (!linkExists) {
      await symlink(target, linkPath).catch(() => undefined);
    }
  }

  const tokenLink = join(isolatedAppDir, "antigravity-oauth-token");
  const tempLink = `${tokenLink}.${randomUUID()}.tmp`;
  await symlink(credential, tempLink);
  try {
    await rename(tempLink, tokenLink);
  } catch (error) {
    await unlink(tempLink).catch(() => undefined);
    throw error;
  }
  return isolatedRoot;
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
  if (isolation.credential) {
    // Mount the account's credential over the native cache inside the namespace.
    // The CLI updates the mounted file when it refreshes OAuth.
    bwrapArgs.push("--bind", isolation.credential, nativeCredentialPath(config.nativeDir));
  }
  bwrapArgs.push("--");
  if (isolation.socket) {
    const port = new URL(env.HTTPS_PROXY!).port;
    const relay = fileURLToPath(new URL("../scripts/native-proxy.mjs", import.meta.url));
    bwrapArgs.push(process.execPath, relay, isolation.socket, port, config.agyBin, ...args);
  } else {
    bwrapArgs.push(config.agyBin, ...args);
  }
  return bwrapArgs;
}

export function spawnNative(config: NativeConfig, args: string[], env: NodeJS.ProcessEnv) {
  const options = { env, stdio: "pipe" as const };
  const isolation = config.isolation;
  if (!isolation) return spawn(config.agyBin, args, options);

  const bwrapArgs = buildBwrapArgs(
    {
      ...config,
      isolation: config.credentialLock
        ? { ...isolation, credential: "/proc/self/fd/3" }
        : isolation,
    },
    args,
    env,
  );

  // Give bubblewrap the lock descriptor so it holds the lease through native shutdown.
  const child = config.credentialLock
    ? spawn(
        "/bin/sh",
        [
          "-c",
          'exec 3<"$1"; /usr/bin/flock --timeout 10 3 || exit; test "$1" -ef /proc/self/fd/3 || exit; ' +
            'if [ -n "$2" ]; then /usr/bin/python3 -I -c "$5" "$2" "$3" "$4" || exit; fi; ' +
            'shift 5; exec /usr/bin/bwrap --sync-fd 3 "$@"',
          "gemininest-native",
          config.credentialLock,
          config.credentialRegistry?.path ?? "",
          config.credentialRegistry?.accountId ?? "",
          JSON.stringify(config.credentialRegistry?.savedPath ?? null),
          "import json,sys; registry=json.load(open(sys.argv[1])); path=json.loads(sys.argv[3]); " +
            "sys.exit(not any(a.get('id')==sys.argv[2] and a.get('authenticated') is True " +
            "and a.get('credentialPath')==path for a in registry['accounts']))",
          ...bwrapArgs,
        ],
        { ...options, detached: true },
      )
    : spawn("/usr/bin/bwrap", bwrapArgs, { ...options, detached: true });
  // systemctl --user needs the host PID of the manager. Clean up the
  // dedicated process group when bubblewrap exits.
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
      const nativeDir = await prepareSymlinkedNativeDir(config.nativeDir, credential);
      return { ...bridge, env, native: { agyBin: config.agyBin, nativeDir } };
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
