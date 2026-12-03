import { execFile } from "node:child_process";
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connect } from "node:net";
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
const engine = new Engine(config);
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

async function enableJournalFromManagedUpdate() {
  if (!config.managedInstall || tcp) return;
  const ownRelease = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
  if (ownRelease !== config.releasePath) return;
  // The installed updater holds the lock until it has observed this daemon
  // ready. Waiting in a separate process leaves the readiness path independent.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(ownRelease, "apps/gemini-server/scripts/manage.mjs"), "delivery-writer-proof"],
    { timeout: 250_000, maxBuffer: 4096 },
  );
  if (!stopping && stdout.trim() === "verified") await engine.enableDeliveryJournal();
}
void enableJournalFromManagedUpdate().catch(() => undefined);
