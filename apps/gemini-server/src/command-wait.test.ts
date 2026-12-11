import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { ServerFrame } from "@codexnest/protocol";
import { KanbanService } from "@nest-apps/kanban";
import { writeJsonAtomic } from "../../claude-server/src/io";
import { AcpClient } from "./acp";
import { buildApp } from "./app";
import { paths } from "./config";
import { Engine, type EngineOptions } from "./engine";
import { boardThreadState } from "./kanban";
import { ROOT_ACP_WORKSPACE } from "./root-working-acp";

const fixture = fileURLToPath(new URL("../scripts/fixture-command-wait.mjs", import.meta.url));
const waitFor = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 4_000 });

async function setup(rootWorking: boolean, options: EngineOptions = {}) {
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
      options,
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
    return response.json();
  };
  const get = async (path: string) => {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/${path}`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const frames: ServerFrame[] = [];
  const socket = await app.injectWS("/api/v1/ui/events");
  socket.on("message", (message) => frames.push(JSON.parse(message.toString())));
  socket.send(JSON.stringify({ type: "authenticate", token: config.token }));
  await waitFor(() => expect(frames[0]?.type).toBe("snapshot"));

  const release = (name: string) => writeFile(join(root, name), "");
  const trace = async () => {
    const content = await readFile(join(root, "trace"), "utf8");
    return content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };
  async function useFullAccess() {
    const response = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/permissions",
      headers: { authorization: `Bearer ${config.token}` },
      payload: { preset: "full-access" },
    });
    expect(response.statusCode, response.body).toBe(200);
  }
  const sendCommand = (code: number, foreground = false) =>
    post(`threads/${thread.id}/turns`, {
      input: `launch ${code}${foreground ? " foreground" : ""}`,
    });
  const backgroundEvents = () =>
    frames.flatMap((frame) =>
      frame.type === "event" &&
      frame.event.type === "turn.replaced" &&
      frame.event.threadId === thread.id &&
      frame.event.turn.backgroundCommand
        ? [frame.event.turn.backgroundCommand]
        : [],
    );
  async function launch(code: number, decision = "accept", foreground = false) {
    await sendCommand(code, foreground);
    await waitFor(() => expect(engine.snapshot().attention[0]?.kind).toBe("commandApproval"));
    expect(existsSync(join(root, "runs"))).toBe(false);
    const permission = await get(`threads/${thread.id}`);
    expect(permission.summary.state).toBe("needsAttention");
    expect(permission.turns[0].backgroundCommand?.state).not.toBe("waiting");
    await waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: "event",
          event: expect.objectContaining({
            type: "turn.replaced",
            threadId: thread.id,
            turn: expect.objectContaining({ id: permission.turns[0].id, status: "inProgress" }),
          }),
        }),
      ),
    );
    expect(backgroundEvents().some((event) => event.state === "waiting")).toBe(false);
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
    const loaded = await get(`threads/${thread.id}`);
    const refreshed = await post(`threads/${thread.id}/refresh`);
    expect(refreshed.detail.turns[0].backgroundCommand).toEqual(loaded.turns[0].backgroundCommand);
    expect(refreshed.snapshot.threads).toContainEqual(
      expect.objectContaining({
        id: thread.id,
        state: "running",
        currentTurnId: summary.currentTurnId,
      }),
    );
    expect(loaded.summary).toMatchObject({
      state: "running",
      currentTurnId: summary.currentTurnId,
    });
    expect(loaded.turns[0]).toMatchObject({
      status: "completed",
      backgroundCommand: { state: "waiting", startedAt: expect.any(Number) },
    });
    await waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: "event",
          event: expect.objectContaining({
            type: "turn.replaced",
            threadId: thread.id,
            turn: expect.objectContaining({
              id: loaded.turns[0].id,
              status: "completed",
              backgroundCommand: loaded.turns[0].backgroundCommand,
            }),
          }),
        }),
      ),
    );
    expect(children[0]?.exitCode).toBeNull();
    expect((await trace()).some((event) => "exitCode" in event)).toBe(false);
  }
  return {
    root,
    engine,
    thread,
    newEngine,
    children,
    config,
    frames,
    get,
    post,
    release,
    launch,
    trace,
    sendCommand,
    backgroundEvents,
    useFullAccess,
    async close() {
      await release("release");
      socket.terminate();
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
        await writeFile(marker, `${exitCode}\n`);
        await f.release("release-turn");
      }
      await waitFor(() => expect(existsSync(join(f.root, "next-step"))).toBe(true));
      expect(await readFile(join(f.root, "next-step"), "utf8")).toContain(
        `exited with status ${exitCode}`,
      );
      expect(publications).not.toContain("completed");
      expect(signals()).not.toContain("completed");
      await f.release("release-turn");
      await send("[GeminiNest] human input");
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
      const detail = await f.get(`threads/${f.thread.id}`);
      expect(detail.summary.queuedMessageCount).toBe(0);
      expect(detail.turns[0].backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "exited",
        exitCode,
      });
      const firstTurn = await f.get(`threads/${f.thread.id}/turns/${detail.turns[0].id}`);
      expect(firstTurn.turn.backgroundCommand).toEqual(detail.turns[0].backgroundCommand);
      const raw = f.engine.thread(f.thread.id);
      const internalTurn = raw.detail.turns.find((turn) =>
        turn.items.some(
          (item) => item.type === "userMessage" && item.id.startsWith("gemini-command-exit:"),
        ),
      )!;
      const nativeInput = internalTurn.items.find((item) => item.type === "userMessage");
      if (nativeInput?.type !== "userMessage") throw new Error("Missing durable continuation");
      const items = await f.get(`threads/${f.thread.id}/turns/${internalTurn.id}/items`);
      expect(items.items).toEqual([]);
      const nativeLog = join(
        f.config.nativeDir,
        "gemininest",
        "brain",
        raw.nativeId!,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await mkdir(dirname(nativeLog), { recursive: true });
      await writeFile(
        nativeLog,
        JSON.stringify({
          content: `Requested project directory: "/fixture"\n\n${nativeInput.text}`,
        }) +
          "\n" +
          JSON.stringify({ content: "native-only visible result" }) +
          "\n",
      );
      expect((await f.get("threads/search?scope=messages&q=Do%20not%20rerun")).data).toEqual([]);
      expect((await f.get(`threads/${f.thread.id}/search?q=Do%20not%20rerun`)).data).toEqual([]);
      expect((await f.get("threads/search?scope=messages&q=native-only")).data).toHaveLength(1);
      expect(JSON.stringify(detail)).not.toContain(nativeInput.text);
      expect(JSON.stringify(detail)).toContain("[GeminiNest] human input");
      await waitFor(() =>
        expect(
          f.frames.some(
            (frame) =>
              frame.type === "event" &&
              frame.event.type === "turn.replaced" &&
              frame.event.turn.backgroundCommand?.state === "exited",
          ),
        ).toBe(true),
      );
      expect(JSON.stringify(f.frames)).not.toContain(nativeInput.text);
      expect(JSON.stringify(f.frames)).not.toContain(nativeInput.id);
      await expect(writeFile(marker, `${exitCode}\n`)).rejects.toMatchObject({ code: "ENOENT" });
      const events = await f.trace();
      expect(events[0].cwd).toBe(rootWorking ? ROOT_ACP_WORKSPACE : f.root);
      expect(
        events.filter((event) => event.method === "session/prompt").map((event) => event.sessionId),
      ).toEqual(Array(exitCode ? 4 : 3).fill(events[0].sessionId));
      expect(
        events.filter((event) => event.text?.startsWith("[GeminiNest] Background command ")),
      ).toHaveLength(1);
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
          expect(turn.backgroundCommand).toEqual({
            startedAt: expect.any(Number),
            state: "cancelled",
            reason: "restart",
          });
          expect(turn.items.some((item) => item.type === "error")).toBe(false);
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
        const detail = await f.get(`threads/${f.thread.id}`);
        expect(detail.turns[0].backgroundCommand).toEqual({
          startedAt: expect.any(Number),
          state: "cancelled",
          reason: { archive: "archived", interrupt: "stopped", disconnected: "disconnected" }[
            action
          ],
        });
        expect(detail.turns[0].items.some((item: { type: string }) => item.type === "error")).toBe(
          false,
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
    expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toBeUndefined();
    expect(f.backgroundEvents()).toEqual([]);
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
    expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toBeUndefined();
    expect(f.backgroundEvents()).toEqual([]);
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
      const detail = await f.get(`threads/${f.thread.id}`);
      expect(detail.turns[0].backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "failed",
        reason: { marker: "invalidMarker", delivery: "deliveryFailed", timeout: "expired" }[error],
      });
      expect(
        detail.turns
          .flatMap((turn: { items: Array<{ type: string }> }) => turn.items)
          .some((item: { type: string }) => item.type === "error"),
      ).toBe(false);
    } finally {
      await f.close();
    }
  },
);

it("reconciles an in-flight continuation after a daemon restart", async () => {
  const f = await setup(false);
  try {
    await f.launch(7);
    await f.release("release");
    await waitFor(() => expect(existsSync(join(f.root, "next-step"))).toBe(true));
    await f.engine.close();
    const restored = f.newEngine();
    try {
      await restored.initialize();
      const detail = restored.detail(f.thread.id);
      expect(detail.summary.state).toBe("interrupted");
      expect(detail.turns[0]?.backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "cancelled",
        reason: "restart",
      });
      expect(detail.queuedMessages).toEqual([]);
      expect(JSON.stringify(detail)).not.toContain("Do not rerun");
    } finally {
      await restored.close();
    }
  } finally {
    await f.close();
  }
});

it("exposes a structured error when the registration directory cannot be created", async () => {
  const f = await setup(false);
  try {
    await writeFile(join(f.config.stateDir, "command-waits"), "");
    await f.launch(7, "accept", true);
    await waitFor(async () => {
      const detail = await f.get(`threads/${f.thread.id}`);
      expect(detail.summary.state).toBe("completed");
      expect(detail.turns[0].backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "failed",
        reason: "storageFailed",
      });
      expect(detail.turns[0].items.some((item: { type: string }) => item.type === "error")).toBe(
        false,
      );
    });
  } finally {
    await f.close();
  }
});

it("keeps the originating ACP failure before waiting begins", async () => {
  const f = await setup(false);
  try {
    await f.release("fail-origin");
    await f.launch(0, "accept", true);
    await waitFor(async () => {
      const detail = await f.get(`threads/${f.thread.id}`);
      expect(detail.summary.state).toBe("failed");
      expect(detail.turns[0]).toMatchObject({
        status: "failed",
        items: expect.arrayContaining([expect.objectContaining({ type: "error" })]),
      });
      expect(detail.turns[0].backgroundCommand).toBeUndefined();
    });
  } finally {
    await f.close();
  }
});

it.each(["manual", "full-access", "native-autoapproval"])(
  "starts waiting at end_turn after %s approval and stops the wait",
  async (mode) => {
    const f = await setup(false);
    try {
      await f.release("hold-end-turn");
      if (mode === "full-access") await f.useFullAccess();
      if (mode === "native-autoapproval") await f.release("native-autoapproval");
      await f.sendCommand(0);
      if (mode === "manual") {
        await waitFor(() => expect(f.engine.snapshot().attention[0]?.kind).toBe("commandApproval"));
        const detail = await f.get(`threads/${f.thread.id}`);
        expect(detail.summary.state).toBe("needsAttention");
        expect(detail.turns[0].backgroundCommand).toBeUndefined();
        await waitFor(async () => {
          const saved = JSON.parse(await readFile(join(f.config.stateDir, "state.json"), "utf8"));
          expect(saved.threads[f.thread.id].commandWait).toMatchObject({
            turnId: detail.turns[0].id,
          });
          expect(saved.threads[f.thread.id].commandWait.expiresAt).toBeUndefined();
          expect(saved.threads[f.thread.id].detail.turns[0].backgroundCommand).toBeUndefined();
        });
        const approval = f.engine.snapshot().attention[0]!;
        await f.post(`attention/${approval.id}/respond`, { kind: "approval", decision: "accept" });
      }
      await waitFor(() => expect(existsSync(join(f.root, "runs"))).toBe(true));
      await waitFor(() => expect(f.engine.summary(f.thread.id).state).toBe("running"));
      expect(f.engine.snapshot().attention).toEqual([]);
      expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toBeUndefined();
      expect(f.backgroundEvents()).toEqual([]);
      expect(f.engine.thread(f.thread.id).commandWait?.expiresAt).toBeUndefined();
      const endTurn = Date.now();
      await f.release("release-end-turn");
      await waitFor(() =>
        expect(f.backgroundEvents()).toContainEqual({
          state: "waiting",
          startedAt: expect.any(Number),
        }),
      );
      const detail = await f.get(`threads/${f.thread.id}`);
      const wait = detail.turns[0].backgroundCommand;
      expect(wait.startedAt).toBeGreaterThanOrEqual(endTurn);
      expect(f.engine.thread(f.thread.id).commandWait?.expiresAt).toBe(
        wait.startedAt + 24 * 60 * 60_000,
      );
      await f.post(`threads/${f.thread.id}/interrupt`, { turnId: detail.summary.currentTurnId });
      expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toEqual({
        state: "cancelled",
        reason: "stopped",
        startedAt: wait.startedAt,
      });
      await waitFor(() =>
        expect(f.backgroundEvents().at(-1)).toEqual({
          state: "cancelled",
          reason: "stopped",
          startedAt: wait.startedAt,
        }),
      );
    } finally {
      await f.close();
    }
  },
);

it("does not begin waiting when ACP ends the originating prompt with max_tokens", async () => {
  const f = await setup(false);
  try {
    await f.useFullAccess();
    await f.release("limit-turn");
    await f.sendCommand(7);
    await waitFor(() => expect(f.engine.detail(f.thread.id).turns[0]?.status).toBe("completed"));
    expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
    expect(f.backgroundEvents()).toEqual([]);
    expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toBeUndefined();
  } finally {
    await f.close();
  }
});

it.each([0, 7])(
  "skips duplicate continuation when a wrapped background command exits while its originating turn is still active (antigravity 1.5.15+, exit %i)",
  async (exitCode) => {
    const f = await setup(false);
    try {
      await f.useFullAccess();
      await f.release("hold-end-turn");
      await f.sendCommand(exitCode);
      await waitFor(() => expect(existsSync(join(f.root, "runs"))).toBe(true));
      const markerPath = await readFile(join(f.root, "marker-path"), "utf8");
      // The originating turn stays active while the background command finishes
      // (as in antigravity 1.5.15+ which keeps session/prompt open and delivers <SYSTEM_MESSAGE>).
      expect(f.engine.activeCount).toBe(1);
      await f.release("release");
      await waitFor(async () => expect(await f.trace()).toContainEqual({ exitCode }));
      await waitFor(() => expect(existsSync(markerPath)).toBe(true));
      expect(f.engine.activeCount).toBe(1);

      // Now let the originating turn end normally after handling the native wakeup.
      await f.release("release-end-turn");
      await waitFor(() =>
        expect(boardThreadState(f.engine.summary(f.thread.id))).toBe("completed"),
      );
      expect(f.engine.thread(f.thread.id).commandWait).toBeUndefined();
      expect(existsSync(markerPath)).toBe(false);
      expect((await f.get(`threads/${f.thread.id}`)).turns[0].backgroundCommand).toBeUndefined();
      expect(f.backgroundEvents()).toEqual([]);

      // Wait longer than the 500ms command-wait poll interval: no duplicate continuation may fire.
      await delay(650);
      expect(existsSync(join(f.root, "next-step"))).toBe(false);
      const prompts = (await f.trace()).filter((event) => event.method === "session/prompt");
      expect(prompts).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

const invoke = promisify(execFile);
const running = "ActiveState=active\nSubState=running\nResult=success\n";
const serviceName = "fixture-s2-run.service";
const invocation = "11223344556677889900aabbccddeeff";
const serviceState = (extra: Record<string, string> = {}) =>
  new Map(
    Object.entries({
      Id: serviceName,
      LoadState: "loaded",
      ActiveState: "active",
      SubState: "running",
      InvocationID: invocation,
      Transient: "yes",
      Restart: "no",
      ExecMainStartTimestampMonotonic: "1",
      ...extra,
    }),
  );

async function observeService(
  f: Awaited<ReturnType<typeof setup>>,
  name: string,
  {
    manager = "system",
    output,
    command,
  }: { manager?: string; output?: string; command?: string } = {},
) {
  await writeFile(
    join(f.root, "service-check.json"),
    JSON.stringify({
      name,
      output,
      command:
        command ??
        `systemctl ${manager === "user" ? "--user " : ""}show ${name} -p ActiveState -p SubState -p Result -p MemoryCurrent -p MemoryPeak --no-pager\ntail -n 10 "${f.root}/stage.log"`,
    }),
  );
  await f.post(`threads/${f.thread.id}/turns`, { input: "check service" });
  await waitFor(() => expect(f.engine.snapshot().attention[0]?.kind).toBe("commandApproval"));
  const approval = f.engine.snapshot().attention[0]!;
  expect(f.engine.detail(f.thread.id).turns.at(-1)?.backgroundCommand).toBeUndefined();
  await f.post(`attention/${approval.id}/respond`, { kind: "approval", decision: "accept" });
  await waitFor(() => expect(f.engine.detail(f.thread.id).turns.at(-1)?.status).toBe("completed"));
}

it.each(["exit", "unloaded", "replaced", "stop", "restart"])(
  "tracks a systemd service by invocation through %s",
  async (scenario) => {
    let state = serviceState();
    const readSystemdService = vi.fn<NonNullable<EngineOptions["readSystemdService"]>>(
      async () => state,
    );
    const f = await setup(false, { readSystemdService });
    try {
      await observeService(f, serviceName, { output: running });
      expect(readSystemdService).toHaveBeenCalledTimes(1); // Duplicate terminal ACP frames.
      expect(readSystemdService.mock.calls[0]?.[0]).toMatchObject({
        manager: "system",
        name: serviceName,
      });
      expect(f.engine.detail(f.thread.id).summary.state).toBe("running");
      expect(f.engine.detail(f.thread.id).turns[0]?.backgroundCommand?.state).toBe("waiting");

      if (scenario === "restart") {
        await f.engine.close();
        const restored = f.newEngine();
        try {
          await restored.initialize();
          expect(restored.detail(f.thread.id).turns[0]?.backgroundCommand).toMatchObject({
            state: "cancelled",
            reason: "restart",
          });
        } finally {
          await restored.close();
        }
        expect((await f.trace()).filter((event) => event.method === "session/prompt")).toHaveLength(
          1,
        );
        return;
      }
      if (scenario === "stop") {
        await f.post(`threads/${f.thread.id}/interrupt`);
        state = serviceState({ LoadState: "not-found", InvocationID: "", ActiveState: "inactive" });
        await delay(650);
        expect(f.engine.detail(f.thread.id).turns[0]?.backgroundCommand).toMatchObject({
          state: "cancelled",
          reason: "stopped",
        });
        expect(existsSync(join(f.root, "next-step"))).toBe(false);
        expect(readSystemdService).toHaveBeenCalledTimes(1);
        return;
      }
      await writeFile(join(f.root, "result-artifact"), "stage S2b complete");
      if (scenario === "exit") {
        await f.post(`threads/${f.thread.id}/turns`, { input: "independent user input" });
        await waitFor(async () =>
          expect((await f.trace()).some((event) => event.text === "independent user input")).toBe(
            true,
          ),
        );
      }
      state =
        scenario === "unloaded"
          ? serviceState({ LoadState: "not-found", InvocationID: "", ActiveState: "inactive" })
          : serviceState({
              InvocationID: scenario === "replaced" ? "cafebabe".repeat(4) : invocation,
              ActiveState: "failed",
              SubState: "failed",
              ExecMainCode: "1",
              ExecMainStatus: "7",
              ExecMainExitTimestampMonotonic: "2",
            });
      if (scenario === "exit") {
        await waitFor(() => expect(readSystemdService.mock.calls.length).toBeGreaterThan(1));
        expect(existsSync(join(f.root, "next-step"))).toBe(false);
        await f.release("release-turn");
      }
      await waitFor(() => expect(existsSync(join(f.root, "consumed"))).toBe(true));
      expect(await readFile(join(f.root, "consumed"), "utf8")).toBe("stage S2b complete");
      const prompt = await readFile(join(f.root, "next-step"), "utf8");
      expect(prompt).toContain(invocation);
      expect(prompt).toContain(
        scenario === "exit" ? "exited with status 7" : "exit code is unknown",
      );
      if (scenario === "replaced") expect(prompt).not.toContain("status 7");
      const events = await f.trace();
      expect(events.filter((event) => event.text === prompt)).toHaveLength(1);
      expect(events.some((event) => event.overlap)).toBe(false);
      const promptSessions = events
        .filter((event) => event.method === "session/prompt")
        .map((event) => event.sessionId);
      expect(new Set(promptSessions).size).toBe(1);
      const detail = await f.get(`threads/${f.thread.id}`);
      expect(JSON.stringify(detail)).not.toContain(prompt);
      expect(detail.turns[0].backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "exited",
        ...(scenario === "exit" && { exitCode: 7 }),
      });
    } finally {
      await f.close();
    }
  },
  10_000,
);

it.each([
  { title: "ordinary service", state: { Transient: "no" }, reads: 1 },
  { title: "auto-restarting service", state: { Restart: "always" }, reads: 1 },
  {
    title: "forged stdout",
    state: { ActiveState: "inactive", SubState: "dead", LoadState: "not-found" },
    reads: 1,
  },
  {
    title: "new incarnation during verification",
    state: { ExecMainStartTimestampMonotonic: Number.MAX_SAFE_INTEGER.toString() },
    reads: 1,
  },
  {
    title: "different invocation claimed by ACP",
    output: running + "InvocationID=" + "cafebabe".repeat(4),
    reads: 1,
  },
  { title: "inactive native observation", output: "ActiveState=inactive\nSubState=dead", reads: 0 },
  {
    title: "arbitrary shell output",
    command: `printf running; systemctl show ${serviceName} -p ActiveState -p SubState`,
    reads: 0,
  },
])("ignores $title", async ({ state, output = running, command, reads }) => {
  const readSystemdService = vi.fn(async () => serviceState(state));
  const f = await setup(false, { readSystemdService });
  try {
    await observeService(f, serviceName, { output, command });
    expect(f.engine.detail(f.thread.id).summary.state).toBe("completed");
    expect(f.engine.detail(f.thread.id).turns[0]?.backgroundCommand).toBeUndefined();
    expect(readSystemdService).toHaveBeenCalledTimes(reads);
  } finally {
    await f.close();
  }
});

it.each(["system", "user"])(
  "binds root ACP to the supported %s manager",
  async (manager) => {
    const readSystemdService = vi.fn<NonNullable<EngineOptions["readSystemdService"]>>(async () =>
      serviceState(),
    );
    const f = await setup(true, { readSystemdService });
    try {
      await observeService(f, serviceName, { output: running, manager });
      if (manager === "user") {
        expect(f.engine.detail(f.thread.id).summary.state).toBe("completed");
        expect(readSystemdService).not.toHaveBeenCalled();
        return;
      }
      const first = f.engine.thread(f.thread.id).commandWait;
      expect(first?.service).toEqual({ manager, name: serviceName, invocationId: invocation });
      await observeService(f, serviceName, { output: running, manager });
      expect(f.engine.thread(f.thread.id).commandWait).toBe(first);
      expect(readSystemdService.mock.calls.filter(([unit]) => "beforeUs" in unit)).toHaveLength(1);
      await f.post(`threads/${f.thread.id}/interrupt`);
    } finally {
      await f.close();
    }
  },
  8_000,
);

it.skipIf(process.env.GEMININEST_TEST_USER_SYSTEMD !== "1").each([
  { code: 0, collect: false, result: 0 },
  { code: 7, collect: false, result: 7 },
  { code: 0, collect: true, result: undefined },
])(
  "wakes on a real external user transient service ($code, collect=$collect)",
  async ({ code, collect, result }) => {
    const f = await setup(false);
    const name = `gemininest-e2e-${randomUUID()}.service`;
    const control = (...args: string[]) => invoke("/usr/bin/systemctl", ["--user", ...args]);
    try {
      await writeFile(join(f.root, "stage.log"), "Stage S2b active\n");
      await invoke("/usr/bin/python3", [
        "-c",
        "import subprocess,sys; subprocess.run(sys.argv[1:], check=True)",
        "/usr/bin/systemd-run",
        "--user",
        "--quiet",
        `--unit=${name}`,
        "--property=RuntimeMaxSec=30s",
        ...(collect ? ["--collect"] : code === 0 ? ["--property=RemainAfterExit=yes"] : []),
        "/bin/sh",
        "-c",
        'while [ ! -f "$1/release-service" ]; do sleep 0.05; done; printf "%s" "result from the service" > "$1/result-artifact"; exit "$2"',
        "fixture",
        f.root,
        String(code),
      ]);
      await waitFor(async () =>
        expect((await control("show", "-p", "SubState", name)).stdout).toContain(
          "SubState=running",
        ),
      );
      await observeService(f, name, { manager: "user" });
      expect(f.engine.detail(f.thread.id).turns[0]?.backgroundCommand?.state).toBe("waiting");
      await f.release("release-service");
      if (collect)
        await waitFor(async () =>
          expect((await control("show", "-p", "LoadState", name)).stdout).toContain(
            "LoadState=not-found",
          ),
        );
      await waitFor(() => expect(existsSync(join(f.root, "consumed"))).toBe(true));
      expect(await readFile(join(f.root, "consumed"), "utf8")).toBe("result from the service");
      expect(f.engine.detail(f.thread.id).turns[0]?.backgroundCommand).toEqual({
        startedAt: expect.any(Number),
        state: "exited",
        ...(result !== undefined && { exitCode: result }),
      });
      const prompts = (await f.trace()).filter((event) => event.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[1].sessionId).toBe(prompts[0].sessionId);
    } finally {
      await control("stop", name).catch(() => undefined);
      await control("reset-failed", name).catch(() => undefined);
      await f.close();
    }
  },
  12_000,
);
