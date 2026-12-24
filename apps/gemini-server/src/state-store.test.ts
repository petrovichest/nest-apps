import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnView } from "@codexnest/protocol";
import { writeJsonAtomic } from "../../claude-server/src/io";
import type { AcpClient } from "./acp";
import { buildApp } from "./app";
import { paths } from "./config";
import { DeliverySnapshot } from "./delivery-writer";
import { blankDraft, Engine, type State, type StoredThread } from "./engine";
import {
  fingerprintsEqual,
  readLegacyFingerprint,
  STATE_DB_NAME,
  type StoreWriteStats,
} from "./state-store";

class FakeAcp extends EventEmitter {
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{ resolve: (value: any) => void; reject: (error: Error) => void }> = [];

  async start() {}

  async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === "session/new") {
      return {
        sessionId: `native-${this.calls.length}`,
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-3.8-flash",
            options: [
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
              { value: "gemini-3.8-pro", name: "Gemini 3.8 Pro" },
            ],
          },
        ],
      };
    }
    if (method === "session/load") {
      return {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-3.8-flash",
            options: [
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
              { value: "gemini-3.8-pro", name: "Gemini 3.8 Pro" },
            ],
          },
        ],
      };
    }
    if (method === "session/set_config_option") {
      return {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: params.value,
            options: [
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
              { value: "gemini-3.8-pro", name: "Gemini 3.8 Pro" },
            ],
          },
        ],
      };
    }
    if (method === "session/prompt") {
      return new Promise((resolve, reject) => {
        this.pending.push({ resolve, reject });
      });
    }
    return {};
  }

  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }

  update(update: any, sessionId?: string) {
    const resolved =
      sessionId ??
      this.calls
        .filter((call) => call.method === "session/new" || call.method === "session/load")
        .at(-1)?.params?.sessionId ??
      "native-1";
    this.emit("notification", "session/update", { sessionId: resolved, update });
  }

  close() {
    this.emit("exit", 0);
  }
}

function journalFrame(record: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(record), "utf8");
  const length = Buffer.alloc(8);
  length.writeUInt32LE(payload.length);
  length.writeUInt32LE(~payload.length >>> 0, 4);
  return Buffer.concat([length, createHash("sha256").update(payload).digest(), payload]);
}

function statsDelta(before: StoreWriteStats, after: StoreWriteStats): StoreWriteStats {
  return {
    transactions: after.transactions - before.transactions,
    metaRowsWritten: after.metaRowsWritten - before.metaRowsWritten,
    creationRowsWritten: after.creationRowsWritten - before.creationRowsWritten,
    projectDraftRowsWritten: after.projectDraftRowsWritten - before.projectDraftRowsWritten,
    userInputDraftRowsWritten: after.userInputDraftRowsWritten - before.userInputDraftRowsWritten,
    voiceRowsWritten: after.voiceRowsWritten - before.voiceRowsWritten,
    threadMetaRowsWritten: after.threadMetaRowsWritten - before.threadMetaRowsWritten,
    receiptRowsWritten: after.receiptRowsWritten - before.receiptRowsWritten,
    turnRowsWritten: after.turnRowsWritten - before.turnRowsWritten,
    legacyExports: after.legacyExports - before.legacyExports,
    legacyImports: after.legacyImports - before.legacyImports,
    sqliteLoads: after.sqliteLoads - before.sqliteLoads,
  };
}

async function createTestConfig(prefix: string, extraEnv: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      ...extraEnv,
    }),
    token: "t".repeat(48),
  };
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });
  return { root, config };
}

function makeHeavyState(projectDir: string, threadCount: number, turnsPerThread: number): State {
  const projectId = "proj-heavy-1";
  const now = Date.now() - 60_000;
  const heavyToolOutput = "TOOL_OUTPUT_LINE_0123456789abcdef\n".repeat(2_000); // ~68 KB per turn
  const fakeImage = `data:image/png;base64,${"A".repeat(24_000)}`; // ~24 KB receipt image
  const threads: Record<string, StoredThread> = {};
  const creations: Record<string, string> = {};

  for (let i = 0; i < threadCount; i++) {
    const id = `thread-${String(i).padStart(4, "0")}`;
    const turns: TurnView[] = [];
    const receipts: StoredThread["receipts"] = {};
    for (let t = 0; t < turnsPerThread; t++) {
      const msgId = `msg-${i}-${t}`;
      const turnId = `turn-${i}-${t}`;
      turns.push({
        id: turnId,
        status: "completed",
        startedAt: now + t * 1000,
        completedAt: now + t * 1000 + 500,
        durationMs: 500,
        items: [
          {
            type: "userMessage",
            id: msgId,
            status: "completed",
            text: `Prompt ${i}/${t}`,
            images: [],
            timestamp: now + t * 1000,
            phase: null,
          },
          {
            type: "tool",
            id: `tool-${i}-${t}`,
            status: "completed",
            title: "run_command",
            detail: `${heavyToolOutput}#${i}-${t}`,
          },
          {
            type: "agentMessage",
            id: `ans-${i}-${t}`,
            status: "completed",
            text: `Reply for ${i}/${t}`,
            phase: "final_answer",
          },
        ],
      });
      receipts[msgId] = {
        fingerprint: createHash("sha256").update(`${i}:${t}`).digest("hex"),
        message: {
          id: msgId,
          threadId: id,
          text: `Prompt ${i}/${t}`,
          images: t === 0 ? [fakeImage] : [],
          files: [],
          createdAt: now + t * 1000,
          status: "dispatching",
          deliveryMode: "queue",
        },
      };
    }
    creations[`${projectId}:create-${i}`] = id;
    threads[id] = {
      nativeId: `native-heavy-${i}`,
      accountId: "legacy-account",
      receipts,
      detail: {
        summary: {
          id,
          projectId,
          title: `Heavy Thread ${i}`,
          preview: `Reply for ${i}/${turnsPerThread - 1}`,
          cwd: projectDir,
          state: "completed",
          unread: true,
          unseen: true,
          pinned: false,
          archived: false,
          createdAt: now,
          updatedAt: now + turnsPerThread * 1000,
          currentTurnId: null,
          queuedMessageCount: 0,
          browserStatus: "disabled",
          settings: { collaborationMode: "default", model: "gemini-3.8-flash" },
          relation: { kind: "session", sessionId: id },
          canAcceptDirectInput: true,
        },
        turns,
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: null,
      },
    };
  }

  return {
    version: 1,
    projects: [
      {
        id: projectId,
        path: projectDir,
        displayName: "Heavy Project",
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      },
    ],
    threads,
    creations,
    projectDrafts: {},
    models: [
      {
        id: "gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        description: "",
        isDefault: true,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
      {
        id: "gemini-3.8-pro",
        displayName: "Gemini 3.8 Pro",
        description: "",
        isDefault: false,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ],
    taskDefaults: {},
    language: "ru",
    uiLanguage: "ru",
    permission: "ask",
    permissionVersion: 1,
    voice: {},
    voiceUploads: {},
    voiceTimings: {},
    skillOverrides: {},
    userInputDrafts: {},
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

describe("SQLite WAL incremental state store", () => {
  it("performs hot operations in milliseconds on 220+ heavy threads (~50 MB) writing only affected rows with zero state.json dumps", async () => {
    const { root, config } = await createTestConfig("gemininest-sqlite-perf-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const statePath = join(config.stateDir, "state.json");
    const heavy = makeHeavyState(root, 220, 3); // 220 threads, 660 turns (~46 MB turns + ~5.5 MB receipts)
    await new DeliverySnapshot().write(statePath, heavy);
    const seedFp = await readLegacyFingerprint(statePath);
    expect(seedFp!.size).toBeGreaterThan(45 * 1024 * 1024);

    const fake = new FakeAcp();
    const engine = new Engine(config, () => fake as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    await app.ready();
    // Warm up Fastify's inject pipeline before measuring storage latencies.
    await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { authorization: `Bearer ${config.token}` },
    });

    expect(engine.stateStoreStats?.legacyImports).toBe(1);
    const headers = { authorization: `Bearer ${config.token}` };
    const projectId = heavy.projects[0]!.id;
    const existingThreadId = "thread-0005";
    const readThreadId = "thread-0006";

    const snapshotWriteSpy = vi.spyOn(DeliverySnapshot.prototype, "write");
    const snapshotStageSpy = vi.spyOn(DeliverySnapshot.prototype, "stage");
    cleanups.push(() => {
      snapshotWriteSpy.mockRestore();
      snapshotStageSpy.mockRestore();
    });

    const measure = async <T>(name: string, fn: () => Promise<T>) => {
      const beforeStats = { ...engine.stateStoreStats! };
      const t0 = performance.now();
      const result = await fn();
      const ms = performance.now() - t0;
      const delta = statsDelta(beforeStats, engine.stateStoreStats!);
      return { name, result, ms, delta };
    };

    // 1. createThread (first write initializes -wal/-shm; second measures steady-state createThread)
    const createdCold = await measure("createThread (1st)", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/threads`,
        headers,
        payload: { clientCreationId: "fast-new-chat-0" },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { thread: { id: string } };
    });
    expect(createdCold.ms).toBeLessThan(500);
    expect(createdCold.delta.threadMetaRowsWritten).toBe(1);
    expect(createdCold.delta.creationRowsWritten).toBe(1);
    expect(createdCold.delta.turnRowsWritten).toBe(0);
    expect(createdCold.delta.receiptRowsWritten).toBe(0);

    const created = await measure("createThread", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/threads`,
        headers,
        payload: { clientCreationId: "fast-new-chat" },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { thread: { id: string } };
    });
    const newThreadId = created.result.thread.id;
    expect(created.ms).toBeLessThan(250);
    expect(created.delta.threadMetaRowsWritten).toBe(1);
    expect(created.delta.creationRowsWritten).toBe(1);
    expect(created.delta.turnRowsWritten).toBe(0);
    expect(created.delta.receiptRowsWritten).toBe(0);

    // 2. PUT /threads/:id/draft on an existing heavy thread
    const threadDraft = await measure("PUT /threads/:id/draft", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/v1/threads/${existingThreadId}/draft`,
        headers,
        payload: { input: "draft text", images: [], annotations: [] },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(threadDraft.ms).toBeLessThan(250);
    expect(threadDraft.delta.threadMetaRowsWritten).toBe(1);
    expect(threadDraft.delta.turnRowsWritten).toBe(0);
    expect(threadDraft.delta.receiptRowsWritten).toBe(0);

    // 3. PUT /projects/:id/draft
    const projDraft = await measure("PUT /projects/:id/draft", async () => {
      const base = blankDraft();
      const res = await app.inject({
        method: "PUT",
        url: `/api/v1/projects/${projectId}/draft`,
        headers,
        payload: { base, value: { ...base, input: "project draft" } },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(projDraft.ms).toBeLessThan(250);
    expect(projDraft.delta.projectDraftRowsWritten).toBe(1);
    expect(projDraft.delta.threadMetaRowsWritten).toBe(0);
    expect(projDraft.delta.turnRowsWritten).toBe(0);
    expect(projDraft.delta.receiptRowsWritten).toBe(0);

    // 4. PUT /threads/:id/read
    const markRead = await measure("PUT /threads/:id/read", async () => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/v1/threads/${readThreadId}/read`,
        headers,
        payload: { observedUpdatedAt: Date.now() },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(markRead.ms).toBeLessThan(250);
    expect(markRead.delta.threadMetaRowsWritten).toBe(1);
    expect(markRead.delta.turnRowsWritten).toBe(0);
    expect(markRead.delta.receiptRowsWritten).toBe(0);
    expect(engine.summary(readThreadId).unread).toBe(false);

    // 5. PATCH /threads/:id/settings
    const patchSettings = await measure("PATCH /threads/:id/settings", async () => {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/threads/${existingThreadId}/settings`,
        headers,
        payload: { model: "gemini-3.8-pro" },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(patchSettings.ms).toBeLessThan(250);
    expect(patchSettings.delta.threadMetaRowsWritten).toBe(1);
    expect(patchSettings.delta.turnRowsWritten).toBe(0);
    expect(patchSettings.delta.receiptRowsWritten).toBe(0);

    // 6. Send message on new thread -> directly measure sessionSave, queueSave, dispatchSave via SendTiming!
    const { SendTiming } = await import("./send-timing");
    const phaseTimings: Record<string, number> = {};
    const directTiming = new SendTiming(0, "turns", () => undefined);
    const origTime = directTiming.time.bind(directTiming);
    directTiming.time = (phase, action) => {
      const start = performance.now();
      return origTime(phase, action).finally(() => {
        phaseTimings[phase] = (phaseTimings[phase] ?? 0) + (performance.now() - start);
      });
    };
    const sendTurn = await measure("engine.send (new thread)", async () => {
      await engine.send(
        newThreadId,
        { input: "hello fast sqlite", clientMessageId: "fast-msg-1" },
        false,
        directTiming,
      );
    });
    expect(sendTurn.ms).toBeLessThan(500);
    expect(sendTurn.delta.turnRowsWritten).toBe(1); // ONLY the single new active turn!
    expect(sendTurn.delta.receiptRowsWritten).toBeLessThanOrEqual(2); // enqueue + dispatching status update on 1 receipt
    expect(sendTurn.delta.threadMetaRowsWritten).toBeLessThanOrEqual(3); // sessionSave + queueSave + dispatchSave
    expect(phaseTimings.sessionSave).toBeGreaterThanOrEqual(0);
    expect(phaseTimings.sessionSave).toBeLessThan(250);
    expect(phaseTimings.queueSave).toBeGreaterThanOrEqual(0);
    expect(phaseTimings.queueSave).toBeLessThan(250);
    expect(phaseTimings.dispatchSave).toBeGreaterThanOrEqual(0);
    expect(phaseTimings.dispatchSave).toBeLessThan(250);

    // Queue a second message while turn 1 is in progress, edit it, then delete it.
    const queueMsg = await measure("POST /threads/:id/queue (busy)", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${newThreadId}/queue`,
        headers,
        payload: { input: "queued msg", clientMessageId: "fast-msg-2" },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(queueMsg.ms).toBeLessThan(250);
    expect(queueMsg.delta.receiptRowsWritten).toBe(1);
    expect(queueMsg.delta.turnRowsWritten).toBe(1); // active inProgress turn on the same thread only

    const editQueue = await measure("PATCH /queue/:id", async () => {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/threads/${newThreadId}/queue/fast-msg-2`,
        headers,
        payload: { input: "edited queued msg" },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(editQueue.ms).toBeLessThan(250);

    const deleteQueue = await measure("DELETE /queue/:id", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/threads/${newThreadId}/queue/fast-msg-2`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(deleteQueue.ms).toBeLessThan(250);

    // Finish turn 1 on newThreadId -> writes only 1 turn row!
    fake.update(
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fast reply" } },
      engine.thread(newThreadId).nativeId,
    );
    const beforeFinish = { ...engine.stateStoreStats! };
    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(newThreadId).state).toBe("completed"));
    await engine.save(); // ensure finish's saveThread settled
    const finishDelta = statsDelta(beforeFinish, engine.stateStoreStats!);
    expect(finishDelta.turnRowsWritten).toBeLessThanOrEqual(2);
    expect(finishDelta.receiptRowsWritten).toBe(0);

    // Also send on an existing heavy thread (already has 3 heavy turns & 3 receipts):
    const sendHeavy = await measure("POST /threads/:id/turns (heavy thread)", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${existingThreadId}/turns`,
        headers,
        payload: { input: "turn 4 on heavy thread", clientMessageId: "heavy-msg-4" },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    });
    expect(sendHeavy.ms).toBeLessThan(500);
    expect(sendHeavy.delta.turnRowsWritten).toBe(1); // ONLY turn #4, NOT turns #0..#2!
    expect(sendHeavy.delta.receiptRowsWritten).toBeLessThanOrEqual(2); // ONLY heavy-msg-4, NOT receipts #0..#2!

    fake.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(existingThreadId).state).toBe("completed"));

    // Verify ZERO full state.json writes, stages, or legacy exports happened during all hot operations!
    expect(engine.stateStoreStats?.legacyExports).toBe(0);
    expect(snapshotWriteSpy).not.toHaveBeenCalled();
    expect(snapshotStageSpy).not.toHaveBeenCalled();

    // Report real timings for diagnostics.
    console.log(
      `[sqlite-perf 220 threads / ${(seedFp!.size / (1024 * 1024)).toFixed(1)} MiB] ` +
        [
          created,
          threadDraft,
          projDraft,
          markRead,
          patchSettings,
          sendTurn,
          queueMsg,
          editQueue,
          deleteQueue,
          sendHeavy,
        ]
          .map((m) => `${m.name}=${m.ms.toFixed(1)}ms`)
          .join(", ") +
        ` | phases: sessionSave=${phaseTimings.sessionSave!.toFixed(2)}ms, queueSave=${phaseTimings.queueSave!.toFixed(2)}ms, dispatchSave=${phaseTimings.dispatchSave!.toFixed(2)}ms`,
    );

    // Clean close exports valid v1 state.json readable by DeliverySnapshot.read().
    await app.close();
    await engine.close();
    const exported = await DeliverySnapshot.read(statePath);
    expect(exported).toBeDefined();
    expect(Object.keys(exported!.threads)).toHaveLength(222);
    expect(exported!.threads[newThreadId]?.detail.turns).toHaveLength(1);
    expect(exported!.threads[existingThreadId]?.detail.turns).toHaveLength(4);
    expect(exported!.threads[existingThreadId]?.detail.draft?.input).toBe("draft text");
    expect(exported!.projectDrafts[projectId]?.input).toBe("project draft");
    expect(exported!.threads[readThreadId]?.detail.summary.unread).toBe(false);
    expect(exported!.threads[existingThreadId]?.detail.summary.settings.model).toBe(
      "gemini-3.8-pro",
    );
  }, 30_000);

  it("supports full A <-> B upgrade, delivery.journal migration, direct SQLite restart, close export, rollback to A, and re-upgrade to B", async () => {
    const { root, config } = await createTestConfig("gemininest-sqlite-compat-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const statePath = join(config.stateDir, "state.json");
    const journalPath = join(config.stateDir, "delivery.journal");
    const dbPath = join(config.stateDir, STATE_DB_NAME);

    // 1. Prepare legacy v1 state.json + delivery.journal (simulating version A crash before upgrade).
    const epoch = "b".repeat(32);
    const seed = makeHeavyState(root, 3, 1);
    seed.deliveryJournal = { epoch, seq: 0 };
    const existingId = "thread-0000";
    await new DeliverySnapshot().write(statePath, seed);
    const enqueueRecord = {
      kind: "enqueue",
      seq: 1,
      message: {
        id: "from-journal-1",
        threadId: existingId,
        text: "recovered from journal",
        createdAt: Date.now(),
        status: "queued",
        deliveryMode: "queue",
        images: [],
        files: [],
      },
      fingerprint: createHash("sha256")
        .update(JSON.stringify(["recovered from journal", undefined, undefined, [], [], true]))
        .digest("hex"),
      binding: {
        nativeId: "native-heavy-0",
        accountId: "legacy-account",
      },
    };
    await writeFile(
      journalPath,
      Buffer.concat([journalFrame({ format: 1, epoch }), journalFrame(enqueueRecord)]),
    );

    // 2. Upgrade A -> B (first boot): replays delivery.journal, updates state.json, retires journal, imports into state.sqlite.
    const fake1 = new FakeAcp();
    const b1 = new Engine(config, () => fake1 as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await b1.initialize();
    expect(b1.stateStoreStats?.legacyImports).toBe(1);
    await expect(readFile(journalPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readLegacyFingerprint(dbPath)).toBeDefined();
    expect(b1.detail(existingId).queuedMessages.map((m) => m.id)).toEqual(["from-journal-1"]);
    const afterRecoveryLegacy = await DeliverySnapshot.read(statePath);
    expect(
      afterRecoveryLegacy?.threads[existingId]?.detail.queuedMessages.map((m) => m.id),
    ).toEqual(["from-journal-1"]);

    // 3. Work in B via SQLite: create a new chat, save draft, send a message and complete turn.
    const projectId = seed.projects[0]!.id;
    const { thread: bThread } = await b1.createThread(projectId, "b-thread-1", {
      ...blankDraft(),
      input: "b draft",
    });
    b1.data.permission = "full-access";
    b1.data.permissionVersion = 2;
    await b1.saveRootKeys(["permission", "permissionVersion"]);
    await b1.send(bThread.id, { input: "hello from B", clientMessageId: "b-msg-1" });
    fake1.update(
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer from B" } },
      b1.thread(bThread.id).nativeId,
    );
    fake1.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(b1.summary(bThread.id).state).toBe("completed"));
    await b1.close();

    // 4. Verify close() exported valid v1 state.json readable by DeliverySnapshot.read().
    const exportedAfterB1 = await DeliverySnapshot.read(statePath);
    expect(exportedAfterB1).toBeDefined();
    expect(exportedAfterB1?.permission).toBe("full-access");
    expect(exportedAfterB1?.permissionVersion).toBe(2);
    expect(exportedAfterB1?.threads[bThread.id]?.detail.turns).toHaveLength(1);
    expect(exportedAfterB1?.threads[bThread.id]?.detail.turns[0]?.items).toContainEqual(
      expect.objectContaining({ type: "agentMessage", text: "answer from B" }),
    );

    // 5. Restart B2: fingerprint matches -> MUST load directly from state.sqlite without reading state.json!
    const readSpy = vi.spyOn(DeliverySnapshot, "read");
    const fake2 = new FakeAcp();
    const b2 = new Engine(config, () => fake2 as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    try {
      await b2.initialize();
      expect(readSpy).not.toHaveBeenCalled();
      expect(b2.stateStoreStats?.sqliteLoads).toBe(1);
      expect(b2.stateStoreStats?.legacyImports).toBe(0);
    } finally {
      readSpy.mockRestore();
    }
    expect(b2.data.permission).toBe("full-access");
    expect(b2.detail(bThread.id).turns[0]?.items).toContainEqual(
      expect.objectContaining({ type: "agentMessage", text: "answer from B" }),
    );
    await b2.close();

    // 6. Simulate rollback to version A: A reads state.json, adds a thread and changes language, writes state.json.
    const stateSeenByA = (await DeliverySnapshot.read(statePath))!;
    expect(stateSeenByA.threads[bThread.id]).toBeDefined();
    stateSeenByA.language = "en";
    stateSeenByA.uiLanguage = "en";
    stateSeenByA.threads["thread-from-a"] = {
      ...stateSeenByA.threads[existingId]!,
      nativeId: "native-from-a",
      receipts: {},
      detail: {
        summary: {
          ...stateSeenByA.threads[existingId]!.detail.summary,
          id: "thread-from-a",
          title: "Created on Version A",
        },
        turns: [],
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: null,
      },
    };
    await new DeliverySnapshot().write(statePath, stateSeenByA);

    // 7. Re-upgrade A -> B (Engine B3): sees fingerprint changed -> re-imports state.json into state.sqlite!
    const fake3 = new FakeAcp();
    const b3 = new Engine(config, () => fake3 as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await b3.initialize();
    cleanups.push(() => b3.close());
    expect(b3.stateStoreStats?.legacyImports).toBe(1);
    expect(b3.stateStoreStats?.sqliteLoads).toBe(0);
    expect(b3.data.language).toBe("en");
    expect(b3.summary("thread-from-a").title).toBe("Created on Version A");
    expect(b3.detail(bThread.id).turns).toHaveLength(1);
    await b3.close();

    // 8. Subsequent restart B4 loads from SQLite again without re-import.
    const readSpy2 = vi.spyOn(DeliverySnapshot, "read");
    const b4 = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    try {
      await b4.initialize();
      cleanups.push(() => b4.close());
      expect(readSpy2).not.toHaveBeenCalled();
      expect(b4.stateStoreStats?.sqliteLoads).toBe(1);
      expect(b4.summary("thread-from-a").title).toBe("Created on Version A");
    } finally {
      readSpy2.mockRestore();
    }
  });

  it("does not overwrite state.json during draining (startPaused) so A->B->A rollback keeps version A state intact", async () => {
    const { root, config } = await createTestConfig("gemininest-sqlite-paused-", {
      GEMININEST_START_PAUSED: "1",
    });
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const statePath = join(config.stateDir, "state.json");
    const seed = makeHeavyState(root, 2, 1);
    await new DeliverySnapshot().write(statePath, seed);
    const originalBytes = await readFile(statePath);
    const originalFp = await readLegacyFingerprint(statePath);

    const engine = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await engine.initialize();
    expect(engine.accepting).toBe(false);
    expect(engine.stateStoreStats?.legacyImports).toBe(1);
    expect(await readFile(statePath)).toEqual(originalBytes);
    expect(fingerprintsEqual(await readLegacyFingerprint(statePath), originalFp)).toBe(true);

    // Simulate failed readiness check during draining -> systemctl stop -> engine.close() -> rollback to A.
    await engine.close();
    expect(await readFile(statePath)).toEqual(originalBytes);
    expect(fingerprintsEqual(await readLegacyFingerprint(statePath), originalFp)).toBe(true);
  });

  it("recovers uncommitted-to-state.json SQLite WAL changes after crash and exports them on next clean close", async () => {
    const { root, config } = await createTestConfig("gemininest-sqlite-crash-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const statePath = join(config.stateDir, "state.json");
    const seed = makeHeavyState(root, 2, 1);
    await new DeliverySnapshot().write(statePath, seed);
    const originalFp = await readLegacyFingerprint(statePath);

    // Boot B1, create a new thread in SQLite, then simulate abrupt crash (no close()).
    const b1 = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await b1.initialize();
    const { thread: crashThread } = await b1.createThread(seed.projects[0]!.id, "crash-test");
    // state.json was NOT touched during runtime.
    expect(fingerprintsEqual(await readLegacyFingerprint(statePath), originalFp)).toBe(true);
    // Close raw DB handle without exporting state.json to simulate process termination.
    (b1 as unknown as { stateStore?: { close(): void } }).stateStore?.close();

    // Restart B2: state.json fingerprint matches storedFp -> loads directly from SQLite and keeps crashThread!
    const b2 = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await b2.initialize();
    expect(b2.stateStoreStats?.sqliteLoads).toBe(1);
    expect(b2.stateStoreStats?.legacyImports).toBe(0);
    expect(b2.summary(crashThread.id).id).toBe(crashThread.id);

    // Clean close of B2 MUST export state.json even though B2 made no new edits (legacy_dirty persisted as 1).
    await b2.close();
    const exported = await DeliverySnapshot.read(statePath);
    expect(exported?.threads[crashThread.id]).toBeDefined();

    // Deleting state.json while state.sqlite exists still loads cleanly from state.sqlite and recreates state.json on close.
    await unlink(statePath);
    const b3 = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await b3.initialize();
    expect(b3.stateStoreStats?.sqliteLoads).toBe(1);
    expect(b3.summary(crashThread.id).id).toBe(crashThread.id);
    await b3.close();
    const recreated = await DeliverySnapshot.read(statePath);
    expect(recreated?.threads[crashThread.id]).toBeDefined();
  });

  it("skips re-serializing unchanged finalized voice records while persisting mutations like sendInput cleanup", async () => {
    const { root, config } = await createTestConfig("gemininest-sqlite-voice-sync-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const statePath = join(config.stateDir, "state.json");
    const seed = makeHeavyState(root, 1, 1);
    const threadId = "thread-0000";
    const bigImage = `data:image/png;base64,${"V".repeat(16_000)}`;
    seed.voice = {};
    seed.voiceUploads = {};

    const finalizedIds: string[] = [];
    for (let i = 0; i < 400; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      finalizedIds.push(id);
      seed.voice[id] = {
        job: {
          id,
          threadId,
          mode: "send",
          status: "completed",
          createdAt: 1000 + i,
          startedAt: 1000 + i,
          audioDurationMs: 1500,
          estimatedTotalSeconds: 2,
          error: null,
          transcript: `transcript ${i}`,
        },
        audioPath: join(config.stateDir, "voice", `${id}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        applied: i % 2 === 0 ? true : undefined,
        cancelled: i % 2 === 1 ? true : undefined,
        audioFingerprint: `fp-${i}`,
        ...(i < 5
          ? {
              sendInput: {
                input: `legacy ${i}`,
                images: [bigImage],
                clientMessageId: `voice:${id}`,
              },
            }
          : {}),
      };
      seed.voiceUploads[`upload-${i}`] = id;
    }
    await new DeliverySnapshot().write(statePath, seed);

    const engine = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await engine.initialize();

    // 1. Adding 1 active voice record must NOT stringify any of the 400 finalized records and writes only 1 record + 1 upload.
    const activeId = "11111111-1111-4111-8111-000000000001";
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const beforeAdd = { ...engine.stateStoreStats! };
    await engine.mutateVoice((voiceMap, uploadsMap) => {
      voiceMap[activeId] = {
        job: {
          id: activeId,
          threadId,
          mode: "send",
          status: "queued",
          createdAt: 9999,
          startedAt: null,
          audioDurationMs: 2000,
          estimatedTotalSeconds: 2,
          error: null,
        },
        audioPath: join(config.stateDir, "voice", `${activeId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        audioFingerprint: "fp-active",
      };
      uploadsMap["upload-active"] = activeId;
    });
    const addDelta = statsDelta(beforeAdd, engine.stateStoreStats!);
    expect(addDelta.transactions).toBe(1);
    expect(addDelta.voiceRowsWritten).toBe(2); // 1 voice record + 1 upload
    // Must only stringify the single active record, not the 400 finalized records!
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(2);
    stringifySpy.mockClear();

    // 2. Deleting sendInput on the 5 legacy finalized records (as initialize() does) MUST be detected and persisted.
    const beforeClean = { ...engine.stateStoreStats! };
    await engine.mutateVoice((voiceMap) => {
      for (const record of Object.values(voiceMap)) {
        if (record.applied || record.cancelled) delete record.sendInput;
      }
    });
    const cleanDelta = statsDelta(beforeClean, engine.stateStoreStats!);
    expect(cleanDelta.transactions).toBe(1);
    expect(cleanDelta.voiceRowsWritten).toBe(5); // ONLY the 5 mutated legacy records!
    // Only the 5 mutated records + 1 active record (non-finalized) are checked via JSON.stringify
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(6);
    stringifySpy.mockClear();

    // 3. Finalizing the active record and deleting its sendInput persists 1 row; a subsequent no-op saveVoice writes 0 rows and 0 JSON.stringify calls.
    const beforeFinalize = { ...engine.stateStoreStats! };
    await engine.mutateVoice((voiceMap) => {
      const rec = voiceMap[activeId]!;
      rec.applied = true;
      rec.job.status = "completed";
      delete rec.sendInput;
    });
    const finalizeDelta = statsDelta(beforeFinalize, engine.stateStoreStats!);
    expect(finalizeDelta.voiceRowsWritten).toBe(1);
    stringifySpy.mockClear();

    const beforeNoop = { ...engine.stateStoreStats! };
    await engine.mutateVoice(() => {
      // No changes at all
    });
    const noopDelta = statsDelta(beforeNoop, engine.stateStoreStats!);
    expect(noopDelta.transactions).toBe(0);
    expect(noopDelta.voiceRowsWritten).toBe(0);
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();

    // 4. Crash-reload directly from SQLite and verify cleaned sendInput + finalized active record survived.
    (engine as unknown as { stateStore?: { close(): void } }).stateStore?.close();
    const reopened = new Engine(config, () => new FakeAcp() as unknown as AcpClient, {
      pollRateLimits: false,
      pollModels: false,
    });
    await reopened.initialize();
    cleanups.push(() => reopened.close());
    expect(reopened.stateStoreStats?.sqliteLoads).toBe(1);
    for (let i = 0; i < 5; i++) {
      expect(reopened.data.voice?.[finalizedIds[i]!]?.sendInput).toBeUndefined();
      expect(reopened.data.voice?.[finalizedIds[i]!]?.audioFingerprint).toBe(`fp-${i}`);
    }
    expect(reopened.data.voice?.[activeId]?.applied).toBe(true);
    expect(reopened.data.voice?.[activeId]?.sendInput).toBeUndefined();
  });
});

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate ephemeral TCP port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

describe("Built dist/daemon.js bundle regression (node:sqlite)", () => {
  const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const daemonBundle = join(packageRoot, "dist", "daemon.js");
  const indexBundle = join(packageRoot, "dist", "index.js");

  it("keeps node:sqlite protocol in dist/daemon.js and boots a real isolated daemon through draining -> ready -> mutation -> SIGTERM export", async () => {
    if (!existsSync(daemonBundle) || !existsSync(indexBundle)) {
      await promisify(execFile)(
        process.platform === "win32" ? "npm.cmd" : "npm",
        ["run", "build"],
        { cwd: packageRoot, timeout: 60_000 },
      );
    }

    const daemonSource = await readFile(daemonBundle, "utf8");
    const indexSource = await readFile(indexBundle, "utf8");
    expect(daemonSource).toMatch(/from\s+["']node:sqlite["']/);
    expect(daemonSource).not.toMatch(/from\s+["']sqlite["']/);
    expect(indexSource).not.toMatch(/from\s+["']sqlite["']/);

    const root = await mkdtemp(join(tmpdir(), "gemininest-dist-daemon-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const runtimeDir = join(root, "run");
    const dataDir = join(root, "data");
    const homeDir = join(root, "home");
    for (const dir of [configDir, stateDir, runtimeDir, dataDir, homeDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }

    const token = "d".repeat(48);
    const tokenPath = join(configDir, "token");
    await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    await writeJsonAtomic(join(configDir, "connection.json"), {
      proxy: "http://unused.example:3128",
      authenticated: true,
    });

    const statePath = join(stateDir, "state.json");
    const seed = makeHeavyState(root, 2, 1);
    await new DeliverySnapshot().write(statePath, seed);
    const seedBytes = await readFile(statePath);
    const seedFp = await readLegacyFingerprint(statePath);

    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const stderrChunks: string[] = [];
    const child = spawn(process.execPath, [daemonBundle, "--tcp"], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        GEMININEST_CONFIG_DIR: configDir,
        GEMININEST_STATE_DIR: stateDir,
        GEMININEST_RUNTIME_DIR: runtimeDir,
        GEMININEST_DATA_DIR: dataDir,
        GEMININEST_HOST: "127.0.0.1",
        GEMININEST_PORT: String(port),
        GEMININEST_AGY_BIN: "/bin/true",
        GEMININEST_MANAGED_INSTALL: "0",
        GEMININEST_START_PAUSED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        child.once("exit", (code, signal) => {
          exitInfo = { code, signal };
          resolveExit(exitInfo);
        });
      },
    );
    cleanups.push(async () => {
      if (!exitInfo) {
        child.kill("SIGKILL");
        await exited;
      }
    });

    const requestJson = async (route: string, options?: { method?: string; body?: unknown }) => {
      const response = await fetch(`${baseUrl}/${route}`, {
        method: options?.method ?? "GET",
        headers: authHeaders,
        ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(5_000),
      });
      const json = await response.json();
      return { status: response.status, json };
    };

    // Wait for daemon HTTP server to become reachable in draining state.
    let health: any;
    await vi.waitFor(
      async () => {
        if (exitInfo) {
          throw new Error(
            `dist/daemon.js exited prematurely (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderrChunks.join("")}`,
          );
        }
        const res = await requestJson("health");
        expect(res.status).toBe(200);
        health = res.json;
        expect(health.status).toBe("ok");
        expect(health.recoveryState).toBe("draining");
      },
      { timeout: 15_000, interval: 100 },
    );

    // Verify state.sqlite was created and v1 state.json remained untouched while draining.
    expect(existsSync(join(stateDir, STATE_DB_NAME))).toBe(true);
    expect(await readFile(statePath)).toEqual(seedBytes);
    expect(fingerprintsEqual(await readLegacyFingerprint(statePath), seedFp)).toBe(true);

    // Resume accepting work -> transitions to recoveryState: "ready".
    const resume = await requestJson("internal/restart/resume", { method: "POST", body: {} });
    expect(resume.status).toBe(200);
    expect(resume.json).toEqual({ resumed: true });

    const readyHealth = await requestJson("health");
    expect(readyHealth.status).toBe(200);
    expect(readyHealth.json.recoveryState).toBe("ready");

    const summary = await requestJson("summary");
    expect(summary.status).toBe(200);
    expect(summary.json.threadCount).toBe(2);

    // Apply a persistent mutation through the HTTP API.
    const langUpdate = await requestJson("settings/ui-language", {
      method: "PUT",
      body: { language: "en" },
    });
    expect(langUpdate.status).toBe(200);
    expect(langUpdate.json).toEqual({ language: "en" });

    // Graceful shutdown via SIGTERM must exit cleanly with code 0 and export updated v1 state.json.
    child.kill("SIGTERM");
    const exitResult = await Promise.race([
      exited,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for dist/daemon.js SIGTERM exit")),
          15_000,
        ),
      ),
    ]);
    expect(exitResult.code, `stderr: ${stderrChunks.join("")}`).toBe(0);
    expect(stderrChunks.join("")).not.toContain("ERR_MODULE_NOT_FOUND");

    const exported = await DeliverySnapshot.read(statePath);
    expect(exported).toBeDefined();
    expect(exported!.language).toBe("en");
    expect(exported!.uiLanguage).toBe("en");
    expect(Object.keys(exported!.threads)).toHaveLength(2);
  }, 30_000);
});
