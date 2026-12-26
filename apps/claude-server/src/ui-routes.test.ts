import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type {
  Project,
  QueuedMessage,
  ServerFrame,
  SkillsCatalogResponse,
  ThreadArtifactsResponse,
  ThreadDetail,
  ThreadDraft,
  ThreadFileAttachment,
} from "@codexnest/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { buildApp } from "./app";
import { registerClaudeKanban } from "./kanban";
import { artifactSessionKey, grantArtifactCall } from "./artifact-tool";
import type { Config } from "./config";
import type { SessionManager } from "./manager";
import type { ClaudeAccounts } from "./accounts";
import type { RunnerConnection } from "./rpc";
import { AppError, type CommandReceipt, type RunnerDescriptor, type RunnerSnapshot } from "./types";
import { UiService } from "./ui-service";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});
async function fixture(configure?: (manager: SessionManager, ui: UiService) => Promise<void>) {
  const directory = await mkdtemp("/tmp/claude-ui-http-");
  const clientDist = join(directory, "client");
  await mkdir(clientDist);
  await Promise.all([
    writeFile(
      join(clientDist, "index.html"),
      "<!doctype html><html><body>ClaudeNest test shell</body></html>",
    ),
    writeFile(join(clientDist, "sw.js"), "self.testOnly = true;"),
    writeFile(join(clientDist, "asset.js"), "window.testOnly = true;"),
  ]);
  const config: Config = {
    host: "127.0.0.1",
    port: 1,
    stateDir: join(directory, "state"),
    runtimeDir: join(directory, "runtime"),
    configDir: join(directory, "native"),
    claudeBin: "/fake/never-executed-claude",
    nodeBin: process.execPath,
    releasePath: "/test/release",
    runnerPath: "/test/release/runner.js",
    serverEnvFile: join(directory, "server.env"),
    token: "private-test-token-with-at-least-32-characters",
    allowedOrigins: new Set(["http://localhost", "http://claude.home.arpa"]),
    clientDist,
  };
  const operations: string[] = [];
  const unexpected = (name: string) => {
    operations.push(name);
    throw new Error(`Unexpected native operation: ${name}`);
  };
  let mcp: Parameters<SessionManager["setSessionMessagingMcp"]>[0];
  const manager = {
    config,
    accepting: false,
    list: async () => [],
    descriptor: async () => undefined,
    create: async () => unexpected("create"),
    send: async () => unexpected("send"),
    subscribe: async () => unexpected("subscribe"),
    snapshot: async () => unexpected("snapshot"),
    command: async () => unexpected("command"),
    close: async () => {},
    setSessionMessagingMcp: (provider: typeof mcp) => {
      mcp = provider;
    },
    setWorkerMemorySessions: () => {},
    get artifactsEnabled() {
      return Boolean(config.openRouter && mcp);
    },
    setBrowserLaunch: () => {},
  } as unknown as SessionManager;
  const ui = new UiService(manager);
  await ui.initialize({ probeModels: false });
  await configure?.(manager, ui);
  const app = await buildApp(manager, ui);
  await app.ready();
  cleanup.push(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const headers = { authorization: `Bearer ${config.token}`, origin: "http://claude.home.arpa" };
  const reserve = async () => {
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: directory },
    });
    expect(projectResponse.statusCode).toBe(200);
    const project = projectResponse.json<Project>();
    const threadResponse = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/threads`,
      headers,
      payload: { clientCreationId: randomUUID() },
    });
    expect(threadResponse.statusCode).toBe(200);
    return { project, id: threadResponse.json<{ thread: { id: string } }>().thread.id };
  };
  return {
    app,
    ui,
    manager,
    config,
    directory,
    headers,
    reserve,
    operations,
    mcp: (id: string) => mcp(id),
  };
}

describe("OpenNest session artifacts", () => {
  it("publishes only in the authenticated main session and uses workspace download tickets", async () => {
    const { app, ui, directory, headers, config, reserve, mcp } = await fixture(async (manager) => {
      manager.config.openRouter = {
        keyFile: join(manager.config.configDir, "fixture-key.json"),
        models: [],
        endpoints: async () => [],
        runtimeVersion: "2.1.289",
      };
      (manager as { accepting: boolean }).accepting = true;
    });
    const { id } = await reserve(),
      { id: second } = await reserve();
    const child = randomUUID();
    const turnId = randomUUID();
    const oldThread = ui.thread(id);
    await ui.store.update((data) => {
      data.threads[child] = {
        ...oldThread,
        id: child,
        subagent: {
          parentId: id,
          toolUseId: "toolu_child",
          agentType: "general-purpose",
          status: "completed",
        },
      };
    });
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    await ui.store.update((data) => {
      data.threads[id]!.cwd = workspace;
    });
    const filePath = join(workspace, "report.txt");
    const outside = join(directory, "outside.txt");
    await writeFile(filePath, "final deliverable\n");
    await writeFile(outside, "outside\n");
    await symlink(outside, join(workspace, "escape.txt"));

    const list = async (threadId: string) => {
      const response = await app.inject({ url: `/api/v1/threads/${threadId}/artifacts`, headers });
      expect(response.statusCode).toBe(200);
      return response.json<ThreadArtifactsResponse>();
    };
    expect(ui.snapshot().capabilities.artifacts).toBe(true);
    expect(await list(id)).toEqual({ capability: "explicit", artifacts: [] });
    expect(await list(child)).toEqual({ capability: "unavailable", artifacts: [] });
    const call = (
      threadId: string,
      args: unknown,
      authorization = mcp(threadId).headers.Authorization,
    ) =>
      app.inject({
        method: "POST",
        url: new URL(mcp(threadId).url).pathname,
        headers: { authorization },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: args,
            _meta: { "claudecode/toolUseId": "toolu_publish" },
          },
        },
      });
    const grant = (path: string) =>
      grantArtifactCall(artifactSessionKey(config.token, id), "toolu_publish", turnId, { path });
    const authorized = grant(filePath);
    expect((await call(second, authorized, mcp(id).headers.Authorization)).statusCode).toBe(403);
    for (const [thread, args] of [
      [id, { path: "report.txt" }],
      [second, authorized],
      [child, authorized],
      [id, grant("escape.txt")],
      [id, grant("../outside.txt")],
    ] as const) {
      expect((await call(thread, args)).json().result.isError).toBe(true);
    }
    const replies = await Promise.all([call(id, authorized), call(id, authorized)]);
    expect(replies[0]!.json().result).toEqual(replies[1]!.json().result);
    const {
      artifacts: [artifact],
    } = await list(id);
    expect(artifact).toMatchObject({
      path: filePath,
      relativePath: "report.txt",
      label: "report.txt",
      turnId,
    });
    expect(ui.thread(id).sessionArtifacts).toEqual([
      {
        id: artifact!.id,
        path: "report.txt",
        label: "report.txt",
        turnId,
        createdAt: artifact!.createdAt,
      },
    ]);
    expect(await list(second)).toEqual({ capability: "explicit", artifacts: [] });

    const ticket = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/downloads`,
      headers,
      payload: { path: artifact!.path },
    });
    expect(ticket.statusCode).toBe(200);
    const { downloadUrl } = ticket.json();
    expect((await app.inject(downloadUrl)).body).toBe("final deliverable\n");
    expect((await app.inject(downloadUrl)).statusCode).toBe(404);
    await rm(filePath);
    expect((await list(id)).artifacts).toEqual([]);
    await symlink(outside, filePath);
    expect((await list(id)).artifacts).toEqual([]);
  });
});

describe("project boards", () => {
  it("uses the same project board routes without starting a native session for reads", async () => {
    const state = await fixture();
    const { project } = await state.reserve();
    const response = await state.app.inject({
      url: `/api/v1/projects/${project.id}/kanban`,
      headers: state.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().projectPath).toBe(state.directory);
    expect(response.json().stages).toHaveLength(5);
    const custom = await state.app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/stages`,
      headers: state.headers,
      payload: { name: "Waiting for operator" },
    });
    expect(custom.statusCode).toBe(200);
    expect(custom.json().stages.at(-1)).toMatchObject({ name: "Waiting for operator", role: null });
    expect(state.operations).toEqual([]);
    expect((await state.app.inject(`/api/v1/projects/${project.id}/kanban`)).statusCode).toBe(401);
    expect(
      (await state.app.inject(`/api/v1/projects/${project.id}/kanban/cards/card/image`)).statusCode,
    ).toBe(401);
  });

  it("retains normal new-session defaults and project membership in a worktree", async () => {
    const state = await fixture();
    const { project } = await state.reserve();
    await state.ui.store.update((data) => {
      data.taskDefaults = { model: "test-model" };
    });
    const id = randomUUID();
    const result = await state.ui.createThread(project.id, id, undefined, {
      cwd: "/isolated/task/workspace",
      title: "Board task",
    });
    expect(result.thread).toMatchObject({
      projectId: project.id,
      cwd: "/isolated/task/workspace",
      title: "Board task",
      settings: { collaborationMode: "default", model: "test-model" },
    });
    const replay = await state.ui.createThread(project.id, id, undefined, {
      cwd: "/isolated/task/workspace",
      title: "Board task",
    });
    expect(replay.thread.id).toBe(result.thread.id);
    expect(state.operations).toEqual([]);
  });

  it("classifies board tasks on Haiku instead of the new-session model", async () => {
    const state = await fixture(async (manager) => {
      (manager as { accepting: boolean }).accepting = true;
    });
    const { project } = await state.reserve();
    await state.ui.store.update((data) => {
      data.taskDefaults = { model: "opus", reasoningEffort: "xhigh" };
      data.models = [
        { value: "opus", displayName: "Opus", description: "", supportedEffortLevels: ["xhigh"] },
        { value: "haiku", displayName: "Haiku", description: "" },
      ];
    });
    const created = await state.app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/cards`,
      headers: state.headers,
      payload: { clientCreationId: randomUUID(), description: "Classify this task" },
    });
    expect(created.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(
        Object.values(state.ui.store.data.threads).find((thread) =>
          thread.title?.startsWith("classify:"),
        )?.settings,
      ).toEqual({ collaborationMode: "default", model: "haiku" }),
    );
  });

  it("classifies board tasks on the model chosen in settings", async () => {
    const state = await fixture(async (manager) => {
      (manager as { accepting: boolean }).accepting = true;
    });
    const { project } = await state.reserve();
    await state.ui.store.update((data) => {
      data.taskDefaults = { classificationModel: "sonnet" };
      data.models = [
        { value: "sonnet", displayName: "Sonnet", description: "" },
        { value: "haiku", displayName: "Haiku", description: "" },
      ];
    });
    const created = await state.app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/cards`,
      headers: state.headers,
      payload: { clientCreationId: randomUUID(), description: "Classify this task" },
    });
    expect(created.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(
        Object.values(state.ui.store.data.threads).find((thread) =>
          thread.title?.startsWith("classify:"),
        )?.settings,
      ).toEqual({ collaborationMode: "default", model: "sonnet" }),
    );
  });

  it("shares the Kanban board in OpenNest mode, migrates private OpenNest boards idempotently, and classifies with its OpenRouter model", async () => {
    const shared = await mkdtemp("/tmp/shared-kanban-");
    cleanup.push(() => rm(shared, { recursive: true, force: true }));
    vi.stubEnv("KANBAN_DATA_DIR", shared);
    const claude = await fixture();
    const { project, id: claudeThread } = await claude.reserve();
    const sharedUrl = `/api/v1/projects/${project.id}/kanban`;
    const newCard = (state: Awaited<ReturnType<typeof fixture>>, url: string, payload: object) =>
      state.app.inject({
        method: "POST",
        url: `${url}/cards`,
        headers: state.headers,
        payload: { clientCreationId: randomUUID(), ...payload },
      });
    expect(
      (await newCard(claude, sharedUrl, { description: "ClaudeNest task", threadId: claudeThread }))
        .statusCode,
    ).toBe(200);
    const model = "deepseek/flash";
    let openProject!: Project;
    let openStateDir = "";
    const open = await fixture(async (manager, ui) => {
      openStateDir = manager.config.stateDir;
      manager.config.openRouter = {
        keyFile: join(manager.config.stateDir, "openrouter-key.json"),
        runtimeVersion: "2.1.289",
        endpoints: async () => [],
        models: [
          {
            id: model,
            displayName: "Flash",
            description: "",
            isDefault: true,
            reasoningEfforts: [],
            serviceTiers: [],
            supportsPersonality: false,
          },
        ],
      };
      openProject = await ui.createProject(project.path);
      const { thread } = await ui.createThread(openProject.id, randomUUID());
      // Seed a legacy private OpenNest board in join(stateDir, "kanban") before OpenNest starts.
      const { KanbanService } = await import("@nest-apps/kanban");
      const legacy = new KanbanService({
        provider: "open",
        dataDir: join(manager.config.stateDir, "kanban"),
        classifies: () => false,
        adapter: {
          launch: async () => ({ threadId: thread.id }),
          resume: async () => undefined,
        },
      });
      await legacy.store.initialize();
      await legacy.createStage(project.path, { name: "Open Stage", description: "From private" });
      await legacy.createCard(project.path, {
        description: "Migrated OpenNest task",
        threadId: thread.id,
        clientCreationId: randomUUID(),
      });
      await ui.store.update((data) => {
        data.taskDefaults.classificationModel = "haiku";
      });
      (manager as { accepting: boolean }).accepting = true;
    });

    const openUrl = `/api/v1/projects/${openProject.id}/kanban`;
    const boardFromOpen = await open.app.inject({ url: openUrl, headers: open.headers });
    expect(boardFromOpen.statusCode).toBe(200);
    expect(
      boardFromOpen
        .json()
        .cards.map((card: { title: string }) => card.title)
        .sort(),
    ).toEqual(["ClaudeNest task", "Migrated OpenNest task"]);
    expect(
      boardFromOpen.json().stages.some((stage: { name: string }) => stage.name === "Open Stage"),
    ).toBe(true);
    expect(boardFromOpen.json().runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "claude", threadId: claudeThread }),
        expect.objectContaining({ provider: "open", kind: "execute" }),
      ]),
    );

    const added = await newCard(open, openUrl, { description: "Classify in OpenNest" });
    expect(added.statusCode).toBe(200);
    expect(added.json().runs).toContainEqual(
      expect.objectContaining({ provider: "open", kind: "classify" }),
    );
    await vi.waitFor(() =>
      expect(
        Object.values(open.ui.store.data.threads).find((thread) =>
          thread.title?.startsWith("classify:"),
        )?.settings.model,
      ).toBe(model),
    );
    // ClaudeNest sees the shared board including OpenNest's cards and never launches OpenNest runs.
    const boardFromClaude = (
      await claude.app.inject({ url: sharedUrl, headers: claude.headers })
    ).json();
    expect(boardFromClaude.cards.map((card: { title: string }) => card.title)).toEqual(
      expect.arrayContaining(["ClaudeNest task", "Migrated OpenNest task", "Classify in OpenNest"]),
    );
    expect(claude.operations).toEqual([]);
    // Migration wrote its one-time marker inside the legacy private directory.
    const marker = JSON.parse(
      await readFile(join(openStateDir, "kanban", "migrated-to-shared.json"), "utf8"),
    ) as { targets: string[] };
    expect(marker.targets).toHaveLength(1);
  });

  it("leaves a new board task ready, without a classifier, when classification is off", async () => {
    const state = await fixture(async (manager) => {
      (manager as { accepting: boolean }).accepting = true;
    });
    const { project } = await state.reserve();
    await state.ui.store.update((data) => {
      data.taskDefaults = { classifyTasks: false };
    });
    const created = await state.app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/cards`,
      headers: state.headers,
      payload: { clientCreationId: randomUUID(), description: "Keep this as the title" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().cards[0]).toMatchObject({
      title: "Keep this as the title",
      classification: "ready",
    });
    expect(created.json().runs).toEqual([]);
  });
});

async function attachActive(state: Awaited<ReturnType<typeof fixture>>, id: string) {
  const owner: RunnerSnapshot = {
    sessionId: id,
    runnerInstanceId: randomUUID(),
    protocolVersion: 1,
    releasePath: state.config.releasePath,
    claudeVersion: "test",
    runnerPid: 999999,
    cwd: state.directory,
    state: "running",
    sequence: 0,
    pendingRequests: [],
    currentEvents: [],
    commands: [],
    permissionMode: "bypassPermissions",
    capabilities: {
      contentBlocks: true,
      uploadedImages: true,
      setModel: true,
      setPermissionMode: true,
      steer: true,
      livePermissionMode: true,
    },
  };
  const descriptor: RunnerDescriptor = {
    sessionId: id,
    cwd: owner.cwd,
    claudeBin: state.config.claudeBin,
    nodeBin: state.config.nodeBin,
    configDir: state.config.configDir,
    runnerPath: state.config.runnerPath,
    releasePath: state.config.releasePath,
    stateDirectory: join(state.config.stateDir, id),
    socketPath: join(state.config.runtimeDir, `${id}.sock`),
    resume: true,
    protocolVersion: 1,
  };
  class Connection extends EventEmitter {
    async request() {
      this.emit("message", { type: "snapshot", snapshot: structuredClone(owner) });
      return { sequence: owner.sequence };
    }
    close() {
      this.emit("close");
    }
  }
  state.manager.descriptor = async () => descriptor;
  state.manager.snapshot = async () => structuredClone(owner);
  state.manager.subscribe = async () => new Connection() as unknown as RunnerConnection;
  const steer = vi.fn(async (_id: string, requestId: string, prompt: string) => {
    const receipt: CommandReceipt = {
      requestId,
      kind: "steer",
      fingerprint: prompt,
      status: "completed",
    };
    owner.commands.push(receipt);
    return receipt;
  });
  state.manager.steer = steer;
  const command = vi.fn(async (_id: string, method: string, params: Record<string, unknown>) => {
    if (method === "setPermissionMode")
      owner.permissionMode = params.permissionMode as RunnerSnapshot["permissionMode"];
    return {
      requestId: String(params.requestId),
      kind: method,
      fingerprint: "control",
      status: "completed",
    };
  });
  state.manager.command = command;
  await state.ui.attach(id);
  state.manager.accepting = true;
  return { owner, steer, command };
}

describe("local session references", () => {
  it.each([false, true])(
    "returns native history without starting an owner, archived=%s",
    async (archived) => {
      const state = await fixture();
      const { id } = await state.reserve();
      const directory = join(state.config.configDir, "projects", "project-with-spaces");
      await mkdir(directory, { recursive: true });
      const path = join(directory, `${id}.jsonl`);
      await writeFile(path, "native content, deliberately not parsed");
      await state.ui.store.update((data) => {
        data.threads[id]!.archived = archived;
      });
      const response = await state.app.inject({
        url: `/api/v1/threads/${id}/reference`,
        headers: state.headers,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ threadId: id, cwd: state.directory, historyPath: path });
      expect(await readFile(response.json().historyPath, "utf8")).toBe(
        "native content, deliberately not parsed",
      );
      expect(state.operations).toEqual([]);
    },
  );

  it("uses the owner's actual config directory and resolves project symlinks", async () => {
    const state = await fixture();
    const { id } = await state.reserve();
    const native = join(state.directory, "custom native history");
    const account = join(state.directory, "account");
    await mkdir(join(native, "projects", "project"), { recursive: true });
    await mkdir(account);
    await symlink(join(native, "projects"), join(account, "projects"));
    const path = join(native, "projects", "project", `${id}.jsonl`);
    await writeFile(path, "native history");
    state.manager.descriptor = async () => ({ configDir: account }) as RunnerDescriptor;
    const response = await state.app.inject({
      url: `/api/v1/threads/${id}/reference`,
      headers: state.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().historyPath).toBe(path);
    expect(state.operations).toEqual([]);
  });

  it("supports imported sessions and reports missing history without guessing a path", async () => {
    const state = await fixture();
    const { id } = await state.reserve();
    await state.ui.store.update((data) => {
      data.threads[id]!.nativeHistory = true;
    });
    const response = await state.app.inject({
      url: `/api/v1/threads/${id}/reference`,
      headers: state.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ threadId: id, cwd: state.directory, historyPath: null });
    expect(state.operations).toEqual([]);
  });

  it("requires authentication and rejects unknown sessions", async () => {
    const state = await fixture();
    const url = `/api/v1/threads/${randomUUID()}/reference`;
    expect((await state.app.inject({ url })).statusCode).toBe(401);
    expect((await state.app.inject({ url, headers: state.headers })).statusCode).toBe(404);
  });
});

describe("Claude browser UI HTTP and global stream", () => {
  it("refines uploaded voice with the selected account instead of the API's default profile", async () => {
    const launchAccount = vi.fn();
    const state = await fixture(async (manager) => {
      const selectedConfig = join(dirname(manager.config.stateDir), "selected-account");
      launchAccount.mockResolvedValue({
        accountId: "selected",
        configDir: selectedConfig,
        proxy: {
          protocol: "http",
          url: "http://selected-proxy.invalid:8080",
        },
      });
      Object.assign(manager, {
        accounts: {
          launchAccount,
          off: vi.fn(),
          close: async () => {},
        } as unknown as ClaudeAccounts,
      });
      manager.config.claudeBin = join(dirname(manager.config.stateDir), "refiner");
      await writeFile(
        manager.config.claudeBin,
        `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  const selected = process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(selectedConfig)} &&
    process.env.HTTPS_PROXY === "http://selected-proxy.invalid:8080";
  process.stdout.write(JSON.stringify({ is_error: !selected, structured_output: { text: "Текст." } }));
});
`,
        { mode: 0o700 },
      );
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ text: "текст" }));
    cleanup.push(async () => fetch.mockRestore());
    const response = await state.app.inject({
      method: "POST",
      url: "/api/v1/transcriptions",
      headers: { ...state.headers, "content-type": "audio/webm" },
      payload: Buffer.from("recording"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().text).toBe("Текст.");
    expect(launchAccount).toHaveBeenCalledOnce();
  });

  it("returns 202 with VoiceTranscriptionJob directly and 204 on idempotent retries across context changes and legacy records", async () => {
    const state = await fixture();
    const { id } = await state.reserve();
    const enqueueSpy = vi.spyOn(state.ui, "enqueue").mockResolvedValue({
      id: randomUUID(),
      threadId: id,
      text: "voice text",
      status: "queued",
      createdAt: Date.now(),
      deliveryMode: "steer",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ text: "voice text" }));
    cleanup.push(async () => fetchSpy.mockRestore());

    await state.ui.store.update((data) => {
      data.voiceSettings = {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        language: "ru",
        refineLocal: false,
      };
      data.threads[id]!.draft = {
        input: "hello world",
        images: [],
        annotations: [],
        goalMode: false,
        updatedAt: 10,
      };
    });

    const uploadId = `claude-voice-${randomUUID()}`;
    const audio = Buffer.from("claude-recorded-audio");
    const created = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/voice-transcriptions?mode=steer&selectionStart=0&selectionEnd=5&draftUpdatedAt=10&clientUploadId=${uploadId}`,
      headers: {
        ...state.headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: audio,
    });
    expect(created.statusCode).toBe(202);
    const createdBody = created.json();
    expect(createdBody).toMatchObject({
      id: expect.any(String),
      threadId: id,
      status: expect.stringMatching(/^(queued|transcribing)$/),
      mode: "steer",
    });
    expect(createdBody).not.toHaveProperty("job");

    await vi.waitFor(() => expect(state.ui.store.data.voice[createdBody.id]!.applied).toBe(true));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);

    const retryUrl = `/api/v1/threads/${id}/voice-transcriptions?mode=send&selectionStart=2&selectionEnd=4&draftUpdatedAt=999&clientUploadId=${uploadId}`;
    const repeated = await state.app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...state.headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: audio,
    });
    expect(repeated.statusCode).toBe(204);
    expect(repeated.body).toBe("");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await state.ui.store.update((data) => {
      delete data.voice[createdBody.id]!.audioFingerprint;
    });
    const legacyRepeated = await state.app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...state.headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: audio,
    });
    expect(legacyRepeated.statusCode).toBe(204);
    expect(legacyRepeated.body).toBe("");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const differentAudio = await state.app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...state.headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: Buffer.from("different-claude-audio"),
    });
    expect(differentAudio.statusCode).toBe(409);
    expect(differentAudio.body).toContain("Voice upload ID was reused for a different recording");
  });

  it("sends turns and explicit steering straight to a busy owner while explicit FIFO waits", async () => {
    const state = await fixture(),
      { id } = await state.reserve();
    const { steer, command } = await attachActive(state, id);
    const queued = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue`,
      headers: state.headers,
      payload: { input: "FIFO later", clientMessageId: randomUUID() },
    });
    expect(queued.statusCode).toBe(202);
    const firstId = randomUUID(),
      secondId = randomUUID();
    const turn = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/turns`,
      headers: state.headers,
      payload: { input: "Active adjustment", clientMessageId: firstId },
    });
    expect(turn.statusCode).toBe(202);
    expect(turn.json()).toMatchObject({ turnId: firstId, deliveryReceipt: { clientId: firstId } });
    const explicit = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/steer`,
      headers: state.headers,
      payload: { input: "Another adjustment", clientMessageId: secondId },
    });
    expect(explicit.statusCode).toBe(202);
    await expect.poll(() => steer.mock.calls.length).toBe(2);
    await expect.poll(() => state.ui.thread(id).queue.length).toBe(1);
    expect(steer.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      [id, firstId, "Active adjustment"],
      [id, secondId, "Another adjustment"],
    ]);
    expect(state.ui.thread(id).queue[0]?.text).toBe("FIFO later");
    expect(command).not.toHaveBeenCalled();
    expect(state.operations).toEqual([]);
  });

  it("compacts an idle session with the CLI's own command and refuses while a task runs", async () => {
    const state = await fixture(),
      { id } = await state.reserve();
    const idle = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/compact`,
      headers: state.headers,
    });
    expect(idle.statusCode).toBe(202);
    await expect
      .poll(() => state.operations.length + state.ui.thread(id).queue.length)
      .toBeGreaterThan(0);
    const { steer, command } = await attachActive(state, id);
    const busy = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/compact`,
      headers: state.headers,
    });
    expect(busy.statusCode).toBe(409);
    expect(steer).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    const missing = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${randomUUID()}/compact`,
      headers: state.headers,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("promotes a selected queued message to steering and preserves its original retry identity", async () => {
    const state = await fixture(),
      { id } = await state.reserve();
    const { steer, command } = await attachActive(state, id);
    const first = { input: "Leave first in FIFO", clientMessageId: randomUUID() },
      selected = {
        input: "Send selected now",
        clientMessageId: randomUUID(),
        pasteBlocks: [{ id: "paste", text: "Selected context" }],
      };
    for (const payload of [first, selected])
      expect(
        (
          await state.app.inject({
            method: "POST",
            url: `/api/v1/threads/${id}/queue`,
            headers: state.headers,
            payload,
          })
        ).statusCode,
      ).toBe(202);
    const response = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue/${selected.clientMessageId}/send`,
      headers: state.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ turnId: selected.clientMessageId });
    await expect.poll(() => steer.mock.calls.length).toBe(1);
    await expect.poll(() => state.ui.thread(id).queue.length).toBe(1);
    expect(steer.mock.calls[0]?.[1]).toBe(selected.clientMessageId);
    expect(steer.mock.calls[0]?.[2]).toContain("Selected context");
    expect(state.ui.thread(id).queue[0]?.id).toBe(first.clientMessageId);
    const retry = await state.app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue`,
      headers: state.headers,
      payload: selected,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json<QueuedMessage>().id).toBe(selected.clientMessageId);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(command).not.toHaveBeenCalled();
    expect(state.operations).toEqual([]);
  });

  it("stores the title model next to the default model and clears it with null", async () => {
    const state = await fixture();
    await state.ui.store.update((data) => {
      data.models = [
        { value: "haiku", displayName: "Haiku", description: "" },
        { value: "sonnet", displayName: "Sonnet", description: "" },
      ] as typeof data.models;
    });
    const put = (payload: object) =>
      state.app.inject({
        method: "PUT",
        url: "/api/v1/settings/task-defaults",
        headers: state.headers,
        payload,
      });
    expect((await put({ model: "sonnet" })).json()).toEqual({ model: "sonnet" });
    expect((await put({ titleModel: "haiku" })).json()).toEqual({
      model: "sonnet",
      titleModel: "haiku",
    });
    expect((await put({ titleModel: "missing" })).statusCode).toBe(400);
    expect((await put({ titleModel: null })).json()).toEqual({ model: "sonnet" });
  });

  it("stores the board's classification switch and models", async () => {
    const state = await fixture();
    await state.ui.store.update((data) => {
      data.models = [
        { value: "haiku", displayName: "Haiku", description: "" },
        { value: "sonnet", displayName: "Sonnet", description: "" },
      ] as typeof data.models;
    });
    const put = (payload: object) =>
      state.app.inject({
        method: "PUT",
        url: "/api/v1/settings/task-defaults",
        headers: state.headers,
        payload,
      });
    expect(
      (
        await put({ classifyTasks: false, classificationModel: "sonnet", replyCheckModel: "haiku" })
      ).json(),
    ).toEqual({ classifyTasks: false, classificationModel: "sonnet", replyCheckModel: "haiku" });
    expect((await put({ replyCheckModel: "missing" })).statusCode).toBe(400);
    expect((await put({ classifyTasks: true, classificationModel: null })).json()).toEqual({
      replyCheckModel: "haiku",
    });
  });

  it("stores a default OpenRouter provider until it is cleared", async () => {
    const state = await fixture();
    await state.ui.store.update((data) => {
      data.models = [
        { value: "haiku", displayName: "Haiku", description: "" },
        { value: "sonnet", displayName: "Sonnet", description: "" },
      ] as typeof data.models;
    });
    const put = (payload: object) =>
      state.app.inject({
        method: "PUT",
        url: "/api/v1/settings/task-defaults",
        headers: state.headers,
        payload,
      });
    expect((await put({ openRouterEndpoint: "deepseek" })).json()).toEqual({
      openRouterEndpoint: "deepseek",
    });
    // The provider is model-independent: changing the model keeps it.
    expect((await put({ model: "sonnet" })).json()).toEqual({
      model: "sonnet",
      openRouterEndpoint: "deepseek",
    });
    expect((await put({ model: "haiku" })).json()).toEqual({
      model: "haiku",
      openRouterEndpoint: "deepseek",
    });
    expect((await put({ openRouterEndpoint: null })).json()).toEqual({ model: "haiku" });
    expect((await put({ openRouterEndpoint: "bad slug" })).statusCode).toBe(400);
  });

  it("defaults to full access and applies permission settings live with optimistic version checks", async () => {
    const state = await fixture(),
      { id } = await state.reserve();
    const { command, owner } = await attachActive(state, id);
    const original = await state.app.inject({
      url: "/api/v1/settings/permissions",
      headers: state.headers,
    });
    expect(original.statusCode).toBe(200);
    expect(original.json()).toMatchObject({ preset: "full-access", version: "1" });
    const changed = await state.app.inject({
      method: "PUT",
      url: "/api/v1/settings/permissions",
      headers: state.headers,
      payload: { preset: "ask", expectedVersion: "1" },
    });
    expect(changed.statusCode).toBe(200);
    expect(owner.state).toBe("running");
    expect(owner.permissionMode).toBe("manual");
    expect(command.mock.calls.map((call) => [call[1], call[2].permissionMode])).toEqual([
      ["setPermissionMode", "manual"],
    ]);
    const stale = await state.app.inject({
      method: "PUT",
      url: "/api/v1/settings/permissions",
      headers: state.headers,
      payload: { preset: "full-access", expectedVersion: "1" },
    });
    expect(stale.statusCode).toBe(409);
    expect(command).toHaveBeenCalledTimes(1);
    expect(state.ui.snapshot().permissionSettings).toMatchObject({ preset: "ask", version: "2" });
  });
  it("summarizes uncommitted git changes in the session directory", async () => {
    const state = await fixture();
    const { id } = await state.reserve();
    const clean = await state.app.inject({
      method: "GET",
      url: `/api/v1/threads/${id}/git-changes`,
      headers: state.headers,
    });
    expect(clean.json()).toMatchObject({ state: "notRepository" });
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd: state.directory });
    await writeFile(join(state.directory, "notes.txt"), "one\ntwo\n");
    const dirty = await state.app.inject({
      method: "GET",
      url: `/api/v1/threads/${id}/git-changes`,
      headers: state.headers,
    });
    expect(dirty.json()).toMatchObject({ state: "dirty", deletions: 0 });
  });

  it("lists the skills of a known project and switches one off through Claude's own setting", async () => {
    const state = await fixture();
    const { project, id } = await state.reserve();
    const folder = join(state.config.configDir, "skills", "grilling");
    const path = join(folder, "SKILL.md");
    await mkdir(folder, { recursive: true });
    await writeFile(path, "---\nname: grilling\ndescription: Grill the user\n---\nBody\n");
    const settings = join(state.config.configDir, "settings.json");
    await writeFile(settings, JSON.stringify({ env: { KEEP: "me" } }, null, 2) + "\n");
    const frames: ServerFrame[] = [];
    state.ui.on("frame", (frame: ServerFrame) => frames.push(frame));
    const list = (cwd: string, extra = "") =>
      state.app.inject({
        method: "GET",
        url: `/api/v1/skills?cwd=${encodeURIComponent(cwd)}${extra}`,
        headers: state.headers,
      });
    const put = (payload: Record<string, unknown>) =>
      state.app.inject({
        method: "PUT",
        url: "/api/v1/skills/config",
        headers: state.headers,
        payload,
      });

    expect(state.ui.snapshot().capabilities.skills).toBe(true);
    const listed = await list(project.path, "&forceReload=true");
    expect(listed.statusCode).toBe(200);
    expect(listed.json<SkillsCatalogResponse>()).toEqual({
      cwd: project.path,
      skills: [
        {
          name: "grilling",
          displayName: "grilling",
          description: "Grill the user",
          shortDescription: null,
          path,
          scope: "user",
          enabled: true,
        },
      ],
      errors: [],
    });
    // A visible session's folder is accepted too, even when it is not a configured project.
    const sessionCwd = join(state.directory, "session-only");
    await state.ui.store.update((data) => {
      data.threads[id]!.cwd = sessionCwd;
    });
    expect((await list(sessionCwd)).statusCode).toBe(200);

    const off = await put({ cwd: project.path, path, enabled: false });
    expect(off.json()).toEqual({ path, enabled: false });
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({
      env: { KEEP: "me" },
      skillOverrides: { grilling: "off" },
    });
    expect(frames.filter((frame) => frame.type === "event")).toMatchObject([
      { event: { type: "skills.changed" } },
    ]);
    expect((await list(project.path)).json<SkillsCatalogResponse>().skills[0]?.enabled).toBe(false);

    const on = await put({ cwd: project.path, path, enabled: true });
    expect(on.json()).toEqual({ path, enabled: true });
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ env: { KEEP: "me" } });

    for (const [response, status] of [
      [await list("/not/a/project"), 403],
      [
        await state.app.inject({ method: "GET", url: "/api/v1/skills", headers: state.headers }),
        400,
      ],
      [await list(project.path, "&other=1"), 400],
      [await list(project.path, "&forceReload=maybe"), 400],
      [await put({ cwd: "/not/a/project", path, enabled: false }), 403],
      [await put({ cwd: project.path, path: join(folder, "OTHER.md"), enabled: false }), 404],
      [await put({ cwd: project.path, path, enabled: "yes" }), 400],
      [await put({ cwd: project.path, path, enabled: false, extra: 1 }), 400],
    ] as const)
      expect(response.statusCode).toBe(status);
    expect(frames.filter((frame) => frame.type === "event")).toHaveLength(2);
    const unauthorized = await state.app.inject({ method: "GET", url: "/api/v1/skills" });
    expect(unauthorized.statusCode).toBe(401);
  });

  it("materializes built-in grilling out of the box without overwriting a user skill", async () => {
    const state = await fixture();
    const { project } = await state.reserve();
    const listed = await state.app.inject({
      method: "GET",
      url: `/api/v1/skills?cwd=${encodeURIComponent(project.path)}`,
      headers: state.headers,
    });
    expect(listed.statusCode).toBe(200);
    const grillingPath = join(state.config.configDir, "skills", "grilling", "SKILL.md");
    expect(listed.json<SkillsCatalogResponse>().skills).toEqual([
      expect.objectContaining({
        name: "grilling",
        scope: "user",
        path: grillingPath,
        enabled: true,
      }),
    ]);

    // Customize user grilling and rebuild app: user content must be preserved.
    await writeFile(grillingPath, "---\nname: grilling\ndescription: Custom user\n---\nCustom\n");
    const rebuilt = await buildApp(state.manager, state.ui);
    try {
      await rebuilt.ready();
      const afterReinit = await rebuilt.inject({
        method: "GET",
        url: `/api/v1/skills?cwd=${encodeURIComponent(project.path)}`,
        headers: state.headers,
      });
      expect(afterReinit.json<SkillsCatalogResponse>().skills[0]).toMatchObject({
        name: "grilling",
        description: "Custom user",
      });
    } finally {
      await rebuilt.close();
    }
  });

  it("searches native message history, lists occurrences, and loads a found turn", async () => {
    const state = await fixture();
    const first = await state.reserve(),
      second = await state.reserve();
    const projects = join(state.config.configDir, "projects", "test");
    await mkdir(projects, { recursive: true });
    const write = (id: string, entries: unknown[]) =>
      writeFile(
        join(projects, `${id}.jsonl`),
        entries.map((entry) => JSON.stringify(entry)).join("\n"),
      );
    await write(first.id, [
      {
        type: "user",
        uuid: "u1",
        cwd: state.directory,
        message: { content: 'Deploy the "Kafka" worker' },
      },
      {
        type: "assistant",
        uuid: "a1",
        message: { id: "m1", content: [{ type: "text", text: "Kafka is now deployed." }] },
      },
    ]);
    await write(second.id, [
      { type: "user", uuid: "u2", cwd: state.directory, message: { content: "Unrelated" } },
      {
        type: "assistant",
        uuid: "a2",
        message: {
          id: "m2",
          content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "kafka" } }],
        },
      },
    ]);
    const get = (url: string) => state.app.inject({ method: "GET", url, headers: state.headers });
    const page = (await get("/api/v1/threads/search?q=kafka&archived=false")).json();
    expect(page.data.map((entry: { thread: { id: string } }) => entry.thread.id)).toEqual([
      first.id,
    ]);
    expect(page.data[0].snippet).toBe('Deploy the "Kafka" worker');
    const occurrences = (await get(`/api/v1/threads/${first.id}/search?q=KAFKA`)).json();
    expect(occurrences).toEqual({
      data: [
        {
          turnId: "u1",
          itemId: "u1",
          snippet: 'Deploy the "Kafka" worker',
          snippetMatchRange: { start: 12, end: 17 },
          turnCursor: "u1",
        },
        {
          turnId: "u1",
          itemId: "m1:0",
          snippet: "Kafka is now deployed.",
          snippetMatchRange: { start: 0, end: 5 },
          turnCursor: "u1",
        },
      ],
      nextCursor: null,
    });
    const turn = (await get(`/api/v1/threads/${first.id}/turns/u1?cursor=u1`)).json();
    expect(turn).toMatchObject({ instanceId: state.ui.instanceId, turn: { id: "u1" } });
    expect((await get(`/api/v1/threads/${first.id}/turns/missing?cursor=x`)).statusCode).toBe(409);
    expect((await get("/api/v1/threads/search?q=%20")).statusCode).toBe(400);
    expect((await get("/api/v1/threads/search?q=kafka&cursor=bad")).statusCode).toBe(400);
  });

  it("serves the PWA shell without credentials while guarding APIs and foreign origins", async () => {
    const { app, headers } = await fixture();
    const shell = await app.inject({ url: "/" });
    expect(shell.statusCode).toBe(200);
    expect(shell.body).toContain("ClaudeNest test shell");
    expect(shell.headers["cache-control"]).toBe("no-cache");
    expect(shell.headers["x-content-type-options"]).toBe("nosniff");
    expect((await app.inject({ url: "/sw.js" })).headers["cache-control"]).toBe("no-cache");
    expect((await app.inject({ url: "/asset.js" })).statusCode).toBe(200);
    expect(
      (await app.inject({ url: "/project/route", headers: { accept: "text/html" } })).body,
    ).toBe(shell.body);
    expect((await app.inject({ url: "/api/v1/summary" })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: "/api/v1/health",
          headers: { ...headers, authorization: "Bearer wrong" },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          url: "/api/v1/summary",
          headers: { ...headers, origin: "https://unrelated.example" },
        })
      ).statusCode,
    ).toBe(403);
    expect((await app.inject({ url: "/api/v1/health", headers })).json()).toMatchObject({
      provider: "claude",
      app: "claudenest",
    });
  });

  it("keeps missing native/API/download responses as JSON instead of serving the SPA", async () => {
    const { app, headers } = await fixture();
    for (const url of [
      "/api/v1/unknown",
      `/api/v1/sessions/${randomUUID()}/history`,
      `/downloads/${randomUUID()}`,
    ]) {
      const response = await app.inject({ url, headers: { ...headers, accept: "text/html" } });
      expect(response.statusCode).toBe(404);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.json()).toMatchObject({ error: { code: "not_found" } });
      expect(response.body).not.toContain("test shell");
    }
  });

  it("rejects unauthenticated global WebSockets and sends one authenticated snapshot plus ordered UI events", async () => {
    const { app, config, reserve, ui } = await fixture();
    const applicationListeners = ui.listenerCount("frame");
    const origin = "http://localhost";
    await expect(
      app.injectWS("/api/v1/ui/events", { headers: { origin: "https://unrelated.example" } }),
    ).rejects.toThrow();
    const denied = await app.injectWS("/api/v1/ui/events", { headers: { origin } });
    const deniedClose = once(denied, "close");
    denied.send(JSON.stringify({ type: "authenticate", token: "wrong" }));
    expect((await deniedClose)[0]).toBe(1008);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/v1/ui/events`, {
      headers: { origin },
    });
    await once(socket, "open");
    const received: ServerFrame[] = [];
    socket.on("message", (raw) => received.push(JSON.parse(raw.toString()) as ServerFrame));
    socket.send(JSON.stringify({ type: "authenticate", token: config.token }));
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]).toMatchObject({
      type: "snapshot",
      snapshot: { provider: "claude", instanceId: ui.instanceId, threads: [], attention: [] },
    });
    const { id } = await reserve();
    await expect.poll(() => received.filter((frame) => frame.type === "event").length).toBe(2);
    const events = received.filter((frame) => frame.type === "event");
    expect(events.map((frame) => frame.sequence)).toEqual([1, 2]);
    expect(events.map((frame) => frame.version)).toEqual([
      { instanceId: ui.instanceId, sequence: 1 },
      { instanceId: ui.instanceId, sequence: 2 },
    ]);
    expect(events[1]).toMatchObject({ event: { type: "thread.upserted", thread: { id } } });
    socket.send(JSON.stringify({ type: "ping" }));
    await expect.poll(() => received.at(-1)).toEqual({ type: "pong" });
    const closed = once(socket, "close");
    socket.close();
    await closed;
    await expect.poll(() => ui.listenerCount("frame")).toBe(applicationListeners);
    await app.close();
    expect(ui.listenerCount("frame")).toBe(0);
  });

  it("preserves shared project, blank-thread, draft conflict, and durable queue contracts", async () => {
    const { app, ui, directory, headers, reserve, operations } = await fixture();
    const { project, id } = await reserve();
    expect(project.path).toBe(directory);
    const detail = (
      await app.inject({ url: `/api/v1/threads/${id}`, headers })
    ).json<ThreadDetail>();
    expect(detail).toMatchObject({
      summary: { id, projectId: project.id, state: "idle" },
      turns: [],
      queuedMessages: [],
      draft: null,
    });
    const value = { input: "Draft text", images: [], goalMode: false, annotations: [] };
    const draftResponse = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none`,
      headers,
      payload: value,
    });
    expect(draftResponse.statusCode).toBe(200);
    expect(draftResponse.json()).toMatchObject(value);
    const stale = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none`,
      headers,
      payload: { ...value, input: "Stale update" },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "draft_conflict" } });
    const clientMessageId = randomUUID(),
      payload = { input: "Send later", clientMessageId };
    const queued = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue`,
      headers,
      payload,
    });
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toMatchObject({
      id: clientMessageId,
      threadId: id,
      text: "Send later",
      status: "queued",
      deliveryVersion: 1,
    });
    expect(
      (
        await app.inject({ method: "POST", url: `/api/v1/threads/${id}/queue`, headers, payload })
      ).json<QueuedMessage>().id,
    ).toBe(clientMessageId);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${id}/queue`,
          headers,
          payload: { ...payload, input: "Different" },
        })
      ).statusCode,
    ).toBe(409);
    expect(ui.thread(id).queue).toHaveLength(1);
    const queuedDetail = (
      await app.inject({ url: `/api/v1/threads/${id}`, headers })
    ).json<ThreadDetail>();
    expect(queuedDetail.queuedMessages).toHaveLength(1);
    expect(queuedDetail.summary.state).toBe("queued");
    expect(JSON.parse(await readFile(ui.store.path, "utf8")).threads[id].queue[0].id).toBe(
      clientMessageId,
    );
    expect(operations).toEqual([]);
  });

  it("merges a stale editor's project draft changes while preserving newer remote input", async () => {
    const { app, headers, reserve } = await fixture();
    const { project } = await reserve();
    const empty = { input: "", images: [], goalMode: false, annotations: [] };
    const firstValue = { ...empty, input: "Original draft" };
    const first = await app.inject({
      method: "PUT",
      url: `/api/v1/projects/${project.id}/draft`,
      headers,
      payload: { base: empty, value: firstValue },
    });
    expect(first.statusCode).toBe(200);
    const base = first.json<ThreadDraft>();
    const remoteValue = { ...base, input: "Newer text from another device" };
    const remote = await app.inject({
      method: "PUT",
      url: `/api/v1/projects/${project.id}/draft`,
      headers,
      payload: { base, value: remoteValue },
    });
    expect(remote.statusCode).toBe(200);
    const image = { id: "local-image", name: "image.png", url: "data:image/png;base64,aW1hZ2U=" };
    const stale = await app.inject({
      method: "PUT",
      url: `/api/v1/projects/${project.id}/draft`,
      headers,
      payload: { base, value: { ...base, images: [image] } },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({
      input: "Newer text from another device",
      images: [image],
      goalMode: false,
    });
    const rejected = await app.inject({
      method: "PUT",
      url: `/api/v1/projects/${project.id}/draft?expectedUpdatedAt=${base.updatedAt}`,
      headers,
      payload: { base, value: { ...base, input: "Obsolete forced replacement" } },
    });
    expect(rejected.statusCode).toBe(409);
    const final = await app.inject({ url: `/api/v1/projects/${project.id}/draft`, headers });
    expect(final.json()).toMatchObject({
      input: "Newer text from another device",
      images: [image],
    });
  });

  it("retains a dispatchable delivery ledger when editing a queued message", async () => {
    const { app, ui, manager, headers, reserve } = await fixture();
    const { id } = await reserve(),
      clientMessageId = randomUUID();
    await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue`,
      headers,
      payload: { input: "Original", clientMessageId },
    });
    const updated = await app.inject({
      method: "PATCH",
      url: `/api/v1/threads/${id}/queue/${clientMessageId}`,
      headers,
      payload: { input: "Edited" },
    });
    expect(updated.statusCode).toBe(200);
    const message = updated.json<QueuedMessage>();
    expect(message.text).toBe("Edited");
    expect(
      Object.values(ui.thread(id).deliveries).some((delivery) => delivery.messageId === message.id),
    ).toBe(true);
    expect(ui.thread(id).queue.map((entry) => entry.id)).toEqual([message.id]);
    const dispatched: Array<{ prompt: string; requestId: string }> = [];
    manager.create = async (input) => {
      dispatched.push({ prompt: input.prompt, requestId: input.requestId });
      throw new AppError("conflict", "Test owner refused delivery", 409);
    };
    manager.snapshot = async () => {
      throw new AppError("not_found", "No test owner", 404);
    };
    manager.accepting = true;
    ui.schedule(id);
    await expect
      .poll(() => ui.thread(id).queue[0]?.deliveryError?.message)
      .toBe("Test owner refused delivery");
    expect(dispatched).toEqual([{ prompt: "Edited", requestId: clientMessageId }]);
  });

  it("normalizes nullable model and effort selections before starting a new owner", async () => {
    const { app, ui, manager, headers, reserve } = await fixture();
    const { id } = await reserve();
    await ui.store.update((data) => {
      data.models = [
        { value: "default", displayName: "Default", description: "Claude default" },
        {
          value: "sonnet",
          displayName: "Sonnet",
          description: "Claude Sonnet",
          supportedEffortLevels: ["high"],
        },
      ];
    });
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/threads/${id}/settings`,
          headers,
          payload: { model: "sonnet", reasoningEffort: "high" },
        })
      ).statusCode,
    ).toBe(200);
    const defaults = await app.inject({
      method: "PATCH",
      url: `/api/v1/threads/${id}/settings`,
      headers,
      payload: { model: null, reasoningEffort: null },
    });
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json()).toMatchObject({
      settings: { model: "default" },
      codexSettings: { model: "default", reasoningEffort: null },
    });
    expect(ui.thread(id).settings.reasoningEffort).toBeUndefined();
    const dispatched: Array<{ model?: string; effort?: string }> = [];
    manager.create = async (input) => {
      dispatched.push({ model: input.model, effort: input.effort });
      throw new AppError("conflict", "Test owner refused delivery", 409);
    };
    manager.snapshot = async () => {
      throw new AppError("not_found", "No test owner", 404);
    };
    manager.accepting = true;
    await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/queue`,
      headers,
      payload: { input: "Use defaults", clientMessageId: randomUUID() },
    });
    await expect.poll(() => dispatched).toEqual([{ model: "default", effort: undefined }]);
  });

  it("streams private attachment uploads and limits download tickets to the owning session", async () => {
    const { app, headers, reserve, operations, directory } = await fixture();
    const { id } = await reserve(),
      { id: otherId } = await reserve();
    const chunks = [Buffer.from("First chunk\n"), Buffer.from("Second chunk\n")],
      contents = Buffer.concat(chunks);
    const upload = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/attachments?name=notes.txt&mediaType=text%2Fplain`,
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "content-length": String(contents.length),
      },
      payload: Readable.from(chunks),
    });
    expect(upload.statusCode).toBe(200);
    const attachment = upload.json<ThreadFileAttachment>();
    expect(attachment).toMatchObject({
      name: "notes.txt",
      mediaType: "text/plain",
      size: contents.length,
    });
    expect(await readFile(attachment.path)).toEqual(contents);
    expect((await stat(attachment.path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(dirname(attachment.path)))).mode & 0o777).toBe(0o700);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${otherId}/downloads`,
          headers,
          payload: { path: attachment.path },
        })
      ).statusCode,
    ).toBe(404);
    const workspace = join(directory, "workspace.txt");
    await writeFile(workspace, "workspace file");
    const workspaceTicket = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/downloads`,
      headers,
      payload: { path: workspace },
    });
    expect(workspaceTicket.statusCode).toBe(200);
    expect(
      (await app.inject({ url: workspaceTicket.json<{ downloadUrl: string }>().downloadUrl })).body,
    ).toBe("workspace file");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${id}/downloads`,
          payload: { path: attachment.path },
        })
      ).statusCode,
    ).toBe(401);
    const ticket = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${id}/downloads`,
      headers,
      payload: { path: attachment.path },
    });
    expect(ticket.statusCode).toBe(200);
    const url = ticket.json<{ downloadUrl: string }>().downloadUrl;
    expect(url).toMatch(/^\/downloads\/[0-9a-f-]+$/);
    const download = await app.inject({ url });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload).toEqual(contents);
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect(download.headers["content-disposition"]).toContain("notes.txt");
    expect((await app.inject({ url })).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${otherId}/queue`,
          headers,
          payload: { input: "Wrong session", files: [attachment] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${id}/queue`,
          headers,
          payload: { input: "Read attachment", files: [attachment], clientMessageId: randomUUID() },
        })
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/threads/${id}/attachments/${attachment.id}`,
          headers,
        })
      ).statusCode,
    ).toBe(409);
    expect(operations).toEqual([]);
  });

  it("downloads an exact external image only after a successful tool read in that session", async () => {
    const state = await fixture(),
      { id } = await state.reserve(),
      { id: otherId } = await state.reserve();
    const outside = await mkdtemp("/tmp/claude-ui-images-");
    cleanup.push(() => rm(outside, { recursive: true, force: true }));
    const viewed = join(outside, "viewed.png"),
      unseen = join(outside, "unseen.png"),
      failed = join(outside, "failed.png"),
      text = join(outside, "notes.txt"),
      alias = join(outside, "alias.png"),
      workspaceAlias = join(state.directory, "alias.png");
    const contents = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8T8AAAAASUVORK5CYII=",
      "base64",
    );
    await Promise.all([
      writeFile(viewed, contents),
      writeFile(unseen, contents),
      writeFile(failed, contents),
      writeFile(text, "private external text"),
      symlink(viewed, alias),
      symlink(viewed, workspaceAlias),
    ]);
    const download = (sessionId: string, path: string) =>
      state.app.inject({
        method: "POST",
        url: `/api/v1/threads/${sessionId}/downloads`,
        headers: state.headers,
        payload: { path },
      });
    expect((await download(id, viewed)).statusCode).toBe(403);
    const historyDirectory = join(state.config.configDir, "projects", "test");
    await mkdir(historyDirectory, { recursive: true });
    const events = [viewed, failed, text, alias, workspaceAlias].flatMap((path, index) => [
      {
        type: "assistant",
        uuid: `read-${index}`,
        cwd: state.directory,
        message: {
          id: `message-${index}`,
          stop_reason: "tool_use",
          content: [
            { type: "tool_use", id: `tool-${index}`, name: "Read", input: { file_path: path } },
          ],
        },
      },
      {
        type: "user",
        uuid: `result-${index}`,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: `tool-${index}`,
              ...(path === failed ? { is_error: true } : {}),
              content: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: contents.toString("base64"),
                  },
                },
              ],
            },
          ],
        },
      },
    ]);
    await writeFile(
      join(historyDirectory, `${id}.jsonl`),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    await state.ui.refresh(id);
    const ticket = await download(id, viewed);
    expect(ticket.statusCode).toBe(200);
    const response = await state.app.inject({
      url: ticket.json<{ downloadUrl: string }>().downloadUrl,
    });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(contents);
    expect(response.headers["content-length"]).toBe(String(contents.length));
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    for (const path of [unseen, failed, text, alias, workspaceAlias])
      expect((await download(id, path)).statusCode).toBe(403);
    expect((await download(otherId, viewed)).statusCode).toBe(403);
  });

  it("rejects private attachment aliases and revalidates ticket paths before serving files", async () => {
    const { app, headers, reserve, directory } = await fixture();
    const { id } = await reserve(),
      { id: otherId } = await reserve();
    const upload = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${otherId}/attachments?name=private.png&mediaType=image%2Fpng`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("private attachment"),
    });
    expect(upload.statusCode).toBe(200);
    const attachment = upload.json<ThreadFileAttachment>(),
      privateAlias = join(directory, "private-alias.png"),
      workspace = join(directory, "report.txt");
    await symlink(attachment.path, privateAlias);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/threads/${id}/downloads`,
          headers,
          payload: { path: privateAlias },
        })
      ).statusCode,
    ).toBe(404);
    await writeFile(workspace, "original workspace file");
    for (const [path, ownerId] of [
      [workspace, id],
      [attachment.path, otherId],
    ] as const) {
      const ticket = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${ownerId}/downloads`,
        headers,
        payload: { path },
      });
      expect(ticket.statusCode).toBe(200);
      await rm(path);
      await symlink(workspace === path ? attachment.path : workspace, path);
      const url = ticket.json<{ downloadUrl: string }>().downloadUrl;
      expect((await app.inject({ url })).statusCode).toBe(404);
      expect((await app.inject({ url })).statusCode).toBe(404);
      await rm(path);
      await writeFile(path, "restored file");
    }
  });

  it("starts cleanly and serves health and Kanban routes when fs.watch fails with EMFILE", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(fs, "watch").mockImplementation((() => {
      throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
    }) as typeof fs.watch);

    const { app, headers, directory } = await fixture();
    expect((await app.inject({ url: "/api/v1/health", headers })).statusCode).toBe(200);
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: directory },
    });
    expect(projectResponse.statusCode).toBe(200);
    const project = projectResponse.json<Project>();
    const board = await app.inject({
      url: `/api/v1/projects/${project.id}/kanban`,
      headers,
    });
    expect(board.statusCode).toBe(200);
    expect(board.json()).toMatchObject({ cards: [] });
    expect(
      stderrSpy.mock.calls.some(([chunk]) =>
        String(chunk).includes(
          "ClaudeNest: Kanban file watchers degraded to polling fallback (EMFILE)",
        ),
      ),
    ).toBe(true);
  });

  it("supports scheduled tasks REST API, scheduledRun ThreadSummary, and MCP tools", async () => {
    let mcpProvider:
      ((threadId: string) => { url: string; headers: Record<string, string> }) | undefined;
    const { app, headers, directory, ui } = await fixture(async (manager) => {
      (manager as unknown as { accepting: boolean }).accepting = true;
      const origSetMcp = manager.setSessionMessagingMcp.bind(manager);
      manager.setSessionMessagingMcp = (provider) => {
        mcpProvider = provider;
        origSetMcp(provider);
      };
      manager.create = async ({ id, cwd }) =>
        ({
          id,
          cwd,
          state: "idle",
          pid: 1,
          socketPath: join(directory, `${id}.sock`),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }) as unknown as RunnerDescriptor;
      manager.send = async (_id, _input, commandId) =>
        ({
          commandId: commandId ?? randomUUID(),
          accepted: true,
          state: "running",
        }) as unknown as CommandReceipt;
    });

    const project = (
      await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers,
        payload: { path: directory },
      })
    ).json<Project>();

    const createdRes = await app.inject({
      method: "POST",
      url: "/api/v1/schedules",
      headers,
      payload: {
        projectId: project.id,
        name: "Claude digest",
        prompt: "Summarize changes",
        schedule: { kind: "interval", everyMinutes: 30 },
      },
    });
    expect(createdRes.statusCode, createdRes.body).toBe(201);
    const task = createdRes.json<{ id: string; name: string }>();

    const runRes = await app.inject({
      method: "POST",
      url: `/api/v1/schedules/${task.id}/run`,
      headers,
    });
    expect(runRes.statusCode, runRes.body).toBe(200);
    const run = runRes.json<{ runs: Array<{ id: string; threadId: string }> }>().runs[0]!;
    expect(ui.summary(run.threadId).scheduledRun).toEqual({
      scheduleId: task.id,
      scheduleName: "Claude digest",
      runId: run.id,
    });

    // Kanban board remains empty
    const board = await app.inject({
      url: `/api/v1/projects/${project.id}/kanban`,
      headers,
    });
    expect(board.json().cards).toEqual([]);

    // MCP tools/list & tools/call work on the scheduled run session
    expect(mcpProvider).toBeDefined();
    const mcp = mcpProvider!(run.threadId);
    const listed = await app.inject({
      method: "POST",
      url: new URL(mcp.url).pathname,
      headers: mcp.headers,
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(listed.statusCode).toBe(200);
    const toolNames = (listed.json().result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames[0]).toBe("send_message");
    expect(toolNames).toContain("schedule_self_create");
    expect(toolNames).toContain("schedule_self_update");
    expect(toolNames).toContain("schedule_self_delete");
    expect(toolNames).toContain("schedule_memory_update");
    expect(toolNames).toContain("schedule_propose_create");

    const updatedMem = await app.inject({
      method: "POST",
      url: new URL(mcp.url).pathname,
      headers: mcp.headers,
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "schedule_memory_update",
          arguments: { mode: "replace", content: "Saved from Claude MCP" },
        },
      },
    });
    expect(updatedMem.statusCode).toBe(200);
    expect(JSON.parse(updatedMem.json().result.content[0].text)).toMatchObject({
      ok: true,
      scheduleId: task.id,
    });

    const fetched = await app.inject({
      url: `/api/v1/schedules/${task.id}`,
      headers,
    });
    expect(fetched.json().memory).toBe("Saved from Claude MCP");

    // Self-schedule into current session with delayMinutes, archive it, then run -> auto-unarchives and delivers
    const selfCreate = await app.inject({
      method: "POST",
      url: new URL(mcp.url).pathname,
      headers: mcp.headers,
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "schedule_self_create",
          arguments: {
            name: "Claude follow-up",
            prompt: "Check Claude status",
            schedule: { kind: "once", delayMinutes: 30 },
          },
        },
      },
    });
    expect(selfCreate.statusCode).toBe(200);
    const selfResult = JSON.parse(selfCreate.json().result.content[0].text) as {
      created: boolean;
      task: { id: string; assignee: { kind: string; threadId: string } };
    };
    expect(selfResult.created).toBe(true);
    expect(selfResult.task.assignee).toMatchObject({
      kind: "existing_session",
      threadId: run.threadId,
    });

    await ui.setArchived(run.threadId, true);
    expect(ui.summary(run.threadId).archived).toBe(true);

    const listAll = await app.inject({ url: "/api/v1/schedules", headers });
    expect(listAll.statusCode).toBe(200);
    const listData = listAll.json<{
      sessions: Array<{ id: string; archived: boolean }>;
      tasks: Array<{ id: string; assigneeSessionUrl?: string }>;
    }>();
    expect(listData.sessions.find((s) => s.id === run.threadId)?.archived).toBe(true);
    expect(listData.tasks.find((t) => t.id === selfResult.task.id)?.assigneeSessionUrl).toBe(
      `/threads/${encodeURIComponent(run.threadId)}`,
    );

    const existingRun = await app.inject({
      method: "POST",
      url: `/api/v1/schedules/${selfResult.task.id}/run`,
      headers,
    });
    expect(existingRun.statusCode, existingRun.body).toBe(200);
    expect(ui.summary(run.threadId).archived).toBe(false);
    expect(existingRun.json().runs[0].threadId).toBe(run.threadId);
  });

  it("cascades PUT /api/v1/threads/:id/read to finishable descendants before parent and skips stale, viewed, running, and pinned", async () => {
    const state = await fixture();
    const { app, ui, headers, directory, config } = state;

    const projectRes = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: directory },
    });
    expect(projectRes.statusCode).toBe(200);
    const project = projectRes.json<Project>();

    const createThread = async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${project.id}/threads`,
        headers,
        payload: { clientCreationId: randomUUID() },
      });
      expect(res.statusCode).toBe(200);
      return res.json<{ thread: { id: string } }>().thread.id;
    };

    const parentId = await createThread();
    const doneChildId = await createThread();
    const readMidId = await createThread();
    const grandchildId = await createThread();
    const runningChildId = await createThread();
    const pinnedChildId = await createThread();
    const lateChildId = await createThread();

    const historyDir = join(config.configDir, "projects", "test");
    await mkdir(historyDir, { recursive: true });
    const seedCompleted = async (id: string) => {
      const lines = [
        JSON.stringify({
          type: "user",
          uuid: `u-${id}`,
          cwd: directory,
          message: { role: "user", content: "hi" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: `a-${id}`,
          cwd: directory,
          message: {
            id: `m-${id}`,
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "done" }],
          },
        }),
      ];
      await writeFile(join(historyDir, `${id}.jsonl`), `${lines.join("\n")}\n`);
      await ui.detail(id);
    };

    await Promise.all([
      seedCompleted(parentId),
      seedCompleted(doneChildId),
      seedCompleted(readMidId),
      seedCompleted(grandchildId),
      seedCompleted(pinnedChildId),
    ]);
    await attachActive(state, runningChildId);

    const parents: Record<string, string> = {
      [doneChildId]: parentId,
      [readMidId]: parentId,
      [grandchildId]: readMidId,
      [runningChildId]: parentId,
      [pinnedChildId]: parentId,
      [lateChildId]: parentId,
    };
    ui.setWorkerSummaryProvider((id) =>
      parents[id]
        ? {
            workerSession: {
              name: `Worker ${id}`,
              workerId: `w-${id}`,
              parentThreadId: parents[id],
            },
          }
        : {},
    );

    await ui.store.update((data) => {
      data.threads[parentId]!.updatedAt = 10_000;
      data.threads[parentId]!.readAt = 0;
      data.threads[parentId]!.viewedAt = 0;

      data.threads[doneChildId]!.updatedAt = 11_000;
      data.threads[doneChildId]!.readAt = 0;
      data.threads[doneChildId]!.viewedAt = 0;

      data.threads[readMidId]!.updatedAt = 11_500;
      data.threads[readMidId]!.readAt = 11_500;
      data.threads[readMidId]!.viewedAt = 11_500;

      data.threads[grandchildId]!.updatedAt = 12_000;
      data.threads[grandchildId]!.readAt = 0;
      data.threads[grandchildId]!.viewedAt = 0;

      data.threads[runningChildId]!.updatedAt = 12_500;
      data.threads[runningChildId]!.readAt = 0;
      data.threads[runningChildId]!.viewedAt = 0;

      data.threads[pinnedChildId]!.updatedAt = 13_000;
      data.threads[pinnedChildId]!.readAt = 0;
      data.threads[pinnedChildId]!.viewedAt = 0;
      data.threads[pinnedChildId]!.pinned = true;

      data.threads[lateChildId]!.updatedAt = 13_500;
      data.threads[lateChildId]!.readAt = 13_500;
      data.threads[lateChildId]!.viewedAt = 13_500;
    });

    const upserted: string[] = [];
    ui.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });

    // 1. /viewed must NOT cascade
    const viewedRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${parentId}/viewed`,
      headers,
      payload: { observedUpdatedAt: 10_000 },
    });
    expect(viewedRes.statusCode).toBe(204);
    expect(ui.summary(parentId)).toMatchObject({ unread: true, unseen: false });
    expect(ui.summary(doneChildId)).toMatchObject({ unread: true, unseen: true });
    expect(ui.summary(grandchildId)).toMatchObject({ unread: true, unseen: true });
    expect(upserted).toEqual([parentId]);

    // 2. Stale observedUpdatedAt on /read must NOT cascade
    upserted.length = 0;
    const staleRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${parentId}/read`,
      headers,
      payload: { observedUpdatedAt: 9_999 },
    });
    expect(staleRes.statusCode).toBe(204);
    expect(ui.summary(parentId).unread).toBe(true);
    expect(ui.summary(doneChildId).unread).toBe(true);
    expect(ui.summary(grandchildId).unread).toBe(true);
    expect(upserted).toEqual([parentId]);

    // 3. Up-to-date /read cascades to finishable descendants, publishes descendants before parent
    upserted.length = 0;
    const readRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${parentId}/read`,
      headers,
      payload: { observedUpdatedAt: 10_000 },
    });
    expect(readRes.statusCode).toBe(204);
    expect(ui.summary(parentId)).toMatchObject({ unread: false, unseen: false });
    expect(ui.summary(doneChildId)).toMatchObject({ unread: false, unseen: false });
    expect(ui.summary(grandchildId)).toMatchObject({ unread: false, unseen: false });
    expect(ui.summary(runningChildId)).toMatchObject({ state: "running", unread: true });
    expect(ui.summary(pinnedChildId)).toMatchObject({ pinned: true, unread: true });
    expect(upserted.at(-1)).toBe(parentId);
    expect(upserted.slice(0, -1).sort()).toEqual([doneChildId, grandchildId].sort());

    // 4. Even when parent is already unread: false, /read still cascades to newly finishable descendants
    await seedCompleted(lateChildId);
    await ui.store.update((data) => {
      data.threads[lateChildId]!.updatedAt = 14_000;
      data.threads[lateChildId]!.readAt = 0;
      data.threads[lateChildId]!.viewedAt = 0;
    });
    upserted.length = 0;
    const secondReadRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${parentId}/read`,
      headers,
      payload: { observedUpdatedAt: 10_000 },
    });
    expect(secondReadRes.statusCode).toBe(204);
    expect(ui.summary(lateChildId)).toMatchObject({ unread: false, unseen: false });
    expect(upserted).toEqual([lateChildId, parentId]);
  });

  it("supports PUT /api/v1/threads/:id/draft?response=meta while preserving default full response", async () => {
    const { app, ui, headers, reserve } = await fixture();
    const { id } = await reserve();
    const imgUrl = "data:image/png;base64,aW1hZ2U=";
    const payload = {
      input: "Claude draft",
      images: [{ id: "img-1", name: "pic.png", url: imgUrl }],
      annotations: [],
      goalMode: false,
    };

    const metaRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none&response=meta`,
      headers,
      payload,
    });
    expect(metaRes.statusCode).toBe(200);
    const metaBody = metaRes.json();
    expect(Object.keys(metaBody)).toEqual(["updatedAt"]);
    expect(typeof metaBody.updatedAt).toBe("number");
    expect(ui.thread(id).draft).toMatchObject(payload);

    const conflictRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none&response=meta`,
      headers,
      payload: { ...payload, input: "Conflict draft" },
    });
    expect(conflictRes.statusCode).toBe(409);

    const fullRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=${metaBody.updatedAt}`,
      headers,
      payload: { ...payload, input: "Claude full draft" },
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json()).toMatchObject({
      input: "Claude full draft",
      images: [{ id: "img-1", name: "pic.png", url: imgUrl }],
      updatedAt: expect.any(Number),
    });
  });

  it("steers only active running turns in registerClaudeKanban without blocking or starting idle turns", async () => {
    const Fastify = (await import("fastify")).default;
    const steeredCalls: Array<{ id: string; requestId: string; prompt: string }> = [];
    const { ui, manager, reserve } = await fixture(async (mgr) => {
      (mgr as { accepting: boolean }).accepting = true;
      (mgr as unknown as { steer: (...args: unknown[]) => Promise<CommandReceipt> }).steer = vi.fn(
        async (id: string, requestId: string, prompt: string) => {
          steeredCalls.push({ id, requestId, prompt });
          return { requestId, status: "accepted" };
        },
      );
    });
    const { id } = await reserve();
    const kanbanApp = Fastify();
    const kanban = await registerClaudeKanban(kanbanApp, ui);
    cleanup.push(() => kanbanApp.close());
    const owners = (ui as unknown as { owners: Map<string, RunnerSnapshot> }).owners;

    // 1. Idle thread (no owner): steer returns false and does not enqueue or start a new turn.
    expect(
      await kanban.adapter.steer!({
        id: "steer-idle",
        threadId: id,
        prompt: "Do not start on idle",
        clientMessageId: "kanban:steer-idle:resume",
      }),
    ).toBe(false);
    expect(ui.thread(id).queue).toHaveLength(0);

    // 2. Owner in idle state: still returns false and does not start a new turn.
    const baseOwner = (
      state: RunnerSnapshot["state"],
      pendingRequests: RunnerSnapshot["pendingRequests"] = [],
    ): RunnerSnapshot => ({
      sessionId: id,
      runnerInstanceId: "runner-1",
      state,
      awaitingResult: false,
      interrupted: false,
      sequence: 1,
      pendingRequests,
      currentEvents: [],
      commands: [],
      capabilities: { steer: true, workerTurnMemory: true },
      supportedModels: [],
      permissionMode: "manual",
    });
    owners.set(id, baseOwner("idle"));
    expect(
      await kanban.adapter.steer!({
        id: "steer-idle-owner",
        threadId: id,
        prompt: "Still idle",
        clientMessageId: "kanban:steer-idle-owner:resume",
      }),
    ).toBe(false);
    expect(ui.thread(id).queue).toHaveLength(0);

    // 3. Owner waiting on pending toolApproval (needsAttention): returns false.
    owners.set(
      id,
      baseOwner("running", [
        {
          id: "perm-1",
          kind: "toolApproval",
          title: "Run command",
          detail: "rm -rf",
          createdAt: Date.now(),
        },
      ]),
    );
    expect(
      await kanban.adapter.steer!({
        id: "steer-approval",
        threadId: id,
        prompt: "Blocked by approval",
        clientMessageId: "kanban:steer-approval:resume",
      }),
    ).toBe(false);
    expect(ui.thread(id).queue).toHaveLength(0);

    // 4. Owner actively running without pending requests: steers non-blockingly and returns true.
    owners.set(id, baseOwner("running"));
    const steerSpy = vi.spyOn(ui, "steer");
    const result = await kanban.adapter.steer!({
      id: "steer-active",
      threadId: id,
      prompt: "Focus on tests",
      clientMessageId: "kanban:steer-active:resume",
    });
    expect(result).toBe(true);
    expect(steerSpy).toHaveBeenCalledWith(id, {
      input: "Focus on tests",
      clientMessageId: "kanban:steer-active:resume",
      draftUpdatedAt: null,
    });
    expect(
      ui.thread(id).queue.some((m) => m.deliveryMode === "steer" && m.text === "Focus on tests"),
    ).toBe(true);
    expect(manager.accepting).toBe(true);
  });

  it("exposes /api/v1/settings/telegram with masked token and validation", async () => {
    const { app, headers } = await fixture();

    const initial = await app.inject({
      method: "GET",
      url: "/api/v1/settings/telegram",
      headers,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.headers["cache-control"]).toBe("no-store");
    expect(initial.json()).toEqual({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    });

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/telegram",
      headers,
      payload: { enabled: false, botToken: "123:CLAUDE_SECRET", chatId: "424242" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.body).not.toContain("CLAUDE_SECRET");
    expect(patched.json()).toMatchObject({
      enabled: false,
      tokenConfigured: true,
      chatId: "424242",
      status: "disabled",
    });
  });
});
