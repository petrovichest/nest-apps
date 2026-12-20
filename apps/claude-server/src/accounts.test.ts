import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeAccountsStatus, ClaudeProxyInput } from "@codexnest/protocol";
import {
  ClaudeAccounts,
  authorizationCode,
  type NativeClaudeAuth,
  type NativeClaudeUsage,
  type ClaudeAccountsOptions,
  type ClaudeLaunchAccount,
} from "./accounts.js";
import type { Config } from "./config.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const NOW = 1_800_000_000_000;
const direct: ClaudeProxyInput = { enabled: false, protocol: "http", value: "" };
const usage = (
  fiveUsed = 20,
  weeklyUsed = 30,
  fiveResetsAt = NOW + 10_000_000,
): NativeClaudeUsage => ({
  primary: { usedPercent: fiveUsed, windowDurationMins: 300, resetsAt: fiveResetsAt },
  secondary: { usedPercent: weeklyUsed, windowDurationMins: 10080, resetsAt: NOW + 100_000_000 },
});
class LoginChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  inputs: string[] = [];
  kill = vi.fn((signal: string) => {
    this.signalCode = signal;
    this.emit("close", null, signal);
    return true;
  });
  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.inputs.push(chunk.toString()));
  }
  output(value: string) {
    this.stdout.write(value);
  }
  close(code = 0) {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}
async function fixture(overrides: ClaudeAccountsOptions = {}, nativeDefault = false) {
  const directory = await mkdtemp("/tmp/claude-accounts-");
  const config: Config = {
    host: "localhost",
    port: 1,
    stateDir: join(directory, "state"),
    configDir: nativeDefault ? join(directory, "home", ".claude") : join(directory, "native"),
    runtimeDir: join(directory, "runtime"),
    claudeBin: "/fake/claude",
    nodeBin: process.execPath,
    releasePath: "/release",
    runnerPath: "/release/runner",
    serverEnvFile: "/env",
    token: "test-private-token",
    allowedOrigins: new Set(),
  };
  await mkdir(config.configDir, { recursive: true });
  await mkdir(config.stateDir, { recursive: true });
  const auth = new Map<string, NativeClaudeAuth>([
    [
      config.configDir,
      {
        loggedIn: true,
        authMethod: "claude.ai",
        email: "first@example.com",
        subscriptionType: "max",
      },
    ],
  ]);
  const limits = new Map<string, NativeClaudeUsage>();
  const children: Array<{ child: LoginChild; env: NodeJS.ProcessEnv; args: string[] }> = [];
  let nextEmail = "second@example.com";
  const options: ClaudeAccountsOptions = {
    env: {},
    poll: false,
    now: () => NOW,
    readVersion: async () => "2.1.289",
    readAuth: async (account) => auth.get(account.configDir) ?? { loggedIn: false },
    readUsage: async (account) => limits.get(account.configDir) ?? usage(),
    spawnProcess: vi.fn((_bin, args, options) => {
      const env = options.env as NodeJS.ProcessEnv;
      const child = new LoginChild();
      auth.set(env.CLAUDE_CONFIG_DIR!, {
        loggedIn: true,
        authMethod: "claude.ai",
        email: nextEmail,
        subscriptionType: "max",
      });
      children.push({ child, env, args: args as string[] });
      return child;
    }) as unknown as typeof spawn,
    proxyEnvironment: async (proxy, configDir) => ({
      env: { CLAUDE_CONFIG_DIR: configDir, ...(proxy ? { HTTPS_PROXY: proxy.url } : {}) },
      close: vi.fn(async () => {}),
    }),
    ...(nativeDefault ? { defaultConfigDir: config.configDir } : {}),
    ...overrides,
  };
  const accounts = new ClaudeAccounts(config, options);
  await accounts.initialize();
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  cleanup.push(() => accounts.close());
  async function add(email: string, input = direct) {
    nextEmail = email;
    const login = await accounts.startLogin({ proxy: input });
    const child = children.at(-1)!.child;
    child.output(
      "If the browser didn't open, visit: https://claude.ai/oauth/authorize?state=test\n",
    );
    await accounts.submitCode(login.id, "code#test");
    child.close();
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("completed"));
    const id = accounts.login(login.id).accountId!;
    await accounts.refresh(id);
    return { id, configDir: children.at(-1)!.env.CLAUDE_CONFIG_DIR!, child };
  }
  return {
    accounts,
    config,
    options,
    auth,
    limits,
    children,
    add,
    setEmail: (email: string) => {
      nextEmail = email;
    },
  };
}

describe("native Claude account storage and login", () => {
  it("excludes rejected credentials through refresh and restart until a verified login", async () => {
    const { accounts, config, options, add, children, setEmail } = await fixture();
    await accounts.refresh();
    const first = accounts.status().accounts[0]!;
    const second = await add("second@example.com");
    await accounts.select(first.id);
    await accounts.invalidateAuth(first.id, config.configDir);
    expect(accounts.status().currentAccountId).toBe(second.id);
    await accounts.refresh(); // Native auth status still reports loggedIn=true.
    expect(accounts.status().accounts.find((a) => a.id === first.id)).toMatchObject({
      authenticated: false,
    });
    expect((await accounts.rotate(second.id))?.accountId).not.toBe(first.id);
    const restarted = new ClaudeAccounts(config, options);
    cleanup.push(() => restarted.close());
    await restarted.initialize();
    expect(restarted.status().accounts.find((a) => a.id === first.id)?.authenticated).toBe(false);
    await accounts.updateProxy(first.id, direct);
    await accounts.refresh(first.id);
    expect(accounts.status().accounts.find((a) => a.id === first.id)?.authenticated).toBe(false);
    setEmail("first@example.com");
    const login = await accounts.startLogin({ accountId: first.id });
    children.at(-1)!.child.close();
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("completed"));
    expect(accounts.status().accounts.find((a) => a.id === first.id)).toMatchObject({
      authenticated: true,
      connectionError: null,
    });
    await accounts.invalidateAuth(first.id, config.configDir); // Old owner's late result.
    expect(accounts.status().accounts.find((a) => a.id === first.id)?.authenticated).toBe(true);
  });
  it("reports lost authorization with auto-switch disabled without selecting another account", async () => {
    const { accounts, config } = await fixture();
    const id = accounts.status().currentAccountId!;
    await accounts.setAutoSwitch(false);
    await accounts.invalidateAuth(id, config.configDir);
    expect(accounts.status()).toMatchObject({
      currentAccountId: id,
      accounts: [{ authenticated: false }],
    });
    await expect(accounts.launchAccount()).rejects.toThrow("Sign in");
  });
  it("warms an idle 5-hour window once and rereads the usage", async () => {
    const idle: NativeClaudeUsage = {
      primary: null,
      secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: NOW + 100_000_000 },
    };
    const started: string[][] = [];
    const spawnProcess = vi.fn((_bin, args) => {
      started.push(args as string[]);
      const child = new LoginChild();
      queueMicrotask(() => child.close(0));
      return child;
    }) as unknown as typeof spawn;
    let calls = 0;
    const { accounts } = await fixture({
      spawnProcess,
      readUsage: async () => (calls++ === 0 ? idle : usage()),
    });
    await accounts.refresh();
    expect(started.filter((args) => args[0] === "-p")).toHaveLength(1);
    expect(accounts.status().accounts[0]!.rateLimits.limits?.primary?.usedPercent).toBe(20);
    await accounts.refresh();
    expect(started.filter((args) => args[0] === "-p")).toHaveLength(1);
  });

  it("stops warming when the setting is disabled", async () => {
    const started: string[][] = [];
    const spawnProcess = vi.fn((_bin, args) => {
      started.push(args as string[]);
      const child = new LoginChild();
      queueMicrotask(() => child.close(0));
      return child;
    }) as unknown as typeof spawn;
    const idle: NativeClaudeUsage = { primary: null, secondary: usage().secondary };
    const { accounts } = await fixture({ spawnProcess, readUsage: async () => idle });
    expect((await accounts.setWarmLimits(false)).warmLimits).toBe(false);
    await accounts.refresh();
    expect(started.filter((args) => args[0] === "-p")).toHaveLength(0);
  });

  it("does not warm accounts without limits or with a running window", async () => {
    const started: string[][] = [];
    const spawnProcess = vi.fn((_bin, args) => {
      started.push(args as string[]);
      const child = new LoginChild();
      queueMicrotask(() => child.close(0));
      return child;
    }) as unknown as typeof spawn;
    const { accounts, limits, config } = await fixture({ spawnProcess });
    await accounts.refresh();
    limits.set(config.configDir, { primary: null, secondary: null });
    await accounts.refresh();
    expect(started.filter((args) => args[0] === "-p")).toHaveLength(0);
  });

  it("retains the service HTTPS proxy after verifying the original authenticated native account", async () => {
    const upstream = "https://native-user:native-secret@proxy.example:8443";
    const readUsage = vi.fn(
      async (account: Parameters<NonNullable<ClaudeAccountsOptions["readUsage"]>>[0]) => {
        if (!account.proxy || account.proxy.url !== upstream)
          throw new Error("Direct native usage is unavailable");
        return usage(35, 40);
      },
    );
    const { accounts, config, options, add } = await fixture(
      { env: { HTTPS_PROXY: upstream, HTTP_PROXY: "http://other-proxy.example:8080" }, readUsage },
      true,
    );
    const original = accounts.status().currentAccountId!;
    await accounts.refresh(original);
    expect(accounts.status().accounts[0]).toMatchObject({
      authenticated: true,
      proxy: {
        enabled: true,
        protocol: "https",
        host: "proxy.example",
        port: 8443,
        hasPassword: true,
      },
      rateLimits: { refreshError: false, limits: { primary: { usedPercent: 35 } } },
    });
    expect(readUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultConfig: true,
        proxy: expect.objectContaining({ url: upstream }),
      }),
    );
    expect(accounts.status().accounts[0]?.proxy.url).toBe(upstream);
    expect((await stat(join(config.stateDir, "claude-accounts.json"))).mode & 0o777).toBe(0o600);
    const added = await add("direct@example.com");
    await accounts.select(added.id);
    expect((await accounts.launchAccount()).proxy).toBeNull();
    await accounts.updateProxy(original, direct);
    const reopened = new ClaudeAccounts(config, options);
    cleanup.push(() => reopened.close());
    await reopened.initialize();
    await reopened.select(original);
    expect((await reopened.launchAccount()).proxy).toBeNull();
    expect(
      reopened.status().accounts.find((account) => account.id === original)?.proxy.enabled,
    ).toBe(false);
  });
  it("upgrades an already saved original null proxy without overwriting explicit or managed direct choices", async () => {
    const { accounts, config, options, add } = await fixture();
    const original = accounts.status().currentAccountId!;
    const managed = await add("direct@example.com");
    const path = join(config.stateDir, "claude-accounts.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    for (const account of saved.accounts) delete account.proxyConfigured;
    await writeFile(path, JSON.stringify(saved), { mode: 0o600 });
    const reopened = new ClaudeAccounts(config, {
      ...options,
      env: { https_proxy: "http://user:private@proxy.example:8080" },
    });
    cleanup.push(() => reopened.close());
    await reopened.initialize();
    expect(
      reopened.status().accounts.find((account) => account.id === original)?.proxy,
    ).toMatchObject({ enabled: true, host: "proxy.example" });
    expect(
      reopened.status().accounts.find((account) => account.id === managed.id)?.proxy.enabled,
    ).toBe(false);
    await reopened.updateProxy(original, {
      enabled: true,
      protocol: "http",
      value: "chosen.example:3128",
    });
    const explicitlySaved = JSON.parse(await readFile(path, "utf8"));
    delete explicitlySaved.accounts.find(
      (account: { accountId: string }) => account.accountId === original,
    ).proxyConfigured;
    await writeFile(path, JSON.stringify(explicitlySaved), { mode: 0o600 });
    const preserved = new ClaudeAccounts(config, {
      ...options,
      env: { HTTPS_PROXY: "http://wrong.example:8080" },
    });
    cleanup.push(() => preserved.close());
    await preserved.initialize();
    expect(preserved.status().accounts.find((account) => account.id === original)?.proxy.host).toBe(
      "chosen.example",
    );
  });
  it.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"])(
    "imports the full original native %s connection into authenticated settings",
    async (name) => {
      const { accounts } = await fixture({
        env: { [name]: "socks5://user:private@proxy.example:1080" },
      });
      expect(accounts.status().accounts[0]?.proxy).toMatchObject({
        enabled: true,
        protocol: "socks5",
        host: "proxy.example",
        port: 1080,
        url: "socks5h://user:private@proxy.example:1080",
      });
    },
  );
  it("keeps settings available for an invalid imported proxy and never falls back to direct", async () => {
    const readUsage = vi.fn(async () => usage());
    const { accounts } = await fixture({
      env: { HTTPS_PROXY: "invalid-proxy-with-private-password" },
      readUsage,
    });
    expect(accounts.status().accounts[0]?.connectionError).toContain("needs configuration");
    await expect(accounts.launchAccount()).rejects.toThrow("needs configuration");
    await accounts.refresh();
    expect(readUsage).not.toHaveBeenCalled();
    expect(accounts.status().accounts[0]?.rateLimits).toMatchObject({
      refreshing: false,
      refreshError: true,
    });
    expect(JSON.stringify(accounts.status())).not.toContain("private-password");
    const id = accounts.status().currentAccountId!;
    await accounts.updateProxy(id, direct);
    expect((await accounts.launchAccount()).proxy).toBeNull();
    await accounts.refresh(id);
    expect(accounts.status().accounts[0]?.rateLimits.refreshError).toBe(false);
  });
  it.each([false, true])(
    "uses native default auth/global settings only for the original default slot=%s",
    async (nativeDefault) => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
      const envs: NodeJS.ProcessEnv[] = [];
      const spawned = vi.fn((_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        const child = new LoginChild();
        envs.push(options.env);
        queueMicrotask(() => {
          if (args.includes("status"))
            child.output(
              JSON.stringify({
                loggedIn: true,
                authMethod: "claude.ai",
                email: "native@example.com",
                subscriptionType: "max",
              }),
            );
          child.close();
        });
        return child;
      }) as unknown as typeof spawn;
      const { accounts, config, options } = await fixture(
        { readAuth: undefined, spawnProcess: spawned },
        nativeDefault,
      );
      expect(accounts.status().accounts[0]?.email).toBe("native@example.com");
      expect((await accounts.launchAccount()).defaultConfig).toBe(nativeDefault ? true : undefined);
      expect(envs[0]?.CLAUDE_CONFIG_DIR).toBe(nativeDefault ? undefined : config.configDir);
      const reopened = new ClaudeAccounts(config, options);
      cleanup.push(() => reopened.close());
      await reopened.initialize();
      expect((await reopened.launchAccount()).defaultConfig).toBe(nativeDefault ? true : undefined);
    },
  );
  it("copies native default MCP configuration from the home global file without identity", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { accounts, config, children } = await fixture({}, true);
    const globalPath = join(config.configDir, "..", ".claude.json");
    const contents = JSON.stringify({
      mcpServers: { fromHome: { command: "echo" } },
      oauthAccount: { emailAddress: "private@example.com" },
      userID: "private",
    });
    await writeFile(globalPath, contents);
    const login = await accounts.startLogin({ proxy: direct });
    const managed = children.at(-1)!.env.CLAUDE_CONFIG_DIR!;
    expect(await readFile(join(managed, ".claude.json"), "utf8")).toContain("fromHome");
    expect(await readFile(join(managed, ".claude.json"), "utf8")).not.toContain("private");
    expect(await readFile(globalPath, "utf8")).toBe(contents);
    await accounts.cancelLogin(login.id);
    await accounts.remove(accounts.status().currentAccountId!);
    const next = await accounts.startLogin({ proxy: direct });
    expect(
      await readFile(join(children.at(-1)!.env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8"),
    ).toContain("fromHome");
    await accounts.cancelLogin(next.id);
  });
  it("never copies an outside home global file for custom native directories", async () => {
    const { accounts, config, children } = await fixture();
    await writeFile(
      join(config.configDir, "..", ".claude.json"),
      JSON.stringify({ mcpServers: { wrongHome: { command: "echo" } } }),
    );
    const login = await accounts.startLogin({ proxy: direct });
    await expect(
      stat(join(children.at(-1)!.env.CLAUDE_CONFIG_DIR!, ".claude.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await accounts.cancelLogin(login.id);
  });
  it("prefers native legacy global config and never reads home fallback for a custom slot", async () => {
    const { accounts, config, children } = await fixture();
    await writeFile(
      join(config.configDir, "..", ".claude.json"),
      JSON.stringify({ mcpServers: { wrongHome: { command: "echo" } } }),
    );
    await writeFile(
      join(config.configDir, ".claude.json"),
      JSON.stringify({ mcpServers: { modern: { command: "echo" } } }),
    );
    await writeFile(
      join(config.configDir, ".config.json"),
      JSON.stringify({
        mcpServers: { legacy: { command: "echo" } },
        oauthAccount: { secret: true },
      }),
    );
    const login = await accounts.startLogin({ proxy: direct });
    const seeded = await readFile(
      join(children.at(-1)!.env.CLAUDE_CONFIG_DIR!, ".claude.json"),
      "utf8",
    );
    expect(seeded).toContain("legacy");
    expect(seeded).not.toContain("modern");
    expect(seeded).not.toContain("wrongHome");
    expect(seeded).not.toContain("secret");
    await accounts.cancelLogin(login.id);
  });
  it("imports existing identity without moving credentials and keeps status secret-free", async () => {
    const { accounts, config } = await fixture();
    expect(accounts.status()).toMatchObject({
      cliVersion: "2.1.289",
      autoSwitch: true,
      accounts: [{ email: "first@example.com", plan: "max", authenticated: true }],
    });
    const current = await accounts.launchAccount();
    expect(current.configDir).toBe(config.configDir);
    expect(accounts.accountIdForConfigDir(config.configDir)).toBe(current.accountId);
    expect((await stat(join(config.stateDir, "claude-accounts.json"))).mode & 0o777).toBe(0o600);
  });
  it("isolates credentials while sharing history/settings and copying only MCP config", async () => {
    const { accounts, config, children, setEmail } = await fixture();
    await writeFile(join(config.configDir, "settings.json"), JSON.stringify({ theme: "dark" }));
    await writeFile(
      join(config.configDir, ".claude.json"),
      JSON.stringify({
        oauthAccount: { email: "secret" },
        policyCache: "private",
        mcpServers: { test: { command: "echo" } },
        projects: {
          "/project": {
            mcpServers: { project: { command: "echo" } },
            hasTrustDialogAccepted: true,
            accountCache: "secret",
          },
        },
      }),
    );
    setEmail("new@example.com");
    const login = await accounts.startLogin({
      proxy: { enabled: true, protocol: "http", value: "http://user:secret@proxy.example:8080" },
    });
    const { child, env, args } = children.at(-1)!;
    expect(args).toEqual(["auth", "login", "--claudeai"]);
    expect(env.HTTPS_PROXY).toBe("http://user:secret@proxy.example:8080");
    expect(env.CLAUDE_CONFIG_DIR).not.toBe(config.configDir);
    expect(await readlink(join(env.CLAUDE_CONFIG_DIR!, "projects"))).toBe(
      join(config.configDir, "projects"),
    );
    expect(await readlink(join(env.CLAUDE_CONFIG_DIR!, "settings.json"))).toBe(
      join(config.configDir, "settings.json"),
    );
    const seeded = await readFile(join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8");
    expect(seeded).toContain("mcpServers");
    expect(seeded).not.toContain("secret");
    expect(seeded).not.toContain("policyCache");
    child.output("https://claude.ai/oauth/auth");
    expect(accounts.login(login.id).url).toBeNull();
    child.output("orize?state=test\n");
    expect(accounts.login(login.id).url).toBe("https://claude.ai/oauth/authorize?state=test");
    await accounts.submitCode(login.id, "http://localhost/callback?code=abc&state=test");
    expect(child.inputs).toEqual(["abc#test\n"]);
    child.close();
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("completed"));
    expect(
      accounts.status().accounts.find((account) => account.email === "new@example.com")?.proxy.url,
    ).toBe("http://user:secret@proxy.example:8080");
  });
  it("reauthenticates the same email under its stable account ID and survives restart", async () => {
    const { accounts, config, options, add } = await fixture();
    const first = accounts.status().currentAccountId!;
    await add("first@example.com");
    expect(accounts.status().accounts).toHaveLength(1);
    expect(accounts.status().currentAccountId).toBe(first);
    expect(accounts.accountIdForConfigDir(config.configDir)).toBe(first);
    const reopened = new ClaudeAccounts(config, options);
    cleanup.push(() => reopened.close());
    await reopened.initialize();
    expect(reopened.status().accounts[0]?.id).toBe(first);
    expect(reopened.accountIdForConfigDir(config.configDir)).toBe(first);
  });
  it("preserves a saved proxy when reauthentication omits proxy input", async () => {
    const { accounts, add, children, setEmail } = await fixture();
    const account = await add("proxied@example.com", {
      enabled: true,
      protocol: "https",
      value: "https://user:secret@proxy.example:443",
    });
    setEmail("proxied@example.com");
    const login = await accounts.startLogin({ accountId: account.id });
    expect(children.at(-1)!.env.HTTPS_PROXY).toBe("https://user:secret@proxy.example");
    await accounts.cancelLogin(login.id);
    expect(accounts.login(login.id).state).toBe("cancelled");
  });
  it("requires verified native Claude.ai identity after login exit", async () => {
    const { accounts, children, auth } = await fixture();
    const login = await accounts.startLogin({ proxy: direct });
    const child = children.at(-1)!;
    auth.set(child.env.CLAUDE_CONFIG_DIR!, { loggedIn: true, authMethod: "api_key" });
    child.child.close();
    await vi.waitFor(() => expect(accounts.login(login.id).state).toBe("failed"));
    expect(accounts.status().accounts).toHaveLength(1);
  });
  it("cancels verification without storing an account after auth status completes", async () => {
    let verify: ((value: NativeClaudeAuth) => void) | undefined;
    const { accounts, children } = await fixture({
      readAuth: async (account) =>
        account.configDir.endsWith("native")
          ? { loggedIn: true, authMethod: "claude.ai", email: "first@example.com" }
          : new Promise((resolve) => {
              verify = resolve;
            }),
    });
    const login = await accounts.startLogin({ proxy: direct });
    const entry = children.at(-1)!;
    entry.child.close();
    await vi.waitFor(() => expect(verify).toBeDefined());
    await accounts.cancelLogin(login.id);
    verify!({ loggedIn: true, authMethod: "claude.ai", email: "cancelled@example.com" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(accounts.status().accounts).toHaveLength(1);
    expect(accounts.login(login.id).state).toBe("cancelled");
    await expect(stat(entry.env.CLAUDE_CONFIG_DIR!)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("deleting an account cancels its pending reauthentication without restoring the entry", async () => {
    const { accounts, config, children } = await fixture();
    const id = accounts.status().currentAccountId!;
    const original = join(config.configDir, ".credentials.json");
    await writeFile(original, "fixture original credentials");
    const login = await accounts.startLogin({ accountId: id });
    const entry = children.at(-1)!;
    entry.child.output("https://claude.ai/oauth/authorize?state=test\n");
    expect(accounts.login(login.id).state).toBe("waitingCode");
    await accounts.remove(id);
    expect(accounts.login(login.id).state).toBe("cancelled");
    expect(entry.child.kill).toHaveBeenCalledWith("SIGTERM");
    await expect(stat(entry.env.CLAUDE_CONFIG_DIR!)).rejects.toMatchObject({ code: "ENOENT" });
    entry.child.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(accounts.status().accounts).toEqual([]);
    expect(await readFile(original, "utf8")).toBe("fixture original credentials");
  });
  it("deleting during reauthentication verification cannot resurrect the removed account", async () => {
    let verify: ((value: NativeClaudeAuth) => void) | undefined;
    const { accounts, config, children } = await fixture({
      readAuth: async (account) =>
        account.configDir.endsWith("native")
          ? { loggedIn: true, authMethod: "claude.ai", email: "first@example.com" }
          : new Promise((resolve) => {
              verify = resolve;
            }),
    });
    const id = accounts.status().currentAccountId!;
    const login = await accounts.startLogin({ accountId: id });
    const entry = children.at(-1)!;
    entry.child.close();
    await vi.waitFor(() => expect(verify).toBeDefined());
    await accounts.remove(id);
    verify!({ loggedIn: true, authMethod: "claude.ai", email: "first@example.com" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(accounts.login(login.id).state).toBe("cancelled");
    expect(accounts.status().accounts).toEqual([]);
    expect(
      JSON.parse(await readFile(join(config.stateDir, "claude-accounts.json"), "utf8")).accounts,
    ).toEqual([]);
    await expect(stat(entry.env.CLAUDE_CONFIG_DIR!)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("preserves inherited native auth for an unsigned legacy account", async () => {
    const { accounts } = await fixture({ readAuth: async () => ({ loggedIn: false }) });
    expect((await accounts.launchAccount()).proxy).toBeUndefined();
  });
  it("accepts complete codes and callback links but rejects multiline input", () => {
    expect(authorizationCode(" code#state ")).toBe("code#state");
    expect(authorizationCode("https://callback.example?code=foo&state=bar")).toBe("foo#bar");
    expect(() => authorizationCode("code\nother")).toThrow("complete");
  });
});

describe("evenly spaced Claude warm-ups", () => {
  const minute = 60_000;
  const period = 300 * minute;
  async function group(count: number) {
    let now = NOW;
    const state = await fixture({ now: () => now });
    const entries = [
      { id: state.accounts.status().currentAccountId!, configDir: state.config.configDir },
    ];
    for (let index = 1; index < count; index++)
      entries.push(await state.add(`account-${index}@example.com`));
    const warmed: Array<{ id: string; at: number }> = [];
    const events = new EventEmitter();
    state.options.spawnProcess = vi.fn((_bin, args, options) => {
      expect(args?.[0]).toBe("-p");
      const entry = entries.find((item) => item.configDir === options!.env!.CLAUDE_CONFIG_DIR)!;
      warmed.push({ id: entry.id, at: state.options.now!() });
      state.limits.set(entry.configDir, {
        ...state.limits.get(entry.configDir),
        primary: usage(1, 30, state.options.now!() + period).primary,
        secondary: state.limits.get(entry.configDir)?.secondary ?? usage().secondary,
      });
      events.emit("warm");
      const child = new LoginChild();
      queueMicrotask(() => child.close());
      return child;
    }) as unknown as typeof spawn;
    const setUsage = (index: number, value: NativeClaudeUsage) =>
      state.limits.set(entries[index]!.configDir, value);
    const idle = (weeklyUsed = 30): NativeClaudeUsage => ({
      primary: null,
      secondary: usage(0, weeklyUsed).secondary,
    });
    const refreshAt = async (minutes: number, accounts = state.accounts) => {
      now = NOW + minutes * minute;
      await accounts.refresh();
    };
    return { ...state, entries, warmed, events, setUsage, idle, refreshAt };
  }

  it("prioritizes weekly remainder per hour until reset over the largest remainder", async () => {
    const state = await group(2);
    state.setUsage(0, {
      ...state.idle(20),
      secondary: { ...usage().secondary!, usedPercent: 20, resetsAt: NOW + 120 * 60 * minute },
    });
    state.setUsage(1, {
      ...state.idle(70),
      secondary: { ...usage().secondary!, usedPercent: 70, resetsAt: NOW + 2 * 60 * minute },
    });
    await state.refreshAt(0);
    expect(state.warmed).toEqual([{ id: state.entries[1]!.id, at: NOW }]);
    // Recovering the urgent account's weekly quota cannot displace the other idle account.
    state.setUsage(1, usage(1, 0, NOW + period));
    await state.refreshAt(150);
    expect(state.warmed[1]).toEqual({ id: state.entries[0]!.id, at: NOW + 150 * minute });
  });

  it("orders equal weekly deadlines by remaining quota without changing the spacing", async () => {
    const state = await group(3);
    [90, 20, 50].forEach((used, index) => state.setUsage(index, state.idle(used)));
    await state.refreshAt(0);
    await state.refreshAt(100);
    await state.refreshAt(200);
    expect(state.warmed).toEqual(
      [1, 2, 0].map((index, turn) => ({
        id: state.entries[index]!.id,
        at: NOW + turn * 100 * minute,
      })),
    );
  });

  it("starts an available window while other accounts still have running quota windows", async () => {
    const state = await group(3);
    state.setUsage(0, usage(10, 20, NOW + 60 * minute));
    state.setUsage(1, {
      ...state.idle(49),
      primary: { ...usage().primary!, usedPercent: 0, resetsAt: null },
    });
    state.setUsage(2, usage(10, 0, NOW + 160 * minute));
    await state.refreshAt(0);
    expect(state.warmed).toEqual([{ id: state.entries[1]!.id, at: NOW }]);
  });

  it("spaces overdue warm-ups after a long period with all accounts busy", async () => {
    const state = await group(3);
    let busy = true;
    state.options.canWarm = () => !busy;
    state.entries.forEach((_, index) => state.setUsage(index, state.idle()));
    await state.refreshAt(0);
    busy = false;
    await state.refreshAt(400);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(500);
    await state.refreshAt(600);
    expect(state.warmed.map((warm) => warm.at)).toEqual(
      [400, 500, 600].map((offset) => NOW + offset * minute),
    );
  });

  it.each(["idle", "expired", "unavailable"])(
    "reserves successful warm-up slots while usage is %s",
    async (reported) => {
      const state = await group(4);
      let busy = true;
      state.options.canWarm = () => !busy;
      const stale = reported === "expired" ? usage(100, 30, NOW - minute) : state.idle();
      state.entries.forEach((_, index) => state.setUsage(index, stale));
      await state.refreshAt(0);
      const readUsage = state.options.readUsage!;
      state.options.readUsage = async (account) => {
        if (reported === "unavailable") {
          const entry = state.entries.find((entry) => entry.configDir === account.configDir)!;
          if (state.warmed.some((warm) => warm.id === entry.id && warm.at === state.options.now!()))
            throw new Error("Usage is temporarily unavailable after warming");
          return readUsage(account);
        }
        return structuredClone(stale);
      };
      busy = false;
      await state.refreshAt(400);
      expect(state.warmed).toEqual([{ id: state.entries[0]!.id, at: NOW + 400 * minute }]);
      await state.refreshAt(401);
      await state.refreshAt(474);
      expect(state.warmed).toHaveLength(1);
      await state.refreshAt(475);
      await state.refreshAt(550);
      await state.refreshAt(625);
      expect(state.warmed).toEqual(
        state.entries.map((entry, index) => ({
          id: entry.id,
          at: NOW + (400 + index * 75) * minute,
        })),
      );
    },
  );

  it("spreads clustered resets into equal gaps and preserves them over the next cycle", async () => {
    const state = await group(3);
    state.entries.forEach((_, index) =>
      state.setUsage(index, usage(100, 30, NOW + (60 + index * 10) * minute)),
    );
    await state.refreshAt(0);
    expect(state.warmed).toEqual([]);
    state.setUsage(0, state.idle());
    await state.refreshAt(60);
    state.setUsage(1, state.idle());
    state.setUsage(2, state.idle());
    await state.refreshAt(80);
    await state.refreshAt(159);
    expect(state.warmed).toEqual([{ id: state.entries[0]!.id, at: NOW + 60 * minute }]);
    await state.refreshAt(160);
    await state.refreshAt(260);
    state.setUsage(0, state.idle());
    await state.refreshAt(360);
    expect(state.warmed).toEqual(
      [0, 1, 2, 0].map((index, turn) => ({
        id: state.entries[index]!.id,
        at: NOW + (60 + turn * 100) * minute,
      })),
    );
  });

  it("keeps assigned warm-up slots when independent usage polls jitter the reset timestamps", async () => {
    const state = await group(3);
    state.entries.forEach((_, index) =>
      state.setUsage(index, usage(0, 30, NOW + (60 + index * 10) * minute)),
    );
    const readUsage = state.options.readUsage!;
    let jitter = 0;
    state.options.readUsage = async (account) => {
      const result = structuredClone(await readUsage(account));
      if (result.primary?.resetsAt) result.primary.resetsAt += jitter;
      return result;
    };
    await state.refreshAt(0);
    jitter = 319;
    await state.accounts.refresh(state.entries[1]!.id);
    jitter = -339;
    await state.accounts.refresh(state.entries[2]!.id);
    state.setUsage(0, state.idle());
    await state.refreshAt(60);
    expect(state.warmed).toEqual([{ id: state.entries[0]!.id, at: NOW + 60 * minute }]);

    state.setUsage(1, state.idle());
    state.setUsage(2, state.idle());
    jitter = 581;
    await state.refreshAt(80);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(160 + 1 / 60);
    await state.refreshAt(260 + 2 / 60);
    expect(state.warmed.map((warm) => warm.id)).toEqual(state.entries.map((entry) => entry.id));
  });

  it("starts only one of four idle accounts during concurrent refreshes", async () => {
    const state = await group(4);
    state.entries.forEach((_, index) => state.setUsage(index, state.idle()));
    await Promise.all([state.accounts.refresh(), state.accounts.refresh()]);
    expect(state.warmed).toEqual([{ id: state.entries[0]!.id, at: NOW }]);
    await state.refreshAt(74);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(75);
    await state.refreshAt(150);
    await state.refreshAt(225);
    expect(state.warmed).toEqual(
      state.entries.map((entry, index) => ({ id: entry.id, at: NOW + index * 75 * minute })),
    );
  });

  it("excludes exhausted weekly quotas and rejoins them with equal weight after recovery", async () => {
    const state = await group(3);
    state.setUsage(0, state.idle(99));
    state.setUsage(1, state.idle());
    state.setUsage(2, state.idle(100));
    await state.refreshAt(0);
    expect(state.warmed).toEqual([{ id: state.entries[1]!.id, at: NOW }]);
    await state.refreshAt(149);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(150);
    expect(state.warmed[1]).toEqual({ id: state.entries[0]!.id, at: NOW + 150 * minute });
    state.setUsage(2, state.idle(0));
    await state.refreshAt(160);
    await state.refreshAt(249);
    expect(state.warmed).toHaveLength(2);
    await state.refreshAt(250);
    expect(state.warmed.map((warm) => warm.at)).toEqual(
      [0, 150, 250].map((offset) => NOW + offset * minute),
    );
  });

  it("recalculates the spacing after removing an account", async () => {
    const state = await group(3);
    state.entries.forEach((_, index) => state.setUsage(index, state.idle()));
    await state.refreshAt(0);
    await state.accounts.remove(state.entries[2]!.id);
    await state.refreshAt(100);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(150);
    expect(state.warmed[1]).toEqual({ id: state.entries[1]!.id, at: NOW + 150 * minute });
  });

  it("counts busy accounts but warms a free account while another is busy", async () => {
    const state = await group(2);
    let busy = true;
    state.options.canWarm = (id) => id !== state.entries[0]!.id || !busy;
    state.entries.forEach((_, index) => state.setUsage(index, state.idle()));
    await state.refreshAt(0);
    expect(state.warmed).toHaveLength(0);
    await state.refreshAt(150);
    expect(state.warmed).toEqual([{ id: state.entries[1]!.id, at: NOW + 150 * minute }]);
    busy = false;
    await state.refreshAt(160);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(300);
    expect(state.warmed[1]).toEqual({ id: state.entries[0]!.id, at: NOW + 300 * minute });
  });

  it("reconstructs pending slots across restart while the old clustered windows still run", async () => {
    const state = await group(3);
    state.entries.forEach((_, index) =>
      state.setUsage(index, usage(100, 30, NOW + (60 + index * 10) * minute)),
    );
    await state.refreshAt(0);
    state.setUsage(0, state.idle());
    await state.refreshAt(60);
    await state.accounts.close();
    const restarted = new ClaudeAccounts(state.config, state.options);
    cleanup.push(() => restarted.close());
    await restarted.initialize();
    await state.refreshAt(65, restarted);
    state.setUsage(1, state.idle());
    state.setUsage(2, state.idle());
    await state.refreshAt(80, restarted);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(160, restarted);
    expect(state.warmed[1]).toEqual({ id: state.entries[1]!.id, at: NOW + 160 * minute });
  });

  it("reuses a vacated slot without postponing idle accounts when a user starts a window early", async () => {
    const state = await group(3);
    state.entries.forEach((_, index) => state.setUsage(index, state.idle()));
    await state.refreshAt(0);
    state.setUsage(1, usage(10, 30, NOW + 320 * minute));
    await state.refreshAt(20);
    await state.refreshAt(99);
    expect(state.warmed).toHaveLength(1);
    await state.refreshAt(100);
    expect(state.warmed[1]).toEqual({ id: state.entries[2]!.id, at: NOW + 100 * minute });
  });

  it("retains bounded retries when a warm-up fails", async () => {
    const state = await group(1);
    state.setUsage(0, state.idle());
    const spawnProcess = vi.fn(() => {
      const child = new LoginChild();
      queueMicrotask(() => child.close(1));
      return child;
    }) as unknown as typeof spawn;
    state.options.spawnProcess = spawnProcess;
    await state.refreshAt(0);
    await state.refreshAt(14);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    await state.refreshAt(15);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
  });

  it("lets real work select an idle subscription before its warm-up slot", async () => {
    const state = await group(4);
    state.options.canWarm = () => false;
    state.setUsage(0, usage(100, 30, NOW + 60 * minute));
    state.setUsage(1, state.idle(30));
    state.setUsage(2, state.idle(5));
    state.setUsage(3, state.idle(100));
    await state.refreshAt(0);
    const readUsage = vi.fn(state.options.readUsage!);
    state.options.readUsage = readUsage;
    expect(
      (await state.accounts.rotate(state.entries[0]!.id, "haiku", { refresh: false }))?.accountId,
    ).toBe(state.entries[2]!.id);
    expect(readUsage).not.toHaveBeenCalled();
    expect(state.warmed).toEqual([]);
    // A running window with an earlier reset still takes priority over idle subscriptions.
    state.setUsage(1, usage(10, 30, NOW + 20 * minute));
    await state.refreshAt(0);
    expect(state.accounts.status().currentAccountId).toBe(state.entries[1]!.id);
    expect(state.warmed).toEqual([]);
  });

  it("wakes at the exact warm-up deadline between normal usage polls", async () => {
    const state = await group(2);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    state.options.now = Date.now;
    state.options.poll = true;
    state.setUsage(0, usage(100, 30, NOW + 61_000));
    state.setUsage(1, usage(100, 30, NOW + 121_000));
    await state.accounts.refresh();
    state.setUsage(0, state.idle());
    const firstWarm = new Promise<void>((resolve) => state.events.once("warm", resolve));
    await vi.advanceTimersByTimeAsync(61_000);
    await firstWarm;
    await state.accounts.refresh();
    state.setUsage(1, state.idle());
    const secondWarm = new Promise<void>((resolve) => state.events.once("warm", resolve));
    await vi.advanceTimersByTimeAsync(150 * minute);
    await secondWarm;
    expect(state.warmed.map((warm) => warm.at)).toEqual([
      NOW + 61_000,
      NOW + 61_000 + 150 * minute,
    ]);
  });
});

describe("Claude account refresh scheduling", () => {
  function nextUpdate(accounts: ClaudeAccounts, id: string, at: number): Promise<void> {
    return new Promise((resolve) => {
      const changed = (status: ClaudeAccountsStatus) => {
        const state = status.accounts.find((account) => account.id === id)?.rateLimits;
        if (!state?.refreshing && (state?.updatedAt ?? 0) >= at) {
          accounts.off("changed", changed);
          resolve();
        }
      };
      accounts.on("changed", changed);
    });
  }

  it("waits for every shared blocker to reset and checks only the due account", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const firstReset = NOW + 60 * 60_000;
    const secondReset = NOW + 90 * 60_000;
    let firstUsage = {
      ...usage(100, 100, NOW + 30 * 60_000),
      secondary: { ...usage().secondary!, resetsAt: firstReset, usedPercent: 100 },
    };
    const readUsage = vi.fn(async (account: ClaudeLaunchAccount) =>
      account.configDir.endsWith("/native") ? firstUsage : usage(100, 30, secondReset),
    );
    const { accounts, config, add } = await fixture({ poll: true, now: Date.now, readUsage });
    await accounts.setWarmLimits(false);
    const firstId = accounts.status().currentAccountId!;
    const second = await add("waiting@example.com");
    await accounts.refresh();
    readUsage.mockClear();

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(readUsage).not.toHaveBeenCalled();
    firstUsage = {
      ...firstUsage,
      primary: { ...firstUsage.primary!, resetsAt: NOW + 86_400_000 },
      secondary: { ...firstUsage.secondary, resetsAt: NOW + 172_800_000 },
    };
    const firstUpdated = nextUpdate(accounts, firstId, firstReset);
    await vi.advanceTimersByTimeAsync(60_000);
    await firstUpdated;
    expect(readUsage.mock.calls.map(([account]) => account.configDir)).toEqual([config.configDir]);

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(readUsage).toHaveBeenCalledTimes(1);
    const secondUpdated = nextUpdate(accounts, second.id, secondReset);
    await vi.advanceTimersByTimeAsync(60_000);
    await secondUpdated;
    expect(readUsage.mock.calls.map(([account]) => account.configDir)).toEqual([
      config.configDir,
      second.configDir,
    ]);
  });

  it("keeps ordinary polling for usable accounts and backs off when reset data lags", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const resetAt = NOW + 60 * 60_000;
    let currentUsage = usage(100, 30, resetAt);
    const readUsage = vi.fn(async () => currentUsage);
    const { accounts } = await fixture({ poll: true, now: Date.now, readUsage });
    await accounts.setWarmLimits(false);
    await accounts.refresh();
    const id = accounts.status().currentAccountId!;
    readUsage.mockClear();

    const resetUpdated = nextUpdate(accounts, id, resetAt);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await resetUpdated;
    expect(readUsage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(readUsage).toHaveBeenCalledTimes(1);

    currentUsage = usage(10, 30, NOW + 86_400_000);
    const availableUpdated = nextUpdate(accounts, id, resetAt + 5 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await availableUpdated;
    expect(readUsage).toHaveBeenCalledTimes(2);
    const ordinaryUpdated = nextUpdate(accounts, id, resetAt + 10 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await ordinaryUpdated;
    expect(readUsage).toHaveBeenCalledTimes(3);
  });

  it("preserves the reset deadline across restart and allows explicit refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const resetAt = NOW + 60 * 60_000;
    const { accounts, config, limits } = await fixture({ now: Date.now });
    await accounts.setWarmLimits(false);
    limits.set(config.configDir, usage(100, 30, resetAt));
    await accounts.refresh();
    await accounts.close();
    const readUsage = vi.fn(async () => usage(100, 30, resetAt));
    const restarted = new ClaudeAccounts(config, {
      env: {},
      now: Date.now,
      readVersion: async () => "fake",
      readAuth: async () => ({
        loggedIn: true,
        authMethod: "claude.ai",
        email: "test@example.com",
      }),
      readUsage,
    });
    cleanup.push(() => restarted.close());
    await restarted.initialize();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(readUsage).not.toHaveBeenCalled();
    await restarted.refresh();
    expect(readUsage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(readUsage).toHaveBeenCalledTimes(1);
    const updated = nextUpdate(restarted, restarted.status().currentAccountId!, resetAt);
    await vi.advanceTimersByTimeAsync(60_000);
    await updated;
    expect(readUsage).toHaveBeenCalledTimes(2);
  });

  it("uses a bounded retry when the reset time is unknown or a check fails", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const readUsage = vi.fn(async () => ({
      ...usage(),
      primary: { ...usage().primary!, usedPercent: 100, resetsAt: null },
    }));
    const { accounts } = await fixture({ poll: true, now: Date.now, readUsage });
    await accounts.setWarmLimits(false);
    await accounts.refresh();
    const id = accounts.status().currentAccountId!;
    readUsage.mockClear();
    readUsage.mockRejectedValueOnce(new Error("Usage endpoint unavailable"));
    const failed = new Promise<void>((resolve) => {
      const changed = (status: ClaudeAccountsStatus) => {
        if (status.accounts.find((account) => account.id === id)?.rateLimits.refreshError) {
          accounts.off("changed", changed);
          resolve();
        }
      };
      accounts.on("changed", changed);
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await failed;
    expect(readUsage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(readUsage).toHaveBeenCalledTimes(1);
    const retried = nextUpdate(accounts, id, NOW + 10 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await retried;
    expect(readUsage).toHaveBeenCalledTimes(2);
  });
});

describe("Claude quota account selection", () => {
  it("chooses greatest five-hour remainder and excludes exhausted weekly/model quotas", async () => {
    const { accounts, config, limits, add } = await fixture();
    const failed = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(100, 10));
    const weekly = await add("weekly@example.com");
    limits.set(weekly.configDir, usage(1, 100));
    const model = await add("opus@example.com");
    limits.set(model.configDir, {
      ...usage(5, 10),
      modelLimits: { opus: usage(10, 100).secondary },
    });
    const good = await add("ready@example.com");
    limits.set(good.configDir, usage(20, 70));
    expect((await accounts.rotate(failed, "claude-opus-4-6"))?.accountId).toBe(good.id);
    expect(await accounts.confirmQuotaExhausted(model.id, "opus")).toBe(true);
    await accounts.select(failed);
    expect((await accounts.rotate(failed, "default"))?.accountId).toBe(good.id);
    await accounts.select(failed);
    expect((await accounts.rotate(failed, "haiku"))?.accountId).toBe(model.id);
  });
  it("coalesces concurrent failures against the globally selected account", async () => {
    const { accounts, config, limits, add } = await fixture();
    const failed = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(100));
    const good = await add("ready@example.com");
    const results = await Promise.all([accounts.rotate(failed), accounts.rotate(failed)]);
    expect(results.map((result) => result?.accountId)).toEqual([good.id, good.id]);
  });
  it("selects from known limits without refreshing when a recovery is waiting", async () => {
    const { accounts, config, limits, add } = await fixture();
    const failed = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(100));
    const good = await add("ready@example.com");
    await accounts.refresh();
    const refresh = vi.spyOn(accounts, "refresh");
    expect((await accounts.rotate(failed, undefined, { refresh: false }))?.accountId).toBe(good.id);
    expect(refresh).not.toHaveBeenCalled();
  });
  it("does not select an account while its known limits are being refreshed", async () => {
    const readUsage = vi.fn(async () => usage());
    const { accounts } = await fixture({ readUsage });
    await accounts.refresh();
    let release!: (value: NativeClaudeUsage) => void;
    readUsage.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const refreshing = accounts.refresh();
    try {
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(await accounts.rotate(undefined, undefined, { refresh: false })).toBeNull();
      expect(readUsage).toHaveBeenCalledTimes(2);
    } finally {
      release(usage(100));
      await refreshing;
    }
    expect(await accounts.rotate(undefined, undefined, { refresh: false })).toBeNull();
    expect(readUsage).toHaveBeenCalledTimes(2);
  });
  it("does not switch when disabled, exhausted or windows unknown", async () => {
    const { accounts, config, limits } = await fixture();
    const id = accounts.status().currentAccountId!;
    await accounts.setAutoSwitch(false);
    expect(await accounts.rotate(id)).toBeNull();
    await accounts.setAutoSwitch(true);
    limits.set(config.configDir, { primary: null, secondary: null });
    expect(await accounts.rotate(id)).toBeNull();
    limits.set(config.configDir, usage(100, 100));
    expect(await accounts.rotate(id)).toBeNull();
  });
  it("moves to the account whose 5-hour window resets first before anything is exhausted", async () => {
    const { accounts, config, limits, add } = await fixture();
    const later = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(64, 22, NOW + 20_000_000));
    const sooner = await add("sooner@example.com");
    limits.set(sooner.configDir, usage(0, 43, NOW + 5_000_000));
    const changed = vi.fn();
    accounts.on("changed", changed);
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(sooner.id);
    expect(changed).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentAccountId: sooner.id }),
    );
    expect(accounts.status().currentAccountId).not.toBe(later);
    // Once the other window is the one that ends first, the selection follows it back.
    limits.set(sooner.configDir, usage(0, 43, NOW + 30_000_000));
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(later);
  });
  it("keeps the current account when 5-hour windows tie or it already resets first", async () => {
    const { accounts, config, limits, add } = await fixture();
    const current = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(60));
    const other = await add("other@example.com");
    limits.set(other.configDir, usage(5));
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(current);
    limits.set(other.configDir, usage(5, 30, NOW + 20_000_000));
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(current);
  });
  it("never prefers an earlier reset when auto-switch is off", async () => {
    const { accounts, config, limits, add } = await fixture();
    const current = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(60));
    const other = await add("other@example.com");
    limits.set(other.configDir, usage(0, 30, NOW + 5_000_000));
    await accounts.setAutoSwitch(false);
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(current);
  });
  it("does not move to an account that is exhausted or has unknown limits", async () => {
    const { accounts, config, limits, add } = await fixture();
    const current = accounts.status().currentAccountId!;
    limits.set(config.configDir, usage(60));
    const other = await add("other@example.com");
    for (const exhausted of [usage(100, 30, NOW + 5_000_000), usage(0, 100, NOW + 5_000_000)]) {
      limits.set(other.configDir, exhausted);
      await accounts.refresh();
      expect(accounts.status().currentAccountId).toBe(current);
    }
    limits.set(other.configDir, { primary: null, secondary: null });
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(current);
    limits.set(other.configDir, usage(0, 30, NOW + 5_000_000));
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(other.id);
  });
  it("applies the earlier-reset preference as soon as auto-switch is turned on", async () => {
    const { accounts, config, limits, add } = await fixture();
    limits.set(config.configDir, usage(60));
    const other = await add("other@example.com");
    limits.set(other.configDir, usage(0, 30, NOW + 5_000_000));
    await accounts.setAutoSwitch(false);
    await accounts.refresh();
    expect(accounts.status().currentAccountId).not.toBe(other.id);
    expect((await accounts.setAutoSwitch(true)).currentAccountId).toBe(other.id);
  });
  it("ignores a stale in-flight usage result after proxy settings change", async () => {
    let release: ((usage: NativeClaudeUsage) => void) | undefined;
    const { accounts } = await fixture({
      readUsage: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const id = accounts.status().currentAccountId!;
    const refreshing = accounts.refresh(id);
    await vi.waitFor(() => expect(release).toBeDefined());
    await accounts.updateProxy(id, {
      enabled: true,
      protocol: "http",
      value: "proxy.example:8080",
    });
    release!(usage(1));
    await refreshing;
    expect(accounts.status().accounts[0]?.rateLimits.limits).toBeNull();
  });

  it("prioritizes regular accounts over reserve accounts, falls back on exhaustion, and returns automatically on reset", async () => {
    const { accounts, config, limits, add } = await fixture();
    await accounts.setWarmLimits(false);
    const regularId = accounts.status().currentAccountId!;
    const reserve = await add("reserve@example.com");

    // Regular is idle (primary=null => reset=Infinity), reserve is warmed with earlier 5h reset.
    limits.set(config.configDir, { primary: null, secondary: usage(0, 20).secondary });
    limits.set(reserve.configDir, usage(10, 20, NOW + 2 * 60 * 60_000));
    await accounts.setReserve(reserve.id, true);
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(regularId);
    expect(accounts.status().accounts.find((a) => a.id === reserve.id)?.reserve).toBe(true);
    expect(accounts.status().accounts.find((a) => a.id === regularId)?.reserve).toBe(false);

    // Exhaust regular -> rotate falls back to reserve.
    limits.set(config.configDir, usage(100, 20, NOW + 3 * 60 * 60_000));
    expect((await accounts.rotate(regularId))?.accountId).toBe(reserve.id);
    expect(accounts.status().currentAccountId).toBe(reserve.id);

    // Regular resets into idle window -> refresh automatically returns from reserve to regular.
    limits.set(config.configDir, { primary: null, secondary: usage(0, 20).secondary });
    await accounts.refresh();
    expect(accounts.status().currentAccountId).toBe(regularId);
  });

  it("keeps warming reserve accounts without switching away from an idle regular account", async () => {
    const idle = (weeklyUsed: number): NativeClaudeUsage => ({
      primary: null,
      secondary: {
        usedPercent: weeklyUsed,
        windowDurationMins: 10080,
        resetsAt: NOW + 100_000_000,
      },
    });
    const warmedDirs: string[] = [];
    const { accounts, config, limits, add, options } = await fixture();
    const regularId = accounts.status().currentAccountId!;
    const reserve = await add("reserve-warm@example.com");
    options.spawnProcess = vi.fn((_bin, args, opts) => {
      const child = new LoginChild();
      const env = opts.env as NodeJS.ProcessEnv;
      if ((args as string[])[0] === "-p") {
        warmedDirs.push(env.CLAUDE_CONFIG_DIR ?? config.configDir);
        limits.set(env.CLAUDE_CONFIG_DIR ?? config.configDir, usage(1, 5, NOW + 4 * 60 * 60_000));
        queueMicrotask(() => child.close(0));
      }
      return child;
    }) as unknown as typeof spawn;
    // Give reserve higher weekly urgency (more remaining weekly quota) so it warms first.
    limits.set(config.configDir, idle(80));
    limits.set(reserve.configDir, idle(5));
    await accounts.setReserve(reserve.id, true);
    await accounts.refresh();

    expect(warmedDirs).toEqual([reserve.configDir]);
    expect(accounts.status().currentAccountId).toBe(regularId);
  });

  it("handles setReserve switching, autoSwitch=false, persistence, re-login, proxy update, and fallback selection", async () => {
    const { accounts, config, limits, add, children, options, setEmail } = await fixture();
    await accounts.setWarmLimits(false);
    const firstId = accounts.status().currentAccountId!;
    const second = await add("second@example.com");
    limits.set(config.configDir, usage(10, 20, NOW + 4 * 60 * 60_000));
    limits.set(second.configDir, usage(20, 20, NOW + 4 * 60 * 60_000));
    await accounts.refresh();

    await expect(accounts.setReserve("missing", true)).rejects.toMatchObject({ status: 404 });
    await expect(accounts.setReserve(firstId, "yes" as unknown as boolean)).rejects.toMatchObject({
      status: 400,
    });

    // autoSwitch=true: marking current as reserve switches immediately to second.
    expect((await accounts.setReserve(firstId, true)).currentAccountId).toBe(second.id);

    // autoSwitch=false: marking current as reserve does not change selection.
    await accounts.setAutoSwitch(false);
    expect((await accounts.setReserve(second.id, true)).currentAccountId).toBe(second.id);

    // Turning autoSwitch back on and unmarking first returns immediately to first.
    await accounts.setAutoSwitch(true);
    expect((await accounts.setReserve(firstId, false)).currentAccountId).toBe(firstId);

    // Proxy update and re-login preserve reserve=true on second.
    await accounts.updateProxy(second.id, {
      enabled: true,
      protocol: "http",
      value: "proxy.example:8080",
    });
    expect(accounts.status().accounts.find((a) => a.id === second.id)?.reserve).toBe(true);

    setEmail("second@example.com");
    const relogin = await accounts.startLogin({ accountId: second.id });
    children.at(-1)!.child.close(0);
    await vi.waitFor(() => expect(accounts.login(relogin.id).state).toBe("completed"));
    expect(accounts.status().accounts.find((a) => a.id === second.id)?.reserve).toBe(true);

    // Restart from claude-accounts.json preserves reserve and prefers non-reserve when currentAccountId is invalid.
    await accounts.close();
    const registryPath = join(config.stateDir, "claude-accounts.json");
    const saved = JSON.parse(await readFile(registryPath, "utf8"));
    saved.accounts = [saved.accounts[1], saved.accounts[0]];
    saved.currentAccountId = "00000000-0000-4000-8000-000000000000";
    await writeFile(registryPath, JSON.stringify(saved));

    const restarted = new ClaudeAccounts(config, options);
    cleanup.push(() => restarted.close());
    await restarted.initialize();
    expect(restarted.status().currentAccountId).toBe(firstId);
    expect(restarted.status().accounts.find((a) => a.id === second.id)?.reserve).toBe(true);
    expect(restarted.status().accounts.find((a) => a.id === firstId)?.reserve).toBe(false);

    // remove() prefers non-reserve over earlier reserve account.
    setEmail("third@example.com");
    const thirdLogin = await restarted.startLogin({ proxy: direct });
    children.at(-1)!.child.close(0);
    await vi.waitFor(() => expect(restarted.login(thirdLogin.id).state).toBe("completed"));
    const thirdId = restarted.login(thirdLogin.id).accountId!;
    expect((await restarted.remove(firstId)).currentAccountId).toBe(thirdId);
  });
});
