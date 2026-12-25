import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeJsonAtomic } from "../../claude-server/src/io";
import type { AcpClient } from "./acp";
import { paths } from "./config";
import { Engine, type EngineOptions } from "./engine";
import { nativeCredentialPath } from "./native-process";
import {
  chooseFastGeminiModel,
  chooseTitleModel,
  cleanTitle,
  extractTitleFromOutput,
  runPromptOnHelperClient,
  selectHelperModel,
  selectMinimalEffort,
  TitleHelperError,
  WarmAcpHelperPool,
  type HelperAcpClient,
  type TitleDiagnosticEvent,
} from "./title";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

class FakeHelperAcp extends EventEmitter implements HelperAcpClient {
  calls: Array<{ method: string; params: any }> = [];
  closed = false;
  started = false;
  sessionSeq = 0;
  private modelBySession = new Map<string, string>();
  private effortBySession = new Map<string, string>();
  private configFactory: (model: string, effort: string) => any[];
  onPrompt?: (
    sessionId: string,
    params: any,
    emitChunk: (text: string) => void,
    client: FakeHelperAcp,
  ) => Promise<any>;

  constructor(
    configFactory?: (model: string, effort: string) => any[],
    onPrompt?: FakeHelperAcp["onPrompt"],
  ) {
    super();
    this.configFactory =
      configFactory ??
      ((model, effort) => [
        {
          id: "model",
          category: "model",
          currentValue: model,
          options: [
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: effort,
          options: [
            { value: "minimal", name: "Minimal" },
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ]);
    this.onPrompt = onPrompt;
  }

  async start() {
    this.started = true;
    return { protocolVersion: 1 };
  }

  async request<T = any>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "session/new") {
      const sessionId = `helper-s-${++this.sessionSeq}`;
      const defaultModel = "gemini-4-carbon";
      const defaultEffort = "high";
      this.modelBySession.set(sessionId, defaultModel);
      this.effortBySession.set(sessionId, defaultEffort);
      return {
        sessionId,
        configOptions: this.configFactory(defaultModel, defaultEffort),
      } as T;
    }
    if (method === "session/set_config_option") {
      const { sessionId, configId, value } = params;
      if (configId === "model") {
        this.modelBySession.set(sessionId, value);
      } else {
        this.effortBySession.set(sessionId, value);
      }
      return {
        configOptions: this.configFactory(
          this.modelBySession.get(sessionId) ?? "gemini-4-carbon",
          this.effortBySession.get(sessionId) ?? "high",
        ),
      } as T;
    }
    if (method === "session/prompt") {
      const sessionId = params.sessionId as string;
      const emitChunk = (text: string) => {
        this.emit("notification", "session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
      };
      if (this.onPrompt) {
        return (await this.onPrompt(sessionId, params, emitChunk, this)) as T;
      }
      emitChunk('{"title":"Default Helper Title"}');
      return { stopReason: "end_turn" } as T;
    }
    return {} as T;
  }

  notify(method: string, params: unknown) {
    this.calls.push({ method, params });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("disconnected");
  }

  async closeAndWait() {
    this.close();
  }
}

class FakeWorkingAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{ resolve(value: any): void; reject(error: Error): void }> = [];
  closed = false;
  model = "gemini-4-carbon";
  availableModels = [
    { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ];

  async start() {
    return { protocolVersion: 1 };
  }

  request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/prompt") {
      return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    }
    if (method === "session/set_config_option" && params.configId === "model") {
      this.model = params.value;
    }
    return Promise.resolve({
      sessionId: "native-working-session",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: this.model,
          options: this.availableModels,
        },
      ],
    });
  }

  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }

  close() {
    this.closed = true;
    this.emit("disconnected");
  }

  update(update: any) {
    this.emit("notification", "session/update", {
      sessionId: "native-working-session",
      update,
    });
  }
}

describe("Gemini title model and effort selection", () => {
  it("prefers explicit titleModel, then Gemini flash-lite, then Gemini flash, never heavy session models", () => {
    const models = [
      { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
      { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
      { id: "gemini-2.5-flash-lite", displayName: "Gemini 2.5 Flash Lite" },
    ];
    expect(chooseTitleModel(models, "gemini-3-flash")).toBe("gemini-3-flash");
    expect(chooseTitleModel(models, "default")).toBe("gemini-2.5-flash-lite");
    expect(chooseTitleModel(models)).toBe("gemini-2.5-flash-lite");
    expect(
      chooseTitleModel([
        { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
        { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash (High)" },
        { id: "gemini-3.8-flash-low", displayName: "Gemini 3.8 Flash (Low)" },
      ]),
    ).toBe("gemini-3.8-flash-low");
    expect(
      chooseTitleModel([
        { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
        { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      ]),
    ).toBeUndefined();
    expect(
      chooseFastGeminiModel(
        [
          { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
          { id: "gemini-pro-orchestrator", displayName: "Orchestrator" },
          { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
        ],
        { allowNonFlashFallback: true },
      ),
    ).toBe("gemini-4-carbon");
  });

  it("falls back to available flash model in configOptions when preferred model is absent", () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-carbon",
        options: [
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      },
    ];
    expect(selectHelperModel(configOptions, "gemini-3.8-flash")).toEqual({
      configId: "model",
      value: "gemini-2.5-flash",
      alreadySelected: false,
    });
    expect(selectHelperModel(configOptions, "gemini-4-carbon")).toEqual({
      configId: "model",
      value: "gemini-4-carbon",
      alreadySelected: true,
      fallbackValue: "gemini-2.5-flash",
    });
  });

  it("selects minimal thought_level/effort in order none -> minimal -> low -> lightest", () => {
    expect(
      selectMinimalEffort([
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "high", name: "High" },
            { value: "low", name: "Low" },
            { value: "none", name: "None" },
          ],
        },
      ]),
    ).toEqual({ configId: "thought_level", value: "none", alreadySelected: false });

    expect(
      selectMinimalEffort([
        {
          id: "thinking_level",
          currentValue: "medium",
          options: [
            {
              group: "levels",
              options: [
                { value: "medium", name: "Medium" },
                { value: "minimal", name: "Minimal" },
                { value: "low", name: "Low" },
              ],
            },
          ],
        },
      ]),
    ).toEqual({ configId: "thinking_level", value: "minimal", alreadySelected: false });

    expect(
      selectMinimalEffort([
        {
          id: "effort",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ]),
    ).toEqual({ configId: "effort", value: "low", alreadySelected: true });
  });

  it("rejects CLI warning banners in cleanTitle and classifies them in extractTitleFromOutput", () => {
    expect(cleanTitle("⚠ Authentication required. Please sign in.")).toBeNull();
    expect(cleanTitle('{"title":"Быстрый заголовок"}')).toBe("Быстрый заголовок");

    expect(() => extractTitleFromOutput("")).toThrowError(TitleHelperError);
    try {
      extractTitleFromOutput("⚠ Authentication required. Token has expired.");
    } catch (error) {
      expect(error).toBeInstanceOf(TitleHelperError);
      expect((error as TitleHelperError).reason).toBe("auth_error");
      expect((error as TitleHelperError).retryable).toBe(true);
      expect((error as TitleHelperError).invalidateHelper).toBe(true);
    }
    try {
      extractTitleFromOutput("⚠ Individual quota reached. Resets in 2h.");
    } catch (error) {
      expect(error).toBeInstanceOf(TitleHelperError);
      expect((error as TitleHelperError).reason).toBe("quota_error");
      expect((error as TitleHelperError).retryable).toBe(false);
    }
    try {
      extractTitleFromOutput("⚠ UNAVAILABLE (code 503): service unavailable");
    } catch (error) {
      expect(error).toBeInstanceOf(TitleHelperError);
      expect((error as TitleHelperError).reason).toBe("cli_warning");
      expect((error as TitleHelperError).retryable).toBe(true);
    }
  });
});

describe("WarmAcpHelperPool", () => {
  it("reuses warm unprivileged client, isolates concurrent sessionId updates, sets model + minimal effort, and handles per-session cancel", async () => {
    const createdClients: FakeHelperAcp[] = [];
    const closedConnections: number[] = [];
    let tokenFingerprint = "tok-v1";
    let fingerprint = "proxy-v1";
    let connSeq = 0;

    const gates = new Map<string, () => void>();
    const pool = new WarmAcpHelperPool({
      idleMs: 100,
      inspectKey: async (accountId) => ({
        ok: true,
        accountId: accountId ?? "acc-1",
        fingerprint,
        tokenFingerprint,
        tokenExpiryMs: Date.now() + 3_600_000,
      }),
      openConnection: async (accountId) => {
        const id = ++connSeq;
        return {
          ok: true,
          connection: {
            accountId: accountId ?? "acc-1",
            fingerprint,
            tokenFingerprint,
            tokenExpiryMs: Date.now() + 3_600_000,
            native: { agyBin: "/bin/true", nativeDir: "/tmp/unused" },
            env: {},
            close: async () => {
              closedConnections.push(id);
            },
          },
        };
      },
      createClient: () => {
        const client = new FakeHelperAcp(undefined, async (sessionId, params, emitChunk) => {
          const text = String(params.prompt?.[0]?.text ?? "");
          if (text.includes("HOLD:")) {
            await new Promise<void>((resolve) => gates.set(sessionId, resolve));
          }
          emitChunk(JSON.stringify({ title: `Title for ${text}` }));
          return { stopReason: "end_turn" };
        });
        createdClients.push(client);
        return client;
      },
    });
    cleanups.push(() => pool.close());

    // Two concurrent prompts share a single warm helper client and keep updates isolated by sessionId.
    const [r1, r2] = await Promise.all([
      pool.runPrompt("acc-1", { prompt: "HOLD:Alpha" }),
      pool.runPrompt("acc-1", { prompt: "HOLD:Beta" }),
      (async () => {
        await vi.waitFor(() => expect(gates.size).toBe(2));
        for (const release of gates.values()) release();
        gates.clear();
      })(),
    ]);

    expect(createdClients).toHaveLength(1);
    const firstClient = createdClients[0]!;
    expect(r1.output).toBe('{"title":"Title for HOLD:Alpha"}');
    expect(r2.output).toBe('{"title":"Title for HOLD:Beta"}');
    expect(r1.model).toBe("gemini-3.5-flash-lite");
    expect(r1.effort).toBe("minimal");
    expect(r1.warmReused || r2.warmReused).toBe(true);

    const newCalls = firstClient.calls.filter((c) => c.method === "session/new");
    expect(newCalls).toHaveLength(2);
    expect(newCalls[0]!.params.disableBuiltInTools).toBe(true);
    expect(newCalls[0]!.params.mcpServers).toEqual([]);
    const cfgCalls = firstClient.calls.filter((c) => c.method === "session/set_config_option");
    expect(cfgCalls).toContainEqual({
      method: "session/set_config_option",
      params: { sessionId: "helper-s-1", configId: "model", value: "gemini-3.5-flash-lite" },
    });
    expect(cfgCalls).toContainEqual({
      method: "session/set_config_option",
      params: { sessionId: "helper-s-1", configId: "thought_level", value: "minimal" },
    });

    // Aborting one prompt sends session/cancel without closing the shared warm client.
    const abortCtrl = new AbortController();
    const abortedPrompt = pool.runPrompt("acc-1", {
      prompt: "HOLD:Aborted",
      signal: abortCtrl.signal,
    });
    const survivingPrompt = pool.runPrompt("acc-1", { prompt: "HOLD:Surviving" });
    await vi.waitFor(() => expect(gates.size).toBe(2));
    abortCtrl.abort();
    await expect(abortedPrompt).rejects.toMatchObject({ reason: "aborted" });
    expect(firstClient.closed).toBe(false);
    expect(firstClient.calls.some((c) => c.method === "session/cancel")).toBe(true);
    for (const release of gates.values()) release();
    gates.clear();
    const survived = await survivingPrompt;
    expect(survived.output).toBe('{"title":"Title for HOLD:Surviving"}');
    expect(survived.warmReused).toBe(true);

    // Token rotation invalidates the old warm client and opens a fresh one.
    tokenFingerprint = "tok-v2";
    const r3 = await pool.runPrompt("acc-1", { prompt: "Gamma" });
    expect(createdClients).toHaveLength(2);
    expect(firstClient.closed).toBe(true);
    expect(closedConnections).toEqual([1]);
    expect(r3.warmReused).toBe(false);

    // Proxy change invalidates again.
    fingerprint = "proxy-v2";
    await pool.runPrompt("acc-1", { prompt: "Delta" });
    expect(createdClients).toHaveLength(3);
    expect(closedConnections).toEqual([1, 2]);

    // Idle TTL closes the warm client automatically.
    await vi.waitFor(() => expect(createdClients[2]!.closed).toBe(true), { timeout: 1_500 });
    expect(closedConnections).toEqual([1, 2, 3]);
  });

  it("re-reads thought_level from updated configOptions returned after switching model", async () => {
    const client = new FakeHelperAcp((model, effort) => {
      if (model === "gemini-4-carbon") {
        return [
          {
            id: "model",
            category: "model",
            currentValue: model,
            options: [
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ];
      }
      return [
        {
          id: "model",
          category: "model",
          currentValue: model,
          options: [
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: effort === "low" ? "low" : "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ];
    });

    const result = await runPromptOnHelperClient(client, { prompt: "Test" });
    expect(result.model).toBe("gemini-3.8-flash");
    expect(result.effort).toBe("low");
    expect(client.calls.filter((c) => c.method === "session/set_config_option")).toEqual([
      {
        method: "session/set_config_option",
        params: { sessionId: "helper-s-1", configId: "model", value: "gemini-3.8-flash" },
      },
      {
        method: "session/set_config_option",
        params: { sessionId: "helper-s-1", configId: "thought_level", value: "low" },
      },
    ]);
  });

  it("does not classify a client.start() failure as aborted for a second concurrent caller when the first caller aborts", async () => {
    let rejectStart!: (error: Error) => void;
    let startCalled = false;

    const pool = new WarmAcpHelperPool({
      idleMs: 100,
      inspectKey: async (accountId) => ({
        ok: true,
        accountId: accountId ?? "acc-1",
        fingerprint: "proxy-v1",
        tokenFingerprint: "tok-v1",
        tokenExpiryMs: Date.now() + 3_600_000,
      }),
      openConnection: async (accountId) => ({
        ok: true,
        connection: {
          accountId: accountId ?? "acc-1",
          fingerprint: "proxy-v1",
          tokenFingerprint: "tok-v1",
          tokenExpiryMs: Date.now() + 3_600_000,
          native: { agyBin: "/bin/true", nativeDir: "/tmp/unused" },
          env: {},
          close: async () => undefined,
        },
      }),
      createClient: () => {
        const client = new FakeHelperAcp();
        client.start = () => {
          startCalled = true;
          return new Promise((_resolve, reject) => {
            rejectStart = reject;
          });
        };
        return client;
      },
    });
    cleanups.push(() => pool.close());

    const firstAbort = new AbortController();
    const first = pool.runPrompt("acc-1", { prompt: "First", signal: firstAbort.signal });
    const second = pool.runPrompt("acc-1", { prompt: "Second" });

    await vi.waitFor(() => expect(startCalled).toBe(true));
    firstAbort.abort();
    await expect(first).rejects.toMatchObject({
      stage: "initialize",
      reason: "aborted",
      retryable: false,
    });

    rejectStart(new Error("CLI failed during initialize"));
    await expect(second).rejects.toMatchObject({
      stage: "initialize",
      reason: "error",
      retryable: true,
    });
  });

  it("retires a warm client on timeout for future callers without killing a parallel in-flight prompt", async () => {
    const createdClients: FakeHelperAcp[] = [];
    const closedConnections: number[] = [];
    const gates = new Map<string, () => void>();
    let connSeq = 0;

    const pool = new WarmAcpHelperPool({
      idleMs: 60_000,
      inspectKey: async (accountId) => ({
        ok: true,
        accountId: accountId ?? "acc-1",
        fingerprint: "proxy-v1",
        tokenFingerprint: "tok-v1",
        tokenExpiryMs: Date.now() + 3_600_000,
      }),
      openConnection: async (accountId) => {
        const id = ++connSeq;
        return {
          ok: true,
          connection: {
            accountId: accountId ?? "acc-1",
            fingerprint: "proxy-v1",
            tokenFingerprint: "tok-v1",
            tokenExpiryMs: Date.now() + 3_600_000,
            native: { agyBin: "/bin/true", nativeDir: "/tmp/unused" },
            env: {},
            close: async () => {
              closedConnections.push(id);
            },
          },
        };
      },
      createClient: () => {
        const client = new FakeHelperAcp(undefined, async (sessionId, params, emitChunk) => {
          const text = String(params.prompt?.[0]?.text ?? "");
          if (text === "TIMEOUT") {
            throw new Error("Antigravity did not respond in time");
          }
          if (text === "HOLD_S2") {
            await new Promise<void>((resolve) => gates.set(sessionId, resolve));
          }
          emitChunk(JSON.stringify({ title: `Title ${text}` }));
          return { stopReason: "end_turn" };
        });
        createdClients.push(client);
        return client;
      },
    });
    cleanups.push(() => pool.close());

    const p2 = pool.runPrompt("acc-1", { prompt: "HOLD_S2" });
    await vi.waitFor(() => expect(gates.size).toBe(1));

    const p1 = pool.runPrompt("acc-1", { prompt: "TIMEOUT" });
    await expect(p1).rejects.toMatchObject({
      stage: "prompt",
      reason: "timeout",
      retryable: true,
      invalidateHelper: true,
    });

    // Soft retire (including pool.retire from caller) must keep client1 alive while p2 is in-flight.
    const client1 = createdClients[0]!;
    pool.retire("acc-1");
    expect(client1.closed).toBe(false);
    expect(closedConnections).toEqual([]);
    expect(client1.calls.some((c) => c.method === "session/cancel")).toBe(true);

    // Future caller opens a fresh warm client without waiting for retired client1.
    const r3 = await pool.runPrompt("acc-1", { prompt: "FRESH_S3" });
    expect(createdClients).toHaveLength(2);
    expect(r3.warmReused).toBe(false);
    expect(r3.output).toBe('{"title":"Title FRESH_S3"}');
    expect(client1.closed).toBe(false);

    // Once p2 completes, retired client1 disposes cleanly while client2 remains warm.
    for (const release of gates.values()) release();
    gates.clear();
    const r2 = await p2;
    expect(r2.output).toBe('{"title":"Title HOLD_S2"}');
    await vi.waitFor(() => expect(client1.closed).toBe(true));
    expect(closedConnections).toEqual([1]);
    expect(createdClients[1]!.closed).toBe(false);
  });
});

async function setupRootEngine(options?: EngineOptions, envOverrides?: NodeJS.ProcessEnv) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-fast-title-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: join(root, "config"),
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_RUNTIME_DIR: join(root, "run"),
      GEMININEST_AGY_BIN: "/bin/true",
      GEMININEST_ROOT_WORKING_ACP: "1",
      ...envOverrides,
    }),
    token: "t".repeat(48),
  };
  await writeJsonAtomic(join(config.configDir, "connection.json"), {
    proxy: "http://unused.example:3128",
    authenticated: true,
  });
  const workingClients: FakeWorkingAcp[] = [];
  const engine = new Engine(
    config,
    () => {
      const fake = new FakeWorkingAcp();
      workingClients.push(fake);
      return fake as unknown as AcpClient;
    },
    options,
  );
  await engine.initialize();
  cleanups.push(() => engine.close());
  const project = await engine.addProject(root);
  return { engine, workingClients, project, root, config };
}

describe("Engine fast parallel title generation", () => {
  it("runs read-only titles immediately in parallel while rootWorkingAcp is active/warm without closing it and selects fast flash model", async () => {
    const observedModels: Array<string | undefined> = [];
    const activeStarts: string[] = [];
    const resolvers: Array<() => void> = [];
    const generateTitleReadOnly = vi.fn(async (prompt: string, model?: string) => {
      observedModels.push(model);
      activeStarts.push(prompt);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      return `Заголовок: ${prompt}`;
    });
    const generateTitle = vi.fn(async () => "Ordinary Fallback");
    const diagnostics: TitleDiagnosticEvent[] = [];

    const { engine, workingClients, project } = await setupRootEngine({
      rootIdleReleaseMs: 120_000,
      generateTitleReadOnly,
      generateTitle,
    });
    engine.on("titleDiagnostic", (event: TitleDiagnosticEvent) => diagnostics.push(event));

    // Populate model catalog and set session to a heavy model.
    engine.data.models = [
      {
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        description: "",
        isDefault: true,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        description: "",
        isDefault: false,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
      {
        id: "gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        description: "",
        isDefault: false,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ];

    const { thread: t1 } = await engine.createThread(project.id, "c1");
    const { thread: t2 } = await engine.createThread(project.id, "c2");
    const { thread: t3 } = await engine.createThread(project.id, "c3");
    await engine.settings(t1.id, { model: "claude-opus-4-6" });

    // Send messages in all three threads while rootWorkingAcp is actively running.
    await engine.send(t1.id, { input: "Задача один", clientMessageId: "m1" });
    await engine.send(t2.id, { input: "Задача два", clientMessageId: "m2" });
    await engine.send(t3.id, { input: "Задача три", clientMessageId: "m3" });

    // All three read-only title generations start concurrently right away!
    await vi.waitFor(() => expect(activeStarts).toHaveLength(3));
    expect(workingClients).toHaveLength(1);
    expect(workingClients[0]!.closed).toBe(false);
    expect(generateTitle).not.toHaveBeenCalled();

    // Heavy session model (claude-opus-4-6) was NOT passed; fast flash model was selected instead.
    expect(observedModels).toEqual(["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.8-flash"]);

    // Resolve titles while turns are STILL running!
    for (const release of resolvers.splice(0)) release();
    await vi.waitFor(() => expect(engine.summary(t1.id).title).toBe("Заголовок: Задача один"));
    await vi.waitFor(() => expect(engine.summary(t2.id).title).toBe("Заголовок: Задача два"));
    await vi.waitFor(() => expect(engine.summary(t3.id).title).toBe("Заголовок: Задача три"));

    // Warm rootWorkingAcp client remained open the entire time.
    expect(workingClients[0]!.closed).toBe(false);
    expect(generateTitle).not.toHaveBeenCalled();

    // Late session_info_update must not overwrite generatedTitle.
    workingClients[0]!.update({ sessionUpdate: "session_info_update", title: "Late ACP Title" });
    expect(engine.summary(t1.id).title).toBe("Заголовок: Задача один");

    // Diagnostics never leak user prompt text or title text.
    expect(diagnostics.length).toBe(3);
    const serializedDiag = JSON.stringify(diagnostics);
    expect(serializedDiag).not.toContain("Задача один");
    expect(serializedDiag).not.toContain("Заголовок:");
  });

  it("retries read-only title generation with backoff and falls back to deferred ordinary generator after root release", async () => {
    let roCalls = 0;
    const generateTitleReadOnly = vi.fn(async () => {
      roCalls++;
      throw new TitleHelperError("snapshot", "expired_snapshot", true, false);
    });
    const generateTitle = vi.fn(async () => "Заголовок из fallback");
    const diagnostics: TitleDiagnosticEvent[] = [];

    const { engine, workingClients, project } = await setupRootEngine({
      rootIdleReleaseMs: 0,
      titleRetryDelaysMs: [15, 20],
      generateTitleReadOnly,
      generateTitle,
    });
    engine.on("titleDiagnostic", (event: TitleDiagnosticEvent) => diagnostics.push(event));

    const { thread } = await engine.createThread(project.id, "c-fallback");
    await engine.send(thread.id, { input: "Секретный промпт пользователя", clientMessageId: "m1" });

    // Wait for all read-only retries (initial + 2 backoff retries = 3 attempts) while turn is active.
    await vi.waitFor(() => expect(roCalls).toBe(3), { timeout: 2_000 });
    expect(generateTitle).not.toHaveBeenCalled();
    expect(diagnostics.some((d) => d.outcome === "retry_scheduled")).toBe(true);
    expect(diagnostics.some((d) => d.outcome === "deferred_fallback")).toBe(true);

    // Once the root turn completes and rootWorkingAcp releases, ordinary fallback runs and sets the title!
    workingClients[0]!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).title).toBe("Заголовок из fallback"), {
      timeout: 2_000,
    });
    expect(generateTitle).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(diagnostics)).not.toContain("Секретный промпт");
  });

  it("cancels in-flight read-only title generation on rename or archive and preempts/resumes on updateAccountProxy", async () => {
    let firstSignal: AbortSignal | undefined;
    let calls = 0;
    const generateTitleReadOnly = vi.fn(
      async (prompt: string, _model?: string, signal?: AbortSignal) => {
        calls++;
        if (prompt === "Переименовать") {
          firstSignal = signal;
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return "Не должно примениться";
        }
        if (prompt === "Прокси-тест" && calls <= 2) {
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return null;
        }
        return `Готово: ${prompt}`;
      },
    );

    const { engine, workingClients, project } = await setupRootEngine({
      rootIdleReleaseMs: 0,
      titleRetryDelaysMs: [20],
      generateTitleReadOnly,
    });

    // 1. User rename cancels in-flight read-only generation.
    const { thread: tRename } = await engine.createThread(project.id, "c-rename");
    await engine.send(tRename.id, { input: "Переименовать", clientMessageId: "r1" });
    await vi.waitFor(() => expect(firstSignal).toBeDefined());
    await engine.patchThread(tRename.id, { title: "Моё название" });
    expect(firstSignal?.aborted).toBe(true);
    workingClients[0]!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(tRename.id).state).toBe("completed"));
    await delay(40);
    expect(engine.summary(tRename.id).title).toBe("Моё название");

    // 2. updateAccountProxy preempts active read-only generation and resumes it afterwards.
    const { thread: tProxy } = await engine.createThread(project.id, "c-proxy");
    await engine.send(tProxy.id, { input: "Прокси-тест", clientMessageId: "p1" });
    workingClients.at(-1)!.pending.shift()!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(tProxy.id).state).toBe("completed"));
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));

    const accountId = engine.accounts.currentAccount()!.id;
    await engine.updateAccountProxy(accountId, { enabled: false, protocol: "http", value: "" });
    await vi.waitFor(() => expect(engine.summary(tProxy.id).title).toBe("Готово: Прокси-тест"), {
      timeout: 2_000,
    });
  });

  it("cancels in-flight read-only title on archive, honors taskDefaults.titleModel, and uses original user text for worker sessions", async () => {
    let archiveSignal: AbortSignal | undefined;
    const calls: Array<{ prompt: string; model?: string }> = [];
    const generateTitleReadOnly = vi.fn(
      async (prompt: string, model?: string, signal?: AbortSignal) => {
        calls.push({ prompt, model });
        if (prompt === "Архивировать") {
          archiveSignal = signal;
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return "Не должно примениться";
        }
        return "Воркер быстрый заголовок";
      },
    );

    const { engine, workingClients, project } = await setupRootEngine({
      rootIdleReleaseMs: 120_000,
      generateTitleReadOnly,
    });
    engine.data.taskDefaults.titleModel = "gemini-custom-fast";

    // 1. Archiving cancels in-flight read-only generation.
    const { thread: tArchive } = await engine.createThread(project.id, "c-archive");
    await engine.send(tArchive.id, { input: "Архивировать", clientMessageId: "a1" });
    await vi.waitFor(() => expect(archiveSignal).toBeDefined());
    await engine.patchThread(tArchive.id, { archived: true });
    expect(archiveSignal?.aborted).toBe(true);
    await delay(30);
    expect(engine.summary(tArchive.id).title).toBe("Архивировать");

    // 2. Worker session uses original user input and ignores session_info_update.
    const { thread: tWorker } = await engine.createThread(project.id, "c-worker", {
      workerContext: "Секретная системная инструкция работника",
    });
    engine.setWorkerSummaryProvider((id) =>
      id === tWorker.id ? { workerSession: { workerId: "w1", name: "Бэкенд" } } : {},
    );
    await engine.send(tWorker.id, {
      input: "Ускорить генерацию заголовков",
      clientMessageId: "w1",
    });
    workingClients[0]!.update({
      sessionUpdate: "session_info_update",
      title: "Системная инструкция",
    });
    await vi.waitFor(() =>
      expect(engine.summary(tWorker.id).title).toBe("Воркер быстрый заголовок"),
    );
    workingClients[0]!.update({ sessionUpdate: "session_info_update", title: "Поздний ACP" });
    expect(engine.summary(tWorker.id).title).toBe("Воркер быстрый заголовок");
    expect(calls).toContainEqual({
      prompt: "Ускорить генерацию заголовков",
      model: "gemini-custom-fast",
    });
  });

  it("runs real WarmAcpHelperPool + read-only OAuth snapshot without refresh_token end-to-end with mock agy script and recovers after token sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemininest-title-e2e-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const runtimeDir = join(root, "run");
    const auditLog = join(root, "audit.jsonl");
    const fakeAgy = join(root, "fake-agy.mjs");

    // Mock agy CLI script speaking ACP v1 NDJSON.
    await writeFile(
      fakeAgy,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.5.29\\n");
  process.exit(0);
}
const dirIdx = args.indexOf("--gemini-dir");
const geminiDir = dirIdx >= 0 ? args[dirIdx + 1] : "";
const credPath = join(geminiDir, "gemininest", "antigravity-oauth-token");
let cred = null;
try {
  cred = JSON.parse(readFileSync(credPath, "utf8"));
} catch {}

appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  event: "spawn",
  pid: process.pid,
  hasRefreshToken: Boolean(cred?.token?.refresh_token || cred?.refresh_token),
  accessToken: cred?.token?.access_token ?? null,
}) + "\\n");

let seq = 0;
const state = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    const sessionId = "mock-s-" + (++seq);
    state.set(sessionId, { model: "gemini-4-carbon", effort: "high", disableBuiltInTools: msg.params.disableBuiltInTools });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-4-carbon",
            options: [
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "minimal", name: "Minimal" },
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const s = state.get(msg.params.sessionId);
    if (s) {
      if (msg.params.configId === "model") s.model = msg.params.value;
      if (msg.params.configId === "thought_level") s.effort = msg.params.value;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: s?.model ?? "gemini-4-carbon",
            options: [
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: s?.effort ?? "high",
            options: [
              { value: "minimal", name: "Minimal" },
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    const s = state.get(msg.params.sessionId);
    const text = String(msg.params.prompt?.[0]?.text ?? "");
    const label = text.includes("Вторая задача") ? "Вторая быстрая задача" : "Первая быстрая задача";
    appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
      event: "prompt",
      pid: process.pid,
      sessionId: msg.params.sessionId,
      model: s?.model,
      effort: s?.effort,
      disableBuiltInTools: s?.disableBuiltInTools,
    }) + "\\n");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ title: label }) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
      { mode: 0o755 },
    );

    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: configDir,
        GEMININEST_STATE_DIR: stateDir,
        GEMININEST_RUNTIME_DIR: runtimeDir,
        GEMININEST_AGY_BIN: fakeAgy,
        GEMININEST_ROOT_WORKING_ACP: "1",
      }),
      token: "t".repeat(48),
    };
    const accountId = "11111111-1111-4111-8111-111111111111";
    const credPath = nativeCredentialPath(config.nativeDir);
    await writeJsonAtomic(join(configDir, "accounts.json"), {
      version: 1,
      autoSwitch: true,
      warmLimits: false,
      currentAccountId: accountId,
      accounts: [
        {
          id: accountId,
          email: "fixture@example.test",
          plan: null,
          authenticated: true,
          proxy: null,
          proxyConfigured: true,
          credentialPath: null,
          legacy: true,
          rateLimits: {
            limits: null,
            updatedAt: null,
            refreshing: false,
            refreshError: false,
          },
          connectionError: null,
        },
      ],
    });
    // Start with an EXPIRED access_token + real refresh_token on disk to test backoff recovery!
    await mkdir(join(config.nativeDir, "gemininest"), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(credPath, {
      auth_method: "consumer",
      token: {
        access_token: "expired-access",
        refresh_token: "super-secret-refresh-token",
        expiry: new Date(Date.now() - 60_000).toISOString(),
      },
    });

    const workingClients: FakeWorkingAcp[] = [];
    const engine = new Engine(
      config,
      () => {
        const fake = new FakeWorkingAcp();
        workingClients.push(fake);
        return fake as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        rootIdleReleaseMs: 120_000,
        titleRetryDelaysMs: [60, 120, 200],
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    const project = await engine.addProject(root);
    const { thread: t1 } = await engine.createThread(project.id, "e2e-1");
    await engine.send(t1.id, { input: "Первая задача для e2e", clientMessageId: "e1" });

    // Simulate CredentialSyncer writing a fresh access_token to disk 40ms later while rootWorkingAcp is active!
    await delay(40);
    await writeJsonAtomic(credPath, {
      auth_method: "consumer",
      token: {
        access_token: "fresh-valid-access",
        refresh_token: "super-secret-refresh-token",
        expiry: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });

    await vi.waitFor(() => expect(engine.summary(t1.id).title).toBe("Первая быстрая задача"), {
      timeout: 5_000,
    });

    // Send second thread — should reuse the SAME warm helper PID!
    const { thread: t2 } = await engine.createThread(project.id, "e2e-2");
    await engine.send(t2.id, { input: "Вторая задача для e2e", clientMessageId: "e2" });
    await vi.waitFor(() => expect(engine.summary(t2.id).title).toBe("Вторая быстрая задача"), {
      timeout: 5_000,
    });

    // Root working client was NEVER closed!
    expect(workingClients).toHaveLength(1);
    expect(workingClients[0]!.closed).toBe(false);

    const records = (await readFile(auditLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const spawns = records.filter((r) => r.event === "spawn");
    const prompts = records.filter((r) => r.event === "prompt");

    // Warm helper spawned ONCE and NEVER received refresh_token!
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      hasRefreshToken: false,
      accessToken: "fresh-valid-access",
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatchObject({
      pid: spawns[0].pid,
      model: "gemini-3.5-flash-lite",
      effort: "minimal",
      disableBuiltInTools: true,
    });
    expect(prompts[1]).toMatchObject({
      pid: spawns[0].pid,
      model: "gemini-3.5-flash-lite",
      effort: "minimal",
      disableBuiltInTools: true,
    });
  });
});
