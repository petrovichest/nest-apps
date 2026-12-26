import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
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
import { listClaudeSkills } from "./skills";
import { AppError } from "./types";
import { commandId, type UiService } from "./ui-service";
import type { ClaudeVoiceService } from "./voice";

/**
 * A new session looks finished for a moment: its first message is accepted before its runner
 * attaches. The board waits until no turn is in progress.
 */
export function boardThreadState(thread: Pick<ThreadSummary, "state" | "currentTurnId">): string {
  return thread.currentTurnId && ["completed", "idle"].includes(thread.state)
    ? "running"
    : thread.state;
}

export async function registerClaudeKanban(
  app: FastifyInstance,
  ui: UiService,
  voice?: Pick<ClaudeVoiceService, "transcribe">,
  onSchedules?: (schedules: ScheduledTaskService) => void,
  updates?: Pick<AppManager, "status" | "check" | "update">,
) {
  const { openRouter, stateDir, configDir } = ui.manager.config;
  const provider = openRouter ? "open" : "claude";
  const service = new KanbanService({
    onWorkerSessionChanged: (id) => {
      if (Object.hasOwn(ui.store.data.threads, id))
        ui.publish({ type: "thread.upserted", thread: ui.summary(id) });
    },
    onWatchModeChanged: ({ degraded, missing, error }) => {
      const label = openRouter ? "OpenNest" : "ClaudeNest";
      if (degraded) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        process.stderr.write(
          `${label}: Kanban file watchers degraded to polling fallback${code ? ` (${code})` : ""} (${missing.join(", ")}).\n`,
        );
      } else {
        process.stderr.write(
          `${label}: Kanban file watchers restored; polling fallback stopped.\n`,
        );
      }
    },
    provider,
    classifies: () => ui.store.data.taskDefaults.classifyTasks !== false,
    ...(voice
      ? {
          transcribe: (audio: Buffer, contentType: string, durationMs: number) =>
            voice.transcribe(audio, contentType, undefined, { audioDurationMs: durationMs }),
        }
      : {}),
    ...((process.env.NODE_ENV === "test" || process.env.VITEST) && !process.env.KANBAN_DATA_DIR
      ? { dataDir: join(dirname(ui.store.path), "kanban") }
      : {}),
    adapter: {
      models: () => ui.modelOptions(),
      chooseModel: (prompt) =>
        ui.chooseWorkerModel?.(
          prompt,
          ui.store.data.taskDefaults.model,
          ui.store.data.taskDefaults.openRouterEndpoint,
        ) ?? Promise.resolve(undefined),
      projects: () => ui.store.data.projects,
      listSessions: () =>
        Object.keys(ui.store.data.threads)
          .map((id) => ui.summary(id))
          .filter((thread) => thread.relation.kind === "session"),
      architectSkill: async (cwd) =>
        readArchitectSkill((await listClaudeSkills(configDir, cwd)).skills),
      available: () => ui.manager.accepting,
      createdThreadId: (id) => ui.store.data.creations[id]?.threadId,
      async launch(job, beforePublish) {
        const project = ui.store.data.projects.find((item) => item.path === job.projectPath);
        if (job.projectPath && !project) throw new Error("Project not found");
        const configured = ui.store.data.taskDefaults.classificationModel;
        const classifyModel = openRouter
          ? (
              openRouter.models.find((model) => model.id === configured) ??
              openRouter.models.find((model) => model.isDefault)
            )?.id
          : (configured ?? "haiku");
        const { thread } = await ui.createThread(
          project?.id ?? "",
          job.id,
          job.draft,
          {
            cwd: job.cwd,
            title: job.title,
            ...(job.workerContext
              ? { workerContext: job.workerContext, settings: job.settings }
              : {}),
            // Task classification is a short routine step: unless settings choose a model, run it
            // on the fastest, cheapest one.
            ...(job.kind === "classify" ? { model: classifyModel } : {}),
          },
          beforePublish,
        );
        // Settings chosen in the task field, applied like a new session's before its first message.
        if (job.settings && !job.workerContext)
          await ui.settings(thread.id, {
            collaborationMode: job.settings.collaborationMode,
            model: job.settings.model ?? "default",
            ...(job.settings.openRouterEndpoint !== undefined
              ? { openRouterEndpoint: job.settings.openRouterEndpoint }
              : {}),
            reasoningEffort: job.settings.reasoningEffort,
          });
        if (!job.workerContext)
          await ui.enqueue(thread.id, {
            input: job.prompt,
            ...(job.images?.length ? { images: job.images } : {}),
            clientMessageId: `kanban:${job.id}:start`,
          });
        return { threadId: thread.id, sessionUrl: `/threads/${encodeURIComponent(thread.id)}` };
      },
      async resume(job) {
        await ui.enqueue(job.threadId, {
          input: job.prompt,
          ...(job.images?.length ? { images: job.images } : {}),
          clientMessageId: job.clientMessageId ?? kanbanResumeMessageId(job.id),
          ...(job.workerResult || job.automatic ? { draftUpdatedAt: null } : {}),
        });
      },
      async steer(job) {
        if (!ui.canSteerActiveTurn(job.threadId)) return false;
        try {
          await ui.steer(job.threadId, {
            input: job.prompt,
            clientMessageId: job.clientMessageId ?? kanbanResumeMessageId(job.id),
            draftUpdatedAt: null,
          });
          return true;
        } catch (error) {
          if (error instanceof AppError && ["not_found", "unavailable"].includes(error.code))
            return false;
          throw error;
        }
      },
      workerResultInputId: (_id, clientId) => commandId(clientId),
      threadSummary: (id) => (ui.store.data.threads[id] ? ui.summary(id) : undefined),
      async threadState(id) {
        return ui.store.data.threads[id] ? boardThreadState(ui.summary(id)) : null;
      },
      async interrupt(id) {
        if (ui.store.data.threads[id]) await ui.interrupt(id);
      },
      async archive(id) {
        if (ui.store.data.threads[id]) await ui.setArchived(id, true);
      },
      async unarchive(id) {
        if (ui.store.data.threads[id]?.archived) await ui.setArchived(id, false);
      },
      async readReply(id) {
        if (!ui.checkReply || !ui.store.data.threads[id]) return null;
        const reply = lastReply((await ui.detail(id)).turns);
        return reply
          ? ui.checkReply(
              reply,
              ui.store.data.taskDefaults.replyCheckModel,
              ui.effectiveEndpoint(ui.store.data.threads[id]!) ?? undefined,
            )
          : null;
      },
      async readAnswer(id) {
        return ui.store.data.threads[id] ? lastReply((await ui.detail(id)).turns) : null;
      },
      async readRequest(id) {
        return ui.store.data.threads[id] ? firstRequest((await ui.detail(id)).turns) : null;
      },
    },
  });
  const schedules = new ScheduledTaskService({
    provider,
    kanban: service,
    ...((process.env.NODE_ENV === "test" || process.env.VITEST) &&
    !process.env.NEST_SCHEDULES_DATA_DIR
      ? { dataDir: join(dirname(ui.store.path), "schedules") }
      : {}),
  });
  onSchedules?.(schedules);
  ui.setWorkerSummaryProvider(
    (id) => ({ ...service.workerSummary(id), ...schedules.scheduledRunSummary(id) }),
    (id, turn) => service.notifyWorkerCompletion(id, turn),
    openRouter ? (id, cwd) => service.workerTurnMemory(id, cwd) : undefined,
  );
  const telegram = new TelegramBotService({
    statePath: join(dirname(ui.store.path), "telegram.json"),
    kanban: service,
    adapter: {
      appName: openRouter ? "OpenNest" : "ClaudeNest",
      projects: () => ui.store.data.projects,
      listSessions: () =>
        Object.keys(ui.store.data.threads)
          .map((id) => ui.summary(id))
          .filter((thread) => thread.relation.kind === "session"),
      threadSummary: (id) => (ui.store.data.threads[id] ? ui.summary(id) : undefined),
      async createSession(projectId) {
        const { thread } = await ui.createThread(projectId, randomUUID());
        return thread;
      },
      async sendMessage(threadId, text, clientMessageId) {
        await ui.enqueue(threadId, { input: text, clientMessageId });
      },
      async interrupt(threadId) {
        if (ui.store.data.threads[threadId]) await ui.interrupt(threadId);
      },
      async readLastReply(threadId) {
        return ui.store.data.threads[threadId]
          ? lastTurnReply((await ui.detail(threadId)).turns)
          : null;
      },
      listAttention: () => ui.attention(),
      async respondAttention(id, response) {
        await ui.respond(id, response);
      },
      ...(voice
        ? {
            transcribe: (audio: Buffer, contentType: string, durationMs?: number) =>
              voice.transcribe(audio, contentType, undefined, {
                ...(durationMs !== undefined ? { audioDurationMs: durationMs } : {}),
              }),
          }
        : {}),
      ...(updates
        ? {
            appUpdates: {
              status: () => updates.status(),
              check: () => updates.check(),
              update: () => updates.update(),
            },
          }
        : {}),
    },
    onError: (error) => {
      app.log.warn({ err: error }, `${openRouter ? "OpenNest" : "ClaudeNest"} Telegram bot error`);
    },
  });
  registerKanbanRoutes(app, service, (id) => ui.project(id).path, provider);
  registerScheduleRoutes(app, schedules, {
    provider,
    projectPath: (id) => ui.project(id).path,
    projects: () => ui.store.data.projects,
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
    }
  };
  ui.on("frame", observe);
  app.addHook("onReady", async () => {
    if (openRouter) await service.migratePrivateBoards(join(stateDir, "kanban"));
    await service.initialize();
    await schedules.initialize();
    await telegram.initialize();
  });
  app.addHook("onClose", async () => {
    ui.off("frame", observe);
    await telegram.close();
    await schedules.close();
    await service.close();
  });
  return service;
}
