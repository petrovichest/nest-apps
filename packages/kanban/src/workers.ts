import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  WORKER_ARCHITECT_ID,
  type KanbanProvider,
  type SessionSettings,
  type WorkerMemoryEntry,
  type WorkerProfile,
  type WorkerProposal,
} from "@codexnest/protocol";
import { atomicJson, KanbanError, KanbanStore } from "./store.js";
import {
  curateMemory,
  memoryContentProblem,
  memoryFailure,
  memoryLimits,
  type WorkerMemoryResult,
} from "./worker-memory.js";

type WorkerDocument = {
  profile: WorkerProfile;
  memory: WorkerMemoryEntry[];
  /** Commit with the changes until the durable helper result has been written. */
  pendingMemoryResults?: Record<
    string,
    { projectKey: string | null; result: Extract<WorkerMemoryResult, { success: true }> }
  >;
};
type ProfileFields = Pick<
  WorkerProfile,
  "name" | "role" | "instructions" | "settings" | "coordinates"
>;
type MemoryChange =
  | { action: "add"; kind: WorkerMemoryEntry["kind"]; scope: "worker" | "project"; text: string }
  | { action: "edit"; id: string; expectedText: string; text: string }
  | { action: "remove"; id: string; expectedText: string };

const architect: WorkerProfile = {
  id: WORKER_ARCHITECT_ID,
  name: "Архитектор работников",
  role: "Создаёт работников вместе с пользователем",
  instructions: "",
  settings: {},
  projectKey: null,
  revision: 0,
};

function text(value: string, field: string, max: number, allowEmpty = false): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length > max || (!trimmed && !allowEmpty))
    throw new KanbanError("invalid_worker", `Invalid worker ${field}`, 400);
  return trimmed;
}

function profileFields(fields: ProfileFields): ProfileFields {
  return {
    name: text(fields.name, "name", 120),
    role: text(fields.role, "role", 500),
    instructions: text(fields.instructions, "instructions", 16_000, true),
    ...(fields.coordinates !== undefined ? { coordinates: fields.coordinates } : {}),
    settings: fields.settings,
  };
}

function sameSessionSettings(a?: SessionSettings, b?: SessionSettings): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.collaborationMode === b.collaborationMode &&
    a.model === b.model &&
    a.openRouterEndpoint === b.openRouterEndpoint &&
    a.reasoningEffort === b.reasoningEffort &&
    a.serviceTier === b.serviceTier &&
    a.personality === b.personality
  );
}

function visible(profile: WorkerProfile, projectKey: string | null): boolean {
  return profile.projectKey === null || profile.projectKey === projectKey;
}

function retired(profile: WorkerProfile): boolean {
  return profile.projectKey === null && profile.id !== WORKER_ARCHITECT_ID;
}

function requireProposalProject(proposal: Omit<WorkerProposal, "id">): void {
  if (proposal.projectKey === null && proposal.target?.id !== WORKER_ARCHITECT_ID)
    throw new KanbanError("worker_project_required", "Choose a project to create the worker", 400);
}

type FileStatKey = { ino: number; size: number; mtimeMs: number; ctimeMs: number };
type ProjectKeyCacheEntry = { id: string; dev: number; ino: number };

const PROJECT_KEY_CACHE_LIMIT = 512;

function statKeyFrom(info: Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs">): FileStatKey {
  return { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
}

function sameStatKey(a: FileStatKey, b: FileStatKey): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Profiles and memory are shared by Nest apps running as the same user. */
export class WorkerStore {
  private readonly lock: KanbanStore;
  private readonly path: string;
  private cache: { key: FileStatKey; data: Record<string, WorkerDocument> } | null = null;
  private pendingRead: {
    key: FileStatKey;
    promise: Promise<Record<string, WorkerDocument>>;
  } | null = null;
  private readonly projectKeys = new Map<string, ProjectKeyCacheEntry>();

  constructor(
    directory = process.env.NEST_WORKERS_DATA_DIR ||
      join(homedir(), ".local/share/nest-apps/workers"),
  ) {
    this.lock = new KanbanStore(directory);
    this.path = join(directory, "workers.json");
  }

  get directory(): string {
    return this.lock.directory;
  }

  async projectKey(projectPath: string): Promise<string> {
    const cached = this.projectKeys.get(projectPath);
    let info: Stats;
    try {
      info = await lstat(projectPath);
    } catch {
      this.projectKeys.delete(projectPath);
      return (await this.lock.identity(projectPath)).id;
    }
    const realDirectory = info.isDirectory() && !info.isSymbolicLink();
    if (cached && realDirectory && cached.dev === info.dev && cached.ino === info.ino) {
      return cached.id;
    }
    try {
      const { id } = await this.lock.identity(projectPath);
      if (realDirectory) {
        if (
          !this.projectKeys.has(projectPath) &&
          this.projectKeys.size >= PROJECT_KEY_CACHE_LIMIT
        ) {
          const oldest = this.projectKeys.keys().next().value;
          if (oldest !== undefined) this.projectKeys.delete(oldest);
        }
        this.projectKeys.set(projectPath, { id, dev: info.dev, ino: info.ino });
      } else {
        this.projectKeys.delete(projectPath);
      }
      return id;
    } catch (error) {
      this.projectKeys.delete(projectPath);
      throw error;
    }
  }

  async propose(fields: Omit<WorkerProposal, "id">): Promise<WorkerProposal> {
    requireProposalProject(fields);
    const proposal = { ...fields, id: randomUUID() };
    profileFields({ ...proposal, settings: { [proposal.provider]: proposal.settings } });
    await this.lock.initialize();
    await atomicJson(join(this.lock.directory, `proposal-${proposal.id}.json`), proposal);
    return proposal;
  }

  async proposal(id: string): Promise<WorkerProposal> {
    if (!/^[0-9a-f-]{36}$/.test(id))
      throw new KanbanError("worker_proposal_not_found", "Worker proposal not found", 404);
    try {
      const proposal = JSON.parse(
        await readFile(join(this.lock.directory, `proposal-${id}.json`), "utf8"),
      ) as WorkerProposal;
      requireProposalProject(proposal);
      return proposal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new KanbanError("worker_proposal_not_found", "Worker proposal not found", 404);
      throw error;
    }
  }

  async approveProposal(proposal: WorkerProposal): Promise<WorkerProfile> {
    requireProposalProject(proposal);
    const result = await this.update(
      (data) => {
        if (proposal.target) {
          const { id, revision, updateSettings, clearSettings } = proposal.target;
          const worker = this.require(data, id, proposal.projectKey);
          if (retired(worker.profile))
            throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
          const isArchitect = id === WORKER_ARCHITECT_ID;
          const nextName = isArchitect ? worker.profile.name : text(proposal.name, "name", 120);
          const nextRole = isArchitect ? worker.profile.role : text(proposal.role, "role", 500);
          const nextInstructions = text(proposal.instructions, "instructions", 16_000, true);
          const nextCoordinates =
            !isArchitect && proposal.coordinates !== undefined
              ? proposal.coordinates
              : worker.profile.coordinates;
          const currentProviderSettings = worker.profile.settings[proposal.provider];
          const shouldUpdateSettings = !isArchitect && Boolean(updateSettings);
          const nextProviderSettings = shouldUpdateSettings
            ? clearSettings
              ? undefined
              : proposal.settings
            : currentProviderSettings;
          const settingsSame =
            !shouldUpdateSettings ||
            sameSessionSettings(currentProviderSettings, nextProviderSettings);
          const unchanged =
            worker.profile.name === nextName &&
            worker.profile.role === nextRole &&
            worker.profile.instructions === nextInstructions &&
            worker.profile.coordinates === nextCoordinates &&
            settingsSame;
          if (unchanged) return { profile: worker.profile, changed: false };
          if (worker.profile.revision !== revision)
            throw new KanbanError(
              "worker_changed",
              "Worker profile changed; request a new proposal",
            );
          worker.profile.name = nextName;
          worker.profile.role = nextRole;
          worker.profile.instructions = nextInstructions;
          if (nextCoordinates !== undefined) worker.profile.coordinates = nextCoordinates;
          if (shouldUpdateSettings) {
            if (clearSettings) delete worker.profile.settings[proposal.provider];
            else worker.profile.settings[proposal.provider] = { ...proposal.settings };
          }
          worker.profile.revision++;
          data[id] = worker;
          return { profile: worker.profile, changed: true };
        }
        const prior = data[proposal.id];
        if (prior) {
          if (retired(prior.profile))
            throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
          return { profile: prior.profile, changed: false };
        }
        const profile = {
          ...profileFields({ ...proposal, settings: { [proposal.provider]: proposal.settings } }),
          id: proposal.id,
          projectKey: proposal.projectKey,
          revision: 1,
        };
        data[profile.id] = { profile, memory: [] };
        return { profile, changed: true };
      },
      ({ changed }) => changed,
    );
    return result.profile;
  }

  async configure(
    id: string,
    projectKey: string | null,
    provider: WorkerProposal["provider"],
    choose: (profile: WorkerProfile) => Promise<WorkerProposal["settings"]>,
  ): Promise<WorkerProposal["settings"]> {
    await this.lock.initialize();
    return this.lock.withLock(`configure-${provider}-${id}`, async () => {
      const { profile } = await this.snapshot(id, projectKey);
      const existing = profile.settings[provider];
      if (existing) return existing;
      const settings = await choose(profile);
      return this.update((data) => {
        const worker = this.require(data, id, projectKey);
        if (worker.profile.settings[provider]) return worker.profile.settings[provider]!;
        worker.profile.settings[provider] = settings;
        worker.profile.revision++;
        return settings;
      });
    });
  }

  private async readFresh(): Promise<Record<string, WorkerDocument>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, WorkerDocument>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  private async read(): Promise<Record<string, WorkerDocument>> {
    let info: FileStatKey;
    try {
      info = statKeyFrom(await stat(this.path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache = null;
        return {};
      }
      throw error;
    }
    if (this.cache && sameStatKey(this.cache.key, info)) return this.cache.data;
    if (this.pendingRead && sameStatKey(this.pendingRead.key, info)) {
      return this.pendingRead.promise;
    }
    const promise = (async (): Promise<Record<string, WorkerDocument>> => {
      let handle: FileHandle | undefined;
      try {
        handle = await open(this.path, "r");
        const openedInfo = statKeyFrom(await handle.stat());
        if (this.cache && sameStatKey(this.cache.key, openedInfo)) return this.cache.data;
        const data = JSON.parse(await handle.readFile("utf8")) as Record<string, WorkerDocument>;
        this.cache = { key: openedInfo, data };
        return data;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.cache = null;
          return {};
        }
        throw error;
      } finally {
        await handle?.close();
      }
    })();
    const entry = { key: info, promise };
    this.pendingRead = entry;
    try {
      return await promise;
    } finally {
      if (this.pendingRead === entry) this.pendingRead = null;
    }
  }

  private async update<T>(
    mutate: (data: Record<string, WorkerDocument>) => T,
    persist?: (result: T) => boolean,
  ): Promise<T> {
    await this.lock.initialize();
    return this.lock.withLock("workers", async () => {
      const data = await this.readFresh();
      const result = mutate(data);
      if (persist?.(result) ?? true) {
        await atomicJson(this.path, data);
        try {
          this.cache = {
            key: statKeyFrom(await stat(this.path)),
            data: JSON.parse(JSON.stringify(data)) as Record<string, WorkerDocument>,
          };
        } catch {
          this.cache = null;
        }
      }
      return result;
    });
  }

  private require(
    data: Record<string, WorkerDocument>,
    id: string,
    projectKey: string | null,
  ): WorkerDocument {
    const worker = Object.hasOwn(data, id) ? data[id] : undefined;
    if (worker && visible(worker.profile, projectKey)) return worker;
    if (!worker && id === WORKER_ARCHITECT_ID)
      return { profile: structuredClone(architect), memory: [] };
    throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
  }

  async list(projectKey: string | null): Promise<WorkerProfile[]> {
    return this.listForProjects(projectKey === null ? [] : [projectKey]);
  }

  async listForProjects(projectKeys: readonly string[]): Promise<WorkerProfile[]> {
    const data = await this.read();
    const keys = new Set(projectKeys);
    return [
      data[WORKER_ARCHITECT_ID]?.profile ?? structuredClone(architect),
      ...Object.values(data)
        .map(({ profile }) => profile)
        .filter(
          (profile) =>
            profile.id !== WORKER_ARCHITECT_ID &&
            profile.projectKey !== null &&
            keys.has(profile.projectKey),
        ),
    ];
  }

  async move(id: string, projectKey: string, targetIndex: number): Promise<WorkerProfile[]> {
    const result = await this.update(
      (data) => {
        const entries = Object.entries(data);
        const projectIndexes = entries.flatMap(([, { profile }], index) =>
          profile.projectKey !== null &&
          profile.projectKey === projectKey &&
          profile.id !== WORKER_ARCHITECT_ID
            ? [index]
            : [],
        );
        if (
          !Number.isInteger(targetIndex) ||
          targetIndex < 0 ||
          targetIndex >= projectIndexes.length
        )
          throw new KanbanError(
            "validation_failed",
            "targetIndex must be an integer within the project's worker list",
            400,
          );
        const projectEntries = projectIndexes.map((position) => entries[position]!);
        const index = projectEntries.findIndex(([key]) => key === id);
        if (index < 0)
          throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
        const moved = index !== targetIndex;
        if (moved) {
          const [entry] = projectEntries.splice(index, 1);
          projectEntries.splice(targetIndex, 0, entry!);
          projectIndexes.forEach((position, index) => {
            entries[position] = projectEntries[index]!;
          });
          // JSON key order stores the worker order. Keep other entries in their original slots.
          for (const [key] of entries) delete data[key];
          for (const [key, worker] of entries) data[key] = worker;
        }
        return {
          profiles: projectEntries.map(([, worker]) => worker.profile),
          moved,
        };
      },
      ({ moved }) => moved,
    );
    return result.profiles;
  }

  async retiredIds(): Promise<Set<string>> {
    return new Set(
      Object.values(await this.read())
        .filter(({ profile }) => retired(profile))
        .map(({ profile }) => profile.id),
    );
  }

  async availableSnapshot(id: string, projectKey: string | null): Promise<WorkerDocument> {
    const worker = await this.snapshot(id, projectKey);
    if (retired(worker.profile))
      throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
    return worker;
  }

  // Historical profiles still back their existing sessions and their memory.
  async snapshot(id: string, projectKey: string | null): Promise<WorkerDocument> {
    const worker = this.require(await this.read(), id, projectKey);
    return {
      profile: worker.profile,
      memory: worker.memory.filter(
        (entry) => entry.projectKey === null || entry.projectKey === projectKey,
      ),
    };
  }

  async create(fields: ProfileFields, projectKey: string, id?: string): Promise<WorkerProfile> {
    if (!projectKey)
      throw new KanbanError(
        "worker_project_required",
        "Choose a project to create the worker",
        400,
      );
    if (id === WORKER_ARCHITECT_ID)
      throw new KanbanError("conflict", "Worker identifier is reserved");
    const validated = profileFields(fields);
    const workerId = id ?? randomUUID();
    const result = await this.update(
      (data) => {
        if (id !== undefined && Object.hasOwn(data, id)) {
          const existing = data[id]!;
          if (retired(existing.profile) || existing.profile.projectKey !== projectKey)
            throw new KanbanError("conflict", "Worker identifier was reused");
          return { profile: existing.profile, created: false };
        }
        const profile: WorkerProfile = { ...validated, id: workerId, projectKey, revision: 1 };
        data[profile.id] = { profile, memory: [] };
        return { profile, created: true };
      },
      ({ created }) => created,
    );
    return result.profile;
  }

  async patch(
    id: string,
    projectKey: string,
    mutate: (profile: WorkerProfile) => {
      name?: string;
      role?: string;
      instructions?: string;
      coordinates?: boolean;
      providerSettings?: { provider: KanbanProvider; value: SessionSettings | null };
    },
    expectedRevision?: number,
  ): Promise<WorkerProfile> {
    if (!projectKey)
      throw new KanbanError(
        "worker_project_required",
        "Choose a project to update the worker",
        400,
      );
    if (id === WORKER_ARCHITECT_ID)
      throw new KanbanError(
        "invalid_worker",
        "The system Architect cannot be modified with this tool",
        400,
      );
    const result = await this.update(
      (data) => {
        const worker = this.require(data, id, projectKey);
        if (retired(worker.profile))
          throw new KanbanError("worker_not_found", "Worker not found in this project", 404);
        if (expectedRevision !== undefined && worker.profile.revision !== expectedRevision)
          throw new KanbanError("worker_changed", "Worker profile changed; reload before saving");
        const changes = mutate(structuredClone(worker.profile));
        const nextName =
          changes.name !== undefined ? text(changes.name, "name", 120) : worker.profile.name;
        const nextRole =
          changes.role !== undefined ? text(changes.role, "role", 500) : worker.profile.role;
        const nextInstructions =
          changes.instructions !== undefined
            ? text(changes.instructions, "instructions", 16_000)
            : worker.profile.instructions;
        const nextCoordinates =
          changes.coordinates !== undefined ? changes.coordinates : worker.profile.coordinates;
        let settingsChanged = false;
        const nextSettings = { ...worker.profile.settings };
        if (changes.providerSettings) {
          const { provider, value } = changes.providerSettings;
          const current = worker.profile.settings[provider];
          if (value === null) {
            if (current !== undefined) {
              delete nextSettings[provider];
              settingsChanged = true;
            }
          } else if (!sameSessionSettings(current, value)) {
            nextSettings[provider] = { ...value };
            settingsChanged = true;
          }
        }
        const changed =
          worker.profile.name !== nextName ||
          worker.profile.role !== nextRole ||
          worker.profile.instructions !== nextInstructions ||
          worker.profile.coordinates !== nextCoordinates ||
          settingsChanged;
        if (!changed) return { profile: worker.profile, changed: false };
        worker.profile = {
          ...worker.profile,
          name: nextName,
          role: nextRole,
          instructions: nextInstructions,
          ...(nextCoordinates !== undefined ? { coordinates: nextCoordinates } : {}),
          settings: nextSettings,
          revision: worker.profile.revision + 1,
        };
        data[id] = worker;
        return { profile: worker.profile, changed: true };
      },
      ({ changed }) => changed,
    );
    return result.profile;
  }

  async edit(
    id: string,
    projectKey: string | null,
    revision: number,
    fields: ProfileFields,
  ): Promise<WorkerProfile> {
    return this.update((data) => {
      const worker = this.require(data, id, projectKey);
      if (worker.profile.revision !== revision)
        throw new KanbanError("worker_changed", "Worker profile changed; reload before saving");
      const fieldsToSave =
        id === WORKER_ARCHITECT_ID
          ? {
              ...architect,
              instructions: text(fields.instructions, "instructions", 16_000, true),
              settings: fields.settings,
            }
          : profileFields(fields);
      worker.profile = { ...worker.profile, ...fieldsToSave, revision: revision + 1 };
      data[id] = worker;
      return worker.profile;
    });
  }

  async changeMemory(
    id: string,
    projectKey: string | null,
    change: MemoryChange,
    onAdd?: () => void,
  ): Promise<WorkerMemoryEntry[]> {
    return this.update((data) => {
      const worker = this.require(data, id, projectKey);
      if (change.action === "add") {
        const scope = change.scope === "project" ? projectKey : worker.profile.projectKey;
        if (change.scope === "project" && scope === null)
          throw new KanbanError("invalid_worker", "Open a project to save project memory", 400);
        const entry: WorkerMemoryEntry = {
          id: randomUUID(),
          kind: change.kind,
          projectKey: scope,
          text: text(change.text, "memory", memoryLimits[change.kind]),
        };
        const problem = memoryContentProblem(entry.text);
        if (problem) throw new KanbanError("memory_unsafe", problem, 400);
        if (
          !worker.memory.some(
            (item) =>
              item.kind === entry.kind &&
              item.projectKey === entry.projectKey &&
              item.text === entry.text,
          )
        ) {
          worker.memory.push(entry);
          onAdd?.();
        }
      } else {
        const entry = worker.memory.find(
          (item) =>
            item.id === change.id && (item.projectKey === null || item.projectKey === projectKey),
        );
        if (!entry) throw new KanbanError("memory_not_found", "Memory entry not found", 404);
        if (entry.text !== change.expectedText)
          throw new KanbanError("memory_changed", "Memory entry changed; reload before saving");
        if (change.action === "remove")
          worker.memory = worker.memory.filter((item) => item !== entry);
        else {
          const replacement = text(change.text, "memory", memoryLimits[entry.kind]);
          const problem = memoryContentProblem(replacement);
          if (problem) throw new KanbanError("memory_unsafe", problem, 400);
          entry.text = replacement;
        }
      }
      const totals = new Map<string, number>();
      for (const entry of worker.memory) {
        const key = `${entry.projectKey ?? ""}:${entry.kind}`;
        const size = (totals.get(key) ?? 0) + entry.text.length + (totals.has(key) ? 2 : 0);
        if (size > memoryLimits[entry.kind])
          throw new KanbanError("memory_full", "Worker memory is full; shorten or remove an entry");
        totals.set(key, size);
      }
      data[id] = worker;
      return worker.memory.filter(
        (entry) => entry.projectKey === null || entry.projectKey === projectKey,
      );
    });
  }

  async curate(
    id: string,
    projectKey: string | null,
    input: Record<string, unknown>,
    requestId?: string,
  ): Promise<WorkerMemoryResult> {
    if (input.target !== "memory" && input.target !== "user")
      return memoryFailure("invalid_request", "Set target to memory or user.");
    const scope =
      input.scope === undefined ? (projectKey === null ? "worker" : "project") : input.scope;
    if (scope !== "worker" && scope !== "project")
      return memoryFailure("invalid_request", "Set scope to worker or project.");
    if (scope === "project" && projectKey === null)
      return memoryFailure("invalid_request", "Open a project to edit project memory.");
    const operations = input.operations === undefined ? [input] : input.operations;
    if (!Array.isArray(operations) || !operations.length)
      return memoryFailure("invalid_request", "Supply a nonempty operations array.");
    const kind = input.target === "memory" ? "notes" : "user";
    return this.update<WorkerMemoryResult>(
      (data) => {
        const worker = this.require(data, id, projectKey);
        const previous = requestId && worker.pendingMemoryResults?.[requestId];
        if (previous)
          return previous.projectKey === projectKey
            ? previous.result
            : memoryFailure("invalid_request", "Worker memory request identifier was reused.");
        const targetProject = scope === "project" ? projectKey : worker.profile.projectKey;
        const inTarget = (entry: WorkerMemoryEntry) =>
          entry.kind === kind && entry.projectKey === targetProject;
        const change = curateMemory(
          worker.memory.filter(inTarget),
          kind,
          targetProject,
          scope,
          operations,
        );
        if ("entries" in change) {
          const replacements = new Map(change.entries.map((entry) => [entry.id, entry]));
          const retained = worker.memory.flatMap((entry) => {
            if (!inTarget(entry)) return [entry];
            const replacement = replacements.get(entry.id);
            replacements.delete(entry.id);
            return replacement ? [replacement] : [];
          });
          worker.memory = [...retained, ...replacements.values()];
          if (requestId)
            (worker.pendingMemoryResults ??= {})[requestId] = { projectKey, result: change.result };
          data[id] = worker;
        }
        return change.result;
      },
      (result) => result.success,
    );
  }

  async acknowledgeMemory(id: string, projectKey: string | null, requestId: string): Promise<void> {
    await this.update(
      (data) => {
        const worker = this.require(data, id, projectKey);
        const pending = worker.pendingMemoryResults;
        if (pending?.[requestId]?.projectKey !== projectKey) return false;
        delete pending[requestId];
        if (!Object.keys(pending).length) delete worker.pendingMemoryResults;
        return true;
      },
      (changed) => changed,
    );
  }
}
