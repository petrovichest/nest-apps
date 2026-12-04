import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { writeJsonAtomic } from "../../claude-server/src/io";
import { AcpClient } from "./acp";
import { buildApp } from "./app";
import { paths } from "./config";
import { Engine } from "./engine";
import { ROOT_ACP_WORKSPACE } from "./root-working-acp";

const fixture = fileURLToPath(new URL("../scripts/fixture-command-wait.mjs", import.meta.url));
const waitFor = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 4_000 });

async function setup(rootWorking: boolean) {
  const root = await mkdtemp(join(tmpdir(), "gemini-command-wait-"));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      GEMININEST_ROOT_WORKING_ACP: rootWorking ? "1" : "0",
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });
  const children: ChildProcess[] = [];
  const newEngine = () =>
    new Engine(
      config,
      (connection) =>
        new AcpClient(connection.native, {}, () => {
          const child = spawn(process.execPath, [fixture, root], {
            env: { HOME: root, PATH: "/usr/bin:/bin" },
            stdio: "pipe",
          });
          children.push(child);
          return child;
        }),
    );
  const engine = newEngine();
  await engine.initialize();
  await mkdir(config.stateDir, { recursive: true });
  await engine.enableDeliveryJournal();
  const app = await buildApp(engine);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const project = await engine.addProject(root);
  const { thread } = await engine.createThread(project.id, "fixture");
  const post = async (path: string, payload?: object) => {
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/${path}`,
      headers: { authorization: `Bearer ${config.token}` },
      payload,
    });
    expect(response.statusCode, response.body).toBe(200);
  };
  const release = (name: string) => writeFile(join(root, name), "");
  const trace = async () => {
    const content = await readFile(join(root, "trace"), "utf8");
    return content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };
  async function launch(code: number, decision = "accept") {
    await post(`threads/${thread.id}/turns`, { input: `launch ${code}` });
    await waitFor(() => expect(engine.snapshot().attention[0]?.kind).toBe("commandApproval"));
    expect(existsSync(join(root, "runs"))).toBe(false);
    const approval = engine.snapshot().attention[0]!;
    await post(`attention/${approval.id}/respond`, { kind: "approval", decision });
    if (decision !== "accept") return;
    await waitFor(() => expect(existsSync(join(root, "runs"))).toBe(true));
    await waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(children[0]?.exitCode).toBeNull();
    expect((await trace()).some((event) => "exitCode" in event)).toBe(false);
  }
  return {
    root,
    engine,
    thread,
    newEngine,
    post,
    release,
    launch,
    trace,
    async close() {
      await release("release");
      await app.close();
      await engine.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it.each([
  { rootWorking: false, exitCode: 0 },
  { rootWorking: true, exitCode: 7 },
])(
  "continues an approved background command in the same ACP session ($rootWorking, $exitCode)",
  async ({ rootWorking, exitCode }) => {
    const f = await setup(rootWorking);
    try {
      const send = (input: string) => f.post(`threads/${f.thread.id}/turns`, { input });
      await f.launch(exitCode);
      const marker = await readFile(join(f.root, "marker-path"), "utf8");
      if (exitCode) await send("another turn");
      await f.release("release");
      await waitFor(async () => expect(await f.trace()).toContainEqual({ exitCode }));
      if (exitCode) {
        await delay(650);
        expect(existsSync(join(f.root, "next-step"))).toBe(false);
        await f.release("release-turn");
      }
      await waitFor(() => expect(existsSync(join(f.root, "next-step"))).toBe(true));
      expect(await readFile(join(f.root, "next-step"), "utf8")).toContain(
        `exited with status ${exitCode}`,
      );
      await f.release("release-turn");
      await send("queued during continuation");
      await waitFor(() =>
        expect(f.engine.thread(f.thread.id).detail.queuedMessages).toHaveLength(1),
      );
      await f.release("release-continuation");
      await waitFor(async () =>
        expect((await f.trace()).filter((event) => event.method === "session/prompt")).toHaveLength(
          exitCode ? 4 : 3,
        ),
      );
      await waitFor(() => expect(f.engine.summary(f.thread.id).state).toBe("completed"));
      await expect(writeFile(marker, `${exitCode}\n`)).rejects.toMatchObject({ code: "ENOENT" });
      const events = await f.trace();
      expect(events[0].cwd).toBe(rootWorking ? ROOT_ACP_WORKSPACE : f.root);
      expect(
        events.filter((event) => event.method === "session/prompt").map((event) => event.sessionId),
      ).toEqual(Array(exitCode ? 4 : 3).fill(events[0].sessionId));
      expect(events.filter((event) => event.text?.startsWith("[GeminiNest]"))).toHaveLength(1);
      expect(
        Object.keys(f.engine.thread(f.thread.id).receipts).filter((id) =>
          id.startsWith("gemini-command-exit:"),
        ),
      ).toHaveLength(1);
      expect(events.some((event) => event.overlap || event.error)).toBe(false);
      expect(await readFile(join(f.root, "runs"), "utf8")).toBe("started\n");
    } finally {
      await f.close();
    }
  },
);

it.each(["interrupt", "archive", "restart"])(
  "discards a pending continuation on %s",
  async (action) => {
    const f = await setup(false);
    try {
      await f.launch(0);
      if (action === "restart") {
        await f.engine.close();
        const restored = f.newEngine();
        try {
          await restored.initialize();
          const turn = restored.thread(f.thread.id).detail.turns[0]!;
          expect(turn.items).toContainEqual(
            expect.objectContaining({
              type: "error",
              message: expect.stringContaining("перезапустился"),
            }),
          );
          expect(restored.thread(f.thread.id).commandWait).toBeUndefined();
        } finally {
          await restored.close();
        }
      } else {
        await f.post(`threads/${f.thread.id}/${action}`);
        expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
      }
      await f.release("release");
      await delay(650);
      expect(existsSync(join(f.root, "next-step"))).toBe(false);
      expect((await f.trace()).filter((event) => event.method === "session/prompt")).toHaveLength(
        1,
      );
    } finally {
      await f.close();
    }
  },
);

it("removes the wait when the native shell approval is declined", async () => {
  const f = await setup(false);
  try {
    await f.launch(0, "decline");
    await waitFor(() => expect(f.engine.summary(f.thread.id).state).toBe("completed"));
    expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
    expect(existsSync(join(f.root, "runs"))).toBe(false);
  } finally {
    await f.close();
  }
});
