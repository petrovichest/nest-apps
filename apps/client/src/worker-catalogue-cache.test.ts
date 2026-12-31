import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerCatalogue } from "@codexnest/protocol";
import {
  fetchWorkerCatalogue,
  prefetchWorkerCatalogue,
  readCachedWorkerCatalogue,
  sameWorkerCatalogue,
  writeCachedWorkerCatalogue,
  type WorkerCatalogueApi,
} from "./worker-catalogue-cache";

function makeCatalogue(overrides?: {
  instructions?: string;
  leadName?: string;
  revision?: number;
}): WorkerCatalogue {
  const instructions = overrides?.instructions ?? "";
  return {
    common: [
      {
        id: "architect",
        name: "Архитектор работников",
        role: "Помогает создать работника",
        instructions,
        projectKey: null,
        settings: {},
        revision: 0,
      },
    ],
    projects: [
      {
        projectId: "project-nest",
        workers: [
          {
            id: "lead",
            name: overrides?.leadName ?? "Тимлид",
            role: "Планирует работу",
            instructions,
            projectKey: "key-nest",
            coordinates: true,
            settings: { codex: { collaborationMode: "default", model: "gpt-5" } },
            revision: overrides?.revision ?? 1,
          },
        ],
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("worker-catalogue-cache", () => {
  it("isolates in-memory cache by api instance and projectIds", () => {
    const apiA: WorkerCatalogueApi = { workerCatalogue: vi.fn() };
    const apiB: WorkerCatalogueApi = { workerCatalogue: vi.fn() };
    const catalogue = makeCatalogue();

    writeCachedWorkerCatalogue(apiA, ["project-nest"], catalogue);

    expect(readCachedWorkerCatalogue(apiA, ["project-nest"])).toBe(catalogue);
    expect(readCachedWorkerCatalogue(apiA, ["other-project"])).toBeUndefined();
    expect(readCachedWorkerCatalogue(apiB, ["project-nest"])).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  it("warms sessionStorage per baseUrl and always strips instructions", () => {
    const apiA: WorkerCatalogueApi = {
      settings: { baseUrl: "https://nest-a.example" },
      workerCatalogue: vi.fn(),
    };
    const apiAReloaded: WorkerCatalogueApi = {
      settings: { baseUrl: "https://nest-a.example" },
      workerCatalogue: vi.fn(),
    };
    const apiB: WorkerCatalogueApi = {
      settings: { baseUrl: "https://nest-b.example" },
      workerCatalogue: vi.fn(),
    };
    const apiEmptyBase: WorkerCatalogueApi = {
      settings: { baseUrl: "   " },
      workerCatalogue: vi.fn(),
    };

    const fullCatalogue = makeCatalogue({ instructions: "Very long secret instructions" });
    writeCachedWorkerCatalogue(apiA, ["project-nest"], fullCatalogue);
    writeCachedWorkerCatalogue(apiEmptyBase, ["project-nest"], fullCatalogue);

    expect(sessionStorage.length).toBe(1);
    const storedRaw = sessionStorage.getItem(sessionStorage.key(0)!)!;
    expect(storedRaw).not.toContain("Very long secret instructions");

    const restored = readCachedWorkerCatalogue(apiAReloaded, ["project-nest"]);
    expect(restored).toEqual(makeCatalogue({ instructions: "" }));
    expect(restored?.common[0]?.instructions).toBe("");
    expect(restored?.projects[0]?.workers[0]?.instructions).toBe("");
    expect(readCachedWorkerCatalogue(apiB, ["project-nest"])).toBeUndefined();
  });

  it("recovers safely from corrupted JSON and throwing sessionStorage", () => {
    const api: WorkerCatalogueApi = {
      settings: { baseUrl: "https://broken.example" },
      workerCatalogue: vi.fn(),
    };

    sessionStorage.setItem("codexnest.workerCatalogue.v1:https://broken.example", "{not-json");
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toBeUndefined();

    const catalogue = makeCatalogue();
    writeCachedWorkerCatalogue(api, ["project-nest"], catalogue);
    expect(readCachedWorkerCatalogue({ settings: api.settings }, ["project-nest"])).toEqual(
      catalogue,
    );

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    const isolatedApi: WorkerCatalogueApi = {
      settings: { baseUrl: "https://private.example" },
    };
    expect(() =>
      writeCachedWorkerCatalogue(isolatedApi, ["project-nest"], catalogue),
    ).not.toThrow();
    expect(readCachedWorkerCatalogue(isolatedApi, ["project-nest"])).toBe(catalogue);
    expect(
      readCachedWorkerCatalogue({ settings: isolatedApi.settings }, ["project-nest"]),
    ).toBeUndefined();
  });

  it("deduplicates concurrent requests and allows force refresh without stale overwrite", async () => {
    const first = deferred<WorkerCatalogue>();
    const forced = deferred<WorkerCatalogue>();
    const workerCatalogue = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(forced.promise);
    const api: WorkerCatalogueApi = {
      settings: { baseUrl: "https://dedup.example" },
      workerCatalogue,
    };

    const p1 = fetchWorkerCatalogue(api, ["project-nest"]);
    const p2 = fetchWorkerCatalogue(api, ["project-nest"]);
    expect(p1).toBe(p2);
    expect(workerCatalogue).toHaveBeenCalledTimes(1);

    const pForce = fetchWorkerCatalogue(api, ["project-nest"], { force: true });
    expect(pForce).not.toBe(p1);
    expect(workerCatalogue).toHaveBeenCalledTimes(2);

    const freshCatalogue = makeCatalogue({ leadName: "Свежий Тимлид", revision: 2 });
    forced.resolve(freshCatalogue);
    await expect(pForce).resolves.toEqual(freshCatalogue);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(freshCatalogue);

    const staleCatalogue = makeCatalogue({ leadName: "Старый Тимлид", revision: 1 });
    first.resolve(staleCatalogue);
    await expect(p1).resolves.toEqual(freshCatalogue);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(freshCatalogue);
  });

  it("drops stale in-flight promise on writeCachedWorkerCatalogue and returns fresh cached data", async () => {
    const staleRequest = deferred<WorkerCatalogue>();
    const nextRequest = deferred<WorkerCatalogue>();
    const workerCatalogue = vi
      .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
      .mockReturnValueOnce(staleRequest.promise)
      .mockReturnValueOnce(nextRequest.promise);
    const api: WorkerCatalogueApi = {
      settings: { baseUrl: "https://write-invalidates-inflight.example" },
      workerCatalogue,
    };

    const pStale = fetchWorkerCatalogue(api, ["project-nest"]);
    expect(workerCatalogue).toHaveBeenCalledTimes(1);

    const locallyMutated = makeCatalogue({ leadName: "Локальный порядок", revision: 2 });
    writeCachedWorkerCatalogue(api, ["project-nest"], locallyMutated);

    const pNext = fetchWorkerCatalogue(api, ["project-nest"]);
    expect(pNext).not.toBe(pStale);
    expect(workerCatalogue).toHaveBeenCalledTimes(2);

    const staleResponse = makeCatalogue({ leadName: "Устаревший ответ", revision: 1 });
    staleRequest.resolve(staleResponse);
    await expect(pStale).resolves.toEqual(locallyMutated);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(locallyMutated);

    const serverLatest = makeCatalogue({ leadName: "Актуальный ответ", revision: 3 });
    nextRequest.resolve(serverLatest);
    await expect(pNext).resolves.toEqual(serverLatest);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(serverLatest);
  });

  it("handles prefetchWorkerCatalogue safely for missing method, rejections, and warm cache", async () => {
    expect(() => prefetchWorkerCatalogue({}, ["project-nest"])).not.toThrow();

    const failingApi: WorkerCatalogueApi = {
      workerCatalogue: vi.fn().mockRejectedValue(new Error("offline")),
    };
    prefetchWorkerCatalogue(failingApi, ["project-nest"]);
    await Promise.resolve();
    expect(failingApi.workerCatalogue).toHaveBeenCalledTimes(1);

    const okApi: WorkerCatalogueApi = {
      workerCatalogue: vi.fn().mockResolvedValue(makeCatalogue()),
    };
    prefetchWorkerCatalogue(okApi, ["project-nest"]);
    prefetchWorkerCatalogue(okApi, ["project-nest"]);
    await vi.waitFor(() => {
      expect(readCachedWorkerCatalogue(okApi, ["project-nest"])).toEqual(makeCatalogue());
    });
    prefetchWorkerCatalogue(okApi, ["project-nest"]);
    expect(okApi.workerCatalogue).toHaveBeenCalledTimes(1);
  });

  it("compares catalogues structurally via sameWorkerCatalogue", () => {
    const base = makeCatalogue({ instructions: "" });
    const legacyInstructions = makeCatalogue({ instructions: "full legacy text" });
    const renamed = makeCatalogue({ leadName: "Другой" });

    expect(sameWorkerCatalogue(base, legacyInstructions)).toBe(true);
    expect(sameWorkerCatalogue(base, renamed)).toBe(false);
    expect(sameWorkerCatalogue(undefined, base)).toBe(false);
    expect(sameWorkerCatalogue(undefined, undefined)).toBe(true);
  });
});
