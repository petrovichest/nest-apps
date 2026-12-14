import { EventEmitter } from "node:events";
import fs, { type FSWatcher } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { watchStateFile } from "./state-watch";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("watchStateFile", () => {
  const realWatch = fs.watch.bind(fs);

  it("refreshes on file changes without polling timers in normal mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codexnest-state-watch-normal-"));
    directories.push(directory);
    const statePath = join(directory, "state.json");
    await writeFile(statePath, "{}");

    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const refresh = vi.fn();
    const handle = watchStateFile(statePath, refresh, { debounceMs: 15 });
    try {
      expect(handle.degraded).toBe(false);
      expect(intervalSpy).not.toHaveBeenCalled();
      await writeFile(statePath, '{"v":1}');
      await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    } finally {
      handle.close();
    }
  });

  it.each(["EMFILE", "ENFILE", "ENOSPC"] as const)(
    "degrades to polling on %s, auto-recovers without restart, and stops timers on recovery",
    async (code) => {
      const directory = await mkdtemp(
        join(tmpdir(), `codexnest-state-watch-${code.toLowerCase()}-`),
      );
      directories.push(directory);
      const statePath = join(directory, "state.json");
      await writeFile(statePath, "{}");

      let exhausted = true;
      vi.spyOn(fs, "watch").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
        if (exhausted) throw Object.assign(new Error(`${code}: watch limit reached`), { code });
        return (realWatch as (...args: unknown[]) => FSWatcher)(path, ...rest);
      }) as typeof fs.watch);

      const refresh = vi.fn();
      const onDegraded = vi.fn();
      const onRecovered = vi.fn();
      const handle = watchStateFile(statePath, refresh, {
        debounceMs: 15,
        fallbackRefreshMs: 25,
        recoveryIntervalMs: 40,
        onDegraded,
        onRecovered,
      });
      try {
        expect(handle.degraded).toBe(true);
        expect(onDegraded).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(refresh).toHaveBeenCalled());

        // Multiple retries must not spam onDegraded.
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(onDegraded).toHaveBeenCalledOnce();

        exhausted = false;
        await vi.waitFor(() => expect(handle.degraded).toBe(false));
        expect(onRecovered).toHaveBeenCalledOnce();

        // After recovery, polling stops.
        await new Promise((resolve) => setTimeout(resolve, 40));
        const callsAfterRecovery = refresh.mock.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(refresh.mock.calls.length).toBe(callsAfterRecovery);
      } finally {
        handle.close();
      }
    },
  );

  it("handles runtime watcher EMFILE errors and cleans up all timers on close()", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codexnest-state-watch-runtime-"));
    directories.push(directory);
    const statePath = join(directory, "state.json");
    await writeFile(statePath, "{}");

    const fakeWatcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    let first = true;
    vi.spyOn(fs, "watch").mockImplementation((() => {
      if (first) {
        first = false;
        return fakeWatcher as unknown as FSWatcher;
      }
      throw Object.assign(new Error("EMFILE: still exhausted"), { code: "EMFILE" });
    }) as typeof fs.watch);

    const refresh = vi.fn();
    const onDegraded = vi.fn();
    const handle = watchStateFile(statePath, refresh, {
      fallbackRefreshMs: 25,
      recoveryIntervalMs: 35,
      onDegraded,
    });
    expect(handle.degraded).toBe(false);

    fakeWatcher.emit("error", Object.assign(new Error("EMFILE: runtime"), { code: "EMFILE" }));
    expect(fakeWatcher.close).toHaveBeenCalledOnce();
    expect(handle.degraded).toBe(true);
    expect(onDegraded).toHaveBeenCalledOnce();

    handle.close();
    const callsAtClose = refresh.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(refresh.mock.calls.length).toBe(callsAtClose);
  });
});
