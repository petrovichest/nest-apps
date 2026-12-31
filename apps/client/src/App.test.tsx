import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation } from "react-router";
import type * as CapacitorCore from "@capacitor/core";

import type {
  AppSnapshot,
  AppUpdateStatus,
  KanbanBoard,
  KanbanRun,
  Project,
  QueueMessageRequest,
  ServerEvent,
  ThreadDetail,
  ThreadDraft,
  ThreadSummary,
  UpdateThreadDraftRequest,
} from "@codexnest/protocol";

import { mergeProjectDraft } from "@codexnest/protocol";

import { App } from "./App";
import { ApiClientError } from "./api";
import { useTheme } from "./useTheme";
import type { ForkOperationSummary } from "./forks";
import { I18nProvider } from "./i18n";
import { clientReducer, initialState } from "./state";

const connection = vi.hoisted(() => vi.fn());
const manualNavigationIntent = vi.hoisted(() => vi.fn());
const acknowledgePendingThreadMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const releaseActiveThreadMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const usePushNotificationsMock = vi.hoisted(() =>
  vi.fn<
    (
      navigate: (to: string) => void,
      language: string,
      snapshot?: AppSnapshot | null,
    ) => {
      markManualNavigationIntent: () => void;
      pendingThreadChecked: boolean;
    }
  >(() => ({
    markManualNavigationIntent: manualNavigationIntent,
    pendingThreadChecked: true,
  })),
);
const loadLocalDraft = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const newSessionDrafts = vi.hoisted(() => new Map<string, object>());
const sharedProjectDrafts = vi.hoisted(() => new Map<string, ThreadDraft>());
const saveLocalDraft = vi.hoisted(() =>
  vi.fn(
    async (
      _settings: unknown,
      threadId: string,
      value: UpdateThreadDraftRequest,
      updatedAt = Date.now(),
    ) => ({
      key: threadId,
      connectionKey: "test",
      threadId,
      value,
      updatedAt,
    }),
  ),
);
const capacitor = vi.hoisted(() => ({
  addListener: vi.fn(),
  appStateHandler: null as ((state: { isActive: boolean }) => void) | null,
  backHandler: null as (() => void) | null,
  getInfo: vi.fn(),
  getPlatform: vi.fn(() => "web"),
  isNativePlatform: vi.fn(() => false),
  removeListener: vi.fn(),
  setSystemBarsStyle: vi.fn(),
}));

vi.mock("./connection", () => ({ useConnection: connection }));
vi.mock("./offline-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadLocalDraft,
  saveLocalDraft,
  loadNewSessionDraft: vi.fn(async (_settings, id: string) => newSessionDrafts.get(id) ?? null),
  saveNewSessionDraft: vi.fn(async (_settings, projectId: string, value, preparation) => {
    newSessionDrafts.set(
      projectId,
      structuredClone({ projectId, value, ...preparation, updatedAt: Date.now() }),
    );
    return true;
  }),
  deleteNewSessionDraft: vi.fn(async (_settings, id: string) => {
    newSessionDrafts.delete(id);
  }),
}));
vi.mock("./push", () => ({
  acknowledgePendingThread: acknowledgePendingThreadMock,
  releaseActiveThread: releaseActiveThreadMock,
  stopPushNotifications: vi.fn().mockResolvedValue(undefined),
  usePushNotifications: usePushNotificationsMock,
}));
vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CapacitorCore>()),
  Capacitor: {
    getPlatform: capacitor.getPlatform,
    isNativePlatform: capacitor.isNativePlatform,
  },
  SystemBars: { setStyle: capacitor.setSystemBarsStyle },
}));
vi.mock("@capacitor/app", () => ({
  App: { addListener: capacitor.addListener, getInfo: capacitor.getInfo },
}));

const baseThread: ThreadSummary = {
  id: "newer",
  relation: { kind: "session", sessionId: "session" },
  projectId: "project",
  title: "Новая задача в истории",
  preview: "",
  cwd: "/work/project",
  state: "idle",
  unread: false,
  unseen: false,
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 20,
  currentTurnId: null,
  queuedMessageCount: 0,
  browserStatus: "disabled",
  settings: { collaborationMode: "default" },
};

beforeEach(() => {
  vi.clearAllMocks();
  acknowledgePendingThreadMock.mockReset().mockResolvedValue(undefined);
  releaseActiveThreadMock.mockReset().mockResolvedValue(undefined);
  usePushNotificationsMock.mockReset().mockReturnValue({
    markManualNavigationIntent: manualNavigationIntent,
    pendingThreadChecked: true,
  });
  newSessionDrafts.clear();
  sharedProjectDrafts.clear();
  loadLocalDraft.mockReset().mockResolvedValue(null);
  vi.stubGlobal(
    "matchMedia",
    vi
      .fn()
      .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  );
  capacitor.appStateHandler = null;
  capacitor.backHandler = null;
  capacitor.getPlatform.mockReturnValue("web");
  capacitor.isNativePlatform.mockReturnValue(false);
  capacitor.getInfo.mockResolvedValue({
    name: "CodexNest",
    id: "com.codexnest.app",
    version: "0.1.4",
    build: "2",
  });
  capacitor.removeListener.mockResolvedValue(undefined);
  capacitor.setSystemBarsStyle.mockReset().mockResolvedValue(undefined);
  document.documentElement.style.removeProperty("--safe-area-inset-top");
  capacitor.addListener.mockImplementation(async (event: string, listener: () => void) => {
    if (event === "appStateChange") {
      capacitor.appStateHandler = listener as unknown as (state: { isActive: boolean }) => void;
    } else if (event === "backButton") {
      capacitor.backHandler = listener;
    }
    return { remove: capacitor.removeListener };
  });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: vi.fn(() => false),
  });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App routing and navigation", () => {
  it.each([false, true])(
    "shows the HTTP warning only outside an iframe (embedded: %s)",
    (embedded) => {
      vi.stubGlobal("self", embedded ? {} : window);
      mockConnection(snapshot([baseThread]));

      renderApp("/threads/newer", () => undefined, "http://pi.local");

      const warning = screen.queryByText(
        "Небезопасное HTTP-подключение: данные доступны перехватчику в LAN.",
      );
      if (embedded) expect(warning).not.toBeInTheDocument();
      else expect(warning).toBeInTheDocument();
    },
  );

  it("opens history and creates a project session with a stable retry ID without randomUUID", async () => {
    vi.stubGlobal("crypto", {});
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread
      .mockRejectedValueOnce(new Error("Создание недоступно"))
      .mockResolvedValueOnce({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    renderApp("/threads/newer", () => undefined, "http://pi.local");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "hostname" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    expect(await screen.findByText("Создание недоступно")).toBeInTheDocument();
    const creationId = api.createProjectThread.mock.calls[0]?.[1];
    expect(creationId).toEqual(expect.any(String));
    expect(creationId).not.toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Повторить отправку" }));
    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({ input: "hostname", clientMessageId: expect.any(String) }),
      ),
    );
    expect(api.createProjectThread).toHaveBeenCalledTimes(2);
    expect(api.createProjectThread.mock.calls[1]?.[1]).toBe(creationId);
    expect(api.sendReliable).toHaveBeenCalledOnce();
  });

  it("offers browser notifications and requests native permission from the action", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");

    const prompt = screen.getByRole("dialog", { name: "Разрешить уведомления?" });
    expect(prompt).toBeInTheDocument();
    expect(requestPermission).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.mouseDown(prompt.parentElement!);
    expect(screen.getByRole("dialog", { name: "Разрешить уведомления?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Разрешить уведомления" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Разрешить уведомления?" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("does not repeat a dismissed browser notification offer", () => {
    vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn() });
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Не сейчас" }));
    view.unmount();
    renderApp("/threads/newer");

    expect(
      screen.queryByRole("dialog", { name: "Разрешить уведомления?" }),
    ).not.toBeInTheDocument();
  });

  it("opens the most recently updated non-archived task from the root route", async () => {
    const older = { ...baseThread, id: "older", title: "Старая задача", updatedAt: 10 };
    const child = {
      ...baseThread,
      id: "fresh-child",
      title: "Свежий дочерний агент",
      updatedAt: 30,
      relation: {
        kind: "subagent" as const,
        sessionId: "fresh-child-session",
        parentThreadId: older.id,
        nickname: null,
        role: null,
      },
    };
    mockConnection(snapshot([older, baseThread, child]));

    renderApp("/");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Старая задача" }),
    ).toBeInTheDocument();
  });

  it("isolates the workspace state when switching sessions from the sidebar", async () => {
    const other = { ...baseThread, id: "other", title: "Другая задача", updatedAt: 10 };
    mockConnection(snapshot([baseThread, other]));
    renderApp("/threads/newer");
    const context = connection.mock.results.at(-1)?.value;
    context.forceRefreshDetail.mockRejectedValueOnce(new Error("Ошибка старой сессии"));

    fireEvent.click(screen.getByRole("button", { name: "Принудительно обновить сессию" }));
    expect(await screen.findByText("Ошибка старой сессии")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Другая задача" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Другая задача" })).toBeVisible();
    expect(screen.queryByText("Ошибка старой сессии")).not.toBeInTheDocument();
  });

  it.each([
    ["desktop", false],
    ["mobile", true],
  ] as const)(
    "focuses the composer when opening another sidebar session in the %s layout",
    async (_layout, mobile) => {
      const other = { ...baseThread, id: "other", title: "Другая задача", updatedAt: 10 };
      mockConnection(snapshot([baseThread, other]));
      if (mobile) mockMobileViewport();
      await renderList("/threads/newer");

      fireEvent.click(screen.getByRole("link", { name: "Другая задача" }));

      expect(await screen.findByRole("heading", { level: 1, name: "Другая задача" })).toBeVisible();
      expect(await screen.findByRole("textbox", { name: "Сообщение для Codex" })).toHaveFocus();
    },
  );

  it("shows project-only session creation when only archived tasks exist", async () => {
    mockConnection(snapshot([{ ...baseThread, archived: true }], []));

    renderApp("/");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Создайте сессию в проекте")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Сообщение для Codex" })).not.toBeInTheDocument();
  });

  it("does not open the new-session editor without a project action", async () => {
    const api = mockConnection(snapshot([]));

    renderApp("/new");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Сообщение для Codex" })).not.toBeInTheDocument();
    expect(api.readKanban).not.toHaveBeenCalled();
  });

  it("removes the sidebar toolbar and keeps the project session action", () => {
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");

    expect(screen.queryByRole("button", { name: "Назад" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Вперёд" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Новая задача" })).not.toBeInTheDocument();
    expect(screen.queryByText("CodexNest")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Поиск по задачам" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Закрыть меню" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }),
    ).toBeInTheDocument();
  });

  it("restores the saved sidebar width and persists a left-side drag on release", () => {
    localStorage.setItem("codexnest.sidebarWidth", "340");
    mockConnection(snapshot([baseThread]));
    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const handle = screen.getByRole("separator", { name: "Ширина боковой панели" });
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({ width: 340 } as DOMRect);

    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("340px");
    fireProjectPointer(handle, "pointerdown", { clientX: 360, clientY: 400, pointerId: 1 });
    fireProjectPointer(handle, "pointermove", { clientX: 410, clientY: 400, pointerId: 1 });

    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("390px");
    expect(handle).toHaveAttribute("aria-valuenow", "390");
    expect(localStorage.getItem("codexnest.sidebarWidth")).toBe("340");

    fireProjectPointer(handle, "pointerup", { clientX: 410, clientY: 400, pointerId: 1 });
    expect(localStorage.getItem("codexnest.sidebarWidth")).toBe("390");
  });

  it("reverses resize direction on the right and cancels an unfinished drag", () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.sidebarSide", "right");
    mockConnection(snapshot([baseThread]));
    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const handle = screen.getByRole("separator", { name: "Ширина боковой панели" });
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({ width: 292 } as DOMRect);

    fireProjectPointer(handle, "pointerdown", { clientX: 1128, clientY: 400, pointerId: 2 });
    fireProjectPointer(handle, "pointermove", { clientX: 1078, clientY: 400, pointerId: 2 });
    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("342px");

    fireProjectPointer(handle, "pointercancel", { clientX: 1078, clientY: 400, pointerId: 2 });
    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("292px");
    expect(localStorage.getItem("codexnest.sidebarWidth")).toBeNull();

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("302px");
    expect(localStorage.getItem("codexnest.sidebarWidth")).toBe("302");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("240px");
  });

  it("ignores an invalid saved sidebar width", () => {
    localStorage.setItem("codexnest.sidebarWidth", "999");
    mockConnection(snapshot([baseThread]));
    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    expect(frame.style.getPropertyValue("--sidebar-preferred-width")).toBe("292px");
  });

  it("defaults to projects and orders the display switch above the project list", () => {
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/threads/newer");
    const controls = view.container.querySelector(".sidebar-controls");
    const modeSwitch = screen.getByRole("group", { name: "Режим списка сессий" });

    expect(controls).not.toBeNull();
    const settings = within(controls as HTMLElement).getByRole("link", { name: "Настройки" });
    const update = within(controls as HTMLElement).getByRole("link", {
      name: "Обновление CodexNest",
    });
    const limits = within(controls as HTMLElement).getByRole("button", {
      name: "Показать лимиты Codex",
    });
    const status = within(controls as HTMLElement).getByRole("status", {
      name: "Состояние сервера: Подключено",
    });
    const addProject = within(controls as HTMLElement).getByRole("button", {
      name: "Добавить проект",
    });
    const search = within(controls as HTMLElement).getByRole("button", {
      name: "Поиск по диалогам",
    });
    expect(Array.from(controls!.children)).toEqual([
      settings,
      update,
      limits,
      status,
      within(controls as HTMLElement).getByRole("link", { name: "Работники" }),
      within(controls as HTMLElement).getByRole("link", { name: "Расписание" }),
      within(controls as HTMLElement).getByRole("link", { name: "Доска задач" }),
      addProject,
      search,
    ]);
    expect(controls?.nextElementSibling).toBe(modeSwitch);
    expect(modeSwitch.nextElementSibling).toHaveClass("thread-nav");
    expect(screen.getByRole("button", { name: "Проекты" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Активные" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(view.container.querySelector(".project-list")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Проект" })).toBeInTheDocument();
  });

  it("switches modes, persists globally, keeps project collapse state, and falls back from invalid storage", async () => {
    mockConnection(snapshot([{ ...baseThread, state: "running" }]));

    const firstView = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
    expect(screen.getByRole("button", { name: "Проект" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "Активные" }));
    await waitFor(() => expect(localStorage.getItem("codexnest.sessionListMode")).toBe("active"));
    expect(screen.queryByRole("button", { name: "Проект" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Проекты" }));
    expect(screen.getByRole("button", { name: "Проект" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.click(screen.getByRole("button", { name: "Активные" }));
    firstView.unmount();

    const restoredView = renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Активные" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    restoredView.unmount();

    localStorage.setItem("codexnest.sessionListMode", "unknown");
    renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Проекты" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(localStorage.getItem("codexnest.sessionListMode")).toBe("projects"));
  });

  it("lists project sessions directly without loading board tasks or categories", async () => {
    const plain = { ...baseThread, id: "plain", title: "Обычная сессия", updatedAt: 100 };
    const archived = { ...baseThread, id: "archived", title: "Архивная", archived: true };
    const api = mockConnection(
      snapshot(
        [{ ...baseThread, state: "running" }, plain, archived],
        [defaultProject(), testProject("second-project", "Второй")],
      ),
    );
    const view = await renderList("/threads/newer");
    const nav = screen.getByRole("navigation", { name: "Задачи" });
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;

    expect(
      within(sessions)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([baseThread.title, plain.title]);
    expect(within(sessions).queryByRole("link", { name: "Архивная" })).toBeNull();
    expect(within(nav).getAllByRole("link", { name: /^Доска проекта/ })).toHaveLength(2);
    expect(within(nav).queryByRole("link", { name: "Доска" })).toBeNull();
    expect(view.container.querySelector(".board-navigation-stage")).toBeNull();
    expect(within(nav).getByText("Пока нет задач")).toBeInTheDocument();
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
    expect(api.readKanban).not.toHaveBeenCalled();
  });

  it("opens a folded project's board from the icon without expanding its sessions", async () => {
    const api = mockConnection(snapshot([baseThread]));
    renderApp("/threads/newer");
    const nav = screen.getByRole("navigation", { name: "Задачи" });
    const toggle = within(nav).getByRole("button", { name: "Проект" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const boardLink = within(nav).getByRole("link", { name: "Доска проекта Проект" });
    expect(boardLink).toHaveAttribute("href", "/projects/project/kanban");
    fireEvent.click(boardLink);
    expect(await screen.findByRole("heading", { name: "Доска задач" })).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(boardLink).toHaveAttribute("aria-current", "page");
    expect(api.readKanban).toHaveBeenCalledTimes(1);
    expect(manualNavigationIntent).toHaveBeenCalledTimes(1);
    fireEvent.click(within(nav).getByLabelText("Действия с проектом Проект"));
    expect(within(nav).queryByRole("button", { name: "Доска задач" })).toBeNull();
  });

  it("opens the current session's project board from the sidebar without preloading it", async () => {
    localStorage.setItem("codexnest.boardProject", "project");
    const api = mockConnection(
      snapshot(
        [{ ...baseThread, projectId: "second-project" }],
        [defaultProject(), testProject("second-project", "Второй")],
      ),
    );
    await renderList("/threads/newer");

    const boardLink = screen.getByRole("link", { name: "Доска задач" });
    expect(boardLink).toHaveAttribute("href", "/projects/second-project/kanban");
    expect(boardLink).not.toHaveAttribute("aria-current");
    expect(localStorage.getItem("codexnest.boardProject")).toBe("project");
    expect(api.readKanban).not.toHaveBeenCalled();

    fireEvent.click(boardLink);

    expect(await screen.findByRole("heading", { name: "Доска задач" })).toBeVisible();
    expect(boardLink).toHaveAttribute("aria-current", "page");
    expect(localStorage.getItem("codexnest.boardProject")).toBe("second-project");
    expect(manualNavigationIntent).toHaveBeenCalledOnce();
    expect(api.readKanban).toHaveBeenCalledExactlyOnceWith("second-project");
  });

  it.each([
    ["/projects/second-project/kanban", "project", "second-project"],
    ["/new?projectId=missing", "second-project", "second-project"],
    ["/new", "second-project", "second-project"],
    ["/settings", "second-project", "second-project"],
    ["/projects/missing/kanban", "deleted", "project"],
  ])("points the sidebar board link on %s to a known project", async (path, stored, expected) => {
    localStorage.setItem("codexnest.boardProject", stored);
    mockConnection(snapshot([], [defaultProject(), testProject("second-project", "Второй")]));

    await renderList(path);

    expect(screen.getByRole("link", { name: "Доска задач" })).toHaveAttribute(
      "href",
      `/projects/${expected}/kanban`,
    );
  });

  it("uses the project of a new session opened from the sidebar", async () => {
    localStorage.setItem("codexnest.boardProject", "project");
    const api = mockConnection(
      snapshot([], [defaultProject(), testProject("second-project", "Второй")]),
    );
    await renderList("/settings");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Второй" }));
    expect(await screen.findByRole("heading", { name: "Новая задача" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Доска задач" })).toHaveAttribute(
      "href",
      "/projects/second-project/kanban",
    );
    expect(api.readKanban).not.toHaveBeenCalled();
  });

  it.each(["loading", "empty"])("omits the board link while projects are %s", async (status) => {
    localStorage.setItem("codexnest.boardProject", "project");
    mockConnection(status === "loading" ? null : snapshot([], []));

    await renderList("/settings");

    expect(screen.queryByRole("link", { name: "Доска задач" })).toBeNull();
    expect(screen.getByRole("button", { name: "Добавить проект" })).toBeEnabled();
  });

  it("keeps projects open or folded while their board icons remain available", async () => {
    mockConnection(
      snapshot([baseThread], [defaultProject(), testProject("second-project", "Второй")]),
    );
    const first = await renderList("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
    first.unmount();

    await renderList("/threads/newer");
    const nav = screen.getByRole("navigation", { name: "Задачи" });
    expect(within(nav).getByRole("button", { name: "Второй" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(nav).getByRole("button", { name: "Проект" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(within(nav).getByRole("link", { name: "Доска проекта Проект" })).toHaveAttribute(
      "href",
      "/projects/project/kanban",
    );
    expect(within(nav).getByRole("link", { name: "Доска проекта Второй" })).toHaveAttribute(
      "href",
      "/projects/second-project/kanban",
    );
  });

  it("marks the open board icon and lets only the board page load its tasks", async () => {
    const api = mockConnection(snapshot([baseThread]));
    renderApp("/projects/project/kanban");
    const nav = screen.getByRole("navigation", { name: "Задачи" });
    expect(within(nav).getByRole("link", { name: "Доска проекта Проект" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: baseThread.title })).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem("codexnest.boardProject")).toBe("project"));
    expect(api.readKanban).toHaveBeenCalledTimes(1);
  });

  it("opens the latest session from the desktop root route instead of redirecting to kanban", async () => {
    localStorage.setItem("codexnest.boardProject", "project");
    const api = mockConnection(snapshot([baseThread]));
    renderApp("/");
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Доска задач" })).not.toBeInTheDocument();
    expect(api.readKanban).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Доска задач" })).toHaveAttribute(
      "href",
      "/projects/project/kanban",
    );
  });

  it("keeps pinned read sessions above running sessions and removes them after unpinning", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const pinned = {
      ...baseThread,
      id: "pinned",
      title: "Закрепленная",
      pinned: true,
      state: "completed" as const,
      updatedAt: 1,
    };
    const running = { ...baseThread, state: "running" as const, updatedAt: 100 };
    const archived = { ...pinned, id: "archived", title: "Архивная", archived: true };
    mockConnection(snapshot([running, pinned, archived]));
    const view = renderApp("/threads/newer");
    const context = connection.mock.results.at(-1)!.value;
    const titles = () =>
      Array.from(
        view.container.querySelectorAll(
          ".active-session-list > .thread-branch > .thread-branch-row .thread-link-title, .active-pinned-sessions > .thread-branch > .thread-branch-row .thread-link-title",
        ),
      ).map((element) => element.textContent);

    expect(titles()).toEqual(["Закрепленная", running.title]);
    fireEvent.click(screen.getByLabelText("Действия с сессией «Закрепленная»"));
    expect(screen.getByRole("button", { name: "Открепить сессию «Закрепленная»" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    context.state.snapshot = snapshot([running, { ...pinned, pinned: false }, archived]);
    view.rerender(
      <MemoryRouter initialEntries={["/threads/newer"]} useTransitions={false}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(titles()).toEqual([running.title]);
  });

  it("collapses every pinned branch without hiding ordinary active sessions or navigating", async () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const pinned: ThreadSummary = {
      ...baseThread,
      id: "pinned",
      title: "Закрепленная",
      pinned: true,
      state: "completed",
    };
    const running: ThreadSummary = {
      ...pinned,
      id: "pinned-running",
      title: "Закрепленная в работе",
      state: "running",
    };
    const child: ThreadSummary = {
      ...baseThread,
      id: "child",
      title: "Дочерняя в работе",
      state: "running",
      relation: {
        kind: "subagent",
        sessionId: "child",
        parentThreadId: running.id,
        nickname: null,
        role: null,
      },
    };
    const ordinary: ThreadSummary = { ...baseThread, state: "running" };
    const api = mockConnection(
      snapshot([
        ordinary,
        pinned,
        running,
        child,
        { ...pinned, id: "archived", title: "Архивная", archived: true },
      ]),
    );
    await renderList("/threads/pinned-running");
    const toggle = screen.getByRole("button", { name: "Свернуть закрепленные (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("link", { name: /Закрепленная\s*Проект/ })).toHaveLength(1);
    expect(screen.queryByRole("link", { name: /Дочерняя в работе/ })).not.toBeInTheDocument();
    expandSidebarSubagents(/Закрепленная в работе/);
    expect(screen.getByRole("link", { name: /Дочерняя в работе/ })).toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName("Показать закрепленные (2)");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: /Закрепленная|Дочерняя/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: new RegExp(ordinary.title) })).toBeVisible();
    expect(screen.getByRole("heading", { name: running.title })).toBeVisible();
    expect(api.updateThread).not.toHaveBeenCalled();
    expect(api.markRead).not.toHaveBeenCalled();
    expect(manualNavigationIntent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Проекты" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Показать закрепленные (2)" })).toBeVisible();
    expect(screen.getByRole("link", { name: pinned.title })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Активные" }));
    expect(screen.getByRole("button", { name: "Показать закрепленные (2)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.click(screen.getByRole("button", { name: "Показать закрепленные (2)" }));
    expandSidebarSubagents(/Закрепленная в работе/);
    expect(screen.getByRole("link", { name: /Дочерняя в работе/ })).toBeVisible();
  });

  it("keeps new pins collapsed, updates the count and removes the empty group after unpinning", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const pinned: ThreadSummary = {
      ...baseThread,
      id: "pinned",
      title: "Закрепленная",
      pinned: true,
      state: "completed",
    };
    const running: ThreadSummary = { ...baseThread, state: "running" };
    mockConnection(snapshot([pinned, running]));
    const view = renderApp("/threads/newer");
    const context = connection.mock.results.at(-1)!.value;
    const update = (threads: ThreadSummary[]) => {
      context.state.snapshot = snapshot(threads);
      view.rerender(
        <MemoryRouter initialEntries={["/threads/newer"]} useTransitions={false}>
          <ThemedApp
            settings={{ baseUrl: "https://pi.local", token: "secret" }}
            onDisconnected={() => undefined}
          />
        </MemoryRouter>,
      );
    };
    fireEvent.click(screen.getByRole("button", { name: "Свернуть закрепленные (1)" }));
    update([pinned, { ...running, pinned: true }]);
    expect(screen.getByRole("button", { name: "Показать закрепленные (2)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("link", { name: new RegExp(running.title) })).not.toBeInTheDocument();
    expect(screen.queryByText("Нет активных сессий")).not.toBeInTheDocument();

    update([{ ...pinned, pinned: false }, running]);
    expect(screen.getByRole("button", { name: "Показать закрепленные (0)" })).toBeVisible();
    expect(screen.getAllByRole("link", { name: new RegExp(running.title) })).toHaveLength(1);
    expect(screen.queryByRole("link", { name: /Закрепленная/ })).not.toBeInTheDocument();
    update([pinned, running]);
    expect(screen.getByRole("button", { name: "Показать закрепленные (1)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it.each([false, true])(
    "opens and expands pins from Projects when collapsed was %s",
    (collapsed) => {
      localStorage.setItem(
        "codexnest.sidebarTree.v1:https%3A%2F%2Fpi.local",
        JSON.stringify({
          version: 1,
          collapsedProjectIds: [],
          pinnedGroupCollapsed: collapsed,
        }),
      );
      const api = mockConnection(snapshot([{ ...baseThread, pinned: true }]));
      renderApp("/threads/newer");
      const toggle = screen.getByRole("button", { name: "Показать закрепленные (1)" });
      expect(screen.getByRole("button", { name: "Проекты" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      fireEvent.click(toggle);
      expect(screen.getByRole("button", { name: "Активные" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("link", { name: new RegExp(baseThread.title) })).toBeVisible();
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(api.updateThread).not.toHaveBeenCalled();
      expect(api.markRead).not.toHaveBeenCalled();
      expect(manualNavigationIntent).not.toHaveBeenCalled();
    },
  );

  it("keeps the zero pin count visible and opens Active without toggling an empty group", () => {
    mockConnection(snapshot([baseThread]));
    renderApp("/threads/newer");
    const toggle = screen.getByRole("button", { name: "Показать закрепленные (0)" });
    expect(toggle).toHaveTextContent("0");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Активные" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("restores pinned collapse per server and preserves it when stale projects are pruned", async () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const storageKey = "codexnest.sidebarTree.v1:https%3A%2F%2Fpi.local";
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        collapsedProjectIds: ["missing-project"],
        pinnedGroupCollapsed: true,
      }),
    );
    mockConnection(snapshot([{ ...baseThread, pinned: true }]));
    const view = renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Показать закрепленные (1)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({
        version: 1,
        collapsedProjectIds: [],
        pinnedGroupCollapsed: true,
      }),
    );
    view.unmount();

    const otherServer = renderApp("/threads/newer", () => undefined, "https://other.local");
    expect(screen.getByRole("button", { name: "Свернуть закрепленные (1)" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    otherServer.unmount();
    const restored = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Показать закрепленные (1)" }));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(storageKey)!).pinnedGroupCollapsed).toBe(false),
    );
    restored.unmount();
    renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Свернуть закрепленные (1)" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("pages pinned project sessions before ordinary sessions", async () => {
    const pinned = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `pin-${index}`,
      title: `Закрепленная ${index}`,
      pinned: true,
      updatedAt: 10 - index,
    }));
    const normal = { ...baseThread, updatedAt: 100 };
    mockConnection(snapshot([normal, ...pinned]));
    const view = await renderList("/threads/newer");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const titles = () =>
      Array.from(sessions.querySelectorAll(".thread-link-title")).map(
        (element) => element.textContent,
      );

    expect(titles()).toEqual(pinned.slice(0, 5).map((thread) => thread.title));
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 2" }));
    expect(titles()).toEqual([...pinned.map((thread) => thread.title), normal.title]);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать меньше" }));
    expect(titles()).toEqual(pinned.slice(0, 5).map((thread) => thread.title));
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
    expect(sessions).not.toBeVisible();
  });

  it.each(["projects", "active"])(
    "pins from a %s row, applies the response and allows retry after failure",
    async (mode) => {
      localStorage.setItem("codexnest.sessionListMode", mode);
      const thread = { ...baseThread, state: "running" as const };
      const api = mockConnection(snapshot([thread]));
      const request = deferred<ThreadSummary>();
      api.updateThread.mockReturnValueOnce(request.promise);
      await renderList("/threads/newer");
      fireEvent.click(screen.getByLabelText(`Действия с сессией «${thread.title}»`));
      const pin = screen.getByRole("button", { name: `Закрепить сессию «${thread.title}»` });

      fireEvent.click(pin);
      fireEvent.click(pin);
      expect(pin).toBeDisabled();
      expect(api.updateThread).toHaveBeenCalledTimes(1);
      expect(api.updateThread).toHaveBeenCalledWith(thread.id, { pinned: true });
      request.reject(new Error("Сервер недоступен"));
      expect(await screen.findByRole("alert")).toHaveTextContent("Сервер недоступен");
      expect(pin).toBeEnabled();
      const updated = { ...thread, pinned: true };
      api.updateThread.mockResolvedValueOnce(updated);
      fireEvent.click(pin);
      await waitFor(() =>
        expect(api.dispatch).toHaveBeenCalledWith({ type: "thread", thread: updated }),
      );
      expect(screen.queryByText("Сервер недоступен")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: thread.title })).toBeInTheDocument();
      expect(manualNavigationIntent).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "creates from the clicked active row's project (child: %s)",
    async (isChild) => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const secondProject = testProject("second", "Второй");
      const source: ThreadSummary = {
        ...baseThread,
        id: "source",
        title: "Источник",
        state: "running",
        projectId: secondProject.id,
        relation: isChild
          ? {
              kind: "subagent",
              sessionId: "child",
              parentThreadId: baseThread.id,
              nickname: null,
              role: null,
            }
          : { kind: "session", sessionId: "source" },
      };
      const api = mockConnection(
        snapshot([{ ...baseThread, state: "running" }, source], [defaultProject(), secondProject]),
      );
      api.createProjectThread.mockReturnValue(new Promise(() => undefined));
      renderApp("/threads/newer");
      if (isChild) expandSidebarSubagents(new RegExp(baseThread.title));
      const row = screen
        .getByRole("link", { name: /Источник/ })
        .closest(".thread-branch-row") as HTMLElement;
      fireEvent.click(within(row).getByLabelText("Действия с сессией «Источник»"));
      if (isChild)
        expect(within(row).queryByRole("button", { name: /Закрепить/ })).not.toBeInTheDocument();
      fireEvent.click(
        within(row).getByRole("button", { name: "Создать новую сессию в проекте Второй" }),
      );
      expect(
        await screen.findByRole("heading", { level: 1, name: "Новая задача" }),
      ).toBeInTheDocument();
      expect(api.createProjectThread).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBeEnabled();
    },
  );

  it.each([null, "missing-project"])(
    "does not offer active row creation without an existing project (%s)",
    (projectId) => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      mockConnection(snapshot([{ ...baseThread, projectId, state: "running" }]));
      renderApp("/threads/newer");
      fireEvent.click(screen.getByLabelText(`Действия с сессией «${baseThread.title}»`));
      expect(
        screen.queryByRole("button", { name: /Создать новую сессию/ }),
      ).not.toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "opens actions without navigating and closes with Escape or outside click (touch: %s)",
    (touch) => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      mockConnection(snapshot([{ ...baseThread, state: "running" }]));
      if (touch) mockMobileViewport();
      renderApp("/threads/newer");
      const trigger = screen.getByLabelText(`Действия с сессией «${baseThread.title}»`);
      const menu = trigger.closest("details")!;
      expect(menu).not.toHaveAttribute("open");
      fireEvent.click(trigger);
      expect(menu).toHaveAttribute("open");
      expect(within(menu).getByRole("button", { name: /Создать новую сессию/ })).toBeVisible();
      fireEvent.keyDown(within(menu).getByRole("button", { name: /Закрепить сессию/ }), {
        key: "Escape",
      });
      expect(menu).not.toHaveAttribute("open");
      expect(trigger).toHaveFocus();
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("heading", { name: baseThread.title }));
      expect(menu).not.toHaveAttribute("open");
      expect(manualNavigationIntent).not.toHaveBeenCalled();
    },
  );

  it("keeps actions mounted until a touch click when blur has no related target", async () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const thread = { ...baseThread, state: "running" as const };
    const api = mockConnection(snapshot([thread]));
    mockMobileViewport();
    renderApp("/threads/newer");

    const trigger = screen.getByLabelText(`Действия с сессией «${thread.title}»`);
    const menu = trigger.closest("details")!;
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    const create = within(menu).getByRole("button", { name: /Создать новую сессию/ });
    const pin = within(menu).getByRole("button", { name: /Закрепить сессию/ });
    expect(create).toHaveFocus();

    fireEvent.pointerDown(pin, { pointerType: "touch" });
    fireEvent.blur(create, { relatedTarget: null });
    expect(menu).toHaveAttribute("open");
    expect(pin).toBeVisible();
    fireEvent.click(pin);

    await waitFor(() => expect(api.updateThread).toHaveBeenCalledWith(thread.id, { pinned: true }));
  });

  it("requires a second touch action click to finish and keeps the pinned session visible", async () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const thread = { ...baseThread, state: "completed" as const, unread: true, pinned: true };
    const api = mockConnection(snapshot([thread]));
    mockMobileViewport();
    renderApp("/threads/newer");
    const trigger = screen.getByLabelText(`Действия с сессией «${thread.title}»`);
    const menu = trigger.closest("details")!;
    fireEvent.click(trigger);
    const finish = within(menu).getByRole("button", { name: `Закончить сессию «${thread.title}»` });
    fireEvent.click(finish);
    fireEvent.mouseLeave(menu.closest(".thread-branch-row")!);
    expect(finish).toHaveAccessibleName(
      `Нажмите ещё раз, чтобы закончить сессию «${thread.title}»`,
    );
    expect(api.markRead).not.toHaveBeenCalled();
    fireEvent.click(finish);
    expect(api.markRead).toHaveBeenCalledExactlyOnceWith(thread.id, {
      observedUpdatedAt: thread.updatedAt,
    });
    await waitFor(() => expect(menu).not.toHaveAttribute("open"));
    expect(screen.getByRole("link", { name: new RegExp(thread.title) })).toBeInTheDocument();
    expect(api.updateThread).not.toHaveBeenCalled();
  });

  describe("active list exit animation", () => {
    const finished = {
      ...baseThread,
      id: "finished",
      title: "Готовая сессия",
      state: "completed" as const,
      unread: true,
      updatedAt: 123,
    };
    const running = {
      ...baseThread,
      id: "running",
      title: "Выполняется",
      state: "running" as const,
    };

    function openActiveList(threads: ThreadSummary[]) {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const api = mockConnection(snapshot(threads));
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      const update = (next: ThreadSummary[]) => {
        context.state.snapshot = snapshot(next);
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      };
      return { api, update };
    }

    function endAnimation(element: Element, animationName: string) {
      const event = new Event("animationend", { bubbles: true });
      Object.defineProperty(event, "animationName", { value: animationName });
      act(() => {
        element.dispatchEvent(event);
      });
    }

    it("keeps a finished session in place while it dissolves and removes it when the slot closes", () => {
      const { update } = openActiveList([finished, running]);

      update([{ ...finished, unread: false }, running]);

      const branch = screen.getByText("Готовая сессия").closest(".thread-branch")!;
      expect(branch).toHaveClass("leaving");
      expect(branch.querySelector(".status")).toHaveClass("status-completed-unread");

      endAnimation(branch.querySelector(".thread-branch-row")!, "thread-leave-dissolve");
      expect(screen.getByText("Готовая сессия")).toBeInTheDocument();

      endAnimation(branch, "thread-leave-collapse");
      expect(screen.queryByText("Готовая сессия")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: /Выполняется/ })).toBeInTheDocument();
    });

    it("removes a dissolving session even when the animation never reports its end", () => {
      vi.useFakeTimers();
      try {
        const { update } = openActiveList([finished, running]);
        update([{ ...finished, unread: false }, running]);
        expect(screen.getByText("Готовая сессия")).toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(1_300);
        });
        expect(screen.queryByText("Готовая сессия")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("removes a finished session at once when the user prefers reduced motion", () => {
      vi.mocked(window.matchMedia).mockImplementation(
        (query) =>
          ({
            matches: query.includes("prefers-reduced-motion"),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
      const { update } = openActiveList([finished, running]);

      update([{ ...finished, unread: false }, running]);

      expect(screen.queryByText("Готовая сессия")).not.toBeInTheDocument();
    });

    it("does not animate sessions that leave the list for another reason", () => {
      const { update } = openActiveList([finished, running]);

      update([{ ...finished, archived: true }, running]);

      expect(screen.queryByText("Готовая сессия")).not.toBeInTheDocument();
    });

    it("keeps the actions of a dissolving row open instead of reflowing its title", async () => {
      const { api } = openActiveList([finished, running]);

      fireEvent.click(screen.getByLabelText("Действия с сессией «Готовая сессия»"));
      const finish = screen.getByRole("button", { name: "Закончить сессию «Готовая сессия»" });
      fireEvent.click(finish);
      fireEvent.click(finish);

      await waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(finish).toBeEnabled());
      expect(finish.closest("details")).toHaveAttribute("open");
    });

    it("dissolves and removes a parent with finished worker children after cascading thread.upserted events", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const lead: ThreadSummary = {
        ...baseThread,
        id: "team-lead",
        title: "Релиз клиента",
        state: "completed",
        unread: true,
        updatedAt: 200,
        workerSession: { name: "Тимлид" },
      };
      const child: ThreadSummary = {
        ...baseThread,
        id: "team-child",
        title: "Доработка сайдбара",
        state: "completed",
        unread: true,
        updatedAt: 210,
        workerSession: { name: "Фронтенд", parentThreadId: lead.id },
      };
      const grandchild: ThreadSummary = {
        ...baseThread,
        id: "team-grandchild",
        title: "Проверка сборки",
        state: "completed",
        unread: true,
        updatedAt: 220,
        workerSession: { name: "Контролёр", parentThreadId: child.id },
      };
      const instanceId = "finish-cascade-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([lead, child, grandchild, running]), instanceId },
      });
      const api = mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      fireEvent.click(screen.getByLabelText("Действия с сессией «Релиз клиента»"));
      const finishButton = screen.getByRole("button", {
        name: "Закончить сессию «Релиз клиента»",
      });
      fireEvent.click(finishButton);
      fireEvent.click(finishButton);
      await waitFor(() =>
        expect(api.markRead).toHaveBeenCalledExactlyOnceWith(lead.id, { observedUpdatedAt: 200 }),
      );

      receive({ type: "thread.upserted", thread: { ...grandchild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...child, unread: false } });
      expect(screen.getByText("Релиз клиента").closest(".thread-branch")).not.toHaveClass(
        "leaving",
      );

      receive({ type: "thread.upserted", thread: { ...lead, unread: false } });
      const branch = screen.getByText("Релиз клиента").closest(".thread-branch")!;
      expect(branch).toHaveClass("leaving");
      endAnimation(branch, "thread-leave-collapse");
      expect(screen.queryByText("Релиз клиента")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: /Выполняется/ })).toBeInTheDocument();
    });

    it("lets the user finish a read parent that still has finishable children and cancels leaving if a child becomes active again", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const grayLead: ThreadSummary = {
        ...baseThread,
        id: "gray-lead",
        title: "Серый тимлид",
        state: "completed",
        unread: false,
        updatedAt: 300,
        workerSession: { name: "Тимлид" },
      };
      const unreadChild: ThreadSummary = {
        ...baseThread,
        id: "unread-child",
        title: "Завершённый работник",
        state: "completed",
        unread: true,
        updatedAt: 310,
        workerSession: { name: "Бэкенд", parentThreadId: grayLead.id },
      };
      const instanceId = "finish-gray-parent-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([grayLead, unreadChild, running]), instanceId },
      });
      const api = mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      const leadLink = screen.getByRole("link", { name: /Серый тимлид/ });
      expect(leadLink).toHaveClass("finishable");
      fireEvent.click(screen.getByLabelText("Действия с сессией «Серый тимлид»"));
      const finishButton = screen.getByRole("button", {
        name: "Закончить сессию «Серый тимлид»",
      });
      fireEvent.click(finishButton);
      fireEvent.click(finishButton);
      await waitFor(() =>
        expect(api.markRead).toHaveBeenCalledExactlyOnceWith(grayLead.id, {
          observedUpdatedAt: 300,
        }),
      );

      receive({ type: "thread.upserted", thread: { ...unreadChild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...grayLead, unread: false } });

      const branch = screen.getByText("Серый тимлид").closest<HTMLElement>(".thread-branch")!;
      expect(branch).toHaveClass("leaving");
      expect(
        within(branch).getByRole("button", { name: "Закончить сессию «Серый тимлид»" }),
      ).toBeInTheDocument();

      // If a child wakes up mid-dissolve, the parent cancels leaving and stays active.
      receive({
        type: "thread.upserted",
        thread: { ...unreadChild, state: "running", unread: false },
      });
      expect(screen.getByText("Серый тимлид").closest(".thread-branch")).not.toHaveClass("leaving");

      // Once that child finishes and is marked read, the parent dissolves cleanly and leaves Active.
      receive({
        type: "thread.upserted",
        thread: { ...unreadChild, state: "completed", unread: true },
      });
      receive({
        type: "thread.upserted",
        thread: { ...unreadChild, state: "completed", unread: false },
      });
      const dissolvingAgain = screen.getByText("Серый тимлид").closest(".thread-branch")!;
      expect(dissolvingAgain).toHaveClass("leaving");
      endAnimation(dissolvingAgain, "thread-leave-collapse");
      expect(screen.queryByText("Серый тимлид")).not.toBeInTheDocument();
    });

    it("keeps a parent in Active with a blue running marker while another descendant is still running", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const lead: ThreadSummary = {
        ...baseThread,
        id: "mixed-lead",
        title: "Координация задачи",
        state: "completed",
        unread: true,
        updatedAt: 400,
        workerSession: { name: "Тимлид" },
      };
      const doneChild: ThreadSummary = {
        ...baseThread,
        id: "done-child",
        title: "Готовый бэкенд",
        state: "completed",
        unread: true,
        updatedAt: 410,
        workerSession: { name: "Бэкенд", parentThreadId: lead.id },
      };
      const runningChild: ThreadSummary = {
        ...baseThread,
        id: "running-child",
        title: "Активный фронтенд",
        state: "running",
        unread: false,
        updatedAt: 420,
        workerSession: { name: "Фронтенд", parentThreadId: lead.id },
      };
      const instanceId = "mixed-descendants-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([lead, doneChild, runningChild, running]), instanceId },
      });
      mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      // Finish the parent and its already-completed child while runningChild is still working.
      receive({ type: "thread.upserted", thread: { ...doneChild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...lead, unread: false } });

      const leadLink = screen.getByRole("link", { name: /Координация задачи/ });
      expect(leadLink).toBeInTheDocument();
      expect(leadLink.closest(".thread-branch")).not.toHaveClass("leaving");
      expect(leadLink.querySelector(".status")).toHaveClass("status-running");
      expect(leadLink).not.toHaveClass("finishable");

      // After the running descendant completes and is marked read, the parent leaves Active.
      receive({
        type: "thread.upserted",
        thread: { ...runningChild, state: "completed", unread: true },
      });
      expect(leadLink.querySelector(".status")).not.toHaveClass("status-running");
      expect(leadLink).toHaveClass("finishable");

      receive({
        type: "thread.upserted",
        thread: { ...runningChild, state: "completed", unread: false },
      });
      const branch = screen.getByText("Координация задачи").closest(".thread-branch")!;
      expect(branch).toHaveClass("leaving");
      endAnimation(branch, "thread-leave-collapse");
      expect(screen.queryByText("Координация задачи")).not.toBeInTheDocument();
    });

    it("does not mark a read parent finishable when only a pinned child is unread", async () => {
      const lead: ThreadSummary = {
        ...baseThread,
        id: "lead-with-pinned-child",
        title: "Родитель без завершаемых",
        state: "completed",
        unread: false,
        updatedAt: 500,
        workerSession: { name: "Тимлид" },
      };
      const pinnedChild: ThreadSummary = {
        ...baseThread,
        id: "pinned-child",
        title: "Закреплённый потомок",
        state: "completed",
        unread: true,
        pinned: true,
        updatedAt: 510,
        workerSession: { name: "Бэкенд", parentThreadId: lead.id },
      };
      mockConnection(snapshot([lead, pinnedChild, running]));
      await renderList("/threads/running");

      const leadLink = screen.getByRole("link", { name: /Родитель без завершаемых/ });
      expect(leadLink).not.toHaveClass("finishable");
      fireEvent.click(screen.getByLabelText("Действия с сессией «Родитель без завершаемых»"));
      expect(
        screen.queryByRole("button", { name: "Закончить сессию «Родитель без завершаемых»" }),
      ).toBeNull();
    });

    it("closes the actions menu and keeps a pinned parent out of leaving after finishing its children", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const pinnedLead: ThreadSummary = {
        ...baseThread,
        id: "pinned-lead",
        title: "Закреплённый родитель",
        state: "completed",
        unread: false,
        pinned: true,
        updatedAt: 520,
        workerSession: { name: "Тимлид" },
      };
      const child: ThreadSummary = {
        ...baseThread,
        id: "pinned-lead-child",
        title: "Завершаемый потомок",
        state: "completed",
        unread: true,
        updatedAt: 530,
        workerSession: { name: "Бэкенд", parentThreadId: pinnedLead.id },
      };
      const instanceId = "pinned-parent-finish-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([pinnedLead, child, running]), instanceId },
      });
      const api = mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      const trigger = screen.getByLabelText("Действия с сессией «Закреплённый родитель»");
      const menu = trigger.closest("details")!;
      fireEvent.click(trigger);
      const finishButton = screen.getByRole("button", {
        name: "Закончить сессию «Закреплённый родитель»",
      });
      fireEvent.click(finishButton);
      fireEvent.click(finishButton);
      await waitFor(() =>
        expect(api.markRead).toHaveBeenCalledExactlyOnceWith(pinnedLead.id, {
          observedUpdatedAt: 520,
        }),
      );

      receive({ type: "thread.upserted", thread: { ...child, unread: false } });
      await waitFor(() => expect(menu).not.toHaveAttribute("open"));
      expect(document.activeElement).toBe(trigger);
      const branch = screen.getByText("Закреплённый родитель").closest(".thread-branch")!;
      expect(branch).not.toHaveClass("leaving");
      expect(screen.getByRole("link", { name: /Закреплённый родитель/ })).not.toHaveClass(
        "finishable",
      );
    });

    it("marks non-teamLead sessions and worker chains finishable when a native subagent is unread", async () => {
      const plainParent: ThreadSummary = {
        ...baseThread,
        id: "plain-parent",
        title: "Обычный родитель",
        state: "completed",
        unread: false,
        updatedAt: 600,
      };
      const plainSubagent: ThreadSummary = {
        ...baseThread,
        id: "plain-subagent",
        title: "Нативный субагент",
        state: "completed",
        unread: true,
        updatedAt: 610,
        relation: {
          kind: "subagent",
          sessionId: "plain-subagent-session",
          parentThreadId: plainParent.id,
          nickname: "research",
          role: "worker",
        },
      };
      const workerRoot: ThreadSummary = {
        ...baseThread,
        id: "worker-root",
        title: "Корневой работник",
        state: "idle",
        unread: false,
        updatedAt: 620,
        workerSession: { name: "Тимлид" },
      };
      const workerMid: ThreadSummary = {
        ...baseThread,
        id: "worker-mid",
        title: "Средний работник",
        state: "completed",
        unread: false,
        updatedAt: 630,
        workerSession: { name: "Фронтенд", parentThreadId: workerRoot.id },
      };
      const nestedSubagent: ThreadSummary = {
        ...baseThread,
        id: "nested-subagent",
        title: "Вложенный субагент",
        state: "failed",
        unread: true,
        updatedAt: 640,
        relation: {
          kind: "subagent",
          sessionId: "nested-subagent-session",
          parentThreadId: workerMid.id,
          nickname: "checker",
          role: "worker",
        },
      };
      mockConnection(
        snapshot([plainParent, plainSubagent, workerRoot, workerMid, nestedSubagent, running]),
      );
      await renderList("/threads/running");

      expect(screen.getByRole("link", { name: /Обычный родитель/ })).toHaveClass("finishable");
      expect(screen.getByRole("link", { name: /Корневой работник/ })).toHaveClass("finishable");

      fireEvent.click(screen.getByLabelText("Действия с сессией «Обычный родитель»"));
      expect(
        screen.getByRole("button", { name: "Закончить сессию «Обычный родитель»" }),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByLabelText("Действия с сессией «Корневой работник»"));
      expect(
        screen.getByRole("button", { name: "Закончить сессию «Корневой работник»" }),
      ).toBeInTheDocument();
    });

    it("closes the actions menu and restores focus to summary when finishing a parent with mixed running and completed children", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const lead: ThreadSummary = {
        ...baseThread,
        id: "mixed-focus-lead",
        title: "Смешанная команда",
        state: "completed",
        unread: true,
        updatedAt: 700,
        workerSession: { name: "Тимлид" },
      };
      const doneChild: ThreadSummary = {
        ...baseThread,
        id: "mixed-done-child",
        title: "Завершённый бэкенд",
        state: "completed",
        unread: true,
        updatedAt: 710,
        workerSession: { name: "Бэкенд", parentThreadId: lead.id },
      };
      const runningChild: ThreadSummary = {
        ...baseThread,
        id: "mixed-running-child",
        title: "Работающий фронтенд",
        state: "running",
        unread: false,
        updatedAt: 720,
        workerSession: { name: "Фронтенд", parentThreadId: lead.id },
      };
      const instanceId = "mixed-menu-close-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([lead, doneChild, runningChild, running]), instanceId },
      });
      const api = mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      const trigger = screen.getByLabelText("Действия с сессией «Смешанная команда»");
      const menu = trigger.closest("details")!;
      fireEvent.click(trigger);
      const finishButton = screen.getByRole("button", {
        name: "Закончить сессию «Смешанная команда»",
      });
      finishButton.focus();
      fireEvent.click(finishButton);
      fireEvent.click(finishButton);
      await waitFor(() =>
        expect(api.markRead).toHaveBeenCalledExactlyOnceWith(lead.id, { observedUpdatedAt: 700 }),
      );

      receive({ type: "thread.upserted", thread: { ...doneChild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...lead, unread: false } });

      await waitFor(() => expect(menu).not.toHaveAttribute("open"));
      expect(document.activeElement).toBe(trigger);
      const branch = screen.getByText("Смешанная команда").closest(".thread-branch")!;
      expect(branch).not.toHaveClass("leaving");
      expect(branch.querySelector(".status")).toHaveClass("status-running");
    });

    it.each(["failed", "interrupted"] as const)(
      "keeps the finish button mounted between child and parent updates and during leaving for a %s unread parent",
      async (parentState) => {
        localStorage.setItem("codexnest.sessionListMode", "active");
        const lead: ThreadSummary = {
          ...baseThread,
          id: `${parentState}-lead`,
          title: `Родитель ${parentState}`,
          state: parentState,
          unread: true,
          updatedAt: 800,
          workerSession: { name: "Тимлид" },
        };
        const child: ThreadSummary = {
          ...baseThread,
          id: `${parentState}-child`,
          title: "Завершённый работник",
          state: "completed",
          unread: true,
          updatedAt: 810,
          workerSession: { name: "Бэкенд", parentThreadId: lead.id },
        };
        const instanceId = `finish-${parentState}-test`;
        let clientState = clientReducer(initialState, {
          type: "snapshot",
          snapshot: { ...snapshot([lead, child, running]), instanceId },
        });
        const api = mockConnection(clientState.snapshot);
        const view = renderApp("/threads/running");
        const context = connection.mock.results.at(-1)!.value;
        function receive(event: ServerEvent) {
          const { sequence } = clientState.snapshot!;
          clientState = clientReducer(clientState, {
            type: "event",
            version: { instanceId, sequence: sequence + 1 },
            event,
          });
          context.state.snapshot = clientState.snapshot;
          view.rerender(
            <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
              <ThemedApp
                settings={{ baseUrl: "https://pi.local", token: "secret" }}
                onDisconnected={() => undefined}
              />
            </MemoryRouter>,
          );
        }

        fireEvent.click(screen.getByLabelText(`Действия с сессией «Родитель ${parentState}»`));
        const finishButton = screen.getByRole("button", {
          name: `Закончить сессию «Родитель ${parentState}»`,
        });
        fireEvent.click(finishButton);
        fireEvent.click(finishButton);
        await waitFor(() =>
          expect(api.markRead).toHaveBeenCalledExactlyOnceWith(lead.id, { observedUpdatedAt: 800 }),
        );

        // Intermediate frame after child is marked read, before parent's own thread.upserted arrives.
        receive({ type: "thread.upserted", thread: { ...child, unread: false } });
        const intermediateBranch = screen
          .getByText(`Родитель ${parentState}`)
          .closest<HTMLElement>(".thread-branch")!;
        expect(intermediateBranch).not.toHaveClass("leaving");
        expect(intermediateBranch.querySelector(".thread-finish-action")).toBeInTheDocument();

        // Parent's own thread.upserted enters leaving with the finish button and subagent badge preserved.
        receive({ type: "thread.upserted", thread: { ...lead, unread: false } });
        const leavingBranch = screen
          .getByText(`Родитель ${parentState}`)
          .closest<HTMLElement>(".thread-branch")!;
        expect(leavingBranch).toHaveClass("leaving");
        expect(leavingBranch.querySelector(".thread-finish-action")).toBeInTheDocument();
        expect(leavingBranch.querySelector(".thread-subagent-count")).toHaveTextContent("1");

        endAnimation(leavingBranch, "thread-leave-collapse");
        expect(screen.queryByText(`Родитель ${parentState}`)).not.toBeInTheDocument();
      },
    );

    it("preserves .thread-subagent-count while a parent with active children dissolves", async () => {
      localStorage.setItem("codexnest.sessionListMode", "active");
      const lead: ThreadSummary = {
        ...baseThread,
        id: "count-lead",
        title: "Родитель со счётчиком",
        state: "completed",
        unread: true,
        updatedAt: 900,
        workerSession: { name: "Тимлид" },
      };
      const firstChild: ThreadSummary = {
        ...baseThread,
        id: "count-child-1",
        title: "Работник 1",
        state: "completed",
        unread: true,
        updatedAt: 910,
        workerSession: { name: "Бэкенд", parentThreadId: lead.id },
      };
      const secondChild: ThreadSummary = {
        ...baseThread,
        id: "count-child-2",
        title: "Работник 2",
        state: "completed",
        unread: true,
        updatedAt: 920,
        workerSession: { name: "Фронтенд", parentThreadId: lead.id },
      };
      const instanceId = "preserve-subagent-count-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([lead, firstChild, secondChild, running]), instanceId },
      });
      mockConnection(clientState.snapshot);
      const view = renderApp("/threads/running");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      const initialBranch = screen
        .getByText("Родитель со счётчиком")
        .closest<HTMLElement>(".thread-branch")!;
      expect(initialBranch.querySelector(".thread-subagent-count")).toHaveTextContent("2");

      receive({ type: "thread.upserted", thread: { ...firstChild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...secondChild, unread: false } });
      receive({ type: "thread.upserted", thread: { ...lead, unread: false } });

      const leavingBranch = screen
        .getByText("Родитель со счётчиком")
        .closest<HTMLElement>(".thread-branch")!;
      expect(leavingBranch).toHaveClass("leaving");
      expect(leavingBranch.querySelector(".thread-subagent-count")).toBeInTheDocument();

      endAnimation(leavingBranch, "thread-leave-collapse");
      expect(screen.queryByText("Родитель со счётчиком")).not.toBeInTheDocument();
    });
  });

  it("shows the entire cross-project active feed in recency order", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const secondProject = testProject("second-project", "Второй");
    const threads = (
      [
        {
          ...baseThread,
          id: "attention-newest",
          title: "Внимание 100",
          projectId: null,
          state: "needsAttention",
          updatedAt: 100,
        },
        {
          ...baseThread,
          id: "unread-missing-project",
          title: "Результат 90",
          projectId: "missing-project",
          state: "completed",
          unread: true,
          updatedAt: 90,
        },
        {
          ...baseThread,
          id: "failed-unread",
          title: "Ошибка 85",
          state: "failed",
          unread: true,
          updatedAt: 85,
        },
        {
          ...baseThread,
          id: "attention-80",
          title: "Внимание 80",
          state: "needsAttention",
          updatedAt: 80,
        },
        {
          ...baseThread,
          id: "attention-70",
          title: "Внимание 70",
          projectId: secondProject.id,
          state: "needsAttention",
          updatedAt: 70,
        },
        {
          ...baseThread,
          id: "interrupted-unread",
          title: "Прервана 65",
          state: "interrupted",
          unread: true,
          updatedAt: 65,
        },
        {
          ...baseThread,
          id: "attention-60",
          title: "Внимание 60",
          state: "needsAttention",
          updatedAt: 60,
        },
        {
          ...baseThread,
          id: "running",
          title: "Запущена 30",
          projectId: secondProject.id,
          state: "running",
          updatedAt: 30,
        },
        {
          ...baseThread,
          id: "queued-message",
          title: "Очередь 10",
          state: "idle",
          queuedMessageCount: 1,
          updatedAt: 10,
        },
      ] satisfies ThreadSummary[]
    ).map((thread): ThreadSummary => ({
      ...thread,
      relation: { kind: "session", sessionId: `${thread.id}-session` },
    }));
    const runningChild: ThreadSummary = {
      ...baseThread,
      id: "running-child",
      title: "Дочерняя активность 110",
      projectId: secondProject.id,
      state: "running",
      updatedAt: 110,
      relation: {
        kind: "subagent",
        sessionId: "running-child-session",
        parentThreadId: "running",
        nickname: null,
        role: null,
      },
    };
    mockConnection(snapshot([...threads, runningChild], [defaultProject(), secondProject]));

    const view = renderApp("/threads/running");
    const activeList = view.container.querySelector(".active-session-list") as HTMLElement;
    expect(activeList.querySelectorAll(":scope > .thread-branch")).toHaveLength(9);
    const rootTitles = Array.from(
      activeList.querySelectorAll(
        ":scope > .thread-branch > .thread-branch-row .thread-link-title",
      ),
    ).map((element) => element.textContent);
    const projectLabels = Array.from(
      activeList.querySelectorAll(
        ":scope > .thread-branch > .thread-branch-row .thread-link-project",
      ),
    ).map((element) => element.textContent);

    expect(rootTitles).toEqual([
      "Запущена 30",
      "Внимание 100",
      "Результат 90",
      "Ошибка 85",
      "Внимание 80",
      "Внимание 70",
      "Прервана 65",
      "Внимание 60",
      "Очередь 10",
    ]);
    expect(projectLabels).toEqual([
      "Второй",
      "Без проекта",
      "Без проекта",
      "Проект",
      "Проект",
      "Второй",
      "Проект",
      "Проект",
      "Проект",
    ]);
    expect(activeList.querySelectorAll(":scope > .thread-branch")).toHaveLength(9);
    expect(
      within(activeList).queryByRole("button", { name: /Показать ещё|Показать меньше/ }),
    ).toBeNull();
  });

  describe("active list previous sessions", () => {
    function openActiveWithUpdater(threads: ThreadSummary[], projects = [defaultProject()]) {
      localStorage.setItem("codexnest.sessionListMode", "active");
      mockConnection(snapshot(threads, projects));
      const initialRoute = threads[0] ? `/threads/${threads[0].id}` : "/";
      const view = renderApp(initialRoute);
      const context = connection.mock.results.at(-1)!.value;
      const update = (next: ThreadSummary[]) => {
        context.state.snapshot = snapshot(next, projects);
        view.rerender(
          <MemoryRouter initialEntries={[initialRoute]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      };
      return { view, update };
    }

    function endAnimation(element: Element, animationName: string) {
      const event = new Event("animationend", { bubbles: true });
      Object.defineProperty(event, "animationName", { value: animationName });
      act(() => {
        element.dispatchEvent(event);
      });
    }

    it("hides previous sessions by default and shows the toggle at the bottom even when no active sessions exist", () => {
      const finished: ThreadSummary = {
        ...baseThread,
        id: "finished-only",
        title: "Законченная задача",
        state: "completed",
        unread: false,
        updatedAt: 50,
      };
      const { view } = openActiveWithUpdater([finished]);
      const activeList = view.container.querySelector(".active-session-list") as HTMLElement;

      expect(within(activeList).getByText("Нет активных сессий")).toBeInTheDocument();
      const toggle = within(activeList).getByRole("button", { name: "Показать предыдущие" });
      expect(toggle).toHaveClass("active-previous-toggle");
      expect(toggle).not.toHaveClass("show-more");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveAttribute("aria-controls", "active-previous-sessions");
      expect(activeList.querySelector("#active-previous-sessions")).toBeNull();
      expect(screen.queryByRole("link", { name: /Законченная задача/ })).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(toggle).toHaveTextContent("Скрыть предыдущие");
      const previousList = activeList.querySelector("#active-previous-sessions") as HTMLElement;
      expect(previousList).toBeInTheDocument();
      expect(
        within(previousList).getByRole("link", { name: /Законченная задача/ }),
      ).toBeInTheDocument();
    });

    it("does not render the toggle when there are no previous sessions", () => {
      const running: ThreadSummary = {
        ...baseThread,
        id: "running-only",
        title: "Активная задача",
        state: "running",
      };
      openActiveWithUpdater([running]);
      expect(
        screen.queryByRole("button", { name: /Показать предыдущие|Скрыть предыдущие/ }),
      ).not.toBeInTheDocument();
    });

    it("reveals finished non-archived sessions in chronological order with project labels, no duplicates, and expandable descendants", () => {
      const secondProject = { ...defaultProject(), id: "project-2", displayName: "Второй" };
      const threads: ThreadSummary[] = [
        {
          ...baseThread,
          id: "active-running",
          title: "Активная",
          state: "running",
          updatedAt: 100,
        },
        {
          ...baseThread,
          id: "pinned-finished",
          title: "Закреплённая законченная",
          state: "completed",
          unread: false,
          pinned: true,
          updatedAt: 95,
        },
        {
          ...baseThread,
          id: "archived-finished",
          title: "Архивная законченная",
          state: "completed",
          unread: false,
          archived: true,
          updatedAt: 90,
        },
        {
          ...baseThread,
          id: "prev-failed",
          title: "Прочитанная ошибка 80",
          projectId: secondProject.id,
          state: "failed",
          unread: false,
          updatedAt: 80,
        },
        {
          ...baseThread,
          id: "prev-completed",
          title: "Автозавершённая 60",
          projectId: null,
          state: "completed",
          unread: false,
          updatedAt: 60,
        },
        {
          ...baseThread,
          id: "prev-interrupted",
          title: "Прерванная 70",
          projectId: defaultProject().id,
          state: "interrupted",
          unread: false,
          updatedAt: 70,
        },
        {
          ...baseThread,
          id: "prev-idle",
          title: "Старая idle 40",
          projectId: defaultProject().id,
          state: "idle",
          unread: false,
          updatedAt: 40,
        },
        {
          ...baseThread,
          id: "prev-child",
          title: "Завершённый субагент",
          projectId: defaultProject().id,
          state: "completed",
          unread: false,
          updatedAt: 65,
          relation: {
            kind: "subagent",
            sessionId: "prev-child-session",
            parentThreadId: "prev-completed",
            nickname: "Рецензент",
            role: null,
          },
        },
      ];

      const { view } = openActiveWithUpdater(threads, [defaultProject(), secondProject]);
      const activeList = view.container.querySelector(".active-session-list") as HTMLElement;

      fireEvent.click(within(activeList).getByRole("button", { name: "Показать предыдущие" }));

      const previousList = activeList.querySelector("#active-previous-sessions") as HTMLElement;
      const titles = Array.from(
        previousList.querySelectorAll(
          ":scope > .thread-branch > .thread-branch-row .thread-link-title",
        ),
      ).map((element) => element.textContent);
      const projects = Array.from(
        previousList.querySelectorAll(
          ":scope > .thread-branch > .thread-branch-row .thread-link-project",
        ),
      ).map((element) => element.textContent);

      // prev-completed has a child updatedAt 65 so sortThreadBranchesByActivity places it after 70 and before 40.
      expect(titles).toEqual([
        "Прочитанная ошибка 80",
        "Прерванная 70",
        "Автозавершённая 60",
        "Старая idle 40",
      ]);
      expect(projects).toEqual(["Второй", "Проект", "Без проекта", "Проект"]);

      expect(within(previousList).queryByText("Активная")).not.toBeInTheDocument();
      expect(within(previousList).queryByText("Закреплённая законченная")).not.toBeInTheDocument();
      expect(within(previousList).queryByText("Архивная законченная")).not.toBeInTheDocument();

      // Expanding descendants of a previous session shows all finished children.
      expandSidebarSubagents(/Автозавершённая 60/);
      expect(
        within(previousList).getByRole("link", { name: /Рецензент · Завершённый субагент/ }),
      ).toBeInTheDocument();
    });

    it("paginates previous sessions in batches of 15 and resets the limit when collapsed", () => {
      const threads: ThreadSummary[] = Array.from({ length: 32 }, (_, index) => ({
        ...baseThread,
        id: `prev-${index}`,
        title: `Прошлая ${index + 1}`,
        state: "completed" as const,
        unread: false,
        updatedAt: 1000 - index,
      }));

      const { view } = openActiveWithUpdater(threads);
      const activeList = view.container.querySelector(".active-session-list") as HTMLElement;
      const toggle = within(activeList).getByRole("button", { name: "Показать предыдущие" });

      fireEvent.click(toggle);
      const getPreviousList = () =>
        activeList.querySelector("#active-previous-sessions") as HTMLElement;
      const countRows = () => getPreviousList().querySelectorAll(":scope > .thread-branch").length;

      expect(countRows()).toBe(15);
      fireEvent.click(within(getPreviousList()).getByRole("button", { name: "Показать ещё 15" }));
      expect(countRows()).toBe(30);
      fireEvent.click(within(getPreviousList()).getByRole("button", { name: "Показать ещё 2" }));
      expect(countRows()).toBe(32);
      expect(
        within(getPreviousList()).queryByRole("button", { name: /Показать ещё/ }),
      ).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveTextContent("Показать предыдущие");
      expect(activeList.querySelector("#active-previous-sessions")).toBeNull();

      // Re-expanding starts again from the initial 15-item page.
      fireEvent.click(toggle);
      expect(countRows()).toBe(15);
      expect(
        within(getPreviousList()).getByRole("button", { name: "Показать ещё 15" }),
      ).toBeInTheDocument();
    });

    it("moves a previous session back to Active without duplicates when it becomes running", () => {
      const prevA: ThreadSummary = {
        ...baseThread,
        id: "prev-a",
        title: "Прошлая А",
        state: "completed",
        unread: false,
        updatedAt: 100,
      };
      const prevB: ThreadSummary = {
        ...baseThread,
        id: "prev-b",
        title: "Прошлая Б",
        state: "completed",
        unread: false,
        updatedAt: 50,
      };

      const { view, update } = openActiveWithUpdater([prevA, prevB]);
      const activeList = view.container.querySelector(".active-session-list") as HTMLElement;

      fireEvent.click(within(activeList).getByRole("button", { name: "Показать предыдущие" }));
      const previousList = () =>
        activeList.querySelector("#active-previous-sessions") as HTMLElement;
      expect(within(previousList()).getByRole("link", { name: /Прошлая А/ })).toBeInTheDocument();

      update([{ ...prevA, state: "running", updatedAt: 200 }, prevB]);

      expect(screen.getAllByRole("link", { name: /Прошлая А/ })).toHaveLength(1);
      expect(
        activeList.querySelectorAll(":scope > .thread-branch > .thread-branch-row .thread-link"),
      ).toHaveLength(1);
      expect(within(previousList()).queryByRole("link", { name: /Прошлая А/ })).toBeNull();
      expect(within(previousList()).getByRole("link", { name: /Прошлая Б/ })).toBeInTheDocument();
    });

    it("does not duplicate a dissolving session in Previous until leaving finishes", () => {
      const finishedUnread: ThreadSummary = {
        ...baseThread,
        id: "dissolving",
        title: "Растворяемая сессия",
        state: "completed",
        unread: true,
        updatedAt: 200,
      };
      const olderPrevious: ThreadSummary = {
        ...baseThread,
        id: "older-prev",
        title: "Давняя сессия",
        state: "completed",
        unread: false,
        updatedAt: 50,
      };

      const { view, update } = openActiveWithUpdater([finishedUnread, olderPrevious]);
      const activeList = view.container.querySelector(".active-session-list") as HTMLElement;

      fireEvent.click(within(activeList).getByRole("button", { name: "Показать предыдущие" }));
      const previousList = () =>
        activeList.querySelector("#active-previous-sessions") as HTMLElement;
      expect(
        within(previousList()).getByRole("link", { name: /Давняя сессия/ }),
      ).toBeInTheDocument();

      // Finish the unread session: it enters leavingThreads and must stay only in Active while dissolving.
      update([{ ...finishedUnread, unread: false }, olderPrevious]);

      const leavingBranch = screen
        .getByRole("link", { name: /Растворяемая сессия/ })
        .closest(".thread-branch")!;
      expect(leavingBranch).toHaveClass("leaving");
      expect(screen.getAllByRole("link", { name: /Растворяемая сессия/ })).toHaveLength(1);
      expect(
        within(previousList()).queryByRole("link", { name: /Растворяемая сессия/ }),
      ).toBeNull();

      // Once the collapse animation completes, it leaves Active and appears at the top of Previous.
      endAnimation(leavingBranch, "thread-leave-collapse");
      expect(screen.getAllByRole("link", { name: /Растворяемая сессия/ })).toHaveLength(1);
      const previousTitles = Array.from(
        previousList().querySelectorAll(
          ":scope > .thread-branch > .thread-branch-row .thread-link-title",
        ),
      ).map((element) => element.textContent);
      expect(previousTitles).toEqual(["Растворяемая сессия", "Давняя сессия"]);
    });
  });

  it.each(["pinned", "active", "archive", "project-children", "active-children"])(
    "limits the %s sidebar list only outside Active",
    async (kind) => {
      const nested = kind.endsWith("children");
      const active = kind === "active" || kind === "pinned" || kind === "active-children";
      if (active) localStorage.setItem("codexnest.sessionListMode", "active");
      const threads = Array.from({ length: 12 }, (_, index): ThreadSummary => ({
        ...baseThread,
        id: `paged-${index}`,
        title: `Пункт ${index}`,
        state: active ? "running" : "idle",
        pinned: kind === "pinned",
        archived: kind === "archive",
        updatedAt: 100 - index,
        relation: nested
          ? {
              kind: "subagent",
              sessionId: `paged-${index}`,
              parentThreadId: baseThread.id,
              nickname: null,
              role: null,
            }
          : { kind: "session", sessionId: `paged-${index}` },
      }));
      mockConnection(
        snapshot(nested ? [...threads, { ...baseThread, state: "running" }] : threads),
      );
      const view = await renderList(nested ? "/threads/newer" : "/threads/paged-0");
      if (nested) expandSidebarSubagents(new RegExp(baseThread.title));
      if (kind === "archive")
        fireEvent.click(view.container.querySelector(".archive-group > summary")!);
      const selector =
        kind === "pinned"
          ? ".active-pinned-sessions"
          : kind === "active"
            ? ".active-session-list"
            : kind === "archive"
              ? ".archive-group"
              : ".thread-branch-children";
      const list = view.container.querySelector(selector) as HTMLElement;
      const rows = () => list.querySelectorAll(":scope > .thread-branch");
      if (active) {
        expect(rows()).toHaveLength(12);
        expect(
          within(list).queryByRole("button", { name: /Показать ещё|Показать меньше/ }),
        ).toBeNull();
        return;
      }
      expect(rows()).toHaveLength(5);
      fireEvent.click(within(list).getByRole("button", { name: "Показать ещё 5" }));
      expect(rows()).toHaveLength(10);
      fireEvent.click(within(list).getByRole("button", { name: "Показать ещё 2" }));
      expect(rows()).toHaveLength(12);
      fireEvent.click(within(list).getByRole("button", { name: "Показать меньше" }));
      expect(rows()).toHaveLength(5);
    },
  );

  it.each(["active", "projects"])(
    "keeps running sessions stable while other %s sessions follow branch recency",
    (mode) => {
      localStorage.setItem("codexnest.sessionListMode", mode);
      const runningFirst = {
        ...baseThread,
        id: "running-first",
        title: "Первая выполняется",
        state: "running" as const,
        updatedAt: 100,
      };
      const runningSecond = {
        ...baseThread,
        id: "running-second",
        title: "Вторая выполняется",
        state: "running" as const,
        updatedAt: 90,
      };
      const attention = {
        ...baseThread,
        id: "attention",
        title: "Требует внимания",
        state: "needsAttention" as const,
        updatedAt: 80,
      };
      const queued = {
        ...baseThread,
        id: "queued",
        title: "Ожидает запуска",
        state: "queued" as const,
        updatedAt: 70,
      };
      mockConnection(snapshot([runningFirst, runningSecond, attention, queued]));

      const view = renderApp("/threads/running-first");
      const activeList = view.container.querySelector(
        mode === "active" ? ".active-session-list" : ".project-sessions",
      ) as HTMLElement;
      const rootTitles = () =>
        Array.from(
          activeList.querySelectorAll(
            ":scope > .thread-branch > .thread-branch-row .thread-link-title",
          ),
        ).map((element) => element.textContent);
      const context = connection.mock.results.at(-1)!.value;
      const updateThreads = (threads: ThreadSummary[]) => {
        context.state.snapshot = snapshot(threads);
        context.state.snapshotEpoch += 1;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/running-first"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      };

      expect(rootTitles()).toEqual([
        "Первая выполняется",
        "Вторая выполняется",
        "Требует внимания",
        "Ожидает запуска",
      ]);

      updateThreads([
        { ...queued, updatedAt: 400 },
        { ...attention, updatedAt: 300 },
        { ...runningSecond, updatedAt: 200 },
        runningFirst,
      ]);
      expect(rootTitles()).toEqual([
        "Первая выполняется",
        "Вторая выполняется",
        "Ожидает запуска",
        "Требует внимания",
      ]);

      updateThreads([
        { ...attention, state: "running", updatedAt: 500 },
        { ...queued, updatedAt: 400 },
        { ...runningSecond, updatedAt: 200 },
        runningFirst,
      ]);
      expect(rootTitles()).toEqual([
        "Требует внимания",
        "Первая выполняется",
        "Вторая выполняется",
        "Ожидает запуска",
      ]);

      updateThreads([
        { ...queued, updatedAt: 700 },
        { ...runningFirst, state: "needsAttention", updatedAt: 600 },
        { ...attention, state: "running", updatedAt: 500 },
        { ...runningSecond, updatedAt: 200 },
      ]);
      expect(rootTitles()).toEqual([
        "Требует внимания",
        "Вторая выполняется",
        "Ожидает запуска",
        "Первая выполняется",
      ]);
    },
  );

  it("keeps running child sessions stable within their branch", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const root = { ...baseThread, state: "running" } satisfies ThreadSummary;
    const child = (
      id: string,
      title: string,
      state: ThreadSummary["state"],
      updatedAt: number,
    ): ThreadSummary => ({
      ...baseThread,
      id,
      title,
      state,
      updatedAt,
      relation: {
        kind: "subagent",
        sessionId: `${id}-session`,
        parentThreadId: root.id,
        nickname: null,
        role: null,
      },
    });
    const runningFirst = child("child-first", "Первый агент", "running", 100);
    const runningSecond = child("child-second", "Второй агент", "running", 90);
    const queued = child("child-queued", "Агент в очереди", "queued", 80);
    mockConnection(snapshot([root, runningFirst, runningSecond, queued]));

    const view = renderApp("/threads/newer");
    const childTitles = () =>
      Array.from(
        view.container.querySelectorAll(
          ".active-session-list > .thread-branch > .thread-branch-children > .thread-branch > .thread-branch-row .thread-link-title",
        ),
      ).map((element) => element.textContent);
    const context = connection.mock.results.at(-1)!.value;

    expect(childTitles()).toEqual([]);
    expandSidebarSubagents(new RegExp(root.title));
    expect(childTitles()).toEqual(["Первый агент", "Второй агент", "Агент в очереди"]);

    context.state.snapshot = snapshot([
      root,
      runningFirst,
      { ...runningSecond, updatedAt: 300 },
      { ...queued, updatedAt: 400 },
    ]);
    context.state.snapshotEpoch += 1;
    view.rerender(
      <MemoryRouter initialEntries={["/threads/newer"]} useTransitions={false}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(childTitles()).toEqual(["Первый агент", "Второй агент", "Агент в очереди"]);
  });

  it("includes only eligible non-archived roots in active mode", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const threads = (
      [
        { ...baseThread, id: "running", title: "Выполняется", state: "running" },
        { ...baseThread, id: "queued", title: "Ожидает", state: "queued" },
        {
          ...baseThread,
          id: "needs-attention",
          title: "Требует внимания",
          state: "needsAttention",
        },
        {
          ...baseThread,
          id: "completed-unread",
          title: "Новый результат",
          state: "completed",
          unread: true,
        },
        {
          ...baseThread,
          id: "failed-unread",
          title: "Новая ошибка",
          state: "failed",
          unread: true,
        },
        {
          ...baseThread,
          id: "interrupted-unread",
          title: "Новое прерывание",
          state: "interrupted",
          unread: true,
        },
        {
          ...baseThread,
          id: "queued-defensively",
          title: "Есть очередь",
          state: "idle",
          queuedMessageCount: 2,
        },
        { ...baseThread, id: "gray", title: "Обычная история", state: "idle" },
        {
          ...baseThread,
          id: "completed-read",
          title: "Прочитанный результат",
          state: "completed",
        },
        { ...baseThread, id: "failed-read", title: "Прочитанная ошибка", state: "failed" },
        {
          ...baseThread,
          id: "interrupted-read",
          title: "Прочитанное прерывание",
          state: "interrupted",
        },
        {
          ...baseThread,
          id: "archived-active",
          title: "Активная в архиве",
          state: "running",
          archived: true,
        },
      ] satisfies ThreadSummary[]
    ).map((thread): ThreadSummary => ({
      ...thread,
      relation: { kind: "session", sessionId: `${thread.id}-session` },
    }));
    mockConnection(snapshot(threads));

    const view = renderApp("/threads/running");

    expect(screen.getByRole("link", { name: /Выполняется/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Ожидает/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Требует внимания/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Новый результат/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Новая ошибка/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Новое прерывание/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Есть очередь/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Обычная история/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Прочитанный результат/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Прочитанная ошибка/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Прочитанное прерывание/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Активная в архиве/ })).not.toBeInTheDocument();
    expect(view.container.querySelector(".project-title")).toBeNull();
    expect(view.container.querySelector(".project-action-menu")).toBeNull();
    expect(view.container.querySelector(".archive-group")).toBeNull();
  });

  it("shows a localized empty active feed", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");

    expect(screen.getByText("Нет активных сессий")).toBeInTheDocument();
  });

  it("shows only eligible nested children in active mode with root-only project labels", () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const root = { ...baseThread, state: "running" } satisfies ThreadSummary;
    const child = (
      id: string,
      title: string,
      overrides: Partial<ThreadSummary>,
    ): ThreadSummary => ({
      ...baseThread,
      id,
      title,
      ...overrides,
      relation: {
        kind: "subagent",
        sessionId: `${id}-session`,
        parentThreadId: root.id,
        nickname: id,
        role: "worker",
      },
    });
    const children = [
      child("queued-child", "Очередь 20", { state: "queued", updatedAt: 20 }),
      child("message-child", "Сообщение 10", {
        state: "idle",
        queuedMessageCount: 1,
        updatedAt: 10,
      }),
      child("attention-child", "Внимание 100", {
        state: "needsAttention",
        updatedAt: 100,
      }),
      child("unread-child", "Результат 90", {
        state: "completed",
        unread: true,
        updatedAt: 90,
      }),
      child("failed-child", "Ошибка 80", {
        state: "failed",
        unread: true,
        updatedAt: 80,
      }),
      child("interrupted-child", "Прервана 70", {
        state: "interrupted",
        unread: true,
        updatedAt: 70,
      }),
      child("history-child", "Серая история", { state: "idle", updatedAt: 110 }),
      child("archived-child", "Архивный субагент", {
        state: "running",
        archived: true,
        updatedAt: 120,
      }),
    ];
    mockConnection(snapshot([...children, root]));

    const view = renderApp("/threads/newer");
    const rootBranch = screen
      .getByRole("link", { name: /Новая задача в истории/ })
      .closest(".thread-branch") as HTMLElement;
    expandSidebarSubagents(new RegExp(root.title));
    const nested = rootBranch.querySelector(":scope > .thread-branch-children") as HTMLElement;
    const nestedTitles = Array.from(
      nested.querySelectorAll(":scope > .thread-branch > .thread-branch-row .thread-link-title"),
    ).map((element) => element.textContent);

    expect(nestedTitles).toEqual([
      "attention-child · Внимание 100",
      "queued-child · Очередь 20",
      "message-child · Сообщение 10",
    ]);
    expect(screen.queryByRole("link", { name: /Результат 90/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Ошибка 80/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Прервана 70/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Серая история/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Архивный субагент/ })).not.toBeInTheDocument();
    expect(
      view.container.querySelectorAll(".active-session-list .thread-link-project"),
    ).toHaveLength(1);
    expect(view.container.querySelector(".active-session-list .show-more")).toBeNull();
  });

  it.each([
    ["connected", "Подключено"],
    ["connecting", "Подключение…"],
    ["offline", "Нет связи"],
  ] as const)("renders the %s server state as an accessible dot", (network, label) => {
    mockConnection(snapshot([baseThread]), network);

    renderApp("/threads/newer");
    const status = screen.getByRole("status", { name: `Состояние сервера: ${label}` });
    const dot = status.querySelector(".connection-dot");

    expect(within(status).getByText(label)).toHaveClass("sr-only");
    expect(status.children).toHaveLength(2);
    expect(dot).toHaveClass(network);
    expect(status.querySelector("svg")).toBeNull();
    expect(screen.queryByText("pi.local")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "opens search from the final icon in the sidebar control grid (mobile: %s)",
    (mobile) => {
      mockConnection(snapshot([baseThread]));
      if (mobile) mockMobileViewport();
      const view = renderApp("/threads/newer");
      if (mobile) fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));

      const search = screen.getByRole("button", { name: "Поиск по диалогам" });
      const controls = view.container.querySelector(".sidebar-controls") as HTMLElement;
      const settings = within(controls).getByRole("link", { name: "Настройки" });
      const update = within(controls).getByRole("link", { name: "Обновление CodexNest" });
      const limits = within(controls).getByRole("button", { name: "Показать лимиты Codex" });
      const status = within(controls).getByRole("status", {
        name: "Состояние сервера: Подключено",
      });
      const addProject = within(controls).getByRole("button", { name: "Добавить проект" });
      const board = within(controls).getByRole("link", { name: "Доска задач" });
      expect(Array.from(controls.children)).toEqual([
        settings,
        update,
        limits,
        status,
        within(controls).getByRole("link", { name: "Работники" }),
        within(controls).getByRole("link", { name: "Расписание" }),
        board,
        addProject,
        search,
      ]);
      expect(search.textContent).toBe("");
      expect(search.querySelector("svg")).not.toBeNull();
      expect(search).toHaveAttribute("title", "Поиск по диалогам");
      expect(screen.queryByText("Поиск по диалогам")).not.toBeInTheDocument();
      expect(within(controls).getAllByRole("link")).toEqual([
        settings,
        update,
        within(controls).getByRole("link", { name: "Работники" }),
        within(controls).getByRole("link", { name: "Расписание" }),
        board,
      ]);

      search.focus();
      fireEvent.click(search);
      const dialog = screen.getByRole("dialog", { name: "Поиск по диалогам" });
      expect(within(dialog).getByRole("textbox")).toHaveFocus();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Поиск по диалогам" })).not.toBeInTheDocument();
      expect(search).toHaveFocus();
    },
  );

  it("checks for an update once after connecting and opens settings from the icon", async () => {
    const api = mockConnection(snapshot([baseThread]));
    api.checkAppUpdate.mockResolvedValue(
      appUpdateStatus({
        latestVersion: "0.1.4-abcdef0",
        updateAvailable: true,
        checkedAt: "2026-07-25T12:00:00Z",
        updatedAt: "2026-07-25T12:00:00Z",
      }),
    );

    renderApp("/threads/newer");

    const indicator = await screen.findByRole("link", {
      name: "Доступно обновление CodexNest",
    });
    expect(api.checkAppUpdate).toHaveBeenCalledOnce();
    expect(indicator).toHaveTextContent("");
    expect(indicator).toHaveAttribute("href", "/settings?section=maintenance");
    expect(indicator).toHaveClass("update-available");
    const controls = indicator.closest(".sidebar-controls") as HTMLElement;
    const settings = within(controls).getByRole("link", { name: "Настройки" });
    const limits = within(controls).getByRole("button", { name: "Показать лимиты Codex" });
    const status = screen.getByRole("status", { name: "Состояние сервера: Подключено" });
    const addProject = within(controls).getByRole("button", { name: "Добавить проект" });
    const search = screen.getByRole("button", { name: "Поиск по диалогам" });
    expect(Array.from(controls.children)).toEqual([
      settings,
      indicator,
      limits,
      status,
      within(controls as HTMLElement).getByRole("link", { name: "Работники" }),
      within(controls as HTMLElement).getByRole("link", { name: "Расписание" }),
      within(controls).getByRole("link", { name: "Доска задач" }),
      addProject,
      search,
    ]);

    fireEvent.click(indicator);
    expect(await screen.findByRole("heading", { level: 1, name: "Настройки" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Обслуживание" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Обновление CodexNest" })).toBeVisible();
  });

  it("shows the same icon when only the installed rolling APK is outdated", async () => {
    capacitor.isNativePlatform.mockReturnValue(true);
    capacitor.getInfo.mockResolvedValue({
      name: "CodexNest",
      id: "com.codexnest.app",
      version: "0.1.4-1111111",
      build: "1000001",
    });
    const api = mockConnection(snapshot([baseThread]));
    api.checkAppUpdate.mockResolvedValue(
      appUpdateStatus({
        currentVersion: "0.1.4-abcdef0",
        latestVersion: "0.1.4-abcdef0",
        updateAvailable: false,
        checkedAt: "2026-07-25T12:00:00Z",
        updatedAt: "2026-07-25T12:00:00Z",
      }),
    );

    renderApp("/threads/newer");

    expect(
      await screen.findByRole("link", { name: "Доступно обновление CodexNest" }),
    ).toBeInTheDocument();
    expect(capacitor.getInfo).toHaveBeenCalledOnce();
  });

  it("keeps update-check failures out of the connection status", async () => {
    const api = mockConnection(snapshot([baseThread]));
    api.checkAppUpdate.mockRejectedValue(new Error("GitHub unavailable"));
    api.readAppSettings.mockRejectedValue(new Error("status unavailable"));

    renderApp("/threads/newer");

    await waitFor(() => expect(api.readAppSettings).toHaveBeenCalledOnce());
    expect(
      screen.getByRole("status", { name: "Состояние сервера: Подключено" }),
    ).toBeInTheDocument();
    const indicator = screen.getByRole("link", { name: "Обновление CodexNest" });
    expect(indicator).not.toHaveClass("update-available");
    expect(indicator).toHaveAttribute("href", "/settings?section=maintenance");
  });

  it("shows shared limits immediately and keeps them through refreshes, errors and reconnects", async () => {
    const limits = {
      limits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      },
      updatedAt: Date.UTC(2026, 8, 21, 12),
      refreshing: false,
      refreshError: false,
    };
    const api = mockConnection({ ...snapshot([baseThread]), codexRateLimits: limits });
    const view = renderApp("/threads/newer");
    const context = connection.mock.results.at(-1)!.value;
    const rerender = () =>
      view.rerender(
        <MemoryRouter initialEntries={["/threads/newer"]} useTransitions={false}>
          <ThemedApp
            settings={{ baseUrl: "https://pi.local", token: "secret" }}
            onDisconnected={() => undefined}
          />
        </MemoryRouter>,
      );
    expect(screen.getByText("5 ч 75%")).toBeInTheDocument();
    expect(api.readCodexRateLimits).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Обновить лимиты Codex/ })).toHaveAttribute(
      "title",
      expect.stringContaining("Последнее обновление:"),
    );
    context.state.snapshot = {
      ...context.state.snapshot,
      codexRateLimits: { ...limits, refreshing: true },
    };
    rerender();
    expect(screen.getByRole("button", { name: /Обновляем лимиты Codex/ })).toBeDisabled();
    expect(screen.getByText("5 ч 75%")).toBeInTheDocument();
    context.state.snapshot = {
      ...context.state.snapshot,
      codexRateLimits: { ...limits, refreshError: true },
    };
    rerender();
    const retry = screen.getByRole("button", { name: /Повторить обновление лимитов Codex/ });
    expect(retry).toHaveTextContent("5 ч 75%");
    expect(retry).toHaveAttribute(
      "title",
      expect.stringContaining("Не удалось обновить лимиты Codex"),
    );
    context.state.network = "offline";
    rerender();
    expect(retry).toHaveTextContent("5 ч 75%");
    context.state.network = "connected";
    context.state.snapshot = {
      ...context.state.snapshot,
      instanceId: "reconnected",
      codexRateLimits: limits,
    };
    rerender();
    expect(screen.getByText("5 ч 75%")).toBeInTheDocument();
    expect(api.readCodexRateLimits).not.toHaveBeenCalled();
    view.unmount();
    renderApp("/threads/newer");
    expect(screen.getByText("5 ч 75%")).toBeInTheDocument();
  });

  it("uses server events after manual refresh and does not overwrite them with a late HTTP reply", async () => {
    const shared = {
      limits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      },
      updatedAt: Date.now(),
      refreshing: false,
      refreshError: false,
    };
    const api = mockConnection({ ...snapshot([baseThread]), codexRateLimits: shared });
    let resolve!: (value: unknown) => void;
    api.readCodexRateLimits.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: /Обновить лимиты Codex/ }));
    const context = connection.mock.results.at(-1)!.value;
    context.state.snapshot = {
      ...context.state.snapshot,
      codexRateLimits: {
        ...shared,
        limits: { ...shared.limits, primary: { ...shared.limits.primary, usedPercent: 40 } },
      },
    };
    await act(async () => resolve(shared.limits));
    expect(screen.getByText("5 ч 60%")).toBeInTheDocument();
    expect(api.readCodexRateLimits).toHaveBeenCalledOnce();
  });

  it("loads and refreshes inline Codex limits on click when connected to an older server", async () => {
    const api = mockConnection(snapshot([baseThread]));
    const primaryReset = Date.UTC(2026, 6, 28, 12, 30);
    const secondaryReset = Date.UTC(2026, 7, 3, 8);
    api.readCodexRateLimits
      .mockResolvedValueOnce({
        primary: { usedPercent: 20.4, windowDurationMins: 300, resetsAt: primaryReset },
        secondary: {
          usedPercent: 38.2,
          windowDurationMins: 10_080,
          resetsAt: secondaryReset,
        },
      })
      .mockResolvedValueOnce({
        primary: { usedPercent: 100.5, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      });
    const formatter = new Intl.DateTimeFormat("ru-RU", {
      day: "2-digit",
      month: "2-digit",
    });

    renderApp("/threads/newer");
    expect(api.readCodexRateLimits).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Показать лимиты Codex" }));
    expect(screen.queryByRole("dialog", { name: "Лимиты Codex" })).not.toBeInTheDocument();
    expect(
      await screen.findByText(`5 ч 80% · ${formatter.format(secondaryReset)} 62%`),
    ).toBeInTheDocument();
    expect(api.readCodexRateLimits).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Лимиты Codex" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Обновить лимиты Codex/ }));
    expect(await screen.findByText("5 ч 0%")).toBeInTheDocument();
    expect(api.readCodexRateLimits).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog", { name: "Лимиты Codex" })).not.toBeInTheDocument();
  });

  it("blocks concurrent limit refreshes and offers a retry after failure", async () => {
    const api = mockConnection(snapshot([baseThread]));
    let rejectRequest: ((error: Error) => void) | undefined;
    api.readCodexRateLimits.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRequest = reject;
        }),
    );

    renderApp("/threads/newer");
    const button = screen.getByRole("button", { name: "Показать лимиты Codex" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.readCodexRateLimits).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Обновляем лимиты Codex" })).toBeDisabled();

    rejectRequest?.(new Error("Недоступно"));
    expect(
      await screen.findByRole("button", { name: "Повторить обновление лимитов Codex" }),
    ).toHaveTextContent("Повторить лимиты");
    api.readCodexRateLimits.mockResolvedValueOnce({
      primary: { usedPercent: 8, windowDurationMins: 10_080, resetsAt: null },
      secondary: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Повторить обновление лимитов Codex" }));
    expect(await screen.findByText("7 д 92%")).toBeInTheDocument();
    expect(api.readCodexRateLimits).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog", { name: "Лимиты Codex" })).not.toBeInTheDocument();
  });

  it("keeps unavailable limits inline when neither window is reported", async () => {
    const api = mockConnection(snapshot([baseThread]));
    api.readCodexRateLimits.mockResolvedValue({ primary: null, secondary: null });
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Показать лимиты Codex" }));
    expect(await screen.findByText("Лимиты недоступны")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Обновить лимиты Codex/ })).toBeEnabled();
    expect(screen.queryByRole("dialog", { name: "Лимиты Codex" })).not.toBeInTheDocument();
  });

  it("formats the Codex limit reset date in English when English is selected", async () => {
    localStorage.setItem("codexnest.uiLanguage", "en");
    const englishSnapshot = { ...snapshot([baseThread]), uiLanguage: "en" as const };
    const api = mockConnection(englishSnapshot);
    const reset = Date.UTC(2026, 6, 28, 12, 30);
    api.readCodexRateLimits.mockResolvedValue({
      primary: { usedPercent: 25, windowDurationMins: 10_080, resetsAt: reset },
      secondary: null,
    });

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/threads/newer"]}>
          <ThemedApp
            settings={{ baseUrl: "https://pi.local", token: "secret" }}
            onDisconnected={() => undefined}
          />
        </MemoryRouter>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show Codex limits" }));
    const formatted = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      month: "2-digit",
    }).format(reset);
    expect(await screen.findByText(`${formatted} 75%`)).toBeInTheDocument();
  });

  it("pulses unseen outcomes and dims acknowledged sessions", async () => {
    const threads: ThreadSummary[] = [
      { ...baseThread, id: "completed-read", title: "Прочитана", state: "completed" },
      {
        ...baseThread,
        id: "completed-seen",
        title: "Ответ просмотрен",
        state: "completed",
        unread: true,
      },
      {
        ...baseThread,
        id: "completed-unread",
        title: "Новый результат",
        state: "completed",
        unread: true,
        unseen: true,
      },
      {
        ...baseThread,
        id: "failed",
        title: "Ошибка",
        state: "failed",
        unread: true,
        unseen: true,
      },
      {
        ...baseThread,
        id: "interrupted-unread",
        title: "Прервана",
        state: "interrupted",
        unread: true,
        unseen: true,
      },
      {
        ...baseThread,
        id: "interrupted-read",
        title: "Прерывание прочитано",
        state: "interrupted",
      },
      { ...baseThread, id: "running", title: "Выполняется", state: "running" },
      { ...baseThread, id: "attention", title: "Нужно внимание", state: "needsAttention" },
    ];
    mockConnection(snapshot(threads));
    const { container } = await renderList("/threads/running");
    fireEvent.click(screen.getByRole("button", { name: /Показать ещё/ }));

    expect(statusFor("Прочитана")).toHaveClass("status-completed");
    expect(statusFor("Ответ просмотрен")).toHaveClass("status-completed-unread");
    expect(statusFor("Ответ просмотрен")).not.toHaveClass("status-unseen", "status-pulsing");
    expect(statusFor("Новый результат")).toHaveClass(
      "status-completed-unread",
      "status-unseen",
      "status-pulsing",
    );
    expect(statusFor("Ошибка")).toHaveClass("status-failed", "status-unseen");
    expect(statusFor("Ошибка")).not.toHaveClass("status-pulsing");
    expect(statusFor("Прервана")).toHaveClass("status-interrupted", "status-unseen");
    expect(statusFor("Прервана")).not.toHaveClass("status-pulsing");
    expect(statusFor("Прерывание прочитано")).toHaveClass("status-interrupted-read");
    expect(statusFor("Выполняется")).toHaveClass("status-running");
    expect(statusFor("Выполняется")).not.toHaveClass("status-pulsing");
    expect(statusFor("Нужно внимание")).toHaveClass("status-needsAttention", "status-pulsing");
    expect(container.querySelectorAll(".thread-link .status")).toHaveLength(8);
    expect(container.querySelector(".unread")).toBeNull();
  });

  it("finishes only a green root session after two sidebar clicks", async () => {
    const finishable = {
      ...baseThread,
      id: "finishable",
      title: "Готовая сессия",
      state: "completed" as const,
      unread: true,
      updatedAt: 123,
    };
    const threads: ThreadSummary[] = [
      finishable,
      { ...baseThread, id: "completed-read", title: "Прочитана", state: "completed" },
      { ...baseThread, id: "failed", title: "Ошибка", state: "failed", unread: true },
      {
        ...baseThread,
        id: "interrupted",
        title: "Прервана",
        state: "interrupted",
        unread: true,
      },
      { ...baseThread, id: "running", title: "Выполняется", state: "running" },
    ];
    let resolveFinish: (() => void) | undefined;
    const api = mockConnection(snapshot(threads));
    api.markRead.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveFinish = resolve;
      }),
    );
    await renderList("/threads/running");

    fireEvent.click(screen.getByLabelText("Действия с сессией «Готовая сессия»"));
    const finish = screen.getByRole("button", { name: "Закончить сессию «Готовая сессия»" });
    expect(screen.getAllByRole("button", { name: /Закончить сессию/ })).toHaveLength(1);
    expect(finish.closest(".thread-branch-row")?.querySelector(".thread-link")).toHaveClass(
      "finishable",
    );

    fireEvent.click(finish);
    expect(api.markRead).not.toHaveBeenCalled();
    const confirmation = screen.getByRole("button", {
      name: "Нажмите ещё раз, чтобы закончить сессию «Готовая сессия»",
    });
    expect(confirmation).toHaveClass("confirming");

    fireEvent.click(confirmation);
    expect(api.markRead).toHaveBeenCalledWith("finishable", { observedUpdatedAt: 123 });
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: "Заканчиваем сессию «Готовая сессия»" }),
    ).toBeDisabled();
    expect(screen.getByRole("link", { name: /Выполняется/ })).toHaveClass("active");

    resolveFinish?.();
    await waitFor(() => expect(finish).toBeEnabled());
    expect(finish.closest("details")).not.toHaveAttribute("open");
  });

  it("resets finish confirmation and closes actions on mouse leave or blur", async () => {
    localStorage.setItem("codexnest.sessionListMode", "active");
    const finishable = {
      ...baseThread,
      id: "finishable",
      title: "Результат",
      state: "completed" as const,
      unread: true,
      updatedAt: 123,
    };
    const api = mockConnection(
      snapshot([finishable, { ...baseThread, id: "running", state: "running" }]),
    );
    renderApp("/threads/running");

    const trigger = screen.getByLabelText("Действия с сессией «Результат»");
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    const finish = screen.getByRole("button", { name: "Закончить сессию «Результат»" });
    fireEvent.click(finish);
    expect(finish).toHaveAccessibleName("Нажмите ещё раз, чтобы закончить сессию «Результат»");
    const row = finish.closest(".thread-branch-row")!;
    fireEvent.mouseLeave(row);
    expect(trigger.closest("details")).not.toHaveAttribute("open");
    expect(row.contains(document.activeElement)).toBe(false);
    expect(finish).toHaveAccessibleName("Закончить сессию «Результат»");
    fireEvent.mouseEnter(row);
    expect(trigger.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(trigger);

    fireEvent.click(finish);
    fireEvent.blur(finish, { relatedTarget: document.body });
    expect(finish).toHaveAccessibleName("Закончить сессию «Результат»");
    expect(api.markRead).not.toHaveBeenCalled();
    expect(trigger.closest("details")).not.toHaveAttribute("open");

    fireEvent.click(trigger);
    fireEvent.click(finish);
    fireEvent.click(finish);
    expect(api.markRead).toHaveBeenCalledWith("finishable", { observedUpdatedAt: 123 });
  });

  it("keeps a failed sidebar finish action available for another two-click attempt", async () => {
    const finishable = {
      ...baseThread,
      id: "finishable",
      title: "Готовая сессия",
      state: "completed" as const,
      unread: true,
      updatedAt: 123,
    };
    const api = mockConnection(snapshot([finishable]));
    api.markRead.mockRejectedValue(new Error("Сеть недоступна"));
    await renderList("/threads/finishable");

    fireEvent.click(screen.getByLabelText("Действия с сессией «Готовая сессия»"));
    const finish = screen.getByRole("button", { name: "Закончить сессию «Готовая сессия»" });
    fireEvent.click(finish);
    fireEvent.click(finish);

    expect(await screen.findByRole("alert")).toHaveTextContent("Сеть недоступна");
    expect(finish).toBeEnabled();
    expect(finish).toHaveClass("failed");
    expect(api.markRead).toHaveBeenCalledTimes(1);

    fireEvent.click(finish);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    fireEvent.click(finish);
    expect(api.markRead).toHaveBeenCalledTimes(2);
  });

  it("does not offer sidebar finishing for a green managed subagent", async () => {
    const parent = {
      ...baseThread,
      id: "parent",
      title: "Родитель",
      state: "running" as const,
    };
    const child: ThreadSummary = {
      ...baseThread,
      id: "child",
      title: "Дочерний результат",
      state: "completed",
      unread: true,
      relation: {
        kind: "subagent",
        sessionId: "child-session",
        parentThreadId: "parent",
        nickname: null,
        role: null,
      },
    };
    mockConnection(snapshot([parent, child]));
    await renderList("/threads/parent");

    const parentBranch = screen.getByRole("link", { name: /Родитель/ }).closest(".thread-branch")!;
    fireEvent.click(
      within(parentBranch as HTMLElement).getByRole("button", { name: "Показать субагентов" }),
    );

    expect(screen.getByRole("link", { name: /Дочерний результат/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Дочерний результат/ })).toBeNull();
  });

  it("marks browser-enabled sessions in the sidebar", async () => {
    const connectedThread = {
      ...baseThread,
      id: "connected-browser-thread",
      title: "Подключённый браузер",
      browserStatus: "connected" as const,
    };
    const enabledThread = {
      ...baseThread,
      id: "enabled-browser-thread",
      title: "Включённый браузер",
      browserStatus: "disconnected" as const,
    };
    mockConnection(snapshot([connectedThread, enabledThread]));
    const view = await renderList("/threads/connected-browser-thread");

    const connectedMarker = view.container.querySelector(
      'a[href="/threads/connected-browser-thread"] .thread-browser-status',
    );
    const enabledMarker = view.container.querySelector(
      'a[href="/threads/enabled-browser-thread"] .thread-browser-status',
    );
    expect(connectedMarker).toHaveClass("thread-browser-status-connected");
    expect(connectedMarker).toHaveAttribute("title", "Браузер подключён");
    expect(enabledMarker).toHaveClass("thread-browser-status-disconnected");
    expect(enabledMarker).toHaveAttribute("title", "Браузер включён");
  });

  it.each([
    [18, "400ms"],
    [90, "2000ms"],
    [180, "4000ms"],
  ] as const)(
    "scrolls overflowing titles at 45 px/s (overflow: %s)",
    async (overflow, duration) => {
      const overflowingThread = {
        ...baseThread,
        id: "overflowing-title",
        title: "Очень длинное название сессии",
      };
      const fittingThread = {
        ...baseThread,
        id: "fitting-title",
        title: "Короткое название",
      };
      mockConnection(snapshot([overflowingThread, fittingThread]));
      const view = await renderList("/threads/overflowing-title");
      const overflowingLink = view.container.querySelector(
        'a[href="/threads/overflowing-title"]',
      ) as HTMLAnchorElement;
      const overflowingTitle = overflowingLink.querySelector(
        ".thread-link-title",
      ) as HTMLSpanElement;
      const fittingLink = view.container.querySelector(
        'a[href="/threads/fitting-title"]',
      ) as HTMLAnchorElement;
      const fittingTitle = fittingLink.querySelector(".thread-link-title") as HTMLSpanElement;
      Object.defineProperties(overflowingTitle, {
        clientWidth: { configurable: true, value: 120 },
        scrollWidth: { configurable: true, value: 120 },
      });
      Object.defineProperties(overflowingTitle.firstElementChild!, {
        scrollWidth: { configurable: true, value: 120 + overflow },
      });
      Object.defineProperties(fittingTitle, {
        clientWidth: { configurable: true, value: 160 },
      });
      Object.defineProperties(fittingTitle.firstElementChild!, {
        scrollWidth: { configurable: true, value: 160 },
      });

      fireEvent.mouseEnter(overflowingLink.parentElement!.querySelector("summary")!);
      fireEvent.mouseEnter(fittingLink);

      expect(overflowingTitle).toHaveAttribute("data-overflowing", "true");
      expect(overflowingTitle.style.getPropertyValue("--thread-title-scroll-distance")).toBe(
        `${overflow}px`,
      );
      expect(overflowingTitle.style.getPropertyValue("--thread-title-scroll-duration")).toBe(
        duration,
      );
      expect(fittingTitle).not.toHaveAttribute("data-overflowing");
      expect(fittingTitle.style.getPropertyValue("--thread-title-scroll-distance")).toBe("");
      expect(fittingTitle.style.getPropertyValue("--thread-title-scroll-duration")).toBe("");
    },
  );

  it("nests pending fork operations under their source and limits actions to failures", async () => {
    const preparing: ForkOperationSummary = {
      id: "preparing-fork",
      sourceThreadId: baseThread.id,
      lastTurnId: "turn",
      agentMessageId: "answer",
      mode: "compressed",
      status: "preparing",
      title: "",
      createdAt: 1,
      updatedAt: 1,
      targetThreadId: null,
      queuedMessageCount: 0,
      estimate: null,
      error: null,
    };
    const failed: ForkOperationSummary = {
      ...preparing,
      id: "failed-fork",
      status: "failed",
      error: "Native fork failed",
    };
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.forkOperations = [preparing, failed];
    mockConnection(appSnapshot);

    const view = await renderList(`/threads/${baseThread.id}`);
    const rows = view.container.querySelectorAll(".fork-operation-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(`Ответвление от ${baseThread.title}`);
    expect(rows[0]).toHaveTextContent("Готовим ветку");
    expect(within(rows[0] as HTMLElement).queryByRole("button")).toBeNull();
    expect(within(rows[1] as HTMLElement).getByRole("button", { name: "Повторить" })).toBeVisible();
    expect(within(rows[1] as HTMLElement).getByRole("button", { name: "Удалить" })).toBeVisible();
    expect(view.container.querySelector('[aria-label*="Отмен"]')).toBeNull();
  });

  it("restores and persists the theme from the settings page", async () => {
    localStorage.setItem("codexnest.theme", "dark");
    mockConnection(snapshot([baseThread]));

    renderApp("/settings");
    const theme = await screen.findByRole("combobox", { name: "Тема" });
    expect(theme).toHaveValue("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.resolvedTheme).toBe("dark");
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute(
      "content",
      "#171817",
    );

    fireEvent.change(theme, { target: { value: "light" } });
    await waitFor(() => expect(localStorage.getItem("codexnest.theme")).toBe("light"));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.resolvedTheme).toBe("light");
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute(
      "content",
      "#FFFFFF",
    );
  });

  it.each(["light", "dark"] as const)(
    "keeps Android system icons readable in the %s app theme when Android uses the opposite theme",
    async (theme) => {
      capacitor.getPlatform.mockReturnValue("android");
      document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
      localStorage.setItem("codexnest.theme", theme);
      vi.mocked(window.matchMedia).mockReturnValue({
        matches: theme === "light",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as MediaQueryList);
      mockConnection(snapshot([baseThread]));

      const view = renderApp("/settings");
      const style = theme === "light" ? "LIGHT" : "DARK";
      await waitFor(() => {
        expect(capacitor.setSystemBarsStyle).toHaveBeenCalledWith({ bar: "StatusBar", style });
        expect(capacitor.setSystemBarsStyle).toHaveBeenCalledWith({ bar: "NavigationBar", style });
      });

      // Capacitor restores the OS style on configuration changes. The activity
      // also sends this event on resume, including with an IME still visible.
      capacitor.setSystemBarsStyle.mockClear();
      act(() => window.dispatchEvent(new Event("codexnest:system-bars-reset")));
      expect(capacitor.setSystemBarsStyle.mock.calls).toEqual([
        [{ bar: "StatusBar", style }],
        [{ bar: "NavigationBar", style }],
      ]);

      view.unmount();
      capacitor.setSystemBarsStyle.mockClear();
      window.dispatchEvent(new Event("codexnest:system-bars-reset"));
      expect(capacitor.setSystemBarsStyle).not.toHaveBeenCalled();
    },
  );

  it("updates Android system icons for automatic and explicitly selected themes", async () => {
    capacitor.getPlatform.mockReturnValue("android");
    document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
    let onChange: (() => void) | undefined;
    const colorScheme = {
      matches: false,
      addEventListener: vi.fn((_type: string, listener: () => void) => {
        onChange = listener;
      }),
      removeEventListener: vi.fn(),
    };
    vi.mocked(window.matchMedia).mockReturnValue(colorScheme as unknown as MediaQueryList);
    mockConnection(snapshot([baseThread]));
    renderApp("/settings");
    await waitFor(() =>
      expect(capacitor.setSystemBarsStyle).toHaveBeenCalledWith({
        bar: "StatusBar",
        style: "LIGHT",
      }),
    );

    capacitor.setSystemBarsStyle.mockClear();
    colorScheme.matches = true;
    act(() => onChange?.());
    expect(capacitor.setSystemBarsStyle).toHaveBeenCalledWith({ bar: "StatusBar", style: "DARK" });

    fireEvent.change(await screen.findByRole("combobox", { name: "Тема" }), {
      target: { value: "light" },
    });
    capacitor.setSystemBarsStyle.mockClear();
    act(() => window.dispatchEvent(new Event("codexnest:system-bars-reset")));
    expect(capacitor.setSystemBarsStyle.mock.calls).toEqual([
      [{ bar: "StatusBar", style: "LIGHT" }],
      [{ bar: "NavigationBar", style: "LIGHT" }],
    ]);
  });

  it("keeps the selected theme usable if the native system-bar call fails", async () => {
    capacitor.getPlatform.mockReturnValue("android");
    document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
    capacitor.setSystemBarsStyle.mockRejectedValue(new Error("Activity is unavailable"));
    localStorage.setItem("codexnest.theme", "light");
    mockConnection(snapshot([baseThread]));
    renderApp("/settings");
    await waitFor(() => expect(capacitor.setSystemBarsStyle).toHaveBeenCalledTimes(2));
    expect(document.documentElement.dataset.resolvedTheme).toBe("light");
    expect(await screen.findByRole("combobox", { name: "Тема" })).toHaveValue("light");
  });

  it("waits for native edge-to-edge insets before restyling the system bars", () => {
    capacitor.getPlatform.mockReturnValue("android");
    localStorage.setItem("codexnest.theme", "light");
    mockConnection(snapshot([baseThread]));
    renderApp("/settings");
    // Android 10–14 never supply these insets and keep their existing opaque bars.
    act(() => window.dispatchEvent(new Event("codexnest:system-bars-reset")));
    expect(capacitor.setSystemBarsStyle).not.toHaveBeenCalled();

    document.documentElement.style.setProperty("--safe-area-inset-top", "24px");
    act(() => window.dispatchEvent(new Event("codexnest:system-bars-reset")));
    expect(capacitor.setSystemBarsStyle).toHaveBeenCalledWith({ bar: "StatusBar", style: "LIGHT" });
  });

  it("keeps settings inside the app's single main landmark", () => {
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/settings");
    const settingsRegion = screen.getByRole("region", { name: "Настройки" });

    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(settingsRegion).toHaveClass("settings-scroll");
    expect(view.container.querySelector("main .settings-scroll")).toBe(settingsRegion);
  });

  it("reacts to system theme changes and updates browser chrome", () => {
    let onChange: (() => void) | undefined;
    const colorScheme = {
      matches: false,
      addEventListener: vi.fn((_type: string, listener: () => void) => {
        onChange = listener;
      }),
      removeEventListener: vi.fn(),
    };
    vi.mocked(window.matchMedia).mockReturnValue(colorScheme as unknown as MediaQueryList);
    mockConnection(snapshot([baseThread]));

    renderApp("/settings");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(document.documentElement.dataset.resolvedTheme).toBe("light");

    colorScheme.matches = true;
    act(() => onChange?.());

    expect(document.documentElement.dataset.resolvedTheme).toBe("dark");
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute(
      "content",
      "#171817",
    );
    expect(capacitor.setSystemBarsStyle).not.toHaveBeenCalled();
  });

  it("uses conventional interface defaults on a new device", async () => {
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/settings");
    const frame = view.container.querySelector(".app-frame");
    const navigation = view.container.querySelector(".thread-nav");

    expect(await screen.findByRole("combobox", { name: "Тема" })).toHaveValue("system");
    expect(screen.getByRole("combobox", { name: "Боковая панель" })).toHaveValue("left");
    expect(screen.getByRole("combobox", { name: "Порядок проектов" })).toHaveValue("top-down");
    expect(frame).toHaveAttribute("data-sidebar-side", "left");
    expect(navigation).toHaveClass("top-down");
    expect(localStorage.getItem("codexnest.layoutDefaultsVersion")).toBe("1");
  });

  it("resets the old layout once and preserves later user choices", async () => {
    localStorage.setItem("codexnest.sidebarSide", "right");
    localStorage.setItem("codexnest.projectListDirection", "bottom-up");
    mockConnection(snapshot([baseThread]));

    const migrated = renderApp("/settings");
    expect(await screen.findByRole("combobox", { name: "Боковая панель" })).toHaveValue("left");
    expect(screen.getByRole("combobox", { name: "Порядок проектов" })).toHaveValue("top-down");
    expect(localStorage.getItem("codexnest.layoutDefaultsVersion")).toBe("1");
    migrated.unmount();

    localStorage.setItem("codexnest.sidebarSide", "right");
    localStorage.setItem("codexnest.projectListDirection", "bottom-up");
    const restored = renderApp("/settings");
    expect(await screen.findByRole("combobox", { name: "Боковая панель" })).toHaveValue("right");
    expect(screen.getByRole("combobox", { name: "Порядок проектов" })).toHaveValue("bottom-up");
    expect(restored.container.querySelector(".app-frame")).toHaveAttribute(
      "data-sidebar-side",
      "right",
    );
  });

  it("restores and persists the sidebar side from the settings page", async () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.sidebarSide", "right");
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/settings");
    const frame = view.container.querySelector(".app-frame");
    const side = await screen.findByRole("combobox", { name: "Боковая панель" });
    expect(side).toHaveValue("right");
    expect(frame).toHaveAttribute("data-sidebar-side", "right");

    fireEvent.change(side, { target: { value: "left" } });
    await waitFor(() => expect(localStorage.getItem("codexnest.sidebarSide")).toBe("left"));
    expect(frame).toHaveAttribute("data-sidebar-side", "left");
  });

  it("uses the global speech provider and removes the legacy device preference", async () => {
    localStorage.setItem("codexnest.transcriptionProvider", "openai");
    const api = mockConnection(snapshot([baseThread]));
    api.readTranscriptionConfig.mockResolvedValue({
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
    });

    renderApp("/settings");
    const provider = await screen.findByRole("combobox", {
      name: "Провайдер распознавания речи",
    });
    await waitFor(() => expect(provider).toHaveValue("local"));
    await waitFor(() => expect(localStorage.getItem("codexnest.transcriptionProvider")).toBeNull());
    expect(api.readTranscriptionConfig).toHaveBeenCalledOnce();
  });

  it("restores the project flow and scrolls to the bottom when bottom-up is selected", async () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.projectListDirection", "top-down");
    mockConnection(snapshot([baseThread]));

    const view = renderApp("/settings");
    const navigation = view.container.querySelector(".thread-nav") as HTMLElement;
    Object.defineProperty(navigation, "scrollHeight", { configurable: true, value: 480 });
    const direction = await screen.findByRole("combobox", { name: "Порядок проектов" });
    expect(direction).toHaveValue("top-down");
    expect(navigation).toHaveClass("top-down");

    fireEvent.change(direction, { target: { value: "bottom-up" } });
    await waitFor(() =>
      expect(localStorage.getItem("codexnest.projectListDirection")).toBe("bottom-up"),
    );
    expect(navigation).toHaveClass("bottom-up");
    expect(navigation.scrollTop).toBe(480);
  });

  it("preserves the project-list scroll position across background snapshot updates", () => {
    mockConnection(snapshot([baseThread]));
    const view = renderApp("/threads/newer");
    const navigation = view.container.querySelector(".thread-nav") as HTMLElement;
    navigation.scrollTop = 240;
    const context = connection.mock.results.at(-1)?.value;
    context.state.snapshotEpoch += 1;
    context.state.snapshot = { ...context.state.snapshot, sequence: 2 };

    view.rerender(
      <MemoryRouter initialEntries={["/threads/newer"]}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(navigation.scrollTop).toBe(240);
  });

  it("reverses only project order while sessions still expand top-down", async () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.projectListDirection", "bottom-up");
    const threads: ThreadSummary[] = [
      { ...baseThread, id: "fresh", title: "Свежая", updatedAt: 60 },
      { ...baseThread, id: "second", title: "Вторая", updatedAt: 50 },
      { ...baseThread, id: "third", title: "Третья", updatedAt: 40 },
      { ...baseThread, id: "fourth", title: "Четвёртая", updatedAt: 30 },
      { ...baseThread, id: "fifth", title: "Пятая", updatedAt: 20 },
      { ...baseThread, id: "old", title: "Старая", updatedAt: 10 },
    ];
    const secondProject: Project = {
      id: "second-project",
      displayName: "Второй",
      path: "/work/second",
      createdAt: "2026-01-02",
      updatedAt: "2026-01-02",
    };
    mockConnection(snapshot(threads, [defaultProject(), secondProject]));

    const view = await renderList("/threads/fresh");
    expect(
      Array.from(
        view.container.querySelectorAll(".project-group > .project-title .project-toggle"),
      ).map((item) => item.textContent),
    ).toEqual(["Второй", "Проект"]);
    const projectGroup = screen
      .getByRole("button", { name: "Проект" })
      .closest(".project-group") as HTMLElement;
    const sessions = projectGroup.querySelector(".project-sessions") as HTMLElement;
    const sessionTitles = () =>
      Array.from(sessions.querySelectorAll(".thread-link-title")).map((item) => item.textContent);

    expect(Array.from(projectGroup.children).map((item) => item.className)).toEqual([
      "project-title",
      "project-sessions",
    ]);
    expect(sessionTitles()).toEqual(["Свежая", "Вторая", "Третья", "Четвёртая", "Пятая"]);
    expect(sessions.lastElementChild).toHaveClass("show-more");

    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 1" }));
    expect(sessionTitles()).toEqual(["Свежая", "Вторая", "Третья", "Четвёртая", "Пятая", "Старая"]);
    expect(sessions.lastElementChild).toHaveTextContent("Показать меньше");
  });

  it("sorts project sessions by the latest activity in each branch", async () => {
    const recentRoot = {
      ...baseThread,
      id: "recent-root",
      title: "Свежий корень",
      updatedAt: 100,
    };
    const childRoot = {
      ...baseThread,
      id: "child-root",
      title: "Корень со свежим агентом",
      updatedAt: 10,
    };
    const freshChild: ThreadSummary = {
      ...baseThread,
      id: "fresh-project-child",
      title: "Свежий агент",
      state: "running",
      updatedAt: 200,
      relation: {
        kind: "subagent",
        sessionId: "fresh-project-child-session",
        parentThreadId: childRoot.id,
        nickname: null,
        role: null,
      },
    };
    mockConnection(snapshot([recentRoot, childRoot, freshChild]));

    const view = await renderList("/threads/recent-root");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const rootTitles = Array.from(
      sessions.querySelectorAll(":scope > .thread-branch > .thread-branch-row .thread-link-title"),
    ).map((item) => item.textContent);

    expect(rootTitles).toEqual(["Корень со свежим агентом", "Свежий корень"]);
  });

  it("reveals project sessions five at a time", async () => {
    const threads = Array.from({ length: 12 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `root-${index + 1}`,
      title: `Сессия ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `root-session-${index + 1}` },
    }));
    mockConnection(snapshot(threads));

    const view = await renderList("/threads/root-1");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const directBranches = () => sessions.querySelectorAll(":scope > .thread-branch");

    expect(directBranches()).toHaveLength(5);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 5" }));
    expect(directBranches()).toHaveLength(10);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 2" }));
    expect(directBranches()).toHaveLength(12);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать меньше" }));
    expect(directBranches()).toHaveLength(5);
  });

  it("orders running project sessions before other sessions by activity and pages the result", async () => {
    const gray = Array.from({ length: 5 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `gray-${index + 1}`,
      title: `Серая ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `gray-session-${index + 1}` },
    }));
    const highlighted = (
      [
        { ...baseThread, id: "running-1", title: "Выполняется 1", state: "running" },
        { ...baseThread, id: "queued-1", title: "В очереди 1", state: "queued" },
        { ...baseThread, id: "attention-1", title: "Нужно решение", state: "needsAttention" },
        {
          ...baseThread,
          id: "completed-unread",
          title: "Непрочитанная завершённая",
          state: "completed",
          unread: true,
        },
        {
          ...baseThread,
          id: "failed-1",
          title: "Неподтверждённая ошибка",
          state: "failed",
          unread: true,
        },
        {
          ...baseThread,
          id: "interrupted-unread",
          title: "Непрочитанная прерванная",
          state: "interrupted",
          unread: true,
        },
        { ...baseThread, id: "running-2", title: "Выполняется 2", state: "running" },
        { ...baseThread, id: "queued-2", title: "В очереди 2", state: "queued" },
      ] satisfies ThreadSummary[]
    ).map((thread, index): ThreadSummary => ({
      ...thread,
      updatedAt: 90 - index,
      relation: { kind: "session", sessionId: `highlighted-session-${index + 1}` },
    }));
    mockConnection(snapshot([...gray, ...highlighted]));

    const view = await renderList("/threads/running-1");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const directBranches = () => sessions.querySelectorAll(":scope > .thread-branch");

    expect(directBranches()).toHaveLength(5);
    const ordered = [
      highlighted[0]!,
      highlighted[6]!,
      ...gray,
      ...highlighted.filter((thread) => thread.state !== "running"),
    ];
    expect(
      Array.from(sessions.querySelectorAll(".thread-link-title")).map((item) => item.textContent),
    ).toEqual(ordered.slice(0, 5).map((thread) => thread.title));
    ordered
      .slice(5)
      .forEach((thread) =>
        expect(within(sessions).queryByRole("link", { name: thread.title })).toBeNull(),
      );
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 5" }));
    expect(directBranches()).toHaveLength(10);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 3" }));
    expect(directBranches()).toHaveLength(13);
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать меньше" }));
    expect(directBranches()).toHaveLength(5);
  });

  it("uses Active ordering for a project with running, queued, unread and history sessions", async () => {
    const gray = Array.from({ length: 5 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `preview-gray-${index + 1}`,
      title: `Обычная ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `preview-gray-session-${index + 1}` },
    }));
    const highlighted = (
      [
        { ...baseThread, id: "preview-running", title: "Старая выполняющаяся", state: "running" },
        { ...baseThread, id: "preview-queued", title: "Старая в очереди", state: "queued" },
        {
          ...baseThread,
          id: "preview-unread",
          title: "Старая непрочитанная",
          state: "completed",
          unread: true,
        },
      ] satisfies ThreadSummary[]
    ).map((thread, index): ThreadSummary => ({
      ...thread,
      updatedAt: 50 - index,
      relation: { kind: "session", sessionId: `preview-highlighted-session-${index + 1}` },
    }));
    mockConnection(snapshot([...gray, ...highlighted]));

    const view = await renderList("/threads/preview-running");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const titles = () =>
      Array.from(sessions.querySelectorAll(".thread-link-title")).map((item) => item.textContent);

    expect(titles()).toEqual([
      "Старая выполняющаяся",
      "Обычная 1",
      "Обычная 2",
      "Обычная 3",
      "Обычная 4",
    ]);
    expect(within(sessions).getByRole("button", { name: "Показать ещё 3" })).toBeInTheDocument();
  });

  it("keeps an idle lead and its worker hierarchy available while a delegated session runs", async () => {
    const lead: ThreadSummary = {
      ...baseThread,
      id: "lead",
      title: "Проверка релиза",
      workerSession: { name: "Мария" },
    };
    const reviewer: ThreadSummary = {
      ...baseThread,
      id: "review",
      title: "Ревью изменений",
      workerSession: { name: "Ревьюер", parentThreadId: lead.id },
    };
    const build: ThreadSummary = {
      ...baseThread,
      id: "build",
      title: "Проверить сборку",
      state: "running",
      workerSession: { name: "Сборщик", parentThreadId: reviewer.id },
    };
    const separate: ThreadSummary = {
      ...baseThread,
      id: "separate",
      title: "Независимый диалог",
      state: "running",
    };
    mockConnection(snapshot([lead, reviewer, build, separate]));
    await renderList("/threads/separate");
    fireEvent.click(screen.getByRole("button", { name: "Активные" }));
    const nav = within(screen.getByRole("navigation", { name: "Задачи" }));
    const leadLink = nav.getByRole("link", { name: /Проверка релиза/u });
    expect(leadLink).toHaveAttribute("href", "/threads/lead");
    expect(leadLink.querySelector(".thread-link-project")).toHaveTextContent("Проект");
    expect(leadLink.querySelector(".thread-link-project")).toHaveAttribute("title", "Проект");
    expect(leadLink).not.toHaveTextContent(/Тимлид|Мария/u);
    expect(nav.getByRole("link", { name: /Независимый диалог/ })).toBeInTheDocument();
    expect(nav.queryByRole("link", { name: /Ревью изменений/ })).toBeNull();
    expect(nav.queryByRole("link", { name: /Проверить сборку/ })).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "Показать сессии команды «Проверка релиза»" }));
    expect(nav.getByRole("link", { name: /Ревью изменений/ })).toBeInTheDocument();
    fireEvent.click(nav.getByRole("button", { name: "Показать сессии команды «Ревью изменений»" }));
    const child = nav.getByRole("link", { name: /Проверить сборку/ });
    expect(child).toHaveAttribute("href", "/threads/build");
    expect(child.closest(".thread-branch-children")).toBeInTheDocument();
    fireEvent.click(leadLink);
    expect(leadLink).toHaveAttribute("aria-current", "page");
  });

  it("shows the project label instead of worker name or team lead prefix in Active and pinned lists", async () => {
    const secondProject = {
      ...defaultProject(),
      id: "project-second",
      displayName: "Второй",
      path: "/work/second",
    };
    const pinnedLead: ThreadSummary = {
      ...baseThread,
      id: "pinned-lead",
      title: "Закреплённый релиз",
      projectId: defaultProject().id,
      pinned: true,
      teamLead: true,
      state: "completed",
      workerSession: { name: "Тимлид" },
    };
    const nestedWorker: ThreadSummary = {
      ...baseThread,
      id: "nested-worker",
      title: "Подзадача бэкенда",
      projectId: defaultProject().id,
      state: "running",
      workerSession: { name: "Бэкенд", parentThreadId: pinnedLead.id },
    };
    const solanaLead: ThreadSummary = {
      ...baseThread,
      id: "solana-lead",
      title: "Анализ кошельков",
      projectId: secondProject.id,
      state: "running",
      teamLead: true,
      workerSession: { name: "Тимлид исследований Solana" },
    };
    const coordLead: ThreadSummary = {
      ...baseThread,
      id: "coord-lead",
      title: "Сборка сцены",
      projectId: null,
      state: "running",
      teamLead: true,
      workerSession: { name: "Координатор 3D" },
    };
    const plainWorker: ThreadSummary = {
      ...baseThread,
      id: "plain-worker",
      title: "Правка стилей",
      projectId: secondProject.id,
      state: "running",
      workerSession: { name: "Фронтенд" },
    };
    mockConnection(
      snapshot(
        [pinnedLead, nestedWorker, solanaLead, coordLead, plainWorker],
        [defaultProject(), secondProject],
      ),
    );
    await renderList("/threads/solana-lead");
    fireEvent.click(screen.getByRole("button", { name: "Активные" }));

    const nav = within(screen.getByRole("navigation", { name: "Задачи" }));
    const expectProjectCaption = (title: string, project: string, forbidden: RegExp) => {
      const link = nav.getByRole("link", { name: new RegExp(`^${title}`, "u") });
      const caption = link.querySelector(".thread-link-project");
      expect(caption).toHaveTextContent(project);
      expect(caption).toHaveAttribute("title", project);
      expect(link).not.toHaveTextContent(forbidden);
      expect(link.querySelector(".thread-link-worker-title svg")).toBeInTheDocument();
      return link;
    };

    const pinnedLink = expectProjectCaption("Закреплённый релиз", "Проект", /Тимлид/u);
    expect(pinnedLink.closest(".active-pinned-sessions")).toBeInTheDocument();
    expect(pinnedLink.querySelector(".status")).toHaveClass("status-running");
    expect(pinnedLink).toHaveAccessibleDescription("Сессия работника. Команда выполняет поручения");
    expectProjectCaption("Анализ кошельков", "Второй", /Тимлид|Solana/u);
    expectProjectCaption("Сборка сцены", "Без проекта", /Тимлид|Координатор 3D/u);
    expectProjectCaption("Правка стилей", "Второй", /Тимлид|Фронтенд/u);

    fireEvent.click(
      nav.getByRole("button", { name: "Показать сессии команды «Закреплённый релиз»" }),
    );
    const childLink = nav.getByRole("link", { name: "Подзадача бэкенда" });
    expect(childLink.querySelector(".thread-link-project")).toBeNull();
    expect(childLink.querySelector(".thread-link-worker-title svg")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Проекты" }));
    for (const title of [
      "Закреплённый релиз",
      "Анализ кошельков",
      "Сборка сцены",
      "Правка стилей",
    ]) {
      const link = nav.getByRole("link", { name: title });
      expect(link.querySelector(".thread-link-project")).toBeNull();
      expect(link.querySelector(".thread-link-worker-title svg")).toBeInTheDocument();
    }
  });

  it.each(["projects", "active"])(
    "shows running team work on the sidebar marker in %s",
    async (mode) => {
      localStorage.setItem("codexnest.sessionListMode", mode);
      const lead: ThreadSummary = {
        ...baseThread,
        id: "release-lead",
        title: "План релиза",
        state: "completed",
        unread: true,
        unseen: true,
        workerSession: { name: "Мария" },
      };
      const reviewer: ThreadSummary = {
        ...lead,
        id: "review-lead",
        title: "Ревью",
        teamLead: true,
        workerSession: { name: "Ревьюер", parentThreadId: lead.id },
      };
      const build: ThreadSummary = {
        ...baseThread,
        id: "build-assignment",
        title: "Проверить сборку",
        state: "running",
        relation: {
          kind: "subagent",
          sessionId: "build-session",
          parentThreadId: reviewer.id,
          nickname: null,
          role: null,
        },
      };
      const check: ThreadSummary = {
        ...baseThread,
        id: "check-assignment",
        title: "Проверить фокус",
        state: "queued",
        workerSession: { name: "Фронтенд", parentThreadId: lead.id },
      };
      const instanceId = "lead-status-test";
      let clientState = clientReducer(initialState, {
        type: "snapshot",
        snapshot: { ...snapshot([baseThread, lead, reviewer, build, check]), instanceId },
      });
      mockConnection(clientState.snapshot);
      const view = await renderList("/threads/newer");
      const context = connection.mock.results.at(-1)!.value;
      function receive(event: ServerEvent) {
        const { sequence } = clientState.snapshot!;
        clientState = clientReducer(clientState, {
          type: "event",
          version: { instanceId, sequence: sequence + 1 },
          event,
        });
        context.state.snapshot = clientState.snapshot;
        view.rerender(
          <MemoryRouter initialEntries={["/threads/newer"]} useTransitions={false}>
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>,
        );
      }

      const nav = within(screen.getByRole("navigation", { name: "Задачи" }));
      const leadLink = nav.getByRole("link", { name: /^План релиза/u });
      if (mode === "active") {
        expect(leadLink.querySelector(".thread-link-project")).toHaveTextContent("Проект");
      } else {
        expect(leadLink.querySelector(".thread-link-project")).toBeNull();
      }
      const marker = () => leadLink.querySelector(".status");
      expect(marker()).toHaveClass("status-running");
      expect(marker()).not.toHaveClass("status-pulsing");
      expect(marker()).toHaveAttribute("title", "Команда выполняет поручения");
      expect(leadLink).toHaveAccessibleDescription("Сессия работника. Команда выполняет поручения");
      expect(leadLink).toHaveClass("finishable");
      expect(nav.queryByRole("link", { name: /Ревью/u })).toBeNull();
      expect(nav.queryByRole("link", { name: build.title })).toBeNull();

      fireEvent.click(nav.getByRole("button", { name: "Показать сессии команды «План релиза»" }));
      expect(statusFor("Ревью")).toHaveClass("status-running");
      fireEvent.click(nav.getByRole("button", { name: "Показать сессии команды «Ревью»" }));
      expect(statusFor(build.title)).toHaveClass("status-running");
      expect(statusFor(check.title)).toHaveClass("status-queued");

      const pinnedCheck = { ...check, state: "running" as const, pinned: true };
      receive({ type: "thread.upserted", thread: pinnedCheck });
      receive({ type: "thread.upserted", thread: { ...build, state: "completed" } });
      const pinnedLink = nav.getByRole("link", { name: /^Проверить фокус/u });
      expect(pinnedLink.closest(".thread-branch-children")).toBeNull();
      expect(pinnedLink.querySelector(".thread-pinned-marker")).toBeInTheDocument();
      expect(marker()).toHaveClass("status-running");
      expect(statusFor("Ревью")).toHaveClass("status-completed-unread");
      if (mode === "active") {
        fireEvent.click(screen.getByRole("button", { name: "Свернуть закрепленные (1)" }));
        expect(pinnedLink).not.toBeVisible();
        expect(marker()).toHaveClass("status-running");
      }

      receive({ type: "thread.upserted", thread: { ...pinnedCheck, state: "interrupted" } });
      expect(marker()).toHaveClass("status-completed-unread", "status-pulsing");
      expect(leadLink).toHaveAccessibleDescription("Сессия работника");
      receive({ type: "thread.upserted", thread: pinnedCheck });
      expect(marker()).toHaveClass("status-running");
      receive({ type: "thread.removed", threadId: pinnedCheck.id });
      expect(marker()).toHaveClass("status-completed-unread", "status-pulsing");
      receive({ type: "thread.upserted", thread: { ...lead, state: "running" } });
      expect(marker()).toHaveClass("status-running");
      expect(leadLink).toHaveAccessibleDescription("Сессия работника");
      expect(screen.getByRole("heading", { level: 1, name: baseThread.title })).toBeVisible();
    },
  );

  it("keeps a lead blue when project pagination hides the running branch", async () => {
    const lead: ThreadSummary = {
      ...baseThread,
      id: "lead",
      title: "План релиза",
      state: "completed",
      unread: true,
    };
    const middle: ThreadSummary = {
      ...baseThread,
      id: "middle",
      title: "Доработки клиента",
      workerSession: { name: "Фронтенд", parentThreadId: lead.id },
    };
    const running: ThreadSummary = {
      ...baseThread,
      id: "assignment",
      title: "Проверить фокус",
      state: "running",
      workerSession: { name: "Контролёр", parentThreadId: middle.id },
    };
    const history: ThreadSummary[] = Array.from({ length: 5 }, (_, index) => ({
      ...middle,
      id: `history-${index}`,
      title: `Завершённая проверка ${index + 1}`,
      state: "completed",
      updatedAt: running.updatedAt + index + 1,
    }));
    mockConnection(snapshot([baseThread, lead, middle, running, ...history]));
    await renderList("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Показать сессии команды «План релиза»" }));

    expect(screen.queryByRole("link", { name: /Доработки клиента/u })).toBeNull();
    expect(screen.queryByRole("link", { name: running.title })).toBeNull();
    expect(statusFor("План релиза")).toHaveClass("status-running");
    fireEvent.click(screen.getByRole("button", { name: "Показать ещё 1" }));
    expect(statusFor("Доработки клиента")).toHaveClass("status-running");
  });

  it("limits running markers to the same team's archive branch", async () => {
    const lead: ThreadSummary = {
      ...baseThread,
      id: "lead",
      title: "Открытый тимлид",
      state: "completed",
      unread: true,
    };
    const archivedLead = { ...lead, id: "archived-lead", title: "Архивный тимлид", archived: true };
    const archivedTeamLead = { ...archivedLead, id: "archived-team", title: "Команда в архиве" };
    const worker: ThreadSummary = {
      ...baseThread,
      id: "queued-worker",
      title: "Поручение в очереди",
      state: "queued",
      workerSession: { name: "Фронтенд", parentThreadId: lead.id },
    };
    const native: ThreadSummary = {
      ...baseThread,
      id: "native-agent",
      state: "running",
      relation: {
        kind: "subagent",
        sessionId: "native-session",
        parentThreadId: worker.id,
        nickname: "Нативный агент",
        role: null,
      },
    };
    const runningChild = (
      id: string,
      parentThreadId: string,
      archived: boolean,
    ): ThreadSummary => ({
      ...worker,
      id,
      title: id,
      state: "running",
      archived,
      workerSession: { name: "Ревьюер", parentThreadId },
    });
    mockConnection(
      snapshot([
        baseThread,
        lead,
        archivedLead,
        archivedTeamLead,
        worker,
        native,
        runningChild("archived-assignment", lead.id, true),
        runningChild("live-assignment", archivedLead.id, false),
        runningChild("same-archive-assignment", archivedTeamLead.id, true),
        runningChild("unrelated-assignment", "missing-lead", false),
      ]),
    );
    await renderList("/threads/newer");
    fireEvent.click(screen.getByText("Архив", { exact: true }));

    expect(statusFor(/Открытый тимлид/u)).toHaveClass("status-completed-unread");
    expect(statusFor(archivedLead.title)).toHaveClass("status-completed-unread");
    expect(statusFor("Команда в архиве")).toHaveClass("status-running");
  });

  it("collapses running and completed subagents by default and reveals them without navigating", async () => {
    const running: ThreadSummary = {
      ...baseThread,
      id: "running-child",
      title: "Проверить тесты",
      state: "running",
      updatedAt: 30,
      relation: {
        kind: "subagent",
        sessionId: "running-child-session",
        parentThreadId: baseThread.id,
        nickname: "tester",
        role: "worker",
      },
    };
    const completed: ThreadSummary = {
      ...running,
      id: "completed-child",
      title: "Старый отчёт",
      state: "completed",
      updatedAt: 29,
      relation: {
        kind: "subagent",
        sessionId: "completed-child-session",
        parentThreadId: baseThread.id,
        nickname: "historian",
        role: "worker",
      },
    };
    const api = mockConnection(snapshot([running, completed, baseThread]));

    const view = await renderList("/threads/newer");

    const root = screen
      .getByRole("link", { name: baseThread.title })
      .closest(".thread-branch") as HTMLElement;
    const toggle = within(root).getByRole("button", { name: "Показать субагентов" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("2");
    expect(toggle.closest("a")).toBeNull();
    expect(within(root).queryByRole("link", { name: /tester/ })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    const childLink = screen.getByRole("link", { name: /tester · Проверить тесты/ });
    expect(childLink.closest(".thread-branch-children")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /historian · Старый отчёт/ })).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: /tester · Проверить тесты/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /historian · Старый отчёт/ })).toBeNull();
    expect(view.container.querySelectorAll(".project-sessions > .thread-branch")).toHaveLength(1);
    expect(api.updateThread).not.toHaveBeenCalled();
    expect(manualNavigationIntent).not.toHaveBeenCalled();
  });

  it("expands nested subagent branches independently and pages running and completed children", async () => {
    const activeChildren = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `active-child-${index + 1}`,
      title: `Активный ${index + 1}`,
      state: "running",
      updatedAt: 100 - index,
      relation: {
        kind: "subagent",
        sessionId: `active-child-session-${index + 1}`,
        parentThreadId: baseThread.id,
        nickname: `agent-${index + 1}`,
        role: "worker",
      },
    }));
    const historyChildren = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...activeChildren[index]!,
      id: `history-child-${index + 1}`,
      title: `История ${index + 1}`,
      state: "completed",
      updatedAt: 90 - index,
      relation: {
        kind: "subagent",
        sessionId: `history-child-session-${index + 1}`,
        parentThreadId: baseThread.id,
        nickname: `history-${index + 1}`,
        role: "worker",
      },
    }));
    const grandchildren = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `grandchild-${index + 1}`,
      title: `Вложенный ${index + 1}`,
      updatedAt: 80 - index,
      relation: {
        kind: "subagent",
        sessionId: `grandchild-session-${index + 1}`,
        parentThreadId: activeChildren[0]!.id,
        nickname: `nested-${index + 1}`,
        role: "worker",
      },
    }));
    mockConnection(snapshot([...activeChildren, ...historyChildren, ...grandchildren, baseThread]));

    const view = await renderList("/threads/newer");

    expect(view.container.querySelector(".thread-branch-children")).toBeNull();
    expandSidebarSubagents(new RegExp(baseThread.title));
    const rootChildren = view.container.querySelector(
      ".project-sessions > .thread-branch > .thread-branch-children",
    ) as HTMLElement;
    const directBranches = () =>
      Array.from(rootChildren.children).filter((element) =>
        element.classList.contains("thread-branch"),
      );
    expect(directBranches()).toHaveLength(5);
    expect(rootChildren.querySelector(":scope > .show-more")).toHaveTextContent("Показать ещё 5");

    const firstChildLink = within(rootChildren).getByRole("link", {
      name: /agent-1 · Активный 1/,
    });
    const firstChildBranch = firstChildLink.closest(".thread-branch") as HTMLElement;

    expect(firstChildBranch.querySelector(":scope > .thread-branch-children")).toBeNull();
    fireEvent.click(within(firstChildBranch).getByRole("button", { name: "Показать субагентов" }));
    const nestedChildren = firstChildBranch.querySelector(
      ":scope > .thread-branch-children",
    ) as HTMLElement;
    const nestedBranches = () =>
      Array.from(nestedChildren.children).filter((element) =>
        element.classList.contains("thread-branch"),
      );
    expect(nestedBranches()).toHaveLength(5);

    fireEvent.click(nestedChildren.querySelector(":scope > .show-more") as HTMLButtonElement);
    expect(nestedBranches()).toHaveLength(6);

    fireEvent.click(rootChildren.querySelector(":scope > .show-more") as HTMLButtonElement);
    expect(directBranches()).toHaveLength(10);
    expect(rootChildren.lastElementChild).toHaveTextContent("Показать ещё 2");
    fireEvent.click(rootChildren.querySelector(":scope > .show-more") as HTMLButtonElement);
    expect(directBranches()).toHaveLength(12);
    expect(rootChildren.lastElementChild).toHaveTextContent("Показать меньше");
    expect(nestedBranches()).toHaveLength(6);

    fireEvent.click(rootChildren.querySelector(":scope > .show-more") as HTMLButtonElement);
    expect(directBranches()).toHaveLength(5);
    expect(nestedBranches()).toHaveLength(6);
  });

  it("restores collapsed projects and resets expanded project and branch lists", async () => {
    const rootSiblings = Array.from({ length: 5 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `root-${index + 1}`,
      title: `Корневая ${index + 1}`,
      updatedAt: 19 - index,
      relation: { kind: "session", sessionId: `root-session-${index + 1}` },
    }));
    const children = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `persisted-child-${index + 1}`,
      title: `Сохранённый субагент ${index + 1}`,
      updatedAt: 100 - index,
      relation: {
        kind: "subagent",
        sessionId: `persisted-child-session-${index + 1}`,
        parentThreadId: baseThread.id,
        nickname: `saved-${index + 1}`,
        role: "worker",
      },
    }));
    mockConnection(snapshot([baseThread, ...rootSiblings, ...children]));

    const firstView = await renderList("/threads/newer");
    const firstProjectSessions = firstView.container.querySelector(
      ".project-sessions",
    ) as HTMLElement;
    fireEvent.click(within(firstProjectSessions).getByRole("button", { name: "Показать ещё 1" }));
    const firstRootBranch = screen
      .getByRole("link", { name: "Новая задача в истории" })
      .closest(".thread-branch") as HTMLElement;
    expandSidebarSubagents(new RegExp(baseThread.title));
    const firstChildren = firstRootBranch.querySelector(
      ":scope > .thread-branch-children",
    ) as HTMLElement;
    fireEvent.click(within(firstChildren).getByRole("button", { name: "Показать ещё 1" }));
    expect(firstChildren.querySelectorAll(":scope > .thread-branch")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
    firstView.unmount();

    const secondView = await renderList("/threads/newer");
    const projectToggle = screen.getByRole("button", { name: "Проект" });
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(projectToggle);
    await act(async () => {});
    const restoredProjectSessions = secondView.container.querySelector(
      ".project-sessions",
    ) as HTMLElement;
    expect(restoredProjectSessions.querySelectorAll(":scope > .thread-branch")).toHaveLength(5);
    expect(
      within(restoredProjectSessions).getByRole("button", { name: "Показать ещё 1" }),
    ).toBeInTheDocument();
    const restoredRootBranch = screen
      .getByRole("link", { name: "Новая задача в истории" })
      .closest(".thread-branch") as HTMLElement;
    expect(
      restoredRootBranch.querySelectorAll(":scope > .thread-branch-children > .thread-branch"),
    ).toHaveLength(0);
    expect(
      within(restoredRootBranch).getByRole("button", { name: "Показать субагентов" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps sidebar tree state isolated by server", () => {
    mockConnection(snapshot([baseThread]));

    const firstView = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
    firstView.unmount();

    const otherServerView = renderApp("/threads/newer", () => undefined, "https://other.local");
    expect(screen.getByRole("button", { name: "Проект" })).toHaveAttribute("aria-expanded", "true");
    otherServerView.unmount();

    renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Проект" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("ignores previously persisted project list expansion", async () => {
    const storageKey = "codexnest.sidebarTree.v1:https%3A%2F%2Fpi.local";
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        collapsedProjectIds: [],
        projectListExpansions: [["project", "all"]],
      }),
    );
    const threads = Array.from({ length: 6 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `legacy-root-${index + 1}`,
      title: `Старая сессия ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `legacy-root-session-${index + 1}` },
    }));
    mockConnection(snapshot(threads));

    const view = await renderList("/threads/legacy-root-1");
    expect(view.container.querySelectorAll(".project-sessions > .thread-branch")).toHaveLength(5);
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(storageKey) ?? "{}")).toEqual({
        version: 1,
        collapsedProjectIds: [],
        pinnedGroupCollapsed: false,
      }),
    );
  });

  it("discards invalid and stale sidebar tree state", async () => {
    const storageKey = "codexnest.sidebarTree.v1:https%3A%2F%2Fpi.local";
    localStorage.setItem(storageKey, "{invalid");
    mockConnection(snapshot([baseThread]));

    const invalidView = renderApp("/threads/newer");
    expect(screen.getByRole("button", { name: "Проект" })).toHaveAttribute("aria-expanded", "true");
    invalidView.unmount();

    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        collapsedProjectIds: ["missing-project"],
        pinnedGroupCollapsed: "true",
        expandedProjectListIds: ["missing-project"],
        openBranchIds: ["missing-thread"],
        expandedBranchListIds: ["missing-thread"],
      }),
    );
    renderApp("/threads/newer");

    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(storageKey) ?? "{}")).toEqual({
        version: 1,
        collapsedProjectIds: [],
        pinnedGroupCollapsed: false,
      }),
    );
  });

  it("resets expanded project lists when the Android app returns to the foreground", async () => {
    capacitor.isNativePlatform.mockReturnValue(true);
    const threads = Array.from({ length: 12 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `native-root-${index + 1}`,
      title: `Android сессия ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `native-session-${index + 1}` },
    }));
    mockConnection(snapshot(threads));

    const view = await renderList("/threads/native-root-1");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const directBranches = () => sessions.querySelectorAll(":scope > .thread-branch");
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 5" }));
    expect(directBranches()).toHaveLength(10);
    await waitFor(() => expect(capacitor.appStateHandler).not.toBeNull());

    act(() => capacitor.appStateHandler?.({ isActive: false }));
    expect(directBranches()).toHaveLength(10);
    act(() => capacitor.appStateHandler?.({ isActive: true }));
    expect(directBranches()).toHaveLength(5);

    view.unmount();
    await waitFor(() => expect(capacitor.removeListener).toHaveBeenCalledOnce());
  });

  it("resets expanded project lists when the browser becomes visible", async () => {
    const threads = Array.from({ length: 12 }, (_, index): ThreadSummary => ({
      ...baseThread,
      id: `browser-root-${index + 1}`,
      title: `Браузерная сессия ${index + 1}`,
      updatedAt: 100 - index,
      relation: { kind: "session", sessionId: `browser-session-${index + 1}` },
    }));
    mockConnection(snapshot(threads));

    const view = await renderList("/threads/browser-root-1");
    const sessions = view.container.querySelector(".project-sessions") as HTMLElement;
    const directBranches = () => sessions.querySelectorAll(":scope > .thread-branch");
    fireEvent.click(within(sessions).getByRole("button", { name: "Показать ещё 5" }));
    expect(directBranches()).toHaveLength(10);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    fireEvent(document, new Event("visibilitychange"));
    expect(directBranches()).toHaveLength(10);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    fireEvent(document, new Event("visibilitychange"));
    expect(directBranches()).toHaveLength(5);
  });

  it("keeps a selected non-running child inside a collapsed branch", async () => {
    const child: ThreadSummary = {
      ...baseThread,
      id: "child",
      title: "Нужно решение",
      state: "needsAttention",
      updatedAt: 30,
      relation: {
        kind: "subagent",
        sessionId: "child-session",
        parentThreadId: baseThread.id,
        nickname: "reviewer",
        role: "worker",
      },
    };
    mockConnection(snapshot([child, baseThread]));

    await renderList("/threads/child");

    expect(screen.queryByRole("link", { name: /reviewer · Нужно решение/ })).toBeNull();
    const sidebar = document.querySelector(".sidebar") as HTMLElement;
    expect(within(sidebar).getByRole("button", { name: "Показать субагентов" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("collapses project sessions without toggling from project actions", async () => {
    mockConnection(snapshot([baseThread]));

    await renderList("/threads/newer");
    const toggle = screen.getByRole("button", { name: "Проект" });
    const projectTitle = toggle.closest(".project-title") as HTMLElement;
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(projectTitle.children[1]).toHaveClass("project-drag-handle");
    expect(projectTitle.children[2]).toHaveClass("project-action-menu");
    expect(projectTitle.children[3]).toHaveAccessibleName("Создать новую сессию в проекте Проект");

    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Новая задача в истории" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(await screen.findByRole("link", { name: "Новая задача в истории" })).toBeInTheDocument();
  });

  it("closes popups when clicking anywhere outside them", () => {
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");
    const projectMenu = screen
      .getByLabelText("Действия с проектом Проект")
      .closest("details") as HTMLDetailsElement;
    const threadMenu = screen
      .getByLabelText("Действия с задачей")
      .closest("details") as HTMLDetailsElement;

    fireEvent.click(projectMenu.querySelector("summary")!);
    expect(projectMenu.open).toBe(true);

    fireEvent.click(threadMenu.querySelector("summary")!);
    expect(projectMenu.open).toBe(false);
    expect(threadMenu.open).toBe(true);

    fireEvent.click(screen.getByRole("heading", { level: 1, name: "Новая задача в истории" }));
    expect(threadMenu.open).toBe(false);
  });

  it("keeps a popup open when the clicked element is replaced while the click bubbles", () => {
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");
    const threadMenu = screen
      .getByLabelText("Действия с задачей")
      .closest("details") as HTMLDetailsElement;
    fireEvent.click(threadMenu.querySelector("summary")!);
    expect(threadMenu.open).toBe(true);

    // React swaps a button's icon for a spinner during the click, before it reaches the document.
    const icon = threadMenu.querySelector("button svg")!;
    icon.closest("button")!.addEventListener("click", () => icon.remove(), { once: true });
    fireEvent.click(icon);

    expect(threadMenu.open).toBe(true);
  });

  it("copies a project path and reports clipboard fallback failures", async () => {
    const writeText = vi.mocked(navigator.clipboard.writeText);
    mockConnection(snapshot([baseThread]));

    renderApp("/threads/newer");
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Копировать путь" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/work/project"));
    expect(await screen.findByText("Путь скопирован")).toHaveAttribute("role", "status");

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    vi.mocked(document.execCommand).mockReturnValue(true);
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Копировать путь" }));
    await waitFor(() => expect(document.execCommand).toHaveBeenCalledWith("copy"));

    vi.mocked(document.execCommand).mockReturnValue(false);
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Копировать путь" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось скопировать путь");
  });

  it("removes a project after confirmation and hides all of its sessions locally", async () => {
    const api = mockConnection(
      snapshot([baseThread, { ...baseThread, id: "archived", title: "Архивная", archived: true }]),
    );
    api.deleteProject.mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Удалить проект" }));

    expect(confirm).toHaveBeenCalledWith(
      "Удалить проект «Проект» из Codex Nest? Проект и его сессии исчезнут из приложения, но папка и история сохранятся.",
    );
    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith("project"));
    expect(api.dispatch).toHaveBeenCalledWith({
      type: "project.remove",
      projectId: "project",
      threadIds: ["newer", "archived"],
    });
    confirm.mockRestore();
  });

  it("cancels project removal without calling the API", () => {
    const api = mockConnection(snapshot([baseThread]));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Удалить проект" }));

    expect(confirm).toHaveBeenCalledOnce();
    expect(api.deleteProject).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("blocks project removal while a session is active", async () => {
    const api = mockConnection(
      snapshot([{ ...baseThread, state: "running", currentTurnId: "turn" }]),
    );
    const confirm = vi.spyOn(window, "confirm");

    renderApp("/threads/newer");
    fireEvent.click(screen.getByLabelText("Действия с проектом Проект"));
    fireEvent.click(screen.getByRole("button", { name: "Удалить проект" }));

    expect(confirm).not.toHaveBeenCalled();
    expect(api.deleteProject).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Нельзя удалить проект, пока его сессии выполняются, ждут решения или содержат сообщения в очереди",
    );
    confirm.mockRestore();
  });

  it("shows a project-scoped error when removal fails", async () => {
    const api = mockConnection(snapshot([baseThread]));
    api.deleteProject.mockRejectedValue(new Error("Сервер недоступен"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

    renderApp("/threads/newer");
    const projectGroup = screen
      .getByLabelText("Действия с проектом Проект")
      .closest(".project-group") as HTMLElement;
    fireEvent.click(within(projectGroup).getByLabelText("Действия с проектом Проект"));
    fireEvent.click(within(projectGroup).getByRole("button", { name: "Удалить проект" }));

    expect(await within(projectGroup).findByRole("alert")).toHaveTextContent("Сервер недоступен");
    confirm.mockRestore();
  });

  it("moves projects with boundary actions disabled", async () => {
    const secondProject: Project = {
      id: "second",
      displayName: "Второй",
      path: "/work/second",
      createdAt: "2026-01-02",
      updatedAt: "2026-01-02",
    };
    const appSnapshot = snapshot([baseThread], [defaultProject(), secondProject]);
    const api = mockConnection(appSnapshot);
    api.moveProject.mockResolvedValue([secondProject, defaultProject()]);

    renderApp("/threads/newer");
    const actions = screen.getByLabelText("Действия с проектом Проект");
    const projectGroup = actions.closest(".project-group") as HTMLElement | null;
    expect(projectGroup).not.toBeNull();
    fireEvent.click(actions);
    const moveDown = within(projectGroup!).getByRole("button", { name: "Переместить ниже" });
    expect(within(projectGroup!).getByRole("button", { name: "Переместить выше" })).toBeDisabled();
    expect(moveDown).toBeEnabled();
    fireEvent.click(moveDown);

    await waitFor(() =>
      expect(api.moveProject).toHaveBeenCalledWith("project", { direction: "down" }),
    );
  });

  it("drags a project to a server target index with one pointer request", async () => {
    const secondProject = testProject("second", "Второй");
    const thirdProject = testProject("third", "Третий");
    const projects = [defaultProject(), secondProject, thirdProject];
    const api = mockConnection(snapshot([baseThread], projects));
    api.moveProject.mockResolvedValue([secondProject, thirdProject, defaultProject()]);

    const view = renderApp("/threads/newer");
    setProjectDragBounds(view.container, [80, 120, 160]);
    const handle = screen.getByTitle("Перетащить проект Проект");

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 90, pointerId: 1 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 180, pointerId: 1 });

    expect(api.moveProject).not.toHaveBeenCalled();
    expect(view.container.querySelector(".project-list")).toHaveClass("project-list-dragging");
    expect(screen.getByRole("button", { name: "Третий" }).closest(".project-group")).toHaveClass(
      "project-drop-after",
    );

    fireProjectPointer(handle, "pointerup", { clientX: 12, clientY: 180, pointerId: 1 });

    await waitFor(() =>
      expect(api.moveProject).toHaveBeenCalledWith("project", { targetIndex: 2 }),
    );
    expect(api.moveProject).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector(".project-list")).not.toHaveClass("project-list-dragging");
  });

  it("drags a project after holding its title with one finger for one second", () => {
    vi.useFakeTimers();
    try {
      const secondProject = testProject("second", "Второй");
      const thirdProject = testProject("third", "Третий");
      const projects = [defaultProject(), secondProject, thirdProject];
      const api = mockConnection(snapshot([baseThread], projects));
      api.moveProject.mockResolvedValue([secondProject, thirdProject, defaultProject()]);

      const view = renderApp("/threads/newer");
      setProjectDragBounds(view.container, [80, 120, 160]);
      const toggle = screen.getByRole("button", { name: "Проект" });

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 7 }],
      });
      expect(fireEvent.contextMenu(toggle)).toBe(false);
      act(() => vi.advanceTimersByTime(999));

      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );

      act(() => vi.advanceTimersByTime(1));

      expect(view.container.querySelector(".project-list")).toHaveClass("project-list-dragging");
      fireEvent.touchMove(window, {
        touches: [{ clientX: 12, clientY: 180, identifier: 7 }],
      });
      expect(screen.getByRole("button", { name: "Третий" }).closest(".project-group")).toHaveClass(
        "project-drop-after",
      );

      fireEvent.touchEnd(window, {
        changedTouches: [{ clientX: 12, clientY: 180, identifier: 7 }],
        touches: [],
      });

      expect(api.moveProject).toHaveBeenCalledWith("project", { targetIndex: 2 });
      expect(api.moveProject).toHaveBeenCalledTimes(1);
      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps short project-title touches as taps and cancels a hold when scrolling starts", () => {
    vi.useFakeTimers();
    try {
      const secondProject = testProject("second", "Второй");
      const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));

      const view = renderApp("/threads/newer");
      setProjectDragBounds(view.container, [80, 120]);
      const toggle = screen.getByRole("button", { name: "Проект" });

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 8 }],
      });
      act(() => vi.advanceTimersByTime(999));
      fireEvent.touchEnd(window, {
        changedTouches: [{ clientX: 12, clientY: 90, identifier: 8 }],
        touches: [],
      });
      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 9 }],
      });
      expect(
        fireEvent.touchMove(window, {
          touches: [{ clientX: 12, clientY: 100, identifier: 9 }],
        }),
      ).toBe(true);
      act(() => vi.advanceTimersByTime(1_000));

      expect(api.moveProject).not.toHaveBeenCalled();
      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes a long project-title hold without reordering at the original position", () => {
    vi.useFakeTimers();
    try {
      const secondProject = testProject("second", "Второй");
      const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));

      const view = renderApp("/threads/newer");
      setProjectDragBounds(view.container, [80, 120]);
      const toggle = screen.getByRole("button", { name: "Проект" });

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 10 }],
      });
      act(() => vi.advanceTimersByTime(1_000));
      fireEvent.touchEnd(window, {
        changedTouches: [{ clientX: 12, clientY: 90, identifier: 10 }],
        touches: [],
      });
      fireEvent.click(toggle);

      expect(api.moveProject).not.toHaveBeenCalled();
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a project-title hold for multitouch and touch cancellation", () => {
    vi.useFakeTimers();
    try {
      const secondProject = testProject("second", "Второй");
      const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));

      const view = renderApp("/threads/newer");
      setProjectDragBounds(view.container, [80, 120]);
      const toggle = screen.getByRole("button", { name: "Проект" });

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 11 }],
      });
      fireEvent.touchStart(window, {
        touches: [
          { clientX: 12, clientY: 90, identifier: 11 },
          { clientX: 30, clientY: 90, identifier: 12 },
        ],
      });
      act(() => vi.advanceTimersByTime(1_000));

      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );

      fireEvent.touchStart(toggle, {
        touches: [{ clientX: 12, clientY: 90, identifier: 13 }],
      });
      act(() => vi.advanceTimersByTime(1_000));
      expect(view.container.querySelector(".project-list")).toHaveClass("project-list-dragging");

      fireEvent.touchCancel(window, {
        changedTouches: [{ clientX: 12, clientY: 90, identifier: 13 }],
        touches: [],
      });

      expect(api.moveProject).not.toHaveBeenCalled();
      expect(view.container.querySelector(".project-list")).not.toHaveClass(
        "project-list-dragging",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps touch dragging in a bottom-up list back to server order", async () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.projectListDirection", "bottom-up");
    const secondProject = testProject("second", "Второй");
    const thirdProject = testProject("third", "Третий");
    const api = mockConnection(
      snapshot([baseThread], [defaultProject(), secondProject, thirdProject]),
    );
    api.moveProject.mockResolvedValue([defaultProject(), thirdProject, secondProject]);

    const view = renderApp("/threads/newer");
    setProjectDragBounds(view.container, [80, 120, 160]);
    const handle = screen.getByTitle("Перетащить проект Третий");

    fireProjectPointer(handle, "pointerdown", {
      clientX: 12,
      clientY: 90,
      pointerId: 2,
      pointerType: "touch",
    });
    fireProjectPointer(handle, "pointermove", {
      clientX: 12,
      clientY: 140,
      pointerId: 2,
      pointerType: "touch",
    });
    fireProjectPointer(handle, "pointerup", {
      clientX: 12,
      clientY: 140,
      pointerId: 2,
      pointerType: "touch",
    });

    await waitFor(() => expect(api.moveProject).toHaveBeenCalledWith("third", { targetIndex: 1 }));
    expect(api.moveProject).toHaveBeenCalledTimes(1);
  });

  it("does not reorder for a short or cancelled project drag", () => {
    const secondProject = testProject("second", "Второй");
    const running = { ...baseThread, state: "running" as const, currentTurnId: "turn" };
    const api = mockConnection(snapshot([running], [defaultProject(), secondProject]));

    const view = renderApp("/threads/newer");
    setProjectDragBounds(view.container, [80, 120]);
    const handle = screen.getByTitle("Перетащить проект Проект");

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 90, pointerId: 3 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 94, pointerId: 3 });
    fireProjectPointer(handle, "pointerup", { clientX: 12, clientY: 94, pointerId: 3 });

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 90, pointerId: 6 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 110, pointerId: 6 });
    fireProjectPointer(handle, "pointerup", { clientX: 12, clientY: 110, pointerId: 6 });

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 90, pointerId: 4 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 140, pointerId: 4 });
    fireProjectPointer(handle, "pointercancel", { clientX: 12, clientY: 140, pointerId: 4 });

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 90, pointerId: 5 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 140, pointerId: 5 });
    fireEvent.keyDown(window, { key: "Escape" });

    expect(api.moveProject).not.toHaveBeenCalled();
    expect(api.interrupt).not.toHaveBeenCalled();
    expect(view.container.querySelector(".project-list")).not.toHaveClass("project-list-dragging");
  });

  it("auto-scrolls the project list while dragging near its edge", async () => {
    const secondProject = testProject("second", "Второй");
    const thirdProject = testProject("third", "Третий");
    mockConnection(snapshot([baseThread], [defaultProject(), secondProject, thirdProject]));

    const view = renderApp("/threads/newer");
    setProjectDragBounds(view.container, [60, 100, 140], { top: 0, height: 180 });
    const navigation = view.container.querySelector(".thread-nav") as HTMLElement;
    const handle = screen.getByTitle("Перетащить проект Проект");

    fireProjectPointer(handle, "pointerdown", { clientX: 12, clientY: 70, pointerId: 5 });
    fireProjectPointer(handle, "pointermove", { clientX: 12, clientY: 176, pointerId: 5 });

    await waitFor(() => expect(navigation.scrollTop).toBeGreaterThan(0));
    fireProjectPointer(handle, "pointercancel", { clientX: 12, clientY: 176, pointerId: 5 });
  });

  it("shows a project-scoped error when reordering fails", async () => {
    const secondProject: Project = {
      id: "second",
      displayName: "Второй",
      path: "/work/second",
      createdAt: "2026-01-02",
      updatedAt: "2026-01-02",
    };
    const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));
    api.moveProject.mockRejectedValue(new Error("Сервер недоступен"));

    renderApp("/threads/newer");
    const projectGroup = screen
      .getByLabelText("Действия с проектом Проект")
      .closest(".project-group") as HTMLElement;
    fireEvent.click(within(projectGroup).getByLabelText("Действия с проектом Проект"));
    fireEvent.click(within(projectGroup).getByRole("button", { name: "Переместить ниже" }));

    expect(await within(projectGroup).findByRole("alert")).toHaveTextContent("Сервер недоступен");
  });
  it("opens a project-scoped editor without waiting for session creation", async () => {
    const secondProject = testProject("second", "Второй");
    const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));
    api.createProjectThread.mockReturnValue(new Promise(() => undefined));

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Второй" }));

    expect(
      await screen.findByRole("heading", { level: 1, name: "Новая задача" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Проект" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();
    expect(api.createProjectThread).not.toHaveBeenCalled();
  });

  it("sends the first message after navigating away without activating its thread", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const abandonedProject = testProject("abandoned-project", "Отменяемый");
    const api = mockConnection(snapshot([baseThread], [defaultProject(), abandonedProject]));
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Создать новую сессию в проекте Отменяемый",
      }),
    );
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Первое сообщение" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();

    creation.resolve({ thread: { ...baseThread, id: "abandoned", title: "Оставленная задача" } });
    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "abandoned",
        expect.objectContaining({ input: "Первое сообщение" }),
      ),
    );
    await waitFor(() => expect(newSessionDrafts.has(abandonedProject.id)).toBe(false));
    expect(api.sendReliable).toHaveBeenCalledOnce();

    expect(api.dispatch).not.toHaveBeenCalledWith({
      type: "thread",
      thread: expect.objectContaining({ id: "abandoned" }),
    });
    expect(screen.queryByText("Оставленная задача")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();
  });

  it("finishes an in-flight first send before opening another session in the same project", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Отправить один раз" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    const firstMessageId = (newSessionDrafts.get("project") as { submission: { id: string } })
      .submission.id;

    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    await act(async () => Promise.resolve());
    expect(api.createProjectThread).toHaveBeenCalledOnce();
    creation.resolve({ thread: { ...baseThread, id: "created" } });

    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce());
    expect(api.sendReliable).toHaveBeenCalledWith(
      "created",
      expect.objectContaining({
        clientMessageId: firstMessageId,
        input: "Отправить один раз",
      }),
    );
    expect(await screen.findByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
    expect(screen.getByRole("heading", { level: 1, name: "Новая задача" })).toBeInTheDocument();
    expect(api.createProjectThread).toHaveBeenCalledOnce();

    api.createProjectThread.mockResolvedValue({ thread: { ...baseThread, id: "second" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Следующая задача" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledTimes(2));
    expect(api.sendReliable).toHaveBeenLastCalledWith(
      "second",
      expect.objectContaining({ input: "Следующая задача" }),
    );
  });

  it("applies settings and preserves immediate-send intent after leaving a new session", async () => {
    const settings = deferred<ThreadSummary>();
    const created = {
      ...baseThread,
      id: "created",
      settings: { collaborationMode: "default" as const },
    };
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.models = [
      {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ];
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockResolvedValue({ thread: created });
    api.updateThreadSettings.mockReturnValue(settings.promise);
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Составь план" } });
    fireEvent.click(screen.getByRole("button", { name: "Включить режим планирования" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
      metaKey: true,
    });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("created", {
        collaborationMode: "plan",
      }),
    );
    fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    expect(api.sendReliable).not.toHaveBeenCalled();
    settings.resolve({ ...created, settings: { collaborationMode: "plan" } });
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce());
    expect(api.sendQueuedNow).toHaveBeenCalledWith(
      "created",
      api.sendReliable.mock.calls[0]?.[1].clientMessageId,
    );
    await waitFor(() => expect(newSessionDrafts.has("project")).toBe(false));
    expect(
      screen.getByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();
  });

  it("continues first-send retries after switching to another session", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread
      .mockReturnValueOnce(creation.promise)
      .mockResolvedValue({ thread: { ...baseThread, id: "created" } });
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Повтори отправку" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    const creationId = api.createProjectThread.mock.calls[0]?.[1];
    fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    creation.reject(new ApiClientError("connection_failed", "Нет связи"));
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce(), { timeout: 2500 });
    expect(api.createProjectThread).toHaveBeenCalledTimes(2);
    expect(api.createProjectThread.mock.calls[1]?.[1]).toBe(creationId);
    expect(
      screen.getByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();
  });

  it("includes a pending image in the first send after leaving its editor", async () => {
    const imageRead = deferred<string>();
    class PendingFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      readAsDataURL() {
        void imageRead.promise.then((result) => {
          this.result = result;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("FileReader", PendingFileReader);
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockResolvedValue({ thread: { ...baseThread, id: "created" } });
    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Посмотри изображение" } });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "pending.png", { type: "image/png" })] },
    });
    fireEvent.keyDown(textbox, { key: "Enter" });
    fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    await act(async () => Promise.resolve());
    expect(api.createProjectThread).not.toHaveBeenCalled();
    imageRead.resolve("data:image/png;base64,aW1hZ2U=");
    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({
          input: "Посмотри изображение",
          images: ["data:image/png;base64,aW1hZ2U="],
          projectDraft: { projectId: "project", updatedAt: expect.any(Number) },
        }),
      ),
    );
    await waitFor(() => expect(newSessionDrafts.has("project")).toBe(false));
    expect(
      screen.getByRole("heading", { level: 1, name: "Новая задача в истории" }),
    ).toBeInTheDocument();
  });

  it("keeps each project editor independent while navigating between new sessions", async () => {
    const firstProject = testProject("first-project", "Первый");
    const secondProject = testProject("second-project", "Второй");
    const api = mockConnection(
      snapshot([baseThread], [defaultProject(), firstProject, secondProject]),
    );
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Первый" }));
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Первый черновик" } });
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Второй" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(""),
    );
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Первый" }));
    expect(await screen.findByDisplayValue("Первый черновик")).toBeInTheDocument();
    expect(api.createProjectThread).not.toHaveBeenCalled();
  });

  it("keeps the focused project draft without creating a session", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));

    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    fireEvent.change(textarea, { target: { value: "Сохрани редактор целиком" } });
    textarea.focus();
    textarea.setSelectionRange(7, 15);

    expect(screen.getByRole("heading", { name: "Что поручим Codex?" })).toBeInTheDocument();
    expect(screen.getByText("Введите сообщение или добавьте контекст.")).toBeInTheDocument();
    expect(screen.queryByText(/Готовим сессию|Получаем состояние/)).not.toBeInTheDocument();
    expect(api.createProjectThread).not.toHaveBeenCalled();

    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    await act(async () => Promise.resolve());
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBe(textarea);
    expect(textarea).toHaveFocus();
    expect(textarea.selectionStart).toBe(7);
    expect(textarea.selectionEnd).toBe(15);
    expect(textarea).toHaveValue("Сохрани редактор целиком");
    expect(screen.getByRole("heading", { name: "Что поручим Codex?" })).toBeInTheDocument();
    expect(screen.getByText("Введите сообщение или добавьте контекст.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Действия с задачей")).not.toBeInTheDocument();
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
  });

  it("reopens independent first-message drafts through each project's new-session button and after remount", async () => {
    const secondProject = testProject("second", "Второй");
    const api = mockConnection(snapshot([baseThread], [defaultProject(), secondProject]));
    let view = renderApp("/threads/newer");
    for (const projectName of ["Проект", "Второй"]) {
      fireEvent.click(
        screen.getByRole("button", { name: `Создать новую сессию в проекте ${projectName}` }),
      );
      const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.change(textbox, { target: { value: `Первое сообщение: ${projectName}` } });
      fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
      await waitFor(() => expect(sharedProjectDrafts.size).toBe(projectName === "Проект" ? 1 : 2));
    }
    for (const projectName of ["Проект", "Второй"]) {
      fireEvent.click(
        screen.getByRole("button", { name: `Создать новую сессию в проекте ${projectName}` }),
      );
      expect(
        await screen.findByDisplayValue(`Первое сообщение: ${projectName}`),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    }
    view.unmount();
    view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(await screen.findByDisplayValue("Первое сообщение: Проект")).toBeInTheDocument();
    expect(api.createProjectThread).not.toHaveBeenCalled();
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    view.unmount();
  });

  it("flushes a project draft when switching away immediately after typing", async () => {
    const api = mockConnection(snapshot([baseThread]));
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Последние введённые символы" },
    });
    fireEvent.click(screen.getByRole("link", { name: "Новая задача в истории" }));
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(await screen.findByDisplayValue("Последние введённые символы")).toBeInTheDocument();
    expect(api.createProjectThread).not.toHaveBeenCalled();
  });

  it("opens a blank new session after sending a restored project draft", async () => {
    const api = mockConnection(snapshot([baseThread]));
    sharedProjectDrafts.set("project", {
      input: "Дописанное сообщение",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 1,
    });
    api.createProjectThread.mockResolvedValue({
      thread: { ...baseThread, id: "created", title: "Новая задача" },
    });
    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(await screen.findByDisplayValue("Дописанное сообщение")).toBeInTheDocument();
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({ input: "Дописанное сообщение" }),
      ),
    );
    await waitFor(() => expect(newSessionDrafts.has("project")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(""),
    );
    expect(api.createProjectThread).toHaveBeenCalledOnce();
  });

  it("keeps pending controls open and applies only a user-changed settings patch", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.models = [
      {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
        serviceTiers: [],
        supportsPersonality: true,
      },
    ];
    appSnapshot.defaultReasoningEffort = "high";
    appSnapshot.taskDefaults = { personality: "friendly" };
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(api.createProjectThread).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole("button", { name: "Модель и уровень рассуждений" }));
    expect(screen.getByRole("dialog", { name: "Настройки модели" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Включить режим планирования" }));
    expect(api.updateThreadSettings).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Первое сообщение" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
    });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    creation.resolve({
      thread: {
        ...baseThread,
        id: "created",
        title: "Новая задача",
        settings: {
          collaborationMode: "default",
          reasoningEffort: "high",
          personality: "friendly",
        },
      },
    });

    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("created", {
        collaborationMode: "plan",
      }),
    );
    await waitFor(() =>
      expect(api.dispatch).toHaveBeenCalledWith({
        type: "thread",
        thread: expect.objectContaining({ id: "created" }),
      }),
    );
    expect(screen.getByRole("dialog", { name: "Настройки модели" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(api.updateThreadSettings).toHaveBeenCalledOnce();
  });

  it("ignores a legacy service-tier default after a collaboration-only edit", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.models = [
      {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ];
    appSnapshot.defaultReasoningEffort = "high";
    appSnapshot.taskDefaults = { serviceTier: "fast", personality: "friendly" };
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Включить режим планирования" }));

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Первое сообщение" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
    });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    creation.resolve({
      thread: {
        ...baseThread,
        id: "created",
        title: "Новая задача",
        settings: {
          collaborationMode: "default",
          reasoningEffort: "high",
          serviceTier: "fast",
          personality: "friendly",
        },
      },
    });

    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("created", {
        collaborationMode: "plan",
      }),
    );
    expect(api.updateThreadSettings).toHaveBeenCalledOnce();
  });

  it("skips settings RPC when pending Plan mode returns to the created default", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.models = [
      {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
        serviceTiers: [],
        supportsPersonality: true,
      },
    ];
    appSnapshot.defaultReasoningEffort = "high";
    appSnapshot.taskDefaults = { personality: "friendly" };
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Включить режим планирования" }));
    fireEvent.click(screen.getByRole("button", { name: "Выключить режим планирования" }));

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Первое сообщение" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
    });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    creation.resolve({
      thread: {
        ...baseThread,
        id: "created",
        title: "Новая задача",
        settings: {
          collaborationMode: "default",
          reasoningEffort: "high",
          personality: "friendly",
        },
      },
    });
    await waitFor(() =>
      expect(api.dispatch).toHaveBeenCalledWith({
        type: "thread",
        thread: expect.objectContaining({ id: "created" }),
      }),
    );

    expect(api.updateThreadSettings).not.toHaveBeenCalled();
  });

  it("submits once through the in-flight creation request and transfers its optimistic message", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Отправь без ожидания" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    expect(textarea).toHaveValue("Отправь без ожидания");
    expect(api.dispatch).not.toHaveBeenCalledWith({
      type: "optimistic.add",
      message: expect.anything(),
    });
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());

    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({ input: "Отправь без ожидания" }),
      ),
    );
    expect(textarea).toHaveValue("");
    expect(api.createProjectThread).toHaveBeenCalledOnce();
    expect(api.sendReliable).toHaveBeenCalledOnce();
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    expect(api.dispatch).toHaveBeenCalledWith({
      type: "optimistic.add",
      message: expect.objectContaining({
        threadId: "created",
        text: "Отправь без ожидания",
      }),
    });
  });

  it("keeps the first send claimed while its new session applies settings", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const draftTransfer = deferred<ThreadDraft | null>();
    const settingsUpdate = deferred<ThreadSummary>();
    const appSnapshot = snapshot([baseThread]);
    appSnapshot.models = [
      {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
        serviceTiers: [],
        supportsPersonality: false,
      },
    ];
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockReturnValue(creation.promise);
    api.updateThreadDraft.mockReturnValueOnce(draftTransfer.promise);
    api.updateThreadSettings.mockReturnValueOnce(settingsUpdate.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    fireEvent.change(textarea, { target: { value: "Не потеряй первое сообщение" } });
    creation.resolve({
      thread: {
        ...baseThread,
        id: "created",
        title: "Новая задача",
        settings: { collaborationMode: "default" },
      },
    });

    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Включить режим планирования" }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    draftTransfer.resolve({
      input: "Не потеряй первое сообщение",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 1,
    });
    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("created", {
        collaborationMode: "plan",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    settingsUpdate.resolve({
      ...baseThread,
      id: "created",
      title: "Новая задача",
      settings: { collaborationMode: "plan" },
    });

    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({ input: "Не потеряй первое сообщение" }),
      ),
    );
    expect(api.sendReliable).toHaveBeenCalledOnce();
  });

  it("waits for an in-flight image read before sending an early submission", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const imageRead = deferred<string>();
    class PendingFileReader {
      result: string | ArrayBuffer | null = null;
      error: DOMException | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      readAsDataURL(): void {
        void imageRead.promise.then((result) => {
          this.result = result;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("FileReader", PendingFileReader);
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Проверь изображение" } });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "screen.png", { type: "image/png" })] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    expect(api.createProjectThread).not.toHaveBeenCalled();
    expect(api.sendReliable).not.toHaveBeenCalled();
    imageRead.resolve("data:image/png;base64,aW1hZ2U=");

    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({
          input: "Проверь изображение",
          images: ["data:image/png;base64,aW1hZ2U="],
        }),
      ),
    );
  });

  it("merges concurrent delayed image reads into one early submission in selection order", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const reads = [deferred<string>(), deferred<string>()];
    let readIndex = 0;
    class PendingFileReader {
      result: string | ArrayBuffer | null = null;
      error: DOMException | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      readAsDataURL(): void {
        const read = reads[readIndex++]!;
        void read.promise.then((result) => {
          this.result = result;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("FileReader", PendingFileReader);
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    const fileInput = view.container.querySelector('input[type="file"]')!;
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Проверь оба изображения" } });
    fireEvent.change(fileInput, {
      target: { files: [new File(["first"], "first.png", { type: "image/png" })] },
    });
    fireEvent.change(fileInput, {
      target: { files: [new File(["second"], "second.png", { type: "image/png" })] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    reads[1]!.resolve("data:image/png;base64,c2Vjb25k");
    await act(async () => Promise.resolve());
    expect(api.sendReliable).not.toHaveBeenCalled();
    reads[0]!.resolve("data:image/png;base64,Zmlyc3Q=");

    await waitFor(() =>
      expect(api.sendReliable).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({
          images: ["data:image/png;base64,Zmlyc3Q=", "data:image/png;base64,c2Vjb25k"],
        }),
      ),
    );
  });

  it("keeps a delayed next-draft image on the activated thread after early-submit success", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    const imageRead = deferred<string>();
    class PendingFileReader {
      result: string | ArrayBuffer | null = null;
      error: DOMException | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      readAsDataURL(): void {
        void imageRead.promise.then((result) => {
          this.result = result;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("FileReader", PendingFileReader);
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);
    api.sendReliable.mockReturnValue(delivery.promise);

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Отправь сообщение" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["next"], "next.png", { type: "image/png" })] },
    });

    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce());
    delivery.resolve("delivered");
    await act(async () => Promise.resolve());
    expect(api.updateThreadDraft).not.toHaveBeenCalledWith(
      "",
      expect.anything(),
      expect.anything(),
    );

    imageRead.resolve("data:image/png;base64,bmV4dA==");

    expect(await screen.findByAltText("next.png")).toBeInTheDocument();
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({
          images: [
            expect.objectContaining({
              name: "next.png",
              url: "data:image/png;base64,bmV4dA==",
            }),
          ],
        }),
        { keepalive: false },
      ),
    );
    expect(api.updateThreadDraft.mock.calls.some(([id]) => id === "")).toBe(false);
  });

  it("keeps text and images added after early-submit success as the next draft", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);
    api.sendReliable.mockReturnValue(delivery.promise);

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Черновик A" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    fireEvent.change(textarea, { target: { value: "Новый черновик B" } });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["new"], "new.png", { type: "image/png" })] },
    });
    expect(await screen.findByAltText("new.png")).toBeInTheDocument();

    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce());
    expect(api.sendReliable.mock.calls[0]?.[1]).not.toHaveProperty("images");
    delivery.resolve("delivered");

    await waitFor(() => expect(textarea).toHaveValue("Новый черновик B"));
    expect(screen.getByAltText("new.png")).toBeInTheDocument();
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "created",
        expect.objectContaining({
          input: "Новый черновик B",
          images: [expect.objectContaining({ name: "new.png" })],
        }),
        { keepalive: false },
      ),
    );
  });

  it("merges the submitted draft with newer edits when early sending fails", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);
    api.sendReliable.mockReturnValue(delivery.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Черновик A" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    fireEvent.change(textarea, { target: { value: "Новый черновик B" } });
    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });
    await waitFor(() => expect(api.sendReliable).toHaveBeenCalledOnce());
    delivery.reject(new Error("Отправка недоступна"));

    expect(await screen.findByText("Отправка недоступна")).toBeInTheDocument();
    expect(textarea).toHaveValue("Черновик A\n\nНовый черновик B");
  });

  it("creates a session on voice stop and queues the recording for automatic sending", async () => {
    installMediaRecorder(async () => {
      return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    });
    const creation = deferred<{ thread: ThreadSummary }>();
    const upload = deferred<void>();
    const appSnapshot = snapshot([baseThread]);
    const api = mockConnection(appSnapshot);
    api.createProjectThread.mockReturnValue(creation.promise);
    api.queueVoiceRecording.mockReturnValue(upload.promise);
    api.readTranscriptionConfig.mockResolvedValue({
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
    });
    localStorage.setItem("codexnest.voiceInputMode", "draft");

    const view = renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    expect(await screen.findByText("Отправляем запись")).toBeInTheDocument();
    expect(view.container.querySelector(".composer .microphone")).not.toHaveClass("recording");
    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    expect(api.queueVoiceRecording).not.toHaveBeenCalled();
    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });
    await waitFor(() => expect(api.queueVoiceRecording).toHaveBeenCalledOnce());
    expect(api.queueVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "created", audio: expect.any(Blob), mode: "send" }),
    );
    expect(api.transcribe).not.toHaveBeenCalled();
    upload.resolve();
    expect(
      await screen.findByRole("heading", { name: "Новая задача", level: 1 }),
    ).toBeInTheDocument();
  });

  it("restores an early draft after creation fails without replacing the editor", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Верни этот черновик" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    creation.reject(new Error("Создание недоступно"));

    expect(await screen.findByText("Создание недоступно")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBe(textarea);
    expect(textarea).toHaveValue("");
    expect(screen.getByText("Верни этот черновик")).toBeInTheDocument();
    expect(newSessionDrafts.get("project")).toMatchObject({
      submission: { input: "Верни этот черновик" },
    });
    expect(screen.getByRole("button", { name: "Повторить" })).toBeEnabled();
    expect(api.sendReliable).not.toHaveBeenCalled();
  });

  it("restores an early draft in the same editor when reliable sending fails", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const api = mockConnection(snapshot([baseThread]));
    api.createProjectThread.mockReturnValue(creation.promise);
    api.sendReliable.mockRejectedValue(new Error("Отправка недоступна"));

    renderApp("/threads/newer");
    fireEvent.click(screen.getByRole("button", { name: "Создать новую сессию в проекте Проект" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Сообщение для Codex",
    });
    expect(api.createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Не потеряй после отправки" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    creation.resolve({ thread: { ...baseThread, id: "created", title: "Новая задача" } });

    expect(await screen.findByText("Отправка недоступна")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toBe(textarea);
    expect(textarea).toHaveValue("Не потеряй после отправки");
    expect(api.createProjectThread).toHaveBeenCalledOnce();
    expect(api.sendReliable).toHaveBeenCalledOnce();
  });

  it("opens global Codex settings and switches the saved server there", async () => {
    const api = mockConnection(snapshot([baseThread]));
    const onDisconnected = vi.fn();
    localStorage.setItem("codexnest.serverUrl", "https://pi.local");
    localStorage.setItem("codexnest.token", "secret");
    renderApp("/threads/newer", onDisconnected);

    fireEvent.click(screen.getByRole("link", { name: "Настройки" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Настройки" })).toBeInTheDocument();
    expect(api.readPermissionSettings).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("tab", { name: "Подключение" }));
    fireEvent.click(screen.getByRole("button", { name: "Сменить сервер" }));

    await waitFor(() => expect(onDisconnected).toHaveBeenCalledOnce());
    expect(localStorage.getItem("codexnest.serverUrl")).toBeNull();
    expect(localStorage.getItem("codexnest.token")).toBeNull();
  });

  it("tracks a mobile swipe and opens the session drawer after the threshold", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    textarea.focus();

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 180, clientY: 204 }] });

    expect(textarea).not.toHaveFocus();
    expect(frame).toHaveClass("drawer-dragging");
    expect(frame.style.getPropertyValue("--drawer-drag-progress")).toBe(String(100 / 300));
    expect(view.container.querySelector(".drawer-backdrop")).not.toBeNull();

    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).toHaveClass("open");
  });

  it("opens the session drawer from a swipe starting on a summary element", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const summary = document.createElement("summary");
    frame.append(summary);
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });

    fireEvent.touchStart(summary, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 180, clientY: 204 }] });

    expect(frame).toHaveClass("drawer-dragging");

    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).toHaveClass("open");
  });

  it("does not treat a touch on the project drag handle as a drawer swipe", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const handle = screen.getByTitle("Перетащить проект Проект");
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });

    fireEvent.touchStart(handle, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 200, clientY: 204 }] });
    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");
  });

  it("does not treat horizontal table scrolling as a drawer swipe", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const tableScroll = document.createElement("div");
    tableScroll.className = "markdown-table-scroll";
    frame.append(tableScroll);

    fireEvent.touchStart(tableScroll, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 200, clientY: 204 }] });
    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");
  });

  it("switches sessions after touch drift on a mobile drawer link", async () => {
    const other = { ...baseThread, id: "other", title: "Другая задача", updatedAt: 10 };
    const running = { ...baseThread, state: "running" as const, currentTurnId: "turn" };
    mockConnection(snapshot([running, other]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const context = connection.mock.results.at(-1)?.value;
    context.forceRefreshDetail.mockRejectedValueOnce(new Error("Ошибка старой сессии"));

    fireEvent.click(screen.getByRole("button", { name: "Принудительно обновить сессию" }));
    expect(await screen.findByText("Ошибка старой сессии")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));

    const otherLink = screen.getByRole("link", { name: "Другая задача" });
    fireEvent.touchStart(otherLink, { touches: [{ clientX: 220, clientY: 200 }] });
    const touchContinued = fireEvent.touchMove(frame, {
      touches: [{ clientX: 205, clientY: 202 }],
    });
    fireEvent.touchEnd(frame, { touches: [] });

    expect(touchContinued).toBe(true);
    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).toHaveClass("open");

    otherLink.addEventListener("click", (event) => event.preventDefault(), { once: true });
    fireEvent.click(otherLink);

    expect(screen.getByRole("heading", { level: 1, name: "Новая задача в истории" })).toBeVisible();
    expect(screen.getByText("Ошибка старой сессии")).toBeInTheDocument();
    expect(sidebar).toHaveClass("open");
    expect(manualNavigationIntent).toHaveBeenCalledOnce();

    fireEvent.click(otherLink);

    expect(await screen.findByRole("heading", { level: 1, name: "Другая задача" })).toBeVisible();
    expect(screen.queryByText("Ошибка старой сессии")).not.toBeInTheDocument();
    expect(sidebar).not.toHaveClass("open");
    expect(manualNavigationIntent).toHaveBeenCalledTimes(2);
    expect(view.container.querySelectorAll(".thread-link.active")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Другая задача" })).toHaveClass("active");
  });

  it("tracks a reverse swipe and closes the open session drawer after the threshold", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    textarea.focus();
    fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));

    expect(textarea).not.toHaveFocus();
    fireEvent.touchStart(frame, { touches: [{ clientX: 220, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 120, clientY: 204 }] });

    expect(frame).toHaveClass("drawer-dragging");
    expect(frame.style.getPropertyValue("--drawer-drag-progress")).toBe(String(1 - 100 / 300));

    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");
  });

  it("mirrors mobile drawer gestures when the sidebar is on the right", () => {
    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.sidebarSide", "right");
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    sidebar.style.right = "24px";
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });

    fireEvent.touchStart(frame, { touches: [{ clientX: 220, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 120, clientY: 204 }] });
    expect(frame).toHaveClass("drawer-dragging");
    expect(Number.parseFloat(frame.style.getPropertyValue("--drawer-drag-translate"))).toBeCloseTo(
      (300 * 1.04 + 24) * (1 - 100 / 300),
    );
    fireEvent.touchEnd(frame, { touches: [] });
    expect(sidebar).toHaveClass("open");

    fireEvent.touchStart(frame, { touches: [{ clientX: 100, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 200, clientY: 204 }] });
    fireEvent.touchEnd(frame, { touches: [] });
    expect(sidebar).not.toHaveClass("open");
  });

  it("keeps the drawer open after a short reverse swipe", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });
    fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));

    fireEvent.touchStart(frame, { touches: [{ clientX: 220, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 150, clientY: 202 }] });
    fireEvent.touchEnd(frame, { touches: [] });

    expect(sidebar).toHaveClass("open");
  });

  it("rejects short, vertical, leftward and multitouch drawer gestures", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 150, clientY: 202 }] });
    expect(frame).toHaveClass("drawer-dragging");
    fireEvent.touchEnd(frame, { touches: [] });
    expect(sidebar).not.toHaveClass("open");

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 95, clientY: 250 }] });
    expect(frame).not.toHaveClass("drawer-dragging");

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 40, clientY: 202 }] });
    expect(frame).not.toHaveClass("drawer-dragging");

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchStart(frame, {
      touches: [
        { clientX: 80, clientY: 200 },
        { clientX: 100, clientY: 220 },
      ],
    });
    fireEvent.touchMove(frame, { touches: [{ clientX: 200, clientY: 202 }] });
    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");
  });

  it("resets a drawer gesture on touch cancellation and ignores it on desktop", () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });

    fireEvent.touchStart(frame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 180, clientY: 202 }] });
    fireEvent.touchCancel(frame);

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");

    view.unmount();
    vi.mocked(window.matchMedia).mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const desktopView = renderApp("/threads/newer");
    const desktopFrame = desktopView.container.querySelector(".app-frame") as HTMLDivElement;
    const desktopSidebar = desktopView.container.querySelector(".sidebar") as HTMLElement;
    fireEvent.touchStart(desktopFrame, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchMove(desktopFrame, { touches: [{ clientX: 200, clientY: 202 }] });
    fireEvent.touchEnd(desktopFrame, { touches: [] });

    expect(desktopFrame).not.toHaveClass("drawer-dragging");
    expect(desktopSidebar).not.toHaveClass("open");
  });

  it("opens and closes the session drawer with Android Back", async () => {
    capacitor.getPlatform.mockReturnValue("android");
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(capacitor.addListener).toHaveBeenCalledOnce());
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    textarea.focus();

    act(() => capacitor.backHandler?.());
    expect(textarea).not.toHaveFocus();
    expect(sidebar).toHaveClass("open");

    await waitFor(() => expect(capacitor.addListener).toHaveBeenCalledTimes(2));
    act(() => capacitor.backHandler?.());
    expect(sidebar).not.toHaveClass("open");
  });

  it("leaves Android Back to an open viewer layer before toggling the drawer", async () => {
    capacitor.getPlatform.mockReturnValue("android");
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/threads/newer");
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(capacitor.addListener).toHaveBeenCalledOnce());
    const layer = document.createElement("div");
    layer.dataset.androidBackLayer = "";
    document.body.append(layer);

    act(() => capacitor.backHandler?.());

    expect(sidebar).not.toHaveClass("open");
    layer.remove();
  });

  it("leaves Android Back to Capacitor outside a session", async () => {
    capacitor.getPlatform.mockReturnValue("android");
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    renderApp("/settings");
    await act(async () => Promise.resolve());

    expect(capacitor.addListener).not.toHaveBeenCalled();
  });

  it("remembers the last opened non-archived session per server without being cleared by board, workers or settings", async () => {
    const older = { ...baseThread, id: "older", title: "Старая задача", updatedAt: 10 };
    const child = {
      ...baseThread,
      id: "worker-child",
      title: "Воркерная сессия",
      updatedAt: 5,
      relation: {
        kind: "subagent" as const,
        sessionId: "worker-child-session",
        parentThreadId: older.id,
        nickname: null,
        role: null,
      },
    };
    const api = mockConnection(snapshot([older, baseThread, child]));

    const firstServer = renderApp("/threads/worker-child", () => undefined, "https://alpha.local/");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Воркерная сессия" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Доска задач" }));
    expect(await screen.findByRole("heading", { name: "Доска задач" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Настройки" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Настройки" })).toBeInTheDocument();
    firstServer.unmount();

    const secondServer = renderApp("/threads/older", () => undefined, "https://beta.local");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Старая задача" }),
    ).toBeInTheDocument();
    secondServer.unmount();

    api.readKanban.mockClear();
    const alphaRoot = renderApp("/", () => undefined, "https://alpha.local");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Воркерная сессия" }),
    ).toBeInTheDocument();
    expect(alphaRoot.container.querySelector(".sidebar")).not.toHaveClass("open");
    expect(api.readKanban).not.toHaveBeenCalled();
    alphaRoot.unmount();

    const betaRoot = renderApp("/", () => undefined, "https://beta.local/");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Старая задача" }),
    ).toBeInTheDocument();
    expect(api.readKanban).not.toHaveBeenCalled();
    betaRoot.unmount();

    mockConnection(snapshot([older, baseThread, { ...child, archived: true }]));
    const fallbackRoot = renderApp("/", () => undefined, "https://alpha.local");
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    fallbackRoot.unmount();

    const emptyApi = mockConnection(snapshot([]));
    const emptyDesktopRoot = renderApp("/", () => undefined, "https://alpha.local");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Открыть проекты" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));
    expect(emptyDesktopRoot.container.querySelector(".sidebar")).not.toHaveClass("open");
    expect(emptyDesktopRoot.container.querySelector(".drawer-backdrop")).toBeNull();
    expect(emptyApi.readKanban).not.toHaveBeenCalled();
  });

  it("opens the mobile drawer over the remembered session after snapshot loads without reading kanban or acknowledging prematurely", async () => {
    const older = { ...baseThread, id: "older", title: "Прошлая сессия", updatedAt: 10 };
    localStorage.setItem(
      `codexnest.lastThread.v1:${encodeURIComponent("https://pi.local")}`,
      "older",
    );
    const loadingApi = mockConnection(null);
    mockMobileViewport();

    const view = renderApp("/");
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    expect(sidebar).not.toHaveClass("open");
    expect(screen.getByText("Получаем состояние Codex…")).toBeInTheDocument();
    expect(loadingApi.readKanban).not.toHaveBeenCalled();

    const loadedApi = mockConnection(snapshot([baseThread, older]));
    view.rerender(
      <MemoryRouter initialEntries={["/"]} useTransitions={false}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "Прошлая сессия" }),
    ).toBeInTheDocument();
    expect(sidebar).toHaveClass("open");
    expect(loadedApi.readKanban).not.toHaveBeenCalled();
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).not.toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Закрыть меню" }));
    expect(sidebar).not.toHaveClass("open");
    await waitFor(() => expect(acknowledgePendingThreadMock).toHaveBeenCalledWith("older"));
    expect(acknowledgePendingThreadMock).toHaveBeenCalledOnce();

    mockConnection(
      snapshot([
        baseThread,
        { ...older, title: "Обновлённая прошлая сессия", updatedAt: older.updatedAt + 1 },
      ]),
    );
    view.rerender(
      <MemoryRouter initialEntries={["/"]} useTransitions={false}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(sidebar).not.toHaveClass("open");
  });

  it("closes the starting mobile drawer without acknowledging the background session when picking another session or board", async () => {
    const other = { ...baseThread, id: "other", title: "Другая сессия", updatedAt: 10 };
    const api = mockConnection(snapshot([baseThread, other]));
    mockMobileViewport();

    const sessionView = renderApp("/");
    const sessionSidebar = sessionView.container.querySelector(".sidebar") as HTMLElement;
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(sessionSidebar).toHaveClass("open");
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
    expect(
      localStorage.getItem(`codexnest.lastThread.v1:${encodeURIComponent("https://pi.local")}`),
    ).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Другая сессия" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Другая сессия" }),
    ).toBeInTheDocument();
    expect(sessionSidebar).not.toHaveClass("open");
    await waitFor(() => expect(acknowledgePendingThreadMock).toHaveBeenCalledWith("other"));
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalledWith(baseThread.id);
    expect(
      localStorage.getItem(`codexnest.lastThread.v1:${encodeURIComponent("https://pi.local")}`),
    ).toBe("other");
    sessionView.unmount();

    acknowledgePendingThreadMock.mockClear();
    const boardApi = mockConnection(snapshot([baseThread, other]));
    const boardView = renderApp("/");
    const boardSidebar = boardView.container.querySelector(".sidebar") as HTMLElement;
    expect(
      await screen.findByRole("heading", { level: 1, name: "Другая сессия" }),
    ).toBeInTheDocument();
    expect(boardSidebar).toHaveClass("open");

    fireEvent.click(screen.getByRole("link", { name: "Доска проекта Проект" }));
    expect(await screen.findByRole("heading", { name: "Доска задач" })).toBeInTheDocument();
    expect(boardSidebar).not.toHaveClass("open");
    expect(boardApi.readKanban).toHaveBeenCalledOnce();
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
    expect(
      localStorage.getItem(`codexnest.lastThread.v1:${encodeURIComponent("https://pi.local")}`),
    ).toBe("other");
    expect(api.readKanban).not.toHaveBeenCalled();
  });

  it("closes the starting mobile drawer when widening past 820px and opens on empty root when shrinking to 820px", async () => {
    const viewport = mockControllableMobileViewport(true);
    const api = mockConnection(snapshot([baseThread]));

    const view = renderApp("/");
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(sidebar).toHaveClass("open");
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
    expect(api.readKanban).not.toHaveBeenCalled();

    act(() => viewport.setMobile(false));

    await waitFor(() => expect(sidebar).not.toHaveClass("open"));
    await waitFor(() => expect(acknowledgePendingThreadMock).toHaveBeenCalledWith(baseThread.id));
    expect(screen.getByRole("heading", { level: 1, name: baseThread.title })).toBeInTheDocument();
    expect(api.readKanban).not.toHaveBeenCalled();
    view.unmount();

    const emptyViewport = mockControllableMobileViewport(false);
    mockConnection(snapshot([]));
    const emptyView = renderApp("/");
    const emptySidebar = emptyView.container.querySelector(".sidebar") as HTMLElement;
    expect(emptySidebar).not.toHaveClass("open");
    expect(
      screen.getByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Открыть проекты" })).not.toBeInTheDocument();

    act(() => emptyViewport.setMobile(true));

    await waitFor(() => expect(emptySidebar).toHaveClass("open"));
    expect(
      screen.getByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Открыть проекты" })).toBeInTheDocument();

    act(() => emptyViewport.setMobile(false));
    await waitFor(() => expect(emptySidebar).not.toHaveClass("open"));
    expect(screen.queryByRole("button", { name: "Открыть проекты" })).not.toBeInTheDocument();
  });

  it("waits for native pending notification lookup and opens the target thread immediately acknowledged with a closed drawer", async () => {
    const other = { ...baseThread, id: "other", title: "Уведомление из пуша", updatedAt: 5 };
    capacitor.getPlatform.mockReturnValue("android");
    capacitor.isNativePlatform.mockReturnValue(true);
    mockConnection(snapshot([baseThread, other]));
    mockMobileViewport();

    let pushReady = false;
    let capturedNavigate: ((to: string) => void) | null = null;
    usePushNotificationsMock.mockImplementation((navigate) => {
      capturedNavigate = navigate;
      return {
        markManualNavigationIntent: manualNavigationIntent,
        pendingThreadChecked: pushReady,
      };
    });

    const view = renderApp("/");
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    const openStates: boolean[] = [sidebar.classList.contains("open")];
    const observer = new MutationObserver(() => {
      openStates.push(sidebar.classList.contains("open"));
    });
    observer.observe(sidebar, { attributes: true, attributeFilter: ["class"] });

    await act(async () => {});
    expect(sidebar).not.toHaveClass("open");
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
    expect(capturedNavigate).not.toBeNull();

    act(() => {
      pushReady = true;
      capturedNavigate?.("/threads/other");
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Уведомление из пуша" }),
    ).toBeInTheDocument();
    expect(sidebar).not.toHaveClass("open");
    expect(openStates.every((open) => !open)).toBe(true);
    await waitFor(() => expect(acknowledgePendingThreadMock).toHaveBeenCalledWith("other"));
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalledWith(baseThread.id);
    observer.disconnect();
    view.unmount();

    acknowledgePendingThreadMock.mockClear();
    localStorage.clear();
    pushReady = false;
    const noPendingView = renderApp("/");
    const noPendingSidebar = noPendingView.container.querySelector(".sidebar") as HTMLElement;
    await act(async () => {});
    expect(noPendingSidebar).not.toHaveClass("open");

    pushReady = true;
    noPendingView.rerender(
      <MemoryRouter initialEntries={["/"]} useTransitions={false}>
        <ThemedApp
          settings={{ baseUrl: "https://pi.local", token: "secret" }}
          onDisconnected={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(noPendingSidebar).toHaveClass("open");
    expect(acknowledgePendingThreadMock).not.toHaveBeenCalled();
  });

  it("opens the drawer over the existing empty state when mobile root has no open sessions and supports right sidebar", async () => {
    mockConnection(snapshot([{ ...baseThread, archived: true }]));
    mockMobileViewport();

    const emptyView = renderApp("/");
    const emptySidebar = emptyView.container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(emptySidebar).toHaveClass("open"));
    expect(
      screen.getByRole("heading", { level: 1, name: "Нет открытых сессий" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Создайте сессию в проекте" }),
    ).toBeInTheDocument();
    const openProjectsButton = screen.getByRole("button", { name: "Открыть проекты" });
    expect(openProjectsButton).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Закрыть меню" }));
    expect(emptySidebar).not.toHaveClass("open");
    fireEvent.click(openProjectsButton);
    expect(emptySidebar).toHaveClass("open");
    emptyView.unmount();

    localStorage.setItem("codexnest.layoutDefaultsVersion", "1");
    localStorage.setItem("codexnest.sidebarSide", "right");
    mockConnection(snapshot([baseThread]));
    const rightView = renderApp("/");
    const rightSidebar = rightView.container.querySelector(".sidebar") as HTMLElement;
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(rightSidebar).toHaveClass("open");
    expect(rightView.container.querySelector(".app-frame")).toHaveAttribute(
      "data-sidebar-side",
      "right",
    );
    rightView.unmount();

    // Direct entry / reload on /threads/:id on mobile keeps the drawer closed.
    const directThreadView = renderApp("/threads/newer");
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(directThreadView.container.querySelector(".sidebar")).not.toHaveClass("open");
  });

  it("closes the open mobile drawer via a swipe starting on the drawer backdrop while keeping tap dismissal", async () => {
    mockConnection(snapshot([baseThread]));
    mockMobileViewport();

    const view = renderApp("/");
    const frame = view.container.querySelector(".app-frame") as HTMLDivElement;
    const sidebar = view.container.querySelector(".sidebar") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      ...sidebar.getBoundingClientRect(),
      width: 300,
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: baseThread.title }),
    ).toBeInTheDocument();
    expect(sidebar).toHaveClass("open");

    const backdrop = view.container.querySelector(".drawer-backdrop") as HTMLButtonElement;
    expect(backdrop).not.toBeNull();
    fireEvent.touchStart(backdrop, { touches: [{ clientX: 340, clientY: 200 }] });
    fireEvent.touchMove(frame, { touches: [{ clientX: 220, clientY: 204 }] });
    expect(frame).toHaveClass("drawer-dragging");
    fireEvent.touchEnd(frame, { touches: [] });

    expect(frame).not.toHaveClass("drawer-dragging");
    expect(sidebar).not.toHaveClass("open");

    fireEvent.click(screen.getByRole("button", { name: "Открыть список задач" }));
    expect(sidebar).toHaveClass("open");
    const reopenedBackdrop = view.container.querySelector(".drawer-backdrop") as HTMLButtonElement;
    fireEvent.touchStart(reopenedBackdrop, { touches: [{ clientX: 340, clientY: 200 }] });
    fireEvent.touchEnd(frame, { touches: [] });
    fireEvent.click(reopenedBackdrop);
    expect(sidebar).not.toHaveClass("open");
  });

  it("marks scheduled run threads in the sidebar and opens the /schedules page", async () => {
    const scheduledOnly: ThreadSummary = {
      ...baseThread,
      id: "sched-thread-1",
      title: "Проверка релизов",
      scheduledRun: {
        scheduleId: "sched-1",
        scheduleName: "Утренний аудит",
        runId: "run-1",
      },
    };
    const scheduledWorker: ThreadSummary = {
      ...baseThread,
      id: "sched-thread-2",
      title: "Сводка QA",
      scheduledRun: {
        scheduleId: "sched-2",
        scheduleName: "Ночной прогон",
        runId: "run-2",
      },
      workerSession: { name: "Контролёр" },
    };
    mockConnection(snapshot([scheduledOnly, scheduledWorker]));

    renderApp("/threads/sched-thread-1");

    const scheduledLink = screen.getByRole("link", { name: "Проверка релизов" });
    expect(scheduledLink).toHaveAttribute(
      "aria-description",
      "Задача по расписанию: Утренний аудит",
    );
    expect(
      scheduledLink.querySelector(
        '.thread-link-schedule-badge[title="Задача по расписанию: Утренний аудит"]',
      ),
    ).not.toBeNull();

    const combinedLink = screen.getByRole("link", { name: "Сводка QA" });
    expect(combinedLink).toHaveAttribute(
      "aria-description",
      "Задача по расписанию: Ночной прогон. Сессия работника",
    );
    expect(combinedLink.querySelectorAll(".thread-link-worker-title svg")).toHaveLength(2);

    fireEvent.click(screen.getByRole("link", { name: "Расписание" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Расписание" }),
    ).toBeInTheDocument();
  });

  it("defaults collapseThoughts to true with legacy migration, persists expanded/collapsed on toggle, and passes it to ThreadPage", async () => {
    const thoughtThread: ThreadSummary = {
      ...baseThread,
      id: "thought-thread",
      title: "Мысли агента",
      state: "completed",
      currentTurnId: null,
    };
    const setupConnection = () => {
      const appSnapshot = snapshot([thoughtThread]);
      mockConnection(appSnapshot);
      const conn = connection() as {
        state: { details: Record<string, ThreadDetail> };
      };
      conn.state.details["thought-thread"] = {
        summary: thoughtThread,
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: null,
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1,
            completedAt: 10,
            durationMs: 9,
            progress: {
              startedAt: 1,
              explanation: null,
              steps: [],
              filesChanged: 0,
              additions: 0,
              deletions: 0,
            },
            items: [
              {
                type: "userMessage",
                id: "u-1",
                status: "completed",
                text: "Проверь сворачивание мыслей",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "reasoning",
                id: "r-1",
                status: "completed",
                text: "Анализирую структуру настроек",
                images: [],
                timestamp: 2,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "a-1",
                status: "completed",
                text: "Готово, проверил.",
                images: [],
                timestamp: 3,
                phase: "final_answer",
              },
            ],
          },
        ],
      };
    };

    // 1. Fresh device (empty localStorage): enabled by default, key is not written on mount.
    setupConnection();
    const initialView = renderApp("/settings");
    const initialToggle = await screen.findByRole("switch", { name: "Сворачивать ход мыслей" });
    expect(initialToggle).toBeChecked();
    expect(localStorage.getItem("codexnest.collapseThoughts")).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Мысли агента" }));
    expect(await screen.findByText("Готово, проверил.")).toBeInTheDocument();
    const initialThoughtToggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(initialThoughtToggle.querySelector(".sr-only")).toHaveTextContent("Ход мыслей:");
    expect(initialThoughtToggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(
      initialThoughtToggle.querySelector(".thought-collapse-summary-preview"),
    ).toHaveTextContent("Анализирую структуру настроек");
    expect(initialThoughtToggle.querySelector(".thought-collapse-meta")).toHaveTextContent("1 шаг");
    initialView.unmount();

    // 2. Legacy auto-saved "false" from earlier build migrates to default true without rewriting on mount.
    localStorage.setItem("codexnest.collapseThoughts", "false");
    setupConnection();
    const migratedView = renderApp("/settings");
    const migratedToggle = await screen.findByRole("switch", { name: "Сворачивать ход мыслей" });
    expect(migratedToggle).toBeChecked();
    expect(localStorage.getItem("codexnest.collapseThoughts")).toBe("false");

    // 3. Explicit opt-out saves "expanded" and restores false after reload.
    fireEvent.click(migratedToggle);
    expect(migratedToggle).not.toBeChecked();
    expect(localStorage.getItem("codexnest.collapseThoughts")).toBe("expanded");
    migratedView.unmount();

    setupConnection();
    const expandedView = renderApp("/settings");
    const expandedToggle = await screen.findByRole("switch", { name: "Сворачивать ход мыслей" });
    expect(expandedToggle).not.toBeChecked();
    fireEvent.click(screen.getByRole("link", { name: "Мысли агента" }));
    expect(await screen.findByText("Готово, проверил.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ход мыслей/ })).not.toBeInTheDocument();
    expandedView.unmount();

    // 4. Re-enabling saves "collapsed" and restores true after reload.
    setupConnection();
    const reenableView = renderApp("/settings");
    const reenableToggle = await screen.findByRole("switch", { name: "Сворачивать ход мыслей" });
    expect(reenableToggle).not.toBeChecked();
    fireEvent.click(reenableToggle);
    expect(reenableToggle).toBeChecked();
    expect(localStorage.getItem("codexnest.collapseThoughts")).toBe("collapsed");
    reenableView.unmount();

    setupConnection();
    const collapsedView = renderApp("/settings");
    expect(await screen.findByRole("switch", { name: "Сворачивать ход мыслей" })).toBeChecked();
    fireEvent.click(screen.getByRole("link", { name: "Мысли агента" }));
    expect(await screen.findByText("Готово, проверил.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ход мыслей/ })).toBeInTheDocument();
    collapsedView.unmount();
  });

  it.each([
    "/workers/processes",
    "/workers/processes/proc-1",
    "/workers/processes/proc-1?session=s1",
  ])(
    "redirects %s to /workers and renders the workers catalogue without a Processes tab",
    async (initialPath) => {
      mockConnection(snapshot([baseThread]));
      let currentLocation = "";

      function LocationProbe() {
        const location = useLocation();
        currentLocation = `${location.pathname}${location.search}`;
        return null;
      }

      render(
        <I18nProvider>
          <MemoryRouter initialEntries={[initialPath]} useTransitions={false}>
            <LocationProbe />
            <ThemedApp
              settings={{ baseUrl: "https://pi.local", token: "secret" }}
              onDisconnected={() => undefined}
            />
          </MemoryRouter>
        </I18nProvider>,
      );

      await waitFor(() => {
        expect(currentLocation).toBe("/workers");
      });
      const heading = await screen.findByRole("heading", { level: 1, name: "Работники" });
      expect(heading).not.toHaveClass("sr-only");
      expect(screen.queryByRole("link", { name: "Процессы" })).not.toBeInTheDocument();
      expect(
        screen.queryByRole("navigation", { name: "Раздел работников" }),
      ).not.toBeInTheDocument();
    },
  );

  it("prefetches the workers catalogue on hover/focus and during idle without breaking mocks lacking workerCatalogue", async () => {
    vi.useFakeTimers();
    const api = mockConnection(snapshot([baseThread]));
    const view = renderApp("/threads/newer");

    const workersLink = screen.getByRole("link", { name: "Работники" });
    expect(api.workerCatalogue).not.toHaveBeenCalled();

    fireEvent.pointerEnter(workersLink);
    fireEvent.focus(workersLink);
    expect(api.workerCatalogue).toHaveBeenCalledTimes(1);
    expect(api.workerCatalogue).toHaveBeenCalledWith(["project"]);

    await vi.advanceTimersByTimeAsync(200);
    expect(api.workerCatalogue).toHaveBeenCalledTimes(1);
    view.unmount();

    const idleApi = mockConnection(snapshot([baseThread]));
    const idleView = renderApp("/threads/newer");
    expect(idleApi.workerCatalogue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(idleApi.workerCatalogue).toHaveBeenCalledTimes(1);
    expect(idleApi.workerCatalogue).toHaveBeenCalledWith(["project"]);
    idleView.unmount();

    const partialApi = mockConnection(snapshot([baseThread]));
    Reflect.deleteProperty(partialApi, "workerCatalogue");
    const partialView = renderApp("/threads/newer");
    fireEvent.pointerEnter(screen.getByRole("link", { name: "Работники" }));
    fireEvent.focus(screen.getByRole("link", { name: "Работники" }));
    await vi.advanceTimersByTimeAsync(200);
    partialView.unmount();
    vi.useRealTimers();
  });
});

function ThemedApp(props: Omit<React.ComponentProps<typeof App>, "theme" | "onThemeChange">) {
  return <App {...props} {...useTheme()} />;
}

function expandSidebarSubagents(title: RegExp) {
  const sidebar = document.querySelector(".sidebar") as HTMLElement;
  const branch = within(sidebar)
    .getByRole("link", { name: title })
    .closest(".thread-branch-row") as HTMLElement;
  fireEvent.click(within(branch).getByRole("button", { name: "Показать субагентов" }));
}

/** Renders the application and settles its initial effects. */
async function renderList(...args: Parameters<typeof renderApp>) {
  const view = renderApp(...args);
  await act(async () => {});
  return view;
}

function renderApp(path: string, onDisconnected = () => undefined, baseUrl = "https://pi.local") {
  return render(
    <MemoryRouter initialEntries={[path]} useTransitions={false}>
      <ThemedApp settings={{ baseUrl, token: "secret" }} onDisconnected={onDisconnected} />
    </MemoryRouter>,
  );
}

function statusFor(title: string | RegExp): Element {
  const status = screen.getByRole("link", { name: title }).querySelector(".status");
  if (!status) throw new Error(`Missing status for ${title}`);
  return status;
}

function mockMobileViewport() {
  vi.mocked(window.matchMedia).mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
}

function mockControllableMobileViewport(initialMobile: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const query = {
    matches: initialMobile,
    media: "(max-width: 820px)",
    addEventListener: vi.fn((event: string, listener: (event: MediaQueryListEvent) => void) => {
      if (event === "change") listeners.add(listener);
    }),
    removeEventListener: vi.fn((event: string, listener: (event: MediaQueryListEvent) => void) => {
      if (event === "change") listeners.delete(listener);
    }),
  };
  vi.mocked(window.matchMedia).mockImplementation((media) => {
    if (media === "(max-width: 820px)") return query as unknown as MediaQueryList;
    return {
      matches: false,
      media,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList;
  });
  return {
    setMobile(next: boolean) {
      query.matches = next;
      const event = { matches: next, media: query.media } as MediaQueryListEvent;
      listeners.forEach((listener) => listener(event));
    },
  };
}

function fireProjectPointer(
  target: Element,
  type: "pointercancel" | "pointerdown" | "pointermove" | "pointerup",
  {
    clientX,
    clientY,
    pointerId,
    pointerType = "mouse",
  }: {
    clientX: number;
    clientY: number;
    pointerId: number;
    pointerType?: "mouse" | "touch";
  },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: 0,
    cancelable: true,
    clientX,
    clientY,
  });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
  });
  fireEvent(target, event);
}

function setProjectDragBounds(
  container: HTMLElement,
  projectTops: number[],
  navigationBounds: { top: number; height: number } = { top: 0, height: 400 },
) {
  const projectTitles = Array.from(container.querySelectorAll<HTMLElement>(".project-title"));
  if (projectTitles.length !== projectTops.length) {
    throw new Error("Project drag test bounds do not match the rendered project count");
  }
  projectTitles.forEach((title, index) => {
    vi.spyOn(title, "getBoundingClientRect").mockReturnValue(testBounds(projectTops[index]!, 31));
  });
  const navigation = container.querySelector(".thread-nav") as HTMLElement;
  vi.spyOn(navigation, "getBoundingClientRect").mockReturnValue(
    testBounds(navigationBounds.top, navigationBounds.height),
  );
}

function testBounds(top: number, height: number): DOMRect {
  return {
    bottom: top + height,
    height,
    left: 0,
    right: 300,
    top,
    width: 300,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

function testProject(id: string, displayName: string): Project {
  return {
    id,
    displayName,
    path: `/work/${id}`,
    createdAt: "2026-01-02",
    updatedAt: "2026-01-02",
  };
}

function taskBoard(): KanbanBoard {
  const card = (id: string, title: string, stageId: string) => ({
    id,
    title,
    description: title,
    categoryId: null,
    stageId,
    classification: "ready" as const,
    error: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const run = (id: string, cardId: string, threadId: string, status: KanbanRun["status"]) => ({
    id,
    kind: "execute" as const,
    cardIds: [cardId],
    provider: "codex" as const,
    threadId,
    sessionUrl: null,
    status,
    error: null,
    createdAt: 1,
    updatedAt: 1,
  });
  return {
    id: "board",
    projectPath: "/work/project",
    revision: 1,
    stages: [
      { id: "todo", name: "К выполнению", description: "", role: "todo" },
      { id: "working", name: "В работе", description: "", role: "working" },
      { id: "waiting", name: "Ждёт ответа", description: "", role: "waiting" },
      { id: "ready", name: "Готовые", description: "", role: "ready" },
      { id: "done", name: "Опубликовано", description: "", role: "done" },
    ],
    categories: [],
    cards: [
      card("todo-card", "Новая идея", "todo"),
      card("working-card", "Исправить зависание", "working"),
      card("waiting-card", "Ответить про цвета", "waiting"),
      card("done-card", "Старая задача", "done"),
      { ...card("archived-card", "Убрана в архив", "waiting"), archivedAt: 2 },
    ],
    runs: [
      run("working-run", "working-card", "newer", "running"),
      {
        ...run("waiting-run", "waiting-card", "claude-session", "waiting"),
        provider: "claude" as const,
        sessionUrl: "http://127.0.0.1:4311/threads/claude-session",
      },
    ],
    createdAt: 1,
    updatedAt: 1,
  };
}

function defaultProject(): Project {
  return {
    id: "project",
    displayName: "Проект",
    path: "/work/project",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
}

function snapshot(threads: ThreadSummary[], projects: Project[] = [defaultProject()]): AppSnapshot {
  return {
    sequence: 1,
    uiLanguage: "ru",
    connection: { state: "ready", message: null, syncedAt: "2026-08-03T00:00:00.000Z" },
    projects,
    threads,
    forkOperations: [],
    attention: [],
    models: [],
  };
}

function mockConnection(
  appSnapshot: AppSnapshot | null,
  network: "connecting" | "connected" | "offline" = "connected",
) {
  const threads = appSnapshot?.threads ?? [];
  const api = {
    settings: { baseUrl: "https://codexnest.example", token: "token" },
    markRead: vi.fn().mockResolvedValue(undefined),
    markViewed: vi.fn().mockResolvedValue(undefined),
    updateThread: vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue(undefined),
    startTurn: vi.fn().mockResolvedValue({ turnId: "turn" }),
    sendQueuedNow: vi.fn().mockResolvedValue({ turnId: "turn" }),
    interrupt: vi.fn().mockResolvedValue(undefined),
    readProjectDraft: vi.fn(async (id: string) => sharedProjectDrafts.get(id) ?? null),
    updateProjectDraft: vi.fn(
      async (id: string, base: UpdateThreadDraftRequest, value: UpdateThreadDraftRequest) => {
        const current = sharedProjectDrafts.get(id);
        const draft = {
          ...mergeProjectDraft(current ?? base, base, value),
          updatedAt: Math.max(Date.now(), (current?.updatedAt ?? 0) + 1),
        };
        sharedProjectDrafts.set(id, draft);
        return draft;
      },
    ),
    createProjectThread: vi.fn(),
    // A board without tasks: every session of the project is listed under Sessions.
    readKanban: vi.fn().mockResolvedValue({ ...taskBoard(), cards: [], runs: [] }),
    createKanbanCard: vi.fn().mockResolvedValue({ ...taskBoard(), cards: [], runs: [] }),
    listSchedules: vi
      .fn()
      .mockResolvedValue({ provider: "codex", projects: [], tasks: [], sessions: [] }),
    workerCatalogue: vi.fn().mockResolvedValue({ common: [], projects: [] }),
    updateThreadDraft: vi.fn().mockImplementation(async (_id, draft) => ({
      ...draft,
      updatedAt: Date.now(),
    })),
    updateThreadSettings: vi.fn().mockImplementation(async (id, patch) => ({
      ...baseThread,
      id,
      settings: { ...baseThread.settings, ...patch },
    })),
    transcribe: vi.fn(),
    deleteProject: vi.fn(),
    moveProject: vi.fn(),
    dispatch: vi.fn(),
    readTranscriptionConfig: vi.fn().mockResolvedValue({
      providers: [],
      provider: null,
      localUrl: null,
      inputMode: "record",
      vocabulary: "",
      openAiApiKeyConfigured: false,
      openAiModel: "gpt-4o-transcribe",
      language: "ru",
      refineLocal: true,
      refinementModel: "gpt-5.6-luna",
      maxRecordingSeconds: 300,
      maxUploadBytes: 24 * 1024 * 1024,
    }),
    updateTranscriptionSettings: vi.fn(),
    readCodexRateLimits: vi.fn(),
    readAppSettings: vi.fn().mockResolvedValue(appUpdateStatus()),
    checkAppUpdate: vi.fn().mockResolvedValue(appUpdateStatus()),
    updateApp: vi.fn().mockResolvedValue(appUpdateStatus()),
    readCodexAccounts: vi.fn().mockResolvedValue({ currentAccountId: null, accounts: [] }),
    readTelegramSettings: vi.fn().mockResolvedValue({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    }),
    updateTelegramSettings: vi.fn().mockResolvedValue({
      enabled: false,
      tokenConfigured: false,
      chatId: null,
      botUsername: null,
      status: "disabled",
      lastError: null,
    }),
    testTelegramSettings: vi.fn().mockResolvedValue({
      ok: true,
      botUsername: null,
      message: "ok",
    }),
    readCodexSettings: vi.fn().mockResolvedValue({
      supported: true,
      unavailableReason: null,
      operation: "idle",
      activeTurnCount: 0,
      daemonStatus: "running",
      cliVersion: "0.144.6",
      appServerVersion: "0.144.6",
      latestVersion: null,
      updateAvailable: null,
      networkStatus: "unknown",
      networkMessage: null,
      proxy: {
        configured: true,
        protocol: "http",
        host: "proxy.example",
        port: 8000,
        username: "user",
        hasPassword: true,
        error: null,
      },
    }),
    checkCodex: vi.fn(),
    updateCodexProxy: vi.fn(),
    updateCodex: vi.fn(),
    restartCodex: vi.fn(),
    readPermissionSettings: vi.fn().mockResolvedValue({
      preset: "auto",
      version: "version-1",
      overridden: false,
      message: null,
    }),
    updatePermissionSettings: vi.fn(),
    sendReliable: vi.fn().mockResolvedValue("delivered"),
    queueVoiceRecording: vi.fn().mockResolvedValue(undefined),
  };
  connection.mockReturnValue({
    api,
    appActive: true,
    foregroundEpoch: 0,
    streamRecoveryEpoch: 0,
    state: {
      snapshot: appSnapshot,
      details: Object.fromEntries(
        threads.map((thread) => [
          thread.id,
          { summary: thread, turns: [], queuedMessages: [], olderTurnsCursor: null },
        ]),
      ),
      network,
      error: null,
      snapshotEpoch: 1,
    },
    dispatch: api.dispatch,
    reconnect: vi.fn(),
    refreshDetail: vi.fn().mockImplementation(async (id: string) => ({
      summary: threads.find((thread) => thread.id === id),
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
    })),
    forceRefreshDetail: vi.fn(),
    loadOlderDetail: vi.fn(),
    sendReliable: (
      threadId: string,
      body: QueueMessageRequest & { clientMessageId: string },
      onCommitted?: () => void,
    ) => {
      const delivery = api.sendReliable(threadId, body);
      onCommitted?.();
      return delivery.then((result: "delivered" | "pending") => {
        const source = body.projectDraft;
        if (source && sharedProjectDrafts.get(source.projectId)?.updatedAt === source.updatedAt)
          sharedProjectDrafts.delete(source.projectId);
        return result;
      });
    },
    queueVoiceRecording: api.queueVoiceRecording,
  });
  return api;
}

function appUpdateStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    supported: true,
    canUpdateWithActiveTurns: false,
    currentVersion: "0.1.4",
    latestVersion: "0.1.4",
    updateAvailable: false,
    operation: "idle",
    result: "none",
    message: null,
    checkedAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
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
