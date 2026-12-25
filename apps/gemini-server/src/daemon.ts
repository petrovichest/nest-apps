import { chmod, lstat, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { isSystemdUserAvailable } from "./account-runtime";
import { loadConfig } from "./config";
import { Engine } from "./engine";
import { buildApp } from "./app";

const config = await loadConfig();
const tcp = process.argv.includes("--tcp");
if (
  !tcp &&
  (await lstat(config.socket).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  ))
) {
  const live = await new Promise<boolean>((resolve) => {
    const socket = connect(config.socket);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  if (live) throw new Error("A GeminiNest daemon already owns this socket");
  await unlink(config.socket);
}
const useAccountRuntime =
  process.env.GEMININEST_ACCOUNT_RUNTIME !== "0" && (await isSystemdUserAvailable());
const engine = new Engine(config, undefined, {
  ...(useAccountRuntime ? { accountRuntime: { enabled: true } } : {}),
});
engine.on("deliveryStorageFailed", (error: Error) => {
  process.stderr.write(`${error.message}; stopping daemon for journal replay.\n`);
  process.exit(1);
});
await engine.initialize();
const app = await buildApp(engine);
if (tcp) await app.listen({ host: config.host, port: config.port });
else {
  await app.listen({ path: config.socket });
  await chmod(config.socket, 0o600);
}
engine.on("storageError", () => process.stderr.write("GeminiNest could not persist its state.\n"));
engine.on("sendTiming", (event) => process.stderr.write(`${JSON.stringify(event)}\n`));
engine.on("titleDiagnostic", (event) => process.stderr.write(`${JSON.stringify(event)}\n`));
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await app.close();
  await engine.close();
  process.exit(0);
};
process.on("SIGTERM", () => {
  void stop();
});
process.on("SIGINT", () => {
  void stop();
});
