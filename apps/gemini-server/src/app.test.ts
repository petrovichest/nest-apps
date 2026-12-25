import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ServerFrame } from "@codexnest/protocol";
import {
  BROWSER_EXTENSION_PROTOCOL,
  BROWSER_EXTENSION_PROTOCOL_VERSION,
  BROWSER_EXTENSION_WEBSOCKET_PATH,
  BROWSER_TOOL_NAMES,
  GEMINI_BROWSER_EXTENSION_ORIGIN,
} from "@codexnest/protocol";
import { writeJsonAtomic } from "../../claude-server/src/io";
import { blankDraft, Engine } from "./engine";
import { buildApp } from "./app";
import { createGateway } from "./gateway";
import { paths } from "./config";
import { GeminiVoiceService } from "./voice";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
it("protects API and retains daemon state when its public gateway restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-api-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  await app.listen({ path: config.socket });
  cleanups.push(() => app.close());
  expect((await app.inject({ url: "/api/v1/health" })).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        url: "/api/v1/health",
        headers: { authorization: `Bearer ${config.token}`, origin: "https://attacker.example" },
      })
    ).statusCode,
  ).toBe(403);
  const openGateway = async () => {
    const gateway = createGateway(config.socket);
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    const port = (gateway.server.address() as { port: number }).port;
    return { gateway, url: `http://127.0.0.1:${port}` };
  };
  const first = await openGateway();
  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const project = (await fetch(`${first.url}/api/v1/projects`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: root }),
  }).then((r) => r.json())) as { id: string };
  await first.gateway.close();
  const second = await openGateway();
  cleanups.push(() => second.gateway.close());
  const projects = await fetch(`${second.url}/api/v1/projects`, { headers }).then((r) => r.json());
  expect(projects).toEqual([expect.objectContaining({ id: project.id })]);
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/projects/${project.id}/threads`,
    headers,
    payload: { clientCreationId: "one" },
  });
  const id = created.json().thread.id;
  const savedDraft = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none`,
    headers,
    payload: { input: "hello", images: [], annotations: [], goalMode: false },
  });
  expect(savedDraft.statusCode).toBe(200);
  const stale = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${id}/draft?expectedUpdatedAt=none`,
    headers,
    payload: { input: "stale", images: [], annotations: [], goalMode: false },
  });
  expect(stale.statusCode).toBe(409);
  const file = join(root, "report.txt");
  await writeFile(file, "result");
  const download = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${id}/downloads`,
    headers,
    payload: { path: file },
  });
  expect(download.json()).toMatchObject({
    downloadUrl: expect.stringMatching(/^\/api\/v1\/downloads\//),
    fileName: "report.txt",
    expiresAt: expect.any(Number),
  });
  expect((await app.inject({ url: download.json().downloadUrl })).body).toBe("result");
});

it("keeps a real ACP subprocess and its approval alive across gateway WebSocket reconnects", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-owner-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: resolve(import.meta.dirname, "../scripts/fixture-agent.mjs"),
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(root, "connection.json"), {
    proxy: "http://127.0.0.1:9",
    authenticated: true,
  });
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  await app.listen({ path: config.socket });
  cleanups.push(() => app.close());
  const open = async () => {
    const gateway = createGateway(config.socket);
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => gateway.close());
    const socket = new WebSocket(
      `ws://127.0.0.1:${(gateway.server.address() as { port: number }).port}/api/v1/ui/events`,
    );
    const snapshot = new Promise<any>((resolve) =>
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data));
        if (frame.type === "snapshot") resolve(frame.snapshot);
      }),
    );
    await new Promise<void>((resolve) =>
      socket.addEventListener("open", () => resolve(), { once: true }),
    );
    socket.send(JSON.stringify({ type: "authenticate", token: config.token }));
    return { gateway, socket, snapshot: await snapshot };
  };
  const project = await engine.addProject(root);
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/workers/architect/sessions?projectId=${project.id}`,
    headers: { authorization: `Bearer ${config.token}` },
    payload: { creationId: randomUUID() },
  });
  expect(created.statusCode).toBe(200);
  const { threadId } = created.json<{ threadId: string }>();
  const first = await open();
  expect(first.snapshot.provider).toBe("gemini");
  expect(first.snapshot.threads).toContainEqual(
    expect.objectContaining({
      id: threadId,
      workerCompletionNotification: null,
    }),
  );
  await engine.send(threadId, { input: "approval please", clientMessageId: "one" });
  await vi.waitFor(() => expect(engine.snapshot().attention).toHaveLength(1));
  const approval = engine.snapshot().attention[0]!;
  await first.gateway.close();
  const second = await open();
  expect(second.snapshot.attention).toEqual([approval]);
  expect(second.snapshot.geminiAccounts.version.instanceId).toBe(first.snapshot.instanceId);
  expect(second.snapshot.geminiAccounts.version.revision).toBeGreaterThan(
    first.snapshot.geminiAccounts.version.revision,
  );
  expect(engine.detail(threadId).summary.state).toBe("needsAttention");
  engine.respond(approval.id, { kind: "approval", decision: "accept" });
  await vi.waitFor(() => expect(engine.detail(threadId).summary.state).toBe("completed"));
  const turn = engine.detail(threadId).turns[0]!;
  await vi.waitFor(() =>
    expect(engine.summary(threadId).workerCompletionNotification).toEqual({
      id: turn.id,
      completedAt: turn.completedAt,
    }),
  );
  expect(turn.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "agentMessage", text: "Gemini fixture completed." }),
    ]),
  );
});

it("supports full-text search, skills, brain artifacts, voice transcriptions, kanban, browser MCP, and app updates", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-parity-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: resolve(import.meta.dirname, "../scripts/fixture-agent.mjs"),
      GEMININEST_RELEASE_PATH: root,
      GEMININEST_MANAGED_INSTALL: "1",
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(root, "connection.json"), {
    proxy: "http://127.0.0.1:9",
    authenticated: true,
  });
  const engine = new Engine(config, undefined, {
    generateTitle: async (prompt) => `Автозаголовок: ${prompt.slice(0, 12)}`,
  });
  await engine.initialize();
  cleanups.push(() => engine.close());

  const voice = new GeminiVoiceService({
    fetch: (async () =>
      new Response(JSON.stringify({ text: "голос распознан" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
    refine: async (text) => `${text} успешно`,
  });
  const app = await buildApp(engine, { voice });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const port = (app.addresses()[0] as { port: number }).port;
  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };

  // 1. Project & thread creation + automatic title + task defaults
  const taskDefaultsRes = await app.inject({
    method: "PUT",
    url: "/api/v1/settings/task-defaults",
    headers,
    payload: {
      titleModel: "gemini-3-flash",
      classifyTasks: false,
      replyCheckModel: "gemini-3-flash",
    },
  });
  expect(taskDefaultsRes.statusCode).toBe(200);
  expect(taskDefaultsRes.json()).toMatchObject({
    titleModel: "gemini-3-flash",
    classifyTasks: false,
    replyCheckModel: "gemini-3-flash",
  });

  const project = await engine.addProject(root, "Parity Project");
  const { thread } = await engine.createThread(project.id, "parity-thread");
  await engine.send(thread.id, { input: "Проверка функций", clientMessageId: "m1" });
  await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
  await vi.waitFor(() =>
    expect(engine.detail(thread.id).summary.title).toBe("Автозаголовок: Проверка фун"),
  );

  // 2. Brain artifacts & native transcript search + reference
  const nativeId = engine.thread(thread.id).nativeId!;
  expect(nativeId).toBeTruthy();
  const brainDir = join(config.nativeDir, "gemininest", "brain", nativeId);
  const logsDir = join(brainDir, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, "transcript.jsonl"),
    `${JSON.stringify({ content: "Секретная фраза в транскрипте" })}\n`,
  );
  const artifactPath = join(brainDir, "implementation_plan.md");
  await writeFile(artifactPath, "# План реализации\nГотово.");
  await writeFile(
    `${artifactPath}.metadata.json`,
    JSON.stringify({ Summary: "План доработки GeminiNest", UserFacing: true }),
  );

  const refRes = await app.inject({
    method: "GET",
    url: `/api/v1/threads/${thread.id}/reference`,
    headers,
  });
  expect(refRes.statusCode).toBe(200);
  expect(refRes.json().historyPath).toBe(join(logsDir, "transcript.jsonl"));

  const msgSearchRes = await app.inject({
    method: "GET",
    url: `/api/v1/threads/search?scope=messages&q=${encodeURIComponent("Секретная фраза")}`,
    headers,
  });
  expect(msgSearchRes.statusCode).toBe(200);
  expect(msgSearchRes.json().data).toEqual([
    expect.objectContaining({
      thread: expect.objectContaining({ id: thread.id }),
      snippet: expect.stringContaining("Секретная фраза"),
    }),
  ]);

  const inThreadSearch = await app.inject({
    method: "GET",
    url: `/api/v1/threads/${thread.id}/search?q=completed`,
    headers,
  });
  expect(inThreadSearch.statusCode).toBe(200);
  expect(inThreadSearch.json().data).toHaveLength(1);

  const artifactsRes = await app.inject({
    method: "GET",
    url: `/api/v1/threads/${thread.id}/artifacts`,
    headers,
  });
  expect(artifactsRes.statusCode).toBe(200);
  expect(artifactsRes.json()).toMatchObject({
    capability: "explicit",
    artifacts: [
      expect.objectContaining({
        fileName: "implementation_plan.md",
        label: "План доработки GeminiNest",
      }),
    ],
  });

  const artifactDownload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: artifactPath },
  });
  expect(artifactDownload.statusCode).toBe(200);

  // 3. Skills discovery & config toggle
  const skillDir = join(root, ".agents", "skills", "custom-skill");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(
    skillFile,
    "---\nname: custom-skill\ndescription: Custom test skill\n---\n# Custom Skill\n",
  );
  const skillsRes = await app.inject({
    method: "GET",
    url: `/api/v1/skills?cwd=${encodeURIComponent(root)}`,
    headers,
  });
  expect(skillsRes.statusCode).toBe(200);
  expect(skillsRes.json().skills).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "custom-skill", enabled: true })]),
  );
  const toggleSkillRes = await app.inject({
    method: "PUT",
    url: "/api/v1/skills/config",
    headers,
    payload: { cwd: root, path: skillFile, enabled: false },
  });
  expect(toggleSkillRes.statusCode).toBe(200);
  expect(toggleSkillRes.json()).toMatchObject({ enabled: false });
  const nativeSkillsConfig = JSON.parse(
    await readFile(join(config.nativeDir, "config", "skills.json"), "utf8"),
  );
  expect(nativeSkillsConfig.exclude).toContain("custom-skill");

  // 4. Voice transcription (sync & durable thread job)
  const syncVoice = await app.inject({
    method: "POST",
    url: "/api/v1/transcriptions",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2500",
    },
    payload: Buffer.from("fake-webm-audio"),
  });
  expect(syncVoice.statusCode).toBe(200);
  expect(syncVoice.json().text).toBe("голос распознан успешно");

  const asyncVoice = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=draft&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2000",
    },
    payload: Buffer.from("fake-webm-audio-2"),
  });
  expect(asyncVoice.statusCode).toBe(202);
  expect(asyncVoice.json()).toMatchObject({
    id: expect.any(String),
    threadId: thread.id,
    status: expect.stringMatching(/^(queued|transcribing)$/),
    mode: "draft",
  });
  expect(asyncVoice.json()).not.toHaveProperty("job");
  await vi.waitFor(() =>
    expect(engine.detail(thread.id).draft?.input).toBe("голос распознан успешно"),
  );

  // 5. Kanban board routes
  const kanbanBoard = await app.inject({
    method: "GET",
    url: `/api/v1/projects/${project.id}/kanban`,
    headers,
  });
  expect(kanbanBoard.statusCode).toBe(200);
  const kanbanCard = await app.inject({
    method: "POST",
    url: `/api/v1/projects/${project.id}/kanban/cards`,
    headers,
    payload: { description: "Новая задача на доске", clientCreationId: "card-1" },
  });
  expect(kanbanCard.statusCode).toBe(200);
  expect(kanbanCard.json().cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        title: "Новая задача на доске",
        description: "Новая задача на доске",
      }),
    ]),
  );

  // 6. Browser extension enable & WebSocket attach
  const enableBrowser = await app.inject({
    method: "PATCH",
    url: `/api/v1/threads/${thread.id}`,
    headers,
    payload: { browserEnabled: true },
  });
  expect(enableBrowser.statusCode).toBe(200);
  expect(enableBrowser.json().browserStatus).toBe("disconnected");

  const extSocket = new WebSocket(`ws://127.0.0.1:${port}${BROWSER_EXTENSION_WEBSOCKET_PATH}`, {
    headers: { origin: GEMINI_BROWSER_EXTENSION_ORIGIN },
  } as any);
  cleanups.push(async () => extSocket.close());
  const frames: any[] = [];
  extSocket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)));
  });
  await new Promise<void>((resolve) =>
    extSocket.addEventListener("open", () => resolve(), { once: true }),
  );
  extSocket.send(
    JSON.stringify({
      type: "client.hello",
      protocol: BROWSER_EXTENSION_PROTOCOL,
      version: BROWSER_EXTENSION_PROTOCOL_VERSION,
      token: config.token,
      instanceId: "ext-instance-1",
      extensionVersion: "0.1.9",
      browser: { name: "chrome", version: "128" },
      capabilities: {
        tools: BROWSER_TOOL_NAMES,
        maxProjectFileBytes: 100 * 1024 * 1024,
        screenshots: ["image/jpeg", "image/png"],
      },
      bindings: [],
    }),
  );
  await vi.waitFor(() =>
    expect(frames).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "server.hello" })]),
    ),
  );
  extSocket.send(
    JSON.stringify({
      type: "session.request",
      requestId: "attach-1",
      target: { kind: "existing", threadId: thread.id },
      tab: {
        id: 101,
        windowId: 1,
        groupId: -1,
        active: true,
        title: "Tab",
        url: "https://example.com",
      },
    }),
  );
  await vi.waitFor(() =>
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "session.result", action: "attached" }),
      ]),
    ),
  );
  extSocket.send(
    JSON.stringify({
      type: "binding.updated",
      binding: {
        threadId: thread.id,
        projectId: project.id,
        title: "Parity",
        groupId: 1,
        tabIds: [101],
        createdAt: 1,
        updatedAt: 1,
      },
    }),
  );
  await vi.waitFor(() => expect(engine.summary(thread.id).browserStatus).toBe("connected"));

  // 7. Rate limits & App update status & internal restart prepare/resume
  expect(engine.snapshot().capabilities?.rateLimits).toBe(true);
  const rateLimitsRes = await app.inject({
    method: "GET",
    url: "/api/v1/codex/rate-limits",
    headers,
  });
  expect(rateLimitsRes.statusCode).toBe(200);
  expect(rateLimitsRes.json()).toEqual({
    primary: {
      usedPercent: 20,
      windowDurationMins: 300,
      resetsAt: Date.parse("2026-11-08T14:24:41Z"),
    },
    secondary: {
      usedPercent: 18,
      windowDurationMins: 10_080,
      resetsAt: Date.parse("2026-11-14T23:24:41Z"),
    },
  });
  expect(engine.snapshot().codexRateLimits).toMatchObject({
    limits: rateLimitsRes.json(),
    refreshing: false,
    refreshError: false,
    updatedAt: expect.any(Number),
  });

  const appStatus = await app.inject({
    method: "GET",
    url: "/api/v1/settings/app",
    headers,
  });
  expect(appStatus.statusCode).toBe(200);
  expect(appStatus.json().supported).toBe(true);

  const cliStatus = await app.inject({
    method: "GET",
    url: "/api/v1/settings/gemini/cli",
    headers,
  });
  expect(cliStatus.statusCode).toBe(200);
  expect(cliStatus.json()).toMatchObject({
    supported: true,
    proxyConfigured: true,
    cliVersion: "1.5.3-fixture",
    operation: "idle",
  });

  const prep = await app.inject({
    method: "POST",
    url: "/api/v1/internal/restart/prepare",
    headers,
    payload: { supportedRunnerProtocols: [1] },
  });
  expect(prep.statusCode).toBe(200);
  expect(prep.json().canRestart).toBe(true);
  expect(engine.accepting).toBe(false);

  const resume = await app.inject({
    method: "POST",
    url: "/api/v1/internal/restart/resume",
    headers,
    payload: {},
  });
  expect(resume.statusCode).toBe(200);
  expect(engine.accepting).toBe(true);
});

it("accepts namespaced OpenRouter refinement model ids", async () => {
  const voice = new GeminiVoiceService();
  await expect(
    voice.updateSettings({ refinementModel: "deepseek/deepseek-v4.1-flash-1017" }),
  ).resolves.toMatchObject({ refinementModel: "deepseek/deepseek-v4.1-flash-1017" });
  await expect(voice.updateSettings({ refinementModel: "bad model" })).rejects.toThrow(
    "Invalid Gemini refinement model",
  );
});

it("resolves relative and absolute thread download paths within cwd and rejects traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-downloads-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, "project");
  const subDir = join(projectDir, "subdir");
  await mkdir(subDir, { recursive: true });
  const imageFile = join(subDir, "image.png");
  const outsideFile = join(root, "outside.png");
  await writeFile(imageFile, "png-bytes");
  await writeFile(outsideFile, "secret-outside");

  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "runtime"),
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const project = await engine.addProject(projectDir);
  const { thread } = await engine.createThread(project.id, "downloads-thread");

  for (const requestedPath of ["subdir/image.png", "./subdir/image.png", imageFile]) {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: requestedPath },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      downloadUrl: expect.stringMatching(/^\/api\/v1\/downloads\//),
      fileName: "image.png",
      size: Buffer.byteLength("png-bytes"),
      expiresAt: expect.any(Number),
    });
    const downloaded = await app.inject({ url: res.json().downloadUrl });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers["content-type"]).toBe("application/octet-stream");
    expect(downloaded.body).toBe("png-bytes");
  }

  for (const escapePath of ["../outside.png", "../missing-outside.png"]) {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: escapePath },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: "forbidden" } });
  }

  const missing = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: "subdir/missing.png" },
  });
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toMatchObject({ error: { code: "not_found" } });

  const tooLong = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: "a".repeat(300) },
  });
  expect(tooLong.statusCode).toBe(400);
  expect(tooLong.json()).toMatchObject({ error: { code: "invalid_request" } });

  // External image is denied until authorized by a completed tool call with exact realpath.
  const externalDenied = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: outsideFile },
  });
  expect(externalDenied.statusCode).toBe(403);

  const outsideLink = join(root, "outside-link.png");
  await symlink(outsideFile, outsideLink);
  const outsideTxt = join(root, "outside.txt");
  await writeFile(outsideTxt, "not-an-image");
  engine.thread(thread.id).detail.turns.push({
    id: "turn-tool-img",
    status: "completed",
    startedAt: Date.now(),
    completedAt: Date.now(),
    progress: { steps: [] },
    items: [
      {
        type: "tool",
        id: "tool-read-img",
        status: "completed",
        title: "read_file",
        detail: "",
        images: [outsideFile, outsideTxt],
      },
    ],
  });
  const externalAllowed = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: outsideFile },
  });
  expect(externalAllowed.statusCode).toBe(200);
  expect((await app.inject({ url: externalAllowed.json().downloadUrl })).body).toBe(
    "secret-outside",
  );

  // Symlink pointing to an authorized external image is still rejected.
  const symlinkDenied = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: outsideLink },
  });
  expect(symlinkDenied.statusCode).toBe(403);

  // Non-image external path is rejected even if present in item.images.
  const nonImageDenied = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: outsideTxt },
  });
  expect(nonImageDenied.statusCode).toBe(403);

  // Unreadable file returns 403 before issuing a ticket (non-root Linux permissions check).
  if (process.getuid?.() !== 0) {
    const unreadable = join(subDir, "secret.png");
    await writeFile(unreadable, "locked");
    await chmod(unreadable, 0o000);
    try {
      const deniedRead = await app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/downloads`,
        headers,
        payload: { path: unreadable },
      });
      expect(deniedRead.statusCode).toBe(403);
      expect(deniedRead.json()).toMatchObject({ error: { code: "forbidden" } });
    } finally {
      await chmod(unreadable, 0o600);
    }
  }

  // Deleting a file after ticket creation returns 404 (not 500) on GET /api/v1/downloads/:ticket.
  const tempFile = join(subDir, "vanishing.png");
  await writeFile(tempFile, "temp-bytes");
  const tempTicket = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: { path: tempFile },
  });
  expect(tempTicket.statusCode).toBe(200);
  await unlink(tempFile);
  const vanished = await app.inject({ url: tempTicket.json().downloadUrl });
  expect(vanished.statusCode).toBe(404);
  expect(vanished.json()).toMatchObject({ error: { code: "not_found" } });
});

it("resolves mirrored rootWorkingAcp brain artifact paths and rejects unsafe root brain paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-root-brain-dl-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, "project");
  await mkdir(projectDir, { recursive: true });
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "runtime"),
      GEMININEST_AGY_BIN: "/bin/true",
      GEMININEST_ROOT_WORKING_ACP: "1",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const project = await engine.addProject(projectDir);
  const { thread } = await engine.createThread(project.id, "root-brain-thread");
  const nativeId = "native-root-session-1";
  engine.thread(thread.id).nativeId = nativeId;

  const mirroredDir = join(config.nativeDir, "gemininest", "brain", nativeId);
  await mkdir(join(mirroredDir, "nested"), { recursive: true });
  await writeFile(join(mirroredDir, "generated.png"), "mirrored-png");
  await writeFile(join(mirroredDir, "nested", "chart.webp"), "mirrored-webp");

  const okRoot = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: {
      path: `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/generated.png`,
    },
  });
  expect(okRoot.statusCode).toBe(200);
  expect((await app.inject({ url: okRoot.json().downloadUrl })).body).toBe("mirrored-png");

  const okNested = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: {
      path: `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/nested/chart.webp`,
    },
  });
  expect(okNested.statusCode).toBe(200);
  expect((await app.inject({ url: okNested.json().downloadUrl })).body).toBe("mirrored-webp");

  // Missing mirrored image returns clean 404 (not 500).
  const missingMirror = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/downloads`,
    headers,
    payload: {
      path: `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/not-synced-yet.png`,
    },
  });
  expect(missingMirror.statusCode).toBe(404);
  expect(missingMirror.json()).toMatchObject({ error: { code: "not_found" } });

  // Disallowed segments (traversal, hidden, scratch, metadata, other session) are never served.
  for (const unsafePath of [
    `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/../other/generated.png`,
    `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/.system_generated/logs/transcript.jsonl`,
    `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/scratch/tmp.png`,
    `/var/lib/gemininest-root/native/gemininest/brain/${nativeId}/generated.png.metadata.json`,
    `/var/lib/gemininest-root/native/gemininest/brain/other-session/generated.png`,
  ]) {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: unsafePath },
    });
    expect([403, 404]).toContain(res.statusCode);
  }
});

it("starts cleanly and serves health and Kanban routes when fs.watch fails with EMFILE", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-emfile-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(fs, "watch").mockImplementation((() => {
    throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
  }) as typeof fs.watch);

  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  await app.ready();
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}` };
  expect((await app.inject({ url: "/api/v1/health", headers })).statusCode).toBe(200);
  const project = (
    await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: root },
    })
  ).json<{ id: string }>();
  const board = await app.inject({
    url: `/api/v1/projects/${project.id}/kanban`,
    headers,
  });
  expect(board.statusCode).toBe(200);
  expect(board.json()).toMatchObject({ cards: [] });
  expect(
    stderrSpy.mock.calls.some(([chunk]) =>
      String(chunk).includes(
        "GeminiNest: Kanban file watchers degraded to polling fallback (EMFILE)",
      ),
    ),
  ).toBe(true);
});

it("supports scheduled tasks REST API, scheduledRun ThreadSummary, and Gemini MCP alwaysLoad tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-schedules-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  vi.spyOn(engine, "canAcceptWork").mockReturnValue(true);
  let capturedMcp:
    | ((threadId: string) => { url: string; headers: Array<{ name: string; value: string }> })
    | undefined;
  const origSetMcp = engine.setSessionMessagingMcpProvider.bind(engine);
  engine.setSessionMessagingMcpProvider = (provider) => {
    capturedMcp = provider as unknown as typeof capturedMcp;
    origSetMcp(provider);
  };
  vi.spyOn(engine, "send").mockImplementation(async (threadId) => engine.detail(threadId));

  const app = await buildApp(engine);
  await app.ready();
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}` };
  const project = (
    await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: root },
    })
  ).json<{ id: string }>();

  const created = await app.inject({
    method: "POST",
    url: "/api/v1/schedules",
    headers,
    payload: {
      projectId: project.id,
      name: "Gemini check",
      prompt: "Check docs",
      schedule: { kind: "interval", everyMinutes: 45 },
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const task = created.json<{ id: string }>();

  const ran = await app.inject({
    method: "POST",
    url: `/api/v1/schedules/${task.id}/run`,
    headers,
  });
  expect(ran.statusCode, ran.body).toBe(200);
  const run = ran.json<{ runs: Array<{ id: string; threadId: string }> }>().runs[0]!;
  expect(engine.summary(run.threadId).scheduledRun).toEqual({
    scheduleId: task.id,
    scheduleName: "Gemini check",
    runId: run.id,
  });

  // Kanban board remains empty
  const board = await app.inject({
    url: `/api/v1/projects/${project.id}/kanban`,
    headers,
  });
  expect(board.json().cards).toEqual([]);

  // Gemini MCP exposes all schedule tools with antigravity/alwaysLoad: true
  expect(capturedMcp).toBeDefined();
  const mcp = capturedMcp!(run.threadId);
  const mcpHeaders = Object.fromEntries(mcp.headers.map((h) => [h.name, h.value]));
  const listed = await app.inject({
    method: "POST",
    url: new URL(mcp.url).pathname,
    headers: mcpHeaders,
    payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(listed.statusCode).toBe(200);
  const tools = listed.json().result.tools as Array<{ name: string; _meta?: unknown }>;
  expect(tools[0]!.name).toBe("send_message");
  for (const name of [
    "schedule_self_create",
    "schedule_self_update",
    "schedule_self_delete",
    "schedule_memory_update",
  ]) {
    expect(tools.find((t) => t.name === name)?._meta).toEqual({ "antigravity/alwaysLoad": true });
  }

  const memCall = await app.inject({
    method: "POST",
    url: new URL(mcp.url).pathname,
    headers: mcpHeaders,
    payload: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "schedule_memory_update",
        arguments: { mode: "replace", content: "Saved from Gemini MCP" },
      },
    },
  });
  expect(memCall.statusCode).toBe(200);
  expect(JSON.parse(memCall.json().result.content[0].text)).toMatchObject({
    ok: true,
    scheduleId: task.id,
  });
  const fetched = await app.inject({ url: `/api/v1/schedules/${task.id}`, headers });
  expect(fetched.json().memory).toBe("Saved from Gemini MCP");

  // Self-schedule into current session with delayMinutes, archive it, then run -> auto-unarchives and delivers
  const selfCreate = await app.inject({
    method: "POST",
    url: new URL(mcp.url).pathname,
    headers: mcpHeaders,
    payload: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "schedule_self_create",
        arguments: {
          name: "Gemini self reminder",
          prompt: "Verify Gemini follow-up",
          schedule: { kind: "once", delayMinutes: 15 },
        },
      },
    },
  });
  expect(selfCreate.statusCode).toBe(200);
  const selfTask = (
    JSON.parse(selfCreate.json().result.content[0].text) as {
      created: boolean;
      task: { id: string; assignee: { kind: string; threadId: string } };
    }
  ).task;
  expect(selfTask.assignee).toMatchObject({ kind: "existing_session", threadId: run.threadId });

  await engine.patchThread(run.threadId, { archived: true });
  expect(engine.summary(run.threadId).archived).toBe(true);

  const listRes = await app.inject({ url: "/api/v1/schedules", headers });
  expect(listRes.statusCode).toBe(200);
  expect(
    listRes
      .json<{ sessions: Array<{ id: string; archived: boolean }> }>()
      .sessions.find((s) => s.id === run.threadId)?.archived,
  ).toBe(true);

  const existingRan = await app.inject({
    method: "POST",
    url: `/api/v1/schedules/${selfTask.id}/run`,
    headers,
  });
  expect(existingRan.statusCode, existingRan.body).toBe(200);
  expect(engine.summary(run.threadId).archived).toBe(false);
  expect(existingRan.json().runs[0].threadId).toBe(run.threadId);
});

it("deduplicates repeated voice uploads by audio across mode/draft/selection changes and legacy records", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-voice-dedup-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const transcribe = vi.fn(async () => "голос распознан");
  const voice = new GeminiVoiceService({
    settings: {
      provider: "local",
      localUrl: "http://127.0.0.1:8178/inference",
      refineLocal: false,
    },
    fetch: async () => Response.json({ text: await transcribe() }),
  });
  const app = await buildApp(engine, { voice });
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const project = (
    await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: root },
    })
  ).json() as { id: string };
  const thread = (
    await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/threads`,
      headers,
      payload: { clientCreationId: "voice-dedup-thread" },
    })
  ).json().thread as { id: string };

  const savedDraft = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none`,
    headers,
    payload: { input: "hello world", images: [], annotations: [], goalMode: false },
  });
  expect(savedDraft.statusCode).toBe(200);
  const revision = savedDraft.json().updatedAt as number;

  const sendSpy = vi.spyOn(engine, "send").mockResolvedValue({
    id: randomUUID(),
    threadId: thread.id,
    text: "голос распознан world",
    status: "queued",
    createdAt: Date.now(),
    deliveryMode: "steer",
  });

  const uploadId = `gemini-voice-${randomUUID()}`;
  const audio = Buffer.from("gemini-recorded-audio");
  const created = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=steer&selectionStart=0&selectionEnd=5&draftUpdatedAt=${revision}&clientUploadId=${uploadId}`,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2000",
    },
    payload: audio,
  });
  expect(created.statusCode).toBe(202);
  const createdBody = created.json();
  expect(createdBody).toMatchObject({
    id: expect.any(String),
    threadId: thread.id,
    status: expect.stringMatching(/^(queued|transcribing)$/),
    mode: "steer",
  });
  expect(createdBody).not.toHaveProperty("job");

  await vi.waitFor(() => expect(engine.data.voice?.[createdBody.id]?.applied).toBe(true));
  expect(transcribe).toHaveBeenCalledTimes(1);
  expect(sendSpy).toHaveBeenCalledTimes(1);

  const retryUrl = `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=2&selectionEnd=4&draftUpdatedAt=999999&clientUploadId=${uploadId}`;
  const repeated = await app.inject({
    method: "POST",
    url: retryUrl,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2000",
    },
    payload: audio,
  });
  expect(repeated.statusCode).toBe(204);
  expect(repeated.body).toBe("");
  expect(transcribe).toHaveBeenCalledTimes(1);

  await engine.mutateVoice((voiceMap) => {
    delete voiceMap[createdBody.id]!.audioFingerprint;
  });
  const legacyRepeated = await app.inject({
    method: "POST",
    url: retryUrl,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2000",
    },
    payload: audio,
  });
  expect(legacyRepeated.statusCode).toBe(204);
  expect(legacyRepeated.body).toBe("");
  expect(transcribe).toHaveBeenCalledTimes(1);

  const differentAudio = await app.inject({
    method: "POST",
    url: retryUrl,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "2000",
    },
    payload: Buffer.from("different-gemini-audio"),
  });
  expect(differentAudio.statusCode).toBe(409);
  expect(differentAudio.body).toContain("Voice upload ID was reused for a different recording");
});

it("cascades PUT /api/v1/threads/:id/read to finishable descendants before parent and skips stale, viewed, running, and pinned", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-cascade-read-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config);
  await engine.initialize();
  cleanups.push(() => engine.close());
  const app = await buildApp(engine);
  await app.ready();
  cleanups.push(() => app.close());

  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const project = (
    await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers,
      payload: { path: root },
    })
  ).json() as { id: string };

  const create = async (key: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/threads`,
      headers,
      payload: { clientCreationId: key },
    });
    expect(res.statusCode).toBe(200);
    return res.json().thread.id as string;
  };

  const parentId = await create("parent");
  const doneChildId = await create("done-child");
  const readMidId = await create("read-mid");
  const grandchildId = await create("grandchild");
  const runningChildId = await create("running-child");
  const pinnedChildId = await create("pinned-child");
  const lateChildId = await create("late-child");

  const parents: Record<string, string> = {
    [doneChildId]: parentId,
    [readMidId]: parentId,
    [grandchildId]: readMidId,
    [runningChildId]: parentId,
    [pinnedChildId]: parentId,
    [lateChildId]: parentId,
  };
  engine.setWorkerSummaryProvider((id) =>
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

  const setState = (
    id: string,
    patch: {
      state: "completed" | "failed" | "running";
      unread: boolean;
      unseen: boolean;
      updatedAt: number;
      pinned?: boolean;
    },
  ) => {
    Object.assign(engine.thread(id).detail.summary, patch);
  };

  setState(parentId, { state: "completed", unread: true, unseen: true, updatedAt: 10_000 });
  setState(doneChildId, { state: "completed", unread: true, unseen: true, updatedAt: 11_000 });
  setState(readMidId, { state: "completed", unread: false, unseen: false, updatedAt: 11_500 });
  setState(grandchildId, { state: "failed", unread: true, unseen: true, updatedAt: 12_000 });
  setState(runningChildId, { state: "running", unread: true, unseen: true, updatedAt: 12_500 });
  setState(pinnedChildId, {
    state: "completed",
    unread: true,
    unseen: true,
    updatedAt: 13_000,
    pinned: true,
  });
  setState(lateChildId, { state: "running", unread: false, unseen: false, updatedAt: 13_500 });

  const upserted: string[] = [];
  engine.on("frame", (frame: ServerFrame) => {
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
  expect(viewedRes.statusCode).toBe(200);
  expect(engine.summary(parentId)).toMatchObject({ unread: true, unseen: false });
  expect(engine.summary(doneChildId)).toMatchObject({ unread: true, unseen: true });
  expect(engine.summary(grandchildId)).toMatchObject({ unread: true, unseen: true });
  expect(upserted).toEqual([parentId]);

  // 2. Stale observedUpdatedAt on /read must NOT cascade
  upserted.length = 0;
  const staleRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${parentId}/read`,
    headers,
    payload: { observedUpdatedAt: 9_999 },
  });
  expect(staleRes.statusCode).toBe(200);
  expect(engine.summary(parentId).unread).toBe(true);
  expect(engine.summary(doneChildId).unread).toBe(true);
  expect(engine.summary(grandchildId).unread).toBe(true);
  expect(upserted).toEqual([parentId]);

  // 3. Up-to-date /read cascades to finishable descendants, publishes descendants before parent
  upserted.length = 0;
  const readRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${parentId}/read`,
    headers,
    payload: { observedUpdatedAt: 10_000 },
  });
  expect(readRes.statusCode).toBe(200);
  expect(engine.summary(parentId)).toMatchObject({ unread: false, unseen: false });
  expect(engine.summary(doneChildId)).toMatchObject({ unread: false, unseen: false });
  expect(engine.summary(grandchildId)).toMatchObject({ unread: false, unseen: false });
  expect(engine.summary(runningChildId)).toMatchObject({ unread: true, unseen: true });
  expect(engine.summary(pinnedChildId)).toMatchObject({ unread: true, unseen: true });
  expect(upserted.at(-1)).toBe(parentId);
  expect(upserted.slice(0, -1).sort()).toEqual([doneChildId, grandchildId].sort());

  // 4. Even when parent is already unread: false, /read still cascades to newly finishable descendants
  setState(lateChildId, { state: "completed", unread: true, unseen: true, updatedAt: 14_000 });
  upserted.length = 0;
  const secondReadRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${parentId}/read`,
    headers,
    payload: { observedUpdatedAt: 10_000 },
  });
  expect(secondReadRes.statusCode).toBe(200);
  expect(engine.summary(lateChildId)).toMatchObject({ unread: false, unseen: false });
  expect(upserted).toEqual([lateChildId, parentId]);
});

it("supports PUT /api/v1/threads/:id/draft?response=meta and persists cleaned voice sendInput and draft changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-voice-draft-meta-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });

  const engine = new Engine(config, undefined, { pollRateLimits: false, pollModels: false });
  await engine.initialize();
  const project = await engine.addProject(root, "VoiceMeta");
  const { thread } = await engine.createThread(project.id, "voice-meta-thread");
  const transcribe = vi.fn(async () => "транскрипт");
  const voice = new GeminiVoiceService({
    fetch: async () =>
      new Response(JSON.stringify({ text: "транскрипт" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    settings: { refineLocal: false },
  });
  vi.spyOn(voice, "transcribe").mockImplementation(transcribe);

  // Seed legacy applied & cancelled records with large sendInput before buildApp/initialize runs.
  const legacyAppliedId = randomUUID();
  const legacyCancelledId = randomUUID();
  const legacyUploadId = `legacy-upload-${randomUUID()}`;
  const legacyAudio = Buffer.from("legacy-voice-audio");
  const bigImage = `data:image/png;base64,${"A".repeat(4096)}`;
  await engine.mutateVoice((voiceMap, uploadsMap) => {
    voiceMap[legacyAppliedId] = {
      job: {
        id: legacyAppliedId,
        threadId: thread.id,
        mode: "send",
        status: "completed",
        createdAt: 1,
        startedAt: 1,
        audioDurationMs: 1000,
        estimatedTotalSeconds: 1,
        error: null,
        transcript: "old",
      },
      audioPath: join(config.stateDir, "voice", `${legacyAppliedId}.webm`),
      contentType: "audio/webm",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      applied: true,
      audioFingerprint: undefined,
      sendInput: { input: "old", images: [bigImage], clientMessageId: `voice:${legacyAppliedId}` },
    };
    voiceMap[legacyCancelledId] = {
      job: {
        id: legacyCancelledId,
        threadId: thread.id,
        mode: "steer",
        status: "failed",
        createdAt: 2,
        startedAt: 2,
        audioDurationMs: 1000,
        estimatedTotalSeconds: 1,
        error: "err",
      },
      audioPath: join(config.stateDir, "voice", `${legacyCancelledId}.webm`),
      contentType: "audio/webm",
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      cancelled: true,
      sendInput: {
        input: "cancelled",
        images: [bigImage],
        clientMessageId: `voice:${legacyCancelledId}`,
      },
    };
    uploadsMap[legacyUploadId] = legacyAppliedId;
  });

  const app = await buildApp(engine, { voice });
  const headers = { authorization: `Bearer ${config.token}` };

  // 1. PUT /draft?response=meta returns only { updatedAt } while persisting full draft
  const draftPayload = {
    input: "hello",
    images: [{ id: "img-1", name: "photo.png", url: bigImage }],
    annotations: [],
    goalMode: false,
  };
  const metaRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
    headers,
    payload: draftPayload,
  });
  expect(metaRes.statusCode).toBe(200);
  const metaBody = metaRes.json();
  expect(Object.keys(metaBody)).toEqual(["updatedAt"]);
  expect(typeof metaBody.updatedAt).toBe("number");
  expect(engine.detail(thread.id).draft?.images).toHaveLength(1);

  // Conflict check works alongside response=meta
  const conflictRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
    headers,
    payload: { ...draftPayload, input: "conflicting draft" },
  });
  expect(conflictRes.statusCode).toBe(409);

  // Without response=meta, full ThreadDraft is returned for backward compatibility
  const fullRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${metaBody.updatedAt}`,
    headers,
    payload: { ...draftPayload, input: "hello full" },
  });
  expect(fullRes.statusCode).toBe(200);
  expect(fullRes.json()).toMatchObject({
    input: "hello full",
    images: [{ id: "img-1", name: "photo.png", url: bigImage }],
    updatedAt: expect.any(Number),
  });
  const fullUpdatedAt = fullRes.json().updatedAt as number;

  // 2. Voice send with images: initialize() cleans legacy sendInput, apply() deletes sendInput and persists draft=null via saveThread
  const sendSpy = vi.spyOn(engine, "send").mockResolvedValue({
    id: randomUUID(),
    threadId: thread.id,
    text: "транскрипт hello full",
    status: "queued",
    createdAt: Date.now(),
    deliveryMode: "steer",
  });
  const saveThreadSpy = vi.spyOn(engine, "saveThread");
  const sendUploadId = `send-upload-${randomUUID()}`;
  const sendVoiceRes = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=steer&selectionStart=0&selectionEnd=0&draftUpdatedAt=${fullUpdatedAt}&clientUploadId=${sendUploadId}`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1500",
    },
    payload: legacyAudio,
  });
  expect(sendVoiceRes.statusCode).toBe(202);
  const sendJobId = sendVoiceRes.json().id as string;
  await vi.waitFor(() => expect(engine.data.voice?.[sendJobId]?.applied).toBe(true));
  expect(sendSpy).toHaveBeenCalledTimes(1);
  // Legacy records cleaned by initialize(), new applied record cleaned on apply()
  expect(engine.data.voice?.[legacyAppliedId]?.sendInput).toBeUndefined();
  expect(engine.data.voice?.[legacyCancelledId]?.sendInput).toBeUndefined();
  expect(engine.data.voice?.[sendJobId]?.sendInput).toBeUndefined();
  expect(engine.detail(thread.id).draft).toBeNull();
  expect(saveThreadSpy).toHaveBeenCalledWith(thread.id);

  // Deduplication still works after sendInput removal
  const dupRes = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=99999&clientUploadId=${sendUploadId}`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1500",
    },
    payload: legacyAudio,
  });
  expect(dupRes.statusCode).toBe(204);

  // 3. Verify cleared draft and cleaned sendInput are persisted in SQLite even after raw crash (no legacy export)
  await app.close();
  (engine as unknown as { stateStore?: { close(): void } }).stateStore?.close();

  const reloaded = new Engine(config, undefined, { pollRateLimits: false, pollModels: false });
  await reloaded.initialize();
  expect(reloaded.detail(thread.id).draft).toBeNull();
  expect(reloaded.data.voice?.[legacyAppliedId]?.sendInput).toBeUndefined();
  expect(reloaded.data.voice?.[legacyCancelledId]?.sendInput).toBeUndefined();
  expect(reloaded.data.voice?.[sendJobId]?.sendInput).toBeUndefined();

  // 4. Also verify mode=draft persists updated draft to SQLite via saveThread
  const app2 = await buildApp(reloaded, { voice });
  const draftVoiceRes = await app2.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=draft&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1200",
    },
    payload: Buffer.from("draft-voice-audio"),
  });
  expect(draftVoiceRes.statusCode).toBe(202);
  const draftJobId = draftVoiceRes.json().id as string;
  await vi.waitFor(() => expect(reloaded.data.voice?.[draftJobId]?.applied).toBe(true));
  expect(reloaded.detail(thread.id).draft?.input).toBe("транскрипт");
  await app2.close();
  (reloaded as unknown as { stateStore?: { close(): void } }).stateStore?.close();

  const reloadedAfterDraft = new Engine(config, undefined, {
    pollRateLimits: false,
    pollModels: false,
  });
  await reloadedAfterDraft.initialize();
  cleanups.push(() => reloadedAfterDraft.close());
  expect(reloadedAfterDraft.detail(thread.id).draft?.input).toBe("транскрипт");
});

it("avoids voice deadlock when send fails before queuing while still protecting queued/receipted deliveries", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-voice-deadlock-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  const engine = new Engine(config, undefined, { pollRateLimits: false, pollModels: false });
  await engine.initialize();
  cleanups.push(() => engine.close());
  const project = await engine.addProject(root, "VoiceDeadlock");
  const { thread } = await engine.createThread(project.id, "voice-deadlock-thread");
  const headers = { authorization: `Bearer ${config.token}` };
  const bigImage =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  const voice = new GeminiVoiceService({
    settings: {
      provider: "local",
      localUrl: "http://127.0.0.1:1/inference",
      refineLocal: false,
    },
  });
  vi.spyOn(voice, "transcribe").mockResolvedValue("распознанный текст");
  const app = await buildApp(engine, { voice });
  cleanups.push(() => app.close());

  // Save draft with an image before voice send
  const draftRes = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none`,
    headers: { ...headers, "content-type": "application/json" },
    payload: {
      input: "черновик",
      images: [{ id: "img-1", name: "photo.png", url: bigImage }],
      annotations: [],
      goalMode: false,
    },
  });
  expect(draftRes.statusCode).toBe(200);
  const draftUpdatedAt = draftRes.json().updatedAt as number;

  // 1. send() fails BEFORE putting message in receipts/queuedMessages/turns -> retry() still replays saved sendInput
  const sendSpy = vi.spyOn(engine, "send").mockRejectedValueOnce(new Error("Network offline"));
  const firstUpload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=${draftUpdatedAt}`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1200",
    },
    payload: Buffer.from("audio-1"),
  });
  expect(firstUpload.statusCode).toBe(202);
  const firstJobId = firstUpload.json().id as string;
  await vi.waitFor(() => expect(engine.data.voice?.[firstJobId]?.job.status).toBe("failed"));
  expect(engine.data.voice?.[firstJobId]?.sendInput).toMatchObject({
    images: [bigImage],
    clientMessageId: `voice:${firstJobId}`,
  });

  // Explicit retry replays saved sendInput (with image)
  sendSpy.mockResolvedValueOnce({
    id: `voice:${firstJobId}`,
    threadId: thread.id,
    text: "распознанный текст черновик",
    status: "queued",
    createdAt: Date.now(),
    deliveryMode: "steer",
  });
  const retryRes = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions/${firstJobId}/retry`,
    headers,
  });
  expect(retryRes.statusCode).toBe(200);
  await vi.waitFor(() => expect(engine.data.voice?.[firstJobId]?.applied).toBe(true));
  expect(sendSpy).toHaveBeenCalledTimes(2);
  expect(sendSpy.mock.calls[1]![1]).toMatchObject({
    images: [bigImage],
    clientMessageId: `voice:${firstJobId}`,
  });

  // 2. Failed job with sendInput NOT in queue/receipts/turns -> DELETE cancel() succeeds (no 409 deadlock)
  sendSpy.mockRejectedValueOnce(new Error("Router rebooting"));
  const secondUpload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-2"),
  });
  expect(secondUpload.statusCode).toBe(202);
  const secondJobId = secondUpload.json().id as string;
  await vi.waitFor(() => expect(engine.data.voice?.[secondJobId]?.job.status).toBe("failed"));
  expect(engine.data.voice?.[secondJobId]?.sendInput).toBeDefined();

  const cancelRes = await app.inject({
    method: "DELETE",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions`,
    headers,
  });
  expect(cancelRes.statusCode).toBe(200);
  expect(engine.data.voice?.[secondJobId]?.cancelled).toBe(true);
  expect(engine.data.voice?.[secondJobId]?.sendInput).toBeUndefined();

  // 3. Failed job with sendInput NOT in queue/receipts/turns -> new POST create() retires old failed job (no 409 deadlock)
  sendSpy.mockRejectedValueOnce(new Error("Router rebooting again"));
  const thirdUpload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-3"),
  });
  expect(thirdUpload.statusCode).toBe(202);
  const thirdJobId = thirdUpload.json().id as string;
  await vi.waitFor(() => expect(engine.data.voice?.[thirdJobId]?.job.status).toBe("failed"));
  expect(engine.data.voice?.[thirdJobId]?.sendInput).toBeDefined();

  sendSpy.mockResolvedValueOnce({
    id: "replacement-queued",
    threadId: thread.id,
    text: "распознанный текст",
    status: "queued",
    createdAt: Date.now(),
    deliveryMode: "steer",
  });
  const replacementUpload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-4"),
  });
  expect(replacementUpload.statusCode).toBe(202);
  const replacementJobId = replacementUpload.json().id as string;
  expect(engine.data.voice?.[thirdJobId]?.cancelled).toBe(true);
  expect(engine.data.voice?.[thirdJobId]?.sendInput).toBeUndefined();
  await vi.waitFor(() => expect(engine.data.voice?.[replacementJobId]?.applied).toBe(true));

  // 4. Failed job with sendInput THAT ACTUALLY reached queue/receipts -> cancel() and create() still protect with 409
  sendSpy.mockImplementationOnce(async (id, input) => {
    const stored = engine.data.threads[id]!;
    const msg = {
      id: input.clientMessageId!,
      threadId: id,
      text: input.input,
      status: "queued" as const,
      createdAt: Date.now(),
      deliveryMode: "steer" as const,
    };
    stored.receipts[input.clientMessageId!] = { fingerprint: "test", message: msg };
    stored.detail.queuedMessages.push(msg);
    throw new Error("Lost ack after enqueue");
  });
  const queuedUpload = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-5"),
  });
  expect(queuedUpload.statusCode).toBe(202);
  const queuedJobId = queuedUpload.json().id as string;
  await vi.waitFor(() => expect(engine.data.voice?.[queuedJobId]?.job.status).toBe("failed"));

  const blockedCancel = await app.inject({
    method: "DELETE",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions`,
    headers,
  });
  expect(blockedCancel.statusCode).toBe(409);
  expect(blockedCancel.json().error.message).toBe(
    "Voice input is already being queued; manage its message in the queue",
  );

  const blockedCreate = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-6"),
  });
  expect(blockedCreate.statusCode).toBe(409);
  expect(blockedCreate.json().error.message).toBe(
    "Retry or reconcile the previous voice delivery before creating another",
  );

  // 5. Restart initialize() reconciles a failed record whose clientMessageId is already delivered in turns
  const storedThread = engine.data.threads[thread.id]!;
  storedThread.detail.queuedMessages = [];
  storedThread.detail.turns.push({
    id: "turn-delivered",
    status: "completed",
    startedAt: Date.now(),
    completedAt: Date.now(),
    items: [
      {
        id: `voice:${queuedJobId}`,
        type: "userMessage",
        status: "completed",
        text: "распознанный текст",
        images: [],
        phase: null,
        timestamp: Date.now(),
      },
    ],
  });
  await engine.saveThread(thread.id);
  const appAfterRestart = await buildApp(engine, { voice });
  cleanups.push(() => appAfterRestart.close());
  await vi.waitFor(() => expect(engine.data.voice?.[queuedJobId]?.applied).toBe(true));
  expect(engine.data.voice?.[queuedJobId]?.job.status).toBe("completed");
  expect(engine.data.voice?.[queuedJobId]?.sendInput).toBeUndefined();
});

it("normalizes empty drafts to null, avoids false 409 on unchanged drafts, and accepts voice uploads with legacy empty drafts", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemininest-empty-draft-voice-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_AGY_BIN: "/bin/true",
    }),
    token: "t".repeat(48),
  };
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });

  const engine = new Engine(config, undefined, { pollRateLimits: false, pollModels: false });
  await engine.initialize();
  cleanups.push(() => engine.close());
  const project = await engine.addProject(root, "EmptyDraft");
  const { thread } = await engine.createThread(project.id, "empty-draft-thread");
  const transcribe = vi.fn(async () => "голосовое сообщение");
  const voice = new GeminiVoiceService({
    fetch: async () =>
      new Response(JSON.stringify({ text: "голосовое сообщение" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    settings: { refineLocal: false },
  });
  vi.spyOn(voice, "transcribe").mockImplementation(transcribe);
  const app = await buildApp(engine, { voice });
  cleanups.push(() => app.close());
  const headers = { authorization: `Bearer ${config.token}` };
  const emptyPayload = { input: "", images: [], annotations: [], goalMode: false };

  // 1. Saving empty draft on null returns null (meta and full) and keeps detail.draft === null
  const emptyMeta = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
    headers,
    payload: emptyPayload,
  });
  expect(emptyMeta.statusCode).toBe(200);
  expect(emptyMeta.json()).toBeNull();
  expect(engine.detail(thread.id).draft).toBeNull();

  const emptyFull = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=99999`,
    headers,
    payload: emptyPayload,
  });
  expect(emptyFull.statusCode).toBe(200);
  expect(emptyFull.json()).toBeNull();
  expect(engine.detail(thread.id).draft).toBeNull();

  // 2. Saving non-empty draft, then repeating identical content with stale expectedUpdatedAt keeps updatedAt without 409
  const nonEmptyPayload = { input: "hello", images: [], annotations: [], goalMode: false };
  const saved = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none`,
    headers,
    payload: nonEmptyPayload,
  });
  expect(saved.statusCode).toBe(200);
  const savedUpdatedAt = saved.json().updatedAt as number;

  const unchangedMeta = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
    headers,
    payload: { ...nonEmptyPayload, files: [], pasteBlocks: [], inlinePastes: [] },
  });
  expect(unchangedMeta.statusCode).toBe(200);
  expect(unchangedMeta.json()).toEqual({ updatedAt: savedUpdatedAt });

  const unchangedFull = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${savedUpdatedAt - 1}`,
    headers,
    payload: nonEmptyPayload,
  });
  expect(unchangedFull.statusCode).toBe(200);
  expect(unchangedFull.json().updatedAt).toBe(savedUpdatedAt);

  // 3. Real conflict with non-empty draft still returns 409 (both empty clear and different text)
  const conflictEmpty = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
    headers,
    payload: emptyPayload,
  });
  expect(conflictEmpty.statusCode).toBe(409);
  expect(conflictEmpty.json().error.code).toBe("draft_conflict");
  expect(engine.detail(thread.id).draft?.input).toBe("hello");

  const conflictDifferent = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${savedUpdatedAt - 1}`,
    headers,
    payload: { ...nonEmptyPayload, input: "other device" },
  });
  expect(conflictDifferent.statusCode).toBe(409);
  expect(conflictDifferent.json().error.code).toBe("draft_conflict");
  expect(engine.detail(thread.id).draft?.input).toBe("hello");

  // Voice upload with draftUpdatedAt=none still rejects when server draft is non-empty
  const voiceConflict = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-conflict"),
  });
  expect(voiceConflict.statusCode).toBe(409);
  expect(voiceConflict.json().error.code).toBe("draft_conflict");

  // Clearing non-empty draft with matching expectedUpdatedAt resets detail.draft to null
  const cleared = await app.inject({
    method: "PUT",
    url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${savedUpdatedAt}&response=meta`,
    headers,
    payload: emptyPayload,
  });
  expect(cleared.statusCode).toBe(200);
  expect(cleared.json()).toBeNull();
  expect(engine.detail(thread.id).draft).toBeNull();

  // 4. Legacy non-null empty draft on disk: POST /voice-transcriptions?draftUpdatedAt=none succeeds and clears draft to null
  const legacyDraft = { ...blankDraft(), updatedAt: 123456 };
  engine.thread(thread.id).detail.draft = legacyDraft;
  await engine.saveThread(thread.id);
  const sendSpy = vi.spyOn(engine, "send").mockResolvedValue({
    id: randomUUID(),
    threadId: thread.id,
    text: "голосовое сообщение",
    status: "queued",
    createdAt: Date.now(),
    deliveryMode: "steer",
  });
  const legacyVoiceRes = await app.inject({
    method: "POST",
    url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
    headers: {
      ...headers,
      "content-type": "audio/webm",
      "x-codexnest-audio-duration-ms": "1000",
    },
    payload: Buffer.from("audio-legacy-empty"),
  });
  expect(legacyVoiceRes.statusCode).toBe(202);
  const legacyJobId = legacyVoiceRes.json().id as string;
  expect(engine.data.voice?.[legacyJobId]?.draftUpdatedAt).toBe(123456);
  await vi.waitFor(() => expect(engine.data.voice?.[legacyJobId]?.applied).toBe(true));
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(engine.detail(thread.id).draft).toBeNull();
});
