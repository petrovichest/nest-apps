import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TelegramBotConfigResponse } from "@codexnest/protocol";

import { ApiClientError } from "../api";
import { I18nProvider } from "../i18n";
import { TelegramSettingsCard } from "./TelegramSettingsCard";

type MockApi = {
  readTelegramSettings: ReturnType<typeof vi.fn>;
  updateTelegramSettings: ReturnType<typeof vi.fn>;
  testTelegramSettings: ReturnType<typeof vi.fn>;
};

const connection = vi.hoisted(() => ({ current: null as MockApi | null }));

vi.mock("../connection", () => ({
  useConnection: () => ({ api: connection.current! }),
}));

const baseConfig: TelegramBotConfigResponse = {
  enabled: false,
  tokenConfigured: false,
  chatId: null,
  botUsername: null,
  status: "disabled",
  lastError: null,
};

function createApi(): MockApi {
  return {
    readTelegramSettings: vi.fn().mockResolvedValue(baseConfig),
    updateTelegramSettings: vi.fn().mockResolvedValue(baseConfig),
    testTelegramSettings: vi.fn().mockResolvedValue({
      ok: true,
      botUsername: "nest_bot",
      message: "ok",
    }),
  };
}

let api: MockApi;

function renderCard(language: "ru" | "en" = "ru", active = true) {
  localStorage.setItem("codexnest.uiLanguage", language);
  return render(
    <I18nProvider>
      <TelegramSettingsCard active={active} />
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  localStorage.clear();
  api = createApi();
  connection.current = api;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("TelegramSettingsCard", () => {
  it("loads initial settings, exposes loading status outside inert, and wires field descriptions", async () => {
    let resolveLoad!: (value: TelegramBotConfigResponse) => void;
    api.readTelegramSettings.mockImplementation(
      () =>
        new Promise<TelegramBotConfigResponse>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    renderCard();

    const loadingStatus = screen.getByRole("status");
    expect(loadingStatus).toHaveTextContent("Загружаем настройки Telegram-бота…");
    expect(loadingStatus.closest("[inert]")).toBeNull();

    await act(async () => {
      resolveLoad(baseConfig);
    });

    await waitFor(() => expect(api.readTelegramSettings).toHaveBeenCalledOnce());
    expect(await screen.findByText("Отключён")).toBeInTheDocument();
    expect(screen.getByText(/Создайте бота у @BotFather/)).toBeInTheDocument();

    const toggle = screen.getByRole("switch", { name: "Включить Telegram-бота" });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute("aria-describedby", "settings-telegram-enabled-desc");
    expect(document.getElementById("settings-telegram-enabled-desc")).toBeInTheDocument();

    const tokenInput = screen.getByLabelText("Токен бота");
    expect(tokenInput).toHaveAttribute("type", "password");
    expect(tokenInput).toHaveAttribute("autocomplete", "new-password");
    expect(tokenInput).toHaveAttribute("placeholder", "123456789:AA…");
    expect(tokenInput).toHaveAttribute("aria-describedby", "settings-telegram-token-desc");
    expect(document.getElementById("settings-telegram-token-desc")).toBeInTheDocument();
    expect(tokenInput).toHaveValue("");

    const chatInput = screen.getByLabelText("Chat ID пользователя");
    expect(chatInput).toHaveAttribute("type", "text");
    expect(chatInput).not.toHaveAttribute("inputmode");
    expect(chatInput).toHaveAttribute("placeholder", "123456789");
    expect(chatInput).toHaveAttribute("aria-describedby", "settings-telegram-chat-id-desc");
    expect(document.getElementById("settings-telegram-chat-id-desc")).toBeInTheDocument();
    expect(chatInput).toHaveValue("");

    expect(screen.getByRole("button", { name: "Сохранить" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Проверить" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Удалить токен" })).not.toBeInTheDocument();
  });

  it("renders all connection states including username and lastError", async () => {
    api.readTelegramSettings.mockResolvedValueOnce({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: null,
      status: "starting",
      lastError: null,
    });
    const first = renderCard();
    expect(await screen.findByText("Подключается…")).toBeInTheDocument();
    expect(screen.getByText(/Токен сохранён на сервере/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Удалить токен" })).toBeInTheDocument();
    first.unmount();

    api.readTelegramSettings.mockResolvedValueOnce({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: "my_nest_bot",
      status: "connected",
      lastError: null,
    });
    const second = renderCard();
    expect(await screen.findByText("Подключён (@my_nest_bot)")).toBeInTheDocument();
    expect(screen.getByText(/Токен сохранён \(@my_nest_bot\)/)).toBeInTheDocument();
    second.unmount();

    api.readTelegramSettings.mockResolvedValueOnce({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: "@my_nest_bot",
      status: "error",
      lastError: "401: Unauthorized",
    });
    renderCard();
    expect(await screen.findByText("Ошибка")).toBeInTheDocument();
    expect(screen.getByText("401: Unauthorized")).toBeInTheDocument();
  });

  it("polls recursively while starting, retries after transient errors, and stops on cleanup", async () => {
    vi.useFakeTimers();
    const startingConfig: TelegramBotConfigResponse = {
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: null,
      status: "starting",
      lastError: null,
    };
    const connectedConfig: TelegramBotConfigResponse = {
      ...startingConfig,
      status: "connected",
      botUsername: "ready_bot",
    };

    api.readTelegramSettings
      .mockResolvedValueOnce(startingConfig)
      .mockRejectedValueOnce(new Error("Temporary network glitch"))
      .mockResolvedValueOnce(startingConfig)
      .mockResolvedValueOnce(connectedConfig);

    renderCard();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("Подключается…")).toBeInTheDocument();
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(1);

    // First poll rejects transiently -> polling must continue.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Подключается…")).toBeInTheDocument();

    // Second poll still starting -> schedules next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(3);

    // Third poll transitions to connected -> updates UI and stops polling.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Подключён (@ready_bot)")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(4);

    // Cleanup on inactive tab and unmount cancels pending poll timer.
    cleanup();
    api = createApi();
    connection.current = api;
    api.readTelegramSettings.mockResolvedValue(startingConfig);

    const view = renderCard("ru", true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(1);

    view.rerender(
      <I18nProvider>
        <TelegramSettingsCard active={false} />
      </I18nProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(1);

    view.rerender(
      <I18nProvider>
        <TelegramSettingsCard active={true} />
      </I18nProvider>,
    );
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(api.readTelegramSettings).toHaveBeenCalledTimes(1);
  });

  it("saves a new token and chat ID, then clears the token input without storing it locally", async () => {
    api.updateTelegramSettings.mockResolvedValue({
      enabled: true,
      tokenConfigured: true,
      chatId: "987654321",
      botUsername: "codex_bot",
      status: "connected",
      lastError: null,
    });

    renderCard();
    await screen.findByText("Отключён");

    fireEvent.click(screen.getByRole("switch", { name: "Включить Telegram-бота" }));
    const tokenInput = screen.getByLabelText("Токен бота");
    fireEvent.change(tokenInput, { target: { value: "  123456:AA-secret-token  " } });
    fireEvent.change(screen.getByLabelText("Chat ID пользователя"), {
      target: { value: " 987654321 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    await waitFor(() =>
      expect(api.updateTelegramSettings).toHaveBeenCalledWith({
        enabled: true,
        botToken: "123456:AA-secret-token",
        chatId: "987654321",
      }),
    );

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Настройки Telegram-бота сохранены.");
    expect(status.parentElement).not.toHaveAttribute("aria-live");
    expect(screen.getByText("Подключён (@codex_bot)")).toBeInTheDocument();
    expect(tokenInput).toHaveValue("");
    expect(JSON.stringify(localStorage)).not.toContain("AA-secret-token");
    expect(screen.getByRole("button", { name: "Удалить токен" })).toBeInTheDocument();
  });

  it("omits botToken when saving changes without entering a new token and clears empty chatId", async () => {
    api.readTelegramSettings.mockResolvedValue({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: "codex_bot",
      status: "connected",
      lastError: null,
    });
    api.updateTelegramSettings.mockResolvedValue({
      enabled: false,
      tokenConfigured: true,
      chatId: null,
      botUsername: "codex_bot",
      status: "disabled",
      lastError: null,
    });

    renderCard();
    await screen.findByText("Подключён (@codex_bot)");

    fireEvent.click(screen.getByRole("switch", { name: "Включить Telegram-бота" }));
    fireEvent.change(screen.getByLabelText("Chat ID пользователя"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    await waitFor(() =>
      expect(api.updateTelegramSettings).toHaveBeenCalledWith({
        enabled: false,
        chatId: null,
      }),
    );
    expect(api.updateTelegramSettings.mock.calls[0]?.[0]).not.toHaveProperty("botToken");
    expect(await screen.findByText("Отключён")).toBeInTheDocument();
  });

  it("requires confirmation before removing the token and preserves an unsaved chatId draft", async () => {
    api.readTelegramSettings.mockResolvedValue({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: "codex_bot",
      status: "connected",
      lastError: null,
    });
    api.updateTelegramSettings.mockResolvedValue({
      enabled: false,
      tokenConfigured: false,
      chatId: "123456789",
      botUsername: null,
      status: "disabled",
      lastError: null,
    });

    renderCard();
    await screen.findByText("Подключён (@codex_bot)");

    const chatInput = screen.getByLabelText("Chat ID пользователя");
    fireEvent.change(chatInput, { target: { value: "-100555666" } });

    // First click opens inline confirmation without sending PATCH and focuses the safe Cancel button.
    fireEvent.click(screen.getByRole("button", { name: "Удалить токен" }));
    expect(api.updateTelegramSettings).not.toHaveBeenCalled();
    expect(screen.getByText("Токен будет удалён, а бот остановлен.")).toBeInTheDocument();
    const cancelButton = screen.getByRole("button", { name: "Отмена" });
    expect(cancelButton).toHaveFocus();

    // Cancel closes confirmation, restores focus to Remove token, and keeps the draft.
    fireEvent.click(cancelButton);
    expect(screen.queryByText("Токен будет удалён, а бот остановлен.")).not.toBeInTheDocument();
    expect(api.updateTelegramSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Удалить токен" })).toHaveFocus();
    expect(chatInput).toHaveValue("-100555666");

    // Confirming sends PATCH, preserves the unsaved chatId draft, and focuses the bot token field.
    fireEvent.click(screen.getByRole("button", { name: "Удалить токен" }));
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));

    await waitFor(() =>
      expect(api.updateTelegramSettings).toHaveBeenCalledWith({
        botToken: null,
        enabled: false,
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Токен бота удалён.");
    expect(screen.getByRole("switch", { name: "Включить Telegram-бота" })).not.toBeChecked();
    expect(chatInput).toHaveValue("-100555666");
    expect(screen.queryByRole("button", { name: "Удалить токен" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Токен бота")).toHaveFocus();
  });

  it("tests saved and unsaved credentials and displays success or error status", async () => {
    api.readTelegramSettings.mockResolvedValue({
      enabled: true,
      tokenConfigured: true,
      chatId: "123456789",
      botUsername: null,
      status: "connected",
      lastError: null,
    });
    api.testTelegramSettings
      .mockResolvedValueOnce({
        ok: true,
        botUsername: "saved_bot",
        message: "Connected",
      })
      .mockResolvedValueOnce({
        ok: false,
        botUsername: null,
        message: "Telegram rejected the bot token",
      });

    renderCard();
    await screen.findByText("Подключён");

    // Testing saved credentials sends an empty object.
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    await waitFor(() => expect(api.testTelegramSettings).toHaveBeenCalledWith({}));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Подключение к @saved_bot проверено.",
    );

    // Testing unsaved token and chat ID passes those values.
    fireEvent.change(screen.getByLabelText("Токен бота"), {
      target: { value: "999:unsaved" },
    });
    fireEvent.change(screen.getByLabelText("Chat ID пользователя"), {
      target: { value: "-100999888" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));

    await waitFor(() =>
      expect(api.testTelegramSettings).toHaveBeenLastCalledWith({
        botToken: "999:unsaved",
        chatId: "-100999888",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Telegram rejected the bot token");
    expect(alert.parentElement).not.toHaveAttribute("aria-live");
  });

  it("validates chat ID format with aria-invalid/aria-describedby and preserves input on API failure", async () => {
    api.updateTelegramSettings.mockRejectedValue(
      new ApiClientError("validation_failed", "Invalid bot token format", 400),
    );

    renderCard();
    await screen.findByText("Отключён");

    const tokenInput = screen.getByLabelText("Токен бота");
    const chatInput = screen.getByLabelText("Chat ID пользователя");
    fireEvent.change(tokenInput, { target: { value: "bad-token" } });
    fireEvent.change(chatInput, { target: { value: "@username" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    const validationAlert = await screen.findByRole("alert");
    expect(validationAlert).toHaveTextContent(
      "Chat ID должен состоять из цифр (от 1 до 20, для групп — со знаком минус).",
    );
    expect(validationAlert).toHaveAttribute("id", "settings-telegram-chat-id-error");
    expect(chatInput).toHaveAttribute("aria-invalid", "true");
    expect(chatInput).toHaveAttribute(
      "aria-describedby",
      "settings-telegram-chat-id-desc settings-telegram-chat-id-error",
    );
    expect(api.updateTelegramSettings).not.toHaveBeenCalled();

    // Rejects chat IDs exceeding 20 digits locally before hitting the server.
    fireEvent.change(chatInput, { target: { value: "123456789012345678901" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(chatInput).toHaveAttribute("aria-invalid", "true");
    expect(api.updateTelegramSettings).not.toHaveBeenCalled();

    fireEvent.change(chatInput, { target: { value: "-100123456" } });
    expect(chatInput).not.toHaveAttribute("aria-invalid");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid bot token format");
    expect(tokenInput).toHaveValue("bad-token");
    expect(chatInput).toHaveValue("-100123456");
  });

  it("localizes server validation and test errors without exposing raw field names", async () => {
    api.readTelegramSettings.mockResolvedValue({
      enabled: false,
      tokenConfigured: true,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    });
    api.testTelegramSettings.mockResolvedValue({
      ok: false,
      botUsername: null,
      message: "Укажите корректный числовой chatId.",
    });

    const ruView = renderCard("ru");
    await screen.findByText("Отключён");
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Укажите корректный числовой Chat ID.",
    );
    ruView.unmount();

    api.updateTelegramSettings.mockRejectedValueOnce(
      new ApiClientError(
        "validation_failed",
        "Bot token and chat ID are required to enable the Telegram bot",
        400,
      ),
    );
    renderCard("en");
    await screen.findByText("Disabled");
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a valid numeric Chat ID.");

    fireEvent.click(screen.getByRole("switch", { name: "Enable Telegram bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter a bot token and Chat ID to enable the Telegram bot.",
    );
  });

  it("blocks PATCH and offers Retry on initial load failure, and resets state when api changes", async () => {
    api.readTelegramSettings
      .mockRejectedValueOnce(new Error("Server unavailable"))
      .mockResolvedValueOnce({
        enabled: true,
        tokenConfigured: true,
        chatId: "111222",
        botUsername: "server_one_bot",
        status: "connected",
        lastError: null,
      });

    const view = renderCard();
    expect(await screen.findByRole("alert")).toHaveTextContent("Server unavailable");
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeDisabled();
    expect(screen.getByLabelText("Chat ID пользователя")).toBeDisabled();

    // Retry reloads settings from the server.
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByText("Подключён (@server_one_bot)")).toBeInTheDocument();
    expect(screen.getByLabelText("Chat ID пользователя")).toHaveValue("111222");
    expect(screen.queryByRole("button", { name: "Повторить" })).not.toBeInTheDocument();

    // Enter unsaved draft on server 1, then switch to server 2.
    fireEvent.change(screen.getByLabelText("Токен бота"), { target: { value: "server1:draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Удалить токен" }));
    expect(screen.getByText("Токен будет удалён, а бот остановлен.")).toBeInTheDocument();

    const serverTwoApi = createApi();
    serverTwoApi.readTelegramSettings.mockResolvedValue({
      enabled: false,
      tokenConfigured: false,
      chatId: "999888",
      botUsername: null,
      status: "disabled",
      lastError: null,
    });
    connection.current = serverTwoApi;

    view.rerender(
      <I18nProvider>
        <TelegramSettingsCard />
      </I18nProvider>,
    );

    await waitFor(() => expect(serverTwoApi.readTelegramSettings).toHaveBeenCalledOnce());
    expect(await screen.findByText("Отключён")).toBeInTheDocument();
    expect(screen.getByLabelText("Токен бота")).toHaveValue("");
    expect(screen.getByLabelText("Chat ID пользователя")).toHaveValue("999888");
    expect(screen.queryByText("Токен будет удалён, а бот остановлен.")).not.toBeInTheDocument();
  });

  it("shows an error alert when test request rejects", async () => {
    api.readTelegramSettings.mockResolvedValueOnce({
      enabled: true,
      tokenConfigured: true,
      chatId: "123",
      botUsername: "nest_bot",
      status: "connected",
      lastError: null,
    });
    api.testTelegramSettings.mockRejectedValueOnce(
      new ApiClientError("connection_failed", "Network timeout", 504),
    );
    renderCard();
    await screen.findByText("Подключён (@nest_bot)");
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Network timeout");
  });

  it("renders English localization when UI language is en", async () => {
    api.readTelegramSettings.mockResolvedValue({
      enabled: true,
      tokenConfigured: true,
      chatId: "12345",
      botUsername: "nest_bot",
      status: "connected",
      lastError: null,
    });

    renderCard("en");
    expect(await screen.findByRole("heading", { name: "Telegram bot" })).toBeInTheDocument();
    expect(screen.getByText("Connected (@nest_bot)")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Enable Telegram bot" })).toBeChecked();
    expect(screen.getByLabelText("Bot token")).toBeInTheDocument();
    expect(screen.getByLabelText("User Chat ID")).toHaveValue("12345");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove token" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove token" }));
    expect(
      screen.getByText("The token will be removed and the bot will be stopped."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });
});
