import type { CodexRateLimitWindow, CodexRateLimitsResponse } from "@codexnest/protocol";
import type { Config } from "./config";
import { spawnNative, type NativeConfig } from "./native-process";

const FIVE_HOURS_MINS = 5 * 60;
const SEVEN_DAYS_MINS = 7 * 24 * 60;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const INTERACTIVE_LOGIN_PROMPT_PATTERN =
  /authentication\s+required\.?\s+please\s+visit\s+the\s+url\s+to\s+log\s+in/i;
const INTERACTIVE_LOGIN_KILL_GRACE_MS = 1_000;

export type GeminiUsageDetails = CodexRateLimitsResponse & {
  modelLimits?: Record<string, CodexRateLimitsResponse>;
  plan?: string | null;
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bucketWindow(value: unknown, windowDurationMins: number): CodexRateLimitWindow | null {
  if (!object(value) || value.disabled === true) return null;
  const remaining = value.remaining_fraction;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  const clamped = Math.max(0, Math.min(1, remaining));
  const usedPercent = Math.round((1 - clamped) * 10_000) / 100;
  const reset = typeof value.reset_time === "string" ? Date.parse(value.reset_time) : Number.NaN;
  return {
    usedPercent,
    windowDurationMins,
    resetsAt: Number.isFinite(reset) ? reset : null,
  };
}

function parseGroupLimits(group: Record<string, unknown>): CodexRateLimitsResponse {
  const buckets = Array.isArray(group.buckets) ? group.buckets.filter(object) : [];
  const fiveHour = buckets.find(
    (bucket) =>
      bucket.id === "gemini-5h" ||
      bucket.id === "3p-5h" ||
      bucket.window === "5h" ||
      (typeof bucket.name === "string" && /five hour|5[- ]hour/i.test(bucket.name)),
  );
  const weekly = buckets.find(
    (bucket) =>
      bucket.id === "gemini-weekly" ||
      bucket.id === "3p-weekly" ||
      bucket.window === "weekly" ||
      (typeof bucket.name === "string" && /weekly/i.test(bucket.name)),
  );
  return {
    primary: bucketWindow(fiveHour, FIVE_HOURS_MINS),
    secondary: bucketWindow(weekly, SEVEN_DAYS_MINS),
  };
}

/** Maps Antigravity CLI's `-p /usage --output-format json` answer onto GeminiNest's detailed usage contract. */
export function parseGeminiUsageDetailed(value: unknown): GeminiUsageDetails {
  if (
    !object(value) ||
    (value.status !== undefined && value.status !== "SUCCESS") ||
    !object(value.command) ||
    value.command.name !== "usage"
  ) {
    throw new Error("Antigravity CLI returned an unexpected usage response");
  }
  const data = value.command.data;
  if (data === undefined || data === null) {
    if (typeof value.response === "string" && /no quota summary/i.test(value.response)) {
      return { primary: null, secondary: null };
    }
    throw new Error("Gemini CLI usage is currently unavailable");
  }
  if (!object(data) || !Array.isArray(data.groups)) {
    throw new Error("Gemini CLI usage is currently unavailable");
  }
  const rawPlan =
    typeof data.plan === "string"
      ? data.plan
      : typeof data.tier === "string"
        ? data.tier
        : typeof data.subscription_tier === "string"
          ? data.subscription_tier
          : typeof data.user_tier === "string"
            ? data.user_tier
            : null;
  const plan = rawPlan?.trim() ? rawPlan.trim() : null;
  const groups = data.groups.filter(object);
  if (!groups.length) return { primary: null, secondary: null, ...(plan ? { plan } : {}) };
  const geminiGroup =
    groups.find((group) => typeof group.name === "string" && /gemini/i.test(group.name)) ??
    groups[0]!;
  const base = parseGroupLimits(geminiGroup);
  const thirdPartyGroup = groups.find(
    (group) =>
      group !== geminiGroup &&
      ((typeof group.name === "string" && /claude|gpt|third[- ]?party|3p/i.test(group.name)) ||
        (Array.isArray(group.buckets) &&
          group.buckets.some(
            (bucket) => object(bucket) && typeof bucket.id === "string" && /^3p-/i.test(bucket.id),
          ))),
  );
  const modelLimits: Record<string, CodexRateLimitsResponse> = {};
  if (thirdPartyGroup) {
    modelLimits["3p"] = parseGroupLimits(thirdPartyGroup);
  }
  return {
    ...base,
    ...(Object.keys(modelLimits).length ? { modelLimits } : {}),
    ...(plan ? { plan } : {}),
  };
}

/** Maps Antigravity CLI's `-p /usage --output-format json` answer onto the shared sidebar contract. */
export function parseGeminiUsage(value: unknown): CodexRateLimitsResponse {
  const { primary, secondary } = parseGeminiUsageDetailed(value);
  return { primary, secondary };
}

export function usageArgs(config: Pick<Config, "nativeDir">): string[] {
  return [
    "--gemini_dir",
    config.nativeDir,
    "--app_data_dir",
    "gemininest",
    "-p",
    "/usage",
    "--output-format",
    "json",
  ];
}

export async function readGeminiUsageDetailed(
  config: NativeConfig,
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
): Promise<GeminiUsageDetails> {
  return new Promise<GeminiUsageDetails>((resolve, reject) => {
    const child = spawnNative(config, usageArgs(config), {
      ...env,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    let stderr = "";
    let stdout = "";
    let settled = false;
    let interactiveLoginDetected = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      fn();
    };
    const abortInteractiveLogin = () => {
      if (settled || interactiveLoginDetected) return;
      interactiveLoginDetected = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() =>
          reject(new Error("Antigravity usage requires authentication: Authentication required")),
        );
      }, INTERACTIVE_LOGIN_KILL_GRACE_MS);
      killTimer.unref?.();
    };
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 16_000) stderr += chunk.toString("utf8");
      if (!interactiveLoginDetected && INTERACTIVE_LOGIN_PROMPT_PATTERN.test(stderr)) {
        abortInteractiveLogin();
      }
    });
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error("Timed out reading Gemini usage")));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_USAGE_STDOUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
      if (!interactiveLoginDetected && INTERACTIVE_LOGIN_PROMPT_PATTERN.test(stdout)) {
        abortInteractiveLogin();
      }
    });
    child.once("error", (error) => {
      finish(() => reject(error));
    });
    child.once("close", (code) => {
      finish(() => {
        if (interactiveLoginDetected) {
          reject(new Error("Antigravity usage requires authentication: Authentication required"));
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim().slice(0, 300);
          reject(
            new Error(
              detail
                ? `Antigravity usage exited with code ${code ?? "unknown"}: ${detail}`
                : `Antigravity usage exited with code ${code ?? "unknown"}`,
            ),
          );
          return;
        }
        const line = stdout
          .trim()
          .split(/\r?\n/)
          .map((item) => item.trim())
          .filter((item) => item.startsWith("{"))
          .at(-1);
        if (!line) {
          reject(new Error("Antigravity CLI returned an empty usage response"));
          return;
        }
        try {
          resolve(parseGeminiUsageDetailed(JSON.parse(line)));
        } catch (error) {
          reject(error);
        }
      });
    });
  });
}

export async function readGeminiUsage(
  config: NativeConfig,
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
): Promise<CodexRateLimitsResponse> {
  const { primary, secondary } = await readGeminiUsageDetailed(config, env, timeoutMs);
  return { primary, secondary };
}
