import { describe, expect, it } from "vitest";
import type { ElicitationSchema } from "./index.js";
import {
  buildGeminiElicitationContent,
  geminiQuestionsToUserInput,
  parseGeminiQuestionSchema,
} from "./index.js";

function asSchema(properties: Record<string, unknown>, required: string[] = []): ElicitationSchema {
  return { properties, required } as unknown as ElicitationSchema;
}

describe("gemini question helpers", () => {
  it("parses Antigravity ask_question schemas with single, multiple, text and _other fields", () => {
    const schema = asSchema(
      {
        q1: {
          type: "string",
          title: "Which color?",
          oneOf: [
            { const: "1", title: "Warm red" },
            { const: "2", title: "Cool blue" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Which color?",
        },
        q2: {
          type: "array",
          title: "Which toppings?",
          items: {
            anyOf: [
              { const: "1", title: "Green olives" },
              { const: "2", title: "Mushrooms" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
        },
        q3: {
          type: "string",
          title: "Any notes?",
        },
      },
      ["q1", "q2_other"],
    );

    const parsed = parseGeminiQuestionSchema(schema);
    expect(parsed).not.toBeNull();
    expect(parsed!.steps).toEqual([
      {
        key: "q1",
        title: "Which color?",
        mode: "single",
        options: [
          { const: "1", title: "Warm red" },
          { const: "2", title: "Cool blue" },
        ],
        otherKey: "q1_other",
      },
      {
        key: "q2",
        title: "Which toppings?",
        mode: "multiple",
        options: [
          { const: "1", title: "Green olives" },
          { const: "2", title: "Mushrooms" },
        ],
        otherKey: "q2_other",
      },
      {
        key: "q3",
        title: "Any notes?",
        mode: "text",
        options: [],
      },
    ]);
    expect([...parsed!.required]).toEqual(["q1", "q2_other"]);

    expect(geminiQuestionsToUserInput(parsed!)).toEqual([
      {
        id: "q1",
        header: "",
        question: "Which color?",
        multiSelect: false,
        isOther: true,
        isSecret: false,
        allowOtherWithSelection: true,
        required: true,
        otherRequired: false,
        options: [
          { label: "Warm red", description: "" },
          { label: "Cool blue", description: "" },
        ],
      },
      {
        id: "q2",
        header: "",
        question: "Which toppings?",
        multiSelect: true,
        isOther: true,
        isSecret: false,
        allowOtherWithSelection: true,
        required: false,
        otherRequired: true,
        options: [
          { label: "Green olives", description: "" },
          { label: "Mushrooms", description: "" },
        ],
      },
      {
        id: "q3",
        header: "",
        question: "Any notes?",
        multiSelect: false,
        isOther: true,
        isSecret: false,
        allowOtherWithSelection: false,
        required: false,
        otherRequired: false,
        options: null,
      },
    ]);
  });

  it("maps single choice without otherKey with isOther=false and allowOtherWithSelection=false", () => {
    const parsed = parseGeminiQuestionSchema(
      asSchema({
        q1: {
          type: "string",
          title: "Pick one",
          oneOf: [{ const: "a", title: "Alpha" }],
        },
      }),
    );
    expect(parsed).not.toBeNull();
    expect(geminiQuestionsToUserInput(parsed!)).toEqual([
      {
        id: "q1",
        header: "",
        question: "Pick one",
        multiSelect: false,
        isOther: false,
        isSecret: false,
        allowOtherWithSelection: false,
        required: false,
        otherRequired: false,
        options: [{ label: "Alpha", description: "" }],
      },
    ]);
  });

  it("rejects ordinary MCP forms, duplicate titles, orphan _other, and text with required _other", () => {
    expect(parseGeminiQuestionSchema(null)).toBeNull();
    expect(parseGeminiQuestionSchema(asSchema({}))).toBeNull();
    // Arbitrary field names
    expect(
      parseGeminiQuestionSchema(asSchema({ file: { type: "string", title: "File" } })),
    ).toBeNull();
    // String enum / format / default / minLength / maxLength
    expect(
      parseGeminiQuestionSchema(
        asSchema({ q1: { type: "string", title: "Color", enum: ["red", "blue"] } }),
      ),
    ).toBeNull();
    expect(
      parseGeminiQuestionSchema(
        asSchema({ q1: { type: "string", title: "Email", format: "email" } }),
      ),
    ).toBeNull();
    expect(
      parseGeminiQuestionSchema(asSchema({ q1: { type: "string", title: "Name", minLength: 1 } })),
    ).toBeNull();
    // Boolean / number
    expect(
      parseGeminiQuestionSchema(asSchema({ q1: { type: "boolean", title: "Confirm?" } })),
    ).toBeNull();
    expect(
      parseGeminiQuestionSchema(asSchema({ q1: { type: "number", title: "Count?" } })),
    ).toBeNull();
    // Array with items.enum
    expect(
      parseGeminiQuestionSchema(
        asSchema({
          q1: { type: "array", title: "Tags", items: { type: "string", enum: ["a", "b"] } },
        }),
      ),
    ).toBeNull();
    // Duplicate titles inside one question (ambiguous title -> const mapping)
    expect(
      parseGeminiQuestionSchema(
        asSchema({
          q1: {
            type: "string",
            title: "Which?",
            oneOf: [
              { const: "1", title: "Same" },
              { const: "2", title: "Same" },
            ],
          },
        }),
      ),
    ).toBeNull();
    // Duplicate const values
    expect(
      parseGeminiQuestionSchema(
        asSchema({
          q1: {
            type: "string",
            title: "Which?",
            oneOf: [
              { const: "1", title: "One" },
              { const: "1", title: "Two" },
            ],
          },
        }),
      ),
    ).toBeNull();
    // Orphan _other
    expect(
      parseGeminiQuestionSchema(
        asSchema({
          q1: { type: "string", title: "First" },
          q2_other: { type: "string", title: "Other" },
        }),
      ),
    ).toBeNull();
    // Unknown required key
    expect(
      parseGeminiQuestionSchema(asSchema({ q1: { type: "string", title: "First" } }, ["q2"])),
    ).toBeNull();
    // mode === "text" with required otherKey falls back to regular elicitation
    expect(
      parseGeminiQuestionSchema(
        asSchema(
          {
            q1: { type: "string", title: "Describe" },
            q1_other: { type: "string", title: "Extra" },
          },
          ["q1_other"],
        ),
      ),
    ).toBeNull();
    // mode === "text" with optional otherKey is still accepted
    expect(
      parseGeminiQuestionSchema(
        asSchema({
          q1: { type: "string", title: "Describe" },
          q1_other: { type: "string", title: "Extra" },
        }),
      ),
    ).not.toBeNull();
  });

  it("builds ACP elicitation content with const values, preserves whitespace, and reports missing required", () => {
    const parsed = parseGeminiQuestionSchema(
      asSchema(
        {
          q1: {
            type: "string",
            title: "Which color?",
            oneOf: [
              { const: "1", title: "Warm red" },
              { const: "2", title: "Cool blue" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
          q2: {
            type: "array",
            title: "Which toppings?",
            items: {
              anyOf: [
                { const: "1", title: "Green olives" },
                { const: "2", title: "Mushrooms" },
              ],
            },
          },
          q2_other: { type: "string", title: "Other" },
          q3: { type: "string", title: "Notes" },
        },
        ["q1", "q3"],
      ),
    )!;

    // Single + other simultaneously, multiple + other, text with preserved whitespace
    expect(
      buildGeminiElicitationContent(parsed, {
        q1: ["Cool blue", "  slightly teal  "],
        q2: ["Mushrooms", "Green olives", " Basil "],
        q3: ["  keep spaces  "],
      }),
    ).toEqual({
      content: {
        q1: "2",
        q1_other: "  slightly teal  ",
        q2: ["2", "1"],
        q2_other: " Basil ",
        q3: "  keep spaces  ",
      },
      missingRequired: [],
    });

    // Only other (no radio choice) when q1 is required -> q1 is missing, q1_other is populated
    expect(
      buildGeminiElicitationContent(parsed, {
        q1: ["Custom only"],
        q2: ["   "],
        q3: ["   "],
      }),
    ).toEqual({
      content: {
        q1_other: "Custom only",
      },
      missingRequired: ["q1", "q3"],
    });
  });

  it("omits empty optional answers and ignores non-option text when otherKey is absent", () => {
    const parsed = parseGeminiQuestionSchema(
      asSchema({
        q1: {
          type: "string",
          title: "Pick one",
          oneOf: [{ const: "opt-1", title: "Option 1" }],
        },
      }),
    )!;

    expect(buildGeminiElicitationContent(parsed, { q1: ["Not an option"] })).toEqual({
      content: {},
      missingRequired: [],
    });
    expect(buildGeminiElicitationContent(parsed, {})).toEqual({
      content: {},
      missingRequired: [],
    });
  });

  it("separates explicit otherAnswers even when text matches an option title", () => {
    const parsed = parseGeminiQuestionSchema(
      asSchema(
        {
          q1: {
            type: "string",
            title: "Confirm?",
            oneOf: [
              { const: "yes", title: "Да" },
              { const: "no", title: "Нет" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
          q2: {
            type: "array",
            title: "Which toppings?",
            items: {
              anyOf: [
                { const: "1", title: "Green olives" },
                { const: "2", title: "Mushrooms" },
              ],
            },
          },
          q2_other: { type: "string", title: "Other" },
          q3: { type: "string", title: "Notes" },
        },
        ["q1", "q1_other"],
      ),
    )!;

    // Only otherAnswers matching an option title without radio selection -> only q1_other, q1 missing
    expect(
      buildGeminiElicitationContent(
        parsed,
        { q1: [], q2: [], q3: ["Note"] },
        { q1: "Да", q2: "Green olives" },
      ),
    ).toEqual({
      content: {
        q1_other: "Да",
        q2_other: "Green olives",
        q3: "Note",
      },
      missingRequired: ["q1"],
    });

    // Different radio selected + other matching another option title
    expect(buildGeminiElicitationContent(parsed, { q1: ["Нет"] }, { q1: "Да" })).toEqual({
      content: {
        q1: "no",
        q1_other: "Да",
      },
      missingRequired: [],
    });

    // Same radio selected + other matching the same option title, plus multi-select with spaces preserved
    expect(
      buildGeminiElicitationContent(
        parsed,
        { q1: ["Да"], q2: ["Mushrooms", "Green olives"] },
        { q1: "Да", q2: "  Mushrooms  " },
      ),
    ).toEqual({
      content: {
        q1: "yes",
        q1_other: "Да",
        q2: ["2", "1"],
        q2_other: "  Mushrooms  ",
      },
      missingRequired: [],
    });

    // When otherAnswers is explicitly provided, free-form strings in answers are ignored and
    // missing/whitespace otherAnswers leave q1_other unset (and reported in missingRequired)
    expect(
      buildGeminiElicitationContent(parsed, { q1: ["Да", "Free text in answers"] }, { q1: "   " }),
    ).toEqual({
      content: {
        q1: "yes",
      },
      missingRequired: ["q1_other"],
    });
    expect(
      buildGeminiElicitationContent(parsed, { q1: ["Да", "Free text in answers"] }, {}),
    ).toEqual({
      content: {
        q1: "yes",
      },
      missingRequired: ["q1_other"],
    });

    // mode === "text" still reads answers[step.key] and falls back to otherAnswers if answers is empty
    expect(
      buildGeminiElicitationContent(parsed, { q1: ["Да"], q3: [] }, { q1: "Нет", q3: "Fallback" }),
    ).toEqual({
      content: {
        q1: "yes",
        q1_other: "Нет",
        q3: "Fallback",
      },
      missingRequired: [],
    });
  });
});
