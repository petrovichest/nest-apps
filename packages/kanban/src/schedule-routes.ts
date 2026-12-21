import { basename } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  ApproveScheduledTaskProposalRequest,
  CreateScheduledTaskRequest,
  KanbanProvider,
  Project,
  ScheduledTask,
  ScheduledTasksProjectRef,
  ScheduledTasksResponse,
  TransferScheduledTaskRequest,
  UpdateScheduledTaskMemoryRequest,
  UpdateScheduledTaskRequest,
} from "@codexnest/protocol";
import type { ScheduledTaskService } from "./schedules-service.js";
import { KanbanError } from "./store.js";

const PROVIDER_PORTS: Record<KanbanProvider, string> = {
  codex: "4310",
  claude: "4311",
  gemini: "4312",
  open: "4313",
};

export function registerScheduleRoutes(
  app: FastifyInstance,
  service: ScheduledTaskService,
  options: {
    provider: KanbanProvider;
    projectPath: (id: string) => string;
    projects: () => readonly Project[];
  },
): void {
  const { provider, projectPath, projects } = options;
  const root = "/api/v1/schedules";

  const sessionLink = (path: string, target: KanbanProvider, request: FastifyRequest): string => {
    if (target === provider || !path.startsWith("/")) return path;
    const configured = process.env[`KANBAN_${target.toUpperCase()}_URL`];
    const base = new URL(configured ?? `${request.protocol}://${request.host}`);
    if (!configured) base.port = PROVIDER_PORTS[target];
    return new URL(path, base).href;
  };

  const withLinks = (task: ScheduledTask, request: FastifyRequest): ScheduledTask => {
    let assignee = task.assignee;
    let assigneeSessionUrl: string | undefined;
    if (assignee.kind === "existing_session") {
      const liveTitle =
        task.provider === provider ? service.liveSessionTitle(assignee.threadId) : undefined;
      if (liveTitle && liveTitle !== assignee.threadTitle) {
        assignee = { ...assignee, threadTitle: liveTitle };
      }
      assigneeSessionUrl = sessionLink(
        `/threads/${encodeURIComponent(assignee.threadId)}`,
        task.provider,
        request,
      );
    }
    return {
      ...task,
      assignee,
      ...(assigneeSessionUrl !== undefined ? { assigneeSessionUrl } : {}),
      runs: task.runs.map((run) =>
        run.sessionUrl
          ? { ...run, sessionUrl: sessionLink(run.sessionUrl, run.provider, request) }
          : run,
      ),
    };
  };

  const handle = async <T>(
    reply: FastifyReply,
    operation: () => Promise<T>,
  ): Promise<T | FastifyReply> => {
    reply.header("Cache-Control", "no-store");
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Scheduled task operation failed";
      const status =
        error instanceof KanbanError
          ? error.status
          : /not found|does not exist/i.test(message)
            ? 404
            : /invalid|required|must be|too long/i.test(message)
              ? 400
              : 409;
      const code =
        error instanceof KanbanError
          ? error.code
          : status === 404
            ? "not_found"
            : status === 400
              ? "validation_failed"
              : "conflict";
      return reply.code(status).send({ error: { code, message } });
    }
  };

  app.get<{ Querystring: { projectId?: string; projectPath?: string } }>(
    root,
    async (request, reply) =>
      handle(reply, async (): Promise<ScheduledTasksResponse> => {
        const filterPath = request.query.projectId
          ? projectPath(request.query.projectId)
          : request.query.projectPath;
        const tasks = (
          await service.listTasks(filterPath ? { projectPath: filterPath } : undefined)
        ).map((task) => withLinks(task, request));

        const projectRefs: ScheduledTasksProjectRef[] = [];
        const seenKeys = new Set<string>();
        for (const project of projects()) {
          try {
            const identity = await service.store.projectIdentity(project.path);
            seenKeys.add(identity.id);
            projectRefs.push({
              projectId: project.id,
              projectKey: identity.id,
              projectPath: identity.path,
              displayName: project.displayName,
            });
          } catch {
            // Skip projects whose directories no longer exist on disk.
          }
        }
        for (const task of tasks) {
          if (seenKeys.has(task.projectKey)) continue;
          seenKeys.add(task.projectKey);
          projectRefs.push({
            projectId: null,
            projectKey: task.projectKey,
            projectPath: task.projectPath,
            displayName: basename(task.projectPath) || task.projectPath,
          });
        }

        const sessions = await service.listSessionOptions();
        return { provider, projects: projectRefs, tasks, sessions };
      }),
  );

  app.get<{ Params: { proposalId: string } }>(
    `${root}/proposals/:proposalId`,
    async (request, reply) =>
      handle(reply, async () => {
        const response = await service.getProposal(request.params.proposalId);
        return response.targetTask
          ? { proposal: response.proposal, targetTask: withLinks(response.targetTask, request) }
          : response;
      }),
  );

  app.post<{
    Params: { proposalId: string };
    Body: ApproveScheduledTaskProposalRequest | undefined;
  }>(`${root}/proposals/:proposalId/approve`, async (request, reply) =>
    handle(reply, async () => {
      const result = await service.approveProposal(request.params.proposalId, request.body);
      return result.action === "delete"
        ? result
        : { action: result.action, task: withLinks(result.task, request) };
    }),
  );

  app.post<{ Params: { proposalId: string } }>(
    `${root}/proposals/:proposalId/reject`,
    async (request, reply) =>
      handle(reply, () => service.rejectProposal(request.params.proposalId)),
  );

  app.get<{ Params: { id: string } }>(`${root}/:id`, async (request, reply) =>
    handle(reply, async () => withLinks(await service.getTask(request.params.id), request)),
  );

  app.post<{ Body: CreateScheduledTaskRequest }>(root, async (request, reply) =>
    handle(reply, async () => {
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new KanbanError("validation_failed", "Request body must be an object", 400);
      }
      const resolvedPath = body.projectId
        ? projectPath(body.projectId)
        : typeof body.projectPath === "string" && body.projectPath.trim()
          ? body.projectPath.trim()
          : "";
      if (!resolvedPath) {
        throw new KanbanError("validation_failed", "projectId or projectPath is required", 400);
      }
      const task = await service.createTask({
        projectPath: resolvedPath,
        name: body.name,
        prompt: body.prompt,
        schedule: body.schedule,
        missedPolicy: body.missedPolicy,
        notificationPolicy: body.notificationPolicy,
        assignee: body.assignee,
        enabled: body.enabled,
        memory: body.memory,
      });
      reply.code(201);
      return withLinks(task, request);
    }),
  );

  app.patch<{ Params: { id: string }; Body: UpdateScheduledTaskRequest }>(
    `${root}/:id`,
    async (request, reply) =>
      handle(reply, async () => {
        const body = request.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new KanbanError("validation_failed", "Request body must be an object", 400);
        }
        const task = await service.updateTask(request.params.id, body);
        return withLinks(task, request);
      }),
  );

  app.post<{ Params: { id: string }; Body: TransferScheduledTaskRequest | undefined }>(
    `${root}/:id/transfer`,
    async (request, reply) =>
      handle(reply, async () => {
        const task = await service.transferTask(request.params.id, request.body);
        return withLinks(task, request);
      }),
  );

  app.patch<{ Params: { id: string }; Body: UpdateScheduledTaskMemoryRequest }>(
    `${root}/:id/memory`,
    async (request, reply) =>
      handle(reply, async () => {
        const body = request.body;
        if (!body || typeof body !== "object" || typeof body.memory !== "string") {
          throw new KanbanError("validation_failed", "memory must be a string", 400);
        }
        const task = await service.updateMemory(request.params.id, body.memory);
        return withLinks(task, request);
      }),
  );

  app.post<{ Params: { id: string } }>(`${root}/:id/run`, async (request, reply) =>
    handle(reply, async () => withLinks(await service.runNow(request.params.id), request)),
  );

  app.delete<{ Params: { id: string } }>(`${root}/:id`, async (request, reply) =>
    handle(reply, () => service.deleteTask(request.params.id)),
  );
}
