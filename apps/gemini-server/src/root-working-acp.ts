import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import type { AccountNativeConnection } from "./accounts";

export const ROOT_ACP_WORKSPACE = "/var/lib/gemininest-root/workspace";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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
    "/usr/local/libexec/gemininest-working-acp",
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
