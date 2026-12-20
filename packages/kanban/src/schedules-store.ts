import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ScheduledTask, ScheduledTaskProposal } from "@codexnest/protocol";
import { atomicJson, KanbanError, KanbanStore } from "./store.js";

type ScheduledTasksDocument = {
  version: 1;
  tasks: Record<string, ScheduledTask>;
};

const PROPOSAL_ID_RE = /^[0-9a-f-]{36}$/i;

/**
 * Shared persistent storage for scheduled tasks and proposals across all Nest applications.
 * Uses atomic JSON writes and inter-process directory locks from KanbanStore.
 */
export class ScheduledTaskStore {
  private readonly lock: KanbanStore;
  readonly directory: string;
  readonly tasksPath: string;
  readonly proposalsDirectory: string;

  constructor(
    directory = process.env.NEST_SCHEDULES_DATA_DIR ||
      join(homedir(), ".local/share/nest-apps/schedules"),
  ) {
    this.directory = directory;
    this.lock = new KanbanStore(directory);
    this.tasksPath = join(directory, "tasks.json");
    this.proposalsDirectory = join(directory, "proposals");
  }

  async initialize(): Promise<void> {
    await this.lock.initialize();
    await mkdir(this.proposalsDirectory, { recursive: true, mode: 0o700 });
  }

  async projectIdentity(projectPath: string): Promise<{ id: string; path: string }> {
    return this.lock.identity(projectPath);
  }

  private async readMap(): Promise<Record<string, ScheduledTask>> {
    try {
      const raw = JSON.parse(await readFile(this.tasksPath, "utf8")) as ScheduledTasksDocument;
      if (
        !raw ||
        raw.version !== 1 ||
        !raw.tasks ||
        typeof raw.tasks !== "object" ||
        Array.isArray(raw.tasks)
      ) {
        throw new KanbanError("invalid_state", "Unsupported or invalid scheduled tasks state", 500);
      }
      return raw.tasks;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async readAll(): Promise<ScheduledTask[]> {
    const map = await this.readMap();
    return Object.values(map).sort((a, b) => a.createdAt - b.createdAt);
  }

  async get(id: string): Promise<ScheduledTask | null> {
    const map = await this.readMap();
    return Object.hasOwn(map, id) ? map[id]! : null;
  }

  async update<T>(
    mutate: (tasks: Record<string, ScheduledTask>) => T | Promise<T>,
    persist?: (result: T) => boolean,
  ): Promise<T> {
    await this.initialize();
    return this.lock.withLock("schedules", async () => {
      const tasks = await this.readMap();
      const result = await mutate(tasks);
      if (persist?.(result) ?? true) {
        const document: ScheduledTasksDocument = { version: 1, tasks };
        await atomicJson(this.tasksPath, document);
      }
      return result;
    });
  }

  private proposalPath(id: string): string {
    if (!PROPOSAL_ID_RE.test(id)) {
      throw new KanbanError(
        "schedule_proposal_not_found",
        "Scheduled task proposal not found",
        404,
      );
    }
    return join(this.proposalsDirectory, `${id}.json`);
  }

  async saveProposal(proposal: ScheduledTaskProposal): Promise<ScheduledTaskProposal> {
    await this.initialize();
    await atomicJson(this.proposalPath(proposal.id), proposal);
    return proposal;
  }

  async getProposal(id: string): Promise<ScheduledTaskProposal | null> {
    if (!PROPOSAL_ID_RE.test(id)) return null;
    try {
      return JSON.parse(await readFile(this.proposalPath(id), "utf8")) as ScheduledTaskProposal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async deleteProposal(id: string): Promise<boolean> {
    if (!PROPOSAL_ID_RE.test(id)) return false;
    const path = this.proposalPath(id);
    const existed = await this.getProposal(id);
    if (!existed) return false;
    await rm(path, { force: true });
    return true;
  }

  async listProposals(): Promise<ScheduledTaskProposal[]> {
    try {
      const names = await readdir(this.proposalsDirectory);
      const proposals = await Promise.all(
        names
          .filter((name) => name.endsWith(".json"))
          .map((name) => this.getProposal(name.slice(0, -5))),
      );
      return proposals.filter((item): item is ScheduledTaskProposal => item !== null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}
