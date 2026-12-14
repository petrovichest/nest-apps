import fs, { type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

const WATCH_LIMIT_ERROR_CODES = new Set(["EMFILE", "ENFILE", "ENOSPC"]);
const DEFAULT_DEBOUNCE_MS = 50;
const DEFAULT_FALLBACK_REFRESH_MS = 5_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 10_000;

function isWatchLimitError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && WATCH_LIMIT_ERROR_CODES.has(code);
}

export interface StateFileWatchOptions {
  debounceMs?: number;
  fallbackRefreshMs?: number;
  recoveryIntervalMs?: number;
  onDegraded?: (error: unknown) => void;
  onRecovered?: () => void;
  onError?: (error: unknown) => void;
}

export interface StateFileWatchHandle {
  readonly degraded: boolean;
  close(): void;
}

export function watchStateFile(
  statePath: string,
  refresh: () => Promise<unknown> | unknown,
  options: StateFileWatchOptions = {},
): StateFileWatchHandle {
  const directory = dirname(statePath);
  const targetName = basename(statePath);
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const fallbackRefreshMs = options.fallbackRefreshMs ?? DEFAULT_FALLBACK_REFRESH_MS;
  const recoveryIntervalMs = options.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS;

  let closed = false;
  let degraded = false;
  let watcher: FSWatcher | undefined;
  let debounceTimer: NodeJS.Timeout | undefined;
  let fallbackTimer: NodeJS.Timeout | undefined;
  let recoveryTimer: NodeJS.Timeout | undefined;

  const triggerRefresh = () => {
    if (closed) return;
    void Promise.resolve()
      .then(() => {
        if (closed) return;
        return refresh();
      })
      .catch(() => undefined);
  };

  const stopFallbackTimers = () => {
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = undefined;
    }
  };

  const enterDegraded = (error: unknown) => {
    if (closed) return;
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* Already closed. */
      }
      watcher = undefined;
    }
    if (!fallbackTimer) {
      fallbackTimer = setInterval(triggerRefresh, fallbackRefreshMs);
      fallbackTimer.unref();
    }
    if (!recoveryTimer) {
      recoveryTimer = setInterval(() => attach(true), recoveryIntervalMs);
      recoveryTimer.unref();
    }
    if (!degraded) {
      degraded = true;
      options.onDegraded?.(error);
    }
  };

  const attach = (retrying: boolean) => {
    if (closed || watcher) return;
    try {
      const next = fs.watch(directory, { persistent: false }, (_event, filename) => {
        if (closed || watcher !== next) return;
        if (filename && filename !== targetName) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          triggerRefresh();
        }, debounceMs);
        debounceTimer.unref();
      });
      next.on("error", (error) => {
        if (closed || watcher !== next) return;
        if (isWatchLimitError(error)) {
          enterDegraded(error);
          triggerRefresh();
        } else {
          options.onError?.(error);
        }
      });
      watcher = next;
      if (degraded) {
        stopFallbackTimers();
        degraded = false;
        options.onRecovered?.();
        triggerRefresh();
      }
    } catch (error) {
      if (!isWatchLimitError(error) && !retrying) throw error;
      if (isWatchLimitError(error)) {
        enterDegraded(error);
      } else {
        options.onError?.(error);
      }
    }
  };

  attach(false);

  return {
    get degraded() {
      return degraded;
    },
    close() {
      closed = true;
      stopFallbackTimers();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          /* Already closed. */
        }
        watcher = undefined;
      }
      degraded = false;
    },
  };
}
