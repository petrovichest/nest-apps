import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeAccount, ClaudeAccountsStatus, ClaudeLoginStatus } from "@codexnest/protocol";

import { ClaudeAccountsSettings } from "./ClaudeAccountsSettings";

const connection = vi.hoisted(() => vi.fn());
const copyText = vi.hoisted(() => vi.fn());
const isNativePlatform = vi.hoisted(() => vi.fn());
const openBrowser = vi.hoisted(() => vi.fn());
vi.mock("../connection", () => ({ useConnection: connection }));
vi.mock("../clipboard", () => ({ copyText }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform } }));
vi.mock("@capacitor/browser", () => ({ Browser: { open: openBrowser } }));

beforeEach(() => {
  connection.mockReset();
  copyText.mockReset().mockResolvedValue(undefined);
  isNativePlatform.mockReset().mockReturnValue(false);
  openBrowser.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ClaudeAccountsSettings", () => {
  it("marks a known signed-out account as needing login and offers sign-in", async () => {
    mockApi(status({ accounts: [account({ authenticated: false })] }));
    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    expect(within(card).getByText("Нужен вход")).toBeInTheDocument();
    expect(
      within(card).getByText("Войдите заново, чтобы вернуть аккаунт в работу."),
    ).toBeInTheDocument();
    expect(within(card).getAllByRole("button", { name: "Войти в Claude" }).at(-1)).toBeEnabled();
    expect(within(card).queryByText("Используется")).not.toBeInTheDocument();
  });
  it("shows and copies a saved proxy and prefills its complete editable URL", async () => {
    const url = "https://user:p%40ss%3Aword@proxy.example:8443";
    const proxy = { ...account().proxy, url };
    const api = mockApi(status({ accounts: [account({ proxy })] }));
    await act(async () => {
      render(<ClaudeAccountsSettings />);
    });
    const card = await screen.findByRole("article", { name: "person@example.com" });
    expect(within(card).getByText(url)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Скопировать прокси" }));
    });
    await waitFor(() => expect(copyText).toHaveBeenCalledExactlyOnceWith(url));
    expect(await within(card).findByRole("button", { name: "Скопировано" })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Настроить" }));
    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByLabelText("Прокси");
    expect(input).toHaveValue(url);
    expect(input).toHaveAttribute("type", "text");
    expect(within(dialog).getByText("p@ss:word")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Скопировать прокси" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(2));
    expect(copyText).toHaveBeenLastCalledWith(url);
    expect(within(dialog).getByRole("button", { name: "Сохранить подключение" })).toBeDisabled();
    expect(api.testClaudeProxy).not.toHaveBeenCalled();
    expect(api.updateClaudeAccountProxy).not.toHaveBeenCalled();
  });

  it("reports clipboard failure and leaves the full proxy available to select manually", async () => {
    const url = "http://user:password@proxy.example:8080";
    mockApi(status({ accounts: [account({ proxy: { ...account().proxy, url } })] }));
    copyText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    fireEvent.click(within(card).getByRole("button", { name: "Скопировать прокси" }));
    expect(
      await within(card).findByRole("button", { name: "Не удалось скопировать" }),
    ).toBeInTheDocument();
    expect(within(card).getByText(url)).toBeInTheDocument();
  });

  it("shows equal email accounts, weekly exhaustion and unknown limits without polling usage on render", async () => {
    const api = mockApi(
      status({
        accounts: [
          account(),
          account({ id: "weekly", email: "weekly@example.com", rateLimits: limits(10, 100) }),
          account({
            id: "unknown",
            email: null,
            authenticated: false,
            rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
          }),
        ],
      }),
    );
    render(<ClaudeAccountsSettings />);
    expect(await screen.findByText("person@example.com")).toBeInTheDocument();
    expect(screen.getByText("Недельный лимит")).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Лимит недоступен")).toHaveLength(2);
    expect(screen.getByText("Войдите в аккаунт, чтобы получить лимиты.")).toBeInTheDocument();
    expect(screen.queryByText(/Основной|Резервный|Личный|Оплачено до/)).not.toBeInTheDocument();
    expect(api.readClaudeAccounts).toHaveBeenCalledOnce();
    expect(api.refreshClaudeAccounts).not.toHaveBeenCalled();
    expect(api.testClaudeProxy).not.toHaveBeenCalled();
  });

  it("updates the application switch and offers manual account selection only when disabled", async () => {
    const api = mockApi(
      status({ accounts: [account(), account({ id: "other", email: "other@example.com" })] }),
    );
    api.updateClaudeAutoSwitch.mockImplementation(async (autoSwitch: boolean) =>
      status({
        autoSwitch,
        accounts: [account(), account({ id: "other", email: "other@example.com" })],
      }),
    );
    render(<ClaudeAccountsSettings />);
    const toggle = await screen.findByRole("switch", { name: "Автопереключение" });
    expect(toggle).toBeChecked();
    expect(screen.queryByRole("button", { name: "Использовать аккаунт" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(api.updateClaudeAutoSwitch).toHaveBeenCalledWith(false));
    const second = screen.getByRole("article", { name: "other@example.com" });
    fireEvent.click(within(second).getByLabelText("Действия аккаунта other@example.com"));
    fireEvent.click(within(second).getByRole("button", { name: "Использовать аккаунт" }));
    await waitFor(() => expect(api.selectClaudeAccount).toHaveBeenCalledWith("other"));
  });

  it("shows one usage error and explicit retry without inventing network failures or unknown reset data", async () => {
    const api = mockApi(
      status({
        accounts: [
          account({
            plan: "pro",
            connectionError: "Could not refresh this account's connection or limits",
            rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: true },
          }),
        ],
      }),
    );
    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    expect(within(card).getByText("Pro")).toBeInTheDocument();
    expect(within(card).getAllByRole("status")).toHaveLength(1);
    expect(within(card).getByText("Не удалось получить лимиты")).toBeInTheDocument();
    expect(within(card).queryByText("Ошибка подключения")).not.toBeInTheDocument();
    expect(within(card).queryByText("Показаны последние данные.")).not.toBeInTheDocument();
    expect(within(card).queryByText("Время сброса неизвестно")).not.toBeInTheDocument();
    expect(within(card).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(card.querySelectorAll(".claude-account-quota-track")).toHaveLength(0);
    fireEvent.click(within(card).getByRole("button", { name: "Повторить" }));
    await waitFor(() =>
      expect(api.refreshClaudeAccounts).toHaveBeenCalledExactlyOnceWith("account"),
    );
  });

  it("mentions previous usage only when the card has real quota values", async () => {
    mockApi(
      status({ accounts: [account({ rateLimits: { ...limits(62, 38), refreshError: true } })] }),
    );
    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    expect(within(card).getByText("Показаны последние данные.")).toBeInTheDocument();
    expect(within(card).getAllByRole("progressbar")).toHaveLength(2);
    expect(within(card).getByText("38%")).toBeInTheDocument();
  });

  it("keeps positive fractional quotas available for manual selection", async () => {
    const api = mockApi(
      status({
        autoSwitch: false,
        accounts: [
          account(),
          account({
            id: "fractional",
            email: "fractional@example.com",
            rateLimits: limits(99.6, 99.6),
          }),
        ],
      }),
    );
    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "fractional@example.com" });
    expect(within(card).getAllByText("<1%")).toHaveLength(2);
    expect(within(card).queryByText("Недельный лимит")).not.toBeInTheDocument();
    expect(within(card).queryByText("Лимит на 5 часов")).not.toBeInTheDocument();
    fireEvent.click(within(card).getByLabelText("Действия аккаунта fractional@example.com"));
    const select = within(card).getByRole("button", { name: "Использовать аккаунт" });
    expect(select).toBeEnabled();
    fireEvent.click(select);
    await waitFor(() => expect(api.selectClaudeAccount).toHaveBeenCalledWith("fractional"));
  });

  it("shows and copies full SOCKS5 credentials and tests only after an explicit click", async () => {
    const api = mockApi();
    render(<ClaudeAccountsSettings />);
    await openAccountDialog();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("Через прокси")).toBeChecked();
    const input = within(dialog).getByLabelText("Прокси");
    expect(input).toHaveAttribute("type", "text");
    fireEvent.change(input, {
      target: { value: "socks5://proxy-user:private-password@proxy.example:1080" },
    });
    expect(within(dialog).getByLabelText("Тип прокси")).toHaveValue("socks5");
    expect(within(dialog).getByText("proxy.example:1080")).toBeInTheDocument();
    expect(within(dialog).getByText("proxy-user")).toBeInTheDocument();
    expect(within(dialog).getByText("private-password")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Скопировать прокси" }));
    await waitFor(() =>
      expect(copyText).toHaveBeenCalledWith(
        "socks5h://proxy-user:private-password@proxy.example:1080",
      ),
    );
    expect(api.testClaudeProxy).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Проверить прокси" }));
    await waitFor(() =>
      expect(api.testClaudeProxy).toHaveBeenCalledWith({
        enabled: true,
        protocol: "socks5",
        value: "socks5h://proxy-user:private-password@proxy.example:1080",
      }),
    );
    expect(await within(dialog).findByText("Подключение доступно · 148 мс")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Перейти к входу" }));
    await waitFor(() =>
      expect(api.startClaudeLogin).toHaveBeenCalledWith({
        proxy: {
          enabled: true,
          protocol: "socks5",
          value: "socks5h://proxy-user:private-password@proxy.example:1080",
        },
      }),
    );
  });

  it("offers ambiguous proxy interpretations without retyping and changes explicit protocols", async () => {
    const api = mockApi();
    render(<ClaudeAccountsSettings />);
    await openAccountDialog();
    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByLabelText("Прокси");
    fireEvent.change(input, { target: { value: "one:80:two:90" } });
    expect(
      within(dialog).getByRole("group", { name: "Выберите правильный разбор прокси" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Перейти к входу" })).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText(/HTTP · one:80/));
    expect(within(dialog).getByRole("button", { name: "Перейти к входу" })).toBeEnabled();
    expect(input).toHaveValue("one:80:two:90");
    fireEvent.change(input, { target: { value: "http://proxy.example:8080" } });
    fireEvent.change(within(dialog).getByLabelText("Тип прокси"), { target: { value: "https" } });
    expect(input).toHaveValue("https://proxy.example:8080");
    fireEvent.click(within(dialog).getByRole("button", { name: "Проверить прокси" }));
    await waitFor(() =>
      expect(api.testClaudeProxy).toHaveBeenCalledWith({
        enabled: true,
        protocol: "https",
        value: "https://proxy.example:8080",
      }),
    );
  });

  it("keeps invalid input local and does not echo secret backend errors", async () => {
    const api = mockApi();
    render(<ClaudeAccountsSettings />);
    await openAccountDialog();
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Прокси"), {
      target: { value: "private-password" },
    });
    expect(
      within(dialog).getByText("Не удалось распознать прокси. Проверьте адрес и порт в строке."),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Проверить прокси" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Прокси"), {
      target: { value: "user:secret@proxy.example:8080" },
    });
    api.testClaudeProxy.mockRejectedValueOnce(
      new Error("Bad password secret for user:secret@proxy.example:8080"),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Проверить прокси" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Не удалось проверить подключение через прокси.",
    );
    expect(within(dialog).queryByText(/Bad password/)).not.toBeInTheDocument();
  });

  it("offers opening and copying the native login link, sends the full code and reloads verified accounts", async () => {
    const api = mockApi();
    api.submitClaudeLoginCode.mockResolvedValueOnce(login({ state: "completed" }));
    render(<ClaudeAccountsSettings />);
    await openDirectLogin();
    const dialog = screen.getByRole("dialog");
    const link = within(dialog).getByRole("link", { name: "Открыть страницу входа" });
    expect(link).toHaveAttribute("href", "https://claude.ai/oauth/authorize?state=state");
    expect(link).toHaveAttribute("target", "_blank");
    expect(openBrowser).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Скопировать ссылку" }));
    await waitFor(() =>
      expect(copyText).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?state=state"),
    );
    fireEvent.change(within(dialog).getByLabelText("Код авторизации"), {
      target: { value: " full-code#state " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Подтвердить код" }));
    await waitFor(() =>
      expect(api.submitClaudeLoginCode).toHaveBeenCalledWith("login", "full-code#state"),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(api.readClaudeAccounts).toHaveBeenCalledTimes(2);
    expect(api.cancelClaudeLogin).not.toHaveBeenCalled();
  });

  it("opens native authorization in the system browser only after a user click", async () => {
    isNativePlatform.mockReturnValue(true);
    mockApi();
    render(<ClaudeAccountsSettings />);
    await openDirectLogin();
    expect(openBrowser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Открыть страницу входа" }));
    await waitFor(() =>
      expect(openBrowser).toHaveBeenCalledWith({
        url: "https://claude.ai/oauth/authorize?state=state",
      }),
    );
  });

  it("polls an active login, then cancels once and stops polling when closed", async () => {
    const api = mockApi();
    render(<ClaudeAccountsSettings />);
    await screen.findByText("person@example.com");
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Добавить аккаунт" }));
    fireEvent.click(screen.getByLabelText("Без прокси"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Перейти к входу" }));
    });
    expect(screen.getByRole("link", { name: "Открыть страницу входа" })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(api.readClaudeLogin).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(api.cancelClaudeLogin).toHaveBeenCalledExactlyOnceWith("login");
    expect(api.readClaudeLogin).toHaveBeenCalledOnce();
  });

  it("cancels a login that started after its dialog was closed", async () => {
    const api = mockApi();
    let finish!: (value: ClaudeLoginStatus) => void;
    api.startClaudeLogin.mockImplementationOnce(
      () =>
        new Promise<ClaudeLoginStatus>((resolve) => {
          finish = resolve;
        }),
    );
    render(<ClaudeAccountsSettings />);
    await openAccountDialog();
    fireEvent.click(screen.getByLabelText("Без прокси"));
    fireEvent.click(screen.getByRole("button", { name: "Перейти к входу" }));
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    await act(async () => {
      finish(login());
    });
    expect(api.cancelClaudeLogin).toHaveBeenCalledExactlyOnceWith("login");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("preserves the proxy on reauthentication and supports editing settings from an older server", async () => {
    const api = mockApi();
    render(<ClaudeAccountsSettings />);
    await screen.findByText("person@example.com");
    fireEvent.click(screen.getByLabelText("Действия аккаунта person@example.com"));
    fireEvent.click(screen.getByRole("button", { name: "Войти заново" }));
    await screen.findByRole("link", { name: "Открыть страницу входа" });
    expect(api.startClaudeLogin).toHaveBeenCalledWith({ accountId: "account" });
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    fireEvent.click(screen.getByRole("button", { name: "Настроить" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Сохранить подключение" })).toBeDisabled();
    expect(
      within(dialog).getByText("Текущее подключение: HTTPS · proxy.example:8443"),
    ).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Прокси"), {
      target: { value: "new.example:8080:new-user:new-password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить подключение" }));
    await waitFor(() =>
      expect(api.updateClaudeAccountProxy).toHaveBeenCalledWith("account", {
        enabled: true,
        protocol: "https",
        value: "https://new-user:new-password@new.example:8080",
      }),
    );
  });

  it("uses live account events without an additional usage request", async () => {
    const initial = status();
    const api = mockApi(initial);
    connection.mockReturnValue({ api, state: { snapshot: { claudeAccounts: initial } } });
    const { rerender } = render(<ClaudeAccountsSettings />);
    await screen.findByText("person@example.com");
    const updated = status({ accounts: [account({ rateLimits: limits(80, 20) })] });
    connection.mockReturnValue({ api, state: { snapshot: { claudeAccounts: updated } } });
    rerender(<ClaudeAccountsSettings />);
    expect(screen.getByText("20%")).toBeInTheDocument();
    expect(api.readClaudeAccounts).toHaveBeenCalledOnce();
    expect(api.refreshClaudeAccounts).not.toHaveBeenCalled();
  });

  it("closes the account menu on refresh and remove and indicates refresh progress in the header", async () => {
    const initial = status();
    const api = mockApi(initial);
    let resolveRefresh!: (value: ClaudeAccountsStatus) => void;
    api.refreshClaudeAccounts.mockReturnValueOnce(
      new Promise<ClaudeAccountsStatus>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    const menu = card.querySelector<HTMLDetailsElement>(".claude-account-menu")!;
    const summary = menu.querySelector("summary")!;
    const headerRefresh = screen.getByRole("button", { name: "Обновить лимиты аккаунтов" });

    expect(headerRefresh).toHaveAttribute("aria-busy", "false");
    expect(headerRefresh.querySelector(".spinner.small")).toBeNull();

    fireEvent.click(summary);
    expect(menu.open).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "Обновить лимиты" }));

    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    expect(api.refreshClaudeAccounts).toHaveBeenCalledExactlyOnceWith("account");
    expect(headerRefresh).toHaveAttribute("aria-busy", "true");
    expect(headerRefresh).toBeDisabled();
    expect(headerRefresh.querySelector(".spinner.small")).not.toBeNull();
    expect(headerRefresh.querySelector("svg")).toBeNull();

    await act(async () => resolveRefresh(initial));

    expect(headerRefresh).toHaveAttribute("aria-busy", "false");
    expect(headerRefresh).toBeEnabled();
    expect(headerRefresh.querySelector(".spinner.small")).toBeNull();
    expect(headerRefresh.querySelector("svg")).not.toBeNull();

    fireEvent.click(summary);
    expect(menu.open).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "Удалить аккаунт" }));

    expect(menu.open).toBe(false);
    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(api.removeClaudeAccount).not.toHaveBeenCalled();
  });

  it("shows refreshing status on cards with known quotas without duplicating unknown-quota loading", async () => {
    const refreshing = status({
      accounts: [
        account({ rateLimits: { ...limits(62, 38), refreshing: true } }),
        account({
          id: "unknown",
          email: "unknown@example.com",
          rateLimits: { limits: null, updatedAt: null, refreshing: true, refreshError: false },
        }),
      ],
    });
    const api = mockApi(refreshing);
    connection.mockReturnValue({ api, state: { snapshot: { claudeAccounts: refreshing } } });

    render(<ClaudeAccountsSettings />);
    const headerRefresh = screen.getByRole("button", { name: "Обновить лимиты аккаунтов" });
    expect(headerRefresh).toHaveAttribute("aria-busy", "true");
    expect(headerRefresh).toBeDisabled();
    expect(headerRefresh.querySelector(".spinner.small")).not.toBeNull();

    const knownCard = within(await screen.findByRole("article", { name: "person@example.com" }));
    const knownStatus = knownCard.getByRole("status");
    expect(knownStatus).toHaveTextContent("Обновляем…");
    expect(knownStatus).toHaveClass("working-text");
    expect(knownCard.queryByText("Получаем лимиты…")).not.toBeInTheDocument();

    const unknownCard = within(screen.getByRole("article", { name: "unknown@example.com" }));
    expect(unknownCard.getByText("Получаем лимиты…")).toBeInTheDocument();
    expect(unknownCard.queryByText("Обновляем…")).not.toBeInTheDocument();
  });

  it("toggles reserve priority from the account menu, closes the menu, restores focus, and shows Reserve next to In use", async () => {
    const initial = status({ autoSwitch: true });
    const api = mockApi(initial);
    let resolveToggle!: (value: ClaudeAccountsStatus) => void;
    api.updateClaudeAccountReserve.mockImplementationOnce(
      () =>
        new Promise<ClaudeAccountsStatus>((resolve) => {
          resolveToggle = resolve;
        }),
    );

    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    const menu = card.querySelector<HTMLDetailsElement>(".claude-account-menu")!;
    const summary = menu.querySelector("summary")!;
    const meta = card.querySelector(".claude-account-identity-meta")!;

    expect(within(card).getByText("Используется")).toBeInTheDocument();
    expect(within(card).queryByText("Резервный")).not.toBeInTheDocument();

    fireEvent.click(summary);
    expect(menu.open).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "Использовать в последнюю очередь" }));

    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    expect(api.updateClaudeAccountReserve).toHaveBeenCalledWith("account", true);
    expect(
      within(card).getByRole("button", { name: "Использовать в последнюю очередь" }),
    ).toBeDisabled();

    await act(async () =>
      resolveToggle(status({ autoSwitch: true, accounts: [account({ reserve: true })] })),
    );

    expect(within(meta as HTMLElement).getByText("Используется")).toHaveClass(
      "claude-account-state",
      "current",
    );
    expect(within(meta as HTMLElement).getByText("Резервный")).toHaveClass(
      "claude-account-state",
      "reserve",
    );

    fireEvent.click(summary);
    expect(menu.open).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "Убрать из резерва" }));

    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    await waitFor(() =>
      expect(api.updateClaudeAccountReserve).toHaveBeenLastCalledWith("account", false),
    );
    expect(within(card).queryByText("Резервный")).not.toBeInTheDocument();
    expect(within(card).getByText("Используется")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Сначала тратится аккаунт, у которого 5-часовой лимит сбросится раньше; резервные используются в последнюю очередь; при лимите или потере авторизации — другой доступный.",
      ),
    ).toBeInTheDocument();
  });

  it("shows an alert, keeps the previous reserve state, and re-enables the action when toggling reserve fails", async () => {
    const api = mockApi(status({ autoSwitch: true }));
    let rejectToggle!: (error: Error) => void;
    api.updateClaudeAccountReserve.mockImplementationOnce(
      () =>
        new Promise<ClaudeAccountsStatus>((_resolve, reject) => {
          rejectToggle = reject;
        }),
    );

    render(<ClaudeAccountsSettings />);
    const card = await screen.findByRole("article", { name: "person@example.com" });
    const summary = card.querySelector<HTMLElement>(".claude-account-menu summary")!;

    fireEvent.click(summary);
    fireEvent.click(within(card).getByRole("button", { name: "Использовать в последнюю очередь" }));

    expect(api.updateClaudeAccountReserve).toHaveBeenCalledExactlyOnceWith("account", true);
    expect(
      within(card).getByRole("button", { name: "Использовать в последнюю очередь" }),
    ).toBeDisabled();

    await act(async () => {
      rejectToggle(new Error("Network failure"));
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Не удалось изменить настройки аккаунтов Claude.",
    );
    expect(within(card).queryByText("Резервный")).not.toBeInTheDocument();
    fireEvent.click(summary);
    expect(
      within(card).getByRole("button", { name: "Использовать в последнюю очередь" }),
    ).toBeEnabled();
  });
});

async function openAccountDialog() {
  const button = await screen.findByRole("button", { name: "Добавить аккаунт" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

async function openDirectLogin() {
  await openAccountDialog();
  fireEvent.click(screen.getByLabelText("Без прокси"));
  fireEvent.click(screen.getByRole("button", { name: "Перейти к входу" }));
  await screen.findByRole("link", { name: "Открыть страницу входа" });
}

function mockApi(initial = status()) {
  const api = {
    readClaudeAccounts: vi.fn(async () => initial),
    refreshClaudeAccounts: vi.fn(async () => initial),
    updateClaudeAutoSwitch: vi.fn(async (enabled: boolean) => ({
      ...initial,
      autoSwitch: enabled,
    })),
    selectClaudeAccount: vi.fn(async () => initial),
    removeClaudeAccount: vi.fn(async () => initial),
    updateClaudeAccountProxy: vi.fn(async () => initial),
    updateClaudeAccountReserve: vi.fn(async (id: string, reserve: boolean) => ({
      ...initial,
      accounts: initial.accounts.map((item) => (item.id === id ? { ...item, reserve } : item)),
    })),
    testClaudeProxy: vi.fn(async () => ({
      ok: true,
      latencyMs: 148,
      error: null,
      proxy: account().proxy,
    })),
    startClaudeLogin: vi.fn(async () => login()),
    readClaudeLogin: vi.fn(async () => login()),
    submitClaudeLoginCode: vi.fn(async () => login({ state: "checking" })),
    cancelClaudeLogin: vi.fn(async () => login({ state: "cancelled" })),
  };
  connection.mockReturnValue({ api, state: null });
  return api;
}

function status(overrides: Partial<ClaudeAccountsStatus> = {}): ClaudeAccountsStatus {
  return {
    cliVersion: "2.1.289",
    autoSwitch: true,
    warmLimits: true,
    currentAccountId: "account",
    accounts: [account()],
    ...overrides,
  };
}

function account(overrides: Partial<ClaudeAccount> = {}): ClaudeAccount {
  return {
    id: "account",
    email: "person@example.com",
    plan: "Max",
    authenticated: true,
    proxy: {
      enabled: true,
      protocol: "https",
      host: "proxy.example",
      port: 8443,
      username: "user",
      hasPassword: true,
    },
    rateLimits: limits(62, 38),
    connectionError: null,
    ...overrides,
  };
}

function limits(primary: number, secondary: number): ClaudeAccount["rateLimits"] {
  return {
    limits: {
      primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: 1_800_000_000_000 },
      secondary: {
        usedPercent: secondary,
        windowDurationMins: 10_080,
        resetsAt: 1_800_200_000_000,
      },
    },
    updatedAt: 1_799_900_000_000,
    refreshing: false,
    refreshError: false,
  };
}

function login(overrides: Partial<ClaudeLoginStatus> = {}): ClaudeLoginStatus {
  return {
    id: "login",
    state: "waitingCode",
    url: "https://claude.ai/oauth/authorize?state=state",
    accountId: null,
    error: null,
    ...overrides,
  };
}
