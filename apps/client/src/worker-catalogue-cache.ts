import type { WorkerCatalogue, WorkerProfile } from "@codexnest/protocol";
import { application } from "./application";

export type WorkerCatalogueApi = {
  settings?: { baseUrl?: string };
  workerCatalogue?: (projectIds: string[]) => Promise<WorkerCatalogue>;
};

const STORAGE_KEY_PREFIX = `${application.storagePrefix}.workerCatalogue.v1:`;
const MAX_SESSION_ENTRIES = 4;

const memoryCache = new WeakMap<object, Map<string, WorkerCatalogue>>();
const inFlightRequests = new WeakMap<object, Map<string, Promise<WorkerCatalogue>>>();
const cacheGenerations = new WeakMap<object, Map<string, number>>();

function projectIdsKey(projectIds: readonly string[]): string {
  return JSON.stringify(projectIds);
}

function getOrCreateMap<V>(store: WeakMap<object, Map<string, V>>, api: object): Map<string, V> {
  let map = store.get(api);
  if (!map) {
    map = new Map<string, V>();
    store.set(api, map);
  }
  return map;
}

function currentGeneration(api: object, key: string): number {
  return cacheGenerations.get(api)?.get(key) ?? 0;
}

function bumpGeneration(api: object, key: string): number {
  const generations = getOrCreateMap(cacheGenerations, api);
  const next = (generations.get(key) ?? 0) + 1;
  generations.set(key, next);
  return next;
}

function storageKeyForApi(api: WorkerCatalogueApi): string | null {
  const baseUrl = api.settings?.baseUrl?.trim();
  if (!baseUrl) return null;
  return `${STORAGE_KEY_PREFIX}${baseUrl}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkerProfile(value: unknown): value is WorkerProfile {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    (value.projectKey === null || typeof value.projectKey === "string") &&
    typeof value.name === "string" &&
    typeof value.role === "string" &&
    typeof value.instructions === "string" &&
    (value.coordinates === undefined || typeof value.coordinates === "boolean") &&
    isRecord(value.settings) &&
    typeof value.revision === "number"
  );
}

function isWorkerCatalogue(value: unknown): value is WorkerCatalogue {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.common) || !value.common.every(isWorkerProfile)) return false;
  if (!Array.isArray(value.projects)) return false;
  return value.projects.every(
    (group) =>
      isRecord(group) &&
      typeof group.projectId === "string" &&
      Array.isArray(group.workers) &&
      group.workers.every(isWorkerProfile),
  );
}

function stripProfileInstructions(profile: WorkerProfile): WorkerProfile {
  return profile.instructions === "" ? profile : { ...profile, instructions: "" };
}

function stripCatalogueInstructions(catalogue: WorkerCatalogue): WorkerCatalogue {
  return {
    common: catalogue.common.map(stripProfileInstructions),
    projects: catalogue.projects.map((group) => ({
      projectId: group.projectId,
      workers: group.workers.map(stripProfileInstructions),
    })),
  };
}

function readSessionStorageCatalogue(
  api: WorkerCatalogueApi,
  key: string,
): WorkerCatalogue | undefined {
  const storageKey = storageKeyForApi(api);
  if (!storageKey) return undefined;
  try {
    if (typeof sessionStorage === "undefined") return undefined;
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.entries)) return undefined;
    const entry = parsed.entries[key];
    return isWorkerCatalogue(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function writeSessionStorageCatalogue(
  api: WorkerCatalogueApi,
  key: string,
  catalogue: WorkerCatalogue,
): void {
  const storageKey = storageKeyForApi(api);
  if (!storageKey) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    let entries: Record<string, WorkerCatalogue> = {};
    const raw = sessionStorage.getItem(storageKey);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && isRecord(parsed.entries)) {
          for (const [entryKey, value] of Object.entries(parsed.entries)) {
            if (isWorkerCatalogue(value)) entries[entryKey] = value;
          }
        }
      } catch {
        entries = {};
      }
    }
    delete entries[key];
    entries[key] = stripCatalogueInstructions(catalogue);
    const keys = Object.keys(entries);
    while (keys.length > MAX_SESSION_ENTRIES) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete entries[oldest];
    }
    sessionStorage.setItem(storageKey, JSON.stringify({ entries }));
  } catch {
    // Ignore private mode, quota exceeded, or unavailable sessionStorage errors.
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
      if (!sameValue(a[index], b[index])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(right, key) && sameValue(left[key], right[key]),
  );
}

function sameWorkerProfile(a: WorkerProfile, b: WorkerProfile): boolean {
  return (
    a.id === b.id &&
    a.projectKey === b.projectKey &&
    a.name === b.name &&
    a.role === b.role &&
    a.coordinates === b.coordinates &&
    a.revision === b.revision &&
    sameValue(a.settings, b.settings)
  );
}

export function sameWorkerCatalogue(
  a: WorkerCatalogue | undefined,
  b: WorkerCatalogue | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.common.length !== b.common.length || a.projects.length !== b.projects.length) {
    return false;
  }
  for (let index = 0; index < a.common.length; index++) {
    if (!sameWorkerProfile(a.common[index]!, b.common[index]!)) return false;
  }
  for (let index = 0; index < a.projects.length; index++) {
    const left = a.projects[index]!;
    const right = b.projects[index]!;
    if (left.projectId !== right.projectId || left.workers.length !== right.workers.length) {
      return false;
    }
    for (let workerIndex = 0; workerIndex < left.workers.length; workerIndex++) {
      if (!sameWorkerProfile(left.workers[workerIndex]!, right.workers[workerIndex]!)) {
        return false;
      }
    }
  }
  return true;
}

export function readCachedWorkerCatalogue(
  api: WorkerCatalogueApi,
  projectIds: readonly string[],
): WorkerCatalogue | undefined {
  if (!api || typeof api !== "object") return undefined;
  const key = projectIdsKey(projectIds);
  const inMemory = memoryCache.get(api)?.get(key);
  if (inMemory) return inMemory;
  return readSessionStorageCatalogue(api, key);
}

export function writeCachedWorkerCatalogue(
  api: WorkerCatalogueApi,
  projectIds: readonly string[],
  catalogue: WorkerCatalogue,
): void {
  if (!api || typeof api !== "object") return;
  const key = projectIdsKey(projectIds);
  bumpGeneration(api, key);
  inFlightRequests.get(api)?.delete(key);
  getOrCreateMap(memoryCache, api).set(key, catalogue);
  writeSessionStorageCatalogue(api, key, catalogue);
}

export function fetchWorkerCatalogue(
  api: WorkerCatalogueApi,
  projectIds: readonly string[],
  options?: { force?: boolean },
): Promise<WorkerCatalogue> {
  if (!api || typeof api !== "object" || typeof api.workerCatalogue !== "function") {
    return Promise.reject(new Error("workerCatalogue is unavailable"));
  }
  const key = projectIdsKey(projectIds);
  const inFlight = getOrCreateMap(inFlightRequests, api);
  if (!options?.force) {
    const existing = inFlight.get(key);
    if (existing) return existing;
  }

  const generation = bumpGeneration(api, key);
  const request = api.workerCatalogue([...projectIds]).then((catalogue) => {
    if (currentGeneration(api, key) === generation) {
      getOrCreateMap(memoryCache, api).set(key, catalogue);
      writeSessionStorageCatalogue(api, key, catalogue);
      return catalogue;
    }
    return memoryCache.get(api)?.get(key) ?? catalogue;
  });

  inFlight.set(key, request);
  const cleanup = () => {
    if (inFlight.get(key) === request) inFlight.delete(key);
  };
  void request.then(cleanup, cleanup);
  return request;
}

export function prefetchWorkerCatalogue(
  api: WorkerCatalogueApi,
  projectIds: readonly string[],
): void {
  if (!api || typeof api !== "object" || typeof api.workerCatalogue !== "function") return;
  const key = projectIdsKey(projectIds);
  if (memoryCache.get(api)?.has(key)) return;
  void fetchWorkerCatalogue(api, projectIds).catch(() => undefined);
}
