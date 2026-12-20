import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ModelOption,
  Project,
  ScheduledTask,
  ScheduledTaskProposalResponse,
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

function makeListResponse(tasks: ScheduledTask[]): ScheduledTasksResponse {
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
  };
}

function mockApi(tasks: ScheduledTask[] = [makeTask()]) {
  const api = {
    listSchedules: vi.fn().mockResolvedValue(makeListResponse(tasks)),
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
      expect(api.approveScheduleProposal).toHaveBeenCalledWith(
        "prop-update-1",
        expect.objectContaining({
          name: "Моё уточнённое имя",
          schedule: { kind: "interval", everyMinutes: 180 },
        }),
      );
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
});
