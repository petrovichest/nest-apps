import { afterEach, describe, expect, it, vi } from "vitest";

import type { ThreadDraft, UpdateThreadDraftRequest } from "@codexnest/protocol";

import { ApiClient, ApiClientError, isRetryableVoiceRecoveryError } from "./api";

describe("ApiClient", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("builds transcription stream WebSocket URLs without credentials in the query string", () => {
    const httpApi = new ApiClient({ baseUrl: "http://127.0.0.1:4310", token: "secret-token" });
    expect(httpApi.transcriptionStreamUrl()).toBe(
      "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
    );

    const httpsApi = new ApiClient({ baseUrl: "https://nest.example:8443", token: "secret-token" });
    expect(httpsApi.transcriptionStreamUrl()).toBe(
      "wss://nest.example:8443/api/v1/transcriptions/stream",
    );
    expect(httpsApi.transcriptionStreamUrl()).not.toContain("secret-token");
  });

  it("keeps diagnostic text only for a valid Gemini token error response", async () => {
    const details = "Model discovery failed\n  CLI exited";
    const error = { code: "invalid_request", message: "Could not sign in", details };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ error: { ...error, details: {} } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: null }, { status: 400 }))
      .mockResolvedValueOnce(new Response("unexpected response", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://gemininest.example", token: "fixture" });
    const body = { refreshToken: "fixture-value" };

    await expect(api.importGeminiAccountRefreshToken(body)).rejects.toMatchObject(error);
    await expect(api.startGeminiAccountLogin({})).rejects.toMatchObject({ details: undefined });
    await expect(api.importGeminiAccountRefreshToken(body)).rejects.toMatchObject({
      details: undefined,
      status: 500,
    });
    await expect(api.importGeminiAccountRefreshToken(body)).rejects.toMatchObject({
      ...error,
      details: undefined,
    });
    for (const malformed of [null, "unexpected response"]) {
      await expect(
        api.importGeminiAccountRefreshToken(body),
        String(malformed),
      ).rejects.toMatchObject({
        code: "http_error",
        message: "HTTP 400",
        details: undefined,
      });
    }
  });

  it("uses authenticated Claude account management endpoints and encodes account/login identifiers", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(
        async () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://claudenest.example", token: "token" });
    const proxy = {
      enabled: true,
      protocol: "socks5" as const,
      value: "socks5h://user:secret@proxy.example:1080",
    };
    await api.readClaudeAccounts();
    await api.refreshClaudeAccounts("account/id");
    await api.updateClaudeAutoSwitch(false);
    await api.selectClaudeAccount("account/id");
    await api.removeClaudeAccount("account/id");
    await api.updateClaudeAccountProxy("account/id", proxy);
    await api.testClaudeProxy(proxy);
    await api.startClaudeLogin({ proxy });
    await api.startClaudeLogin({ accountId: "account/id" });
    await api.readClaudeLogin("login/id");
    await api.submitClaudeLoginCode("login/id", "complete-code#state");
    await api.cancelClaudeLogin("login/id");

    expect(fetchMock.mock.calls.map(([url, init]) => [url.pathname, init.method])).toEqual([
      ["/api/v1/settings/claude", "GET"],
      ["/api/v1/settings/claude/refresh", "POST"],
      ["/api/v1/settings/claude", "PATCH"],
      ["/api/v1/settings/claude/accounts/account%2Fid/select", "POST"],
      ["/api/v1/settings/claude/accounts/account%2Fid", "DELETE"],
      ["/api/v1/settings/claude/accounts/account%2Fid", "PATCH"],
      ["/api/v1/settings/claude/proxy/test", "POST"],
      ["/api/v1/settings/claude/logins", "POST"],
      ["/api/v1/settings/claude/logins", "POST"],
      ["/api/v1/settings/claude/logins/login%2Fid", "GET"],
      ["/api/v1/settings/claude/logins/login%2Fid/code", "POST"],
      ["/api/v1/settings/claude/logins/login%2Fid", "DELETE"],
    ]);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(init.headers.get("Authorization")).toBe("Bearer token");
      expect(url.search).toBe("");
    }
    expect(JSON.parse(fetchMock.mock.calls[5][1].body)).toEqual({ proxy });
    expect(JSON.parse(fetchMock.mock.calls[8][1].body)).toEqual({ accountId: "account/id" });
    expect(JSON.parse(fetchMock.mock.calls[10][1].body)).toEqual({ code: "complete-code#state" });
  });

  it("updates the reserve flag for Claude, Codex, and Gemini accounts with encoded identifiers", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(
        async () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://nest.example", token: "token" });

    await api.updateClaudeAccountReserve("account/id", true);
    await api.updateCodexAccountReserve("account/id", false);
    await api.updateGeminiAccountReserve("account/id", true);

    expect(
      fetchMock.mock.calls.map(([url, init]) => [
        url.pathname,
        init.method,
        JSON.parse(String(init.body)),
      ]),
    ).toEqual([
      ["/api/v1/settings/claude/accounts/account%2Fid", "PATCH", { reserve: true }],
      ["/api/v1/settings/codex/accounts/account%2Fid", "PATCH", { reserve: false }],
      ["/api/v1/settings/gemini/accounts/account%2Fid", "PATCH", { reserve: true }],
    ]);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(init.headers.get("Authorization")).toBe("Bearer token");
      expect(url.search).toBe("");
    }
  });

  it("lists and updates skills for an encoded workspace", async () => {
    const catalog = { cwd: "/work/one two", skills: [], errors: [] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(catalog), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ path: "/skill/SKILL.md", enabled: false }), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await expect(api.listSkills("/work/one two")).resolves.toEqual(catalog);
    await expect(
      api.updateSkillConfig({
        cwd: "/work/one two",
        path: "/skill/SKILL.md",
        enabled: false,
      }),
    ).resolves.toEqual({ path: "/skill/SKILL.md", enabled: false });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://codexnest.example/api/v1/skills?cwd=%2Fwork%2Fone+two&forceReload=false"),
      expect.objectContaining({ method: "GET" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://codexnest.example/api/v1/skills/config"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          cwd: "/work/one two",
          path: "/skill/SKILL.md",
          enabled: false,
        }),
      }),
    );
  });

  it("uses keepalive only for small project draft writes during page exit", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    const empty = { input: "", images: [], annotations: [], goalMode: false };
    await api.updateProjectDraft("project", empty, { ...empty, input: "Текст" });
    expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
    await api.updateProjectDraft(
      "project",
      empty,
      { ...empty, input: "Текст" },
      { keepalive: true },
    );
    expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(true);
    await api.updateProjectDraft(
      "project",
      empty,
      { ...empty, input: "я".repeat(40_000) },
      { keepalive: true },
    );
    expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
    await api.updateProjectDraft(
      "project",
      empty,
      {
        ...empty,
        images: [
          { id: "image", name: "image.png", url: `data:image/png;base64,${"a".repeat(100_000)}` },
        ],
      },
      { keepalive: true },
    );
    expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
  });

  it("does not send the server-only draft timestamp back to the draft endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    const restoredDraft: ThreadDraft = {
      input: "Текст",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 123,
    };

    await api.updateThreadDraft("thread", restoredDraft, { expectedUpdatedAt: 123 });

    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=123&response=meta",
      ),
    );
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).toEqual({
      input: "Текст",
      images: [],
      goalMode: false,
      annotations: [],
    });
  });

  it("normalizes response=meta, null, and legacy full ThreadDraft responses in updateThreadDraft", async () => {
    const draftBody: UpdateThreadDraftRequest = {
      input: "Черновик с фото",
      images: [{ id: "img-1", name: "photo.png", url: "data:image/png;base64,AAA=" }],
      goalMode: true,
      annotations: [],
    };
    const legacyServerDraft: ThreadDraft = {
      input: "Серверная версия",
      images: [{ id: "img-2", name: "old.png", url: "data:image/png;base64,BBB=" }],
      goalMode: false,
      annotations: [],
      updatedAt: 99,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ updatedAt: 42 }))
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json(legacyServerDraft));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await expect(api.updateThreadDraft("thread", draftBody)).resolves.toEqual({
      ...draftBody,
      updatedAt: 42,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(
      new URL("https://codexnest.example/api/v1/threads/thread/draft?response=meta"),
    );

    await expect(
      api.updateThreadDraft("thread", emptyDraft, { expectedUpdatedAt: 42 }),
    ).resolves.toBeNull();
    expect(fetchMock.mock.calls[1]?.[0]).toEqual(
      new URL(
        "https://codexnest.example/api/v1/threads/thread/draft?expectedUpdatedAt=42&response=meta",
      ),
    );

    await expect(api.updateThreadDraft("thread", draftBody)).resolves.toEqual(legacyServerDraft);
  });

  it("uses keepalive only for small thread and fork draft writes during page exit", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ updatedAt: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    const small: UpdateThreadDraftRequest = { ...emptyDraft, input: "Текст" };
    const largeText: UpdateThreadDraftRequest = { ...emptyDraft, input: "я".repeat(40_000) };
    const largeImage: UpdateThreadDraftRequest = {
      ...emptyDraft,
      images: [
        { id: "image", name: "photo.png", url: `data:image/png;base64,${"a".repeat(100_000)}` },
      ],
    };

    for (const send of [
      (draft: UpdateThreadDraftRequest, keepalive?: boolean) =>
        api.updateThreadDraft("thread", draft, keepalive === undefined ? undefined : { keepalive }),
      (draft: UpdateThreadDraftRequest, keepalive?: boolean) =>
        api.updateForkOperationDraft(
          "fork",
          draft,
          keepalive === undefined ? undefined : { keepalive },
        ),
    ]) {
      await send(small);
      expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
      await send(small, true);
      expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(true);
      await send(largeText, true);
      expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
      await send(largeImage, true);
      expect(fetchMock.mock.calls.at(-1)?.[1].keepalive).toBe(false);
    }
  });

  const emptyDraft: UpdateThreadDraftRequest = {
    input: "",
    images: [],
    annotations: [],
    goalMode: false,
  };
  const imageDraft: UpdateThreadDraftRequest = {
    ...emptyDraft,
    input: "Текст с тремя фото",
    images: Array.from({ length: 3 }, (_, index) => ({
      id: `image-${index}`,
      name: `photo-${index}.png`,
      url: `data:image/png;base64,${index}AA=`,
    })),
  };
  const imageMessage = {
    input: imageDraft.input,
    clientMessageId: "stable-message",
    images: imageDraft.images.map((image) => image.url),
  };
  const imageUploads: Array<[string, (api: ApiClient) => Promise<unknown>]> = [
    ["project draft", (api) => api.updateProjectDraft("project", emptyDraft, imageDraft)],
    ["removing project images", (api) => api.updateProjectDraft("project", imageDraft, emptyDraft)],
    [
      "creation with attachments",
      (api) => api.createProjectThread("project", "stable-creation", imageDraft),
    ],
    ["thread draft", (api) => api.updateThreadDraft("thread", imageDraft)],
    ["thread queue", (api) => api.enqueue("thread", imageMessage)],
    ["fork draft", (api) => api.updateForkOperationDraft("fork", imageDraft)],
    ["fork queue", (api) => api.enqueueForkOperation("fork", imageMessage)],
  ];

  it.each(imageUploads)("allows a slow %s image upload to finish once", async (_label, send) => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(
      (_url: URL, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          finish = resolve;
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Upload aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    const request = send(api);
    const result = expect(request).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = fetchMock.mock.calls[0]![1];
    expect(sent.signal?.aborted).toBe(false);
    for (const image of imageDraft.images) expect(String(sent.body)).toContain(image.url);
    finish(new Response(null, { status: 204 }));
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  const textWrites: Array<[string, (api: ApiClient) => Promise<unknown>]> = [
    [
      "project draft",
      (api) => api.updateProjectDraft("project", emptyDraft, { ...emptyDraft, input: "text" }),
    ],
    ["thread draft", (api) => api.updateThreadDraft("thread", { ...emptyDraft, input: "text" })],
    ["thread queue", (api) => api.enqueue("thread", { input: "text", clientMessageId: "message" })],
    ["fork draft", (api) => api.updateForkOperationDraft("fork", { ...emptyDraft, input: "text" })],
    [
      "fork queue",
      (api) => api.enqueueForkOperation("fork", { input: "text", clientMessageId: "message" }),
    ],
  ];
  it.each(textWrites)(
    "keeps the 15-second timeout for a %s without images",
    async (_label, send) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(
        (_url: URL, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Request aborted", "AbortError")),
              { once: true },
            );
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const request = send(new ApiClient({ baseUrl: "https://codexnest.example", token: "token" }));
      const failure = expect(request).rejects.toMatchObject({ code: "connection_failed" });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(fetchMock.mock.calls[0]![1].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("normalizes direct, empty, and legacy wrapped voice transcription responses", async () => {
    const job = {
      id: "job-1",
      threadId: "thread/id",
      mode: "send" as const,
      status: "queued" as const,
      createdAt: 1,
      startedAt: null,
      audioDurationMs: 1_200,
      estimatedTotalSeconds: null,
      error: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(job), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response("null", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: null }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    const audio = new Blob(["audio"], { type: "audio/webm" });
    const options = {
      recordingDurationMs: 1_200,
      mode: "send" as const,
      selectionStart: 0,
      selectionEnd: 0,
      draftUpdatedAt: null,
      clientUploadId: "upload-1",
    };

    await expect(api.createVoiceTranscription("thread/id", audio, options)).resolves.toEqual(job);
    await expect(api.createVoiceTranscription("thread/id", audio, options)).resolves.toBeNull();
    await expect(api.createVoiceTranscription("thread/id", audio, options)).resolves.toBeNull();
    await expect(api.createVoiceTranscription("thread/id", audio, options)).resolves.toEqual(job);
    await expect(api.createVoiceTranscription("thread/id", audio, options)).resolves.toBeNull();
  });

  it("cancels a voice transcription without deleting its thread", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await api.cancelVoiceTranscription("thread/id");

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://codexnest.example/api/v1/threads/thread%2Fid/voice-transcriptions"),
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("retries a failed voice transcription with encoded thread and job IDs", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await api.retryVoiceTranscription("thread/id", "job/id");

    expect(fetchMock).toHaveBeenCalledWith(
      new URL(
        "https://codexnest.example/api/v1/threads/thread%2Fid/voice-transcriptions/job%2Fid/retry",
      ),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("uses a strict whitelist for retryable 409 voice recovery conflicts", () => {
    expect(isRetryableVoiceRecoveryError(new ApiClientError("connection_failed", "Offline"))).toBe(
      true,
    );
    expect(isRetryableVoiceRecoveryError(new ApiClientError("http_error", "Timeout", 408))).toBe(
      true,
    );
    expect(isRetryableVoiceRecoveryError(new ApiClientError("http_error", "Too Early", 425))).toBe(
      true,
    );
    expect(
      isRetryableVoiceRecoveryError(new ApiClientError("http_error", "Rate limited", 429)),
    ).toBe(true);
    expect(
      isRetryableVoiceRecoveryError(new ApiClientError("http_error", "Unavailable", 503)),
    ).toBe(true);

    expect(
      isRetryableVoiceRecoveryError(
        new ApiClientError(
          "conflict",
          "Voice transcription is already active in this session",
          409,
        ),
      ),
    ).toBe(true);
    expect(
      isRetryableVoiceRecoveryError(
        new ApiClientError(
          "conflict",
          "A voice transcription is already active in this thread",
          409,
        ),
      ),
    ).toBe(true);
    expect(
      isRetryableVoiceRecoveryError(
        new ApiClientError("conflict", "  Voice transcription queue is full  ", 409),
      ),
    ).toBe(true);

    for (const error of [
      new ApiClientError("draft_conflict", "Draft changed before the recording upload", 409),
      new ApiClientError(
        "draft_conflict",
        "Voice transcription is already active in this session",
        409,
      ),
      new ApiClientError("conflict", "Voice upload ID was reused for a different recording", 409),
      new ApiClientError("conflict", "Voice upload id belongs to another thread", 409),
      new ApiClientError(
        "conflict",
        "Retry or reconcile the previous voice delivery before creating another",
        409,
      ),
      new ApiClientError(
        "conflict",
        "Voice input is already being queued; manage its message in the queue",
        409,
      ),
      new ApiClientError("conflict", "Unexpected conflict", 409),
      new ApiClientError("invalid_request", "Bad request", 400),
      new Error("Generic error"),
    ]) {
      expect(isRetryableVoiceRecoveryError(error)).toBe(false);
    }
  });

  it("reads semantic artifacts for an encoded thread without caching", async () => {
    const response = { capability: "explicit", artifacts: [] };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(response), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await expect(api.readThreadArtifacts("thread/id")).resolves.toEqual(response);

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://codexnest.example/api/v1/threads/thread%2Fid/artifacts"),
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it("marks an encoded thread as viewed and retries an ambiguous failure", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    const request = api.markViewed("thread/id", { observedUpdatedAt: 123 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(request).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      new URL("https://codexnest.example/api/v1/threads/thread%2Fid/viewed"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ observedUpdatedAt: 123 }),
      }),
    );
  });

  it("estimates and starts a reliable fork operation with the stable client id", async () => {
    const estimate = {
      sourceBytes: 100,
      compressed: {
        available: true,
        estimatedBytes: 30,
        estimatedSeconds: null,
        unavailableReason: null,
      },
      exact: {
        available: true,
        estimatedBytes: 100,
        estimatedSeconds: null,
        unavailableReason: null,
      },
    };
    const operation = { id: "operation" };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(estimate), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ operation }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await api.estimateFork("thread/id", { lastTurnId: "turn", agentMessageId: "answer" });
    await api.createForkOperation("thread/id", {
      operationId: "stable-id",
      lastTurnId: "turn",
      agentMessageId: "answer",
      mode: "compressed",
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://codexnest.example/api/v1/threads/thread%2Fid/fork-estimate"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ lastTurnId: "turn", agentMessageId: "answer" }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://codexnest.example/api/v1/threads/thread%2Fid/fork-operations"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          operationId: "stable-id",
          lastTurnId: "turn",
          agentMessageId: "answer",
          mode: "compressed",
        }),
      }),
    );
  });

  it("uses operation-scoped pending draft and queue endpoints", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "message" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await api.updateForkOperationDraft("fork/id", {
      input: "Черновик",
      images: [],
      goalMode: false,
      annotations: [],
    });
    await api.enqueueForkOperation("fork/id", { input: "Следом", clientMessageId: "message" });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://codexnest.example/api/v1/fork-operations/fork%2Fid/draft"),
      expect.objectContaining({ method: "PUT" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://codexnest.example/api/v1/fork-operations/fork%2Fid/queue"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("targets the separate force-restart endpoints", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accepted: true }), {
          headers: { "Content-Type": "application/json" },
          status: 202,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ operation: "idle" }), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await expect(api.forceRestartApp()).resolves.toEqual({ accepted: true });
    await expect(api.forceRestartCodex()).resolves.toMatchObject({ operation: "idle" });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://codexnest.example/api/v1/settings/app/force-restart"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://codexnest.example/api/v1/settings/codex/force-restart"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it.each([false, true])(
    "retries project thread creation with the same ID (without randomUUID: %s)",
    async (withoutRandomUUID) => {
      if (withoutRandomUUID) vi.stubGlobal("crypto", {});
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ thread: { id: "thread" } }), {
            headers: { "Content-Type": "application/json" },
            status: 201,
          }),
        );
      vi.stubGlobal("fetch", fetchMock);
      const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

      const creation = api.createProjectThread("project");
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(creation).resolves.toMatchObject({ thread: { id: "thread" } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstBody = JSON.parse(fetchMock.mock.calls[0]?.[1].body);
      expect(firstBody.clientCreationId).toEqual(expect.any(String));
      expect(firstBody.clientCreationId).not.toBe("");
      expect(JSON.parse(fetchMock.mock.calls[1]?.[1].body)).toEqual(firstBody);
    },
  );

  it("marks only an explicit queued-message retry as an unconfirmed resend", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });
    await api.sendQueuedNow("thread", "message");
    expect(fetchMock.mock.calls[0]![1].body).toBeUndefined();
    await api.sendQueuedNow("thread", "message", true);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ retryUnconfirmed: true });
  });

  it.each([
    ["successful", 200],
    ["error", 500],
  ])("keeps the default timeout active while consuming a %s JSON body", async (_label, status) => {
    vi.useFakeTimers();
    const jsonMock = vi.fn();
    const fetchMock = vi.fn().mockImplementation((_url: URL, init: RequestInit) => {
      jsonMock.mockImplementation(
        () =>
          new Promise((_, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("The operation was aborted", "AbortError")),
              { once: true },
            );
          }),
      );
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: jsonMock,
      } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    const request = api.summary();
    const rejection = expect(request).rejects.toMatchObject(
      status === 200 ? { name: "AbortError" } : { code: "http_error", status: 500 },
    );
    await vi.advanceTimersByTimeAsync(29_999);

    expect(jsonMock).toHaveBeenCalledOnce();
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);

    await rejection;
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not automatically retry turn item reads", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new Error("connection lost"));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    const request = api.readTurnItems("thread/id", "turn/id");
    const rejection = expect(request).rejects.toMatchObject({ code: "connection_failed" });
    await vi.runAllTimersAsync();

    await rejection;
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("requests lightweight summary mode in workerCatalogue", async () => {
    const catalogue = { common: [], projects: [] };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(catalogue), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient({ baseUrl: "https://codexnest.example", token: "token" });

    await expect(api.workerCatalogue(["project-a", "project-b"])).resolves.toEqual(catalogue);

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://codexnest.example/api/v1/workers/catalog"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ projectIds: ["project-a", "project-b"], summary: true }),
      }),
    );
  });
});
