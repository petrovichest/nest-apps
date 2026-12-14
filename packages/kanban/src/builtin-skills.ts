import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const GRILLING_SKILL_MARKDOWN = `---
name: grilling
description: Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrases.
---

Interview the user relentlessly until you reach a shared understanding. Map this as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled — the questions you can ask _now_ without guessing at answers you haven't heard yet. Ask the whole frontier in one round: number each question and give your recommended answer. Then wait for the user's answers before the next round.

Each question should be formatted like so:

\`\`\`
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
\`\`\`

Each round the user answers reshapes the tree — settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact from the environment (filesystem, tools, etc.), dispatch a sub-agent to find it — don't ask the user for anything you could look up yourself. Don't block on it: a running exploration is an unsettled prerequisite, so only the questions downstream of it wait for the sub-agent to report — ask the rest of the frontier now. The _decisions_ are the user's — put each to them and wait.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Do not act on it until the user confirms you have reached a shared understanding.
`;

const GRILLING_OPENAI_YAML = `interface:
  display_name: "Grilling"
  short_description: "Stress-test thinking a round of questions at a time"
`;

export const BUILTIN_GRILLING_SKILL = {
  name: "grilling",
  displayName: "Grilling",
  description:
    "Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrases.",
  shortDescription: "Stress-test thinking a round of questions at a time",
  skillMarkdown: GRILLING_SKILL_MARKDOWN,
  openAiYaml: GRILLING_OPENAI_YAML,
} as const;

export interface EnsureBuiltinGrillingSkillOptions {
  /**
   * When true (default), only write files if `grilling/SKILL.md` does not already exist.
   * Existing user files and symlinks are never overwritten.
   * When false, atomically create or update the files in a dedicated system folder.
   */
  ifMissingOnly?: boolean;
  /** When true, also materialize `grilling/agents/openai.yaml`. */
  includeOpenAiMetadata?: boolean;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function writeAtomicFile(targetPath: string, content: string): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAtomicIfMissing(targetPath: string, content: string): Promise<void> {
  try {
    await lstat(targetPath);
    return;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, "utf8");
    try {
      await link(tempPath, targetPath);
      await unlink(tempPath).catch(() => undefined);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") {
        await unlink(tempPath).catch(() => undefined);
        return;
      }
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "EACCES") {
        throw error;
      }
    }
    try {
      await lstat(targetPath);
      await unlink(tempPath).catch(() => undefined);
      return;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAtomicIfChanged(targetPath: string, content: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isFile() && !info.isSymbolicLink()) {
      const existing = await readFile(targetPath, "utf8");
      if (existing === content) return;
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  await writeAtomicFile(targetPath, content);
}

/**
 * Materializes the built-in `grilling` skill inside `skillsRoot` and returns
 * the path to `<skillsRoot>/grilling/SKILL.md`.
 */
export async function ensureBuiltinGrillingSkill(
  skillsRoot: string,
  options: EnsureBuiltinGrillingSkillOptions = {},
): Promise<string> {
  const ifMissingOnly = options.ifMissingOnly ?? true;
  const includeOpenAiMetadata = options.includeOpenAiMetadata ?? false;
  const skillDir = join(skillsRoot, BUILTIN_GRILLING_SKILL.name);
  const skillFile = join(skillDir, "SKILL.md");

  if (ifMissingOnly) {
    try {
      const dirInfo = await lstat(skillDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return skillFile;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    try {
      await lstat(skillFile);
      return skillFile;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await mkdir(skillDir, { recursive: true });
    await writeAtomicIfMissing(skillFile, BUILTIN_GRILLING_SKILL.skillMarkdown);
    if (includeOpenAiMetadata) {
      const agentsDir = join(skillDir, "agents");
      try {
        const agentsInfo = await lstat(agentsDir);
        if (agentsInfo.isSymbolicLink() || !agentsInfo.isDirectory()) return skillFile;
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      await mkdir(agentsDir, { recursive: true });
      await writeAtomicIfMissing(join(agentsDir, "openai.yaml"), BUILTIN_GRILLING_SKILL.openAiYaml);
    }
    return skillFile;
  }

  await mkdir(skillDir, { recursive: true });
  await writeAtomicIfChanged(skillFile, BUILTIN_GRILLING_SKILL.skillMarkdown);
  if (includeOpenAiMetadata) {
    const agentsDir = join(skillDir, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeAtomicIfChanged(join(agentsDir, "openai.yaml"), BUILTIN_GRILLING_SKILL.openAiYaml);
  }
  return skillFile;
}
