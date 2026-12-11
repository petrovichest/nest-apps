import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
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
  classifyGeminiTurnFailure,
  classifyGeminiWarningMessage,
  effectiveFiveHourReset,
  FIVE_HOURS_MS,
  GeminiAccounts,
  isFiveHourWindowIdle,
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
