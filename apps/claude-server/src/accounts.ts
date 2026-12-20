import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, lstat, mkdir, rm, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type {
  ClaudeAccount,
  ClaudeAccountsStatus,
  ClaudeLoginStatus,
  ClaudeProxyInput,
  CodexRateLimitsResponse,
  CodexRateLimitsState,
  CodexRateLimitWindow,
  CreateClaudeLoginRequest,
  ParsedClaudeProxy,
} from "@codexnest/protocol";
import type { Config } from "./config.js";
import { ClaudeProcess } from "./claude.js";
import { readJson, writeJsonAtomic } from "./io.js";
import { parseClaudeUsage } from "./rate-limits.js";
import { AppError, assertUuid, record, UUID_PATTERN } from "./types.js";
import {
  createClaudeProxyEnvironment,
  proxyFromInput,
  proxyStatus,
  type ClaudeProxyEnvironment,
} from "./proxy.js";

const POLL_MS = 5 * 60_000;
const FIVE_HOURS_MS = 5 * 60 * 60_000;
/** Native reset timestamps and CLI startup can differ from the target slot by a few seconds. */
const WARM_SLOT_TOLERANCE_MS = 60_000;
/** Spacing between warm-ups of one account, in case the usage endpoint lags behind the new window. */
const WARM_RETRY_MS = 15 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const AUTH_EXPIRED = "Claude authorization expired; sign in again";
const IMPORTED_PROXY_ERROR =
  "The original Claude proxy needs configuration; choose a valid proxy or explicitly select direct connection";
const unknownLimits = (): CodexRateLimitsState => ({
  limits: null,
  updatedAt: null,
  refreshing: false,
  refreshError: false,
});

export type ClaudeLaunchAccount = {
  accountId: string;
  configDir: string;
  proxy?: ParsedClaudeProxy | null;
  /** Original native config uses the home global file without a CLI directory override. */
  defaultConfig?: boolean;
};
export type NativeClaudeAuth = {
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
  subscriptionType?: string;
  plan?: string;
};
export type NativeClaudeUsage = CodexRateLimitsResponse & {
  modelLimits?: Record<string, CodexRateLimitWindow | null>;
};
type SavedAccount = Omit<ClaudeLaunchAccount, "proxy"> & {
  proxy: ParsedClaudeProxy | null;
  /** Explicit per-account choice, including direct; false marks an imported native connection. */
  proxyConfigured?: boolean;
  email: string | null;
  plan: string | null;
  authenticated: boolean;
  rateLimits: CodexRateLimitsState;
  connectionError: string | null;
  reserve?: boolean;
  modelLimits?: Record<string, CodexRateLimitWindow | null>;
  previousConfigDirs?: string[];
};
type Registry = {
  version: 1;
  autoSwitch: boolean;
  /** Missing in older registries; warming stays on unless explicitly disabled. */
  warmLimits?: boolean;
  currentAccountId: string | null;
  accounts: SavedAccount[];
};
type Login = {
  status: ClaudeLoginStatus;
  account: SavedAccount;
  existingId?: string;
  child?: ChildProcessWithoutNullStreams;
  childClosed?: boolean;
  connection?: ClaudeProxyEnvironment;
  timer?: NodeJS.Timeout;
  output: string;
  bytes: number;
  finishing: boolean;
};
export type ClaudeAccountsOptions = {
  spawnProcess?: typeof spawn;
  readAuth?: (account: ClaudeLaunchAccount) => Promise<NativeClaudeAuth>;
  readUsage?: (account: ClaudeLaunchAccount) => Promise<NativeClaudeUsage>;
  readVersion?: () => Promise<string | null>;
  proxyEnvironment?: typeof createClaudeProxyEnvironment;
  now?: () => number;
  poll?: boolean;
  /** Synchronous check of already observed sessions; warming must not probe owners over RPC. */
  canWarm?: (accountId: string) => boolean;
  /** Test override for the native default ~/.claude location. */
  defaultConfigDir?: string;
  /** Native service environment; injectable so tests never inspect real proxy credentials. */
  env?: NodeJS.ProcessEnv;
};

const fiveHourReset = (account: SavedAccount): number =>
  account.rateLimits.limits?.primary?.resetsAt ?? Infinity;
/** Spend the 5-hour window that resets first; unknown resets go last. */
function spendFirst(a: SavedAccount, b: SavedAccount): number {
  const reserveDiff = Number(Boolean(a.reserve)) - Number(Boolean(b.reserve));
  if (reserveDiff !== 0) return reserveDiff;
  const aLimits = a.rateLimits.limits!,
    bLimits = b.rateLimits.limits!;
  return (
    fiveHourReset(a) - fiveHourReset(b) ||
    (aLimits.primary?.usedPercent ?? 0) - (bLimits.primary?.usedPercent ?? 0) ||
    aLimits.secondary!.usedPercent - bLimits.secondary!.usedPercent
  );
}

/** Account metadata is application-owned; actual authentication stays native to Claude Code. */
export class ClaudeAccounts extends EventEmitter {
  private registry: Registry = {
    version: 1,
    autoSwitch: true,
    currentAccountId: null,
    accounts: [],
  };
  private initialized?: Promise<void>;
  private updates: Promise<unknown> = Promise.resolve();
  private rotation: Promise<unknown> = Promise.resolve();
  private refreshes = new Map<string, Promise<void>>();
  private warmAttempts = new Map<string, { at: number; succeeded: boolean }>();
  private warmSchedule = new Map<string, { at: number; resetAt: number | null }>();
  private warming?: Promise<void>;
  private logins = new Map<string, Login>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private cliVersion: string | null = null;
  private readonly registryPath: string;
  private readonly defaultConfigDir: string;
  private readonly ambientEnv: NodeJS.ProcessEnv;
  constructor(
    readonly config: Config,
    private readonly options: ClaudeAccountsOptions = {},
  ) {
    super();
    this.registryPath = join(config.stateDir, "claude-accounts.json");
    this.defaultConfigDir = resolve(options.defaultConfigDir ?? join(homedir(), ".claude"));
    this.ambientEnv = options.env ?? process.env;
  }

  initialize(): Promise<void> {
    this.initialized ??= this.initializeOnce();
    return this.initialized;
  }
  private async initializeOnce(): Promise<void> {
    const saved = await readJson<Registry>(this.registryPath);
    if (saved) {
      if (
        saved.version !== 1 ||
        !Array.isArray(saved.accounts) ||
        typeof saved.autoSwitch !== "boolean"
      )
        throw new Error("Claude account registry is invalid");
      for (const account of saved.accounts) {
        assertUuid(account.accountId, "accountId");
        const directory = resolve(account.configDir);
        const managed =
          dirname(directory) === resolve(this.config.stateDir, "claude-accounts") &&
          UUID_PATTERN.test(basename(directory));
        if (
          !isAbsolute(account.configDir) ||
          (directory !== resolve(this.config.configDir) && !managed)
        )
          throw new Error("Claude account config directory is invalid");
        account.rateLimits = { ...(account.rateLimits ?? unknownLimits()), refreshing: false };
        if (account.proxyConfigured === undefined)
          account.proxyConfigured =
            directory !== resolve(this.config.configDir) || account.proxy !== null;
      }
      this.registry = saved;
    } else {
      const account = this.blankAccount(resolve(this.config.configDir));
      account.proxyConfigured = false;
      if (
        resolve(this.config.configDir) === this.defaultConfigDir &&
        this.ambientEnv.CLAUDE_CONFIG_DIR === undefined
      )
        account.defaultConfig = true;
      this.registry.accounts.push(account);
      this.registry.currentAccountId = account.accountId;
      await this.save();
    }
    for (const account of this.registry.accounts) this.importNativeConnection(account);
    const sharedSkills = join(this.config.configDir, "skills");
    if (
      await access(sharedSkills).then(
        () => true,
        () => false,
      )
    ) {
      for (const account of this.registry.accounts) {
        if (resolve(account.configDir) === resolve(this.config.configDir)) continue;
        const accountSkills = join(account.configDir, "skills");
        const exists = await lstat(accountSkills).then(
          () => true,
          () => false,
        );
        if (!exists) await symlink(sharedSkills, accountSkills).catch(() => undefined);
      }
    }
    await Promise.all([
      this.readVersion()
        .then((version) => {
          this.cliVersion = version;
        })
        .catch(() => undefined),
      ...this.registry.accounts.map((account) => this.checkAuth(account).catch(() => undefined)),
    ]);
    if (
      this.registry.currentAccountId === null ||
      !this.registry.accounts.some(
        (account) => account.accountId === this.registry.currentAccountId,
      )
    ) {
      this.registry.currentAccountId =
        this.registry.accounts.find((account) => account.authenticated && !account.reserve)
          ?.accountId ??
        this.registry.accounts.find((account) => account.authenticated)?.accountId ??
        null;
    }
    await this.save();
    if (this.options.poll !== false && !this.closed) {
      void this.pollAccounts().catch(() => undefined);
    }
  }

  status(): ClaudeAccountsStatus {
    return {
      cliVersion: this.cliVersion,
      autoSwitch: this.registry.autoSwitch,
      warmLimits: this.registry.warmLimits !== false,
      currentAccountId: this.registry.currentAccountId,
      accounts: this.registry.accounts.map((account): ClaudeAccount => ({
        id: account.accountId,
        email: account.email,
        plan: account.plan,
        authenticated: account.authenticated,
        proxy: proxyStatus(account.proxy),
        rateLimits: structuredClone(account.rateLimits),
        connectionError: account.connectionError,
        reserve: Boolean(account.reserve),
      })),
    };
  }
  accountIdForConfigDir(configDir: string): string | undefined {
    return this.registry.accounts.find((account) =>
      [account.configDir, ...(account.previousConfigDirs ?? [])].some(
        (directory) => resolve(directory) === resolve(configDir),
      ),
    )?.accountId;
  }
  private emitChanged(): void {
    if (!this.closed) {
      this.emit("changed", this.status());
      this.schedulePoll();
    }
  }
  private now(): number {
    return (this.options.now ?? Date.now)();
  }
  /** Reconsider an overdue warm-up as soon as an owner releases its account. */
  accountActivityChanged(): void {
    this.schedulePoll();
  }
  private planWarmups(): void {
    const now = this.now();
    const accounts = this.registry.accounts.filter((account) => {
      const weekly = account.rateLimits.limits?.secondary;
      return (
        account.authenticated &&
        !account.connectionError &&
        !account.rateLimits.refreshError &&
        weekly &&
        Number.isFinite(weekly.usedPercent) &&
        weekly.usedPercent >= 0 &&
        weekly.usedPercent < 100
      );
    });
    if (!accounts.length) {
      this.warmSchedule.clear();
      return;
    }
    const previous = this.warmSchedule;
    const changedMembers =
      accounts.length !== previous.size ||
      accounts.some((account) => !previous.has(account.accountId));
    const spacing = FIVE_HOURS_MS / accounts.length;
    const tolerance = Math.min(WARM_SLOT_TOLERANCE_MS, spacing / 4);
    const readyAt = (account: SavedAccount) => {
      const resetAt = fiveHourReset(account);
      const attempt = this.warmAttempts.get(account.accountId);
      // Reserve a successful window even while the usage endpoint still reports it as idle.
      return Math.max(
        Number.isFinite(resetAt) ? resetAt : -Infinity,
        attempt?.succeeded ? attempt.at + FIVE_HOURS_MS : -Infinity,
      );
    };
    let at = Math.min(
      ...accounts.map((account) => previous.get(account.accountId)?.at ?? Infinity),
    );
    if (changedMembers) {
      // Native windows also recover the most recent start after a server restart.
      const lastStart = Math.max(
        ...Array.from(this.warmAttempts.values(), (attempt) => attempt.at),
        ...accounts
          .map(readyAt)
          .map((resetAt) => resetAt - FIVE_HOURS_MS)
          .filter((start) => start <= now),
      );
      at = Math.max(now, Math.min(...accounts.map(readyAt)), lastStart + spacing);
    }
    // Only a started window consumes a slot. Reads, expiry and early user requests must not
    // repeatedly postpone the next waiting account. Late starts still leave a full gap.
    for (const account of accounts) {
      const slot = previous.get(account.accountId);
      const resetAt = readyAt(account);
      if (
        slot &&
        slot.at <= now &&
        resetAt > now &&
        (slot.resetAt == null || Math.abs(resetAt - slot.resetAt) > tolerance)
      )
        at = Math.max(at, Math.min(now, Math.max(slot.at, resetAt - FIVE_HOURS_MS)) + spacing);
    }
    const urgency = (account: SavedAccount) => {
      const weekly = account.rateLimits.limits!.secondary!;
      // An unknown weekly deadline gets a full week; a stale deadline cannot divide by zero.
      const remainingTime = Number.isFinite(weekly.resetsAt)
        ? Math.max(60_000, weekly.resetsAt! - now)
        : 7 * 24 * 60 * 60_000;
      return (100 - weekly.usedPercent) / remainingTime;
    };
    const remaining = accounts.sort((a, b) => urgency(b) - urgency(a));
    const schedule = new Map<string, { at: number; resetAt: number | null }>();
    while (remaining.length) {
      let index = remaining.findIndex((account) => readyAt(account) <= at + tolerance);
      if (index === -1) {
        const firstReady = Math.min(...remaining.map(readyAt));
        at += Math.ceil((firstReady - tolerance - at) / spacing) * spacing;
        index = remaining.findIndex((account) => readyAt(account) <= at + tolerance);
      }
      const account = remaining.splice(index, 1)[0]!;
      const resetAt = Number.isFinite(readyAt(account)) ? readyAt(account) : null;
      const observed = previous.get(account.accountId)?.resetAt;
      schedule.set(account.accountId, {
        at: Math.max(at, resetAt ?? -Infinity),
        // Keep the original observation so sub-second endpoint jitter cannot accumulate.
        resetAt:
          resetAt != null && observed != null && Math.abs(resetAt - observed) <= tolerance
            ? observed
            : resetAt,
      });
      at += spacing;
    }
    this.warmSchedule = schedule;
  }
  /** Shared quotas block every model; both exhausted windows must reset before reuse. */
  private quotaResetAt(account: SavedAccount): number | undefined {
    const resets = [account.rateLimits.limits?.primary, account.rateLimits.limits?.secondary]
      .filter(
        (window) =>
          window &&
          Number.isFinite(window.usedPercent) &&
          window.usedPercent >= 100 &&
          typeof window.resetsAt === "number" &&
          Number.isFinite(window.resetsAt),
      )
      .map((window) => window!.resetsAt!);
    return resets.length ? Math.max(...resets) : undefined;
  }
  private schedulePoll(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.options.poll === false || this.closed) return;
    this.planWarmups();
    const now = this.now();
    const scheduled = this.registry.accounts
      .filter((account) => !account.rateLimits.refreshing)
      .map((account) => {
        const resetAt = this.quotaResetAt(account);
        const checkedAt = account.rateLimits.updatedAt ?? now;
        let at =
          resetAt !== undefined && resetAt > now
            ? resetAt
            : account.rateLimits.refreshError
              ? now + POLL_MS
              : resetAt !== undefined && resetAt > checkedAt
                ? resetAt
                : checkedAt + POLL_MS;
        const slot = this.warmSchedule.get(account.accountId);
        if (
          !this.warming &&
          this.registry.warmLimits !== false &&
          slot &&
          this.options.canWarm?.(account.accountId) !== false
        ) {
          const retryAt =
            (this.warmAttempts.get(account.accountId)?.at ?? -Infinity) + WARM_RETRY_MS;
          at = Math.min(at, Math.max(slot.at, retryAt, now));
        }
        return { id: account.accountId, at };
      });
    if (!scheduled.length) return;
    const at = Math.min(...scheduled.map((account) => account.at));
    const due = scheduled.filter((account) => account.at <= at).map((account) => account.id);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.now() < at) this.schedulePoll();
        else void this.pollAccounts(due).catch(() => undefined);
      },
      Math.max(0, Math.min(at - now, 2_147_000_000)),
    );
    this.timer.unref();
  }
  private async pollAccounts(accountIds?: string[]): Promise<void> {
    await this.initialize();
    if (this.closed) return;
    const now = this.now();
    const accounts = this.registry.accounts.filter(
      (account) =>
        (!accountIds || accountIds.includes(account.accountId)) &&
        !account.rateLimits.refreshing &&
        (this.quotaResetAt(account) ?? 0) <= now,
    );
    try {
      await Promise.all(accounts.map((account) => this.refreshAccount(account)));
      await this.warmAccounts(accounts);
      await this.preferEarlierReset();
    } finally {
      this.schedulePoll();
    }
  }
  private async save(): Promise<void> {
    await writeJsonAtomic(this.registryPath, this.registry);
  }
  private edit<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.updates.catch(() => undefined).then(operation);
    this.updates = next;
    return next;
  }
  private account(id: string): SavedAccount {
    const found = this.registry.accounts.find((item) => item.accountId === id);
    if (!found) throw new AppError("not_found", "Claude account not found", 404);
    return found;
  }
  private launch(account: SavedAccount): ClaudeLaunchAccount {
    if (this.importConnectionBlocked(account))
      throw new AppError("unavailable", account.connectionError!, 503);
    const legacy =
      resolve(account.configDir) === resolve(this.config.configDir) &&
      !account.authenticated &&
      account.proxyConfigured !== true;
    return structuredClone({
      accountId: account.accountId,
      configDir: account.configDir,
      proxy: legacy ? undefined : account.proxy,
      ...(account.defaultConfig ? { defaultConfig: true } : {}),
    });
  }
  private blankAccount(configDir: string, proxy: ParsedClaudeProxy | null = null): SavedAccount {
    return {
      accountId: randomUUID(),
      configDir,
      proxy,
      proxyConfigured: true,
      email: null,
      plan: null,
      authenticated: false,
      rateLimits: unknownLimits(),
      connectionError: null,
    };
  }
  private importConnectionBlocked(account: SavedAccount): boolean {
    return (
      account.proxyConfigured === false &&
      account.proxy === null &&
      account.connectionError === IMPORTED_PROXY_ERROR
    );
  }
  private importNativeConnection(account: SavedAccount): void {
    if (
      resolve(account.configDir) !== resolve(this.config.configDir) ||
      account.proxyConfigured !== false ||
      account.proxy !== null
    )
      return;
    const value = [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "all_proxy",
    ]
      .map((key) => this.ambientEnv[key])
      .find((entry) => entry?.trim());
    if (!value) return;
    try {
      account.proxy = proxyFromInput({ enabled: true, protocol: "http", value });
      account.connectionError = null;
      account.rateLimits = unknownLimits();
    } catch {
      // Do not silently replace an unrecognized native proxy with direct traffic.
      account.connectionError = IMPORTED_PROXY_ERROR;
      account.rateLimits = { ...unknownLimits(), refreshError: true };
    }
  }

  async refresh(accountId?: string): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    if (this.closed) throw new AppError("unavailable", "Claude account service is closing", 503);
    const accounts = accountId ? [this.account(accountId)] : [...this.registry.accounts];
    await Promise.all(accounts.map((account) => this.refreshAccount(account)));
    await this.warmAccounts(accounts);
    await this.preferEarlierReset();
    return this.status();
  }
  private refreshAccount(account: SavedAccount): Promise<void> {
    const pending = this.refreshes.get(account.accountId);
    if (pending) return pending;
    if (this.warming && account.rateLimits.refreshing) return this.warming;
    // Native auth status can still report loggedIn for a token the API already rejected.
    // Only a verified login replaces these credentials and clears this persisted error.
    if (account.connectionError === AUTH_EXPIRED) return Promise.resolve();
    if (this.importConnectionBlocked(account)) {
      account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
      this.emitChanged();
      return Promise.resolve();
    }
    account.rateLimits = { ...account.rateLimits, refreshing: true, refreshError: false };
    this.emitChanged();
    const launched = this.launch(account);
    const fingerprint = JSON.stringify([account.configDir, account.proxy]);
    const unchanged = () =>
      this.registry.accounts.includes(account) &&
      account.connectionError !== AUTH_EXPIRED &&
      JSON.stringify([account.configDir, account.proxy]) === fingerprint;
    const request = (async () => {
      try {
        const auth = await this.readAuth(launched);
        if (!unchanged()) return;
        this.applyAuth(account, auth);
        if (!account.authenticated) {
          account.rateLimits = unknownLimits();
          return;
        }
        const usage = await this.readUsage(launched);
        if (!unchanged()) return;
        this.applyUsage(account, usage);
      } catch {
        if (!unchanged()) return;
        account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
        account.connectionError = "Could not refresh this account's connection or limits";
      } finally {
        await this.edit(async () => {
          await this.save();
          this.emitChanged();
        });
      }
    })().finally(() => {
      this.refreshes.delete(account.accountId);
    });
    this.refreshes.set(account.accountId, request);
    return request;
  }
  private applyUsage(account: SavedAccount, usage: NativeClaudeUsage): void {
    const { modelLimits, ...limits } = usage;
    const previousModels = Object.fromEntries(
      Object.entries(account.modelLimits ?? {}).filter(
        ([, window]) =>
          window && typeof window.resetsAt === "number" && window.resetsAt > this.now(),
      ),
    );
    account.modelLimits = { ...previousModels, ...modelLimits };
    account.rateLimits = { limits, updatedAt: this.now(), refreshing: false, refreshError: false };
    account.connectionError = null;
  }
  /** Plan only after the batch of usage reads, so parallel refreshes cannot warm every idle account. */
  private async warmAccounts(refreshed: SavedAccount[]): Promise<void> {
    if (this.warming) {
      await this.warming;
      return;
    }
    const operation = (async () => {
      this.planWarmups();
      const ordered = [...refreshed].sort(
        (a, b) =>
          (this.warmSchedule.get(a.accountId)?.at ?? Infinity) -
          (this.warmSchedule.get(b.accountId)?.at ?? Infinity),
      );
      for (const account of ordered) {
        const slot = this.warmSchedule.get(account.accountId);
        if (this.closed || this.registry.warmLimits === false) return;
        if (
          !slot ||
          slot.at > this.now() ||
          account.rateLimits.refreshing ||
          account.rateLimits.refreshError ||
          this.options.canWarm?.(account.accountId) === false ||
          this.now() - (this.warmAttempts.get(account.accountId)?.at ?? -Infinity) < WARM_RETRY_MS
        )
          continue;
        const usage = account.rateLimits.limits;
        if (!usage) continue;
        const launched = this.launch(account);
        const fingerprint = JSON.stringify([account.configDir, account.proxy]);
        account.rateLimits.refreshing = true;
        this.emitChanged();
        try {
          if (await this.warm(account, launched, usage)) {
            const warmed = await this.readUsage(launched).catch(() => undefined);
            if (
              warmed &&
              this.registry.accounts.includes(account) &&
              account.authenticated &&
              account.connectionError !== AUTH_EXPIRED &&
              fingerprint === JSON.stringify([account.configDir, account.proxy])
            ) {
              this.applyUsage(account, warmed);
              this.planWarmups();
            }
          }
        } finally {
          account.rateLimits.refreshing = false;
          await this.edit(async () => {
            await this.save();
            this.emitChanged();
          });
        }
      }
    })();
    this.warming = operation;
    try {
      await operation;
    } finally {
      if (this.warming === operation) {
        this.warming = undefined;
        this.schedulePoll();
      }
    }
  }
  async confirmQuotaExhausted(id: string, model?: string): Promise<boolean> {
    await this.initialize();
    if (!this.registry.accounts.some((account) => account.accountId === id)) return false;
    try {
      await this.refresh(id);
    } catch (error) {
      if (error instanceof AppError && error.code === "not_found") return false;
      throw error;
    }
    const account = this.registry.accounts.find((account) => account.accountId === id);
    if (!account) return false;
    const state = account.rateLimits;
    return (
      !state.refreshError &&
      [state.limits?.primary, state.limits?.secondary, ...this.modelWindows(account, model)].some(
        (window) =>
          window &&
          Number.isFinite(window.usedPercent) &&
          window.usedPercent >= 100 &&
          typeof window.resetsAt === "number" &&
          Number.isFinite(window.resetsAt) &&
          window.resetsAt > this.now(),
      )
    );
  }
  async invalidateAuth(id: string, configDir?: string): Promise<void> {
    await this.initialize();
    await this.edit(async () => {
      const account = this.registry.accounts.find((item) => item.accountId === id);
      // A late result from the old owner must not invalidate newly signed-in credentials.
      if (!account || (configDir && account.configDir !== configDir)) return;
      if (account.connectionError === AUTH_EXPIRED) return;
      account.authenticated = false;
      account.connectionError = AUTH_EXPIRED;
      account.rateLimits = unknownLimits();
      account.modelLimits = undefined;
      if (this.registry.autoSwitch && this.registry.currentAccountId === id) {
        const next = this.registry.accounts
          .filter((item) => this.eligible(item))
          .sort(spendFirst)[0];
        if (next) this.registry.currentAccountId = next.accountId;
      }
      await this.save();
      this.emitChanged();
    });
  }
  async setAutoSwitch(enabled: boolean): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    if (typeof enabled !== "boolean")
      throw new AppError("invalid_request", "autoSwitch must be a boolean");
    await this.edit(async () => {
      this.registry.autoSwitch = enabled;
      await this.save();
      this.emitChanged();
    });
    if (enabled) await this.preferEarlierReset();
    return this.status();
  }
  async setWarmLimits(enabled: boolean): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    if (typeof enabled !== "boolean")
      throw new AppError("invalid_request", "warmLimits must be a boolean");
    return this.edit(async () => {
      this.registry.warmLimits = enabled;
      await this.save();
      this.emitChanged();
      return this.status();
    });
  }
  async setReserve(id: string, reserve: boolean): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    if (typeof reserve !== "boolean")
      throw new AppError("invalid_request", "reserve must be a boolean");
    await this.edit(async () => {
      const account = this.account(id);
      account.reserve = reserve;
      await this.save();
      this.emitChanged();
    });
    if (this.registry.autoSwitch) await this.preferEarlierReset();
    return this.status();
  }
  async select(id: string): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    return this.edit(async () => {
      const account = this.account(id);
      if (!account.authenticated)
        throw new AppError("conflict", "Sign in to this Claude account first", 409);
      this.registry.currentAccountId = id;
      await this.save();
      this.emitChanged();
      return this.status();
    });
  }
  async remove(id: string): Promise<ClaudeAccountsStatus> {
    await this.initialize();
    const cancelled: Login[] = [];
    const status = await this.edit(async () => {
      const account = this.account(id);
      for (const login of this.logins.values()) {
        if (
          login.existingId !== id ||
          ["completed", "failed", "cancelled"].includes(login.status.state)
        )
          continue;
        login.status.state = "cancelled";
        login.status.url = null;
        login.finishing = true;
        cancelled.push(login);
      }
      this.registry.accounts = this.registry.accounts.filter((item) => item !== account);
      if (this.registry.currentAccountId === id)
        this.registry.currentAccountId =
          this.registry.accounts.find((item) => item.authenticated && !item.reserve)?.accountId ??
          this.registry.accounts.find((item) => item.authenticated)?.accountId ??
          null;
      // Removing an entry never logs out or deletes the user's original ~/.claude.
      await this.save();
      this.emitChanged();
      return this.status();
    });
    // Cleanup stays outside the registry edit lock, which verification also uses.
    await Promise.all(cancelled.map((login) => this.cleanupLogin(login, true)));
    return status;
  }
  async updateProxy(id: string, input: ClaudeProxyInput): Promise<ClaudeAccountsStatus> {
    const proxy = proxyFromInput(input);
    await this.initialize();
    return this.edit(async () => {
      const account = this.account(id);
      account.proxy = proxy;
      account.proxyConfigured = true;
      if (account.connectionError !== AUTH_EXPIRED) account.connectionError = null;
      account.rateLimits = unknownLimits();
      account.modelLimits = undefined;
      await this.save();
      this.emitChanged();
      return this.status();
    });
  }
  async launchAccount(accountId?: string): Promise<ClaudeLaunchAccount> {
    await this.initialize();
    const targetId = accountId ?? this.registry.currentAccountId;
    const selected = targetId && this.registry.accounts.find((item) => item.accountId === targetId);
    if (selected) {
      if (selected.connectionError === AUTH_EXPIRED || (accountId && !selected.authenticated))
        throw new AppError(
          "unavailable",
          "Sign in to an available Claude account in settings",
          503,
        );
      return this.launch(selected);
    }
    throw new AppError("unavailable", "Add and select a Claude account first", 503);
  }
  async rotate(
    failedAccountId?: string,
    model?: string,
    options: { refresh?: boolean } = {},
  ): Promise<ClaudeLaunchAccount | null> {
    await this.initialize();
    const operation = this.rotation
      .catch(() => undefined)
      .then(async () => {
        if (!this.registry.autoSwitch || this.closed) return null;
        // Waiting sessions share account updates instead of triggering another refresh cycle.
        if (options.refresh !== false) await this.refresh();
        if (!this.registry.autoSwitch || this.closed) return null;
        const eligible = this.registry.accounts.filter((account) => this.eligible(account, model));
        const current = eligible.find(
          (account) => account.accountId === this.registry.currentAccountId,
        );
        const candidates = eligible
          .filter((account) => account.accountId !== failedAccountId)
          .sort(spendFirst);
        if (
          failedAccountId &&
          this.registry.currentAccountId !== failedAccountId &&
          current &&
          (!current.reserve || Boolean(candidates[0]?.reserve))
        )
          return this.launch(current);
        const next = candidates[0];
        if (!next) return null;
        await this.edit(async () => {
          this.registry.currentAccountId = next.accountId;
          await this.save();
          this.emitChanged();
        });
        return this.launch(next);
      });
    this.rotation = operation;
    return operation;
  }
  /**
   * Quota failures only rotate after a limit is hit, so also hand the selection to a usable
   * account whose 5-hour window ends sooner instead of burning the later one first.
   */
  private async preferEarlierReset(): Promise<void> {
    if (!this.registry.autoSwitch || this.closed) return;
    const usable = this.registry.accounts
      .filter((account) => this.eligible(account))
      .sort(spendFirst);
    const expectedCurrentId = this.registry.currentAccountId;
    const current = usable.find((account) => account.accountId === expectedCurrentId);
    const next = usable[0];
    if (!next || next.accountId === expectedCurrentId) return;
    if (current) {
      const leavingReserve = Boolean(current.reserve) && !next.reserve;
      // Only a strictly earlier reset switches within the same tier, so equal windows never flap.
      if (!leavingReserve && fiveHourReset(next) >= fiveHourReset(current)) return;
    } else {
      const selected = this.registry.accounts.find(
        (account) => account.accountId === expectedCurrentId,
      );
      if (!selected?.reserve || next.reserve) return;
    }
    await this.edit(async () => {
      if (
        !this.registry.autoSwitch ||
        this.registry.currentAccountId !== expectedCurrentId ||
        !this.registry.accounts.includes(next)
      )
        return;
      this.registry.currentAccountId = next.accountId;
      await this.save();
      this.emitChanged();
    });
  }
  private modelWindows(
    account: SavedAccount,
    model?: string,
  ): Array<CodexRateLimitWindow | null | undefined> {
    const family =
      model && /opus/i.test(model) ? "opus" : model && /sonnet/i.test(model) ? "sonnet" : undefined;
    if (family) return [account.modelLimits?.[family]];
    if (!model || /^(?:default|auto)$/i.test(model))
      return Object.values(account.modelLimits ?? {});
    return [];
  }
  private eligible(account: SavedAccount, model?: string): boolean {
    const state = account.rateLimits;
    return (
      account.authenticated &&
      !account.connectionError &&
      !state.refreshError &&
      !state.refreshing &&
      this.modelWindows(account, model).every(
        (window) =>
          !window ||
          (Number.isFinite(window.usedPercent) &&
            window.usedPercent >= 0 &&
            window.usedPercent < 100),
      ) &&
      [state.limits?.primary, state.limits?.secondary].every(
        (window, index) =>
          // An idle subscription can serve a real request before its scheduled warm-up.
          (index === 0 && window === null) ||
          (window &&
            Number.isFinite(window.usedPercent) &&
            window.usedPercent >= 0 &&
            window.usedPercent < 100 &&
            (window.resetsAt === null ||
              (Number.isFinite(window.resetsAt) && window.resetsAt > this.now()))),
      )
    );
  }

  async startLogin(input: CreateClaudeLoginRequest): Promise<ClaudeLoginStatus> {
    await this.initialize();
    if (this.closed) throw new AppError("unavailable", "Claude account service is closing", 503);
    const existing = input.accountId ? this.account(input.accountId) : undefined;
    if (!input.proxy && !existing)
      throw new AppError("invalid_request", "Choose the account connection first");
    if (
      [...this.logins.values()].some(
        (login) => !["completed", "failed", "cancelled"].includes(login.status.state),
      )
    )
      throw new AppError("conflict", "Finish or cancel the current Claude sign-in first", 409);
    const account = this.blankAccount(
      "",
      input.proxy ? proxyFromInput(input.proxy) : existing!.proxy,
    );
    account.configDir = join(this.config.stateDir, "claude-accounts", account.accountId);
    const id = randomUUID();
    const login: Login = {
      status: { id, state: "starting", url: null, accountId: null, error: null },
      account,
      existingId: existing?.accountId,
      output: "",
      bytes: 0,
      finishing: false,
    };
    this.logins.set(id, login);
    const stopped = () => this.closed || login.status.state === "cancelled";
    try {
      await this.prepareDirectory(account.configDir);
      if (stopped()) {
        await this.cleanupLogin(login, true);
        return { ...login.status };
      }
      login.connection = await this.environment(account.proxy, account.configDir);
      if (stopped()) {
        await this.cleanupLogin(login, true);
        return { ...login.status };
      }
      login.child = (this.options.spawnProcess ?? spawn)(
        this.config.claudeBin,
        ["auth", "login", "--claudeai"],
        {
          cwd: this.config.stateDir,
          env: login.connection.env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        },
      ) as ChildProcessWithoutNullStreams;
      login.child.stdout.setEncoding("utf8");
      login.child.stdout.on("data", (chunk: string) => this.loginOutput(login, chunk));
      login.child.stderr.resume();
      login.child.stderr.on("error", () => void this.failLogin(login));
      login.child.stdout.on("error", () => void this.failLogin(login));
      login.child.stdin.on("error", () => void this.failLogin(login));
      login.child.once("error", () => void this.failLogin(login));
      login.child.once("close", (code) => {
        login.childClosed = true;
        void this.finishLogin(login, code);
      });
      login.timer = setTimeout(
        () => void this.failLogin(login, "Claude sign-in expired; start again"),
        LOGIN_TIMEOUT_MS,
      );
      login.timer.unref();
    } catch {
      await this.failLogin(login);
    }
    return { ...login.status };
  }
  login(id: string): ClaudeLoginStatus {
    const login = this.logins.get(id);
    if (!login) throw new AppError("not_found", "Claude sign-in not found", 404);
    return { ...login.status };
  }
  async submitCode(id: string, input: string): Promise<ClaudeLoginStatus> {
    const login = this.logins.get(id);
    if (!login) throw new AppError("not_found", "Claude sign-in not found", 404);
    if (login.status.state !== "waitingCode" || !login.child || login.finishing)
      throw new AppError("conflict", "This Claude sign-in is not waiting for a code", 409);
    const code = authorizationCode(input);
    login.status.state = "checking";
    login.child.stdin.write(`${code}\n`);
    return { ...login.status };
  }
  async cancelLogin(id: string): Promise<ClaudeLoginStatus> {
    const login = this.logins.get(id);
    if (!login) throw new AppError("not_found", "Claude sign-in not found", 404);
    await this.edit(async () => {
      if (["completed", "failed", "cancelled"].includes(login.status.state)) return;
      login.status.state = "cancelled";
      login.status.url = null;
      login.finishing = true;
    });
    if (login.status.state !== "cancelled") return { ...login.status };
    await this.cleanupLogin(login, true);
    return { ...login.status };
  }
  private loginOutput(login: Login, chunk: string): void {
    if (login.finishing || ["completed", "failed", "cancelled"].includes(login.status.state))
      return;
    login.bytes += Buffer.byteLength(chunk);
    if (login.bytes > MAX_OUTPUT_BYTES) {
      void this.failLogin(login);
      return;
    }
    // Native login uses ANSI terminal sequences even when stdout is piped.
    // eslint-disable-next-line no-control-regex
    login.output += chunk.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
    const matches = login.output.match(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g) ?? [];
    for (const candidate of matches) {
      try {
        const url = new URL(candidate);
        if (
          ["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"].includes(
            url.hostname,
          ) &&
          !url.username &&
          !url.password &&
          url.pathname.includes("oauth")
        ) {
          login.status.url = url.toString();
          login.status.state = "waitingCode";
          login.output = "";
          break;
        }
      } catch {
        /* Wait for the next output fragment. */
      }
    }
  }
  private async finishLogin(login: Login, code: number | null): Promise<void> {
    if (login.finishing) return;
    login.finishing = true;
    if (code !== 0) return this.failLogin(login);
    login.status.state = "checking";
    try {
      const auth = await this.readAuth(this.launch(login.account));
      if (!auth.loggedIn || auth.authMethod !== "claude.ai" || !auth.email?.trim())
        throw new Error("Native sign-in is not verified");
      let committed = false;
      await this.edit(async () => {
        if (login.status.state === "cancelled" || this.closed) return;
        const duplicate = this.registry.accounts.find(
          (account) => account.email?.toLowerCase() === auth.email!.trim().toLowerCase(),
        );
        const existing = login.existingId
          ? this.registry.accounts.find((account) => account.accountId === login.existingId)
          : duplicate;
        if (login.existingId && !existing)
          throw new AppError("not_found", "The Claude account was removed during sign-in", 404);
        if (duplicate && existing && duplicate !== existing)
          throw new AppError(
            "conflict",
            "This email is already added; sign in to its account entry",
            409,
          );
        const account = login.account;
        account.email = auth.email!.trim();
        account.plan = auth.subscriptionType ?? auth.plan ?? null;
        account.authenticated = true;
        if (existing) {
          account.accountId = existing.accountId;
          if (existing.reserve) account.reserve = true;
          account.previousConfigDirs = [
            ...new Set([existing.configDir, ...(existing.previousConfigDirs ?? [])]),
          ];
          // Keep the logical identity stable; the newly verified native directory is adopted below.
          const index = this.registry.accounts.indexOf(existing);
          this.registry.accounts[index] = account;
        } else this.registry.accounts.push(account);
        if (
          !this.registry.currentAccountId ||
          !this.registry.accounts.find((item) => item.accountId === this.registry.currentAccountId)
            ?.authenticated
        )
          this.registry.currentAccountId = account.accountId;
        await this.save();
        this.emitChanged();
        login.status.accountId = account.accountId;
        login.status.state = "completed";
        login.status.url = null;
        committed = true;
      });
      if (!committed) return;
      await this.cleanupLogin(login, false);
      void this.refresh(login.account.accountId).catch(() => undefined);
    } catch (error) {
      await this.failLogin(login, error instanceof AppError ? error.message : undefined);
    }
  }
  private async failLogin(
    login: Login,
    message = "Claude sign-in failed; check the connection and start again",
  ): Promise<void> {
    if (["completed", "cancelled", "failed"].includes(login.status.state)) return;
    login.finishing = true;
    login.status.state = "failed";
    login.status.error = message;
    login.status.url = null;
    await this.cleanupLogin(login, true);
  }
  private async cleanupLogin(login: Login, removeDirectory: boolean): Promise<void> {
    if (login.timer) clearTimeout(login.timer);
    login.output = "";
    if (login.child && login.child.exitCode === null && login.child.signalCode === null) {
      const child = login.child;
      await new Promise<void>((done) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(escalation);
          clearTimeout(deadline);
          child.off("close", finish);
          done();
        };
        const escalation = setTimeout(() => child.kill("SIGKILL"), 5_000);
        const deadline = setTimeout(finish, 10_000);
        child.once("close", finish);
        child.stdin.end();
        child.kill("SIGTERM");
      });
    }
    await login.connection?.close().catch(() => undefined);
    login.connection = undefined;
    const terminated =
      !login.child ||
      login.childClosed ||
      login.child.exitCode !== null ||
      login.child.signalCode !== null;
    if (removeDirectory && terminated)
      await rm(login.account.configDir, { recursive: true, force: true }).catch(() => undefined);
  }
  private async prepareDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(this.config.configDir, { recursive: true, mode: 0o700 });
    for (const name of [
      "projects",
      "tasks",
      "file-history",
      "settings.json",
      "CLAUDE.md",
      "agents",
      "skills",
      "plugins",
      "output-styles",
    ]) {
      const target = join(this.config.configDir, name);
      if (["projects", "tasks", "file-history"].includes(name))
        await mkdir(target, { recursive: true, mode: 0o700 });
      try {
        await access(target);
      } catch {
        continue;
      }
      await symlink(target, join(directory, name));
    }
    // Copy only MCP configuration, never native identity, credentials or account-policy caches.
    const originalDefault =
      (resolve(this.config.configDir) === this.defaultConfigDir &&
        this.ambientEnv.CLAUDE_CONFIG_DIR === undefined) ||
      this.registry.accounts.some(
        (account) =>
          account.defaultConfig && resolve(account.configDir) === resolve(this.config.configDir),
      );
    const sources = [
      join(this.config.configDir, ".config.json"),
      join(this.config.configDir, ".claude.json"),
      ...(originalDefault ? [join(dirname(this.defaultConfigDir), ".claude.json")] : []),
    ];
    let source: Record<string, unknown> | undefined;
    for (const path of sources) {
      source = await readJson<Record<string, unknown>>(path).catch(() => undefined);
      if (source) break;
    }
    if (source) {
      const seed: Record<string, unknown> = {};
      if (source.mcpServers && typeof source.mcpServers === "object")
        seed.mcpServers = source.mcpServers;
      if (
        source.projects &&
        typeof source.projects === "object" &&
        !Array.isArray(source.projects)
      ) {
        const projects: Record<string, unknown> = {};
        for (const [path, value] of Object.entries(source.projects as Record<string, unknown>)) {
          if (!value || typeof value !== "object" || Array.isArray(value)) continue;
          const project = value as Record<string, unknown>;
          const settings = Object.fromEntries(
            [
              "mcpServers",
              "enabledMcpjsonServers",
              "disabledMcpjsonServers",
              "allowedTools",
              "hasTrustDialogAccepted",
              "ignorePatterns",
            ]
              .filter((key) => key in project)
              .map((key) => [key, project[key]]),
          );
          if (Object.keys(settings).length) projects[path] = settings;
        }
        if (Object.keys(projects).length) seed.projects = projects;
      }
      if (Object.keys(seed).length) await writeJsonAtomic(join(directory, ".claude.json"), seed);
    }
  }
  private async checkAuth(account: SavedAccount): Promise<void> {
    if (account.connectionError === AUTH_EXPIRED) return;
    const auth = await this.readAuth(this.launch(account));
    this.applyAuth(account, auth);
  }
  private applyAuth(account: SavedAccount, auth: NativeClaudeAuth): void {
    account.authenticated =
      auth.loggedIn && auth.authMethod === "claude.ai" && Boolean(auth.email?.trim());
    account.email = auth.email?.trim() || account.email;
    account.plan = auth.subscriptionType ?? auth.plan ?? account.plan;
    account.connectionError = null;
  }
  private environment(
    proxy: ParsedClaudeProxy | null,
    directory: string,
  ): Promise<ClaudeProxyEnvironment> {
    return (this.options.proxyEnvironment ?? createClaudeProxyEnvironment)(proxy, directory, {
      env: this.ambientEnv,
    });
  }
  private async readAuth(account: ClaudeLaunchAccount): Promise<NativeClaudeAuth> {
    if (this.options.readAuth) return this.options.readAuth(account);
    const output = await this.nativeCommand(["auth", "status", "--json"], account);
    try {
      const data = record(JSON.parse(output));
      return {
        loggedIn: data.loggedIn === true,
        ...(typeof data.authMethod === "string" ? { authMethod: data.authMethod } : {}),
        ...(typeof data.email === "string" ? { email: data.email } : {}),
        ...(typeof data.subscriptionType === "string"
          ? { subscriptionType: data.subscriptionType }
          : {}),
      };
    } catch {
      throw new Error("Could not verify the native Claude account");
    }
  }
  /** Starts the idle 5-hour window with one minimal request so its timer never sits unused. */
  private async warm(
    account: SavedAccount,
    launched: ClaudeLaunchAccount,
    usage: NativeClaudeUsage,
  ): Promise<boolean> {
    if (this.registry.warmLimits === false || this.options.canWarm?.(account.accountId) === false)
      return false;
    const now = this.now();
    // A present weekly window proves a subscription; API-key accounts report no limits at all.
    if (!usage.secondary || (usage.primary?.resetsAt ?? 0) > now) return false;
    if ((usage.secondary.usedPercent ?? 0) >= 100) return false;
    if (now - (this.warmAttempts.get(account.accountId)?.at ?? 0) < WARM_RETRY_MS) return false;
    const attempt = { at: now, succeeded: false };
    this.warmAttempts.set(account.accountId, attempt);
    const fingerprint = JSON.stringify([account.configDir, account.proxy]);
    try {
      await this.nativeCommand(
        ["-p", "ok", "--model", "haiku", "--tools", "", "--no-session-persistence"],
        launched,
        () =>
          !this.closed &&
          this.registry.warmLimits !== false &&
          this.registry.accounts.includes(account) &&
          fingerprint === JSON.stringify([account.configDir, account.proxy]) &&
          this.options.canWarm?.(account.accountId) !== false,
      );
      attempt.succeeded = true;
      this.planWarmups();
      return true;
    } catch {
      return false;
    }
  }
  private async readUsage(account: ClaudeLaunchAccount): Promise<NativeClaudeUsage> {
    if (this.options.readUsage) return this.options.readUsage(account);
    const cwd = join(this.config.stateDir, "account-probe");
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const process = new ClaudeProcess({
      claudeBin: this.config.claudeBin,
      cwd,
      sessionId: randomUUID(),
      resume: false,
      noSessionPersistence: true,
      proxy: account.proxy,
      env: { CLAUDE_CONFIG_DIR: account.defaultConfig ? undefined : account.configDir },
      spawnProcess: this.options.spawnProcess,
      proxyEnvironment: async (...args) => {
        const connection = await (this.options.proxyEnvironment ?? createClaudeProxyEnvironment)(
          ...args,
        );
        // The CLI treats the usage endpoint as nonessential and would answer without limits.
        delete connection.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
        return connection;
      },
    });
    process.on("error", () => undefined);
    try {
      await process.start();
      const raw = await process.readUsage();
      const limits = parseClaudeUsage(raw);
      const windows =
        raw.rate_limits && typeof raw.rate_limits === "object"
          ? (raw.rate_limits as Record<string, unknown>)
          : {};
      const modelLimits: Record<string, CodexRateLimitWindow | null> = {};
      for (const family of ["opus", "sonnet"])
        if (windows[`seven_day_${family}`] !== undefined) {
          modelLimits[family] = parseClaudeUsage({
            rate_limits_available: true,
            rate_limits: { seven_day: windows[`seven_day_${family}`] },
          }).secondary;
        }
      return { ...limits, modelLimits };
    } finally {
      await process.stop();
    }
  }
  private async readVersion(): Promise<string | null> {
    if (this.options.readVersion) return this.options.readVersion();
    const output = await this.nativeCommand(["--version"]);
    return /\b\d+\.\d+\.\d+(?:-[\w.]+)?\b/.exec(output)?.[0] ?? null;
  }
  private async nativeCommand(
    args: string[],
    account?: ClaudeLaunchAccount,
    canStart?: () => boolean,
  ): Promise<string> {
    const connection =
      account && account.proxy !== undefined
        ? await this.environment(account.proxy, account.defaultConfig ? "" : account.configDir)
        : undefined;
    try {
      if (canStart && !canStart()) throw new Error("Account became busy before warm-up started");
      return await new Promise<string>((resolve, reject) => {
        let output = "",
          bytes = 0,
          done = false;
        const env = connection?.env ?? {
          ...this.ambientEnv,
          ...(account
            ? { CLAUDE_CONFIG_DIR: account.defaultConfig ? undefined : account.configDir }
            : {}),
        };
        if (account?.defaultConfig) delete env.CLAUDE_CONFIG_DIR;
        delete env.CLAUDECODE;
        const child = (this.options.spawnProcess ?? spawn)(this.config.claudeBin, args, {
          cwd: this.config.stateDir,
          env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        }) as ChildProcessWithoutNullStreams;
        const finish = (error?: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (error) {
            child.kill("SIGKILL");
            reject(error);
          } else resolve(output);
        };
        const timer = setTimeout(
          () => finish(new Error("Native Claude command timed out")),
          30_000,
        );
        child.stdin.end();
        child.stderr.resume();
        child.stdout.setEncoding("utf8");
        for (const stream of [child.stdin, child.stdout, child.stderr])
          stream.once("error", () => finish(new Error("Native Claude command stream failed")));
        child.stdout.on("data", (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_OUTPUT_BYTES)
            finish(new Error("Native Claude response exceeded its limit"));
          else output += chunk;
        });
        child.once("error", () => finish(new Error("Could not execute installed Claude CLI")));
        child.once("close", (code) =>
          finish(
            code === 0 || (args[0] === "auth" && output.trim())
              ? undefined
              : new Error("Native Claude command failed"),
          ),
        );
      });
    } finally {
      await connection?.close().catch(() => undefined);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const login of this.logins.values())
      if (!["completed", "failed", "cancelled"].includes(login.status.state))
        await this.cancelLogin(login.status.id);
    await Promise.allSettled([
      ...this.refreshes.values(),
      this.warming,
      this.updates,
      this.rotation,
    ]);
  }
}

export function authorizationCode(input: string): string {
  if (typeof input !== "string" || !input.trim() || input.length > 8192 || /[\r\n\0]/.test(input))
    throw new AppError("invalid_request", "Paste the complete Claude authorization code");
  let code = input.trim();
  if (/^https?:\/\//i.test(code)) {
    try {
      const url = new URL(code),
        value = url.searchParams.get("code"),
        state = url.searchParams.get("state");
      if (!value) throw new Error();
      code = state ? `${value}#${state}` : value;
    } catch {
      throw new AppError(
        "invalid_request",
        "The pasted authorization link does not contain a code",
      );
    }
  }
  if (/\s|[\r\n\0]/.test(code))
    throw new AppError("invalid_request", "Paste the complete Claude authorization code");
  return code;
}
