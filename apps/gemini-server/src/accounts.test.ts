import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GeminiAccountsStatus, ServerFrame } from "@codexnest/protocol";
import { writeJsonAtomic } from "../../claude-server/src/io";
import {
  AUTH_CONTINUATION_MESSAGE,
  QUOTA_CONTINUATION_MESSAGE,
} from "../../claude-server/src/quota-recovery";
import {
  classifyGeminiTransientWarningMessage,
  classifyGeminiTurnFailure,
  classifyGeminiWarningMessage,
  effectiveFiveHourReset,
  FIVE_HOURS_MS,
  GeminiAccounts,
  isFiveHourWindowIdle,
  isGeminiTransientTurnError,
  parseGeminiResetDurationMs,
  WARM_SLOT_TOLERANCE_MS,
} from "./accounts";
import type { AcpClient } from "./acp";
import { buildApp } from "./app";
import { paths } from "./config";
import { Engine } from "./engine";
import {
  buildBwrapArgs,
  bwrapSupport,
  nativeConnection,
  nativeCredentialPath,
  spawnNative,
  withNativeCredentialLock,
} from "./native-process";
import { parseGeminiUsageDetailed, type GeminiUsageDetails } from "./rate-limits";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeConfig(prefix: string, overrides: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    config: {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: "/bin/true",
        ...overrides,
      }),
      token: "t".repeat(48),
    },
  };
}

class MultiAccountFakeAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{
    promptText: string;
    resolve(value: any): void;
    reject(error: Error): void;
  }> = [];
  constructor(readonly accountId: string) {
    super();
  }
  async start() {
    return { protocolVersion: 1 };
  }
  request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/prompt") {
      const promptText = params.prompt?.[0]?.text ?? "";
      return new Promise((resolve, reject) => this.pending.push({ promptText, resolve, reject }));
    }
    return Promise.resolve({
      sessionId: params.sessionId ?? "shared-native-session",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-carbon",
          options: [{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
        },
      ],
    });
  }
  notify(method: string, params: any) {
    this.calls.push({ method, params });
  }
  close() {
    this.emit("disconnected");
  }
}

describe("Gemini multi-account helpers", () => {
  it("distinguishes Antigravity un-warmed sliding 5h windows from ticking windows", () => {
    const now = 1_800_000_000_000;
    // Un-warmed Antigravity placeholder: 0% used and resetsAt == now + 5h
    const slidingIdle = {
      usedPercent: 0,
      windowDurationMins: 300,
      resetsAt: now + FIVE_HOURS_MS,
    };
    expect(isFiveHourWindowIdle(slidingIdle, now)).toBe(true);
    expect(effectiveFiveHourReset(slidingIdle, now)).toBe(Number.POSITIVE_INFINITY);

    // Warmed recently by us -> no longer idle even if /usage lags
    const attempt = { at: now - 10_000, succeeded: true };
    expect(isFiveHourWindowIdle(slidingIdle, now, attempt)).toBe(false);
    expect(effectiveFiveHourReset(slidingIdle, now, attempt)).toBe(attempt.at + FIVE_HOURS_MS);

    // Ticking active window (used > 0 or reset strictly earlier than now + 5h - tolerance)
    const ticking = {
      usedPercent: 12,
      windowDurationMins: 300,
      resetsAt: now + 3 * 60 * 60_000,
    };
    expect(isFiveHourWindowIdle(ticking, now)).toBe(false);
    expect(effectiveFiveHourReset(ticking, now)).toBe(now + 3 * 60 * 60_000);

    // Expired window -> idle again
    expect(
      isFiveHourWindowIdle(
        { usedPercent: 100, windowDurationMins: 300, resetsAt: now - 1_000 },
        now,
      ),
    ).toBe(true);
  });

  it("classifies quota and authentication failures without misclassifying transient overload", () => {
    expect(classifyGeminiTurnFailure(new Error("RESOURCE_EXHAUSTED: 5-hour quota exceeded"))).toBe(
      "quota",
    );
    expect(classifyGeminiTurnFailure(new Error("HTTP 429 rate limit reached"))).toBe("quota");
    expect(classifyGeminiTurnFailure(new Error("UNAUTHENTICATED: invalid_grant"))).toBe(
      "authentication",
    );
    expect(classifyGeminiTurnFailure(new Error("Model is temporarily overloaded"))).toBeNull();
    expect(classifyGeminiTurnFailure(new Error("Context window limit exceeded"))).toBeNull();
  });

  it("classifies standalone Antigravity warning notices and parses reset durations without false positives", () => {
    const now = 1_800_000_000_000;
    expect(parseGeminiResetDurationMs("Resets in 132h10m0s.")).toBe((132 * 60 + 10) * 60_000);
    expect(parseGeminiResetDurationMs("Resets in 4h12m")).toBe((4 * 60 + 12) * 60_000);
    expect(parseGeminiResetDurationMs("Resets in 30m5s.")).toBe((30 * 60 + 5) * 1_000);
    expect(parseGeminiResetDurationMs("No reset timestamp here")).toBeUndefined();

    expect(
      classifyGeminiWarningMessage(
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 132h10m0s.",
        now,
      ),
    ).toEqual({
      reason: "quota",
      resetAt: now + (132 * 60 + 10) * 60_000,
    });
    expect(
      classifyGeminiWarningMessage("  ⚠️ Usage limit exceeded. Resets in 4h12m.\n", now),
    ).toEqual({
      reason: "quota",
      resetAt: now + (4 * 60 + 12) * 60_000,
    });
    expect(
      classifyGeminiWarningMessage("⚠ OAuth token has expired. Please re-authenticate.", now),
    ).toEqual({ reason: "authentication" });

    // Ordinary assistant responses quoting or explaining the warning must NOT match.
    expect(
      classifyGeminiWarningMessage(
        'The CLI printed "⚠ Individual quota reached. Resets in 132h10m0s." when the account ran out.',
        now,
      ),
    ).toBeNull();
    expect(
      classifyGeminiWarningMessage(
        "Individual quota reached. Please upgrade your subscription to increase your limits.",
        now,
      ),
    ).toBeNull();
    expect(
      classifyGeminiWarningMessage(
        "⚠ Note: Individual quota reached happens when you exceed the 5-hour cap.",
        now,
      ),
    ).toBeNull();
    expect(classifyGeminiWarningMessage("⚠ Context window limit exceeded.", now)).toBeNull();
    expect(
      classifyGeminiWarningMessage("⚠ Model is temporarily overloaded. Please retry.", now),
    ).toBeNull();
  });

  it("classifies standalone transient warnings and transient turn errors without matching permanent, auth, or quota failures", () => {
    expect(
      classifyGeminiTransientWarningMessage(
        "⚠ NOT_FOUND (code 404): Requested entity was not found.",
      ),
    ).toEqual({
      reason: "transient",
      summary: "NOT_FOUND (code 404): Requested entity was not found.",
    });
    expect(classifyGeminiTransientWarningMessage("⚠️ Requested entity was not found.")).toEqual({
      reason: "transient",
      summary: "Requested entity was not found.",
    });
    expect(
      classifyGeminiTransientWarningMessage("⚠ INTERNAL (code 500): Internal error encountered."),
    ).toEqual({
      reason: "transient",
      summary: "INTERNAL (code 500): Internal error encountered.",
    });
    expect(
      classifyGeminiTransientWarningMessage("⚠ UNAVAILABLE (code 503): Service unavailable."),
    ).toEqual({
      reason: "transient",
      summary: "UNAVAILABLE (code 503): Service unavailable.",
    });
    expect(
      classifyGeminiTransientWarningMessage("⚠ DEADLINE_EXCEEDED (code 504): Request timed out."),
    ).toEqual({
      reason: "transient",
      summary: "DEADLINE_EXCEEDED (code 504): Request timed out.",
    });
    expect(classifyGeminiTransientWarningMessage("⚠ BAD_GATEWAY (code 502): Bad gateway.")).toEqual(
      {
        reason: "transient",
        summary: "BAD_GATEWAY (code 502): Bad gateway.",
      },
    );
    expect(
      classifyGeminiTransientWarningMessage("⚠ Model is temporarily overloaded. Please retry."),
    ).toEqual({
      reason: "transient",
      summary: "Model is temporarily overloaded. Please retry.",
    });
    expect(classifyGeminiTransientWarningMessage("⚠ Service is temporarily unavailable.")).toEqual({
      reason: "transient",
      summary: "Service is temporarily unavailable.",
    });

    // Existing auth/quota warning classifier still returns null for transient errors.
    expect(
      classifyGeminiWarningMessage("⚠ NOT_FOUND (code 404): Requested entity was not found."),
    ).toBeNull();

    // Permanent errors, auth/quota warnings, and ordinary answers must NOT match.
    expect(classifyGeminiTransientWarningMessage("⚠ Context window limit exceeded.")).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage("⚠ INVALID_ARGUMENT (code 400): Invalid request."),
    ).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage("⚠ PERMISSION_DENIED (code 403): Access denied."),
    ).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage("⚠ Model is not available on your plan."),
    ).toBeNull();
    expect(classifyGeminiTransientWarningMessage("⚠ Model is not supported.")).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage("⚠ Individual quota reached. Resets in 4h."),
    ).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage("⚠ OAuth token has expired. Please re-authenticate."),
    ).toBeNull();
    expect(classifyGeminiTransientWarningMessage("⚠ File not found: /tmp/foo.txt")).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage(
        'The CLI printed "⚠ NOT_FOUND (code 404): Requested entity was not found."',
      ),
    ).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage(
        "⚠ Note: NOT_FOUND (code 404) happens when an entity disappears.",
      ),
    ).toBeNull();
    expect(
      classifyGeminiTransientWarningMessage(
        "⚠ NOT_FOUND (code 404)\n\nHere is a multi-paragraph explanation.",
      ),
    ).toBeNull();
    expect(classifyGeminiTransientWarningMessage("⚠ ```\nNOT_FOUND (code 404)\n```")).toBeNull();

    // Rejected session/prompt errors.
    expect(
      isGeminiTransientTurnError(
        new Error("NOT_FOUND (code 404): Requested entity was not found."),
      ),
    ).toBe(true);
    expect(isGeminiTransientTurnError(new Error("INTERNAL (code 500)"))).toBe(true);
    expect(
      isGeminiTransientTurnError(new Error("UNAVAILABLE (code 503): Service unavailable")),
    ).toBe(true);
    expect(isGeminiTransientTurnError(new Error("DEADLINE_EXCEEDED (code 504)"))).toBe(true);
    expect(isGeminiTransientTurnError(new Error("BAD_GATEWAY (code 502)"))).toBe(true);
    expect(isGeminiTransientTurnError(new Error("Model is temporarily overloaded"))).toBe(true);
    expect(isGeminiTransientTurnError(new Error("Service is temporarily unavailable"))).toBe(true);
    expect(isGeminiTransientTurnError(new Error("Internal error encountered"))).toBe(true);

    expect(isGeminiTransientTurnError(new Error("Context window limit exceeded"))).toBe(false);
    expect(isGeminiTransientTurnError(new Error("INVALID_ARGUMENT: bad parameter"))).toBe(false);
    expect(isGeminiTransientTurnError(new Error("PERMISSION_DENIED: forbidden"))).toBe(false);
    expect(isGeminiTransientTurnError(new Error("Model is not available on your plan"))).toBe(
      false,
    );
    expect(isGeminiTransientTurnError(new Error("RESOURCE_EXHAUSTED: 5-hour quota exceeded"))).toBe(
      false,
    );
    expect(isGeminiTransientTurnError(new Error("UNAUTHENTICATED: invalid_grant"))).toBe(false);
    expect(
      isGeminiTransientTurnError(
        new Error("Antigravity CLI disconnected; the request was not replayed"),
      ),
    ).toBe(false);
  });

  it("parses both Gemini and 3p model quota groups", () => {
    const detailed = parseGeminiUsageDetailed({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          plan: "Google AI Ultra",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.7,
                  reset_time: "2026-11-29T18:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.9,
                  reset_time: "2026-12-05T18:00:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: "2026-11-29T19:00:00Z",
                },
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0.5,
                  reset_time: "2026-12-05T18:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(detailed.plan).toBe("Google AI Ultra");
    expect(detailed.primary?.usedPercent).toBe(30);
    expect(detailed.modelLimits?.["3p"]?.primary?.usedPercent).toBe(100);
  });
});

describe("GeminiAccounts multi-account lifecycle, warmup, and auto-switch", () => {
  it("migrates legacy connection.json safely without deleting it and fails closed on invalid proxy", async () => {
    const { config } = await makeConfig("gemininest-migrate-");
    await writeJsonAtomic(join(config.configDir, "connection.json"), {
      proxy: "http://legacy:secret@proxy.example:3128",
      authenticated: true,
      method: "refresh_token",
    });

    const accounts = new GeminiAccounts(config, { poll: false, readVersion: async () => "1.5.9" });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    const status = accounts.status();
    expect(status.cliVersion).toBe("1.5.9");
    expect(status.warmLimits).toBe(false);
    expect(status.autoSwitch).toBe(true);
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0]).toMatchObject({
      authenticated: true,
      proxy: { enabled: true, protocol: "http", host: "proxy.example", port: 3128 },
    });
    expect(status.currentAccountId).toBe(status.accounts[0]!.id);
    expect((await stat(join(config.configDir, "accounts.json"))).mode & 0o777).toBe(0o600);
    // Legacy file remains untouched for rollback safety.
    expect(await readFile(join(config.configDir, "connection.json"), "utf8")).toContain(
      "proxy.example",
    );
  });

  it("supports multiple accounts with distinct proxies via Google OAuth and refresh token", async () => {
    const { config } = await makeConfig("gemininest-multi-", {
      GEMININEST_AGY_BIN: resolve(import.meta.dirname, "../scripts/fixture-agent.mjs"),
    });
    const accounts = new GeminiAccounts(config, {
      poll: false,
      verifyToken: async (refreshToken) => ({
        auth_method: "consumer",
        email: `${refreshToken}@gmail.com`,
        plan: "Google AI Ultra",
        token: { access_token: `access-${refreshToken}`, refresh_token: refreshToken },
      }),
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    // 1. Add first account via Google OAuth with HTTP proxy
    const login = await accounts.startLogin({
      proxy: { enabled: true, protocol: "http", value: "http://user1:pass1@127.0.0.1:9" },
    });
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("waitingCode"));
    expect(accounts.login(login.id).url).toContain("https://accounts.google.com/");
    accounts.submitCode(login.id, "fixture-code");
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("completed"));

    // 2. Add second account via refresh token with SOCKS5 proxy
    const afterSecond = await accounts.importRefreshToken({
      refreshToken: "second-ultra",
      proxy: { enabled: true, protocol: "socks5", value: "socks5://u2:p2@10.0.0.2:1080" },
    });
    expect(afterSecond.accounts).toHaveLength(2);
    expect(afterSecond.accounts[0]).toMatchObject({
      email: "fixture@example.com",
      plan: "Google AI Ultra",
      authenticated: true,
      proxy: { enabled: true, protocol: "http", host: "127.0.0.1", port: 9 },
    });
    expect(afterSecond.accounts[1]).toMatchObject({
      email: "second-ultra@gmail.com",
      plan: "Google AI Ultra",
      authenticated: true,
      proxy: { enabled: true, protocol: "socks5", host: "10.0.0.2", port: 1080 },
    });

    // 3. Add third account with direct connection ("Без прокси")
    const afterThird = await accounts.importRefreshToken({
      refreshToken: "third-direct",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    expect(afterThird.accounts).toHaveLength(3);
    expect(afterThird.accounts[2]!.proxy.enabled).toBe(false);

    // 4. Reject duplicate email when re-logging into a different account
    const firstId = afterThird.accounts[0]!.id;
    await expect(
      accounts.importRefreshToken({
        accountId: firstId,
        refreshToken: "second-ultra",
      }),
    ).rejects.toThrow(/уже добавлен/);
  });

  it("staggers 5-hour warm-ups across free accounts and skips busy accounts", async () => {
    let clock = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-warm-");
    const warmed: Array<{ id: string; at: number }> = [];
    const busy = new Set<string>();
    const usageState = new Map<
      string,
      { used5h: number; reset5h: number | null; used7d: number; reset7d: number }
    >();

    const accounts = new GeminiAccounts(config, {
      now: () => clock,
      poll: false,
      canWarm: (id) => !busy.has(id),
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: `${token}@gmail.com`,
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      readUsage: async (profile) => {
        const entry = usageState.get(profile.id)!;
        return {
          primary: {
            usedPercent: entry.used5h,
            windowDurationMins: 300,
            // Idle accounts report sliding now + 5h just like real Antigravity CLI!
            resetsAt: entry.reset5h ?? clock + FIVE_HOURS_MS,
          },
          secondary: {
            usedPercent: entry.used7d,
            windowDurationMins: 10_080,
            resetsAt: entry.reset7d,
          },
        };
      },
      warmAccount: async (profile) => {
        warmed.push({ id: profile.id, at: clock });
        const entry = usageState.get(profile.id)!;
        entry.used5h = 1;
        entry.reset5h = clock + FIVE_HOURS_MS;
      },
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "acc1",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    await accounts.importRefreshToken({
      refreshToken: "acc2",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const [a1, a2] = accounts.status().accounts;
    usageState.set(a1!.id, {
      used5h: 0,
      reset5h: null,
      used7d: 10,
      reset7d: clock + 2 * 24 * 60 * 60_000, // more urgent weekly quota
    });
    usageState.set(a2!.id, {
      used5h: 0,
      reset5h: null,
      used7d: 50,
      reset7d: clock + 6 * 24 * 60 * 60_000,
    });

    // Warm-up disabled by default -> refresh must NOT warm any account.
    await accounts.refresh();
    expect(warmed).toHaveLength(0);

    // Enable warm-up -> arms immediately and warms the most urgent idle account (a1), spacing a2 by 2.5h!
    await accounts.setWarmLimits(true);
    await accounts.refresh();
    expect(warmed).toEqual([{ id: a1!.id, at: clock }]);

    // 1 hour later -> still before 2.5h spacing slot, so a2 is NOT warmed yet.
    clock += 60 * 60_000;
    await accounts.refresh();
    expect(warmed).toHaveLength(1);

    // At 2.5 hours, mark a2 busy -> skipped while busy!
    clock += 90 * 60_000 + WARM_SLOT_TOLERANCE_MS;
    busy.add(a2!.id);
    await accounts.refresh();
    expect(warmed).toHaveLength(1);

    // Release a2 -> warmed on next refresh!
    busy.delete(a2!.id);
    await accounts.refresh();
    expect(warmed).toHaveLength(2);
    expect(warmed[1]!.id).toBe(a2!.id);
  });

  it("prefers earliest 5h reset, switches accounts on confirmed quota exhaustion, and continues the same session", async () => {
    const now = 1_800_000_000_000;
    const { root, config } = await makeConfig("gemininest-failover-");
    const fakes = new Map<string, MultiAccountFakeAcp>();
    const usageById = new Map<string, { used5h: number; reset5h: number; used7d: number }>();

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new MultiAccountFakeAcp(connection.accountId);
        fakes.set(connection.accountId, fake);
        return fake as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        accounts: {
          now: () => now,
          poll: false,
          readVersion: async () => "1.5.9",
          verifyToken: async (token) => ({
            auth_method: "consumer",
            email: `${token}@gmail.com`,
            token: { access_token: `a-${token}`, refresh_token: token },
          }),
          readUsage: async (profile) => {
            const u = usageById.get(profile.id) ?? {
              used5h: 10,
              reset5h: now + 4 * 60 * 60_000,
              used7d: 10,
            };
            return {
              primary: { usedPercent: u.used5h, windowDurationMins: 300, resetsAt: u.reset5h },
              secondary: {
                usedPercent: u.used7d,
                windowDurationMins: 10_080,
                resetsAt: now + 5 * 24 * 60 * 60_000,
              },
            };
          },
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    await engine.accounts.importRefreshToken({
      refreshToken: "first",
      proxy: { enabled: true, protocol: "http", value: "http://127.0.0.1:10001" },
    });
    await engine.accounts.importRefreshToken({
      refreshToken: "second",
      proxy: { enabled: true, protocol: "http", value: "http://127.0.0.1:10002" },
    });
    const [acc1, acc2] = engine.accounts.status().accounts;

    // acc2 resets sooner -> preferEarlierReset switches selection to acc2
    usageById.set(acc1!.id, { used5h: 20, reset5h: now + 4 * 60 * 60_000, used7d: 10 });
    usageById.set(acc2!.id, { used5h: 30, reset5h: now + 1 * 60 * 60_000, used7d: 10 });
    await engine.accounts.refresh();
    expect(engine.accounts.status().currentAccountId).toBe(acc2!.id);

    // Start a thread on acc2
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "failover-test");
    await engine.send(thread.id, { input: "Solve the task", clientMessageId: "msg-1" });

    const fake2 = fakes.get(acc2!.id)!;
    expect(fake2.pending).toHaveLength(1);
    expect(fake2.pending[0]!.promptText).toBe("Solve the task");

    // Simulate quota exhaustion on acc2 during the turn
    usageById.set(acc2!.id, { used5h: 100, reset5h: now + 1 * 60 * 60_000, used7d: 10 });
    fake2.pending[0]!.reject(new Error("RESOURCE_EXHAUSTED: 5-hour quota limit exceeded"));

    // Engine confirms exhaustion via /usage, rotates to acc1, loads the SAME nativeId, and sends continuation!
    await vi.waitFor(() => {
      const fake1 = fakes.get(acc1!.id);
      expect(fake1?.pending).toHaveLength(1);
    });
    const fake1 = fakes.get(acc1!.id)!;
    expect(
      fake1.calls.some(
        (c) => c.method === "session/load" && c.params.sessionId === "shared-native-session",
      ),
    ).toBe(true);
    expect(fake1.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);
    expect(engine.accounts.status().currentAccountId).toBe(acc1!.id);

    // Complete the continued turn on acc1
    fake1.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));

    // Now test auth failure failover (acc1 loses auth while acc2 has reset)
    usageById.set(acc2!.id, { used5h: 0, reset5h: now + 4 * 60 * 60_000, used7d: 10 });
    await engine.send(thread.id, { input: "Next step", clientMessageId: "msg-2" });
    expect(fake1.pending).toHaveLength(2);
    fake1.pending[1]!.reject(new Error("UNAUTHENTICATED: invalid_grant"));

    await vi.waitFor(() => expect(fake2.pending).toHaveLength(2));
    expect(fake2.pending[1]!.promptText).toBe(AUTH_CONTINUATION_MESSAGE);
    expect(engine.accounts.status().accounts.find((a) => a.id === acc1!.id)?.authenticated).toBe(
      false,
    );
    fake2.pending[1]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
  });

  it("does not switch on unconfirmed transient 429 and waits when all accounts are exhausted", async () => {
    const now = 1_800_000_000_000;
    const { root, config } = await makeConfig("gemininest-wait-");
    const fakes = new Map<string, MultiAccountFakeAcp>();
    const usageById = new Map<string, { used5h: number; reset5h: number; used7d: number }>();

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new MultiAccountFakeAcp(connection.accountId);
        fakes.set(connection.accountId, fake);
        return fake as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        accounts: {
          now: () => now,
          poll: false,
          readVersion: async () => "1.5.9",
          verifyToken: async (token) => ({
            auth_method: "consumer",
            email: `${token}@gmail.com`,
            token: { access_token: `a-${token}`, refresh_token: token },
          }),
          readUsage: async (profile) => {
            const u = usageById.get(profile.id)!;
            return {
              primary: { usedPercent: u.used5h, windowDurationMins: 300, resetsAt: u.reset5h },
              secondary: {
                usedPercent: u.used7d,
                windowDurationMins: 10_080,
                resetsAt: now + 5 * 24 * 60 * 60_000,
              },
            };
          },
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    await engine.accounts.importRefreshToken({
      refreshToken: "only-one",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const acc1 = engine.accounts.status().accounts[0]!;
    usageById.set(acc1.id, { used5h: 40, reset5h: now + 3 * 60 * 60_000, used7d: 10 });

    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "transient-test");

    // 1. Transient 429 while usage shows 40% used -> cancelled, NO switch / NO continuation
    await engine.send(thread.id, { input: "Transient test", clientMessageId: "m1" });
    fakes.get(acc1.id)!.pending[0]!.reject(new Error("HTTP 429 rate limit"));
    await vi.waitFor(() => expect(engine.thread(thread.id).quotaRecovery?.state).toBe("cancelled"));
    expect(fakes.get(acc1.id)!.pending).toHaveLength(1);

    // 2. Confirmed exhaustion with no backup account -> enters waiting, resumes when 2nd account is added!
    usageById.set(acc1.id, { used5h: 100, reset5h: now + 3 * 60 * 60_000, used7d: 10 });
    await engine.send(thread.id, { input: "Exhausted test", clientMessageId: "m2" });
    fakes.get(acc1.id)!.pending[1]!.reject(new Error("RESOURCE_EXHAUSTED: quota exceeded"));
    await vi.waitFor(() => expect(engine.thread(thread.id).quotaRecovery?.state).toBe("waiting"));

    // Add a fresh second account -> waiting thread automatically resumes on it!
    await engine.accounts.importRefreshToken({
      refreshToken: "rescue",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const acc2 = engine.accounts.status().accounts[1]!;
    usageById.set(acc2.id, { used5h: 0, reset5h: now + FIVE_HOURS_MS, used7d: 5 });
    await engine.accounts.refresh(acc2.id);

    await vi.waitFor(() => expect(fakes.get(acc2.id)?.pending).toHaveLength(1));
    expect(fakes.get(acc2.id)!.pending[0]!.promptText).toBe(QUOTA_CONTINUATION_MESSAGE);
    fakes.get(acc2.id)!.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.detail(thread.id).summary.state).toBe("completed"));
  });

  it("exposes authenticated HTTP endpoints for accounts, toggles, proxy updates, select, and remove", async () => {
    const { config } = await makeConfig("gemininest-routes-");
    const engine = new Engine(config, undefined, {
      pollRateLimits: false,
      pollModels: false,
      accounts: {
        poll: false,
        readVersion: async () => "1.5.9",
        verifyToken: async (token) => ({
          auth_method: "consumer",
          email: `${token}@gmail.com`,
          token: { access_token: `a-${token}`, refresh_token: token },
        }),
        readUsage: async () => ({ primary: null, secondary: null }),
      },
    });
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine);
    cleanups.push(() => app.close());

    const headers = { authorization: `Bearer ${config.token}` };

    const initial = await app.inject({ url: "/api/v1/settings/gemini/accounts", headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      cliVersion: "1.5.9",
      autoSwitch: true,
      warmLimits: false,
      accounts: [],
    });

    const toggled = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/gemini/accounts",
      headers,
      payload: { autoSwitch: false, warmLimits: true },
    });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json()).toMatchObject({ autoSwitch: false, warmLimits: true });

    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/settings/gemini/accounts/logins/token",
      headers,
      payload: {
        refreshToken: "api-user",
        proxy: { enabled: true, protocol: "http", value: "http://u:p@127.0.0.1:9" },
      },
    });
    expect(imported.statusCode).toBe(200);
    const id = imported.json().accounts[0].id as string;

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/v1/settings/gemini/accounts/${id}`,
      headers,
      payload: { proxy: { enabled: false, protocol: "http", value: "" } },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().accounts[0].proxy.enabled).toBe(false);

    const selected = await app.inject({
      method: "POST",
      url: `/api/v1/settings/gemini/accounts/${id}/select`,
      headers,
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().currentAccountId).toBe(id);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/settings/gemini/accounts/${id}`,
      headers,
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().accounts).toHaveLength(0);

    let previousRevision = 0;
    for (const response of [initial, toggled, imported, updated, selected, removed]) {
      const { version } = response.json<GeminiAccountsStatus>();
      expect(version?.instanceId).toBe(engine.instanceId);
      expect(version!.revision).toBeGreaterThan(previousRevision);
      previousRevision = version!.revision;
    }
  });

  it.skipIf(!existsSync("/usr/bin/bwrap"))(
    "keeps the token-login error shape and returns bounded, redacted native diagnostics",
    async () => {
      const { root, config } = await makeConfig("gemininest-token-diagnostic-");
      config.agyBin = join(root, "antigravity");
      const outcomePath = join(root, "outcome.json");
      const literal = JSON.stringify(outcomePath);
      await writeFile(
        config.agyBin,
        `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.5.9");
  process.exit(0);
}
if (!args.includes("models")) process.exit(2);
const nativeDir = args[args.indexOf("--gemini_dir") + 1];
const tokenPath = join(nativeDir, "gemininest", "antigravity-oauth-token");
const credential = JSON.parse(readFileSync(tokenPath, "utf8"));
const outcome = JSON.parse(readFileSync(${literal}, "utf8"));
if (outcome.ok) {
  credential.email = "fixture@example.test";
  credential.token.access_token = "fixture-signed-in";
  writeFileSync(tokenPath, JSON.stringify(credential));
  console.log("gemini-fixture  Fixture Model");
} else {
  const refresh = credential.token.refresh_token;
  const formats = outcome.printRefresh
    ? "Echo " + refresh + "\\nEncoded " + encodeURIComponent(refresh)
      + "\\nescaped \\\\u" + refresh.charCodeAt(0).toString(16).padStart(4, "0") + refresh.slice(1)
      + "\\nBase64 " + Buffer.from(refresh).toString("base64url") + "\\n"
    : "";
  process.stdout.write(formats + (outcome.stdout ?? ""));
  process.stderr.write(outcome.stderr ?? "");
  process.exitCode = 7;
}
`,
        { mode: 0o755 },
      );
      vi.stubEnv("HOME", root);
      cleanups.push(async () => vi.unstubAllEnvs());
      const engine = new Engine(config, undefined, {
        pollRateLimits: false,
        pollModels: false,
        accounts: { poll: false },
      });
      await engine.initialize();
      cleanups.push(() => engine.close());
      const app = await buildApp(engine);
      cleanups.push(() => app.close());

      const refreshToken = "synthetic-refresh-A+/@";
      const proxyUser = "fixture-proxy-user";
      const proxyPass = "fixture-proxy+p@ss";
      const proxyUrl = "http://" + proxyUser + ":" + encodeURIComponent(proxyPass) + "@127.0.0.1:9";
      const proxy = { enabled: true, protocol: "http", value: proxyUrl };
      const direct = { enabled: false, protocol: "http", value: "" };
      const login = (input = { refreshToken, proxy }) =>
        app.inject({
          method: "POST",
          url: "/api/v1/settings/gemini/accounts/logins/token",
          headers: { authorization: "Bearer " + config.token },
          payload: input,
        });
      const expectedError = {
        code: "invalid_request",
        message: "Не удалось войти через выбранное подключение. Проверьте токен и прокси.",
      };
      const secrets = [
        refreshToken,
        encodeURIComponent(refreshToken),
        "\\u0073" + refreshToken.slice(1),
        Buffer.from(refreshToken).toString("base64url"),
        proxyUser,
        proxyPass,
        encodeURIComponent(proxyPass),
        Buffer.from(proxyUser + ":" + proxyPass).toString("base64"),
        "unrelated-userinfo",
        "synthetic-access-credential",
        "synthetic-id-credential",
        "synthetic-rotated-refresh",
        "synthetic-oauth-secret",
        "synthetic-query-prefix",
        "synthetic-query-suffix",
        "synthetic-bearer",
        "ya29.fixture-access",
        "1//fixture-google-refresh",
        "AIzaFixtureGoogleApiKey",
        "eyJfixture.abc123.sig456",
        "escape-payload",
      ];
      const assertError = async () => {
        const response = await login();
        expect(response.statusCode).toBe(400);
        // Keep test failures from printing unsanitized diagnostics.
        expect(secrets.some((secret) => response.body.includes(secret))).toBe(false);
        const { error } = response.json<{ error: typeof expectedError & { details?: string } }>();
        expect(error.code).toBe(expectedError.code);
        expect(error.message).toBe(expectedError.message);
        expect(typeof error.details).toBe("string");
        return error.details!;
      };

      await writeFile(
        outcomePath,
        JSON.stringify({
          printRefresh: true,
          stdout:
            [
              "Native service response",
              "\x1b[31mline two\x1b[0m",
              "\x1b]8;;https://escape-payload.invalid\x1b\\line three\x1b]8;;\x1b\\",
              "Proxy: " + proxyUrl + " (" + proxyPass + ")",
              "Basic " + Buffer.from(proxyUser + ":" + proxyPass).toString("base64"),
              "Proxy alternative: https://unrelated-userinfo:other-pass@proxy.example.test",
              '{"access_token":"synthetic-access-credential","id_token":"synthetic-id-credential"}',
              "refresh_token=synthetic-rotated-refresh",
            ].join("\r\n") + "\r\n",
          stderr: [
            "stderr: upstream rejected the request",
            "client%5fsecret%3dsynthetic-oauth-secret",
            "https://example.test/?client%5Fsecret=synthetic-query-prefix%26synthetic-query-suffix&reason=denied",
            "Authorization: Bearer synthetic-bearer",
            "Google: ya29.fixture-access 1//fixture-google-refresh AIzaFixtureGoogleApiKey eyJfixture.abc123.sig456",
            "Final\0 line",
            "",
          ].join("\n"),
        }),
      );
      const details = await assertError();
      expect(details.includes("Native service response\nline two\nline three\n")).toBe(true);
      expect(details.includes("stderr: upstream rejected the request\n")).toBe(true);
      expect(details.endsWith("Final line\n")).toBe(true);
      expect(details.includes("\x1b") || details.includes("\r") || details.includes("\0")).toBe(
        false,
      );

      await writeFile(outcomePath, "{}");
      expect((await assertError()) === "Antigravity CLI завершился с кодом 7.").toBe(true);

      await writeFile(
        outcomePath,
        JSON.stringify({
          stdout: "first stdout\n" + "x".repeat(40 * 1024),
          stderr: "first stderr\n" + "я".repeat(20 * 1024),
        }),
      );
      const limited = await assertError();
      expect(limited === "first stdout\n[Вывод CLI усечён]\nfirst stderr\n[Вывод CLI усечён]").toBe(
        true,
      );

      const invalid = await login({ refreshToken: "", proxy: direct });
      expect(invalid.statusCode).toBe(400);
      expect(Object.hasOwn(invalid.json().error, "details")).toBe(false);

      await writeFile(outcomePath, '{"ok":true}');
      const successful = await login({ refreshToken, proxy: direct });
      expect(successful.statusCode).toBe(200);
      expect(successful.json().accounts[0]?.email).toBe("fixture@example.test");
    },
  );

  it("orders HTTP, WebSocket events, and snapshots by account status capture", async () => {
    const { config } = await makeConfig("gemininest-status-version-");
    const accountId = "2bca4db2-8e83-4911-a3d9-6600076f1953";
    const quota = (usedPercent: number): GeminiUsageDetails => ({
      primary: { usedPercent, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    });
    // Registry from before status versioning.
    await writeJsonAtomic(join(config.configDir, "accounts.json"), {
      version: 1,
      autoSwitch: false,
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
          connectionError: null,
          rateLimits: { limits: quota(21), refreshing: false, refreshError: false, updatedAt: 1 },
        },
      ],
    });
    const usage = Promise.withResolvers<GeminiUsageDetails>();
    const engine = new Engine(config, undefined, {
      accounts: { readUsage: () => usage.promise },
    });
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine);
    cleanups.push(() => app.close());
    const url = "/api/v1/settings/gemini/accounts";
    const headers = { authorization: `Bearer ${config.token}` };
    const captured = Promise.withResolvers<GeminiAccountsStatus>();
    const releaseGet = Promise.withResolvers<void>();
    cleanups.push(async () => {
      releaseGet.resolve();
      usage.resolve(quota(67));
    });
    app.addHook("preSerialization", async (req, _reply, status) => {
      if (req.method === "GET" && req.url === url) {
        captured.resolve(structuredClone(status) as GeminiAccountsStatus);
        await releaseGet.promise;
      }
    });

    await app.ready();
    const socket = await app.injectWS("/api/v1/ui/events");
    cleanups.push(async () => socket.terminate());
    const changes: GeminiAccountsStatus[] = [];
    socket.on("message", (data) => {
      const frame: ServerFrame = JSON.parse(data.toString());
      if (frame.type === "event" && frame.event.type === "geminiAccounts.changed") {
        changes.push(frame.event.geminiAccounts);
      }
    });
    const firstFrame = once(socket, "message");
    socket.send(JSON.stringify({ type: "authenticate", token: config.token }));
    const frame: ServerFrame = JSON.parse((await firstFrame)[0].toString());
    expect(frame.type).toBe("snapshot");
    if (frame.type !== "snapshot") throw new Error("Expected initial snapshot");
    expect(frame.snapshot.geminiAccounts?.version?.instanceId).toBe(frame.snapshot.instanceId);
    expect(frame.snapshot.instanceId).toBe(engine.instanceId);

    const delayedGet = app
      .inject({ url, headers })
      .then((response) => response.json<GeminiAccountsStatus>());
    const oldStatus = await captured.promise;
    expect(oldStatus.accounts[0]?.rateLimits.limits?.primary?.usedPercent).toBe(21);
    expect(oldStatus.version?.instanceId).toBe(engine.instanceId);
    expect(oldStatus.version!.revision).toBeGreaterThan(
      frame.snapshot.geminiAccounts!.version!.revision,
    );

    const refresh = app
      .inject({ method: "POST", url: `${url}/refresh`, headers })
      .then((response) => {
        expect(response.statusCode).toBe(200);
        return response.json<GeminiAccountsStatus>();
      });
    await vi.waitFor(() => expect(changes[0]?.accounts[0]?.rateLimits.refreshing).toBe(true));
    const intermediate = changes[0]!;
    expect(intermediate.version?.instanceId).toBe(engine.instanceId);
    expect(intermediate.version!.revision).toBeGreaterThan(oldStatus.version!.revision);

    usage.resolve(quota(67));
    const finalStatus = await refresh;
    expect(finalStatus.accounts[0]?.rateLimits).toMatchObject({
      limits: { primary: { usedPercent: 67 } },
      refreshing: false,
    });
    expect(finalStatus.version?.instanceId).toBe(engine.instanceId);
    expect(finalStatus.version!.revision).toBeGreaterThan(intermediate.version!.revision);

    releaseGet.resolve();
    expect(await delayedGet).toEqual(oldStatus);

    const replacement = new Engine(config);
    expect(replacement.snapshot().geminiAccounts?.version?.instanceId).toBe(replacement.instanceId);
    expect(replacement.instanceId).not.toBe(engine.instanceId);
  });
});

async function startMockUpstream(label: string) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`HTTP ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`${label}:${req.url}`);
  });
  server.on("connect", (req, socket) => {
    calls.push(`CONNECT ${req.url}`);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.end(`${label}:tunnel:${req.url}`);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port, calls };
}

async function proxyHttpGet(
  proxyUrl: string,
  targetUrl: string,
): Promise<{ statusCode: number | undefined; body: string }> {
  const parsed = new URL(proxyUrl);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: parsed.hostname,
        port: parsed.port,
        method: "GET",
        path: targetUrl,
        headers: { host: new URL(targetUrl).host },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolveReq({ statusCode: res.statusCode, body }));
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

async function proxyConnect(
  proxyUrl: string,
  authority: string,
): Promise<{ statusCode: number | undefined; payload: string }> {
  const parsed = new URL(proxyUrl);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({
      host: parsed.hostname,
      port: parsed.port,
      method: "CONNECT",
      path: authority,
      headers: { host: authority },
    });
    req.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        resolveReq({ statusCode: res.statusCode, payload: "" });
        return;
      }
      let payload = head.toString("utf8");
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        payload += chunk;
      });
      socket.on("end", () => resolveReq({ statusCode: res.statusCode, payload }));
      socket.on("error", () => resolveReq({ statusCode: res.statusCode, payload }));
    });
    req.on("error", rejectReq);
    req.end();
  });
}

async function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = tcpConnect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolveOpen(false);
    });
  });
}

describe("Gemini split network traffic, isolation, and bridge lifecycle", () => {
  it("disables --unshare-net when isolateNetwork is false while keeping credential mount, D-Bus isolation, and legacy defaults", async () => {
    const { root, config } = await makeConfig("gemininest-isolation-matrix-");
    const credPath = join(root, "cred.json");
    await writeJsonAtomic(credPath, {
      auth_method: "consumer",
      token: { access_token: "a", refresh_token: "r" },
    });

    // 1. Working session mode: isolateNetwork=false, disableDbus=true, routeMode="google-only"
    const workConn = await nativeConnection("http://127.0.0.1:9", config, credPath, {
      isolateNetwork: false,
      disableDbus: true,
      routeMode: "google-only",
      requireBwrap: true,
    });
    cleanups.push(workConn.close);
    expect(workConn.native.isolation).toEqual({
      credential: credPath,
      disableDbus: true,
    });
    expect(workConn.env.ALL_PROXY).toBeUndefined();
    expect(workConn.env.all_proxy).toBeUndefined();
    expect(workConn.env.HTTPS_PROXY).toBe(workConn.proxyUrl);
    const workBwrapArgs = buildBwrapArgs(
      { ...workConn.native, isolation: workConn.native.isolation! },
      ["--version"],
      workConn.env,
    );
    expect(workBwrapArgs).not.toContain("--unshare-net");
    expect(workBwrapArgs).toContain("--setenv");
    expect(workBwrapArgs).toContain("DBUS_SESSION_BUS_ADDRESS");
    expect(workBwrapArgs).toContain("unix:path=/dev/null");
    expect(workBwrapArgs).not.toContain(credPath);
    expect(workBwrapArgs).not.toContain(nativeCredentialPath(config.nativeDir));
    expect(workBwrapArgs.join(" ")).not.toContain("native-proxy.mjs");

    // 2. importRefreshToken mode: isolateNetwork=true, disableDbus=true, routeMode="all"
    const importConn = await nativeConnection("http://127.0.0.1:9", config, credPath, {
      isolateNetwork: true,
      disableDbus: true,
      routeMode: "all",
      requireBwrap: true,
    });
    cleanups.push(importConn.close);
    expect(importConn.native.isolation?.socket).toBeTruthy();
    expect(importConn.native.isolation?.credential).toBe(credPath);
    expect(importConn.native.isolation?.disableDbus).toBe(true);
    expect(importConn.env.ALL_PROXY).toBe(importConn.proxyUrl);
    const importBwrapArgs = buildBwrapArgs(
      { ...importConn.native, isolation: importConn.native.isolation! },
      ["--version"],
      importConn.env,
    );
    expect(importBwrapArgs).toContain("--unshare-net");
    expect(importBwrapArgs).not.toContain(credPath);
    expect(importBwrapArgs.join(" ")).toContain("native-proxy.mjs");

    // 3. startLogin mode: isolateNetwork=true, disableDbus=true, routeMode="all", no credential
    const loginConn = await nativeConnection("http://127.0.0.1:9", config, undefined, {
      isolateNetwork: true,
      disableDbus: true,
      routeMode: "all",
      requireBwrap: true,
    });
    cleanups.push(loginConn.close);
    expect(loginConn.native.isolation?.socket).toBeTruthy();
    expect(loginConn.native.isolation?.credential).toBeUndefined();
    expect(loginConn.native.isolation?.disableDbus).toBe(true);
    expect(loginConn.env.ALL_PROXY).toBe(loginConn.proxyUrl);

    // 4. Legacy Account default (isolateNetwork omitted with credential): keeps --unshare-net
    const legacyConn = await nativeConnection("http://127.0.0.1:9", config, credPath, {
      requireBwrap: true,
    });
    cleanups.push(legacyConn.close);
    expect(legacyConn.native.isolation?.socket).toBeTruthy();
    expect(legacyConn.native.isolation?.credential).toBe(credPath);
    expect(legacyConn.env.ALL_PROXY).toBe(legacyConn.proxyUrl);
  });

  it("isolates tokens and per-account Google proxies while allowing direct non-Google and host local socket access in working sessions", async () => {
    const upstream1 = await startMockUpstream("upstream1");
    const upstream2 = await startMockUpstream("upstream2");

    const directHttp = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`direct-http:${req.url}`);
    });
    await new Promise<void>((resolveListen) => directHttp.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(
      () => new Promise<void>((resolveClose) => directHttp.close(() => resolveClose())),
    );
    const directHttpPort = (directHttp.address() as { port: number }).port;

    const directTcp = createTcpServer((socket) => {
      socket.end("direct-local-socket-ok");
    });
    await new Promise<void>((resolveListen) => directTcp.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(() => new Promise<void>((resolveClose) => directTcp.close(() => resolveClose())));
    const directTcpPort = (directTcp.address() as { port: number }).port;

    const { root, config } = await makeConfig("gemininest-split-sessions-");
    const probeBin = join(root, "probe-agy.mjs");
    await writeFile(
      probeBin,
      `#!${process.execPath}
import { readFile, readlink } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";

const dir = process.argv[2];
const port = Number(process.argv[3]);
const token = JSON.parse(await readFile(join(dir, "gemininest", "antigravity-oauth-token"), "utf8"));
const netNs = await readlink("/proc/self/ns/net");
const directData = await new Promise((resolveData, rejectData) => {
  const s = connect(port, "127.0.0.1");
  let out = "";
  s.setEncoding("utf8");
  s.on("data", (c) => (out += c));
  s.on("end", () => resolveData(out));
  s.on("error", rejectData);
});
console.log(JSON.stringify({
  refreshToken: token.token.refresh_token,
  dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  allProxy: process.env.ALL_PROXY ?? null,
  netNs,
  directData,
}));
`,
      { mode: 0o700 },
    );

    const accounts = new GeminiAccounts(
      { ...config, agyBin: probeBin },
      {
        poll: false,
        readVersion: async () => "1.5.9",
        verifyToken: async (refreshToken) => ({
          auth_method: "consumer",
          email: `${refreshToken}@gmail.com`,
          token: { access_token: `access-${refreshToken}`, refresh_token: refreshToken },
        }),
      },
    );
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "token-acc-1",
      proxy: { enabled: true, protocol: "http", value: upstream1.url },
    });
    await accounts.importRefreshToken({
      refreshToken: "token-acc-2",
      proxy: { enabled: true, protocol: "http", value: upstream2.url },
    });
    const [acc1, acc2] = accounts.status().accounts;

    const conn1 = await accounts.connection(acc1!.id);
    cleanups.push(conn1.close);
    const conn2 = await accounts.connection(acc2!.id);
    cleanups.push(conn2.close);

    // Working connections never enable --unshare-net and never set ALL_PROXY.
    expect(conn1.native.isolation?.socket).toBeUndefined();
    expect(conn2.native.isolation?.socket).toBeUndefined();
    expect(conn1.env.ALL_PROXY).toBeUndefined();
    expect(conn2.env.ALL_PROXY).toBeUndefined();

    // Google requests route strictly through each account's own upstream proxy.
    const g1 = await proxyConnect(conn1.proxyUrl!, "oauth2.googleapis.com:443");
    expect(g1).toEqual({ statusCode: 200, payload: "upstream1:tunnel:oauth2.googleapis.com:443" });
    const g2 = await proxyConnect(conn2.proxyUrl!, "antigravity.google:443");
    expect(g2).toEqual({ statusCode: 200, payload: "upstream2:tunnel:antigravity.google:443" });

    // Non-Google requests go directly bypassing both upstreams.
    const d1 = await proxyHttpGet(conn1.proxyUrl!, `http://127.0.0.1:${directHttpPort}/from-acc1`);
    expect(d1).toEqual({ statusCode: 200, body: "direct-http:/from-acc1" });
    const d2 = await proxyConnect(conn2.proxyUrl!, `127.0.0.1:${directTcpPort}`);
    expect(d2).toEqual({ statusCode: 200, payload: "direct-local-socket-ok" });

    expect(upstream1.calls).toEqual(["CONNECT oauth2.googleapis.com:443"]);
    expect(upstream2.calls).toEqual(["CONNECT antigravity.google:443"]);

    // Spawned child processes share host net ns, see local sockets directly, disable D-Bus, and are token-isolated.
    const hostNetNs = await readlink("/proc/self/ns/net");
    const runProbe = async (conn: typeof conn1) => {
      const child = spawnNative(
        conn.native,
        [conn.native.nativeDir, String(directTcpPort)],
        conn.env,
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
      const code = await new Promise<number | null>((resolveExit) =>
        child.once("close", resolveExit),
      );
      expect(code, stderr).toBe(0);
      return JSON.parse(stdout.trim()) as {
        refreshToken: string;
        dbus: string | null;
        allProxy: string | null;
        netNs: string;
        directData: string;
      };
    };

    const probe1 = await runProbe(conn1);
    const probe2 = await runProbe(conn2);
    expect(probe1).toEqual({
      refreshToken: "token-acc-1",
      dbus: "unix:path=/dev/null",
      allProxy: null,
      netNs: hostNetNs,
      directData: "direct-local-socket-ok",
    });
    expect(probe2).toEqual({
      refreshToken: "token-acc-2",
      dbus: "unix:path=/dev/null",
      allProxy: null,
      netNs: hostNetNs,
      directData: "direct-local-socket-ok",
    });
  });

  it("keeps routeMode 'all' (and --unshare-net when available) in startLogin and importRefreshToken", async () => {
    const upstream = await startMockUpstream("auth-upstream");
    const support = bwrapSupport();
    const { root, config } = await makeConfig("gemininest-auth-all-mode-");
    const authBin = join(root, "auth-agy.mjs");
    await writeFile(
      authBin,
      `#!${process.execPath}
import { readFile, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("1.5.9");
  process.exit(0);
}

const readViaProxy = (proxyUrl, targetUrl) => new Promise((resolveBody, rejectBody) => {
  const u = new URL(proxyUrl);
  const req = get({ host: u.hostname, port: u.port, path: targetUrl, headers: { host: new URL(targetUrl).host } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (body += c));
    res.on("end", () => resolveBody(body));
  });
  req.on("error", rejectBody);
});

if (!process.env.ALL_PROXY || process.env.ALL_PROXY !== process.env.HTTPS_PROXY) {
  console.error("missing ALL_PROXY");
  process.exit(10);
}

// Non-Google host must STILL go through upstream in auth flows (routeMode === "all").
const proxied = await readViaProxy(process.env.HTTPS_PROXY, "http://non-google-auth.invalid/check");
if (!proxied.startsWith("auth-upstream:")) {
  console.error("expected upstream for non-google host, got: " + proxied);
  process.exit(11);
}

if (${JSON.stringify(support.net)}) {
  const directReached = await new Promise((resolveDirect) => {
    const req = get("http://127.0.0.1:${upstream.port}/direct-probe", () => resolveDirect(true));
    req.on("error", () => resolveDirect(false));
    req.setTimeout(500, () => { req.destroy(); resolveDirect(false); });
  });
  if (directReached) {
    console.error("direct host socket was reachable despite --unshare-net");
    process.exit(12);
  }
}

const dirFlag = process.argv.indexOf("--gemini-dir") !== -1
  ? process.argv.indexOf("--gemini-dir")
  : process.argv.indexOf("--gemini_dir");
const dir = process.argv[dirFlag + 1];
const credPath = join(dir, "gemininest", "antigravity-oauth-token");

if (process.argv.includes("--login")) {
  console.log("https://accounts.google.com/o/oauth2/auth?state=s1");
  console.log("Paste the authorization code and press Enter:");
  process.stdin.once("data", async () => {
    await writeFile(credPath, JSON.stringify({
      auth_method: "consumer",
      email: "oauth-all@gmail.com",
      token: { access_token: "a-oauth", refresh_token: "r-oauth" },
    }));
    process.exit(0);
  });
} else {
  const existing = JSON.parse(await readFile(credPath, "utf8"));
  existing.email = "imported-all@gmail.com";
  existing.token.access_token = "a-imported";
  await writeFile(credPath, JSON.stringify(existing));
  console.log("gemini-fixture  Gemini Fixture");
}
`,
      { mode: 0o700 },
    );

    const accounts = new GeminiAccounts({ ...config, agyBin: authBin }, { poll: false });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    // 1. startLogin uses routeMode: "all" (and --unshare-net if available).
    const login = await accounts.startLogin({
      proxy: { enabled: true, protocol: "http", value: upstream.url },
    });
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("waitingCode"));
    accounts.submitCode(login.id, "code-123");
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("completed"));

    // 2. importRefreshToken uses routeMode: "all" (and --unshare-net if available).
    const afterImport = await accounts.importRefreshToken({
      refreshToken: "r-imported",
      proxy: { enabled: true, protocol: "http", value: upstream.url },
    });
    expect(afterImport.accounts).toHaveLength(2);
    expect(upstream.calls).toEqual([
      "HTTP http://non-google-auth.invalid/check",
      "HTTP http://non-google-auth.invalid/check",
    ]);
  });

  it("closes old proxy bridges when switching proxy or disabling proxy for an account", async () => {
    const upstream1 = await startMockUpstream("u1");
    const upstream2 = await startMockUpstream("u2");
    const { config } = await makeConfig("gemininest-proxy-switch-");
    const accounts = new GeminiAccounts(config, {
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (refreshToken) => ({
        auth_method: "consumer",
        email: `${refreshToken}@gmail.com`,
        token: { access_token: `a-${refreshToken}`, refresh_token: refreshToken },
      }),
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "switch-user",
      proxy: { enabled: true, protocol: "http", value: upstream1.url },
    });
    const accId = accounts.status().accounts[0]!.id;

    // Open initial bridge on upstream1
    const conn1 = await accounts.connection(accId);
    const port1 = Number(new URL(conn1.proxyUrl!).port);
    expect(await isPortOpen(port1)).toBe(true);
    const r1 = await proxyConnect(conn1.proxyUrl!, "oauth2.googleapis.com:443");
    expect(r1.payload).toBe("u1:tunnel:oauth2.googleapis.com:443");

    // Switch proxy to upstream2 -> old bridge must close!
    await accounts.updateProxy(accId, { enabled: true, protocol: "http", value: upstream2.url });
    expect(await isPortOpen(port1)).toBe(false);

    const conn2 = await accounts.connection(accId);
    const port2 = Number(new URL(conn2.proxyUrl!).port);
    expect(conn2.fingerprint).not.toBe(conn1.fingerprint);
    expect(await isPortOpen(port2)).toBe(true);
    const r2 = await proxyConnect(conn2.proxyUrl!, "oauth2.googleapis.com:443");
    expect(r2.payload).toBe("u2:tunnel:oauth2.googleapis.com:443");
    expect(upstream1.calls).toHaveLength(1);
    expect(upstream2.calls).toHaveLength(1);

    // Disable proxy (direct mode) -> second bridge must close!
    await accounts.updateProxy(accId, { enabled: false, protocol: "http", value: "" });
    expect(await isPortOpen(port2)).toBe(false);

    const conn3 = await accounts.connection(accId);
    cleanups.push(conn3.close);
    expect(conn3.proxyUrl).toBeNull();
    expect(conn3.env.HTTP_PROXY).toBeUndefined();
    expect(conn3.env.HTTPS_PROXY).toBeUndefined();
    expect(conn3.env.ALL_PROXY).toBeUndefined();
    expect(conn3.fingerprint).not.toBe(conn2.fingerprint);
  });

  it.each([
    { mode: "bwrap" as const, strategy: "rename" as const },
    { mode: "bwrap" as const, strategy: "inplace" as const },
    { mode: "direct" as const, strategy: "rename" as const },
    { mode: "direct" as const, strategy: "inplace" as const },
  ])(
    "syncs OAuth token updates in-place ($mode, $strategy) during a long session and on exit while preserving inode and mode",
    async ({ mode, strategy }) => {
      if (mode === "bwrap" && !bwrapSupport().mount) return;
      const { root, config } = await makeConfig(`gemininest-oauth-sync-${mode}-${strategy}-`);
      const credPath = join(root, "canonical-token.json");
      await writeJsonAtomic(credPath, {
        auth_method: "consumer",
        token: { access_token: "initial-access", refresh_token: "initial-refresh" },
      });
      await chmod(credPath, 0o640);
      const before = await stat(credPath);
      const childScript = join(root, "rotator.mjs");
      await writeFile(
        childScript,
        `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const nativeDir = process.argv[2];
const strategy = process.argv[3];
const tokenPath = join(nativeDir, "gemininest", "antigravity-oauth-token");
const writeToken = (payload) => {
  if (strategy === "rename") {
    const tmp = tokenPath + ".tmp-" + Math.random().toString(16).slice(2);
    writeFileSync(tmp, payload, { mode: 0o600 });
    renameSync(tmp, tokenPath);
  } else {
    writeFileSync(tokenPath, payload);
  }
};
// Write invalid partial JSON first — must NOT corrupt canonical file.
writeFileSync(tokenPath, "{truncated");
setTimeout(() => {
  writeToken(JSON.stringify({
    auth_method: "consumer",
    token: { access_token: "mid-access", refresh_token: "mid-refresh" },
  }));
  process.stdout.write("MID_WRITTEN\\n");
}, 80);
process.stdin.once("data", () => {
  writeToken(JSON.stringify({
    auth_method: "consumer",
    token: { access_token: "final-access", refresh_token: "final-refresh" },
  }));
  process.exit(0);
});
`,
        { mode: 0o700 },
      );

      const child = spawnNative(
        {
          agyBin: childScript,
          nativeDir: config.nativeDir,
          credentialLock: credPath,
          isolation: {
            credential: credPath,
            disableDbus: true,
            ...(mode === "direct" ? { direct: true } : {}),
          },
        },
        [config.nativeDir, strategy],
        process.env,
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
      try {
        await vi.waitFor(() => expect(stdout).toContain("MID_WRITTEN"), { timeout: 5_000 });
        // Mid-session periodic sync must persist the rotated token while child is still alive.
        await vi.waitFor(
          async () => {
            const current = JSON.parse(await readFile(credPath, "utf8"));
            expect(current.token.refresh_token).toBe("mid-refresh");
            expect(current.token.access_token).toBe("mid-access");
          },
          { timeout: 5_000 },
        );
        const midStat = await stat(credPath);
        expect(midStat.ino).toBe(before.ino);
        expect(midStat.mode & 0o777).toBe(0o640);

        // Trigger final write and exit -> final sync must complete before child closes.
        child.stdin.write("finish\n");
        const code = await new Promise<number | null>((resolveExit) =>
          child.once("close", resolveExit),
        );
        expect(code, stderr).toBe(0);
        const finalData = JSON.parse(await readFile(credPath, "utf8"));
        expect(finalData.token).toEqual({
          access_token: "final-access",
          refresh_token: "final-refresh",
        });
        const after = await stat(credPath);
        expect(after.dev).toBe(before.dev);
        expect(after.ino).toBe(before.ino);
        expect(after.mode & 0o777).toBe(0o640);
      } finally {
        child.kill();
      }
    },
  );
});

describe("Gemini read-only live rate limits refresh for busy accounts", () => {
  const usagePayload = (usedFractionRemaining: number) =>
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          plan: "AI Pro",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: usedFractionRemaining,
                  reset_time: "2027-01-01T05:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.75,
                  reset_time: "2027-01-07T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

  async function writeFakeUsageAgy(
    scriptPath: string,
    inspectFile: string,
    modeFile: string,
  ): Promise<void> {
    await writeFile(
      scriptPath,
      `#!${process.execPath}
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const geminiDirIndex = process.argv.indexOf("--gemini_dir");
const geminiDir = geminiDirIndex >= 0 ? process.argv[geminiDirIndex + 1] : "";
const tokenPath = join(geminiDir, "gemininest", "antigravity-oauth-token");
const raw = readFileSync(tokenPath, "utf8");
const parsed = JSON.parse(raw);
const info = statSync(tokenPath);
const record = {
  geminiDir,
  tokenPath,
  mode: info.mode & 0o777,
  dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  raw,
  parsed,
};
appendFileSync(${JSON.stringify(inspectFile)}, JSON.stringify(record) + "\\n");
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "auth-401") {
  process.stderr.write("HTTP 401 Unauthenticated: invalid credentials\\n");
  process.exit(1);
}
if (mode === "error") {
  process.stderr.write("Temporary upstream failure\\n");
  process.exit(1);
}
process.stdout.write(mode + "\\n");
`,
      { mode: 0o755 },
    );
  }

  async function listReadOnlyTempDirs(stateDir: string): Promise<string[]> {
    try {
      return (await readdir(stateDir)).filter((name) => name.startsWith("usage-readonly-"));
    } catch {
      return [];
    }
  }

  it("refreshes busy rootWorkingAcp account via read-only snapshot without refresh_token, flock, or closing active client (settings + sidebar routes)", async () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    const root = await mkdtemp(join(tmpdir(), "gemininest-readonly-live-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fakeAgy = join(root, "fake-agy.mjs");
    const inspectFile = join(root, "inspect.jsonl");
    const modeFile = join(root, "mode.txt");
    await writeFile(modeFile, usagePayload(0.6));
    await writeFakeUsageAgy(fakeAgy, inspectFile, modeFile);

    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: fakeAgy,
        GEMININEST_ROOT_WORKING_ACP: "1",
      }),
      token: "t".repeat(48),
    };

    const clients: Array<{ fake: MultiAccountFakeAcp; closed: boolean }> = [];
    const beforeOrdinaryCliCalls: string[] = [];
    const engine = new Engine(
      config,
      (connection) => {
        const fake = new MultiAccountFakeAcp(connection.accountId);
        const record = { fake, closed: false };
        const origClose = fake.close.bind(fake);
        fake.close = () => {
          record.closed = true;
          origClose();
        };
        clients.push(record);
        return fake as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        accounts: {
          now: () => now,
          poll: false,
          readVersion: async () => "1.5.29",
          verifyToken: async (token) => ({
            auth_method: "consumer",
            email: "busy@example.test",
            token: {
              access_token: "ya29.fresh-live-token",
              refresh_token: token,
              refreshToken: "camel-secret-refresh",
              expiry: "2027-01-01T01:00:00Z",
            },
          }),
          beforeOrdinaryCli: async (accountId) => {
            beforeOrdinaryCliCalls.push(accountId);
          },
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    const app = await buildApp(engine, config);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };

    const imported = await engine.accounts.importRefreshToken({
      refreshToken: "1//do-not-copy-this-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = imported.accounts[0]!.id;
    const credPath = engine.accounts.profileFor(accId)!.credentialPath!;

    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "busy-thread");
    await engine.send(thread.id, { input: "Long task", clientMessageId: "m-busy-1" });
    expect(clients).toHaveLength(1);
    const activeClient = clients[0]!;
    expect(engine.isAccountBusy(accId)).toBe(true);

    const refreshingStates: boolean[] = [];
    const sidebarRefreshingStates: boolean[] = [];
    engine.on("frame", (frame: ServerFrame) => {
      if (frame.type !== "event") return;
      if (frame.event.type === "geminiAccounts.changed") {
        const acc = frame.event.geminiAccounts.accounts.find((item) => item.id === accId);
        if (acc) refreshingStates.push(acc.rateLimits.refreshing);
      }
      if (frame.event.type === "codexRateLimits.changed") {
        sidebarRefreshingStates.push(frame.event.codexRateLimits.refreshing);
      }
    });

    // Hold an exclusive flock on the canonical credential file just like gemininest-working-acp does!
    await withNativeCredentialLock(credPath, async () => {
      // 1. Settings manual refresh button: POST /api/v1/settings/gemini/accounts/refresh
      const settingsRes = await app.inject({
        method: "POST",
        url: "/api/v1/settings/gemini/accounts/refresh",
        headers,
        payload: { accountId: accId },
      });
      expect(settingsRes.statusCode).toBe(200);
      const refreshedAccount = settingsRes
        .json()
        .accounts.find((item: { id: string }) => item.id === accId);
      expect(refreshedAccount.rateLimits).toMatchObject({
        refreshing: false,
        refreshError: false,
        limits: {
          primary: { usedPercent: 40, windowDurationMins: 300 },
          secondary: { usedPercent: 25, windowDurationMins: 10_080 },
        },
      });
      expect(refreshedAccount.authenticated).toBe(true);
      expect(refreshedAccount.connectionError).toBeNull();

      // 2. Sidebar refresh button: GET /api/v1/codex/rate-limits
      await writeFile(modeFile, usagePayload(0.5));
      const sidebarRes = await app.inject({
        method: "GET",
        url: "/api/v1/codex/rate-limits",
        headers,
      });
      expect(sidebarRes.statusCode).toBe(200);
      expect(sidebarRes.json()).toMatchObject({
        primary: { usedPercent: 50, windowDurationMins: 300 },
        secondary: { usedPercent: 25, windowDurationMins: 10_080 },
      });
    });

    // Active rootWorkingAcp client was never closed and beforeOrdinaryCli was never called.
    expect(activeClient.closed).toBe(false);
    expect(beforeOrdinaryCliCalls).toEqual([]);

    // Spinner states (refreshing: true -> false) were emitted for both settings and sidebar.
    expect(refreshingStates).toContain(true);
    expect(refreshingStates.at(-1)).toBe(false);
    expect(sidebarRefreshingStates).toContain(true);
    expect(sidebarRefreshingStates.at(-1)).toBe(false);

    // Inspect what fake agy actually saw: NO refresh_token, mode 0o600, DBus disabled, canonical untouched.
    const invocations = (await readFile(inspectFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(invocations).toHaveLength(2);
    for (const inv of invocations) {
      expect(inv.geminiDir).toContain(join(config.stateDir, "usage-readonly-"));
      expect(inv.mode).toBe(0o600);
      expect(inv.dbus).toBe("unix:path=/dev/null");
      expect(inv.parsed.token.access_token).toBe("ya29.fresh-live-token");
      expect("refresh_token" in inv.parsed.token).toBe(false);
      expect("refreshToken" in inv.parsed.token).toBe(false);
      expect(inv.raw).not.toContain("1//do-not-copy-this-refresh");
      expect(inv.raw).not.toContain("camel-secret-refresh");
    }

    // Canonical OAuth file still has its original refresh_token intact.
    const canonical = JSON.parse(await readFile(credPath, "utf8"));
    expect(canonical.token.refresh_token).toBe("1//do-not-copy-this-refresh");

    // Temp directories are always cleaned up.
    expect(await listReadOnlyTempDirs(config.stateDir)).toEqual([]);

    activeClient.fake.pending[0]!.resolve({ stopReason: "end_turn" });
  });

  it("never triggers AUTH_EXPIRED on 401/error in read-only mode, sets refreshError only for manual refresh, and cleans up temp dir", async () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    const root = await mkdtemp(join(tmpdir(), "gemininest-readonly-401-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fakeAgy = join(root, "fake-agy.mjs");
    const inspectFile = join(root, "inspect.jsonl");
    const modeFile = join(root, "mode.txt");
    await writeFile(modeFile, usagePayload(0.8));
    await writeFakeUsageAgy(fakeAgy, inspectFile, modeFile);

    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: fakeAgy,
      }),
      token: "t".repeat(48),
    };

    const refreshAccountToken = vi.fn(async () => ({ status: "invalidated" as const }));
    const beforeOrdinaryCli = vi.fn(async () => undefined);
    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      canRefresh: () => false,
      beforeOrdinaryCli,
      refreshAccountToken,
      readVersion: async () => "1.5.29",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "auth401@example.test",
        token: {
          access_token: "ya29.valid-snapshot",
          refresh_token: token,
          expiry: "2027-01-01T02:00:00Z",
        },
      }),
    });
    await accounts.initialize();
    cleanups.push(() => accounts.close());

    const added = await accounts.importRefreshToken({
      refreshToken: "1//keep-me-alive",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = added.accounts[0]!.id;

    // Seed previous valid limits via read-only success.
    await accounts.refresh(accId, { manual: true });
    const seededLimits = accounts.status().accounts[0]!.rateLimits.limits;
    expect(seededLimits).toMatchObject({
      primary: { usedPercent: 20, windowDurationMins: 300 },
    });

    // Now simulate HTTP 401 from agy in read-only mode.
    await writeFile(modeFile, "auth-401");

    // 1. Background refresh (!manual): resets refreshing: false, does NOT set refreshError or AUTH_EXPIRED.
    await accounts.refresh(accId);
    const afterBg = accounts.status().accounts[0]!;
    expect(afterBg.authenticated).toBe(true);
    expect(afterBg.connectionError).toBeNull();
    expect(afterBg.rateLimits).toMatchObject({
      limits: seededLimits,
      refreshing: false,
      refreshError: false,
    });
    expect(refreshAccountToken).not.toHaveBeenCalled();
    expect(beforeOrdinaryCli).not.toHaveBeenCalled();
    expect(await listReadOnlyTempDirs(config.stateDir)).toEqual([]);

    // 2. Manual refresh (manual: true): sets refreshError: true, preserves previous limits, NEVER sets AUTH_EXPIRED.
    await accounts.refresh(accId, { manual: true });
    const afterManual = accounts.status().accounts[0]!;
    expect(afterManual.authenticated).toBe(true);
    expect(afterManual.connectionError).toBeNull();
    expect(afterManual.rateLimits).toMatchObject({
      limits: seededLimits,
      refreshing: false,
      refreshError: true,
    });
    expect(refreshAccountToken).not.toHaveBeenCalled();
    expect(beforeOrdinaryCli).not.toHaveBeenCalled();
    expect(await listReadOnlyTempDirs(config.stateDir)).toEqual([]);
  });

  it("skips spawning agy when canonical access_token is expired or expires within 15s (returns 503 on sidebar manual refresh, silent on background)", async () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    const root = await mkdtemp(join(tmpdir(), "gemininest-readonly-expired-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fakeAgy = join(root, "fake-agy.mjs");
    const inspectFile = join(root, "inspect.jsonl");
    const modeFile = join(root, "mode.txt");
    await writeFile(modeFile, usagePayload(0.9));
    await writeFakeUsageAgy(fakeAgy, inspectFile, modeFile);

    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: fakeAgy,
      }),
      token: "t".repeat(48),
    };

    const engine = new Engine(config, undefined, {
      pollRateLimits: false,
      pollModels: false,
      accounts: {
        now: () => now,
        poll: false,
        canRefresh: () => false,
        readVersion: async () => "1.5.29",
        verifyToken: async (token) => ({
          auth_method: "consumer",
          email: "expiring@example.test",
          token: {
            access_token: "ya29.fresh-first",
            refresh_token: token,
            expiry: "2027-01-01T01:00:00Z",
          },
        }),
      },
    });
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine, config);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${config.token}` };

    const added = await engine.accounts.importRefreshToken({
      refreshToken: "1//expiring-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = added.accounts[0]!.id;
    const credPath = engine.accounts.profileFor(accId)!.credentialPath!;

    // Seed previous valid limits first.
    await engine.accounts.refresh(accId, { manual: true });
    const priorLimits = engine.accounts.status().accounts[0]!.rateLimits.limits;
    expect(priorLimits).toMatchObject({ primary: { usedPercent: 10, windowDurationMins: 300 } });
    expect((await readFile(inspectFile, "utf8")).trim().split("\n")).toHaveLength(1);

    // Case 1: expiry is 10s in the future (< 15s skew) -> must NOT spawn agy.
    await writeJsonAtomic(credPath, {
      auth_method: "consumer",
      token: {
        access_token: "ya29.almost-expired",
        refresh_token: "1//expiring-refresh",
        expiry: new Date(now + 10_000).toISOString(),
      },
    });

    // Background poll silently skips without setting refreshError.
    await engine.accounts.refresh(accId);
    expect(engine.accounts.status().accounts[0]!.rateLimits).toMatchObject({
      limits: priorLimits,
      refreshing: false,
      refreshError: false,
    });
    expect((await readFile(inspectFile, "utf8")).trim().split("\n")).toHaveLength(1);

    // Sidebar manual refresh returns HTTP 503 with refreshError: true and preserves prior limits + auth.
    const sidebarRes = await app.inject({
      method: "GET",
      url: "/api/v1/codex/rate-limits",
      headers,
    });
    expect(sidebarRes.statusCode).toBe(503);
    const afterExpired = engine.accounts.status().accounts[0]!;
    expect(afterExpired.authenticated).toBe(true);
    expect(afterExpired.connectionError).toBeNull();
    expect(afterExpired.rateLimits).toMatchObject({
      limits: priorLimits,
      refreshing: false,
      refreshError: true,
    });
    expect((await readFile(inspectFile, "utf8")).trim().split("\n")).toHaveLength(1);

    // Case 2: numeric expires_at in Unix seconds in the past -> must NOT spawn agy.
    await writeJsonAtomic(credPath, {
      auth_method: "consumer",
      token: {
        access_token: "ya29.past-seconds",
        refresh_token: "1//expiring-refresh",
        expires_at: Math.floor((now - 60_000) / 1_000),
      },
    });
    await engine.accounts.refresh(accId, { manual: true });
    expect((await readFile(inspectFile, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(engine.accounts.status().accounts[0]!.rateLimits.refreshError).toBe(true);
    expect(await listReadOnlyTempDirs(config.stateDir)).toEqual([]);
  });

  it("supports readUsageReadOnly callback for unit tests without invoking readUsage or beforeOrdinaryCli", async () => {
    const now = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-readonly-hook-");
    const readUsage = vi.fn(async () => ({
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: now + 3_600_000 },
      secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    }));
    const beforeOrdinaryCli = vi.fn(async () => undefined);
    let resolveReadOnly!: (value: GeminiUsageDetails | null) => void;
    const readUsageReadOnly = vi.fn(
      () =>
        new Promise<GeminiUsageDetails | null>((resolve) => {
          resolveReadOnly = resolve;
        }),
    );

    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      canRefresh: () => false,
      beforeOrdinaryCli,
      readUsage,
      readUsageReadOnly,
      readVersion: async () => "1.5.29",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "hook@example.test",
        token: { access_token: "a", refresh_token: token },
      }),
    });
    await accounts.initialize();
    cleanups.push(() => accounts.close());

    const added = await accounts.importRefreshToken({
      refreshToken: "1//hook-token",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = added.accounts[0]!.id;

    const pending = accounts.refresh(accId, { manual: true });
    try {
      await vi.waitFor(() =>
        expect(accounts.status().accounts[0]!.rateLimits.refreshing).toBe(true),
      );
    } finally {
      resolveReadOnly({
        primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: now + 3_600_000 },
        secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
      });
    }
    await pending;

    expect(readUsageReadOnly).toHaveBeenCalledTimes(1);
    expect(readUsage).not.toHaveBeenCalled();
    expect(beforeOrdinaryCli).not.toHaveBeenCalled();
    expect(accounts.status().accounts[0]!.rateLimits).toMatchObject({
      refreshing: false,
      refreshError: false,
      limits: {
        primary: { usedPercent: 33, windowDurationMins: 300 },
        secondary: { usedPercent: 12, windowDurationMins: 10_080 },
      },
    });
  });

  it("retries reading canonical OAuth snapshot once after 50ms if truncated mid-write", async () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    const root = await mkdtemp(join(tmpdir(), "gemininest-readonly-retry-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fakeAgy = join(root, "fake-agy.mjs");
    const inspectFile = join(root, "inspect.jsonl");
    const modeFile = join(root, "mode.txt");
    await writeFile(modeFile, usagePayload(0.7));
    await writeFakeUsageAgy(fakeAgy, inspectFile, modeFile);

    const config = {
      ...paths({
        GEMININEST_CONFIG_DIR: join(root, "config"),
        GEMININEST_STATE_DIR: join(root, "state"),
        GEMININEST_RUNTIME_DIR: join(root, "run"),
        GEMININEST_AGY_BIN: fakeAgy,
      }),
      token: "t".repeat(48),
    };

    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      canRefresh: () => false,
      readVersion: async () => "1.5.29",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "retry@example.test",
        token: {
          access_token: "ya29.before-truncate",
          refresh_token: token,
          expiry: "2027-01-01T01:00:00Z",
        },
      }),
    });
    await accounts.initialize();
    cleanups.push(() => accounts.close());

    const added = await accounts.importRefreshToken({
      refreshToken: "1//retry-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = added.accounts[0]!.id;
    const credPath = accounts.profileFor(accId)!.credentialPath!;

    // Simulate CredentialSyncer truncating the file right before the first read, then finishing 20ms later.
    await writeFile(credPath, '{"token": {"access_token":');
    const rewriteTimer = setTimeout(() => {
      void writeJsonAtomic(credPath, {
        auth_method: "consumer",
        token: {
          access_token: "ya29.recovered-after-retry",
          refresh_token: "1//retry-refresh",
          expiry: "2027-01-01T01:00:00Z",
        },
      });
    }, 20);
    try {
      await accounts.refresh(accId, { manual: true });
    } finally {
      clearTimeout(rewriteTimer);
    }

    expect(accounts.status().accounts[0]!.rateLimits).toMatchObject({
      refreshing: false,
      refreshError: false,
      limits: {
        primary: { usedPercent: 30, windowDurationMins: 300 },
        secondary: { usedPercent: 25, windowDurationMins: 10_080 },
      },
    });
    const inv = JSON.parse((await readFile(inspectFile, "utf8")).trim());
    expect(inv.parsed.token.access_token).toBe("ya29.recovered-after-retry");
    expect("refresh_token" in inv.parsed.token).toBe(false);
    expect(await listReadOnlyTempDirs(config.stateDir)).toEqual([]);
  });
});

describe("Gemini reserve accounts", () => {
  it("prioritizes regular accounts over reserve accounts, falls back when regular accounts are exhausted, and returns automatically on reset", async () => {
    const now = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-reserve-priority-");
    const usageByEmail = new Map<string, GeminiUsageDetails>();
    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      readVersion: async () => "1.5.29",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: `${token.replace("1//", "")}@example.test`,
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      readUsage: async (profile) =>
        usageByEmail.get(profile.email!) ?? {
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
          secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
        },
    });
    await accounts.initialize();
    cleanups.push(() => accounts.close());

    const direct = { enabled: false, protocol: "http" as const, value: "" };
    await accounts.importRefreshToken({ refreshToken: "1//regular", proxy: direct });
    await accounts.importRefreshToken({ refreshToken: "1//reserve", proxy: direct });
    const [regular, reserve] = accounts.status().accounts;
    expect(regular!.reserve).toBe(false);
    expect(reserve!.reserve).toBe(false);

    // Regular is idle (effective reset = Infinity), reserve is warmed with earlier 5h reset.
    usageByEmail.set("regular@example.test", {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
      secondary: { usedPercent: 15, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    usageByEmail.set("reserve@example.test", {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: now + 2 * 60 * 60_000 },
      secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });

    await accounts.setReserve(reserve!.id, true);
    await accounts.refresh();
    // Regular account stays selected even though reserve has an earlier 5h reset.
    expect(accounts.status().currentAccountId).toBe(regular!.id);

    // When all regular accounts are exhausted, rotation falls back to the reserve account.
    usageByEmail.set("regular@example.test", {
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 3 * 60 * 60_000 },
      secondary: { usedPercent: 15, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    const rotated = await accounts.rotate(regular!.id);
    expect(rotated?.id).toBe(reserve!.id);
    expect(accounts.status().currentAccountId).toBe(reserve!.id);

    // Once the regular account resets (even into an idle window), refresh switches back off reserve.
    usageByEmail.set("regular@example.test", {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
      secondary: { usedPercent: 15, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(regular!.id);
  });

  it("keeps warming reserve accounts without switching away from an idle regular account", async () => {
    const now = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-reserve-warm-");
    const warmed: string[] = [];
    const usageByEmail = new Map<string, GeminiUsageDetails>();
    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      warmArmed: true,
      readVersion: async () => "1.5.29",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: `${token.replace("1//", "")}@example.test`,
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      readUsage: async (profile) =>
        usageByEmail.get(profile.email!) ?? {
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
          secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
        },
      warmAccount: async (profile) => {
        warmed.push(profile.email!);
        usageByEmail.set(profile.email!, {
          primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: now + 4 * 60 * 60_000 },
          secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
        });
      },
    });
    await accounts.initialize();
    cleanups.push(() => accounts.close());
    await accounts.setWarmLimits(true);

    const direct = { enabled: false, protocol: "http" as const, value: "" };
    await accounts.importRefreshToken({ refreshToken: "1//regular", proxy: direct });
    await accounts.importRefreshToken({ refreshToken: "1//reserve", proxy: direct });
    const [regular, reserve] = accounts.status().accounts;
    // Give reserve higher weekly urgency so it takes the first warm-up slot.
    usageByEmail.set("regular@example.test", {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
      secondary: { usedPercent: 80, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    usageByEmail.set("reserve@example.test", {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
      secondary: { usedPercent: 5, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    await accounts.setReserve(reserve!.id, true);
    await accounts.refresh();

    expect(warmed).toEqual(["reserve@example.test"]);
    // Regular account stays selected even after reserve was warmed.
    expect(accounts.status().currentAccountId).toBe(regular!.id);
  });

  it("handles setReserve immediate switching, persistence, re-login, proxy update, and fallback preference", async () => {
    const now = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-reserve-lifecycle-");
    const usage = (): GeminiUsageDetails => ({
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: now + 4 * 60 * 60_000 },
      secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
    });
    const makeManager = () =>
      new GeminiAccounts(config, {
        now: () => now,
        poll: false,
        readVersion: async () => "1.5.29",
        verifyToken: async (token) => ({
          auth_method: "consumer",
          email: `${token.replace("1//", "")}@example.test`,
          token: { access_token: `a-${token}`, refresh_token: token },
        }),
        readUsage: async () => usage(),
      });

    const accounts = makeManager();
    await accounts.initialize();
    cleanups.push(() => accounts.close());

    const direct = { enabled: false, protocol: "http" as const, value: "" };
    await accounts.importRefreshToken({ refreshToken: "1//first", proxy: direct });
    await accounts.importRefreshToken({ refreshToken: "1//second", proxy: direct });
    await accounts.refresh();
    const [first, second] = accounts.status().accounts;
    expect(accounts.status().currentAccountId).toBe(first!.id);

    // Invalid inputs
    await expect(accounts.setReserve("missing-id", true)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(accounts.setReserve(first!.id, "yes" as unknown as boolean)).rejects.toMatchObject(
      { statusCode: 400 },
    );

    // autoSwitch=true: marking current as reserve switches immediately to second.
    const afterMark = await accounts.setReserve(first!.id, true);
    expect(afterMark.currentAccountId).toBe(second!.id);
    expect(afterMark.accounts.find((a) => a.id === first!.id)?.reserve).toBe(true);

    // autoSwitch=false: marking current as reserve keeps current selection.
    await accounts.setAutoSwitch(false);
    const afterSecondMark = await accounts.setReserve(second!.id, true);
    expect(afterSecondMark.currentAccountId).toBe(second!.id);

    // Unmarking first while autoSwitch=true switches immediately from reserve second to regular first.
    await accounts.setAutoSwitch(true);
    const afterUnmark = await accounts.setReserve(first!.id, false);
    expect(afterUnmark.currentAccountId).toBe(first!.id);

    // Preserve reserve across proxy update and re-login (commitSignedInAccount).
    await accounts.updateProxy(second!.id, {
      enabled: true,
      protocol: "http",
      value: "http://127.0.0.1:8080",
    });
    expect(accounts.status().accounts.find((a) => a.id === second!.id)?.reserve).toBe(true);
    await accounts.importRefreshToken({
      accountId: second!.id,
      refreshToken: "1//second",
    });
    expect(accounts.status().accounts.find((a) => a.id === second!.id)?.reserve).toBe(true);

    // Preserve reserve across restart from accounts.json, and prefer non-reserve on invalid currentAccountId.
    await accounts.close();
    const registryPath = join(config.configDir, "accounts.json");
    const saved = JSON.parse(await readFile(registryPath, "utf8"));
    // Put reserve account first and break currentAccountId to test fallback preference.
    saved.accounts = [saved.accounts[1], saved.accounts[0]];
    saved.currentAccountId = "00000000-0000-4000-8000-000000000000";
    await writeFile(registryPath, JSON.stringify(saved));

    const restarted = makeManager();
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    expect(restarted.status().currentAccountId).toBe(first!.id);
    expect(restarted.status().accounts.find((a) => a.id === second!.id)?.reserve).toBe(true);
    expect(restarted.status().accounts.find((a) => a.id === first!.id)?.reserve).toBe(false);

    // remove() prefers non-reserve authenticated account over earlier reserve account.
    await restarted.importRefreshToken({ refreshToken: "1//third", proxy: direct });
    const third = restarted.status().accounts.find((a) => a.email === "third@example.test")!;
    const afterRemove = await restarted.remove(first!.id);
    expect(afterRemove.currentAccountId).toBe(third.id);
  });

  it("handles PATCH /api/v1/settings/gemini/accounts/:id for reserve, proxy, both, validation, and active turns", async () => {
    const { config } = await makeConfig("gemininest-reserve-route-");
    const acps: MultiAccountFakeAcp[] = [];
    const engine = new Engine(
      config,
      (connection) => {
        const client = new MultiAccountFakeAcp(connection.accountId);
        acps.push(client);
        return client as unknown as AcpClient;
      },
      {
        pollRateLimits: false,
        pollModels: false,
        accounts: {
          poll: false,
          readVersion: async () => "1.5.29",
          verifyToken: async (token) => ({
            auth_method: "consumer",
            email: `${token.replace("1//", "")}@example.test`,
            token: { access_token: `a-${token}`, refresh_token: token },
          }),
          readUsage: async () => ({
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Date.now() + 3_600_000 },
            secondary: {
              usedPercent: 10,
              windowDurationMins: 10_080,
              resetsAt: Date.now() + 86_400_000,
            },
          }),
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());
    const app = await buildApp(engine, config);
    cleanups.push(() => app.close());

    const headers = { authorization: `Bearer ${config.token}` };
    const direct = { enabled: false, protocol: "http", value: "" };
    const added = await engine.accounts.importRefreshToken({
      refreshToken: "1//first",
      proxy: direct as any,
    });
    const accId = added.accounts[0]!.id;

    // Validation errors -> 400
    for (const payload of [
      {},
      { reserve: "true" },
      { reserve: 1 },
      { proxy: "invalid" },
      { reserve: true, extra: 1 },
      { proxy: direct, reserve: "bad" },
    ]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/settings/gemini/accounts/${accId}`,
        headers,
        payload,
      });
      expect(res.statusCode).toBe(400);
    }

    // Start an active turn on accId and verify reserve-only PATCH succeeds without resetting client!
    const project = await engine.addProject(config.stateDir);
    const { thread } = await engine.createThread(project.id, "busy-thread");
    const sendPromise = engine.send(thread.id, { input: "hello", clientMessageId: "m1" });
    await vi.waitFor(() => expect(acps[0]?.pending).toHaveLength(1));

    const busyProxyRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/settings/gemini/accounts/${accId}`,
      headers,
      payload: { proxy: { enabled: true, protocol: "http", value: "http://127.0.0.1:8080" } },
    });
    expect(busyProxyRes.statusCode).toBe(409);

    const busyReserveRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/settings/gemini/accounts/${accId}`,
      headers,
      payload: { reserve: true },
    });
    expect(busyReserveRes.statusCode).toBe(200);
    expect(busyReserveRes.json().accounts[0].reserve).toBe(true);
    // Finish active turn
    acps[0]!.pending[0]!.resolve({ stopReason: "end_turn" });
    await sendPromise;

    // Proxy-only PATCH preserves reserve=true
    const proxyOnlyRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/settings/gemini/accounts/${accId}`,
      headers,
      payload: { proxy: { enabled: true, protocol: "http", value: "http://127.0.0.1:8081" } },
    });
    expect(proxyOnlyRes.statusCode).toBe(200);
    expect(proxyOnlyRes.json().accounts[0]).toMatchObject({
      reserve: true,
      proxy: { enabled: true, protocol: "http", host: "127.0.0.1", port: 8081 },
    });

    // Both proxy and reserve together
    const bothRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/settings/gemini/accounts/${accId}`,
      headers,
      payload: { proxy: direct, reserve: false },
    });
    expect(bothRes.statusCode).toBe(200);
    expect(bothRes.json().accounts[0]).toMatchObject({
      reserve: false,
      proxy: { enabled: false },
    });

    // Unknown account -> 404
    const missingRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings/gemini/accounts/00000000-0000-4000-8000-000000000000",
      headers,
      payload: { reserve: true },
    });
    expect(missingRes.statusCode).toBe(404);
  });
});
