import type { WorkerProcess, WorkerSessionSummary } from "@codexnest/protocol";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkerChildren } from "./use-worker-children";

const useConnectionMock = vi.hoisted(() => vi.fn());

vi.mock("./connection", () => ({
  useConnection: useConnectionMock,
}));

function childProcess(
  queuedFollowUps?: WorkerProcess["sessions"][number]["queuedFollowUps"],
  status: WorkerProcess["sessions"][number]["status"] = "completed",
): WorkerProcess[] {
  return [
    {
      id: "proc-1",
      projectKey: "proj",
      projectName: "Проект",
      sessions: [
        {
          id: "sess-parent",
          parentId: null,
          kind: "session",
          workerId: "lead",
          workerName: "Тимлид",
          provider: "codex",
          threadId: "parent-thread",
          title: "Главная",
          status: "waiting",
          waitingFor: ["sess-child"],
          createdAt: 100,
          updatedAt: 150,
        },
        {
          id: "sess-child",
          parentId: "sess-parent",
          kind: "assignment",
          workerId: "frontend",
          workerName: "Фронтенд",
          provider: "codex",
          threadId: "child-thread",
          title: "Задача",
          status,
          waitingFor: [],
          ...(queuedFollowUps ? { queuedFollowUps } : {}),
          createdAt: 110,
          updatedAt: 200,
        },
      ],
    },
  ];
}

const childWorker: WorkerSessionSummary = {
  name: "Фронтенд",
  delegated: true,
  parentThreadId: "parent-thread",
  workerId: "frontend",
  projectKey: "proj",
  processId: "proc-1",
  sessionId: "sess-child",
};

describe("useWorkerChildren", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useConnectionMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns empty queuedFollowUps when the thread is not a worker session", () => {
    const workerProcesses = vi.fn();
    useConnectionMock.mockReturnValue({
      api: { workerProcesses },
      appActive: true,
      state: { network: "connected", snapshot: { instanceId: "inst-1" } },
      foregroundEpoch: 0,
      streamRecoveryEpoch: 0,
    });

    const { result } = renderHook(() => useWorkerChildren("thread", undefined, null));
    expect(result.current).toEqual({ children: [], queuedFollowUps: [], projectKey: null });
    expect(workerProcesses).not.toHaveBeenCalled();
  });

  it("loads queuedFollowUps for a child worker session and keeps polling until cleared", async () => {
    const followUp = {
      id: "fu-1",
      senderName: "Тимлид",
      message: "Проверь тёмную тему",
      createdAt: 300,
    };
    const workerProcesses = vi
      .fn<() => Promise<WorkerProcess[]>>()
      .mockResolvedValueOnce(childProcess([followUp], "completed"))
      .mockResolvedValueOnce(childProcess(undefined, "completed"));
    useConnectionMock.mockReturnValue({
      api: { workerProcesses },
      appActive: true,
      state: { network: "connected", snapshot: { instanceId: "inst-1" } },
      foregroundEpoch: 0,
      streamRecoveryEpoch: 0,
    });

    const { result } = renderHook(() => useWorkerChildren("child-thread", childWorker, null));
    await act(async () => {
      await Promise.resolve();
    });

    expect(workerProcesses).toHaveBeenCalledTimes(1);
    expect(workerProcesses).toHaveBeenCalledWith("proc-1");
    expect(result.current.children).toEqual([]);
    expect(result.current.projectKey).toBe("proj");
    expect(result.current.queuedFollowUps).toEqual([followUp]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });

    expect(workerProcesses).toHaveBeenCalledTimes(2);
    expect(result.current.queuedFollowUps).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });

    // Polling stops once the child session is completed and has no queued follow-ups.
    expect(workerProcesses).toHaveBeenCalledTimes(2);
  });
});
