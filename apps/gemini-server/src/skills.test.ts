import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readArchitectSkill } from "@nest-apps/kanban";
import {
  builtinGeminiSkillsRoot,
  ensureGeminiBuiltinSkills,
  expandGeminiSkill,
  listGeminiSkills,
  resolveGeminiSkillPath,
  syncNativeSkillsConfig,
} from "./skills";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "gemini-skills-test-"));
  tempDirs.push(root);
  const cwd = join(root, "project");
  const configDir = join(root, "config");
  const nativeDir = join(root, "native");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(nativeDir, { recursive: true }),
  ]);
  return { root, cwd, configDir, nativeDir };
}

describe("GeminiNest built-in grilling skill and slash expansion", () => {
  it("discovers built-in grilling as system skill and lets user or repo skills override it", async () => {
    const { cwd, configDir, nativeDir } = await workspace();
    const builtinPath = await realpath(await ensureGeminiBuiltinSkills(nativeDir));
    expect(builtinPath).toBe(
      join(await realpath(builtinGeminiSkillsRoot(nativeDir)), "grilling", "SKILL.md"),
    );

    const initial = await listGeminiSkills({ cwd, configDir, nativeDir });
    const builtin = initial.skills.find((item) => item.name === "grilling");
    expect(builtin).toMatchObject({
      name: "grilling",
      scope: "system",
      path: builtinPath,
      enabled: true,
    });

    // resolveGeminiSkillPath accepts built-in grilling path
    const resolved = await resolveGeminiSkillPath({
      path: builtinPath,
      cwd,
      projectPaths: [cwd],
      threadCwds: [],
      configDir,
      nativeDir,
    });
    expect(resolved).toBe(builtinPath);

    // User skill overrides built-in grilling
    const userSkillDir = join(configDir, "skills", "grilling");
    await mkdir(userSkillDir, { recursive: true });
    const userSkillPath = join(userSkillDir, "SKILL.md");
    await writeFile(
      userSkillPath,
      "---\nname: grilling\ndescription: User grilling\n---\nUser body\n",
    );

    const withUser = await listGeminiSkills({ cwd, configDir, nativeDir });
    expect(withUser.skills.filter((item) => item.name === "grilling")).toHaveLength(1);
    expect(withUser.skills.find((item) => item.name === "grilling")).toMatchObject({
      scope: "user",
      description: "User grilling",
      path: await realpath(userSkillPath),
    });

    // Repo skill overrides user and built-in grilling
    const repoSkillDir = join(cwd, ".agents", "skills", "grilling");
    await mkdir(repoSkillDir, { recursive: true });
    const repoSkillPath = join(repoSkillDir, "SKILL.md");
    await writeFile(
      repoSkillPath,
      "---\nname: grilling\ndescription: Repo grilling\n---\nRepo body\n",
    );

    const withRepo = await listGeminiSkills({ cwd, configDir, nativeDir });
    expect(withRepo.skills.filter((item) => item.name === "grilling")).toHaveLength(1);
    expect(withRepo.skills.find((item) => item.name === "grilling")).toMatchObject({
      scope: "repo",
      description: "Repo grilling",
      path: await realpath(repoSkillPath),
    });
  });

  it("expands non-agy skills, respects disabling, and leaves native agy skills and unknown slash commands untouched", async () => {
    const { cwd, configDir, nativeDir } = await workspace();
    const builtinPath = await realpath(await ensureGeminiBuiltinSkills(nativeDir));

    const agySkillDir = join(nativeDir, "gemininest", "builtin", "skills", "conversations");
    await mkdir(agySkillDir, { recursive: true });
    await writeFile(
      join(agySkillDir, "SKILL.md"),
      "---\nname: conversations\ndescription: Native agy skill\n---\nNative body\n",
    );

    const expanded = await expandGeminiSkill({
      input: "/grilling stress-test my design",
      cwd,
      configDir,
      nativeDir,
    });
    expect(expanded).toContain(`<skill name="grilling" path=${JSON.stringify(builtinPath)}>`);
    expect(expanded).toContain("design tree");
    expect(expanded.endsWith("\n\n/grilling stress-test my design")).toBe(true);

    // Native agy builtin skill is not expanded by Nest when enabled
    expect(
      await expandGeminiSkill({
        input: "/conversations list",
        cwd,
        configDir,
        nativeDir,
      }),
    ).toBe("/conversations list");

    // Unknown slash command passes through untouched
    expect(
      await expandGeminiSkill({
        input: "/compact now",
        cwd,
        configDir,
        nativeDir,
      }),
    ).toBe("/compact now");

    // Disabling built-in grilling blocks both chat expansion and Architect skill
    const overrides = { [builtinPath]: false };
    await syncNativeSkillsConfig(nativeDir, overrides);
    const catalog = await listGeminiSkills({ cwd, configDir, nativeDir, overrides });
    expect(catalog.skills.find((item) => item.name === "grilling")?.enabled).toBe(false);
    expect(await readArchitectSkill(catalog.skills)).toBeUndefined();
    await expect(
      expandGeminiSkill({
        input: "/grilling stress-test my design",
        cwd,
        configDir,
        nativeDir,
        overrides,
      }),
    ).rejects.toMatchObject({ code: "validation_failed", statusCode: 400 });
  });
});
