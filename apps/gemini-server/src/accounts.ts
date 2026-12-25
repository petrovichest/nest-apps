import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ClaudeProxyInput,
  CodexRateLimitWindow,
  CodexRateLimitsResponse,
  CodexRateLimitsState,
  CreateGeminiLoginRequest,
  GeminiAccount,
  GeminiAccountLoginStatus,
  GeminiAccountsStatus,
  GeminiConnectionStatus,
  ImportGeminiTokenRequest,
  ParsedClaudeProxy,
} from "@codexnest/protocol";
import { readJson, writeJsonAtomic } from "../../claude-server/src/io";
import { nativeArgs } from "./acp";
import type { Config } from "./config";
import { GeminiModelsDiagnosticError, readGeminiModels } from "./models";
import {
  nativeConnection,
  nativeCredentialPath,
  spawnNative,
  withNativeCredentialLock,
  type NativeConfig,
} from "./native-process";
import {
  proxyAddress,
  proxyFromInput,
  proxyStatus,
  readGoogleUserInfo,
  testGeminiProxyConnection,
} from "./proxy";
import { readGeminiUsageDetailed, type GeminiUsageDetails } from "./rate-limits";
import { rootAcpCredential } from "./root-working-acp";
import { runOneShotAcpPrompt } from "./title";

export const FIVE_HOURS_MS = 5 * 60 * 60_000;
export const POLL_MS = 5 * 60_000;
export const WARM_SLOT_TOLERANCE_MS = 60_000;
export const WARM_RETRY_MS = 15 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const AUTH_EXPIRED = "Требуется повторный вход в аккаунт Google.";
const TRANSIENT_REFRESH_ERROR = "Не удалось обновить лимиты или подключение аккаунта.";
const TERMINAL_OAUTH_ERROR_PATTERN =
  /\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client|invalid_rapt)\b/i;
const MAX_LOG_SCAN_BYTES = 256 * 1024;
const READ_ONLY_USAGE_EXPIRY_SKEW_MS = 15_000;
const READ_ONLY_PARSE_RETRY_MS = 50;
const IMPORTED_PROXY_ERROR =
  "Исходный прокси Gemini требует настройки. Выберите корректный прокси или прямое подключение.";

const unknownLimits = (): CodexRateLimitsState => ({
  limits: null,
  updatedAt: null,
  refreshing: false,
  refreshError: false,
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LegacyConnection = { proxy?: string; authenticated?: boolean; method?: "refresh_token" };

type SavedAccount = {
  id: string;
  email: string | null;
  subject?: string | null;
  plan: string | null;
  authenticated: boolean;
  proxy: ParsedClaudeProxy | null;
  proxyConfigured: boolean;
  credentialPath: string | null;
  legacy?: boolean;
  reserve?: boolean;
  rateLimits: CodexRateLimitsState;
  modelLimits?: Record<string, CodexRateLimitsResponse>;
  connectionError: string | null;
};

type Registry = {
  version: 1;
  autoSwitch: boolean;
  warmLimits: boolean;
  currentAccountId: string | null;
  accounts: SavedAccount[];
};

export type StoredOAuthFile = {
  auth_method?: string;
  email?: string;
  subject?: string;
  plan?: string;
  id_token?: string;
  token?: {
    access_token?: string;
    refresh_token?: string;
    refreshToken?: string;
    id_token?: string;
    expiry?: string;
    expires_at?: number | string;
  };
};

export type GeminiAuthRecoveryOutcome = "recovered" | "transient" | "invalidated";

export type GeminiTokenRefreshResult =
  | { status: "recovered"; credential: StoredOAuthFile }
  | { status: "transient" }
  | { status: "invalidated" };

type LoginSession = {
  status: GeminiAccountLoginStatus;
  existingId?: string;
  proxy: ParsedClaudeProxy | null;
  tempDir: string;
  nativeDir: string;
  child?: ChildProcessWithoutNullStreams;
  connection?: Awaited<ReturnType<typeof nativeConnection>>;
  timer?: NodeJS.Timeout;
  output: string;
  bytes: number;
  finishing: boolean;
  childClosed?: boolean;
};

export type AccountNativeConnection = Awaited<ReturnType<typeof nativeConnection>> & {
  accountId: string;
  credentialPath: string | null;
  fingerprint: string;
  workingCredential?: ReturnType<typeof rootAcpCredential>;
};

export type GeminiAccountsOptions = {
  instanceId?: string;
  now?: () => number;
  poll?: boolean;
  warmArmed?: boolean;
  canWarm?: (accountId: string) => boolean;
  canRefresh?: (accountId: string) => boolean;
  beforeOrdinaryCli?: (accountId: string) => Promise<void>;
  replaceCredential?: <T>(accountId: string, action: () => Promise<T>) => Promise<T>;
  warmupModel?: () => string | undefined;
  readVersion?: () => Promise<string | null>;
  readUsage?: (account: GeminiAccountProfile) => Promise<GeminiUsageDetails>;
  readUsageReadOnly?: (account: GeminiAccountProfile) => Promise<GeminiUsageDetails | null>;
  readProfile?: (
    account: GeminiAccountProfile,
    credential: StoredOAuthFile | undefined,
    proxyUrl: string | null,
  ) => Promise<{ email: string | null; subject?: string | null; plan?: string | null }>;
  warmAccount?: (account: GeminiAccountProfile) => Promise<void>;
  verifyToken?: (refreshToken: string, proxy: ParsedClaudeProxy | null) => Promise<StoredOAuthFile>;
  refreshAccountToken?: (
    account: GeminiAccountProfile,
    stored: StoredOAuthFile,
  ) => Promise<GeminiTokenRefreshResult>;
};

export type GeminiAccountProfile = {
  id: string;
  email: string | null;
  plan: string | null;
  proxy: ParsedClaudeProxy | null;
  credentialPath: string | null;
  legacy?: boolean;
};

export type ReadOnlyAccountSnapshotKey = {
  accountId: string;
  fingerprint: string;
  tokenFingerprint: string;
  tokenExpiryMs: number | null;
};

export type ReadOnlyAccountConnection = ReadOnlyAccountSnapshotKey & {
  native: NativeConfig;
  env: NodeJS.ProcessEnv;
  close: () => Promise<void>;
};

export type ReadOnlySnapshotFailureReason =
  | "closed"
  | "no_account"
  | "unauthenticated"
  | "proxy_unconfigured"
  | "missing_snapshot"
  | "expired_snapshot";

export type ReadOnlySnapshotKeyResult =
  | ({ ok: true } & ReadOnlyAccountSnapshotKey)
  | { ok: false; reason: ReadOnlySnapshotFailureReason };

export type ReadOnlyConnectionResult =
  | { ok: true; connection: ReadOnlyAccountConnection }
  | { ok: false; reason: ReadOnlySnapshotFailureReason | "config_changed" };

export class GeminiAccountError extends Error {
  constructor(
    public readonly code: "invalid_request" | "conflict" | "not_found" | "unavailable",
    message: string,
    public readonly statusCode: number = code === "not_found"
      ? 404
      : code === "conflict"
        ? 409
        : code === "unavailable"
          ? 503
          : 400,
    public readonly details?: string,
  ) {
    super(message);
  }
}

export function isTerminalGeminiOAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return TERMINAL_OAUTH_ERROR_PATTERN.test(message);
}

export function isGeminiAuthError(error: unknown): boolean {
  if (isTerminalGeminiOAuthError(error)) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /unauthenticated|\b401\b|oauth\s+(?:session|token)\s+(?:has\s+)?expired|token\s+(?:has\s+)?expired|authentication\s+required|not\s+logged\s+in|login\s+required|re-?authenticate|invalid\s+credentials/i.test(
    message,
  );
}

export function isGeminiQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (
    /overload(?:ed)?|capacity|temporarily\s+unavailable|context\s+(?:window|length|limit)|model\s+(?:is\s+)?not\s+(?:available|supported)|not\s+(?:available|included)\s+(?:on|in)\s+(?:your|this)\s+plan|permission[_\s]denied/i.test(
      message,
    )
  ) {
    return false;
  }
  return /resource[_\s]exhausted|\b429\b|quota|rate[_\s]limit|limit\s+(?:exceeded|reached)|usage\s+limit|five[- ]?hour|weekly\s+limit|too\s+many\s+requests|exhausted/i.test(
    message,
  );
}

export function classifyGeminiTurnFailure(error: unknown): "authentication" | "quota" | null {
  if (isGeminiAuthError(error)) return "authentication";
  if (isGeminiQuotaError(error)) return "quota";
  return null;
}

export type GeminiWarningFailure = {
  reason: "quota" | "authentication";
  resetAt?: number;
};

export type GeminiTransientWarning = {
  reason: "transient";
  summary: string;
};

const PERMANENT_GEMINI_ERROR_PATTERN =
  /context\s+(?:window|length|limit)|invalid[_\s]argument|permission[_\s]denied|model\s+(?:is\s+)?not\s+(?:available|supported)|not\s+(?:available|included)\s+(?:on|in)\s+(?:your|this)\s+plan/i;

const TRANSIENT_GEMINI_ERROR_PATTERN =
  /\bNOT_FOUND\s*\(\s*code\s+404\s*\)|\brequested\s+entity\s+was\s+not\s+found\b|\bINTERNAL\s*\(\s*code\s+500\s*\)|\bUNAVAILABLE\s*\(\s*code\s+503\s*\)|\bDEADLINE_EXCEEDED(?:\s*\(\s*code\s+504\s*\))?|\bBAD_GATEWAY(?:\s*\(\s*code\s+502\s*\))?|\b(?:http|status|code)\s+50[0234]\b|\bservice\s+unavailable\b|\btemporarily\s+unavailable\b|\btemporarily\s+overloaded\b|\binternal\s+error\s+encountered\b|\bbad\s+gateway\b/i;

export function isGeminiTransientTurnError(error: unknown): boolean {
  if (classifyGeminiTurnFailure(error) !== null) return false;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!message.trim()) return false;
  if (PERMANENT_GEMINI_ERROR_PATTERN.test(message)) return false;
  return TRANSIENT_GEMINI_ERROR_PATTERN.test(message);
}

/** Parses durations like `Resets in 132h10m0s`, `Resets in 4h12m`, or `Resets in 30m5s`. */
export function parseGeminiResetDurationMs(text: string): number | undefined {
  const match =
    /\bResets?\s+in\s+((?:\d+(?:\.\d+)?\s*(?:ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])\s*)+)/i.exec(
      text,
    );
  if (!match?.[1]) return undefined;
  let totalMs = 0;
  let matchedAny = false;
  const unitPattern =
    /(\d+(?:\.\d+)?)\s*(ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
  for (const part of match[1].matchAll(unitPattern)) {
    const value = Number(part[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    matchedAny = true;
    const unit = part[2]!.toLowerCase();
    if (unit === "ms") totalMs += value;
    else if (unit.startsWith("d")) totalMs += value * 24 * 60 * 60_000;
    else if (unit.startsWith("h")) totalMs += value * 60 * 60_000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else if (unit.startsWith("s")) totalMs += value * 1_000;
  }
  return matchedAny && totalMs > 0 ? Math.round(totalMs) : undefined;
}

/**
 * Strictly matches standalone Antigravity CLI warning messages returned as normal
 * `agentMessage` text on `end_turn` (e.g. `⚠ Individual quota reached... Resets in 132h10m0s.`).
 * Ordinary assistant answers quoting or discussing quota messages must return null.
 */
export function classifyGeminiWarningMessage(
  text: string,
  now = Date.now(),
): GeminiWarningFailure | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500 || trimmed.includes("```") || /\n\s*\n/.test(trimmed)) {
    return null;
  }
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length > 2) return null;
  const prefix = /^⚠\uFE0F?\s+/.exec(trimmed);
  if (!prefix) return null;
  const body = trimmed.slice(prefix[0].length).trim();
  if (!body) return null;

  if (
    /^(?:authentication\s+required|unauthenticated|not\s+logged\s+in|login\s+required|re-?authenticate|invalid\s+credentials|oauth\s+(?:session|token)\s+(?:has\s+)?expired|token\s+(?:has\s+)?expired|session\s+(?:has\s+)?expired)\b/i.test(
      body,
    )
  ) {
    return { reason: "authentication" };
  }

  if (
    /overload(?:ed)?|capacity|temporarily\s+unavailable|context\s+(?:window|length|limit)|model\s+(?:is\s+)?not\s+(?:available|supported)|not\s+(?:available|included)\s+(?:on|in)\s+(?:your|this)\s+plan|permission[_\s]denied/i.test(
      body,
    )
  ) {
    return null;
  }

  if (
    /^(?:(?:individual|account|model|daily|weekly|five[- ]?hour|usage|rate)\s+)?(?:quota|rate\s+limit|usage\s+limit|limit)\s+(?:reached|exceeded|exhausted)\b|^(?:resource[_\s]exhausted|too\s+many\s+requests)\b|^(?:you(?:'ve| have)\s+reached\s+(?:your|the)\s+(?:[a-z0-9-]+\s+){0,3}(?:quota|limit))\b|^(?:your\s+(?:[a-z0-9-]+\s+){0,2}(?:quota|limit)\s+(?:has\s+been\s+|is\s+)?(?:reached|exceeded|exhausted))\b/i.test(
      body,
    )
  ) {
    const durationMs = parseGeminiResetDurationMs(body);
    return {
      reason: "quota",
      ...(durationMs !== undefined ? { resetAt: now + durationMs } : {}),
    };
  }

  return null;
}

/**
 * Strictly matches standalone Antigravity CLI transient backend warning messages
 * returned as normal `agentMessage` text on `end_turn`
 * (e.g. `⚠ NOT_FOUND (code 404): Requested entity was not found.`).
 * Permanent errors, auth/quota notices, and ordinary assistant answers return null.
 */
export function classifyGeminiTransientWarningMessage(text: string): GeminiTransientWarning | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500 || trimmed.includes("```") || /\n\s*\n/.test(trimmed)) {
    return null;
  }
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length > 2) return null;
  const prefix = /^⚠\uFE0F?\s+/.exec(trimmed);
  if (!prefix) return null;
  const body = trimmed.slice(prefix[0].length).trim();
  if (!body || /^note\s*:/i.test(body)) return null;
  if (classifyGeminiWarningMessage(trimmed) !== null) return null;
  if (isGeminiAuthError(body) || isGeminiQuotaError(body)) return null;
  if (PERMANENT_GEMINI_ERROR_PATTERN.test(body)) return null;
  if (!TRANSIENT_GEMINI_ERROR_PATTERN.test(body)) return null;
  return { reason: "transient", summary: body };
}

/**
 * Antigravity CLI reports an un-warmed 5-hour bucket with `remaining_fraction: 1` (usedPercent: 0)
 * and a sliding `reset_time` equal to `now + 5h`. Distinguish that idle placeholder from a ticking window.
 */
export function isFiveHourWindowIdle(
  primary: CodexRateLimitWindow | null | undefined,
  now: number,
  lastWarmAttempt?: { at: number; succeeded: boolean },
): boolean {
  if (lastWarmAttempt?.succeeded && lastWarmAttempt.at + FIVE_HOURS_MS > now) return false;
  if (!primary) return true;
  if (primary.resetsAt === null || !Number.isFinite(primary.resetsAt) || primary.resetsAt <= now) {
    return true;
  }
  if (
    primary.usedPercent === 0 &&
    primary.resetsAt >= now + FIVE_HOURS_MS - WARM_SLOT_TOLERANCE_MS
  ) {
    return true;
  }
  return false;
}

export function effectiveFiveHourReset(
  primary: CodexRateLimitWindow | null | undefined,
  now: number,
  lastWarmAttempt?: { at: number; succeeded: boolean },
): number {
  if (isFiveHourWindowIdle(primary, now, lastWarmAttempt)) return Number.POSITIVE_INFINITY;
  if (
    primary &&
    typeof primary.resetsAt === "number" &&
    Number.isFinite(primary.resetsAt) &&
    primary.resetsAt > now &&
    (primary.usedPercent > 0 || primary.resetsAt < now + FIVE_HOURS_MS - WARM_SLOT_TOLERANCE_MS)
  ) {
    return primary.resetsAt;
  }
  if (lastWarmAttempt?.succeeded && lastWarmAttempt.at + FIVE_HOURS_MS > now) {
    return lastWarmAttempt.at + FIVE_HOURS_MS;
  }
  return Number.POSITIVE_INFINITY;
}

function isWindowExhausted(window: CodexRateLimitWindow | null | undefined, now: number): boolean {
  return Boolean(
    window &&
    Number.isFinite(window.usedPercent) &&
    window.usedPercent >= 100 &&
    (window.resetsAt === null || (Number.isFinite(window.resetsAt) && window.resetsAt > now)),
  );
}

function fallbackAccount(accounts: SavedAccount[]): SavedAccount | null {
  return (
    accounts.find((account) => account.authenticated && !account.reserve) ??
    accounts.find((account) => account.authenticated) ??
    accounts.find((account) => !account.reserve) ??
    accounts[0] ??
    null
  );
}

function isThirdPartyModel(model?: string | null): boolean {
  return Boolean(model && /^(?:claude|gpt|o[1-9])/i.test(model.trim()));
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2 || !parts[1]) return null;
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractInlineProfile(credential: StoredOAuthFile | undefined): {
  email: string | null;
  subject: string | null;
  plan: string | null;
} {
  if (!credential) return { email: null, subject: null, plan: null };
  let email =
    typeof credential.email === "string" && credential.email.trim()
      ? credential.email.trim()
      : null;
  let subject =
    typeof credential.subject === "string" && credential.subject.trim()
      ? credential.subject.trim()
      : null;
  const plan =
    typeof credential.plan === "string" && credential.plan.trim() ? credential.plan.trim() : null;
  const idToken = credential.id_token ?? credential.token?.id_token;
  if ((!email || !subject) && typeof idToken === "string") {
    const claims = decodeJwtPayload(idToken);
    if (!email && typeof claims?.email === "string" && claims.email.trim()) {
      email = claims.email.trim();
    }
    if (!subject && typeof claims?.sub === "string" && claims.sub.trim()) {
      subject = claims.sub.trim();
    }
  }
  return { email, subject, plan };
}

function proxyFingerprint(
  account: Pick<SavedAccount, "credentialPath" | "proxy" | "legacy">,
): string {
  return JSON.stringify([
    account.credentialPath,
    account.proxy?.url ?? null,
    Boolean(account.legacy),
  ]);
}

async function writeJsonInPlace(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const content = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const handle = await open(path, "r+", 0o600).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return open(path, "wx", 0o600);
    throw error;
  });
  try {
    await handle.chmod(0o600);
    await handle.truncate(0);
    let written = 0;
    while (written < content.length) {
      const { bytesWritten } = await handle.write(
        content,
        written,
        content.length - written,
        written,
      );
      if (bytesWritten <= 0) break;
      written += bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function hasTerminalOAuthErrorInLogs(nativeDirs: string[]): Promise<boolean> {
  const visited = new Set<string>();
  for (const nativeDir of nativeDirs) {
    const logDir = join(nativeDir, "gemininest", "log");
    if (visited.has(logDir)) continue;
    visited.add(logDir);
    let entries: string[];
    try {
      entries = await readdir(logDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".log")) continue;
      const filePath = join(logDir, entry);
      try {
        const info = await stat(filePath);
        if (!info.isFile() || info.size === 0) continue;
        const handle = await open(filePath, "r");
        try {
          const size = Math.min(info.size, MAX_LOG_SCAN_BYTES);
          const offset = Math.max(0, info.size - size);
          const buffer = Buffer.alloc(size);
          const { bytesRead } = await handle.read(buffer, 0, size, offset);
          const text = buffer.toString("utf8", 0, bytesRead);
          if (TERMINAL_OAUTH_ERROR_PATTERN.test(text)) {
            return true;
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Ignore unreadable or removed log files.
      }
    }
  }
  return false;
}

function mergeRefreshedCredential(
  stored: StoredOAuthFile,
  refreshed: StoredOAuthFile,
): StoredOAuthFile | null {
  const accessToken =
    typeof refreshed.token?.access_token === "string" ? refreshed.token.access_token.trim() : "";
  const refreshToken =
    typeof refreshed.token?.refresh_token === "string" ? refreshed.token.refresh_token.trim() : "";
  if (!accessToken || !refreshToken) return null;
  return {
    ...stored,
    ...refreshed,
    auth_method: refreshed.auth_method ?? stored.auth_method ?? "consumer",
    token: {
      ...refreshed.token,
      access_token: accessToken,
      refresh_token: refreshToken,
    },
  };
}

function parseTokenExpiryMs(token: StoredOAuthFile["token"]): number | null {
  if (!token) return null;
  const parseField = (value: unknown): number | null => {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (value <= 0) return value;
      return value < 1e12 ? value * 1_000 : value;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric)) {
          if (numeric <= 0) return numeric;
          return numeric < 1e12 ? numeric * 1_000 : numeric;
        }
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  const expiry = parseField(token.expiry);
  const expiresAt = parseField(token.expires_at);
  if (expiry !== null && expiresAt !== null) return Math.min(expiry, expiresAt);
  return expiry ?? expiresAt;
}

function stripRefreshTokenFields(record: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (/^refresh_?token$/i.test(key)) continue;
    result[key] = value;
  }
  return result;
}

function sanitizeReadOnlyOAuthSnapshot(stored: StoredOAuthFile): StoredOAuthFile | null {
  const token = stored.token;
  if (!token || typeof token !== "object" || Array.isArray(token)) return null;
  const accessToken = typeof token.access_token === "string" ? token.access_token.trim() : "";
  if (!accessToken) return null;
  return {
    ...(stripRefreshTokenFields(stored as Record<string, unknown>) as StoredOAuthFile),
    token: {
      ...(stripRefreshTokenFields(token as Record<string, unknown>) as NonNullable<
        StoredOAuthFile["token"]
      >),
      access_token: accessToken,
    },
  };
}

async function readStoredOAuthSnapshot(path: string): Promise<StoredOAuthFile | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as StoredOAuthFile;
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, READ_ONLY_PARSE_RETRY_MS));
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Multi-account registry, per-account proxy isolation, staggered 5-hour warm-up,
 * and automatic failover on quota exhaustion or expired Google authorization.
 */
export class GeminiAccounts extends EventEmitter {
  private registry: Registry = {
    version: 1,
    autoSwitch: true,
    warmLimits: false,
    currentAccountId: null,
    accounts: [],
  };
  private readonly instanceId: string;
  private statusRevision = 0;
  private initialized?: Promise<void>;
  private updates: Promise<unknown> = Promise.resolve();
  private rotation: Promise<unknown> = Promise.resolve();
  private refreshes = new Map<string, { manual: boolean; promise: Promise<void> }>();
  private readOnlyAttemptAt = new Map<string, number>();
  private authVerifications = new Map<
    string,
    { credentialPath: string | null; promise: Promise<GeminiAuthRecoveryOutcome> }
  >();
  private logins = new Map<string, LoginSession>();
  private retired = new Map<string, SavedAccount>();
  private connections = new Map<string, Set<AccountNativeConnection>>();
  private readOnlyConnections = new Set<() => Promise<void>>();
  private warmAttempts = new Map<string, { at: number; succeeded: boolean }>();
  private warmSchedule = new Map<string, { at: number; resetAt: number | null }>();
  private confirmedQuotaUntil = new Map<string, number>();
  private warming?: Promise<void>;
  private warmArmed: boolean;
  private timer?: NodeJS.Timeout;
  private closed = false;
  cliVersion: string | null = null;
  private readonly registryPath: string;

  constructor(
    readonly config: Config,
    private readonly options: GeminiAccountsOptions = {},
  ) {
    super();
    this.instanceId = options.instanceId ?? randomUUID();
    this.registryPath = join(config.configDir, "accounts.json");
    this.warmArmed = options.warmArmed === true;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  currentTime(): number {
    return this.now();
  }

  private confirmedQuotaKey(accountId: string, model?: string | null): string {
    return isThirdPartyModel(model) ? `${accountId}:3p` : accountId;
  }

  private isConfirmedQuotaExhausted(
    accountId: string,
    model?: string | null,
    now = this.now(),
  ): boolean {
    const baseUntil = this.confirmedQuotaUntil.get(accountId);
    if (baseUntil !== undefined) {
      if (baseUntil > now) return true;
      this.confirmedQuotaUntil.delete(accountId);
    }
    if (isThirdPartyModel(model)) {
      const thirdPartyKey = `${accountId}:3p`;
      const thirdPartyUntil = this.confirmedQuotaUntil.get(thirdPartyKey);
      if (thirdPartyUntil !== undefined) {
        if (thirdPartyUntil > now) return true;
        this.confirmedQuotaUntil.delete(thirdPartyKey);
      }
    }
    return false;
  }

  private clearConfirmedQuota(accountId: string): void {
    this.confirmedQuotaUntil.delete(accountId);
    this.confirmedQuotaUntil.delete(`${accountId}:3p`);
  }

  /** Records a confirmed quota exhaustion (e.g. from a standalone CLI warning) until resetAt or POLL_MS. */
  markQuotaExhausted(id: string, model?: string | null, resetAt?: number): void {
    if (!this.registry.accounts.some((account) => account.id === id)) return;
    const now = this.now();
    const until =
      typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > now
        ? resetAt
        : now + POLL_MS;
    const key = this.confirmedQuotaKey(id, model);
    const existing = this.confirmedQuotaUntil.get(key) ?? 0;
    if (until > existing) {
      this.confirmedQuotaUntil.set(key, until);
    }
  }

  initialize(): Promise<void> {
    this.initialized ??= this.initializeOnce();
    return this.initialized;
  }

  private async initializeOnce(): Promise<void> {
    await mkdir(this.config.configDir, { recursive: true, mode: 0o700 });
    const saved = await readJson<Registry>(this.registryPath);
    if (saved) {
      if (
        saved.version !== 1 ||
        !Array.isArray(saved.accounts) ||
        typeof saved.autoSwitch !== "boolean"
      ) {
        throw new Error("Gemini account registry is invalid");
      }
      for (const account of saved.accounts) {
        if (typeof account.id !== "string" || !UUID_PATTERN.test(account.id)) {
          throw new Error("Gemini account id is invalid");
        }
        account.rateLimits = { ...(account.rateLimits ?? unknownLimits()), refreshing: false };
        if (account.proxyConfigured === undefined) {
          account.proxyConfigured = true;
        }
        if (account.proxy !== null) {
          try {
            account.proxy = proxyFromInput({
              enabled: true,
              protocol: account.proxy.protocol,
              value: account.proxy.url,
            });
          } catch {
            account.proxy = null;
            account.proxyConfigured = false;
            account.connectionError = IMPORTED_PROXY_ERROR;
          }
        }
      }
      if (
        saved.currentAccountId === null ||
        !saved.accounts.some((account) => account.id === saved.currentAccountId)
      ) {
        saved.currentAccountId = fallbackAccount(saved.accounts)?.id ?? null;
      }
      this.registry = {
        version: 1,
        autoSwitch: saved.autoSwitch,
        warmLimits: Boolean(saved.warmLimits),
        currentAccountId: saved.currentAccountId,
        accounts: saved.accounts,
      };
    } else {
      await this.migrateLegacyConnection();
    }

    await this.refreshCliVersion().catch(() => undefined);
    await this.save();

    if (this.options.poll !== false && !this.closed) {
      void this.pollAccounts().catch(() => undefined);
    }
  }

  private async migrateLegacyConnection(): Promise<void> {
    const legacy = await readJson<LegacyConnection>(join(this.config.configDir, "connection.json"));
    if (!legacy) return;
    let proxy: ParsedClaudeProxy | null = null;
    let proxyConfigured = false;
    let connectionError: string | null = null;
    if (typeof legacy.proxy === "string" && legacy.proxy.trim()) {
      try {
        proxy = proxyAddress(legacy.proxy.trim());
        proxyConfigured = true;
      } catch {
        proxy = null;
        proxyConfigured = false;
        connectionError = IMPORTED_PROXY_ERROR;
      }
    }
    const authenticated = legacy.authenticated === true;
    const isRefreshToken = legacy.method === "refresh_token";
    if (!authenticated && !proxyConfigured && !connectionError) return;

    const account: SavedAccount = {
      id: randomUUID(),
      email: null,
      plan: null,
      authenticated,
      proxy,
      proxyConfigured,
      credentialPath: isRefreshToken
        ? join(this.config.configDir, "imported-antigravity-oauth-token")
        : null,
      legacy: !isRefreshToken,
      rateLimits: unknownLimits(),
      connectionError,
    };
    this.registry.accounts.push(account);
    this.registry.currentAccountId = account.id;
  }

  async refreshCliVersion(): Promise<string | null> {
    if (this.options.readVersion) {
      this.cliVersion = await this.options.readVersion();
      return this.cliVersion;
    }
    const child = spawn(this.config.agyBin, ["--version"], {
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let version = "";
    child.stdout.on("data", (chunk) => {
      if (version.length < 100) version += chunk.toString();
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 5_000);
      child.once("error", () => {
        clearTimeout(timer);
        resolve();
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) this.cliVersion = version.trim();
        resolve();
      });
    });
    return this.cliVersion;
  }

  status(): GeminiAccountsStatus {
    return {
      version: { instanceId: this.instanceId, revision: ++this.statusRevision },
      cliVersion: this.cliVersion,
      autoSwitch: this.registry.autoSwitch,
      warmLimits: this.registry.warmLimits,
      currentAccountId: this.registry.currentAccountId,
      accounts: this.registry.accounts.map((account): GeminiAccount => ({
        id: account.id,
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

  /** Backward-compatible summary for legacy `/api/v1/settings/gemini` readers. */
  legacyStatus(): GeminiConnectionStatus {
    const current = this.currentAccount();
    const proxy = current?.proxy ?? null;
    const address = proxy ? new URL(proxy.url) : null;
    if (address) {
      address.username = "";
      address.password = "";
    }
    const activeLogin = [...this.logins.values()].find(
      (login) => !["completed", "failed", "cancelled"].includes(login.status.state),
    );
    return {
      cliVersion: this.cliVersion,
      authenticated: Boolean(current?.authenticated),
      proxy: {
        configured: Boolean(current?.proxyConfigured),
        address: address?.toString() ?? null,
        hasPassword: Boolean(proxy?.password),
      },
      login: activeLogin
        ? {
            id: activeLogin.status.id,
            state:
              activeLogin.status.state === "waitingCode"
                ? "awaiting_code"
                : activeLogin.status.state === "checking"
                  ? "exchanging"
                  : activeLogin.status.state,
            url: activeLogin.status.url,
            error: activeLogin.status.error,
          }
        : null,
    };
  }

  get loggingIn(): boolean {
    return [...this.logins.values()].some(
      (login) => !["completed", "failed", "cancelled"].includes(login.status.state),
    );
  }

  isAccountLoggingIn(accountId: string): boolean {
    return [...this.logins.values()].some(
      (login) =>
        login.existingId === accountId &&
        !["completed", "failed", "cancelled"].includes(login.status.state),
    );
  }

  currentAccount(): SavedAccount | null {
    if (this.registry.currentAccountId) {
      const found = this.registry.accounts.find((a) => a.id === this.registry.currentAccountId);
      if (found) return found;
    }
    return fallbackAccount(this.registry.accounts);
  }

  currentRateLimits(): CodexRateLimitsState {
    const current = this.currentAccount();
    return current ? structuredClone(current.rateLimits) : unknownLimits();
  }

  hasCliConnection(): boolean {
    const target = this.cliTargetAccount();
    return Boolean(target && target.proxyConfigured);
  }

  private cliTargetAccount(): SavedAccount | null {
    const current = this.currentAccount();
    if (current?.proxyConfigured) return current;
    return (
      this.registry.accounts.find((a) => a.proxyConfigured && !a.reserve) ??
      this.registry.accounts.find((a) => a.proxyConfigured) ??
      null
    );
  }

  async cliConnection(): Promise<AccountNativeConnection> {
    await this.initialize();
    const target = this.cliTargetAccount();
    if (!target || !target.proxyConfigured) {
      throw new GeminiAccountError(
        "conflict",
        "Сначала настройте подключение в разделе Gemini.",
        409,
      );
    }
    return this.openAccountConnection(target);
  }

  profileFor(accountId?: string): GeminiAccountProfile | null {
    const account = accountId
      ? (this.registry.accounts.find((a) => a.id === accountId) ?? this.retired.get(accountId))
      : this.currentAccount();
    if (!account) return null;
    return {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };
  }

  resolveLaunchAccount(preferredId?: string): GeminiAccountProfile {
    const account = preferredId
      ? (this.registry.accounts.find((a) => a.id === preferredId) ?? this.retired.get(preferredId))
      : this.currentAccount();
    if (!account) {
      throw new GeminiAccountError(
        "unavailable",
        "Добавьте и подключите аккаунт Google в настройках Gemini.",
        503,
      );
    }
    if (!account.proxyConfigured) {
      throw new GeminiAccountError(
        "conflict",
        "Настройте подключение для выбранного аккаунта Gemini.",
        409,
      );
    }
    if (!account.authenticated) {
      throw new GeminiAccountError(
        "unavailable",
        "Войдите в аккаунт Google в настройках Gemini.",
        503,
      );
    }
    return {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };
  }

  async connection(accountId?: string): Promise<AccountNativeConnection> {
    await this.initialize();
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "GeminiNest завершает работу.", 503);
    }
    const account = accountId
      ? (this.registry.accounts.find((a) => a.id === accountId) ?? this.retired.get(accountId))
      : this.currentAccount();
    if (!account) {
      throw new GeminiAccountError(
        "unavailable",
        "Добавьте и подключите аккаунт Google в настройках Gemini.",
        503,
      );
    }
    if (!account.proxyConfigured) {
      throw new GeminiAccountError(
        "conflict",
        "Настройте подключение для выбранного аккаунта Gemini.",
        409,
      );
    }
    if (!account.authenticated) {
      throw new GeminiAccountError(
        "unavailable",
        "Войдите в аккаунт Google в настройках Gemini.",
        503,
      );
    }
    return this.openAccountConnection(account);
  }

  async runtimeProfile(accountId?: string): Promise<{
    accountId: string;
    credentialPath: string | null;
    savedPath: string | null;
    registryPath: string;
    workingCredential?: ReturnType<typeof rootAcpCredential>;
    proxy: ParsedClaudeProxy | null;
    fingerprint: string;
  }> {
    await this.initialize();
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "GeminiNest завершает работу.", 503);
    }
    const account = accountId
      ? (this.registry.accounts.find((a) => a.id === accountId) ?? this.retired.get(accountId))
      : this.currentAccount();
    if (!account) {
      throw new GeminiAccountError(
        "unavailable",
        "Добавьте и подключите аккаунт Google в настройках Gemini.",
        503,
      );
    }
    if (!account.proxyConfigured) {
      throw new GeminiAccountError(
        "conflict",
        "Настройте подключение для выбранного аккаунта Gemini.",
        409,
      );
    }
    if (!account.authenticated) {
      throw new GeminiAccountError(
        "unavailable",
        "Войдите в аккаунт Google в настройках Gemini.",
        503,
      );
    }
    const workingCredential = this.config.rootWorkingAcp
      ? rootAcpCredential(this.config, account.id, account.credentialPath)
      : undefined;
    return {
      accountId: account.id,
      credentialPath: account.credentialPath,
      savedPath: account.credentialPath,
      registryPath: this.registryPath,
      workingCredential,
      proxy: account.proxy,
      fingerprint: proxyFingerprint(account),
    };
  }

  private async openAccountConnection(account: SavedAccount): Promise<AccountNativeConnection> {
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "GeminiNest завершает работу.", 503);
    }
    const fingerprint = proxyFingerprint(account);
    const workingCredential = this.config.rootWorkingAcp
      ? rootAcpCredential(this.config, account.id, account.credentialPath)
      : undefined;
    const raw = await nativeConnection(
      account.proxy,
      workingCredential
        ? {
            ...this.config,
            credentialLock: workingCredential.path,
            credentialRegistry: {
              path: this.registryPath,
              accountId: account.id,
              savedPath: account.credentialPath,
            },
          }
        : this.config,
      workingCredential?.path ?? account.credentialPath ?? undefined,
      {
        requireBwrap: Boolean(workingCredential),
        isolateNetwork: false,
        disableDbus: Boolean(workingCredential || account.credentialPath),
        routeMode: "google-only",
      },
    );
    if (this.closed || proxyFingerprint(account) !== fingerprint) {
      await raw.close().catch(() => undefined);
      throw new GeminiAccountError("conflict", "Настройки подключения аккаунта изменились.", 409);
    }
    const set = this.connections.get(account.id) ?? new Set<AccountNativeConnection>();
    this.connections.set(account.id, set);
    const tracked: AccountNativeConnection = {
      ...raw,
      accountId: account.id,
      credentialPath: account.credentialPath,
      fingerprint,
      workingCredential,
      close: () => {
        set.delete(tracked);
        if (set.size === 0) this.connections.delete(account.id);
        return raw.close();
      },
    };
    set.add(tracked);
    return tracked;
  }

  async disconnectAccount(accountId: string): Promise<void> {
    const set = this.connections.get(accountId);
    if (!set) return;
    await Promise.all([...set].map((conn) => conn.close().catch(() => undefined)));
  }

  async disconnectAll(): Promise<void> {
    const all = [...this.connections.values()].flatMap((set) => [...set]);
    await Promise.all(all.map((conn) => conn.close().catch(() => undefined)));
  }

  /** Arms warm-up once real user work happens after a restart if warmLimits is saved enabled. */
  markUserWork(): void {
    if (this.registry.warmLimits && !this.warmArmed) {
      this.warmArmed = true;
      this.schedulePoll();
    }
  }

  /** Reconsider overdue warm-ups as soon as an account finishes active work. */
  accountActivityChanged(): void {
    this.schedulePoll();
  }

  private emitChanged(): void {
    if (!this.closed) {
      this.emit("changed", this.status());
      this.schedulePoll();
    }
  }

  private save(): Promise<void> {
    return writeJsonAtomic(this.registryPath, this.registry);
  }

  private edit<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.updates.catch(() => undefined).then(operation);
    this.updates = next;
    return next;
  }

  private findAccount(id: string): SavedAccount {
    const found = this.registry.accounts.find((item) => item.id === id);
    if (!found) throw new GeminiAccountError("not_found", "Аккаунт Gemini не найден.", 404);
    return found;
  }

  private spendFirst(a: SavedAccount, b: SavedAccount): number {
    const reserveDiff = Number(Boolean(a.reserve)) - Number(Boolean(b.reserve));
    if (reserveDiff !== 0) return reserveDiff;
    const now = this.now();
    const aReset = effectiveFiveHourReset(
      a.rateLimits.limits?.primary,
      now,
      this.warmAttempts.get(a.id),
    );
    const bReset = effectiveFiveHourReset(
      b.rateLimits.limits?.primary,
      now,
      this.warmAttempts.get(b.id),
    );
    return (
      aReset - bReset ||
      (a.rateLimits.limits?.primary?.usedPercent ?? 0) -
        (b.rateLimits.limits?.primary?.usedPercent ?? 0) ||
      (a.rateLimits.limits?.secondary?.usedPercent ?? 0) -
        (b.rateLimits.limits?.secondary?.usedPercent ?? 0)
    );
  }

  private eligible(account: SavedAccount, model?: string | null): boolean {
    const now = this.now();
    const state = account.rateLimits;
    if (
      !account.authenticated ||
      !account.proxyConfigured ||
      account.connectionError !== null ||
      state.refreshError ||
      state.refreshing
    ) {
      return false;
    }
    if (this.isConfirmedQuotaExhausted(account.id, model, now)) {
      return false;
    }
    const limits = state.limits;
    if (limits) {
      if (isWindowExhausted(limits.primary, now) || isWindowExhausted(limits.secondary, now)) {
        return false;
      }
    }
    if (isThirdPartyModel(model)) {
      const thirdParty = account.modelLimits?.["3p"];
      if (
        thirdParty &&
        (isWindowExhausted(thirdParty.primary, now) || isWindowExhausted(thirdParty.secondary, now))
      ) {
        return false;
      }
    }
    return true;
  }

  private quotaResetAt(account: SavedAccount): number | undefined {
    const now = this.now();
    const windows = [
      account.rateLimits.limits?.primary,
      account.rateLimits.limits?.secondary,
      account.modelLimits?.["3p"]?.primary,
      account.modelLimits?.["3p"]?.secondary,
    ];
    const resets = windows
      .filter(
        (window) =>
          isWindowExhausted(window, now) &&
          typeof window?.resetsAt === "number" &&
          Number.isFinite(window.resetsAt),
      )
      .map((window) => window!.resetsAt!);
    for (const confirmed of [
      this.confirmedQuotaUntil.get(account.id),
      this.confirmedQuotaUntil.get(`${account.id}:3p`),
    ]) {
      if (typeof confirmed === "number" && Number.isFinite(confirmed) && confirmed > now) {
        resets.push(confirmed);
      }
    }
    return resets.length ? Math.max(...resets) : undefined;
  }

  private planWarmups(): void {
    const now = this.now();
    const accounts = this.registry.accounts.filter((account) => {
      const weekly = account.rateLimits.limits?.secondary;
      return (
        account.authenticated &&
        account.proxyConfigured &&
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
      accounts.length !== previous.size || accounts.some((account) => !previous.has(account.id));
    const spacing = FIVE_HOURS_MS / accounts.length;
    const tolerance = Math.min(WARM_SLOT_TOLERANCE_MS, spacing / 4);
    const readyAt = (account: SavedAccount) => {
      const resetAt = effectiveFiveHourReset(
        account.rateLimits.limits?.primary,
        now,
        this.warmAttempts.get(account.id),
      );
      return Number.isFinite(resetAt) ? resetAt : Number.NEGATIVE_INFINITY;
    };
    let at = Math.min(...accounts.map((account) => previous.get(account.id)?.at ?? Infinity));
    if (changedMembers) {
      const lastStart = Math.max(
        ...Array.from(this.warmAttempts.values(), (attempt) => attempt.at),
        ...accounts
          .map(readyAt)
          .filter(Number.isFinite)
          .map((resetAt) => resetAt - FIVE_HOURS_MS)
          .filter((start) => start <= now),
      );
      at = Math.max(now, Math.min(...accounts.map(readyAt)), lastStart + spacing);
    }
    for (const account of accounts) {
      const slot = previous.get(account.id);
      const resetAt = readyAt(account);
      if (
        slot &&
        slot.at <= now &&
        resetAt > now &&
        (slot.resetAt == null || Math.abs(resetAt - slot.resetAt) > tolerance)
      ) {
        at = Math.max(at, Math.min(now, Math.max(slot.at, resetAt - FIVE_HOURS_MS)) + spacing);
      }
    }
    const urgency = (account: SavedAccount) => {
      const weekly = account.rateLimits.limits!.secondary!;
      const remainingTime = Number.isFinite(weekly.resetsAt)
        ? Math.max(60_000, weekly.resetsAt! - now)
        : 7 * 24 * 60 * 60_000;
      return (100 - weekly.usedPercent) / remainingTime;
    };
    const remaining = [...accounts].sort((a, b) => urgency(b) - urgency(a));
    const schedule = new Map<string, { at: number; resetAt: number | null }>();
    while (remaining.length) {
      let index = remaining.findIndex((account) => readyAt(account) <= at + tolerance);
      if (index === -1) {
        const firstReady = Math.min(...remaining.map(readyAt));
        at += Math.ceil((firstReady - tolerance - at) / spacing) * spacing;
        index = remaining.findIndex((account) => readyAt(account) <= at + tolerance);
      }
      const account = remaining.splice(index, 1)[0]!;
      const r = readyAt(account);
      const resetAt = Number.isFinite(r) ? r : null;
      const observed = previous.get(account.id)?.resetAt;
      schedule.set(account.id, {
        at: Math.max(at, resetAt ?? Number.NEGATIVE_INFINITY),
        resetAt:
          resetAt != null && observed != null && Math.abs(resetAt - observed) <= tolerance
            ? observed
            : resetAt,
      });
      at += spacing;
    }
    this.warmSchedule = schedule;
  }

  private schedulePoll(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.options.poll === false || this.closed) return;
    this.planWarmups();
    const now = this.now();
    const canReadOnlyRefresh = !this.options.readUsage || Boolean(this.options.readUsageReadOnly);
    const scheduled = this.registry.accounts
      .filter(
        (account) =>
          account.authenticated &&
          account.proxyConfigured &&
          !account.rateLimits.refreshing &&
          (this.options.canRefresh?.(account.id) !== false || canReadOnlyRefresh),
      )
      .map((account) => {
        const isReadOnly = this.options.canRefresh?.(account.id) === false;
        const resetAt = this.quotaResetAt(account);
        const lastReadOnlyAttempt = isReadOnly
          ? (this.readOnlyAttemptAt.get(account.id) ?? -Infinity)
          : -Infinity;
        const checkedAt = Math.max(account.rateLimits.updatedAt ?? now, lastReadOnlyAttempt);
        let at =
          resetAt !== undefined && resetAt > now
            ? resetAt
            : account.rateLimits.refreshError
              ? now + POLL_MS
              : resetAt !== undefined && resetAt > checkedAt
                ? resetAt
                : checkedAt + POLL_MS;
        const slot = this.warmSchedule.get(account.id);
        if (
          !this.warming &&
          this.warmArmed &&
          this.registry.warmLimits &&
          slot &&
          this.options.canWarm?.(account.id) !== false
        ) {
          const retryAt = (this.warmAttempts.get(account.id)?.at ?? -Infinity) + WARM_RETRY_MS;
          at = Math.min(at, Math.max(slot.at, retryAt, now));
        }
        return { id: account.id, at };
      });
    if (!scheduled.length) return;
    const at = Math.min(...scheduled.map((entry) => entry.at));
    const due = scheduled.filter((entry) => entry.at <= at).map((entry) => entry.id);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.now() < at) this.schedulePoll();
        else void this.pollAccounts(due).catch(() => undefined);
      },
      Math.max(0, Math.min(at - now, 2_147_000_000)),
    );
    this.timer.unref?.();
  }

  private async pollAccounts(accountIds?: string[]): Promise<void> {
    await this.initialize();
    if (this.closed) return;
    const now = this.now();
    const accounts = this.registry.accounts.filter(
      (account) =>
        (!accountIds || accountIds.includes(account.id)) &&
        account.authenticated &&
        account.proxyConfigured &&
        !account.rateLimits.refreshing &&
        (this.quotaResetAt(account) ?? 0) <= now,
    );
    try {
      await Promise.all(accounts.map((account) => this.refreshAccount(account)));
      if (this.warmArmed && this.registry.warmLimits) {
        await this.warmAccounts(accounts);
      }
      await this.preferEarlierReset();
    } finally {
      this.schedulePoll();
    }
  }

  async refresh(accountId?: string, options?: { manual?: boolean }): Promise<GeminiAccountsStatus> {
    await this.initialize();
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "Сервис аккаунтов Gemini завершает работу.", 503);
    }
    const accounts = accountId ? [this.findAccount(accountId)] : [...this.registry.accounts];
    await Promise.all(accounts.map((account) => this.refreshAccount(account, options)));
    if (this.warmArmed && this.registry.warmLimits) {
      await this.warmAccounts(accounts);
    }
    await this.preferEarlierReset();
    return this.status();
  }

  private refreshAccount(account: SavedAccount, options: { manual?: boolean } = {}): Promise<void> {
    const manual = options.manual === true;
    const pending = this.refreshes.get(account.id);
    if (pending) {
      if (manual) pending.manual = true;
      return pending.promise;
    }
    if (this.warming && account.rateLimits.refreshing) return this.warming;
    if (!account.authenticated || account.connectionError === AUTH_EXPIRED) {
      return Promise.resolve();
    }
    if (!account.proxyConfigured) {
      account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
      this.emitChanged();
      return Promise.resolve();
    }

    const readOnly = this.options.canRefresh?.(account.id) === false;
    const initialCredentialPath = account.credentialPath;
    const initialProxyUrl = account.proxy?.url ?? null;
    const fingerprint = proxyFingerprint(account);
    const unchanged = () =>
      !this.closed &&
      this.registry.accounts.includes(account) &&
      account.authenticated &&
      account.connectionError !== AUTH_EXPIRED &&
      proxyFingerprint(account) === fingerprint;

    if (readOnly) {
      if (!this.options.readUsageReadOnly && this.options.readUsage) {
        if (!manual) return Promise.resolve();
        return this.edit(async () => {
          if (!unchanged()) return;
          account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
          await this.save();
          this.emitChanged();
        });
      }

      const entry = { manual, promise: Promise.resolve() };
      let startedRefreshing = false;
      if (this.options.readUsageReadOnly) {
        startedRefreshing = true;
        account.rateLimits = { ...account.rateLimits, refreshing: true, refreshError: false };
        this.emitChanged();
      }

      entry.promise = (async () => {
        let shouldPersist = startedRefreshing;
        try {
          let snapshot: StoredOAuthFile | undefined;
          if (!this.options.readUsageReadOnly) {
            const loaded = await this.loadReadOnlyOAuthSnapshot(account);
            if (!unchanged()) return;
            if (!loaded) {
              this.readOnlyAttemptAt.set(account.id, this.now());
              if (entry.manual) {
                account.rateLimits = {
                  ...account.rateLimits,
                  refreshing: false,
                  refreshError: true,
                };
                shouldPersist = true;
              }
              return;
            }
            snapshot = loaded;
            startedRefreshing = true;
            shouldPersist = true;
            account.rateLimits = { ...account.rateLimits, refreshing: true, refreshError: false };
            this.emitChanged();
          }

          const usage = await this.readUsageReadOnlyForAccount(account, snapshot);
          if (!unchanged()) return;
          if (!usage) {
            this.readOnlyAttemptAt.set(account.id, this.now());
            account.rateLimits = {
              ...account.rateLimits,
              refreshing: false,
              refreshError: entry.manual,
            };
            return;
          }
          this.readOnlyAttemptAt.delete(account.id);
          this.applyUsage(account, usage);
          if (!account.email) {
            await this.populateAccountProfile(account).catch(() => undefined);
          }
        } catch {
          if (!unchanged()) return;
          this.readOnlyAttemptAt.set(account.id, this.now());
          account.rateLimits = {
            ...account.rateLimits,
            refreshing: false,
            refreshError: entry.manual,
          };
        } finally {
          if (account.rateLimits.refreshing) {
            account.rateLimits = { ...account.rateLimits, refreshing: false };
          }
          if (shouldPersist) {
            await this.edit(async () => {
              await this.save();
              this.emitChanged();
            });
          }
        }
      })().finally(() => {
        if (this.refreshes.get(account.id) === entry) {
          this.refreshes.delete(account.id);
        }
      });
      this.refreshes.set(account.id, entry);
      return entry.promise;
    }

    this.readOnlyAttemptAt.delete(account.id);
    account.rateLimits = { ...account.rateLimits, refreshing: true, refreshError: false };
    this.emitChanged();

    const entry = { manual, promise: Promise.resolve() };
    entry.promise = (async () => {
      try {
        const usage = await this.readUsageForAccount(account);
        if (!unchanged()) return;
        this.applyUsage(account, usage);
        if (!account.email) {
          await this.populateAccountProfile(account).catch(() => undefined);
        }
      } catch (error) {
        if (!unchanged()) return;
        if (isGeminiAuthError(error)) {
          const outcome = await this.handleAuthError(account.id, {
            credentialPath: initialCredentialPath,
            error,
          });
          if (outcome === "recovered") {
            if (
              this.closed ||
              !this.registry.accounts.includes(account) ||
              !account.authenticated ||
              account.connectionError === AUTH_EXPIRED ||
              (account.proxy?.url ?? null) !== initialProxyUrl
            ) {
              return;
            }
            const retryFingerprint = proxyFingerprint(account);
            const stillRecovered = () =>
              !this.closed &&
              this.registry.accounts.includes(account) &&
              account.authenticated &&
              account.connectionError !== AUTH_EXPIRED &&
              proxyFingerprint(account) === retryFingerprint;
            try {
              const usage = await this.readUsageForAccount(account);
              if (!stillRecovered()) return;
              this.applyUsage(account, usage);
              if (!account.email) {
                await this.populateAccountProfile(account).catch(() => undefined);
              }
            } catch (retryError) {
              if (!stillRecovered()) return;
              if (isTerminalGeminiOAuthError(retryError)) {
                await this.markAccountAuthExpired(account.id, account.credentialPath);
              } else {
                account.rateLimits = {
                  ...account.rateLimits,
                  refreshing: false,
                  refreshError: true,
                };
                account.connectionError = TRANSIENT_REFRESH_ERROR;
              }
            }
          } else if (
            outcome === "transient" &&
            !this.closed &&
            this.registry.accounts.includes(account) &&
            account.authenticated &&
            account.connectionError !== AUTH_EXPIRED
          ) {
            account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
            account.connectionError = TRANSIENT_REFRESH_ERROR;
          }
        } else {
          account.rateLimits = { ...account.rateLimits, refreshing: false, refreshError: true };
          account.connectionError = TRANSIENT_REFRESH_ERROR;
        }
      } finally {
        if (account.rateLimits.refreshing) {
          account.rateLimits = { ...account.rateLimits, refreshing: false };
        }
        await this.edit(async () => {
          await this.save();
          this.emitChanged();
        });
      }
    })().finally(() => {
      if (this.refreshes.get(account.id) === entry) {
        this.refreshes.delete(account.id);
      }
    });
    this.refreshes.set(account.id, entry);
    return entry.promise;
  }

  private resolveSavedAccount(accountId?: string): SavedAccount | null {
    return accountId
      ? (this.registry.accounts.find((a) => a.id === accountId) ??
          this.retired.get(accountId) ??
          null)
      : this.currentAccount();
  }

  private async inspectReadOnlyOAuthSnapshot(
    account: SavedAccount,
    expirySkewMs = READ_ONLY_USAGE_EXPIRY_SKEW_MS,
  ): Promise<
    | {
        ok: true;
        snapshot: StoredOAuthFile;
        tokenFingerprint: string;
        tokenExpiryMs: number | null;
      }
    | { ok: false; reason: "missing_snapshot" | "expired_snapshot" }
  > {
    const credPath = account.credentialPath ?? nativeCredentialPath(this.config.nativeDir);
    const stored = await readStoredOAuthSnapshot(credPath);
    if (!stored) return { ok: false, reason: "missing_snapshot" };
    const sanitized = sanitizeReadOnlyOAuthSnapshot(stored);
    if (!sanitized) return { ok: false, reason: "missing_snapshot" };
    const accessToken = sanitized.token?.access_token;
    if (!accessToken) return { ok: false, reason: "missing_snapshot" };
    const expiryMs = parseTokenExpiryMs(sanitized.token);
    if (expiryMs !== null && expiryMs <= this.now() + expirySkewMs) {
      return { ok: false, reason: "expired_snapshot" };
    }
    const tokenFingerprint = createHash("sha256").update(accessToken).digest("hex").slice(0, 16);
    return { ok: true, snapshot: sanitized, tokenFingerprint, tokenExpiryMs: expiryMs };
  }

  private async loadReadOnlyOAuthSnapshot(account: SavedAccount): Promise<StoredOAuthFile | null> {
    const result = await this.inspectReadOnlyOAuthSnapshot(account, READ_ONLY_USAGE_EXPIRY_SKEW_MS);
    return result.ok ? result.snapshot : null;
  }

  async readOnlySnapshotKey(
    accountId?: string,
    expirySkewMs = READ_ONLY_USAGE_EXPIRY_SKEW_MS,
  ): Promise<ReadOnlySnapshotKeyResult> {
    await this.initialize();
    if (this.closed) return { ok: false, reason: "closed" };
    const account = this.resolveSavedAccount(accountId);
    if (!account) return { ok: false, reason: "no_account" };
    if (!account.proxyConfigured) return { ok: false, reason: "proxy_unconfigured" };
    if (!account.authenticated) return { ok: false, reason: "unauthenticated" };
    const inspected = await this.inspectReadOnlyOAuthSnapshot(account, expirySkewMs);
    if (!inspected.ok) return inspected;
    return {
      ok: true,
      accountId: account.id,
      fingerprint: proxyFingerprint(account),
      tokenFingerprint: inspected.tokenFingerprint,
      tokenExpiryMs: inspected.tokenExpiryMs,
    };
  }

  async openReadOnlyConnection(
    accountId?: string,
    options: { prefix?: string; expirySkewMs?: number } = {},
  ): Promise<ReadOnlyConnectionResult> {
    await this.initialize();
    if (this.closed) return { ok: false, reason: "closed" };
    const account = this.resolveSavedAccount(accountId);
    if (!account) return { ok: false, reason: "no_account" };
    if (!account.proxyConfigured) return { ok: false, reason: "proxy_unconfigured" };
    if (!account.authenticated) return { ok: false, reason: "unauthenticated" };
    const fingerprint = proxyFingerprint(account);
    const inspected = await this.inspectReadOnlyOAuthSnapshot(
      account,
      options.expirySkewMs ?? READ_ONLY_USAGE_EXPIRY_SKEW_MS,
    );
    if (!inspected.ok) return inspected;

    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const tempNativeDir = await mkdtemp(
      join(this.config.stateDir, options.prefix ?? "title-readonly-"),
    );
    let raw: Awaited<ReturnType<typeof nativeConnection>> | undefined;
    try {
      await writeJsonAtomic(nativeCredentialPath(tempNativeDir), inspected.snapshot);
      raw = await nativeConnection(
        account.proxy,
        { agyBin: this.config.agyBin, nativeDir: tempNativeDir },
        undefined,
        {
          isolateNetwork: false,
          disableDbus: true,
          routeMode: "google-only",
        },
      );
      if (this.closed || proxyFingerprint(account) !== fingerprint) {
        await raw.close().catch(() => undefined);
        await rm(tempNativeDir, { recursive: true, force: true }).catch(() => undefined);
        return { ok: false, reason: "config_changed" };
      }
    } catch (error) {
      await raw?.close().catch(() => undefined);
      await rm(tempNativeDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= (async () => {
        this.readOnlyConnections.delete(close);
        try {
          await raw!.close().catch(() => undefined);
        } finally {
          await rm(tempNativeDir, { recursive: true, force: true }).catch(() => undefined);
        }
      })());
    this.readOnlyConnections.add(close);
    return {
      ok: true,
      connection: {
        accountId: account.id,
        fingerprint,
        tokenFingerprint: inspected.tokenFingerprint,
        tokenExpiryMs: inspected.tokenExpiryMs,
        native: raw.native,
        env: {
          ...raw.env,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        },
        close,
      },
    };
  }

  private async readUsageReadOnlyForAccount(
    account: SavedAccount,
    preloadedSnapshot?: StoredOAuthFile,
  ): Promise<GeminiUsageDetails | null> {
    const profile: GeminiAccountProfile = {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };
    if (this.options.readUsageReadOnly) {
      return this.options.readUsageReadOnly(profile);
    }
    if (this.options.readUsage) {
      return null;
    }
    const snapshot = preloadedSnapshot ?? (await this.loadReadOnlyOAuthSnapshot(account));
    if (!snapshot) return null;

    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const tempNativeDir = await mkdtemp(join(this.config.stateDir, "usage-readonly-"));
    let connection: Awaited<ReturnType<typeof nativeConnection>> | undefined;
    try {
      await writeJsonAtomic(nativeCredentialPath(tempNativeDir), snapshot);
      connection = await nativeConnection(
        account.proxy,
        { agyBin: this.config.agyBin, nativeDir: tempNativeDir },
        undefined,
        {
          isolateNetwork: false,
          disableDbus: true,
          routeMode: "google-only",
        },
      );
      return await readGeminiUsageDetailed(connection.native, {
        ...connection.env,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
      });
    } finally {
      await connection?.close().catch(() => undefined);
      await rm(tempNativeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async readUsageForAccount(account: SavedAccount): Promise<GeminiUsageDetails> {
    await this.options.beforeOrdinaryCli?.(account.id);
    const profile: GeminiAccountProfile = {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };
    if (this.options.readUsage) {
      return this.options.readUsage(profile);
    }
    const connection = await this.openAccountConnection(account);
    try {
      return await readGeminiUsageDetailed(connection.native, connection.env);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  private async populateAccountProfile(
    account: SavedAccount,
    existingProxyUrl?: string | null,
  ): Promise<void> {
    const credPath = account.credentialPath ?? nativeCredentialPath(this.config.nativeDir);
    const stored = await readJson<StoredOAuthFile>(credPath).catch(() => undefined);
    const inline = extractInlineProfile(stored);
    if (inline.email) account.email = inline.email;
    if (inline.subject) account.subject = inline.subject;
    if (inline.plan && !account.plan) account.plan = inline.plan;
    if (account.email) return;

    const profile: GeminiAccountProfile = {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };

    if (this.options.readProfile) {
      const fetched = await this.options.readProfile(profile, stored, existingProxyUrl ?? null);
      if (fetched.email) account.email = fetched.email;
      if (fetched.subject) account.subject = fetched.subject;
      if (fetched.plan && !account.plan) account.plan = fetched.plan;
      return;
    }

    const accessToken = stored?.token?.access_token;
    if (!accessToken) return;
    if (existingProxyUrl !== undefined) {
      const info = await readGoogleUserInfo(accessToken, existingProxyUrl);
      if (info.email) account.email = info.email;
      if (info.subject) account.subject = info.subject;
      return;
    }
    const conn = await this.openAccountConnection(account);
    try {
      const info = await readGoogleUserInfo(accessToken, conn.proxyUrl);
      if (info.email) account.email = info.email;
      if (info.subject) account.subject = info.subject;
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  private applyUsage(account: SavedAccount, usage: GeminiUsageDetails): void {
    const { modelLimits, plan, ...limits } = usage;
    account.rateLimits = {
      limits,
      updatedAt: this.now(),
      refreshing: false,
      refreshError: false,
    };
    account.modelLimits = modelLimits;
    if (plan) account.plan = plan;
    account.connectionError = null;
  }

  private async warmAccounts(refreshed: SavedAccount[]): Promise<void> {
    if (this.warming) {
      await this.warming;
      return;
    }
    const operation = (async () => {
      this.planWarmups();
      const ordered = [...refreshed].sort(
        (a, b) =>
          (this.warmSchedule.get(a.id)?.at ?? Infinity) -
          (this.warmSchedule.get(b.id)?.at ?? Infinity),
      );
      for (const account of ordered) {
        if (this.closed || !this.registry.warmLimits || !this.warmArmed) return;
        const slot = this.warmSchedule.get(account.id);
        const now = this.now();
        if (
          !slot ||
          slot.at > now ||
          account.rateLimits.refreshing ||
          account.rateLimits.refreshError ||
          !account.authenticated ||
          !account.proxyConfigured ||
          this.options.canWarm?.(account.id) === false ||
          now - (this.warmAttempts.get(account.id)?.at ?? -Infinity) < WARM_RETRY_MS
        ) {
          continue;
        }
        const limits = account.rateLimits.limits;
        if (!limits?.secondary || limits.secondary.usedPercent >= 100) continue;
        if (!isFiveHourWindowIdle(limits.primary, now, this.warmAttempts.get(account.id))) continue;

        const initialCredentialPath = account.credentialPath;
        const fingerprint = proxyFingerprint(account);
        const attempt = { at: now, succeeded: false };
        this.warmAttempts.set(account.id, attempt);
        account.rateLimits.refreshing = true;
        this.emitChanged();

        try {
          const canProceed = () =>
            !this.closed &&
            this.registry.warmLimits &&
            this.warmArmed &&
            this.registry.accounts.includes(account) &&
            account.authenticated &&
            account.connectionError !== AUTH_EXPIRED &&
            proxyFingerprint(account) === fingerprint &&
            this.options.canWarm?.(account.id) !== false;

          if (!canProceed()) continue;
          await this.options.beforeOrdinaryCli?.(account.id);
          if (!canProceed()) continue;
          const profile: GeminiAccountProfile = {
            id: account.id,
            email: account.email,
            plan: account.plan,
            proxy: account.proxy,
            credentialPath: account.credentialPath,
            ...(account.legacy ? { legacy: true } : {}),
          };
          if (this.options.warmAccount) {
            await this.options.warmAccount(profile);
          } else {
            const conn = await this.openAccountConnection(account);
            try {
              if (!canProceed()) continue;
              await runOneShotAcpPrompt(conn.native, conn.env, {
                prompt: "Reply with OK only. Do not use tools or change any files.",
                model: this.options.warmupModel?.(),
                timeoutMs: 30_000,
              });
            } finally {
              await conn.close().catch(() => undefined);
            }
          }
          attempt.succeeded = true;
          this.planWarmups();
          const warmedUsage = await this.readUsageForAccount(account).catch(() => undefined);
          if (warmedUsage && canProceed()) {
            this.applyUsage(account, warmedUsage);
            this.planWarmups();
          }
        } catch (error) {
          if (isGeminiAuthError(error) && proxyFingerprint(account) === fingerprint) {
            await this.handleAuthError(account.id, {
              credentialPath: initialCredentialPath,
              error,
            });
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

  private async preferEarlierReset(): Promise<void> {
    if (!this.registry.autoSwitch || this.closed) return;
    const now = this.now();
    const usable = this.registry.accounts
      .filter((account) => this.eligible(account))
      .sort((a, b) => this.spendFirst(a, b));
    const next = usable[0];
    if (!next) return;
    const expectedCurrentId = this.registry.currentAccountId;
    if (next.id === expectedCurrentId) return;
    const current = usable.find((account) => account.id === expectedCurrentId);
    if (current) {
      const leavingReserve = Boolean(current.reserve) && !next.reserve;
      if (!leavingReserve) {
        const currentReset = effectiveFiveHourReset(
          current.rateLimits.limits?.primary,
          now,
          this.warmAttempts.get(current.id),
        );
        const nextReset = effectiveFiveHourReset(
          next.rateLimits.limits?.primary,
          now,
          this.warmAttempts.get(next.id),
        );
        if (nextReset >= currentReset) return;
      }
    }
    await this.edit(async () => {
      if (
        !this.registry.autoSwitch ||
        !this.registry.accounts.includes(next) ||
        (current && this.registry.currentAccountId !== current.id)
      ) {
        return;
      }
      this.registry.currentAccountId = next.id;
      await this.save();
      this.emitChanged();
    });
  }

  async confirmQuotaExhausted(
    id: string,
    model?: string | null,
  ): Promise<{ exhausted: boolean; authFailed: boolean; resetAt?: number }> {
    await this.initialize();
    if (!this.registry.accounts.some((account) => account.id === id)) {
      return { exhausted: false, authFailed: false };
    }
    try {
      await this.refresh(id);
    } catch (error) {
      if (error instanceof GeminiAccountError && error.code === "not_found") {
        return { exhausted: false, authFailed: false };
      }
      throw error;
    }
    const account = this.registry.accounts.find((account) => account.id === id);
    if (!account) return { exhausted: false, authFailed: false };
    if (!account.authenticated || account.connectionError === AUTH_EXPIRED) {
      return { exhausted: false, authFailed: true };
    }
    const now = this.now();
    const state = account.rateLimits;
    if (state.refreshError) return { exhausted: false, authFailed: false };
    const relevant: Array<CodexRateLimitWindow | null | undefined> = [
      state.limits?.primary,
      state.limits?.secondary,
      ...(isThirdPartyModel(model)
        ? [account.modelLimits?.["3p"]?.primary, account.modelLimits?.["3p"]?.secondary]
        : []),
    ];
    const exhaustedWindows = relevant.filter((window) => isWindowExhausted(window, now));
    if (!exhaustedWindows.length) return { exhausted: false, authFailed: false };
    const resets = exhaustedWindows
      .map((w) => w?.resetsAt)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    return {
      exhausted: true,
      authFailed: false,
      ...(resets.length ? { resetAt: Math.max(...resets) } : {}),
    };
  }

  private async markAccountAuthExpired(
    id: string,
    expectedCredentialPath?: string | null,
  ): Promise<boolean> {
    return this.edit(async () => {
      const account = this.registry.accounts.find((item) => item.id === id);
      if (!account) return false;
      if (
        expectedCredentialPath !== undefined &&
        account.credentialPath !== expectedCredentialPath
      ) {
        return false;
      }
      if (!account.authenticated && account.connectionError === AUTH_EXPIRED) {
        return true;
      }
      account.authenticated = false;
      account.connectionError = AUTH_EXPIRED;
      account.rateLimits = unknownLimits();
      account.modelLimits = undefined;
      if (this.registry.autoSwitch && this.registry.currentAccountId === id) {
        const next = this.registry.accounts
          .filter((item) => this.eligible(item))
          .sort((a, b) => this.spendFirst(a, b))[0];
        if (next) this.registry.currentAccountId = next.id;
      }
      await this.save();
      this.emitChanged();
      return true;
    });
  }

  private async markAccountTransientError(
    id: string,
    expectedCredentialPath: string | null,
  ): Promise<void> {
    await this.edit(async () => {
      const account = this.registry.accounts.find((item) => item.id === id);
      if (
        !account ||
        account.credentialPath !== expectedCredentialPath ||
        !account.authenticated ||
        account.connectionError === AUTH_EXPIRED
      ) {
        return;
      }
      account.rateLimits = { ...account.rateLimits, refreshError: true };
      account.connectionError = TRANSIENT_REFRESH_ERROR;
      await this.save();
      this.emitChanged();
    });
  }

  private async commitRecoveredCredential(
    id: string,
    expectedCredentialPath: string | null,
    credential: StoredOAuthFile,
  ): Promise<GeminiAuthRecoveryOutcome> {
    return this.edit(async () => {
      const account = this.registry.accounts.find((item) => item.id === id);
      if (!account) return "invalidated";
      if (account.credentialPath !== expectedCredentialPath) {
        return account.authenticated && account.connectionError !== AUTH_EXPIRED
          ? "recovered"
          : "invalidated";
      }
      if (!account.authenticated || account.connectionError === AUTH_EXPIRED) {
        return "invalidated";
      }
      const inline = extractInlineProfile(credential);
      if (!account.email && inline.email) account.email = inline.email;
      if (!account.subject && inline.subject) account.subject = inline.subject;
      if (!account.plan && inline.plan) account.plan = inline.plan;

      if (account.credentialPath !== null) {
        const credentialId = randomUUID();
        const nextCredentialPath = this.credentialPathFor(account.id, credentialId);
        await mkdir(dirname(nextCredentialPath), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(nextCredentialPath, credential);
        account.credentialPath = nextCredentialPath;
        account.legacy = false;
      } else {
        await writeJsonInPlace(nativeCredentialPath(this.config.nativeDir), credential);
      }

      account.connectionError = null;
      account.rateLimits = { ...account.rateLimits, refreshError: false };
      const nextFingerprint = proxyFingerprint(account);
      const stale = [...(this.connections.get(account.id) ?? [])].filter(
        (conn) => expectedCredentialPath === null || conn.fingerprint !== nextFingerprint,
      );
      await Promise.all(stale.map((conn) => conn.close().catch(() => undefined)));
      await this.save();
      this.emitChanged();
      return "recovered";
    });
  }

  private async runWithAccountCredentialSerialization<T>(
    account: SavedAccount,
    action: () => Promise<T>,
  ): Promise<T> {
    const runLocked = async () => {
      if (!this.config.rootWorkingAcp) return action();
      const previous = rootAcpCredential(this.config, account.id, account.credentialPath);
      if (
        !previous ||
        !(await access(previous.path).then(
          () => true,
          () => false,
        ))
      ) {
        return action();
      }
      return withNativeCredentialLock(previous.path, action);
    };
    if (!this.options.replaceCredential) return runLocked();
    return this.options.replaceCredential(account.id, runLocked);
  }

  private async verifyAndRefreshStoredToken(
    account: SavedAccount,
    stored: StoredOAuthFile,
  ): Promise<GeminiTokenRefreshResult> {
    const refreshToken =
      typeof stored.token?.refresh_token === "string" ? stored.token.refresh_token.trim() : "";
    if (!refreshToken) return { status: "invalidated" };

    const profile: GeminiAccountProfile = {
      id: account.id,
      email: account.email,
      plan: account.plan,
      proxy: account.proxy,
      credentialPath: account.credentialPath,
      ...(account.legacy ? { legacy: true } : {}),
    };

    if (this.options.refreshAccountToken) {
      try {
        const result = await this.options.refreshAccountToken(profile, stored);
        if (result.status === "recovered") {
          const merged = mergeRefreshedCredential(stored, result.credential);
          return merged ? { status: "recovered", credential: merged } : { status: "transient" };
        }
        return result;
      } catch (error) {
        return isTerminalGeminiOAuthError(error)
          ? { status: "invalidated" }
          : { status: "transient" };
      }
    }

    // Legacy mock tests stub importRefreshToken via verifyToken without a real agy binary.
    if (this.options.verifyToken) {
      return { status: "invalidated" };
    }

    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(this.config.stateDir, "token-refresh-"));
    const credFile = join(directory, "credential");
    const tempNativeDir = join(directory, "native");
    const nativeCfg: NativeConfig = {
      agyBin: this.config.agyBin,
      nativeDir: tempNativeDir,
    };
    let conn: Awaited<ReturnType<typeof nativeConnection>> | undefined;
    try {
      await writeJsonAtomic(credFile, {
        auth_method: stored.auth_method ?? "consumer",
        token: {
          refresh_token: refreshToken,
          expiry: "1970-01-01T00:00:00Z",
        },
      });
      conn = await nativeConnection(account.proxy, nativeCfg, credFile, {
        isolateNetwork: Boolean(account.proxy),
        disableDbus: true,
        routeMode: "all",
      });
      let modelsOutput = "";
      try {
        await readGeminiModels(
          conn.native,
          { ...conn.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null" },
          undefined,
          undefined,
          { refreshToken, proxy: account.proxy },
        );
      } catch (error) {
        if (error instanceof GeminiModelsDiagnosticError) {
          modelsOutput = error.details;
        } else if (error instanceof Error) {
          modelsOutput = error.message;
        }
      }

      const refreshed = await readJson<StoredOAuthFile>(credFile).catch(() => undefined);
      let merged = refreshed ? mergeRefreshedCredential(stored, refreshed) : null;
      if (!merged) {
        const nativeFile = nativeCredentialPath(conn.native.nativeDir);
        if (nativeFile !== credFile) {
          const fallback = await readJson<StoredOAuthFile>(nativeFile).catch(() => undefined);
          if (fallback) merged = mergeRefreshedCredential(stored, fallback);
        }
      }
      if (merged) {
        return { status: "recovered", credential: merged };
      }
      if (
        isTerminalGeminiOAuthError(modelsOutput) ||
        (await hasTerminalOAuthErrorInLogs([conn.native.nativeDir, tempNativeDir]))
      ) {
        return { status: "invalidated" };
      }
      return { status: "transient" };
    } catch (error) {
      if (
        isTerminalGeminiOAuthError(error) ||
        (await hasTerminalOAuthErrorInLogs([
          conn?.native.nativeDir ?? tempNativeDir,
          tempNativeDir,
        ]))
      ) {
        return { status: "invalidated" };
      }
      return { status: "transient" };
    } finally {
      await conn?.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async handleAuthError(
    id: string,
    options?: {
      credentialPath?: string | null;
      error?: unknown;
      terminal?: boolean;
    },
  ): Promise<GeminiAuthRecoveryOutcome> {
    if (this.closed) return "transient";
    const account = this.registry.accounts.find((item) => item.id === id);
    if (!account) return "invalidated";
    const expectedCredentialPath =
      options && "credentialPath" in options && options.credentialPath !== undefined
        ? options.credentialPath
        : account.credentialPath;
    if (account.credentialPath !== expectedCredentialPath) {
      return account.authenticated && account.connectionError !== AUTH_EXPIRED
        ? "recovered"
        : "invalidated";
    }
    if (!account.authenticated || account.connectionError === AUTH_EXPIRED) {
      return "invalidated";
    }
    if (this.isAccountLoggingIn(account.id) || !account.proxyConfigured) {
      await this.markAccountTransientError(account.id, expectedCredentialPath);
      return "transient";
    }
    if (options?.terminal || isTerminalGeminiOAuthError(options?.error)) {
      const expired = await this.markAccountAuthExpired(account.id, expectedCredentialPath);
      if (expired) return "invalidated";
      const latest = this.registry.accounts.find((item) => item.id === id);
      return latest?.authenticated && latest.connectionError !== AUTH_EXPIRED
        ? "recovered"
        : "invalidated";
    }

    const inFlight = this.authVerifications.get(id);
    if (inFlight && inFlight.credentialPath === expectedCredentialPath) {
      return inFlight.promise;
    }

    if (
      this.options.canRefresh?.(account.id) === false ||
      this.options.canWarm?.(account.id) === false
    ) {
      await this.markAccountTransientError(account.id, expectedCredentialPath);
      return "transient";
    }

    const verification = (async (): Promise<GeminiAuthRecoveryOutcome> => {
      try {
        return await this.runWithAccountCredentialSerialization(account, async () => {
          if (this.closed) return "transient";
          const current = this.registry.accounts.find((item) => item.id === id);
          if (!current) return "invalidated";
          if (current.credentialPath !== expectedCredentialPath) {
            return current.authenticated && current.connectionError !== AUTH_EXPIRED
              ? "recovered"
              : "invalidated";
          }
          if (!current.authenticated || current.connectionError === AUTH_EXPIRED) {
            return "invalidated";
          }
          if (this.isAccountLoggingIn(current.id) || !current.proxyConfigured) {
            await this.markAccountTransientError(current.id, expectedCredentialPath);
            return "transient";
          }

          const credPath = current.credentialPath ?? nativeCredentialPath(this.config.nativeDir);
          const stored = await readJson<StoredOAuthFile>(credPath).catch(() => undefined);
          const refreshToken =
            typeof stored?.token?.refresh_token === "string"
              ? stored.token.refresh_token.trim()
              : "";
          if (!stored || !refreshToken) {
            const expired = await this.markAccountAuthExpired(current.id, expectedCredentialPath);
            if (expired) return "invalidated";
            const latest = this.registry.accounts.find((item) => item.id === id);
            return latest?.authenticated && latest.connectionError !== AUTH_EXPIRED
              ? "recovered"
              : "invalidated";
          }

          const result = await this.verifyAndRefreshStoredToken(current, stored);
          if (this.closed) return "transient";
          if (result.status === "recovered") {
            return await this.commitRecoveredCredential(
              current.id,
              expectedCredentialPath,
              result.credential,
            );
          }
          if (result.status === "invalidated") {
            const expired = await this.markAccountAuthExpired(current.id, expectedCredentialPath);
            if (expired) return "invalidated";
            const latest = this.registry.accounts.find((item) => item.id === id);
            return latest?.authenticated && latest.connectionError !== AUTH_EXPIRED
              ? "recovered"
              : "invalidated";
          }
          await this.markAccountTransientError(current.id, expectedCredentialPath);
          return "transient";
        });
      } catch {
        await this.markAccountTransientError(id, expectedCredentialPath);
        return "transient";
      }
    })().finally(() => {
      if (this.authVerifications.get(id)?.promise === verification) {
        this.authVerifications.delete(id);
      }
    });
    this.authVerifications.set(id, {
      credentialPath: expectedCredentialPath,
      promise: verification,
    });
    return verification;
  }

  async invalidateAuth(
    id: string,
    options?: {
      credentialPath?: string | null;
      error?: unknown;
      terminal?: boolean;
    },
  ): Promise<GeminiAuthRecoveryOutcome> {
    await this.initialize();
    return this.handleAuthError(id, options);
  }

  async rotate(
    failedAccountId?: string,
    model?: string | null,
    options: { refresh?: boolean } = {},
  ): Promise<GeminiAccountProfile | null> {
    await this.initialize();
    const operation = this.rotation
      .catch(() => undefined)
      .then(async (): Promise<GeminiAccountProfile | null> => {
        if (!this.registry.autoSwitch || this.closed) return null;
        if (options.refresh !== false) {
          const targets = this.registry.accounts.filter(
            (account) =>
              !(
                failedAccountId &&
                account.id === failedAccountId &&
                account.rateLimits.refreshError
              ),
          );
          await Promise.all(targets.map((account) => this.refreshAccount(account)));
          if (this.warmArmed && this.registry.warmLimits) {
            await this.warmAccounts(targets);
          }
          await this.preferEarlierReset();
        }
        if (!this.registry.autoSwitch || this.closed) return null;
        const eligible = this.registry.accounts.filter((account) => this.eligible(account, model));
        const current = eligible.find((account) => account.id === this.registry.currentAccountId);
        const candidates = eligible
          .filter((account) => account.id !== failedAccountId)
          .sort((a, b) => this.spendFirst(a, b));
        if (
          failedAccountId &&
          this.registry.currentAccountId !== failedAccountId &&
          current &&
          (!current.reserve || Boolean(candidates[0]?.reserve))
        ) {
          return this.profileFor(current.id);
        }
        const next = candidates[0];
        if (!next) return null;
        await this.edit(async () => {
          this.registry.currentAccountId = next.id;
          await this.save();
          this.emitChanged();
        });
        return this.profileFor(next.id);
      });
    this.rotation = operation;
    return operation;
  }

  async setAutoSwitch(enabled: boolean): Promise<GeminiAccountsStatus> {
    await this.initialize();
    if (typeof enabled !== "boolean") {
      throw new GeminiAccountError(
        "invalid_request",
        "autoSwitch должен быть логическим значением.",
      );
    }
    await this.edit(async () => {
      this.registry.autoSwitch = enabled;
      await this.save();
      this.emitChanged();
    });
    if (enabled) await this.preferEarlierReset();
    return this.status();
  }

  async setWarmLimits(enabled: boolean): Promise<GeminiAccountsStatus> {
    await this.initialize();
    if (typeof enabled !== "boolean") {
      throw new GeminiAccountError(
        "invalid_request",
        "warmLimits должен быть логическим значением.",
      );
    }
    const status = await this.edit(async () => {
      this.registry.warmLimits = enabled;
      this.warmArmed = enabled;
      await this.save();
      this.emitChanged();
      return this.status();
    });
    if (enabled && this.options.poll !== false) {
      void this.warmAccounts([...this.registry.accounts]).catch(() => undefined);
    }
    return status;
  }

  async setReserve(id: string, reserve: boolean): Promise<GeminiAccountsStatus> {
    await this.initialize();
    if (typeof reserve !== "boolean") {
      throw new GeminiAccountError("invalid_request", "reserve должен быть логическим значением.");
    }
    await this.edit(async () => {
      const account = this.findAccount(id);
      account.reserve = reserve;
      await this.save();
      this.emitChanged();
    });
    if (this.registry.autoSwitch) await this.preferEarlierReset();
    return this.status();
  }

  async select(id: string): Promise<GeminiAccountsStatus> {
    await this.initialize();
    return this.edit(async () => {
      const account = this.findAccount(id);
      if (!account.authenticated) {
        throw new GeminiAccountError(
          "conflict",
          "Сначала выполните вход в этот аккаунт Google.",
          409,
        );
      }
      if (!account.proxyConfigured) {
        throw new GeminiAccountError(
          "conflict",
          "Сначала настройте подключение для этого аккаунта.",
          409,
        );
      }
      this.registry.currentAccountId = id;
      await this.save();
      this.emitChanged();
      return this.status();
    });
  }

  async updateProxy(id: string, input: ClaudeProxyInput): Promise<GeminiAccountsStatus> {
    let proxy: ParsedClaudeProxy | null;
    try {
      proxy = proxyFromInput(input);
    } catch (error) {
      throw new GeminiAccountError(
        "invalid_request",
        error instanceof Error ? error.message : "Некорректные настройки прокси.",
      );
    }
    await this.initialize();
    if (this.isAccountLoggingIn(id)) {
      throw new GeminiAccountError(
        "conflict",
        "Завершите или отмените вход в аккаунт перед изменением подключения.",
        409,
      );
    }
    await this.disconnectAccount(id);
    const status = await this.edit(async () => {
      const account = this.findAccount(id);
      account.proxy = proxy;
      account.proxyConfigured = true;
      if (account.connectionError !== AUTH_EXPIRED) account.connectionError = null;
      account.rateLimits = unknownLimits();
      account.modelLimits = undefined;
      const nextFingerprint = proxyFingerprint(account);
      const stale = [...(this.connections.get(id) ?? [])].filter(
        (conn) => conn.fingerprint !== nextFingerprint,
      );
      await Promise.all(stale.map((conn) => conn.close().catch(() => undefined)));
      await this.save();
      this.emitChanged();
      return this.status();
    });
    if (this.options.poll !== false) {
      void this.refresh(id).catch(() => undefined);
    }
    return status;
  }

  async remove(id: string): Promise<GeminiAccountsStatus> {
    await this.initialize();
    const cancelled: LoginSession[] = [];
    const status = await this.edit(async () => {
      const account = this.findAccount(id);
      for (const login of this.logins.values()) {
        if (
          login.existingId !== id ||
          ["completed", "failed", "cancelled"].includes(login.status.state)
        ) {
          continue;
        }
        login.status.state = "cancelled";
        login.status.url = null;
        login.finishing = true;
        cancelled.push(login);
      }
      this.registry.accounts = this.registry.accounts.filter((item) => item !== account);
      this.retired.set(account.id, account);
      this.clearConfirmedQuota(account.id);
      this.readOnlyAttemptAt.delete(account.id);
      if (this.registry.currentAccountId === id) {
        this.registry.currentAccountId = fallbackAccount(this.registry.accounts)?.id ?? null;
      }
      await this.save();
      this.emitChanged();
      return this.status();
    });
    await Promise.all(cancelled.map((login) => this.cleanupLogin(login)));
    return status;
  }

  async testProxy(input: ClaudeProxyInput) {
    try {
      return await testGeminiProxyConnection(input);
    } catch (error) {
      throw new GeminiAccountError(
        "invalid_request",
        error instanceof Error ? error.message : "Некорректные настройки прокси.",
      );
    }
  }

  private credentialPathFor(accountId: string, credentialId: string): string {
    return join(this.config.configDir, "accounts", accountId, credentialId);
  }

  private async commitSignedInAccount(params: {
    existingId?: string;
    proxy: ParsedClaudeProxy | null;
    credential: StoredOAuthFile;
    email: string | null;
    subject?: string | null;
    plan?: string | null;
  }): Promise<SavedAccount> {
    const normalizedEmail = params.email?.trim() || null;
    const normalizedSubject = params.subject?.trim() || null;
    return this.edit(async () => {
      const duplicate = normalizedEmail
        ? this.registry.accounts.find(
            (account) =>
              account.email?.toLowerCase() === normalizedEmail.toLowerCase() ||
              (normalizedSubject && account.subject === normalizedSubject),
          )
        : normalizedSubject
          ? this.registry.accounts.find((account) => account.subject === normalizedSubject)
          : undefined;

      const existing = params.existingId
        ? this.registry.accounts.find((account) => account.id === params.existingId)
        : duplicate;

      if (params.existingId && !existing) {
        throw new GeminiAccountError("not_found", "Аккаунт Gemini был удалён во время входа.", 404);
      }
      if (duplicate && existing && duplicate !== existing) {
        throw new GeminiAccountError(
          "conflict",
          "Этот аккаунт Google уже добавлен. Войдите в его карточку.",
          409,
        );
      }

      const commit = async () => {
        const accountId = existing?.id ?? randomUUID();
        const credentialId = randomUUID();
        const credentialPath = this.credentialPathFor(accountId, credentialId);
        await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(credentialPath, params.credential);

        const nextAccount: SavedAccount = {
          id: accountId,
          email: normalizedEmail ?? existing?.email ?? null,
          subject: normalizedSubject ?? existing?.subject ?? null,
          plan: params.plan ?? existing?.plan ?? null,
          authenticated: true,
          proxy: params.proxy,
          proxyConfigured: true,
          credentialPath,
          legacy: false,
          ...(existing?.reserve ? { reserve: true } : {}),
          rateLimits: unknownLimits(),
          connectionError: null,
        };

        if (existing) {
          const index = this.registry.accounts.indexOf(existing);
          this.registry.accounts[index] = nextAccount;
        } else {
          this.registry.accounts.push(nextAccount);
        }
        this.clearConfirmedQuota(accountId);
        this.readOnlyAttemptAt.delete(accountId);

        if (
          !this.registry.currentAccountId ||
          !this.registry.accounts.find((a) => a.id === this.registry.currentAccountId)
            ?.authenticated
        ) {
          this.registry.currentAccountId = nextAccount.id;
        }

        await this.save();
        this.emitChanged();
        return nextAccount;
      };
      if (!existing || !this.options.replaceCredential) return commit();
      const previous = rootAcpCredential(this.config, existing.id, existing.credentialPath);
      return this.options.replaceCredential(existing.id, async () => {
        // An expired or removed old credential cannot have a live native consumer.
        if (
          !this.config.rootWorkingAcp ||
          !previous ||
          !(await access(previous.path).then(
            () => true,
            () => false,
          ))
        )
          return commit();
        return withNativeCredentialLock(previous.path, commit);
      });
    });
  }

  async importRefreshToken(input: ImportGeminiTokenRequest): Promise<GeminiAccountsStatus> {
    await this.initialize();
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "Сервис аккаунтов Gemini завершает работу.", 503);
    }
    if (this.loggingIn) {
      throw new GeminiAccountError("conflict", "Дождитесь завершения текущего входа.", 409);
    }
    const existing = input.accountId ? this.findAccount(input.accountId) : undefined;
    if (!input.proxy && !existing) {
      throw new GeminiAccountError("invalid_request", "Сначала выберите подключение аккаунта.");
    }
    let proxy: ParsedClaudeProxy | null;
    try {
      proxy = input.proxy ? proxyFromInput(input.proxy) : existing!.proxy;
    } catch (error) {
      throw new GeminiAccountError(
        "invalid_request",
        error instanceof Error ? error.message : "Некорректные настройки прокси.",
      );
    }
    const refreshToken = typeof input.refreshToken === "string" ? input.refreshToken.trim() : "";
    if (!refreshToken || refreshToken.length > 4096 || /\s/.test(refreshToken)) {
      throw new GeminiAccountError("invalid_request", "Введите действующий refresh-токен Google.");
    }
    if (!this.options.verifyToken && !this.cliVersion) {
      throw new GeminiAccountError("unavailable", "Antigravity CLI не найден.", 503);
    }

    let credential: StoredOAuthFile;
    let email: string | null;
    let subject: string | null;
    let plan: string | null;

    if (this.options.verifyToken) {
      credential = await this.options.verifyToken(refreshToken, proxy);
      const inline = extractInlineProfile(credential);
      email = inline.email;
      subject = inline.subject;
      plan = inline.plan;
      if (!email && this.options.readProfile) {
        const fetched = await this.options.readProfile(
          { id: existing?.id ?? "pending", email: null, plan: null, proxy, credentialPath: null },
          credential,
          null,
        );
        email = fetched.email;
        subject = fetched.subject ?? subject;
        plan = fetched.plan ?? plan;
      }
    } else {
      await access("/usr/bin/bwrap").catch(() => {
        throw new GeminiAccountError(
          "unavailable",
          "Для входа по токену установите bubblewrap на сервере GeminiNest.",
          503,
        );
      });
      await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(join(this.config.stateDir, "token-login-"));
      const credFile = join(directory, "credential");
      const profile: NativeConfig = {
        agyBin: this.config.agyBin,
        nativeDir: join(directory, "native"),
      };
      let conn: Awaited<ReturnType<typeof nativeConnection>> | undefined;
      try {
        await writeJsonAtomic(credFile, {
          auth_method: "consumer",
          token: { refresh_token: refreshToken, expiry: "1970-01-01T00:00:00Z" },
        });
        conn = await nativeConnection(proxy, profile, credFile, {
          isolateNetwork: Boolean(proxy),
          disableDbus: true,
          routeMode: "all",
        });
        try {
          await readGeminiModels(conn.native, conn.env, undefined, undefined, {
            refreshToken,
            proxy,
          });
        } catch (error) {
          throw new GeminiAccountError(
            "invalid_request",
            "Не удалось войти через выбранное подключение. Проверьте токен и прокси.",
            400,
            error instanceof GeminiModelsDiagnosticError ? error.details : undefined,
          );
        }
        const session = await readJson<StoredOAuthFile>(credFile);
        if (!session?.token?.access_token || !session.token.refresh_token) {
          throw new GeminiAccountError(
            "invalid_request",
            "Antigravity CLI не сохранил сессию Google.",
          );
        }
        credential = session;
        const inline = extractInlineProfile(session);
        email = inline.email;
        subject = inline.subject;
        plan = inline.plan;
        if (!email && session.token.access_token) {
          const userInfo = await readGoogleUserInfo(session.token.access_token, conn.proxyUrl);
          email = userInfo.email;
          subject = userInfo.subject ?? subject;
        }
      } finally {
        await conn?.close().catch(() => undefined);
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const saved = await this.commitSignedInAccount({
      existingId: existing?.id,
      proxy,
      credential,
      email,
      subject,
      plan,
    });
    if (this.options.poll !== false) {
      void this.refresh(saved.id).catch(() => undefined);
    }
    return this.status();
  }

  async startLogin(input: CreateGeminiLoginRequest = {}): Promise<GeminiAccountLoginStatus> {
    await this.initialize();
    if (this.closed) {
      throw new GeminiAccountError("unavailable", "Сервис аккаунтов Gemini завершает работу.", 503);
    }
    const existing = input.accountId ? this.findAccount(input.accountId) : undefined;
    if (!input.proxy && !existing) {
      throw new GeminiAccountError("invalid_request", "Сначала выберите подключение аккаунта.");
    }
    if (this.loggingIn) {
      throw new GeminiAccountError(
        "conflict",
        "Завершите или отмените текущий вход в Google.",
        409,
      );
    }
    let proxy: ParsedClaudeProxy | null;
    try {
      proxy = input.proxy ? proxyFromInput(input.proxy) : existing!.proxy;
    } catch (error) {
      throw new GeminiAccountError(
        "invalid_request",
        error instanceof Error ? error.message : "Некорректные настройки прокси.",
      );
    }

    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const tempDir = await mkdtemp(join(this.config.stateDir, "gemini-login-"));
    const nativeDir = join(tempDir, "native");
    await mkdir(join(nativeDir, "gemininest"), { recursive: true, mode: 0o700 });

    const id = randomUUID();
    const session: LoginSession = {
      status: { id, state: "starting", url: null, accountId: null, error: null },
      existingId: existing?.id,
      proxy,
      tempDir,
      nativeDir,
      output: "",
      bytes: 0,
      finishing: false,
    };
    this.logins.set(id, session);

    try {
      const nativeCfg: NativeConfig = { agyBin: this.config.agyBin, nativeDir };
      session.connection = await nativeConnection(proxy, nativeCfg, undefined, {
        isolateNetwork: Boolean(proxy),
        disableDbus: true,
        routeMode: "all",
      });
      const env: NodeJS.ProcessEnv = {
        ...session.connection.env,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
      };
      const child = spawnNative(
        session.connection.native,
        [...nativeArgs({ nativeDir }), "--login"],
        env,
      );
      session.child = child;

      const consume = (chunk: Buffer) => {
        if (
          session.finishing ||
          ["completed", "failed", "cancelled"].includes(session.status.state)
        ) {
          return;
        }
        session.bytes += chunk.byteLength;
        if (session.bytes > MAX_OUTPUT_BYTES) {
          void this.failLogin(session);
          return;
        }
        session.output = (session.output + chunk.toString("utf8")).slice(-64_000);
        // eslint-disable-next-line no-control-regex
        const match = /https:\/\/accounts\.google\.com\/[^\s\x1b]+/.exec(session.output);
        if (!match || !session.output.includes("press Enter")) return;
        session.status.url = match[0];
        session.status.state = "waitingCode";
        session.output = "";
      };

      child.stdout.on("data", consume);
      child.stderr.on("data", consume);
      child.stdin.on("error", () => undefined);
      child.once("error", () => void this.failLogin(session));
      child.once("close", (code) => {
        session.childClosed = true;
        void this.finishLogin(session, code);
      });
      session.timer = setTimeout(
        () => void this.failLogin(session, "Время входа истекло. Начните вход заново."),
        LOGIN_TIMEOUT_MS,
      );
      session.timer.unref?.();
    } catch {
      await this.failLogin(session);
    }

    return { ...session.status };
  }

  login(id: string): GeminiAccountLoginStatus {
    const session = this.logins.get(id);
    if (!session) throw new GeminiAccountError("not_found", "Запрос входа не найден.", 404);
    return { ...session.status };
  }

  submitCode(id: string, value: string): GeminiAccountLoginStatus {
    const session = this.logins.get(id);
    if (!session) throw new GeminiAccountError("not_found", "Запрос входа не найден.", 404);
    if (session.status.state !== "waitingCode" || !session.child || session.finishing) {
      throw new GeminiAccountError(
        "conflict",
        "Этот запрос входа уже закрыт. Начните вход заново.",
        409,
      );
    }
    const code = value.trim();
    if (!code || code.length > 16_000 || /[\r\n\0]/.test(code)) {
      throw new GeminiAccountError("invalid_request", "Введите код или URL после входа в Google.");
    }
    session.status.state = "checking";
    session.status.url = null;
    session.child.stdin.end(`${code}\n`);
    return { ...session.status };
  }

  async cancelLogin(id: string): Promise<GeminiAccountLoginStatus> {
    const session = this.logins.get(id);
    if (!session) throw new GeminiAccountError("not_found", "Запрос входа не найден.", 404);
    if (!["completed", "failed", "cancelled"].includes(session.status.state)) {
      session.status.state = "cancelled";
      session.status.url = null;
      session.finishing = true;
      await this.cleanupLogin(session);
    }
    return { ...session.status };
  }

  private async finishLogin(session: LoginSession, code: number | null): Promise<void> {
    if (session.finishing) return;
    session.finishing = true;
    if (code !== 0) {
      await this.failLogin(session);
      return;
    }
    session.status.state = "checking";
    try {
      const credPath = nativeCredentialPath(session.nativeDir);
      const stored = await readJson<StoredOAuthFile>(credPath);
      if (!stored?.token?.access_token && !stored?.token?.refresh_token) {
        throw new GeminiAccountError(
          "unavailable",
          "Antigravity CLI не сохранил учётные данные Google.",
          503,
        );
      }
      const inline = extractInlineProfile(stored);
      let email = inline.email;
      let subject = inline.subject;
      let plan = inline.plan;

      if (!email) {
        if (this.options.readProfile) {
          const fetched = await this.options.readProfile(
            {
              id: session.existingId ?? "pending",
              email: null,
              plan: null,
              proxy: session.proxy,
              credentialPath: credPath,
            },
            stored,
            session.connection?.proxyUrl ?? null,
          );
          email = fetched.email;
          subject = fetched.subject ?? subject;
          plan = fetched.plan ?? plan;
        } else if (stored.token?.access_token) {
          const info = await readGoogleUserInfo(
            stored.token.access_token,
            session.connection?.proxyUrl ?? null,
          );
          email = info.email;
          subject = info.subject ?? subject;
        }
      }

      if (this.isLoginCancelled(session) || this.closed) {
        await this.cleanupLogin(session);
        return;
      }

      const saved = await this.commitSignedInAccount({
        existingId: session.existingId,
        proxy: session.proxy,
        credential: stored,
        email,
        subject,
        plan,
      });

      session.status.accountId = saved.id;
      session.status.state = "completed";
      session.status.url = null;
      session.status.error = null;
      await this.cleanupLogin(session);
      if (this.options.poll !== false) {
        void this.refresh(saved.id).catch(() => undefined);
      }
    } catch (error) {
      await this.failLogin(
        session,
        error instanceof GeminiAccountError ? error.message : undefined,
      );
    }
  }

  private isLoginCancelled(session: LoginSession): boolean {
    return session.status.state === "cancelled";
  }

  private async failLogin(
    session: LoginSession,
    message = "Вход не завершён. Проверьте прокси и повторите вход с новой ссылкой Google.",
  ): Promise<void> {
    if (["completed", "cancelled", "failed"].includes(session.status.state)) return;
    session.finishing = true;
    session.status.state = "failed";
    session.status.error = message;
    session.status.url = null;
    await this.cleanupLogin(session);
  }

  private async cleanupLogin(session: LoginSession): Promise<void> {
    if (session.timer) clearTimeout(session.timer);
    session.output = "";
    if (
      session.child &&
      !session.childClosed &&
      session.child.exitCode === null &&
      session.child.signalCode === null
    ) {
      const child = session.child;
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
        const escalation = setTimeout(() => child.kill("SIGKILL"), 3_000);
        const deadline = setTimeout(finish, 5_000);
        child.once("close", finish);
        child.stdin.end();
        child.kill("SIGTERM");
      });
    }
    await session.connection?.close().catch(() => undefined);
    session.connection = undefined;
    await rm(session.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const session of this.logins.values()) {
      if (!["completed", "failed", "cancelled"].includes(session.status.state)) {
        await this.cancelLogin(session.status.id);
      }
    }
    await this.disconnectAll();
    await Promise.allSettled([...this.readOnlyConnections].map((close) => close()));
    this.readOnlyConnections.clear();
    await Promise.allSettled([
      ...[...this.refreshes.values()].map((entry) => entry.promise),
      ...[...this.authVerifications.values()].map((entry) => entry.promise),
      this.warming,
      this.updates,
      this.rotation,
    ]);
  }
}
