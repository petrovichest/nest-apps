import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Project,
  SessionSettings,
  ThreadSummary,
  TranscriptionConfigResponse,
  UpdateThreadSettingsRequest,
} from "@codexnest/protocol";

import {
  Composer,
  type ComposerImage,
  type ComposerSubmitIntent,
  type ComposerTranscriptionStatus,
  formatSessionCost,
} from "./Composer";
import type { PendingAnnotation } from "../annotations";
import { I18nProvider } from "../i18n";

const connection = vi.hoisted(() => vi.fn());

vi.mock("../connection", () => ({ useConnection: connection }));

const models = [
  {
    id: "gpt-sol",
    displayName: "GPT-5.6-Sol",
    description: "",
    isDefault: true,
    reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
    serviceTiers: [],
    supportsPersonality: true,
  },
  {
    id: "gpt-terra",
    displayName: "GPT-5.6-Terra",
    description: "",
    isDefault: false,
    reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
    serviceTiers: [],
    supportsPersonality: true,
  },
  {
    id: "other",
    displayName: "Other Model",
    description: "",
    isDefault: false,
    reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
    serviceTiers: [],
    supportsPersonality: true,
  },
];

const projects: Project[] = [
  {
    id: "one",
    displayName: "Первый",
    path: "/work/one",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
  {
    id: "two",
    displayName: "Второй",
    path: "/work/two",
    createdAt: "2026-01-02",
    updatedAt: "2026-01-02",
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
});

beforeEach(() => {
  connection.mockReset();
  connection.mockReturnValue({
    api: {
      settings: { baseUrl: "http://127.0.0.1:4310", token: "test-token" },
      transcriptionStreamUrl: () => "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
      listSkills: vi.fn().mockResolvedValue({
        cwd: "/work/project",
        skills: [
          {
            name: "review",
            displayName: "Review",
            description: "Review the current changes",
            shortDescription: null,
            path: "/skills/review/SKILL.md",
            scope: "user",
            enabled: true,
          },
          {
            name: "docs",
            displayName: "Docs",
            description: "Write documentation",
            shortDescription: null,
            path: "/skills/docs/SKILL.md",
            scope: "repo",
            enabled: true,
          },
          {
            name: "disabled",
            displayName: "Disabled",
            description: "Not available",
            shortDescription: null,
            path: "/skills/disabled/SKILL.md",
            scope: "system",
            enabled: false,
          },
        ],
        errors: [],
      }),
    },
  });
});

describe("Composer", () => {
  it("places the caret at the end on opening and after a delayed draft or session change", () => {
    const view = render(<Harness autoFocus input="Черновик" sessionIdentity="one" />);
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    const expectEnd = () => {
      expect(textarea).toHaveFocus();
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([
        textarea.value.length,
        textarea.value.length,
      ]);
    };
    expectEnd();
    view.rerender(<Harness autoFocus input="Поздний\nчерновик" sessionIdentity="one" />);
    expectEnd();
    fireEvent.keyDown(textarea, { key: "Home" });
    textarea.setSelectionRange(0, 0);
    view.rerender(<Harness autoFocus input="Поздний\nчерновик" sessionIdentity="two" />);
    expectEnd();
    view.rerender(<Harness autoFocus input="" sessionIdentity="three" />);
    expectEnd();
  });

  it.each(["keyboard", "pointer", "typing"])(
    "preserves a manually chosen caret after %s interaction and draft synchronization",
    (interaction) => {
      const props = { autoFocus: true, input: "Редактируемый текст", sessionIdentity: "one" };
      const view = render(<Harness {...props} />);
      const textarea = screen.getByRole("textbox", {
        name: "Сообщение для Codex",
      }) as HTMLTextAreaElement;
      if (interaction === "keyboard") fireEvent.keyDown(textarea, { key: "ArrowLeft" });
      if (interaction === "pointer") fireEvent.pointerDown(textarea);
      if (interaction === "typing")
        fireEvent.change(textarea, { target: { value: "Изменённый текст" } });
      textarea.setSelectionRange(2, 5);
      view.rerender(
        <Harness {...props} input={textarea.value} inputSyncRevision={1} hasSupplementalContent />,
      );
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 5]);
    },
  );

  it("restores an explicit fork selection after its draft arrives, until editing starts", () => {
    const props = { autoFocus: true, initialSelection: { start: 3, end: 8 } };
    const view = render(<Harness {...props} input="" />);
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    view.rerender(<Harness {...props} input="Черновик ответвления" />);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 8]);
    fireEvent.keyDown(textarea, { key: "ArrowRight" });
    textarea.setSelectionRange(10, 10);
    view.rerender(<Harness {...props} input="Черновик ответвления" inputSyncRevision={1} />);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([10, 10]);
  });

  it("keeps the draft editable but disables send and recording until direct input is available", () => {
    installMediaRecorder(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    const onSubmit = vi.fn();
    const props = {
      input: "Черновик",
      onInput: vi.fn(),
      transcriptionConfig,
      transcriptionProvider: transcriptionConfig.provider,
      onRecordingReady: vi.fn(),
      images: [],
      onImagesChange: vi.fn(),
      onSubmit,
      busy: false,
      settings: { collaborationMode: "default" as const, model: "chosen", reasoningEffort: "low" },
      onSettingsChange: vi.fn(),
      models,
      error: null,
    };
    const view = render(<Composer {...props} inputUnavailable />);
    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    expect(textbox).toBeEnabled();
    expect(textbox).not.toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
    fireEvent.change(textbox, { target: { value: "Исправленный черновик" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();
    view.rerender(<Composer {...props} inputUnavailable={false} />);
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(textbox).toHaveValue("Исправленный черновик");
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
    expect(textbox).toHaveValue("Исправленный черновик");
  });
  it("opens filtered skill suggestions for a dollar token and inserts with Enter", async () => {
    const api = connection().api;
    const onInput = vi.fn();
    render(<Harness cwd="/work/project" input="" onInput={onInput} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    expect(screen.queryByRole("listbox", { name: "Доступные скиллы" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Скиллы" })).toBeNull();
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "$rev" } });

    await waitFor(() => expect(api.listSkills).toHaveBeenCalledWith("/work/project", false));
    const list = await screen.findByRole("listbox", { name: "Доступные скиллы" });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    expect(within(list).getByRole("option")).toHaveTextContent("$review");

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(textarea).toHaveValue("$review "));
    expect(onInput.mock.calls).toEqual([["$rev"], ["$review "]]);
    expect(screen.queryByRole("listbox", { name: "Доступные скиллы" })).toBeNull();
  });

  it("owns local typing until the parent supplies a new draft or requests synchronization", () => {
    const onInput = vi.fn();
    const view = render(
      <Harness input="Сохранено" inputSyncRevision={0} onInput={onInput} sessionIdentity="one" />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Локальный текст" } });
    expect(textarea).toHaveValue("Локальный текст");
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
    expect(onInput).toHaveBeenCalledOnce();
    expect(onInput).toHaveBeenCalledWith("Локальный текст");

    view.rerender(
      <Harness input="Сохранено" onInput={onInput} sessionIdentity="one" hasSupplementalContent />,
    );
    expect(textarea).toHaveValue("Локальный текст");

    view.rerender(
      <Harness input="Сохранено" inputSyncRevision={1} onInput={onInput} sessionIdentity="one" />,
    );
    expect(textarea).toHaveValue("Сохранено");

    fireEvent.change(textarea, { target: { value: "Ещё один локальный текст" } });
    view.rerender(
      <Harness
        input="Сохранено"
        inputSyncRevision={1}
        onInput={onInput}
        sessionIdentity="one"
        hasSupplementalContent
      />,
    );
    expect(textarea).toHaveValue("Ещё один локальный текст");

    view.rerender(
      <Harness input="" inputSyncRevision={2} onInput={onInput} sessionIdentity="one" />,
    );
    expect(textarea).toHaveValue("");
    view.rerender(<Harness input="Восстановлено" onInput={onInput} sessionIdentity="one" />);
    expect(textarea).toHaveValue("Восстановлено");

    fireEvent.change(textarea, { target: { value: "Черновик первой сессии" } });
    view.rerender(<Harness input="Восстановлено" onInput={onInput} sessionIdentity="two" />);
    expect(textarea).toHaveValue("Восстановлено");
    view.rerender(<Harness input="Черновик второй сессии" sessionIdentity="two" />);
    expect(textarea).toHaveValue("Черновик второй сессии");
  });

  it("flushes the parent draft callback when the textarea blurs", () => {
    const onDraftFlush = vi.fn();
    render(<Harness onDraftFlush={onDraftFlush} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.focus(textarea);
    fireEvent.blur(textarea);

    expect(onDraftFlush).toHaveBeenCalledOnce();
  });

  it("replaces only the active skill token and preserves following punctuation", async () => {
    render(<Harness cwd="/work/project" initialInput="$rev, дальше" />);
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(4, 4);
    fireEvent.select(textarea);

    const list = await screen.findByRole("listbox", { name: "Доступные скиллы" });
    fireEvent.pointerDown(within(list).getByRole("option"));
    fireEvent.click(within(list).getByRole("option"));

    await waitFor(() => expect(textarea).toHaveValue("$review, дальше"));
    expect(textarea.selectionStart).toBe(7);
    expect(screen.queryByRole("listbox", { name: "Доступные скиллы" })).toBeNull();
  });

  it("supports keyboard navigation and ignores dollar signs inside words", async () => {
    render(<Harness cwd="/work/project" />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "price$docs" } });
    expect(screen.queryByRole("listbox", { name: "Доступные скиллы" })).toBeNull();

    fireEvent.change(textarea, { target: { value: "$" } });
    const list = await screen.findByRole("listbox", { name: "Доступные скиллы" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    await waitFor(() =>
      expect(within(list).getByRole("option", { selected: true })).toHaveTextContent("$review"),
    );
    fireEvent.keyDown(textarea, { key: "Tab" });
    await waitFor(() => expect(textarea).toHaveValue("$review "));
  });

  it("closes skill suggestions with Escape and reopens after editing", async () => {
    render(<Harness cwd="/work/project" />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "$r" } });
    await screen.findByRole("listbox", { name: "Доступные скиллы" });

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Доступные скиллы" })).toBeNull();
    fireEvent.change(textarea, { target: { value: "$re" } });
    expect(await screen.findByRole("listbox", { name: "Доступные скиллы" })).toBeInTheDocument();
  });

  it("uses queue for form and plain Enter submissions and immediate for modifier Enter", () => {
    const onSubmit = vi.fn<(intent: ComposerSubmitIntent) => void>();
    const onSendQueuedNow = vi.fn();
    const view = render(
      <Harness initialInput="Сообщение" onSubmit={onSubmit} onSendQueuedNow={onSendQueuedNow} />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const form = view.container.querySelector("form")!;

    expect(fireEvent.submit(form)).toBe(false);
    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(textarea, { key: "Enter", metaKey: true })).toBe(false);
    expect(fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })).toBe(false);

    expect(onSubmit.mock.calls).toEqual([["queue"], ["queue"], ["immediate"], ["immediate"]]);
    expect(onSendQueuedNow).not.toHaveBeenCalled();
  });

  it("sends a queued message with modifier Enter when the composer is empty", () => {
    const onSubmit = vi.fn<(intent: ComposerSubmitIntent) => void>();
    const onSendQueuedNow = vi.fn();
    render(<Harness onSubmit={onSubmit} onSendQueuedNow={onSendQueuedNow} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true, repeat: true });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSendQueuedNow).toHaveBeenCalledTimes(2);
  });

  it("keeps Shift+Enter native and ignores composing and repeated submit shortcuts", () => {
    const onSubmit = vi.fn<(intent: ComposerSubmitIntent) => void>();
    render(<Harness initialInput="Сообщение" onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: "Enter", metaKey: true, isComposing: true })).toBe(
      true,
    );
    expect(fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(textarea, { key: "Enter", repeat: true })).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("respects canSubmit for textarea and form submissions", () => {
    const onSubmit = vi.fn<(intent: ComposerSubmitIntent) => void>();
    const view = render(<Harness initialInput="Сообщение" busy onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(textarea, { key: "Enter", metaKey: true })).toBe(false);
    expect(fireEvent.submit(view.container.querySelector("form")!)).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(["Сообщение", ""])("blocks sending %j while settings are being saved", (input) => {
    const onSubmit = vi.fn();
    const onSendQueuedNow = vi.fn();
    installMediaRecorder(vi.fn());
    const speechProps = { transcriptionConfig, onTranscribe: vi.fn() };
    const view = render(
      <Harness
        {...speechProps}
        input={input}
        settingsBusy
        onSubmit={onSubmit}
        onSendQueuedNow={onSendQueuedNow}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    expect(textarea).toBeEnabled();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    fireEvent.submit(view.container.querySelector("form")!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSendQueuedNow).not.toHaveBeenCalled();

    view.rerender(
      <Harness
        {...speechProps}
        input={input}
        onSubmit={onSubmit}
        onSendQueuedNow={onSendQueuedNow}
      />,
    );
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(input ? onSubmit : onSendQueuedNow).toHaveBeenCalledOnce();
  });

  it("allows messages while settings are read-only", () => {
    const onSubmit = vi.fn();
    const onSettingsChange = vi.fn();
    render(
      <Harness
        initialInput="Сообщение"
        settingsDisabled
        onSubmit={onSubmit}
        onSettingsChange={onSettingsChange}
      />,
    );
    expect(screen.getByRole("button", { name: "Модель и уровень рассуждений" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(onSettingsChange).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("queue");
  });

  it("submits modified Enter instead of selecting a skill suggestion", async () => {
    const onSubmit = vi.fn<(intent: ComposerSubmitIntent) => void>();
    render(<Harness cwd="/work/project" onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: "$rev" } });
    await screen.findByRole("listbox", { name: "Доступные скиллы" });

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith("immediate");
    expect(textarea).toHaveValue("$rev");
  });

  it("toggles Plan with Shift+Tab when its control is eligible", () => {
    const onGoalModeChange = vi.fn();
    const onSettingsChange = vi.fn();
    render(
      <Harness
        goalMode
        initialInput="Сообщение"
        onGoalModeChange={onGoalModeChange}
        onSettingsChange={onSettingsChange}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    expect(fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true })).toBe(false);
    expect(screen.getByRole("button", { name: "Выключить режим планирования" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(onGoalModeChange).toHaveBeenLastCalledWith(false);
    expect(onSettingsChange).toHaveBeenLastCalledWith({ collaborationMode: "plan" });

    expect(fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true })).toBe(false);
    expect(screen.getByRole("button", { name: "Включить режим планирования" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(onSettingsChange).toHaveBeenLastCalledWith({ collaborationMode: "default" });

    expect(fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true, repeat: true })).toBe(false);
    expect(onGoalModeChange).toHaveBeenCalledTimes(2);
    expect(onSettingsChange).toHaveBeenCalledTimes(2);
  });

  it("leaves Shift+Tab focus traversal native when the Plan control is ineligible", () => {
    const onGoalModeChange = vi.fn();
    const onSettingsChange = vi.fn();
    render(
      <Harness
        busy
        initialInput="Сообщение"
        onGoalModeChange={onGoalModeChange}
        onSettingsChange={onSettingsChange}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    expect(fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true })).toBe(true);
    expect(onGoalModeChange).not.toHaveBeenCalled();
    expect(onSettingsChange).not.toHaveBeenCalled();
  });

  it("opens model and reasoning effort in one popup", () => {
    render(<Harness />);
    const toggle = screen.getByLabelText("Модель и уровень рассуждений");
    expect(toggle).toHaveTextContent("5.6sol");
    expect(toggle).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("dialog", { name: "Настройки модели" })).toBeNull();

    fireEvent.click(toggle);
    const dialog = screen.getByRole("dialog", { name: "Настройки модели" });
    expect(within(dialog).queryByRole("heading", { name: "Настройки модели" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Закрыть" })).toHaveFocus();
    const modelOptions = within(dialog).getByRole("radiogroup", { name: "Модель" });
    const effortOptions = within(dialog).getByRole("radiogroup", {
      name: "Уровень рассуждений",
    });

    expect(within(modelOptions).getAllByRole("radio")).toHaveLength(4);
    expect(within(modelOptions).getByRole("radio", { name: /По умолчанию/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(within(effortOptions).getByRole("radio", { name: /По умолчанию/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.click(within(modelOptions).getByRole("radio", { name: "GPT-5.6-Terra" }));
    expect(toggle).toHaveTextContent("5.6terra");
    expect(within(modelOptions).getByRole("radio", { name: "GPT-5.6-Terra" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.click(within(effortOptions).getByRole("radio", { name: "high" }));
    expect(within(effortOptions).getByRole("radio", { name: "high" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Настройки модели" })).toBeNull();
    expect(toggle).toHaveFocus();

    fireEvent.click(toggle);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Настройки модели" })).getByRole("button", {
        name: "Закрыть",
      }),
    );
    expect(screen.queryByRole("dialog", { name: "Настройки модели" })).toBeNull();
    expect(toggle).toHaveFocus();
  });

  it("clears Fast mode when changing to an unsupported model", () => {
    const onSettingsChange = vi.fn();
    render(
      <Harness
        initialSettings={{ collaborationMode: "default", serviceTier: "fast" }}
        onSettingsChange={onSettingsChange}
      />,
    );

    fireEvent.click(screen.getByLabelText("Модель и уровень рассуждений"));
    const modelOptions = within(screen.getByRole("dialog", { name: "Настройки модели" })).getByRole(
      "radiogroup",
      { name: "Модель" },
    );
    fireEvent.click(within(modelOptions).getByRole("radio", { name: "GPT-5.6-Terra" }));

    expect(onSettingsChange).toHaveBeenCalledWith({ model: "gpt-terra", serviceTier: null });
  });

  it("keeps pointer focus in the textarea for direct toolbar and attachment controls", () => {
    const view = render(
      <Harness
        initialInput="Сообщение"
        initialImages={[{ id: "one", name: "one.png", url: "data:image/png;base64,b25l" }]}
      >
        <button type="button">Дочернее действие</button>
      </Harness>,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(4, 4);

    const ownedControls = view.container.querySelectorAll(
      ".composer-toolbar button:not(:disabled), [data-kind='images'] .composer-attachments button:not(:disabled), .composer-toolbar summary",
    );
    expect(ownedControls.length).toBeGreaterThan(0);
    for (const control of ownedControls) {
      expect(fireEvent.pointerDown(control, { pointerType: "touch" })).toBe(true);
      expect(fireEvent.mouseDown(control)).toBe(false);
      expect(textarea).toHaveFocus();
      expect(textarea.selectionStart).toBe(4);
    }

    expect(fireEvent.pointerDown(screen.getByRole("button", { name: "Дочернее действие" }))).toBe(
      true,
    );
  });

  it("returns focus after a pointer project selection but preserves keyboard focus", () => {
    render(<Harness projects={projects} initialProjectId="one" />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const project = screen.getByRole("combobox", { name: "Проект" });

    textarea.focus();
    expect(fireEvent.mouseDown(project)).toBe(true);
    project.focus();
    fireEvent.change(project, { target: { value: "two" } });
    expect(textarea).toHaveFocus();

    project.focus();
    fireEvent.change(project, { target: { value: "one" } });
    expect(project).toHaveFocus();
  });

  it("restores model dialog focus to the pointer or keyboard opener", () => {
    render(<Harness />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const toggle = screen.getByRole("button", { name: "Модель и уровень рассуждений" });

    textarea.focus();
    expect(fireEvent.mouseDown(toggle)).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(textarea).toHaveFocus();

    toggle.focus();
    fireEvent.click(toggle);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggle).toHaveFocus();
  });

  it("renders plan, team, and goal as compact mutually exclusive controls", () => {
    const withoutGoal = render(<Harness />);
    // A field without goal mode (a board task) has no goal toggle.
    expect(screen.queryByRole("button", { name: "Включить режим цели" })).toBeNull();
    withoutGoal.unmount();
    const view = render(<Harness onGoalModeChange={vi.fn()} />);
    const settings = view.container.querySelector(".settings-picker");
    const plan = screen.getByRole("button", { name: "Включить режим планирования" });
    const team = screen.getByRole("button", { name: "Включить командный режим" });
    const goal = screen.getByRole("button", { name: "Включить режим цели" });

    expect(settings).toBeInTheDocument();
    expect(plan.querySelector("span")).toBeNull();
    expect(plan.querySelectorAll("svg")).toHaveLength(1);
    expect(team.querySelector("span")).toBeNull();
    expect(team.querySelectorAll("svg")).toHaveLength(1);
    expect(goal.querySelector("span")).toBeNull();
    expect(goal.querySelectorAll("svg")).toHaveLength(1);

    fireEvent.click(team);
    expect(screen.getByRole("button", { name: "Выключить командный режим" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(plan);
    expect(screen.getByRole("button", { name: "Выключить режим планирования" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("shows the microphone without an auto-send toggle", () => {
    installMediaRecorder(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    render(<Harness transcriptionConfig={transcriptionConfig} onRecordingReady={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /автоотправку/ })).not.toBeInTheDocument();
  });

  it("uses native field sizing without scheduling JavaScript measurement", () => {
    vi.stubGlobal("CSS", { supports: vi.fn(() => true) });
    const requestFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    render(<Harness />);
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    expect(textarea).toHaveAttribute("rows", "1");

    const scrollHeight = vi.fn(() => 240);
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: scrollHeight });
    fireEvent.change(textarea, { target: { value: "Длинное\n".repeat(30) } });

    expect(requestFrame).not.toHaveBeenCalled();
    expect(scrollHeight).not.toHaveBeenCalled();
    expect(textarea.style.height).toBe("");
  });

  it("coalesces fallback auto-sizing, reads once, caps height, and cancels stale frames", () => {
    vi.stubGlobal("CSS", { supports: vi.fn(() => false) });
    const frames = installAnimationFrames();
    const view = render(<Harness input="" sessionIdentity="one" />);
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;

    expect(frames.request).toHaveBeenCalledOnce();
    act(() => frames.runNext());

    let measuredHeight = 240;
    const scrollHeight = vi.fn(() => measuredHeight);
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: scrollHeight });
    fireEvent.change(textarea, { target: { value: "Длинное\n".repeat(30) } });
    fireEvent.change(textarea, { target: { value: "Ещё длиннее\n".repeat(30) } });
    expect(frames.request).toHaveBeenCalledTimes(2);
    expect(frames.pending()).toHaveLength(1);
    expect(scrollHeight).not.toHaveBeenCalled();

    act(() => frames.runNext());
    expect(scrollHeight).toHaveBeenCalledOnce();
    expect(textarea).toHaveStyle({ height: "190px", overflowY: "auto" });

    measuredHeight = 40;
    fireEvent.change(textarea, { target: { value: "Короткое" } });
    act(() => frames.runNext());
    expect(scrollHeight).toHaveBeenCalledTimes(2);
    expect(textarea).toHaveStyle({ height: "40px", overflowY: "hidden" });

    fireEvent.change(textarea, { target: { value: "Ожидает замера" } });
    const staleFrame = frames.pending()[0]!;
    view.rerender(<Harness input="" sessionIdentity="two" />);
    expect(frames.cancel).toHaveBeenCalledWith(staleFrame);
    expect(frames.pending()).toHaveLength(1);

    const pendingFrame = frames.pending()[0]!;
    view.unmount();
    expect(frames.cancel).toHaveBeenCalledWith(pendingFrame);
    expect(frames.pending()).toHaveLength(0);
  });

  it("opens draft images as a gallery and keeps their remove buttons visible", async () => {
    const view = render(<Harness />);
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["one"], "one.png", { type: "image/png" }),
          new File(["two"], "two.jpg", { type: "image/jpeg" }),
        ],
      },
    });

    const first = await screen.findByRole("button", { name: "Открыть изображение one.png" });
    expect(screen.getByRole("button", { name: "Открыть изображение two.jpg" })).toBeInTheDocument();
    const removeFirst = screen.getByRole("button", { name: "Удалить изображение one.png" });
    expect(screen.getByRole("button", { name: "Удалить изображение two.jpg" })).toBeInTheDocument();

    fireEvent.click(first);
    const dialog = screen.getByRole("dialog", { name: "Просмотр изображений" });
    expect(within(dialog).getByAltText("one.png")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Следующее изображение" }));
    expect(within(dialog).getByAltText("two.jpg")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    expect(first).toHaveFocus();

    fireEvent.click(removeFirst);

    await waitFor(() => expect(screen.queryByAltText("one.png")).toBeNull());
    expect(screen.getByAltText("two.jpg")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Просмотр изображений" })).toBeNull();
  });

  it("restores attachment viewer focus based on pointer or keyboard activation", () => {
    render(
      <Harness
        initialImages={[{ id: "one", name: "one.png", url: "data:image/png;base64,b25l" }]}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const preview = screen.getByRole("button", { name: "Открыть изображение one.png" });

    textarea.focus();
    expect(fireEvent.mouseDown(preview)).toBe(false);
    fireEvent.click(preview);
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(textarea).toHaveFocus();

    preview.focus();
    fireEvent.click(preview);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(preview).toHaveFocus();
  });

  it("attaches pasted clipboard images without cancelling ordinary paste behavior", async () => {
    render(<Harness />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const png = new File(["clipboard-one"], "", { type: "image/png" });
    const jpeg = new File(["clipboard-two"], "screen.jpg", { type: "image/jpeg" });

    expect(
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [
            { kind: "file", type: "image/png", getAsFile: () => png },
            { kind: "file", type: "image/jpeg", getAsFile: () => jpeg },
          ],
          files: [],
        },
      }),
    ).toBe(true);

    expect(await screen.findByAltText("pasted-image-1.png")).toBeInTheDocument();
    expect(screen.getByAltText("screen.jpg")).toBeInTheDocument();
    expect(
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
          files: [],
        },
      }),
    ).toBe(true);
    expect(screen.getAllByRole("img")).toHaveLength(2);
  });

  it("enables sending when annotations provide supplemental content", () => {
    const view = render(<Harness />);
    expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();

    view.rerender(<Harness hasSupplementalContent />);
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
  });

  describe("session cost", () => {
    it.each([
      [12.4, false, "$12.40"],
      [3, false, "$3.00"],
      [0.043, false, "$0.043"],
      [0.0042, false, "$0.0042"],
      [0, false, "$0.00"],
      [0.043, true, "≈ $0.043"],
    ])("formats %s usd (%s estimated) as %s", (usd, estimated, expected) => {
      expect(formatSessionCost({ usd, estimated })).toBe(expected);
    });

    it("stays hidden until the first usage and follows summary updates", () => {
      const view = render(<Harness />);
      expect(screen.queryByLabelText(/^Стоимость сессии/)).toBeNull();
      view.rerender(<Harness costUsage={{ usd: 0.043, estimated: true }} />);
      expect(screen.getByLabelText("Стоимость сессии: ≈ $0.043")).toHaveTextContent("≈ $0.043");
      view.rerender(<Harness costUsage={{ usd: 1.75, estimated: false }} />);
      expect(screen.getByLabelText("Стоимость сессии: $1.75")).toHaveTextContent("$1.75");
    });
  });

  describe("file attachments", () => {
    it("opens the file input with the chosen attachment types", () => {
      const view = render(<Composer {...composerCards({ onUploadFiles: vi.fn() })} />);
      const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const click = vi.spyOn(input, "click").mockImplementation(() => undefined);
      const trigger = screen.getByRole("button", { name: "Добавить файлы" });
      trigger.focus();
      fireEvent.click(trigger);
      const menu = screen.getByRole("dialog", { name: "Вложения" });
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(within(menu).getByRole("button", { name: "Добавить файлы" })).toHaveFocus();
      fireEvent.click(within(menu).getByRole("button", { name: "Добавить изображения" }));
      expect(input.accept).toBe("image/*");
      expect(click).toHaveBeenCalledOnce();
      expect(screen.queryByRole("dialog", { name: "Вложения" })).toBeNull();

      fireEvent.click(trigger);
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "Вложения" })).getByRole("button", {
          name: "Добавить файлы",
        }),
      );
      expect(input.accept).toBe("");
      expect(click).toHaveBeenCalledTimes(2);
    });

    it("dismisses the menu with Escape and an outside pointer without stopping a task", () => {
      const stop = vi.fn();
      render(
        <Composer {...composerCards({ onUploadFiles: vi.fn(), running: true, onStop: stop })} />,
      );
      const trigger = screen.getByRole("button", { name: "Добавить файлы" });
      trigger.focus();
      fireEvent.click(trigger);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Вложения" })).toBeNull();
      expect(trigger).toHaveFocus();
      expect(stop).not.toHaveBeenCalled();
      fireEvent.click(trigger);
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("dialog", { name: "Вложения" })).toBeNull();
    });

    it("drops mixed files anywhere in the conversation and shows the pending upload without sending", async () => {
      const attachment = cardFile(0);
      let finish!: (files: (typeof attachment)[]) => void;
      const upload = vi.fn(
        () =>
          new Promise<(typeof attachment)[]>((resolve) => {
            finish = resolve;
          }),
      );
      const props = composerCards({ onUploadFiles: upload });
      render(
        <div className="conversation-pane">
          <div data-testid="history">
            <span>Ответ</span>
          </div>
          <Composer {...props} />
        </div>,
      );
      const history = screen.getByTestId("history");
      const png = new File(["image"], "screen.png", { type: "image/png" });
      const txt = new File(["notes"], "notes.txt", { type: "text/plain" });
      const dataTransfer = { types: ["Files"], items: [], files: [png, txt], dropEffect: "none" };
      fireEvent.dragEnter(history, { dataTransfer });
      expect(screen.getByText("Отпустите файлы, чтобы прикрепить")).toBeInTheDocument();
      fireEvent.dragEnter(history.firstChild!, { dataTransfer });
      fireEvent.dragLeave(history, { dataTransfer });
      expect(screen.getByText("Отпустите файлы, чтобы прикрепить")).toBeInTheDocument();
      expect(fireEvent.dragOver(history, { dataTransfer })).toBe(false);
      expect(dataTransfer.dropEffect).toBe("copy");
      expect(fireEvent.drop(history, { dataTransfer })).toBe(false);
      expect(screen.queryByText("Отпустите файлы, чтобы прикрепить")).toBeNull();
      expect(upload).toHaveBeenCalledWith([txt], 0);
      expect(screen.getByText("Прикрепляем файлы…")).toBeInTheDocument();
      await waitFor(() =>
        expect(props.onImagesChange).toHaveBeenCalledWith(
          [expect.objectContaining({ name: "screen.png" })],
          0,
        ),
      );
      await act(async () => {
        finish([attachment]);
      });
      expect(props.onFilesChange).toHaveBeenCalledWith([attachment], 0);
      expect(screen.queryByText("Прикрепляем файлы…")).toBeNull();
      expect(props.onSubmit).not.toHaveBeenCalled();
    });

    it("keeps text drags untouched and prevents navigation for file drops outside the chat", () => {
      const upload = vi.fn();
      const view = render(<Composer {...composerCards({ onUploadFiles: upload })} />);
      const form = view.container.querySelector("form")!;
      const text = { types: ["text/plain"], files: [], items: [] };
      expect(fireEvent.dragOver(form, { dataTransfer: text })).toBe(true);
      expect(fireEvent.drop(form, { dataTransfer: text })).toBe(true);
      expect(screen.queryByText("Отпустите файлы, чтобы прикрепить")).toBeNull();
      const dataTransfer = {
        types: ["Files"],
        files: [new File(["notes"], "notes.txt")],
        items: [],
      };
      fireEvent.dragEnter(form, { dataTransfer });
      expect(fireEvent.drop(document.body, { dataTransfer })).toBe(false);
      expect(screen.queryByText("Отпустите файлы, чтобы прикрепить")).toBeNull();
      expect(upload).not.toHaveBeenCalled();
    });

    it("rejects directories and clears the drop hint when a drag is cancelled", () => {
      const upload = vi.fn();
      const view = render(<Composer {...composerCards({ onUploadFiles: upload })} />);
      const form = view.container.querySelector("form")!;
      const dataTransfer = {
        types: ["Files"],
        files: [],
        items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }],
      };
      fireEvent.dragEnter(form, { dataTransfer });
      fireEvent.dragEnd(window);
      expect(screen.queryByText("Отпустите файлы, чтобы прикрепить")).toBeNull();
      fireEvent.drop(form, { dataTransfer });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Чтобы прикрепить папку, упакуйте её в архив",
      );
      expect(upload).not.toHaveBeenCalled();
    });

    it("blocks file drops during voice input and removes handlers on unmount", () => {
      const upload = vi.fn();
      const view = render(
        <Composer {...composerCards({ onUploadFiles: upload, voiceInputLocked: true })} />,
      );
      const form = view.container.querySelector("form")!;
      const dataTransfer = {
        types: ["Files"],
        files: [new File(["notes"], "notes.txt")],
        items: [],
        dropEffect: "copy",
      };
      expect(screen.getByRole("button", { name: "Добавить файлы" })).toBeDisabled();
      fireEvent.dragEnter(form, { dataTransfer });
      expect(screen.queryByText("Отпустите файлы, чтобы прикрепить")).toBeNull();
      expect(fireEvent.dragOver(form, { dataTransfer })).toBe(false);
      expect(dataTransfer.dropEffect).toBe("none");
      fireEvent.drop(form, { dataTransfer });
      expect(upload).not.toHaveBeenCalled();
      view.unmount();
      expect(fireEvent.drop(document.body, { dataTransfer })).toBe(true);
    });

    it.each(["drop", "paste"])(
      "enforces the per-file limit for %s before reading or uploading",
      (source) => {
        const upload = vi.fn();
        const props = composerCards({ onUploadFiles: upload });
        const view = render(<Composer {...props} />);
        const file = new File(["image"], "large.png", { type: "image/png" });
        Object.defineProperty(file, "size", { value: 100 * 1024 * 1024 + 1 });
        const data = { types: ["Files"], files: [file], items: [] };
        if (source === "drop")
          fireEvent.drop(view.container.querySelector("form")!, { dataTransfer: data });
        else fireEvent.paste(screen.getByRole("textbox"), { clipboardData: data });
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Размер одного файла не должен превышать 100 МБ",
        );
        expect(upload).not.toHaveBeenCalled();
        expect(props.onImagesChange).not.toHaveBeenCalled();
      },
    );

    it("enforces the total size against the current draft after rerender", () => {
      const upload = vi.fn();
      const props = composerCards({ onUploadFiles: upload });
      const view = render(<Composer {...props} />);
      view.rerender(<Composer {...props} files={[{ ...cardFile(0), size: 200 * 1024 * 1024 }]} />);
      const file = new File(["notes"], "large.txt", { type: "text/plain" });
      Object.defineProperty(file, "size", { value: 60 * 1024 * 1024 });
      fireEvent.drop(view.container.querySelector("form")!, {
        dataTransfer: { types: ["Files"], files: [file], items: [] },
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Общий размер вложений не должен превышать 250 МБ",
      );
      expect(upload).not.toHaveBeenCalled();
    });

    it("pastes ordinary files, reports upload errors, and clears the pending indicator", async () => {
      const upload = vi.fn().mockRejectedValue(new Error("File attachment is unavailable"));
      render(<Composer {...composerCards({ onUploadFiles: upload })} />);
      const file = new File(["notes"], "notes.txt", { type: "text/plain" });
      expect(
        fireEvent.paste(screen.getByRole("textbox"), {
          clipboardData: { files: [], items: [{ kind: "file", getAsFile: () => file }] },
        }),
      ).toBe(true);
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent("Прикреплённый файл больше недоступен"),
      );
      expect(upload).toHaveBeenCalledWith([file], 0);
      expect(screen.queryByText("Прикрепляем файлы…")).toBeNull();
    });
  });

  describe("attachment category filters", () => {
    it.each([0, 1, 2, 3])(
      "collapses cards only when their total exceeds two (%s cards)",
      (count) => {
        const annotations = Array.from({ length: count }, (_, index) => cardAnnotation(index));
        const view = render(<Composer {...composerCards({ annotations })} />);

        expect(view.container.querySelectorAll(".annotation-bubble")).toHaveLength(count);
        if (count > 2) {
          const filter = screen.getByRole("button", { name: `Аннотации (${count})` });
          expect(filter).toHaveAttribute("aria-expanded", "false");
          expect(screen.queryByRole("group", { name: "Аннотации" })).toBeNull();
          expect(view.container.querySelector(".annotation-bubbles")).not.toBeVisible();
        } else {
          expect(view.container.querySelector(".composer-card-filters")).toBeNull();
          if (count) expect(screen.getByRole("group", { name: "Аннотации" })).toBeVisible();
        }
      },
    );

    it("shows only the selected category and closes it on a repeated click", () => {
      const props = composerCards({
        annotations: [cardAnnotation(0)],
        images: [cardImage(0)],
        files: [cardFile(0)],
        pastes: { pasteBlocks: [{ id: "context", text: "Содержимое вставки" }] },
      });
      const view = render(<Composer {...props} />);
      const filters = ["Аннотации (1)", "Изображения (1)", "Файлы (1)", "Вставки текста (1)"].map(
        (name) => screen.getByRole("button", { name }),
      );
      expect(filters).toHaveLength(4);
      for (const filter of filters) expect(filter).toHaveAttribute("aria-expanded", "false");

      for (const [index, kind] of ["annotations", "images", "files", "text"].entries()) {
        fireEvent.click(filters[index]!);
        for (const [otherIndex, filter] of filters.entries()) {
          expect(filter).toHaveAttribute("aria-expanded", String(otherIndex === index));
        }
        const panels = view.container.querySelectorAll<HTMLElement>(".composer-card-panel");
        for (const panel of panels) {
          if (panel.dataset.kind === kind) expect(panel).toBeVisible();
          else expect(panel).not.toBeVisible();
        }
        const panel = view.container.querySelector(`[data-kind="${kind}"].composer-card-panel`)!;
        expect(panel.id).toBe(filters[index]!.getAttribute("aria-controls"));
      }

      expect(screen.getByRole("button", { name: /^Вставленный текст/ })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Перейти к аннотации 1" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Открыть изображение image-0.png" })).toBeNull();
      fireEvent.click(filters[3]!);
      expect(filters[3]).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("button", { name: /^Вставленный текст/ })).toBeNull();
      expect(props.onInput).not.toHaveBeenCalled();
    });

    it("pages one card at a time in every category and disables navigation at its boundaries", () => {
      const props = composerCards({
        annotations: [cardAnnotation(0), cardAnnotation(1), cardAnnotation(2)],
        images: [cardImage(0), cardImage(1)],
        files: [cardFile(0), cardFile(1)],
        pastes: {
          pasteBlocks: [
            { id: "context-1", text: "Первый контекст" },
            { id: "context-2", text: "Второй контекст" },
          ],
        },
      });
      const view = render(<Composer {...props} />);
      const categories = [
        ["annotations", "Аннотации (3)", /Перейти к аннотации/, 3],
        ["images", "Изображения (2)", /Открыть изображение/, 2],
        ["files", "Файлы (2)", /Удалить файл/, 2],
        ["text", "Вставки текста (2)", /^Вставленный текст/, 2],
      ] as const;

      for (const [kind, label, cardAction, count] of categories) {
        fireEvent.click(screen.getByRole("button", { name: label }));
        const panel = view.container.querySelector<HTMLElement>(
          `.composer-card-panel[data-kind="${kind}"]`,
        )!;
        const previous = screen.getByRole("button", { name: "Предыдущее вложение" });
        const next = screen.getByRole("button", { name: "Следующее вложение" });
        expect(previous.parentElement).toHaveTextContent(`1 из ${count}`);
        expect(previous).toBeDisabled();
        expect(next).toBeEnabled();
        expect(within(panel).getAllByRole("button", { name: cardAction })).toHaveLength(1);

        for (let page = 2; page <= count; page += 1) {
          fireEvent.click(next);
          expect(previous.parentElement).toHaveTextContent(`${page} из ${count}`);
          expect(within(panel).getAllByRole("button", { name: cardAction })).toHaveLength(1);
        }
        expect(next).toBeDisabled();
        expect(previous).toBeEnabled();
        fireEvent.click(previous);
        expect(previous.parentElement).toHaveTextContent(`${count - 1} из ${count}`);
      }

      expect(view.container.querySelectorAll(".annotation-bubble")).toHaveLength(3);
      expect(view.container.querySelectorAll(".paste-blocks > .paste-card")).toHaveLength(2);
      expect(props.onInput).not.toHaveBeenCalled();
      expect(props.onDeleteAnnotation).not.toHaveBeenCalled();
    });

    it("remembers each category's page when switching categories and closing the panel", () => {
      const props = composerCards({
        annotations: [cardAnnotation(0), cardAnnotation(1), cardAnnotation(2), cardAnnotation(3)],
        images: [cardImage(0), cardImage(1), cardImage(2)],
      });
      const view = render(<Composer {...props} />);
      const input = view.container.querySelector(".composer-box textarea")!;
      fireEvent.change(input, { target: { value: "Черновик между страницами" } });
      const annotations = screen.getByRole("button", { name: "Аннотации (4)" });
      const images = screen.getByRole("button", { name: "Изображения (3)" });
      fireEvent.click(annotations);
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      expect(screen.getByRole("button", { name: "Перейти к аннотации 3" })).toBeVisible();
      fireEvent.click(images);
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      expect(screen.getByRole("button", { name: "Открыть изображение image-1.png" })).toBeVisible();

      fireEvent.click(annotations);
      expect(
        screen.getByRole("button", { name: "Предыдущее вложение" }).parentElement,
      ).toHaveTextContent("3 из 4");
      expect(screen.getByRole("button", { name: "Перейти к аннотации 3" })).toBeVisible();
      fireEvent.click(annotations);
      expect(screen.queryByRole("button", { name: "Следующее вложение" })).toBeNull();
      fireEvent.click(annotations);
      expect(screen.getByRole("button", { name: "Перейти к аннотации 3" })).toBeVisible();
      fireEvent.click(images);
      expect(
        screen.getByRole("button", { name: "Предыдущее вложение" }).parentElement,
      ).toHaveTextContent("2 из 3");
      expect(screen.getByRole("button", { name: "Открыть изображение image-1.png" })).toBeVisible();
      expect(input).toHaveValue("Черновик между страницами");
      expect(props.onInput).toHaveBeenCalledExactlyOnceWith("Черновик между страницами");
    });

    it("clamps the page to the last remaining card after the selected category shrinks", () => {
      const annotations = [
        cardAnnotation(0),
        cardAnnotation(1),
        cardAnnotation(2),
        cardAnnotation(3),
      ];
      const props = composerCards({ annotations, images: [cardImage(0)] });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (4)" }));
      for (let index = 0; index < 3; index += 1) {
        fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      }
      expect(screen.getByRole("button", { name: "Перейти к аннотации 4" })).toBeVisible();

      view.rerender(<Composer {...props} annotations={annotations.slice(0, 2)} />);

      expect(screen.getByRole("button", { name: "Аннотации (2)" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByRole("button", { name: "Перейти к аннотации 2" })).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Предыдущее вложение" }).parentElement,
      ).toHaveTextContent("2 из 2");
      expect(screen.getByRole("button", { name: "Следующее вложение" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Предыдущее вложение" })).toBeEnabled();
    });

    it("preserves hidden pasted blocks when editing and removing the visible middle block", () => {
      const blocks = [
        { id: "context-1", text: "Первый контекст" },
        { id: "context-2", text: "Средний контекст" },
        { id: "context-3", text: "Последний контекст" },
      ];
      const props = composerCards({ pastes: { pasteBlocks: blocks } });
      render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (3)" }));
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      fireEvent.click(screen.getByRole("button", { name: /^Вставленный текст/ }));
      fireEvent.click(screen.getByRole("button", { name: "Редактировать вставленный текст" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Исходный вставленный текст" }), {
        target: { value: "Обновлённый средний контекст" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

      expect(props.onInput).toHaveBeenLastCalledWith("Черновик", {
        pasteBlocks: [blocks[0], { ...blocks[1], text: "Обновлённый средний контекст" }, blocks[2]],
      });

      fireEvent.click(screen.getByRole("button", { name: "Удалить вставленный текст" }));

      expect(props.onInput).toHaveBeenLastCalledWith("Черновик", {
        pasteBlocks: [blocks[0], blocks[2]],
      });
      expect(screen.queryByRole("button", { name: "Следующее вложение" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Вставки текста (2)" })).toBeNull();
      expect(screen.getAllByRole("button", { name: /^Вставленный текст/ })).toHaveLength(2);
      expect(screen.getByText("Первый контекст")).toBeVisible();
      expect(screen.getByText("Последний контекст")).toBeVisible();
      expect(screen.queryByText("Обновлённый средний контекст")).toBeNull();
    });

    it("keeps an unsaved pasted-text editor mounted when paging to another block and back", () => {
      const props = composerCards({
        pastes: {
          pasteBlocks: [
            { id: "context-1", text: "Первый контекст" },
            { id: "context-2", text: "Второй контекст" },
            { id: "context-3", text: "Третий контекст" },
          ],
        },
      });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (3)" }));
      fireEvent.click(screen.getByRole("button", { name: /^Вставленный текст/ }));
      fireEvent.click(screen.getByRole("button", { name: "Редактировать вставленный текст" }));
      const source = screen.getByRole("textbox", { name: "Исходный вставленный текст" });
      fireEvent.change(source, { target: { value: "Несохранённый текст на первой странице" } });

      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));

      expect(source).toBeInTheDocument();
      expect(source).not.toBeVisible();
      expect(screen.queryByRole("textbox", { name: "Исходный вставленный текст" })).toBeNull();
      expect(screen.getByRole("button", { name: /^Вставленный текст/ })).toHaveTextContent(
        "Второй контекст",
      );
      expect(view.container.querySelectorAll(".paste-blocks > .paste-card")).toHaveLength(3);
      fireEvent.click(screen.getByRole("button", { name: "Предыдущее вложение" }));

      expect(screen.getByRole("textbox", { name: "Исходный вставленный текст" })).toBe(source);
      expect(source).toBeVisible();
      expect(source).toHaveValue("Несохранённый текст на первой странице");
      expect(props.onInput).not.toHaveBeenCalled();
    });

    it("resets every remembered page when the active session changes", () => {
      const props = composerCards({
        annotations: [cardAnnotation(0), cardAnnotation(1), cardAnnotation(2)],
        images: [cardImage(0), cardImage(1), cardImage(2)],
        sessionIdentity: "first-thread",
      });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (3)" }));
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));
      fireEvent.click(screen.getByRole("button", { name: "Изображения (3)" }));
      fireEvent.click(screen.getByRole("button", { name: "Следующее вложение" }));

      view.rerender(<Composer {...props} sessionIdentity="second-thread" />);

      expect(screen.queryByRole("button", { name: "Следующее вложение" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (3)" }));
      expect(screen.getByRole("button", { name: "Перейти к аннотации 1" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Предыдущее вложение" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Изображения (3)" }));
      expect(screen.getByRole("button", { name: "Открыть изображение image-0.png" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Предыдущее вложение" })).toBeDisabled();
      expect(props.onInput).not.toHaveBeenCalled();
    });

    it("closes the selected category when its last item is removed without opening another", () => {
      const annotation = cardAnnotation(0);
      const props = composerCards({
        annotations: [annotation],
        images: [cardImage(0), cardImage(1), cardImage(2)],
      });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (1)" }));
      fireEvent.click(screen.getByRole("button", { name: "Удалить аннотацию 1" }));
      expect(props.onDeleteAnnotation).toHaveBeenCalledWith(annotation.id);

      view.rerender(<Composer {...props} annotations={[]} />);

      expect(screen.queryByRole("button", { name: "Аннотации (1)" })).toBeNull();
      expect(screen.getByRole("button", { name: "Изображения (3)" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.queryByRole("button", { name: "Открыть изображение image-0.png" })).toBeNull();
      expect(props.onInput).not.toHaveBeenCalled();
    });

    it("reveals the remaining cards at two items and starts collapsed when a third returns", () => {
      const file = cardFile(0);
      const props = composerCards({
        annotations: [cardAnnotation(0)],
        images: [cardImage(0)],
        files: [file],
      });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Файлы (1)" }));
      fireEvent.click(screen.getByRole("button", { name: "Удалить файл file-0.txt" }));
      expect(props.onFilesChange).toHaveBeenCalledWith([], 0);

      view.rerender(<Composer {...props} files={[]} />);

      expect(view.container.querySelector(".composer-card-filters")).toBeNull();
      expect(screen.getByRole("button", { name: "Перейти к аннотации 1" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Открыть изображение image-0.png" })).toBeVisible();

      view.rerender(<Composer {...props} />);

      for (const filter of view.container.querySelectorAll(".composer-card-filter")) {
        expect(filter).toHaveAttribute("aria-expanded", "false");
      }
      expect(screen.queryByRole("button", { name: "Перейти к аннотации 1" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Удалить файл file-0.txt" })).toBeNull();
    });

    it("keeps message typing and synchronized annotation comments across filtering", () => {
      const annotation = cardAnnotation(0);
      const props = composerCards({
        annotations: [annotation],
        images: [cardImage(0), cardImage(1)],
      });
      const view = render(<Composer {...props} />);
      const input = view.container.querySelector(".composer-box textarea")!;
      fireEvent.change(input, { target: { value: "Локальный черновик" } });
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (1)" }));
      fireEvent.click(screen.getByRole("button", { name: "Перейти к аннотации 1" }));
      expect(props.onOpenAnnotation).toHaveBeenCalledWith(annotation.id);
      fireEvent.click(screen.getByRole("button", { name: "Изображения (2)" }));

      const updated = { ...annotation, comment: "Комментарий из редактора у цитаты" };
      view.rerender(<Composer {...props} annotations={[updated]} />);
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (1)" }));

      expect(screen.getByText(updated.comment)).toBeVisible();
      expect(input).toHaveValue("Локальный черновик");
      expect(props.onInput).toHaveBeenCalledExactlyOnceWith("Локальный черновик");
      expect(props.onDeleteAnnotation).not.toHaveBeenCalled();
    });

    it("preserves an unsaved pasted-text edit when switching and collapsing categories", () => {
      const props = composerCards({
        images: [cardImage(0), cardImage(1)],
        pastes: { pasteBlocks: [{ id: "context", text: "Исходный контекст" }] },
      });
      render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (1)" }));
      fireEvent.click(screen.getByRole("button", { name: /^Вставленный текст/ }));
      fireEvent.click(screen.getByRole("button", { name: "Редактировать вставленный текст" }));
      const source = screen.getByRole("textbox", { name: "Исходный вставленный текст" });
      fireEvent.change(source, { target: { value: "Несохранённое уточнение" } });
      fireEvent.click(screen.getByRole("button", { name: "Изображения (2)" }));
      expect(source).not.toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (1)" }));
      expect(source).toBeVisible();
      expect(source).toHaveValue("Несохранённое уточнение");
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (1)" }));
      fireEvent.click(screen.getByRole("button", { name: "Вставки текста (1)" }));
      expect(source).toHaveValue("Несохранённое уточнение");
      expect(props.onInput).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

      expect(props.onInput).toHaveBeenCalledWith("Черновик", {
        pasteBlocks: [{ id: "context", text: "Несохранённое уточнение" }],
      });
      expect(screen.getByRole("region", { name: "Содержимое вставки" })).toHaveTextContent(
        "Несохранённое уточнение",
      );
    });

    it("resets category expansion when the active session changes", () => {
      const props = composerCards({
        annotations: [cardAnnotation(0)],
        images: [cardImage(0), cardImage(1)],
        sessionIdentity: "first-thread",
      });
      const view = render(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Аннотации (1)" }));
      expect(screen.getByRole("group", { name: "Аннотации" })).toBeVisible();

      view.rerender(
        <Composer {...props} sessionIdentity="second-thread" input="Другой черновик" />,
      );

      expect(screen.getByRole("button", { name: "Аннотации (1)" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.queryByRole("group", { name: "Аннотации" })).toBeNull();
      expect(view.container.querySelector(".composer-box textarea")).toHaveValue("Другой черновик");
      expect(props.onInput).not.toHaveBeenCalled();
    });
  });

  it("keeps textarea focus for buttons across the page while the mobile keyboard is open", () => {
    const initialHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const onExternalClick = vi.fn();
    const view = render(
      <>
        <button type="button" onClick={onExternalClick}>
          Внешнее действие
        </button>
        <Harness />
      </>,
    );
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    view.container.querySelector("form")?.addEventListener("submit", onSubmit);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const external = screen.getByRole("button", { name: "Внешнее действие" });
    const addImage = screen.getByRole("button", { name: "Добавить изображения" });
    const send = screen.getByRole("button", { name: "Отправить" });

    fireEvent.change(textarea, { target: { value: "Сообщение" } });
    textarea.focus();
    expect(fireEvent.mouseDown(external)).toBe(true);

    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    fireEvent(window, new Event("resize"));
    for (const button of [external, addImage, send]) {
      expect(fireEvent.pointerDown(button, { pointerType: "touch" })).toBe(true);
      expect(fireEvent.mouseDown(button)).toBe(false);
    }
    expect(textarea).toHaveFocus();

    fireEvent.click(external);
    fireEvent.click(send);
    expect(onExternalClick).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    Object.defineProperty(window, "innerHeight", { configurable: true, value: initialHeight });
  });

  it("removes the mobile safe-area gap while the keyboard shrinks the viewport", () => {
    const initialHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const view = render(<Harness />);
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    const composer = view.container.querySelector(".composer");

    textarea.focus();
    expect(textarea).toHaveFocus();
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    fireEvent(window, new Event("resize"));
    expect(composer).toHaveClass("keyboard-open");

    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    fireEvent(window, new Event("resize"));
    expect(composer).not.toHaveClass("keyboard-open");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: initialHeight });
  });

  it("records on the first click and inserts the transcript at the saved cursor", async () => {
    const track = { stop: vi.fn() };
    installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
    let resolveTranscription: ((transcript: string) => void) | undefined;
    const onTranscribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveTranscription = resolve;
        }),
    );
    const onInput = vi.fn();
    const view = render(
      <Harness
        input="Начало конец"
        onInput={onInput}
        transcriptionConfig={transcriptionConfig}
        onTranscribe={onTranscribe}
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Начало новое конец" } });
    textarea.focus();
    textarea.setSelectionRange(7, 7);
    fireEvent.select(textarea);

    const start = screen.getByRole("button", { name: "Начать запись" });
    fireEvent.pointerDown(start);
    fireEvent.click(start);
    const stop = await screen.findByRole("button", { name: "Остановить запись" });
    expect(within(stop).getByText("0")).toBeInTheDocument();
    expect(stop).toHaveClass("timing");
    expect(textarea).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Отправить" })).toBeNull();
    expect(screen.getByRole("button", { name: "Отменить запись" })).toBeEnabled();
    view.rerender(
      <Harness
        busy
        input="Начало конец"
        onInput={onInput}
        transcriptionConfig={transcriptionConfig}
        onTranscribe={onTranscribe}
      />,
    );
    expect(stop).toBeEnabled();
    expect(textarea).toHaveValue("Начало новое конец");

    fireEvent.click(stop);
    const transcribing = await screen.findByRole("button", { name: "Распознаём запись" });
    expect(within(transcribing).getByText("0")).toBeInTheDocument();
    expect(transcribing).toHaveClass("timing");
    await act(async () => resolveTranscription?.("голос"));
    await waitFor(() => expect(textarea).toHaveValue("Начало голос новое конец"));
    expect(onInput.mock.calls).toEqual([["Начало новое конец"], ["Начало голос новое конец"]]);
    expect(onTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({ type: "audio/webm;codecs=opus" }),
      expect.any(Number),
    );
    expect(track.stop).toHaveBeenCalled();
    expect(textarea).not.toHaveAttribute("readonly");
    view.rerender(
      <Harness
        input="Начало конец"
        onInput={onInput}
        transcriptionConfig={transcriptionConfig}
        onTranscribe={onTranscribe}
      />,
    );
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(textarea).toHaveValue("Начало голос новое конец");
  });

  it.each(["local", "background"] as const)(
    "discards an active %s recording without transcription or upload",
    async (path) => {
      const track = { stop: vi.fn() };
      installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
      const onTranscribe = vi.fn(async () => "не вставлять");
      const onRecordingReady = vi.fn(async () => undefined);
      render(
        <Harness
          initialInput="Не менять"
          transcriptionConfig={transcriptionConfig}
          onTranscribe={path === "local" ? onTranscribe : undefined}
          onRecordingReady={path === "background" ? onRecordingReady : undefined}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      await screen.findByRole("button", { name: "Остановить запись" });
      expect(screen.queryByRole("button", { name: "Отправить" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Отменить запись" }));

      await screen.findByRole("button", { name: "Начать запись" });
      expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("Не менять");
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).not.toHaveAttribute(
        "readonly",
      );
      expect(onTranscribe).not.toHaveBeenCalled();
      expect(onRecordingReady).not.toHaveBeenCalled();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it("finalizes an active background recording for its source session on session switch", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const sourceReady = vi.fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>(
      async () => undefined,
    );
    const nextReady = vi.fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>(
      async () => undefined,
    );
    const view = render(
      <Harness
        sessionIdentity="source"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={sourceReady}
        preserveRecordingOnSessionChange
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });
    view.rerender(
      <Harness
        sessionIdentity="next"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={nextReady}
        preserveRecordingOnSessionChange
      />,
    );

    await waitFor(() => expect(sourceReady).toHaveBeenCalledOnce());
    expect(sourceReady.mock.calls[0]?.[0]).toMatchObject({
      id: expect.any(String),
      audio: expect.objectContaining({ type: "audio/webm;codecs=opus" }),
    });
    expect(nextReady).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });

  it("keeps delayed source chunks isolated from a new-session recording", async () => {
    const recorders = installDeferredMediaRecorder();
    const sourceReady = vi.fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>(
      async () => undefined,
    );
    const nextReady = vi.fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>(
      async () => undefined,
    );
    const view = render(
      <Harness
        sessionIdentity="source"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={sourceReady}
        preserveRecordingOnSessionChange
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });
    view.rerender(
      <Harness
        sessionIdentity="next"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={nextReady}
        preserveRecordingOnSessionChange
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    await act(async () => recorders[0]!.flush("source-audio"));
    await waitFor(() => expect(sourceReady).toHaveBeenCalledOnce());
    expect(sourceReady.mock.calls[0]![0].audio.size).toBe(12);
    expect(nextReady).not.toHaveBeenCalled();

    await act(async () => recorders[1]!.flush("next-audio"));
    await waitFor(() => expect(nextReady).toHaveBeenCalledOnce());
    expect(nextReady.mock.calls[0]![0].audio.size).toBe(10);
  });

  it("retains a failed background recording and retries it with the same upload id", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const onRecordingReady = vi
      .fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    render(
      <Harness transcriptionConfig={transcriptionConfig} onRecordingReady={onRecordingReady} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    const retry = await screen.findByRole("button", { name: "Повторить" });
    expect(screen.getByText("offline")).toBeInTheDocument();
    const first = onRecordingReady.mock.calls[0]?.[0];
    expect(first?.id).toBeTruthy();

    fireEvent.click(retry);
    await waitFor(() => expect(onRecordingReady).toHaveBeenCalledTimes(2));
    expect(onRecordingReady.mock.calls[1]?.[0]).toBe(first);
    await screen.findByRole("button", { name: "Начать запись" });
  });

  it("clears in-memory retry and keeps the microphone free when the specific recording id is persisted", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const onRecordingReady = vi
      .fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    const view = render(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        pendingVoiceRecordingIds={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    await screen.findByRole("button", { name: "Повторить" });
    expect(screen.getByText("offline")).toBeInTheDocument();
    const first = onRecordingReady.mock.calls[0]?.[0];
    expect(first?.id).toBeTruthy();

    view.rerender(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        pendingVoiceRecordingIds={[first!.id]}
        pendingVoiceRecordingError="Voice upload ID was reused for a different recording"
      />,
    );

    expect(screen.queryByRole("button", { name: "Повторить" })).not.toBeInTheDocument();
    expect(screen.queryByText("offline")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();

    view.rerender(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        pendingVoiceRecordingIds={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    await waitFor(() => expect(onRecordingReady).toHaveBeenCalledTimes(2));
    expect(onRecordingReady.mock.calls[1]?.[0]?.id).not.toBe(first?.id);
  });

  it("keeps in-memory retry and speechError when IndexedDB save fails for a new recording despite an older persisted recording", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const persistedIds = new Set(["older-persisted-id"]);
    const onRecordingReady = vi
      .fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>()
      .mockRejectedValueOnce(new Error("Не удалось надежно сохранить запись на устройстве"))
      .mockResolvedValueOnce(undefined);
    render(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        pendingVoiceRecordingIds={["older-persisted-id"]}
        isVoiceRecordingPersisted={(id) => persistedIds.has(id)}
        pendingVoiceRecordingError="Voice upload ID was reused for a different recording"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    const retry = await screen.findByRole("button", { name: "Повторить" });
    expect(
      screen.getByText("Не удалось надежно сохранить запись на устройстве"),
    ).toBeInTheDocument();
    const failed = onRecordingReady.mock.calls[0]?.[0];
    expect(failed?.id).toBeTruthy();

    fireEvent.click(retry);
    await waitFor(() => expect(onRecordingReady).toHaveBeenCalledTimes(2));
    expect(onRecordingReady.mock.calls[1]?.[0]).toBe(failed);
    await screen.findByRole("button", { name: "Начать запись" });
  });

  it("clears beforeunload warning when a persisted background recording fails after switching threads", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const persistedIds = new Set<string>();
    let rejectUpload!: (error: Error) => void;
    const onRecordingReady = vi
      .fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>()
      .mockImplementation((recording) => {
        persistedIds.add(recording.id);
        return new Promise<void>((_resolve, reject) => {
          rejectUpload = reject;
        });
      });
    const view = render(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        preserveRecordingOnSessionChange={true}
        isVoiceRecordingPersisted={(id) => persistedIds.has(id)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });

    // Switch threads while recording is preserved; it stops and starts uploading for thread-1.
    view.rerender(
      <Harness
        sessionIdentity="thread-2"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        preserveRecordingOnSessionChange={true}
        isVoiceRecordingPersisted={(id) => persistedIds.has(id)}
      />,
    );
    await waitFor(() => expect(onRecordingReady).toHaveBeenCalledOnce());

    await act(async () => {
      rejectUpload(new Error("offline"));
      await Promise.resolve();
    });

    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(false);
  });

  it("renders pending voice error banner without a dismiss button and prioritizes parent errors", () => {
    const view = render(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        pendingVoiceRecordingError="Voice upload ID was reused for a different recording"
      />,
    );

    expect(
      screen.getByText(
        "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Закрыть" })).not.toBeInTheDocument();

    view.rerender(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        pendingVoiceRecordingError="Voice upload ID was reused for a different recording"
        error="Не удалось остановить задачу"
      />,
    );
    expect(screen.getByText("Не удалось остановить задачу")).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую.",
      ),
    ).not.toBeInTheDocument();
  });

  it("omits the error alert and in-memory retry button when a persisted recording is auto-retrying in the background", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const persistedIds = new Set<string>();
    const onRecordingReady = vi
      .fn<NonNullable<Parameters<typeof Composer>[0]["onRecordingReady"]>>()
      .mockImplementation(async (recording) => {
        persistedIds.add(recording.id);
        throw new Error("Не удалось подключиться к серверу");
      });

    render(
      <Harness
        sessionIdentity="thread-1"
        transcriptionConfig={transcriptionConfig}
        onRecordingReady={onRecordingReady}
        isVoiceRecordingPersisted={(id) => persistedIds.has(id)}
        pendingVoiceRecordingError={null}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    await waitFor(() => expect(onRecordingReady).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).not.toBeInTheDocument();
  });

  it("keeps the existing text when microphone permission is denied", async () => {
    installMediaRecorder(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    render(
      <Harness
        initialInput="Не менять"
        transcriptionConfig={transcriptionConfig}
        onTranscribe={vi.fn(async () => "текст")}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    expect(await screen.findByText(/Нет доступа к микрофону/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("Не менять");
  });

  it("disables the microphone when the server has no configured provider", () => {
    render(<Harness transcriptionConfig={{ ...transcriptionConfig, providers: [] }} />);
    expect(screen.getByRole("button", { name: "Распознавание речи не настроено" })).toBeDisabled();
  });

  it("shows upload, queue, and learned countdowns in the draft composer", () => {
    const view = render(
      <Harness
        initialInput="Черновик"
        transcriptionConfig={transcriptionConfig}
        transcriptionStatus={{
          elapsedSeconds: 2,
          estimatedTotalSeconds: 10,
        }}
      />,
    );

    expect(
      within(screen.getByRole("button", { name: "Распознаём запись" })).getByText("≈8"),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "На сервере · распознаём · осталось ≈ 0:08",
    );
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveAttribute(
      "readonly",
    );

    view.rerender(
      <Harness
        initialInput="Черновик"
        transcriptionConfig={transcriptionConfig}
        transcriptionStatus={{
          elapsedSeconds: 13,
          estimatedTotalSeconds: 10,
        }}
      />,
    );
    expect(
      within(screen.getByRole("button", { name: "Распознаём запись" })).getByText("+3"),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "На сервере · распознаём · дольше прогноза на 0:03",
    );

    view.rerender(
      <Harness
        initialInput="Черновик"
        transcriptionConfig={transcriptionConfig}
        transcriptionStatus={{
          elapsedSeconds: 4,
          estimatedTotalSeconds: null,
        }}
      />,
    );
    expect(
      within(screen.getByRole("button", { name: "Распознаём запись" })).getByText("4"),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("На сервере · распознаём · прошло 0:04");

    view.rerender(
      <Harness
        initialInput="Черновик"
        transcriptionConfig={transcriptionConfig}
        transcriptionStatus={{
          elapsedSeconds: 4,
          estimatedTotalSeconds: null,
          status: "queued",
        }}
      />,
    );
    expect(
      within(screen.getByRole("button", { name: "Запись на сервере · можно закрыть" })).getByText(
        "4",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("На сервере · ожидание 0:04");

    view.rerender(
      <Harness
        initialInput="Черновик"
        transcriptionConfig={transcriptionConfig}
        voiceInputLocked
      />,
    );
    expect(view.container.querySelector(".microphone")).toBeDisabled();
    expect(view.container.querySelector(".microphone")).not.toHaveClass("timing");
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveAttribute(
      "readonly",
    );
  });

  it("streams realtime speech directly into the input, finalizes on stop, and restores base input on cancel", async () => {
    const realtime = installRealtimeSpeechEnv();
    const onInput = vi.fn();
    const onRecordingReady = vi.fn();
    const onTranscribe = vi.fn();
    const realtimeConfig: TranscriptionConfigResponse = {
      ...transcriptionConfig,
      inputMode: "realtime",
    };

    render(
      <Harness
        initialInput="До после"
        onInput={onInput}
        transcriptionConfig={realtimeConfig}
        onRecordingReady={onRecordingReady}
        onTranscribe={onTranscribe}
      />,
    );

    const textbox = screen.getByRole("textbox", {
      name: "Сообщение для Codex",
    }) as HTMLTextAreaElement;
    fireEvent.pointerDown(textbox);
    textbox.focus();
    textbox.setSelectionRange(2, 2);
    fireEvent.select(textbox);

    const start = screen.getByRole("button", { name: "Начать запись" });
    fireEvent.pointerDown(start);
    fireEvent.click(start);
    await waitFor(() => expect(realtime.sockets).toHaveLength(1));
    const ws = realtime.sockets[0]!;
    act(() => {
      ws.open();
      ws.receiveJson({ type: "ready" });
    });

    const stopButton = await screen.findByRole("button", { name: "Остановить запись" });
    expect(stopButton).toHaveClass("microphone", "recording", "timing");
    expect(screen.getByRole("button", { name: "Отменить запись" })).toBeInTheDocument();

    act(() => {
      ws.receiveJson({ type: "interim", committed: "", interim: "вставка" });
    });
    expect(textbox).toHaveValue("До вставка после");

    act(() => {
      ws.receiveJson({ type: "final", committed: "новая", interim: "фраза" });
    });
    expect(textbox).toHaveValue("До новая фраза после");

    fireEvent.click(stopButton);
    expect(ws.sentJson()).toContainEqual({ type: "stop" });
    act(() => {
      ws.receiveJson({ type: "done", committed: "новая фраза!", interim: "" });
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled(),
    );
    expect(textbox).toHaveValue("До новая фраза! после");
    expect(onRecordingReady).not.toHaveBeenCalled();
    expect(onTranscribe).not.toHaveBeenCalled();

    // Start a second realtime session and cancel it -> restores base input.
    const startSecond = screen.getByRole("button", { name: "Начать запись" });
    fireEvent.pointerDown(startSecond);
    fireEvent.click(startSecond);
    await waitFor(() => expect(realtime.sockets).toHaveLength(2));
    const ws2 = realtime.sockets[1]!;
    act(() => {
      ws2.open();
      ws2.receiveJson({ type: "ready" });
    });
    await screen.findByRole("button", { name: "Остановить запись" });
    act(() => {
      ws2.receiveJson({ type: "interim", committed: "", interim: "лишнее" });
    });
    expect(textbox.value).toContain("лишнее");

    fireEvent.click(screen.getByRole("button", { name: "Отменить запись" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled(),
    );
    expect(textbox).toHaveValue("До новая фраза! после");
  });

  it("waits for the MediaRecorder stop event before stopping microphone tracks in record mode", async () => {
    const track = { stop: vi.fn() };
    let finishStop: (() => void) | null = null;
    class DeferredStopRecorder extends EventTarget {
      static isTypeSupported() {
        return true;
      }
      state = "inactive";
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        finishStop = () => {
          const event = new Event("dataavailable");
          Object.defineProperty(event, "data", {
            value: new Blob(["audio"], { type: "audio/webm" }),
          });
          this.dispatchEvent(event);
          this.dispatchEvent(new Event("stop"));
        };
      }
    }
    vi.stubGlobal("MediaRecorder", DeferredStopRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValue({ getTracks: () => [track] } as unknown as MediaStream),
      },
    });
    const onTranscribe = vi.fn().mockResolvedValue("Готово");

    render(
      <Harness
        initialInput=""
        transcriptionConfig={transcriptionConfig}
        onTranscribe={onTranscribe}
      />,
    );

    const start = screen.getByRole("button", { name: "Начать запись" });
    fireEvent.pointerDown(start);
    fireEvent.click(start);
    const stopButton = await screen.findByRole("button", { name: "Остановить запись" });
    fireEvent.click(stopButton);
    expect(track.stop).not.toHaveBeenCalled();

    act(() => {
      finishStop?.();
    });
    await waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("Готово"),
    );
  });

  it("uses the immediate send label on the submit button when steerOnSubmit is active while running", () => {
    const view = render(
      <Composer
        {...composerCards({
          running: true,
          steerOnSubmit: true,
          input: "Новое указание",
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Добавить в очередь" })).toBeNull();

    view.rerender(
      <Composer
        {...composerCards({
          running: true,
          steerOnSubmit: false,
          input: "Новое указание",
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Добавить в очередь" })).toBeEnabled();
  });

  it("renders Retry and Close buttons for a failed voice transcription banner and locks them while retrying", () => {
    const onRetryTranscription = vi.fn();
    const onDismissTranscriptionError = vi.fn();
    const view = render(
      <Composer
        {...composerCards({
          transcriptionError:
            "Не удалось распознать голосовое сообщение; запись сохранена — можно повторить.",
          onRetryTranscription,
          onDismissTranscriptionError,
        })}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("voice-transcription-error");
    const retry = within(alert).getByRole("button", { name: "Повторить" });
    const dismiss = within(alert).getByRole("button", { name: "Закрыть" });
    expect(retry).toBeEnabled();
    expect(dismiss).toBeEnabled();

    fireEvent.click(retry);
    expect(onRetryTranscription).toHaveBeenCalledOnce();
    fireEvent.click(dismiss);
    expect(onDismissTranscriptionError).toHaveBeenCalledOnce();

    view.rerender(
      <Composer
        {...composerCards({
          transcriptionError:
            "Не удалось распознать голосовое сообщение; запись сохранена — можно повторить.",
          onRetryTranscription,
          voiceRetryPending: true,
          onDismissTranscriptionError,
        })}
      />,
    );
    expect(within(alert).getByRole("button", { name: "Повторяем…" })).toBeDisabled();
    expect(within(alert).getByRole("button", { name: "Закрыть" })).toBeDisabled();

    localStorage.setItem("codexnest.uiLanguage", "en");
    try {
      view.rerender(
        <I18nProvider>
          <Composer
            {...composerCards({
              transcriptionError: "Voice transcription failed; the recording is saved for retry.",
              onRetryTranscription,
              voiceRetryPending: false,
              onDismissTranscriptionError,
            })}
          />
        </I18nProvider>,
      );
      const englishAlert = screen.getByRole("alert");
      expect(within(englishAlert).getByRole("button", { name: "Retry" })).toBeEnabled();
      expect(within(englishAlert).getByRole("button", { name: "Close" })).toBeEnabled();
    } finally {
      localStorage.clear();
    }
  });
});

function installRealtimeSpeechEnv() {
  const sockets: Array<{
    sent: Array<string | ArrayBuffer>;
    sentJson(): unknown[];
    open(): void;
    receiveJson(payload: unknown): void;
    close(): void;
  }> = [];

  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    binaryType = "blob";
    sent: Array<string | ArrayBuffer> = [];
    constructor(readonly url: string) {
      super();
      sockets.push(this);
    }
    send(data: string | ArrayBuffer) {
      this.sent.push(data);
    }
    sentJson() {
      return this.sent
        .filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    }
    receiveJson(payload: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  class FakeAudioContext {
    sampleRate = 16_000;
    state: AudioContextState = "running";
    destination = {};
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
    createScriptProcessor = vi.fn(() => ({
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
  }

  const track = { stop: vi.fn() };
  vi.stubGlobal("MediaRecorder", undefined);
  vi.stubGlobal("AudioWorkletNode", undefined);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi
        .fn()
        .mockResolvedValue({ getTracks: () => [track] } as unknown as MediaStream),
    },
  });
  return { sockets, track };
}

const transcriptionConfig: TranscriptionConfigResponse = {
  providers: ["local", "openai"],
  provider: "local",
  localUrl: "http://127.0.0.1:8178/inference",
  inputMode: "record",
  vocabulary: "",
  openAiApiKeyConfigured: true,
  openAiModel: "gpt-4o-transcribe",
  language: "ru",
  refineLocal: true,
  refinementModel: "gpt-5.6-luna",
  maxRecordingSeconds: 300,
  maxUploadBytes: 24 * 1024 * 1024,
  timingEstimate: {
    sampleCount: 0,
    estimatedFixedProcessingMs: null,
    estimatedProcessingMsPerAudioSecond: null,
  },
};

function cardAnnotation(index: number): PendingAnnotation {
  return {
    id: `annotation-${index}`,
    messageId: "answer",
    source: "agentMessage",
    quote: "Фрагмент ответа",
    startOffset: 0,
    endOffset: 15,
    comment: `Комментарий ${index + 1}`,
    createdAt: index + 1,
  };
}

function cardImage(index: number): ComposerImage {
  return { id: `image-${index}`, name: `image-${index}.png`, url: "data:image/png;base64,b25l" };
}

function cardFile(index: number): NonNullable<Parameters<typeof Composer>[0]["files"]>[number] {
  return {
    id: `file-${index}`,
    name: `file-${index}.txt`,
    path: `/work/file-${index}.txt`,
    size: 123,
    mediaType: "text/plain",
  };
}

function composerCards(
  overrides: Partial<Parameters<typeof Composer>[0]> = {},
): Parameters<typeof Composer>[0] {
  return {
    input: "Черновик",
    onInput: vi.fn(),
    images: [],
    onImagesChange: vi.fn(),
    files: [],
    onFilesChange: vi.fn(),
    annotations: [],
    onOpenAnnotation: vi.fn(),
    onDeleteAnnotation: vi.fn(),
    onSubmit: vi.fn(),
    busy: false,
    settings: { collaborationMode: "default" },
    onSettingsChange: vi.fn(),
    models,
    error: null,
    ...overrides,
  };
}

function Harness({
  autoFocus = false,
  initialSelection,
  busy = false,
  settingsBusy = false,
  settingsDisabled = false,
  children,
  costUsage,
  cwd,
  goalMode = false,
  hasSupplementalContent = false,
  initialImages = [],
  initialInput = "",
  input: controlledInput,
  inputSyncRevision,
  initialProjectId,
  initialSettings = { collaborationMode: "default" },
  onDraftFlush,
  onGoalModeChange,
  onInput,
  onSettingsChange,
  onSubmit = () => undefined,
  onSendQueuedNow,
  projects: projectOptions,
  sessionIdentity,
  transcriptionConfig: speechConfig,
  onTranscribe,
  onRecordingReady,
  preserveRecordingOnSessionChange = false,
  transcriptionStatus = null,
  voiceInputLocked = false,
  pendingVoiceRecordingIds = [],
  isVoiceRecordingPersisted,
  pendingVoiceRecordingError = null,
  error = null,
}: {
  autoFocus?: boolean;
  initialSelection?: { start: number; end: number };
  busy?: boolean;
  settingsBusy?: boolean;
  settingsDisabled?: boolean;
  children?: ReactNode;
  costUsage?: ThreadSummary["costUsage"];
  cwd?: string;
  goalMode?: boolean;
  hasSupplementalContent?: boolean;
  initialImages?: ComposerImage[];
  initialInput?: string;
  input?: string;
  inputSyncRevision?: number;
  initialProjectId?: string;
  initialSettings?: SessionSettings;
  onDraftFlush?(): void;
  onGoalModeChange?(value: boolean): void;
  onInput?(value: string): void;
  onSettingsChange?(patch: UpdateThreadSettingsRequest): void;
  onSubmit?(intent: ComposerSubmitIntent): void;
  onSendQueuedNow?(): void;
  projects?: Project[];
  sessionIdentity?: string;
  transcriptionConfig?: TranscriptionConfigResponse;
  onTranscribe?(audio: Blob): Promise<string>;
  onRecordingReady?: Parameters<typeof Composer>[0]["onRecordingReady"];
  preserveRecordingOnSessionChange?: boolean;
  transcriptionStatus?: ComposerTranscriptionStatus | null;
  voiceInputLocked?: boolean;
  pendingVoiceRecordingIds?: readonly string[];
  isVoiceRecordingPersisted?(id: string): boolean;
  pendingVoiceRecordingError?: string | null;
  error?: string | null;
}) {
  const [input, setInput] = useState(initialInput);
  const [images, setImages] = useState<ComposerImage[]>(initialImages);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [settings, setSettings] = useState<SessionSettings>(initialSettings);
  return (
    <Composer
      autoFocus={autoFocus}
      initialSelection={initialSelection}
      input={controlledInput ?? input}
      onInput={(value) => {
        onInput?.(value);
        if (controlledInput === undefined) setInput(value);
      }}
      onDraftFlush={onDraftFlush}
      inputSyncRevision={inputSyncRevision}
      images={images}
      onImagesChange={setImages}
      onSubmit={onSubmit}
      onSendQueuedNow={onSendQueuedNow}
      busy={busy}
      settingsBusy={settingsBusy}
      settingsDisabled={settingsDisabled}
      cwd={cwd}
      projects={projectOptions}
      projectId={projectId}
      onProjectChange={setProjectId}
      settings={settings}
      onSettingsChange={(patch) => {
        onSettingsChange?.(patch);
        setSettings((current) => {
          const next = { ...current };
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete next[key as keyof SessionSettings];
            else if (value !== undefined) Object.assign(next, { [key]: value });
          }
          return next;
        });
      }}
      goalMode={goalMode}
      onGoalModeChange={onGoalModeChange}
      models={models}
      transcriptionConfig={speechConfig}
      transcriptionProvider={speechConfig?.provider ?? null}
      onTranscribe={onTranscribe}
      onRecordingReady={onRecordingReady}
      preserveRecordingOnSessionChange={preserveRecordingOnSessionChange}
      voiceInputLocked={voiceInputLocked}
      transcriptionStatus={transcriptionStatus}
      pendingVoiceRecordingIds={pendingVoiceRecordingIds}
      isVoiceRecordingPersisted={isVoiceRecordingPersisted}
      pendingVoiceRecordingError={pendingVoiceRecordingError}
      costUsage={costUsage}
      sessionIdentity={sessionIdentity}
      error={error}
      hasSupplementalContent={hasSupplementalContent}
    >
      {children}
    </Composer>
  );
}

function installAnimationFrames() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const request = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  });
  const cancel = vi.fn((id: number) => callbacks.delete(id));
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  return {
    request,
    cancel,
    pending: () => [...callbacks.keys()],
    runNext: () => {
      const next = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (!next) throw new Error("No animation frame is pending");
      callbacks.delete(next[0]);
      next[1](0);
    },
  };
}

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

function installDeferredMediaRecorder() {
  class DeferredMediaRecorder extends EventTarget {
    static isTypeSupported = vi.fn(() => true);
    readonly mimeType: string;
    state: RecordingState = "inactive";

    constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
      super();
      this.mimeType = options?.mimeType ?? "audio/webm";
      instances.push(this);
    }

    start() {
      this.state = "recording";
    }

    stop() {
      this.state = "inactive";
    }

    async flush(value: string) {
      const data = new Blob([value], { type: this.mimeType });
      const dataEvent = new Event("dataavailable") as BlobEvent;
      Object.defineProperty(dataEvent, "data", { value: data });
      this.dispatchEvent(dataEvent);
      this.dispatchEvent(new Event("stop"));
      await Promise.resolve();
    }
  }

  const instances: DeferredMediaRecorder[] = [];
  vi.stubGlobal("MediaRecorder", DeferredMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
      }),
    },
  });
  return instances;
}
