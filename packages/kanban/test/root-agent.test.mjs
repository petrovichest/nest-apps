// After building protocol and Kanban, run as root in an isolated Linux fixture:
// node --test packages/kanban/test/root-agent.test.mjs
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chown, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { KanbanService } from "../dist/service.js";

const serviceUid = 1000;
const serviceGid = 1000;
process.umask(0o077);

if (process.argv[2] === "--service") {
  assert.equal(process.geteuid(), serviceUid);
  const directory = process.argv[3];
  const project = join(directory, "project");
  await mkdir(project);
  const service = new KanbanService({
    provider: "gemini",
    dataDir: directory,
    adapter: {
      launch: async () => ({ threadId: "test-thread" }),
      resume: async () => assert.fail("Unexpected provider resume"),
    },
    onError: (error) => assert.fail(String(error)),
  });
  try {
    await service.initialize();
    const worker = await service.workers.create(
      {
        name: "Fixture",
        role: "Test file bridge",
        instructions: "",
        settings: { gemini: { model: "fixture-model" } },
      },
      await service.workers.projectKey(project),
    );
    const runId = randomUUID();
    await service.startWorker(worker.id, project, runId);
    const stop = once(process, "message");
    process.send(join(directory, "capabilities", `worker-gemini-${runId}.json`));
    await stop;
  } finally {
    await service.close();
    process.disconnect();
  }
} else {
  for (const helperUid of [0, serviceUid]) {
    test(
      `UID ${helperUid} helper → UID ${serviceUid} Kanban → CLI result`,
      { timeout: 8000 },
      async (t) => {
        assert.equal(process.geteuid(), 0, "Run this test as root in an isolated Linux fixture");
        const directory = await mkdtemp(join(tmpdir(), "kanban-root-agent-"));
        await chown(directory, serviceUid, serviceGid);
        const env = { HOME: directory, NEST_WORKERS_DATA_DIR: join(directory, "workers") };
        const service = fork(import.meta.filename, ["--service", directory], {
          cwd: directory,
          execArgv: [],
          uid: serviceUid,
          gid: serviceGid,
          env,
        });
        const exited = once(service, "exit");
        t.after(async () => {
          service.kill();
          await exited;
          await rm(directory, { recursive: true, force: true });
        });
        const [capability] = await Promise.race([
          once(service, "message"),
          exited.then(([code]) => assert.fail(`Kanban exited before startup: ${code}`)),
        ]);

        const hook = join(directory, "check-publication.mjs");
        await writeFile(
          hook,
          `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
assert.equal(process.geteuid(), ${helperUid});
const rename = fs.rename;
fs.rename = async (temporary, path) => {
  assert.equal(temporary, path + '.tmp');
  const {uid, gid, mode} = await fs.stat(temporary);
  assert.equal(mode & 0o777, 0o600);
  assert.equal(uid, ${serviceUid});
  assert.equal(gid, ${serviceGid});
  await rename(temporary, path);
};
syncBuiltinESMExports();
`,
          { mode: 0o600 },
        );
        await chown(hook, serviceUid, serviceGid);
        const { stdout, stderr } = await promisify(execFile)(
          process.execPath,
          ["--import", hook, join(directory, "agent.mjs"), capability, "worker_list"],
          {
            cwd: directory,
            env,
            uid: helperUid,
            gid: helperUid === 0 ? 0 : serviceGid,
            timeout: 4000,
          },
        );
        const output = JSON.parse(stdout);
        assert.deepEqual(
          output.workers.map(({ id }) => id),
          ["architect"],
        );
        assert.deepEqual(output.cards, []);
        assert.equal(stderr, "");
        service.send("stop");
        assert.deepEqual(await exited, [0, null]);
        assert.deepEqual(await readdir(join(directory, "inbox")), []);
        const [name, ...rest] = await readdir(join(directory, "results"));
        assert.match(name, /^[0-9a-f-]{36}\.json$/);
        assert.deepEqual(rest, []);
        const resultPath = join(directory, "results", name);
        const { uid, mode } = await stat(resultPath);
        assert.equal(uid, serviceUid);
        assert.equal(mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(await readFile(resultPath, "utf8")), {
          ok: true,
          result: output,
        });
      },
    );
  }
}
