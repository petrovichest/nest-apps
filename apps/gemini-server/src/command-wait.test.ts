import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { ServerFrame } from "@codexnest/protocol";
import { KanbanService } from "@nest-apps/kanban";
import { writeJsonAtomic } from "../../claude-server/src/io";
import { AcpClient } from "./acp";
import { buildApp } from "./app";
import { paths } from "./config";
import { Engine } from "./engine";
import { boardThreadState } from "./kanban";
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
  async function launch(code: number, decision = "accept", foreground = false) {
    await post(`threads/${thread.id}/turns`, {
      input: `launch ${code}${foreground ? " foreground" : ""}`,
    });
    await waitFor(() => expect(engine.snapshot().attention[0]?.kind).toBe("commandApproval"));
    expect(existsSync(join(root, "runs"))).toBe(false);
    const approval = engine.snapshot().attention[0]!;
    await post(`attention/${approval.id}/respond`, { kind: "approval", decision });
    if (decision !== "accept" || foreground) return;
    await waitFor(() => expect(existsSync(join(root, "runs"))).toBe(true));
    await waitFor(() => expect(engine.detail(thread.id).turns[0]?.status).toBe("completed"));
    const internal = engine.thread(thread.id).detail.summary;
    const summary = engine.summary(thread.id);
    expect(internal.currentTurnId).toBeNull();
    expect(engine.activeCount).toBe(0);
    expect(summary.state).toBe("running");
    expect(summary.currentTurnId).toBe(engine.detail(thread.id).turns[0]?.id);
    expect(boardThreadState(summary)).toBe("running");
    expect(children[0]?.exitCode).toBeNull();
    expect((await trace()).some((event) => "exitCode" in event)).toBe(false);
  }
  return {
    root,
    engine,
    thread,
    newEngine,
    children,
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
    const publications: string[] = [];
    f.engine.on("frame", (frame: ServerFrame) => {
      if (
        frame.type === "event" &&
        frame.event.type === "thread.upserted" &&
        frame.event.thread.id === f.thread.id
      )
        publications.push(frame.event.thread.state);
    });
    const notifyThread = vi.spyOn(KanbanService.prototype, "notifyThread");
    const signals = () =>
      notifyThread.mock.calls
        .filter(([threadId]) => threadId === f.thread.id)
        .map(([, state]) => state);
    try {
      const send = (input: string) => f.post(`threads/${f.thread.id}/turns`, { input });
      await f.launch(exitCode);
      expect(publications.at(-1)).toBe("running");
      expect(signals().at(-1)).toBe("running");
      const marker = await readFile(join(f.root, "marker-path"), "utf8");
      if (exitCode) {
        await f.post(`threads/${f.thread.id}/queue`, { input: "another turn" });
        await waitFor(async () =>
          expect((await f.trace()).some((event) => event.text === "another turn")).toBe(true),
        );
      }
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
      expect(publications).not.toContain("completed");
      expect(signals()).not.toContain("completed");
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
      expect(boardThreadState(f.engine.summary(f.thread.id))).toBe("completed");
      expect(signals().at(-1)).toBe("completed");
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
      notifyThread.mockRestore();
      await f.close();
    }
  },
);

it.each(["interrupt", "archive", "restart", "disconnected"])(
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
          expect(boardThreadState(restored.summary(f.thread.id))).toBe("interrupted");
          expect(restored.summary(f.thread.id).currentTurnId).toBeNull();
          expect(turn.status).toBe("completed");
        } finally {
          await restored.close();
        }
      } else {
        if (action === "disconnected") f.children[0]?.kill();
        else
          await f.post(`threads/${f.thread.id}/${action}`, {
            turnId: f.engine.summary(f.thread.id).currentTurnId,
          });
        await waitFor(() =>
          expect(boardThreadState(f.engine.summary(f.thread.id))).toBe("interrupted"),
        );
        expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
        expect(f.engine.summary(f.thread.id).currentTurnId).toBeNull();
        expect(f.engine.detail(f.thread.id).turns[0]?.items).toContainEqual(
          expect.objectContaining({ type: "error" }),
        );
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

it.each([0, 7])("keeps the native foreground result %i in the first turn", async (exitCode) => {
  const f = await setup(false);
  try {
    await f.launch(exitCode, "accept", true);
    await waitFor(() => expect(boardThreadState(f.engine.summary(f.thread.id))).toBe("completed"));
    expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
    expect(f.engine.detail(f.thread.id).turns[0]?.items).toContainEqual(
      expect.objectContaining({
        type: "agentMessage",
        text: "Handled native exit.",
      }),
    );
    await delay(650);
    expect((await f.trace()).filter((event) => event.method === "session/prompt")).toHaveLength(1);
    expect(existsSync(join(f.root, "next-step"))).toBe(false);
  } finally {
    await f.close();
  }
});

it.each(["marker", "delivery", "timeout"])(
  "reports failure after a command wait %s error",
  async (error) => {
    const f = await setup(false);
    try {
      await f.launch(0);
      if (error === "marker") {
        const markerPath = await readFile(join(f.root, "marker-path"), "utf8");
        await writeFile(markerPath, "invalid status\n");
      } else if (error === "delivery") {
        await f.release("fail-continuation");
        await f.release("release");
      } else {
        f.engine.thread(f.thread.id).commandWait!.expiresAt = Date.now() - 1;
      }
      await waitFor(() => expect(boardThreadState(f.engine.summary(f.thread.id))).toBe("failed"));
      expect(f.engine.summary(f.thread.id).currentTurnId).toBeNull();
      expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
      expect(f.engine.detail(f.thread.id).turns.at(-1)?.items).toContainEqual(
        expect.objectContaining({ type: "error" }),
      );
    } finally {
      await f.close();
    }
  },
);
