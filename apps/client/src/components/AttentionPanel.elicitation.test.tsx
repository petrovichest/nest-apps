import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionRequest, TranscriptionConfigResponse } from "@codexnest/protocol";

import { AttentionPanel } from "./AttentionPanel";

const { respond, transcribe, updateUserInputDraft, flushUserInputDraft, provider } = vi.hoisted(
  () => ({
    respond: vi.fn(),
    transcribe: vi.fn(),
    updateUserInputDraft: vi.fn(),
    flushUserInputDraft: vi.fn(),
    provider: { gemini: true },
  }),
);
vi.mock("../connection", () => ({
  useConnection: () => ({
    api: { respond, transcribe },
    updateUserInputDraft,
    flushUserInputDraft,
  }),
}));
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

const transcriptionConfig: TranscriptionConfigResponse = {
  providers: ["local"],
  provider: "local",
  localUrl: "http://127.0.0.1:8178/inference",
  inputMode: "record",
  vocabulary: "",
  openAiApiKeyConfigured: false,
  openAiModel: "gpt-4o-transcribe",
  language: "ru",
  refineLocal: false,
  refinementModel: "gpt-5.6-luna",
  maxRecordingSeconds: 300,
  maxUploadBytes: 24 * 1024 * 1024,
  timingEstimate: {
    sampleCount: 0,
    estimatedFixedProcessingMs: null,
    estimatedProcessingMsPerAudioSecond: null,
  },
};

function installMediaRecorder(getUserMedia: () => Promise<MediaStream>) {
  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = vi.fn(() => true);
    readonly mimeType: string;
    state: RecordingState = "inactive";

    constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
      super();
      this.mimeType = options?.mimeType ?? "audio/webm";
    }

    start() {
      this.state = "recording";
    }

    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      const data = new Blob(["audio"], { type: this.mimeType });
      const dataEvent = new Event("dataavailable") as BlobEvent;
      Object.defineProperty(dataEvent, "data", { value: data });
      this.dispatchEvent(dataEvent);
      this.dispatchEvent(new Event("stop"));
    }
  }

  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(getUserMedia) },
  });
}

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
  transcribe.mockReset();
  updateUserInputDraft.mockReset();
  flushUserInputDraft.mockReset();
  provider.gemini = true;
});
afterEach(() => vi.unstubAllGlobals());

type ElicitationRequest = Extract<AttentionRequest, { kind: "elicitation" }>;

function renderForm(
  properties: Record<string, unknown>,
  required?: string[],
  options?: { withVoice?: boolean },
) {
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
  return render(
    <AttentionPanel
      requests={[request]}
      transcriptionConfig={options?.withVoice ? transcriptionConfig : null}
      transcriptionProvider={options?.withVoice ? "local" : null}
    />,
  );
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("Antigravity elicitation fallback in AttentionPanel", () => {
  it("renders unified UserInputForm, keeps const values separate from titles, skips unanswered fields, and never writes drafts", async () => {
    const view = renderForm({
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
    expect(screen.queryByRole("button", { name: "Отказать" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Shared policy" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "  A qualifier  " },
    });
    expect(screen.getByRole("radio", { name: "Shared policy" })).toBeChecked();

    click("Далее");
    click("Далее");

    fireEvent.click(screen.getByRole("checkbox", { name: "Open orders" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Risk limits" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "   " },
    });
    click("Далее");
    click("Далее");

    expect(respond).not.toHaveBeenCalled();
    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q4: " 2 ", q4_other: "  A qualifier  ", q8: ["orders", "risk"] },
      }),
    );

    view.unmount();
    expect(updateUserInputDraft).not.toHaveBeenCalled();
    expect(flushUserInputDraft).not.toHaveBeenCalled();
  });

  it("supports microphone button and synchronous voice transcription in fallback elicitation mode", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    transcribe.mockResolvedValue({
      text: "Только для новых отчётов",
      timingEstimate: transcriptionConfig.timingEstimate,
    });

    renderForm(
      {
        q1: {
          type: "string",
          title: "Which policy?",
          oneOf: [
            { const: "1", title: "Keep current" },
            { const: "2", title: "Shared policy" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
      },
      undefined,
      { withVoice: true },
    );

    const radio = screen.getByRole("radio", { name: "Shared policy" });
    fireEvent.click(radio);
    expect(radio).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    await waitFor(() => expect(input).toHaveValue("Только для новых отчётов"));
    expect(radio).toBeChecked();

    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1: "2", q1_other: "Только для новых отчётов" },
      }),
    );
    expect(updateUserInputDraft).not.toHaveBeenCalled();
  });

  it("accepts only Other for an optional single-choice question and allows deselecting a radio", async () => {
    renderForm({
      q1: { type: "string", title: "Which color?", oneOf: [{ const: "2", title: "Cool blue" }] },
      q1_other: { type: "string", title: "Other" },
    });

    const radio = screen.getByRole("radio", { name: "Cool blue" });
    const input = screen.getByRole("textbox", { name: "Свой ответ" });

    fireEvent.click(radio);
    fireEvent.change(input, { target: { value: "  None\n" } });
    fireEvent.click(radio);
    expect(radio).not.toBeChecked();
    expect(input).toHaveValue("  None\n");

    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1_other: "  None\n" },
      }),
    );
  });

  it("supports a standalone text question and enforces required schema fields", async () => {
    renderForm(
      {
        q1: { type: "string", title: "What should we check?" },
      },
      ["q1"],
    );

    click("Отправить ответы");
    expect(screen.getByRole("alert")).toHaveTextContent("Введите ответ.");
    expect(respond).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "  Limits  " },
    });
    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1: "  Limits  " },
      }),
    );
  });

  it("maps Other text matching an option title to qN_other in fallback elicitation mode", async () => {
    const schema = {
      q1: {
        type: "string",
        title: "Confirm?",
        oneOf: [
          { const: "yes", title: "Да" },
          { const: "no", title: "Нет" },
        ],
      },
      q1_other: { type: "string", title: "Other" },
    };

    // Without radio selection on optional question -> only q1_other is sent.
    const optionalView = renderForm(schema);
    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    fireEvent.change(input, { target: { value: "Да" } });
    expect(input).toHaveValue("Да");
    expect(screen.getByRole("radio", { name: "Да" })).not.toBeChecked();
    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1_other: "Да" },
      }),
    );
    optionalView.unmount();

    // With required q1 and q1_other: selecting another radio + typing "Да" satisfies validation.
    respond.mockReset().mockResolvedValue(undefined);
    const requiredView = renderForm(schema, ["q1", "q1_other"]);
    const reqInput = screen.getByRole("textbox", { name: "Свой ответ" });
    fireEvent.change(reqInput, { target: { value: "Да" } });
    click("Отправить ответы");
    expect(screen.getByRole("alert")).toHaveTextContent("Выберите вариант ответа.");
    expect(reqInput).toHaveValue("Да");
    fireEvent.click(screen.getByRole("radio", { name: "Нет" }));
    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1: "no", q1_other: "Да" },
      }),
    );
    requiredView.unmount();

    // Selecting the same radio + voice dictation returning the same option title sends both.
    respond.mockReset().mockResolvedValue(undefined);
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    transcribe.mockResolvedValue({
      text: "Да",
      timingEstimate: transcriptionConfig.timingEstimate,
    });
    renderForm(schema, ["q1", "q1_other"], { withVoice: true });
    fireEvent.click(screen.getByRole("radio", { name: "Да" }));
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Да"),
    );
    expect(screen.getByRole("radio", { name: "Да" })).toBeChecked();
    click("Отправить ответы");
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("native-request-37", {
        kind: "elicitation",
        action: "accept",
        content: { q1: "yes", q1_other: "Да" },
      }),
    );
  });

  it("keeps MCP enum and items.enum on the standard ElicitationForm", () => {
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
