import type { ElicitationSchema, UserInputQuestion } from "./index.js";

export type GeminiQuestionChoice = {
  const: string;
  title: string;
};

export type GeminiQuestionStep = {
  key: string;
  title: string;
  mode: "single" | "multiple" | "text";
  options: GeminiQuestionChoice[];
  otherKey?: string;
};

export type GeminiQuestionSchema = {
  steps: GeminiQuestionStep[];
  required: ReadonlySet<string>;
};

export type GeminiElicitationContentResult = {
  content: Record<string, string | string[]>;
  missingRequired: string[];
};

function readChoices(value: unknown): GeminiQuestionChoice[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const choices: GeminiQuestionChoice[] = [];
  const values = new Set<string>();
  const titles = new Set<string>();
  for (const option of value) {
    if (
      !option ||
      typeof option !== "object" ||
      typeof option.const !== "string" ||
      typeof option.title !== "string" ||
      !option.title.trim() ||
      values.has(option.const) ||
      titles.has(option.title)
    ) {
      return null;
    }
    values.add(option.const);
    titles.add(option.title);
    choices.push({ const: option.const, title: option.title });
  }
  return choices;
}

/** Antigravity's ask_question fields share the ACP elicitation channel with ordinary MCP forms. */
export function parseGeminiQuestionSchema(
  schema: ElicitationSchema | null,
): GeminiQuestionSchema | null {
  if (
    !schema ||
    !schema.properties ||
    typeof schema.properties !== "object" ||
    Array.isArray(schema.properties)
  ) {
    return null;
  }
  const requiredList = schema.required ?? [];
  if (!Array.isArray(requiredList) || requiredList.some((key) => typeof key !== "string")) {
    return null;
  }
  const steps: GeminiQuestionStep[] = [];
  const otherFields = new Map<string, string>();
  const required = new Set(requiredList);
  for (const [key, field] of Object.entries(schema.properties)) {
    const match = /^(q[0-9]+)(_other)?$/u.exec(key);
    if (!match || !field || typeof field !== "object") return null;
    if (field.type === "string") {
      if (
        field.enum !== undefined ||
        field.format !== undefined ||
        field.default !== undefined ||
        field.minLength !== undefined ||
        field.maxLength !== undefined
      ) {
        return null;
      }
      if (match[2]) {
        if ("oneOf" in field) return null;
        otherFields.set(match[1]!, key);
      } else {
        if (typeof field.title !== "string" || !field.title.trim()) return null;
        const options = "oneOf" in field ? readChoices(field.oneOf) : [];
        if (!options) return null;
        steps.push({ key, title: field.title, mode: options.length ? "single" : "text", options });
      }
    } else if (
      !match[2] &&
      field.type === "array" &&
      typeof field.title === "string" &&
      field.title.trim() &&
      field.items &&
      typeof field.items === "object" &&
      field.items.enum === undefined &&
      field.minItems === undefined &&
      field.maxItems === undefined &&
      "anyOf" in field.items
    ) {
      const options = readChoices(field.items.anyOf);
      if (!options) return null;
      steps.push({ key, title: field.title, mode: "multiple", options });
    } else {
      return null;
    }
  }
  if (!steps.length) return null;
  for (const step of steps) {
    if (!otherFields.has(step.key)) continue;
    const otherKey = otherFields.get(step.key)!;
    step.otherKey = otherKey;
    otherFields.delete(step.key);
  }
  if (otherFields.size || [...required].some((key) => !Object.hasOwn(schema.properties, key))) {
    return null;
  }
  if (steps.some((step) => step.mode === "text" && step.otherKey && required.has(step.otherKey))) {
    return null;
  }
  return { steps, required };
}

export function geminiQuestionsToUserInput(parsed: GeminiQuestionSchema): UserInputQuestion[] {
  return parsed.steps.map((step) => ({
    id: step.key,
    header: "",
    question: step.title,
    multiSelect: step.mode === "multiple",
    isOther: Boolean(step.otherKey) || step.mode === "text",
    isSecret: false,
    allowOtherWithSelection: Boolean(step.options.length && step.otherKey),
    required: parsed.required.has(step.key),
    otherRequired: Boolean(step.otherKey && parsed.required.has(step.otherKey)),
    options: step.options.length
      ? step.options.map((option) => ({ label: option.title, description: "" }))
      : null,
  }));
}

export function buildGeminiElicitationContent(
  parsed: GeminiQuestionSchema,
  answers: Record<string, string[]>,
  otherAnswers?: Record<string, string>,
): GeminiElicitationContentResult {
  const content: Record<string, string | string[]> = {};
  const missingRequired: string[] = [];
  const hasExplicitOther = otherAnswers !== undefined;

  for (const step of parsed.steps) {
    const rawValues = answers && Object.hasOwn(answers, step.key) ? answers[step.key] : undefined;
    const values = Array.isArray(rawValues)
      ? rawValues.filter((value): value is string => typeof value === "string")
      : [];

    if (step.mode === "text") {
      const nonEmpty = values.filter((value) => value.trim().length > 0);
      if (nonEmpty.length > 0) {
        content[step.key] = nonEmpty.join("\n");
      } else if (otherAnswers && Object.hasOwn(otherAnswers, step.key)) {
        const rawOther = otherAnswers[step.key];
        if (typeof rawOther === "string" && rawOther.trim().length > 0) {
          content[step.key] = rawOther;
        }
      }
    } else {
      const titleToConst = new Map(step.options.map((option) => [option.title, option.const]));
      const legacyOtherTexts: string[] = [];
      if (step.mode === "single") {
        let selected: string | undefined;
        for (const value of values) {
          const mapped = titleToConst.get(value);
          if (mapped !== undefined) {
            if (selected === undefined) selected = mapped;
          } else if (!hasExplicitOther && value.trim().length > 0) {
            legacyOtherTexts.push(value);
          }
        }
        if (selected !== undefined) {
          content[step.key] = selected;
        }
      } else {
        const selected: string[] = [];
        const seen = new Set<string>();
        for (const value of values) {
          const mapped = titleToConst.get(value);
          if (mapped !== undefined) {
            if (!seen.has(mapped)) {
              seen.add(mapped);
              selected.push(mapped);
            }
          } else if (!hasExplicitOther && value.trim().length > 0) {
            legacyOtherTexts.push(value);
          }
        }
        if (selected.length > 0) {
          content[step.key] = selected;
        }
      }

      if (step.otherKey) {
        if (hasExplicitOther) {
          if (Object.hasOwn(otherAnswers, step.key)) {
            const rawOther = otherAnswers[step.key];
            if (typeof rawOther === "string" && rawOther.trim().length > 0) {
              content[step.otherKey] = rawOther;
            }
          }
        } else if (legacyOtherTexts.length > 0) {
          content[step.otherKey] = legacyOtherTexts.join("\n");
        }
      }
    }

    if (parsed.required.has(step.key) && !Object.hasOwn(content, step.key)) {
      missingRequired.push(step.key);
    }
    if (
      step.otherKey &&
      parsed.required.has(step.otherKey) &&
      !Object.hasOwn(content, step.otherKey)
    ) {
      missingRequired.push(step.otherKey);
    }
  }

  return { content, missingRequired };
}
