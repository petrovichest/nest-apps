import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULE_TOOL_NAMES,
  SCHEDULED_TASK_MAX_RUNS,
  SCHEDULED_TASK_MEMORY_MAX_BYTES,
  type KanbanProvider,
  type ScheduledTask,
  type ScheduledTaskProposalResponse,
  type ScheduledTasksResponse,
  type ThreadSummary,
} from "@codexnest/protocol";
import {
  computeNextRunAt,
  nextCronOccurrence,
  parseCronExpression,
  validateScheduleSpec,
} from "./schedules-cron.js";
import { registerScheduleRoutes } from "./schedule-routes.js";
import { ScheduledTaskService } from "./schedules-service.js";
import { KanbanService, type KanbanLaunch, type KanbanProviderAdapter } from "./service.js";
import { registerSessionMessaging } from "./session-messaging.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe("cron parser and timezone calculations", () => {
  it("parses wildcards, steps, ranges, lists, named months/weekdays, and 0/7 Sunday", () => {
    const parsed = parseCronExpression("*/15 9-17 1,15 JAN-MAR MON-FRI");
    expect([...parsed.minutes]).toEqual([0, 15, 30, 45]);
    expect([...parsed.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...parsed.daysOfMonth]).toEqual([1, 15]);
    expect([...parsed.months]).toEqual([1, 2, 3]);
    expect([...parsed.daysOfWeek]).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.domWildcard).toBe(false);
    expect(parsed.dowWildcard).toBe(false);

    const sundaySeven = parseCronExpression("0 12 * * 7");
    expect([...sundaySeven.daysOfWeek]).toEqual([0]);

    const friToSun = parseCronExpression("0 12 * * FRI-SUN");
    expect([...friToSun.daysOfWeek].sort()).toEqual([0, 5, 6]);

    const numRangeSeven = parseCronExpression("0 12 * * 5-7");
    expect([...numRangeSeven.daysOfWeek].sort()).toEqual([0, 5, 6]);

    const offsetStep = parseCronExpression("5/20 * * * *");
    expect([...offsetStep.minutes]).toEqual([5, 25, 45]);
  });

  it("computes next occurrence across IANA timezones, DST transitions, and leap years", () => {
    // 2026-06-01 06:00 UTC is 09:00 Europe/Moscow (UTC+3)
    const afterUtc = Date.parse("2026-06-01T05:30:00Z");
    const moscow = nextCronOccurrence("0 9 * * *", afterUtc, "Europe/Moscow");
    expect(moscow).toBe(Date.parse("2026-06-01T06:00:00Z"));

    // America/New_York spring forward on 2026-03-08 (02:00 -> 03:00):
    // 03:30 EDT = 07:30 UTC
    const beforeSpringForward = Date.parse("2026-03-08T06:00:00Z"); // 01:00 EST
    const afterSpring = nextCronOccurrence("30 3 * * *", beforeSpringForward, "America/New_York");
    expect(afterSpring).toBe(Date.parse("2026-03-08T07:30:00Z"));

    // Standard Vixie OR semantics when both DOM and DOW are restricted:
    // 2026-06-01 is Monday. "0 10 15 * 1" should match Monday June 1 at 10:00 UTC (DOW match)
    // before June 15 (DOM match).
    const domOrDow = nextCronOccurrence("0 10 15 * 1", Date.parse("2026-06-01T09:00:00Z"), "UTC");
    expect(domOrDow).toBe(Date.parse("2026-06-01T10:00:00Z"));

    // Leap day Feb 29 (2028 is a leap year)
    const leap = nextCronOccurrence("0 0 29 2 *", Date.parse("2026-03-01T00:00:00Z"), "UTC");
    expect(leap).toBe(Date.parse("2028-02-29T00:00:00Z"));
  });

  it("rejects invalid cron expressions, impossible dates, and invalid timezones", () => {
    expect(() => parseCronExpression("* * * *")).toThrow();
    expect(() => parseCronExpression("60 * * * *")).toThrow();
    expect(() => parseCronExpression("*/0 * * * *")).toThrow();
    expect(() => parseCronExpression("10-5 * * * *")).toThrow();
    expect(() =>
      validateScheduleSpec({ kind: "cron", expression: "0 0 31 2 *", timezone: "UTC" }),
    ).toThrow(/no valid upcoming occurrence/i);
    expect(() =>
      validateScheduleSpec({ kind: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" }),
    ).toThrow(/Invalid IANA timezone/i);
    expect(() => validateScheduleSpec({ kind: "interval", everyMinutes: 0 })).toThrow();
    expect(() => validateScheduleSpec({ kind: "interval", everyMinutes: 43_201 })).toThrow();
    expect(() => validateScheduleSpec({ kind: "once", runAt: -1 })).toThrow();
  });

  it("computes nextRunAt for once and interval specs and converts delayMinutes to runAt", () => {
    const now = Date.parse("2026-06-01T10:00:00Z");
    expect(computeNextRunAt({ kind: "once", runAt: now + 5_000 }, now)).toBe(now + 5_000);
    expect(computeNextRunAt({ kind: "interval", everyMinutes: 30 }, now)).toBe(now + 30 * 60_000);

    expect(validateScheduleSpec({ kind: "once", delayMinutes: 1440 }, now)).toEqual({
      kind: "once",
      runAt: now + 1440 * 60_000,
    });
    expect(() =>
      validateScheduleSpec({ kind: "once", runAt: now + 60_000, delayMinutes: 5 }, now),
    ).toThrow(/not both/i);
    expect(() => validateScheduleSpec({ kind: "once", delayMinutes: 0 }, now)).toThrow();
    expect(() => validateScheduleSpec({ kind: "once", delayMinutes: 525_601 }, now)).toThrow();
  });
});

type FakeThread = {
  id: string;
  projectId: string;
  cwd: string;
  title?: string;
  prompt: string;
  settings?: KanbanLaunch["settings"];
  state: string;
  currentTurnId?: string | null;
  queuedMessageCount?: number;
  archived?: boolean;
  standalone?: boolean;
  updatedAt?: number;
  answer: string | null;
};

type ResumedCall = {
  id: string;
  threadId: string;
  prompt: string;
  clientMessageId?: string;
  automatic?: boolean;
};

async function createScheduleFixture(provider: KanbanProvider = "codex", sharedDir?: string) {
  const root = sharedDir ?? (await mkdtemp(join(tmpdir(), "nest-schedules-test-")));
  if (!sharedDir) {
    cleanups.push(() => rm(root, { recursive: true, force: true }));
  }
  const projectDir = join(root, "project-a");
  const otherProjectDir = join(root, "project-b");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(projectDir, { recursive: true });
  await mkdir(otherProjectDir, { recursive: true });
  const projectPath = await realpath(projectDir);
  const otherProjectPath = await realpath(otherProjectDir);

  let currentTime = Date.parse("2026-06-01T10:00:00Z");
  let available = true;
  let seq = 0;
  const launched: FakeThread[] = [];
  const resumed: ResumedCall[] = [];
  const unarchived: string[] = [];
  const threadsById = new Map<string, FakeThread>();

  const projects = [
    {
      id: "proj-a",
      displayName: "Project A",
      path: projectPath,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "proj-b",
      displayName: "Project B",
      path: otherProjectPath,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];

  const adapter: KanbanProviderAdapter = {
    models: () => [
      {
        id: "model-fast",
        displayName: "Fast Model",
        description: "",
        isDefault: true,
        defaultReasoningEffort: "medium",
        reasoningEfforts: [{ value: "medium", description: "Medium" }],
      },
    ],
    projects: () => projects,
    listSessions: () =>
      [...threadsById.values()].map((t) => ({
        id: t.id,
        title: t.title ?? t.id,
        projectId: t.projectId,
        cwd: t.cwd,
        archived: Boolean(t.archived),
        updatedAt: t.updatedAt ?? currentTime,
        relation:
          t.standalone === false
            ? ({
                kind: "subagent",
                sessionId: t.id,
                parentThreadId: "parent",
                nickname: null,
                role: null,
              } as const)
            : ({ kind: "session", sessionId: t.id } as const),
        standalone: t.standalone ?? true,
      })),
    available: () => available,
    async launch(job, beforePublish) {
      seq += 1;
      const id = `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const record: FakeThread = {
        id,
        projectId: projects.find((p) => p.path === job.projectPath)?.id ?? "proj-a",
        cwd: job.cwd,
        title: job.title,
        prompt: job.prompt,
        settings: job.settings,
        state: "running",
        currentTurnId: "turn-1",
        queuedMessageCount: 0,
        archived: false,
        standalone: true,
        updatedAt: currentTime,
        answer: null,
      };
      threadsById.set(id, record);
      launched.push(record);
      beforePublish?.(id);
      return { threadId: id, sessionUrl: `/threads/${id}` };
    },
    async resume(job) {
      resumed.push({
        id: job.id,
        threadId: job.threadId,
        prompt: job.prompt,
        clientMessageId: job.clientMessageId,
        automatic: job.automatic,
      });
      const target = threadsById.get(job.threadId);
      if (!target) throw new Error("Session not found");
      if (target.state === "running") {
        target.queuedMessageCount = (target.queuedMessageCount ?? 0) + 1;
      } else {
        target.state = "running";
        target.currentTurnId = `turn-${resumed.length}`;
      }
      target.updatedAt = currentTime;
    },
    async unarchive(id) {
      const target = threadsById.get(id);
      if (target && target.archived) {
        target.archived = false;
        unarchived.push(id);
      }
    },
    threadSummary: (id) => {
      const t = threadsById.get(id);
      if (!t) return undefined;
      return {
        id: t.id,
        title: t.title ?? t.id,
        projectId: t.projectId,
        cwd: t.cwd,
        state: t.state,
        currentTurnId:
          t.currentTurnId !== undefined ? t.currentTurnId : t.state === "running" ? "turn-1" : null,
        queuedMessageCount: t.queuedMessageCount ?? 0,
        archived: Boolean(t.archived),
        relation:
          t.standalone === false
            ? {
                kind: "subagent",
                sessionId: t.id,
                parentThreadId: "parent",
                nickname: null,
                role: null,
              }
            : { kind: "session", sessionId: t.id },
        unread: false,
        unseen: false,
        updatedAt: t.updatedAt ?? currentTime,
      } as unknown as ThreadSummary;
    },
    threadState: (id) => threadsById.get(id)?.state ?? null,
    readAnswer: async (id) => threadsById.get(id)?.answer ?? null,
  };

  const kanban = new KanbanService({
    provider,
    adapter,
    dataDir: join(root, "kanban"),
  });
  await kanban.initialize();
  cleanups.push(() => kanban.close());

  const schedules = new ScheduledTaskService({
    provider,
    kanban,
    dataDir: join(root, "schedules"),
    tickIntervalMs: 0,
    missedGraceMs: 60_000,
    now: () => currentTime,
  });
  await schedules.initialize();
  cleanups.push(() => schedules.close());

  return {
    root,
    projectPath,
    otherProjectPath,
    projects,
    kanban,
    schedules,
    launched,
    resumed,
    unarchived,
    threadsById,
    setNow: (ms: number) => {
      currentTime = ms;
    },
    getNow: () => currentTime,
    setAvailable: (value: boolean) => {
      available = value;
    },
  };
}

describe("ScheduledTaskService", () => {
  it("runs a once task on time, disables it after launch, tracks completion, and never creates a Kanban card", async () => {
    const f = await createScheduleFixture("codex");
    const runAt = f.getNow() + 30_000;
    const task = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Daily report",
      prompt: "Generate the report.",
      schedule: { kind: "once", runAt },
      assignee: {
        kind: "session",
        settings: { collaborationMode: "default", model: "model-fast" },
      },
      memory: "Previous cursor: #42",
    });

    expect(task.missedPolicy).toBe("catch_up_once");
    expect(task.notificationPolicy).toBe("attention");
    expect(task.nextRunAt).toBe(runAt);
    expect(task.enabled).toBe(true);

    // Before runAt: should not launch
    await f.schedules.tick();
    expect(f.launched).toHaveLength(0);

    // At runAt: launches once and disables
    f.setNow(runAt);
    await f.schedules.tick();
    expect(f.launched).toHaveLength(1);
    const thread = f.launched[0]!;
    expect(thread.title).toBe("Daily report");
    expect(thread.settings?.model).toBe("model-fast");
    expect(thread.prompt).toContain("[Запуск задачи по расписанию]");
    expect(thread.prompt).toContain("schedule_memory_update");
    expect(thread.prompt).toContain("Previous cursor: #42");
    expect(thread.prompt).toContain("Generate the report.");

    // Thread summary has scheduledRun, no workerSession, and board has 0 cards
    expect(f.schedules.scheduledRunSummary(thread.id)).toEqual({
      scheduledRun: {
        scheduleId: task.id,
        scheduleName: "Daily report",
        runId: expect.any(String),
      },
    });
    expect(f.kanban.workerSummary(thread.id)).toEqual({});
    const board = await f.kanban.read(f.projectPath);
    expect(board.cards).toHaveLength(0);

    const runningTask = await f.schedules.getTask(task.id);
    expect(runningTask.enabled).toBe(false);
    expect(runningTask.completedAt).toBe(runAt);
    expect(runningTask.nextRunAt).toBeNull();
    expect(runningTask.runningRunId).toBe(runningTask.runs[0]!.id);
    expect(runningTask.runs[0]!.status).toBe("running");

    // Complete the session and notify
    thread.state = "completed";
    thread.answer = "Report sent successfully.";
    f.setNow(runAt + 10_000);
    await f.schedules.notifyThread(thread.id, "completed");

    const finished = await f.schedules.getTask(task.id);
    expect(finished.runningRunId).toBeNull();
    expect(finished.lastRunStatus).toBe("completed");
    expect(finished.runs[0]).toMatchObject({
      status: "completed",
      finishedAt: runAt + 10_000,
      summary: "Report sent successfully.",
      error: null,
    });

    // Ticking again never relaunches
    f.setNow(runAt + 120_000);
    await f.schedules.tick();
    expect(f.launched).toHaveLength(1);
  });

  it("honors missedPolicy (skip vs catch_up_once) for interval and once tasks", async () => {
    const f = await createScheduleFixture("claude");
    const start = f.getNow();

    const skipInterval = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Skip interval",
      prompt: "Check logs",
      schedule: { kind: "interval", everyMinutes: 10 },
    });
    expect(skipInterval.missedPolicy).toBe("skip");

    const catchUpInterval = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Catch up interval",
      prompt: "Sync state",
      schedule: { kind: "interval", everyMinutes: 10 },
      missedPolicy: "catch_up_once",
    });

    const skipOnce = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Skip once",
      prompt: "Expired reminder",
      schedule: { kind: "once", runAt: start + 10 * 60_000 },
      missedPolicy: "skip",
    });

    // Simulate server being offline for 30 minutes (past 60s missedGraceMs)
    const late = start + 30 * 60_000;
    f.setNow(late);
    await f.schedules.tick();

    // Only catchUpInterval should have launched
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]!.title).toBe("Catch up interval");

    const afterSkip = await f.schedules.getTask(skipInterval.id);
    expect(afterSkip.runs[0]!.status).toBe("skipped");
    expect(afterSkip.nextRunAt).toBe(late + 10 * 60_000);

    const afterCatchUp = await f.schedules.getTask(catchUpInterval.id);
    expect(afterCatchUp.runs[0]!.trigger).toBe("catch_up");
    expect(afterCatchUp.runs[0]!.status).toBe("running");
    expect(afterCatchUp.nextRunAt).toBe(late + 10 * 60_000);

    const afterSkipOnce = await f.schedules.getTask(skipOnce.id);
    expect(afterSkipOnce.enabled).toBe(false);
    expect(afterSkipOnce.nextRunAt).toBeNull();
    expect(afterSkipOnce.runs[0]!.status).toBe("skipped");
  });

  it("prevents overlapping runs while previous session is still active and includes recent runs in next prompt", async () => {
    const f = await createScheduleFixture("gemini");
    const start = f.getNow();
    const task = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Watchdog",
      prompt: "Verify health",
      schedule: { kind: "interval", everyMinutes: 5 },
    });

    // First tick at +5m -> launches
    f.setNow(start + 5 * 60_000);
    await f.schedules.tick();
    expect(f.launched).toHaveLength(1);
    const firstThread = f.launched[0]!;

    // Second tick at +10m while first is still running -> skipped overlap
    f.setNow(start + 10 * 60_000);
    await f.schedules.tick();
    expect(f.launched).toHaveLength(1);

    const overlapped = await f.schedules.getTask(task.id);
    expect(overlapped.runningRunId).not.toBeNull();
    expect(overlapped.runs).toHaveLength(2);
    expect(overlapped.runs[0]!.status).toBe("skipped");
    expect(overlapped.runs[0]!.error).toMatch(/still active/i);
    expect(overlapped.runs[1]!.status).toBe("running");
    expect(overlapped.nextRunAt).toBe(start + 15 * 60_000);

    // Finish first run
    firstThread.state = "completed";
    firstThread.answer = "All green.";
    await f.schedules.notifyThread(firstThread.id, "completed");

    // Third tick at +15m -> launches second run with recent run summary in prompt
    f.setNow(start + 15 * 60_000);
    await f.schedules.tick();
    expect(f.launched).toHaveLength(2);
    expect(f.launched[1]!.prompt).toContain("## Последние запуски");
    expect(f.launched[1]!.prompt).toContain("All green.");
  });

  it("launches worker-assigned tasks using WorkerStore profile/settings without creating a Kanban card", async () => {
    const f = await createScheduleFixture("codex");
    const projectKey = await f.kanban.workers.projectKey(f.projectPath);
    const worker = await f.kanban.workers.create(
      {
        name: "Nightly QA",
        role: "Automated test runner",
        instructions: "Always summarize failing suites.",
        settings: { codex: { collaborationMode: "default", model: "model-fast" } },
      },
      projectKey,
    );

    const task = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Nightly suite",
      prompt: "Run smoke checks",
      schedule: { kind: "interval", everyMinutes: 60 },
      assignee: { kind: "worker", workerId: worker.id },
    });

    const ran = await f.schedules.runNow(task.id);
    expect(f.launched).toHaveLength(1);
    const thread = f.launched[0]!;
    expect(thread.prompt).toContain("Nightly QA");
    expect(thread.prompt).toContain("Always summarize failing suites.");
    expect(thread.prompt).toContain("Run smoke checks");
    expect(thread.settings?.model).toBe("model-fast");

    // Both workerSession and scheduledRun are present; Kanban board remains empty
    expect(f.kanban.workerSummary(thread.id).workerSession).toMatchObject({
      name: "Nightly QA",
      workerId: worker.id,
    });
    expect(f.schedules.scheduledRunSummary(thread.id).scheduledRun).toMatchObject({
      scheduleId: task.id,
      scheduleName: "Nightly suite",
    });
    expect(ran.runs[0]!.workerId).toBe(worker.id);
    expect((await f.kanban.read(f.projectPath)).cards).toHaveLength(0);
  });

  it("supports cross-app transfer, provider isolation, and 409 on manual run in another app", async () => {
    const codex = await createScheduleFixture("codex");
    const claude = await createScheduleFixture("claude", codex.root);

    const task = await codex.schedules.createTask({
      projectPath: codex.projectPath,
      name: "Cross-app job",
      prompt: "Sync data",
      schedule: { kind: "interval", everyMinutes: 15 },
      assignee: {
        kind: "session",
        settings: { collaborationMode: "default", model: "model-fast" },
      },
    });

    // Claude cannot run a Codex-owned task directly
    await expect(claude.schedules.runNow(task.id)).rejects.toMatchObject({
      code: "provider_mismatch",
      status: 409,
    });

    // Claude ticks do not touch Codex-owned tasks
    claude.setNow(codex.getNow() + 15 * 60_000);
    await claude.schedules.tick();
    expect(claude.launched).toHaveLength(0);

    // Transfer task to Claude with new session settings
    const transferred = await claude.schedules.transferTask(task.id, {
      assignee: {
        kind: "session",
        settings: { collaborationMode: "default", model: "model-fast" },
      },
    });
    expect(transferred.provider).toBe("claude");

    // Now Claude can run it immediately
    const ran = await claude.schedules.runNow(task.id);
    expect(ran.runs[0]!.provider).toBe("claude");
    expect(claude.launched).toHaveLength(1);
  });

  it("caps run history at SCHEDULED_TASK_MAX_RUNS (50)", async () => {
    const f = await createScheduleFixture("open");
    const task = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Frequent",
      prompt: "Ping",
      schedule: { kind: "interval", everyMinutes: 1 },
    });

    for (let i = 0; i < SCHEDULED_TASK_MAX_RUNS + 5; i += 1) {
      f.setNow(f.getNow() + 60_000);
      await f.schedules.runNow(task.id);
      const thread = f.launched.at(-1)!;
      thread.state = "completed";
      thread.answer = `Run #${i + 1}`;
      await f.schedules.notifyThread(thread.id, "completed");
    }

    const updated = await f.schedules.getTask(task.id);
    expect(updated.runs).toHaveLength(SCHEDULED_TASK_MAX_RUNS);
    expect(updated.runs[0]!.summary).toBe(`Run #${SCHEDULED_TASK_MAX_RUNS + 5}`);
  });

  it("supports direct memory updates (replace/append/patch) without confirmation and enforces 64 KB limit", async () => {
    const f = await createScheduleFixture("codex");
    const task = await f.schedules.createTask({
      projectPath: f.projectPath,
      name: "Stateful monitor",
      prompt: "Check feed",
      schedule: { kind: "interval", everyMinutes: 30 },
    });

    const ran = await f.schedules.runNow(task.id);
    const runThreadId = ran.runs[0]!.threadId!;

    // Omit scheduleId: automatically resolves current scheduled run
    await f.schedules.callTool(runThreadId, "schedule_memory_update", {
      mode: "replace",
      content: "# State\n- lastId: 100",
    });
    expect((await f.schedules.getTask(task.id)).memory).toBe("# State\n- lastId: 100");

    await f.schedules.callTool(runThreadId, "schedule_memory_update", {
      mode: "append",
      content: "- notes: ok",
    });
    expect((await f.schedules.getTask(task.id)).memory).toBe(
      "# State\n- lastId: 100\n\n- notes: ok",
    );

    await f.schedules.callTool(runThreadId, "schedule_memory_update", {
      mode: "patch",
      oldText: "lastId: 100",
      content: "lastId: 205",
    });
    expect((await f.schedules.getTask(task.id)).memory).toBe(
      "# State\n- lastId: 205\n\n- notes: ok",
    );

    // Reject missing or ambiguous patch target
    await expect(
      f.schedules.callTool(runThreadId, "schedule_memory_update", {
        mode: "patch",
        oldText: "missing",
        content: "x",
      }),
    ).rejects.toMatchObject({ code: "memory_not_found" });

    // Reject exceeding 64 KB UTF-8 limit
    const oversized = "а".repeat(SCHEDULED_TASK_MEMORY_MAX_BYTES); // 2 bytes each > 65536
    await expect(
      f.schedules.callTool(runThreadId, "schedule_memory_update", {
        mode: "replace",
        content: oversized,
      }),
    ).rejects.toMatchObject({ code: "memory_too_large" });

    // Reject updating a task from another project
    const otherTask = await f.schedules.createTask({
      projectPath: f.otherProjectPath,
      name: "Other project task",
      prompt: "Other",
      schedule: { kind: "interval", everyMinutes: 60 },
    });
    await expect(
      f.schedules.callTool(runThreadId, "schedule_memory_update", {
        scheduleId: otherTask.id,
        mode: "replace",
        content: "forbidden",
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("Schedule REST routes and MCP tools", () => {
  async function startHttp(provider: KanbanProvider) {
    const f = await createScheduleFixture(provider);
    const app: FastifyInstance = Fastify();
    cleanups.push(() => app.close());

    registerScheduleRoutes(app, f.schedules, {
      provider,
      projectPath: (id) => {
        const found = f.projects.find((p) => p.id === id);
        if (!found) throw new Error("Project not found");
        return found.path;
      },
      projects: () => f.projects,
    });

    const callerThreadId = "20000000-0000-4000-8000-000000000001";
    const messaging = registerSessionMessaging(app, {
      provider,
      port: 0,
      credential: `test-${provider}`,
      thread: (id) =>
        id === callerThreadId || f.threadsById.has(id)
          ? {
              archived: false,
              currentTurnId: "turn-1",
              relation: { kind: "session", sessionId: "" },
              projectId: "proj-a",
              cwd: f.projectPath,
            }
          : undefined,
      enqueue: async () => undefined,
      scheduleTools: {
        callTool: (threadId, toolName, args) =>
          f.schedules.callTool(
            threadId,
            toolName,
            args,
            threadId === callerThreadId ? f.projectPath : undefined,
          ),
      },
    });
    await app.ready();
    return { ...f, app, messaging, callerThreadId };
  }

  it("handles full REST lifecycle, proposals approve/reject, memory PATCH, and cross-app sessionUrl", async () => {
    vi.stubEnv("KANBAN_CLAUDE_URL", "https://claude.example.test");
    const h = await startHttp("codex");

    // Create via POST
    const createdRes = await h.app.inject({
      method: "POST",
      url: "/api/v1/schedules",
      payload: {
        projectId: "proj-a",
        name: "Morning check",
        prompt: "Check CI",
        schedule: { kind: "cron", expression: "0 9 * * MON-FRI", timezone: "UTC" },
      },
    });
    expect(createdRes.statusCode, createdRes.body).toBe(201);
    const created = createdRes.json<ScheduledTask>();
    expect(created.provider).toBe("codex");

    // List with projectId filter
    const listRes = await h.app.inject({
      method: "GET",
      url: "/api/v1/schedules?projectId=proj-a",
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<ScheduledTasksResponse>();
    expect(listed.provider).toBe("codex");
    expect(listed.tasks).toHaveLength(1);
    expect(listed.projects.some((p) => p.projectId === "proj-a")).toBe(true);

    // Update memory directly via PATCH
    const memRes = await h.app.inject({
      method: "PATCH",
      url: `/api/v1/schedules/${created.id}/memory`,
      payload: { memory: "Manual note" },
    });
    expect(memRes.statusCode).toBe(200);
    expect(memRes.json<ScheduledTask>().memory).toBe("Manual note");

    // Simulate a run created by Claude to verify cross-app sessionUrl rewriting
    await h.schedules.store.update((tasks) => {
      tasks[created.id]!.runs.unshift({
        id: "run-claude-1",
        scheduleId: created.id,
        provider: "claude",
        threadId: "claude-thread-1",
        sessionUrl: "/threads/claude-thread-1",
        status: "completed",
        trigger: "schedule",
        startedAt: 1000,
        finishedAt: 2000,
        summary: "Done in Claude",
        error: null,
      });
    });

    const gotRes = await h.app.inject({ method: "GET", url: `/api/v1/schedules/${created.id}` });
    expect(gotRes.json<ScheduledTask>().runs[0]!.sessionUrl).toBe(
      "https://claude.example.test/threads/claude-thread-1",
    );

    // Proposals via MCP -> approve with override -> reject another
    const { url, headers } = h.messaging.mcp(h.callerThreadId);
    const mcpPath = new URL(url).pathname;

    const proposeCreate = await h.app.inject({
      method: "POST",
      url: mcpPath,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "schedule_propose_create",
          arguments: {
            name: "Proposed job",
            prompt: "Run audit",
            schedule: { kind: "interval", everyMinutes: 120 },
            reason: "Keep deps healthy",
          },
        },
      },
    });
    const proposePayload = JSON.parse(proposeCreate.json().result.content[0].text) as {
      proposalId: string;
      approvalUrl: string;
    };
    expect(proposePayload.approvalUrl).toBe(`/schedules?proposal=${proposePayload.proposalId}`);

    const proposalGet = await h.app.inject({
      method: "GET",
      url: `/api/v1/schedules/proposals/${proposePayload.proposalId}`,
    });
    expect(proposalGet.statusCode).toBe(200);
    expect(proposalGet.json<ScheduledTaskProposalResponse>().proposal.action).toBe("create");

    // Approve with user override on name
    const approveRes = await h.app.inject({
      method: "POST",
      url: `/api/v1/schedules/proposals/${proposePayload.proposalId}/approve`,
      payload: { name: "Approved custom name" },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);
    const approvedTask = approveRes.json<{ action: string; task: ScheduledTask }>().task;
    expect(approvedTask.name).toBe("Approved custom name");

    // Proposal is deleted after approval
    expect(
      (
        await h.app.inject({
          method: "GET",
          url: `/api/v1/schedules/proposals/${proposePayload.proposalId}`,
        })
      ).statusCode,
    ).toBe(404);

    // Update proposal + revision conflict check
    const proposeUpdate = await h.app.inject({
      method: "POST",
      url: mcpPath,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "schedule_propose_update",
          arguments: { scheduleId: approvedTask.id, prompt: "Updated audit" },
        },
      },
    });
    const updateProposalId = (
      JSON.parse(proposeUpdate.json().result.content[0].text) as { proposalId: string }
    ).proposalId;

    const updateProposalGet = await h.app.inject({
      method: "GET",
      url: `/api/v1/schedules/proposals/${updateProposalId}`,
    });
    expect(updateProposalGet.json<ScheduledTaskProposalResponse>().targetTask?.id).toBe(
      approvedTask.id,
    );

    const approveUpdate = await h.app.inject({
      method: "POST",
      url: `/api/v1/schedules/proposals/${updateProposalId}/approve`,
      payload: {},
    });
    expect(approveUpdate.statusCode).toBe(200);
    expect(approveUpdate.json<{ task: ScheduledTask }>().task.prompt).toBe("Updated audit");

    // Delete proposal -> reject
    const proposeDelete = await h.app.inject({
      method: "POST",
      url: mcpPath,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "schedule_propose_delete",
          arguments: { scheduleId: approvedTask.id, reason: "No longer needed" },
        },
      },
    });
    const deleteProposalId = (
      JSON.parse(proposeDelete.json().result.content[0].text) as { proposalId: string }
    ).proposalId;

    const rejectRes = await h.app.inject({
      method: "POST",
      url: `/api/v1/schedules/proposals/${deleteProposalId}/reject`,
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(
      (await h.app.inject({ method: "GET", url: `/api/v1/schedules/${approvedTask.id}` }))
        .statusCode,
    ).toBe(200);

    // Delete via DELETE endpoint
    const delRes = await h.app.inject({
      method: "DELETE",
      url: `/api/v1/schedules/${approvedTask.id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(
      (await h.app.inject({ method: "GET", url: `/api/v1/schedules/${approvedTask.id}` }))
        .statusCode,
    ).toBe(404);
  });

  it("exposes all schedule tools via MCP with antigravity/alwaysLoad metadata on GeminiNest", async () => {
    const gemini = await startHttp("gemini");
    const { url, headers } = gemini.messaging.mcp(gemini.callerThreadId);
    const listed = await gemini.app.inject({
      method: "POST",
      url: new URL(url).pathname,
      headers,
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(listed.statusCode).toBe(200);
    const tools = listed.json().result.tools as Array<{ name: string; _meta?: unknown }>;
    expect(tools[0]!.name).toBe("send_message");
    const names = tools.map((t) => t.name);
    for (const expected of SCHEDULE_TOOL_NAMES) {
      expect(names).toContain(expected);
      const tool = tools.find((t) => t.name === expected)!;
      expect(tool._meta).toEqual({ "antigravity/alwaysLoad": true });
    }

    // Call schedule_list via MCP
    const listCall = await gemini.app.inject({
      method: "POST",
      url: new URL(url).pathname,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "schedule_list", arguments: {} },
      },
    });
    expect(listCall.statusCode).toBe(200);
    const body = JSON.parse(listCall.json().result.content[0].text) as {
      provider: string;
      tasks: unknown[];
      models: unknown[];
    };
    expect(body.provider).toBe("gemini");
    expect(body.tasks).toEqual([]);
    expect(body.models).toHaveLength(1);
  });

  it("supports existing_session delivery, auto-unarchive across re-archives, busy queue tracking, missing target error, and self-schedule tools", async () => {
    vi.stubEnv("KANBAN_CLAUDE_URL", "https://claude.example.test");
    const h = await startHttp("codex");
    const chatId = h.callerThreadId;
    const otherChatId = "20000000-0000-4000-8000-000000000002";
    const subagentId = "20000000-0000-4000-8000-000000000003";

    h.threadsById.set(chatId, {
      id: chatId,
      projectId: "proj-a",
      cwd: h.projectPath,
      title: "My active chat",
      prompt: "",
      state: "idle",
      currentTurnId: null,
      queuedMessageCount: 0,
      archived: false,
      standalone: true,
      updatedAt: h.getNow(),
      answer: null,
    });
    h.threadsById.set(otherChatId, {
      id: otherChatId,
      projectId: "proj-a",
      cwd: h.projectPath,
      title: "Archived peer chat",
      prompt: "",
      state: "completed",
      currentTurnId: null,
      queuedMessageCount: 0,
      archived: true,
      standalone: true,
      updatedAt: h.getNow() - 1000,
      answer: null,
    });
    h.threadsById.set(subagentId, {
      id: subagentId,
      projectId: "proj-a",
      cwd: h.projectPath,
      title: "Subagent",
      prompt: "",
      state: "idle",
      archived: false,
      standalone: false,
      updatedAt: h.getNow(),
      answer: null,
    });

    // 1. schedule_self_create with delayMinutes creates directly WITHOUT proposal
    const selfCreated = (await h.schedules.callTool(chatId, "schedule_self_create", {
      name: "Check tomorrow",
      prompt: "Check deployment metrics",
      schedule: { kind: "once", delayMinutes: 60 },
      memory: "Baseline latency: 120ms",
    })) as { created: boolean; task: ScheduledTask; scheduleUrl: string };
    expect(selfCreated.created).toBe(true);
    expect(selfCreated.scheduleUrl).toBe(`/schedules?task=${selfCreated.task.id}`);
    expect(selfCreated.task.schedule).toEqual({
      kind: "once",
      runAt: h.getNow() + 60 * 60_000,
    });
    expect(selfCreated.task.assignee).toEqual({
      kind: "existing_session",
      threadId: chatId,
      threadTitle: "My active chat",
    });

    // 2. schedule_propose_create targeting current session ALSO creates directly without proposal
    const selfViaPropose = (await h.schedules.callTool(chatId, "schedule_propose_create", {
      name: "Recurring self check",
      prompt: "Poll API health",
      schedule: { kind: "interval", everyMinutes: 10 },
      assignee: { kind: "existing_session" },
    })) as { created: boolean; task: ScheduledTask; scheduleUrl: string };
    expect(selfViaPropose.created).toBe(true);
    expect(selfViaPropose.task.assignee).toEqual({
      kind: "existing_session",
      threadId: chatId,
      threadTitle: "My active chat",
    });

    // 3. schedule_propose_create targeting ANOTHER session still creates a proposal
    const foreignProposal = (await h.schedules.callTool(chatId, "schedule_propose_create", {
      name: "Ping peer session",
      prompt: "Wake up peer",
      schedule: { kind: "interval", everyMinutes: 15 },
      assignee: { kind: "existing_session", threadId: otherChatId },
    })) as { proposalId: string; approvalUrl: string };
    expect(foreignProposal.approvalUrl).toBe(`/schedules?proposal=${foreignProposal.proposalId}`);

    const approvedForeign = await h.schedules.approveProposal(foreignProposal.proposalId);
    expect(approvedForeign.action).toBe("create");
    const foreignTask = (approvedForeign as { action: "create"; task: ScheduledTask }).task;
    expect(foreignTask.assignee).toEqual({
      kind: "existing_session",
      threadId: otherChatId,
      threadTitle: "Archived peer chat",
    });

    // 4. schedule_self_update & schedule_self_delete refuse foreign/other-session tasks
    await expect(
      h.schedules.callTool(chatId, "schedule_self_update", {
        scheduleId: foreignTask.id,
        enabled: false,
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      h.schedules.callTool(chatId, "schedule_self_delete", {
        scheduleId: foreignTask.id,
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // Refuses changing assignee in schedule_self_update
    await expect(
      h.schedules.callTool(chatId, "schedule_self_update", {
        scheduleId: selfCreated.task.id,
        assignee: { kind: "session" },
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 5. schedule_self_update & schedule_self_delete succeed on own tasks without confirmation
    const paused = (await h.schedules.callTool(chatId, "schedule_self_update", {
      scheduleId: selfCreated.task.id,
      enabled: false,
    })) as { updated: boolean; task: ScheduledTask };
    expect(paused.updated).toBe(true);
    expect(paused.task.enabled).toBe(false);

    const deleted = (await h.schedules.callTool(chatId, "schedule_self_delete", {
      scheduleId: selfCreated.task.id,
    })) as { deleted: boolean; scheduleId: string };
    expect(deleted).toEqual({ deleted: true, scheduleId: selfCreated.task.id });

    // 6. REST GET /api/v1/schedules returns standalone sessions (active + archived, no subagents) and assigneeSessionUrl
    const listRes = await h.app.inject({ method: "GET", url: "/api/v1/schedules" });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json<ScheduledTasksResponse>();
    expect(listBody.sessions.map((s) => s.id)).toEqual([chatId, otherChatId]);
    expect(listBody.sessions.find((s) => s.id === otherChatId)?.archived).toBe(true);
    expect(listBody.tasks.find((t) => t.id === selfViaPropose.task.id)?.assigneeSessionUrl).toBe(
      `/threads/${encodeURIComponent(chatId)}`,
    );

    // 7. Delivery into ARCHIVED session unarchives automatically, delivers via resume without creating a new session,
    //    and works again after re-archiving!
    h.setNow(h.getNow() + 15 * 60_000);
    await h.schedules.tick();
    expect(h.launched).toHaveLength(0);
    expect(h.unarchived).toEqual([otherChatId]);
    expect(h.threadsById.get(otherChatId)!.archived).toBe(false);
    const firstPeerDelivery = h.resumed.find((r) => r.threadId === otherChatId)!;
    expect(firstPeerDelivery.clientMessageId).toMatch(/^schedule:.*:deliver$/);
    expect(firstPeerDelivery.automatic).toBe(true);
    expect(firstPeerDelivery.prompt).toContain("[Задача по расписанию: Ping peer session]");
    expect(firstPeerDelivery.prompt).toContain("Wake up peer");

    // Overlap protection while still running
    h.setNow(h.getNow() + 15 * 60_000);
    await h.schedules.tick();
    const overlappedPeer = await h.schedules.getTask(foreignTask.id);
    expect(overlappedPeer.runs[0]!.status).toBe("skipped");

    // Complete first peer run, then re-archive peer session
    const peerThread = h.threadsById.get(otherChatId)!;
    peerThread.state = "completed";
    peerThread.currentTurnId = null;
    peerThread.answer = "Peer checked OK";
    await h.schedules.notifyThread(otherChatId, "completed", {
      id: otherChatId,
      state: "completed",
      currentTurnId: null,
      queuedMessageCount: 0,
    });
    expect((await h.schedules.getTask(foreignTask.id)).runs[1]).toMatchObject({
      status: "completed",
      summary: "Peer checked OK",
    });

    // Re-archive peer and trigger again -> unarchives a second time!
    peerThread.archived = true;
    h.setNow(h.getNow() + 15 * 60_000);
    await h.schedules.tick();
    expect(h.unarchived).toEqual([otherChatId, otherChatId]);
    expect(peerThread.archived).toBe(false);
    peerThread.state = "completed";
    peerThread.currentTurnId = null;
    await h.schedules.notifyThread(otherChatId, "completed");

    // 8. Busy session with an active user turn: does NOT close prematurely when user turn ends!
    const chatThread = h.threadsById.get(chatId)!;
    chatThread.state = "running";
    chatThread.currentTurnId = "user-turn-1";
    chatThread.queuedMessageCount = 0;

    // First clear selfViaPropose's running run from earlier tick
    const selfCurrent = await h.schedules.getTask(selfViaPropose.task.id);
    if (selfCurrent.runningRunId) {
      await h.schedules.notifyThread(chatId, "completed");
    }
    chatThread.state = "running";
    chatThread.currentTurnId = "user-turn-1";
    chatThread.queuedMessageCount = 0;

    const busyRun = await h.schedules.runNow(selfViaPropose.task.id);
    expect(busyRun.runningRunId).not.toBeNull();
    expect(chatThread.queuedMessageCount).toBe(1);

    // User's turn completes while scheduled message is still queued -> must NOT finalize!
    chatThread.answer = "User turn answer";
    await h.schedules.notifyThread(chatId, "completed", {
      id: chatId,
      state: "completed",
      currentTurnId: null,
      queuedMessageCount: 1,
    });
    expect((await h.schedules.getTask(selfViaPropose.task.id)).runningRunId).toBe(
      busyRun.runningRunId,
    );

    // Now the scheduled turn starts and completes -> finalizes with scheduled answer!
    chatThread.queuedMessageCount = 0;
    chatThread.state = "running";
    chatThread.currentTurnId = "sched-turn-2";
    await h.schedules.notifyThread(chatId, "running", {
      id: chatId,
      state: "running",
      currentTurnId: "sched-turn-2",
      queuedMessageCount: 0,
    });
    chatThread.state = "completed";
    chatThread.currentTurnId = null;
    chatThread.answer = "API health green";
    await h.schedules.notifyThread(chatId, "completed", {
      id: chatId,
      state: "completed",
      currentTurnId: null,
      queuedMessageCount: 0,
    });
    const completedSelf = await h.schedules.getTask(selfViaPropose.task.id);
    expect(completedSelf.runningRunId).toBeNull();
    expect(completedSelf.runs[0]).toMatchObject({
      status: "completed",
      summary: "API health green",
    });

    // schedule_memory_update without scheduleId works on existing_session!
    await h.schedules.callTool(chatId, "schedule_memory_update", {
      mode: "replace",
      content: "Updated from existing session",
    });
    expect((await h.schedules.getTask(selfViaPropose.task.id)).memory).toBe(
      "Updated from existing session",
    );

    // 9. Deleted target session fails gracefully without crashing scheduler
    h.threadsById.delete(otherChatId);
    h.setNow(h.getNow() + 15 * 60_000);
    await h.schedules.tick();
    const missingTarget = await h.schedules.getTask(foreignTask.id);
    expect(missingTarget.runningRunId).toBeNull();
    expect(missingTarget.runs[0]).toMatchObject({
      status: "failed",
      error: "Target session was not found",
    });

    // 10. Cross-app assigneeSessionUrl & transfer resetting existing_session to new session
    await h.schedules.store.update((tasks) => {
      tasks[foreignTask.id]!.provider = "claude";
    });
    const foreignGot = await h.app.inject({
      method: "GET",
      url: `/api/v1/schedules/${foreignTask.id}`,
    });
    expect(foreignGot.statusCode).toBe(200);
    expect(foreignGot.json<ScheduledTask>().assigneeSessionUrl).toBe(
      `https://claude.example.test/threads/${encodeURIComponent(otherChatId)}`,
    );

    const transferred = await h.app.inject({
      method: "POST",
      url: `/api/v1/schedules/${foreignTask.id}/transfer`,
      payload: {},
    });
    expect(transferred.statusCode, transferred.body).toBe(200);
    expect(transferred.json<ScheduledTask>().provider).toBe("codex");
    expect(transferred.json<ScheduledTask>().assignee).toEqual({ kind: "session" });
  });
});
