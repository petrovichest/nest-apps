import { randomUUID } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { access, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  AttentionResponse,
  QueueMessageRequest,
  SessionSettings,
  SessionReference,
  ThreadArtifactsResponse,
  ThreadSummary,
  UpdateThreadDraftRequest,
  UpdateQueuedMessageRequest,
  MergeTranscriptionVocabularyRequest,
  UpdateTranscriptionSettingsRequest,
  UpdateUserInputDraftRequest,
} from "@codexnest/protocol";
import type { AppManager } from "./app-management";
import type { UiService } from "./ui-service";
import type { ScheduledTaskService } from "@nest-apps/kanban";
import { registerClaudeKanban } from "./kanban";
import { BrowserExtensionError, type BrowserExtensionServer } from "./browser-extension";
import { collectFinishableDescendantThreadIds, mergeProjectDraft } from "@codexnest/protocol";
import { emptyDraft, validateDraft } from "./ui-service";
import { forkTarget } from "./ui-store";
import { AppError, record, type ClaudePermissionMode } from "./types";
import { readGitChanges } from "./git-changes";
import { transcriptPaths } from "./history";
import { transcriptMatch, turnOccurrences } from "./search";
import { listClaudeSkills, setClaudeSkillEnabled } from "./skills";
import { validOpenRouterSlug } from "./openrouter-gateway";
import { ClaudeVoiceService } from "./voice";
import { registerVoiceStreamRoute } from "./voice-stream";
import { UiVoiceJobs } from "./ui-voice";
import { artifactSessionKey, authorizeArtifactCall, PUBLISH_ARTIFACT_TOOL } from "./artifact-tool";

type Params = {
  id: string;
  messageId?: string;
  attachmentId?: string;
  turnId?: string;
  jobId?: string;
};
const params = (request: FastifyRequest) => request.params as Params;
const query = (request: FastifyRequest) => request.query as Record<string, string | undefined>;
function string(value: unknown, name: string, limit = 200_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw new AppError("invalid_request", `${name} must be nonempty text`);
  return value;
}
/** Skills are read only for a configured project or the folder of a visible session. */
function skillsCwd(ui: UiService, value: unknown): string {
  if (typeof value !== "string" || !value) throw new AppError("invalid_request", "cwd is required");
  if (
    ui.store.data.projects.some((project) => project.path === value) ||
    Object.values(ui.store.data.threads).some((thread) => thread.cwd === value)
  )
    return value;
  throw new AppError("forbidden", "cwd is not a configured project or visible session path", 403);
}
/** Reports extension failures through the shared HTTP error shape. */
async function browserOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof BrowserExtensionError)) throw error;
    if (error.code === "not_found") throw new AppError("not_found", error.message, 404);
    if (error.code === "unavailable") throw new AppError("unavailable", error.message, 503);
    throw new AppError("conflict", error.message, 409);
  }
}
const SEARCH_PAGE_SIZE = 20;
function searchText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 500)
    throw new AppError("invalid_request", "Search text must contain 1 to 500 characters");
  return value.trim();
}
/** Decodes a search page boundary that must belong to the same query. */
function searchCursor(value: string, expected: unknown[]): { updatedAt: number; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === expected.length + 2 &&
      expected.every((part, index) => parsed[index] === part) &&
      typeof parsed.at(-2) === "number" &&
      typeof parsed.at(-1) === "string"
    )
      return { updatedAt: parsed.at(-2) as number, id: parsed.at(-1) as string };
  } catch {
    /* Reported below. */
  }
  throw new AppError("invalid_request", "Invalid search cursor");
}
function pathContains(root: string, path: string): boolean {
  const nested = relative(root, path);
  return (
    nested === "" || (!nested.startsWith(`..${sep}`) && nested !== ".." && !isAbsolute(nested))
  );
}
async function resolveDownloadFile(
  input: string,
  cwd: string,
  attachmentRoot: string,
  toolImage: () => Promise<boolean>,
): Promise<{ root: string; path: string; fileName: string; size: number }> {
  if (!isAbsolute(input) || input.includes("\0"))
    throw new AppError("invalid_request", "File path must be absolute");
  let root: string, path: string;
  try {
    [root, path] = await Promise.all([realpath(cwd), realpath(input)]);
  } catch (error) {
    throwDownloadFilesystemError(error);
  }
  const privateRoot = await realpath(attachmentRoot).catch(() => attachmentRoot);
  // AttachmentStore alone authorizes private files, including when state is in cwd.
  if (pathContains(privateRoot, path) || pathContains(attachmentRoot, input))
    throw new AppError("not_found", "Attachment not found", 404);
  if (!pathContains(root, path)) {
    if (path !== input || !/\.(avif|gif|jpe?g|png|webp)$/i.test(path) || !(await toolImage()))
      throw new AppError("forbidden", "File must stay inside the task directory", 403);
    // External images are authorized by exact path, never by their containing directory.
    root = path;
  }
  let info: Stats;
  try {
    [info] = await Promise.all([stat(path), access(path, constants.R_OK)]);
  } catch (error) {
    throwDownloadFilesystemError(error);
  }
  if (!info.isFile()) throw new AppError("invalid_request", "Path must point to a regular file");
  return { root, path, fileName: basename(input), size: info.size };
}
function throwDownloadFilesystemError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR")
    throw new AppError("not_found", "File does not exist", 404);
  if (code === "EACCES" || code === "EPERM")
    throw new AppError("forbidden", "File is not accessible", 403);
  if (code === "EINVAL" || code === "ENAMETOOLONG")
    throw new AppError("invalid_request", "Invalid file path");
  throw new Error("File could not be opened", { cause: error });
}

export function registerSessionArtifacts(app: FastifyInstance, ui: UiService) {
  const resolveArtifact = (cwd: string, path: string) => {
    if (
      !isAbsolute(path) &&
      (path.includes("\\") ||
        path.split("/").some((part) => !part || part === "." || part === ".."))
    )
      throw new AppError("invalid_request", "Use a workspace-relative file path");
    return resolveDownloadFile(
      isAbsolute(path) ? path : join(cwd, path),
      cwd,
      ui.attachments.root,
      async () => false,
    );
  };
  app.get("/api/v1/threads/:id/artifacts", async (request): Promise<ThreadArtifactsResponse> => {
    const thread = ui.thread(params(request).id);
    if (thread.subagent) return { capability: "unavailable", artifacts: [] };
    const artifacts: ThreadArtifactsResponse["artifacts"] = [];
    for (const artifact of thread.sessionArtifacts ?? []) {
      try {
        const file = await resolveArtifact(thread.cwd, artifact.path);
        const relativePath = relative(file.root, file.path);
        if (relativePath === artifact.path)
          artifacts.push({ ...artifact, path: file.path, relativePath, fileName: file.fileName });
      } catch {
        // Deleted or newly unsafe paths are no longer offered for download.
      }
    }
    return { capability: "explicit", artifacts };
  });
  return {
    definition: PUBLISH_ARTIFACT_TOOL,
    async available(id: string) {
      const thread = Object.hasOwn(ui.store.data.threads, id) && ui.store.data.threads[id];
      if (!thread || thread.archived || thread.subagent) return false;
      const descriptor = await ui.manager.descriptor(id).catch(() => undefined);
      return Boolean(descriptor?.artifactSigningKey);
    },
    async publish(id: string, args: unknown, metadata: unknown) {
      if (!ui.manager.accepting)
        throw new AppError("unavailable", "The application is preparing a restart", 503);
      const { path, label, turnId, createdAt } = authorizeArtifactCall(
        artifactSessionKey(ui.manager.config.token, id),
        args,
        metadata,
      );
      const { cwd } = ui.thread(id);
      const file = await resolveArtifact(cwd, path);
      const relativePath = relative(file.root, file.path);
      const artifact = await ui.store.update((data) => {
        const thread = data.threads[id];
        if (!thread || thread.subagent || thread.archived || thread.cwd !== cwd)
          throw new AppError("conflict", "The publishing session changed", 409);
        const artifacts = thread.sessionArtifacts ?? [];
        const prior = artifacts.find((artifact) => artifact.path === relativePath);
        if (prior && prior.createdAt >= createdAt) return prior;
        const artifact = {
          id: prior?.id ?? randomUUID(),
          path: relativePath,
          label: label ?? basename(relativePath),
          turnId,
          createdAt,
        };
        thread.sessionArtifacts = [
          artifact,
          ...artifacts.filter((item) => item.path !== relativePath),
        ];
        return artifact;
      });
      return { published: true, artifact };
    },
  };
}

export async function registerUiRoutes(
  app: FastifyInstance,
  ui: UiService,
  browser?: BrowserExtensionServer,
  onSchedules?: (schedules: ScheduledTaskService) => void,
  updates?: Pick<AppManager, "status" | "check" | "update">,
): Promise<() => Promise<void>> {
  const accounts = ui.manager.accounts;
  const voice = new ClaudeVoiceService({
    claudeBin: ui.manager.config.claudeBin,
    configDir: ui.manager.config.configDir,
    launchAccount: accounts ? () => accounts.launchAccount() : undefined,
    onRefinementError: () => {
      process.stderr.write("ClaudeNest: Transcript refinement failed; keeping raw transcript.\n");
    },
    loadSettings: async () => ui.store.data.voiceSettings,
    saveSettings: async (settings) => {
      await ui.store.update((data) => {
        data.voiceSettings = { ...settings };
      });
    },
    loadTimings: (profile) => ui.store.data.voiceTimings?.[profile],
    saveTimings: async (profile, samples) => {
      await ui.store.update((data) => {
        (data.voiceTimings ??= {})[profile] = samples;
      });
    },
  });
  await voice.readSettings();
  const kanban = await registerClaudeKanban(app, ui, voice, onSchedules, updates);
  const jobs = new UiVoiceJobs(ui, voice);
  await jobs.initialize();
  const syncTranscriptions = new AbortController();
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) =>
    done(null, payload),
  );
  app.addContentTypeParser(
    /^audio\//,
    { parseAs: "buffer", bodyLimit: 24 * 1024 * 1024 },
    (_request, payload, done) => done(null, payload),
  );

  app.get("/api/v1/summary", async () => ({
    threadCount: ui.threadIds.length,
    projectCount: ui.store.data.projects.length,
    pendingAttentionCount: ui.attention().length,
    syncedAt: new Date().toISOString(),
  }));
  // Shared client contract; the path keeps the Codex name used by the sidebar.
  app.get("/api/v1/codex/rate-limits", async () => ui.refreshRateLimits());
  app.get("/api/v1/threads/search", async (request) => {
    const q = query(request),
      needle = searchText(q.q),
      archived = q.archived === "true",
      scope = q.scope ?? "messages";
    if (scope !== "titles" && scope !== "messages")
      throw new AppError("invalid_request", "scope must be titles or messages");
    const boundary = q.cursor ? searchCursor(q.cursor, [scope, needle, archived]) : null;
    const candidates = ui.threadIds
      .map((id) => ui.thread(id))
      .filter(
        (thread) =>
          !thread.subagent &&
          thread.archived === archived &&
          (!boundary ||
            thread.updatedAt < boundary.updatedAt ||
            (thread.updatedAt === boundary.updatedAt && thread.id > boundary.id)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const paths = scope === "messages" ? await transcriptPaths(ui.manager.config.configDir) : null;
    const data: Array<{ thread: ThreadSummary; snippet: string }> = [];
    let next: { updatedAt: number; id: string } | null = null;
    for (const thread of candidates) {
      const path = paths?.get(thread.id);
      const snippet = paths
        ? path
          ? await transcriptMatch(path, needle, ui.thread(thread.id).quotaContinuationIds)
          : null
        : thread.title.toLocaleLowerCase().includes(needle.toLocaleLowerCase())
          ? thread.title
          : null;
      if (snippet === null) continue;
      if (data.length === SEARCH_PAGE_SIZE) {
        const last = data.at(-1)!.thread;
        next = { updatedAt: last.updatedAt, id: last.id };
        break;
      }
      data.push({ thread: ui.summary(thread.id), snippet });
    }
    return {
      data,
      nextCursor: next
        ? Buffer.from(JSON.stringify([scope, needle, archived, next.updatedAt, next.id])).toString(
            "base64url",
          )
        : null,
    };
  });
  app.get("/api/v1/threads/:id/search", async (request) => {
    const q = query(request),
      offset = q.cursor === undefined ? 0 : Number(q.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new AppError("invalid_request", "Invalid search cursor");
    const occurrences = turnOccurrences(
      (await ui.detail(params(request).id)).turns,
      searchText(q.q),
    );
    return {
      data: occurrences.slice(offset, offset + SEARCH_PAGE_SIZE),
      nextCursor:
        offset + SEARCH_PAGE_SIZE < occurrences.length ? String(offset + SEARCH_PAGE_SIZE) : null,
    };
  });
  app.get("/api/v1/threads/:id/turns/:turnId", async (request) => {
    const p = params(request),
      turn = (await ui.detail(p.id)).turns.find((candidate) => candidate.id === p.turnId);
    if (!turn) throw new AppError("conflict", "Search result changed; search again", 409);
    return { instanceId: ui.instanceId, turn };
  });
  app.get("/api/v1/skills", async (request) => {
    const input = query(request);
    if (Object.keys(input).some((key) => !["cwd", "forceReload"].includes(key)))
      throw new AppError("invalid_request", "Unknown skills query field");
    if (![undefined, "true", "false"].includes(input.forceReload))
      throw new AppError("invalid_request", "forceReload must be true or false");
    // The folders are read on every request, so a new skill shows up without a reload flag.
    return listClaudeSkills(ui.manager.config.configDir, skillsCwd(ui, input.cwd));
  });
  app.put("/api/v1/skills/config", async (request) => {
    const body = record(request.body);
    if (Object.keys(body).some((key) => !["cwd", "path", "enabled"].includes(key)))
      throw new AppError("invalid_request", "Unknown skill config field");
    if (typeof body.path !== "string" || !body.path)
      throw new AppError("invalid_request", "path is required");
    if (typeof body.enabled !== "boolean")
      throw new AppError("invalid_request", "enabled must be boolean");
    const cwd = skillsCwd(ui, body.cwd),
      { configDir } = ui.manager.config,
      find = async () =>
        (await listClaudeSkills(configDir, cwd)).skills.find((item) => item.path === body.path);
    const skill = await find();
    if (!skill) throw new AppError("not_found", "Skill not found", 404);
    await setClaudeSkillEnabled(configDir, skill.name, body.enabled);
    ui.publish({ type: "skills.changed" });
    return { path: body.path, enabled: (await find())?.enabled ?? body.enabled };
  });
  app.get("/api/v1/settings/permissions", async () => ui.permissionSettings());
  app.put("/api/v1/settings/permissions", async (request) => {
    const body = record(request.body),
      modes: Record<string, ClaudePermissionMode> = {
        ask: "manual",
        auto: "acceptEdits",
        "full-access": "bypassPermissions",
      };
    const mode = modes[String(body.preset)];
    if (!mode) throw new AppError("invalid_request", "Invalid permission preset");
    await ui.setPermissions(mode, body.expectedVersion);
    return ui.permissionSettings();
  });
  app.put("/api/v1/settings/task-defaults", async (request) => {
    const body = record(request.body);
    const models = ["model", "titleModel", "classificationModel", "replyCheckModel"] as const;
    for (const key of models)
      if (body[key] && !ui.modelOptions().some((model) => model.id === body[key]))
        throw new AppError("invalid_request", "Unknown Claude model");
    if (
      body.openRouterEndpoint !== undefined &&
      body.openRouterEndpoint !== null &&
      !validOpenRouterSlug(body.openRouterEndpoint)
    )
      throw new AppError("invalid_request", "Invalid OpenRouter endpoint");
    await ui.store.update((data) => {
      const next = { ...data.taskDefaults };
      for (const key of [...models, "reasoningEffort", "openRouterEndpoint"] as const) {
        if (body[key] === undefined) continue;
        if (typeof body[key] === "string" && body[key]) next[key] = body[key];
        else delete next[key];
      }
      // Classification is on unless turned off, so only false is stored.
      if (body.classifyTasks === false) next.classifyTasks = false;
      else if (body.classifyTasks !== undefined) delete next.classifyTasks;
      data.taskDefaults = next;
    });
    ui.publish({ type: "taskDefaults.changed", taskDefaults: ui.store.data.taskDefaults });
    return ui.store.data.taskDefaults;
  });
  app.put("/api/v1/settings/ui-language", async (request) => {
    const body = record(request.body);
    if (body.language !== "ru" && body.language !== "en")
      throw new AppError("invalid_request", "Invalid language");
    await ui.store.update((data) => {
      data.uiLanguage = body.language as "ru" | "en";
    });
    ui.publish({ type: "uiLanguage.changed", language: ui.store.data.uiLanguage });
    return { language: ui.store.data.uiLanguage };
  });
  const directories = async (path = homedir()) => {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory())
      throw new AppError("invalid_request", "Path must be a directory");
    const entries = await readdir(canonical, { withFileTypes: true });
    return {
      rootPath: "/",
      path: canonical,
      parentPath: canonical === "/" ? null : dirname(canonical),
      directories: entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => ({ name: entry.name, path: join(canonical, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  };
  app.get("/api/v1/directories", async (request) => directories(query(request).path));
  app.post("/api/v1/directories", async (request) => {
    const body = record(request.body),
      name = string(body.name, "name", 200);
    if (
      name === "." ||
      name === ".." ||
      /[/\\]/.test(name) ||
      [...name].some((character) => character.charCodeAt(0) < 32)
    )
      throw new AppError("invalid_request", "Invalid directory name");
    const parent = await realpath(string(body.parentPath, "parentPath", 4096));
    await mkdir(join(parent, name));
    return directories(join(parent, name));
  });
  app.post("/api/v1/projects", async (request) =>
    ui.createProject(string(record(request.body).path, "path", 4096)),
  );
  app.post("/api/v1/projects/:id/move", async (request) => {
    const id = params(request).id,
      body = record(request.body);
    ui.project(id);
    await ui.store.update((data) => {
      const index = data.projects.findIndex((project) => project.id === id),
        target = Number.isInteger(body.targetIndex)
          ? Number(body.targetIndex)
          : index + (body.direction === "up" ? -1 : 1);
      const [project] = data.projects.splice(index, 1);
      data.projects.splice(Math.max(0, Math.min(target, data.projects.length)), 0, project!);
    });
    ui.publish({ type: "projects.reordered", projects: ui.store.data.projects });
    return ui.store.data.projects;
  });
  app.delete("/api/v1/projects/:id", async (request, reply) => {
    const id = params(request).id;
    ui.project(id);
    await ui.store.update((data) => {
      data.projects = data.projects.filter((project) => project.id !== id);
      delete data.projectDrafts[id];
      for (const thread of Object.values(data.threads))
        if (thread.projectId === id) thread.projectId = null;
    });
    ui.publish({ type: "project.removed", projectId: id });
    for (const threadId of ui.threadIds)
      ui.publish({ type: "thread.upserted", thread: ui.summary(threadId) });
    return reply.code(204).send();
  });
  app.post("/api/v1/projects/:id/threads", async (request) => {
    const body = record(request.body);
    const projectId = params(request).id;
    const creationId = string(body.clientCreationId, "clientCreationId", 100);
    const draft = body.draft as UpdateThreadDraftRequest | undefined;
    if (body.workerId === undefined) return ui.createThread(projectId, creationId, draft);
    const { threadId } = await kanban.startProjectWorker(
      body.workerId,
      ui.project(projectId).path,
      creationId,
      draft,
    );
    return { thread: ui.summary(threadId), draft: ui.thread(threadId).draft };
  });
  app.get("/api/v1/projects/:id/draft", async (request) => {
    ui.project(params(request).id);
    return ui.store.data.projectDrafts[params(request).id] ?? null;
  });
  app.put("/api/v1/projects/:id/draft", async (request) => {
    const id = params(request).id;
    ui.project(id);
    const body = record(request.body),
      value = record(body.value) as UpdateThreadDraftRequest,
      base = record(body.base) as UpdateThreadDraftRequest;
    validateDraft(value);
    validateDraft(base);
    if (value.files?.length) await ui.attachments.validate(id, value.files);
    const draft = await ui.store.update((data) => {
      const prior = data.projectDrafts[id];
      const expected = query(request).expectedUpdatedAt;
      if (expected !== undefined && Number(expected) !== prior?.updatedAt)
        throw new AppError("conflict", "Project draft changed", 409);
      data.projectDrafts[id] = {
        ...mergeProjectDraft(prior ?? emptyDraft(), base, value),
        goalMode: false,
        updatedAt: Math.max(Date.now(), (prior?.updatedAt ?? 0) + 1),
      };
      return data.projectDrafts[id]!;
    });
    ui.publish({ type: "projectDraft.changed", projectId: id, draft });
    return draft;
  });
  for (const namespace of ["projects", "threads", ...(ui.forksEnabled ? ["fork-operations"] : [])])
    app.post(
      `/api/v1/${namespace}/:id/attachments`,
      { bodyLimit: 100 * 1024 * 1024 },
      async (request) => {
        const id = params(request).id;
        if (namespace === "projects") ui.project(id);
        else if (namespace === "threads") ui.thread(id);
        const target = namespace === "fork-operations" ? forkTarget(ui.store.data, id).id : id;
        const q = query(request);
        return ui.attachments.save(
          target,
          string(q.name, "name", 1000),
          q.mediaType ?? "application/octet-stream",
          request.body as Readable,
          request.headers["content-length"] === undefined
            ? undefined
            : Number(request.headers["content-length"]),
        );
      },
    );
  app.delete("/api/v1/threads/:id/attachments/:attachmentId", async (request, reply) => {
    const p = params(request);
    ui.thread(p.id);
    const thread = ui.thread(p.id);
    if (thread.queue.some((message) => message.files?.some((file) => file.id === p.attachmentId)))
      throw new AppError("conflict", "Attachment is referenced by a queued message", 409);
    await ui.attachments.remove(p.id, p.attachmentId!);
    return reply.code(204).send();
  });
  app.get("/api/v1/threads/:id/reference", async (request): Promise<SessionReference> => {
    const thread = ui.thread(params(request).id);
    const descriptor = await ui.manager.descriptor(thread.id);
    const paths = await transcriptPaths(descriptor?.configDir ?? ui.manager.config.configDir);
    const path = paths.get(thread.id.toLowerCase());
    let historyPath: string | null = null;
    if (path) {
      try {
        historyPath = await realpath(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { threadId: thread.id, cwd: thread.cwd, historyPath };
  });
  app.get("/api/v1/threads/:id", async (request) => ui.detail(params(request).id));
  app.get("/api/v1/threads/:id/git-changes", async (request) =>
    readGitChanges(ui.thread(params(request).id).cwd),
  );
  app.post("/api/v1/threads/:id/refresh", async (request) => ({
    detail: await ui.refresh(params(request).id),
    snapshot: ui.snapshot(),
  }));
  app.get("/api/v1/threads/:id/history", async (request) => {
    ui.thread(params(request).id);
    return { turns: [], olderTurnsCursor: null };
  });
  app.get("/api/v1/threads/:id/turns/:turnId/items", async (request) => {
    const p = params(request),
      detail = await ui.detail(p.id);
    return {
      threadId: p.id,
      turnId: p.turnId,
      items: detail.turns.find((turn) => turn.id === p.turnId)?.items ?? [],
    };
  });
  app.put("/api/v1/threads/:id/draft", async (request) => {
    const q = query(request);
    const saved = await ui.setDraft(
      params(request).id,
      record(request.body) as UpdateThreadDraftRequest,
      q.expectedUpdatedAt,
    );
    return q.response === "meta" ? (saved ? { updatedAt: saved.updatedAt } : null) : saved;
  });
  app.patch("/api/v1/threads/:id", async (request) => {
    const id = params(request).id;
    ui.thread(id);
    const body = record(request.body);
    if (body.browserEnabled !== undefined) {
      if (typeof body.browserEnabled !== "boolean")
        throw new AppError("invalid_request", "browserEnabled must be boolean");
      if (!browser) throw new AppError("unavailable", "Browser extension is unavailable", 503);
      await browserOperation(() =>
        body.browserEnabled ? browser.enableThread(id) : browser.disableThread(id),
      );
    }
    await ui.store.update((data) => {
      const thread = data.threads[id]!;
      if (body.name !== undefined) {
        thread.title = string(body.name, "name", 200);
        thread.customTitle = true;
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean")
          throw new AppError("invalid_request", "Invalid pin value");
        thread.pinned = body.pinned;
      }
    });
    ui.publish({ type: "thread.upserted", thread: ui.summary(id) });
    return ui.summary(id);
  });
  app.delete("/api/v1/threads/:id/browser-binding", async (request, reply) => {
    if (!browser) throw new AppError("unavailable", "Browser extension is unavailable", 503);
    await browserOperation(() => browser.detachThread(params(request).id));
    return reply.code(204).send();
  });
  app.patch("/api/v1/threads/:id/settings", async (request) =>
    ui.settings(params(request).id, record(request.body) as Partial<SessionSettings>),
  );
  for (const action of ["archive", "unarchive"])
    app.post(`/api/v1/threads/:id/${action}`, async (request) =>
      ui.setArchived(params(request).id, action === "archive"),
    );
  for (const action of ["read", "viewed"])
    app.put(`/api/v1/threads/:id/${action}`, async (request, reply) => {
      const id = params(request).id;
      ui.thread(id);
      const observed = Number(record(request.body).observedUpdatedAt);
      const descendantIds = await ui.store.update((data) => {
        const thread = data.threads[id]!;
        const value = Math.min(Number.isFinite(observed) ? observed : 0, thread.updatedAt);
        if (action === "read") {
          thread.readAt = Math.max(thread.readAt, value);
          thread.viewedAt = Math.max(thread.viewedAt, value);
          if (!Number.isFinite(observed) || observed < thread.updatedAt) return [];
          const ids = collectFinishableDescendantThreadIds(
            id,
            ui.threadIds.map((threadId) => ui.summary(threadId)),
          );
          for (const descendantId of ids) {
            const descendant = data.threads[descendantId];
            if (!descendant) continue;
            descendant.readAt = Math.max(descendant.readAt, descendant.updatedAt);
            descendant.viewedAt = Math.max(descendant.viewedAt, descendant.updatedAt);
          }
          return ids;
        }
        thread.viewedAt = Math.max(thread.viewedAt, value);
        return [];
      });
      for (const descendantId of descendantIds) {
        ui.publish({ type: "thread.upserted", thread: ui.summary(descendantId) });
      }
      ui.publish({ type: "thread.upserted", thread: ui.summary(id) });
      return reply.code(204).send();
    });
  app.post("/api/v1/threads/:id/queue", async (request, reply) =>
    reply
      .code(202)
      .send(await ui.enqueue(params(request).id, record(request.body) as QueueMessageRequest)),
  );
  app.post("/api/v1/threads/:id/steer", async (request, reply) =>
    reply
      .code(202)
      .send(await ui.steer(params(request).id, record(request.body) as QueueMessageRequest)),
  );
  app.post("/api/v1/threads/:id/turns", async (request, reply) => {
    const message = await ui.steer(params(request).id, record(request.body) as QueueMessageRequest);
    return reply.code(202).send({
      turnId: message.id,
      deliveryReceipt: {
        version: 1,
        clientId: message.id,
        threadId: message.threadId,
        turnId: message.id,
      },
    });
  });
  app.patch("/api/v1/threads/:id/queue/:messageId", async (request) => {
    const p = params(request);
    return ui.updateQueued(p.id, p.messageId!, record(request.body) as UpdateQueuedMessageRequest);
  });
  app.delete("/api/v1/threads/:id/queue/:messageId", async (request, reply) => {
    const p = params(request);
    await ui.deleteQueued(p.id, p.messageId!);
    await kanban.cancelWorkerCompletionResult(p.id, p.messageId!);
    return reply.code(204).send();
  });
  app.post("/api/v1/threads/:id/queue/:messageId/send", async (request) => {
    const p = params(request);
    ui.thread(p.id);
    await ui.store.update((data) => {
      const queue = data.threads[p.id]!.queue,
        entry = queue.find((item) => item.id === p.messageId);
      if (!entry) throw new AppError("not_found", "Queued message not found", 404);
      if (entry.status === "dispatching")
        throw new AppError("conflict", "Message delivery is already in progress", 409);
      if (entry.deliveryError && !entry.deliveryError.retryable)
        throw new AppError("conflict", "Unknown delivery must be reconciled before resending", 409);
      delete entry.deliveryError;
      entry.status = "queued";
      entry.deliveryMode = "steer";
      queue.splice(queue.indexOf(entry), 1);
      queue.unshift(entry);
    });
    ui.publishQueue(p.id);
    ui.schedule(p.id);
    return { turnId: p.messageId };
  });
  app.post("/api/v1/threads/:id/plan/dismiss", async (request) =>
    ui.dismissPlan(params(request).id, string(record(request.body).turnId, "turnId", 300)),
  );
  app.post("/api/v1/threads/:id/compact", async (request, reply) => {
    const id = params(request).id;
    if (["running", "queued", "needsAttention"].includes(ui.summary(id).state))
      throw new AppError("conflict", "Context can be compacted when the session is idle", 409);
    const message = await ui.enqueue(id, { input: "/compact", deliveryMode: "queue" });
    return reply.code(202).send({ turnId: message.id });
  });
  app.post("/api/v1/threads/:id/interrupt", async (request) => {
    const id = params(request).id;
    ui.thread(id);
    await ui.interrupt(id);
    return { interrupted: true };
  });
  app.post("/api/v1/attention/:id/respond", async (request, reply) => {
    await ui.respond(params(request).id, record(request.body) as AttentionResponse);
    return reply.code(204).send();
  });
  app.put("/api/v1/attention/:id/draft", async (request) => {
    const key = params(request).id;
    await ui.questionDraft(key, record(request.body) as UpdateUserInputDraftRequest);
    return ui.store.data.questionDrafts[key];
  });
  app.get("/api/v1/transcriptions/config", async () => voice.configuration());
  app.put("/api/v1/settings/transcription", async (request) =>
    voice.updateConfiguration(record(request.body) as UpdateTranscriptionSettingsRequest),
  );
  app.post("/api/v1/settings/transcription/vocabulary", async (request) =>
    voice.mergeVocabulary(request.body as MergeTranscriptionVocabularyRequest),
  );
  const closeVoiceStreams = registerVoiceStreamRoute(app, {
    token: ui.manager.config.token,
    configuration: () => voice.configuration(),
  });
  app.post("/api/v1/transcriptions", { bodyLimit: 24 * 1024 * 1024 }, async (request, reply) => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort(new Error("Recording request disconnected"));
    const close = () => {
      if (!reply.raw.writableFinished) abort();
    };
    request.raw.once("aborted", abort);
    reply.raw.once("close", close);
    try {
      return {
        text: await voice.transcribe(
          request.body as Buffer,
          request.headers["content-type"] ?? "",
          AbortSignal.any([disconnected.signal, syncTranscriptions.signal]),
          {
            audioDurationMs: Number(request.headers["x-codexnest-audio-duration-ms"]) || undefined,
          },
        ),
        timingEstimate: voice.configuration().timingEstimate,
      };
    } finally {
      request.raw.off("aborted", abort);
      reply.raw.off("close", close);
    }
  });
  app.post(
    "/api/v1/threads/:id/voice-transcriptions",
    { bodyLimit: 24 * 1024 * 1024 },
    async (request, reply) => {
      const job = await jobs.create(
        params(request).id,
        request.body as Buffer,
        request.headers["content-type"] ?? "",
        query(request),
        Number(request.headers["x-codexnest-audio-duration-ms"]),
      );
      return job ? reply.code(202).send(job) : reply.code(204).send();
    },
  );
  app.delete("/api/v1/threads/:id/voice-transcriptions", async (request, reply) => {
    await jobs.cancel(params(request).id);
    return reply.code(204).send();
  });
  app.post("/api/v1/threads/:id/voice-transcriptions/:jobId/retry", async (request, reply) => {
    await jobs.retry(params(request).id, params(request).jobId!);
    return reply.code(204).send();
  });
  const tickets = new Map<
    string,
    { root: string; path: string; fileName: string; expiresAt: number }
  >();
  app.post("/api/v1/threads/:id/downloads", async (request) => {
    const id = params(request).id,
      thread = ui.thread(id),
      path = string(record(request.body).path, "path", 4096);
    const download =
      (await ui.attachments.resolveDownload(id, path)) ??
      (await resolveDownloadFile(path, thread.cwd, ui.attachments.root, () =>
        ui.hasToolImagePath(id, path),
      ));
    const now = Date.now();
    for (const [key, value] of tickets) if (value.expiresAt <= now) tickets.delete(key);
    while (tickets.size >= 128) tickets.delete(tickets.keys().next().value!);
    const ticket = randomUUID(),
      expiresAt = now + 60_000;
    tickets.set(ticket, { ...download, expiresAt });
    return {
      downloadUrl: `/downloads/${ticket}`,
      expiresAt,
      fileName: download.fileName,
      size: download.size,
    };
  });
  app.get("/downloads/:id", async (request, reply) => {
    const ticket = tickets.get(params(request).id);
    if (ticket) tickets.delete(params(request).id);
    if (!ticket || ticket.expiresAt <= Date.now())
      throw new AppError("not_found", "Download link expired", 404);
    const path = await realpath(ticket.path).catch(() => null);
    if (!path || path !== ticket.path || !pathContains(ticket.root, path))
      throw new AppError("not_found", "Download not found", 404);
    const info = await Promise.all([stat(path), access(path, constants.R_OK)])
      .then(([value]) => value)
      .catch(() => null);
    if (!info?.isFile()) throw new AppError("not_found", "Download not found", 404);
    reply.header("Cache-Control", "private, no-store");
    reply.header(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(ticket.fileName)}`,
    );
    reply.header("Content-Length", info.size);
    return reply.type("application/octet-stream").send(createReadStream(path));
  });
  return async () => {
    closeVoiceStreams();
    syncTranscriptions.abort(new Error("ClaudeNest is restarting"));
    await jobs.close();
  };
}
