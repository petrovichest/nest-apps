import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { ServerFrame, ThreadSummary } from "@codexnest/protocol";
import {
  firstRequest,
  KanbanService,
  lastReply,
  lastTurnReply,
  readArchitectSkill,
  registerKanbanRoutes,
  registerScheduleRoutes,
  registerTelegramRoutes,
  ScheduledTaskService,
  TelegramBotService,
  kanbanResumeMessageId,
} from "@nest-apps/kanban";
import type { AppManager } from "./app-management";
import type { Engine } from "./engine";
import { listGeminiSkills } from "./skills";
import type { GeminiVoiceService } from "./voice";

export function boardThreadState(thread: Pick<ThreadSummary, "state" | "currentTurnId">): string {
  return thread.currentTurnId && ["completed", "idle"].includes(thread.state)
    ? "running"
    : thread.state;
}

export async function registerGeminiKanban(
  app: FastifyInstance,
  engine: Engine,
  voice?: Pick<GeminiVoiceService, "transcribe">,
  onSchedules?: (schedules: ScheduledTaskService) => void,
  appManager?: Pick<AppManager, "status" | "check" | "update">,
) {
  const service = new KanbanService({
    onWorkerSessionChanged: (id) => {
      if (Object.hasOwn(engine.data.threads, id))
        engine.publish({ type: "thread.upserted", thread: engine.summary(id) });
    },
    onWatchModeChanged: ({ degraded, missing, error }) => {
      if (degraded) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        process.stderr.write(
          `GeminiNest: Kanban file watchers degraded to polling fallback${code ? ` (${code})` : ""} (${missing.join(", ")}).\n`,
        );
      } else {
        process.stderr.write(
          "GeminiNest: Kanban file watchers restored; polling fallback stopped.\n",
        );
      }
    },
    provider: "gemini",
    classifies: () => engine.data.taskDefaults.classifyTasks !== false,
    ...(voice
      ? {
          transcribe: (audio: Buffer, contentType: string, durationMs: number) =>
            voice.transcribe(audio, contentType, undefined, { audioDurationMs: durationMs }),
        }
      : {}),
    ...((process.env.NODE_ENV === "test" || process.env.VITEST) && !process.env.KANBAN_DATA_DIR
      ? { dataDir: join(engine.config.stateDir, "kanban") }
      : {}),
    adapter: {
      models: () => engine.data.models,
      chooseModel: (prompt) => engine.chooseWorkerModel(prompt),
      projects: () => engine.data.projects,
      listSessions: () =>
        Object.keys(engine.data.threads)
          .map((id) => engine.summary(id))
          .filter((thread) => thread.relation.kind === "session"),
      architectSkill: async (cwd) =>
        readArchitectSkill(
          (
            await listGeminiSkills({
              cwd,
              configDir: engine.config.configDir,
              nativeDir: engine.config.nativeDir,
              overrides: engine.data.skillOverrides,
            })
          ).skills,
        ),
      available: () => engine.canAcceptWork(),
      createdThreadId(id, projectPath) {
        const project = engine.data.projects.find((candidate) => candidate.path === projectPath);
        return engine.data.creations[`${project?.id ?? ""}:${id}`];
      },
      async launch(job, beforePublish) {
        const project = engine.data.projects.find((item) => item.path === job.projectPath);
        if (job.projectPath && !project) throw new Error("Project not found");
        const { thread } = await engine.createThread(
          project?.id ?? "",
          job.id,
          job.draft && { ...job.draft, updatedAt: Date.now() },
          {
            cwd: job.cwd,
            title: job.title,
            ...(job.workerContext
              ? { workerContext: job.workerContext, settings: job.settings }
              : {}),
            ...(job.kind === "classify"
              ? { model: engine.data.taskDefaults.classificationModel ?? "gemini-3.8-flash" }
              : {}),
          },
          beforePublish,
        );
        if (job.settings && !job.workerContext) {
          await engine.settings(thread.id, {
            collaborationMode: job.settings.collaborationMode,
            model: job.settings.model ?? null,
            reasoningEffort: job.settings.reasoningEffort ?? null,
          });
        }
        if (!job.workerContext)
          await engine.send(thread.id, {
            input: job.prompt,
            ...(job.images?.length ? { images: job.images } : {}),
            clientMessageId: `kanban:${job.id}:start`,
          });
        return { threadId: thread.id, sessionUrl: `/threads/${encodeURIComponent(thread.id)}` };
      },
      async resume(job) {
        const clientMessageId = job.clientMessageId ?? kanbanResumeMessageId(job.id);
        // An old result may already have been admitted in the legacy delivery mode.
        const previous = engine.data.threads[job.threadId]?.receipts[clientMessageId];
        await engine.send(
          job.threadId,
          {
            input: job.prompt,
            ...(job.images?.length ? { images: job.images } : {}),
            clientMessageId,
          },
          Boolean(
            job.automatic || (job.workerResult && previous?.message.deliveryMode !== "steer"),
          ),
        );
      },
      async steer(job) {
        if (!engine.data.threads[job.threadId]) return false;
        return engine.steerActive(job.threadId, {
          input: job.prompt,
          clientMessageId: job.clientMessageId ?? kanbanResumeMessageId(job.id),
        });
      },
      threadSummary: (id) => (engine.data.threads[id] ? engine.summary(id) : undefined),
      async threadState(id) {
        return engine.data.threads[id] ? boardThreadState(engine.summary(id)) : null;
      },
      async interrupt(id) {
        if (engine.data.threads[id]) await engine.cancel(id);
      },
      async archive(id) {
        if (engine.data.threads[id]) await engine.patchThread(id, { archived: true });
      },
      async unarchive(id) {
        if (engine.data.threads[id]?.detail.summary.archived) {
          await engine.patchThread(id, { archived: false });
        }
      },
      async readReply(id) {
        if (!engine.checkReply || !engine.data.threads[id]) return null;
        const reply = lastReply(engine.detail(id).turns);
        return reply ? engine.checkReply(reply, engine.data.taskDefaults.replyCheckModel) : null;
      },
      async readAnswer(id) {
        return engine.data.threads[id] ? lastReply(engine.detail(id).turns) : null;
      },
      async readRequest(id) {
        return engine.data.threads[id] ? firstRequest(engine.detail(id).turns) : null;
      },
    },
  });
  const schedules = new ScheduledTaskService({
    provider: "gemini",
    kanban: service,
    ...((process.env.NODE_ENV === "test" || process.env.VITEST) &&
    !process.env.NEST_SCHEDULES_DATA_DIR
      ? { dataDir: join(engine.config.stateDir, "schedules") }
      : {}),
  });
  onSchedules?.(schedules);
  engine.setWorkerSummaryProvider(
    (id) => ({ ...service.workerSummary(id), ...schedules.scheduledRunSummary(id) }),
    (id, turn) => service.notifyWorkerCompletion(id, turn),
    (id, cwd) => service.workerTurnMemory(id, cwd),
  );
  const telegram = new TelegramBotService({
    statePath: join(engine.config.stateDir, "telegram.json"),
    kanban: service,
    adapter: {
      appName: "GeminiNest",
      projects: () => engine.data.projects,
      listSessions: () =>
        Object.keys(engine.data.threads)
          .map((id) => engine.summary(id))
          .filter((thread) => thread.relation.kind === "session"),
      threadSummary: (id) => (engine.data.threads[id] ? engine.summary(id) : undefined),
      async createSession(projectId) {
        const { thread } = await engine.createThread(projectId, randomUUID());
        return thread;
      },
      async sendMessage(threadId, text, clientMessageId) {
        await engine.send(threadId, { input: text, clientMessageId });
      },
      async interrupt(threadId) {
        if (engine.data.threads[threadId]) await engine.cancel(threadId);
      },
      async readLastReply(threadId) {
        return engine.data.threads[threadId] ? lastTurnReply(engine.detail(threadId).turns) : null;
      },
      listAttention: () => engine.snapshot().attention,
      async respondAttention(id, response) {
        engine.respond(id, response);
      },
      ...(voice
        ? {
            transcribe: (audio: Buffer, contentType: string, durationMs?: number) =>
              voice.transcribe(audio, contentType, undefined, {
                ...(durationMs !== undefined ? { audioDurationMs: durationMs } : {}),
              }),
          }
        : {}),
      ...(appManager
        ? {
            appUpdates: {
              status: () => appManager.status(),
              check: () => appManager.check(),
              update: () => appManager.update(),
            },
          }
        : {}),
    },
    onError: (error) => {
      app.log.warn({ err: error }, "GeminiNest Telegram bot error");
    },
  });
  registerKanbanRoutes(app, service, (id) => engine.project(id).path, "gemini");
  registerScheduleRoutes(app, schedules, {
    provider: "gemini",
    projectPath: (id) => engine.project(id).path,
    projects: () => engine.data.projects,
  });
  registerTelegramRoutes(app, telegram);
  const observe = (frame: ServerFrame) => {
    if (frame.type !== "event") return;
    if (frame.event.type === "thread.upserted") {
      const { thread } = frame.event;
      const state = boardThreadState(thread);
      void service.notifyThread(thread.id, state, thread).catch(() => undefined);
      void schedules.notifyThread(thread.id, state, thread).catch(() => undefined);
      void telegram.notifyThread(thread).catch(() => undefined);
    } else if (frame.event.type === "attention.upserted") {
      void telegram.notifyAttentionUpserted(frame.event.attention).catch(() => undefined);
    } else if (frame.event.type === "attention.removed") {
      void telegram.notifyAttentionRemoved(frame.event.attentionId).catch(() => undefined);
    } else if (frame.event.type === "connection.changed") {
      service.wake();
      schedules.wake();
    }
  };
  engine.on("frame", observe);
  app.addHook("onReady", async () => {
    await service.initialize();
    await schedules.initialize();
    await telegram.initialize();
  });
  app.addHook("onClose", async () => {
    engine.off("frame", observe);
    await telegram.close();
    await schedules.close();
    await service.close();
  });
  return service;
}
