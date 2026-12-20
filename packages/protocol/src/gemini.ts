import type { CodexRateLimitsState } from "./index.js";
import type { ClaudeProxyInput, ClaudeProxyStatus } from "./claude-accounts.js";

/** The Google login remains owned by Antigravity CLI, including Ultra entitlements. */
export type GeminiConnectionStatus = {
  cliVersion: string | null;
  authenticated: boolean;
  proxy: { configured: boolean; address: string | null; hasPassword: boolean };
  login: GeminiLoginStatus | null;
};

export type GeminiLoginStatus = {
  id: string;
  state: "starting" | "awaiting_code" | "exchanging" | "completed" | "failed" | "cancelled";
  url: string | null;
  error: string | null;
};

export type GeminiAccount = {
  id: string;
  email: string | null;
  plan: string | null;
  authenticated: boolean;
  proxy: ClaudeProxyStatus;
  rateLimits: CodexRateLimitsState;
  connectionError: string | null;
  reserve?: boolean;
};

export type GeminiAccountsStatus = {
  /** Ordered by status capture within the same server instance. */
  version?: { instanceId: string; revision: number };
  cliVersion: string | null;
  autoSwitch: boolean;
  warmLimits: boolean;
  currentAccountId: string | null;
  accounts: GeminiAccount[];
};

export type GeminiAccountLoginStatus = {
  id: string;
  state: "starting" | "waitingCode" | "checking" | "completed" | "failed" | "cancelled";
  url: string | null;
  accountId: string | null;
  error: string | null;
};

export type CreateGeminiLoginRequest = {
  proxy?: ClaudeProxyInput;
  accountId?: string;
};

export type ImportGeminiTokenRequest = {
  refreshToken: string;
  proxy?: ClaudeProxyInput;
  accountId?: string;
};

export type GeminiCliUpdateOperation = "idle" | "checking" | "updating";

export type GeminiCliUpdateResult = "none" | "updated" | "failed";

export type GeminiCliUpdateStatus = {
  supported: boolean;
  proxyConfigured: boolean;
  activeTurnCount: number;
  cliVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean | null;
  operation: GeminiCliUpdateOperation;
  result: GeminiCliUpdateResult;
  message: string | null;
  checkedAt: string | null;
  updatedAt: string | null;
};
