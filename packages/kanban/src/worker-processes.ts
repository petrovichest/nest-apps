import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThreadSummary, WorkerProcess, WorkerProcessSession } from "@codexnest/protocol";
import { atomicJson, KanbanError, KanbanStore } from "./store.js";

type WorkerFollowUp = { id: string; message: string; wait: boolean; createdAt?: number };

export type WorkerSession = Omit<
  WorkerProcessSession,
  "waitingFor" | "signal" | "queuedFollowUps"
> & {
  processId: string;
  projectKey: string | null;
  projectPath: string | null;
  projectName: string | null;
  boardId?: string;
  cardIds?: string[];
  sourceCardId?: string;
  wait?: boolean;
  started?: boolean;
  startsEmpty?: true;
  awaitingWorkers?: boolean;
  /** Root only. Keep the latest observed and notifiable turns across native owner restarts. */
  completionNotification?: {
    observed: NonNullable<ThreadSummary["workerCompletionNotification"]>;
    latest: NonNullable<ThreadSummary["workerCompletionNotification"]> | null;
  };
  /** Result input IDs and whether the root is waiting for each, until their turns finish. */
  completionResults?: Record<string, boolean>;
  /** The result was registered before enqueue. Avoid registering it again on admission replay. */
  completionResultId?: string;
  delivering?: boolean;
  /** False when a finished turn awaits admission to the sender's queue, true after admission. */
  delivered?: boolean;
  reported?: { result?: string; error?: string };
  threadSignal?: WorkerProcessSession["signal"];
  cardQuestion?: { runId: string; revision: number };
  followUps?: WorkerFollowUp[];
  /** Keep the request ID for result delivery. Text is needed until the engine admits the turn. */
  followUp?: { id: string; message?: string };
  /** Recent request IDs delivered via steer, for idempotency across replays. */
  steeredFollowUpIds?: string[];
};

type Sessions = Record<string, WorkerSession>;

export function unfinished(session: WorkerSession): boolean {
  return session.status !== "completed" && session.status !== "failed";
}

function sessionSignal(session: WorkerSession): WorkerProcessSession["signal"] {
  if (session.cardQuestion || session.threadSignal === "actionRequired") return "actionRequired";
  if (session.status === "completed") return session.threadSignal;
  return undefined;
}

function awaitsResult(session: WorkerSession): boolean {
  return Boolean(
    (session.wait && !session.delivered && !session.delivering) ||
    session.followUps?.some(({ wait }) => wait),
  );
}

export function waitingFor(sessions: Sessions, id: string): WorkerSession[] {
  return Object.values(sessions).filter((child) => child.parentId === id && awaitsResult(child));
}

/** Work is shared with the registry of profiles, even for applications with their own boards. */
export class WorkerProcessStore {
  private readonly state: KanbanStore;
  private readonly path: string;

  constructor(readonly directory: string) {
    this.state = new KanbanStore(directory);
    this.path = join(directory, "processes.json");
  }

  initialize(): Promise<void> {
    return this.state.initialize();
  }

  async read(): Promise<Sessions> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Sessions;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async update<T>(change: (sessions: Sessions) => T): Promise<T> {
    return this.state.withLock("processes", async () => {
      const sessions = await this.read();
      const before = JSON.stringify(sessions);
      const result = change(sessions);
      if (JSON.stringify(sessions) !== before) await atomicJson(this.path, sessions);
      return result;
    });
  }

  exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.state.withLock(`dispatch-${id}`, work);
  }

  async list(processId?: string): Promise<WorkerProcess[]> {
    const sessions = await this.read();
    const groups = new Map<string, WorkerSession[]>();
    const waiting = new Map<string, string[]>();
    for (const session of Object.values(sessions)) {
      if (processId && session.processId !== processId) continue;
      const group = groups.get(session.processId) ?? [];
      group.push(session);
      groups.set(session.processId, group);
      if (session.parentId && awaitsResult(session)) {
        const pending = waiting.get(session.parentId) ?? [];
        pending.push(session.id);
        waiting.set(session.parentId, pending);
      }
    }
    const processes: WorkerProcess[] = [];
    for (const [id, group] of groups) {
      const root = sessions[id];
      if (
        !root ||
        (!processId &&
          !group.some(
            (session) => unfinished(session) || session.followUps?.length || sessionSignal(session),
          ))
      )
        continue;
      processes.push({
        id,
        projectKey: root.projectKey,
        projectName: root.projectName,
        sessions: group.map((session) => {
          const senderName = (session.parentId && sessions[session.parentId]?.workerName) || "";
          const queuedFollowUps = session.followUps?.length
            ? session.followUps.map((item) => ({
                id: item.id,
                senderName,
                message: item.message,
                createdAt: item.createdAt ?? session.updatedAt,
              }))
            : undefined;
          return {
            id: session.id,
            parentId: session.parentId,
            workerId: session.workerId,
            workerName: session.workerName,
            provider: session.provider,
            threadId: session.threadId,
            title: session.title,
            kind: session.kind,
            description: session.description,
            expectedResult: session.expectedResult,
            status: session.status,
            waitingFor: waiting.get(session.id) ?? [],
            signal: sessionSignal(session),
            ...(queuedFollowUps ? { queuedFollowUps } : {}),
            result: session.result,
            error: session.error,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          };
        }),
      });
    }
    if (processId && processes.length === 0)
      throw new KanbanError("worker_process_not_found", "Worker process not found", 404);
    return processes;
  }
}
