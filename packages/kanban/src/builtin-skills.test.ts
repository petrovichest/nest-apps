import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_GRILLING_SKILL, ensureBuiltinGrillingSkill } from "./builtin-skills.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("ensureBuiltinGrillingSkill", () => {
  it("materializes SKILL.md and optional openai.yaml when missing", async () => {
    const root = await makeTempDir("builtin-grilling-");
    const skillPath = await ensureBuiltinGrillingSkill(root, {
      ifMissingOnly: true,
      includeOpenAiMetadata: true,
    });
    expect(skillPath).toBe(join(root, "grilling", "SKILL.md"));
    expect(await readFile(skillPath, "utf8")).toBe(BUILTIN_GRILLING_SKILL.skillMarkdown);
    expect(await readFile(join(root, "grilling", "agents", "openai.yaml"), "utf8")).toBe(
      BUILTIN_GRILLING_SKILL.openAiYaml,
    );
  });

  it("never overwrites an existing user SKILL.md or symlink when ifMissingOnly is true", async () => {
    const root = await makeTempDir("builtin-grilling-user-");
    const customDir = join(root, "grilling");
    const customFile = join(customDir, "SKILL.md");
    await mkdir(customDir, { recursive: true });
    await writeFile(customFile, "---\nname: grilling\ndescription: Custom\n---\nMy rules\n");

    await ensureBuiltinGrillingSkill(root, {
      ifMissingOnly: true,
      includeOpenAiMetadata: true,
    });
    expect(await readFile(customFile, "utf8")).toBe(
      "---\nname: grilling\ndescription: Custom\n---\nMy rules\n",
    );
    await expect(lstat(join(customDir, "agents", "openai.yaml"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Symlinked SKILL.md (including broken symlink) is never replaced.
    const symlinkRoot = await makeTempDir("builtin-grilling-symlink-file-");
    await mkdir(join(symlinkRoot, "grilling"), { recursive: true });
    const symlinkFile = join(symlinkRoot, "grilling", "SKILL.md");
    await symlink(join(symlinkRoot, "nonexistent-target.md"), symlinkFile);
    await ensureBuiltinGrillingSkill(symlinkRoot, { ifMissingOnly: true });
    expect((await lstat(symlinkFile)).isSymbolicLink()).toBe(true);

    // Symlinked grilling directory is never modified.
    const symlinkDirRoot = await makeTempDir("builtin-grilling-symlink-dir-");
    const externalDir = await makeTempDir("builtin-grilling-external-");
    await symlink(externalDir, join(symlinkDirRoot, "grilling"));
    await ensureBuiltinGrillingSkill(symlinkDirRoot, { ifMissingOnly: true });
    expect((await lstat(join(symlinkDirRoot, "grilling"))).isSymbolicLink()).toBe(true);
    await expect(lstat(join(externalDir, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("handles concurrent ifMissingOnly calls safely", async () => {
    const root = await makeTempDir("builtin-grilling-concurrent-");
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        ensureBuiltinGrillingSkill(root, { ifMissingOnly: true, includeOpenAiMetadata: true }),
      ),
    );
    for (const path of results) {
      expect(path).toBe(join(root, "grilling", "SKILL.md"));
    }
    expect(await readFile(join(root, "grilling", "SKILL.md"), "utf8")).toBe(
      BUILTIN_GRILLING_SKILL.skillMarkdown,
    );
    expect(await readFile(join(root, "grilling", "agents", "openai.yaml"), "utf8")).toBe(
      BUILTIN_GRILLING_SKILL.openAiYaml,
    );
  });

  it("updates stale files atomically when ifMissingOnly is false", async () => {
    const root = await makeTempDir("builtin-grilling-system-");
    const skillDir = join(root, "grilling");
    const skillFile = join(skillDir, "SKILL.md");
    const yamlFile = join(skillDir, "agents", "openai.yaml");
    await mkdir(join(skillDir, "agents"), { recursive: true });
    await writeFile(skillFile, "outdated");
    await writeFile(yamlFile, "outdated");

    await ensureBuiltinGrillingSkill(root, {
      ifMissingOnly: false,
      includeOpenAiMetadata: true,
    });
    expect(await readFile(skillFile, "utf8")).toBe(BUILTIN_GRILLING_SKILL.skillMarkdown);
    expect(await readFile(yamlFile, "utf8")).toBe(BUILTIN_GRILLING_SKILL.openAiYaml);
  });
});
