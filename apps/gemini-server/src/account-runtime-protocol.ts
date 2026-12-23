import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ParsedClaudeProxy } from "@codexnest/protocol";
import type { CommandWait } from "./command-wait";
import type { GeminiProxyRouteMode } from "./proxy";

export const ACCOUNT_RUNTIME_PROTOCOL_VERSION = 1 as const;
export const MAX_EVENT_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DETACHED_IDLE_RELEASE_MS = 120_000;

export function stateDirHash(stateDir: string): string {
  return createHash("sha256").update(resolve(stateDir)).digest("hex").slice(0, 8);
}

export function accountRuntimeUnitName(stateDir: string, runtimeId: string): string {
  return `gemininest-acp-${stateDirHash(stateDir)}-${runtimeId}.service`;
}

export function accountRuntimeSocketPath(
  runtimeDir: string,
  stateDir: string,
  runtimeId: string,
): string {
  return join(runtimeDir, "account-runtimes", stateDirHash(stateDir), `${runtimeId}.sock`);
}

export function accountRuntimeDirectory(stateDir: string, runtimeId: string): string {
  return join(stateDir, "account-runtimes", runtimeId);
}

export function daemonRuntimeStatePath(stateDir: string): string {
  return join(stateDir, "account-runtimes", "daemon-state.json");
}

export type AccountRuntimeDescriptor = {
  protocolVersion: typeof ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  id: string;
  accountId: string;
  fingerprint: string;
  configDir: string;
  stateDir: string;
  nativeDir: string;
  agyBin: string;
  rootWorkingAcp: boolean;
  credentialPath: string | null;
  savedPath: string | null;
  registryPath: string;
  workingCredential?: { path: string; generation: string };
  proxy: ParsedClaudeProxy | null;
  routeMode: GeminiProxyRouteMode;
  socketPath: string;
  directory: string;
  idleReleaseMs?: number;
  /** Test/fixture environment override; production descriptors leave this unset. */
  environment?: NodeJS.ProcessEnv;
};

export type AccountRuntimeState = {
  id: string;
  accountId: string;
  fingerprint: string;
  state: "starting" | "ready" | "exited";
  pid: number;
  protocolVersion: typeof ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  socketPath: string;
  startedAt: number;
  exitCode?: number | null;
  error?: string;
};

export type SettledPromptResult =
  { ok: true; result: any } | { ok: false; error: { code?: number; message: string } };

export type RuntimePromptSummary = {
  promptId: string;
  sessionId: string;
  threadId?: string;
  state: "running" | "settled";
  outcome?: SettledPromptResult;
  startedAt: number;
  settledAt?: number;
};

export type RuntimePromptStartResult = {
  promptId: string;
  state: "running" | "settled";
  outcome?: SettledPromptResult;
};

export type RuntimePendingRequest = {
  requestId: string;
  acpId: number | string;
  method: string;
  params: any;
  sessionId?: string;
  createdAt: number;
};

export type RuntimeLoadedSession = {
  sessionId: string;
  threadId?: string;
};

export type RuntimeEventPayload =
  | { kind: "acp.notification"; method: string; params: any }
  | { kind: "acp.truncatedReplay"; sessionId?: string }
  | { kind: "acp.request"; request: RuntimePendingRequest }
  | { kind: "prompt.settled"; promptId: string; sessionId: string; outcome: SettledPromptResult }
  | { kind: "acp.disconnected"; reason?: string };

export type RuntimeEvent = {
  seq: number;
  ts: number;
  payload: RuntimeEventPayload;
};

export type RuntimeAttachResult = {
  protocolVersion: typeof ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  id: string;
  accountId: string;
  fingerprint: string;
  pid: number;
  startedAt: number;
  initializeResult: any;
  acpConnected: boolean;
  latestSeq: number;
  oldestBufferedSeq: number;
  gap: boolean;
  events: RuntimeEvent[];
  loadedSessions: RuntimeLoadedSession[];
  activePrompts: RuntimePromptSummary[];
  pendingRequests: RuntimePendingRequest[];
  hasCommandWait: boolean;
};

export type PersistedRuntimeBinding = {
  runtimeId: string;
  accountId: string;
  fingerprint: string;
  protocolVersion: typeof ACCOUNT_RUNTIME_PROTOCOL_VERSION;
  descriptor: AccountRuntimeDescriptor;
  lastSeq: number;
};

export type PersistedActivePrompt = {
  promptId: string;
  threadId: string;
  turnId: string;
  messageId: string;
  accountId: string;
  runtimeId: string;
  credentialPath: string | null;
  commandWait?: CommandWait;
  clearInitialWorkerContext?: boolean;
};

export type DaemonRuntimeState = {
  version: 1;
  runtimes: Record<string, PersistedRuntimeBinding>;
  activePrompts: Record<string, PersistedActivePrompt>;
};

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readPrivateJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
