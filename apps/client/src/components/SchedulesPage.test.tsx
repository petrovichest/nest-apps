import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ModelOption,
  Project,
  ScheduledTask,
  ScheduledTaskProposalResponse,
  ScheduledTaskSessionOption,
  ScheduledTasksResponse,
  WorkerCatalogue,
} from "@codexnest/protocol";
import { I18nProvider } from "../i18n";
import { SchedulesPage } from "./SchedulesPage";

const connection = vi.hoisted(() => vi.fn());
vi.mock("../connection", () => ({ useConnection: connection }));

const projects: Project[] = [
  {
    id: "proj-alpha",
    displayName: "Alpha App",
    path: "/work/alpha",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
  {
    id: "proj-beta",
    displayName: "Beta Service",
    path: "/work/beta",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
];

const models: ModelOption[] = [
  {
    id: "gpt-5.4",
    displayName: "GPT 5.4",
    description: "",
    isDefault: true,
    reasoningEfforts: [
      { value: "low", description: null, isDefault: false },
      { value: "high", description: null, isDefault: true },
    ],
    serviceTiers: [],
    supportsPersonality: false,
  },
  {
    id: "gpt-5.4-mini",
    displayName: "GPT 5.4 Mini",
    description: "",
    isDefault: false,
    reasoningEfforts: [],
    serviceTiers: [],
    supportsPersonality: false,
  },
];

const workerCatalogue: WorkerCatalogue = {
  common: [],
  projects: [
    {
      projectId: "proj-alpha",
      workers: [
        {
          id: "worker-frontend",
          name: "Фронтенд",
          role: "UI инженер",
          projectKey: "key-alpha",
          instructions: "Inspect UI",
          settings: {},
          revision: 1,
        },
        {
          id: "worker-qa",
          name: "Контролёр",
          role: "QA проверка",
          projectKey: "key-alpha",
          instructions: "Check regressions",
          settings: {},
          revision: 1,
        },
      ],
    },
    {
      projectId: "proj-beta",
      workers: [
        {
          id: "worker-ops",
          name: "Дежурный",
          role: "Мониторинг сервисов",
          projectKey: "key-beta",
          instructions: "Check uptime",
          settings: {},
          revision: 1,
        },
      ],
    },
  ],
};

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "sched-1",
    projectKey: "key-alpha",
    projectPath: "/work/alpha",
    name: "Утренняя проверка",
    prompt: "Проверь статус релизов и отчёт по тестам",
    schedule: { kind: "cron", expression: "0 9 * * 1-5", timezone: "Europe/Moscow" },
    missedPolicy: "skip",
    notificationPolicy: "attention",
    provider: "codex",
    assignee: { kind: "session", settings: { collaborationMode: "default", model: "gpt-5.4" } },
    enabled: true,
    completedAt: null,
    nextRunAt: Date.UTC(2026, 11, 22, 6, 0, 0),
    lastRunAt: Date.UTC(2026, 11, 21, 6, 0, 0),
    lastRunStatus: "completed",
    runningRunId: null,
    memory: "## Последний курсор\nrelease-42",
    memoryUpdatedAt: Date.UTC(2026, 11, 21, 6, 5, 0),
    runs: [
      {
        id: "run-1",
        scheduleId: "sched-1",
        provider: "codex",
        threadId: "thread-101",
        sessionUrl: "/threads/thread-101",
        status: "completed",
        trigger: "schedule",
        model: "gpt-5.4",
        startedAt: Date.UTC(2026, 11, 21, 6, 0, 0),
        finishedAt: Date.UTC(2026, 11, 21, 6, 5, 0),
        summary: "Все проверки зелёные",
        error: null,
      },
      {
        id: "run-2",
        scheduleId: "sched-1",
        provider: "claude",
        threadId: "thread-claude-7",
        sessionUrl: "http://127.0.0.1:4311/threads/thread-claude-7",
        status: "failed",
        trigger: "manual",
        workerId: "worker-frontend",
        startedAt: Date.UTC(2026, 11, 20, 12, 0, 0),
        finishedAt: Date.UTC(2026, 11, 20, 12, 2, 0),
        summary: null,
        error: "Rate limit exceeded",
      },
    ],
    revision: 3,
    createdAt: Date.UTC(2026, 10, 1, 0, 0, 0),
    updatedAt: Date.UTC(2026, 11, 21, 6, 5, 0),
    ...overrides,
  };
}

const defaultSessions: ScheduledTaskSessionOption[] = [
  {
    id: "sess-alpha-active",
    title: "Релизный дежурный",
    projectKey: "key-alpha",
    projectPath: "/work/alpha",
    archived: false,
    updatedAt: Date.UTC(2026, 11, 21, 9, 0, 0),
  },
  {
    id: "sess-alpha-archived",
    title: "Старый разбор логов",
    projectKey: "key-alpha",
    projectPath: "/work/alpha",
    archived: true,
    updatedAt: Date.UTC(2026, 11, 10, 8, 30, 0),
  },
  {
    id: "sess-beta-active",
    title: "Beta мониторинг",
    projectKey: "key-beta",
    projectPath: "/work/beta",
    archived: false,
    updatedAt: Date.UTC(2026, 11, 21, 7, 15, 0),
  },
];

function makeListResponse(
  tasks: ScheduledTask[],
  sessions: ScheduledTaskSessionOption[] = defaultSessions,
): ScheduledTasksResponse {
  return {
    provider: "codex",
    projects: [
      {
        projectId: "proj-alpha",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        displayName: "Alpha App",
      },
      {
        projectId: "proj-beta",
        projectKey: "key-beta",
        projectPath: "/work/beta",
        displayName: "Beta Service",
      },
    ],
    tasks,
    sessions,
  };
}

function mockApi(
  tasks: ScheduledTask[] = [makeTask()],
  sessions: ScheduledTaskSessionOption[] = defaultSessions,
) {
  const api = {
    listSchedules: vi.fn().mockResolvedValue(makeListResponse(tasks, sessions)),
    readSchedule: vi.fn().mockImplementation(async (id: string) => {
      const found = tasks.find((task) => task.id === id);
      if (!found) throw new Error("Scheduled task not found");
      return found;
    }),
    createSchedule: vi.fn(),
    updateSchedule: vi.fn(),
    transferSchedule: vi.fn(),
    updateScheduleMemory: vi.fn(),
    runScheduleNow: vi.fn(),
    deleteSchedule: vi.fn().mockResolvedValue({ deleted: true, id: "sched-1" }),
    readScheduleProposal: vi.fn(),
    approveScheduleProposal: vi.fn(),
    rejectScheduleProposal: vi.fn().mockResolvedValue({ rejected: true, proposalId: "prop-1" }),
    workerCatalogue: vi.fn().mockResolvedValue(workerCatalogue),
  };
  connection.mockReturnValue({
    api,
    state: {
      snapshot: {
        projects,
        models,
        threads: [],
        attention: [],
        forkOperations: [],
        uiLanguage: "ru",
        sequence: 1,
        connection: { state: "ready", message: null, syncedAt: "2026-12-21T00:00:00Z" },
      },
    },
  });
  return api;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderSchedules(initialEntry = "/schedules", language: "ru" | "en" = "ru") {
  localStorage.setItem("codexnest.uiLanguage", language);
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route
            path="/schedules"
            element={<SchedulesPage projects={projects} onOpenNavigation={vi.fn()} />}
          />
          <Route path="/threads/:threadId" element={<div>Thread target</div>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("SchedulesPage", () => {
  it("groups tasks by project, filters by search and projectId, and toggles enabled state", async () => {
    const taskAlpha = makeTask({ id: "sched-a", name: "Ночной бэкап" });
    const taskBeta = makeTask({
      id: "sched-b",
      projectKey: "key-beta",
      projectPath: "/work/beta",
      name: "Проверка метрик",
      schedule: { kind: "interval", everyMinutes: 120 },
      provider: "claude",
      assignee: { kind: "worker", workerId: "worker-ops" },
    });
    const api = mockApi([taskAlpha, taskBeta]);
    api.updateSchedule.mockResolvedValue({ ...taskAlpha, enabled: false, revision: 4 });

    renderSchedules("/schedules");

    expect(await screen.findByText("Ночной бэкап")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Alpha App" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Beta Service" })).toBeInTheDocument();
    expect(screen.getByText("Каждые 2 ч")).toBeInTheDocument();
    expect(screen.getByText("Дежурный")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Перенести сюда" })).toBeInTheDocument();

    // Filter by search
    const search = screen.getByRole("searchbox", { name: "Поиск задач по названию или проекту" });
    fireEvent.change(search, { target: { value: "Beta" } });
    expect(screen.queryByText("Ночной бэкап")).not.toBeInTheDocument();
    expect(screen.getByText("Проверка метрик")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("Ночной бэкап")).toBeInTheDocument();

    // Toggle switch
    const toggle = screen.getByRole("switch", { name: "Выключить задачу «Ночной бэкап»" });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(api.updateSchedule).toHaveBeenCalledWith("sched-a", {
        enabled: false,
        revision: 3,
      });
    });
  });

  it("supports ?projectId filter and clears it cleanly", async () => {
    const taskAlpha = makeTask({ id: "sched-a", name: "Задача Альфа" });
    const taskBeta = makeTask({
      id: "sched-b",
      projectKey: "key-beta",
      projectPath: "/work/beta",
      name: "Задача Бета",
    });
    mockApi([taskAlpha, taskBeta]);

    renderSchedules("/schedules?projectId=proj-beta");

    expect(await screen.findByText("Задача Бета")).toBeInTheDocument();
    expect(screen.queryByText("Задача Альфа")).not.toBeInTheDocument();
    expect(screen.getByText("Проект: Beta Service")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Сбросить фильтр по проекту" }));
    expect(await screen.findByText("Задача Альфа")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/schedules");
  });

  it("creates once, interval, and cron tasks using searchable project/model pickers", async () => {
    const api = mockApi([]);
    const createdCron = makeTask({
      id: "sched-created-cron",
      projectKey: "key-beta",
      projectPath: "/work/beta",
      name: "Отчёт по пятницам",
      schedule: { kind: "cron", expression: "30 10 * * 1,5", timezone: "UTC" },
    });
    api.createSchedule
      .mockResolvedValueOnce(
        makeTask({
          id: "sched-created-once",
          name: "Разовый аудит",
          schedule: { kind: "once", runAt: Date.UTC(2026, 11, 25, 10, 0, 0) },
        }),
      )
      .mockResolvedValueOnce(
        makeTask({
          id: "sched-created-interval",
          name: "Пульс",
          schedule: { kind: "interval", everyMinutes: 180 },
        }),
      )
      .mockResolvedValueOnce(createdCron);

    renderSchedules("/schedules");
    await screen.findByText("Задач по расписанию пока нет");

    // 1. Create ONCE task
    fireEvent.click(screen.getAllByRole("button", { name: "Новая задача" })[0]!);
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Разовый аудит" } });
    fireEvent.change(screen.getByLabelText("Промпт"), { target: { value: "Проверь зависимости" } });
    fireEvent.click(screen.getByRole("button", { name: "Однократно" }));
    fireEvent.change(screen.getByLabelText("Дата и время запуска"), {
      target: { value: "2026-12-25T10:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));

    await waitFor(() => {
      expect(api.createSchedule).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          projectId: "proj-alpha",
          name: "Разовый аудит",
          prompt: "Проверь зависимости",
          schedule: { kind: "once", runAt: new Date("2026-12-25T10:00").getTime() },
          missedPolicy: "catch_up_once",
        }),
      );
    });

    // 2. Create INTERVAL task (3 hours = 180 minutes)
    fireEvent.click(screen.getByRole("button", { name: "Новая задача" }));
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Пульс" } });
    fireEvent.change(screen.getByLabelText("Промпт"), {
      target: { value: "Проверь здоровье API" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Периодически" }));
    fireEvent.change(screen.getByLabelText("Интервал запуска"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Единицы интервала"), { target: { value: "hours" } });
    fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));

    await waitFor(() => {
      expect(api.createSchedule).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          name: "Пульс",
          schedule: { kind: "interval", everyMinutes: 180 },
        }),
      );
    });

    // 3. Create CRON task with searchable project & model pickers
    fireEvent.click(screen.getByRole("button", { name: "Новая задача" }));
    fireEvent.click(screen.getByLabelText("Проект"));
    const projectSearch = screen.getByRole("combobox", { name: "Найти проект" });
    expect(projectSearch).toHaveFocus();
    fireEvent.change(projectSearch, { target: { value: "Beta" } });
    fireEvent.click(screen.getByRole("option", { name: /Beta Service/ }));

    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Отчёт по пятницам" } });
    fireEvent.change(screen.getByLabelText("Промпт"), { target: { value: "Собери итоги недели" } });
    fireEvent.click(screen.getByRole("button", { name: "По дням недели" }));
    fireEvent.change(screen.getByLabelText("Время запуска"), { target: { value: "10:30" } });
    // Default weekly days are [1, 3, 5]; toggle off Ср (3) -> 1,5
    fireEvent.click(screen.getByRole("button", { name: "Ср" }));
    fireEvent.change(screen.getByLabelText("Часовой пояс"), { target: { value: "UTC" } });

    // Pick model via SearchablePicker
    fireEvent.click(screen.getByLabelText("Модель"));
    const modelSearch = screen.getByRole("combobox", { name: "Поиск моделей" });
    expect(modelSearch).toHaveFocus();
    fireEvent.change(modelSearch, { target: { value: "Mini" } });
    fireEvent.click(screen.getByRole("option", { name: "GPT 5.4 Mini" }));

    fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));

    await waitFor(() => {
      expect(api.createSchedule).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          projectId: "proj-beta",
          name: "Отчёт по пятницам",
          schedule: { kind: "cron", expression: "30 10 * * 1,5", timezone: "UTC" },
          assignee: {
            kind: "session",
            settings: { collaborationMode: "default", model: "gpt-5.4-mini" },
          },
        }),
      );
    });
  });

  it("edits task settings, saves and clears memory, runs manually, renders run links, and deletes via dialog", async () => {
    const task = makeTask();
    const api = mockApi([task]);
    const updatedTask = {
      ...task,
      name: "Обновлённая проверка",
      assignee: { kind: "worker" as const, workerId: "worker-qa" },
      revision: 4,
    };
    api.updateSchedule.mockResolvedValue(updatedTask);
    api.updateScheduleMemory
      .mockResolvedValueOnce({ ...updatedTask, memory: "Новая память", revision: 5 })
      .mockResolvedValueOnce({ ...updatedTask, memory: "", revision: 6 });
    api.runScheduleNow.mockResolvedValue({ ...updatedTask, runningRunId: "run-now", revision: 7 });

    renderSchedules("/schedules?task=sched-1");

    expect(
      await screen.findByRole("heading", { level: 2, name: "Утренняя проверка" }),
    ).toBeInTheDocument();

    // Run history links: internal Link for codex, external <a> for claude
    const openLinks = screen.getAllByRole("link", { name: "Открыть сессию" });
    expect(openLinks).toHaveLength(2);
    expect(openLinks[0]).toHaveAttribute("href", "/threads/thread-101");
    expect(openLinks[0]).not.toHaveAttribute("target");
    expect(openLinks[1]).toHaveAttribute("href", "http://127.0.0.1:4311/threads/thread-claude-7");
    expect(openLinks[1]).toHaveAttribute("target", "_blank");
    expect(screen.getByText("Все проверки зелёные")).toBeInTheDocument();
    expect(screen.getByText("Rate limit exceeded")).toBeInTheDocument();

    // Edit name and switch assignee to project worker via searchable picker
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Обновлённая проверка" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Работник проекта" }));
    fireEvent.click(screen.getByLabelText("Работник проекта"));
    const workerSearch = screen.getByRole("combobox", { name: "Найти работника" });
    expect(workerSearch).toHaveFocus();
    fireEvent.change(workerSearch, { target: { value: "Контролёр" } });
    fireEvent.click(screen.getByRole("option", { name: /Контролёр/ }));

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(api.updateSchedule).toHaveBeenCalledWith(
        "sched-1",
        expect.objectContaining({
          revision: 3,
          name: "Обновлённая проверка",
          assignee: { kind: "worker", workerId: "worker-qa" },
        }),
      );
    });

    // Save and clear memory
    const memoryBox = screen.getByRole("textbox", { name: "Память задачи" });
    fireEvent.change(memoryBox, { target: { value: "Новая память" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить память" }));
    await waitFor(() => {
      expect(api.updateScheduleMemory).toHaveBeenCalledWith("sched-1", { memory: "Новая память" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Очистить" }));
    await waitFor(() => {
      expect(api.updateScheduleMemory).toHaveBeenCalledWith("sched-1", { memory: "" });
    });

    // Manual run from header
    fireEvent.click(screen.getAllByRole("button", { name: "Запустить сейчас" })[1]!);
    await waitFor(() => {
      expect(api.runScheduleNow).toHaveBeenCalledWith("sched-1");
    });

    // Delete with confirmation Dialog
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    const dialog = screen.getByRole("dialog", { name: "Удалить задачу по расписанию?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
    await waitFor(() => {
      expect(api.deleteSchedule).toHaveBeenCalledWith("sched-1");
    });
  });

  it("transfers a task from another app into the current app with a chosen model or worker", async () => {
    const foreignTask = makeTask({
      id: "sched-foreign",
      provider: "claude",
      assignee: {
        kind: "session",
        settings: { collaborationMode: "default", model: "claude-sonnet-4-6" },
      },
    });
    const transferredTask = {
      ...foreignTask,
      provider: "codex" as const,
      assignee: {
        kind: "session" as const,
        settings: { collaborationMode: "default" as const, model: "gpt-5.4" },
      },
      revision: 4,
    };
    const api = mockApi([foreignTask]);
    api.transferSchedule.mockResolvedValue(transferredTask);

    renderSchedules("/schedules");
    expect(await screen.findByText("Утренняя проверка")).toBeInTheDocument();

    // Click "Перенести сюда" on the card
    fireEvent.click(screen.getByRole("button", { name: "Перенести сюда" }));
    expect(await screen.findByText("Подтвердить перенос")).toBeInTheDocument();

    // Pick model for current app
    fireEvent.click(screen.getByLabelText("Модель"));
    fireEvent.click(screen.getByRole("option", { name: "GPT 5.4" }));

    fireEvent.click(screen.getByRole("button", { name: "Подтвердить перенос" }));
    await waitFor(() => {
      expect(api.transferSchedule).toHaveBeenCalledWith("sched-foreign", {
        assignee: {
          kind: "session",
          settings: { collaborationMode: "default", model: "gpt-5.4" },
        },
      });
    });
  });

  it("reviews, edits, and approves an update proposal with diff", async () => {
    const target = makeTask({
      id: "sched-1",
      name: "Старое имя",
      schedule: { kind: "interval", everyMinutes: 60 },
    });
    const proposalResponse: ScheduledTaskProposalResponse = {
      proposal: {
        id: "prop-update-1",
        action: "update",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: Date.UTC(2026, 11, 21, 10, 0, 0),
        target: { id: "sched-1", revision: 3 },
        reason: "Запускать реже, чтобы экономить лимиты",
        draft: {
          name: "Новое имя от агента",
          schedule: { kind: "interval", everyMinutes: 180 },
        },
      },
      targetTask: target,
    };
    const approvedTask = {
      ...target,
      name: "Моё уточнённое имя",
      schedule: { kind: "interval" as const, everyMinutes: 180 },
      revision: 4,
    };
    const api = mockApi([target]);
    api.readScheduleProposal.mockResolvedValue(proposalResponse);
    api.approveScheduleProposal.mockResolvedValue({ action: "update", task: approvedTask });

    renderSchedules("/schedules?proposal=prop-update-1");

    expect(
      await screen.findByRole("heading", { level: 2, name: "Предложение: изменить задачу" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Запускать реже, чтобы экономить лимиты")).toBeInTheDocument();
    const diffList = screen.getByText("Предложенные изменения").parentElement as HTMLElement;
    expect(within(diffList).getByText("Старое имя")).toBeInTheDocument();
    expect(within(diffList).getByText("Новое имя от агента")).toBeInTheDocument();

    // User edits name before approving
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Моё уточнённое имя" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));

    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-update-1", {
        name: "Моё уточнённое имя",
      });
      expect(screen.getByTestId("location")).toHaveTextContent("/schedules?task=sched-1");
    });
  });

  it("reviews and rejects a delete proposal, and renders English UI correctly", async () => {
    const target = makeTask({ id: "sched-1", name: "Deprecated job" });
    const proposalResponse: ScheduledTaskProposalResponse = {
      proposal: {
        id: "prop-del-1",
        action: "delete",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: Date.UTC(2026, 11, 21, 10, 0, 0),
        target: { id: "sched-1", revision: 3 },
        reason: "No longer needed after migration",
      },
      targetTask: target,
    };
    const api = mockApi([target]);
    api.readScheduleProposal.mockResolvedValue(proposalResponse);

    renderSchedules("/schedules?proposal=prop-del-1", "en");

    expect(
      await screen.findByRole("heading", { level: 2, name: "Proposal: delete scheduled task" }),
    ).toBeInTheDocument();
    expect(screen.getByText("No longer needed after migration")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(api.rejectScheduleProposal).toHaveBeenCalledWith("prop-del-1");
      expect(screen.getByTestId("location")).toHaveTextContent("/schedules");
    });
  });

  it("keeps status banners and unsaved sibling edits across save, memory, transfer, and manual run without remounting", async () => {
    const task = makeTask({
      assignee: {
        kind: "session",
        settings: {
          collaborationMode: "plan",
          model: "gpt-5.4",
          openRouterEndpoint: "anthropic/direct",
          serviceTier: "fast",
          personality: "concise",
        },
      },
    });
    const api = mockApi([task]);
    api.updateSchedule.mockImplementation(async (_id, patch) => ({
      ...task,
      name: patch.name ?? task.name,
      revision: 4,
    }));
    api.updateScheduleMemory
      .mockImplementationOnce(async (_id, body) => ({
        ...task,
        name: "Переименовано",
        memory: body.memory,
        revision: 5,
      }))
      .mockImplementationOnce(async () => ({
        ...task,
        name: "Переименовано",
        memory: "",
        revision: 6,
      }));
    api.runScheduleNow.mockResolvedValue({
      ...task,
      name: "Переименовано",
      memory: "",
      runningRunId: "run-live",
      revision: 7,
    });

    renderSchedules("/schedules?task=sched-1");
    await screen.findByRole("heading", { level: 2, name: "Утренняя проверка" });

    // Edit memory first (unsaved) and edit name, then save form -> memory draft must survive & banner stay visible
    const memoryBox = screen.getByRole("textbox", { name: "Память задачи" });
    fireEvent.change(memoryBox, { target: { value: "Черновик памяти" } });
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Переименовано" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    expect(await screen.findByText("Изменения сохранены.")).toBeInTheDocument();
    // Schedule was untouched so PATCH must NOT include schedule; extra SessionSettings preserved (assignee untouched)
    const patchCall = api.updateSchedule.mock.calls[0]![1];
    expect(patchCall).not.toHaveProperty("schedule");
    expect(patchCall).not.toHaveProperty("assignee");
    expect(memoryBox).toHaveValue("Черновик памяти");

    // Edit form name (unsaved), then save memory -> form edit survives & memory banner visible
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Несохранённое имя" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить память" }));
    expect(await screen.findByText("Память сохранена.")).toBeInTheDocument();
    expect(screen.getByLabelText("Название")).toHaveValue("Несохранённое имя");

    // Clear memory -> cleared banner visible and form edit still preserved
    fireEvent.click(screen.getByRole("button", { name: "Очистить" }));
    expect(await screen.findByText("Память очищена.")).toBeInTheDocument();
    expect(screen.getByLabelText("Название")).toHaveValue("Несохранённое имя");

    // Manual run -> started banner visible and unsaved form edit preserved
    fireEvent.click(screen.getAllByRole("button", { name: "Запустить сейчас" })[1]!);
    expect(await screen.findByText("Запуск начат.")).toBeInTheDocument();
    expect(screen.getByLabelText("Название")).toHaveValue("Несохранённое имя");
  });

  it("preserves extra SessionSettings on model change, shows transfer banner, and handles 409 manual run errors", async () => {
    const task = makeTask({
      assignee: {
        kind: "session",
        settings: {
          collaborationMode: "plan",
          model: "gpt-5.4",
          openRouterEndpoint: "anthropic/direct",
          serviceTier: "fast",
          personality: "concise",
        },
      },
    });
    const foreignTask = makeTask({
      id: "sched-foreign",
      provider: "claude",
      assignee: {
        kind: "session",
        settings: { collaborationMode: "default", model: "claude-sonnet-4-6" },
      },
    });
    const api = mockApi([task, foreignTask]);
    api.updateSchedule.mockResolvedValue({
      ...task,
      assignee: {
        kind: "session",
        settings: {
          collaborationMode: "plan",
          model: "gpt-5.4-mini",
          openRouterEndpoint: "anthropic/direct",
          serviceTier: "fast",
          personality: "concise",
        },
      },
      revision: 4,
    });
    api.runScheduleNow.mockRejectedValue(new Error("Scheduled task is already running"));
    api.transferSchedule.mockResolvedValue({
      ...foreignTask,
      provider: "codex",
      assignee: { kind: "session" },
      revision: 4,
    });

    renderSchedules("/schedules?task=sched-1");
    await screen.findByRole("heading", { level: 2, name: "Утренняя проверка" });

    // Switch model -> extra SessionSettings fields must be preserved
    fireEvent.click(screen.getByLabelText("Модель"));
    fireEvent.click(screen.getByRole("option", { name: "GPT 5.4 Mini" }));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    await waitFor(() => {
      expect(api.updateSchedule).toHaveBeenCalledWith(
        "sched-1",
        expect.objectContaining({
          assignee: {
            kind: "session",
            settings: {
              collaborationMode: "plan",
              model: "gpt-5.4-mini",
              openRouterEndpoint: "anthropic/direct",
              serviceTier: "fast",
              personality: "concise",
            },
          },
        }),
      );
    });

    // 409 error on manual run
    fireEvent.click(screen.getAllByRole("button", { name: "Запустить сейчас" })[1]!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Задача по расписанию уже выполняется",
    );

    // Switch to foreign task -> can toggle to worker and back to original foreign session, and transfer shows banner
    fireEvent.click(screen.getByRole("button", { name: "Перенести сюда" }));
    expect(await screen.findByText("Подтвердить перенос")).toBeInTheDocument();
    const sessionButtons = screen.getAllByRole("button", { name: "Обычная сессия" });
    const workerButtons = screen.getAllByRole("button", { name: "Работник проекта" });
    // Toggle main form assignee to worker and back to foreign session safely
    fireEvent.click(workerButtons[1]!);
    expect(sessionButtons[1]).not.toBeDisabled();
    fireEvent.click(sessionButtons[1]!);

    fireEvent.click(screen.getByRole("button", { name: "Подтвердить перенос" }));
    expect(await screen.findByText("Задача перенесена в CodexNest.")).toBeInTheDocument();
  });

  it("enforces the 64 KB UTF-8 byte limit on multi-byte Cyrillic memory", async () => {
    const task = makeTask({ memory: "" });
    mockApi([task]);

    renderSchedules("/schedules?task=sched-1");
    await screen.findByRole("heading", { level: 2, name: "Утренняя проверка" });

    // 33,000 Cyrillic chars = 66,000 UTF-8 bytes (> 65,536)
    const oversized = "я".repeat(33_000);
    fireEvent.change(screen.getByRole("textbox", { name: "Память задачи" }), {
      target: { value: oversized },
    });

    const meter = screen.getByText(/66[\s\u00a0,]000 \/ 65[\s\u00a0,]536/);
    expect(meter).toHaveAttribute("data-over", "true");
    expect(screen.getByRole("button", { name: "Сохранить память" })).toBeDisabled();
  });

  it("handles missing proposal (404), update proposal with deleted target, and sends empty overrides when approving without edits", async () => {
    const api = mockApi([]);

    // 1. Missing proposal (404)
    api.readScheduleProposal.mockRejectedValueOnce(new Error("Scheduled task proposal not found"));
    const first = renderSchedules("/schedules?proposal=missing-id");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Предложение по задаче не найдено или уже обработано",
    );
    first.unmount();

    // 2. Update proposal with deleted targetTask
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-orphan",
        action: "update",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: 1,
        target: { id: "gone", revision: 1 },
        draft: { name: "Обновление" },
      },
    });
    const second = renderSchedules("/schedules?proposal=prop-orphan");
    expect(await screen.findByRole("alert")).toHaveTextContent("Целевая задача больше не найдена.");
    expect(screen.getByRole("button", { name: "Подтвердить" })).toBeDisabled();
    second.unmount();

    // 3. Create proposal from foreign provider approved WITHOUT edits -> sends {} so provider isn't overwritten
    const createdTask = makeTask({ id: "sched-new", provider: "claude" });
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-create-claude",
        action: "create",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "claude",
        createdAt: 1,
        draft: {
          name: "Claude задача",
          prompt: "Сделай отчёт",
          schedule: { kind: "interval", everyMinutes: 30 },
          missedPolicy: "skip",
          notificationPolicy: "attention",
          assignee: {
            kind: "session",
            settings: { collaborationMode: "default", model: "claude-sonnet-4-6" },
          },
          enabled: true,
        },
      },
    });
    api.approveScheduleProposal.mockResolvedValueOnce({ action: "create", task: createdTask });
    const third = renderSchedules("/schedules?proposal=prop-create-claude");
    await screen.findByRole("heading", { level: 2, name: "Предложение: новая задача" });
    fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-create-claude", {});
    });
    third.unmount();

    // 4. Delete proposal approved -> sends undefined/no body and returns to /schedules
    const target = makeTask({ id: "sched-del" });
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-del-ok",
        action: "delete",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: 1,
        target: { id: "sched-del", revision: 3 },
      },
      targetTask: target,
    });
    api.approveScheduleProposal.mockResolvedValueOnce({ action: "delete", deletedId: "sched-del" });
    renderSchedules("/schedules?proposal=prop-del-ok");
    await screen.findByRole("heading", { level: 2, name: "Предложение: удалить задачу" });
    fireEvent.click(screen.getByRole("button", { name: "Подтвердить удаление" }));
    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-del-ok", undefined);
      expect(screen.getByTestId("location")).toHaveTextContent("/schedules");
    });
  });

  it("supports keyboard navigation and Escape focus restoration in SearchablePicker, and keeps custom cron mode stable while typing", async () => {
    mockApi([]);
    renderSchedules("/schedules");
    await screen.findByText("Задач по расписанию пока нет");

    fireEvent.click(screen.getAllByRole("button", { name: "Новая задача" })[0]!);

    // SearchablePicker keyboard navigation: ArrowDown opens, ArrowDown moves highlight, Enter selects, Escape closes & restores focus
    const modelTrigger = screen.getByLabelText("Модель");
    modelTrigger.focus();
    fireEvent.keyDown(modelTrigger, { key: "ArrowDown" });
    const searchInput = screen.getByRole("combobox", { name: "Поиск моделей" });
    expect(searchInput).toHaveFocus();

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByRole("combobox", { name: "Поиск моделей" })).not.toBeInTheDocument();
    expect(modelTrigger).toHaveFocus();

    fireEvent.keyDown(modelTrigger, { key: "ArrowDown" });
    const reopenedSearch = screen.getByRole("combobox", { name: "Поиск моделей" });
    fireEvent.keyDown(reopenedSearch, { key: "ArrowDown" });
    fireEvent.keyDown(reopenedSearch, { key: "ArrowDown" });
    fireEvent.keyDown(reopenedSearch, { key: "Enter" });
    expect(modelTrigger).toHaveTextContent("GPT 5.4");
    expect(modelTrigger).toHaveFocus();

    // Custom cron mode stays in custom when typing an expression that matches daily preset
    const customBtn = screen.getByRole("button", { name: "Вручную" });
    fireEvent.click(customBtn);
    expect(customBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByLabelText("Cron-выражение (5 полей)"), {
      target: { value: "0 9 * * *" },
    });
    expect(customBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("creates an existing_session task via SearchablePicker, shows archived unarchive hint, and validates empty selection", async () => {
    // 1. Validation when project has no sessions
    const emptyApi = mockApi([], []);
    const first = renderSchedules("/schedules");
    await screen.findByText("Задач по расписанию пока нет");

    fireEvent.click(screen.getAllByRole("button", { name: "Новая задача" })[0]!);
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "В сессию" } });
    fireEvent.change(screen.getByLabelText("Промпт"), { target: { value: "Отправь напоминание" } });
    fireEvent.click(screen.getByRole("button", { name: "Существующая сессия" }));
    expect(
      screen.getByText(
        "В этом проекте пока нет сессий. Создайте сессию или выберите другой тип исполнителя.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Выберите существующую сессию.");
    expect(emptyApi.createSchedule).not.toHaveBeenCalled();
    first.unmount();

    // 2. Picking an archived session in project Alpha
    const api = mockApi([], defaultSessions);
    const createdTask = makeTask({
      id: "sched-existing-1",
      name: "Напоминание в архивную сессию",
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-archived",
        threadTitle: "Старый разбор логов",
      },
      assigneeSessionUrl: "/threads/sess-alpha-archived",
      runs: [],
    });
    api.createSchedule.mockResolvedValue(createdTask);

    renderSchedules("/schedules");
    await screen.findByText("Задач по расписанию пока нет");

    fireEvent.click(screen.getAllByRole("button", { name: "Новая задача" })[0]!);
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Напоминание в архивную сессию" },
    });
    fireEvent.change(screen.getByLabelText("Промпт"), {
      target: { value: "Проверь новые ошибки" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Существующая сессия" }));

    // Open session picker, verify archived description, filter and select archived session
    fireEvent.click(screen.getByLabelText("Существующая сессия"));
    const sessionSearch = screen.getByRole("combobox", { name: "Найти сессию" });
    expect(sessionSearch).toHaveFocus();
    expect(screen.queryByRole("option", { name: /Beta мониторинг/ })).not.toBeInTheDocument();
    fireEvent.change(sessionSearch, { target: { value: "логов" } });
    const archivedOption = screen.getByRole("option", { name: /Старый разбор логов/ });
    expect(archivedOption).toHaveTextContent("В архиве");
    fireEvent.click(archivedOption);

    expect(
      screen.getByText(
        "Эта сессия в архиве. При срабатывании задача автоматически доставит сообщение и вернёт сессию из архива.",
      ),
    ).toBeInTheDocument();
    const openLink = screen.getByRole("link", { name: "Открыть сессию" });
    expect(openLink).toHaveAttribute("href", "/threads/sess-alpha-archived");
    expect(openLink).not.toHaveAttribute("target");

    fireEvent.click(screen.getByRole("button", { name: "Создать задачу" }));
    await waitFor(() => {
      expect(api.createSchedule).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-alpha",
          name: "Напоминание в архивную сессию",
          assignee: {
            kind: "existing_session",
            threadId: "sess-alpha-archived",
            threadTitle: "Старый разбор логов",
          },
        }),
      );
    });
  });

  it("displays existing_session tasks in list and detail, supports foreign existing_session link/return and transfer to local existing_session", async () => {
    const localExisting = makeTask({
      id: "sched-local-sess",
      name: "Отчёт в тред",
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-active",
        threadTitle: "Релизный дежурный",
      },
      assigneeSessionUrl: "/threads/sess-alpha-active",
      runs: [],
    });
    const foreignExisting = makeTask({
      id: "sched-claude-sess",
      name: "Claude сессия",
      provider: "claude",
      assignee: {
        kind: "existing_session",
        threadId: "claude-thread-99",
        threadTitle: "Дежурный Claude",
      },
      assigneeSessionUrl: "http://127.0.0.1:4311/threads/claude-thread-99",
      runs: [],
    });
    const api = mockApi([localExisting, foreignExisting], defaultSessions);
    api.updateSchedule.mockResolvedValue({
      ...localExisting,
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-archived",
        threadTitle: "Старый разбор логов",
      },
      assigneeSessionUrl: "/threads/sess-alpha-archived",
      revision: 4,
    });
    api.transferSchedule.mockResolvedValue({
      ...foreignExisting,
      provider: "codex",
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-active",
        threadTitle: "Релизный дежурный",
      },
      assigneeSessionUrl: "/threads/sess-alpha-active",
      revision: 4,
    });

    renderSchedules("/schedules?task=sched-local-sess");
    expect(await screen.findByText("В сессию: Релизный дежурный")).toBeInTheDocument();
    expect(screen.getByText("В сессию: Дежурный Claude")).toBeInTheDocument();

    // Local detail panel shows internal Open session link and lets user change target session
    const localLink = screen.getByRole("link", { name: "Открыть сессию" });
    expect(localLink).toHaveAttribute("href", "/threads/sess-alpha-active");
    expect(localLink).not.toHaveAttribute("target");

    fireEvent.click(screen.getByLabelText("Существующая сессия"));
    fireEvent.click(screen.getByRole("option", { name: /Старый разбор логов/ }));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(api.updateSchedule).toHaveBeenCalledWith(
        "sched-local-sess",
        expect.objectContaining({
          assignee: {
            kind: "existing_session",
            threadId: "sess-alpha-archived",
            threadTitle: "Старый разбор логов",
          },
        }),
      );
    });

    // Open foreign existing_session task -> shows external link, allows safe return from worker tab, and transfers to local existing_session
    fireEvent.click(screen.getByRole("button", { name: /Claude сессия/ }));
    expect(await screen.findByText("Целевая сессия (ClaudeNest)")).toBeInTheDocument();
    const foreignLink = screen.getByRole("link", { name: "Открыть сессию" });
    expect(foreignLink).toHaveAttribute("href", "http://127.0.0.1:4311/threads/claude-thread-99");
    expect(foreignLink).toHaveAttribute("target", "_blank");

    // Toggle to worker and safely return to original foreign existing_session
    const workerBtn = screen.getByRole("button", { name: "Работник проекта" });
    const existingBtn = screen.getByRole("button", { name: "Существующая сессия" });
    fireEvent.click(workerBtn);
    expect(existingBtn).not.toBeDisabled();
    fireEvent.click(existingBtn);
    expect(screen.getByText("Дежурный Claude")).toBeInTheDocument();

    // Transfer to current app using existing_session
    fireEvent.click(screen.getByRole("button", { name: "Перенести в CodexNest" }));
    const transferPanel = screen.getByRole("group", { name: "Новый исполнитель" });
    fireEvent.click(within(transferPanel).getByRole("button", { name: "Существующая сессия" }));
    fireEvent.click(screen.getByRole("button", { name: "Подтвердить перенос" }));

    await waitFor(() => {
      expect(api.transferSchedule).toHaveBeenCalledWith("sched-claude-sess", {
        assignee: {
          kind: "existing_session",
          threadId: "sess-alpha-active",
          threadTitle: "Релизный дежурный",
        },
      });
    });
  });

  it("renders existing_session diff in update proposal, approves without spurious overrides, and links target session in delete proposal", async () => {
    const target = makeTask({
      id: "sched-prop-sess",
      assignee: { kind: "session", settings: { collaborationMode: "default", model: "gpt-5.4" } },
      runs: [],
    });
    const updatedTask = makeTask({
      id: "sched-prop-sess",
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-active",
        threadTitle: "Релизный дежурный",
      },
      assigneeSessionUrl: "/threads/sess-alpha-active",
      runs: [],
    });
    const api = mockApi([target], defaultSessions);
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-to-existing",
        action: "update",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: 1,
        target: { id: "sched-prop-sess", revision: 3 },
        draft: {
          assignee: {
            kind: "existing_session",
            threadId: "sess-alpha-active",
            threadTitle: "Релизный дежурный",
          },
        },
      },
      targetTask: target,
    });
    api.approveScheduleProposal.mockResolvedValueOnce({ action: "update", task: updatedTask });

    const first = renderSchedules("/schedules?proposal=prop-to-existing");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Предложение: изменить задачу" }),
    ).toBeInTheDocument();
    const diffList = screen.getByText("Предложенные изменения").parentElement as HTMLElement;
    expect(within(diffList).getByText("В сессию: Релизный дежурный")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-to-existing", {});
    });
    first.unmount();

    // Delete proposal shows existing_session label and link
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-del-existing",
        action: "delete",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: 1,
        target: { id: "sched-prop-sess", revision: 4 },
      },
      targetTask: updatedTask,
    });
    renderSchedules("/schedules?proposal=prop-del-existing");
    expect(await screen.findByText("В сессию: Релизный дежурный")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Открыть сессию" })).toHaveAttribute(
      "href",
      "/threads/sess-alpha-active",
    );
  });

  it("uses targetTask.provider for cross-provider update proposals in both directions", async () => {
    // Direction 1: task belongs to ClaudeNest, proposal created from CodexNest, opened in CodexNest
    const claudeTask = makeTask({
      id: "sched-claude-target",
      provider: "claude",
      name: "Claude ночной аудит",
      assignee: {
        kind: "existing_session",
        threadId: "claude-thread-77",
        threadTitle: "Сессия Claude",
      },
      assigneeSessionUrl: "http://127.0.0.1:4311/threads/claude-thread-77",
      runs: [],
    });
    const api = mockApi([claudeTask], defaultSessions);
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-cross-to-claude",
        action: "update",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "codex",
        createdAt: 1,
        target: { id: claudeTask.id, revision: claudeTask.revision },
        draft: {
          prompt: "Обновлённый промпт для Claude",
        },
      },
      targetTask: claudeTask,
    });
    api.approveScheduleProposal.mockResolvedValueOnce({
      action: "update",
      task: { ...claudeTask, prompt: "Обновлённый промпт для Claude", revision: 4 },
    });

    const first = renderSchedules("/schedules?proposal=prop-cross-to-claude");
    expect(await screen.findByText("Целевая сессия (ClaudeNest)")).toBeInTheDocument();
    expect(screen.getByText("Сессия Claude")).toBeInTheDocument();
    const foreignLink = screen.getByRole("link", { name: "Открыть сессию" });
    expect(foreignLink).toHaveAttribute("href", "http://127.0.0.1:4311/threads/claude-thread-77");
    expect(foreignLink).toHaveAttribute("target", "_blank");
    expect(screen.queryByLabelText("Существующая сессия")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-cross-to-claude", {});
    });
    first.unmount();

    // Direction 2: task belongs to CodexNest, proposal created from ClaudeNest, opened in CodexNest
    const codexTask = makeTask({
      id: "sched-codex-target",
      provider: "codex",
      name: "Codex дежурный",
      assignee: {
        kind: "existing_session",
        threadId: "sess-alpha-active",
        threadTitle: "Релизный дежурный",
      },
      assigneeSessionUrl: "/threads/sess-alpha-active",
      runs: [],
    });
    api.listSchedules.mockResolvedValue(makeListResponse([codexTask], defaultSessions));
    api.readScheduleProposal.mockResolvedValueOnce({
      proposal: {
        id: "prop-cross-to-codex",
        action: "update",
        projectKey: "key-alpha",
        projectPath: "/work/alpha",
        provider: "claude",
        createdAt: 1,
        target: { id: codexTask.id, revision: codexTask.revision },
        draft: {
          prompt: "Обновлённый промпт из Claude",
        },
      },
      targetTask: codexTask,
    });
    api.approveScheduleProposal.mockResolvedValueOnce({
      action: "update",
      task: {
        ...codexTask,
        prompt: "Обновлённый промпт из Claude",
        assignee: {
          kind: "existing_session",
          threadId: "sess-alpha-archived",
          threadTitle: "Старый разбор логов",
        },
        revision: 4,
      },
    });

    renderSchedules("/schedules?proposal=prop-cross-to-codex");
    const sessionPicker = await screen.findByLabelText("Существующая сессия");
    expect(screen.queryByText("Целевая сессия (ClaudeNest)")).not.toBeInTheDocument();
    fireEvent.click(sessionPicker);
    fireEvent.click(screen.getByRole("option", { name: /Старый разбор логов/ }));
    fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
    await waitFor(() => {
      expect(api.approveScheduleProposal).toHaveBeenCalledWith("prop-cross-to-codex", {
        assignee: {
          kind: "existing_session",
          threadId: "sess-alpha-archived",
          threadTitle: "Старый разбор логов",
        },
      });
    });
  });

  it("preserves stored threadTitle when re-clicking a missing session in SearchablePicker", async () => {
    const missingSessionTask = makeTask({
      id: "sched-missing-sess",
      name: "Задача с удалённой сессией",
      assignee: {
        kind: "existing_session",
        threadId: "deleted-thread-1234567890",
        threadTitle: "Удалённый релизный чат",
      },
      assigneeSessionUrl: "/threads/deleted-thread-1234567890",
      runs: [],
    });
    const api = mockApi([missingSessionTask], defaultSessions);
    api.updateSchedule.mockResolvedValue({
      ...missingSessionTask,
      name: "Задача с удалённой сессией (обновлено)",
      revision: 4,
    });

    renderSchedules("/schedules?task=sched-missing-sess");
    const sessionPicker = await screen.findByLabelText("Существующая сессия");
    expect(sessionPicker).toHaveTextContent("Удалённый релизный чат");

    // Re-click the missing session option inside SearchablePicker -> title is preserved
    fireEvent.click(sessionPicker);
    fireEvent.click(screen.getByRole("option", { name: /Удалённый релизный чат/ }));
    expect(sessionPicker).toHaveTextContent("Удалённый релизный чат");
    expect(sessionPicker).not.toHaveTextContent("deleted-");

    // Re-open picker to verify the fallback option still keeps the original title
    fireEvent.click(sessionPicker);
    expect(screen.getByRole("option", { name: /Удалённый релизный чат/ })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByPlaceholderText("Найти сессию"), { key: "Escape" });

    // Edit another field and save -> unchanged assignee is omitted, not overwritten
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Задача с удалённой сессией (обновлено)" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(api.updateSchedule).toHaveBeenCalledWith(
        "sched-missing-sess",
        expect.objectContaining({
          name: "Задача с удалённой сессией (обновлено)",
        }),
      );
    });
    expect(api.updateSchedule.mock.calls[0]?.[1]).not.toHaveProperty("assignee");
  });
});
