import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import { KanbanService } from "@nest-apps/kanban";
import {
  BROWSER_EXTENSION_PROTOCOL,
  BROWSER_EXTENSION_PROTOCOL_VERSION,
  BROWSER_EXTENSION_WEBSOCKET_PATH,
  BROWSER_TOOL_NAMES,
  OPEN_BROWSER_EXTENSION_ORIGIN,
} from "@codexnest/protocol";
import { buildApp } from "./app";
import { blankDraft } from "./engine";
import { registerOpenKanban } from "./kanban";
import { cleanups, setup } from "./test-fixture";

const image = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
async function api() {
  const state = await setup();
  const app = await buildApp(state.engine);
  cleanups.push(() => app.close());
  return { ...state, app, headers: { authorization: `Bearer ${state.config.token}` } };
}

describe("common OpenNest features", () => {
  it("admits a native session message and keeps native subagents outside direct messaging", async () => {
    const { app, engine, thread, project, headers } = await api();
    const recipient = (await engine.createThread(project.id, "recipient")).thread;
    const child = (await engine.createThread(project.id, "native-child")).thread;
    // Imported OpenCode subagents are represented as flat conversations with ancestry.
    engine.thread(child.id).parentThreadId = thread.id;
    const send = (sender: string, target: string, callID: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/internal/tools",
        headers,
        payload: {
          sessionID: sender,
          messageID: "msg_test",
          callID,
          tool: "send_message",
          args: { session: target, message: "Уточни результат." },
        },
      });
    const accepted = await send(thread.id, recipient.id, "accepted");
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json()).toMatchObject({ status: "queued" });
    expect((await send(child.id, recipient.id, "rejected-sender")).statusCode).toBe(409);
    expect((await send(thread.id, child.id, "rejected-recipient")).statusCode).toBe(409);
  });
  it("publishes a worker completion from the native result and keeps its timestamp on idle replay", async () => {
    const { app, engine, native, project, headers, thread } = await api();
    expect(engine.summary(thread.id)).not.toHaveProperty("workerCompletionNotification");
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/workers/architect/sessions?projectId=${project.id}`,
      headers,
      payload: { creationId: randomUUID() },
    });
    expect(created.statusCode, created.body).toBe(200);
    const { threadId } = created.json<{ threadId: string }>();
    expect(engine.summary(threadId).workerCompletionNotification).toBeNull();
    await engine.send(threadId, { input: "Review the change", clientMessageId: "requested" });
    const turnId = native.prompts().at(-1)!.body.messageID;
    const completedAt = Date.now();
    native.messages.get(threadId)!.push({
      info: {
        id: "msg_result",
        sessionID: threadId,
        role: "assistant",
        parentID: turnId,
        time: { completed: completedAt },
        finish: "stop",
      },
      parts: [{ id: "part_result", type: "text", text: "Reviewed" }],
    });
    await engine.onNativeEvent({ type: "session.idle", properties: { sessionID: threadId } });
    await vi.waitFor(() =>
      expect(engine.summary(threadId).workerCompletionNotification).toEqual({
        id: turnId,
        completedAt,
      }),
    );
    await engine.onNativeEvent({
      type: "session.status",
      properties: { sessionID: threadId, status: { type: "idle" } },
    });
    expect(
      engine.snapshot().threads.find(({ id }) => id === threadId)?.workerCompletionNotification,
    ).toEqual({ id: turnId, completedAt });
  });

  it("accepts namespaced OpenRouter refinement model ids", async () => {
    const { app, headers } = await api();
    const response = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        language: "ru",
        refineLocal: true,
        refinementModel: "deepseek/deepseek-v4.1-flash-1017",
        openAiModel: "gpt-4o-transcribe",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      refinementModel: "deepseek/deepseek-v4.1-flash-1017",
    });
  });

  it("keeps uploads private and owned by one session, delivers file context and real image blocks", async () => {
    const { app, engine, native, thread, project, headers } = await api();
    const upload = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/attachments?name=notes.txt&mediaType=text%2Fplain`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("private document"),
    });
    expect(upload.statusCode).toBe(200);
    const file = upload.json();
    expect((await stat(file.path)).mode & 0o077).toBe(0);
    const other = (await engine.createThread(project.id, "other")).thread;
    const wrongOwner = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${other.id}/turns`,
      headers,
      payload: { input: "read", files: [file], clientMessageId: "wrong-owner" },
    });
    expect(wrongOwner.statusCode).toBe(400);
    expect(native.prompts()).toHaveLength(0);
    await engine.send(thread.id, {
      input: "Read the document and image",
      files: [file],
      images: [image],
      clientMessageId: "attachments",
    });
    expect(native.prompts()).toHaveLength(1);
    const parts = native.prompts()[0]!.body.parts;
    expect(parts[0].text).toContain(file.path);
    expect(parts[1]).toMatchObject({ type: "file", mime: "image/gif", url: image });
    const detail = await engine.refreshThread(thread.id);
    expect(detail.turns[0]?.items[0]).toMatchObject({
      type: "userMessage",
      text: "Read the document and image",
      images: [image],
      files: [{ name: "notes.txt", path: file.path }],
    });
    const deletion = await app.inject({
      method: "DELETE",
      url: `/api/v1/threads/${thread.id}/attachments/${file.id}`,
      headers,
    });
    expect(deletion.statusCode).toBe(409);
  });
  it("rejects incompatible model images before consuming a draft or admitting native work", async () => {
    const { engine, native, thread } = await api();
    native.supportsImages = false;
    await engine.refreshModels();
    engine.thread(thread.id).draft = { ...blankDraft(), input: "keep this draft" };
    const revision = engine.thread(thread.id).draft!.updatedAt;
    await expect(
      engine.send(thread.id, {
        input: "with image",
        images: [image],
        draftUpdatedAt: revision,
        clientMessageId: "incompatible",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(engine.thread(thread.id).draft?.input).toBe("keep this draft");
    expect(engine.detail(thread.id).queuedMessages).toHaveLength(0);
    expect(native.prompts()).toHaveLength(0);
  });
  it("publishes only explicit project files and refuses outside/symlink download escapes", async () => {
    const { engine, app, headers, project, scratch, thread } = await api();
    expect(engine.snapshot().capabilities.artifacts).toBe(true);
    const artifact = join(project.path, "result.md"),
      privateFile = join(scratch, "private.txt");
    await writeFile(artifact, "# Result\nDone");
    await writeFile(privateFile, "outside workspace");
    await symlink(privateFile, join(project.path, "escape.txt"));
    expect(
      (await app.inject({ url: `/api/v1/threads/${thread.id}/artifacts`, headers })).json()
        .artifacts,
    ).toHaveLength(0);
    await engine.publishArtifact(thread.id, { path: "result.md", label: "Result" });
    const listed = (
      await app.inject({ url: `/api/v1/threads/${thread.id}/artifacts`, headers })
    ).json();
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0].label).toBe("Result");
    await expect(engine.publishArtifact(thread.id, { path: "escape.txt" })).rejects.toMatchObject({
      statusCode: 403,
    });
    const denied = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "escape.txt" },
    });
    expect(denied.statusCode).toBe(403);
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "result.md" },
    });
    expect(created.statusCode).toBe(200);
    const download = await app.inject({ url: created.json().downloadUrl });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toBe("application/octet-stream");
    expect(download.body).toContain("# Result");
    expect((await app.inject({ url: "/api/v1/downloads/not-a-ticket" })).statusCode).toBe(404);

    // Missing file inside cwd returns 404, missing traversal returns 403, too-long returns 400.
    const missingInside = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "does-not-exist.png" },
    });
    expect(missingInside.statusCode).toBe(404);
    expect(missingInside.json()).toMatchObject({ error: { code: "not_found" } });

    const missingEscape = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "../does-not-exist.png" },
    });
    expect(missingEscape.statusCode).toBe(403);
    expect(missingEscape.json()).toMatchObject({ error: { code: "forbidden" } });

    const tooLong = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "a".repeat(300) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toMatchObject({ error: { code: "validation_failed" } });

    if (process.getuid?.() !== 0) {
      const unreadable = join(project.path, "locked.png");
      await writeFile(unreadable, "secret");
      await chmod(unreadable, 0o000);
      try {
        const deniedRead = await app.inject({
          method: "POST",
          url: `/api/v1/threads/${thread.id}/downloads`,
          headers,
          payload: { path: "locked.png" },
        });
        expect(deniedRead.statusCode).toBe(403);
        expect(deniedRead.json()).toMatchObject({ error: { code: "forbidden" } });
      } finally {
        await chmod(unreadable, 0o600);
      }
    }

    // Deleting file after ticket creation returns 404 on GET (not 500).
    const vanishing = join(project.path, "vanish.png");
    await writeFile(vanishing, "temp");
    const vanishTicket = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/downloads`,
      headers,
      payload: { path: "vanish.png" },
    });
    expect(vanishTicket.statusCode).toBe(200);
    await unlink(vanishing);
    const vanished = await app.inject({ url: vanishTicket.json().downloadUrl });
    expect(vanished.statusCode).toBe(404);
    expect(vanished.json()).toMatchObject({ error: { code: "not_found" } });
  });
  it("uses native skill discovery and scoped denial, then expands the enabled skill without altering displayed user text", async () => {
    const { app, engine, native, project, thread, headers } = await api();
    const location = join(project.path, ".agents", "skills", "review", "SKILL.md");
    await mkdir(join(project.path, ".agents", "skills", "review"), { recursive: true });
    await writeFile(location, "Review carefully");
    native.skills = [
      { name: "review", description: "Review code", location, content: "Review carefully" },
    ];
    const catalog = await app.inject({
      url: `/api/v1/skills?cwd=${encodeURIComponent(project.path)}`,
      headers,
    });
    expect(catalog.json().skills[0]).toMatchObject({
      name: "review",
      path: location,
      enabled: true,
    });
    const disabled = await app.inject({
      method: "PUT",
      url: "/api/v1/skills/config",
      headers,
      payload: { cwd: project.path, path: location, enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(
      native.calls.filter((call) => call.method === "PATCH").at(-1)?.body.permission,
    ).toContainEqual({ permission: "skill", pattern: "review", action: "deny" });
    await engine.send(thread.id, { input: "/review my changes", clientMessageId: "skill-message" });
    expect(native.prompts()).toHaveLength(0);
    expect(engine.detail(thread.id).queuedMessages[0]?.deliveryError?.retryable).toBe(true);
    await app.inject({
      method: "PUT",
      url: "/api/v1/skills/config",
      headers,
      payload: { cwd: project.path, path: location, enabled: true },
    });
    await engine.sendQueued(thread.id, "skill-message");
    expect(native.prompts()[0]?.body.parts[0].text).toContain("Review carefully");
    expect((await engine.refreshThread(thread.id)).turns[0]?.items[0]).toMatchObject({
      text: "/review my changes",
    });
  });

  it("provides built-in grilling in OpenCode mode, respects overrides, and defers to native grilling", async () => {
    const { app, engine, native, project, thread, headers } = await api();
    native.skills = [];

    const catalog = await app.inject({
      url: `/api/v1/skills?cwd=${encodeURIComponent(project.path)}`,
      headers,
    });
    expect(catalog.statusCode).toBe(200);
    const builtin = catalog
      .json()
      .skills.find((item: { name: string }) => item.name === "grilling");
    expect(builtin).toMatchObject({
      name: "grilling",
      displayName: "Grilling",
      scope: "system",
      enabled: true,
    });

    // Disabling built-in grilling blocks /grilling and sends skill deny permission
    const disabled = await app.inject({
      method: "PUT",
      url: "/api/v1/skills/config",
      headers,
      payload: { cwd: project.path, path: builtin.path, enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(
      native.calls.filter((call) => call.method === "PATCH").at(-1)?.body.permission,
    ).toContainEqual({ permission: "skill", pattern: "grilling", action: "deny" });
    await engine.send(thread.id, {
      input: "/grilling blocked",
      clientMessageId: "builtin-grilling-1",
    });
    expect(native.prompts()).toHaveLength(0);
    expect(engine.detail(thread.id).queuedMessages[0]?.deliveryError?.retryable).toBe(true);

    // Re-enabling built-in grilling expands /grilling in prompt_async while displayed text stays clean
    const reenabled = await app.inject({
      method: "PUT",
      url: "/api/v1/skills/config",
      headers,
      payload: { cwd: project.path, path: builtin.path, enabled: true },
    });
    expect(reenabled.statusCode).toBe(200);
    await engine.sendQueued(thread.id, "builtin-grilling-1");
    expect(native.prompts()[0]?.body.parts[0].text).toContain('<skill name="grilling"');
    expect(native.prompts()[0]?.body.parts[0].text).toContain("design tree");
    expect((await engine.refreshThread(thread.id)).turns[0]?.items[0]).toMatchObject({
      text: "/grilling blocked",
    });

    // Native grilling takes priority over built-in grilling
    const nativeLocation = join(project.path, ".agents", "skills", "grilling", "SKILL.md");
    native.skills = [
      {
        name: "grilling",
        description: "Project grilling",
        location: nativeLocation,
        content: "Project grilling instructions",
      },
    ];
    const overridden = await app.inject({
      url: `/api/v1/skills?cwd=${encodeURIComponent(project.path)}`,
      headers,
    });
    const grillingItems = overridden
      .json()
      .skills.filter((item: { name: string }) => item.name === "grilling");
    expect(grillingItems).toHaveLength(1);
    expect(grillingItems[0]).toMatchObject({
      name: "grilling",
      scope: "repo",
      path: nativeLocation,
      description: "Project grilling",
      enabled: true,
    });
  });
  it("creates only one exact native fork for concurrent retries and keeps the source history untouched", async () => {
    const { app, engine, native, thread, headers } = await api();
    native.messages.set(thread.id, [
      {
        info: { id: "u1", role: "user", time: { created: 1 } },
        parts: [{ id: "request", type: "text", text: "Question" }],
      },
      {
        info: {
          id: "a1",
          role: "assistant",
          parentID: "u1",
          finish: "stop",
          time: { created: 2, completed: 3 },
        },
        parts: [{ id: "answer", type: "text", text: "Answer" }],
      },
    ]);
    const before = JSON.stringify(native.messages.get(thread.id));
    const payload = {
      operationId: "fork-one",
      lastTurnId: "u1",
      agentMessageId: "answer",
      mode: "exact",
    };
    const [first, duplicate] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/fork-operations`,
        headers,
        payload,
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/threads/${thread.id}/fork-operations`,
        headers,
        payload,
      }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(duplicate.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(engine.data.forkOperations?.["fork-one"]?.summary.status).toBe("ready"),
    );
    expect(native.calls.filter((call) => call.path.endsWith("/fork"))).toHaveLength(1);
    expect(JSON.stringify(native.messages.get(thread.id))).toBe(before);
    const target = engine.data.forkOperations!["fork-one"]!.summary.targetThreadId!;
    expect(
      (await engine.refreshThread(target)).turns[0]?.items.some(
        (item) => item.type === "agentMessage" && item.text === "Answer",
      ),
    ).toBe(true);
    const conflict = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/fork-operations`,
      headers,
      payload: { ...payload, mode: "compressed" },
    });
    expect(conflict.statusCode).toBe(409);
  });
  it("transcribes into a durable draft once and keeps shared board routes functional", async () => {
    const { app, engine, project, thread, headers } = await api();
    let transcriptions = 0;
    const stt = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk; /* consume recorded audio */
      }
      transcriptions++;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ text: "Распознанный голос" }));
    });
    await new Promise<void>((resolve) => stt.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => stt.close(() => resolve())));
    const speechUrl = `http://127.0.0.1:${(stt.address() as { port: number }).port}/inference`;
    const configured = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: speechUrl,
        language: "ru",
        refineLocal: false,
        refinementModel: "default",
        openAiModel: "gpt-4o-transcribe",
      },
    });
    expect(configured.statusCode).toBe(200);
    engine.thread(thread.id).draft = blankDraft();
    await engine.save();
    const revision = engine.thread(thread.id).draft!.updatedAt;
    const recording = {
      method: "POST" as const,
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=draft&selectionStart=0&selectionEnd=0&draftUpdatedAt=${revision}&clientUploadId=voice-once`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("recorded-audio-fixture"),
    };
    const created = await app.inject(recording);
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({
      id: expect.any(String),
      threadId: thread.id,
      status: expect.stringMatching(/^(queued|transcribing)$/),
      mode: "draft",
    });
    expect(created.json()).not.toHaveProperty("job");
    await vi.waitFor(() =>
      expect(engine.thread(thread.id).draft?.input).toBe("Распознанный голос"),
    );
    const duplicate = await app.inject(recording);
    expect(duplicate.statusCode).toBe(204);
    expect(duplicate.body).toBe("");
    expect(transcriptions).toBe(1);

    // Retry with same audio and clientUploadId after mode/draft/selection change (steer -> send)
    const sendSpy = vi.spyOn(engine, "send").mockResolvedValue({
      id: "queued-voice-msg",
      threadId: thread.id,
      text: "Распознанный голос",
      status: "queued",
      createdAt: Date.now(),
      deliveryMode: "steer",
    });
    const steerRevision = engine.thread(thread.id).draft!.updatedAt;
    const steerAudio = Buffer.from("recorded-steer-audio");
    const steerCreated = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=steer&selectionStart=0&selectionEnd=5&draftUpdatedAt=${steerRevision}&clientUploadId=voice-steer-once`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: steerAudio,
    });
    expect(steerCreated.statusCode).toBe(202);
    const steerJob = steerCreated.json();
    expect(steerJob).toMatchObject({
      id: expect.any(String),
      threadId: thread.id,
      status: expect.stringMatching(/^(queued|transcribing)$/),
      mode: "steer",
    });
    expect(steerJob).not.toHaveProperty("job");
    await vi.waitFor(() => expect(engine.data.voice?.[steerJob.id]?.applied).toBe(true));
    expect(transcriptions).toBe(2);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    const retryUrl = `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=2&selectionEnd=4&draftUpdatedAt=999999&clientUploadId=voice-steer-once`;
    const steerRepeated = await app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: steerAudio,
    });
    expect(steerRepeated.statusCode).toBe(204);
    expect(steerRepeated.body).toBe("");
    expect(transcriptions).toBe(2);

    // Legacy record without audioFingerprint still deduplicates via legacy fingerprint
    await engine.mutateVoice((voiceMap) => {
      delete voiceMap[steerJob.id]!.audioFingerprint;
    });
    const legacyRepeated = await app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: steerAudio,
    });
    expect(legacyRepeated.statusCode).toBe(204);
    expect(legacyRepeated.body).toBe("");
    expect(transcriptions).toBe(2);

    // Different audio with the same clientUploadId returns 409
    const differentAudio = await app.inject({
      method: "POST",
      url: retryUrl,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1500",
      },
      payload: Buffer.from("different-open-audio"),
    });
    expect(differentAudio.statusCode).toBe(409);
    expect(differentAudio.body).toContain("Voice upload ID was reused for a different recording");
    sendSpy.mockRestore();
    engine.data.taskDefaults.classifyTasks = false;
    await engine.save();
    const board = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/kanban/cards`,
      headers,
      payload: { description: "Задача на доске", clientCreationId: "card-once" },
    });
    expect(board.statusCode).toBe(200);
    expect(board.json().cards[0]).toMatchObject({
      title: "Задача на доске",
      description: "Задача на доске",
    });
  });
  it("binds the actual extension protocol and delivers tools only through that session's binding", async () => {
    const { app, engine, thread, project, config, headers } = await api();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address() as { port: number };
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/threads/${thread.id}`,
          headers,
          payload: { browserEnabled: true },
        })
      ).statusCode,
    ).toBe(200);
    const socket = new WebSocket(
      `ws://127.0.0.1:${address.port}${BROWSER_EXTENSION_WEBSOCKET_PATH}`,
      { headers: { origin: OPEN_BROWSER_EXTENSION_ORIGIN } },
    );
    cleanups.push(async () => {
      socket.terminate();
    });
    const frames: any[] = [];
    socket.on("message", (message) => frames.push(JSON.parse(message.toString())));
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(
      JSON.stringify({
        type: "client.hello",
        protocol: BROWSER_EXTENSION_PROTOCOL,
        version: BROWSER_EXTENSION_PROTOCOL_VERSION,
        token: config.token,
        instanceId: "open-browser-fixture",
        extensionVersion: "0.1.9",
        browser: { name: "chrome", version: "128" },
        capabilities: {
          tools: BROWSER_TOOL_NAMES,
          maxProjectFileBytes: 100 * 1024 * 1024,
          screenshots: ["image/png", "image/jpeg"],
        },
        bindings: [],
      }),
    );
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.type === "server.hello")).toBe(true),
    );
    socket.send(
      JSON.stringify({
        type: "session.request",
        requestId: "attach",
        target: { kind: "existing", threadId: thread.id },
        tab: {
          id: 101,
          windowId: 1,
          groupId: -1,
          active: true,
          title: "Fixture",
          url: "https://example.test",
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        frames.some((frame) => frame.type === "session.result" && frame.action === "attached"),
      ).toBe(true),
    );
    socket.send(
      JSON.stringify({
        type: "binding.updated",
        binding: {
          threadId: thread.id,
          projectId: project.id,
          title: "Fixture",
          groupId: 1,
          tabIds: [101],
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
    await vi.waitFor(() => expect(engine.summary(thread.id).browserStatus).toBe("connected"));
    const result = engine.invokeBrowserTool(thread.id, "get_page_text", { tabId: 101 });
    await vi.waitFor(() => expect(frames.some((frame) => frame.type === "tool.call")).toBe(true));
    const call = frames.find((frame) => frame.type === "tool.call");
    socket.send(
      JSON.stringify({
        type: "tool.result",
        requestId: call.requestId,
        result: { content: [{ type: "text", text: "The bound page" }] },
      }),
    );
    expect(await result).toEqual({ content: [{ type: "text", text: "The bound page" }] });
    expect(() => engine.invokeBrowserTool("missing", "get_page_text", {})).toThrow(
      "Thread not found",
    );
    expect(await readFile(join(config.stateDir, "ui.json"), "utf8")).not.toContain(config.token);
  });

  it("starts cleanly and serves health and Kanban routes when fs.watch fails with EMFILE", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const watchSpy = vi.spyOn(fs, "watch").mockImplementation((() => {
      throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
    }) as typeof fs.watch);
    try {
      const { app, project, headers } = await api();
      await app.ready();
      expect((await app.inject({ url: "/api/v1/health", headers })).statusCode).toBe(200);
      const board = await app.inject({
        url: `/api/v1/projects/${project.id}/kanban`,
        headers,
      });
      expect(board.statusCode).toBe(200);
      expect(board.json()).toMatchObject({ cards: [] });
      expect(
        stderrSpy.mock.calls.some(([chunk]) =>
          String(chunk).includes(
            "OpenNest: Kanban file watchers degraded to polling fallback (EMFILE)",
          ),
        ),
      ).toBe(true);
    } finally {
      watchSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  it("migrates legacy private OpenNest Kanban boards into KANBAN_DATA_DIR once and shares the board", async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), "open-shared-kanban-"));
    cleanups.push(async () => {
      vi.unstubAllEnvs();
      await rm(sharedDir, { recursive: true, force: true });
    });
    vi.stubEnv("KANBAN_DATA_DIR", sharedDir);

    const state = await setup();
    const sharedPeer = new KanbanService({
      provider: "codex",
      dataDir: sharedDir,
      classifies: () => false,
      adapter: {
        launch: async () => ({ threadId: "codex-thread" }),
        resume: async () => undefined,
      },
    });
    await sharedPeer.store.initialize();
    await sharedPeer.createCard(state.project.path, {
      description: "Existing CodexNest card",
      clientCreationId: randomUUID(),
    });

    const privateLegacy = new KanbanService({
      provider: "open",
      dataDir: join(state.config.stateDir, "kanban"),
      classifies: () => false,
      adapter: {
        launch: async () => ({ threadId: state.thread.id }),
        resume: async () => undefined,
      },
    });
    await privateLegacy.store.initialize();
    await privateLegacy.createStage(state.project.path, { name: "Legacy Open Stage" });
    await privateLegacy.createCard(state.project.path, {
      description: "Legacy OpenNest card",
      clientCreationId: randomUUID(),
      images: [{ name: "pixel.gif", url: image }],
    });

    const app1 = await buildApp(state.engine);
    cleanups.push(() => app1.close());
    await app1.ready();
    const headers = { authorization: `Bearer ${state.config.token}` };
    const first = await app1.inject({
      url: `/api/v1/projects/${state.project.id}/kanban`,
      headers,
    });
    expect(first.statusCode).toBe(200);
    const firstBoard = first.json();
    expect(firstBoard.cards.map((card: { title: string }) => card.title).sort()).toEqual([
      "Existing CodexNest card",
      "Legacy OpenNest card",
    ]);
    expect(
      firstBoard.stages.some((stage: { name: string }) => stage.name === "Legacy Open Stage"),
    ).toBe(true);
    const migratedCard = firstBoard.cards.find(
      (card: { title: string }) => card.title === "Legacy OpenNest card",
    );
    const migratedImg = await app1.inject({
      url: `/api/v1/projects/${state.project.id}/kanban/cards/${migratedCard.id}/image`,
      headers,
    });
    expect(migratedImg.statusCode).toBe(200);
    expect(migratedImg.json().url).toBe(image);

    // Repeated startup is idempotent and does not duplicate cards or bump revision.
    await app1.close();
    const app2 = await buildApp(state.engine);
    cleanups.push(() => app2.close());
    await app2.ready();
    const second = await app2.inject({
      url: `/api/v1/projects/${state.project.id}/kanban`,
      headers,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().revision).toBe(firstBoard.revision);
    expect(second.json().cards).toHaveLength(2);
  });

  it("supports scheduled tasks REST API, internal plugin tools, and scheduledRun ThreadSummary", async () => {
    const { app, engine, thread, project, headers } = await api();
    await app.ready();

    // Propose a task through OpenCode internal tool bridge
    const proposeRes = await app.inject({
      method: "POST",
      url: "/api/v1/internal/tools",
      headers,
      payload: {
        sessionID: thread.id,
        messageID: "msg_sched_1",
        callID: "call_sched_1",
        tool: "schedule_propose_create",
        args: {
          name: "OpenNest daily scan",
          prompt: "Inspect repo status",
          schedule: { kind: "interval", everyMinutes: 60 },
        },
      },
    });
    expect(proposeRes.statusCode, proposeRes.body).toBe(200);
    const { proposalId, approvalUrl } = proposeRes.json<{
      proposalId: string;
      approvalUrl: string;
    }>();
    expect(approvalUrl).toBe(`/schedules?proposal=${proposalId}`);

    // Approve via REST
    const approveRes = await app.inject({
      method: "POST",
      url: `/api/v1/schedules/proposals/${proposalId}/approve`,
      headers,
      payload: {},
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);
    const task = approveRes.json<{ task: { id: string; name: string } }>().task;

    // Run manually via REST
    const runRes = await app.inject({
      method: "POST",
      url: `/api/v1/schedules/${task.id}/run`,
      headers,
    });
    expect(runRes.statusCode, runRes.body).toBe(200);
    const run = runRes.json<{ runs: Array<{ id: string; threadId: string }> }>().runs[0]!;
    expect(engine.summary(run.threadId).scheduledRun).toEqual({
      scheduleId: task.id,
      scheduleName: "OpenNest daily scan",
      runId: run.id,
    });

    // Kanban board remains empty
    const board = await app.inject({
      url: `/api/v1/projects/${project.id}/kanban`,
      headers,
    });
    expect(board.json().cards).toEqual([]);

    // Update memory directly via internal tool from the scheduled run session
    const memRes = await app.inject({
      method: "POST",
      url: "/api/v1/internal/tools",
      headers,
      payload: {
        sessionID: run.threadId,
        messageID: "msg_sched_2",
        callID: "call_sched_2",
        tool: "schedule_memory_update",
        args: { mode: "replace", content: "Saved from OpenNest tool" },
      },
    });
    expect(memRes.statusCode, memRes.body).toBe(200);
    expect(memRes.json()).toMatchObject({ ok: true, scheduleId: task.id });

    const fetched = await app.inject({ url: `/api/v1/schedules/${task.id}`, headers });
    expect(fetched.json().memory).toBe("Saved from OpenNest tool");

    // Self-schedule into current session with delayMinutes via internal tool -> no confirmation
    const selfRes = await app.inject({
      method: "POST",
      url: "/api/v1/internal/tools",
      headers,
      payload: {
        sessionID: thread.id,
        messageID: "msg_sched_3",
        callID: "call_sched_3",
        tool: "schedule_self_create",
        args: {
          name: "OpenNest self follow-up",
          prompt: "Check build again",
          schedule: { kind: "once", delayMinutes: 45 },
        },
      },
    });
    expect(selfRes.statusCode, selfRes.body).toBe(200);
    const selfTask = selfRes.json<{
      created: boolean;
      task: { id: string; assignee: { kind: string; threadId: string } };
    }>().task;
    expect(selfTask.assignee).toMatchObject({ kind: "existing_session", threadId: thread.id });

    // Archive target session, trigger run -> automatically unarchives and delivers to existing session
    await engine.patchThread(thread.id, { archived: true });
    expect(engine.summary(thread.id).archived).toBe(true);

    const listAll = await app.inject({ url: "/api/v1/schedules", headers });
    expect(listAll.statusCode).toBe(200);
    const listBody = listAll.json<{
      sessions: Array<{ id: string; archived: boolean }>;
      tasks: Array<{ id: string; assigneeSessionUrl?: string }>;
    }>();
    expect(listBody.sessions.find((s) => s.id === thread.id)?.archived).toBe(true);
    expect(listBody.tasks.find((t) => t.id === selfTask.id)?.assigneeSessionUrl).toBe(
      `/threads/${encodeURIComponent(thread.id)}`,
    );

    const existingRan = await app.inject({
      method: "POST",
      url: `/api/v1/schedules/${selfTask.id}/run`,
      headers,
    });
    expect(existingRan.statusCode, existingRan.body).toBe(200);
    expect(engine.summary(thread.id).archived).toBe(false);
    expect(existingRan.json().runs[0].threadId).toBe(thread.id);

    // Pause and delete self-owned task directly without confirmation
    const updRes = await app.inject({
      method: "POST",
      url: "/api/v1/internal/tools",
      headers,
      payload: {
        sessionID: thread.id,
        messageID: "msg_sched_4",
        callID: "call_sched_4",
        tool: "schedule_self_update",
        args: { scheduleId: selfTask.id, enabled: false },
      },
    });
    expect(updRes.statusCode, updRes.body).toBe(200);
    expect(updRes.json()).toMatchObject({ updated: true, task: { enabled: false } });

    const delRes = await app.inject({
      method: "POST",
      url: "/api/v1/internal/tools",
      headers,
      payload: {
        sessionID: thread.id,
        messageID: "msg_sched_5",
        callID: "call_sched_5",
        tool: "schedule_self_delete",
        args: { scheduleId: selfTask.id },
      },
    });
    expect(delRes.statusCode, delRes.body).toBe(200);
    expect(delRes.json()).toEqual({ deleted: true, scheduleId: selfTask.id });
  });

  it("supports PUT /api/v1/threads/:id/draft?response=meta and cleans sendInput on finalized voice jobs", async () => {
    const state = await setup();
    const { engine, thread } = state;
    const headers = { authorization: `Bearer ${state.config.token}` };

    // Seed legacy applied & cancelled voice records with sendInput BEFORE buildApp() runs OpenVoiceJobs.initialize().
    const legacyAppliedId = randomUUID();
    const legacyCancelledId = randomUUID();
    await engine.mutateVoice((voiceMap) => {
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
        audioPath: join(engine.config.stateDir, "voice", `${legacyAppliedId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        applied: true,
        sendInput: { input: "old", images: [image], clientMessageId: `voice:${legacyAppliedId}` },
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
        audioPath: join(engine.config.stateDir, "voice", `${legacyCancelledId}.webm`),
        contentType: "audio/webm",
        selectionStart: 0,
        selectionEnd: 0,
        draftUpdatedAt: null,
        cancelled: true,
        sendInput: {
          input: "cancelled",
          images: [image],
          clientMessageId: `voice:${legacyCancelledId}`,
        },
      };
    });

    const app = await buildApp(engine);
    cleanups.push(() => app.close());

    const stt = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ text: "Голос отправлен" }));
    });
    await new Promise<void>((resolve) => stt.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => stt.close(() => resolve())));
    const speechUrl = `http://127.0.0.1:${(stt.address() as { port: number }).port}/inference`;
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: speechUrl,
        language: "ru",
        refineLocal: false,
        refinementModel: "default",
        openAiModel: "gpt-4o-transcribe",
      },
    });

    // 1. PUT /draft?response=meta returns only { updatedAt } while saving full draft
    const draftPayload = {
      input: "open draft",
      images: [{ id: "img-open", name: "shot.png", url: image }],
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
    expect(Object.keys(metaRes.json())).toEqual(["updatedAt"]);
    const updatedAt = metaRes.json().updatedAt as number;
    expect(engine.thread(thread.id).draft?.images).toHaveLength(1);

    const conflictRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
      headers,
      payload: { ...draftPayload, input: "conflicting draft" },
    });
    expect(conflictRes.statusCode).toBe(409);

    const fullRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${updatedAt}`,
      headers,
      payload: { ...draftPayload, input: "open full" },
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json()).toMatchObject({
      input: "open full",
      images: [{ id: "img-open", name: "shot.png", url: image }],
    });
    const fullUpdatedAt = fullRes.json().updatedAt as number;

    // 2. Trigger voice upload -> initialize() cleaned legacy sendInput & apply() cleans new sendInput
    vi.spyOn(engine, "send").mockResolvedValue({
      id: "queued-open-voice",
      threadId: thread.id,
      text: "Голос отправлен open full",
      status: "queued",
      createdAt: Date.now(),
      deliveryMode: "steer",
    });
    const uploadId = `open-upload-${randomUUID()}`;
    const audio = Buffer.from("open-voice-audio");
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=steer&selectionStart=0&selectionEnd=0&draftUpdatedAt=${fullUpdatedAt}&clientUploadId=${uploadId}`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1200",
      },
      payload: audio,
    });
    expect(created.statusCode).toBe(202);
    const jobId = created.json().id as string;
    await vi.waitFor(() => expect(engine.data.voice?.[jobId]?.applied).toBe(true));

    expect(engine.data.voice?.[legacyAppliedId]?.sendInput).toBeUndefined();
    expect(engine.data.voice?.[legacyCancelledId]?.sendInput).toBeUndefined();
    expect(engine.data.voice?.[jobId]?.sendInput).toBeUndefined();
    expect(engine.thread(thread.id).draft).toBeNull();

    // Deduplication by uploadId/audioFingerprint still works after sendInput removal
    const dup = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=9999&clientUploadId=${uploadId}`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1200",
      },
      payload: audio,
    });
    expect(dup.statusCode).toBe(204);
  });

  it("avoids voice deadlock when send fails before queuing while still protecting queued/receipted deliveries", async () => {
    const state = await setup();
    const { engine, thread } = state;
    const headers = { authorization: `Bearer ${state.config.token}` };
    const app = await buildApp(engine);
    cleanups.push(() => app.close());

    const stt = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ text: "Голос распознан" }));
    });
    await new Promise<void>((resolve) => stt.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => stt.close(() => resolve())));
    const speechUrl = `http://127.0.0.1:${(stt.address() as { port: number }).port}/inference`;
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: speechUrl,
        language: "ru",
        refineLocal: false,
        refinementModel: "default",
        openAiModel: "gpt-4o-transcribe",
      },
    });

    // Save draft with an image before voice send
    const draftRes = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none`,
      headers,
      payload: {
        input: "черновик",
        images: [{ id: "img-open", name: "shot.png", url: image }],
        annotations: [],
        goalMode: false,
      },
    });
    expect(draftRes.statusCode).toBe(200);
    const draftUpdatedAt = draftRes.json().updatedAt as number;

    // 1. send() fails BEFORE adding to receipts/queue -> retry() replays saved sendInput (with image)
    const sendSpy = vi.spyOn(engine, "send").mockRejectedValueOnce(new Error("Network offline"));
    const first = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=${draftUpdatedAt}`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1200",
      },
      payload: Buffer.from("open-audio-1"),
    });
    expect(first.statusCode).toBe(202);
    const firstJobId = first.json().id as string;
    await vi.waitFor(() => expect(engine.data.voice?.[firstJobId]?.job.status).toBe("failed"));
    expect(engine.data.voice?.[firstJobId]?.sendInput).toMatchObject({
      images: [image],
      clientMessageId: `voice:${firstJobId}`,
    });

    sendSpy.mockResolvedValueOnce({
      id: `voice:${firstJobId}`,
      threadId: thread.id,
      text: "Голос распознан черновик",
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
      images: [image],
      clientMessageId: `voice:${firstJobId}`,
    });

    // 2. Failed job with sendInput NOT in queue/receipts -> DELETE cancel() succeeds (no 409 deadlock)
    sendSpy.mockRejectedValueOnce(new Error("Router rebooting"));
    const second = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("open-audio-2"),
    });
    expect(second.statusCode).toBe(202);
    const secondJobId = second.json().id as string;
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

    // 3. Failed job with sendInput NOT in queue/receipts -> new POST create() retires it (no 409 deadlock)
    sendSpy.mockRejectedValueOnce(new Error("Router rebooting again"));
    const third = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("open-audio-3"),
    });
    expect(third.statusCode).toBe(202);
    const thirdJobId = third.json().id as string;
    await vi.waitFor(() => expect(engine.data.voice?.[thirdJobId]?.job.status).toBe("failed"));
    expect(engine.data.voice?.[thirdJobId]?.sendInput).toBeDefined();

    sendSpy.mockResolvedValueOnce({
      id: "open-replacement",
      threadId: thread.id,
      text: "Голос распознан",
      status: "queued",
      createdAt: Date.now(),
      deliveryMode: "steer",
    });
    const replacement = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("open-audio-4"),
    });
    expect(replacement.statusCode).toBe(202);
    const replacementJobId = replacement.json().id as string;
    expect(engine.data.voice?.[thirdJobId]?.cancelled).toBe(true);
    expect(engine.data.voice?.[thirdJobId]?.sendInput).toBeUndefined();
    await vi.waitFor(() => expect(engine.data.voice?.[replacementJobId]?.applied).toBe(true));

    // 4. Failed job with sendInput THAT ACTUALLY reached queue/receipts -> cancel() and create() return 409
    sendSpy.mockImplementationOnce(async (id, input) => {
      const stored = engine.thread(id);
      const msg = {
        id: input.clientMessageId!,
        threadId: id,
        text: input.input,
        status: "queued" as const,
        createdAt: Date.now(),
      };
      stored.receipts[input.clientMessageId!] = {
        fingerprint: "test",
        nativeMessageId: "msg_native_voice",
        status: "prepared",
        message: msg,
      };
      stored.queue.push(msg);
      throw new Error("Lost ack after enqueue");
    });
    const queued = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("open-audio-5"),
    });
    expect(queued.statusCode).toBe(202);
    const queuedJobId = queued.json().id as string;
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
      payload: Buffer.from("open-audio-6"),
    });
    expect(blockedCreate.statusCode).toBe(409);
    expect(blockedCreate.json().error.message).toBe(
      "Retry or reconcile the previous voice delivery before creating another",
    );

    // 5. Restart initialize() reconciles a failed record whose receipt was already accepted
    const storedThread = engine.thread(thread.id);
    storedThread.queue = [];
    storedThread.receipts[`voice:${queuedJobId}`]!.status = "accepted";
    await engine.save();
    const appAfterRestart = await buildApp(engine);
    cleanups.push(() => appAfterRestart.close());
    await vi.waitFor(() => expect(engine.data.voice?.[queuedJobId]?.applied).toBe(true));
    expect(engine.data.voice?.[queuedJobId]?.job.status).toBe("completed");
    expect(engine.data.voice?.[queuedJobId]?.sendInput).toBeUndefined();
  });

  it("normalizes empty drafts to null, avoids false 409 on unchanged drafts, and accepts voice uploads with legacy empty drafts", async () => {
    const { app, engine, thread, headers } = await api();
    const stt = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ text: "Голос без конфликта" }));
    });
    await new Promise<void>((resolve) => stt.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => stt.close(() => resolve())));
    const speechUrl = `http://127.0.0.1:${(stt.address() as { port: number }).port}/inference`;
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/transcription",
      headers,
      payload: {
        provider: "local",
        localUrl: speechUrl,
        language: "ru",
        refineLocal: false,
        refinementModel: "default",
        openAiModel: "gpt-4o-transcribe",
      },
    });

    const emptyPayload = { input: "", images: [], annotations: [], goalMode: false };

    // 1. Saving empty draft returns null and keeps thread.draft === null
    const emptyMeta = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
      headers,
      payload: emptyPayload,
    });
    expect(emptyMeta.statusCode).toBe(200);
    expect(emptyMeta.json()).toBeNull();
    expect(engine.thread(thread.id).draft).toBeNull();

    const emptyStale = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=99999`,
      headers,
      payload: emptyPayload,
    });
    expect(emptyStale.statusCode).toBe(200);
    expect(emptyStale.json()).toBeNull();
    expect(engine.thread(thread.id).draft).toBeNull();

    // 2. Repeating identical non-empty draft keeps updatedAt without 409
    const nonEmptyPayload = { input: "open hello", images: [], annotations: [], goalMode: false };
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

    // 3. Real conflict with non-empty draft still returns 409
    const conflictEmpty = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=none&response=meta`,
      headers,
      payload: emptyPayload,
    });
    expect(conflictEmpty.statusCode).toBe(409);
    expect(conflictEmpty.json().error.code).toBe("draft_conflict");
    expect(engine.thread(thread.id).draft?.input).toBe("open hello");

    const conflictDifferent = await app.inject({
      method: "PUT",
      url: `/api/v1/threads/${thread.id}/draft?expectedUpdatedAt=${savedUpdatedAt - 1}`,
      headers,
      payload: { ...nonEmptyPayload, input: "other device" },
    });
    expect(conflictDifferent.statusCode).toBe(409);
    expect(conflictDifferent.json().error.code).toBe("draft_conflict");
    expect(engine.thread(thread.id).draft?.input).toBe("open hello");

    const voiceConflict = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${thread.id}/voice-transcriptions?mode=send&selectionStart=0&selectionEnd=0&draftUpdatedAt=none`,
      headers: {
        ...headers,
        "content-type": "audio/webm",
        "x-codexnest-audio-duration-ms": "1000",
      },
      payload: Buffer.from("open-audio-conflict"),
    });
    expect(voiceConflict.statusCode).toBe(409);
    expect(voiceConflict.json().error.code).toBe("draft_conflict");

    // 4. Sending a message clears thread.draft to null (not blankDraft())
    await engine.send(
      thread.id,
      { input: "open hello", draftUpdatedAt: savedUpdatedAt, clientMessageId: "clear-draft-null" },
      true,
    );
    expect(engine.thread(thread.id).draft).toBeNull();

    // 5. Legacy non-null empty draft: voice upload with draftUpdatedAt=none succeeds and clears draft to null
    engine.thread(thread.id).draft = { ...blankDraft(), updatedAt: 654321 };
    await engine.save();
    const sendSpy = vi.spyOn(engine, "send").mockResolvedValue({
      id: "open-legacy-voice",
      threadId: thread.id,
      text: "Голос без конфликта",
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
      payload: Buffer.from("open-audio-legacy-empty"),
    });
    expect(legacyVoiceRes.statusCode).toBe(202);
    const legacyJobId = legacyVoiceRes.json().id as string;
    expect(engine.data.voice?.[legacyJobId]?.draftUpdatedAt).toBe(654321);
    await vi.waitFor(() => expect(engine.data.voice?.[legacyJobId]?.applied).toBe(true));
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(engine.thread(thread.id).draft).toBeNull();
  });

  it("steers only active running OpenNest turns without blocking and rejects idle or commandApproval sessions", async () => {
    const Fastify = (await import("fastify")).default;
    const { engine, native, thread } = await api();
    const kanbanApp = Fastify();
    const kanban = await registerOpenKanban(kanbanApp, engine, {
      transcribe: async () => "transcript",
    });
    cleanups.push(() => kanbanApp.close());

    // 1. Idle thread: steer returns false without dispatching prompt_async.
    const promptsBefore = native.prompts().length;
    expect(
      await kanban.adapter.steer!({
        id: "open-steer-idle",
        threadId: thread.id,
        prompt: "Do not start idle turn",
        clientMessageId: "kanban:open-steer-idle:resume",
      }),
    ).toBe(false);
    expect(native.prompts()).toHaveLength(promptsBefore);

    // 2. Start an active turn (thread becomes running).
    await engine.send(thread.id, { input: "Initial task", clientMessageId: "open-turn-1" });
    expect(engine.summary(thread.id).state).toBe("running");

    // 3. Active running turn: steers immediately via prompt_async and returns true.
    const steered = await kanban.adapter.steer!({
      id: "open-steer-active",
      threadId: thread.id,
      prompt: "Add validation check",
      clientMessageId: "kanban:open-steer-active:resume",
    });
    expect(steered).toBe(true);
    expect(native.prompts().at(-1)?.body.parts).toEqual([
      { type: "text", text: "Add validation check" },
    ]);

    // 4. Pending commandApproval (needsAttention): returns false without calling prompt_async or leaving queued item.
    const promptsBeforeApproval = native.prompts().length;
    await engine.onNativeEvent({
      type: "permission.asked",
      properties: {
        id: "perm-open-1",
        sessionID: thread.id,
        permission: "bash",
        patterns: ["rm -rf /tmp/test"],
        metadata: { command: "rm -rf /tmp/test" },
      },
    });
    expect(engine.summary(thread.id).state).toBe("needsAttention");
    expect(
      await kanban.adapter.steer!({
        id: "open-steer-approval",
        threadId: thread.id,
        prompt: "Blocked by commandApproval",
        clientMessageId: "kanban:open-steer-approval:resume",
      }),
    ).toBe(false);
    expect(native.prompts()).toHaveLength(promptsBeforeApproval);
    expect(engine.thread(thread.id).queue).toHaveLength(0);
  });
});
