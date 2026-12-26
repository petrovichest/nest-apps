import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import type { ReactNode } from "react";

import type { TranscriptionConfigResponse } from "@codexnest/protocol";

import { ApiClientError } from "../api";
import { I18nProvider } from "../i18n";
import { SettingsPage } from "./SettingsPage";

const connection = vi.hoisted(() => vi.fn());

vi.mock("../connection", () => ({ useConnection: connection }));
vi.mock("./CodexAccountsSettings", () => ({
  CodexAccountsSettings: () => <section>Аккаунты Codex</section>,
}));
vi.mock("./CodexSettingsCard", () => ({
  CodexSettingsProvider: ({ children }: { children: ReactNode }) => children,
  CodexSettingsCard: () => (
    <section>
      <h2>Codex CLI</h2>
    </section>
  ),
  ProxySettingsCard: () => (
    <section>
      <h2>Прокси</h2>
    </section>
  ),
}));
vi.mock("./ApplicationSettingsCard", () => ({
  ApplicationSettingsCard: () => (
    <section>
      <h2>Обновление CodexNest</h2>
    </section>
  ),
}));
vi.mock("./RecoverySettingsCard", () => ({
  RecoverySettingsCard: () => (
    <section>
      <h2>Аварийное восстановление</h2>
    </section>
  ),
}));

beforeEach(() => {
  connection.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SettingsPage", () => {
  it("normalizes a custom config into the selected global preset", async () => {
    const readPermissionSettings = vi.fn().mockResolvedValue({
      preset: null,
      version: "version-1",
      overridden: false,
      message: null,
    });
    const updatePermissionSettings = vi.fn().mockResolvedValue({
      preset: "auto",
      version: "version-2",
      overridden: false,
      message: null,
    });
    connection.mockReturnValue({ api: { readPermissionSettings, updatePermissionSettings } });

    renderPage();
    openSection("Codex");

    expect(await screen.findAllByRole("radio")).toHaveLength(3);
    expect(screen.getByRole("radio", { name: /Подтверждать автоматически/ })).toBeChecked();
    expect(screen.getByText(/Обнаружена нестандартная конфигурация/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(updatePermissionSettings).toHaveBeenCalledWith({
        preset: "auto",
        expectedVersion: "version-1",
      }),
    );
    expect(screen.queryByText(/Обнаружена нестандартная конфигурация/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeDisabled();
  });

  it("warns about full access and reloads after a version conflict", async () => {
    const current = {
      preset: "auto" as const,
      version: "version-1",
      overridden: false,
      message: null,
    };
    const readPermissionSettings = vi.fn().mockResolvedValue(current);
    const updatePermissionSettings = vi
      .fn()
      .mockRejectedValue(new ApiClientError("conflict", "Config changed", 409));
    connection.mockReturnValue({ api: { readPermissionSettings, updatePermissionSettings } });

    renderPage();
    openSection("Codex");
    const fullAccess = await screen.findByRole("radio", { name: /Полный доступ/ });
    fireEvent.click(fullAccess);

    expect(screen.getByRole("alert")).toHaveTextContent("Полный доступ снимает ограничения");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    expect(
      await screen.findByText(/Конфигурация Codex изменилась.*сохраните ещё раз/),
    ).toBeInTheDocument();
    expect(readPermissionSettings).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("radio", { name: /Подтверждать автоматически/ })).toBeChecked();
  });

  it("shows a managed override returned by Codex", async () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "ask",
          version: "version-1",
          overridden: true,
          message: "Managed by policy",
        }),
        updatePermissionSettings: vi.fn(),
      },
    });

    renderPage();
    openSection("Codex");

    expect(await screen.findByText("Managed by policy")).toBeInTheDocument();
  });

  it("changes the local appearance theme immediately", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });
    const onThemeChange = vi.fn();

    renderPage("system", onThemeChange);
    fireEvent.change(screen.getByRole("combobox", { name: "Тема" }), {
      target: { value: "dark" },
    });

    expect(onThemeChange).toHaveBeenCalledWith("dark");
  });

  it("saves the interface language on the server before applying it", async () => {
    localStorage.setItem("codexnest.uiLanguage", "ru");
    const readPermissionSettings = vi.fn().mockResolvedValue({
      preset: "auto",
      version: "version-1",
      overridden: false,
      message: null,
    });
    const updateUiLanguage = vi.fn().mockResolvedValue({ language: "en" });
    connection.mockReturnValue({
      api: {
        readPermissionSettings,
        updatePermissionSettings: vi.fn(),
        updateUiLanguage,
      },
    });

    renderLocalizedPage();
    fireEvent.change(await screen.findByRole("combobox", { name: "Язык интерфейса" }), {
      target: { value: "en" },
    });

    await waitFor(() => expect(updateUiLanguage).toHaveBeenCalledWith({ language: "en" }));
    expect(await screen.findByRole("combobox", { name: "Interface language" })).toHaveValue("en");
    expect(localStorage.getItem("codexnest.uiLanguage")).toBe("en");
    expect(readPermissionSettings).toHaveBeenCalledOnce();
  });

  it("routes between grouped settings sections and keeps inactive panels mounted", () => {
    const readPermissionSettings = vi.fn().mockResolvedValue({
      preset: "auto",
      version: "version-1",
      overridden: false,
      message: null,
    });
    const readTelegramSettings = vi.fn().mockResolvedValue(telegramConfig);
    connection.mockReturnValue({
      api: {
        readPermissionSettings,
        updatePermissionSettings: vi.fn(),
        readTelegramSettings,
      },
    });

    const view = renderPage();

    const headerIcon = view.container.querySelector(".workspace-title-icon");
    expect(headerIcon).toBeInTheDocument();
    expect(
      headerIcon?.querySelector('path[d="M3.5 7h10M18.5 7h2M3.5 17h2M10.5 17h10"]'),
    ).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Разделы настроек" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Приложение" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Интерфейс" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Новые задачи" })).not.toBeInTheDocument();
    expect(panelHeadings(view.container, "application")).toEqual([
      "Интерфейс",
      "Шрифты",
      "Уведомления браузера",
      "Распознавание речи",
    ]);
    expect(panelHeadings(view.container, "codex")).toEqual(["Новые задачи", "Разрешения Codex"]);
    expect(panelHeadings(view.container, "skills")).toEqual(["Скиллы"]);
    expect(panelHeadings(view.container, "connection")).toEqual([
      "Прокси",
      "Telegram-бот",
      "Сервер",
    ]);
    expect(panelHeadings(view.container, "maintenance")).toEqual([
      "Обновление CodexNest",
      "Codex CLI",
      "Аварийное восстановление",
    ]);

    openSection("Подключение");

    expect(screen.getByTestId("settings-location")).toHaveTextContent(
      "/settings?section=connection",
    );
    expect(screen.getByRole("heading", { name: "Telegram-бот" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Сервер" })).toBeVisible();
    expect(view.container.querySelector("#settings-section-panel-application")).toBeInTheDocument();
    expect(screen.getByTestId("settings-navigation-type")).toHaveTextContent("REPLACE");
    expect(readPermissionSettings).toHaveBeenCalledOnce();
    expect(readTelegramSettings).toHaveBeenCalledOnce();
  });

  it("canonicalizes an invalid section to application", async () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });

    renderPageAt("/settings?section=unknown");

    await waitFor(() =>
      expect(screen.getByTestId("settings-location")).toHaveTextContent(
        "/settings?section=application",
      ),
    );
    expect(screen.getByRole("tab", { name: "Приложение" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Интерфейс" })).toBeVisible();
  });

  it("activates section tabs with roving keyboard navigation", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });

    renderPage();
    const applicationTab = screen.getByRole("tab", { name: "Приложение" });
    applicationTab.focus();
    fireEvent.keyDown(applicationTab, { key: "ArrowRight" });

    const codexTab = screen.getByRole("tab", { name: "Codex" });
    expect(codexTab).toHaveFocus();
    expect(codexTab).toHaveAttribute("aria-selected", "true");
    expect(codexTab).toHaveAttribute("tabindex", "0");
    expect(applicationTab).toHaveAttribute("tabindex", "-1");
    expect(screen.getByTestId("settings-location")).toHaveTextContent("/settings?section=codex");

    fireEvent.keyDown(codexTab, { key: "End" });
    expect(screen.getByRole("tab", { name: "Обслуживание" })).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Обновление CodexNest" })).toBeVisible();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Обслуживание" }), { key: "Home" });
    expect(screen.getByRole("tab", { name: "Приложение" })).toHaveFocus();
  });

  it("preserves unsaved edits while switching sections without reloading settings", async () => {
    const readPermissionSettings = vi.fn().mockResolvedValue({
      preset: "auto",
      version: "version-1",
      overridden: false,
      message: null,
    });
    connection.mockReturnValue({
      api: { readPermissionSettings, updatePermissionSettings: vi.fn() },
    });

    renderPage();
    openSection("Codex");
    const fullAccess = await screen.findByRole("radio", { name: /Полный доступ/ });
    fireEvent.click(fullAccess);

    openSection("Приложение");
    openSection("Codex");

    expect(screen.getByRole("radio", { name: /Полный доступ/ })).toBeChecked();
    expect(readPermissionSettings).toHaveBeenCalledOnce();
  });

  it("changes the local sidebar side immediately", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });
    const onSidebarSideChange = vi.fn();

    renderPage("system", vi.fn(), vi.fn(), "left", onSidebarSideChange);
    fireEvent.change(screen.getByRole("combobox", { name: "Боковая панель" }), {
      target: { value: "right" },
    });

    expect(onSidebarSideChange).toHaveBeenCalledWith("right");
  });

  it("changes the local project list direction immediately", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });
    const onProjectListDirectionChange = vi.fn();

    renderPage(
      "system",
      vi.fn(),
      vi.fn(),
      "left",
      vi.fn(),
      "bottom-up",
      onProjectListDirectionChange,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Порядок проектов" }), {
      target: { value: "top-down" },
    });

    expect(onProjectListDirectionChange).toHaveBeenCalledWith("top-down");
  });

  it("saves the speech transcription provider globally on the server", async () => {
    const updateTranscriptionSettings = vi.fn().mockResolvedValue({
      ...transcriptionConfig,
      provider: "openai",
    });
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "https://codex.example" },
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTranscriptionSettings,
      },
    });
    const onTranscriptionConfigChange = vi.fn();

    renderPage("system", vi.fn(), vi.fn(), "left", vi.fn(), "bottom-up", vi.fn(), {
      config: transcriptionConfig,
      onChange: onTranscriptionConfigChange,
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Провайдер распознавания речи" }), {
      target: { value: "openai" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));

    await waitFor(() =>
      expect(updateTranscriptionSettings).toHaveBeenCalledWith({
        provider: "openai",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "record",
        vocabulary: "",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    );
    expect(onTranscriptionConfigChange).toHaveBeenCalledWith({
      ...transcriptionConfig,
      provider: "openai",
    });
  });

  it("switches local speech recognition between record and realtime input modes", async () => {
    const updateTranscriptionSettings = vi.fn().mockResolvedValue({
      ...transcriptionConfig,
      inputMode: "realtime",
    });
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "https://codex.example" },
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTranscriptionSettings,
      },
    });
    const onTranscriptionConfigChange = vi.fn();

    renderPage("system", vi.fn(), vi.fn(), "left", vi.fn(), "bottom-up", vi.fn(), {
      config: transcriptionConfig,
      onChange: onTranscriptionConfigChange,
    });

    const modeSelect = screen.getByRole("combobox", { name: "Режим ввода" });
    expect(modeSelect).toHaveValue("record");
    expect(
      screen.getByRole("checkbox", {
        name: "Расставлять пунктуацию и исправлять очевидные ошибки через Codex",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Модель улучшения расшифровки" }),
    ).toBeInTheDocument();

    fireEvent.change(modeSelect, { target: { value: "realtime" } });
    expect(modeSelect).toHaveValue("realtime");
    expect(
      screen.queryByRole("checkbox", {
        name: "Расставлять пунктуацию и исправлять очевидные ошибки через Codex",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Модель улучшения расшифровки" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Аудио остаётся на сервере. В режиме реального времени текст сразу появляется в поле ввода без дополнительной обработки моделью.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));
    await waitFor(() =>
      expect(updateTranscriptionSettings).toHaveBeenCalledWith({
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "realtime",
        vocabulary: "",
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    );

    fireEvent.change(modeSelect, { target: { value: "record" } });
    expect(
      screen.getByRole("checkbox", {
        name: "Расставлять пунктуацию и исправлять очевидные ошибки через Codex",
      }),
    ).toBeInTheDocument();
  });

  it("reads, edits, clears, and toggles visibility of the local speech term dictionary", async () => {
    const initialConfig: TranscriptionConfigResponse = {
      ...transcriptionConfig,
      vocabulary: "MEXC = мекс, мэкс\nNest Apps",
    };
    const updatedVocabulary = "MEXC = мекс, мэкс\nOpenRouter = опенроутер\nNest Apps";
    const updateTranscriptionSettings = vi
      .fn()
      .mockResolvedValueOnce({ ...initialConfig, vocabulary: updatedVocabulary })
      .mockResolvedValueOnce({ ...initialConfig, vocabulary: "" });
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "https://codex.example" },
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTranscriptionSettings,
      },
    });
    const onTranscriptionConfigChange = vi.fn();

    renderPage("system", vi.fn(), vi.fn(), "left", vi.fn(), "bottom-up", vi.fn(), {
      config: initialConfig,
      onChange: onTranscriptionConfigChange,
    });

    const vocabularyField = screen.getByRole("textbox", {
      name: "Словарь терминов распознавания речи",
    });
    expect(vocabularyField).toHaveValue("MEXC = мекс, мэкс\nNest Apps");

    fireEvent.change(vocabularyField, { target: { value: updatedVocabulary } });
    expect(vocabularyField).toHaveValue(updatedVocabulary);

    // Visible in both record and realtime modes while preserving unsaved edits.
    const modeSelect = screen.getByRole("combobox", { name: "Режим ввода" });
    fireEvent.change(modeSelect, { target: { value: "realtime" } });
    expect(
      screen.getByRole("textbox", { name: "Словарь терминов распознавания речи" }),
    ).toHaveValue(updatedVocabulary);

    fireEvent.change(modeSelect, { target: { value: "record" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));
    await waitFor(() =>
      expect(updateTranscriptionSettings).toHaveBeenCalledWith({
        provider: "local",
        localUrl: "http://127.0.0.1:8178/inference",
        inputMode: "record",
        vocabulary: updatedVocabulary,
        openAiModel: "gpt-4o-transcribe",
        language: "ru",
        refineLocal: true,
        refinementModel: "gpt-5.6-luna",
      }),
    );

    // Clearing the dictionary sends an empty string so the server clears it.
    fireEvent.change(vocabularyField, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));
    await waitFor(() =>
      expect(updateTranscriptionSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ vocabulary: "" }),
      ),
    );

    // Hidden when switching provider to OpenAI.
    fireEvent.change(screen.getByRole("combobox", { name: "Провайдер распознавания речи" }), {
      target: { value: "openai" },
    });
    expect(
      screen.queryByRole("textbox", { name: "Словарь терминов распознавания речи" }),
    ).not.toBeInTheDocument();
  });

  it("localizes server validation error when the term dictionary is too large", async () => {
    const updateTranscriptionSettings = vi
      .fn()
      .mockRejectedValue(new ApiClientError("invalid_request", "Vocabulary is too large", 400));
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "https://codex.example" },
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTranscriptionSettings,
      },
    });

    renderPage("system", vi.fn(), vi.fn(), "left", vi.fn(), "bottom-up", vi.fn(), {
      config: transcriptionConfig,
      onChange: vi.fn(),
    });

    fireEvent.change(screen.getByRole("textbox", { name: "Словарь терминов распознавания речи" }), {
      target: { value: "x".repeat(20_000) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));

    expect(
      await screen.findByText(
        "Словарь терминов слишком большой (максимум 16 КБ). Сократите список и сохраните снова.",
      ),
    ).toBeInTheDocument();
  });

  it("masks and removes the OpenAI key without allowing key input over remote HTTP", async () => {
    const openAiConfig: TranscriptionConfigResponse = {
      ...transcriptionConfig,
      provider: "openai",
    };
    const updateTranscriptionSettings = vi.fn().mockResolvedValue({
      ...openAiConfig,
      providers: ["local"],
      provider: "local",
      openAiApiKeyConfigured: false,
    });
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "http://192.168.2.228:4310" },
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTranscriptionSettings,
      },
    });

    renderPage("system", vi.fn(), vi.fn(), "left", vi.fn(), "bottom-up", vi.fn(), {
      config: openAiConfig,
      onChange: vi.fn(),
    });

    expect(screen.getByText("API key настроен")).toBeInTheDocument();
    expect(screen.getByLabelText("OpenAI API key")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Удалить ключ" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Провайдер распознавания речи" }), {
      target: { value: "local" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить распознавание" }));

    await waitFor(() =>
      expect(updateTranscriptionSettings).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "local", openAiApiKey: null }),
      ),
    );
  });

  it("requests browser notification permission from an explicit action", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
      },
    });

    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Разрешить уведомления" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Уведомления включены/)).toBeInTheDocument();
  });

  it("exposes the server switch action in settings", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        readTelegramSettings: vi.fn().mockResolvedValue(telegramConfig),
      },
    });
    const onSwitchServer = vi.fn();

    renderPage("system", vi.fn(), onSwitchServer);
    openSection("Подключение");
    fireEvent.click(screen.getByRole("button", { name: "Сменить сервер" }));

    expect(onSwitchServer).toHaveBeenCalledOnce();
  });

  it.each(["fast", "ultrafast"])("saves supported %s alongside other defaults", async (tier) => {
    const updateTaskDefaults = vi.fn().mockResolvedValue({
      model: "gpt",
      titleModel: "gpt",
      serviceTier: tier,
      personality: "friendly",
    });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
        updatePermissionSettings: vi.fn(),
        updateTaskDefaults,
      },
      state: {
        snapshot: {
          taskDefaults: {},
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              description: "",
              isDefault: true,
              reasoningEfforts: [],
              serviceTiers: [
                { id: "priority", displayName: "Fast" },
                { id: "ultrafast", displayName: "Ultrafast" },
              ],
              supportsPersonality: true,
            },
          ],
        },
      },
    });

    renderPage();
    openSection("Codex");
    fireEvent.change(screen.getByRole("combobox", { name: "Модель сессии" }), {
      target: { value: "gpt" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Title model" }), {
      target: { value: "gpt" },
    });
    expect(screen.queryByRole("combobox", { name: "Service tier" })).not.toBeInTheDocument();
    const speed = screen.getByRole("combobox", { name: "Скорость по умолчанию" });
    expect(speed).toBeEnabled();
    expect(speed).toHaveValue("");
    fireEvent.change(speed, { target: { value: tier } });
    fireEvent.change(screen.getByRole("combobox", { name: "Personality" }), {
      target: { value: "friendly" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));

    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({
        model: "gpt",
        titleModel: "gpt",
        serviceTier: tier,
        personality: "friendly",
      }),
    );
  });

  it("turns board classification off and chooses the board's models", async () => {
    const updateTaskDefaults = vi.fn().mockResolvedValue({
      classifyTasks: false,
      replyCheckModel: "gpt",
    });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }),
        updateTaskDefaults,
      },
      state: {
        snapshot: {
          taskDefaults: { classificationModel: "gpt" },
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              description: "",
              isDefault: true,
              reasoningEfforts: [],
              serviceTiers: [],
              supportsPersonality: true,
            },
          ],
        },
      },
    });

    renderPage();
    openSection("Codex");
    const classification = screen.getByRole("switch", { name: "Классификация задач доски" });
    const classificationModel = screen.getByRole("combobox", { name: "Модель классификации" });
    expect(classification).toBeChecked();
    expect(classificationModel).toHaveValue("gpt");
    fireEvent.change(classificationModel, { target: { value: "" } });
    fireEvent.click(classification);
    expect(classificationModel).toBeDisabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Модель проверки задач" }), {
      target: { value: "gpt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));

    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({
        classifyTasks: false,
        classificationModel: null,
        replyCheckModel: "gpt",
      }),
    );
  });

  it("restores, saves and clears the default reasoning effort for Codex", async () => {
    const updateTaskDefaults = vi
      .fn()
      .mockResolvedValueOnce({ reasoningEffort: "high" })
      .mockResolvedValueOnce({});
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }),
        updateTaskDefaults,
      },
      state: {
        snapshot: {
          taskDefaults: { reasoningEffort: "medium" },
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              isDefault: true,
              reasoningEfforts: [{ value: "medium" }, { value: "high" }],
              serviceTiers: [],
            },
          ],
        },
      },
    });

    renderPage();
    openSection("Codex");
    const effort = screen.getByRole("combobox", { name: "Reasoning по умолчанию" });
    const save = screen.getByRole("button", { name: "Сохранить настройки новых задач" });
    expect(effort).toHaveValue("medium");
    expect(save).toBeDisabled();
    fireEvent.change(effort, { target: { value: "high" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({ reasoningEffort: "high" }),
    );
    await waitFor(() => expect(save).toBeDisabled());
    expect(effort).toHaveValue("high");

    fireEvent.change(effort, { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenLastCalledWith({ reasoningEffort: null }),
    );
    await waitFor(() => expect(save).toBeDisabled());
    expect(effort).toHaveValue("");
  });

  it("clears an unsupported reasoning default when switching models", async () => {
    const updateTaskDefaults = vi.fn().mockResolvedValue({ model: "other" });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }),
        updateTaskDefaults,
      },
      state: {
        snapshot: {
          taskDefaults: { reasoningEffort: "high" },
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              isDefault: true,
              reasoningEfforts: [{ value: "high" }],
              serviceTiers: [],
            },
            {
              id: "other",
              displayName: "Other",
              reasoningEfforts: [{ value: "low" }],
              serviceTiers: [],
            },
          ],
        },
      },
    });

    renderPage();
    openSection("Codex");
    fireEvent.change(screen.getByRole("combobox", { name: "Модель сессии" }), {
      target: { value: "other" },
    });
    const effort = screen.getByRole("combobox", { name: "Reasoning по умолчанию" });
    expect(effort).toHaveValue("");
    expect(Array.from((effort as HTMLSelectElement).options, (option) => option.value)).toEqual([
      "",
      "low",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));
    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({ model: "other", reasoningEffort: null }),
    );
  });

  it("restores a priority default and saves explicit Fast off", async () => {
    const updateTaskDefaults = vi.fn().mockResolvedValue({});
    const api = {
      readPermissionSettings: vi.fn().mockResolvedValue({
        preset: "auto",
        version: "version-1",
        overridden: false,
        message: null,
      }),
      updateTaskDefaults,
    };
    connection.mockReturnValue({
      api,
      state: {
        snapshot: {
          taskDefaults: { serviceTier: "priority" },
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              isDefault: true,
              reasoningEfforts: [],
              serviceTiers: [{ id: "priority", displayName: "Fast" }],
            },
          ],
        },
      },
    });
    renderPage();
    openSection("Codex");
    const speed = screen.getByRole("combobox", { name: "Скорость по умолчанию" });
    expect(speed).toHaveValue("fast");
    expect(speed).toBeEnabled();
    expect(screen.getByRole("button", { name: "Сохранить настройки новых задач" })).toBeDisabled();
    fireEvent.change(speed, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));
    await waitFor(() => expect(updateTaskDefaults).toHaveBeenCalledWith({ serviceTier: null }));
    expect(speed).toHaveValue("");

    connection.mockReturnValue({
      api,
      state: {
        snapshot: {
          taskDefaults: { serviceTier: "fast" },
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              isDefault: true,
              reasoningEfforts: [],
              serviceTiers: [{ id: "priority", displayName: "Fast" }],
            },
          ],
        },
      },
    });
    openSection("Приложение");
    openSection("Codex");
    expect(speed).toHaveValue("fast");
  });

  it("ignores a legacy service-tier default while preserving other stale and unsaved values", async () => {
    const taskDefaults = {
      model: "retired-session-model",
      titleModel: "retired-title-model",
      serviceTier: "legacy-tier",
      personality: "friendly",
    };
    const model = {
      id: "gpt",
      displayName: "GPT",
      description: "",
      isDefault: true,
      reasoningEfforts: [],
      serviceTiers: [],
      supportsPersonality: true,
    };
    const updateTaskDefaults = vi.fn().mockResolvedValue({
      ...taskDefaults,
      titleModel: "gpt",
    });
    const api = {
      readPermissionSettings: vi.fn().mockResolvedValue({
        preset: "auto",
        version: "version-1",
        overridden: false,
        message: null,
      }),
      updatePermissionSettings: vi.fn(),
      updateTaskDefaults,
    };
    connection.mockReturnValue({
      api,
      state: { snapshot: { taskDefaults, models: [model] } },
    });

    renderPage();
    openSection("Codex");
    expect(screen.getByRole("combobox", { name: "Модель сессии" })).toHaveValue(
      "retired-session-model",
    );
    expect(screen.queryByRole("combobox", { name: "Service tier" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Title model" }), {
      target: { value: "gpt" },
    });

    connection.mockReturnValue({
      api,
      state: {
        snapshot: { taskDefaults, models: [{ ...model, description: "Refreshed" }] },
      },
    });
    openSection("Приложение");
    openSection("Codex");

    expect(screen.getByRole("combobox", { name: "Модель сессии" })).toHaveValue(
      "retired-session-model",
    );
    expect(screen.getByRole("combobox", { name: "Title model" })).toHaveValue("gpt");
    expect(screen.queryByRole("combobox", { name: "Service tier" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));

    await waitFor(() => expect(updateTaskDefaults).toHaveBeenCalledWith({ titleModel: "gpt" }));
  });

  it("chooses a default OpenRouter provider for new tasks", async () => {
    const model = openRouterModel();
    const readOpenRouterEndpoints = vi
      .fn()
      .mockResolvedValue([{ ...route(), slug: "novita", provider: "Novita" }]);
    const updateTaskDefaults = vi.fn().mockResolvedValue({
      model: model.id,
      openRouterEndpoint: "novita",
    });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }),
        readOpenRouterEndpoints,
        updateTaskDefaults,
      },
      state: { snapshot: { taskDefaults: { model: model.id }, models: [model] } },
    });

    renderPage();
    openSection("Codex");
    const provider = screen.getByRole("combobox", { name: "Поставщик по умолчанию" });
    await waitFor(() => expect(provider).toBeEnabled());
    expect(provider).toHaveValue("");
    expect(readOpenRouterEndpoints).toHaveBeenCalledWith(model.id);

    fireEvent.change(provider, { target: { value: "novita" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));
    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({ openRouterEndpoint: "novita" }),
    );
  });

  it("clears the default provider and warns when the provider does not serve the model", async () => {
    const model = openRouterModel();
    const updateTaskDefaults = vi
      .fn()
      .mockResolvedValue({ model: model.id, openRouterEndpoint: null });
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }),
        readOpenRouterEndpoints: vi.fn().mockResolvedValue([route()]),
        updateTaskDefaults,
      },
      state: {
        snapshot: {
          taskDefaults: { model: model.id, openRouterEndpoint: "retired" },
          models: [model],
        },
      },
    });

    renderPage();
    openSection("Codex");
    const provider = screen.getByRole("combobox", { name: "Поставщик по умолчанию" });
    await waitFor(() => expect(provider).toBeEnabled());
    expect(provider).toHaveValue("retired");
    expect(screen.getByText(/Этот поставщик не обслуживает выбранную модель/)).toBeInTheDocument();

    fireEvent.change(provider, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить настройки новых задач" }));
    await waitFor(() =>
      expect(updateTaskDefaults).toHaveBeenCalledWith({ openRouterEndpoint: null }),
    );
  });

  it("hides the provider row for models without OpenRouter metadata", () => {
    connection.mockReturnValue({
      api: { readPermissionSettings: vi.fn().mockResolvedValue({ preset: "auto" }) },
      state: {
        snapshot: {
          taskDefaults: {},
          models: [
            {
              id: "gpt",
              displayName: "GPT",
              description: "",
              isDefault: true,
              reasoningEfforts: [],
              serviceTiers: [],
              supportsPersonality: true,
            },
          ],
        },
      },
    });

    renderPage();
    openSection("Codex");
    expect(
      screen.queryByRole("combobox", { name: "Поставщик по умолчанию" }),
    ).not.toBeInTheDocument();
  });

  it("defaults collapsing agent thoughts to enabled and toggles in RU and EN", () => {
    connection.mockReturnValue({
      api: {
        readPermissionSettings: vi.fn().mockResolvedValue({
          preset: "auto",
          version: "version-1",
          overridden: false,
          message: null,
        }),
      },
    });
    const onCollapseThoughtsChange = vi.fn();
    const view = render(
      <MemoryRouter initialEntries={["/settings"]}>
        <SettingsPage
          onOpenNavigation={() => undefined}
          onSwitchServer={() => undefined}
          theme="system"
          onThemeChange={() => undefined}
          sidebarSide="left"
          onSidebarSideChange={() => undefined}
          projectListDirection="top-down"
          onProjectListDirectionChange={() => undefined}
          onCollapseThoughtsChange={onCollapseThoughtsChange}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole("switch", { name: "Сворачивать ход мыслей" });
    expect(toggle).toBeChecked();
    const switchWrapper = toggle.closest(".skill-switch");
    expect(switchWrapper).not.toBeNull();
    expect(switchWrapper?.querySelector('span[aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByLabelText("Сворачивать ход мыслей")).toBe(toggle);
    fireEvent.click(toggle);
    expect(onCollapseThoughtsChange).toHaveBeenCalledWith(false);

    view.rerender(
      <MemoryRouter initialEntries={["/settings"]}>
        <SettingsPage
          onOpenNavigation={() => undefined}
          onSwitchServer={() => undefined}
          theme="system"
          onThemeChange={() => undefined}
          sidebarSide="left"
          onSidebarSideChange={() => undefined}
          projectListDirection="top-down"
          onProjectListDirectionChange={() => undefined}
          collapseThoughts={false}
          onCollapseThoughtsChange={onCollapseThoughtsChange}
        />
      </MemoryRouter>,
    );
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(onCollapseThoughtsChange).toHaveBeenCalledWith(true);

    view.unmount();
    localStorage.setItem("codexnest.uiLanguage", "en");
    renderLocalizedPage();
    expect(screen.getByRole("switch", { name: "Collapse agent thoughts" })).toBeChecked();
  });
});

function openRouterModel() {
  return {
    id: "deepseek/flash",
    displayName: "Flash",
    description: "",
    isDefault: true,
    reasoningEfforts: [],
    serviceTiers: [],
    supportsPersonality: false,
    openRouter: { developer: "deepseek", inputPrice: 0.1, outputPrice: 0.2 },
  };
}

function route() {
  return {
    slug: "deepseek",
    provider: "DeepSeek",
    inputPrice: 0.1,
    outputPrice: 0.2,
    retention: "zero" as const,
  };
}

function renderPage(
  theme = "system",
  onThemeChange = vi.fn(),
  onSwitchServer = vi.fn(),
  sidebarSide: "left" | "right" = "left",
  onSidebarSideChange = vi.fn(),
  projectListDirection: "bottom-up" | "top-down" = "top-down",
  onProjectListDirectionChange = vi.fn(),
  transcription: {
    config: TranscriptionConfigResponse;
    onChange(config: TranscriptionConfigResponse): void;
  } | null = null,
  initialEntry = "/settings",
) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SettingsPage
        onOpenNavigation={() => undefined}
        onSwitchServer={onSwitchServer}
        theme={theme}
        onThemeChange={onThemeChange}
        sidebarSide={sidebarSide}
        onSidebarSideChange={onSidebarSideChange}
        projectListDirection={projectListDirection}
        onProjectListDirectionChange={onProjectListDirectionChange}
        transcriptionConfig={transcription?.config}
        onTranscriptionConfigChange={transcription?.onChange}
      />
      <LocationProbe />
    </MemoryRouter>,
  );
}

function renderPageAt(initialEntry: string) {
  return renderPage(
    "system",
    vi.fn(),
    vi.fn(),
    "left",
    vi.fn(),
    "top-down",
    vi.fn(),
    null,
    initialEntry,
  );
}

function openSection(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }));
}

function LocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <>
      <output data-testid="settings-location">{`${location.pathname}${location.search}`}</output>
      <output data-testid="settings-navigation-type">{navigationType}</output>
    </>
  );
}

function panelHeadings(container: HTMLElement, section: string) {
  return Array.from(
    container.querySelectorAll(`#settings-section-panel-${section} h2`),
    (heading) => heading.textContent,
  );
}

function renderLocalizedPage() {
  return render(
    <I18nProvider>
      <MemoryRouter>
        <SettingsPage
          onOpenNavigation={() => undefined}
          onSwitchServer={() => undefined}
          theme="system"
          onThemeChange={() => undefined}
          sidebarSide="left"
          onSidebarSideChange={() => undefined}
          projectListDirection="top-down"
          onProjectListDirectionChange={() => undefined}
        />
      </MemoryRouter>
    </I18nProvider>,
  );
}

const telegramConfig = {
  enabled: false,
  tokenConfigured: false,
  chatId: null,
  botUsername: null,
  status: "disabled" as const,
  lastError: null,
};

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
