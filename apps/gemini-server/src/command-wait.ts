import type { QueuedMessage, TurnView } from "@codexnest/protocol";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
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
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const messagePrefix = "gemini-command-exit:";
const backgroundFollowUpPrefix = "gemini-bg-followup:";
const transientRetryPrefix = "gemini-transient-retry:";
export const waitMessageId = (wait: CommandWait) => messagePrefix + wait.turnId;
export const isWaitMessageId = (id: string) =>
  id.startsWith(messagePrefix) && uuidPattern.test(id.slice(messagePrefix.length));

export const backgroundFollowUpMessageId = (id: string) => backgroundFollowUpPrefix + id;
export const isBackgroundFollowUpMessageId = (id: string) =>
  id.startsWith(backgroundFollowUpPrefix) &&
  uuidPattern.test(id.slice(backgroundFollowUpPrefix.length));

export const transientRetryMessageId = (id: string) => transientRetryPrefix + id;
export const isTransientRetryMessageId = (id: string) =>
  id.startsWith(transientRetryPrefix) && uuidPattern.test(id.slice(transientRetryPrefix.length));

export const isInternalContinuationMessageId = (id: string) =>
  isWaitMessageId(id) || isBackgroundFollowUpMessageId(id) || isTransientRetryMessageId(id);

export const waitOriginTurnId = (id: string) =>
  isWaitMessageId(id) ? id.slice(messagePrefix.length) : undefined;

export function publicTurn(turn: TurnView): TurnView {
  const items = turn.items.filter(
    (item) => item.type !== "userMessage" || !isInternalContinuationMessageId(item.id),
  );
  return items.length === turn.items.length ? turn : { ...turn, items };
}

export function publicQueue(messages: QueuedMessage[]): QueuedMessage[] {
  return messages.filter((message) => !isInternalContinuationMessageId(message.id));
}

function marker(stateDir: string, turnId: string) {
  return join(stateDir, "command-waits", turnId, "exit");
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const prefix = "if ( ";
function wrapperEnd(stateDir: string, turnId: string) {
  const quoted = "'" + marker(stateDir, turnId).replaceAll("'", "'\\''") + "'";
  return ` ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\n' "$status" > ${quoted}); exit "$status"`;
}

export function commandWaitHint(stateDir: string, turnId: string) {
  return (
    "GeminiNest ACP override (important): Reactive Wakeup after end_turn does NOT work here " +
    "(including built-in schedule), and ending a turn with an unregistered background task may terminate it. " +
    "Never end a turn promising to return after a build, test, SSH, or deploy unless you used the wrapper below " +
    "(or a transient systemd service). " +
    "For any command that may take >10s (build, tests, SSH, deploy), immediately use run_command with " +
    "WaitMsBeforeAsync=500 and the wrapper below verbatim except for YOUR_COMMAND (save output separately if needed, " +
    "at most one wrapper per turn), then end the turn — GeminiNest will resume this session with its exit status. " +
    'If a plain run_command still goes to background ("Tool is running as a background task"), do NOT end the turn: ' +
    "wait for its result via manage_task/logs or restart it with the wrapper.\n" +
    prefix +
    "YOUR_COMMAND" +
    wrapperEnd(stateDir, turnId)
  );
}

export function isWaitCommand(stateDir: string, turnId: string, command: unknown) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  const prefixMatch = /^if\s*\(/.exec(trimmed);
  if (!prefixMatch) return false;
  const markerPath = marker(stateDir, turnId);
  const singleQuoted = "'" + markerPath.replaceAll("'", "'\\''") + "'";
  const markerPatterns = [escapeRegExp(singleQuoted)];
  if (!/["$`\\!\r\n]/.test(markerPath)) {
    markerPatterns.push(escapeRegExp(`"${markerPath}"`));
  }
  const suffixRegex = new RegExp(
    `\\)\\s*;\\s*then\\s+status=0\\s*;\\s*else\\s+status=\\$\\?\\s*;\\s*fi\\s*;\\s*` +
      `\\(\\s*umask\\s+022\\s*;\\s*set\\s+-C\\s*;\\s*` +
      `printf\\s+(?:'%s\\\\n'|"%s\\\\n")\\s+(?:"\\$status"|\\$status)\\s*>\\s*(?:${markerPatterns.join("|")})\\s*\\)\\s*;\\s*` +
      `exit\\s+(?:"\\$status"|\\$status)$`,
  );
  const suffixMatch = suffixRegex.exec(trimmed);
  if (!suffixMatch || suffixMatch.index <= prefixMatch[0].length) return false;
  return trimmed.slice(prefixMatch[0].length, suffixMatch.index).trim().length > 0;
}

export function createCommandMarkerDirectory(stateDir: string, wait: CommandWait) {
  const path = marker(stateDir, wait.turnId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function readCommandExitSync(stateDir: string, wait: CommandWait): number | undefined {
  let fd: number;
  try {
    fd = openSync(
      marker(stateDir, wait.turnId),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(5);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (!bytesRead) return undefined;
    const value = buffer.toString("utf8", 0, bytesRead);
    if (!/^(0|[1-9][0-9]{0,2})\n$/.test(value) || Number(value) > 255) return undefined;
    return Number(value);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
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

export function removeCommandMarkerSync(stateDir: string, wait: CommandWait) {
  const path = marker(stateDir, wait.turnId);
  try {
    unlinkSync(path);
  } catch {
    // Ignore missing or already-removed marker files.
  }
  try {
    rmdirSync(dirname(path));
  } catch {
    // Ignore missing or non-empty marker directories.
  }
}

export async function removeCommandMarker(stateDir: string, wait: CommandWait) {
  const path = marker(stateDir, wait.turnId);
  await unlink(path).catch(() => undefined);
  await rmdir(dirname(path)).catch(() => undefined);
}
