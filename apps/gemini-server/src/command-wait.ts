import type { QueuedMessage, TurnView } from "@codexnest/protocol";
import { constants, mkdirSync } from "node:fs";
import { open, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ServiceInvocation } from "./systemd-command-wait";

export type CommandWait = {
  toolCallId: string;
  turnId: string;
  label: string;
  /** Account whose ACP child process owns a non-service background shell command. */
  accountId?: string;
  service?: ServiceInvocation;
  /** Undefined while only the command result directory is reserved. */
  expiresAt?: number;
};

export const commandWaitDurationMs = 24 * 60 * 60_000;
const messagePrefix = "gemini-command-exit:";
export const waitMessageId = (wait: CommandWait) => messagePrefix + wait.turnId;
export const isWaitMessageId = (id: string) =>
  id.startsWith(messagePrefix) &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id.slice(messagePrefix.length));

export const waitOriginTurnId = (id: string) =>
  isWaitMessageId(id) ? id.slice(messagePrefix.length) : undefined;

export function publicTurn(turn: TurnView): TurnView {
  const items = turn.items.filter(
    (item) => item.type !== "userMessage" || !isWaitMessageId(item.id),
  );
  return items.length === turn.items.length ? turn : { ...turn, items };
}

export function publicQueue(messages: QueuedMessage[]): QueuedMessage[] {
  return messages.filter((message) => !isWaitMessageId(message.id));
}

function marker(stateDir: string, turnId: string) {
  return join(stateDir, "command-waits", turnId, "exit");
}

const prefix = "if ( ";
function wrapperEnd(stateDir: string, turnId: string) {
  const quoted = "'" + marker(stateDir, turnId).replaceAll("'", "'\\''") + "'";
  return ` ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > ${quoted}); exit "$status"`;
}

export function commandWaitHint(stateDir: string, turnId: string) {
  return (
    "GeminiNest: For a long local command whose result is needed after this turn, " +
    "use run_command with WaitMsBeforeAsync=500 and the wrapper below verbatim except for YOUR_COMMAND. " +
    "Run it once through normal approval, keep the work inside the wrapper, and save output separately if needed. " +
    "After it starts in the background, end the turn. GeminiNest resumes this session with its exit status. " +
    "Use at most one wrapper per turn. For other work, use your usual tools.\n" +
    prefix +
    "YOUR_COMMAND" +
    wrapperEnd(stateDir, turnId)
  );
}

export function isWaitCommand(stateDir: string, turnId: string, command: unknown) {
  return (
    typeof command === "string" &&
    command.startsWith(prefix) &&
    command.trimEnd().endsWith(wrapperEnd(stateDir, turnId))
  );
}

export function createCommandMarkerDirectory(stateDir: string, wait: CommandWait) {
  mkdirSync(dirname(marker(stateDir, wait.turnId)), { recursive: true, mode: 0o700 });
}

export async function readCommandExit(stateDir: string, wait: CommandWait) {
  const file = await open(
    marker(stateDir, wait.turnId),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid command exit marker");
    const buffer = Buffer.alloc(5);
    const { bytesRead } = await file.read(buffer);
    if (!bytesRead) return undefined;
    const value = buffer.toString("utf8", 0, bytesRead);
    if (!/^(0|[1-9][0-9]{0,2})\n$/.test(value) || Number(value) > 255)
      throw new Error("Invalid command exit status");
    return Number(value);
  } finally {
    await file.close();
  }
}

export async function removeCommandMarker(stateDir: string, wait: CommandWait) {
  const path = marker(stateDir, wait.turnId);
  await unlink(path).catch(() => undefined);
  await rmdir(dirname(path)).catch(() => undefined);
}
