import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AUTO_FINISH_INACTIVITY_MS,
  AUTO_FINISH_INTERVAL_MS,
  type ServerFrame,
} from "@codexnest/protocol";
import { Engine } from "./engine";
import { buildApp } from "./app";
import { cleanups, setup } from "./test-fixture";

describe("durable OpenCode facade", () => {
  it("opens the Architect idle and reconciles its first user turn without resending startup context", async () => {
    const { engine, native, project, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };
    const upload = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/attachments?name=notes.txt&mediaType=text%2Fplain`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("Project notes"),
    });
    expect(upload.statusCode).toBe(200);
    expect(native.sessions.size).toBe(1);
    const open = {
      method: "POST" as const,
      url: `/api/v1/projects/${project.id}/threads`,
      headers,
      payload: {
        clientCreationId: randomUUID(),
        workerId: "architect",
        draft: {
          input: "Design a reviewer",
          files: [upload.json()],
          images: [],
          annotations: [],
          goalMode: false,
        },
      },
    };
    const created = await app.inject(open);
    expect(created.statusCode).toBe(200);
    const threadId = created.json().thread.id;
    expect(created.json()).toMatchObject({
      thread: {
        id: threadId,
        title: "New session",
        workerSession: { workerId: "architect", name: "Архитектор работников" },
      },
      draft: { input: "Design a reviewer", files: [{ name: "notes.txt" }] },
    });
    const file = created.json().draft.files[0];
    expect(file.path).not.toBe(upload.json().path);
    await expect(readFile(file.path, "utf8")).resolves.toBe("Project notes");
    expect(
      (await app.inject({ url: `/api/v1/threads/${threadId}`, headers })).json(),
    ).toMatchObject({
      summary: { state: "idle", canAcceptDirectInput: true },
      turns: [],
      queuedMessages: [],
    });
    expect(native.prompts()).toHaveLength(0);
    expect((await app.inject(open)).json()).toMatchObject({
      thread: { id: threadId },
      draft: { files: [file] },
    });
    expect(native.sessions.size).toBe(2);
    const createCall = native.calls.findLast(
      ({ method, path }) => method === "POST" && path === "/session",
    );
    expect(createCall?.body.title).toBe("New session");
    native.ambiguous = true;
    const first = {
      input: "Design a reviewer",
      clientMessageId: "first",
      files: [file],
      pasteBlocks: [{ id: "paste", text: "Review criteria" }],
    };
    const sent = await app.inject({
      method: "POST",
      url: `/api/v1/threads/${threadId}/turns`,
      headers,
      payload: first,
    });
    expect(sent.statusCode).toBe(200);
    expect(native.prompts()).toHaveLength(1);
    const { system, parts } = native.prompts()[0]!.body;
    expect(system).toContain("Архитектор работников Nest");
    expect(system).toContain("agent.mjs");
    expect(parts[0].text).toContain(first.input);
    expect(parts[0].text).toContain("Review criteria");
    expect(parts[0].text).not.toContain("agent.mjs");
    await app.close();
    await engine.close();

    native.ambiguous = false;
    const restored = new Engine(config, { native: native.client() });
    const generateTitle = vi
      .spyOn(restored, "oneShot")
      .mockResolvedValue('{"title":"Reviewer design"}');
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    const restarted = await buildApp(restored);
    cleanups.push(() => restarted.close());
    await restored.send(threadId, first);
    const summary = { title: "Reviewer design", workerSession: { name: "Архитектор работников" } };
    await vi.waitFor(async () =>
      expect((await restarted.inject(open)).json().thread).toMatchObject(summary),
    );
    expect(generateTitle).toHaveBeenCalledTimes(1);
    const titlePrompt = generateTitle.mock.calls[0]![0];
    expect(titlePrompt).toContain(`<task>\n${first.input}`);
    expect(titlePrompt).toContain("Review criteria");
    expect(titlePrompt).not.toContain("Архитектор работников");
    expect(titlePrompt).not.toContain("agent.mjs");
    expect(native.prompts()).toHaveLength(1);
    expect(restored.detail(threadId).turns[0]?.items[0]).toMatchObject({
      text: first.input,
      pasteBlocks: first.pasteBlocks,
    });
    await restored.send(threadId, { input: "Ask a question", clientMessageId: "second" });
    expect(native.prompts()).toHaveLength(2);
    expect(native.prompts()[1]!.body.system ?? "").not.toContain("agent.mjs");
  });

  it.each([false, true])(
    "keeps the first paste fallback or concurrent rename (renamed=%s)",
    async (rename) => {
      const { engine, project, native } = await setup();
      const result = Promise.withResolvers<string>();
      const helper = vi.spyOn(engine, "oneShot").mockReturnValue(result.promise);
      const { thread } = await engine.createThread(project.id, "worker", undefined, {
        workerContext: "internal startup instructions",
      });
      const pasted = "Analyze the wallet history. ".repeat(10).trim();
      const message = {
        input: "",
        clientMessageId: "pasted-first",
        pasteBlocks: [{ id: "paste", text: pasted }],
      };
      await engine.send(thread.id, message);
      await engine.send(thread.id, message);
      expect(native.prompts()).toHaveLength(1);
      expect(helper).toHaveBeenCalledTimes(1);
      expect(helper.mock.calls[0]![0]).toContain(pasted);
      if (rename) await engine.patchThread(thread.id, { name: "New session" });
      result.reject(new Error("Model unavailable"));
      await vi.waitFor(() =>
        expect(
          native.calls.filter(
            ({ path, method, body }) =>
              method === "PATCH" && path === `/session/${thread.id}` && body.title,
          ),
        ).toHaveLength(1),
      );
      expect(engine.summary(thread.id).title).toBe(rename ? "New session" : pasted.slice(0, 100));
    },
  );

  it("imports the complete native session inventory beyond the native default first hundred", async () => {
    const { engine, native, project, config } = await setup();
    for (let index = 0; index < 125; index++) {
      const id = `ses_historical_${index}`;
      native.sessions.set(id, {
        id,
        directory: project.path,
        title: `History ${index}`,
        time: { created: index, updated: index },
      });
      native.messages.set(id, []);
    }
    await engine.close();
    native.calls.length = 0;
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    expect(
      restored.snapshot().threads.filter((thread) => thread.projectId === project.id),
    ).toHaveLength(126);
    const inventory = native.calls.filter(
      (call) => call.method === "GET" && /^\/session(?:\?|$)/.test(call.path),
    );
    expect(inventory).toHaveLength(1);
    expect(inventory[0]?.path).toBe("/session?limit=2147483647");
    expect(native.calls.some((call) => call.path.endsWith("/message"))).toBe(false);
  });
  it("reuses one native creation and rejects a creation identifier from another project", async () => {
    const { engine, project, thread, native, scratch } = await setup();
    expect((await engine.createThread(project.id, "creation")).thread.id).toBe(thread.id);
    expect(
      native.calls.filter((call) => call.method === "POST" && call.path === "/session"),
    ).toHaveLength(1);
    const other = await engine.addProject(scratch);
    await expect(engine.createThread(other.id, "creation")).rejects.toMatchObject({
      statusCode: 409,
    });
  });
  it("does not duplicate a retried message and preserves the full provider model ID", async () => {
    const { engine, thread, native } = await setup();
    const message = { input: "hello", clientMessageId: "same-id" };
    await engine.send(thread.id, message);
    await engine.send(thread.id, message);
    expect(native.prompts()).toHaveLength(1);
    expect(native.prompts()[0]!.body.model).toEqual({
      providerID: "openrouter",
      modelID: "vendor/test",
    });
    await expect(
      engine.send(thread.id, { input: "different", clientMessageId: "same-id" }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
  it("reconciles a persisted native message after ambiguous HTTP delivery without replay", async () => {
    const { engine, thread, native, config } = await setup();
    native.ambiguous = true;
    await engine.send(thread.id, { input: "run once", clientMessageId: "uncertain" });
    expect(engine.detail(thread.id).queuedMessages[0]?.deliveryError?.retryable).toBe(false);
    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    native.ambiguous = false;
    await restored.reconcile();
    await restored.send(thread.id, { input: "run once", clientMessageId: "uncertain" });
    expect(restored.detail(thread.id).queuedMessages).toHaveLength(0);
    expect(native.prompts()).toHaveLength(1);
  });
  it("does not replay an uncertain send absent from native history after API restart", async () => {
    const { engine, thread, native, config } = await setup();
    native.ambiguous = true;
    await engine.send(thread.id, { input: "uncertain", clientMessageId: "missing" });
    native.messages.set(thread.id, []);
    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    native.ambiguous = false;
    await restored.reconcile();
    await restored.send(thread.id, { input: "uncertain", clientMessageId: "missing" });
    expect(native.prompts()).toHaveLength(1);
    expect(restored.detail(thread.id).queuedMessages[0]?.deliveryError?.retryable).toBe(false);
  });
  it("recovers an ambiguous receipt on a native heartbeat without replay", async () => {
    const { engine, thread, native } = await setup();
    native.ambiguous = true;
    await engine.send(thread.id, {
      input: "accepted before timeout",
      clientMessageId: "heartbeat",
    });
    expect(engine.ready).toBe(false);
    native.ambiguous = false;
    await engine.onNativeEvent({ type: "server.heartbeat", properties: {} });
    expect(engine.ready).toBe(true);
    expect(engine.detail(thread.id).queuedMessages).toHaveLength(0);
    expect(native.prompts()).toHaveLength(1);
  });
  it("coalesces reconciliation and prevents admission during incomplete native inventory", async () => {
    const { engine, thread, native } = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    native.beforeStatus = () => held;
    const syncing = engine.reconcile();
    expect(engine.reconcile()).toBe(syncing);
    const send = engine.send(thread.id, { input: "after inventory", clientMessageId: "syncing" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(native.prompts()).toHaveLength(0);
    release();
    await syncing;
    await send;
    expect(native.prompts()).toHaveLength(1);
  });
  it("suppresses buffered deltas already included in a history snapshot and refreshes at idle", async () => {
    const { engine, thread, native } = await setup();
    native.messages.set(thread.id, [
      {
        info: { id: "user", role: "user", time: { created: 1 } },
        parts: [{ id: "user_part", type: "text", text: "hello" }],
      },
      {
        info: { id: "assistant", role: "assistant", parentID: "user", time: { created: 2 } },
        parts: [{ id: "reply_part", type: "text", text: "Hello" }],
      },
    ]);
    await engine.refreshThread(thread.id);
    await engine.onNativeEvent({
      type: "message.part.delta",
      properties: {
        sessionID: thread.id,
        messageID: "assistant",
        partID: "reply_part",
        field: "text",
        delta: "Hello",
      },
    });
    const visibleText = () =>
      engine
        .detail(thread.id)
        .turns.flatMap((turn) => turn.items)
        .filter((item) => item.type === "agentMessage")
        .map((item) => item.text);
    expect(visibleText()).toEqual(["Hello"]);
    native.messages.get(thread.id)![1]!.parts[0]!.text = "Hello again";
    await engine.onNativeEvent({ type: "session.idle", properties: { sessionID: thread.id } });
    await vi.waitFor(() => expect(visibleText()).toEqual(["Hello again"]));
  });
  it("rechecks a deferred FIFO admission after the queued message was deleted", async () => {
    const { engine, thread, project, native, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    await engine.send(thread.id, { input: "running", clientMessageId: "running" });
    await engine.send(thread.id, { input: "delete me", clientMessageId: "deleted" }, true);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    native.beforeCreate = () => held;
    const creating = engine.createThread(project.id, "blocks-dispatch");
    await new Promise((resolve) => setImmediate(resolve));
    await engine.onNativeEvent({ type: "session.idle", properties: { sessionID: thread.id } });
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/threads/${thread.id}/queue/deleted`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(deleted.statusCode).toBe(200);
    release();
    await creating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(native.prompts()).toHaveLength(1);
  });
  it("delivers quoted pasted context to the native model instead of dropping it", async () => {
    const { engine, thread, native } = await setup();
    await engine.send(thread.id, {
      input: "summarize this",
      clientMessageId: "pasted",
      pasteBlocks: [{ id: "p1", text: "Important pasted content" }],
    });
    expect(native.prompts()[0]!.body.parts[0].text).toContain("Important pasted content");
    expect(native.prompts()[0]!.body.parts[0].text).toContain("summarize this");
  });
  it.each(["session.idle", "session.error"])(
    "keeps native %s authoritative when it precedes the HTTP acknowledgement",
    async (type) => {
      const { engine, native, thread } = await setup();
      native.beforeAck = (id) => engine.onNativeEvent({ type, properties: { sessionID: id } });
      await engine.send(thread.id, { input: "quick response", clientMessageId: "fast" });
      expect(engine.summary(thread.id).currentTurnId).toBeNull();
      expect(engine.summary(thread.id).state).toBe(
        type === "session.error" ? "failed" : "completed",
      );
    },
  );
  it("drains FIFO only after native idle and keeps separate native message IDs", async () => {
    const { engine, native, thread } = await setup();
    await engine.send(thread.id, { input: "first", clientMessageId: "one" });
    await engine.send(thread.id, { input: "second", clientMessageId: "two" }, true);
    expect(native.prompts()).toHaveLength(1);
    await engine.onNativeEvent({
      type: "session.status",
      properties: { sessionID: thread.id, status: { type: "idle" } },
    });
    await vi.waitFor(() => expect(native.prompts()).toHaveLength(2));
    expect(native.prompts()[0]!.body.messageID).not.toBe(native.prompts()[1]!.body.messageID);
    expect(native.prompts()[1]!.body.parts[0].text).toBe("second");
  });
  it("preserves pending native questions through API restart and replies by native identity", async () => {
    const { engine, native, thread, config } = await setup();
    native.questions = [
      {
        id: "q_one",
        sessionID: thread.id,
        questions: [
          {
            header: "Scope",
            question: "Which scope?",
            options: [{ label: "One", description: "Only one" }],
            multiple: false,
          },
        ],
      },
    ];
    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    const attention = restored.snapshot().attention[0]!;
    expect(attention.id).toBe("question:q_one");
    expect(restored.summary(thread.id).state).toBe("needsAttention");
    await restored.respond(attention.id, { kind: "userInput", answers: { "0": ["One"] } });
    expect(native.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/question/q_one/reply",
      body: { answers: [["One"]] },
    });
  });
  it("rejects open native questions before prompt_async on steer and sendQueued, keeps queue waiting, and never bypasses commandApproval", async () => {
    const { engine, native, thread } = await setup();
    const events: any[] = [];
    engine.on("frame", (frame) => events.push(frame.event));

    // Ask a question and save a draft for it.
    await engine.onNativeEvent({
      type: "question.asked",
      properties: {
        id: "q_steer",
        sessionID: thread.id,
        questions: [
          {
            header: "Choice",
            question: "Which path?",
            options: [{ label: "A", description: "Option A" }],
            multiple: false,
          },
        ],
      },
    });
    (engine.data.userInputDrafts ??= {})["question:q_steer"] = {
      answers: { "0": ["A"] },
      currentQuestionId: "0",
      revision: 1,
      updatedAt: Date.now(),
    };
    await engine.save();
    expect(engine.summary(thread.id).state).toBe("needsAttention");

    // Passive queue (queued=true) must NOT reject the question or dispatch.
    await engine.send(thread.id, { input: "Queued note", clientMessageId: "q-passive" }, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(engine.snapshot().attention.map((item) => item.id)).toEqual(["question:q_steer"]);
    expect(native.prompts()).toHaveLength(0);

    // Explicit steer (queued=false) rejects the question BEFORE prompt_async, clears draft, and emits attention.removed.
    const callsBefore = native.calls.length;
    await engine.send(thread.id, { input: "Do B instead", clientMessageId: "steer-msg" }, false);
    const newCalls = native.calls.slice(callsBefore);
    const rejectIndex = newCalls.findIndex(
      (call) => call.method === "POST" && call.path === "/question/q_steer/reject",
    );
    const promptIndex = newCalls.findIndex(
      (call) => call.method === "POST" && call.path === `/session/${thread.id}/prompt_async`,
    );
    expect(rejectIndex).toBeGreaterThanOrEqual(0);
    expect(promptIndex).toBeGreaterThan(rejectIndex);
    expect(engine.snapshot().attention).toEqual([]);
    expect(engine.data.userInputDrafts?.["question:q_steer"]).toBeUndefined();
    expect(engine.summary(thread.id).state).toBe("running");
    expect(events).toContainEqual({
      type: "attention.removed",
      attentionId: "question:q_steer",
    });

    // sendQueued() also rejects a pending question and dispatches the queued message.
    await engine.onNativeEvent({
      type: "question.asked",
      properties: {
        id: "q_queued",
        sessionID: thread.id,
        questions: [{ header: "Next", question: "Proceed?" }],
      },
    });
    (engine.data.userInputDrafts ??= {})["question:q_queued"] = {
      answers: { "0": ["Yes"] },
      currentQuestionId: "0",
      revision: 1,
      updatedAt: Date.now(),
    };
    const callsBeforeSendQueued = native.calls.length;
    await engine.sendQueued(thread.id, "q-passive");
    const sqCalls = native.calls.slice(callsBeforeSendQueued);
    const sqRejectIndex = sqCalls.findIndex(
      (call) => call.method === "POST" && call.path === "/question/q_queued/reject",
    );
    const sqPromptIndex = sqCalls.findIndex(
      (call) => call.method === "POST" && call.path === `/session/${thread.id}/prompt_async`,
    );
    expect(sqRejectIndex).toBeGreaterThanOrEqual(0);
    expect(sqPromptIndex).toBeGreaterThan(sqRejectIndex);
    expect(engine.snapshot().attention).toEqual([]);
    expect(engine.data.userInputDrafts?.["question:q_queued"]).toBeUndefined();

    // When a commandApproval (permission:*) is pending alongside a question, steer must NOT bypass or reject either.
    await engine.onNativeEvent({
      type: "permission.asked",
      properties: {
        id: "perm_1",
        sessionID: thread.id,
        permission: "bash",
        patterns: ["rm -rf /tmp/test"],
      },
    });
    await engine.onNativeEvent({
      type: "question.asked",
      properties: {
        id: "q_blocked",
        sessionID: thread.id,
        questions: [{ header: "Blocked", question: "Still blocked?" }],
      },
    });
    const promptCountBeforeBlocked = native.prompts().length;
    await engine.send(thread.id, { input: "Try bypass", clientMessageId: "blocked-steer" }, false);
    expect(native.prompts()).toHaveLength(promptCountBeforeBlocked);
    expect(engine.snapshot().attention.map((item) => item.id)).toEqual([
      "permission:perm_1",
      "question:q_blocked",
    ]);
    expect(engine.summary(thread.id).state).toBe("needsAttention");
  });
  it("clears userInputDrafts and republishes thread summary on native question.rejected event", async () => {
    const { engine, thread } = await setup();
    const events: any[] = [];
    engine.on("frame", (frame) => events.push(frame.event));

    await engine.onNativeEvent({
      type: "question.asked",
      properties: {
        id: "q_native_reject",
        sessionID: thread.id,
        questions: [{ header: "Q", question: "Reject externally?" }],
      },
    });
    (engine.data.userInputDrafts ??= {})["question:q_native_reject"] = {
      answers: { "0": ["Draft"] },
      currentQuestionId: "0",
      revision: 1,
      updatedAt: Date.now(),
    };
    await engine.save();
    events.length = 0;

    await engine.onNativeEvent({
      type: "question.rejected",
      properties: { requestID: "q_native_reject", sessionID: thread.id },
    });
    expect(engine.snapshot().attention).toEqual([]);
    expect(engine.data.userInputDrafts?.["question:q_native_reject"]).toBeUndefined();
    expect(events).toContainEqual({
      type: "attention.removed",
      attentionId: "question:q_native_reject",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread.upserted",
        thread: expect.objectContaining({ id: thread.id, state: "idle" }),
      }),
    );
  });
  it("does not infer saved or verified authorization from provider.connected", async () => {
    const { engine } = await setup();
    expect(engine.connectionStatus().apiKeyConfigured).toBe(false);
  });
  it("stores only a saved-key flag and refreshes only checked managed/default instances", async () => {
    const { engine, config, native, project } = await setup();
    const key = "sk-or-fixture-secret";
    const status = await engine.setApiKey(key);
    expect(status.apiKeyConfigured).toBe(true);
    expect(status.message).toContain("not been verified");
    const disk = await readFile(join(config.stateDir, "ui.json"), "utf8");
    expect(disk).not.toContain(key);
    expect(JSON.stringify(engine.snapshot())).not.toContain(key);
    const disposals = native.calls.filter((call) => call.path === "/instance/dispose");
    expect(disposals.map((call) => call.directory)).toEqual([undefined, project.path]);
    expect(native.calls.some((call) => call.path === "/global/dispose")).toBe(false);
  });
  it("refuses key changes when another native session in the same cwd is busy", async () => {
    const { engine, native, project } = await setup();
    native.statuses.set(project.path, { foreign_session: { type: "busy" } });
    await expect(engine.setApiKey("sk-or-replacement")).rejects.toMatchObject({ statusCode: 409 });
    expect(native.calls.some((call) => call.path === "/auth/openrouter")).toBe(false);
    expect(native.calls.some((call) => call.path === "/instance/dispose")).toBe(false);
  });
  it("blocks connection changes for external cwd work beyond a hundred native sessions without disposing it", async () => {
    const { engine, native, scratch, project } = await setup();
    for (let index = 0; index < 125; index++) {
      const id = `ses_external_${index}`;
      native.sessions.set(id, {
        id,
        directory: project.path,
        title: "Older external session",
        time: { created: index, updated: index },
      });
    }
    const directory = join(scratch, "external"),
      id = "ses_external_busy";
    native.sessions.set(id, {
      id,
      directory,
      title: "External busy work",
      time: { created: 0, updated: 0 },
    });
    native.statuses.set(directory, { [id]: { type: "busy" } });
    await expect(engine.withIdleNative(async () => "restart native")).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(engine.setApiKey("sk-or-replacement")).rejects.toMatchObject({ statusCode: 409 });
    expect(native.calls.some((call) => call.path === "/auth/openrouter")).toBe(false);
    expect(native.calls.some((call) => call.path === "/instance/dispose")).toBe(false);
    native.statuses.delete(directory);
    engine.ready = false;
    await engine.setApiKey("sk-or-idle-replacement");
    expect(
      native.calls
        .filter((call) => call.path === "/instance/dispose")
        .map((call) => call.directory),
    ).toEqual([undefined, project.path]);
    expect(native.calls.some((call) => call.path === "/global/dispose")).toBe(false);
  });
  it("grants only native session-scoped rules and answers once instead of a durable project approval", async () => {
    const { engine, native, thread } = await setup();
    await engine.onNativeEvent({
      type: "permission.asked",
      properties: {
        id: "permission_one",
        sessionID: thread.id,
        permission: "bash",
        patterns: ["git status"],
      },
    });
    await engine.respond("permission:permission_one", {
      kind: "approval",
      decision: "acceptForSession",
    });
    const patch = native.calls.find(
      (call) => call.method === "PATCH" && call.path === `/session/${thread.id}`,
    )!;
    expect(patch.body.permission).toContainEqual({
      permission: "bash",
      pattern: "git status",
      action: "allow",
    });
    expect(native.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/permission/permission_one/reply",
      body: { reply: "once" },
    });
    expect(native.calls.some((call) => call.body?.reply === "always")).toBe(false);
    await engine.onNativeEvent({
      type: "permission.asked",
      properties: {
        id: "permission_two",
        sessionID: thread.id,
        permission: "bash",
        patterns: ["git status"],
      },
    });
    await vi.waitFor(() =>
      expect(
        native.calls.some(
          (call) => call.path === "/permission/permission_two/reply" && call.body.reply === "once",
        ),
      ).toBe(true),
    );
    expect(engine.snapshot().attention).toHaveLength(0);
  });
  it("merges workflow exclusions with ask and session grants without prompt.tools replacing permissions", async () => {
    const { engine, native, thread } = await setup();
    engine.thread(thread.id).sessionGrants = [{ permission: "bash", pattern: "git status" }];
    let tools: Record<string, boolean> = { task: false, browser_get_page_text: false };
    engine.setWorkflowHooks({ beforeDispatch: async () => ({ tools }) });
    await engine.send(thread.id, { input: "Start managed work", clientMessageId: "scoped-first" });
    const policies = () =>
      native.calls.filter(
        (call) => call.method === "PATCH" && call.path === `/session/${thread.id}`,
      );
    expect(policies().at(-1)?.body.permission).toEqual(
      expect.arrayContaining([
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "read", pattern: "*", action: "allow" },
        { permission: "bash", pattern: "git status", action: "allow" },
        { permission: "task", pattern: "*", action: "deny" },
        { permission: "browser_get_page_text", pattern: "*", action: "deny" },
      ]),
    );
    expect(native.prompts().at(-1)?.body.tools).toBeUndefined();
    tools = { task: false };
    await engine.send(thread.id, {
      input: "Browser is attached now",
      clientMessageId: "scoped-second",
    });
    expect(policies().at(-1)?.body.permission).not.toContainEqual({
      permission: "browser_get_page_text",
      pattern: "*",
      action: "deny",
    });
    await engine.setPermissions("full-access");
    await engine.send(thread.id, {
      input: "Current full-access rules",
      clientMessageId: "scoped-third",
    });
    expect(policies().at(-1)?.body.permission).toContainEqual({
      permission: "*",
      pattern: "*",
      action: "allow",
    });
    expect(policies().at(-1)?.body.permission).toContainEqual({
      permission: "task",
      pattern: "*",
      action: "deny",
    });
  });
  it("keeps interrupted preparation visible and does not invent a replacement native session", async () => {
    const { engine, project, native, config } = await setup();
    engine.data.creations.lost = { projectId: project.id, threadId: null };
    await writeFile(join(config.stateDir, "ui.json"), JSON.stringify(engine.data));
    const before = native.count;
    await expect(engine.createThread(project.id, "lost")).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(native.count).toBe(before);
  });
});

describe("OpenNest API boundaries", () => {
  it("authenticates settings, rejects foreign origins, and distinguishes configuration from verification", async () => {
    const { engine, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    expect((await app.inject({ url: "/api/v1/settings/open" })).statusCode).toBe(401);
    const headers = { authorization: `Bearer ${config.token}` };
    expect(
      (
        await app.inject({
          url: "/api/v1/settings/open",
          headers: { ...headers, origin: "https://foreign.invalid" },
        })
      ).statusCode,
    ).toBe(403);
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/open",
      headers,
      payload: { apiKey: "sk-or-fixture" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().apiKeyConfigured).toBe(true);
    expect(saved.body).not.toContain("sk-or-fixture");
    const tested = await app.inject({ method: "POST", url: "/api/v1/settings/open/test", headers });
    expect(tested.json().message).toContain("checked when a model request runs");
  });
  it("does not report healthy readiness while native reconciliation is incomplete", async () => {
    const { engine, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    engine.ready = false;
    const response = await app.inject({
      url: "/api/v1/health",
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(response.json()).toMatchObject({
      status: "degraded",
      recoveryState: "unavailable",
      appServer: { state: "unavailable" },
    });
  });
});

describe("session cost", () => {
  const usage = (
    engine: Engine,
    sessionID: string,
    id: string,
    cost: number | undefined,
    tokens?: Record<string, unknown>,
  ) =>
    engine.onNativeEvent({
      type: "message.updated",
      properties: {
        sessionID,
        info: {
          id,
          sessionID,
          role: "assistant",
          providerID: "openrouter",
          modelID: "vendor/test",
          time: { created: 1 },
          ...(cost === undefined ? {} : { cost }),
          ...(tokens ? { tokens } : {}),
        },
      },
    });

  it("hides the total until the first usage and sums billed assistant costs", async () => {
    const { engine, thread } = await setup();
    expect(engine.summary(thread.id).costUsage).toBeUndefined();
    await usage(engine, thread.id, "assistant_1", 0.5);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 0.5, estimated: false });
    await usage(engine, thread.id, "assistant_2", 1.25);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 1.75, estimated: false });
  });

  it("shows zero for a free model once usage is reported", async () => {
    const { engine, thread } = await setup();
    await usage(engine, thread.id, "assistant_free", 0);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 0, estimated: false });
  });

  it("never lets the total decrease when native history shrinks", async () => {
    const { engine, thread, native } = await setup();
    await usage(engine, thread.id, "assistant_1", 2);
    native.messages.set(thread.id, []);
    await engine.refreshThread(thread.id);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 2, estimated: false });
  });

  it("estimates a missing billed cost from the provider price table", async () => {
    const { engine, thread } = await setup();
    await usage(engine, thread.id, "assistant_estimated", undefined, {
      input: 1_000_000,
      output: 1_000_000,
    });
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 3, estimated: true });
  });

  it("includes native subagent sessions in the parent total and republishes it", async () => {
    const { engine, thread, project } = await setup();
    await usage(engine, thread.id, "assistant_parent", 0.5);
    const published = vi.spyOn(engine, "publish");
    await engine.onNativeEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_native_child",
          directory: project.path,
          title: "Explore",
          parentID: thread.id,
          time: { created: 1, updated: 1 },
        },
      },
    });
    await usage(engine, "ses_native_child", "assistant_child", 0.25);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 0.75, estimated: false });
    expect(engine.summary("ses_native_child").costUsage).toEqual({
      usd: 0.25,
      estimated: false,
    });
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.upserted",
        thread: expect.objectContaining({
          id: thread.id,
          costUsage: { usd: 0.75, estimated: false },
        }),
      }),
    );
  });

  it("starts a fork at zero by discounting the copied history", async () => {
    const { engine, thread, native } = await setup();
    native.sessions.get(thread.id)!.cost = 2;
    native.messages.set(thread.id, [
      {
        info: { id: "user", role: "user", time: { created: 1 } },
        parts: [{ id: "user_part", type: "text", text: "hello" }],
      },
      {
        info: {
          id: "assistant",
          role: "assistant",
          parentID: "user",
          cost: 2,
          time: { created: 2 },
        },
        parts: [{ id: "reply_part", type: "text", text: "Hello" }],
      },
    ]);
    await engine.refreshThread(thread.id);
    expect(engine.summary(thread.id).costUsage).toEqual({ usd: 2, estimated: false });
    const forked = await engine.fork(thread.id);
    expect(forked.costUsage).toEqual({ usd: 0, estimated: false });
    await usage(engine, forked.id, "assistant_new", 0.4);
    expect(engine.summary(forked.id).costUsage).toEqual({
      usd: expect.closeTo(0.4, 10),
      estimated: false,
    });
  });

  it("keeps the persisted total across a restart", async () => {
    const { engine, thread, native, config } = await setup();
    await usage(engine, thread.id, "assistant_1", 1.5);
    await engine.save();
    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    expect(restored.summary(thread.id).costUsage).toEqual({ usd: 1.5, estimated: false });
  });

  it("remembers zero-cost usage across a restart", async () => {
    const { engine, thread, native, config } = await setup();
    await usage(engine, thread.id, "assistant_free", 0);
    await engine.save();
    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    expect(restored.summary(thread.id).costUsage).toEqual({ usd: 0, estimated: false });
  });

  it("cascades PUT /api/v1/threads/:id/read to finishable descendants before parent and skips stale, viewed, running, and pinned", async () => {
    const { engine, project, config } = await setup();
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };

    const createThread = async (key: string) => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${project.id}/threads`,
        headers,
        payload: { clientCreationId: key },
      });
      expect(res.statusCode).toBe(200);
      return res.json().thread.id as string;
    };

    const parentId = await createThread("parent");
    const doneChildId = await createThread("done-child");
    const readMidId = await createThread("read-mid");
    const grandchildId = await createThread("grandchild");
    const runningChildId = await createThread("running-child");
    const pinnedChildId = await createThread("pinned-child");
    const lateChildId = await createThread("late-child");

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

    const configure = (
      id: string,
      opts: {
        outcome?: "completed" | "failed" | "interrupted";
        unread: boolean;
        unseen: boolean;
        updatedAt: number;
        pinned?: boolean;
        running?: boolean;
      },
    ) => {
      const stored = engine.thread(id);
      stored.outcome = opts.outcome;
      stored.summary.unread = opts.unread;
      stored.summary.unseen = opts.unseen;
      stored.summary.updatedAt = opts.updatedAt;
      if (opts.pinned !== undefined) stored.summary.pinned = opts.pinned;
      if (opts.running) {
        (engine as unknown as { busy: Set<string> }).busy.add(id);
      } else {
        (engine as unknown as { busy: Set<string> }).busy.delete(id);
      }
    };

    configure(parentId, { outcome: "completed", unread: true, unseen: true, updatedAt: 10_000 });
    configure(doneChildId, {
      outcome: "completed",
      unread: true,
      unseen: true,
      updatedAt: 11_000,
    });
    configure(readMidId, {
      outcome: "completed",
      unread: false,
      unseen: false,
      updatedAt: 11_500,
    });
    configure(grandchildId, { outcome: "failed", unread: true, unseen: true, updatedAt: 12_000 });
    configure(runningChildId, {
      outcome: "completed",
      unread: true,
      unseen: true,
      updatedAt: 12_500,
      running: true,
    });
    configure(pinnedChildId, {
      outcome: "completed",
      unread: true,
      unseen: true,
      updatedAt: 13_000,
      pinned: true,
    });
    configure(lateChildId, {
      outcome: "completed",
      unread: false,
      unseen: false,
      updatedAt: 13_500,
      running: true,
    });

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
    expect(upserted).toEqual([]);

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
    expect(engine.summary(runningChildId)).toMatchObject({ state: "running", unread: true });
    expect(engine.summary(pinnedChildId)).toMatchObject({ pinned: true, unread: true });
    expect(upserted.at(-1)).toBe(parentId);
    expect(upserted.slice(0, -1).sort()).toEqual([doneChildId, grandchildId].sort());

    // 4. Even when parent is already unread: false, /read still cascades to newly finishable descendants
    configure(lateChildId, {
      outcome: "completed",
      unread: true,
      unseen: true,
      updatedAt: 14_000,
      running: false,
    });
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
});

describe("automatic session finishing", () => {
  const now = Date.UTC(2026, 8, 29, 12, 0, 0);
  const old = now - AUTO_FINISH_INACTIVITY_MS - 1_000;
  const boundary = now - AUTO_FINISH_INACTIVITY_MS;
  const fresh = now - 60_000;

  it("finishes an old completed session (including pinned), enforces strict 72h boundary, saves and publishes events, and persists across restart", async () => {
    const { engine, thread, config, native } = await setup();
    const stored = engine.thread(thread.id);
    stored.outcome = "completed";
    stored.summary.unread = true;
    stored.summary.unseen = true;
    stored.summary.pinned = true;
    stored.summary.updatedAt = boundary;
    await engine.save();

    const upserted: string[] = [];
    engine.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);
    await expect(engine.finishInactiveSessions(now + 1)).resolves.toBe(1);
    expect(engine.summary(thread.id)).toMatchObject({
      state: "completed",
      unread: false,
      unseen: false,
      pinned: true,
      archived: false,
    });
    expect(upserted).toEqual([thread.id]);
    await expect(engine.finishInactiveSessions(now + 1)).resolves.toBe(0);

    await engine.close();
    const restored = new Engine(config, { native: native.client() });
    cleanups.push(() => restored.close());
    await restored.initialize({ watch: false });
    await restored.reconcile();
    expect(restored.summary(thread.id)).toMatchObject({
      state: "completed",
      unread: false,
      unseen: false,
      pinned: true,
    });
  });

  it("skips failed, interrupted, idle, running, queued, needsAttention, archived, and paused sessions", async () => {
    const { engine, project } = await setup();
    const kinds = [
      "failed",
      "interrupted",
      "idle",
      "running",
      "queued",
      "needsAttention",
      "archived",
    ] as const;

    for (const kind of kinds) {
      const { thread } = await engine.createThread(project.id, `skip-${kind}`);
      const stored = engine.thread(thread.id);
      stored.outcome =
        kind === "failed" || kind === "interrupted"
          ? kind
          : kind === "idle"
            ? undefined
            : "completed";
      stored.summary.unread = true;
      stored.summary.unseen = true;
      stored.summary.updatedAt = old;
      if (kind === "archived") stored.summary.archived = true;
      if (kind === "running") {
        (engine as unknown as { busy: Set<string> }).busy.add(thread.id);
      }
      if (kind === "queued") {
        stored.queue.push({
          id: "q-1",
          threadId: thread.id,
          text: "Queued",
          createdAt: old,
          status: "queued",
        });
      }
      if (kind === "needsAttention") {
        (engine as unknown as { requests: Map<string, unknown> }).requests.set("att-1", {
          id: "att-1",
          kind: "approval",
          threadId: thread.id,
          turnId: null,
          itemId: null,
          title: "Approve",
          detail: "",
          createdAt: old,
          actions: [],
        });
      }
    }

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);

    // Eligible thread is skipped while paused for restart, then finishes after resumeAccepting.
    const { thread: eligible } = await engine.createThread(project.id, "eligible");
    const stored = engine.thread(eligible.id);
    stored.outcome = "completed";
    stored.summary.unread = true;
    stored.summary.unseen = true;
    stored.summary.updatedAt = old;

    await engine.prepareRestart();
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(0);
    expect(engine.summary(eligible.id).unread).toBe(true);

    engine.resumeAccepting();
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(1);
    expect(engine.summary(eligible.id)).toMatchObject({ unread: false, unseen: false });
  });

  it("holds parent while a nested worker/subagent child is fresh, cascades descendants before parent once >72h, and finishes orphaned worker children", async () => {
    const { engine, project, thread: parent } = await setup();
    const { thread: workerChild } = await engine.createThread(project.id, "worker-child");
    const { thread: subChild } = await engine.createThread(project.id, "sub-child", undefined, {
      parentThreadId: parent.id,
    });
    const { thread: readParent } = await engine.createThread(project.id, "read-parent");
    const { thread: orphanChild } = await engine.createThread(project.id, "orphan-child");

    engine.setWorkerSummaryProvider(
      (id) => {
        if (id === workerChild.id) {
          return {
            workerSession: { name: "Child", workerId: "w-child", parentThreadId: parent.id },
          };
        }
        if (id === orphanChild.id) {
          return {
            workerSession: { name: "Orphan", workerId: "w-orphan", parentThreadId: readParent.id },
          };
        }
        return {};
      },
      () => undefined,
    );

    for (const [id, updatedAt, unread] of [
      [parent.id, old, true],
      [workerChild.id, fresh, true],
      [subChild.id, old, true],
      [readParent.id, fresh, false],
      [orphanChild.id, old, true],
    ] as const) {
      const stored = engine.thread(id);
      stored.outcome = "completed";
      stored.summary.unread = unread;
      stored.summary.unseen = unread;
      stored.summary.updatedAt = updatedAt;
    }

    await expect(engine.finishInactiveSessions(now)).resolves.toBe(1);
    expect(engine.summary(orphanChild.id)).toMatchObject({ unread: false, unseen: false });
    expect(engine.summary(parent.id).unread).toBe(true);

    engine.thread(workerChild.id).summary.updatedAt = old;
    const upserted: string[] = [];
    engine.on("frame", (frame: ServerFrame) => {
      if (frame.type === "event" && frame.event.type === "thread.upserted") {
        upserted.push(frame.event.thread.id);
      }
    });
    await expect(engine.finishInactiveSessions(now)).resolves.toBe(3);
    expect(engine.summary(parent.id)).toMatchObject({ unread: false, unseen: false });
    expect(engine.summary(workerChild.id)).toMatchObject({ unread: false, unseen: false });
    expect(engine.summary(subChild.id)).toMatchObject({ unread: false, unseen: false });
    expect(upserted.at(-1)).toBe(parent.id);
    expect(upserted.slice(0, -1).sort()).toEqual([workerChild.id, subChild.id].sort());
  });

  it("schedules periodic auto-finish after initialize/reconcile and cleans up on close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { engine, thread } = await setup();
    try {
      const stored = engine.thread(thread.id);
      stored.outcome = "completed";
      stored.summary.unread = true;
      stored.summary.unseen = true;
      stored.summary.updatedAt = old;

      const spy = vi.spyOn(engine, "finishInactiveSessions");
      await vi.advanceTimersByTimeAsync(0);
      await spy.mock.results.at(-1)!.value;
      expect(spy).toHaveBeenCalledTimes(1);
      expect(engine.summary(thread.id)).toMatchObject({ unread: false, unseen: false });

      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS);
      await spy.mock.results.at(-1)!.value;
      expect(spy).toHaveBeenCalledTimes(2);

      await engine.close();
      await vi.advanceTimersByTimeAsync(AUTO_FINISH_INTERVAL_MS * 2);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
