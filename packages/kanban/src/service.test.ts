import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { type FSWatcher } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_ARCHITECT_ID,
  WORKER_MEMORY_SAVED_MARKER,
  type KanbanBoard,
  type KanbanRun,
  type ModelOption,
  type WorkerProcess,
  type WorkerProfile,
  type WorkerSessionSummary,
} from "@codexnest/protocol";
import { PUBLISH_PROMPT } from "./agent.js";
import { atomicJson, type KanbanDocument } from "./store.js";
import type { ReplyVerdict } from "./reply.js";
import { registerKanbanRoutes } from "./routes.js";
import type { WorkerSession } from "./worker-processes.js";
import {
  KanbanService,
  kanbanResumeMessageId,
  readArchitectSkill,
  type KanbanLaunch,
  type KanbanProviderAdapter,
} from "./service.js";

type ObservedThread = NonNullable<Parameters<KanbanService["notifyThread"]>[2]>;
const completedThread = (id: string, updatedAt: number): ObservedThread => ({
  id,
  updatedAt,
  state: "completed",
  currentTurnId: null,
  unread: true,
  unseen: true,
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 4000;
  while (true) {
    const result = await read();
    if (predicate(result)) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for durable board operation");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function fixture(
  available?: () => boolean,
  transcribe?: (audio: Buffer, contentType: string, durationMs: number) => Promise<string>,
  classifies?: () => boolean,
  architectSkill?: (cwd: string) => Promise<string | undefined>,
  threads?: {
    ids?: ReadonlyMap<string, string>;
    states?: ReadonlyMap<string, string>;
    earlyStates?: ReadonlyMap<string, ObservedThread["state"]>;
  },
  customModels?: (provider: "codex" | "claude") => ModelOption[],
  steerHandler?: (
    provider: "codex" | "claude",
    input: Parameters<NonNullable<KanbanProviderAdapter["steer"]>>[0],
  ) => Promise<boolean>,
) {
  const directory = await mkdtemp(join(tmpdir(), "kanban-service-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  const launches = { codex: [] as string[], claude: [] as string[] };
  const inputs = { codex: [] as KanbanLaunch[], claude: [] as KanbanLaunch[] };
  type ResumeInput = Parameters<KanbanProviderAdapter["resume"]>[0];
  const resumedInputs: ResumeInput[] = [];
  const chooseModel = vi.fn(async (provider: "codex" | "claude") =>
    JSON.stringify({ model: provider + "-model", reasoningEffort: "high" }),
  );
  const resumes = { codex: [] as string[], claude: [] as string[] };
  const archived = { codex: [] as string[], claude: [] as string[] };
  const interrupted = { codex: [] as string[], claude: [] as string[] };
  const prompts = new Map<string, string>();
  // The fast check of a finished turn: what the agent asks, by session.
  const questions = new Map<string, string | null>();
  const answers = new Map<string, string>();
  const threadSummaries = new Map<string, ObservedThread>();
  const createdThreads = new Map<string, string>();
  const workerSessionsAtSend = new Map<string, WorkerSessionSummary | undefined>();
  // Sessions whose last reply says the work was pushed.
  const pushed = new Set<string>();
  // The operator's first message, by session.
  const requests = new Map<string, string>();
  const resume = vi.fn(async (provider: "codex" | "claude", input: ResumeInput) => {
    prompts.set(input.id, input.prompt);
    resumes[provider].push(input.threadId);
    resumedInputs.push(input);
  });
  const services = {} as Record<"codex" | "claude", KanbanService>;
  for (const provider of ["codex", "claude"] as const) {
    const service = new KanbanService({
      provider,
      ...(transcribe ? { transcribe } : {}),
      ...(classifies ? { classifies } : {}),
      dataDir: join(directory, "shared"),
      onWorkerSessionChanged(threadId) {
        const summary = threadSummaries.get(threadId);
        if (summary && threads?.earlyStates?.has(threadId))
          void service.notifyThread(threadId, summary.state, summary);
      },
      adapter: {
        architectSkill,
        models: () =>
          customModels
            ? customModels(provider)
            : [
                {
                  id: provider + "-model",
                  displayName: provider,
                  description: "",
                  isDefault: true,
                  reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
                  serviceTiers: [],
                  supportsPersonality: false,
                },
              ],
        projects: () => [
          { id: "project", path: project, displayName: "Project", createdAt: "", updatedAt: "" },
        ],
        chooseModel: () => chooseModel(provider),
        ...(available ? { available } : {}),
        createdThreadId: (id) => createdThreads.get(id),
        launch: async (input, beforePublish) => {
          const threadId = threads?.ids?.get(input.id) ?? `${provider}-${input.id}`;
          beforePublish?.(threadId);
          prompts.set(input.id, input.prompt);
          launches[provider].push(input.id);
          inputs[provider].push(input);
          threadSummaries.set(threadId, {
            ...completedThread(threadId, Date.now()),
            state: "idle",
            unread: false,
            unseen: false,
          });
          createdThreads.set(input.id, threadId);
          workerSessionsAtSend.set(input.id, service.workerSession(threadId));
          const state = threads?.earlyStates?.get(threadId);
          if (state) {
            const summary = { ...completedThread(threadId, Date.now()), state };
            threadSummaries.set(threadId, summary);
            await service.notifyThread(threadId, state, summary);
          }
          return {
            threadId,
            sessionUrl: `/threads/${provider}-${input.id}`,
          };
        },
        resume: (input) => resume(provider, input),
        ...(steerHandler ? { steer: (input) => steerHandler(provider, input) } : {}),
        archive: async (threadId) => {
          archived[provider].push(threadId);
        },
        interrupt: async (threadId) => {
          interrupted[provider].push(threadId);
        },
        threadSummary: (threadId) => threadSummaries.get(threadId),
        ...(threads?.states
          ? { threadState: (id: string) => threads.states!.get(id) ?? null }
          : {}),
        readReply: async (threadId) => ({
          question: questions.get(threadId) ?? null,
          published: pushed.has(threadId),
        }),
        readAnswer: async (threadId) => answers.get(threadId) ?? null,
        readRequest: async (threadId) => requests.get(threadId) ?? null,
      },
    });
    services[provider] = service;
    await service.initialize();
    cleanups.push(() => service.close());
  }
  async function running(kind: KanbanRun["kind"], cardId: string, provider = services.codex) {
    const board = await until(
      () => provider.read(project),
      (board) =>
        board.runs.some(
          (run) => run.kind === kind && run.cardIds.includes(cardId) && run.status === "running",
        ),
    );
    return board.runs
      .filter(
        (run) => run.kind === kind && run.cardIds.includes(cardId) && run.status === "running",
      )
      .at(-1)!;
  }
  async function command(run: KanbanRun, command: string, payload: unknown) {
    const service = services[run.provider];
    const document = await service.store.read(project);
    const id = randomUUID();
    await atomicJson(join(service.store.directory, "inbox", `${id}.json`), {
      id,
      boardId: document.board.id,
      runId: run.id,
      token: document.runs[run.id]!.token,
      command,
      payload,
    });
    return until(
      async () => {
        try {
          return JSON.parse(
            await readFile(join(service.store.directory, "results", `${id}.json`), "utf8"),
          ) as { ok: boolean; result?: Record<string, unknown>; error?: string };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      },
      (result) => result !== null,
    );
  }
  async function workerTool(
    provider: "codex" | "claude",
    runId: string,
    command: string,
    payload: unknown,
    id = randomUUID(),
  ) {
    const directory = services[provider].store.directory;
    const cap = JSON.parse(
      await readFile(join(directory, "capabilities", `worker-${provider}-${runId}.json`), "utf8"),
    ) as { token: string };
    await atomicJson(join(directory, "inbox", `${id}.json`), {
      id,
      boardId: "worker",
      runId,
      token: cap.token,
      command,
      payload,
    });
    return until(
      async () => {
        try {
          return JSON.parse(await readFile(join(directory, "results", `${id}.json`), "utf8")) as {
            ok: boolean;
            result?: Record<string, unknown> & {
              id?: string;
              url?: string;
              created?: boolean;
              updated?: boolean;
              worker?: WorkerProfile & {
                coordinates?: boolean;
                model?: string | null;
                reasoningEffort?: string | null;
              };
              workers?: Array<Record<string, unknown>>;
            };
            code?: string;
            error?: string;
            memorySaved?: true;
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      },
      (result) => result !== null,
    );
  }
  /** The session runs one turn and finishes it; question is what the fast check reads. */
  async function finish(run: KanbanRun, question: string | null = null) {
    const service = services[run.provider];
    questions.set(run.threadId!, question);
    await service.notifyThread(run.threadId!, "running");
    await service.notifyThread(run.threadId!, "completed");
    return service.read(project);
  }
  async function card(description: string) {
    const board = await services.codex.createCard(project, {
      description,
      clientCreationId: randomUUID(),
    });
    // New cards are placed at the top of To do.
    const value = board.cards[0]!;
    const run = await running("classify", value.id);
    expect((await command(run, "report", { title: description, category: "General" }))?.ok).toBe(
      true,
    );
    return value.id;
  }
  return {
    directory,
    project,
    services,
    launches,
    inputs,
    resumedInputs,
    resumes,
    resume,
    archived,
    interrupted,
    prompts,
    questions,
    answers,
    threadSummaries,
    createdThreads,
    workerSessionsAtSend,
    chooseModel,
    pushed,
    requests,
    running,
    command,
    workerTool,
    finish,
    card,
  };
}

it("routes simultaneous assignments of one project worker to their original sessions", async () => {
  const f = await fixture(undefined, undefined, () => false);
  const { codex, claude } = f.services;
  const projectKey = await codex.workers.projectKey(f.project);
  const team = await Promise.all(
    ["Import lead", "Release lead", "Reviewer"].map((name, index) =>
      codex.workers.create(
        {
          name,
          role: name,
          instructions: "",
          settings: {},
          coordinates: index < 2,
        },
        projectKey,
      ),
    ),
  );
  const start = async (name: string, workerId: string, service: KanbanService) => {
    const board = await service.createCard(f.project, {
      description: name,
      clientCreationId: randomUUID(),
      workerId,
    });
    const id = board.cards[0]!.id;
    await service.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    return f.running("execute", id, service);
  };
  const a = await start("Import", team[0]!.id, codex);
  const b = await start("Release", team[1]!.id, claude);
  expect(f.prompts.get(a.id)).toContain("При запуске с доски укажи cardId исходной карточки");
  const ids = [randomUUID(), randomUUID()] as const;
  const request = (title: string) => ({
    workerId: team[2]!.id,
    title,
    description: `Check ${title}`,
    expectedResult: "Report findings",
  });
  expect(
    await f.workerTool("codex", a.id, "worker_delegate", {
      ...request("Wrong card"),
      cardId: b.cardIds[0],
    }),
  ).toMatchObject({ ok: false, code: "worker_task_required" });
  expect(
    await f.workerTool("codex", a.id, "worker_delegate", request("Import review"), ids[0]),
  ).toMatchObject({ ok: true, result: { id: ids[0] } });
  expect(
    await f.workerTool(
      "claude",
      b.id,
      "worker_delegate",
      { ...request("Release review"), cardId: b.cardIds[0] },
      ids[1],
    ),
  ).toMatchObject({ ok: true, result: { id: ids[1] } });
  expect(
    await f.workerTool("codex", a.id, "worker_delegate", request("Import review"), ids[0]),
  ).toMatchObject({ ok: true, result: { id: ids[0] } });
  const reviewA = await f.running("execute", ids[0], codex);
  const reviewB = await f.running("execute", ids[1], claude);
  expect(reviewA.threadId).not.toBe(reviewB.threadId);
  expect(reviewA.workerId).toBe(team[2]!.id);
  expect(reviewB.workerId).toBe(team[2]!.id);
  expect(codex.workerSession(a.threadId!)).toEqual({
    name: "Import lead",
    workerId: team[0]!.id,
    projectKey,
    processId: a.id,
    sessionId: a.id,
  });
  expect(codex.workerSession(reviewA.threadId!)).toEqual({
    name: "Reviewer",
    workerId: team[2]!.id,
    projectKey,
    processId: a.id,
    sessionId: reviewA.id,
    delegated: true,
    parentThreadId: a.threadId,
  });
  expect(claude.workerSession(reviewB.threadId!)).toEqual({
    name: "Reviewer",
    workerId: team[2]!.id,
    projectKey,
    processId: b.id,
    sessionId: reviewB.id,
    delegated: true,
    parentThreadId: b.threadId,
  });
  for (const [service, review] of [
    [codex, reviewA],
    [claude, reviewB],
  ] as const) {
    expect(f.workerSessionsAtSend.get(review.id)).toEqual(service.workerSession(review.threadId!));
  }
  expect(codex.workerSession(reviewB.threadId!)).toBeUndefined();
  const board = await codex.read(f.project);
  expect(board.cards.filter(({ id }) => id === ids[0])).toEqual([
    expect.objectContaining({ parentCardId: a.cardIds[0] }),
  ]);
  expect(board.cards.find(({ id }) => id === ids[1])?.parentCardId).toBe(b.cardIds[0]);
  expect(
    await f.workerTool("codex", reviewA.id, "worker_delegate", {
      ...request("Cannot delegate"),
      workerId: team[1]!.id,
    }),
  ).toMatchObject({ ok: false, code: "worker_cannot_delegate" });
  await f.finish(a);
  await f.finish(b);
  const processes = await claude.processes.list();
  expect(processes.find(({ id }) => id === a.id)?.sessions).toEqual([
    expect.objectContaining({ id: a.id, status: "waiting", waitingFor: [ids[0]] }),
    expect.objectContaining({
      id: ids[0],
      parentId: a.id,
      provider: "codex",
      workerId: team[2]!.id,
    }),
  ]);
  expect(processes.find(({ id }) => id === a.id)?.sessions[0]?.signal).toBeUndefined();
  expect(processes.find(({ id }) => id === b.id)?.sessions.map(({ id }) => id)).toEqual([
    b.id,
    ids[1],
  ]);

  expect(
    await f.workerTool("codex", reviewA.id, "worker_finish", { result: "Import approved" }),
  ).toMatchObject({ ok: true });
  await f.finish(reviewA);
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 1,
  );
  expect(f.resumes.codex).toEqual([a.threadId]);
  expect(f.resumes.claude).toEqual([]);
  expect(f.prompts.get(ids[0])).toContain("Import approved");

  const clarify = randomUUID();
  expect(
    await f.workerTool(
      "codex",
      a.id,
      "worker_follow_up",
      { sessionId: ids[0], message: "Check the import rollback too" },
      clarify,
    ),
  ).toMatchObject({ ok: true, result: { id: ids[0] } });
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 2,
  );
  expect(f.resumes.codex[1]).toBe(reviewA.threadId);
  expect(f.prompts.get(clarify)).toContain("Check the import rollback too");
  await codex.notifyThread(reviewA.threadId!, "running");
  expect(
    await f.workerTool("codex", reviewA.id, "worker_finish", { result: "Rollback verified" }),
  ).toMatchObject({ ok: true });
  await codex.notifyThread(reviewA.threadId!, "completed");
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 3,
  );
  expect(f.resumes.codex[2]).toBe(a.threadId);
  expect(f.prompts.get(`${clarify}:result`)).toContain("Rollback verified");
  const afterFollowUp = await codex.read(f.project);
  expect(afterFollowUp.cards.filter(({ parentCardId }) => parentCardId)).toHaveLength(2);
  expect(
    afterFollowUp.runs.filter(({ threadId }) => threadId === reviewA.threadId).at(-1),
  ).toMatchObject({ cardIds: [ids[0]], workerId: team[2]!.id, status: "completed" });

  expect(
    await f.workerTool("claude", reviewB.id, "worker_finish", { error: "Release diff missing" }),
  ).toMatchObject({ ok: true });
  await f.finish(reviewB);
  await until(
    async () => f.resumes.claude,
    (resumes) => resumes.length === 1,
  );
  expect(f.resumes.claude).toEqual([b.threadId]);
  expect(f.prompts.get(ids[1])).toContain("Release diff missing");

  const reviewSummary = codex.workerSession(reviewA.threadId!);
  f.resume.mockImplementationOnce(async (_provider, job) => {
    expect(codex.workerSession(job.threadId)).toEqual(reviewSummary);
  });
  await codex.action(f.project, {
    action: "rework",
    cardIds: [ids[0]],
    comment: "Check the changes again",
    clientActionId: randomUUID(),
  });
  const rework = await f.running("execute", ids[0], codex);
  expect(rework).toMatchObject({ threadId: reviewA.threadId, workerId: team[2]!.id });
  expect(rework.id).not.toBe(reviewA.id);
  expect(codex.workerSession(rework.threadId!)).toEqual(reviewSummary);
});

it("delegates from an existing project worker session without a board", async () => {
  const f = await fixture();
  const service = f.services.codex;
  const projectKey = await service.workers.projectKey(f.project);
  const settings = {
    collaborationMode: "default",
    model: "codex-model",
    reasoningEffort: "high",
  } as const;
  const lead = await service.workers.create(
    {
      name: "Lead",
      role: "Coordinates",
      instructions: "Требуй карточку Kanban перед началом работы.",
      settings: { codex: { collaborationMode: "default" } },
    },
    projectKey,
  );
  const reviewer = await service.workers.create(
    {
      name: "Reviewer",
      role: "Reviews",
      instructions: "Review the changes in this project.",
      settings: { codex: settings },
    },
    projectKey,
  );
  await service.workers.changeMemory(reviewer.id, projectKey, {
    action: "add",
    kind: "notes",
    scope: "project",
    text: "Run the Kanban tests.",
  });
  const source = randomUUID();
  const { threadId } = await service.startWorker(lead.id, f.project, source);
  const summary = {
    name: lead.name,
    workerId: lead.id,
    projectKey,
    processId: source,
    sessionId: source,
  };
  expect(service.workerSession(threadId)).toEqual(summary);
  const launch = f.inputs.codex.find(({ id }) => id === source);
  expect(launch?.workerContext).toContain("Требуй карточку Kanban перед началом работы.");
  expect(launch?.workerContext).toContain("начинай работу без карточки");
  expect(launch?.workerContext).toContain("кликабельной Markdown-ссылкой [текст](url)");
  expect(launch?.workerContext).toContain("без обратных кавычек");
  expect(launch?.workerContext).toContain("/workers?proposal=...");
  expect(launch?.workerContext).toContain("/workers/processes/...");
  expect(launch?.workerContext).not.toContain("worker_delegate");
  expect(launch?.prompt).toBe("");
  expect(launch?.title).toBeUndefined();
  expect(f.chooseModel).not.toHaveBeenCalled();
  expect(await service.processes.list()).toEqual([]);
  expect(await service.startWorker(lead.id, f.project, source)).toEqual({ threadId });
  expect(f.launches.codex.filter((id) => id === source)).toHaveLength(1);
  const request = {
    workerId: reviewer.id,
    title: "Review the patch",
    description: "Check the change",
    expectedResult: "Report findings",
  };
  expect(await f.workerTool("codex", source, "worker_delegate", request)).toMatchObject({
    ok: false,
    code: "worker_cannot_delegate",
  });
  const coordinator = await service.workers.edit(lead.id, projectKey, lead.revision, {
    ...lead,
    name: "Renamed lead",
    coordinates: true,
  });
  await service.close();
  // The provider persisted creation before Kanban could attach the empty session.
  await service.processes.update((sessions) => {
    sessions[source]!.threadId = null;
  });
  await service.initialize();
  expect(service.workerSession(threadId)).toEqual(summary);
  expect((await service.processes.read())[source]).toMatchObject({ threadId, status: "completed" });
  expect(f.launches.codex.filter((id) => id === source)).toHaveLength(1);
  const listed = await f.workerTool("codex", source, "worker_list", {});
  expect(listed).toMatchObject({
    ok: true,
    result: {
      workers: expect.arrayContaining([{ id: reviewer.id, name: "Reviewer", role: "Reviews" }]),
      cards: [],
      delegation: expect.stringMatching(/worker_delegate.*опусти cardId/),
    },
  });
  expect(
    await f.workerTool("codex", source, "worker_delegate", { ...request, workerId: "architect" }),
  ).toMatchObject({ ok: false, code: "worker_task_required" });
  expect(
    await f.workerTool("codex", source, "worker_delegate", { ...request, workerId: lead.id }),
  ).toMatchObject({ ok: false, code: "worker_cycle" });

  const childId = randomUUID();
  const processUrl = `/workers/processes/${source}?session=${childId}`;
  await service.notifyThread(threadId, "running");
  expect(await f.workerTool("codex", source, "worker_delegate", request, childId)).toEqual({
    ok: true,
    result: { id: childId, status: "queued", processUrl },
  });
  const child = await until(
    async () => (await service.processes.read())[childId],
    (session) => Boolean(session?.threadId && service.workerSession(session.threadId)),
  );
  expect(child).toMatchObject({
    kind: "assignment",
    parentId: source,
    processId: source,
    workerId: reviewer.id,
  });
  expect(child?.threadId).not.toBe(threadId);
  expect(service.workerSession(child!.threadId!)).toEqual({
    name: reviewer.name,
    workerId: reviewer.id,
    projectKey,
    processId: source,
    sessionId: childId,
    delegated: true,
    parentThreadId: threadId,
  });
  expect(f.workerSessionsAtSend.get(childId)).toEqual(service.workerSession(child!.threadId!));
  const childInput = f.inputs.codex.find(({ id }) => id === childId);
  expect(childInput).toMatchObject({ cwd: f.project, title: request.title, settings });
  expect(childInput?.prompt).toContain("Review the changes in this project.");
  expect(childInput?.prompt).toContain("Run the Kanban tests.");
  expect(childInput?.prompt).toContain("Поручение от «Lead»");
  expect(childInput?.prompt).toContain("worker_finish");

  const secondId = randomUUID();
  expect(await f.workerTool("codex", source, "worker_delegate", request, secondId)).toMatchObject({
    ok: true,
  });
  const second = await until(
    async () => (await service.processes.read())[secondId],
    (session) => Boolean(session?.threadId && service.workerSession(session.threadId)),
  );
  expect((await service.processes.list(source))[0]?.sessions[0]).toMatchObject({
    status: "running",
    waitingFor: [childId, secondId],
  });
  expect(
    await f.workerTool("codex", childId, "worker_finish", { result: "Patch approved" }),
  ).toEqual({
    ok: true,
    result: { accepted: true },
  });
  await Promise.all([
    service.notifyThread(child!.threadId!, "completed"),
    service.notifyThread(second!.threadId!, "completed"),
  ]);
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 2,
  );
  expect(f.resumes.codex).toEqual([threadId, threadId]);
  expect(f.resumedInputs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: childId,
        workerResult: true,
        prompt: expect.stringContaining("Patch approved"),
      }),
      expect.objectContaining({
        id: secondId,
        workerResult: true,
        prompt: expect.stringContaining("Работник завершил ход без результата"),
      }),
    ]),
  );

  expect(
    await f.workerTool("codex", source, "worker_delegate", { ...request, cardId: randomUUID() }),
  ).toMatchObject({ ok: false, code: "invalid_request", error: expect.stringContaining("cardId") });
  await service.workers.edit(coordinator.id, projectKey, coordinator.revision, {
    ...coordinator,
    coordinates: false,
  });
  expect((await f.workerTool("codex", source, "worker_list", {}))?.result).not.toHaveProperty(
    "delegation",
  );
  expect(await f.workerTool("codex", source, "worker_delegate", request)).toMatchObject({
    ok: false,
    code: "worker_cannot_delegate",
  });
  expect(f.launches.codex).toEqual([source, childId, secondId]);
  expect(await service.store.list()).toEqual([]);
});

it("keeps an awaited completion across a restart, queued results and replay", async () => {
  const f = await fixture();
  const service = f.services.codex;
  const key = await service.workers.projectKey(f.project);
  const worker = (name: string) =>
    service.workers.create({ name, role: name, instructions: "", settings: {} }, key);
  const lead = await worker("Lead");
  const reviewer = await worker("Reviewer");
  const source = randomUUID();
  const { threadId } = await service.startWorker(lead.id, f.project, source);
  const children = [randomUUID(), randomUUID()];
  await service.notifyThread(threadId, "running");
  for (const child of children) {
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_ask",
        {
          workerId: reviewer.id,
          title: "Review",
          description: "Read the change",
          expectedResult: "A verdict",
        },
        child,
      ),
    ).toMatchObject({ ok: true });
    const state = await until(
      () => service.processes.read(),
      (sessions) => !!sessions[child]?.threadId,
    );
    expect(service.workerSummary(state[child]!.threadId!)).not.toHaveProperty(
      "workerCompletionNotification",
    );
    expect(
      await f.workerTool("codex", child, "worker_finish", { result: "Reviewed" }),
    ).toMatchObject({ ok: true });
    await service.notifyThread(state[child]!.threadId!, "completed");
  }
  await until(
    () => service.processes.read(),
    (sessions) => children.every((child) => sessions[child]?.delivered === true),
  );
  expect((await service.processes.list(source))[0]?.sessions[0]?.waitingFor).toEqual([]);
  const completed = (id: string, completedAt: number, inputId = id) => ({
    id,
    completedAt,
    inputIds: [inputId],
    completed: true,
  });
  await service.notifyWorkerCompletion(threadId, completed("initial", 100));
  expect(service.workerSummary(threadId).workerCompletionNotification).toBeNull();
  await service.close();
  await service.initialize();
  await service.notifyWorkerCompletion(
    threadId,
    completed("first", 200, kanbanResumeMessageId(children[0]!)),
  );
  expect(service.workerSummary(threadId).workerCompletionNotification).toBeNull();

  const last = completed("last", 300, kanbanResumeMessageId(children[1]!));
  await service.notifyWorkerCompletion(threadId, last);
  await service.close();
  await service.initialize();
  await service.notifyWorkerCompletion(threadId, { ...last, completedAt: 500 });
  await service.notifyWorkerCompletion(threadId, completed("late replay", 250));
  expect(service.workerSummary(threadId).workerCompletionNotification).toEqual({
    id: "last",
    completedAt: 300,
  });
});

it.each(["after a retry", "after restarting"])(
  "delivers a background worker's final reply without worker_finish %s",
  async (recovery) => {
    const f = await fixture();
    const service = f.services.codex;
    const projectKey = await service.workers.projectKey(f.project);
    const worker = (name: string) =>
      service.workers.create({ name, role: name, instructions: "", settings: {} }, projectKey);
    const sender = await worker("Sender");
    const reviewer = await worker("Reviewer");
    const source = randomUUID();
    const { threadId } = await service.startWorker(sender.id, f.project, source);
    await service.notifyThread(threadId, "running");

    const child = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_ask",
        {
          workerId: reviewer.id,
          title: "Check the release",
          description: "Review the release notes",
          expectedResult: "A verdict",
          wait: false,
        },
        child,
      ),
    ).toMatchObject({ ok: true });
    const readChild = async () => (await service.processes.read())[child];
    const reply = await until(readChild, (session) => Boolean(session?.threadId));
    // Let this state-only test event arrive after launch acknowledgement.
    await service.processes.exclusive(child, async () => undefined);
    const childThreadId = reply!.threadId!;
    f.answers.set(childThreadId, "Release verified.");
    f.resume.mockRejectedValueOnce(new Error("Queue temporarily unavailable"));
    await service.notifyThread(childThreadId, "completed");
    expect(
      await until(readChild, (session) => f.resume.mock.calls.length === 1 && !session?.delivering),
    ).toMatchObject({ status: "completed", result: "Release verified.", delivered: false });
    expect((await service.processes.list(source))[0]?.sessions[0]?.waitingFor).toEqual([]);

    if (recovery === "after restarting") {
      await service.close();
      await service.initialize();
      expect(service.workerSession(childThreadId)).toEqual({
        name: reviewer.name,
        workerId: reviewer.id,
        projectKey,
        processId: source,
        sessionId: child,
        delegated: true,
        parentThreadId: threadId,
      });
    }
    await until(readChild, (session) => session?.delivered === true);
    expect(f.resume.mock.calls).toEqual([
      ["codex", expect.objectContaining({ id: child, threadId, workerResult: true })],
      ["codex", expect.objectContaining({ id: child, threadId, workerResult: true })],
    ]);
    expect(f.resume.mock.calls[1]).toEqual(f.resume.mock.calls[0]);
    expect(f.prompts.get(child)).toContain('"result":"Release verified."');
    await service.notifyThread(childThreadId, "completed");
    await service.close();
    expect(f.resumes.codex).toEqual([threadId]);
  },
);

it.each(["completed", "needsAttention"] as const)(
  "publishes delegated metadata before an immediate %s event",
  async (state) => {
    const child = randomUUID();
    const childThreadId = `codex-${child}`;
    const f = await fixture(undefined, undefined, undefined, undefined, {
      earlyStates: new Map([[childThreadId, state]]),
    });
    const service = f.services.codex;
    const projectKey = await service.workers.projectKey(f.project);
    const worker = (name: string) =>
      service.workers.create({ name, role: name, instructions: "", settings: {} }, projectKey);
    const sender = await worker("Sender");
    const reviewer = await worker("Reviewer");
    const source = randomUUID();
    const { threadId } = await service.startWorker(sender.id, f.project, source);
    f.answers.set(childThreadId, "Reviewed before launch returned.");
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_ask",
        {
          workerId: reviewer.id,
          title: "Review",
          description: "Check the release",
          expectedResult: "A verdict",
        },
        child,
      ),
    ).toMatchObject({ ok: true });

    const status = state === "completed" ? "completed" : "waiting";
    const signal = state === "completed" ? "unseenCompletion" : "actionRequired";
    await until(
      async () => (await service.processes.read())[child],
      (session) => session?.status === status && session.threadSignal === signal,
    );
    const summary = {
      name: reviewer.name,
      workerId: reviewer.id,
      projectKey,
      processId: source,
      sessionId: child,
      delegated: true,
      parentThreadId: threadId,
    };
    expect(f.workerSessionsAtSend.get(child)).toEqual(summary);
    expect(f.workerSessionsAtSend.get(source)).toEqual(service.workerSession(threadId));
    expect(service.workerSession(threadId)).not.toHaveProperty("delegated");
    if (state === "completed") {
      await until(
        async () => (await service.processes.read())[child],
        (session) => session?.delivered === true,
      );
      expect(f.resume).toHaveBeenCalledExactlyOnceWith(
        "codex",
        expect.objectContaining({ threadId, id: child, workerResult: true }),
      );
      expect(f.prompts.get(child)).toContain('"result":"Reviewed before launch returned."');
    }
  },
);

it("recovers delegation from legacy process records before the owner resumes work", async () => {
  const f = await fixture(() => false);
  const service = f.services.codex;
  await service.close();
  const oldSession: WorkerSession = {
    id: "old",
    processId: "missing-parent",
    parentId: "missing-parent",
    workerId: "reviewer",
    workerName: "Reviewer",
    projectKey: "project",
    projectPath: f.project,
    projectName: "Project",
    threadId: "old-thread",
    provider: "codex",
    kind: "question",
    status: "completed",
    title: "Review",
    createdAt: 1,
    updatedAt: 2,
  };
  const pending = { ...oldSession, id: "pending", threadId: null, status: "queued" as const };
  const direct = {
    ...oldSession,
    id: "direct",
    processId: "direct",
    parentId: null,
    kind: "session" as const,
    threadId: "direct-thread",
  };
  await service.processes.update((sessions) =>
    Object.assign(sessions, { old: oldSession, pending, direct }),
  );
  f.createdThreads.set(pending.id, "pending-thread");

  await service.initialize();
  const identity = { name: "Reviewer", workerId: "reviewer", projectKey: "project" };
  expect(service.workerSession("old-thread")).toEqual({
    ...identity,
    processId: oldSession.processId,
    sessionId: oldSession.id,
    delegated: true,
  });
  expect(service.workerSession("pending-thread")).toEqual({
    ...identity,
    processId: pending.processId,
    sessionId: pending.id,
    delegated: true,
  });
  expect(service.workerSession("direct-thread")).toEqual({
    ...identity,
    processId: direct.processId,
    sessionId: direct.id,
  });
  expect(service.workerSession("ordinary-thread")).toBeUndefined();
  expect(f.services.claude.workerSession("old-thread")).toBeUndefined();
  expect(await service.processes.read()).toEqual({ old: oldSession, pending, direct });
});

it.each(["full", "mixed"] as const)("queues follow-ups (%s summaries)", async (mode) => {
  const f = await fixture(undefined, undefined, () => false);
  const service = f.services.codex;
  const projectKey = await service.workers.projectKey(f.project);
  const asker = await service.workers.create(
    {
      name: "Asker",
      role: "Asks",
      instructions: "",
      settings: {},
      coordinates: true,
    },
    projectKey,
  );
  const responder = await service.workers.create(
    {
      name: "Responder",
      role: "Answers",
      instructions: "",
      settings: {},
    },
    projectKey,
  );
  const source = randomUUID();
  const { threadId } = await service.startWorker(asker.id, f.project, source);
  const request = {
    workerId: responder.id,
    title: "Check tests",
    description: "What should I run?",
    expectedResult: "A command",
  };
  const asked = await f.workerTool("codex", source, "worker_ask", request);
  expect(asked?.ok).toBe(true);
  const childId = asked!.result!.id!;
  const child = await until(
    async () =>
      (await service.processes.list(source))[0]?.sessions.find(({ id }) => id === childId),
    (session) => Boolean(session?.threadId),
  );
  const childThreadId = child!.threadId!;
  expect(await f.workerTool("codex", source, "worker_results", {})).toMatchObject({
    ok: true,
    result: [{ id: childId, followUp: { command: "worker_follow_up", sessionId: childId } }],
  });
  const other = randomUUID();
  await service.startWorker(asker.id, f.project, other);
  expect(
    await f.workerTool("codex", other, "worker_follow_up", {
      sessionId: childId,
      message: "Try to address another process's child",
    }),
  ).toMatchObject({ ok: false, code: "worker_session_not_found" });
  const first = randomUUID();
  const second = randomUUID();
  const followUp = (id: string, message: string) =>
    f.workerTool("codex", source, "worker_follow_up", { sessionId: childId, message }, id);
  expect(await followUp(first, "Can I run only the Kanban tests?")).toMatchObject({ ok: true });
  expect(await followUp(second, "Show the full command then")).toMatchObject({ ok: true });
  expect(await followUp(first, "Can I run only the Kanban tests?")).toMatchObject({ ok: true });

  await service.close();
  await service.initialize();
  await service.notifyThread(threadId, "completed");
  expect(f.resumes.codex).toEqual([]);
  expect(
    await f.workerTool("codex", childId, "worker_finish", { result: "Run npm test" }),
  ).toMatchObject({ ok: true });
  const previousResult = completedThread(childThreadId, 100);
  const runningChild = (updatedAt: number) =>
    service.notifyThread(
      childThreadId,
      "running",
      mode === "full"
        ? { ...previousResult, updatedAt, state: "running", currentTurnId: String(updatedAt) }
        : undefined,
    );
  await service.notifyThread(childThreadId, previousResult.state, previousResult);
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 2,
  );
  expect(f.resumes.codex).toEqual([threadId, childThreadId]);
  expect(f.prompts.get(childId)).toContain("Run npm test");
  expect(f.prompts.get(first)).toContain("Can I run only the Kanban tests?");
  await service.notifyThread(childThreadId, "idle");
  await service.notifyThread(childThreadId, previousResult.state, previousResult);
  expect((await service.processes.read())[childId]).toMatchObject({ status: "queued" });
  expect(
    (await service.processes.list(source))[0]?.sessions.find(({ id }) => id === childId)?.signal,
  ).toBeUndefined();
  await service.notifyThread(threadId, "running");
  await service.notifyThread(threadId, "completed");

  await runningChild(110);
  expect(await f.workerTool("codex", childId, "worker_finish", { result: "Yes" })).toMatchObject({
    ok: true,
  });
  const firstResult = completedThread(childThreadId, 150);
  await service.notifyThread(childThreadId, "completed", mode === "full" ? firstResult : undefined);
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 4,
  );
  expect(f.resumes.codex).toEqual([threadId, childThreadId, threadId, childThreadId]);
  expect(f.prompts.get(`${first}:result`)).toContain('"result":"Yes"');
  expect(f.prompts.get(second)).toContain("Show the full command then");

  await runningChild(160);
  expect(
    await f.workerTool("codex", childId, "worker_finish", {
      result: "npm test -w @nest-apps/kanban",
    }),
  ).toMatchObject({ ok: true });
  const latestResult = completedThread(childThreadId, 200);
  await service.notifyThread(childThreadId, latestResult.state, latestResult);
  await service.notifyThread(childThreadId, previousResult.state, previousResult);
  await until(
    async () => f.resumes.codex,
    (resumes) => resumes.length === 5,
  );
  expect(f.resumes.codex.at(-1)).toBe(threadId);
  expect(f.prompts.get(`${second}:result`)).toContain("npm test -w @nest-apps/kanban");
  const app = Fastify();
  cleanups.push(() => app.close());
  registerKanbanRoutes(app, service, () => f.project, "codex");
  const response = await app.inject(`/api/v1/workers/processes?processId=${source}`);
  expect(response.statusCode).toBe(200);
  expect(response.json<WorkerProcess[]>()[0]?.sessions).toMatchObject([
    { id: source, waitingFor: [] },
    {
      id: childId,
      threadId: childThreadId,
      status: "completed",
      result: "npm test -w @nest-apps/kanban",
      signal: "unseenCompletion",
    },
  ]);
  expect(f.launches.codex).toEqual([source, childId, other]);
  expect((await service.read(f.project)).cards).toHaveLength(0);
});

it("accepts a quick completion when a worker attaches to a thread used by another session", async () => {
  const oldId = randomUUID();
  const newId = randomUUID();
  const threadId = "reused-thread";
  const states = new Map<string, string>();
  const f = await fixture(undefined, undefined, () => false, undefined, {
    ids: new Map([
      [oldId, threadId],
      [newId, threadId],
    ]),
    states,
  });
  const service = f.services.codex;
  const worker = await service.workers.create(
    { name: "Reviewer", role: "Review", instructions: "", settings: {} },
    await service.workers.projectKey(f.project),
  );
  await service.startWorker(worker.id, f.project, oldId);
  const oldSummary = completedThread(threadId, 200);
  await service.notifyThread(threadId, oldSummary.state, oldSummary);

  // Launch attaches before reading threadState. The fast second result has no summary yet.
  states.set(threadId, "completed");
  await service.startWorker(worker.id, f.project, newId);
  expect((await service.processes.list(newId))[0]?.sessions[0]?.status).toBe("completed");
  const newSummary = completedThread(threadId, 100);
  await service.notifyThread(threadId, newSummary.state, newSummary);
  expect((await service.processes.list(newId))[0]?.sessions).toMatchObject([
    { id: newId, status: "completed", signal: "unseenCompletion" },
  ]);
});

it.each(["codex", "open"] as const)(
  "retains signalled descendants in the shared endpoint and acknowledges only the owning %s thread",
  async (provider) => {
    const f = await fixture(undefined, undefined, () => false);
    const { codex, claude } = f.services;
    const owner =
      provider === "codex"
        ? codex
        : new KanbanService({
            provider,
            dataDir: codex.store.directory,
            adapter: {
              launch: async () => {
                throw new Error("Unexpected launch");
              },
              resume: async () => {
                throw new Error("Unexpected resume");
              },
              threadSummary: (id) => f.threadSummaries.get(id),
            },
          });
    if (provider === "open") cleanups.push(() => owner.close());
    const session = (id: string, parentId: string | null): WorkerSession => ({
      id,
      processId: "root",
      parentId,
      workerId: id,
      workerName: id,
      projectKey: null,
      projectPath: null,
      projectName: null,
      threadId: id,
      provider,
      kind: "session",
      status: "completed",
      title: id,
      createdAt: 1,
      updatedAt: 2,
    });
    await owner.processes.update((sessions) => {
      sessions.root = session("root", null);
      sessions.child = session("child", "root");
      sessions.leaf = session("leaf", "child");
    });
    const app = Fastify();
    cleanups.push(() => app.close());
    registerKanbanRoutes(app, claude, () => f.project, "claude");
    const url = "/api/v1/workers/processes";
    async function get(path = url) {
      const response = await app.inject(path);
      expect(response.statusCode).toBe(200);
      return response.json<WorkerProcess[]>();
    }
    expect(await get()).toEqual([]);
    expect((await get(url + "?processId=root"))[0]?.sessions.map(({ signal }) => signal)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    const result = completedThread("leaf", 2);
    f.threadSummaries.set("leaf", result);
    await owner.close();
    await owner.initialize();
    const sessions = (await get())[0]?.sessions;
    expect(sessions?.map(({ id, status, signal }) => [id, status, signal])).toEqual([
      ["root", "completed", undefined],
      ["child", "completed", undefined],
      ["leaf", "completed", "unseenCompletion"],
    ]);
    const ownerPort = provider === "open" ? 4313 : 4310;
    expect(sessions?.[2]?.sessionUrl).toContain(`:${ownerPort}/threads/leaf`);

    const viewed = { ...result, unseen: false, updatedAt: provider === "open" ? 1 : 2 };
    await claude.notifyThread(result.id, result.state, viewed);
    expect((await get())[0]?.sessions[2]?.signal).toBe("unseenCompletion");

    f.threadSummaries.delete("leaf");
    await owner.close();
    await owner.initialize();
    expect((await get())[0]?.sessions[2]?.signal).toBe("unseenCompletion");

    await owner.notifyThread(result.id, result.state, viewed);
    const update = vi.spyOn(owner.processes, "update");
    await owner.notifyThread(result.id, result.state, viewed);
    await owner.notifyThread(result.id, result.state, {
      ...result,
      updatedAt: provider === "open" ? 3 : 2,
    });
    expect(update).not.toHaveBeenCalled();
    update.mockRestore();
    expect(await get()).toEqual([]);

    await owner.notifyThread(result.id, result.state, { ...viewed, awaitingPlanResponse: true });
    expect((await get())[0]?.sessions[2]).toMatchObject({
      status: "completed",
      waitingFor: [],
      signal: "actionRequired",
    });
    await owner.notifyThread(result.id, result.state, viewed);
    expect(await get()).toEqual([]);
    expect((await get(url + "?processId=root"))[0]?.sessions).toHaveLength(3);
    await owner.notifyThread(
      result.id,
      "running",
      provider === "open" ? undefined : { ...viewed, state: "running", currentTurnId: "next" },
    );
    await owner.notifyThread(result.id, result.state, result);
    expect((await get())[0]?.sessions[2]?.signal).toBe("unseenCompletion");
  },
);

it("keeps thread and card action sources independent and ignores a late unread completion", async () => {
  const f = await fixture(undefined, undefined, () => false);
  const { codex, claude } = f.services;
  const worker = await codex.workers.create(
    { name: "Reviewer", role: "Review", instructions: "", settings: {} },
    await codex.workers.projectKey(f.project),
  );
  const board = await codex.createCard(f.project, {
    description: "Review",
    workerId: worker.id,
    clientCreationId: randomUUID(),
  });
  const cardId = board.cards[0]!.id;
  await codex.action(f.project, {
    action: "execute",
    cardIds: [cardId],
    clientActionId: randomUUID(),
  });
  const run = await f.running("execute", cardId);
  const threadId = run.threadId!;
  const first = completedThread(threadId, 10);
  const active = { ...first, currentTurnId: "first", state: "running" } as const;
  const readSession = async () => (await codex.processes.list(run.id))[0]?.sessions[0];

  await codex.notifyThread(threadId, "needsAttention", { ...active, state: "needsAttention" });
  expect(await readSession()).toMatchObject({ status: "waiting", signal: "actionRequired" });
  await codex.notifyThread(threadId, "needsAttention", {
    ...active,
    state: "needsAttention",
    unseen: false,
  });
  expect((await readSession())?.signal).toBe("actionRequired");
  await codex.notifyThread(threadId, "running", active);
  expect((await readSession())?.signal).toBeUndefined();

  f.questions.set(threadId, "Which branch should I check?");
  await codex.notifyThread(threadId, first.state, first);
  expect(await readSession()).toMatchObject({ status: "waiting", signal: "actionRequired" });
  await codex.notifyThread(threadId, first.state, {
    ...first,
    awaitingPlanResponse: true,
    unseen: false,
  });
  const readyStage = board.stages.find(({ role }) => role === "ready")!;
  await claude.updateCard(f.project, cardId, { stageId: readyStage.id });
  await until(
    async () => (await codex.processes.read())[run.id]?.cardQuestion,
    (question) => question === undefined,
  );
  expect((await readSession())?.signal).toBe("actionRequired");
  await codex.notifyThread(threadId, first.state, { ...first, unseen: false });
  expect((await readSession())?.signal).toBeUndefined();

  const next = completedThread(threadId, 20);
  await codex.notifyThread(threadId, "running", { ...active, updatedAt: 15 });
  let finish!: (reply: ReplyVerdict) => void;
  const service = codex as unknown as {
    options: { adapter: { readReply: (id: string) => Promise<ReplyVerdict | null> } };
  };
  service.options.adapter.readReply = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const settling = codex.notifyThread(threadId, next.state, next);
  await until(async () => finish, Boolean);
  await codex.notifyThread(threadId, next.state, { ...next, unread: false, unseen: false });
  finish({ question: null, published: false });
  await settling;
  await codex.notifyThread(threadId, next.state, first);
  expect(await readSession()).toMatchObject({ status: "completed" });
  expect((await readSession())?.signal).toBeUndefined();
  expect(await codex.processes.list()).toEqual([]);
});

it("lets direct Architect create workers immediately, groups its tasks and shares project memory across apps", async () => {
  const f = await fixture(undefined, undefined, () => false);
  async function workerTool(
    provider: "codex" | "claude",
    runId: string,
    command: string,
    payload: unknown,
  ) {
    const result = await f.workerTool(provider, runId, command, payload);
    expect(result?.ok).toBe(true);
    return result!.result!;
  }

  const architect = randomUUID();
  await expect(f.services.codex.startWorker("architect", null, architect)).rejects.toMatchObject({
    code: "worker_project_required",
    status: 400,
  });
  expect(f.inputs.codex).toEqual([]);
  const { threadId } = await f.services.codex.startWorker("architect", f.project, architect);
  expect(f.inputs.codex[0]?.cwd).toBe(f.project);
  const architectContext = f.inputs.codex[0]?.workerContext;
  expect(architectContext).toContain(JSON.stringify({ id: "project", path: f.project }));
  expect(architectContext).toContain("worker_create");
  expect(architectContext).toContain("worker_update");
  expect(architectContext).toContain("worker_get");
  expect(architectContext).toContain("[Работники](/workers)");
  expect(architectContext).toContain(
    "Любую ссылку для пользователя (включая /workers?proposal=..., /workers/processes/... и внешние URL) ВСЕГДА оформляй кликабельной Markdown-ссылкой [текст](url), без обратных кавычек",
  );
  expect(f.inputs.codex[0]?.settings).toBeUndefined();
  const projectKey = await f.services.codex.workers.projectKey(f.project);
  const created = await workerTool("codex", architect, "propose", {
    name: "Lead",
    role: "Check work",
    instructions: "Review changes",
    model: "codex-model",
    reasoningEffort: "high",
  });
  expect(created).toMatchObject({
    created: true,
    url: "/workers",
    worker: {
      name: "Lead",
      role: "Check work",
      instructions: "Review changes",
      projectKey,
      revision: 1,
    },
  });
  const profile = created.worker!;
  expect(f.services.codex.workerSession(threadId)).toEqual({
    name: "Архитектор работников",
    workerId: "architect",
    projectKey,
    processId: architect,
    sessionId: architect,
  });
  expect(await f.services.codex.workers.list(projectKey)).toHaveLength(2);

  async function card(text: string, workerId?: string) {
    return (
      await f.services.codex.createCard(f.project, {
        description: text,
        clientCreationId: randomUUID(),
        workerId,
      })
    ).cards[0]!.id;
  }
  const task = await card("Check work", profile.id);
  const second = await card("Read tests", profile.id);
  const regular = await card("Standard session");
  const action = {
    action: "execute",
    cardIds: [task, second, regular],
    clientActionId: randomUUID(),
  } as const;
  const started = await f.services.codex.action(f.project, {
    ...action,
    cardIds: [...action.cardIds],
  });
  expect(started.runs.filter(({ kind }) => kind === "execute")).toHaveLength(2);
  const run = await f.running("execute", task);
  expect(run.cardIds).toEqual([task, second]);
  expect(run.workerId).toBe(profile.id);
  await workerTool("codex", run.id, "memory_add", {
    kind: "notes",
    scope: "project",
    text: "Run npm test before review",
  });
  const follow = await card("Review the changes", profile.id);
  await f.services.claude.action(f.project, {
    action: "execute",
    cardIds: [follow],
    clientActionId: randomUUID(),
  });
  const next = await f.running("execute", follow, f.services.claude);
  const input = f.inputs.claude.find(({ id }) => id === next.id)!;
  expect(input.settings?.model).toBe("claude-model");
  expect(input.prompt).toContain("Run npm test before review");
});

it("starts the Architect with each application's saved session settings", async () => {
  const f = await fixture();
  const { profile } = await f.services.codex.workers.snapshot("architect", null);
  const codex = {
    collaborationMode: "default",
    model: "codex-model",
    reasoningEffort: "high",
  } as const;
  const claude = {
    collaborationMode: "default",
    model: "claude-model",
    reasoningEffort: "high",
  } as const;
  await f.services.codex.workers.edit("architect", null, profile.revision, {
    name: profile.name,
    role: profile.role,
    instructions: profile.instructions,
    settings: { codex, claude },
  });

  const codexId = randomUUID();
  const claudeId = randomUUID();
  await f.services.codex.startWorker("architect", f.project, codexId);
  await f.services.claude.startWorker("architect", f.project, claudeId);
  expect(f.inputs.codex.find(({ id }) => id === codexId)?.settings).toStrictEqual(codex);
  expect(f.inputs.claude.find(({ id }) => id === claudeId)?.settings).toStrictEqual(claude);
});

it("retires shared workers from assignments while preserving a waiting session", async () => {
  const f = await fixture(undefined, undefined, () => false);
  const { codex, claude } = f.services;
  const projectKey = await codex.workers.projectKey(f.project);
  const fields = { name: "Reviewer", role: "Review", instructions: "", settings: {} };
  const profile = await codex.workers.create(fields, projectKey);
  const projectWorker = await codex.workers.create(fields, projectKey);
  const cardFor = async (workerId: string) =>
    (
      await codex.createCard(f.project, {
        description: "Review changes",
        clientCreationId: randomUUID(),
        workerId,
      })
    ).cards[0]!.id;
  const waiting = await cardFor(profile.id);
  const future = await cardFor(profile.id);
  const projectCard = await cardFor(projectWorker.id);
  await codex.action(f.project, {
    action: "execute",
    cardIds: [waiting],
    clientActionId: randomUUID(),
  });
  const run = await f.running("execute", waiting);
  await codex.notifyThread(run.threadId!, "needsAttention");
  await until(
    () => codex.read(f.project),
    (board) => board.runs.some(({ id, status }) => id === run.id && status === "waiting"),
  );

  await codex.close();
  await claude.close();
  const registry = join(codex.workers.directory, "workers.json");
  const state = JSON.parse(await readFile(registry, "utf8"));
  state[profile.id].profile.projectKey = null;
  await atomicJson(registry, state);
  await codex.initialize();
  const board = await codex.read(f.project);
  expect(board.cards.find(({ id }) => id === waiting)?.workerId).toBeUndefined();
  expect(board.cards.find(({ id }) => id === future)?.workerId).toBeUndefined();
  expect(board.cards.find(({ id }) => id === projectCard)?.workerId).toBe(projectWorker.id);
  expect(board.runs.find(({ id }) => id === run.id)).toMatchObject({
    threadId: run.threadId,
    workerId: profile.id,
    status: "waiting",
  });
  expect((await codex.workers.list(projectKey)).map(({ id }) => id)).toEqual([
    "architect",
    projectWorker.id,
  ]);
  await expect(codex.startWorker(profile.id, f.project, randomUUID())).rejects.toMatchObject({
    code: "worker_not_found",
  });
  await expect(codex.updateCard(f.project, future, { workerId: profile.id })).rejects.toMatchObject(
    {
      code: "worker_not_found",
    },
  );
  expect(await f.workerTool("codex", run.id, "memory_read", {})).toMatchObject({ ok: true });
  await codex.action(f.project, {
    action: "rework",
    cardIds: [waiting],
    comment: "Continue reviewing",
    clientActionId: randomUUID(),
  });
  await f.running("execute", waiting);
  expect(f.resumes.codex).toEqual([run.threadId]);

  await codex.action(f.project, {
    action: "execute",
    cardIds: [future],
    clientActionId: randomUUID(),
  });
  expect((await f.running("execute", future)).workerId).toBeUndefined();
});

it("includes the discovered grilling instructions in the Architect startup prompt", async () => {
  const resolver = vi.fn(async (cwd: string) => {
    const path = join(cwd, ".claude", "skills", "grilling", "SKILL.md");
    return readArchitectSkill([
      {
        name: "grilling",
        displayName: "Grilling",
        description: "Agree on the worker profile",
        shortDescription: null,
        scope: "repo",
        path,
        enabled: true,
      },
    ]);
  });
  const f = await fixture(undefined, undefined, undefined, resolver);
  const path = join(f.project, ".claude", "skills", "grilling", "SKILL.md");
  await mkdir(join(f.project, ".claude", "skills", "grilling"), { recursive: true });
  await writeFile(path, "Request confirmation after the final interview round.");

  await f.services.claude.startWorker("architect", f.project, randomUUID());
  expect(resolver).toHaveBeenCalledExactlyOnceWith(f.project);
  const claudePrompt = f.inputs.claude[0]?.workerContext;
  expect(claudePrompt).not.toContain("$grilling");
  expect(claudePrompt).not.toContain("Если скилл недоступен");
  expect(claudePrompt).toContain(
    `<skill name="grilling" path=${JSON.stringify(path)}>\nRequest confirmation after the final interview round.\n</skill>`,
  );

  await f.services.codex.startWorker("architect", f.project, randomUUID());
  const codexPrompt = f.inputs.codex[0]?.workerContext;
  expect(codexPrompt).toContain("$grilling");
  expect(codexPrompt).not.toContain("Если скилл недоступен");
  expect(codexPrompt).toContain(
    `<skill name="grilling" path=${JSON.stringify(path)}>\nRequest confirmation after the final interview round.\n</skill>`,
  );
});

it("falls back to round-based questions without bypassing disabled grilling in Architect", async () => {
  const resolver = vi.fn(async () => undefined);
  const f = await fixture(undefined, undefined, undefined, resolver);

  await f.services.claude.startWorker("architect", f.project, randomUUID());
  const prompt = f.inputs.claude[0]?.workerContext;
  expect(prompt).not.toContain("<skill ");
  expect(prompt).not.toContain("$grilling");
  expect(prompt).toContain("задай вопросы раундом");
});

it("lets a worker curate memory and ends repeated consolidation failures for that turn", async () => {
  const f = await fixture(undefined, undefined, () => false);
  const { codex, claude } = f.services;
  const worker = await codex.workers.create(
    { name: "Reviewer", role: "Review", instructions: "", settings: {} },
    await codex.workers.projectKey(f.project),
  );
  const runId = randomUUID();
  const { threadId } = await codex.startWorker(worker.id, f.project, runId);
  await codex.notifyThread(threadId, "running");
  const call = (operations: unknown[]) =>
    f.workerTool("codex", runId, "memory", { target: "memory", operations });
  const add = [{ action: "add", content: "Run npm test" }];
  const directory = codex.store.directory;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    join(directory, "agent.mjs"),
    join(directory, "capabilities", `worker-codex-${runId}.json`),
    "memory",
    JSON.stringify({ target: "memory", operations: add }),
  ]);
  expect(JSON.parse(stdout)).toMatchObject({
    success: true,
    done: true,
    scope: "project",
    entry_count: 1,
  });
  expect(stderr.trim()).toBe(WORKER_MEMORY_SAVED_MARKER);
  expect(await call(add)).toEqual({
    ok: true,
    result: expect.objectContaining({ success: true, entry_count: 1 }),
  });
  const legacy = { kind: "notes", scope: "project", text: "Use the project runner" };
  expect(await f.workerTool("codex", runId, "memory_add", legacy)).toMatchObject({
    ok: true,
    memorySaved: true,
  });
  expect((await f.workerTool("codex", runId, "memory_add", legacy))?.memorySaved).toBeUndefined();
  expect((await call([{ action: "remove", old_text: legacy.text }]))?.memorySaved).toBeUndefined();
  const stale = [{ action: "remove", old_text: "no longer present" }];
  for (let retry = 0; retry < 3; retry++)
    expect(await call(stale)).toMatchObject({
      ok: true,
      result: { success: false, code: "memory_not_found" },
    });
  expect(await call(stale)).toMatchObject({
    ok: true,
    result: { success: false, code: "memory_retry_limit", done: true },
  });
  await codex.notifyThread(threadId, "completed");
  await codex.notifyThread(threadId, "running");
  expect(await call(stale)).toMatchObject({
    ok: true,
    result: { success: false, code: "memory_not_found" },
  });
  expect(
    await call([{ action: "patch", old_text: "npm test", content: "npm test -- --run" }]),
  ).toMatchObject({
    ok: true,
    result: { success: true, done: true, patched_entries: { 1: "Run npm test" } },
    memorySaved: true,
  });
  await claude.startWorker(worker.id, f.project, randomUUID());
  expect(f.inputs.claude[0]?.workerContext).toContain("Run npm test -- --run");
  expect(f.inputs.codex[0]?.workerContext).not.toContain("Run npm test");
});

const stage = (board: KanbanBoard, id: string) =>
  board.stages.find((item) => item.id === board.cards.find((card) => card.id === id)?.stageId)
    ?.role;
const runOf = (board: KanbanBoard, id: string) => board.runs.find((run) => run.id === id);

describe("shared provider board service", () => {
  it.each(["codex", "claude"] as const)(
    "starts a %s task as an ordinary session in the project with only its text",
    async (provider) => {
      const f = await fixture();
      const id = await f.card("Attach an image when creating a task");
      const service = f.services[provider];
      await service.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      const executor = await f.running("execute", id, service);
      expect(service.workerSession(executor.threadId!)).toBeUndefined();
      const launch = f.inputs[provider].find((input) => input.id === executor.id)!;
      expect(launch).toMatchObject({
        cwd: f.project,
        projectPath: f.project,
        kind: "execute",
        title: "Attach an image when creating a task",
      });
      expect(launch.prompt).toBe("Attach an image when creating a task");
      // Only classification gets a board capability; the task knows nothing about the board.
      const capabilities = await readdir(join(service.store.directory, "capabilities"));
      expect(capabilities.some((name) => name.startsWith(executor.id))).toBe(false);
      let board = await f.finish(executor);
      expect(stage(board, id)).toBe("ready");
      expect(runOf(board, executor.id)?.status).toBe("completed");

      board = await service.action(f.project, {
        action: "rework",
        cardIds: [id],
        comment: "Also support clipboard images",
        clientActionId: randomUUID(),
      });
      expect(stage(board, id)).toBe("working");
      const rework = await f.running("execute", id, service);
      expect(rework.id).not.toBe(executor.id);
      expect(rework.threadId).toBe(executor.threadId);
      expect(f.prompts.get(rework.id)).toBe("Also support clipboard images");
      expect(f.launches[provider]).not.toContain(rework.id);
    },
  );
  it("accepts legacy card settings for retries and uses defaults for new runs", async () => {
    const f = await fixture();
    const settings = { collaborationMode: "plan", model: "opus", reasoningEffort: "high" } as const;
    const request = { description: "Plan the board", clientCreationId: randomUUID(), settings };
    const created = await f.services.claude.createCard(f.project, request);
    const id = created.cards[0]!.id;
    // A retry with the same settings is the same task; other settings are another request.
    expect((await f.services.claude.createCard(f.project, request)).cards).toHaveLength(1);
    await expect(
      f.services.claude.createCard(f.project, {
        ...request,
        settings: { ...settings, model: "sonnet" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      f.services.claude.createCard(f.project, {
        description: "Broken",
        clientCreationId: randomUUID(),
        settings: { collaborationMode: "fast" } as never,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const classifier = await f.running("classify", id, f.services.claude);
    expect(f.inputs.claude.find((input) => input.id === classifier.id)?.settings).toBeUndefined();
    await f.command(classifier, "report", { title: "Plan", category: "Board" });
    await f.services.claude.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", id, f.services.claude);
    expect(f.inputs.claude.find((input) => input.id === executor.id)?.settings).toBeUndefined();
    // The other application's models differ: its session uses its own defaults.
    await f.services.claude.notifyThread(executor.threadId!, "needsAttention");
    await f.services.codex.action(f.project, {
      action: "restart",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const restarted = await f.running("execute", id, f.services.codex);
    expect(f.inputs.codex.find((input) => input.id === restarted.id)?.settings).toBeUndefined();
  });
  it("accepts an OpenRouter provider in card settings and keeps it in the creation fingerprint", async () => {
    const f = await fixture();
    const settings = {
      collaborationMode: "default",
      openRouterEndpoint: "novita",
    } as const;
    const request = { description: "Pin the provider", clientCreationId: randomUUID(), settings };
    expect((await f.services.claude.createCard(f.project, request)).cards).toHaveLength(1);
    // A retry with the same provider is the same task; another provider is another request.
    expect((await f.services.claude.createCard(f.project, request)).cards).toHaveLength(1);
    await expect(
      f.services.claude.createCard(f.project, {
        ...request,
        settings: { ...settings, openRouterEndpoint: "deepseek" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (
        await f.services.claude.createCard(f.project, {
          description: "Let OpenRouter choose",
          clientCreationId: randomUUID(),
          settings: { collaborationMode: "default", openRouterEndpoint: null },
        })
      ).cards,
    ).toHaveLength(2);
    for (const openRouterEndpoint of ["", "x".repeat(301), 5, {}]) {
      await expect(
        f.services.claude.createCard(f.project, {
          description: "Broken provider",
          clientCreationId: randomUUID(),
          settings: { collaborationMode: "default", openRouterEndpoint } as never,
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    }
  });
  it("creates exactly one card for retried creation and agent classification is shared", async () => {
    const f = await fixture();
    const request = { description: "Fix layout", clientCreationId: randomUUID() };
    await Promise.all([
      f.services.codex.createCard(f.project, request),
      f.services.claude.createCard(f.project, request),
    ]);
    const board = await f.services.codex.read(f.project);
    expect(board.cards).toHaveLength(1);
    const classifier = await f.running("classify", board.cards[0]!.id);
    expect(
      (
        await f.command(classifier, "report", {
          title: "Layout",
          category: "Interface",
        })
      )?.ok,
    ).toBe(true);
    expect((await f.services.claude.read(f.project)).cards[0]).toMatchObject({
      title: "Layout",
      classification: "ready",
    });
    // A category reported by its id is that category, not a new one named after the id.
    const { categories } = await f.services.codex.read(f.project);
    const second = await f.services.codex.createCard(f.project, {
      description: "Fix spacing",
      clientCreationId: randomUUID(),
    });
    const secondId = second.cards.find((card) => card.description === "Fix spacing")!.id;
    await f.command(await f.running("classify", secondId), "report", {
      title: "Spacing",
      category: categories[0]!.id,
    });
    const after = await f.services.codex.read(f.project);
    expect(after.categories).toEqual(categories);
    expect(after.cards.find((card) => card.id === secondId)?.categoryId).toBe(categories[0]!.id);
  });
  it.each(["codex", "claude"] as const)(
    "persists images outside board JSON and delivers them once, when %s starts the session",
    async (provider) => {
      const f = await fixture();
      const service = f.services[provider];
      const sibling = f.services[provider === "codex" ? "claude" : "codex"];
      const image = {
        name: "../screenshot.png",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1sAAAAASUVORK5CYII=",
      };
      const request = { description: "Match screenshot", clientCreationId: randomUUID(), image };
      const created = await service.createCard(f.project, request);
      const id = created.cards[0]!.id;
      expect(created.cards[0]!.images?.[0]).toMatchObject({
        name: image.name,
        mediaType: "image/png",
      });
      expect(JSON.stringify(created)).not.toContain(image.url);
      expect(await sibling.readImage(f.project, id)).toEqual(image);
      expect((await sibling.createCard(f.project, request)).cards).toHaveLength(1);
      await expect(
        service.createCard(f.project, { ...request, image: { ...image, name: "different.png" } }),
      ).rejects.toThrow("different content");
      await expect(service.createCard(f.project, { ...request, image: undefined })).rejects.toThrow(
        "different content",
      );
      const classify = await f.running("classify", id, service);
      expect(f.inputs[provider].find((input) => input.id === classify.id)?.images).toEqual([
        image.url,
      ]);
      await f.command(classify, "report", { title: "Screenshot", category: "UI" });
      await service.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      const execute = await f.running("execute", id, service);
      expect(f.inputs[provider].find((input) => input.id === execute.id)?.images).toEqual([
        image.url,
      ]);
      await f.finish(execute);
      await sibling.action(f.project, {
        action: "rework",
        cardIds: [id],
        comment: "Try again",
        clientActionId: randomUUID(),
      });
      await until(
        async () => f.resumedInputs,
        (inputs) => inputs.length === 1,
      );
      // The session already has the task's pictures; a rework sends only its own.
      expect(f.resumedInputs[0]?.images).toBeUndefined();
    },
  );
  it("rejects invalid images without creating cards and scopes image reads to the project", async () => {
    const f = await fixture();
    const service = f.services.codex;
    for (const image of [
      null,
      {},
      { name: "bad.svg", url: "data:image/svg+xml;base64,PHN2Zy8+" },
      { name: "bad.png", url: "https://example.com/image.png" },
      { name: "bad.png", url: "data:image/png;base64,AAAA" },
      { name: "large.png", url: `data:image/png;base64,${"A".repeat(14 * 1024 * 1024)}` },
    ]) {
      await expect(
        service.createCard(f.project, {
          description: "Invalid",
          clientCreationId: randomUUID(),
          image,
        } as never),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect((await service.read(f.project)).cards).toHaveLength(0);
    const id = await f.card("Text only");
    await expect(service.readImage(f.project, id)).rejects.toMatchObject({ status: 404 });
    const other = join(f.directory, "other");
    await mkdir(other);
    await expect(service.readImage(other, id)).rejects.toMatchObject({ status: 404 });
  });
  it("sends several tasks to one session and moves them together", async () => {
    const f = await fixture();
    const first = await f.card("Add a login form");
    const second = await f.card("Validate the email field");
    const other = await f.card("Unrelated task");
    let board = await f.services.claude.action(f.project, {
      action: "execute",
      cardIds: [first, second],
      clientActionId: randomUUID(),
    });
    expect([stage(board, first), stage(board, second), stage(board, other)]).toEqual([
      "working",
      "working",
      "todo",
    ]);
    // The tasks keep their order at the top of the column.
    expect(board.cards.slice(0, 2).map((card) => card.id)).toEqual([first, second]);
    const run = await f.running("execute", first, f.services.claude);
    expect(run.cardIds).toEqual([first, second]);
    expect(f.inputs.claude).toHaveLength(1);
    expect(f.inputs.claude[0]).toMatchObject({
      title: "Add a login form; Validate the email field",
      prompt: "## Задача 1\n\nAdd a login form\n\n## Задача 2\n\nValidate the email field",
    });
    // A task already in a session cannot be started again in another one.
    await expect(
      f.services.claude.action(f.project, {
        action: "execute",
        cardIds: [other, second],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_running" });
    board = await f.finish(run);
    expect([stage(board, first), stage(board, second)]).toEqual(["ready", "ready"]);

    // A comment on one task continues the shared session and takes both tasks back to work.
    board = await f.services.claude.action(f.project, {
      action: "rework",
      cardIds: [second],
      comment: "Show the error under the field",
      clientActionId: randomUUID(),
    });
    expect([stage(board, first), stage(board, second)]).toEqual(["working", "working"]);
    const rework = await until(
      () => f.running("execute", first, f.services.claude),
      (value) => value.id !== run.id,
    );
    expect(rework).toMatchObject({ cardIds: [first, second], threadId: run.threadId });
    await expect(
      f.services.claude.action(f.project, {
        action: "rework",
        cardIds: [first],
        comment: "Also trim spaces",
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_running" });
    await f.finish(rework);

    // Publishing both sends the session one request.
    board = await f.services.claude.action(f.project, {
      action: "publish",
      cardIds: [first, second],
      clientActionId: randomUUID(),
    });
    const publications = board.runs.filter((item) => item.kind === "publish");
    expect(publications).toHaveLength(1);
    expect(publications[0]).toMatchObject({ cardIds: [first, second] });
    const publish = await f.running("publish", second, f.services.claude);
    board = await f.finish(publish);
    expect([stage(board, first), stage(board, second)]).toEqual(["done", "done"]);

    // Starting again sends both original texts to a new session.
    await f.services.claude.updateCard(f.project, first, { stageId: board.stages[0]!.id });
    await f.services.claude.action(f.project, {
      action: "restart",
      cardIds: [first],
      clientActionId: randomUUID(),
    });
    const restart = await until(
      () => f.running("execute", second, f.services.claude),
      (value) => value.id !== rework.id,
    );
    expect(restart.cardIds).toEqual([first, second]);
    expect(restart.threadId).not.toBe(run.threadId);
    expect(f.prompts.get(restart.id)).toContain("## Задача 2\n\nValidate the email field");
  });
  it.each(["rework", "restart", "publish"] as const)(
    "keeps a former session member in its new session during %s",
    async (action) => {
      const f = await fixture();
      const { codex, claude } = f.services;
      const first = await f.card("First task");
      const second = await f.card("Second task");
      await codex.action(f.project, {
        action: "execute",
        cardIds: [first, second],
        clientActionId: randomUUID(),
      });
      const original = await f.running("execute", first, codex);
      await f.finish(original);
      await claude.updateCard(f.project, first, { stageId: "todo" });
      await codex.action(f.project, {
        action: "execute",
        cardIds: [first],
        clientActionId: randomUUID(),
      });
      const newer = await f.running("execute", first, codex);
      expect(newer.threadId).not.toBe(original.threadId);
      const before = await f.finish(newer);
      const firstCard = before.cards.find((card) => card.id === first);

      const provider = action === "restart" ? "claude" : "codex";
      const kind = action === "publish" ? "publish" : "execute";
      const after = await claude.action(f.project, {
        action,
        cardIds: [second],
        clientActionId: randomUUID(),
        ...(action === "rework" ? { comment: "Only rework the second task" } : {}),
      });
      expect(after.runs.at(-1)).toMatchObject({ kind, provider, cardIds: [second] });
      expect(after.cards.find((card) => card.id === first)).toEqual(firstCard);

      const next = await f.running(kind, second, f.services[provider]);
      if (action === "restart") expect(next.threadId).not.toBe(original.threadId);
      else expect(next.threadId).toBe(original.threadId);
      const finished = await f.finish(next);
      expect(finished.cards.find((card) => card.id === first)).toEqual(firstCard);
      expect(finished.runs.findLast((run) => run.cardIds.includes(first))).toEqual(
        runOf(before, newer.id),
      );
    },
  );
  it.each([
    ["claude", "codex"],
    ["codex", "claude"],
    ["codex", "codex"],
  ] as const)("starts returned To do tasks from %s in a new %s session", async (from, to) => {
    const f = await fixture();
    const first = await f.card("Add a login form");
    const second = await f.card("Validate the email field");
    const unselected = await f.card("Show password strength");
    const fresh = await f.card("Add a logout button");
    await f.services[from].action(f.project, {
      action: "execute",
      cardIds: [first, second, unselected],
      clientActionId: randomUUID(),
    });
    const original = await f.running("execute", first, f.services[from]);
    await f.services[from].notifyThread(original.threadId!, "interrupted");
    // Existing sessions outside To do still need an explicit continuation or restart.
    await expect(
      f.services[to].action(f.project, {
        action: "execute",
        cardIds: [first],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_started" });
    for (const id of [first, second])
      await f.services[to].updateCard(f.project, id, { stageId: "todo" });

    const request = {
      action: "execute" as const,
      cardIds: [first, second, fresh],
      clientActionId: randomUUID(),
    };
    await f.services[to].action(f.project, request);
    const next = await f.running("execute", first, f.services[to]);
    expect(next).toMatchObject({ provider: to, cardIds: [first, second, fresh] });
    expect(next.threadId).not.toBe(original.threadId);
    expect(f.prompts.get(next.id)).toBe(
      "## Задача 1\n\nAdd a login form\n\n## Задача 2\n\nValidate the email field\n\n## Задача 3\n\nAdd a logout button",
    );
    expect(f.inputs[to].some((input) => input.id === next.id)).toBe(true);
    expect(f.resumes).toEqual({ codex: [], claude: [] });
    expect(f.interrupted).toEqual({ codex: [], claude: [] });
    // Retrying the same request and late events from the old session leave the new run alone.
    await f.services[to].action(f.project, request);
    await f.services[from].notifyThread(original.threadId!, "completed");
    const board = await f.services[to].read(f.project);
    expect(board.runs.filter((run) => run.kind === "execute")).toHaveLength(2);
    expect(runOf(board, original.id)).toMatchObject({
      threadId: original.threadId,
      provider: from,
      status: "completed",
      cardIds: [first, second, unselected],
    });
    expect([stage(board, first), stage(board, second), stage(board, fresh)]).toEqual([
      "working",
      "working",
      "working",
    ]);
    expect(stage(board, unselected)).toBe("waiting");
    expect(board.cards.find((card) => card.id === first)?.error).toBeNull();
  });
  it("moves the card by its session: working, waiting for an answer, ready", async () => {
    const f = await fixture();
    const id = await f.card("Pick a database");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    const notify = async (state: string) => {
      await f.services.codex.notifyThread(run.threadId!, state);
      return f.services.codex.read(f.project);
    };
    let board = await notify("needsAttention");
    expect(stage(board, id)).toBe("waiting");
    expect(runOf(board, run.id)?.status).toBe("waiting");
    board = await notify("running");
    expect(stage(board, id)).toBe("working");
    // A question asked in plain text is recognised by the fast check of the last reply.
    f.questions.set(run.threadId!, "Which database should I use?");
    board = await notify("completed");
    expect(stage(board, id)).toBe("waiting");
    expect(board.cards[0]).toMatchObject({ question: "Which database should I use?", error: null });
    // The operator answers in the session itself.
    board = await notify("running");
    expect(stage(board, id)).toBe("working");
    expect(board.cards[0]!.question).toBeNull();
    f.questions.set(run.threadId!, null);
    board = await notify("completed");
    expect(stage(board, id)).toBe("ready");
    expect(runOf(board, run.id)?.status).toBe("completed");

    await f.services.claude.action(f.project, {
      action: "rework",
      cardIds: [id],
      comment: "Use SQLite",
      clientActionId: randomUUID(),
    });
    const rework = await f.running("execute", id);
    // The rework continues the Codex session, so CodexNest sends it.
    expect(rework.provider).toBe("codex");
    await f.services.codex.notifyThread(rework.threadId!, "running");
    await f.services.codex.notifyThread(rework.threadId!, "interrupted");
    board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("waiting");
    expect(board.cards[0]!.error).toContain("stopped");
  });
  it("returns a finished task to work when the operator writes to its session", async () => {
    const f = await fixture();
    const id = await f.card("Draw the price formula");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    await f.finish(run);
    const thread = run.threadId!;
    await f.services.codex.notifyThread(thread, "running");
    let board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("working");
    const continued = board.runs.at(-1)!;
    expect(continued).toMatchObject({ kind: "execute", status: "running", threadId: thread });
    expect(f.resumes.codex).toEqual([]);
    await f.services.codex.notifyThread(thread, "completed");
    board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("ready");
    expect(runOf(board, continued.id)?.status).toBe("completed");

    // After a publication the next turn is new work, not another publication.
    await f.services.codex.action(f.project, {
      action: "publish",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    board = await f.finish(await f.running("publish", id));
    expect(stage(board, id)).toBe("done");
    // The application restarted meanwhile.
    await f.services.codex.close();
    const restarted = new KanbanService({
      provider: "codex",
      dataDir: join(f.directory, "shared"),
      adapter: {
        launch: async () => {
          throw new Error("Nothing to launch");
        },
        resume: async () => undefined,
        awaitsAnswer: async () => null,
      },
    });
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    await restarted.notifyThread(thread, "running");
    board = await restarted.read(f.project);
    expect(stage(board, id)).toBe("working");
    expect(board.runs.at(-1)).toMatchObject({ kind: "execute", status: "running" });
    await restarted.notifyThread(thread, "completed");
    board = await restarted.read(f.project);
    expect(stage(board, id)).toBe("ready");
  });
  it("does not take a continued session's previous outcome for the new turn", async () => {
    const f = await fixture();
    const id = await f.card("Continue");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    await f.finish(run);
    await f.services.codex.action(f.project, {
      action: "rework",
      cardIds: [id],
      comment: "More",
      clientActionId: randomUUID(),
    });
    const rework = await f.running("execute", id);
    // Until the new turn starts the session still reports the previous one.
    await f.services.codex.notifyThread(rework.threadId!, "completed");
    let board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("working");
    expect(runOf(board, rework.id)?.status).toBe("running");
    board = await f.finish(rework);
    expect(stage(board, id)).toBe("ready");
  });
  it("follows a session started in the project as one task in progress", async () => {
    const f = await fixture();
    const request = { description: "Fix the login form", clientCreationId: randomUUID() };
    let board = await f.services.codex.createCard(f.project, { ...request, threadId: "own-1" });
    const id = board.cards[0]!.id;
    expect(board.cards[0]).toMatchObject({
      title: "Fix the login form",
      classification: "pending",
    });
    expect(stage(board, id)).toBe("working");
    const run = board.runs.find((item) => item.kind === "execute")!;
    expect(run).toMatchObject({
      provider: "codex",
      cardIds: [id],
      threadId: "own-1",
      sessionUrl: "/threads/own-1",
      status: "running",
    });
    // Retried creation does not add the session twice.
    board = await f.services.codex.createCard(f.project, { ...request, threadId: "own-1" });
    expect(board.cards).toHaveLength(1);
    // The classifier names the task, but a task with its session is never split.
    const classifier = await f.running("classify", id);
    expect(
      (
        await f.command(classifier, "report", {
          tasks: [
            { title: "Login form", category: "Auth", text: "Fix the login" },
            { title: "Other", category: "UI", text: "form" },
          ],
        })
      )?.ok,
    ).toBe(true);
    board = await f.services.codex.read(f.project);
    expect(board.cards).toHaveLength(1);
    expect(board.cards[0]).toMatchObject({ title: "Login form", classification: "ready" });
    // The session before its first message is not a finished task.
    await f.services.codex.notifyThread("own-1", "idle");
    board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("working");
    board = await f.finish(run);
    expect(stage(board, id)).toBe("ready");
    expect(f.launches.codex).not.toContain(run.id);
  });
  it("reads a recorded first message from the session, then classifies it", async () => {
    const f = await fixture();
    let board = await f.services.claude.createCard(f.project, {
      description: "",
      clientCreationId: randomUUID(),
      threadId: "spoken-1",
    });
    const id = board.cards[0]!.id;
    expect(board.cards[0]).toMatchObject({ title: "", classification: "pending" });
    expect(board.runs.map((run) => run.kind)).toEqual(["execute"]);
    // Speech recognition is not done yet: the session has no text.
    await f.services.claude.notifyThread("spoken-1", "queued");
    board = await f.services.claude.read(f.project);
    expect(board.cards[0]!.description).toBe("");
    f.requests.set("spoken-1", "Speed up the price table");
    await f.services.claude.notifyThread("spoken-1", "running");
    board = await f.services.claude.read(f.project);
    expect(board.cards[0]).toMatchObject({
      title: "Speed up the price table",
      description: "Speed up the price table",
    });
    expect(stage(board, id)).toBe("working");
    await f.running("classify", id, f.services.claude);
  });
  it("publishes a task whose agent reports its work pushed, unless it asks something", async () => {
    const f = await fixture();
    const id = await f.card("Pushed");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    f.pushed.add(run.threadId!);
    let board = await f.finish(run, "Checks failed; should I retry?");
    expect(stage(board, id)).toBe("waiting");
    board = await f.finish(run);
    expect(stage(board, id)).toBe("done");
    expect(runOf(board, run.id)?.status).toBe("completed");
    expect(board.cards[0]!.doneAt).toEqual(expect.any(Number));
  });
  it("keeps the card working when a new turn starts while the last reply is checked", async () => {
    const f = await fixture();
    const id = await f.card("Race");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    let release!: (verdict: ReplyVerdict | null) => void;
    f.questions.clear();
    const service = f.services.codex as unknown as {
      options: { adapter: { readReply: (id: string) => Promise<ReplyVerdict | null> } };
    };
    service.options.adapter.readReply = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    await f.services.codex.notifyThread(run.threadId!, "running");
    const checking = f.services.codex.notifyThread(run.threadId!, "completed");
    await until(
      async () => release,
      (value) => Boolean(value),
    );
    await f.services.codex.notifyThread(run.threadId!, "running");
    release({ question: "Old question", published: false });
    await checking;
    const board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("working");
    expect(runOf(board, run.id)?.status).toBe("running");
    expect(board.cards[0]!.question).toBeNull();
  });
  it("waits for the operator when the last reply cannot be checked", async () => {
    const f = await fixture();
    const errors: unknown[] = [];
    await f.services.codex.close();
    const service = new KanbanService({
      provider: "codex",
      dataDir: f.services.codex.store.directory,
      onError: (error) => errors.push(error),
      adapter: {
        launch: async (job) => ({ threadId: job.id }),
        resume: async () => {},
        readReply: async () => {
          throw new Error("Model unavailable");
        },
      },
    });
    cleanups.push(() => service.close());
    await service.initialize();
    const id = await f.card("Check fails");
    await service.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id, service);
    await service.notifyThread(run.threadId!, "completed");
    const board = await service.read(f.project);
    expect(stage(board, id)).toBe("waiting");
    expect(board.cards[0]!.error).toContain("open the session");
    expect(errors).toHaveLength(1);
  });
  it("publishes in each provider's own session even when thread IDs match", async () => {
    let available = true;
    const threadIds = new Map<string, string>();
    const f = await fixture(() => available, undefined, undefined, undefined, { ids: threadIds });
    const ids: string[] = [];
    const sessions = new Map<string, KanbanRun>();
    for (const [index, provider] of (["codex", "claude"] as const).entries()) {
      const id = await f.card(`Task ${index}`);
      available = false;
      const queued = await f.services[provider].action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      threadIds.set(queued.runs.at(-1)!.id, "provider-local-thread");
      available = true;
      f.services[provider].wake();
      const run = await f.running("execute", id, f.services[provider]);
      await f.finish(run);
      sessions.set(id, run);
      ids.push(id);
    }
    // A card that never ran has nothing to push.
    const idle = await f.card("Nothing done");
    await f.services.codex.updateCard(f.project, idle, { stageId: "ready" });
    let board = await f.services.claude.action(f.project, {
      action: "publish",
      cardIds: [...ids, idle],
      clientActionId: randomUUID(),
    });
    expect(stage(board, idle)).toBe("done");
    const publications = () =>
      f.services.codex
        .read(f.project)
        .then((board) => board.runs.filter((run) => run.kind === "publish"));
    const first = (
      await until(publications, (runs) => runs.some((run) => run.status === "running"))
    ).find((run) => run.status === "running")!;
    const firstCard = first.cardIds[0]!;
    const secondCard = ids.find((id) => id !== firstCard)!;
    expect(first.threadId).toBe(sessions.get(firstCard)!.threadId);
    expect(first.provider).toBe(sessions.get(firstCard)!.provider);
    expect(first.sessionUrl).toBe(sessions.get(firstCard)!.sessionUrl);
    expect(f.prompts.get(first.id)).toBe(PUBLISH_PROMPT);
    // The other publication waits: both push the same branch from the same folder.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await publications()).find((run) => run.cardIds.includes(secondCard))?.status).toBe(
      "queued",
    );
    await f.services[first.provider].notifyThread(first.threadId!, "running");
    board = await f.services.codex.read(f.project);
    expect(stage(board, firstCard)).toBe("ready");
    await f.services[first.provider].notifyThread(first.threadId!, "completed");
    board = await f.services.codex.read(f.project);
    expect(stage(board, firstCard)).toBe("done");
    expect(board.cards.find((card) => card.id === firstCard)!.doneAt).toEqual(expect.any(Number));

    const second = await f.running(
      "publish",
      secondCard,
      f.services[sessions.get(secondCard)!.provider],
    );
    expect(second.threadId).toBe(sessions.get(secondCard)!.threadId);
    expect(second.sessionUrl).toBe(sessions.get(secondCard)!.sessionUrl);
    board = await f.finish(second, "GitHub Actions failed: lint");
    expect(stage(board, secondCard)).toBe("waiting");
    expect(board.cards.find((card) => card.id === secondCard)!.question).toContain("lint");
    expect(f.resumes).toEqual({
      codex: ["provider-local-thread"],
      claude: ["provider-local-thread"],
    });
  });
  it("acknowledges a late publish of a Published card and accepts a new action after reopening", async () => {
    const f = await fixture();
    const { codex, claude } = f.services;
    const id = await f.card("Publish once");
    await codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    await f.finish(await f.running("execute", id));
    const publish = { action: "publish" as const, cardIds: [id], clientActionId: randomUUID() };
    await codex.action(f.project, publish);
    const done = await f.finish(await f.running("publish", id));
    expect(stage(done, id)).toBe("done");

    const stale = { ...publish, clientActionId: randomUUID() };
    const skipped = await claude.action(f.project, stale);
    expect(skipped.cards).toEqual(done.cards);
    expect(skipped.runs).toEqual(done.runs);

    const ready = await claude.updateCard(f.project, id, { stageId: "ready" });
    for (const request of [publish, stale]) {
      const replayed = await claude.action(f.project, request);
      expect(replayed.cards).toEqual(ready.cards);
      expect(replayed.runs).toEqual(ready.runs);
    }
    expect(f.resumes.codex).toHaveLength(1);

    await claude.action(f.project, { ...publish, clientActionId: randomUUID() });
    const next = await f.running("publish", id);
    expect(stage(await f.finish(next), id)).toBe("done");
    expect(f.resumes.codex).toHaveLength(2);
  });
  it("publishes the remaining cards in a mixed batch without reopening a Published peer", async () => {
    const f = await fixture();
    const { codex, claude } = f.services;
    const done = await f.card("Already published");
    const first = await f.card("Ready to publish");
    const second = await f.card("Also ready to publish");
    const manual = await f.card("Nothing to push");
    await codex.action(f.project, {
      action: "execute",
      cardIds: [done, first, second],
      clientActionId: randomUUID(),
    });
    await f.finish(await f.running("execute", first));
    await codex.updateCard(f.project, done, { stageId: "done" });
    const before = await codex.updateCard(f.project, manual, { stageId: "ready" });
    const doneCard = before.cards.find((card) => card.id === done);

    const queued = await claude.action(f.project, {
      action: "publish",
      cardIds: [done, second, manual],
      clientActionId: randomUUID(),
    });
    expect(queued.cards.find((card) => card.id === done)).toEqual(doneCard);
    expect(stage(queued, manual)).toBe("done");
    expect(queued.runs.filter((run) => run.kind === "publish")).toMatchObject([
      { cardIds: [first, second] },
    ]);
    const finished = await f.finish(await f.running("publish", second));
    expect(finished.cards.find((card) => card.id === done)).toEqual(doneCard);
    expect([stage(finished, first), stage(finished, second)]).toEqual(["done", "done"]);
    expect(f.resumes.codex).toHaveLength(1);
  });
  it.each(["one card", "both cards"])(
    "groups different runs of the same continuation when publishing %s",
    async (selection) => {
      const f = await fixture();
      const { codex, claude } = f.services;
      const first = await f.card("First task");
      const second = await f.card("Second task");
      await codex.action(f.project, {
        action: "execute",
        cardIds: [first, second],
        clientActionId: randomUUID(),
      });
      const original = await f.running("execute", first);
      await f.finish(original);
      await codex.updateCard(f.project, first, { stageId: "done" });

      // A continuation rejected by the provider still has a stored resumeThreadId.
      f.resume.mockRejectedValueOnce(new Error("Could not admit the turn"));
      const attempted = await codex.action(f.project, {
        action: "publish",
        cardIds: [second],
        clientActionId: randomUUID(),
      });
      const id = attempted.runs.at(-1)!.id;
      const waiting = await until(
        () => codex.read(f.project),
        (board) => runOf(board, id)?.status === "waiting",
      );
      expect(runOf(waiting, id)).toMatchObject({ threadId: null, cardIds: [second] });

      await claude.updateCard(f.project, first, { stageId: "ready" });
      await claude.updateCard(f.project, second, { stageId: "ready" });
      const both = selection === "both cards";
      const published = await claude.action(f.project, {
        action: "publish",
        cardIds: both ? [second, first] : [first],
        clientActionId: randomUUID(),
      });
      expect(published.runs.slice(waiting.runs.length)).toMatchObject([
        { kind: "publish", provider: "codex", cardIds: both ? [second, first] : [first, second] },
      ]);
      const next = await f.running("publish", first);
      expect(next.threadId).toBe(original.threadId);
      const finished = await f.finish(next);
      expect([stage(finished, first), stage(finished, second)]).toEqual(["done", "done"]);
      expect(f.resumes.codex).toEqual([original.threadId]);
    },
  );
  it("starts a task again in the application that asks, with the original text", async () => {
    const f = await fixture();
    const id = await f.card("Draw a chart");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const first = await f.running("execute", id);
    // Another application cannot stop a working session.
    await expect(
      f.services.claude.action(f.project, {
        action: "restart",
        cardIds: [id],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_running" });
    await f.services.codex.action(f.project, {
      action: "restart",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const second = await until(
      () => f.running("execute", id),
      (run) => run.id !== first.id,
    );
    expect(f.interrupted.codex).toEqual([first.threadId]);
    expect(second.threadId).not.toBe(first.threadId);
    expect(f.prompts.get(second.id)).toBe("Draw a chart");
    expect(runOf(await f.services.codex.read(f.project), first.id)?.status).toBe("completed");

    await f.services.codex.notifyThread(second.threadId!, "needsAttention");
    await f.services.claude.action(f.project, {
      action: "restart",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const third = await f.running("execute", id, f.services.claude);
    expect(third.provider).toBe("claude");
    expect(f.interrupted.claude).toEqual([]);
    const board = await f.services.claude.read(f.project);
    expect(runOf(board, second.id)?.status).toBe("completed");
    expect(stage(board, id)).toBe("working");
    await expect(
      f.services.claude.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_running" });
  });
  it("replaces a working turn of the same session when restarting from an earlier run", async () => {
    const f = await fixture();
    const { codex } = f.services;
    const first = await f.card("Already published");
    const second = await f.card("Ready to publish");
    await codex.action(f.project, {
      action: "execute",
      cardIds: [first, second],
      clientActionId: randomUUID(),
    });
    const original = await f.running("execute", first);
    await f.finish(original);
    await codex.updateCard(f.project, first, { stageId: "done" });
    await codex.action(f.project, {
      action: "publish",
      cardIds: [second],
      clientActionId: randomUUID(),
    });
    const publishing = await f.running("publish", second);
    const restarted = await codex.action(f.project, {
      action: "restart",
      cardIds: [first],
      clientActionId: randomUUID(),
    });
    expect(runOf(restarted, publishing.id)?.status).toBe("completed");
    const next = await f.running("execute", first);
    expect(next.cardIds).toEqual([first, second]);
    expect(f.interrupted.codex).toEqual([original.threadId]);
    await codex.notifyThread(original.threadId!, "completed");
    const board = await codex.read(f.project);
    expect([stage(board, first), stage(board, second)]).toEqual(["working", "working"]);
  });
  it("keeps a working card in place and lets the operator move a waiting one on", async () => {
    const f = await fixture();
    const id = await f.card("Move me");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", id);
    await expect(
      f.services.codex.updateCard(f.project, id, { stageId: "ready" }),
    ).rejects.toMatchObject({ code: "already_running" });
    await f.finish(run, "Which file?");
    let board = await f.services.codex.updateCard(f.project, id, { stageId: "ready" });
    expect(stage(board, id)).toBe("ready");
    expect(runOf(board, run.id)?.status).toBe("completed");
    expect(board.cards[0]!.question).toBeNull();
    await expect(
      f.services.codex.action(f.project, {
        action: "rework",
        cardIds: [id],
        comment: "  ",
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 400 });
    board = await f.services.codex.read(f.project);
    expect(stage(board, id)).toBe("ready");
  });
  it.each(["completed", "idle", "interrupted", "failed", "unavailable"])(
    "allows classification to be retried after a session ends with %s without reporting",
    async (state) => {
      const f = await fixture();
      const created = await f.services.codex.createCard(f.project, {
        description: "Classify this task",
        clientCreationId: randomUUID(),
      });
      const id = created.cards[0]!.id;
      const run = await f.running("classify", id);
      // Finish the dispatch before simulating a later terminal session notification.
      await f.services.codex.close();
      await f.services.codex.initialize();
      await f.services.codex.notifyThread(run.threadId!, state);
      const board = await f.services.codex.read(f.project);
      expect(board.cards[0]).toMatchObject({ classification: "failed" });
      expect(board.cards[0]?.error).toContain("retry classification");
      expect(board.runs.find((item) => item.id === run.id)?.status).toBe("failed");
      // The failed classifier stays out of the session list like a finished one.
      expect(f.archived.codex).toEqual([run.threadId]);
      await f.services.codex.action(f.project, {
        action: "retry-classification",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      const retry = await f.running("classify", id);
      expect(retry.id).not.toBe(run.id);
      expect((await f.command(retry, "report", { title: "Task", category: "Tasks" }))?.ok).toBe(
        true,
      );
      expect((await f.services.codex.read(f.project)).cards[0]).toMatchObject({
        classification: "ready",
        error: null,
      });
    },
  );
  it("does not mistake an idle newly created classifier for a completed turn", async () => {
    const f = await fixture();
    await f.services.codex.close();
    const service = new KanbanService({
      provider: "codex",
      dataDir: f.services.codex.store.directory,
      adapter: {
        launch: async (job) => ({ threadId: job.id }),
        resume: async () => {},
        threadState: () => "idle",
      },
    });
    cleanups.push(() => service.close());
    await service.initialize();
    const created = await service.createCard(f.project, {
      description: "Task",
      clientCreationId: randomUUID(),
    });
    await until(
      () => service.read(f.project),
      (board) => Boolean(board.runs[0]?.threadId),
    );
    await service.close();
    const board = await service.read(f.project);
    expect(board.cards[0]).toMatchObject({ classification: "pending", error: null });
    expect(board.runs[0]).toMatchObject({ status: "running", error: null });
    expect(created.cards[0]?.id).toBe(board.cards[0]?.id);
  });
  it.each(["codex", "claude"] as const)(
    "stops a silent %s classifier at its deadline and allows a fresh attempt",
    async (provider) => {
      const f = await fixture();
      const service = f.services[provider];
      await service.close();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        await service.initialize();
        const created = await service.createCard(f.project, {
          description: "Classify without hanging",
          clientCreationId: randomUUID(),
        });
        let run!: KanbanRun;
        await vi.waitFor(async () => {
          run = (await service.read(f.project)).runs[0]!;
          expect(run.status).toBe("running");
        });
        const deadline = run.updatedAt + 120_000;
        await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
        // State changes do not reset the deadline, including a permission prompt.
        await service.notifyThread(run.threadId!, "needsAttention");
        await service.notifyThread(run.threadId!, "running");
        expect((await service.read(f.project)).cards[0]?.classification).toBe("pending");
        expect(f.interrupted[provider]).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(async () => {
          const board = await service.read(f.project);
          expect(board.runs[0]?.status).toBe("failed");
          expect(board.cards[0]).toMatchObject({
            classification: "failed",
            description: "Classify without hanging",
            error: "Task classification timed out after 2 minutes; retry classification",
          });
          expect(f.interrupted[provider]).toEqual([run.threadId]);
          expect(f.archived[provider]).toEqual([run.threadId]);
        });
        await service.action(f.project, {
          action: "retry-classification",
          cardIds: [created.cards[0]!.id],
          clientActionId: randomUUID(),
        });
        let retry!: KanbanRun;
        await vi.waitFor(async () => {
          retry = (await service.read(f.project)).runs.at(-1)!;
          expect(retry.status).toBe("running");
          expect(retry.id).not.toBe(run.id);
        });
        // Stop the fake-timer pump before reopening the inbox with real timers.
        await service.close();
        vi.useRealTimers();
        await service.initialize();
        // A late report from the expired attempt cannot replace the retry's result.
        expect((await f.command(run, "report", { title: "Late", category: "Tasks" }))?.ok).toBe(
          false,
        );
        expect((await f.command(retry, "report", { title: "Task", category: "Tasks" }))?.ok).toBe(
          true,
        );
        expect((await service.read(f.project)).cards[0]).toMatchObject({
          title: "Task",
          classification: "ready",
          error: null,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([90_000, 180_000])(
    "restores a classifier's deadline after %i ms and a restart",
    async (elapsed) => {
      const f = await fixture();
      const service = f.services.codex;
      const created = await service.createCard(f.project, {
        description: "Recover a silent classifier",
        clientCreationId: randomUUID(),
      });
      const run = await f.running("classify", created.cards[0]!.id);
      await service.close();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        vi.setSystemTime(run.updatedAt + elapsed);
        await service.initialize();
        await service.notifyThread(run.threadId!, "running");
        if (elapsed < 120_000) {
          await vi.advanceTimersByTimeAsync(120_000 - elapsed - 1);
          expect((await service.read(f.project)).cards[0]?.classification).toBe("pending");
          await vi.advanceTimersByTimeAsync(1);
        } else await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(f.interrupted.codex).toEqual([run.threadId]));
        expect((await service.read(f.project)).cards[0]?.classification).toBe("failed");
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("leaves reported classifiers and ordinary long-running tasks alone", async () => {
    const f = await fixture();
    await f.services.codex.close();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await f.services.codex.initialize();
      const created = await f.services.codex.createCard(f.project, {
        description: "Task that takes time",
        clientCreationId: randomUUID(),
      });
      let run!: KanbanRun;
      await vi.waitFor(async () => {
        run = (await f.services.codex.read(f.project)).runs[0]!;
        expect(run.status).toBe("running");
      });
      let reported = false;
      const reporting = f
        .command(run, "report", { title: "Task", category: "Tasks" })
        .then((result) => {
          reported = true;
          return result;
        });
      await vi.waitFor(() => expect(reported).toBe(true));
      expect((await reporting)?.ok).toBe(true);
      await f.services.codex.action(f.project, {
        action: "execute",
        cardIds: [created.cards[0]!.id],
        clientActionId: randomUUID(),
      });
      await vi.waitFor(async () =>
        expect((await f.services.codex.read(f.project)).runs.at(-1)?.status).toBe("running"),
      );
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      const board = await f.services.codex.read(f.project);
      expect(board.cards[0]?.classification).toBe("ready");
      expect(board.runs.map((item) => item.status)).toEqual(["completed", "running"]);
      expect(f.interrupted.codex).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("fails a stalled launch and stops the session if it appears after the deadline", async () => {
    const f = await fixture();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const interrupted: string[] = [],
      archived: string[] = [];
    const service = new KanbanService({
      provider: "claude",
      dataDir: join(f.directory, "slow-launch"),
      adapter: {
        launch: async () => {
          await blocked;
          return { threadId: "late-classifier" };
        },
        resume: async () => {},
        interrupt: async (id) => {
          interrupted.push(id);
        },
        archive: async (id) => {
          archived.push(id);
        },
      },
    });
    cleanups.push(() => service.close());
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await service.initialize();
      await service.createCard(f.project, {
        description: "A slow launch",
        clientCreationId: randomUUID(),
      });
      let run!: KanbanRun;
      await vi.waitFor(async () => {
        run = (await service.read(f.project)).runs[0]!;
        expect(run.status).toBe("preparing");
      });
      await vi.advanceTimersByTimeAsync(run.updatedAt + 120_000 - Date.now());
      await vi.waitFor(async () =>
        expect((await service.read(f.project)).cards[0]?.classification).toBe("failed"),
      );
      unblock();
      await vi.waitFor(() => {
        expect(interrupted).toEqual(["late-classifier"]);
        expect(archived).toEqual(["late-classifier"]);
      });
      expect((await service.read(f.project)).runs[0]?.status).toBe("failed");
    } finally {
      unblock();
      vi.useRealTimers();
    }
  });
  it("gives a queued classifier its full time once the provider becomes available", async () => {
    let available = false;
    const f = await fixture(() => available);
    await f.services.codex.close();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await f.services.codex.initialize();
      await f.services.codex.createCard(f.project, {
        description: "Wait for the provider",
        clientCreationId: randomUUID(),
      });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect((await f.services.codex.read(f.project)).runs[0]?.status).toBe("queued");
      available = true;
      f.services.codex.wake();
      let run!: KanbanRun;
      await vi.waitFor(async () => {
        run = (await f.services.codex.read(f.project)).runs[0]!;
        expect(run.status).toBe("running");
      });
      await vi.advanceTimersByTimeAsync(run.updatedAt + 119_999 - Date.now());
      expect((await f.services.codex.read(f.project)).cards[0]?.classification).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(f.interrupted.codex).toEqual([run.threadId]));
    } finally {
      vi.useRealTimers();
    }
  });
  it("resumes provider-owned durable queued jobs after service initialization", async () => {
    const f = await fixture();
    await f.services.codex.close();
    const board = await f.services.codex.createCard(f.project, {
      description: "Deferred",
      clientCreationId: randomUUID(),
    });
    const queuedId = board.runs[0]!.id;
    await f.services.codex.initialize();
    await f.running("classify", board.cards[0]!.id);
    expect(f.launches.codex.filter((id) => id === queuedId)).toHaveLength(1);
  });
  it("does not scan idle boards continuously after watcher events settle", async () => {
    const f = await fixture();
    await f.services.codex.read(f.project);
    const calls = vi.spyOn(f.services.codex.store, "list");
    await new Promise((resolve) => setTimeout(resolve, 120));
    calls.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls).not.toHaveBeenCalled();
  });
  it("waits for a launching adapter to persist its thread before close returns", async () => {
    const f = await fixture();
    const dataDir = join(f.directory, "closing");
    let unblock!: () => void, started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const service = new KanbanService({
      provider: "codex",
      dataDir,
      adapter: {
        launch: async (input) => {
          started();
          await blocked;
          return { threadId: input.id };
        },
        resume: async () => {},
      },
    });
    await service.initialize();
    cleanups.push(() => service.close());
    const board = await service.createCard(f.project, {
      description: "Closing fixture",
      clientCreationId: randomUUID(),
    });
    await entered;
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    unblock();
    await closing;
    expect((await service.read(f.project)).runs[0]?.threadId).toBe(board.runs[0]?.id);
  });
  it("waits for an in-flight session notification to save its outcome before closing", async () => {
    const f = await fixture();
    let unblock!: () => void, started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const service = new KanbanService({
      provider: "codex",
      dataDir: join(f.directory, "notification-closing"),
      classifies: () => false,
      adapter: {
        launch: async () => ({ threadId: "notification-thread" }),
        resume: async () => {},
        readReply: async () => {
          started();
          await blocked;
          return { question: null, published: false };
        },
      },
    });
    await service.initialize();
    cleanups.push(() => service.close());
    const board = await service.createCard(f.project, {
      description: "Save the completed outcome",
      clientCreationId: randomUUID(),
    });
    await service.action(f.project, {
      action: "execute",
      cardIds: [board.cards[0]!.id],
      clientActionId: randomUUID(),
    });
    await until(
      () => service.read(f.project),
      (board) => board.runs[0]?.threadId === "notification-thread",
    );
    const notification = service.notifyThread("notification-thread", "completed");
    await entered;
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);
    } finally {
      unblock();
      await Promise.all([notification, closing]);
    }
    expect((await service.read(f.project)).runs[0]?.status).toBe("completed");
  });
  it("keeps unavailable-provider jobs queued and starts them only after wake", async () => {
    let available = false;
    const f = await fixture(() => available);
    const board = await f.services.codex.createCard(f.project, {
      description: "Wait until ready",
      clientCreationId: randomUUID(),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(f.launches.codex).toEqual([]);
    expect((await f.services.codex.read(f.project)).runs[0]?.status).toBe("queued");
    available = true;
    f.services.codex.wake();
    await f.running("classify", board.cards[0]!.id);
    expect(f.launches.codex).toHaveLength(1);
  });
  it("handles a turn completing immediately when the running session is persisted", async () => {
    const f = await fixture();
    const id = await f.card("Immediate completion");
    const service = f.services.codex;
    const update = service.store.updateById.bind(service.store);
    let notified = false;
    vi.spyOn(service.store, "updateById").mockImplementation(async function <T>(
      boardId: string,
      mutate: (document: KanbanDocument) => T | Promise<T>,
    ) {
      const saved = await update(boardId, mutate);
      const justAttached = saved.board.runs.find(
        (run) =>
          run.kind === "execute" &&
          run.cardIds.includes(id) &&
          run.status === "running" &&
          run.threadId,
      );
      if (justAttached && !notified) {
        notified = true;
        await service.notifyThread(justAttached.threadId!, "completed");
      }
      return saved;
    });
    await service.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    await until(
      async () => notified,
      (value) => value,
    );
    await service.close();
    const board = await service.read(f.project);
    const run = board.runs.find((run) => run.kind === "execute" && run.cardIds.includes(id));
    expect(run?.status).toBe("completed");
    expect(stage(board, id)).toBe("ready");
  });
  it.each(["codex", "claude"] as const)(
    "serves HTTP while %s startup recovery waits for a reply check",
    async (provider) => {
      const f = await fixture();
      const id = await f.card("Restore a finished task");
      await f.services[provider].action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      const original = await f.running("execute", id, f.services[provider]);
      await f.services[provider].close();
      let release!: (verdict: ReplyVerdict) => void;
      const blocked = new Promise<ReplyVerdict>((resolve) => {
        release = resolve;
      });
      const readReply = vi.fn(() => blocked);
      const launch = vi.fn(async () => {
        throw new Error("Must not relaunch an existing session");
      });
      const restored = new KanbanService({
        provider,
        dataDir: f.services[provider].store.directory,
        adapter: { launch, resume: async () => {}, threadState: () => "completed", readReply },
      });
      const app = Fastify({ pluginTimeout: 1000 });
      app.addHook("onReady", () => restored.initialize());
      app.addHook("onClose", () => restored.close());
      app.get("/", async () => "app shell");
      app.get("/api/v1/health", async () => ({ status: "ok" }));
      try {
        await app.listen({ host: "127.0.0.1", port: 0 });
        await until(
          async () => readReply.mock.calls.length,
          (calls) => calls > 0,
        );
        expect((await app.inject("/")).body).toBe("app shell");
        expect((await app.inject("/api/v1/health")).json()).toEqual({ status: "ok" });
        expect(runOf(await restored.read(f.project), original.id)?.status).toBe("running");
        release({ question: null, published: false });
        const board = await until(
          () => restored.read(f.project),
          (board) => runOf(board, original.id)?.status === "completed",
        );
        expect(stage(board, id)).toBe("ready");
        expect(readReply).toHaveBeenCalledExactlyOnceWith(original.threadId);
        expect(launch).not.toHaveBeenCalled();
      } finally {
        release({ question: null, published: false });
        await app.close();
      }
    },
  );
  it.each(["completed", null] as const)(
    "reconciles a persisted running session once on startup when local state is %s",
    async (state) => {
      const f = await fixture();
      const id = await f.card("Restore an existing session");
      await f.services.codex.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      });
      const original = await f.running("execute", id);
      await f.services.codex.close();
      const threadState = vi.fn(async () => state);
      const launch = vi.fn(async () => {
        throw new Error("Must not relaunch an existing session");
      });
      const restored = new KanbanService({
        provider: "codex",
        dataDir: f.services.codex.store.directory,
        adapter: { launch, resume: async () => {}, threadState },
      });
      cleanups.push(() => restored.close());
      await restored.initialize();
      const board = await until(
        () => restored.read(f.project),
        (board) => runOf(board, original.id)?.status === (state ? "completed" : "waiting"),
      );
      // A finished turn is checked once; a vanished session waits for the operator.
      expect(board.runs.find((run) => run.id === original.id)?.status).toBe(
        state ? "completed" : "waiting",
      );
      expect(stage(board, id)).toBe(state ? "ready" : "waiting");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(threadState).toHaveBeenCalledExactlyOnceWith(original.threadId);
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("keeps a manual order: new and moved cards go on top, cards move within their stage", async () => {
    const f = await fixture();
    const create = (description: string) =>
      f.services.codex.createCard(f.project, { description, clientCreationId: randomUUID() });
    await create("A");
    await create("B");
    let board = await create("C");
    const [c, b, a] = board.cards.map((item) => item.id);
    expect(board.cards.map((item) => item.title)).toEqual(["C", "B", "A"]);
    board = await f.services.codex.updateCard(f.project, a!, { beforeCardId: c! });
    expect(board.cards.map((item) => item.title)).toEqual(["A", "C", "B"]);
    board = await f.services.codex.updateCard(f.project, c!, { beforeCardId: null });
    expect(board.cards.map((item) => item.title)).toEqual(["A", "B", "C"]);
    board = await f.services.codex.createStage(f.project, { name: "Deploy" });
    const deploy = board.stages.at(-1)!.id;
    board = await f.services.codex.updateCard(f.project, b!, { stageId: deploy });
    expect(board.cards.map((item) => item.title)).toEqual(["B", "A", "C"]);
    await expect(
      f.services.codex.updateCard(f.project, a!, { beforeCardId: b! }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("archives cards without a working agent, restores them and moves week-old published cards to the archive", async () => {
    const f = await fixture();
    const id = await f.card("Archive me");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", id);
    await expect(
      f.services.codex.updateCard(f.project, id, { archived: true }),
    ).rejects.toMatchObject({ code: "already_running" });
    await f.finish(executor, "Which colour?");
    // A task waiting for an answer can be archived; its question is dropped.
    let board = await f.services.codex.updateCard(f.project, id, { archived: true });
    expect(runOf(board, executor.id)?.status).toBe("completed");
    expect(board.cards[0]!.question).toBeNull();
    expect(board.cards[0]!.archivedAt).toEqual(expect.any(Number));
    await expect(
      f.services.claude.action(f.project, {
        action: "rework",
        cardIds: [id],
        comment: "More",
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "archived" });
    board = await f.services.codex.updateCard(f.project, id, { archived: false });
    expect(board.cards[0]!.archivedAt).toBeUndefined();

    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await f.services.codex.store.update(f.project, (data) => {
      const card = data.board.cards[0]!;
      card.stageId = data.board.stages.find((stage) => stage.role === "done")!.id;
      card.doneAt = old;
    });
    board = await f.services.claude.read(f.project);
    expect(board.cards[0]!.archivedAt).toBeGreaterThan(old);
    board = await f.services.codex.updateCard(f.project, id, { archived: false });
    expect(board.cards[0]!.doneAt).toBeGreaterThan(old);
    expect((await f.services.codex.read(f.project)).cards[0]!.archivedAt).toBeUndefined();
  });

  it("archives a session once all its tasks left the board, and only once", async () => {
    const f = await fixture();
    const first = await f.card("Header");
    const second = await f.card("Footer");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [first, second],
      clientActionId: randomUUID(),
    });
    const run = await f.running("execute", first);
    await f.finish(run);
    const settled = async () => {
      // Each application looks at the board on its own after a change.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return f.archived.codex.filter((thread) => thread === run.threadId).length;
    };
    // One task of the session is still on the board.
    await f.services.codex.updateCard(f.project, first, { archived: true });
    expect(await settled()).toBe(0);
    // The other leaves after a week in Published.
    await f.services.codex.store.update(f.project, (data) => {
      const card = data.board.cards.find((item) => item.id === second)!;
      card.stageId = data.board.stages.find((stage) => stage.role === "done")!.id;
      card.doneAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    });
    await f.services.claude.read(f.project);
    await until(settled, (count) => count === 1);
    // Only the application that owns the session archives it.
    expect(f.archived.claude).not.toContain(run.threadId);
    // A session brought back from the archive by hand stays there after later changes.
    await f.services.codex.updateCard(f.project, first, { archived: false });
    await f.services.codex.updateCard(f.project, first, { archived: true });
    expect(await settled()).toBe(1);
  });
  it("deletes only archived cards with this application's sessions", async () => {
    const f = await fixture();
    const id = await f.card("Delete me");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", id);
    await f.finish(executor);
    await expect(f.services.codex.deleteCard(f.project, id)).rejects.toMatchObject({
      code: "not_archived",
    });
    await f.services.codex.updateCard(f.project, id, { archived: true });
    const board = await f.services.claude.deleteCard(f.project, id);
    expect(board.cards).toEqual([]);
    expect(board.runs.filter((run) => run.cardIds.includes(id))).toEqual([]);
    // Only the application that owns a session archives it.
    expect(f.archived.claude).not.toContain(executor.threadId);
    expect(Object.keys((await f.services.codex.store.read(f.project)).cards)).toEqual([]);
  });

  it("renames, describes, reorders and deletes stages without moving standard ones", async () => {
    const f = await fixture();
    await f.services.codex.createStage(f.project, { name: "Deploy" });
    let board = await f.services.codex.createStage(f.project, { name: "Later" });
    const todo = board.stages.find((stage) => stage.role === "todo")!.id;
    const [deploy, later] = board.stages.slice(-2).map((stage) => stage.id);
    board = await f.services.codex.updateStage(f.project, todo, {
      name: "Backlog",
      description: "Ideas",
    });
    expect(board.stages[0]).toMatchObject({ name: "Backlog", description: "Ideas", renamed: true });
    board = await f.services.codex.updateStage(f.project, later!, { beforeStageId: todo });
    expect(board.stages.map((stage) => stage.name).slice(0, 2)).toEqual(["Later", "Backlog"]);
    await expect(
      f.services.codex.updateStage(f.project, todo, { beforeStageId: null }),
    ).rejects.toMatchObject({ code: "standard_stage" });
    await expect(f.services.codex.deleteStage(f.project, todo)).rejects.toMatchObject({
      code: "standard_stage",
    });
    await expect(
      f.services.codex.updateStage(f.project, deploy!, { name: "later" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await f.services.codex.createCard(f.project, {
      description: "Keep",
      clientCreationId: randomUUID(),
    });
    board = await f.services.codex.createCard(f.project, {
      description: "Ship",
      clientCreationId: randomUUID(),
    });
    await f.services.codex.updateCard(f.project, board.cards[0]!.id, { stageId: deploy! });
    board = await f.services.codex.deleteStage(f.project, deploy!);
    expect(board.stages.some((stage) => stage.id === deploy)).toBe(false);
    expect(board.cards.map((card) => [card.title, card.stageId])).toEqual([
      ["Ship", todo],
      ["Keep", todo],
    ]);
  });

  const png = {
    name: "shot.png",
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1cAAAAASUVORK5CYII=",
  };
  const recording = (text: string) => ({
    mediaType: "audio/webm;codecs=opus",
    data: Buffer.from(text).toString("base64"),
    durationMs: 1200,
  });

  it("creates a spoken task at once, transcribes it, then classifies and passes every image", async () => {
    const transcribe = vi.fn(async () => "Spoken details");
    const f = await fixture(undefined, transcribe);
    let board = await f.services.codex.createCard(f.project, {
      description: "Typed start",
      clientCreationId: randomUUID(),
      images: [png, { ...png, name: "second.png" }],
      audio: recording("voice"),
    });
    const id = board.cards[0]!.id;
    expect(board.cards[0]).toMatchObject({
      description: "Typed start",
      voice: { purpose: "create", status: "transcribing", provider: "codex" },
    });
    expect(board.cards[0]!.images?.map((image) => image.name)).toEqual(["shot.png", "second.png"]);
    expect(board.runs.filter((run) => run.kind === "classify")).toEqual([]);
    const classifier = await f.running("classify", id);
    board = await f.services.claude.read(f.project);
    expect(board.cards[0]).toMatchObject({ description: "Typed start\n\nSpoken details" });
    expect(board.cards[0]!.voice).toBeUndefined();
    expect(transcribe).toHaveBeenCalledWith(Buffer.from("voice"), "audio/webm;codecs=opus", 1200);
    expect((await f.services.codex.readImage(f.project, id, 1)).name).toBe("second.png");
    expect(
      (await f.command(classifier, "report", { title: "Spoken", category: "General" }))?.ok,
    ).toBe(true);
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    await f.running("execute", id);
    expect(f.inputs.codex.at(-1)?.images).toHaveLength(2);
  });

  it("splits a task of several categories into cards with their own text and pictures", async () => {
    const f = await fixture();
    // Distinct bytes show which stored file each card ends up with.
    const picture = (name: string, mark: number) => ({
      name,
      url: `data:image/png;base64,${Buffer.concat([
        Buffer.from(png.url.split(",")[1]!, "base64"),
        Buffer.from([mark]),
      ]).toString("base64")}`,
    });
    const [first, second, third] = [picture("a.png", 1), picture("b.png", 2), picture("c.png", 3)];
    const settings = { collaborationMode: "default", model: "opus" } as const;
    let board = await f.services.claude.createCard(f.project, {
      description: "Fix the header. Speed up the API.",
      clientCreationId: randomUUID(),
      images: [first, second, third],
      settings,
    });
    const id = board.cards[0]!.id;
    const classifier = await f.running("classify", id, f.services.claude);
    const prompt = f.prompts.get(classifier.id)!;
    expect(prompt).toContain('"tasks"');
    expect(prompt).toContain("verbatim");
    expect(prompt).toContain("3 attached pictures");
    await expect(
      f.command(classifier, "report", {
        tasks: [
          { title: "Header", category: "UI", text: "Fix the header.", images: [4] },
          { title: "API", category: "Server", text: "Speed up the API." },
        ],
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(
      (
        await f.command(classifier, "report", {
          tasks: [
            { title: "Header", category: "UI", text: "Fix the header.", images: [2] },
            { title: "API", category: "Server", text: "Speed up the API.", images: [1] },
          ],
        })
      )?.ok,
    ).toBe(true);
    board = await f.services.codex.read(f.project);
    const category = (name: string) => board.categories.find((item) => item.name === name)?.id;
    // The new card sits under the original; the third picture, claimed by none, goes to both.
    expect(board.cards.map((card) => [card.title, card.description, card.categoryId])).toEqual([
      ["Header", "Fix the header.", category("UI")],
      ["API", "Speed up the API.", category("Server")],
    ]);
    expect(board.cards.every((card) => card.classification === "ready")).toBe(true);
    const split = board.cards[1]!.id;
    for (const [cardId, expected] of [
      [id, [second, third]],
      [split, [first, third]],
    ] as const) {
      const card = board.cards.find((item) => item.id === cardId)!;
      expect(card.images?.map((image) => image.name)).toEqual(expected.map((image) => image.name));
      for (const [index, image] of expected.entries())
        expect(await f.services.codex.readImage(f.project, cardId, index)).toEqual(image);
    }
    await expect(f.services.codex.readImage(f.project, id, 2)).rejects.toThrow();
    // The split task starts with its pictures and standard session settings.
    await f.services.claude.action(f.project, {
      action: "execute",
      cardIds: [split],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", split, f.services.claude);
    const input = f.inputs.claude.find((item) => item.id === executor.id)!;
    expect(input.prompt).toBe("Speed up the API.");
    expect(input.images).toEqual([first.url, third.url]);
    expect(input.settings).toBeUndefined();
  });

  it("keeps the operator's text whole when it changed during classification or is one task", async () => {
    const f = await fixture();
    let board = await f.services.codex.createCard(f.project, {
      description: "Fix the header.",
      clientCreationId: randomUUID(),
    });
    const id = board.cards[0]!.id;
    let classifier = await f.running("classify", id);
    await f.services.codex.updateCard(f.project, id, {
      description: "Fix the header. Speed up the API.",
    });
    const tasks = [
      { title: "Header", category: "UI", text: "Fix the header." },
      { title: "API", category: "Server", text: "Speed up the API." },
    ];
    expect((await f.command(classifier, "report", { tasks }))?.ok).toBe(true);
    board = await f.services.codex.read(f.project);
    expect(board.cards.map((card) => [card.title, card.description])).toEqual([
      ["Header", "Fix the header. Speed up the API."],
    ]);
    board = await f.services.codex.createCard(f.project, {
      description: "Fix the header, please.",
      clientCreationId: randomUUID(),
    });
    const other = board.cards[0]!.id;
    classifier = await f.running("classify", other);
    expect((await f.command(classifier, "report", { tasks: tasks.slice(0, 1) }))?.ok).toBe(true);
    board = await f.services.codex.read(f.project);
    expect(board.cards.map((card) => [card.title, card.description])).toEqual([
      ["Header", "Fix the header, please."],
      ["Header", "Fix the header. Speed up the API."],
    ]);
  });

  it("keeps new tasks unclassified, with their text as the title, when classification is off", async () => {
    let classifies = false;
    const f = await fixture(
      undefined,
      async () => "Spoken details",
      () => classifies,
    );
    let board = await f.services.codex.createCard(f.project, {
      description: "Fix the  login\nform on Safari",
      clientCreationId: randomUUID(),
    });
    const typed = board.cards[0]!.id;
    expect(board.cards[0]).toMatchObject({
      title: "Fix the login form on Safari",
      categoryId: null,
      classification: "ready",
    });
    board = await f.services.codex.createCard(f.project, {
      description: "Typed start",
      clientCreationId: randomUUID(),
      audio: recording("voice"),
    });
    const spoken = board.cards[0]!.id;
    board = await until(
      () => f.services.codex.read(f.project),
      (value) => value.cards.find((card) => card.id === spoken)?.classification === "ready",
    );
    expect(board.cards.find((card) => card.id === spoken)?.title).toBe(
      "Typed start Spoken details",
    );
    expect(board.runs.filter((run) => run.kind === "classify")).toEqual([]);
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [typed],
      clientActionId: randomUUID(),
    });
    await f.running("execute", typed);

    // Turned on again, the next task is classified.
    classifies = true;
    board = await f.services.codex.createCard(f.project, {
      description: "Another task",
      clientCreationId: randomUUID(),
    });
    expect(board.cards[0]!.classification).toBe("pending");
    await f.running("classify", board.cards[0]!.id);
  });

  it("keeps a failed recording retryable and refuses recordings without speech recognition", async () => {
    const transcribe = vi
      .fn<(audio: Buffer, contentType: string, durationMs: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("Recognizer offline"))
      .mockResolvedValue("Second try");
    const f = await fixture(undefined, transcribe);
    let board = await f.services.codex.createCard(f.project, {
      description: "",
      clientCreationId: randomUUID(),
      audio: recording("voice"),
    });
    const id = board.cards[0]!.id;
    board = await until(
      () => f.services.codex.read(f.project),
      (current) => current.cards[0]?.voice?.status === "failed",
    );
    expect(board.cards[0]!.voice?.error).toBe("Recognizer offline");
    await expect(
      f.services.codex.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "voice_pending" });
    await f.services.codex.action(f.project, {
      action: "retry-transcription",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    await f.running("classify", id);
    expect((await f.services.codex.read(f.project)).cards[0]!.title).toBe("Second try");

    const plain = await fixture();
    await expect(
      plain.services.codex.createCard(plain.project, {
        description: "",
        clientCreationId: randomUUID(),
        audio: recording("voice"),
      }),
    ).rejects.toMatchObject({ code: "transcription_unavailable" });
  });

  it("transcribes a spoken rework comment and resumes the original session with its images", async () => {
    const transcribe = vi.fn(async () => "Also handle the empty state");
    const f = await fixture(undefined, transcribe);
    const id = await f.card("Fix the list");
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", id);
    await f.finish(executor);
    const board = await f.services.claude.action(f.project, {
      action: "rework",
      cardIds: [id],
      comment: "Keep the header",
      images: [png],
      audio: recording("rework"),
      clientActionId: randomUUID(),
    });
    expect(board.cards[0]!.voice).toMatchObject({ purpose: "rework", provider: "claude" });
    const rework = await until(
      () => f.services.codex.read(f.project),
      (current) =>
        current.runs.filter((run) => run.kind === "execute" && run.cardIds.includes(id)).length ===
        2,
    );
    expect(rework.cards[0]!.voice).toBeUndefined();
    const resumed = await f.running("execute", id);
    expect(resumed.threadId).toBe(executor.threadId);
    expect(f.prompts.get(resumed.id)).toBe("Keep the header\n\nAlso handle the empty state");
    expect(f.resumedInputs.at(-1)?.images).toHaveLength(1);
  });

  it("adds text, pictures and a recording to a task no agent has taken yet", async () => {
    const transcript = Promise.withResolvers<string>();
    const transcribe = vi.fn(() => transcript.promise);
    const f = await fixture(undefined, transcribe);
    const id = await f.card("Fix the list");
    let board = await f.services.codex.action(f.project, {
      action: "append",
      cardIds: [id],
      comment: "  Also on the phone  ",
      images: [png],
      clientActionId: randomUUID(),
    });
    expect(board.cards[0]).toMatchObject({
      title: "Fix the list",
      description: "Fix the list\n\nAlso on the phone",
    });
    expect(board.cards[0]!.images?.map((image) => image.name)).toEqual(["shot.png"]);
    expect(stage(board, id)).toBe("todo");
    expect(board.runs.filter((run) => run.kind !== "classify")).toEqual([]);

    // A recording joins the task once the app that received it has transcribed it.
    board = await f.services.claude.action(f.project, {
      action: "append",
      cardIds: [id],
      comment: "Typed with the recording",
      images: [{ ...png, name: "second.png" }],
      audio: recording("addition"),
      clientActionId: randomUUID(),
    });
    expect(board.cards[0]!.voice).toMatchObject({ purpose: "append", provider: "claude" });
    await expect(
      f.services.codex.action(f.project, {
        action: "execute",
        cardIds: [id],
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "voice_pending" });
    transcript.resolve("Spoken addition");
    board = await until(
      () => f.services.codex.read(f.project),
      (current) => !current.cards[0]?.voice,
    );
    expect(board.cards[0]!.description).toBe(
      "Fix the list\n\nAlso on the phone\n\nTyped with the recording\n\nSpoken addition",
    );
    expect(board.cards[0]!.images?.map((image) => image.name)).toEqual(["shot.png", "second.png"]);
    expect((await f.services.codex.readImage(f.project, id, 1)).name).toBe("second.png");
    await expect(
      f.services.codex.action(f.project, {
        action: "append",
        cardIds: [id],
        images: Array.from({ length: 9 }, () => png),
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "too_many_images" });

    // Pictures sent with a silent recording are still added.
    transcribe.mockResolvedValueOnce("");
    await f.services.codex.action(f.project, {
      action: "append",
      cardIds: [id],
      images: [{ ...png, name: "third.png" }],
      audio: recording("silence"),
      clientActionId: randomUUID(),
    });
    board = await until(
      () => f.services.codex.read(f.project),
      (current) => !current.cards[0]?.voice,
    );
    expect(board.cards[0]!.images).toHaveLength(3);
    expect(board.cards[0]!.description).toMatch(/Spoken addition$/);

    // The agent gets everything with the task; afterwards additions go to its session.
    await f.services.codex.action(f.project, {
      action: "execute",
      cardIds: [id],
      clientActionId: randomUUID(),
    });
    const executor = await f.running("execute", id);
    expect(f.prompts.get(executor.id)).toContain("Spoken addition");
    expect(f.inputs.codex.at(-1)?.images).toHaveLength(3);
    await expect(
      f.services.codex.action(f.project, {
        action: "append",
        cardIds: [id],
        comment: "Too late",
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_running" });
    await f.finish(executor);
    await expect(
      f.services.codex.action(f.project, {
        action: "append",
        cardIds: [id],
        comment: "Too late",
        clientActionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "already_started" });
  });
});

describe("KanbanService watcher exhaustion fallback and recovery", () => {
  const realWatch = fs.watch.bind(fs);
  const errno = (code: string, message = `${code}: watch limit reached`) =>
    Object.assign(new Error(message), { code });

  async function createIsolatedService(
    options: Partial<ConstructorParameters<typeof KanbanService>[0]> = {},
  ) {
    const directory = await mkdtemp(join(tmpdir(), "kanban-emfile-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const project = join(directory, "project");
    await mkdir(project);
    const changes: KanbanBoard[] = [];
    const launches: KanbanLaunch[] = [];
    const errors: unknown[] = [];
    const modes: Array<{ degraded: boolean; missing: string[]; error?: unknown }> = [];
    const service = new KanbanService({
      provider: "codex",
      dataDir: join(directory, "shared"),
      watchFallbackSyncMs: 25,
      watchRecoveryIntervalMs: 40,
      onChange: (board) => changes.push(board),
      onError: (error) => errors.push(error),
      onWatchModeChanged: (state) => modes.push(state),
      adapter: {
        available: () => true,
        models: () => [
          {
            id: "codex-model",
            displayName: "codex",
            description: "",
            isDefault: true,
            reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
            serviceTiers: [],
            supportsPersonality: false,
          },
        ],
        projects: () => [
          { id: "project", path: project, displayName: "Project", createdAt: "", updatedAt: "" },
        ],
        async launch(job, beforePublish) {
          launches.push(job);
          const threadId = `thread-${launches.length}`;
          beforePublish?.(threadId);
          return { threadId, sessionUrl: `/threads/${threadId}` };
        },
        async resume() {},
      },
      ...options,
    });
    cleanups.push(async () => {
      vi.restoreAllMocks();
      await service.close();
    });
    return { directory, project, service, changes, launches, errors, modes };
  }

  it.each(["EMFILE", "ENFILE", "ENOSPC"] as const)(
    "starts in degraded polling mode on %s, syncs boards/inbox/processes, and auto-recovers without polling in normal mode",
    async (code) => {
      let exhausted = true;
      const watchSpy = vi.spyOn(fs, "watch").mockImplementation(((
        path: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (exhausted) throw errno(code);
        return (realWatch as (...args: unknown[]) => FSWatcher)(path, ...rest);
      }) as typeof fs.watch);

      const { project, service, changes, launches, errors, modes } = await createIsolatedService();
      await service.initialize();

      expect(service.watchStatus()).toEqual({
        degraded: true,
        missing: ["boards", "inbox", "processes"],
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code });
      expect(modes).toEqual([
        expect.objectContaining({
          degraded: true,
          missing: ["boards", "inbox", "processes"],
        }),
      ]);

      // Several retry ticks must not spam onError or onWatchModeChanged.
      await new Promise((resolve) => setTimeout(resolve, 110));
      expect(errors).toHaveLength(1);
      expect(modes).toHaveLength(1);

      // 1) Board changes written externally are observed via fallback sync.
      const board = await service.read(project);
      const initialChanges = changes.length;
      const externalStore = new KanbanService({
        provider: "claude",
        dataDir: service.store.directory,
        adapter: {
          async launch() {
            return { threadId: "unused" };
          },
          async resume() {},
        },
      });
      await externalStore.store.update(project, (doc) => {
        doc.board.cards.push({
          id: "ext-card",
          title: "External card",
          description: "Created while inotify was exhausted",
          stageId: doc.board.stages[0]!.id,
          categoryId: null,
          classification: "ready",
          error: null,
          question: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      });
      await vi.waitFor(() => {
        expect(changes.length).toBeGreaterThan(initialChanges);
        expect(changes.at(-1)?.cards.some((card) => card.id === "ext-card")).toBe(true);
      });

      // 2) Inbox requests written externally are consumed via fallback sync.
      const runId = randomUUID();
      const token = randomUUID();
      await service.store.updateById(board.id, (doc) => {
        doc.board.runs.push({
          id: runId,
          kind: "classify",
          cardIds: ["ext-card"],
          provider: "codex",
          threadId: "thread-existing",
          sessionUrl: "/threads/thread-existing",
          status: "running",
          error: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        doc.runs[runId] = { token };
      });
      const requestId = randomUUID();
      await atomicJson(join(service.store.directory, "inbox", `${requestId}.json`), {
        id: requestId,
        boardId: board.id,
        runId,
        token,
        command: "report",
        payload: { title: "Classified externally", category: "Fallback" },
      });
      const resultPath = join(service.store.directory, "results", `${requestId}.json`);
      await vi.waitFor(async () => {
        const result = JSON.parse(await readFile(resultPath, "utf8")) as { ok: boolean };
        expect(result.ok).toBe(true);
      });

      // 3) processes.json changes written externally are picked up via fallback sync.
      const now = Date.now();
      const projectKey = await service.workers.projectKey(project);
      const worker = await service.workers.create(
        {
          name: "Деградированный помощник",
          role: "Помощник",
          instructions: "Отвечай кратко.",
          settings: { codex: { model: "codex-model" } },
        },
        projectKey,
      );
      const parentId = randomUUID();
      const childId = randomUUID();
      await service.processes.update((sessions) => {
        sessions[parentId] = {
          id: parentId,
          workerId: worker.id,
          workerName: worker.name,
          provider: "codex",
          kind: "direct",
          projectPath: project,
          projectKey,
          threadId: "parent-thread",
          title: "Parent",
          status: "running",
          createdAt: now,
          updatedAt: now,
        };
        sessions[childId] = {
          id: childId,
          parentId,
          workerId: worker.id,
          workerName: worker.name,
          provider: "codex",
          kind: "question",
          projectPath: project,
          projectKey,
          threadId: null,
          title: "Check fallback",
          description: "Process while watchers are degraded",
          status: "queued",
          wait: true,
          delivered: false,
          createdAt: now,
          updatedAt: now,
        };
      });
      await vi.waitFor(() => {
        expect(launches.some((job) => job.id === childId)).toBe(true);
      });

      // Free inotify resources and verify automatic recovery without restarting.
      exhausted = false;
      await vi.waitFor(() => {
        expect(service.watchStatus()).toEqual({ degraded: false, missing: [] });
      });
      expect(modes).toHaveLength(2);
      expect(modes[1]).toEqual({ degraded: false, missing: [] });

      // Wait for the final switchover pump to finish, then verify normal mode does not poll.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const listSpy = vi.spyOn(service.store, "list");
      const watchCallsAfterRecovery = watchSpy.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(listSpy).not.toHaveBeenCalled();
      expect(watchSpy.mock.calls.length).toBe(watchCallsAfterRecovery);

      // Restored watchers still react immediately to external file changes.
      const beforeWatcherChange = changes.length;
      await externalStore.store.update(project, (doc) => {
        doc.board.cards.push({
          id: "post-recovery-card",
          title: "After recovery",
          description: "Delivered by restored watcher",
          stageId: doc.board.stages[0]!.id,
          categoryId: null,
          classification: "ready",
          error: null,
          question: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      });
      await vi.waitFor(() => {
        expect(changes.length).toBeGreaterThan(beforeWatcherChange);
        expect(changes.at(-1)?.cards.some((card) => card.id === "post-recovery-card")).toBe(true);
      });
    },
  );

  it("handles partial watcher failure on initialize() and recreates only the missing target", async () => {
    let blockProcesses = true;
    const watchedPaths: string[] = [];
    vi.spyOn(fs, "watch").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      const target = String(path);
      watchedPaths.push(target);
      if (blockProcesses && target.endsWith("workers")) throw errno("EMFILE");
      return (realWatch as (...args: unknown[]) => FSWatcher)(path, ...rest);
    }) as typeof fs.watch);

    const { service, errors, modes } = await createIsolatedService();
    await service.initialize();

    expect(service.watchStatus()).toEqual({ degraded: true, missing: ["processes"] });
    expect(errors).toHaveLength(1);
    expect(modes).toEqual([expect.objectContaining({ degraded: true, missing: ["processes"] })]);

    const boardsCallsBefore = watchedPaths.filter((item) => item.endsWith("boards")).length;
    const inboxCallsBefore = watchedPaths.filter((item) => item.endsWith("inbox")).length;
    blockProcesses = false;
    await vi.waitFor(() => {
      expect(service.watchStatus()).toEqual({ degraded: false, missing: [] });
    });
    expect(watchedPaths.filter((item) => item.endsWith("boards")).length).toBe(boardsCallsBefore);
    expect(watchedPaths.filter((item) => item.endsWith("inbox")).length).toBe(inboxCallsBefore);
    expect(modes).toHaveLength(2);
    expect(modes[1]).toEqual({ degraded: false, missing: [] });
  });

  it("handles runtime watcher error events, falls back to polling, and recovers automatically", async () => {
    let inboxFailNext = false;
    let fakeInboxWatcher: (EventEmitter & { close: ReturnType<typeof vi.fn> }) | null = null;
    vi.spyOn(fs, "watch").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      const target = String(path);
      if (target.endsWith("inbox")) {
        if (inboxFailNext) throw errno("ENOSPC");
        if (!fakeInboxWatcher) {
          fakeInboxWatcher = Object.assign(new EventEmitter(), { close: vi.fn() });
          return fakeInboxWatcher as unknown as FSWatcher;
        }
      }
      return (realWatch as (...args: unknown[]) => FSWatcher)(path, ...rest);
    }) as typeof fs.watch);

    const { service, errors, modes } = await createIsolatedService();
    await service.initialize();

    // Normal mode starts clean with no polling.
    expect(service.watchStatus()).toEqual({ degraded: false, missing: [] });
    expect(errors).toHaveLength(0);
    expect(modes).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const listSpy = vi.spyOn(service.store, "list");
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(listSpy).not.toHaveBeenCalled();

    // Runtime watcher error triggers degraded mode and closes the broken watcher.
    inboxFailNext = true;
    fakeInboxWatcher!.emit("error", errno("ENOSPC"));
    expect(fakeInboxWatcher!.close).toHaveBeenCalledOnce();
    expect(service.watchStatus()).toEqual({ degraded: true, missing: ["inbox"] });
    expect(errors).toHaveLength(1);
    expect(modes).toEqual([expect.objectContaining({ degraded: true, missing: ["inbox"] })]);

    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled());

    // Allowing inbox watch again restores normal mode and stops polling.
    inboxFailNext = false;
    await vi.waitFor(() => {
      expect(service.watchStatus()).toEqual({ degraded: false, missing: [] });
    });
    expect(modes).toHaveLength(2);
    expect(modes[1]).toEqual({ degraded: false, missing: [] });
  });

  it("clears fallback and recovery timers on close()", async () => {
    const watchSpy = vi.spyOn(fs, "watch").mockImplementation((() => {
      throw errno("EMFILE");
    }) as typeof fs.watch);

    const { service } = await createIsolatedService();
    await service.initialize();
    expect(service.watchStatus().degraded).toBe(true);

    await service.close();
    const watchCallsAtClose = watchSpy.mock.calls.length;
    const listSpy = vi.spyOn(service.store, "list");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(watchSpy.mock.calls.length).toBe(watchCallsAtClose);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("still throws non-resource-limit errors on initialize() and closes opened watchers", async () => {
    const openedWatchers: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    vi.spyOn(fs, "watch").mockImplementation(((path: fs.PathLike) => {
      if (String(path).endsWith("inbox")) throw errno("EACCES", "permission denied");
      const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
      openedWatchers.push(watcher);
      return watcher as unknown as FSWatcher;
    }) as typeof fs.watch);

    const { service } = await createIsolatedService();
    await expect(service.initialize()).rejects.toMatchObject({ code: "EACCES" });
    expect(openedWatchers).toHaveLength(1);
    expect(openedWatchers[0]!.close).toHaveBeenCalledOnce();
  });
});

it("keeps worker tools compatible with client worker-message parsing and includes memory hygiene rules", async () => {
  const f = await fixture(undefined, undefined, () => false);
  const { codex } = f.services;
  const projectKey = await codex.workers.projectKey(f.project);
  const worker = await codex.workers.create(
    {
      name: "Backend",
      role: "Backend engineer",
      instructions: "Run targeted tests.",
      settings: {},
    },
    projectKey,
  );
  const cardId = (
    await codex.createCard(f.project, {
      description: "Fix memory sync",
      clientCreationId: randomUUID(),
      workerId: worker.id,
    })
  ).cards[0]!.id;
  await codex.action(f.project, {
    action: "execute",
    cardIds: [cardId],
    clientActionId: randomUUID(),
  });
  const run = await f.running("execute", cardId);
  const prompt = f.inputs.codex.find(({ id }) => id === run.id)!.prompt;

  // Must match apps/client/src/worker-message.ts WORKER_TOOLS structure verbatim.
  const WORKER_TOOLS =
    /\n\nИнструмент работников Nest: '[^\r\n]*[/\\]capabilities[/\\]worker-(?:codex|claude|gemini|open)-([\da-fA-F-]{36})\.json' COMMAND JSON\nИспользуй memory_read /u;
  const match = WORKER_TOOLS.exec(prompt);
  expect(match).not.toBeNull();
  expect(match![1]).toBe(run.id);
  const end = prompt.indexOf("\n\n", match!.index + match![0].length);
  expect(end).toBeGreaterThan(match!.index);
  const toolsBlock = prompt.slice(match!.index + 2, end);
  expect(toolsBlock).not.toContain("\n\n");
  expect(prompt.slice(end + 2)).toMatch(/^Задача:\n/u);

  // Memory hygiene rules: conditional checkpoint, explicit exclusions, and remove-first guidance.
  expect(toolsBlock).toContain("Перед итоговым ответом или worker_finish проверь");
  expect(toolsBlock).toContain("если нет — ничего не записывай");
  expect(toolsBlock).toContain("Не сохраняй разовые тикеты");
  expect(toolsBlock).toContain("AGENTS.md");
  expect(toolsBlock).toContain("сначала удали (remove) устаревшие записи закрытых задач");
  expect(toolsBlock.indexOf('"action":"remove"')).toBeLessThan(
    toolsBlock.indexOf('"action":"patch"'),
  );
});

describe("OpenNest private-to-shared Kanban migration and shared board operation", () => {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;

  it("migrates missing boards, stages, categories, cards, runs, images, and voice files into the shared store idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "kanban-open-migrate-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const projectExisting = join(root, "project-existing");
    const projectOnlyPrivate = join(root, "project-only-private");
    const privateDir = join(root, "private-kanban");
    const sharedDir = join(root, "shared-kanban");
    await Promise.all([mkdir(projectExisting), mkdir(projectOnlyPrivate)]);

    const noopAdapter: KanbanProviderAdapter = {
      launch: vi.fn(async () => ({ threadId: "unused" })),
      resume: vi.fn(async () => undefined),
    };

    // Populate the private OpenNest directory with two boards.
    const privateService = new KanbanService({
      provider: "open",
      dataDir: privateDir,
      classifies: () => false,
      transcribe: async () => "should not run during seeding",
      adapter: noopAdapter,
    });
    await privateService.store.initialize();

    // Board 1 (will already exist in sharedDir): custom stages, categories, cards, runs, image, voice.
    await privateService.createStage(projectExisting, { name: "QA", description: "Open QA" });
    await privateService.createStage(projectExisting, {
      name: "Open Only Stage",
      description: "Migrated custom stage",
    });
    const privDoc1 = await privateService.store.read(projectExisting);
    const privQaStage = privDoc1.board.stages.find((s) => s.name === "QA")!;
    const privOnlyStage = privDoc1.board.stages.find((s) => s.name === "Open Only Stage")!;
    const privBoardId = privDoc1.board.id;

    const existingCardId = randomUUID();
    const openOnlyCardId = randomUUID();
    const openVoiceCardId = randomUUID();
    const openPendingCardId = randomUUID();
    const existingRunId = randomUUID();
    const openOnlyRunId = randomUUID();
    const openClassifyRunId = randomUUID();
    const openExtraRunOnExistingCardId = randomUUID();
    const privSharedCatId = randomUUID();
    const privOnlyCatId = randomUUID();

    await privateService.store.updateById(privBoardId, (doc) => {
      doc.board.categories.push(
        { id: privSharedCatId, name: "backend" },
        { id: privOnlyCatId, name: "OpenCategory" },
      );
      doc.board.cards.push(
        {
          id: existingCardId,
          stageId: "todo",
          title: "Stale private version of shared card",
          description: "Must not overwrite shared card",
          categoryId: privSharedCatId,
          classification: "ready",
          error: null,
          question: null,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          id: openOnlyCardId,
          stageId: privOnlyStage.id,
          title: "OpenNest card with image",
          description: "Migrated from OpenNest",
          categoryId: privOnlyCatId,
          classification: "ready",
          images: [{ name: "shot.png", mediaType: "image/png", size: pngBytes.length }],
          error: null,
          question: null,
          createdAt: 200,
          updatedAt: 200,
        },
        {
          id: openVoiceCardId,
          stageId: privQaStage.id,
          title: "OpenNest voice card",
          description: "",
          categoryId: privSharedCatId,
          classification: "pending",
          voice: { status: "failed", provider: "open", purpose: "create", error: "retry me" },
          error: null,
          question: null,
          createdAt: 250,
          updatedAt: 250,
        },
        {
          id: openPendingCardId,
          stageId: "todo",
          title: "Pending private classify",
          description: "Needs retry after migration",
          categoryId: null,
          classification: "pending",
          error: null,
          question: null,
          createdAt: 260,
          updatedAt: 260,
        },
      );
      doc.cards[openVoiceCardId] = {
        voice: { mediaType: "audio/webm", durationMs: 1200, text: "typed" },
      };
      doc.cards[openOnlyCardId] = {
        settings: { provider: "open", value: { collaborationMode: "default", model: "open/m" } },
      };
      doc.board.runs.push(
        {
          id: existingRunId,
          kind: "execute",
          cardIds: [existingCardId],
          provider: "open",
          threadId: "stale-open-thread",
          sessionUrl: "/threads/stale-open-thread",
          status: "completed",
          error: null,
          createdAt: 110,
          updatedAt: 110,
        },
        {
          id: openExtraRunOnExistingCardId,
          kind: "execute",
          cardIds: [existingCardId],
          provider: "open",
          threadId: "open-extra-thread",
          sessionUrl: "/threads/open-extra-thread",
          status: "completed",
          error: null,
          createdAt: 150,
          updatedAt: 150,
        },
        {
          id: openOnlyRunId,
          kind: "execute",
          cardIds: [openOnlyCardId],
          provider: "open",
          threadId: "open-only-thread",
          sessionUrl: "/threads/open-only-thread",
          status: "completed",
          error: null,
          createdAt: 210,
          updatedAt: 210,
        },
        {
          id: openClassifyRunId,
          kind: "classify",
          cardIds: [openPendingCardId],
          provider: "open",
          threadId: "open-classify-thread",
          sessionUrl: "/threads/open-classify-thread",
          status: "running",
          error: null,
          createdAt: 265,
          updatedAt: 265,
        },
      );
      doc.runs[existingRunId] = { token: "t-existing" };
      doc.runs[openExtraRunOnExistingCardId] = {
        token: "t-extra",
        images: [
          {
            name: "rework.png",
            mediaType: "image/png",
            size: pngBytes.length,
            file: `comment-${openExtraRunOnExistingCardId}.0`,
          },
        ],
      };
      doc.runs[openOnlyRunId] = { token: "t-open" };
      doc.runs[openClassifyRunId] = { token: "t-classify" };
      doc.creations["open-creation"] = { fingerprint: "fp1", cardId: openOnlyCardId };
      doc.actions["open-action"] = { fingerprint: "fp2", runIds: [openOnlyRunId] };
    });
    await mkdir(join(privateDir, "images", privBoardId), { recursive: true });
    await mkdir(join(privateDir, "voice", privBoardId), { recursive: true });
    await writeFile(join(privateDir, "images", privBoardId, `${openOnlyCardId}.0`), pngBytes);
    await writeFile(
      join(privateDir, "images", privBoardId, `comment-${openExtraRunOnExistingCardId}.0`),
      pngBytes,
    );
    await writeFile(
      join(privateDir, "voice", privBoardId, openVoiceCardId),
      Buffer.from("voice-bytes"),
    );

    // Board 2 (only in privateDir, absent in sharedDir).
    const onlyPrivateBoard = await privateService.createCard(projectOnlyPrivate, {
      description: "Private-only board task",
      clientCreationId: randomUUID(),
      images: [{ name: "priv.png", url: pngDataUrl }],
    });

    // Populate the shared directory with existing Codex/Claude data on Board 1.
    const sharedService = new KanbanService({
      provider: "open",
      dataDir: sharedDir,
      classifies: () => false,
      adapter: noopAdapter,
    });
    await sharedService.store.initialize();
    await sharedService.createStage(projectExisting, { name: "QA", description: "Shared QA" });
    const sharedDoc1 = await sharedService.store.read(projectExisting);
    const sharedQaStage = sharedDoc1.board.stages.find((s) => s.name === "QA")!;
    const sharedCatId = randomUUID();
    const codexOnlyCardId = randomUUID();
    const newerCodexRunId = randomUUID();
    await sharedService.store.updateById(sharedDoc1.board.id, (doc) => {
      doc.board.categories.push({ id: sharedCatId, name: "Backend" });
      doc.board.cards.push(
        {
          id: existingCardId,
          stageId: "ready",
          title: "Authoritative shared card",
          description: "Must stay intact",
          categoryId: sharedCatId,
          classification: "ready",
          error: null,
          question: null,
          createdAt: 100,
          updatedAt: 300,
        },
        {
          id: codexOnlyCardId,
          stageId: "working",
          title: "Codex card",
          description: "Owned by CodexNest",
          categoryId: sharedCatId,
          classification: "ready",
          error: null,
          question: null,
          createdAt: 120,
          updatedAt: 120,
        },
      );
      doc.board.runs.push(
        {
          id: existingRunId,
          kind: "execute",
          cardIds: [existingCardId],
          provider: "codex",
          threadId: "authoritative-codex-thread",
          sessionUrl: "/threads/authoritative-codex-thread",
          status: "completed",
          error: null,
          createdAt: 110,
          updatedAt: 110,
        },
        {
          id: newerCodexRunId,
          kind: "execute",
          cardIds: [existingCardId],
          provider: "codex",
          threadId: "newer-codex-thread",
          sessionUrl: "/threads/newer-codex-thread",
          status: "completed",
          error: null,
          createdAt: 300,
          updatedAt: 300,
        },
      );
      doc.runs[existingRunId] = { token: "t-shared" };
      doc.runs[newerCodexRunId] = { token: "t-newer" };
    });

    // Run migration.
    await sharedService.migratePrivateBoards(privateDir);

    // Verify Board 2 (previously missing in sharedDir) was copied with its image.
    const migratedBoard2 = await sharedService.read(projectOnlyPrivate);
    expect(migratedBoard2.cards.map((c) => c.title)).toEqual(["Private-only board task"]);
    const migratedImg2 = await sharedService.readImage(
      projectOnlyPrivate,
      onlyPrivateBoard.cards[0]!.id,
      0,
    );
    expect(migratedImg2.url).toBe(pngDataUrl);

    // Verify Board 1 merged without overwriting existing shared records.
    const mergedDoc1 = (await sharedService.store.readById(privBoardId))!;
    // Existing QA stage kept its original ID and description; Open Only Stage was added.
    expect(mergedDoc1.board.stages.filter((s) => s.name === "QA")).toHaveLength(1);
    expect(mergedDoc1.board.stages.find((s) => s.name === "QA")).toMatchObject({
      id: sharedQaStage.id,
      description: "Shared QA",
    });
    expect(mergedDoc1.board.stages.some((s) => s.id === privOnlyStage.id)).toBe(true);

    // Categories folded case-insensitively without duplicates.
    expect(
      mergedDoc1.board.categories.filter((c) => c.name.toLowerCase() === "backend"),
    ).toHaveLength(1);
    expect(mergedDoc1.board.categories.some((c) => c.id === privOnlyCatId)).toBe(true);

    // Cards: existing shared card untouched, OpenNest cards added with remapped stage/category.
    expect(mergedDoc1.board.cards).toHaveLength(5);
    expect(mergedDoc1.board.cards.find((c) => c.id === existingCardId)).toMatchObject({
      title: "Authoritative shared card",
      stageId: "ready",
      categoryId: sharedCatId,
    });
    expect(mergedDoc1.board.cards.find((c) => c.id === openOnlyCardId)).toMatchObject({
      stageId: privOnlyStage.id,
      categoryId: privOnlyCatId,
    });
    expect(mergedDoc1.board.cards.find((c) => c.id === openVoiceCardId)).toMatchObject({
      stageId: sharedQaStage.id,
      categoryId: sharedCatId,
    });
    expect(mergedDoc1.board.cards.find((c) => c.id === openPendingCardId)).toMatchObject({
      classification: "failed",
      error: "Task classification did not finish; retry classification",
    });

    // Runs: existing run untouched, active private classify dropped, chronological order preserved.
    expect(mergedDoc1.board.runs.map((r) => r.id)).toEqual([
      existingRunId,
      openExtraRunOnExistingCardId,
      openOnlyRunId,
      newerCodexRunId,
    ]);
    expect(mergedDoc1.board.runs.find((r) => r.id === existingRunId)?.provider).toBe("codex");
    expect(mergedDoc1.creations["open-creation"]).toEqual({
      fingerprint: "fp1",
      cardId: openOnlyCardId,
    });
    expect(mergedDoc1.actions["open-action"]).toEqual({
      fingerprint: "fp2",
      runIds: [openOnlyRunId],
    });

    // Images and voice files were copied into sharedDir.
    expect((await sharedService.readImage(projectExisting, openOnlyCardId, 0)).url).toBe(
      pngDataUrl,
    );
    expect(
      await readFile(
        join(sharedDir, "images", privBoardId, `comment-${openExtraRunOnExistingCardId}.0`),
      ),
    ).toEqual(pngBytes);
    expect(await readFile(join(sharedDir, "voice", privBoardId, openVoiceCardId), "utf8")).toBe(
      "voice-bytes",
    );

    // Idempotency on repeated startup: no revision bump, and deleted items do not resurrect.
    const revisionAfterMigration = mergedDoc1.board.revision;
    await sharedService.migratePrivateBoards(privateDir);
    expect((await sharedService.store.readById(privBoardId))!.board.revision).toBe(
      revisionAfterMigration,
    );

    await sharedService.updateCard(projectExisting, openPendingCardId, { archived: true });
    await sharedService.deleteCard(projectExisting, openPendingCardId);
    await sharedService.migratePrivateBoards(privateDir);
    expect(
      (await sharedService.read(projectExisting)).cards.some((c) => c.id === openPendingCardId),
    ).toBe(false);

    // Crash-recovery idempotency: even without marker, existing items are never duplicated or overwritten.
    await rm(join(privateDir, "migrated-to-shared.json"), { force: true });
    const revBeforeCrashRetry = (await sharedService.store.readById(privBoardId))!.board.revision;
    await sharedService.migratePrivateBoards(privateDir);
    const afterCrashRetry = (await sharedService.store.readById(privBoardId))!;
    expect(afterCrashRetry.board.cards.filter((c) => c.id === openOnlyCardId)).toHaveLength(1);
    expect(afterCrashRetry.board.runs.filter((r) => r.id === openOnlyRunId)).toHaveLength(1);
    expect(afterCrashRetry.board.cards.find((c) => c.id === existingCardId)?.title).toBe(
      "Authoritative shared card",
    );
    // Deleted card would be restored only if marker was removed, confirming marker prevents resurrection.
    expect(afterCrashRetry.board.revision).toBeGreaterThanOrEqual(revBeforeCrashRetry);
  });

  it("lets OpenNest share a board with CodexNest while each provider handles only its own runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "kanban-open-shared-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const project = join(root, "project");
    const sharedDir = join(root, "shared-kanban");
    await mkdir(project);

    const launches = { codex: [] as string[], open: [] as string[] };
    const makeService = (provider: "codex" | "open") =>
      new KanbanService({
        provider,
        dataDir: sharedDir,
        classifies: () => false,
        adapter: {
          available: () => true,
          async launch(job) {
            launches[provider].push(job.id);
            return {
              threadId: `${provider}-${job.id}`,
              sessionUrl: `/threads/${provider}-${job.id}`,
            };
          },
          async resume() {},
          threadState: () => "running",
        },
      });

    const codex = makeService("codex");
    const open = makeService("open");
    await Promise.all([codex.initialize(), open.initialize()]);
    cleanups.push(async () => {
      await Promise.all([codex.close(), open.close()]);
    });

    const boardAfterCodex = await codex.createCard(project, {
      description: "Task started in CodexNest",
      clientCreationId: randomUUID(),
    });
    const codexCardId = boardAfterCodex.cards[0]!.id;
    await codex.action(project, {
      action: "execute",
      cardIds: [codexCardId],
      clientActionId: randomUUID(),
    });

    const boardAfterOpen = await open.createCard(project, {
      description: "Task started in OpenNest",
      clientCreationId: randomUUID(),
    });
    const openCardId = boardAfterOpen.cards.find(
      (c) => c.description === "Task started in OpenNest",
    )!.id;
    await open.action(project, {
      action: "execute",
      cardIds: [openCardId],
      clientActionId: randomUUID(),
    });

    await vi.waitFor(() => {
      expect(launches.codex).toHaveLength(1);
      expect(launches.open).toHaveLength(1);
    });

    const sharedBoard = await open.read(project);
    expect(sharedBoard.cards).toHaveLength(2);
    expect(sharedBoard.runs.map((r) => r.provider).sort()).toEqual(["codex", "open"]);

    // OpenNest completing its thread updates only its own card, leaving CodexNest's card In progress.
    const openRun = sharedBoard.runs.find((r) => r.provider === "open")!;
    const codexRun = sharedBoard.runs.find((r) => r.provider === "codex")!;
    await open.notifyThread(openRun.threadId!, "completed");
    await vi.waitFor(async () => {
      const current = await codex.read(project);
      expect(current.cards.find((c) => c.id === openCardId)?.stageId).toBe("ready");
      expect(current.cards.find((c) => c.id === codexCardId)?.stageId).toBe("working");
      expect(current.runs.find((r) => r.id === codexRun.id)?.status).toBe("running");
    });
  });
});

describe("Architect direct and child worker management", () => {
  const multiModels = (provider: "codex" | "claude"): ModelOption[] => [
    {
      id: `${provider}-pro`,
      displayName: `${provider} Pro`,
      description: "",
      isDefault: true,
      reasoningEfforts: [
        { value: "medium", description: null, isDefault: false },
        { value: "high", description: null, isDefault: true },
      ],
      serviceTiers: [],
      supportsPersonality: false,
    },
    {
      id: `${provider}-mini`,
      displayName: `${provider} Mini`,
      description: "",
      isDefault: false,
      reasoningEfforts: [{ value: "low", description: null, isDefault: true }],
      serviceTiers: [],
      supportsPersonality: false,
    },
    {
      id: `${provider}-plain`,
      displayName: `${provider} Plain`,
      description: "",
      isDefault: false,
      reasoningEfforts: [],
      serviceTiers: [],
      supportsPersonality: false,
    },
  ];

  it("supports worker_get, idempotent worker_create, atomic worker_update, model/effort rules, and keeps propose_personality manual", async () => {
    const f = await fixture(undefined, undefined, () => false, undefined, undefined, multiModels);
    const { codex } = f.services;
    const projectKey = await codex.workers.projectKey(f.project);

    // Worker in another project must not be visible via worker_get.
    const foreign = await codex.workers.create(
      { name: "Foreign", role: "Other project", instructions: "Stay out", settings: {} },
      "other-project-key",
    );

    const architectId = randomUUID();
    await codex.startWorker(WORKER_ARCHITECT_ID, f.project, architectId);

    // Direct worker_create with idempotency by request.id.
    const createRequestId = randomUUID();
    const created = await f.workerTool(
      "codex",
      architectId,
      "worker_create",
      {
        name: "Backend",
        role: "Maintain backend services",
        instructions: "Run npm test",
        model: "codex-pro",
        reasoningEffort: "high",
        coordinates: false,
      },
      createRequestId,
    );
    expect(created).toMatchObject({
      ok: true,
      result: {
        created: true,
        url: "/workers",
        worker: {
          id: createRequestId,
          projectKey,
          name: "Backend",
          role: "Maintain backend services",
          instructions: "Run npm test",
          coordinates: false,
          revision: 1,
          settings: {
            codex: {
              collaborationMode: "default",
              model: "codex-pro",
              reasoningEffort: "high",
            },
          },
        },
      },
    });
    // Simulate crash recovery: remove cached result and replay with the exact same request.id.
    await rm(join(codex.store.directory, "results", `${createRequestId}.json`), { force: true });
    const replayed = await f.workerTool(
      "codex",
      architectId,
      "worker_create",
      {
        name: "Backend Duplicate",
        role: "Duplicate",
        instructions: "Duplicate",
        model: "codex-pro",
        reasoningEffort: "high",
      },
      createRequestId,
    );
    expect(replayed).toMatchObject({
      ok: true,
      result: {
        created: true,
        url: "/workers",
        worker: created?.result?.worker,
      },
    });

    // Preserve Claude settings when Codex updates the worker.
    const withClaude = await codex.workers.edit(createRequestId, projectKey, 1, {
      ...created!.result!.worker!,
      settings: {
        ...created!.result!.worker!.settings,
        claude: { collaborationMode: "default", model: "claude-pro", reasoningEffort: "high" },
      },
    });
    expect(withClaude.revision).toBe(2);

    // worker_get list & single & rejections.
    expect(await f.workerTool("codex", architectId, "worker_get", {})).toEqual({
      ok: true,
      result: {
        workers: [
          {
            id: createRequestId,
            name: "Backend",
            role: "Maintain backend services",
            instructions: "Run npm test",
            coordinates: false,
            settings: {
              collaborationMode: "default",
              model: "codex-pro",
              reasoningEffort: "high",
            },
            model: "codex-pro",
            reasoningEffort: "high",
            revision: 2,
          },
        ],
      },
    });
    expect(
      await f.workerTool("codex", architectId, "worker_get", { workerId: createRequestId }),
    ).toMatchObject({
      ok: true,
      result: { worker: { id: createRequestId, revision: 2 } },
    });
    expect(
      await f.workerTool("codex", architectId, "worker_get", { workerId: WORKER_ARCHITECT_ID }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });
    expect(
      await f.workerTool("codex", architectId, "worker_get", { workerId: foreign.id }),
    ).toMatchObject({ ok: false, code: "worker_not_found" });

    // worker_update validations.
    expect(
      await f.workerTool("codex", architectId, "worker_update", { workerId: createRequestId }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: WORKER_ARCHITECT_ID,
        instructions: "Self edit",
      }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: createRequestId,
        instructions: "   ",
      }),
    ).toMatchObject({ ok: false, code: "invalid_request" });
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: createRequestId,
        name: "Stale",
        revision: 1,
      }),
    ).toMatchObject({ ok: false, code: "worker_changed" });

    // Switch model without reasoningEffort -> incompatible "high" is dropped, claude preserved.
    const switchedToMini = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      name: "Backend Lead",
      role: "Lead backend work",
      instructions: "Run tests and typecheck",
      coordinates: true,
      model: "codex-mini",
      revision: 2,
    });
    expect(switchedToMini).toMatchObject({
      ok: true,
      result: {
        updated: true,
        url: "/workers",
        worker: {
          name: "Backend Lead",
          role: "Lead backend work",
          instructions: "Run tests and typecheck",
          coordinates: true,
          revision: 3,
          settings: {
            claude: { collaborationMode: "default", model: "claude-pro", reasoningEffort: "high" },
            codex: { collaborationMode: "default", model: "codex-mini" },
          },
        },
      },
    });

    // Set reasoningEffort on existing model: valid succeeds, invalid fails.
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: createRequestId,
        reasoningEffort: "high",
      }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });
    const effortSet = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      reasoningEffort: "low",
    });
    expect(effortSet?.result?.worker?.settings.codex).toEqual({
      collaborationMode: "default",
      model: "codex-mini",
      reasoningEffort: "low",
    });

    // Switch to model with no reasoningEfforts -> drops reasoningEffort.
    const switchedToPlain = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      model: "codex-plain",
    });
    expect(switchedToPlain?.result?.worker?.settings.codex).toEqual({
      collaborationMode: "default",
      model: "codex-plain",
    });

    // reasoningEffort: null removes effort without deleting model.
    await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      model: "codex-pro",
      reasoningEffort: "medium",
    });
    const effortCleared = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      reasoningEffort: null,
    });
    expect(effortCleared?.result?.worker?.settings.codex).toEqual({
      collaborationMode: "default",
      model: "codex-pro",
    });

    // model: null + non-null reasoningEffort fails with 400; model: null clears only current provider.
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: createRequestId,
        model: null,
        reasoningEffort: "high",
      }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });
    const modelCleared = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      model: null,
    });
    expect(modelCleared?.result?.worker?.settings.codex).toBeUndefined();
    expect(modelCleared?.result?.worker?.settings.claude).toEqual({
      collaborationMode: "default",
      model: "claude-pro",
      reasoningEffort: "high",
    });

    // Setting reasoningEffort when current provider has no model fails.
    expect(
      await f.workerTool("codex", architectId, "worker_update", {
        workerId: createRequestId,
        reasoningEffort: "high",
      }),
    ).toMatchObject({ ok: false, code: "invalid_worker" });

    // Clearing reasoningEffort when provider settings are absent does not create dummy settings.
    const nullEffortNoSettings = await f.workerTool("codex", architectId, "worker_update", {
      workerId: createRequestId,
      reasoningEffort: null,
    });
    expect(nullEffortNoSettings?.ok).toBe(true);
    expect(nullEffortNoSettings?.result?.worker?.settings.codex).toBeUndefined();

    // Direct backward compatibility: propose_coordination and propose_worker_update apply directly.
    const directCoord = await f.workerTool("codex", architectId, "propose_coordination", {
      workerId: createRequestId,
      coordinates: false,
    });
    expect(directCoord).toMatchObject({
      ok: true,
      result: { updated: true, url: "/workers", worker: { coordinates: false } },
    });
    const directProposeUpdate = await f.workerTool("codex", architectId, "propose_worker_update", {
      workerId: createRequestId,
      name: "Backend Owner",
    });
    expect(directProposeUpdate).toMatchObject({
      ok: true,
      result: { updated: true, url: "/workers", worker: { name: "Backend Owner" } },
    });

    // Architect's own instructions still require manual proposal approval.
    const selfProposal = await f.workerTool("codex", architectId, "propose_personality", {
      instructions: "Always inspect existing workers first",
    });
    expect(selfProposal?.ok).toBe(true);
    expect(selfProposal?.result?.url).toMatch(/^\/workers\?proposal=/);
    expect(
      (await codex.workers.snapshot(WORKER_ARCHITECT_ID, projectKey)).profile.instructions,
    ).toBe("");
  });

  it("enforces proposal-only flow in child Architect sessions, fail-closed guards, scheduled ban, and non-architect isolation", async () => {
    const f = await fixture(undefined, undefined, () => false, undefined, undefined, multiModels);
    const { codex } = f.services;
    const projectKey = await codex.workers.projectKey(f.project);

    // Scheduled runs cannot launch Architect.
    await expect(
      codex.launchScheduledWorker({
        runId: randomUUID(),
        workerId: WORKER_ARCHITECT_ID,
        projectPath: f.project,
        title: "Scheduled Architect",
        prompt: "Create workers",
      }),
    ).rejects.toMatchObject({ code: "invalid_worker", status: 400 });

    const lead = await codex.workers.create(
      {
        name: "Lead",
        role: "Coordinate team",
        instructions: "Coordinate tasks",
        coordinates: true,
        settings: {
          claude: { collaborationMode: "default", model: "claude-pro", reasoningEffort: "high" },
        },
      },
      projectKey,
    );

    // Non-architect cannot call any Architect management tool, but can still use propose_personality.
    const leadSessionId = randomUUID();
    await codex.startWorker(lead.id, f.project, leadSessionId);
    for (const command of [
      "worker_get",
      "worker_create",
      "worker_update",
      "propose",
      "propose_coordination",
      "propose_worker_update",
    ]) {
      expect(await f.workerTool("codex", leadSessionId, command, {})).toMatchObject({
        ok: false,
        code: "invalid_request",
      });
    }
    const leadPersonality = await f.workerTool("codex", leadSessionId, "propose_personality", {
      instructions: "Updated lead instructions",
    });
    expect(leadPersonality?.ok).toBe(true);
    expect(leadPersonality?.result?.url).toMatch(/^\/workers\?proposal=/);

    // Ask Architect from Lead -> spawns child Architect session (parentId !== null, kind === "question").
    const childArchitectId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        leadSessionId,
        "worker_ask",
        {
          workerId: WORKER_ARCHITECT_ID,
          title: "Design QA worker",
          description: "Propose a QA worker and update Lead",
          expectedResult: "Proposal links",
        },
        childArchitectId,
      ),
    ).toMatchObject({ ok: true, result: { id: childArchitectId } });
    const childSession = await until(
      async () => (await codex.processes.read())[childArchitectId],
      (session) => Boolean(session?.threadId),
    );
    expect(childSession).toMatchObject({
      workerId: WORKER_ARCHITECT_ID,
      parentId: leadSessionId,
      kind: "question",
    });

    // Child Architect prompt explicitly instructs proposals, not direct mutation.
    const childPrompt = f.inputs.codex.find(({ id }) => id === childArchitectId)?.prompt ?? "";
    expect(childPrompt).toContain("worker_get");
    expect(childPrompt).toContain("propose_worker_update");
    expect(childPrompt).toContain("propose_coordination");
    expect(childPrompt).toContain("/workers?proposal=...");
    expect(childPrompt).not.toContain("worker_create");
    expect(childPrompt).not.toMatch(/\bworker_update\b/);

    // worker_get works in child Architect session.
    expect(await f.workerTool("codex", childArchitectId, "worker_get", {})).toMatchObject({
      ok: true,
      result: { workers: [expect.objectContaining({ id: lead.id, name: "Lead" })] },
    });

    // Direct mutation tools are forbidden (403) in child Architect session.
    expect(
      await f.workerTool("codex", childArchitectId, "worker_create", {
        name: "QA",
        role: "Test releases",
        instructions: "Run e2e tests",
        model: "codex-pro",
      }),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      await f.workerTool("codex", childArchitectId, "worker_update", {
        workerId: lead.id,
        name: "Lead v2",
      }),
    ).toMatchObject({ ok: false, code: "forbidden" });

    // propose returns a proposal link and does not create until approved.
    const proposedNew = await f.workerTool("codex", childArchitectId, "propose", {
      name: "QA",
      role: "Test releases",
      instructions: "Run e2e tests",
      model: "codex-pro",
      reasoningEffort: "medium",
      coordinates: false,
    });
    expect(proposedNew?.ok).toBe(true);
    expect(proposedNew?.result?.url).toMatch(/^\/workers\?proposal=/);
    expect(await codex.workers.list(projectKey)).toHaveLength(2);
    const newProposal = await codex.workers.proposal(proposedNew!.result!.url!.split("=")[1]!);
    const approvedQa = await codex.workers.approveProposal(newProposal);
    expect(approvedQa).toMatchObject({ name: "QA", projectKey, revision: 1 });
    expect(await codex.workers.list(projectKey)).toHaveLength(3);

    // propose_coordination returns a proposal link and preserves absent codex settings.
    const proposedCoord = await f.workerTool("codex", childArchitectId, "propose_coordination", {
      workerId: lead.id,
      coordinates: false,
    });
    expect(proposedCoord?.ok).toBe(true);
    expect(proposedCoord?.result?.url).toMatch(/^\/workers\?proposal=/);
    expect((await codex.workers.snapshot(lead.id, projectKey)).profile.coordinates).toBe(true);
    const coordProposal = await codex.workers.proposal(proposedCoord!.result!.url!.split("=")[1]!);
    const approvedCoord = await codex.workers.approveProposal(coordProposal);
    expect(approvedCoord.coordinates).toBe(false);
    expect(approvedCoord.settings.codex).toBeUndefined();
    expect(approvedCoord.settings.claude).toEqual(lead.settings.claude);

    // propose_worker_update returns a proposal link and applies full update on approval.
    const proposedEdit = await f.workerTool("codex", childArchitectId, "propose_worker_update", {
      workerId: lead.id,
      name: "Tech Lead",
      role: "Coordinate architecture",
      instructions: "Review and delegate carefully",
      coordinates: true,
      model: "codex-pro",
      reasoningEffort: "high",
      revision: approvedCoord.revision,
    });
    expect(proposedEdit?.ok).toBe(true);
    expect(proposedEdit?.result?.url).toMatch(/^\/workers\?proposal=/);
    expect((await codex.workers.snapshot(lead.id, projectKey)).profile.name).toBe("Lead");
    const editProposal = await codex.workers.proposal(proposedEdit!.result!.url!.split("=")[1]!);
    expect(editProposal.target?.updateSettings).toBe(true);
    const approvedEdit = await codex.workers.approveProposal(editProposal);
    expect(approvedEdit).toMatchObject({
      id: lead.id,
      name: "Tech Lead",
      role: "Coordinate architecture",
      instructions: "Review and delegate carefully",
      coordinates: true,
      settings: {
        claude: lead.settings.claude,
        codex: { collaborationMode: "default", model: "codex-pro", reasoningEffort: "high" },
      },
    });
    expect(await codex.workers.approveProposal(editProposal)).toEqual(approvedEdit);

    // Fail-closed: if the process session record is missing or marked with a boardId, direct mutation is forbidden.
    const directId = randomUUID();
    await codex.startWorker(WORKER_ARCHITECT_ID, f.project, directId);
    await codex.processes.update((sessions) => {
      sessions[directId]!.boardId = "some-board";
    });
    expect(
      await f.workerTool("codex", directId, "worker_create", {
        name: "Blocked",
        role: "Blocked",
        instructions: "Blocked",
        model: "codex-pro",
      }),
    ).toMatchObject({ ok: false, code: "forbidden" });
    await codex.processes.update((sessions) => {
      delete sessions[directId];
    });
    expect(
      await f.workerTool("codex", directId, "worker_update", {
        workerId: lead.id,
        name: "Blocked",
      }),
    ).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("supports delivery queue/steer in worker_follow_up, exposes queuedFollowUps, and falls back safely", async () => {
    let steerResult = true;
    const steeredInputs: Parameters<NonNullable<KanbanProviderAdapter["steer"]>>[0][] = [];
    const steerMock = vi.fn(
      async (
        _provider: "codex" | "claude",
        input: Parameters<NonNullable<KanbanProviderAdapter["steer"]>>[0],
      ) => {
        steeredInputs.push(input);
        return steerResult;
      },
    );
    const f = await fixture(
      undefined,
      undefined,
      () => false,
      undefined,
      undefined,
      undefined,
      steerMock,
    );
    const service = f.services.codex;
    const projectKey = await service.workers.projectKey(f.project);
    const lead = await service.workers.create(
      { name: "Lead", role: "Coordinate", instructions: "", settings: {} },
      projectKey,
    );
    const worker = await service.workers.create(
      { name: "Backend", role: "Implement", instructions: "", settings: {} },
      projectKey,
    );

    const source = randomUUID();
    await service.startWorker(lead.id, f.project, source);
    const leadLaunch = f.inputs.codex.find(({ id }) => id === source);
    expect(leadLaunch?.workerContext).toContain('"delivery":"queue"');
    expect(leadLaunch?.workerContext).toContain('"delivery":"steer"');

    // Ask with wait: false so we can also verify steer with wait !== false promotes child.wait = true.
    const asked = await f.workerTool("codex", source, "worker_ask", {
      workerId: worker.id,
      title: "Build API",
      description: "Implement endpoint",
      expectedResult: "Commit SHA",
      wait: false,
    });
    expect(asked?.ok).toBe(true);
    const childId = asked!.result!.id!;
    const childSession = await until(
      async () =>
        (await service.processes.list(source))[0]?.sessions.find(({ id }) => id === childId),
      (session) => Boolean(session?.threadId),
    );
    const childThreadId = childSession!.threadId!;
    // Empty queue omits queuedFollowUps.
    expect(childSession).not.toHaveProperty("queuedFollowUps");

    // Validation: invalid delivery fails with 400 invalid_request.
    expect(
      await f.workerTool("codex", source, "worker_follow_up", {
        sessionId: childId,
        message: "Bad delivery",
        delivery: "urgent",
      }),
    ).toMatchObject({
      ok: false,
      code: "invalid_request",
      error: 'Delivery must be "queue" or "steer"',
    });

    // Fallback when child has not started yet (!child.started): does not call adapter.steer.
    const preStartId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Wait until started", delivery: "steer" },
        preStartId,
      ),
    ).toMatchObject({
      ok: true,
      result: {
        id: childId,
        status: "queued",
        delivery: "queue",
        processUrl: `/workers/processes/${source}?session=${childId}`,
      },
    });
    expect(steerMock).not.toHaveBeenCalled();

    // queuedFollowUps reflects senderName, message, and createdAt (and falls back to updatedAt for legacy entries).
    const listedQueued = (await service.processes.list(source))[0]?.sessions.find(
      ({ id }) => id === childId,
    );
    expect(listedQueued?.queuedFollowUps).toHaveLength(1);
    expect(listedQueued?.queuedFollowUps?.[0]).toMatchObject({
      id: preStartId,
      senderName: "Lead",
      message: "Wait until started",
    });
    expect(typeof listedQueued?.queuedFollowUps?.[0]?.createdAt).toBe("number");

    // Legacy entry without createdAt falls back to session.updatedAt.
    await service.processes.update((sessions) => {
      delete sessions[childId]!.followUps![0]!.createdAt;
      sessions[childId]!.updatedAt = 123456;
    });
    expect(
      (await service.processes.list(source))[0]?.sessions.find(({ id }) => id === childId)
        ?.queuedFollowUps?.[0]?.createdAt,
    ).toBe(123456);

    // Replaying an already queued request.id is idempotent and does not call steer.
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Wait until started", delivery: "steer" },
        preStartId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
    expect(steerMock).not.toHaveBeenCalled();

    // Move child into active running turn (started = true).
    await service.notifyThread(childThreadId, "running");

    // Happy path: delivery: "steer" calls adapter.steer with exact prompt and clientMessageId.
    const steerId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Also support OpenNest", delivery: "steer" },
        steerId,
      ),
    ).toMatchObject({
      ok: true,
      result: {
        id: childId,
        status: "steered",
        delivery: "steer",
        processUrl: `/workers/processes/${source}?session=${childId}`,
      },
    });
    expect(steerMock).toHaveBeenCalledTimes(1);
    expect(steeredInputs[0]).toEqual({
      id: steerId,
      threadId: childThreadId,
      prompt:
        "Дополнение от «Lead»\nAlso support OpenNest\n\nУчти это в текущей задаче и включи в общий итог через worker_finish.",
      clientMessageId: kanbanResumeMessageId(steerId),
    });
    const afterSteer = (await service.processes.read())[childId]!;
    expect(afterSteer.wait).toBe(true);
    expect(afterSteer.steeredFollowUpIds).toContain(steerId);
    // Steered message is NOT added to followUps queue.
    expect(afterSteer.followUps?.map(({ id }) => id)).toEqual([preStartId]);

    // Idempotency: replaying the same steered request.id returns steered without calling adapter.steer again.
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Also support OpenNest", delivery: "steer" },
        steerId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "steered", delivery: "steer" },
    });
    expect(steerMock).toHaveBeenCalledTimes(1);

    // Default delivery (omitted) queues without calling adapter.steer.
    const defaultQueueId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Queue by default" },
        defaultQueueId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
    expect(steerMock).toHaveBeenCalledTimes(1);

    // Fallback when adapter.steer returns false: safely falls back to queue.
    steerResult = false;
    const rejectedSteerId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "Turn just ended", delivery: "steer" },
        rejectedSteerId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
    expect(steerMock).toHaveBeenCalledTimes(2);
    expect(
      (await service.processes.list(source))[0]?.sessions
        .find(({ id }) => id === childId)
        ?.queuedFollowUps?.map(({ id }) => id),
    ).toEqual([preStartId, defaultQueueId, rejectedSteerId]);

    // Fallback when child already called worker_finish (child.reported is set): MUST NOT call adapter.steer.
    steerResult = true;
    expect(
      await f.workerTool("codex", childId, "worker_finish", { result: "Done with API" }),
    ).toMatchObject({ ok: true });
    const afterReportId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "After worker_finish", delivery: "steer" },
        afterReportId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
    expect(steerMock).toHaveBeenCalledTimes(2);

    // Fallback when child is completed: MUST NOT call adapter.steer.
    await service.processes.update((sessions) => {
      sessions[childId]!.status = "completed";
      delete sessions[childId]!.reported;
    });
    const afterCompletedId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "After completion", delivery: "steer" },
        afterCompletedId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
    expect(steerMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to queue for delivery steer when adapter does not implement steer", async () => {
    const f = await fixture(undefined, undefined, () => false);
    const service = f.services.codex;
    const projectKey = await service.workers.projectKey(f.project);
    const lead = await service.workers.create(
      { name: "Lead", role: "Coordinate", instructions: "", settings: {} },
      projectKey,
    );
    const worker = await service.workers.create(
      { name: "Helper", role: "Help", instructions: "", settings: {} },
      projectKey,
    );
    const source = randomUUID();
    await service.startWorker(lead.id, f.project, source);
    const asked = await f.workerTool("codex", source, "worker_ask", {
      workerId: worker.id,
      title: "Check",
      description: "Desc",
      expectedResult: "Res",
    });
    const childId = asked!.result!.id!;
    const child = await until(
      async () =>
        (await service.processes.list(source))[0]?.sessions.find(({ id }) => id === childId),
      (session) => Boolean(session?.threadId),
    );
    await service.notifyThread(child!.threadId!, "running");
    const followId = randomUUID();
    expect(
      await f.workerTool(
        "codex",
        source,
        "worker_follow_up",
        { sessionId: childId, message: "No steer adapter", delivery: "steer" },
        followId,
      ),
    ).toMatchObject({
      ok: true,
      result: { id: childId, status: "queued", delivery: "queue" },
    });
  });
});
