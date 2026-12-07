import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJson, writeJsonAtomic } from "../../claude-server/src/io";
import { AUTH_CONTINUATION_MESSAGE } from "../../claude-server/src/quota-recovery";
import {
  classifyGeminiWarningMessage,
  FIVE_HOURS_MS,
  GeminiAccounts,
  isGeminiAuthError,
  isTerminalGeminiOAuthError,
  type StoredOAuthFile,
} from "./accounts";
import type { AcpClient } from "./acp";
import { paths } from "./config";
import { Engine } from "./engine";
import { nativeCredentialPath } from "./native-process";
import type { GeminiUsageDetails } from "./rate-limits";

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

class AuthFakeAcp extends EventEmitter {
  onRequest!: AcpClient["onRequest"];
  calls: Array<{ method: string; params: any }> = [];
  pending: Array<{
    promptText: string;
    sessionId: string;
    resolve(value: any): void;
    reject(error: Error): void;
  }> = [];
  closed = false;

  constructor(
    readonly accountId: string,
    readonly credentialPath: string | null,
  ) {
    super();
  }

  async start() {
    return { protocolVersion: 1 };
  }

  request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "session/prompt") {
      return new Promise((resolve, reject) =>
        this.pending.push({
          promptText: params.prompt?.[0]?.text ?? "",
          sessionId: params.sessionId,
          resolve,
          reject,
        }),
      );
    }
    return Promise.resolve({
      sessionId: params.sessionId ?? "auth-native-session",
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

  update(update: any, sessionId?: string) {
    this.emit("notification", "session/update", {
      sessionId: sessionId ?? this.pending.at(-1)?.sessionId ?? "auth-native-session",
      update,
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("disconnected");
  }
}

type FakeAgyScenario = {
  usageMode: "ok" | "interactive-login" | "401" | "invalid_grant";
  modelsMode:
    | "ok"
    | "token-ok-catalog-fail"
    | "proxy-502"
    | "google-500"
    | "log-invalid-grant"
    | "log-deleted-client";
  rotatedRefreshToken?: string;
  newAccessToken?: string;
  leakSecret?: string;
};

async function createFakeAgyBinary(root: string, scenarioPath: string, invocationsPath: string) {
  const agyBin = join(root, "fake-agy.cjs");
  const scenarioLit = JSON.stringify(scenarioPath);
  const invocationsLit = JSON.stringify(invocationsPath);
  await writeFile(
    agyBin,
    `#!${process.execPath}
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.5.9");
  process.exit(0);
}

const dirIdx = args.indexOf("--gemini_dir") !== -1 ? args.indexOf("--gemini_dir") : args.indexOf("--gemini-dir");
const nativeDir = dirIdx >= 0 ? args[dirIdx + 1] : "";
const tokenPath = join(nativeDir, "gemininest", "antigravity-oauth-token");
const logDir = join(nativeDir, "gemininest", "log");
const scenario = JSON.parse(readFileSync(${scenarioLit}, "utf8"));
const readCred = () => {
  try { return JSON.parse(readFileSync(tokenPath, "utf8")); } catch { return null; }
};

if (args.includes("/usage")) {
  const cred = readCred();
  appendFileSync(${invocationsLit}, JSON.stringify({
    cmd: "usage",
    accessToken: cred?.token?.access_token ?? null,
    refreshToken: cred?.token?.refresh_token ?? null,
    dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  }) + "\\n");

  if (scenario.usageMode === "interactive-login") {
    process.stderr.write("Authentication required. Please visit the URL to log in:\\nhttps://accounts.google.com/o/oauth2/auth?token=" + (scenario.leakSecret ?? "secret") + "\\n");
    setInterval(() => {}, 60_000);
    return;
  }
  if (scenario.usageMode === "401") {
    process.stderr.write("Eligibility check failed: request failed (code 401): 401 Unauthorized " + (scenario.leakSecret ?? "") + "\\n");
    process.exit(1);
  }
  if (scenario.usageMode === "invalid_grant") {
    process.stderr.write('oauth2: "invalid_grant" Token has been expired or revoked.\\n');
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        plan: "Google AI Ultra",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-08T00:00:00Z" },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.85, reset_time: "2026-12-14T00:00:00Z" },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

if (args.includes("models")) {
  const cred = readCred();
  appendFileSync(${invocationsLit}, JSON.stringify({
    cmd: "models",
    accessToken: cred?.token?.access_token ?? null,
    refreshToken: cred?.token?.refresh_token ?? null,
    expiry: cred?.token?.expiry ?? null,
    dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  }) + "\\n");
  mkdirSync(logDir, { recursive: true });

  if (scenario.modelsMode === "ok" || scenario.modelsMode === "token-ok-catalog-fail") {
    const updated = {
      ...(cred ?? { auth_method: "consumer" }),
      token: {
        ...(cred?.token ?? {}),
        access_token: scenario.newAccessToken ?? "ya29.refreshed-access",
        refresh_token: scenario.rotatedRefreshToken ?? cred?.token?.refresh_token,
        expiry: "2027-01-01T00:00:00Z",
      },
    };
    writeFileSync(tokenPath, JSON.stringify(updated));
    if (scenario.modelsMode === "token-ok-catalog-fail") {
      process.stderr.write("Error: temporary models catalog 503\\n");
      process.exit(1);
    }
    console.log("gemini-4-carbon  Gemini 4 Carbon");
    process.exit(0);
  }

  if (scenario.modelsMode === "proxy-502") {
    writeFileSync(
      join(logDir, "antigravity.log"),
      'E1207 browser.go:258] token refresh failed: Post "https://oauth2.googleapis.com/token": Bad Gateway ' + (scenario.leakSecret ?? "") + "\\n",
    );
    process.stderr.write("Error: Please sign in to view available models. " + (scenario.leakSecret ?? "") + "\\n");
    process.exit(1);
  }

  if (scenario.modelsMode === "google-500") {
    writeFileSync(
      join(logDir, "antigravity.log"),
      'E1207 browser.go:258] token refresh failed: oauth2: "server_error" "Internal failure"\\n',
    );
    process.stderr.write("Error: Please sign in to view available models.\\n");
    process.exit(1);
  }

  if (scenario.modelsMode === "log-invalid-grant") {
    writeFileSync(
      join(logDir, "antigravity.log"),
      'E1207 keyring.go:76] keyringAuth: saved token invalid: oauth2: "invalid_grant" "Token has been expired or revoked."\\n',
    );
    process.stderr.write("Error: Please sign in to view available models.\\n");
    process.exit(1);
  }

  if (scenario.modelsMode === "log-deleted-client") {
    writeFileSync(
      join(logDir, "antigravity.log"),
      'E1207 browser.go:258] token refresh failed: oauth2: "deleted_client"\\n',
    );
    process.stderr.write("Error: Please sign in to view available models.\\n");
    process.exit(1);
  }
}

process.exit(2);
`,
    { mode: 0o755 },
  );
  return agyBin;
}

describe("Gemini auth verification and self-healing recovery", () => {
  it("classifies terminal OAuth errors vs ambiguous auth errors accurately", () => {
    for (const terminal of [
      'oauth2: "invalid_grant"',
      'oauth2: "unauthorized_client"',
      'oauth2: "invalid_client"',
      'oauth2: "deleted_client"',
      'oauth2: "invalid_rapt"',
    ]) {
      expect(isTerminalGeminiOAuthError(new Error(terminal))).toBe(true);
      expect(isGeminiAuthError(new Error(terminal))).toBe(true);
    }
    for (const ambiguous of [
      "Authentication required",
      "Eligibility check failed: request failed (code 401): 401 Unauthorized",
      "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      "not logged in",
    ]) {
      expect(isGeminiAuthError(new Error(ambiguous))).toBe(true);
      expect(isTerminalGeminiOAuthError(new Error(ambiguous))).toBe(false);
    }
    expect(
      classifyGeminiWarningMessage(
        "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      ),
    ).toEqual({ reason: "authentication" });
  });

  it("keeps account authenticated on transient proxy 502 and Google 500 during /usage, then self-heals when proxy recovers", async () => {
    const { root, config } = await makeConfig("gemininest-transient-cli-");
    const scenarioPath = join(root, "scenario.json");
    const invocationsPath = join(root, "invocations.jsonl");
    const agyBin = await createFakeAgyBinary(root, scenarioPath, invocationsPath);
    const refreshToken = "1//secret-refresh-token-do-not-leak";
    const leakSecret = "ya29.secret-access-token-do-not-leak";

    const setScenario = (scenario: FakeAgyScenario) =>
      writeFile(scenarioPath, JSON.stringify(scenario));

    await setScenario({ usageMode: "ok", modelsMode: "ok", newAccessToken: "ya29.initial" });
    const accounts = new GeminiAccounts({ ...config, agyBin }, { poll: false });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken,
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = accounts.status().accounts[0]!.id;
    const initialCredPath = accounts.profileFor(accId)!.credentialPath!;
    expect(initialCredPath).toBeTruthy();

    // 1. Proxy 502 while access_token is expired -> agy -p /usage prints interactive login prompt,
    //    aborts early, runs agy models which logs Bad Gateway -> transient (NOT AUTH_EXPIRED!).
    await setScenario({
      usageMode: "interactive-login",
      modelsMode: "proxy-502",
      leakSecret,
    });
    await accounts.refresh(accId);
    let acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.rateLimits.refreshError).toBe(true);
    expect(acc.connectionError).toBe("Не удалось обновить лимиты или подключение аккаунта.");
    expect(acc.connectionError).not.toContain(refreshToken);
    expect(acc.connectionError).not.toContain(leakSecret);

    // Temp token-refresh-* directory must be cleaned up.
    const stateEntries = await readdir(config.stateDir);
    expect(stateEntries.filter((name) => name.startsWith("token-refresh-"))).toEqual([]);

    // 2. Google 500 server_error -> still transient, still authenticated: true!
    await setScenario({
      usageMode: "interactive-login",
      modelsMode: "google-500",
      leakSecret,
    });
    await accounts.refresh(accId);
    acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.rateLimits.refreshError).toBe(true);
    expect(acc.connectionError).toBe("Не удалось обновить лимиты или подключение аккаунта.");

    // 3. Proxy recovers -> agy -p /usage returns 401 on stale access_token -> forced refresh via agy models
    //    updates token (even if catalog step exits non-zero!) and saves rotated refresh_token in a new generation,
    //    then retries /usage once and succeeds!
    const rotatedRefresh = "1//rotated-refresh-token-v2";
    const freshAccess = "ya29.fresh-access-v2";
    await setScenario({
      usageMode: "401",
      modelsMode: "token-ok-catalog-fail",
      rotatedRefreshToken: rotatedRefresh,
      newAccessToken: freshAccess,
    });
    // Switch usageMode to ok after the first 401 so the single retry succeeds.
    // To simulate real token-dependent usage without race, update scenario in a tiny wrapper?
    // Even simpler: verify the first refresh saves the rotated credential even if retry also sees 401,
    // then next refresh with ok usage succeeds cleanly.
    await accounts.refresh(accId);
    const updatedCredPath = accounts.profileFor(accId)!.credentialPath!;
    expect(updatedCredPath).not.toBe(initialCredPath);
    const savedCred = await readJson<StoredOAuthFile>(updatedCredPath);
    expect(savedCred?.token?.access_token).toBe(freshAccess);
    expect(savedCred?.token?.refresh_token).toBe(rotatedRefresh);
    expect(accounts.status().accounts[0]!.authenticated).toBe(true);

    // Now usage succeeds with the refreshed token -> clears refreshError & connectionError!
    await setScenario({ usageMode: "ok", modelsMode: "ok" });
    await accounts.refresh(accId);
    acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.connectionError).toBeNull();
    expect(acc.rateLimits.refreshError).toBe(false);
    expect(acc.rateLimits.limits?.primary?.usedPercent).toBe(25);

    const invocations = (await readFile(invocationsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const modelCalls = invocations.filter((item) => item.cmd === "models");
    expect(modelCalls.some((item) => item.expiry === "1970-01-01T00:00:00Z")).toBe(true);
    expect(modelCalls.every((item) => item.dbus === "unix:path=/dev/null")).toBe(true);
  });

  it("handles 401 Unauthorized on /usage by refreshing token, saving rotated refresh_token, and retrying usage once", async () => {
    const { config } = await makeConfig("gemininest-401-retry-");
    let usageCalls = 0;
    let refreshCalls = 0;
    const accounts = new GeminiAccounts(config, {
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (refreshToken) => ({
        auth_method: "consumer",
        email: "user@example.test",
        plan: "Google AI Ultra",
        token: { access_token: "ya29.stale", refresh_token: refreshToken },
      }),
      readUsage: async (profile) => {
        usageCalls++;
        const cred = await readJson<StoredOAuthFile>(profile.credentialPath!);
        if (cred?.token?.access_token === "ya29.stale") {
          throw new Error("Eligibility check failed: request failed (code 401): 401 Unauthorized");
        }
        return {
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Date.now() + 3_600_000 },
          secondary: {
            usedPercent: 5,
            windowDurationMins: 10_080,
            resetsAt: Date.now() + 86_400_000,
          },
        };
      },
      refreshAccountToken: async (_profile, stored) => {
        refreshCalls++;
        expect(stored.token?.refresh_token).toBe("1//initial-refresh");
        return {
          status: "recovered",
          credential: {
            auth_method: "consumer",
            token: {
              access_token: "ya29.rotated-fresh",
              refresh_token: "1//rotated-refresh",
              expiry: "2027-01-01T00:00:00Z",
            },
          },
        };
      },
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "1//initial-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = accounts.status().accounts[0]!.id;
    const beforePath = accounts.profileFor(accId)!.credentialPath!;

    await accounts.refresh(accId);
    expect(refreshCalls).toBe(1);
    expect(usageCalls).toBe(2);

    const acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.connectionError).toBeNull();
    expect(acc.email).toBe("user@example.test");
    expect(acc.plan).toBe("Google AI Ultra");
    expect(acc.rateLimits.refreshError).toBe(false);
    expect(acc.rateLimits.limits?.primary?.usedPercent).toBe(12);

    const afterPath = accounts.profileFor(accId)!.credentialPath!;
    expect(afterPath).not.toBe(beforePath);
    const saved = await readJson<StoredOAuthFile>(afterPath);
    expect(saved?.token?.access_token).toBe("ya29.rotated-fresh");
    expect(saved?.token?.refresh_token).toBe("1//rotated-refresh");
    expect(saved?.email).toBe("user@example.test");
  });

  it("updates legacy native credential file in-place preserving inode and 0600 permissions", async () => {
    const { config } = await makeConfig("gemininest-legacy-inplace-");
    const legacyCredPath = nativeCredentialPath(config.nativeDir);
    await mkdir(join(config.nativeDir, "gemininest"), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(legacyCredPath, {
      auth_method: "consumer",
      email: "legacy@example.test",
      token: { access_token: "ya29.old", refresh_token: "1//legacy-refresh" },
    });
    const beforeStat = await stat(legacyCredPath);

    const accountId = "11111111-1111-4111-8111-111111111111";
    await writeJsonAtomic(join(config.configDir, "accounts.json"), {
      version: 1,
      autoSwitch: true,
      warmLimits: false,
      currentAccountId: accountId,
      accounts: [
        {
          id: accountId,
          email: "legacy@example.test",
          plan: null,
          authenticated: true,
          proxy: null,
          proxyConfigured: true,
          credentialPath: null,
          legacy: true,
          connectionError: null,
          rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
        },
      ],
    });

    const accounts = new GeminiAccounts(config, {
      poll: false,
      readVersion: async () => "1.5.9",
      refreshAccountToken: async () => ({
        status: "recovered",
        credential: {
          auth_method: "consumer",
          token: { access_token: "ya29.new-legacy", refresh_token: "1//legacy-rotated" },
        },
      }),
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    const outcome = await accounts.invalidateAuth(accountId, {
      credentialPath: null,
      error: new Error("Authentication required"),
    });
    expect(outcome).toBe("recovered");
    expect(accounts.status().accounts[0]!.authenticated).toBe(true);
    expect(accounts.profileFor(accountId)!.credentialPath).toBeNull();

    const afterStat = await stat(legacyCredPath);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(afterStat.mode & 0o777).toBe(0o600);
    const updated = await readJson<StoredOAuthFile>(legacyCredPath);
    expect(updated?.token?.access_token).toBe("ya29.new-legacy");
    expect(updated?.token?.refresh_token).toBe("1//legacy-rotated");
  });

  it("logs out and auto-switches on confirmed invalid_grant in CLI logs during Authentication required", async () => {
    const { root, config } = await makeConfig("gemininest-cli-invalid-grant-");
    const scenarioPath = join(root, "scenario.json");
    const invocationsPath = join(root, "invocations.jsonl");
    const agyBin = await createFakeAgyBinary(root, scenarioPath, invocationsPath);

    await writeFile(
      scenarioPath,
      JSON.stringify({ usageMode: "ok", modelsMode: "ok" } satisfies FakeAgyScenario),
    );
    const accounts = new GeminiAccounts({ ...config, agyBin }, { poll: false });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "1//acc1-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    await accounts.importRefreshToken({
      refreshToken: "1//acc2-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const [acc1, acc2] = accounts.status().accounts;
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(acc1!.id);

    // acc1 hits interactive login prompt and CLI log reveals oauth2: "invalid_grant"
    await writeFile(
      scenarioPath,
      JSON.stringify({
        usageMode: "interactive-login",
        modelsMode: "log-invalid-grant",
      } satisfies FakeAgyScenario),
    );
    await accounts.refresh(acc1!.id);

    const status = accounts.status();
    const updated1 = status.accounts.find((a) => a.id === acc1!.id)!;
    const updated2 = status.accounts.find((a) => a.id === acc2!.id)!;
    expect(updated1.authenticated).toBe(false);
    expect(updated1.connectionError).toBe("Требуется повторный вход в аккаунт Google.");
    expect(updated1.rateLimits.limits).toBeNull();
    expect(updated2.authenticated).toBe(true);
    expect(status.currentAccountId).toBe(acc2!.id);
  });

  it("does not log out on transient auth failure in warmAccounts, and deduplicates concurrent auth verifications", async () => {
    const now = 1_800_000_000_000;
    const { config } = await makeConfig("gemininest-warm-dedup-");
    let refreshCalls = 0;
    const gate = Promise.withResolvers<void>();
    cleanups.push(async () => gate.resolve());

    const accounts = new GeminiAccounts(config, {
      now: () => now,
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: `${token}@example.test`,
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      readUsage: async () => ({
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + FIVE_HOURS_MS },
        secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 5 * 86_400_000 },
      }),
      warmAccount: async () => {
        throw new Error("Authentication required");
      },
      refreshAccountToken: async () => {
        refreshCalls++;
        await gate.promise;
        return { status: "transient" };
      },
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "1//warm-user",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = accounts.status().accounts[0]!.id;
    await accounts.setWarmLimits(true);

    // Trigger warmup (which hits Authentication required) and a concurrent invalidateAuth at the same time.
    const refreshPromise = accounts.refresh(accId);
    await vi.waitFor(() => expect(refreshCalls).toBe(1));
    const concurrentInvalidate = accounts.invalidateAuth(accId, {
      credentialPath: accounts.profileFor(accId)!.credentialPath,
      error: new Error("Authentication required"),
    });
    gate.resolve();
    const [outcome] = await Promise.all([concurrentInvalidate, refreshPromise]);

    expect(refreshCalls).toBe(1);
    expect(outcome).toBe("transient");
    const acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.rateLimits.refreshError).toBe(true);
    expect(acc.connectionError).toBe("Не удалось обновить лимиты или подключение аккаунта.");
  });

  it("ignores stale auth errors (even invalid_grant) from an old credentialPath after relogin", async () => {
    const { config } = await makeConfig("gemininest-stale-cred-");
    const accounts = new GeminiAccounts(config, {
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "same@example.test",
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      refreshAccountToken: async () => ({ status: "invalidated" }),
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "1//old-token",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = accounts.status().accounts[0]!.id;
    const oldCredPath = accounts.profileFor(accId)!.credentialPath!;

    // User relogins with a fresh token -> new credentialPath generation!
    await accounts.importRefreshToken({
      accountId: accId,
      refreshToken: "1//new-token",
    });
    const newCredPath = accounts.profileFor(accId)!.credentialPath!;
    expect(newCredPath).not.toBe(oldCredPath);

    // Delayed error from old ACP process carrying oldCredPath (even terminal invalid_grant) must be ignored.
    const outcome = await accounts.invalidateAuth(accId, {
      credentialPath: oldCredPath,
      error: new Error('UNAUTHENTICATED: oauth2: "invalid_grant"'),
    });
    expect(outcome).toBe("recovered");
    const acc = accounts.status().accounts[0]!;
    expect(acc.authenticated).toBe(true);
    expect(acc.connectionError).toBeNull();
    expect(accounts.profileFor(accId)!.credentialPath).toBe(newCredPath);
  });

  it("treats ambiguous auth error on a busy account as transient without interrupting active work", async () => {
    const { config } = await makeConfig("gemininest-busy-transient-");
    let busy = true;
    let refreshCalls = 0;
    const accounts = new GeminiAccounts(config, {
      poll: false,
      canWarm: () => !busy,
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "busy@example.test",
        token: { access_token: `a-${token}`, refresh_token: token },
      }),
      refreshAccountToken: async () => {
        refreshCalls++;
        return { status: "invalidated" };
      },
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken: "1//busy-refresh",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const accId = accounts.status().accounts[0]!.id;

    const outcome = await accounts.invalidateAuth(accId, {
      credentialPath: accounts.profileFor(accId)!.credentialPath,
      error: new Error("Authentication required"),
    });
    expect(outcome).toBe("transient");
    expect(refreshCalls).toBe(0);
    expect(accounts.status().accounts[0]!.authenticated).toBe(true);
    expect(accounts.status().accounts[0]!.connectionError).toBe(
      "Не удалось обновить лимиты или подключение аккаунта.",
    );

    busy = false;
  });

  it("never leaks refresh/access tokens or proxy passwords into connectionError or persisted state", async () => {
    const { config } = await makeConfig("gemininest-no-leak-");
    const proxyPass = "SuperSecretProxyPass!99";
    const refreshToken = "1//SuperSecretRefreshToken99";
    const accessToken = "ya29.SuperSecretAccessToken99";

    const accounts = new GeminiAccounts(config, {
      poll: false,
      readVersion: async () => "1.5.9",
      verifyToken: async (token) => ({
        auth_method: "consumer",
        email: "secret@example.test",
        token: { access_token: accessToken, refresh_token: token },
      }),
      readUsage: async () => {
        throw new Error(
          `Authentication required proxy=http://u:${proxyPass}@127.0.0.1:9 refresh_token=${refreshToken} access_token=${accessToken}`,
        );
      },
      refreshAccountToken: async () => {
        throw new Error(
          `502 Bad Gateway http://u:${proxyPass}@127.0.0.1:9 ${refreshToken} ${accessToken}`,
        );
      },
    });
    cleanups.push(() => accounts.close());
    await accounts.initialize();

    await accounts.importRefreshToken({
      refreshToken,
      proxy: {
        enabled: true,
        protocol: "http",
        value: `http://u:${encodeURIComponent(proxyPass)}@127.0.0.1:9`,
      },
    });
    const accId = accounts.status().accounts[0]!.id;
    await accounts.refresh(accId);

    const status = accounts.status();
    const acc = status.accounts[0]!;
    const serializedStatus = JSON.stringify(status);
    expect(acc.authenticated).toBe(true);
    expect(acc.connectionError).toBe("Не удалось обновить лимиты или подключение аккаунта.");
    expect(acc.connectionError).not.toContain(proxyPass);
    expect(acc.connectionError).not.toContain(refreshToken);
    expect(acc.connectionError).not.toContain(accessToken);
    expect(serializedStatus).not.toContain(refreshToken);
    expect(serializedStatus).not.toContain(accessToken);
  });

  it("engine: preserves auth on transient ACP Authentication required and auto-resumes when proxy recovers", async () => {
    const now = 1_800_000_000_000;
    const { root, config } = await makeConfig("gemininest-engine-transient-");
    const clientsByAccount = new Map<string, AuthFakeAcp[]>();
    let proxyDown = true;

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new AuthFakeAcp(connection.accountId, connection.credentialPath);
        const list = clientsByAccount.get(connection.accountId) ?? [];
        list.push(fake);
        clientsByAccount.set(connection.accountId, list);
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
            email: `${token}@example.test`,
            token: { access_token: `ya29.${token}`, refresh_token: token },
          }),
          readUsage: async (): Promise<GeminiUsageDetails> => {
            if (proxyDown) throw new Error("Authentication required");
            return {
              primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: now + 3_600_000 },
              secondary: {
                usedPercent: 10,
                windowDurationMins: 10_080,
                resetsAt: now + 86_400_000,
              },
            };
          },
          refreshAccountToken: async (_profile, stored) => {
            if (proxyDown) return { status: "transient" };
            return {
              status: "recovered",
              credential: {
                auth_method: "consumer",
                token: {
                  access_token: "ya29.recovered-after-outage",
                  refresh_token: stored.token!.refresh_token!,
                },
              },
            };
          },
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    await engine.accounts.importRefreshToken({
      refreshToken: "1//solo-account",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const acc1 = engine.accounts.status().accounts[0]!;
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "transient-auth");

    await engine.send(thread.id, { input: "Work on task", clientMessageId: "m-1" });
    const firstClient = clientsByAccount.get(acc1.id)![0]!;
    firstClient.pending[0]!.reject(new Error("Authentication required"));

    // Account stays authenticated: true (NOT AUTH_EXPIRED), thread waits for recovery.
    await vi.waitFor(() => expect(engine.thread(thread.id).quotaRecovery?.state).toBe("waiting"));
    const duringOutage = engine.accounts.status().accounts[0]!;
    expect(duringOutage.authenticated).toBe(true);
    expect(duringOutage.rateLimits.refreshError).toBe(true);
    expect(duringOutage.connectionError).toBe(
      "Не удалось обновить лимиты или подключение аккаунта.",
    );

    // Proxy recovers -> refresh heals account and automatically resumes the waiting thread!
    proxyDown = false;
    await engine.accounts.refresh(acc1.id);
    await vi.waitFor(() => expect(clientsByAccount.get(acc1.id)?.length).toBeGreaterThanOrEqual(2));
    const resumedClient = clientsByAccount.get(acc1.id)!.at(-1)!;
    expect(resumedClient).not.toBe(firstClient);
    expect(firstClient.closed).toBe(true);
    await vi.waitFor(() => expect(resumedClient.pending).toHaveLength(1));
    expect(resumedClient.pending[0]!.promptText).toBe(AUTH_CONTINUATION_MESSAGE);

    resumedClient.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
    expect(engine.accounts.status().accounts[0]!.authenticated).toBe(true);
    expect(engine.accounts.status().accounts[0]!.connectionError).toBeNull();
  });

  it("engine: self-heals on ⚠ UNAUTHENTICATED (code 401), resets idle AcpClient in normal mode, and continues on same account with fresh token", async () => {
    const now = 1_800_000_000_000;
    const { root, config } = await makeConfig("gemininest-engine-401-heal-");
    const clientsByAccount = new Map<string, AuthFakeAcp[]>();

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new AuthFakeAcp(connection.accountId, connection.credentialPath);
        const list = clientsByAccount.get(connection.accountId) ?? [];
        list.push(fake);
        clientsByAccount.set(connection.accountId, list);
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
            email: "heal@example.test",
            token: { access_token: "ya29.early-revoked", refresh_token: token },
          }),
          readUsage: async () => ({
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: now + 3_600_000 },
            secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
          }),
          refreshAccountToken: async () => ({
            status: "recovered",
            credential: {
              auth_method: "consumer",
              token: {
                access_token: "ya29.fresh-after-401",
                refresh_token: "1//rotated-after-401",
                expiry: "2027-01-01T00:00:00Z",
              },
            },
          }),
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    await engine.accounts.importRefreshToken({
      refreshToken: "1//initial-401",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const acc1 = engine.accounts.status().accounts[0]!;
    const initialCredPath = engine.accounts.profileFor(acc1.id)!.credentialPath!;
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "heal-401");

    await engine.send(thread.id, { input: "Continue work", clientMessageId: "m-401" });
    const oldClient = clientsByAccount.get(acc1.id)![0]!;
    expect(oldClient.credentialPath).toBe(initialCredPath);

    oldClient.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      },
    });
    oldClient.pending[0]!.resolve({ stopReason: "end_turn" });

    // Engine forces token refresh, closes old idle AcpClient, spawns a new AcpClient with new credentialPath,
    // and resumes on the SAME account without logging it out!
    await vi.waitFor(() => expect(clientsByAccount.get(acc1.id)?.length).toBe(2));
    const newClient = clientsByAccount.get(acc1.id)![1]!;
    expect(oldClient.closed).toBe(true);
    expect(newClient.credentialPath).not.toBe(initialCredPath);
    await vi.waitFor(() => expect(newClient.pending).toHaveLength(1));
    expect(newClient.pending[0]!.promptText).toBe(AUTH_CONTINUATION_MESSAGE);

    const saved = await readJson<StoredOAuthFile>(newClient.credentialPath!);
    expect(saved?.token?.access_token).toBe("ya29.fresh-after-401");
    expect(saved?.token?.refresh_token).toBe("1//rotated-after-401");
    expect(engine.accounts.status().accounts[0]!.authenticated).toBe(true);
    expect(engine.accounts.status().accounts[0]!.connectionError).toBeNull();

    newClient.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });

  it("engine: logs out and switches to backup account on confirmed invalid_grant", async () => {
    const now = 1_800_000_000_000;
    const { root, config } = await makeConfig("gemininest-engine-invalid-grant-");
    const clientsByAccount = new Map<string, AuthFakeAcp[]>();

    const engine = new Engine(
      config,
      (connection) => {
        const fake = new AuthFakeAcp(connection.accountId, connection.credentialPath);
        const list = clientsByAccount.get(connection.accountId) ?? [];
        list.push(fake);
        clientsByAccount.set(connection.accountId, list);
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
            email: `${token}@example.test`,
            token: { access_token: `ya29.${token}`, refresh_token: token },
          }),
          readUsage: async () => ({
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: now + 3_600_000 },
            secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 86_400_000 },
          }),
          refreshAccountToken: async () => ({ status: "invalidated" }),
        },
      },
    );
    await engine.initialize();
    cleanups.push(() => engine.close());

    await engine.accounts.importRefreshToken({
      refreshToken: "1//revoked-acc",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    await engine.accounts.importRefreshToken({
      refreshToken: "1//healthy-acc",
      proxy: { enabled: false, protocol: "http", value: "" },
    });
    const [acc1, acc2] = engine.accounts.status().accounts;
    const project = await engine.addProject(root);
    const { thread } = await engine.createThread(project.id, "invalid-grant-switch");

    await engine.send(thread.id, { input: "Do work", clientMessageId: "m-ig" });
    clientsByAccount
      .get(acc1!.id)![0]!
      .pending[0]!.reject(new Error('Authentication required: oauth2: "invalid_grant"'));

    await vi.waitFor(() => expect(clientsByAccount.get(acc2!.id)?.[0]?.pending).toHaveLength(1));
    expect(clientsByAccount.get(acc2!.id)![0]!.pending[0]!.promptText).toBe(
      AUTH_CONTINUATION_MESSAGE,
    );
    const status = engine.accounts.status();
    expect(status.currentAccountId).toBe(acc2!.id);
    expect(status.accounts.find((a) => a.id === acc1!.id)?.authenticated).toBe(false);
    expect(status.accounts.find((a) => a.id === acc1!.id)?.connectionError).toBe(
      "Требуется повторный вход в аккаунт Google.",
    );

    clientsByAccount.get(acc2!.id)![0]!.pending[0]!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
  });
});
