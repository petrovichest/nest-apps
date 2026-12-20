import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useReducer } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppSnapshot,
  GeminiAccount,
  GeminiAccountLoginStatus,
  GeminiAccountsStatus,
} from "@codexnest/protocol";
import { clientReducer, initialState, type ClientAction } from "../state";
import { GeminiAccountsSettings } from "./GeminiAccountsSettings";

const connection = vi.hoisted(() => vi.fn());
const copy = vi.hoisted(() => vi.fn());
vi.mock("../connection", () => ({ useConnection: connection }));
vi.mock("../clipboard", () => ({ copyText: copy }));

beforeEach(() => {
  connection.mockReset();
  copy.mockReset().mockResolvedValue(undefined);
});

describe("GeminiAccountsSettings", () => {
  it.each(["read", "refresh"] as const)(
    "keeps a newer pushed account selection when a pending %s completes",
    async (request) => {
      const h = mock();
      let resolveStatus!: (status: GeminiAccountsStatus) => void;
      const pending = new Promise<GeminiAccountsStatus>((resolve) => {
        resolveStatus = resolve;
      });
      if (request === "read") h.api.readGeminiAccounts.mockReturnValueOnce(pending);
      else h.api.refreshGeminiAccounts.mockReturnValueOnce(pending);
      const { rerender } = render(<GeminiAccountsSettings />);
      const first = within(screen.getByRole("article", { name: "main@gmail.com" }));
      const second = within(screen.getByRole("article", { name: "reserve@gmail.com" }));
      expect(first.getByText("Используется")).toBeInTheDocument();
      if (request === "refresh") {
        fireEvent.click(screen.getByRole("button", { name: "Обновить лимиты аккаунтов" }));
      }
      h.state.snapshot.geminiAccounts = { ...h.initial, currentAccountId: "second" };
      rerender(<GeminiAccountsSettings />);
      expect(second.getByText("Используется")).toBeInTheDocument();

      await act(async () => resolveStatus(h.initial));

      expect(second.getByText("Используется")).toBeInTheDocument();
      expect(first.queryByText("Используется")).not.toBeInTheDocument();
      expect(h.api.readGeminiAccounts).toHaveBeenCalledOnce();
      expect(h.api.refreshGeminiAccounts).toHaveBeenCalledTimes(request === "refresh" ? 1 : 0);
    },
  );

  it.each([
    { replyRevision: 3, selected: "reserve@gmail.com" },
    { replyRevision: 2, selected: "main@gmail.com" },
    { replyRevision: 1, selected: "main@gmail.com" },
    { replyRevision: undefined, selected: "main@gmail.com" },
  ])(
    "orders an HTTP reply with revision $replyRevision against a pushed status",
    async ({ replyRevision, selected }) => {
      const h = mock();
      const version = (revision: number) => ({ instanceId: "gemini", revision });
      h.state.snapshot.geminiAccounts = { ...h.initial, version: version(1) };
      let resolveStatus!: (status: GeminiAccountsStatus) => void;
      h.api.readGeminiAccounts.mockReturnValueOnce(
        new Promise<GeminiAccountsStatus>((resolve) => {
          resolveStatus = resolve;
        }),
      );
      const { rerender } = render(<GeminiAccountsSettings />);
      const pushed = { ...h.initial, version: version(2) };
      h.state.snapshot.geminiAccounts = pushed;
      rerender(<GeminiAccountsSettings />);

      await act(async () =>
        resolveStatus({
          ...h.initial,
          currentAccountId: "second",
          version: replyRevision === undefined ? undefined : version(replyRevision),
        }),
      );

      // Same-instance snapshots and legacy payloads cannot reset the accepted revision.
      for (const snapshot of [pushed, { ...h.initial, version: undefined }]) {
        h.acceptSnapshot({ ...h.state.snapshot, geminiAccounts: { ...snapshot } });
        rerender(<GeminiAccountsSettings />);
        expect(
          within(screen.getByRole("article", { name: selected })).getByText("Используется"),
        ).toBeInTheDocument();
      }
    },
  );

  it("accepts the reset revision of a new snapshot and rejects a pending reply from the old instance", async () => {
    const h = mock();
    h.state.snapshot.geminiAccounts = {
      ...h.initial,
      version: { instanceId: "gemini", revision: 5 },
    };
    let resolveStatus!: (status: GeminiAccountsStatus) => void;
    h.api.readGeminiAccounts.mockReturnValueOnce(
      new Promise<GeminiAccountsStatus>((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const { rerender } = render(<GeminiAccountsSettings />);

    h.acceptSnapshot({
      ...h.state.snapshot,
      instanceId: "restarted",
      geminiAccounts: {
        ...h.initial,
        currentAccountId: "second",
        version: { instanceId: "restarted", revision: 1 },
      },
    });
    rerender(<GeminiAccountsSettings />);
    await act(async () =>
      resolveStatus({ ...h.initial, version: { instanceId: "gemini", revision: 6 } }),
    );
    expect(
      within(screen.getByRole("article", { name: "reserve@gmail.com" })).getByText("Используется"),
    ).toBeInTheDocument();
  });

  it("keeps the confirmed selection across a section remount while the new GET is pending", async () => {
    const h = mock();
    const first = { ...h.initial, version: { instanceId: "gemini", revision: 1 } };
    h.state.snapshot.geminiAccounts = first;
    h.api.readGeminiAccounts
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise<GeminiAccountsStatus>(() => {}));
    h.api.selectGeminiAccount.mockResolvedValueOnce({
      ...first,
      currentAccountId: "second",
      version: { instanceId: "gemini", revision: 3 },
    });
    const { rerender } = render(<GeminiAccountsSettings />);
    const second = within(screen.getByRole("article", { name: "reserve@gmail.com" }));
    fireEvent.click(second.getByLabelText("Действия аккаунта reserve@gmail.com"));
    fireEvent.click(second.getByRole("button", { name: "Использовать аккаунт" }));
    await second.findByText("Используется");
    rerender(<div />);

    h.acceptSnapshot({
      ...h.state.snapshot,
      geminiAccounts: { ...first, version: { instanceId: "gemini", revision: 2 } },
    });
    rerender(<GeminiAccountsSettings />);
    const reopened = within(screen.getByRole("article", { name: "reserve@gmail.com" }));
    expect(reopened.getByText("Используется")).toBeInTheDocument();
    expect(
      reopened.queryByRole("button", { name: "Использовать аккаунт" }),
    ).not.toBeInTheDocument();
    expect(h.api.readGeminiAccounts).toHaveBeenCalledTimes(2);
  });

  it("renders accounts, toggles auto-switch and warm-up, selects and updates per-account proxy", async () => {
    const h = mock();
    render(<GeminiAccountsSettings />);
    expect(await screen.findByRole("heading", { name: "Antigravity CLI" })).toBeInTheDocument();
    const firstCard = screen.getByRole("article", { name: "main@gmail.com" });
    const secondCard = screen.getByRole("article", { name: "reserve@gmail.com" });

    // Select second account manually when autoSwitch is off
    fireEvent.click(within(secondCard).getByLabelText("Действия аккаунта reserve@gmail.com"));
    fireEvent.click(within(secondCard).getByRole("button", { name: "Использовать аккаунт" }));
    await waitFor(() =>
      expect(h.api.selectGeminiAccount).toHaveBeenCalledExactlyOnceWith("second"),
    );

    // Toggle autoSwitch and warmLimits
    fireEvent.click(screen.getByRole("switch", { name: "Автопереключение" }));
    await waitFor(() => expect(h.api.updateGeminiAutoSwitch).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole("switch", { name: "Прогрев лимитов" }));
    await waitFor(() => expect(h.api.updateGeminiWarmLimits).toHaveBeenCalledWith(true));

    // Edit proxy on first account
    fireEvent.click(within(firstCard).getByRole("button", { name: "Настроить" }));
    const dialog = screen.getByRole("dialog", { name: "Подключение аккаунта" });
    fireEvent.change(within(dialog).getByLabelText("Прокси"), {
      target: { value: "socks5://u:p@proxy2.example.test:1080" },
    });
    expect(within(dialog).getByText("Прокси распознан")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить подключение" }));
    await waitFor(() =>
      expect(h.api.updateGeminiAccountProxy).toHaveBeenCalledWith("first", {
        enabled: true,
        protocol: "socks5",
        value: "socks5h://u:p@proxy2.example.test:1080",
      }),
    );
  });

  it("supports both Google OAuth and refresh-token sign-in inside the connection wizard", async () => {
    const h = mock();
    render(<GeminiAccountsSettings />);
    await screen.findByRole("article", { name: "main@gmail.com" });

    fireEvent.click(screen.getByRole("button", { name: "Добавить аккаунт" }));
    const dialog = screen.getByRole("dialog", { name: "Добавить аккаунт" });
    fireEvent.change(within(dialog).getByLabelText("Прокси"), {
      target: { value: "http://user:pass@proxy.example.test:3128" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Проверить прокси" }));
    await waitFor(() =>
      expect(h.api.testGeminiAccountProxy).toHaveBeenCalledWith({
        enabled: true,
        protocol: "http",
        value: "http://user:pass@proxy.example.test:3128",
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Перейти к входу" }));

    await waitFor(() =>
      expect(h.api.startGeminiAccountLogin).toHaveBeenCalledWith({
        proxy: {
          enabled: true,
          protocol: "http",
          value: "http://user:pass@proxy.example.test:3128",
        },
      }),
    );

    // Google OAuth step shows link and code input
    expect(
      await within(dialog).findByRole("link", { name: "Открыть страницу входа" }),
    ).toHaveAttribute("href", "https://accounts.google.com/o/oauth2/auth?state=test");
    fireEvent.change(within(dialog).getByLabelText("Код или URL после входа"), {
      target: { value: "oauth-code-123" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Подтвердить код" }));
    await waitFor(() =>
      expect(h.api.submitGeminiAccountLoginCode).toHaveBeenCalledWith("login-1", "oauth-code-123"),
    );

    // Switch to refresh token method: cancels pending OAuth and imports token via chosen proxy
    fireEvent.click(within(dialog).getByRole("radio", { name: "По токену" }));
    await waitFor(() => expect(h.api.cancelGeminiAccountLogin).toHaveBeenCalledWith("login-1"));
    fireEvent.change(within(dialog).getByLabelText("Refresh-токен Google"), {
      target: { value: "1//0g-refresh-token" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Подключить аккаунт" }));
    await waitFor(() =>
      expect(h.api.importGeminiAccountRefreshToken).toHaveBeenCalledWith({
        refreshToken: "1//0g-refresh-token",
        proxy: {
          enabled: true,
          protocol: "http",
          value: "http://user:pass@proxy.example.test:3128",
        },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("closes the account menu on refresh and remove and shows a header spinner while refreshing", async () => {
    const h = mock();
    let resolveRefresh!: (status: GeminiAccountsStatus) => void;
    h.api.refreshGeminiAccounts.mockReturnValueOnce(
      new Promise<GeminiAccountsStatus>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      render(<GeminiAccountsSettings />);
      const firstCard = await screen.findByRole("article", { name: "main@gmail.com" });
      const menu = firstCard.querySelector<HTMLDetailsElement>(".claude-account-menu")!;
      const summary = menu.querySelector("summary")!;
      const headerRefresh = screen.getByRole("button", { name: "Обновить лимиты аккаунтов" });

      expect(headerRefresh).toHaveAttribute("aria-busy", "false");
      expect(headerRefresh.querySelector(".spinner.small")).toBeNull();
      expect(headerRefresh.querySelector("svg")).not.toBeNull();

      fireEvent.click(summary);
      expect(menu.open).toBe(true);
      fireEvent.click(within(firstCard).getByRole("button", { name: "Обновить лимиты" }));

      expect(menu.open).toBe(false);
      expect(summary).toHaveFocus();
      expect(h.api.refreshGeminiAccounts).toHaveBeenCalledExactlyOnceWith("first");
      expect(headerRefresh).toHaveAttribute("aria-busy", "true");
      expect(headerRefresh).toBeDisabled();
      expect(headerRefresh.querySelector(".spinner.small")).not.toBeNull();
      expect(headerRefresh.querySelector("svg")).toBeNull();

      await act(async () => resolveRefresh(h.initial));

      expect(headerRefresh).toHaveAttribute("aria-busy", "false");
      expect(headerRefresh).toBeEnabled();
      expect(headerRefresh.querySelector(".spinner.small")).toBeNull();
      expect(headerRefresh.querySelector("svg")).not.toBeNull();

      fireEvent.click(summary);
      expect(menu.open).toBe(true);
      fireEvent.click(within(firstCard).getByRole("button", { name: "Удалить аккаунт" }));

      expect(menu.open).toBe(false);
      expect(confirmSpy).toHaveBeenCalledOnce();
      expect(h.api.removeGeminiAccount).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it("shows refreshing feedback on the header and known-limit cards without duplicating unknown-limit loading", async () => {
    const h = mock();
    const knownRefreshing: GeminiAccount = {
      ...h.initial.accounts[0]!,
      rateLimits: { ...h.initial.accounts[0]!.rateLimits, refreshing: true },
    };
    const unknownRefreshing: GeminiAccount = {
      ...h.initial.accounts[1]!,
      rateLimits: { limits: null, updatedAt: null, refreshing: true, refreshError: false },
    };
    const refreshingStatus: GeminiAccountsStatus = {
      ...h.initial,
      accounts: [knownRefreshing, unknownRefreshing],
    };
    h.state.snapshot.geminiAccounts = refreshingStatus;
    h.api.readGeminiAccounts.mockResolvedValueOnce(refreshingStatus);

    const { rerender } = render(<GeminiAccountsSettings />);
    const headerRefresh = screen.getByRole("button", { name: "Обновить лимиты аккаунтов" });
    expect(headerRefresh).toHaveAttribute("aria-busy", "true");
    expect(headerRefresh).toBeDisabled();
    expect(headerRefresh.querySelector(".spinner.small")).not.toBeNull();

    const firstCard = within(screen.getByRole("article", { name: "main@gmail.com" }));
    const firstStatus = firstCard.getByRole("status");
    expect(firstStatus).toHaveTextContent("Обновляем…");
    expect(firstStatus).toHaveClass("working-text");
    expect(firstCard.queryByText("Получаем лимиты…")).not.toBeInTheDocument();

    const secondCard = within(screen.getByRole("article", { name: "reserve@gmail.com" }));
    expect(secondCard.getByText("Получаем лимиты…")).toBeInTheDocument();
    expect(secondCard.queryByText("Обновляем…")).not.toBeInTheDocument();

    h.state.snapshot.geminiAccounts = h.initial;
    rerender(<GeminiAccountsSettings />);
    expect(headerRefresh).toHaveAttribute("aria-busy", "false");
    expect(headerRefresh).toBeEnabled();
    expect(headerRefresh.querySelector(".spinner.small")).toBeNull();
    expect(firstCard.queryByText("Обновляем…")).not.toBeInTheDocument();
  });

  it("toggles Gemini reserve priority from the account menu and renders Reserve alongside In use", async () => {
    const h = mock();
    render(<GeminiAccountsSettings />);
    const firstCard = await screen.findByRole("article", { name: "main@gmail.com" });
    const menu = firstCard.querySelector<HTMLDetailsElement>(".claude-account-menu")!;
    const summary = menu.querySelector("summary")!;

    expect(within(firstCard).getByText("Используется")).toBeInTheDocument();
    expect(within(firstCard).queryByText("Резервный")).not.toBeInTheDocument();

    fireEvent.click(summary);
    expect(menu.open).toBe(true);
    fireEvent.click(
      within(firstCard).getByRole("button", { name: "Использовать в последнюю очередь" }),
    );
    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    await waitFor(() =>
      expect(h.api.updateGeminiAccountReserve).toHaveBeenCalledWith("first", true),
    );
    expect(within(firstCard).getByText("Используется")).toBeInTheDocument();
    expect(within(firstCard).getByText("Резервный")).toHaveClass("claude-account-state", "reserve");

    fireEvent.click(summary);
    fireEvent.click(within(firstCard).getByRole("button", { name: "Убрать из резерва" }));
    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    await waitFor(() =>
      expect(h.api.updateGeminiAccountReserve).toHaveBeenLastCalledWith("first", false),
    );
    expect(within(firstCard).queryByText("Резервный")).not.toBeInTheDocument();
    expect(within(firstCard).getByText("Используется")).toBeInTheDocument();
  });
});

function account(id: string, email: string): GeminiAccount {
  return {
    id,
    email,
    plan: "Google AI Ultra",
    authenticated: true,
    proxy: {
      enabled: true,
      protocol: "http",
      host: "proxy.example.test",
      port: 3128,
      username: "user",
      hasPassword: true,
      url: "http://user:pass@proxy.example.test:3128",
    },
    rateLimits: {
      limits: {
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Date.now() + 3_600_000 },
        secondary: {
          usedPercent: 15,
          windowDurationMins: 10_080,
          resetsAt: Date.now() + 86_400_000,
        },
      },
      updatedAt: Date.now(),
      refreshing: false,
      refreshError: false,
    },
    connectionError: null,
  };
}

function mock() {
  const initial: GeminiAccountsStatus = {
    cliVersion: "1.5.9",
    autoSwitch: false,
    warmLimits: false,
    currentAccountId: "first",
    accounts: [account("first", "main@gmail.com"), account("second", "reserve@gmail.com")],
  };
  const waitingLogin: GeminiAccountLoginStatus = {
    id: "login-1",
    state: "waitingCode",
    url: "https://accounts.google.com/o/oauth2/auth?state=test",
    accountId: null,
    error: null,
  };
  const api = {
    readGeminiAccounts: vi.fn().mockResolvedValue(initial),
    refreshGeminiAccounts: vi.fn().mockResolvedValue(initial),
    updateGeminiAutoSwitch: vi
      .fn()
      .mockImplementation(async (autoSwitch: boolean) => ({ ...initial, autoSwitch })),
    updateGeminiWarmLimits: vi
      .fn()
      .mockImplementation(async (warmLimits: boolean) => ({ ...initial, warmLimits })),
    selectGeminiAccount: vi
      .fn()
      .mockImplementation(async (id: string) => ({ ...initial, currentAccountId: id })),
    removeGeminiAccount: vi.fn().mockResolvedValue(initial),
    updateGeminiAccountProxy: vi.fn().mockResolvedValue(initial),
    updateGeminiAccountReserve: vi
      .fn()
      .mockImplementation(async (id: string, reserve: boolean) => ({
        ...initial,
        accounts: initial.accounts.map((item) => (item.id === id ? { ...item, reserve } : item)),
      })),
    testGeminiAccountProxy: vi.fn().mockResolvedValue({
      ok: true,
      latencyMs: 95,
      error: null,
      proxy: initial.accounts[0]!.proxy,
    }),
    startGeminiAccountLogin: vi.fn().mockResolvedValue(waitingLogin),
    readGeminiAccountLogin: vi.fn().mockResolvedValue(waitingLogin),
    submitGeminiAccountLoginCode: vi.fn().mockResolvedValue({ ...waitingLogin, state: "checking" }),
    cancelGeminiAccountLogin: vi.fn().mockResolvedValue({ ...waitingLogin, state: "cancelled" }),
    importGeminiAccountRefreshToken: vi.fn().mockResolvedValue(initial),
  };
  const snapshot: AppSnapshot = {
    instanceId: "gemini",
    sequence: 1,
    connection: { state: "ready", message: null, syncedAt: null },
    uiLanguage: "ru",
    projects: [],
    threads: [],
    forkOperations: [],
    attention: [],
    models: [],
    geminiAccounts: initial,
  };
  const state = { ...initialState, snapshot };
  const reduce = (action: ClientAction) => {
    state.snapshot = clientReducer(state, action).snapshot!;
  };
  connection.mockImplementation(() => {
    const [, redraw] = useReducer((current: number) => current + 1, 0);
    const dispatch = useCallback((action: ClientAction) => {
      reduce(action);
      redraw();
    }, []);
    return { api, dispatch, state };
  });
  return {
    api,
    state,
    initial,
    acceptSnapshot: (snapshot: AppSnapshot) => reduce({ type: "snapshot", snapshot }),
  };
}
