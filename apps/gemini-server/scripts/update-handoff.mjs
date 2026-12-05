import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  constants,
  createReadStream,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { lstat, open, readFile, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const macPattern = /^[0-9a-f]{64}$/;
const proofName = "update-handoff.json";
const keyName = "update-handoff.key";

export async function requireManagementLock(configRoot) {
  const lock = await stat(join(configRoot, "manage.lock"), { bigint: true });
  for (const fd of await readdir("/proc/self/fd")) {
    if (Number(fd) < 3) continue;
    const descriptor = await stat(`/proc/self/fd/${fd}`, { bigint: true }).catch(() => null);
    if (descriptor?.ino !== lock.ino || descriptor.dev !== lock.dev) continue;
    const info = await readFile(`/proc/self/fdinfo/${fd}`, "utf8");
    if (
      new RegExp(`^lock:\\s+\\d+: FLOCK\\s+ADVISORY\\s+WRITE\\s+${process.pid}\\s`, "m").test(info)
    )
      return;
  }
  throw new Error("GeminiNest management lock must be held by this process");
}

export async function syncPath(path) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function replaceFile(directory, name, data) {
  const temporary = join(directory, `.${name}-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, name));
    await syncPath(directory);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function readPrivate(directory, name, maximum) {
  const file = await open(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > maximum)
      throw new Error("Invalid GeminiNest update handoff file");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function key(directory, create = false) {
  try {
    const saved = await readPrivate(directory, keyName, 32);
    if (saved.length !== 32) throw new Error("Invalid GeminiNest update handoff key");
    return saved;
  } catch (error) {
    if (!create || error.code !== "ENOENT") throw error;
    const value = randomBytes(32);
    await replaceFile(directory, keyName, value);
    return value;
  }
}

function sign(secret, record) {
  return createHmac("sha256", secret).update(JSON.stringify(record)).digest();
}

async function readRecord(directory, secret) {
  const { record, mac } = JSON.parse(await readPrivate(directory, proofName, 8192));
  if (
    (record?.format !== 1 && record?.format !== 2) ||
    typeof mac !== "string" ||
    !macPattern.test(mac) ||
    !timingSafeEqual(Buffer.from(mac, "hex"), sign(secret, record))
  )
    throw new Error("Invalid GeminiNest update handoff");
  return record;
}

export async function clearHandoff(directory) {
  try {
    await unlink(join(directory, proofName));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await syncPath(directory);
}

export async function recordPrepared(directory, origin, target) {
  await requireManagementLock(directory);
  const record = { format: 2, phase: "prepared", attempt: randomUUID(), origin, target };
  const secret = await key(directory, true);
  await replaceFile(
    directory,
    proofName,
    JSON.stringify({ record, mac: sign(secret, record).toString("hex") }),
  );
  return record;
}

export async function recordPromoted(directory, prepared, current, previous) {
  await requireManagementLock(directory);
  const secret = await key(directory);
  if (!isDeepStrictEqual(await readRecord(directory, secret), prepared))
    throw new Error("GeminiNest update handoff attempt changed");
  const record = { ...prepared, phase: "promoted", current, previous };
  await replaceFile(
    directory,
    proofName,
    JSON.stringify({ record, mac: sign(secret, record).toString("hex") }),
  );
}

export async function releaseLink(root, name, release) {
  const path = join(root, name);
  const info = await lstat(path, { bigint: true });
  if (!info.isSymbolicLink() || (await realpath(path)) !== release)
    throw new Error(`GeminiNest ${name} release changed`);
  return [info.dev, info.ino, info.ctimeNs].map(String);
}

export async function releaseCommit(path) {
  const { stdout } = await exec("git", ["-C", path, "rev-parse", "--verify", "HEAD"]);
  const commit = stdout.trim();
  if (!sha.test(commit)) throw new Error("Invalid GeminiNest release commit");
  return commit;
}

// Measure the installed build and the files loaded by its gateway, daemon and manager.
// The Git identity alone does not cover generated bundles or installed dependencies.
export async function measureOrigin(path, node) {
  const commit = await releaseCommit(path);
  const { stdout: head } = await exec("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (
    head.trim() !== "HEAD" ||
    (await realpath(path)) !== path ||
    (await readFile(join(path, ".gemininest-built"), "utf8")).trim() !== commit
  )
    throw new Error("GeminiNest origin has no matching build provenance");
  const { stdout } = await exec("git", [
    "-C",
    path,
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  if (stdout.trim()) throw new Error("GeminiNest origin has tracked changes");

  const hash = createHash("sha256");
  function add(...values) {
    hash.update(JSON.stringify(values) + "\n");
  }
  async function visit(name) {
    const file = join(path, name);
    const info = lstatSync(file);
    if (info.isDirectory()) {
      add(name, "directory", info.mode & 0o777);
      for (const entry of readdirSync(file).sort()) await visit(join(name, entry));
    } else if (info.isFile()) {
      add(name, "file", info.mode & 0o777, info.size);
      if (info.size < 1024 * 1024) hash.update(readFileSync(file));
      else for await (const chunk of createReadStream(file)) hash.update(chunk);
    } else if (info.isSymbolicLink()) {
      const resolved = relative(path, realpathSync(file));
      if (resolved === ".." || resolved.startsWith(`..${sep}`) || isAbsolute(resolved))
        throw new Error("GeminiNest artifact has an external dependency symlink");
      add(name, "symlink", readlinkSync(file));
    } else {
      throw new Error("GeminiNest artifact contains a special file");
    }
  }
  async function visitRoot(name) {
    const file = join(path, name);
    if ((await realpath(file)) !== file)
      throw new Error("GeminiNest build root must not be a symlink");
    await visit(name);
  }
  for (const name of [
    ".gemininest-built",
    "package.json",
    "package-lock.json",
    "apps/gemini-server/package.json",
    "apps/gemini-server/dist",
    "apps/gemini-server/scripts",
    "apps/client/dist-gemini",
    "deploy/gemininest/gemininest",
    "packages/kanban/package.json",
    "packages/kanban/dist",
    "packages/protocol/package.json",
    "packages/protocol/dist",
    "node_modules",
  ])
    await visitRoot(name);
  for (const name of ["apps/gemini-server", "packages/kanban", "packages/protocol"]) {
    const modules = join(name, "node_modules");
    if (
      await lstat(join(path, modules)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      })
    )
      await visitRoot(modules);
  }
  add("node", await realpath(node));
  for await (const chunk of createReadStream(node)) hash.update(chunk);
  return { path, commit, digest: hash.digest("hex") };
}

export async function verifyOrigin(expected, node) {
  if (!isDeepStrictEqual(await measureOrigin(expected.path, node), expected))
    throw new Error("GeminiNest rollback artifact changed since preparation");
}

// Format 1 is trusted only from the pinned bridge. Format 2 attests that an
// installed manager measured its own ready release before a manifest update.
export async function readPromotedHandoff({ directory, root, target, bridgeCommit, node }) {
  try {
    await requireManagementLock(directory);
    if (!sha.test(target.commit)) return null;
    const record = await readRecord(directory, await key(directory));
    if (
      record.phase !== "promoted" ||
      !sha.test(record.origin?.commit) ||
      (record.format === 1 && record.origin.commit !== bridgeCommit) ||
      !isDeepStrictEqual(record.target, target) ||
      (await releaseCommit(target.path)) !== target.commit ||
      !isDeepStrictEqual(await releaseLink(root, "current", target.path), record.current) ||
      !isDeepStrictEqual(await releaseLink(root, "previous", record.origin.path), record.previous)
    )
      return null;
    await verifyOrigin(record.origin, node);
    return record;
  } catch {
    return null;
  }
}
