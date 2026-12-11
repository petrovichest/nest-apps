import { spawn } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { AccountNativeConnection } from "./accounts";

export const ROOT_ACP_WORKSPACE = "/var/lib/gemininest-root/workspace";
export const ROOT_WORKING_ACP_LAUNCHER = "/usr/local/libexec/gemininest-working-acp";
const MAX_LAUNCHER_BYTES = 256 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

let cachedResumeSupport:
  | {
      path: string;
      dev: number;
      ino: number;
      size: number;
      mtimeMs: number;
      supported: boolean;
    }
  | undefined;

/**
 * Safely inspect the installed host launcher before sending `session/resume`.
 * Older launchers reject unknown ACP methods by killing the child process instead
 * of returning JSON-RPC -32601, so fail closed unless the launcher explicitly
 * allows and sanitizes `session/resume`.
 */
export function rootWorkingAcpSupportsSessionResume(
  launcherPath = ROOT_WORKING_ACP_LAUNCHER,
): boolean {
  try {
    const info = statSync(launcherPath);
    if (!info.isFile() || info.size > MAX_LAUNCHER_BYTES) return false;
    if (
      cachedResumeSupport &&
      cachedResumeSupport.path === launcherPath &&
      cachedResumeSupport.dev === info.dev &&
      cachedResumeSupport.ino === info.ino &&
      cachedResumeSupport.size === info.size &&
      cachedResumeSupport.mtimeMs === info.mtimeMs
    ) {
      return cachedResumeSupport.supported;
    }
    const source = readFileSync(launcherPath, "utf8");
    const methodsMatch = /METHODS\s*=\s*\{([^}]*)\}/s.exec(source);
    const acpFrameIndex = source.indexOf("def acp_frame");
    const supported = Boolean(
      methodsMatch &&
      /["']session\/resume["']/.test(methodsMatch[1]!) &&
      acpFrameIndex >= 0 &&
      /["']session\/resume["']/.test(source.slice(acpFrameIndex)),
    );
    cachedResumeSupport = {
      path: launcherPath,
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      supported,
    };
    return supported;
  } catch {
    return false;
  }
}

export function rootAcpCredential(
  config: { configDir: string; nativeDir: string },
  accountId: string,
  path: string | null,
) {
  if (!uuid.test(accountId)) return undefined;
  if (path === null) {
    return {
      path: join(config.nativeDir, "gemininest", "antigravity-oauth-token"),
      generation: "legacy-native",
    };
  }
  if (path === join(config.configDir, "imported-antigravity-oauth-token")) {
    return { path, generation: "legacy-import" };
  }
  const generation = basename(path);
  if (uuid.test(generation) && path === join(config.configDir, "accounts", accountId, generation)) {
    return { path, generation };
  }
}

export function rootWorkingAcpArgs(connection: AccountNativeConnection) {
  const credential = connection.workingCredential;
  if (!credential) throw new Error("Unsupported Gemini OAuth credential path for working ACP");
  const identity = lstatSync(credential.path, { bigint: true });
  if (!identity.isFile() || identity.nlink !== 1n) {
    throw new Error("Gemini OAuth credential is not a single regular file");
  }
  const proxyPort = connection.proxyUrl?.match(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/)?.[1];
  if (connection.proxyUrl !== null && (!proxyPort || Number(proxyPort) > 65535))
    throw new Error("Invalid Gemini account proxy bridge");
  return [
    "-n",
    "--",
    ROOT_WORKING_ACP_LAUNCHER,
    connection.accountId,
    credential.generation,
    String(identity.dev),
    String(identity.ino),
    proxyPort ?? "0",
  ];
}

export function spawnRootWorkingAcp(connection: AccountNativeConnection) {
  return spawn("/usr/bin/sudo", rootWorkingAcpArgs(connection), {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    stdio: "pipe",
  });
}
