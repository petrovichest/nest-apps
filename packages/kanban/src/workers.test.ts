import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WORKER_ARCHITECT_ID } from "@codexnest/protocol";
import { atomicJson } from "./store.js";
import { curateMemory, memoryLimits, workerMemoryPrompt } from "./worker-memory.js";
import { WorkerStore } from "./workers.js";

it("shares profiles across app owners and confines memory to the canonical project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nest-workers-"));
  try {
    const first = new WorkerStore(directory);
    const second = new WorkerStore(directory);
    const project = join(directory, "project");
    const other = join(directory, "other");
    const alias = join(directory, "alias");
    await Promise.all([mkdir(project), mkdir(other)]);
    await symlink(project, alias);
    const [projectKey, sameProjectKey, otherKey] = await Promise.all([
      first.projectKey(project),
      second.projectKey(alias),
      second.projectKey(other),
    ]);
    const fields = { name: "Lead", role: "Plan work", instructions: "Check results", settings: {} };
    const projectWorker = await first.create(fields, projectKey);
    const architect = WORKER_ARCHITECT_ID;
    await expect(
      first.propose({
        ...fields,
        provider: "codex",
        projectKey: null,
        settings: { collaborationMode: "default" },
      }),
    ).rejects.toMatchObject({ code: "worker_project_required" });
    expect((await second.list(sameProjectKey)).map((worker) => worker.id)).toContain(
      projectWorker.id,
    );
    await expect(second.snapshot(projectWorker.id, otherKey)).rejects.toMatchObject({
      code: "worker_not_found",
    });
    await Promise.all([
      first.changeMemory(architect, projectKey, {
        action: "add",
        scope: "project",
        kind: "notes",
        text: "Use npm test",
      }),
      second.changeMemory(architect, otherKey, {
        action: "add",
        scope: "worker",
        kind: "user",
        text: "Keep replies short",
      }),
    ]);
    expect(
      (await first.snapshot(architect, sameProjectKey)).memory.map((entry) => entry.text).sort(),
    ).toEqual(["Keep replies short", "Use npm test"]);
    expect((await first.snapshot(architect, otherKey)).memory.map((entry) => entry.text)).toEqual([
      "Keep replies short",
    ]);
    await second.edit(projectWorker.id, sameProjectKey, projectWorker.revision, {
      ...fields,
      name: "Team lead",
    });
    await expect(
      first.edit(projectWorker.id, sameProjectKey, projectWorker.revision, fields),
    ).rejects.toMatchObject({
      code: "worker_changed",
    });
    await first.edit(WORKER_ARCHITECT_ID, null, 0, {
      ...fields,
      settings: { codex: { collaborationMode: "default", model: "pinned" } },
    });
    expect((await second.snapshot(WORKER_ARCHITECT_ID, null)).profile.settings).toEqual({
      codex: { collaborationMode: "default", model: "pinned" },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("serializes concurrent retries of a worker move and profile edits across stores", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "nest-worker-order-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const first = new WorkerStore(directory);
  const second = new WorkerStore(directory);
  const project = "project";
  const fields = { role: "Review changes", instructions: "", settings: {} };
  const lead = await first.create({ ...fields, name: "Lead" }, project);
  const backend = await first.create({ ...fields, name: "Backend" }, project);
  const frontend = await first.create({ ...fields, name: "Frontend" }, project);

  const [firstMove, retry, edited] = await Promise.all([
    first.move(lead.id, project, 2),
    second.move(lead.id, project, 2),
    second.edit(backend.id, project, backend.revision, { ...fields, name: "Backend lead" }),
  ]);
  for (const order of [firstMove, retry])
    expect(order.map(({ id }) => id)).toStrictEqual([backend.id, frontend.id, lead.id]);
  const restarted = new WorkerStore(directory);
  expect((await restarted.list(project)).slice(1)).toStrictEqual([edited, frontend, lead]);
});

it("fits an atomic consolidation against the final budget and preserves existing scope and entry IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nest-worker-memory-"));
  try {
    const first = new WorkerStore(directory);
    const second = new WorkerStore(directory);
    const project = "this-project";
    const id = WORKER_ARCHITECT_ID;
    const keep = "Default command: npm test. Reports include file paths.";
    const obsolete = "x".repeat(2200 - keep.length - 2);
    for (const text of [keep, obsolete])
      await first.changeMemory(id, project, {
        action: "add",
        kind: "notes",
        scope: "project",
        text,
      });
    await first.changeMemory(id, project, {
      action: "add",
      kind: "notes",
      scope: "worker",
      text: "Review the tests first",
    });
    await first.changeMemory(id, "other-project", {
      action: "add",
      kind: "notes",
      scope: "project",
      text: "Use another test runner",
    });

    const original = (await first.snapshot(id, project)).memory;
    const add = { action: "add", content: "Use fixtures from the current project." };
    expect(await second.curate(id, project, { target: "memory", operations: [add] })).toMatchObject(
      {
        success: false,
        code: "memory_full",
        usage: "2200/2200",
        current_entries: [keep, obsolete],
      },
    );
    const patch = { action: "patch", old_text: "npm test", content: "npm test -- --run" };
    expect(
      await second.curate(id, project, {
        target: "memory",
        operations: [patch, { action: "remove", old_text: "missing entry" }],
      }),
    ).toMatchObject({ success: false, code: "memory_not_found" });
    expect((await first.snapshot(id, project)).memory).toEqual(original);

    const requestId = randomUUID();
    const batch = {
      target: "memory",
      scope: "project",
      operations: [add, patch, { action: "remove", old_text: obsolete }],
    };
    const result = await first.curate(id, project, batch, requestId);
    expect(result).toMatchObject({
      success: true,
      done: true,
      entry_count: 2,
      added_entries: { 1: add.content },
      patched_entries: { 2: keep },
      patched_entries_after: {
        2: "Default command: npm test -- --run. Reports include file paths.",
      },
      removed_entries: { 3: obsolete },
    });
    expect(await second.curate(id, project, batch, requestId)).toEqual(result);
    expect(await second.curate(id, "other-project", batch, requestId)).toMatchObject({
      success: false,
      code: "invalid_request",
    });
    await second.acknowledgeMemory(id, project, requestId);
    const duplicateAdd = await second.curate(id, project, { target: "memory", operations: [add] });
    expect(duplicateAdd).toMatchObject({
      success: true,
      entry_count: 2,
    });
    expect(duplicateAdd).not.toHaveProperty("added_entries");
    expect((await first.snapshot(id, project)).memory).toEqual([
      { ...original[0], text: "Default command: npm test -- --run. Reports include file paths." },
      original[2],
      expect.objectContaining({ kind: "notes", projectKey: project, text: add.content }),
    ]);
    expect((await first.snapshot(id, "other-project")).memory.map(({ text }) => text)).toEqual([
      "Review the tests first",
      "Use another test runner",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("uses whole-entry matches before substrings and rejects an ambiguous patch or a bulk wipe", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nest-worker-memory-matches-"));
  try {
    const workers = new WorkerStore(directory);
    const { id } = await workers.create(
      { name: "Reviewer", role: "Review", instructions: "", settings: {} },
      "project",
    );
    const call = (operations: unknown[]) =>
      workers.curate(id, "project", { target: "user", scope: "worker", operations });
    const add = (content: string) => ({ action: "add", content });
    const remove = (old_text: string) => ({ action: "remove", old_text });
    expect(
      await call([add("tea"), add("Refer to ‘tea’ — twice: tea"), add("tea is the default")]),
    ).toMatchObject({
      success: true,
      entry_count: 3,
      added_entries: {
        1: "tea",
        2: "Refer to ‘tea’ — twice: tea",
        3: "tea is the default",
      },
    });
    const removeOnly = await call([remove("tea")]);
    expect(removeOnly).toMatchObject({
      success: true,
      removed_entries: { 1: "tea" },
    });
    expect(removeOnly).not.toHaveProperty("added_entries");
    expect(await call([{ action: "patch", old_text: "tea", content: "coffee" }])).toMatchObject({
      success: false,
      code: "memory_ambiguous",
    });
    expect(
      await call([remove("Refer to 'tea' - twice: tea"), remove("tea is the default")]),
    ).toMatchObject({
      success: false,
      code: "memory_would_empty",
    });
    expect(await call([remove("Refer to 'tea' - twice: tea")])).toMatchObject({
      success: true,
      entry_count: 1,
    });
    expect(await call([remove("tea is the default"), add("Invisible\u200b text")])).toMatchObject({
      success: false,
      code: "memory_unsafe",
    });
    expect((await workers.snapshot(id, "project")).memory.map(({ text }) => text)).toEqual([
      "tea is the default",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("adds a high-usage cleanup reminder in workerMemoryPrompt at >= 85% and prioritizes remove on memory_full", () => {
  const belowNotes = "n".repeat(1869); // 1869 / 2200 = 84.95%
  const atNotes = "n".repeat(1870); // 1870 / 2200 = 85.00%
  const belowUser = "u".repeat(1168); // 1168 / 1375 = 84.95%
  const atUser = "u".repeat(1169); // 1169 / 1375 = 85.02%

  const belowLines = workerMemoryPrompt([
    { id: "1", kind: "notes", projectKey: "proj", text: belowNotes },
    { id: "2", kind: "user", projectKey: null, text: belowUser },
  ]);
  expect(belowLines[0]).toBe(
    `Предпочтения пользователя, общая память (1168/${memoryLimits.user} символов)`,
  );
  expect(belowLines[2]).toBe(`Рабочие заметки, проект (1869/${memoryLimits.notes} символов)`);

  const atLines = workerMemoryPrompt([
    { id: "1", kind: "notes", projectKey: "proj", text: atNotes },
    { id: "2", kind: "user", projectKey: null, text: atUser },
  ]);
  expect(atLines[0]).toContain(`1169/${memoryLimits.user} символов`);
  expect(atLines[0]).toContain("почти заполнено");
  expect(atLines[0]).toContain("remove");
  expect(atLines[2]).toContain(`1870/${memoryLimits.notes} символов`);
  expect(atLines[2]).toContain("почти заполнено");
  expect(atLines[2]).toContain("remove");

  const full = curateMemory(
    [{ id: "1", kind: "notes", projectKey: "proj", text: "x".repeat(memoryLimits.notes) }],
    "notes",
    "proj",
    "project",
    [{ action: "add", content: "new durable invariant" }],
  );
  expect(full.result).toMatchObject({
    success: false,
    code: "memory_full",
  });
  if (!full.result.success) {
    expect(full.result.error).toContain('action: "remove"');
    expect(full.result.error).toContain("obsolete entries");
    expect(full.result.error).toContain("one operations batch");
  }
});

it("supports idempotent create by ID, atomic patch, and extended approveProposal without clobbering missing settings", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "nest-worker-direct-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new WorkerStore(directory);

  const workerId = randomUUID();
  const created = await store.create(
    {
      name: "Backend",
      role: "API services",
      instructions: "Run tests",
      settings: {
        claude: { collaborationMode: "default", model: "claude-sonnet", reasoningEffort: "high" },
      },
    },
    "proj-a",
    workerId,
  );
  expect(created).toMatchObject({ id: workerId, projectKey: "proj-a", revision: 1 });
  expect(
    await store.create(
      {
        name: "Different",
        role: "Other",
        instructions: "Other",
        settings: {},
      },
      "proj-a",
      workerId,
    ),
  ).toEqual(created);
  await expect(
    store.create(
      { name: "Other", role: "Other", instructions: "Other", settings: {} },
      "proj-b",
      workerId,
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    store.create(
      { name: "Other", role: "Other", instructions: "Other", settings: {} },
      "proj-a",
      WORKER_ARCHITECT_ID,
    ),
  ).rejects.toMatchObject({ code: "conflict" });

  // propose_personality / propose_coordination without updateSettings must not create missing provider settings.
  const personalityProposal = await store.propose({
    provider: "codex",
    projectKey: "proj-a",
    name: created.name,
    role: created.role,
    instructions: "Run tests and typecheck",
    settings: { collaborationMode: "default" },
    target: {
      id: created.id,
      revision: created.revision,
      previousInstructions: created.instructions,
    },
  });
  const afterPersonality = await store.approveProposal(personalityProposal);
  expect(afterPersonality.revision).toBe(2);
  expect(afterPersonality.instructions).toBe("Run tests and typecheck");
  expect(afterPersonality.settings.codex).toBeUndefined();
  expect(afterPersonality.settings.claude).toEqual(created.settings.claude);
  expect(await store.approveProposal(personalityProposal)).toEqual(afterPersonality);

  const coordProposal = await store.propose({
    provider: "codex",
    projectKey: "proj-a",
    name: afterPersonality.name,
    role: afterPersonality.role,
    instructions: afterPersonality.instructions,
    coordinates: true,
    settings: { collaborationMode: "default" },
    target: {
      id: afterPersonality.id,
      revision: afterPersonality.revision,
      previousInstructions: afterPersonality.instructions,
    },
  });
  const afterCoord = await store.approveProposal(coordProposal);
  expect(afterCoord.revision).toBe(3);
  expect(afterCoord.coordinates).toBe(true);
  expect(afterCoord.settings.codex).toBeUndefined();
  expect(await store.approveProposal(coordProposal)).toEqual(afterCoord);

  // Extended target proposal updates name, role, instructions, coordinates, and settings[provider].
  const updateProposal = await store.propose({
    provider: "codex",
    projectKey: "proj-a",
    name: "Backend Lead",
    role: "Own backend architecture",
    instructions: "Run tests, typecheck, and check compatibility",
    coordinates: false,
    settings: { collaborationMode: "default", model: "codex-model", reasoningEffort: "high" },
    target: {
      id: afterCoord.id,
      revision: afterCoord.revision,
      previousInstructions: afterCoord.instructions,
      updateSettings: true,
    },
  });
  const afterUpdate = await store.approveProposal(updateProposal);
  expect(afterUpdate).toMatchObject({
    id: workerId,
    name: "Backend Lead",
    role: "Own backend architecture",
    instructions: "Run tests, typecheck, and check compatibility",
    coordinates: false,
    revision: 4,
    settings: {
      claude: created.settings.claude,
      codex: { collaborationMode: "default", model: "codex-model", reasoningEffort: "high" },
    },
  });
  expect(await store.approveProposal(updateProposal)).toEqual(afterUpdate);

  // Proposal with clearSettings deletes only the proposal's provider settings.
  const clearProposal = await store.propose({
    provider: "codex",
    projectKey: "proj-a",
    name: afterUpdate.name,
    role: afterUpdate.role,
    instructions: afterUpdate.instructions,
    settings: { collaborationMode: "default" },
    target: {
      id: afterUpdate.id,
      revision: afterUpdate.revision,
      previousInstructions: afterUpdate.instructions,
      updateSettings: true,
      clearSettings: true,
    },
  });
  const afterClear = await store.approveProposal(clearProposal);
  expect(afterClear.revision).toBe(5);
  expect(afterClear.settings.codex).toBeUndefined();
  expect(afterClear.settings.claude).toEqual(created.settings.claude);
  expect(await store.approveProposal(clearProposal)).toEqual(afterClear);

  // Atomic patch checks revision, preserves other providers, and rejects architect.
  await expect(store.patch(workerId, "proj-a", () => ({ name: "Stale" }), 1)).rejects.toMatchObject(
    { code: "worker_changed" },
  );
  await expect(
    store.patch(WORKER_ARCHITECT_ID, "proj-a", () => ({ name: "Hacked" })),
  ).rejects.toMatchObject({ code: "invalid_worker" });
  const patched = await store.patch(
    workerId,
    "proj-a",
    () => ({
      name: "Backend Engineer",
      providerSettings: {
        provider: "codex",
        value: { collaborationMode: "default", model: "codex-fast" },
      },
    }),
    afterClear.revision,
  );
  expect(patched.revision).toBe(6);
  expect(patched.name).toBe("Backend Engineer");
  expect(patched.settings).toEqual({
    claude: created.settings.claude,
    codex: { collaborationMode: "default", model: "codex-fast" },
  });

  // Architect target proposal only updates instructions (never name/role/coordinates/settings).
  const architectProposal = await store.propose({
    provider: "codex",
    projectKey: null,
    name: "Renamed Architect",
    role: "Different role",
    instructions: "Always inspect AGENTS.md first",
    coordinates: true,
    settings: { collaborationMode: "default", model: "codex-model" },
    target: {
      id: WORKER_ARCHITECT_ID,
      revision: 0,
      previousInstructions: "",
      updateSettings: true,
    },
  });
  const updatedArchitect = await store.approveProposal(architectProposal);
  expect(updatedArchitect).toMatchObject({
    id: WORKER_ARCHITECT_ID,
    name: "Архитектор работников",
    role: "Создаёт работников вместе с пользователем",
    instructions: "Always inspect AGENTS.md first",
    settings: {},
    revision: 1,
  });
  expect(updatedArchitect.coordinates).toBeUndefined();

  // Retired worker cannot be reused by create(id) or patched.
  const registry = join(directory, "workers.json");
  const raw = JSON.parse(await readFile(registry, "utf8"));
  raw[workerId].profile.projectKey = null;
  await atomicJson(registry, raw);
  await expect(
    store.create(
      { name: "Recreated", role: "Role", instructions: "Do work", settings: {} },
      "proj-a",
      workerId,
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(store.patch(workerId, "proj-a", () => ({ name: "Edited" }))).rejects.toMatchObject({
    code: "worker_not_found",
  });
});
