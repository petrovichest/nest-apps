import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionRequest } from "@codexnest/protocol";

import { AttentionPanel } from "./AttentionPanel";

const { respond, provider } = vi.hoisted(() => ({ respond: vi.fn(), provider: { gemini: true } }));
vi.mock("../connection", () => ({ useConnection: () => ({ api: { respond } }) }));
vi.mock(import("../application"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    application: {
      ...actual.application,
      get isGemini() {
        return provider.gemini;
      },
    },
  };
});

const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
});
afterAll(() => {
  if (scrollIntoView)
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});
beforeEach(() => {
  respond.mockReset().mockResolvedValue(undefined);
  provider.gemini = true;
});

type ElicitationRequest = Extract<AttentionRequest, { kind: "elicitation" }>;

function renderForm(properties: Record<string, unknown>, required?: string[]) {
  const request: ElicitationRequest = {
    kind: "elicitation",
    mode: "form",
    id: "native-request-37",
    threadId: "thread",
    itemId: null,
    turnId: null,
    createdAt: 0,
    url: null,
    message: "Question form",
    // The transport also carries the unprojected choice keywords from Antigravity.
    schema: { properties, ...(required ? { required } : {}) } as ElicitationRequest["schema"],
  };
  render(<AttentionPanel requests={[request]} />);
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("Antigravity elicitation in AttentionPanel", () => {
  it("keeps choice titles separate from their const values and skips unanswered fields", () => {
    renderForm({
      q4_other: { type: "string", title: "Other" },
      q4: {
        type: "string",
        title: "Which policy?",
        oneOf: [{ const: " 2 ", title: "Shared policy" }],
      },
      q5: { type: "string", title: "When?" },
      q8: {
        type: "array",
        title: "Checks?",
        items: {
          anyOf: [
            { const: "risk", title: "Risk limits" },
            { const: "orders", title: "Open orders" },
          ],
        },
      },
      q8_other: { type: "string", title: "Other" },
      q11: { type: "string", title: "Who?" },
      q12: { type: "string", title: "Notes?" },
    });

    expect(screen.getByText("Вопрос 1 из 5")).toBeInTheDocument();
    expect(screen.queryByText("Question form")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Shared policy" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Свой ответ" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  A qualifier  " } });
    click("Далее");
    click("Далее");
    fireEvent.click(screen.getByRole("checkbox", { name: "Open orders" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Risk limits" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Свой ответ" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   " } });
    click("Далее");
    click("Далее");

    expect(respond).not.toHaveBeenCalled();
    click("Отправить ответы");
    expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
      kind: "elicitation",
      action: "accept",
      content: { q4: " 2 ", q4_other: "  A qualifier  ", q8: ["orders", "risk"] },
    });
  });

  it("supports a standalone text answer and its optional supplement independently", () => {
    renderForm({
      q1: { type: "string", title: "What should we check?" },
      q1_other: { type: "string", title: "Other" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Ваш ответ" }), {
      target: { value: "  Limits  " },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Свой ответ" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Дополнение к ответу" }), {
      target: { value: "  Logs  " },
    });
    click("Отправить ответы");
    expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
      kind: "elicitation",
      action: "accept",
      content: { q1: "  Limits  ", q1_other: "  Logs  " },
    });
  });

  it("accepts only Other for an optional single-choice question", () => {
    renderForm({
      q1: { type: "string", title: "Which color?", oneOf: [{ const: "2", title: "Cool blue" }] },
      q1_other: { type: "string", title: "Other" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Свой ответ" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  None\n" } });
    click("Отправить ответы");
    expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
      kind: "elicitation",
      action: "accept",
      content: { q1_other: "  None\n" },
    });
  });

  it("keeps MCP enum and items.enum on the standard Gemini form", () => {
    renderForm(
      {
        q1: { type: "string", title: "Color", enum: ["red", "blue"] },
        q2: { type: "array", title: "Checks", items: { type: "string", enum: ["risk"] } },
        enabled: { type: "boolean", title: "Enable" },
      },
      ["q1"],
    );
    expect(screen.getByText("Форма инструмента")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Color" }), {
      target: { value: "blue" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "risk" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable" }));
    click("Отправить");
    expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
      kind: "elicitation",
      action: "accept",
      content: { q1: "blue", q2: ["risk"], enabled: true },
    });
  });

  it.each([
    {
      gemini: true,
      field: { type: "string", title: "Which color?", oneOf: [{ title: "No const" }] },
    },
    {
      gemini: false,
      field: { type: "string", title: "Which color?", oneOf: [{ const: "2", title: "Cool blue" }] },
    },
  ])(
    "does not manufacture options for an unsupported form (Gemini: $gemini)",
    ({ gemini, field }) => {
      provider.gemini = gemini;
      renderForm({ q1: field });
      expect(screen.getByText("Форма инструмента")).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Which color?" })).toBeInTheDocument();
      expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    },
  );
});
