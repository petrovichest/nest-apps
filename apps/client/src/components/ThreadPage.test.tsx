import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";

import { DEFAULT_SESSION_SETTINGS, WORKER_MEMORY_SAVED_MARKER } from "@codexnest/protocol";
import type {
  ActivityItem,
  AppCapabilities,
  AttentionRequest,
  ModelOption,
  QueuedMessage,
  ThreadArtifactsResponse,
  ThreadDetail,
  ThreadDraft,
  ThreadSummary,
  TranscriptionConfigResponse,
  TurnProgress,
  UpdateThreadDraftRequest,
  VoiceTranscriptionJob,
  WorkerProcess,
} from "@codexnest/protocol";

import { annotationStorageKey, type PendingAnnotation } from "../annotations";
import { ApiClientError } from "../api";
import { application } from "../application";
import { I18nProvider } from "../i18n";
import type { ForkOperationSummary } from "../forks";
import type {
  OptimisticMessage,
  SteeringAttentionDismissal,
  VoiceAttentionDismissal,
} from "../state";
import {
  Activity,
  ThreadPage,
  applySessionSettingsPatch,
  formatMessageTime,
  initialSessionSettings,
  latestThoughtBlock,
  resolveEndpointOnModelChange,
} from "./ThreadPage";

const connection = vi.hoisted(() => vi.fn());
const loadLocalDraft = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const loadNewSessionDraft = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const saveNewSessionDraft = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const deleteNewSessionDraft = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const openDownloadUrl = vi.hoisted(() => vi.fn());
const deleteLocalDraft = vi.hoisted(() =>
  vi.fn<(settings: unknown, threadId: string) => Promise<void>>(() => Promise.resolve()),
);
const saveLocalDraft = vi.hoisted(() =>
  vi.fn(
    async (
      _settings: unknown,
      threadId: string,
      value: UpdateThreadDraftRequest,
      updatedAt = Date.now(),
    ) => ({ key: threadId, connectionKey: "test", threadId, value, updatedAt }),
  ),
);
const acknowledgePendingThread = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const releaseActiveThread = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("../connection", () => ({ useConnection: connection }));
vi.mock("../downloads", () => ({ openDownloadUrl }));
vi.mock("../push", () => ({ acknowledgePendingThread, releaseActiveThread }));
vi.mock("../offline-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteLocalDraft,
  deleteNewSessionDraft,
  saveLocalDraft,
  saveNewSessionDraft,
  loadLocalDraft,
  loadNewSessionDraft,
}));

const summary: ThreadSummary = {
  id: "thread",
  relation: { kind: "session", sessionId: "session" },
  projectId: "project",
  title: "Тестовая задача",
  preview: "",
  cwd: "/work/project",
  state: "idle",
  unread: false,
  unseen: false,
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  currentTurnId: null,
  queuedMessageCount: 0,
  browserStatus: "disabled",
  settings: { collaborationMode: "default" },
};

beforeEach(() => {
  vi.clearAllMocks();
  loadLocalDraft.mockReset().mockResolvedValue(null);
  loadNewSessionDraft.mockReset().mockResolvedValue(null);
  saveNewSessionDraft.mockReset().mockResolvedValue(true);
  deleteNewSessionDraft.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
});

describe("model capacity waiting", () => {
  it("counts down on the server's retry and offers Stop without an active turn", async () => {
    vi.useFakeTimers();
    try {
      const api = threadApi();
      const waiting: ThreadSummary = {
        ...summary,
        state: "running",
        currentTurnId: null,
        capacityRetry: { failedTurnId: "failed", nextAttemptAt: Date.now() + 300_000 },
      };
      mockThreadConnection(api, waiting, {
        turns: [
          {
            id: "failed",
            status: "failed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "error",
                id: "error",
                status: "failed",
                message: "Selected model is at capacity. Please try a different model.",
              },
            ],
          },
        ],
      });
      const view = renderThread();
      expect(
        screen.getByText(
          "Возникла ошибка перегрузки модели. Продолжаем попытки — следующая через 5м 0с",
        ),
      ).toBeVisible();
      expect(
        screen.getByText(
          "Возникла ошибка перегрузки модели. Продолжаем попытки — следующая через 5м 0с",
        ),
      ).not.toHaveClass("working-text");
      expect(
        screen.queryByText("Selected model is at capacity. Please try a different model."),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/^Ошибка через/)).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1_000));
      expect(
        screen.getByText(
          "Возникла ошибка перегрузки модели. Продолжаем попытки — следующая через 4м 59с",
        ),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Остановить задачу" }));
      await act(async () => {});
      expect(api.interrupt).toHaveBeenCalledWith("thread", undefined);
      expect(api.startTurn).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["inProgress", "completed"] as const)(
    "keeps previous capacity failures neutral while the next turn is %s",
    (status) => {
      mockThreadConnection(
        threadApi(),
        {
          ...summary,
          state: status === "inProgress" ? "running" : "completed",
          currentTurnId: status === "inProgress" ? "next" : null,
        },
        {
          turns: [
            {
              id: "failed",
              status: "failed",
              failureKind: "modelCapacity",
              startedAt: 1,
              completedAt: 2,
              durationMs: 1,
              progress: progress(),
              items: [
                {
                  type: "error",
                  id: "error",
                  status: "failed",
                  failureKind: "modelCapacity",
                  message: "Selected model is at capacity.",
                },
              ],
            },
            {
              id: "next",
              status,
              startedAt: 3,
              completedAt: status === "completed" ? 4 : null,
              durationMs: null,
              progress: progress(),
              items: [],
            },
          ],
        },
      );
      const view = renderThread();
      expect(screen.getByText("Перегрузка модели")).toBeVisible();
      expect(screen.queryByText(/^Ошибка через/)).not.toBeInTheDocument();
      expect(view.container.querySelector(".turn-activity-state-failed")).toBeNull();
      expect(screen.queryByText("Selected model is at capacity.")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Технические детали" }));
      expect(screen.getByText("Selected model is at capacity.").closest("article")).toHaveClass(
        "activity-capacity",
      );
    },
  );

  it("shows a live overload neutrally before the turn completes", () => {
    mockThreadConnection(
      threadApi(),
      { ...summary, state: "running", currentTurnId: "live" },
      {
        turns: [
          {
            id: "live",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [
              {
                type: "error",
                id: "live-error",
                status: "failed",
                failureKind: "modelCapacity",
                message: "Selected model is at capacity.",
              },
            ],
          },
        ],
      },
    );
    const view = renderThread();
    expect(
      screen.getByText("Возникла ошибка перегрузки модели. Продолжаем попытки…"),
    ).toBeVisible();
    expect(
      screen.getByText("Возникла ошибка перегрузки модели. Продолжаем попытки…"),
    ).not.toHaveClass("working-text");
    expect(screen.queryByText("Selected model is at capacity.")).not.toBeInTheDocument();
    expect(view.container.querySelector(".turn-activity-state-failed")).toBeNull();
  });
});

describe("initialSessionSettings", () => {
  const taskDefaults = { serviceTier: "fast", personality: "friendly" };

  it("prefers the configured reasoning default over the last session choice", () => {
    const model: ModelOption = {
      id: "gpt",
      displayName: "GPT",
      description: "",
      isDefault: true,
      reasoningEfforts: [
        { value: "low", description: null, isDefault: true },
        { value: "high", description: null, isDefault: false },
      ],
      serviceTiers: [],
      supportsPersonality: false,
    };
    expect(initialSessionSettings("low", [model], { reasoningEffort: "high" })).toEqual({
      ...DEFAULT_SESSION_SETTINGS,
      reasoningEffort: "high",
    });
    expect(initialSessionSettings("low", [model], {})).toEqual({
      ...DEFAULT_SESSION_SETTINGS,
      reasoningEffort: "low",
    });
    expect(initialSessionSettings("low", [model], { reasoningEffort: "unavailable" })).toEqual(
      DEFAULT_SESSION_SETTINGS,
    );
  });

  it("keeps Fast off when model metadata is missing", () => {
    expect(initialSessionSettings("high", [], taskDefaults)).toEqual({
      ...DEFAULT_SESSION_SETTINGS,
      reasoningEffort: "high",
      personality: "friendly",
    });
  });

  it.each(["fast", "priority", "ultrafast"])(
    "inherits speed for a model advertising %s",
    (tier) => {
      const model: ModelOption = {
        id: "gpt",
        displayName: "GPT",
        description: "",
        isDefault: true,
        reasoningEfforts: [],
        serviceTiers: [{ id: tier, displayName: "Fast" }],
        supportsPersonality: false,
      };
      expect(initialSessionSettings(undefined, [model], { serviceTier: tier })).toEqual({
        ...DEFAULT_SESSION_SETTINGS,
        serviceTier: tier === "ultrafast" ? "ultrafast" : "fast",
      });
      expect(initialSessionSettings(undefined, [model], { serviceTier: "legacy-tier" })).toEqual(
        DEFAULT_SESSION_SETTINGS,
      );
      expect(initialSessionSettings(undefined, [model], {})).toEqual(DEFAULT_SESSION_SETTINGS);
    },
  );

  it("falls back from a stale model without carrying unsupported dependent defaults", () => {
    const staleModel: ModelOption = {
      id: "gpt",
      displayName: "GPT",
      description: "",
      isDefault: true,
      reasoningEfforts: [{ value: "low", description: null, isDefault: true }],
      serviceTiers: [],
      supportsPersonality: false,
    };

    expect(
      initialSessionSettings("high", [staleModel], { model: "retired", ...taskDefaults }),
    ).toEqual(DEFAULT_SESSION_SETTINGS);
  });

  it("uses the selected default model when it is available", () => {
    const model: ModelOption = {
      id: "gpt",
      displayName: "GPT",
      description: "",
      isDefault: true,
      reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
      serviceTiers: [],
      supportsPersonality: false,
    };

    expect(initialSessionSettings("high", [model], { model: "gpt" })).toEqual({
      ...DEFAULT_SESSION_SETTINGS,
      model: "gpt",
      reasoningEffort: "high",
    });
  });
});

describe("default OpenRouter provider", () => {
  it("applies and clears the endpoint in session settings patches", () => {
    const current = { collaborationMode: "default" as const, openRouterEndpoint: "novita" };
    expect(applySessionSettingsPatch(current, { openRouterEndpoint: "deepseek" })).toMatchObject({
      openRouterEndpoint: "deepseek",
    });
    expect(applySessionSettingsPatch(current, { openRouterEndpoint: null })).not.toHaveProperty(
      "openRouterEndpoint",
    );
    expect(applySessionSettingsPatch(current, { model: "other" })).toEqual({
      ...current,
      model: "other",
    });
  });

  it.each([
    {
      name: "inherits the default when the model changes",
      patch: { model: "other" },
      currentModel: "gpt",
      currentEndpoint: undefined,
      defaultEndpoint: "novita",
      expected: { model: "other", openRouterEndpoint: "novita" },
    },
    {
      name: "drops an explicit pin in favour of the default",
      patch: { model: "other" },
      currentModel: "gpt",
      currentEndpoint: "deepseek",
      defaultEndpoint: "novita",
      expected: { model: "other", openRouterEndpoint: "novita" },
    },
    {
      name: "falls back to Auto without a default",
      patch: { model: "other" },
      currentModel: "gpt",
      currentEndpoint: "deepseek",
      defaultEndpoint: undefined,
      expected: { model: "other", openRouterEndpoint: null },
    },
    {
      name: "leaves a thread without any provider choice alone",
      patch: { model: "other" },
      currentModel: "gpt",
      currentEndpoint: undefined,
      defaultEndpoint: undefined,
      expected: { model: "other" },
    },
    {
      name: "keeps an explicit Auto choice",
      patch: { model: "other" },
      currentModel: "gpt",
      currentEndpoint: null,
      defaultEndpoint: "novita",
      expected: { model: "other" },
    },
    {
      name: "keeps an endpoint chosen in the same patch",
      patch: { model: "other", openRouterEndpoint: "deepseek" },
      currentModel: "gpt",
      currentEndpoint: undefined,
      defaultEndpoint: "novita",
      expected: { model: "other", openRouterEndpoint: "deepseek" },
    },
    {
      name: "ignores a patch without a model change",
      patch: { reasoningEffort: "high" },
      currentModel: "gpt",
      currentEndpoint: undefined,
      defaultEndpoint: "novita",
      expected: { reasoningEffort: "high" },
    },
  ])("$name", ({ patch, currentModel, currentEndpoint, defaultEndpoint, expected }) => {
    expect(
      resolveEndpointOnModelChange(
        patch as Parameters<typeof resolveEndpointOnModelChange>[0],
        currentModel,
        currentEndpoint,
        defaultEndpoint,
      ),
    ).toEqual(expected);
  });
});

describe("Activity", () => {
  it("sends pasted context with annotations and restores the complete draft after rejection", async () => {
    const api = threadApi();
    const pasteBlocks = [{ id: "log", text: "# Log\n42" }];
    const inlinePastes = [{ id: "short", start: 2, end: 7 }];
    const annotation = pendingAnnotation();
    const context = mockThreadConnection(api, summary, {
      turns: [completedAgentTurn()],
      draft: {
        input: "  pasted  ",
        inlinePastes,
        pasteBlocks,
        images: [],
        goalMode: false,
        annotations: [annotation],
        updatedAt: 10,
      },
    });
    context.sendReliable.mockRejectedValueOnce(new Error("Rejected pasted message"));
    renderThread();
    expect(document.querySelectorAll(".composer .paste-blocks .paste-card")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    const body = context.sendReliable.mock.calls[0]![1];
    expect(body).toMatchObject({ inlinePastes: [{ id: "short", start: 0, end: 5 }], pasteBlocks });
    expect(body.input).toContain(annotation.comment);
    await screen.findByText("Rejected pasted message");
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("  pasted  ");
    expect(document.querySelectorAll(".composer .paste-blocks .paste-card")).toHaveLength(1);
    expect(document.querySelector(".composer mark")?.textContent).toBe("paste");
  });

  it("preserves an async form across item renumbering and separates repeated questions", async () => {
    const question: ActivityItem = {
      type: "agentMessage",
      id: "live-question",
      questionKey: "same-questions",
      text: "",
      questions: [{ title: "Как проверять?", options: ["Быстро", "Подробно"] }],
      delivery: "async",
      status: "completed",
      images: [],
      timestamp: 1,
      phase: "commentary",
    };
    const turn = {
      ...completedAgentTurn(),
      items: [question, { ...question, id: "second-question" }],
    };
    const context = mockThreadConnection(threadApi(), summary, { turns: [turn] });
    const view = renderThread();
    const cards = screen.getAllByRole("region", { name: "Вопросы Codex" });
    fireEvent.click(within(cards[0]!).getByRole("radio", { name: "Свой ответ" }));
    fireEvent.change(within(cards[0]!).getByRole("textbox"), { target: { value: "Вручную" } });
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...turn,
          items: [
            { ...question, id: "item-10" },
            { ...question, id: "item-11" },
          ],
        },
      ],
    };
    view.rerender(threadRoute());
    const refreshed = screen.getAllByRole("region", { name: "Вопросы Codex" });
    expect(within(refreshed[0]!).getByRole("textbox")).toHaveValue("Вручную");
    fireEvent.click(within(refreshed[0]!).getByRole("button", { name: "Ответить" }));
    fireEvent.click(within(refreshed[1]!).getByRole("button", { name: "Ответить" }));
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledTimes(2));
    expect(context.sendReliable.mock.calls[0]?.[1]).toMatchObject({
      input: "Как проверять?\nВручную",
      replyToAsyncQuestion: { turnId: turn.id, itemId: "item-10" },
    });
    expect(context.sendReliable.mock.calls[0]?.[1].clientMessageId).not.toBe(
      context.sendReliable.mock.calls[1]?.[1].clientMessageId,
    );
  });

  it("renders user and agent messages without legacy labels", () => {
    const { rerender } = render(
      <Activity
        item={{
          type: "userMessage",
          id: "user",
          status: "completed",
          text: "Сообщение",
          images: [],
          timestamp: null,
          phase: null,
        }}
      />,
    );
    expect(screen.getByText("Сообщение").closest("article")).toHaveClass("userMessage");
    const userArticle = screen.getByText("Сообщение").closest("article")!;
    expect(userArticle.querySelector(":scope > .message-body")?.nextElementSibling).toHaveClass(
      "message-footer",
    );
    expect(screen.queryByText("Вы")).not.toBeInTheDocument();

    rerender(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Ответ",
          images: [],
          timestamp: null,
          phase: "final_answer",
        }}
      />,
    );
    expect(screen.getByText("Ответ").closest("article")).toHaveClass("agentMessage");
    expect(screen.queryByText("Codex")).not.toBeInTheDocument();

    rerender(
      <Activity
        item={{
          type: "reasoning",
          id: "reasoning",
          status: "completed",
          text: "Проверяю",
          images: [],
          timestamp: null,
          phase: null,
        }}
      />,
    );
    const reasoningDetails = screen.getByText("Рассуждение").closest("details")!;
    expect(reasoningDetails).toHaveClass("activity-card");
    expect(screen.queryByText("Проверяю")).toBeNull();
    fireEvent.click(reasoningDetails.querySelector("summary")!);
    fireEvent(reasoningDetails, new Event("toggle"));
    expect(screen.getByText("Проверяю")).toBeInTheDocument();
    expect(screen.queryByText("Ход работы")).not.toBeInTheDocument();
  });

  it("shows and copies only the task in a saved worker launch", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const context = [
      "Ты работаешь как «Фронтенд». Роль: Фронтенд-инженер.",
      "Пример инструкций\n\nЗадача:\nФраза внутри профиля",
      [
        "Инструмент работников Nest: 'node' '/test/agent.mjs' '/test/capabilities/worker-codex-12345678-1234-4123-8123-123456789abc.json' COMMAND JSON",
        "Используй memory_read с {} для чтения актуальной памяти.",
      ].join("\n"),
    ].join("\n\n");
    const task = "Проверь изображения.\n\nЗадача:\nСохрани эту строку из задачи.";
    const item: ActivityItem = {
      type: "userMessage",
      id: "native-user-message",
      status: "completed",
      text: `${context}\n\nЗадача:\n${task}`,
      images: ["data:image/png;base64,AA=="],
      timestamp: 1,
      phase: null,
    };
    const view = render(<Activity item={item} />);
    expect(screen.getByText("Проверь изображения.")).toBeVisible();
    expect(screen.getByRole("img")).toBeVisible();
    expect(view.container).not.toHaveTextContent("Фраза внутри профиля");
    expect(view.container).not.toHaveTextContent("Инструмент работников Nest");
    fireEvent.click(screen.getByRole("button", { name: "Копировать сообщение" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(task));

    view.rerender(
      <Activity
        item={{
          ...item,
          text: `${context}\n\nПоприветствуй пользователя и спроси, с чего начать.`,
          images: [],
        }}
      />,
    );
    expect(view.container).toBeEmptyDOMElement();

    view.rerender(
      <Activity item={{ ...item, text: "Ты работаешь как «Фронтенд». Проверь тесты." }} />,
    );
    expect(screen.getByText("Ты работаешь как «Фронтенд». Проверь тесты.")).toBeVisible();
  });

  it("stops animating unfinished steps when their checklist is no longer active", () => {
    const item = {
      type: "planChecklist" as const,
      id: "checklist",
      status: "inProgress" as const,
      explanation: "Проверяю",
      steps: [
        { step: "Готово", status: "completed" as const },
        { step: "Остановлено", status: "inProgress" as const },
        { step: "Позже", status: "pending" as const },
      ],
      timestamp: 1,
      afterItemId: null,
    };
    const view = render(<Activity item={item} />);

    const activeStepText = screen.getByText("Остановлено");
    expect(activeStepText.closest("li")).toHaveClass("inProgress");
    expect(activeStepText).toHaveClass("working-text", "working-text-strong");
    expect(view.container.querySelector(".plan-checklist .spinner")).toBeNull();

    view.rerender(<Activity item={{ ...item, status: "completed" }} />);

    expect(screen.getByText("Готово").closest("li")).toHaveClass("completed");
    expect(screen.getByText("Остановлено").closest("li")).toHaveClass("pending");
    expect(screen.getByText("Остановлено")).not.toHaveClass("working-text");
    expect(view.container.querySelector(".plan-checklist .spinner")).toBeNull();
  });

  it("renders GFM tables and task lists", () => {
    const view = render(
      <Activity
        item={{
          type: "agentMessage",
          id: "markdown",
          status: "completed",
          text: "| Поле | Значение |\n| --- | --- |\n| Статус | Готово |\n\n- [x] Проверено",
          images: [],
          timestamp: null,
          phase: "final_answer",
        }}
      />,
    );

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Таблица" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("columnheader", { name: "Поле" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "" })).toBeChecked();
    expect(view.container.querySelector(".markdown-table-scroll")).not.toBeNull();
  });

  it("preserves horizontal table scroll while a message is streaming", () => {
    const item = {
      type: "agentMessage" as const,
      id: "streaming-markdown",
      status: "inProgress" as const,
      text: "| Поле | Значение |\n| --- | --- |\n| Статус | Готово |\n\nНачало ответа",
      images: [],
      timestamp: null,
      phase: "commentary" as const,
    };
    const view = render(<Activity item={item} />);
    const tableScroll = view.container.querySelector<HTMLDivElement>(".markdown-table-scroll")!;
    tableScroll.scrollLeft = 180;

    view.rerender(<Activity item={{ ...item, text: `${item.text}\n\nНовый фрагмент` }} />);

    expect(view.container.querySelector(".markdown-table-scroll")).toBe(tableScroll);
    expect(tableScroll.scrollLeft).toBe(180);
  });

  it("renders submitted questions and answers as one user message", () => {
    render(
      <Activity
        item={{
          type: "userInputResponse",
          id: "answers",
          status: "completed",
          entries: [
            { header: "Хранение", question: "Где хранить?", answers: ["На сервере"] },
            { header: "Токен", question: "Какой токен?", answers: ["secret-value"] },
          ],
          timestamp: Date.now(),
          afterItemId: "request",
        }}
      />,
    );

    const article = screen.getByText("Где хранить?").closest("article");
    expect(article).toHaveClass("userMessage", "user-input-response");
    expect(screen.getByText("На сервере")).toBeInTheDocument();
    expect(screen.getByText("secret-value")).toBeInTheDocument();
  });

  it("hides only the trailing recommendation marker while copying the original answers", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const answers = [
      "По сумме продажи (Recommended)",
      "Первая строка\n\nВторая строка",
      "Пометка (Recommended) внутри ответа",
      "(Recommended)",
    ];
    const view = render(
      <Activity
        item={{
          type: "userInputResponse",
          id: "answers",
          status: "completed",
          entries: [{ header: "Тейк-профит", question: "Как фиксировать?", answers }],
          timestamp: Date.now(),
          afterItemId: null,
        }}
      />,
    );

    expect(
      Array.from(view.container.querySelectorAll(".user-input-answer"), (node) => node.textContent),
    ).toEqual(["По сумме продажи", ...answers.slice(1)]);
    fireEvent.click(screen.getByRole("button", { name: "Копировать сообщение" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(["Как фиксировать?", ...answers].join("\n")),
    );
    expect(answers[0]).toBe("По сумме продажи (Recommended)");
  });

  it("renders delivered subagent results as links in the timeline", () => {
    render(
      <MemoryRouter>
        <Activity
          item={{
            type: "orchestrationNotice",
            id: "orchestration",
            status: "completed",
            agents: [
              {
                threadId: "child",
                title: "Проверить интерфейс",
                nickname: "reviewer",
                outcome: "completed",
              },
            ],
            timestamp: Date.now(),
            afterItemId: null,
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Получен результат субагента")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "reviewer · Проверить интерфейс" })).toHaveAttribute(
      "href",
      "/threads/child",
    );
    expect(screen.getByText("Завершена")).toBeInTheDocument();
  });

  it("renders rich subagent results compactly with an accessible status and child link", () => {
    render(
      <MemoryRouter>
        <Activity
          item={{
            type: "orchestrationNotice",
            id: "orchestration-v2",
            status: "completed",
            agents: [
              {
                threadId: "child/v2",
                taskId: "task-v2",
                title: "Проверить интерфейс",
                nickname: "reviewer",
                outcome: "completed",
                result: {
                  outcome: "partial",
                  summary: "Карточка обновлена без отдельной панели.",
                  checks: [
                    { name: "Тесты клиента", outcome: "passed", details: "12 тестов" },
                    { name: "Снимок экрана", outcome: "notRun" },
                  ],
                },
                budgetReason: "tokenBudget",
                failureReason: "Визуальная проверка недоступна.",
                changedPaths: ["apps/client/src/components/ThreadPage.tsx"],
                changedPathCount: 24,
                workspaceIntegrationStatus: "integrated",
              },
            ],
            timestamp: Date.now(),
            afterItemId: null,
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "reviewer · Проверить интерфейс" })).toHaveAttribute(
      "href",
      "/threads/child%2Fv2",
    );
    expect(screen.getByLabelText("Статус результата: Частично")).toHaveTextContent("Частично");
    expect(screen.getByText("Карточка обновлена без отдельной панели.")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Проверки результата" })).toHaveTextContent(
      "Тесты клиентаПройдена12 тестовСнимок экранаНе запускалась",
    );
    expect(screen.getByText("Лимит").closest("div")).toHaveTextContent("Исчерпан бюджет токенов");
    expect(screen.getByText("Визуальная проверка недоступна.")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Изменённые файлы" })).toHaveTextContent(
      "apps/client/src/components/ThreadPage.tsx",
    );
    expect(screen.getByText("Показано 1 из 24")).toBeInTheDocument();
    expect(screen.getByText("Изменения интегрированы")).toBeInTheDocument();
  });

  it("falls back to the v1 outcome for a malformed partial rich result", () => {
    render(
      <MemoryRouter>
        <Activity
          item={
            {
              type: "orchestrationNotice",
              id: "orchestration-partial-result",
              status: "completed",
              agents: [
                {
                  threadId: "child",
                  title: "Legacy-compatible result",
                  nickname: null,
                  outcome: "completed",
                  result: { summary: "Outcome was omitted." },
                },
              ],
              timestamp: Date.now(),
              afterItemId: null,
            } as ActivityItem
          }
        />
      </MemoryRouter>,
    );

    expect(screen.getByLabelText("Статус результата: Завершена")).toHaveTextContent("Завершена");
  });

  it("renders a successful subagent launch as a linked orchestration card", () => {
    render(
      <MemoryRouter>
        <Activity
          item={{
            type: "subagentLaunch",
            id: "launch",
            status: "completed",
            title: "Проверить интерфейс",
            threadId: "child",
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Запущен субагент")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Проверить интерфейс" })).toHaveAttribute(
      "href",
      "/threads/child",
    );
    expect(screen.getByText("Запущен субагент").closest("article")).toHaveClass(
      "orchestration-notice",
    );
  });

  it("renders pending and failed subagent launches without broken links", () => {
    const view = render(
      <MemoryRouter>
        <Activity
          item={{
            type: "subagentLaunch",
            id: "launch",
            status: "inProgress",
            title: "Проверить интерфейс",
            threadId: null,
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Запуск субагента")).toBeInTheDocument();
    expect(screen.getByText("Выполняется")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    view.rerender(
      <MemoryRouter>
        <Activity
          item={{
            type: "subagentLaunch",
            id: "launch",
            status: "failed",
            title: "Проверить интерфейс",
            threadId: null,
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Не удалось запустить субагента")).toBeInTheDocument();
    expect(screen.getByText("Ошибка")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("groups native launches and updates child status from the snapshot without fetching children", () => {
    const api = threadApi();
    const launches: ActivityItem[] = ["first", "second"].map((id) => ({
      type: "subagentLaunch",
      id,
      source: "codex",
      status: "completed",
      title: id,
      threadId: `child-${id}`,
      agentPath: `/root/${id}`,
      timestamp: 1_000,
    }));
    const context = mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: launches,
        },
      ],
    });
    const child: ThreadSummary = {
      ...summary,
      id: "child-first",
      title: "Проверить интерфейс",
      state: "running",
      relation: {
        kind: "subagent",
        sessionId: "child-first",
        parentThreadId: "thread",
        nickname: "Hubble",
        role: "worker",
      },
      codexSettings: { model: "native-model", reasoningEffort: "ultra" },
      settings: { collaborationMode: "default", model: "incorrect-default" },
    };
    context.state.snapshot.threads.push(child);
    const view = renderThread();
    const card = view.container.querySelector(".native-subagent-launches")!;
    expect(view.container.querySelectorAll(".native-subagent-launches")).toHaveLength(1);
    expect(within(card as HTMLElement).getByText("Запущены 2 субагента")).toBeVisible();
    const toggle = within(card as HTMLElement).getByRole("button", { name: "Показать субагентов" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(card as HTMLElement).queryByRole("link")).not.toBeInTheDocument();
    expect(within(card as HTMLElement).getByText("1 работает")).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByText("Hubble · native-model · Ultra")).toBeVisible();
    expect(screen.queryByText(/incorrect-default/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Статус субагента: Работает")).toBeVisible();
    expect(screen.getByLabelText("Статус субагента: Запущен")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Открыть диалог субагента: Проверить интерфейс" }),
    ).toHaveAttribute("href", "/threads/child-first");
    expect(screen.queryByText(/Нажмите на задачу/)).not.toBeInTheDocument();
    context.state.snapshot.threads = context.state.snapshot.threads.map((thread) =>
      thread.id === child.id ? { ...thread, state: "completed" } : thread,
    );
    view.rerender(threadRoute());
    expect(screen.getByLabelText("Статус субагента: Готово")).toBeVisible();
    expect(screen.queryByLabelText("Статус субагента: Работает")).not.toBeInTheDocument();
    expect(context.refreshDetail).not.toHaveBeenCalledWith("child-first");
    expect(context.loadTurnItems).not.toHaveBeenCalled();
  });

  it.each(["default", "team"] as const)(
    "keeps %s agents visible without loaded launch history and dismisses their list without stopping the task",
    (collaborationMode) => {
      const api = threadApi();
      const context = mockThreadConnection(
        api,
        {
          ...summary,
          state: "running",
          currentTurnId: "active-turn",
          settings: { collaborationMode },
        },
        { olderTurnsCursor: "unloaded-launches" },
      );
      const child = (
        id: string,
        state: ThreadSummary["state"],
        parentThreadId = "thread",
      ): ThreadSummary => ({
        ...summary,
        id,
        title: `Задача ${id}`,
        state,
        relation: { kind: "subagent", sessionId: id, parentThreadId, nickname: id, role: "worker" },
        codexSettings: { model: "gpt", reasoningEffort: "ultra" },
        settings: { collaborationMode: "default", model: "incorrect-default" },
      });
      const children = [
        child("Hubble", "running"),
        child("Mencius", "queued"),
        child("Carson", "needsAttention"),
        child("ready", "completed"),
      ];
      context.state.snapshot.threads.push(
        ...children,
        child("unrelated", "running", "other"),
        child("nested", "running", "Hubble"),
        { ...child("archived", "running"), archived: true },
      );
      const view = renderThread();
      const bar = view.container.querySelector(".subagent-activity") as HTMLElement;
      expect(bar.closest(".conversation-scroll")).toBeNull();
      expect(within(bar).getByRole("status")).toHaveTextContent(
        "1 агент работает · В очереди: 1 · Требуется внимание: 1",
      );
      const toggle = within(bar).getByRole("button", { name: "Показать субагентов" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(within(bar).queryByRole("link")).not.toBeInTheDocument();
      fireEvent.click(toggle);
      expect(within(bar).getAllByRole("link")).toHaveLength(4);
      expect(within(bar).getByText("Hubble · GPT · Ultra")).toBeVisible();
      expect(within(bar).getByLabelText("Статус субагента: Готово")).toBeVisible();
      expect(within(bar).queryByText(/incorrect-default|unrelated|nested|archived/)).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveFocus();
      expect(api.interrupt).not.toHaveBeenCalled();
      expect(api.startTurn).not.toHaveBeenCalled();
      context.state.snapshot.threads = context.state.snapshot.threads.map((thread) =>
        thread.id === "Hubble" ? { ...thread, title: "Без названия" } : thread,
      );
      view.rerender(threadRoute());
      fireEvent.click(toggle);
      expect(
        within(bar).getByRole("link", { name: "Открыть диалог субагента: Hubble" }),
      ).toBeVisible();
      fireEvent.keyDown(window, { key: "Escape" });
      context.state.details.thread.turns = [
        {
          id: "unloaded-launches",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "subagentLaunch",
              source: "codex",
              id: "launch-Hubble",
              status: "completed",
              title: "Проверить интерфейс",
              threadId: "Hubble",
            },
          ],
        },
      ];
      view.rerender(threadRoute());
      fireEvent.click(toggle);
      expect(
        within(bar).getByRole("link", { name: "Открыть диалог субагента: Проверить интерфейс" }),
      ).toBeVisible();
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.click(toggle);
      fireEvent.pointerDown(screen.getByRole("textbox", { name: "Направить текущую задачу" }));
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(toggle);
      context.state.snapshot.threads = context.state.snapshot.threads.map((thread) =>
        children.some((entry) => entry.id === thread.id)
          ? { ...thread, state: "completed" }
          : thread,
      );
      view.rerender(threadRoute());
      expect(view.container.querySelector(".subagent-activity")).toBeNull();
      context.state.snapshot.threads = context.state.snapshot.threads.map((thread) =>
        thread.id === "Hubble" ? { ...thread, state: "running" } : thread,
      );
      view.rerender(threadRoute());
      expect(view.container.querySelector(".subagent-activity-toggle")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      for (const entry of children)
        expect(context.refreshDetail).not.toHaveBeenCalledWith(entry.id);
      expect(context.loadTurnItems).not.toHaveBeenCalled();
    },
  );

  it("keeps native launch groups on their side of intervening messages", () => {
    const launch = (id: string): ActivityItem => ({
      type: "subagentLaunch",
      source: "codex",
      id,
      title: id,
      threadId: id,
      status: "completed",
    });
    const context = mockThreadConnection(threadApi(), summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            launch("first"),
            {
              type: "agentMessage",
              id: "between",
              status: "completed",
              text: "Продолжим исследование",
              timestamp: 1,
              phase: "commentary",
              images: [],
            },
            launch("second"),
          ],
        },
      ],
    });
    const view = renderThread();
    expect(view.container.querySelectorAll(".native-subagent-launches")).toHaveLength(2);
    expect(context.loadTurnItems).not.toHaveBeenCalled();
  });

  it("shows nested native launches in the read-only child transcript", () => {
    const child: ThreadSummary = {
      ...summary,
      relation: {
        kind: "subagent",
        sessionId: "thread",
        parentThreadId: "parent",
        nickname: "Hubble",
        role: "worker",
      },
    };
    mockThreadConnection(threadApi(), child, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "subagentLaunch",
              source: "codex",
              id: "launch",
              status: "completed",
              title: "Вложенная задача",
              threadId: "nested",
            },
          ],
        },
      ],
    });
    renderThread();
    fireEvent.click(screen.getByRole("button", { name: "Показать субагентов" }));
    expect(
      screen.getByRole("link", { name: "Открыть диалог субагента: Вложенная задача" }),
    ).toHaveAttribute("href", "/threads/nested");
    expect(screen.queryByRole("textbox", { name: "Сообщение Codex" })).not.toBeInTheDocument();
  });

  it("renders native launch failures without links and uses the agent path when metadata is absent", () => {
    const view = render(
      <MemoryRouter>
        <Activity
          item={{
            type: "subagentLaunch",
            source: "codex",
            id: "launch",
            status: "inProgress",
            title: "",
            threadId: null,
            agentPath: "/root/mobile_review",
          }}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Показать субагентов" }));
    expect(screen.getByText("mobile_review")).toBeVisible();
    expect(screen.getByLabelText("Статус субагента: Запуск")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    view.rerender(
      <MemoryRouter>
        <Activity
          item={{
            type: "subagentLaunch",
            source: "codex",
            id: "launch",
            status: "failed",
            title: "Проверить интерфейс",
            threadId: "unavailable-child",
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("Не удалось запустить субагента")).toBeVisible();
    expect(screen.getByLabelText("Статус субагента: Ошибка")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("omits empty text activities and hides copy for image-only messages", () => {
    const view = render(
      <Activity
        item={{
          type: "userMessage",
          id: "image",
          status: "completed",
          text: "  ",
          images: ["data:image/png;base64,aW1hZ2U="],
          timestamp: Date.now(),
          phase: null,
        }}
      />,
    );

    expect(screen.getByAltText("Изображение 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Открыть изображение 1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Копировать сообщение" })).toBeNull();

    view.rerender(
      <Activity
        item={{
          type: "agentMessage",
          id: "empty",
          status: "inProgress",
          text: "\n",
          images: [],
          timestamp: Date.now(),
          phase: "commentary",
        }}
      />,
    );
    expect(view.container).toBeEmptyDOMElement();
  });

  it("keeps command output and file patches in compact details", () => {
    const { rerender } = render(
      <Activity
        item={{
          type: "command",
          id: "command",
          status: "completed",
          kind: "command",
          command: "npm test",
          cwd: "/work",
          output: "5 tests passed",
          exitCode: 0,
        }}
      />,
    );
    const commandDetails = screen.getByText("npm test").closest("details")!;
    expect(commandDetails).toHaveClass("activity-card");
    expect(within(commandDetails).getByText("готово")).toHaveClass("sr-only");
    expect(commandDetails.querySelector(".activity-status svg")).not.toBeNull();
    fireEvent.click(within(commandDetails).getByText("npm test"));
    fireEvent(commandDetails, new Event("toggle"));
    expect(screen.getByText("5 tests passed")).toBeInTheDocument();

    rerender(
      <Activity
        item={{
          type: "fileChange",
          id: "file",
          status: "completed",
          path: "src/App.tsx",
          patch: "+new line",
        }}
      />,
    );
    expect(screen.getByText("Изменён src/App.tsx")).toBeInTheDocument();
    const fileDetails = screen.getByText("Изменён src/App.tsx").closest("details")!;
    fileDetails.open = true;
    fireEvent(fileDetails, new Event("toggle"));
    expect(screen.getByText("+new line")).toBeInTheDocument();
  });

  it("keeps important compact activity states visible", () => {
    const item = {
      type: "command" as const,
      id: "command",
      kind: "command" as const,
      command: "npm test",
      cwd: "/work",
      output: "",
      exitCode: null,
    };
    const view = render(<Activity item={{ ...item, status: "inProgress" }} />);
    expect(screen.getByText("выполняется")).toBeVisible();

    view.rerender(<Activity item={{ ...item, status: "failed" }} />);
    expect(screen.getByText("ошибка")).toBeVisible();
  });

  it("shows failed activity only after its group is expanded", () => {
    const api = threadApi();
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "command",
              id: "failed-command",
              status: "failed",
              kind: "command",
              command: "npm test",
              cwd: "/work/project",
              output: "1 test failed",
              exitCode: 1,
            },
          ],
        },
      ],
    });
    renderThread();

    const toggle = screen.getByRole("button", { name: "Технические детали" });
    const group = toggle.closest<HTMLElement>(".turn-activity-disclosure")!;

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Готово за 0с").closest("button")).toBe(toggle);
    expect(toggle).not.toHaveTextContent("Ошибка");
    expect(within(group).queryByText("ошибка")).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(group).getByText("ошибка")).toBeVisible();
  });

  it("loads technical turn items only when their details are expanded", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          itemsLoaded: false,
          items: [
            {
              type: "agentMessage",
              id: "answer",
              status: "completed",
              text: "Готово",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });
    renderThread();

    expect(context.loadTurnItems).not.toHaveBeenCalled();
    const toggle = screen.getByRole("button", { name: "Технические детали" });
    expect(screen.getByText("Готово за 0с").closest("button")).toBe(toggle);
    const footer = toggle.closest("footer")!;
    expect(footer).toHaveClass("message-footer-with-status");
    expect(footer.lastElementChild).toBe(toggle.closest(".turn-activity-row"));
    expect(within(footer).getByRole("button", { name: "Копировать сообщение" })).toBeVisible();
    expect(
      within(footer).getByRole("button", { name: "Создать ответвление отсюда" }),
    ).toBeVisible();
    expect(footer.querySelector(".turn-activity-state")).toBeNull();
    expect(screen.getAllByText("Готово за 0с")).toHaveLength(1);
    fireEvent.click(toggle);
    await waitFor(() => expect(context.loadTurnItems).toHaveBeenCalledWith("thread", "turn"));
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(context.loadTurnItems).toHaveBeenCalledTimes(1);
  });

  it("shows the assistant explanation between a submitted quiz question and the next quiz", () => {
    const context = mockThreadConnection(
      threadApi(),
      {
        ...summary,
        state: "needsAttention",
        currentTurnId: "turn",
      },
      {
        turns: [
          {
            id: "turn",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            itemsLoaded: false,
            items: [
              {
                type: "userInputResponse",
                id: "response",
                status: "completed",
                afterItemId: "previous",
                timestamp: 2,
                entries: [
                  {
                    header: "Восстановление",
                    question: "Как исправлять?",
                    answers: ["У нас перестали идти котировки от Titan?"],
                  },
                ],
              },
              {
                type: "agentMessage",
                id: "explanation",
                status: "completed",
                text: "Не Titan целиком. Зависли две подписки STONK.",
                images: [],
                phase: "commentary",
                timestamp: 3,
              },
            ],
          },
        ],
        attention: [
          {
            id: "next-quiz",
            kind: "userInput",
            threadId: "thread",
            turnId: "turn",
            itemId: "call_next",
            createdAt: 4,
            autoResolutionMs: null,
            draft: null,
            questions: [
              {
                id: "fix",
                header: "Исправление",
                question: "Фиксируем автоматическое восстановление?",
                isOther: true,
                isSecret: false,
                options: null,
              },
            ],
          },
        ],
      },
    );
    renderThread();
    const question = screen.getByText("У нас перестали идти котировки от Titan?");
    const explanation = screen.getByText("Не Titan целиком. Зависли две подписки STONK.");
    const nextQuiz = screen.getByText("Фиксируем автоматическое восстановление?");
    expect(explanation).toBeVisible();
    expect(
      question.compareDocumentPosition(explanation) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      explanation.compareDocumentPosition(nextQuiz) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(context.loadTurnItems).not.toHaveBeenCalled();
  });

  it("waits for every blocking question to close before resuming activity and elapsed time", () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now() - 3_000;
      const context = mockThreadConnection(
        threadApi(),
        { ...summary, state: "running", currentTurnId: "turn" },
        {
          turns: [
            {
              id: "turn",
              status: "inProgress",
              startedAt,
              completedAt: null,
              durationMs: null,
              progress: { ...progress(), startedAt, explanation: "Проверяю результат" },
              items: [
                {
                  id: "tool",
                  type: "tool",
                  status: "completed",
                  title: "Проверка завершена",
                  detail: "",
                },
              ],
            },
          ],
        },
      );
      const view = renderThread();
      const activity = view.container.querySelector(".turn-activity-row")!;
      expect(activity).toHaveTextContent("Проверяю результат");
      expect(activity.querySelector(".spinner")).not.toBeNull();
      expect(activity.querySelector(".turn-activity-phase")).toHaveClass("working-text");
      expect(activity.querySelector(".turn-activity-duration")).toHaveTextContent("3с");
      fireEvent.click(screen.getByRole("button", { name: "Технические детали" }));

      context.state.snapshot.attention = [
        pendingInputRequest(),
        { ...pendingInputRequest("second-question"), id: "second-attention", isBlocking: true },
      ];
      view.rerender(threadRoute());
      expect(within(activity as HTMLElement).getByRole("status")).toHaveTextContent(
        "Ждёт вашего ответа",
      );
      expect(activity).not.toHaveTextContent("Проверяю результат");
      expect(activity.querySelector(".spinner")).toBeNull();
      expect(activity.querySelector(".turn-activity-phase")).not.toHaveClass("working-text");
      expect(activity.querySelector(".turn-activity-state svg")).not.toBeNull();
      expect(activity.querySelector(".turn-activity-duration")).toBeNull();
      expect(screen.getByText("Проверка завершена")).toBeVisible();
      act(() => vi.advanceTimersByTime(10_000));

      context.state.snapshot.attention = [context.state.snapshot.attention[1]!];
      view.rerender(threadRoute());
      expect(activity).toHaveTextContent("Ждёт вашего ответа");
      expect(activity.querySelector(".spinner")).toBeNull();

      context.state.snapshot.attention = [];
      view.rerender(threadRoute());
      expect(activity).toHaveTextContent("Проверяю результат");
      expect(activity.querySelector(".spinner")).not.toBeNull();
      expect(activity.querySelector(".turn-activity-phase")).toHaveClass("working-text");
      expect(activity.querySelector(".turn-activity-duration")).toHaveTextContent("13с");
      act(() => vi.advanceTimersByTime(1_000));
      expect(activity.querySelector(".turn-activity-duration")).toHaveTextContent("14с");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting while history arrives and after reopening the thread", () => {
    const context = mockThreadConnection(
      threadApi(),
      { ...summary, state: "needsAttention", currentTurnId: "turn" },
      { attention: [pendingInputRequest()] },
    );
    const view = renderThread();
    expect(view.container.querySelector(".active-turn-placeholder")).toHaveTextContent(
      "Ждёт вашего ответа",
    );
    context.state.details.thread.turns = [
      {
        id: "turn",
        status: "inProgress",
        startedAt: 1,
        completedAt: null,
        durationMs: null,
        progress: progress(),
        items: [],
      },
    ];
    view.rerender(threadRoute());
    expect(view.container.querySelector(".active-turn-placeholder")).toBeNull();
    expect(view.container.querySelector(".turn-activity-row")).toHaveTextContent(
      "Ждёт вашего ответа",
    );
    view.unmount();
    const reopened = renderThread();
    expect(reopened.container.querySelector(".turn-activity-row")).toHaveTextContent(
      "Ждёт вашего ответа",
    );
    expect(reopened.container.querySelector(".turn-activity-row .spinner")).toBeNull();
  });

  it.each([
    { label: "non-blocking", patch: { isBlocking: false } },
    { label: "another turn", patch: { turnId: "other-turn" } },
    { label: "another thread", patch: { threadId: "other-thread" } },
  ])("keeps working for a $label question", ({ patch }) => {
    mockThreadConnection(
      threadApi(),
      { ...summary, state: "running", currentTurnId: "turn" },
      { attention: [{ ...pendingInputRequest(), ...patch }] },
    );
    const view = renderThread();
    const activity = view.container.querySelector(".turn-activity-row")!;
    expect(activity).toHaveTextContent("Codex работает");
    expect(activity.querySelector(".spinner")).not.toBeNull();
    expect(screen.queryByText("Ждёт вашего ответа")).toBeNull();
  });

  it("keeps lazy-load retry inline", async () => {
    const context = mockThreadConnection(threadApi(), summary, {
      turns: [
        {
          id: "turn",
          status: "failed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          itemsLoaded: false,
          items: [],
        },
      ],
    });
    context.loadTurnItems
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    renderThread();

    fireEvent.click(screen.getByLabelText("Технические детали"));
    fireEvent.click(await screen.findByText("Повторить загрузку технических деталей"));
    await waitFor(() => expect(context.loadTurnItems).toHaveBeenCalledTimes(2));
  });

  it("keeps an opened activity journal open through streamed items", () => {
    const context = mockThreadConnection(threadApi(), summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "command",
              id: "command",
              status: "completed",
              kind: "command",
              command: "npm test",
              cwd: "/work",
              output: "passed",
              exitCode: 0,
            },
          ],
        },
      ],
    });
    const view = renderThread();
    const toggle = screen.getByRole("button", { name: "Технические детали" });
    fireEvent.click(toggle);
    expect(screen.getByText("npm test")).toBeInTheDocument();

    const currentTurn = context.state.details.thread.turns[0]!;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...currentTurn,
          items: [
            ...currentTurn.items,
            {
              type: "tool",
              id: "streamed-tool",
              status: "inProgress",
              title: "Проверка окружения",
              detail: "Детали проверки",
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute());

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Проверка окружения")).toBeInTheDocument();
  });

  it("copies message text and formats timestamps for today and older days", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const timestamp = Date.now();
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Текст ответа",
          images: [],
          timestamp,
          phase: "final_answer",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Копировать сообщение" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Текст ответа"));
    expect(screen.getByRole("status")).toHaveTextContent("Скопировано");
    expect(screen.getByText(formatMessageTime(timestamp))).toBeInTheDocument();
    const copyButton = screen.getByRole("button", { name: "Копировать сообщение" });
    expect(copyButton.nextElementSibling).toBeNull();
    expect(formatMessageTime(timestamp - 3 * 86_400_000)).toMatch(/\d{2}:\d{2}/);
  });

  it("copies fenced code blocks separately from the whole message", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Готовый промпт:\n\n```text\nПервая строка\nВторая строка\n```\n\n`inline`",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
      />,
    );

    expect(screen.getAllByRole("button", { name: "Копировать блок" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Копировать блок" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Первая строка\nВторая строка"));
    expect(screen.getByRole("button", { name: "Блок скопирован" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Копировать сообщение" })).toBeInTheDocument();
  });

  it("keeps fenced code mounted after opening the annotation editor", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "```text\nВыделенный кодовый фрагмент\n```",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    const code = screen.getByText("Выделенный кодовый фрагмент");
    selectText(code, 0, 10);
    fireEvent.pointerUp(code);

    expect(
      await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Выделенный кодовый фрагмент")).toBe(code);
  });

  it("creates an annotation from an exact text selection", async () => {
    const onCreate = vi.fn().mockReturnValue(true);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Выделенный фрагмент ответа",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );

    const text = screen.getByText("Выделенный фрагмент ответа");
    selectText(text, 0, 10);
    fireEvent.pointerUp(text);
    await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    expect(screen.queryByText("Новая аннотация")).toBeNull();
    expect(screen.getByPlaceholderText("Комментарий")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Сохранить аннотацию" })).toHaveTextContent("");
    expect(screen.getByRole("button", { name: "Удалить аннотацию" })).toHaveTextContent("");
    fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
      target: { value: "Перепроверь это" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить аннотацию" }));

    expect(onCreate).toHaveBeenCalledWith({
      messageId: "agent",
      source: "agentMessage",
      quote: "Выделенный",
      startOffset: 0,
      endOffset: 10,
      comment: "Перепроверь это",
    });
  });

  it("copies the selected fragment from the editor with ctrl+c", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Скопируй только это",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    const text = screen.getByText("Скопируй только это");
    selectText(text, 9, 15);
    fireEvent.pointerUp(text);
    const field = await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    const setData = vi.fn();
    fireEvent.copy(field, { clipboardData: { setData } });

    expect(setData).toHaveBeenCalledWith("text/plain", "только");
  });

  it("saves the annotation on Enter", async () => {
    const onCreate = vi.fn().mockReturnValue(true);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Сохрани по Enter",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );

    const text = screen.getByText("Сохрани по Enter");
    selectText(text, 0, 7);
    fireEvent.pointerUp(text);
    const field = await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: "Готово" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ quote: "Сохрани", comment: "Готово" }),
    );
  });

  it("offers the annotation action for a selection made with touch handles", async () => {
    const onCreate = vi.fn().mockReturnValue(true);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Выделенный маркерами фрагмент",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );
    const editorName = { name: "Комментарий к выделенному тексту" };

    const text = screen.getByText("Выделенный маркерами фрагмент");
    fireEvent.pointerDown(text, { pointerType: "touch" });
    // Moving a system handle sends no pointer events: only the selection changes.
    selectText(text, 0, 10);
    fireEvent.pointerUp(text, { pointerType: "touch" });
    const action = await screen.findByRole("button", { name: "Аннотация" });
    expect(screen.queryByRole("textbox", editorName)).toBeNull();

    fireEvent.click(action);
    const field = await screen.findByRole("textbox", editorName);
    expect(field).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Аннотация" })).toBeNull();
    expect(window.getSelection()?.isCollapsed).toBe(true);
    fireEvent.change(field, { target: { value: "Перепроверь это" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onCreate).toHaveBeenCalledWith({
      messageId: "agent",
      source: "agentMessage",
      quote: "Выделенный",
      startOffset: 0,
      endOffset: 10,
      comment: "Перепроверь это",
    });
  });

  it("hides the touch action when the selection is cleared", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Маркеры можно двигать",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    const text = screen.getByText("Маркеры можно двигать");
    fireEvent.pointerDown(text, { pointerType: "touch" });
    selectText(text, 0, 7);
    await screen.findByRole("button", { name: "Аннотация" });

    window.getSelection()?.removeAllRanges();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Аннотация" })).toBeNull());
  });

  it("offers no touch action when annotations are unavailable", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Старый ответ без аннотаций",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
      />,
    );

    const text = screen.getByText("Старый ответ без аннотаций");
    fireEvent.pointerDown(text, { pointerType: "touch" });
    selectText(text, 0, 5);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 150)));

    expect(screen.queryByRole("button", { name: "Аннотация" })).toBeNull();
  });

  it("keeps opening the editor on pointer release for a mouse selection", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Выделение мышью",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    const text = screen.getByText("Выделение мышью");
    fireEvent.pointerDown(text, { pointerType: "mouse" });
    selectText(text, 0, 9);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 150)));
    expect(screen.queryByRole("button", { name: "Аннотация" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();

    fireEvent.pointerUp(text, { pointerType: "mouse" });
    expect(
      await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Аннотация" })).toBeNull();
  });

  it("opens the editor when a mouse selection is released outside the message text", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Выделение назад",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    const text = screen.getByText("Выделение назад");
    fireEvent.pointerDown(text, { pointerType: "mouse" });
    selectText(text, 0, 9);
    // Dragging backwards ends past the first letter, over whatever lies there.
    fireEvent.pointerUp(document.body, { pointerType: "mouse" });

    expect(
      await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" }),
    ).toBeInTheDocument();
  });

  it("ignores a release outside the message text that did not start in it", async () => {
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Чужое выделение",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
      />,
    );

    selectText(screen.getByText("Чужое выделение"), 0, 5);
    fireEvent.pointerDown(document.body, { pointerType: "mouse" });
    fireEvent.pointerUp(document.body, { pointerType: "mouse" });
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 150)));

    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();
  });

  it("annotates the part of a selection that runs past the end of the message", async () => {
    const onCreate = vi.fn().mockReturnValue(true);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Последний абзац",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );

    // A triple click on the last paragraph also takes the start of whatever follows it.
    const text = screen.getByText("Последний абзац");
    const range = document.createRange();
    range.setStart(text.firstChild!, 0);
    range.setEnd(text.closest("article")!.querySelector(".message-footer")!, 0);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerDown(text, { pointerType: "mouse" });
    fireEvent.pointerUp(text, { pointerType: "mouse" });
    const field = await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    fireEvent.change(field, { target: { value: "Весь абзац" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onCreate).toHaveBeenCalledWith({
      messageId: "agent",
      source: "agentMessage",
      quote: "Последний абзац",
      startOffset: 0,
      endOffset: 15,
      comment: "Весь абзац",
    });
  });

  it("leaves a selection that starts before the message to the browser", async () => {
    render(
      <>
        <p>Предыдущий ответ</p>
        <Activity
          item={{
            type: "agentMessage",
            id: "agent",
            status: "completed",
            text: "Последний ответ",
            images: [],
            timestamp: 1,
            phase: "final_answer",
          }}
          annotationEnabled
        />
      </>,
    );

    const previous = screen.getByText("Предыдущий ответ");
    const text = screen.getByText("Последний ответ");
    const range = document.createRange();
    range.setStart(previous.firstChild!, 4);
    range.setEnd(text.firstChild!, 4);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerDown(previous, { pointerType: "mouse" });
    fireEvent.pointerUp(text, { pointerType: "mouse" });
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 150)));

    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();
  });

  it("places the annotation editor below the selected range", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        ({
          top: 100,
          bottom: 120,
          left: 40,
          right: 80,
          width: 40,
          height: 20,
          x: 40,
          y: 100,
          toJSON: () => ({}),
        }) satisfies DOMRect,
    });
    try {
      render(
        <Activity
          item={{
            type: "agentMessage",
            id: "agent",
            status: "completed",
            text: "Выделение снизу",
            images: [],
            timestamp: 1,
            phase: "final_answer",
          }}
          annotationEnabled
        />,
      );

      const text = screen.getByText("Выделение снизу");
      selectText(text, 0, 9);
      fireEvent.pointerUp(text);

      expect(
        (await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" })).closest(
          "form",
        ),
      ).toHaveStyle({
        top: "128px",
      });
    } finally {
      if (descriptor) Object.defineProperty(Range.prototype, "getBoundingClientRect", descriptor);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it("edits and deletes an annotation through its numbered marker", async () => {
    const onUpdate = vi.fn().mockReturnValue(true);
    const onDelete = vi.fn().mockReturnValue(true);
    const annotation: PendingAnnotation = {
      id: "note",
      messageId: "agent",
      source: "agentMessage",
      quote: "фрагментом",
      startOffset: 8,
      endOffset: 18,
      comment: "Старый комментарий",
      createdAt: 1,
    };
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Ответ с фрагментом",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotations={[annotation]}
        onUpdateAnnotation={onUpdate}
        onDeleteAnnotation={onDelete}
      />,
    );

    const marker = await screen.findByRole("button", { name: "Аннотация 1" });
    fireEvent.click(marker);
    const editor = screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" });
    expect(editor).toHaveValue("Старый комментарий");
    fireEvent.change(editor, { target: { value: "Новый комментарий" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить аннотацию" }));
    expect(onUpdate).toHaveBeenCalledWith("note", "Новый комментарий");

    fireEvent.click(marker);
    fireEvent.click(screen.getByRole("button", { name: "Удалить аннотацию" }));
    expect(onDelete).toHaveBeenCalledWith("note");
  });

  it("moves the existing annotation caret to the end when switching the mounted editor or reopening it", async () => {
    const comment = "Одинаковый комментарий\nВторая строка";
    const first = pendingAnnotation({
      id: "first-note",
      messageId: "agent",
      quote: "первый",
      startOffset: 0,
      endOffset: 6,
      comment,
    });
    const second = pendingAnnotation({
      id: "second-note",
      messageId: "agent",
      quote: "второй",
      startOffset: 7,
      endOffset: 13,
      comment,
    });
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "первый второй",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotations={[first, second]}
        onUpdateAnnotation={vi.fn().mockReturnValue(true)}
      />,
    );
    const firstMarker = await screen.findByRole("button", { name: "Аннотация 1" });
    const secondMarker = screen.getByRole("button", { name: "Аннотация 2" });
    fireEvent.click(firstMarker);
    const editor = screen.getByRole("textbox", {
      name: "Комментарий к выделенному тексту",
    }) as HTMLTextAreaElement;
    editor.setSelectionRange(1, 4);
    secondMarker.focus();

    // Identical comments cannot move the caret through a textarea value replacement.
    fireEvent.click(secondMarker);

    expect(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBe(editor);
    expect(editor).toHaveValue(comment);
    expect(editor).toHaveFocus();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([comment.length, comment.length]);

    editor.setSelectionRange(5, 5);
    const nextValue = `${comment.slice(0, 5)}+${comment.slice(5)}`;
    fireEvent.change(editor, {
      target: { value: nextValue, selectionStart: 6, selectionEnd: 6 },
    });
    expect(editor).toHaveValue(nextValue);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([6, 6]);
    fireEvent.keyDown(editor, { key: "Escape" });
    secondMarker.focus();
    fireEvent.click(secondMarker);
    const reopened = screen.getByRole("textbox", {
      name: "Комментарий к выделенному тексту",
    }) as HTMLTextAreaElement;
    expect(reopened).toHaveValue(comment);
    expect(reopened).toHaveFocus();
    expect([reopened.selectionStart, reopened.selectionEnd]).toEqual([
      comment.length,
      comment.length,
    ]);
  });

  it("saves a non-empty new annotation on outside click and discards an empty one", async () => {
    const onCreate = vi.fn().mockReturnValue(true);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Фрагмент для пометки",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );

    const text = screen.getByText("Фрагмент для пометки");
    selectText(text, 0, 8);
    fireEvent.pointerUp(text);
    await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
      target: { value: "Сохранить снаружи" },
    });
    fireEvent.pointerDown(document.body);

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ quote: "Фрагмент", comment: "Сохранить снаружи" }),
    );
    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();

    selectText(text, 9, 12);
    fireEvent.pointerUp(text);
    await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    fireEvent.pointerDown(document.body);

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();
  });

  it("does not erase an existing annotation when its input is cleared and closed outside", async () => {
    const onUpdate = vi.fn().mockReturnValue(true);
    const annotation: PendingAnnotation = {
      id: "note",
      messageId: "agent",
      source: "agentMessage",
      quote: "фрагментом",
      startOffset: 8,
      endOffset: 18,
      comment: "Сохранённый комментарий",
      createdAt: 1,
    };
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Ответ с фрагментом",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotations={[annotation]}
        onUpdateAnnotation={onUpdate}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Аннотация 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
      target: { value: "" },
    });
    fireEvent.pointerDown(document.body);

    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Аннотация 1" })).toBeInTheDocument();
  });

  it("keeps the editor open when saving on an outside click fails", async () => {
    const onCreate = vi.fn().mockReturnValue(false);
    render(
      <Activity
        item={{
          type: "agentMessage",
          id: "agent",
          status: "completed",
          text: "Фрагмент с ошибкой",
          images: [],
          timestamp: 1,
          phase: "final_answer",
        }}
        annotationEnabled
        onCreateAnnotation={onCreate}
      />,
    );

    const text = screen.getByText("Фрагмент с ошибкой");
    selectText(text, 0, 8);
    fireEvent.pointerUp(text);
    await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
      target: { value: "Не потерять" },
    });
    fireEvent.pointerDown(document.body);

    expect(onCreate).toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" })).toHaveValue(
      "Не потерять",
    );
  });

  it("shows a live turn timer and a final duration", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-21T12:00:05Z"));
      const runningSummary = {
        ...summary,
        state: "running" as const,
        currentTurnId: "running",
      };
      const running = {
        id: "running",
        status: "inProgress" as const,
        startedAt: Date.now() - 5_000,
        completedAt: null,
        durationMs: null,
        progress: { ...progress(), explanation: "  Проверяю изменения  " },
        items: [],
      };
      const context = mockThreadConnection(threadApi(), runningSummary, { turns: [running] });
      const view = renderThread();
      expect(screen.getByRole("status")).toHaveTextContent("Проверяю изменения");
      expect(screen.getByText("5с")).toHaveAttribute("aria-live", "off");
      act(() => vi.advanceTimersByTime(2_000));
      expect(screen.getByText("7с")).toBeInTheDocument();

      const completedSummary = { ...summary, state: "completed" as const };
      context.state.snapshot.threads = [completedSummary];
      context.state.details.thread = {
        ...context.state.details.thread,
        summary: completedSummary,
        turns: [
          {
            ...running,
            status: "completed",
            completedAt: running.startedAt + 8_000,
            durationMs: 8_000,
          },
        ],
      };
      view.rerender(threadRoute());
      expect(screen.getByText("Готово за 8с")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["agentMessage", "plan"] as const)(
    "moves completion into the last %s footer without losing the open journal",
    (type) => {
      const message: ActivityItem = {
        type,
        id: "final-response",
        text: "Итоговый ответ",
        status: "completed",
        images: [],
        timestamp: 2,
        phase: type === "agentMessage" ? "final_answer" : null,
      };
      const runningSummary: ThreadSummary = {
        ...summary,
        state: "running",
        currentTurnId: "turn",
      };
      const current: ThreadDetail["turns"][number] = {
        id: "turn",
        status: "inProgress",
        startedAt: 1,
        completedAt: null,
        durationMs: null,
        progress: progress(),
        items: [
          {
            ...message,
            type: "agentMessage",
            id: "commentary",
            text: "Подготовка",
            phase: "commentary",
          },
          message,
          {
            type: "tool",
            id: "tool",
            status: "completed",
            title: "Проверка",
            detail: "Журнал проверки",
          },
        ],
      };
      const context = mockThreadConnection(threadApi(), runningSummary, { turns: [current] });
      const view = renderThread();
      const answer = screen.getByText("Итоговый ответ").closest("article")!;
      fireEvent.click(screen.getByRole("button", { name: "Технические детали" }));
      const journal = view.container.querySelector(".turn-activity-journal")!;
      expect(journal).toBeVisible();
      const completedSummary = {
        ...runningSummary,
        state: "completed" as const,
        currentTurnId: null,
      };
      context.state.snapshot.threads = [completedSummary];
      context.state.details.thread = {
        ...context.state.details.thread!,
        summary: completedSummary,
        turns: [{ ...current, status: "completed", completedAt: 61001, durationMs: 61000 }],
      };
      view.rerender(threadRoute());
      const toggle = screen.getByRole("button", { name: "Технические детали" });
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(toggle.closest("article")).toBe(answer);
      expect(screen.getAllByText("Готово за 1м 1с")).toHaveLength(1);
      expect(answer.querySelector(".turn-activity-state")).toBeNull();
      expect(journal).toBeVisible();
      expect(view.container.querySelector(".turn-activity-journal")).toBe(journal);
      expect(
        screen.getByText("Подготовка").closest("article")!.querySelector(".turn-activity-row"),
      ).toBeNull();
      fireEvent.click(toggle);
      expect(journal).not.toBeVisible();
    },
  );

  it("uses outcome-specific labels with and without durations", () => {
    mockThreadConnection(threadApi(), summary, {
      turns: [
        {
          id: "completed",
          status: "completed",
          startedAt: 1_000,
          completedAt: 4_000,
          durationMs: 3_000,
          progress: progress(),
          items: [],
        },
        {
          id: "failed",
          status: "failed",
          startedAt: 1_000,
          completedAt: 5_000,
          durationMs: 4_000,
          progress: progress(),
          items: [],
        },
        {
          id: "interrupted",
          status: "interrupted",
          startedAt: null,
          completedAt: null,
          durationMs: null,
          progress: { ...progress(), startedAt: null },
          items: [],
        },
      ],
    });
    renderThread();

    expect(screen.getByText("Готово за 3с")).toBeInTheDocument();
    expect(screen.getByText("Ошибка через 4с")).toBeInTheDocument();
    expect(screen.getByText("Прервано")).toBeInTheDocument();
    expect(document.querySelector(".working-text")).toBeNull();
    expect(screen.queryByLabelText("Технические детали")).toBeNull();
  });

  it("downloads task file links once and opens external web links separately", async () => {
    const api = threadApi();
    let resolveTicket: ((ticket: { downloadUrl: string; expiresAt: number }) => void) | undefined;
    api.createDownload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTicket = resolve;
        }),
    );
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: [
                "[Скачать APK](/work/project/build/app-debug.apk)",
                "[Внешняя ссылка](https://example.com/file.apk)",
                "[Ссылка на локальную сеть](http://192.168.2.228:8785/)",
                "[Ссылка без протокола](//example.com/)",
                "[Раздел приложения](/settings)",
                `[Абсолютная внутренняя ссылка](${window.location.origin}/settings)`,
                "[Якорь](#results)",
              ].join("\n\n"),
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });
    renderThread();

    const fileLink = screen.getByRole("button", { name: "Скачать build/app-debug.apk" });
    fireEvent.click(fileLink);
    fireEvent.click(fileLink);
    expect(api.createDownload).toHaveBeenCalledTimes(1);
    expect(api.createDownload).toHaveBeenCalledWith("thread", "/work/project/build/app-debug.apk");
    expect(fileLink).toHaveAttribute("aria-busy", "true");

    resolveTicket?.({ downloadUrl: "/downloads/ticket/app-debug.apk", expiresAt: 61_000 });
    await waitFor(() =>
      expect(openDownloadUrl).toHaveBeenCalledWith(
        "https://codex.home.arpa",
        "/downloads/ticket/app-debug.apk",
      ),
    );
    expect(fileLink).toHaveAttribute("aria-busy", "false");
    for (const [name, href] of [
      ["Внешняя ссылка", "https://example.com/file.apk"],
      ["Ссылка на локальную сеть", "http://192.168.2.228:8785/"],
      ["Ссылка без протокола", "//example.com/"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    for (const [name, href] of [
      ["Раздел приложения", "/settings"],
      ["Абсолютная внутренняя ссылка", `${window.location.origin}/settings`],
      ["Якорь", "#results"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).not.toHaveAttribute("target");
    }
  });

  it.each([
    ["/work/project/artifacts/chart.png", "/work/project/artifacts/chart.png"],
    ["/tmp/chart.png", "/tmp/chart.png"],
    ["file:///tmp/chart%20%281%29.png", "/tmp/chart (1).png"],
    [
      "file:///var/lib/gemininest-root/native/gemininest/brain/session-1/chart.png",
      "/var/lib/gemininest-root/native/gemininest/brain/session-1/chart.png",
    ],
    ["artifacts/chart.png", "/work/project/artifacts/chart.png"],
    ["./artifacts/chart.png", "/work/project/artifacts/chart.png"],
  ])(
    "loads an explicitly linked image %s through a download ticket",
    async (imagePath, expectedDownloadPath) => {
      const api = threadApi();
      api.createDownload.mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/chart.png",
        expiresAt: 61_000,
        fileName: "chart.png",
        size: 3,
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const createObjectURL = vi.fn(() => "blob:https://codex.home.arpa/chart");
      const revokeObjectURL = vi.fn();
      const ObjectUrl = class extends URL {};
      Object.defineProperties(ObjectUrl, {
        createObjectURL: { value: createObjectURL },
        revokeObjectURL: { value: revokeObjectURL },
      });
      vi.stubGlobal("URL", ObjectUrl);
      mockThreadConnection(api, summary, {
        turns: [
          {
            id: "turn",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "agentMessage",
                id: "agent",
                status: "completed",
                text: `![График](<${imagePath}>)`,
                images: [],
                timestamp: 2,
                phase: "final_answer",
              },
            ],
          },
        ],
      });

      const view = renderThread();

      await waitFor(() =>
        expect(api.createDownload).toHaveBeenCalledWith("thread", expectedDownloadPath),
      );
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(api.createDownload).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toBe(
        "https://codex.home.arpa/downloads/ticket/chart.png",
      );
      expect(fetchMock.mock.calls[0]![1]).toEqual({ cache: "no-store" });
      const preview = await within(screen.getByRole("group", { name: "Изображения" })).findByRole(
        "button",
        { name: "Открыть изображение График" },
      );
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(screen.getByRole("img", { name: "График" })).toHaveAttribute(
        "src",
        "blob:https://codex.home.arpa/chart",
      );
      expect(preview).toBeDisabled();
      fireEvent.load(screen.getByRole("img", { name: "График" }));
      expect(preview).toBeEnabled();
      fireEvent.click(preview);
      expect(
        await screen.findByRole("dialog", { name: "Просмотр изображений" }),
      ).toBeInTheDocument();
      expect(api.createDownload).toHaveBeenCalledTimes(1);

      view.unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://codex.home.arpa/chart");
    },
  );

  it("rejects empty local image downloads without caching and reloads on retry", async () => {
    const api = threadApi();
    api.createDownload
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/empty.png",
        expiresAt: 61_000,
        fileName: "empty.png",
        size: 0,
      })
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/ready.png",
        expiresAt: 61_000,
        fileName: "ready.png",
        size: 3,
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = vi.fn(() => "blob:https://codex.home.arpa/recovered");
    const revokeObjectURL = vi.fn();
    const ObjectUrl = class extends URL {};
    Object.defineProperties(ObjectUrl, {
      createObjectURL: { value: createObjectURL },
      revokeObjectURL: { value: revokeObjectURL },
    });
    vi.stubGlobal("URL", ObjectUrl);
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: "![Скрин](/tmp/shot.png)",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });

    const view = renderThread();

    const retryButton = await within(screen.getByRole("group", { name: "Изображения" })).findByRole(
      "button",
      { name: "Скрин: Не удалось загрузить изображение. Повторить" },
    );
    expect(api.createDownload).toHaveBeenCalledTimes(1);
    expect(createObjectURL).not.toHaveBeenCalled();

    fireEvent.click(retryButton);
    await waitFor(() => expect(api.createDownload).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Скрин" })).toHaveAttribute(
        "src",
        "blob:https://codex.home.arpa/recovered",
      ),
    );
    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://codex.home.arpa/recovered");
  });

  it("bypasses the local image cache on retry after an img decode error", async () => {
    const api = threadApi();
    api.createDownload
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/partial.png",
        expiresAt: 61_000,
        fileName: "partial.png",
        size: 3,
      })
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/complete.png",
        expiresAt: 61_000,
        fileName: "complete.png",
        size: 4,
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = vi
      .fn()
      .mockReturnValueOnce("blob:https://codex.home.arpa/partial")
      .mockReturnValueOnce("blob:https://codex.home.arpa/complete");
    const revokeObjectURL = vi.fn();
    const ObjectUrl = class extends URL {};
    Object.defineProperties(ObjectUrl, {
      createObjectURL: { value: createObjectURL },
      revokeObjectURL: { value: revokeObjectURL },
    });
    vi.stubGlobal("URL", ObjectUrl);
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: "![Скрин](file:///tmp/shot%20%281%29.png)",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });

    const view = renderThread();

    const gallery = screen.getByRole("group", { name: "Изображения" });
    const img = await within(gallery).findByRole("img", { name: "Скрин" });
    expect(img).toHaveAttribute("src", "blob:https://codex.home.arpa/partial");
    expect(api.createDownload).toHaveBeenCalledTimes(1);
    expect(api.createDownload).toHaveBeenNthCalledWith(1, "thread", "/tmp/shot (1).png");

    fireEvent.error(img);
    const retryButton = await within(gallery).findByRole("button", {
      name: "Скрин: Не удалось загрузить изображение. Повторить",
    });
    fireEvent.click(retryButton);

    await waitFor(() => expect(api.createDownload).toHaveBeenCalledTimes(2));
    expect(api.createDownload).toHaveBeenNthCalledWith(2, "thread", "/tmp/shot (1).png");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      "https://codex.home.arpa/downloads/ticket/complete.png",
    );
    await waitFor(() =>
      expect(within(gallery).getByRole("img", { name: "Скрин" })).toHaveAttribute(
        "src",
        "blob:https://codex.home.arpa/complete",
      ),
    );
    fireEvent.load(within(gallery).getByRole("img", { name: "Скрин" }));
    expect(
      within(gallery).getByRole("button", { name: "Открыть изображение Скрин" }),
    ).toBeEnabled();
    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://codex.home.arpa/partial");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://codex.home.arpa/complete");
  });

  it("shows a retryable error when a file ticket cannot be issued", async () => {
    const api = threadApi();
    api.createDownload
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ downloadUrl: "/downloads/retry/file.bin", expiresAt: 61_000 });
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: "[Скачать файл](/work/project/file.bin)",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });
    renderThread();

    const downloadLink = screen.getByRole("button", { name: "Скачать file.bin" });
    fireEvent.click(downloadLink);
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось скачать файл");

    fireEvent.click(downloadLink);
    await waitFor(() => expect(openDownloadUrl).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens previewable agent files inline and keeps unsupported files downloadable", async () => {
    const api = threadApi();
    api.createDownload
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/report.md",
        expiresAt: 61_000,
        fileName: "report.md",
        size: 8,
      })
      .mockResolvedValueOnce({
        downloadUrl: "/downloads/ticket/report.md",
        expiresAt: 61_000,
        fileName: "report.md",
        size: 8,
      });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("# Report", { status: 200 })));
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: "[universe.rs:183](/work/project/src/universe.rs)\n[Готовый отчёт](/work/project/output/report.md)",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });
    renderThread();

    expect(
      screen.getByRole("button", { name: "universe.rs:183 Открыть src/universe.rs" }),
    ).toHaveTextContent("universe.rs:183");
    expect(
      screen.getByRole("button", { name: "Готовый отчёт Открыть output/report.md" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Скачать output/report.md" }));
    await waitFor(() =>
      expect(openDownloadUrl).toHaveBeenCalledWith(
        "https://codex.home.arpa",
        "/downloads/ticket/report.md",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Готовый отчёт Открыть output/report.md" }));
    expect(await screen.findByRole("heading", { name: "Report" })).toBeInTheDocument();
    expect(screen.getByText("Готовый отчёт")).toBeInTheDocument();
  });

  it("applies pin responses from the page menu and exposes recoverable errors", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    api.updateThread.mockRejectedValueOnce(new Error("Сервер недоступен"));
    renderThread();
    fireEvent.click(screen.getByLabelText("Действия с задачей"));
    const pin = screen.getByRole("button", { name: "Закрепить" });
    fireEvent.click(pin);
    expect(await screen.findByText("Сервер недоступен")).toBeInTheDocument();
    expect(pin).toBeEnabled();
    const updated = { ...summary, pinned: true };
    api.updateThread.mockResolvedValueOnce(updated);
    fireEvent.click(pin);
    await waitFor(() =>
      expect(context.dispatch).toHaveBeenCalledWith({ type: "thread", thread: updated }),
    );
    expect(screen.queryByText("Сервер недоступен")).not.toBeInTheDocument();
  });

  it("keeps send, pin, rename and archive actions wired to the existing API", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    renderThread();

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Продолжай" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "Продолжай", clientMessageId: expect.any(String) }),
      ),
    );

    fireEvent.click(screen.getByLabelText("Действия с задачей"));
    fireEvent.click(screen.getByRole("button", { name: "Закрепить" }));
    expect(api.updateThread).toHaveBeenCalledWith("thread", { pinned: true });

    fireEvent.click(screen.getByRole("button", { name: "Переименовать" }));
    const renameDialog = screen.getByRole("dialog", { name: "Переименовать" });
    const renameInput = within(renameDialog).getByRole("textbox", { name: "Название" });
    expect(renameInput).toHaveFocus();
    fireEvent.change(renameInput, {
      target: { value: "Новое имя" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(api.updateThread).toHaveBeenCalledWith("thread", { name: "Новое имя" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Архивировать" }));
    expect(api.archive).toHaveBeenCalledWith("thread", true);
  });

  it.each([
    ["disabled", "Включить браузер", "false"],
    ["disconnected", "Выключить браузер", "true"],
    ["connected", "Выключить браузер", "true"],
  ] as const)(
    "shows the %s browser state as a single accessible header button",
    (browserStatus, accessibleLabel, pressed) => {
      const api = threadApi();
      mockThreadConnection(api, { ...summary, browserStatus });
      renderThread();

      const button = screen.getByRole("button", { name: accessibleLabel });
      expect(button.textContent).toBe("");
      expect(button).toHaveClass("icon-button");
      expect(button).toHaveAttribute("aria-pressed", pressed);
      expect(button).toHaveClass(`browser-session-status-${browserStatus}`);
      expect(button).toHaveAttribute("title", accessibleLabel);
    },
  );

  it("waits for the browser update response, dispatches it, and blocks a second request", async () => {
    const api = threadApi();
    const browserThread = { ...summary, browserStatus: "disabled" as const };
    const updatedThread = { ...browserThread, browserStatus: "disconnected" as const };
    let resolveUpdate: ((thread: ThreadSummary) => void) | undefined;
    api.updateThread.mockImplementationOnce(
      () => new Promise<ThreadSummary>((resolve) => (resolveUpdate = resolve)),
    );
    const context = mockThreadConnection(api, browserThread);
    renderThread();

    const button = screen.getByRole("button", { name: "Включить браузер" });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(api.updateThread).toHaveBeenCalledOnce();
    expect(api.updateThread).toHaveBeenCalledWith("thread", { browserEnabled: true });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAccessibleName("Включить браузер");
    expect(context.dispatch).not.toHaveBeenCalled();

    await act(async () => resolveUpdate?.(updatedThread));

    expect(context.dispatch).toHaveBeenCalledWith({ type: "thread", thread: updatedThread });
  });

  it("requests browser opt-out from a pressed state", async () => {
    const api = threadApi();
    const browserThread = { ...summary, browserStatus: "connected" as const };
    const updatedThread = { ...browserThread, browserStatus: "disabled" as const };
    api.updateThread.mockResolvedValueOnce(updatedThread);
    const context = mockThreadConnection(api, browserThread);
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Выключить браузер" }));

    await waitFor(() =>
      expect(api.updateThread).toHaveBeenCalledWith("thread", { browserEnabled: false }),
    );
    expect(context.dispatch).toHaveBeenCalledWith({ type: "thread", thread: updatedThread });
  });

  it.each([
    ["active turn", "idle", "active-turn"],
    ["running state", "running", null],
    ["queued state", "queued", null],
    ["attention state", "needsAttention", null],
  ] as const)("locks browser switching for %s", (_label, state, currentTurnId) => {
    const api = threadApi();
    mockThreadConnection(api, { ...summary, state, currentTurnId });
    renderThread();

    const button = screen.getByRole("button", { name: "Включить браузер" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute(
      "title",
      "Дождитесь завершения текущего хода, чтобы изменить доступ браузера",
    );
    fireEvent.click(button);
    expect(api.updateThread).not.toHaveBeenCalled();
  });

  it.each([
    ["archived", { archived: true }],
    [
      "subagent",
      {
        relation: {
          kind: "subagent" as const,
          sessionId: "session",
          parentThreadId: "parent",
          nickname: null,
          role: null,
        },
      },
    ],
  ])("hides browser switching for %s sessions", (_label, patch) => {
    const api = threadApi();
    mockThreadConnection(api, { ...summary, ...patch });
    renderThread();

    expect(screen.queryByRole("button", { name: "Включить браузер" })).not.toBeInTheDocument();
  });

  it("blocks an exact duplicate of the active turn user message and preserves the draft", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "active-turn" };
    mockThreadConnection(api, running, {
      turns: [
        {
          id: "active-turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "active-message",
              status: "completed",
              text: "Повтори проверку",
              images: [],
              timestamp: 1,
              phase: null,
            },
          ],
        },
      ],
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.change(textarea, { target: { value: "  Повтори проверку  " } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить в очередь" }));

    expect(await screen.findByText("Это сообщение уже отправлено")).toBeInTheDocument();
    expect(textarea).toHaveValue("  Повтори проверку  ");
    expect(api.startTurn).not.toHaveBeenCalled();
    expect(api.enqueue).not.toHaveBeenCalled();
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
  });

  it("treats the latest root user message as active while a Team parent runs between turns", async () => {
    const api = threadApi();
    const teamParent = {
      ...summary,
      state: "running" as const,
      settings: { collaborationMode: "team" as const },
    };
    mockThreadConnection(api, teamParent, {
      turns: [
        {
          id: "root-turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "root-message",
              status: "completed",
              text: "Оркестрируй задачу",
              images: [],
              timestamp: 1,
              phase: null,
            },
          ],
        },
      ],
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.change(textarea, { target: { value: "Оркестрируй задачу" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить в очередь" }));

    expect(await screen.findByText("Это сообщение уже отправлено")).toBeInTheDocument();
    expect(textarea).toHaveValue("Оркестрируй задачу");
    expect(api.startTurn).not.toHaveBeenCalled();
    expect(api.enqueue).not.toHaveBeenCalled();
  });

  it.each(["queued", "optimistic"] as const)(
    "blocks an exact duplicate of an active %s message",
    async (source) => {
      const api = threadApi();
      const context = mockThreadConnection(api, summary, {
        queuedMessages:
          source === "queued"
            ? [
                {
                  id: "queued-message",
                  threadId: "thread",
                  text: "Не дублируй",
                  images: [],
                  createdAt: 1,
                  status: "queued",
                },
              ]
            : [],
      });
      if (source === "optimistic") {
        context.state.optimisticMessages.thread = [
          {
            id: "optimistic-message",
            threadId: "thread",
            text: "Не дублируй",
            images: [],
            createdAt: 1,
            destination: "queue",
            turnId: null,
          },
        ];
      }
      renderThread();
      const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.change(textarea, { target: { value: "Не дублируй" } });

      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

      expect(await screen.findByText("Это сообщение уже отправлено")).toBeInTheDocument();
      expect(api.startTurn).not.toHaveBeenCalled();
      expect(textarea).toHaveValue("Не дублируй");
    },
  );

  it("allows a completed message to be sent again", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "completed-turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "completed-message",
              status: "completed",
              text: "Запусти снова",
              images: [],
              timestamp: 1,
              phase: null,
            },
          ],
        },
      ],
    });
    renderThread();

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Запусти снова" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "Запусти снова" }),
      ),
    );
  });

  it("acknowledges the thread notification as soon as its route opens", async () => {
    mockThreadConnection(threadApi(), summary);

    const view = renderThread();

    await waitFor(() => expect(acknowledgePendingThread).toHaveBeenCalledWith("thread"));
    expect(acknowledgePendingThread).toHaveBeenCalledOnce();

    view.unmount();
    expect(releaseActiveThread).toHaveBeenCalledWith("thread");
  });

  it("defers thread acknowledgement while mobile navigation covers the thread", async () => {
    mockThreadConnection(threadApi(), summary);
    const props = {
      projects: [],
      onOpenNavigation: vi.fn(),
    };

    const view = render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/threads/thread"]}>
          <Routes>
            <Route path="/threads/:threadId" element={<ThreadPage {...props} navigationOpen />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );

    await act(async () => {});
    expect(acknowledgePendingThread).not.toHaveBeenCalled();

    view.rerender(
      <I18nProvider>
        <MemoryRouter initialEntries={["/threads/thread"]}>
          <Routes>
            <Route
              path="/threads/:threadId"
              element={<ThreadPage {...props} navigationOpen={false} />}
            />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );

    await waitFor(() => expect(acknowledgePendingThread).toHaveBeenCalledWith("thread"));
    expect(acknowledgePendingThread).toHaveBeenCalledOnce();

    view.unmount();
    expect(releaseActiveThread).toHaveBeenCalledWith("thread");
  });

  it("never acknowledges a background thread if unmounted before navigation closes", async () => {
    mockThreadConnection(threadApi(), summary);

    const view = render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/threads/thread"]}>
          <Routes>
            <Route
              path="/threads/:threadId"
              element={<ThreadPage projects={[]} navigationOpen onOpenNavigation={vi.fn()} />}
            />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );

    await act(async () => {});
    view.unmount();

    expect(acknowledgePendingThread).not.toHaveBeenCalled();
    expect(releaseActiveThread).not.toHaveBeenCalled();
  });

  it.each(["agentMessage", "plan"] as const)(
    "opens a %s annotation from its bubble and synchronizes edits and deletion",
    async (source) => {
      const api = threadApi();
      const annotation = pendingAnnotation({ source });
      const turn = completedAgentTurn();
      mockThreadConnection(api, summary, {
        turns: [{ ...turn, items: [{ ...turn.items[0]!, type: source }] }],
        draft: {
          input: "Сохрани ввод",
          images: [],
          goalMode: false,
          annotations: [annotation],
          updatedAt: 2,
        },
      });
      renderThread();

      const bubbles = await screen.findByRole("group", { name: "Аннотации" });
      expect(within(bubbles).getByText("«фрагмент ответа»")).toBeVisible();
      expect(within(bubbles).getByText(annotation.comment)).toBeVisible();
      const marker = await screen.findByRole("button", { name: "Аннотация 1" });
      const scrollIntoView = vi.fn();
      marker.scrollIntoView = scrollIntoView;
      fireEvent.click(within(bubbles).getByRole("button", { name: "Перейти к аннотации 1" }));

      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
      const editor = screen.getByRole("textbox", {
        name: "Комментарий к выделенному тексту",
      }) as HTMLTextAreaElement;
      expect(editor).toHaveValue(annotation.comment);
      expect(editor).toHaveFocus();
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([
        annotation.comment.length,
        annotation.comment.length,
      ]);
      fireEvent.change(editor, { target: { value: "Обновлённый комментарий" } });
      fireEvent.click(screen.getByRole("button", { name: "Сохранить аннотацию" }));
      expect(within(bubbles).getByText("Обновлённый комментарий")).toBeVisible();
      await waitFor(() =>
        expect(api.updateThreadDraft).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({
            annotations: [{ ...annotation, comment: "Обновлённый комментарий" }],
          }),
          { keepalive: false },
        ),
      );

      fireEvent.click(within(bubbles).getByRole("button", { name: "Перейти к аннотации 1" }));
      // Keyboard activation has no outside pointerdown to close the source editor.
      fireEvent.click(within(bubbles).getByRole("button", { name: "Удалить аннотацию 1" }));
      expect(screen.queryByRole("group", { name: "Аннотации" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Аннотация 1" })).not.toBeInTheDocument();
      expect(
        screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(
        "Сохрани ввод",
      );
      await waitFor(() =>
        expect(api.updateThreadDraft).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({ annotations: [], input: "Сохрани ввод" }),
          { keepalive: false },
        ),
      );
    },
  );

  it.each(["source marker", "composer bubble"] as const)(
    "opens an existing annotation from its %s with the caret at the end and preserves typing in the middle",
    async (opener) => {
      const annotation = pendingAnnotation({ comment: "Первая строка комментария\nВторая строка" });
      mockThreadConnection(threadApi(), summary, {
        turns: [completedAgentTurn()],
        draft: {
          input: "Сохрани ввод",
          images: [],
          goalMode: false,
          annotations: [annotation],
          updatedAt: 2,
        },
      });
      renderThread();
      const marker = await screen.findByRole("button", { name: "Аннотация 1" });
      marker.scrollIntoView = vi.fn();
      const button =
        opener === "source marker"
          ? marker
          : screen.getByRole("button", { name: "Перейти к аннотации 1" });
      button.focus();
      fireEvent.click(button);
      const editor = screen.getByRole("textbox", {
        name: "Комментарий к выделенному тексту",
      }) as HTMLTextAreaElement;
      expect(editor).toHaveValue(annotation.comment);
      expect(editor).toHaveFocus();
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([
        annotation.comment.length,
        annotation.comment.length,
      ]);

      editor.setSelectionRange(3, 3);
      const nextValue = `${annotation.comment.slice(0, 3)}!${annotation.comment.slice(3)}`;
      fireEvent.change(editor, {
        target: { value: nextValue, selectionStart: 4, selectionEnd: 4 },
      });
      expect(editor).toHaveValue(nextValue);
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([4, 4]);
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(
        "Сохрани ввод",
      );
    },
  );

  it.each(["same", "another", "multiple"] as const)(
    "saves and closes the current editor before keyboard navigation to the %s source",
    async (target) => {
      const annotation = pendingAnnotation();
      const second = pendingAnnotation({
        id: "second-note",
        messageId: "second-answer",
        comment: "Второй комментарий",
      });
      const turn = completedAgentTurn();
      const api = threadApi();
      mockThreadConnection(api, summary, {
        turns: [
          turn,
          {
            ...turn,
            id: "second-turn",
            items: [{ ...turn.items[0]!, id: second.messageId }],
          },
        ],
        draft: {
          input: "",
          images: [],
          goalMode: false,
          annotations: [annotation, second],
          updatedAt: 2,
        },
      });
      renderThread();
      const firstMarker = await screen.findByRole("button", { name: "Аннотация 1" });
      const secondMarker = screen.getByRole("button", { name: "Аннотация 2" });
      firstMarker.scrollIntoView = vi.fn();
      secondMarker.scrollIntoView = vi.fn();
      fireEvent.click(firstMarker);
      fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
        target: { value: "Сохранить перед переходом" },
      });
      if (target === "multiple") {
        fireEvent.click(secondMarker);
        fireEvent.change(
          within(secondMarker.closest("article")!).getByRole("textbox", {
            name: "Комментарий к выделенному тексту",
          }),
          { target: { value: "Сохранить второй комментарий" } },
        );
      }
      const bubbles = screen.getByRole("group", { name: "Аннотации" });

      fireEvent.click(
        within(bubbles).getByRole("button", {
          name: `Перейти к аннотации ${target === "another" ? 2 : 1}`,
        }),
      );

      expect(
        screen.getAllByRole("textbox", { name: "Комментарий к выделенному тексту" }),
      ).toHaveLength(1);
      expect(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" })).toHaveValue(
        target === "another" ? second.comment : "Сохранить перед переходом",
      );
      expect(within(bubbles).getByText("Сохранить перед переходом")).toBeVisible();
      await waitFor(() =>
        expect(api.updateThreadDraft).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({
            annotations: [
              { ...annotation, comment: "Сохранить перед переходом" },
              target === "multiple"
                ? { ...second, comment: "Сохранить второй комментарий" }
                : second,
            ],
          }),
          { keepalive: false },
        ),
      );
    },
  );

  it("keeps bubble numbers aligned with markers across answers and plans after deletion", async () => {
    const answer = pendingAnnotation();
    const plan = pendingAnnotation({
      id: "plan-note",
      messageId: "plan-answer",
      source: "plan",
      comment: "Уточни план",
      createdAt: 2,
    });
    const turn = completedAgentTurn();
    mockThreadConnection(threadApi(), summary, {
      turns: [
        turn,
        {
          ...turn,
          id: "plan-turn",
          items: [{ ...turn.items[0]!, id: "plan-answer", type: "plan" }],
        },
      ],
      draft: {
        input: "",
        images: [],
        goalMode: false,
        annotations: [answer, plan],
        updatedAt: 2,
      },
    });
    const view = renderThread();
    const bubbles = await screen.findByRole("group", { name: "Аннотации" });
    expect(within(bubbles).getByRole("button", { name: "Перейти к аннотации 2" })).toBeVisible();
    expect(view.container.querySelector(".message.plan .annotation-marker")).toHaveTextContent("2");

    fireEvent.click(within(bubbles).getByRole("button", { name: "Удалить аннотацию 1" }));

    expect(
      within(bubbles).getByRole("button", { name: "Перейти к аннотации 1" }),
    ).toHaveTextContent("Уточни план");
    expect(view.container.querySelector(".message.plan .annotation-marker")).toHaveTextContent("1");
    expect(within(bubbles).queryByRole("button", { name: "Перейти к аннотации 2" })).toBeNull();
  });

  it("preserves an annotation with an unavailable source without loading more history", async () => {
    const annotation = pendingAnnotation({ messageId: "unloaded-answer" });
    const api = threadApi();
    const context = mockThreadConnection(api, summary, {
      turns: [completedAgentTurn()],
      olderTurnsCursor: "older-history",
      draft: {
        input: "",
        images: [],
        goalMode: false,
        annotations: [annotation],
        updatedAt: 2,
      },
    });
    renderThread();
    const bubbles = await screen.findByRole("group", { name: "Аннотации" });

    fireEvent.click(within(bubbles).getByRole("button", { name: "Перейти к аннотации 1" }));

    expect(screen.getByText("Исходная цитата не найдена в загруженной истории.")).toBeVisible();
    expect(within(bubbles).getByText(annotation.comment)).toBeVisible();
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
    expect(context.loadTurnItems).not.toHaveBeenCalled();
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
  });

  it("sends annotation-only drafts as a visible user message and clears them on success", async () => {
    const api = threadApi();
    const annotation = pendingAnnotation();
    localStorage.setItem(annotationStorageKey("thread"), JSON.stringify([annotation]));
    const context = mockThreadConnection(api, summary, {
      turns: [completedAgentTurn()],
    });
    renderThread();

    expect(await screen.findByRole("group", { name: "Аннотации" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          input: expect.stringContaining("## Аннотации к предыдущему ответу агента"),
          clientMessageId: expect.any(String),
        }),
      ),
    );
    expect(api.startTurn.mock.calls[0]?.[1].input).toContain("> фрагмент ответа");
    expect(api.startTurn.mock.calls[0]?.[1].input).toContain("Уточни формулировку");
    expect(
      context.dispatch.mock.calls.find(([action]) => action.type === "optimistic.add")?.[0].message
        .text,
    ).toContain("### Аннотация 1");
    await waitFor(() => expect(localStorage.getItem(annotationStorageKey("thread"))).toBeNull());
    expect(screen.queryByRole("group", { name: "Аннотации" })).not.toBeInTheDocument();
  });

  it("persists a comment on the server and restores it from the numbered marker", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary, { turns: [completedAgentTurn()] });
    renderThread();

    const text = screen.getByText("Готовый фрагмент ответа");
    selectText(text, 8, 16);
    fireEvent.pointerUp(text);
    await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" });
    fireEvent.change(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" }), {
      target: { value: "Локальный комментарий" },
    });
    fireEvent.pointerDown(document.body);

    const marker = await screen.findByRole("button", { name: "Аннотация 1" });
    expect(
      within(screen.getByRole("group", { name: "Аннотации" })).getByText("Локальный комментарий"),
    ).toBeVisible();
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          annotations: [expect.objectContaining({ comment: "Локальный комментарий" })],
        }),
        { keepalive: false },
      ),
    );
    fireEvent.click(marker);
    expect(screen.getByRole("textbox", { name: "Комментарий к выделенному тексту" })).toHaveValue(
      "Локальный комментарий",
    );
  });

  it("keeps server-backed annotations when sending fails", async () => {
    const api = threadApi();
    api.startTurn.mockRejectedValueOnce(new Error("Сеть недоступна"));
    const annotation = pendingAnnotation();
    localStorage.setItem(annotationStorageKey("thread"), JSON.stringify([annotation]));
    mockThreadConnection(api, summary, { turns: [completedAgentTurn()] });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    expect(await screen.findByText("Сеть недоступна")).toBeInTheDocument();
    expect(api.updateThreadDraft).toHaveBeenCalledWith(
      "thread",
      expect.objectContaining({ annotations: [annotation] }),
      { keepalive: false },
    );
    expect(screen.getByRole("button", { name: "Аннотация 1" })).toBeInTheDocument();
    expect(
      within(screen.getByRole("group", { name: "Аннотации" })).getByText(annotation.comment),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
  });

  it("offers annotation actions only on the latest completed agent response", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary, {
      turns: [
        {
          ...completedAgentTurn(),
          id: "older-turn",
          items: [{ ...completedAgentTurn().items[0]!, id: "older", text: "Старый ответ" }],
        },
        {
          ...completedAgentTurn(),
          id: "latest-turn",
          items: [{ ...completedAgentTurn().items[0]!, id: "latest", text: "Новый ответ" }],
        },
      ],
    });
    renderThread();

    const older = screen.getByText("Старый ответ");
    selectText(older, 0, 6);
    fireEvent.pointerUp(older);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 100)));
    expect(screen.queryByRole("textbox", { name: "Комментарий к выделенному тексту" })).toBeNull();

    const latest = screen.getByText("Новый ответ");
    selectText(latest, 0, 5);
    fireEvent.pointerUp(latest);
    expect(
      await screen.findByRole("textbox", { name: "Комментарий к выделенному тексту" }),
    ).toBeInTheDocument();
  });

  it("queues annotation-only drafts and clears them after queue acceptance", async () => {
    const api = threadApi();
    const annotation = pendingAnnotation();
    localStorage.setItem(annotationStorageKey("thread"), JSON.stringify([annotation]));
    const running = { ...summary, state: "running" as const, currentTurnId: "running-turn" };
    mockThreadConnection(api, running, {
      turns: [
        completedAgentTurn(),
        {
          id: "running-turn",
          status: "inProgress",
          startedAt: 3,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [],
        },
      ],
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Добавить в очередь" }));

    await waitFor(() =>
      expect(api.enqueue).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: expect.stringContaining("### Аннотация 1") }),
      ),
    );
    expect(localStorage.getItem(annotationStorageKey("thread"))).toBeNull();
  });

  it("keeps a completed session green until the user finishes it", async () => {
    let resolveFinish: (() => void) | undefined;
    const api = threadApi();
    api.markRead.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveFinish = resolve;
      }),
    );
    const unfinished = {
      ...summary,
      state: "completed" as const,
      unread: true,
      updatedAt: 123,
    };
    const context = mockThreadConnection(api, unfinished, {
      turns: [
        {
          id: "completed-turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "answer",
              status: "completed",
              text: "Готово",
              images: [],
              timestamp: 2,
              phase: null,
            },
          ],
        },
      ],
    });
    const view = renderThread();

    expect(api.markRead).not.toHaveBeenCalled();
    const finish = screen.getByRole("button", { name: "Закончить" });
    expect(view.container.querySelector(".timeline")?.lastElementChild).toBe(finish);

    fireEvent.click(finish);
    expect(api.markRead).toHaveBeenCalledWith("thread", { observedUpdatedAt: 123 });
    expect(screen.getByRole("button", { name: "Заканчиваем…" })).toBeDisabled();

    fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      target: { value: "Ещё вопрос" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "Ещё вопрос", clientMessageId: expect.any(String) }),
      ),
    );

    resolveFinish?.();
    await waitFor(() => expect(screen.getByRole("button", { name: "Закончить" })).toBeEnabled());

    const finished = { ...unfinished, unread: false };
    context.state.snapshot.threads = [finished];
    context.state.details.thread.summary = finished;
    view.rerender(threadRoute());
    expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
  });

  it("offers a fork only on the last non-empty completed agent reply of each completed turn", () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary, {
      turns: [
        {
          ...completedAgentTurn(),
          id: "eligible-turn",
          items: [
            { ...completedAgentTurn().items[0]!, id: "earlier", text: "Ранний ответ" },
            { ...completedAgentTurn().items[0]!, id: "last", text: "Последний ответ" },
            { ...completedAgentTurn().items[0]!, id: "empty", text: "  " },
          ],
        },
        {
          ...completedAgentTurn(),
          id: "failed-turn",
          status: "failed",
          items: [{ ...completedAgentTurn().items[0]!, id: "failed", text: "Ошибка" }],
        },
        {
          ...completedAgentTurn(),
          id: "active-turn",
          status: "inProgress",
          completedAt: null,
          items: [{ ...completedAgentTurn().items[0]!, id: "active", text: "Работаю" }],
        },
      ],
    });
    const view = renderThread();

    const fork = screen.getByRole("button", { name: "Создать ответвление отсюда" });
    expect(fork.closest("article")).toHaveTextContent("Последний ответ");
    expect(fork.closest("article")).not.toHaveTextContent("Ранний ответ");
    expect(fork.querySelector("svg")).not.toBeNull();

    const child = {
      ...summary,
      relation: {
        kind: "subagent" as const,
        sessionId: "child",
        parentThreadId: "parent",
        nickname: null,
        role: null,
      },
    };
    context.state.snapshot.threads = [child];
    context.state.details.thread.summary = child;
    view.rerender(threadRoute());
    expect(screen.queryByRole("button", { name: "Создать ответвление отсюда" })).toBeNull();
  });

  it("links a fork to its parent and shows a non-link fallback when the parent is unavailable", () => {
    const fork = {
      ...summary,
      relation: { kind: "session" as const, sessionId: "fork-tree", forkedFromId: "parent" },
    };
    const parent = { ...summary, id: "parent", title: "Родительская задача" };
    const context = mockThreadConnection(threadApi(), fork);
    context.state.snapshot.threads = [fork, parent];
    const view = renderThread();

    expect(screen.getByText("Проект")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Ответвление от Родительская задача" }),
    ).toHaveAttribute("href", "/threads/parent");

    context.state.snapshot.threads = [fork];
    view.rerender(threadRoute());

    expect(screen.queryByRole("link", { name: /Ответвление от/ })).toBeNull();
    expect(screen.getByText("Ответвление · Родитель недоступен")).toBeInTheDocument();
  });

  it("lists only direct forks by work priority, keeps archived forks last, and supports a middle node", () => {
    const middle = {
      ...summary,
      relation: {
        kind: "session" as const,
        sessionId: "fork-tree",
        forkedFromId: "grandparent",
      },
    };
    const grandparent = { ...summary, id: "grandparent", title: "Исходная задача" };
    const child = (
      id: string,
      title: string,
      state: ThreadSummary["state"],
      updatedAt: number,
      archived = false,
    ): ThreadSummary => ({
      ...summary,
      id,
      title,
      state,
      updatedAt,
      archived,
      relation: { kind: "session", sessionId: "fork-tree", forkedFromId: "thread" },
    });
    const children = [
      child("completed", "Недавно завершена", "completed", 100),
      child("queued", "В очереди", "queued", 8),
      child("running", "Выполняется", "running", 9),
      child("attention", "Нужно решение", "needsAttention", 10),
      child("idle", "Старая открытая", "idle", 7),
      child("archived", "Архивная", "completed", 1_000, true),
    ];
    const indirect = {
      ...child("grandchild", "Внук", "running", 2_000),
      relation: {
        kind: "session" as const,
        sessionId: "fork-tree",
        forkedFromId: "running",
      },
    };
    const context = mockThreadConnection(threadApi(), middle);
    context.state.snapshot.threads = [middle, grandparent, ...children, indirect];
    render(forkThreadRoute());

    expect(screen.getByRole("link", { name: "Ответвление от Исходная задача" })).toBeVisible();
    const trigger = screen.getByLabelText("Показать ответвления: 6");
    fireEvent.click(trigger);
    const popover = screen.getByText("Ответвления").parentElement!;
    const links = within(popover).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Нужно решение",
      "Выполняется",
      "В очереди",
      "Недавно завершена",
      "Старая открытая",
      "АрхивнаяАрхив",
    ]);
    expect(within(popover).queryByText("Внук")).toBeNull();

    fireEvent.click(within(popover).getByRole("link", { name: /Нужно решение/ }));
    expect(screen.getByTestId("fork-location")).toHaveTextContent("/threads/attention:true");
  });

  it("offers a fork on a completed plan alongside all implementation choices", async () => {
    const api = threadApi();
    const planThread = {
      ...summary,
      settings: { collaborationMode: "plan" as const },
    };
    mockThreadConnection(api, planThread, completedPlanDetail());
    renderThread();

    const fork = screen.getByRole("button", { name: "Создать ответвление отсюда" });
    expect(fork.closest("article")).toHaveClass("plan");
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Запустить в режиме цели" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Запустить в режиме оркестратора" }),
    ).toBeInTheDocument();

    fireEvent.click(fork);

    await waitFor(() =>
      expect(api.estimateFork).toHaveBeenCalledWith("thread", {
        lastTurnId: "plan-turn",
        agentMessageId: "plan",
      }),
    );
    expect(screen.getByRole("dialog", { name: "Создать ветку" })).toBeVisible();
  });

  it("creates one reliable operation, dispatches it, and navigates to the pending route", async () => {
    let resolveFork: ((value: { operation: ForkOperationSummary }) => void) | undefined;
    const api = threadApi();
    api.createForkOperation.mockReturnValue(
      new Promise<{ operation: ForkOperationSummary }>((resolve) => {
        resolveFork = resolve;
      }),
    );
    const context = mockThreadConnection(api, summary, {
      turns: [
        { ...completedAgentTurn(), id: "first-turn" },
        {
          ...completedAgentTurn(),
          id: "second-turn",
          items: [{ ...completedAgentTurn().items[0]!, id: "second-answer" }],
        },
      ],
    });
    const operation: ForkOperationSummary = {
      id: "fork-operation",
      sourceThreadId: "thread",
      lastTurnId: "second-turn",
      agentMessageId: "second-answer",
      mode: "compressed",
      status: "preparing",
      title: "",
      createdAt: 3,
      updatedAt: 3,
      targetThreadId: null,
      queuedMessageCount: 0,
      estimate: null,
      error: null,
    };
    render(forkThreadRoute());

    const buttons = screen.getAllByRole("button", { name: "Создать ответвление отсюда" });
    fireEvent.click(buttons[1]!);
    await screen.findByRole("dialog", { name: "Создать ветку" });
    await waitFor(() => expect(screen.getByRole("radio", { name: /Компактная/ })).toBeChecked());
    const create = screen.getByRole("button", { name: "Создать ветку" });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(api.createForkOperation).toHaveBeenCalledOnce();
    expect(api.createForkOperation).toHaveBeenCalledWith("thread", {
      operationId: expect.any(String),
      lastTurnId: "second-turn",
      agentMessageId: "second-answer",
      mode: "compressed",
    });
    expect(create).toBeDisabled();

    await act(async () => resolveFork?.({ operation }));

    expect(context.dispatch).toHaveBeenCalledWith({ type: "forkOperation", operation });
    await waitFor(() =>
      expect(screen.getByTestId("fork-location")).toHaveTextContent(
        "/fork-operations/fork-operation:true",
      ),
    );
  });

  it("surfaces operation creation errors without navigating and restores Create", async () => {
    const api = threadApi();
    api.createForkOperation.mockRejectedValue(new Error("Не удалось создать fork"));
    mockThreadConnection(api, summary, { turns: [completedAgentTurn()] });
    render(forkThreadRoute());

    fireEvent.click(screen.getByRole("button", { name: "Создать ответвление отсюда" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /Компактная/ })).toBeChecked());
    fireEvent.click(screen.getByRole("button", { name: "Создать ветку" }));

    expect(await screen.findByText("Не удалось создать fork")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Создать ветку" })).toBeEnabled();
    expect(screen.getByTestId("fork-location")).toHaveTextContent("/threads/thread:false");
  });

  it("treats a newer in-progress detail turn as running when the snapshot is stale", () => {
    const staleCompleted = {
      ...summary,
      state: "completed" as const,
      unread: true,
      updatedAt: 2_000,
    };
    const context = mockThreadConnection(threadApi(), staleCompleted, {
      turns: [
        {
          id: "new-turn",
          status: "inProgress",
          startedAt: 2_000,
          completedAt: null,
          durationMs: null,
          progress: { ...progress(), startedAt: 2_000 },
          items: [],
        },
      ],
    });
    context.state.details.thread.summary = {
      ...staleCompleted,
      state: "running",
      unread: false,
      updatedAt: 2_000,
      currentTurnId: "new-turn",
    };

    renderThread();

    expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Направить текущую задачу" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Остановить задачу" })).toBeInTheDocument();
  });

  it("keeps an interrupted session purple until the user finishes it", () => {
    const api = threadApi();
    const interrupted = {
      ...summary,
      state: "interrupted" as const,
      unread: true,
      updatedAt: 123,
    };
    const context = mockThreadConnection(api, interrupted, {
      turns: [
        {
          id: "interrupted-turn",
          status: "interrupted",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [],
        },
      ],
    });
    const view = renderThread();

    expect(api.markRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Закончить" }));
    expect(api.markRead).toHaveBeenCalledWith("thread", { observedUpdatedAt: 123 });

    const finished = { ...interrupted, unread: false };
    context.state.snapshot.threads = [finished];
    context.state.details.thread.summary = finished;
    view.rerender(threadRoute());
    expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
  });

  it("keeps a failed session pending until the user finishes it", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      {
        ...summary,
        state: "failed",
        unread: true,
        updatedAt: 123,
      },
      {
        turns: [
          {
            id: "failed-turn",
            status: "failed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [],
          },
        ],
      },
    );

    renderThread();

    expect(api.markRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Закончить" }));
    expect(api.markRead).toHaveBeenCalledWith("thread", { observedUpdatedAt: 123 });
  });

  it("keeps the finish action available when marking the session fails", async () => {
    const api = threadApi();
    api.markRead.mockRejectedValue(new Error("Сервер недоступен"));
    mockThreadConnection(api, {
      ...summary,
      state: "completed",
      unread: true,
      updatedAt: 123,
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Закончить" }));

    expect(await screen.findByText("Сервер недоступен")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Закончить" })).toBeEnabled();
    expect(api.startTurn).not.toHaveBeenCalled();
    expect(api.interrupt).not.toHaveBeenCalled();
  });

  it.each(["completed", "idle"] as const)(
    "shows the finish action for a read %s parent when a descendant worker is finishable",
    (parentState) => {
      const api = threadApi();
      const parent: ThreadSummary = {
        ...summary,
        id: "thread",
        state: parentState,
        unread: false,
        updatedAt: 456,
        workerSession: { name: "Тимлид" },
      };
      const finishableChild: ThreadSummary = {
        ...summary,
        id: "child-worker",
        title: "Готовая подзадача",
        state: "completed",
        unread: true,
        updatedAt: 500,
        workerSession: { name: "Бэкенд", parentThreadId: parent.id },
      };
      const context = mockThreadConnection(api, parent);
      context.state.snapshot.threads = [parent, finishableChild];

      const view = renderThread();

      const finish = screen.getByRole("button", { name: "Закончить" });
      fireEvent.click(finish);
      expect(api.markRead).toHaveBeenCalledExactlyOnceWith("thread", { observedUpdatedAt: 456 });

      context.state.snapshot.threads = [parent, { ...finishableChild, unread: false }];
      view.rerender(threadRoute());
      expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
    },
  );

  it("hides the finish action for a read parent when descendants are running, pinned, or already read", () => {
    const api = threadApi();
    const parent: ThreadSummary = {
      ...summary,
      id: "thread",
      state: "completed",
      unread: false,
      updatedAt: 456,
      workerSession: { name: "Тимлид" },
    };
    const runningChild: ThreadSummary = {
      ...summary,
      id: "running-child",
      title: "В работе",
      state: "running",
      unread: false,
      workerSession: { name: "Фронтенд", parentThreadId: parent.id },
    };
    const pinnedChild: ThreadSummary = {
      ...summary,
      id: "pinned-child",
      title: "Закреплённый работник",
      state: "completed",
      unread: true,
      pinned: true,
      workerSession: { name: "Контролёр", parentThreadId: parent.id },
    };
    const readChild: ThreadSummary = {
      ...summary,
      id: "read-child",
      title: "Уже прочитан",
      state: "completed",
      unread: false,
      workerSession: { name: "Ревьюер", parentThreadId: parent.id },
    };
    const context = mockThreadConnection(api, parent);
    context.state.snapshot.threads = [parent, runningChild, pinnedChild, readChild];

    const view = renderThread();
    expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();

    // Even with a finishable child, a queued message on the parent suppresses the finish button.
    const finishableChild: ThreadSummary = {
      ...readChild,
      id: "finishable-child",
      unread: true,
    };
    const parentWithQueue: ThreadSummary = { ...parent, queuedMessageCount: 1 };
    context.state.snapshot.threads = [parentWithQueue, finishableChild];
    context.state.details.thread.summary = parentWithQueue;
    view.rerender(threadRoute());
    expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
  });

  it("offers session copying in the actions menu without an eager request", () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    renderThread();
    fireEvent.click(screen.getByLabelText("Действия с задачей"));
    expect(screen.getByRole("button", { name: "Копировать ссылку на сессию" })).toBeEnabled();
    expect(api.readSessionReference).not.toHaveBeenCalled();
  });

  it("does not expose permanent session deletion", () => {
    const api = threadApi();
    mockThreadConnection(api, { ...summary, title: "Без названия", preview: "" });
    renderThread();

    fireEvent.click(screen.getByLabelText("Действия с задачей"));
    expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
  });

  it("shows a subagent transcript as read-only and links back to its parent", () => {
    const api = threadApi();
    const child: ThreadSummary = {
      ...summary,
      title: "Worker",
      relation: {
        kind: "subagent",
        sessionId: "child-session",
        parentThreadId: "parent",
        nickname: "reviewer",
        role: "worker",
      },
    };
    const context = mockThreadConnection(api, child, {
      olderTurnsCursor: "parent-history",
      turns: [
        {
          id: "child-turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "input",
              status: "completed",
              text: "Проверь результат",
              images: [],
              timestamp: 1,
              phase: null,
            },
            {
              type: "reasoning",
              id: "reasoning",
              status: "completed",
              text: "Скрытое рассуждение",
              images: [],
              timestamp: 1,
              phase: null,
            },
            {
              type: "agentMessage",
              id: "commentary",
              status: "completed",
              text: "Проверяю результат",
              images: [],
              timestamp: 1,
              phase: "commentary",
            },
            {
              type: "command",
              id: "command",
              status: "completed",
              kind: "command",
              command: "npm test",
              cwd: "/work",
              output: "passed",
              exitCode: 0,
            },
            {
              type: "tool",
              id: "tool",
              status: "completed",
              title: "Внутренний инструмент",
              detail: "Служебные детали",
            },
            {
              type: "plan",
              id: "plan",
              status: "completed",
              text: "Скрытый план",
              images: [],
              timestamp: 1,
              phase: null,
            },
            {
              type: "fileChange",
              id: "file",
              status: "completed",
              path: "/work/file.ts",
              patch: "+change",
            },
            {
              type: "planChecklist",
              id: "checklist",
              status: "completed",
              explanation: "Скрытый checklist",
              steps: [{ step: "Скрытый шаг", status: "completed" }],
              timestamp: 1,
              afterItemId: null,
            },
            {
              type: "userInputResponse",
              id: "response",
              status: "completed",
              entries: [
                {
                  header: "Скрытый ответ",
                  question: "Скрытый вопрос",
                  answers: ["Скрытое значение"],
                },
              ],
              timestamp: 1,
              afterItemId: null,
            },
            {
              type: "error",
              id: "error",
              status: "failed",
              message: "Скрытая ошибка",
            },
            {
              type: "agentMessage",
              id: "answer",
              status: "completed",
              text: "Результат субагента",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
        {
          id: "technical-only",
          status: "completed",
          startedAt: 3,
          completedAt: 4,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "tool",
              id: "technical-tool",
              status: "completed",
              title: "Только техническое действие",
              detail: "",
            },
          ],
        },
      ],
    });
    context.state.snapshot.threads.push({
      ...summary,
      id: "parent",
      title: "Главная сессия",
    });

    const view = renderThread(undefined, { collapseThoughts: false });

    const input = screen.getByText("Проверь результат").closest("article")!;
    const commentary = screen.getByText("Проверяю результат").closest("article")!;
    const answer = screen.getByText("Результат субагента").closest("article")!;
    expect(input).toHaveClass("userMessage");
    expect(commentary).toHaveClass("agentMessage");
    expect(answer).toHaveClass("agentMessage");
    expect(
      input.compareDocumentPosition(commentary) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      commentary.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("Результат субагента")).toBeInTheDocument();
    for (const hidden of [
      "Скрытое рассуждение",
      "Внутренний инструмент",
      "Скрытый план",
      "Скрытый checklist",
      "Скрытый шаг",
      "Скрытый ответ",
      "Скрытая ошибка",
      "Только техническое действие",
    ]) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
    expect(view.container.querySelectorAll(".turn")).toHaveLength(2);
    expect(view.container.querySelectorAll(".turn-activity-static")).toHaveLength(2);
    expect(screen.getAllByText("Готово за 0с")).toHaveLength(2);
    expect(screen.queryByLabelText("Технические детали")).toBeNull();
    expect(view.container.querySelector(".turn-timing")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Сообщение для Codex" })).toBeNull();
    expect(screen.queryByLabelText("Действия с задачей")).toBeNull();
    expect(
      screen.getByText(
        "Субагент управляется родительской сессией. Здесь доступен только просмотр.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Открыть родительскую сессию/ })).toHaveAttribute(
      "href",
      "/threads/parent",
    );
    expect(api.readGoal).not.toHaveBeenCalled();
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
  });

  it("keeps live status and approval requests in the filtered subagent view", () => {
    const api = threadApi();
    const child: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "child-turn",
      relation: {
        kind: "subagent",
        sessionId: "child-session",
        parentThreadId: "parent",
        nickname: null,
        role: "worker",
      },
    };
    mockThreadConnection(api, child, {
      turns: [
        {
          id: "child-turn",
          status: "inProgress",
          startedAt: Date.now() - 1_000,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "tool",
              id: "running-tool",
              status: "inProgress",
              title: "Скрытый активный инструмент",
              detail: "",
            },
          ],
        },
      ],
      attention: [
        {
          id: "child-attention",
          threadId: "thread",
          turnId: "child-turn",
          itemId: null,
          createdAt: 1,
          kind: "commandApproval",
          command: "npm test",
          cwd: "/work",
          reason: null,
          networkHost: null,
          canAcceptForSession: false,
          proposedPolicyChanges: [],
        },
      ],
    });

    renderThread();

    expect(screen.queryByText("Скрытый активный инструмент")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Codex работает");
    expect(screen.getByRole("status")).toHaveClass("working-text");
    expect(screen.queryByLabelText("Технические детали")).toBeNull();
    expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Разрешить один раз" })).toBeInTheDocument();
  });

  it("loads Git changes when the inspector opens and refreshes after a turn completes", async () => {
    const api = threadApi();
    api.readGitChanges
      .mockResolvedValueOnce({ state: "dirty", filesChanged: 1, additions: 2, deletions: 1 })
      .mockResolvedValueOnce({ state: "clean", filesChanged: 0, additions: 0, deletions: 0 });
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    const view = renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    await waitFor(() => expect(api.readGitChanges).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("1 файл")).toBeInTheDocument();

    const completed = { ...summary, state: "completed" as const, updatedAt: 3 };
    context.state.snapshot.threads = [completed];
    context.state.details.thread.summary = completed;
    view.rerender(threadRoute());

    await waitFor(() => expect(api.readGitChanges).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Нет изменений")).toBeInTheDocument();
  });

  it("keeps the inspector closed until the user opens it on wide screens", () => {
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    mockThreadConnection(threadApi(), summary);
    renderThread();

    expect(screen.queryByLabelText("Сведения о задаче")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    expect(screen.getByLabelText("Сведения о задаче")).toBeInTheDocument();
  });

  it("hides the shelf and skips the artifact request when the snapshot disables it", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary, {
      capabilities: { ...application.capabilities, artifacts: false },
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    const inspector = within(screen.getByLabelText("Сведения о задаче"));
    expect(inspector.getByRole("tab", { name: "Обзор", selected: true })).toBeVisible();
    expect(inspector.queryByRole("tab", { name: /^Артефакты/u })).not.toBeInTheDocument();
    await act(async () => {});
    expect(api.readThreadArtifacts).not.toHaveBeenCalled();
  });

  it("returns the open inspector to overview and ignores a pending request on capability loss", async () => {
    const api = threadApi();
    let resolveArtifacts!: (value: ThreadArtifactsResponse) => void;
    api.readThreadArtifacts.mockReturnValueOnce(
      new Promise<ThreadArtifactsResponse>((resolve) => {
        resolveArtifacts = resolve;
      }),
    );
    const capabilities = { ...application.capabilities, artifacts: true };
    const context = mockThreadConnection(api, summary, { capabilities });
    const view = renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    const inspector = within(screen.getByLabelText("Сведения о задаче"));
    const artifacts = inspector.getByRole("tab", { name: "Артефакты" });
    artifacts.focus();
    fireEvent.click(artifacts);
    expect(api.readThreadArtifacts).toHaveBeenCalledTimes(1);

    context.state.snapshot.capabilities = { ...capabilities, artifacts: false };
    view.rerender(threadRoute());
    const overview = inspector.getByRole("tab", { name: "Обзор", selected: true });
    expect(overview).toHaveFocus();
    expect(inspector.queryByRole("tab", { name: /^Артефакты/u })).not.toBeInTheDocument();

    context.state.snapshot.capabilities = capabilities;
    view.rerender(threadRoute());
    await act(async () => resolveArtifacts({ capability: "explicit", artifacts: [] }));
    expect(overview).toHaveAttribute("aria-selected", "true");
    expect(api.readThreadArtifacts).toHaveBeenCalledTimes(1);

    fireEvent.click(inspector.getByRole("tab", { name: "Артефакты" }));
    await waitFor(() => expect(api.readThreadArtifacts).toHaveBeenCalledTimes(2));
  });

  it("loads semantic artifacts lazily without loading historical turns", async () => {
    const api = threadApi();
    api.readThreadArtifacts.mockResolvedValueOnce({
      capability: "explicit",
      artifacts: [
        {
          id: "artifact-latest",
          label: "Свежий отчёт",
          path: "/work/project/reports/latest.md",
          relativePath: "reports/latest.md",
          fileName: "latest.md",
          turnId: "latest",
          createdAt: 1,
        },
      ],
    });
    const context = mockThreadConnection(api, summary, {
      olderTurnsCursor: "older-1",
      turns: [
        {
          id: "latest",
          status: "completed",
          startedAt: 30,
          completedAt: 40,
          durationMs: 10,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "latest-answer",
              status: "completed",
              text: "[universe.rs:183](/work/project/src/universe.rs)",
              images: [],
              timestamp: 40,
              phase: "final_answer",
            },
            {
              type: "reasoning",
              id: "reasoning-link",
              status: "completed",
              text: "[Проверка](/work/project/checks/reasoning.log)",
              images: [],
              timestamp: 39,
              phase: null,
            },
            {
              type: "plan",
              id: "plan-link",
              status: "completed",
              text: "[Пункт плана](/work/project/plan.md)",
              images: [],
              timestamp: 38,
              phase: null,
            },
          ],
        },
      ],
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    expect(api.readThreadArtifacts).not.toHaveBeenCalled();
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));

    await waitFor(() => expect(api.readThreadArtifacts).toHaveBeenCalledWith("thread"));
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
    const inspector = screen.getByLabelText("Сведения о задаче");
    expect(within(inspector).getByText("reports/latest.md")).toBeInTheDocument();
    expect(within(inspector).queryByText("src/universe.rs")).not.toBeInTheDocument();
    expect(within(inspector).queryByText("checks/reasoning.log")).not.toBeInTheDocument();
    expect(within(inspector).queryByText("plan.md")).not.toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Артефакты, 1" })).toBeInTheDocument();
  });

  it("refreshes semantic artifacts when a turn completes while the tab is open", async () => {
    const api = threadApi();
    api.readThreadArtifacts
      .mockResolvedValueOnce({ capability: "explicit", artifacts: [] })
      .mockResolvedValueOnce({
        capability: "explicit",
        artifacts: [
          {
            id: "artifact-result",
            label: "Результат",
            path: "/work/project/result.pdf",
            relativePath: "result.pdf",
            fileName: "result.pdf",
            turnId: "turn",
            createdAt: 1,
          },
        ],
      });
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    const view = renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
    await waitFor(() => expect(api.readThreadArtifacts).toHaveBeenCalledTimes(1));

    const completed = {
      ...running,
      state: "completed" as const,
      currentTurnId: null,
      updatedAt: 3,
    };
    context.state.snapshot.threads = [completed];
    context.state.details.thread.summary = completed;
    view.rerender(threadRoute());

    await waitFor(() => expect(api.readThreadArtifacts).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Результат")).toBeInTheDocument();
  });

  it("returns from an inspector artifact preview to the artifact shelf", async () => {
    const api = threadApi();
    api.createDownload.mockResolvedValueOnce({
      downloadUrl: "/downloads/ticket/report.md",
      expiresAt: 61_000,
      fileName: "report.md",
      size: 8,
    });
    api.readThreadArtifacts.mockResolvedValueOnce({
      capability: "explicit",
      artifacts: [
        {
          id: "artifact-report",
          label: "Отчёт",
          path: "/work/project/report.md",
          relativePath: "report.md",
          fileName: "report.md",
          turnId: "turn",
          createdAt: 1,
        },
      ],
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("# Report", { status: 200 })));
    mockThreadConnection(api, summary, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "answer",
              status: "completed",
              text: "[Отчёт](/work/project/report.md)",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
    await screen.findByRole("tab", { name: "Артефакты, 1" });
    const inspector = screen.getByLabelText("Сведения о задаче");
    fireEvent.click(within(inspector).getByRole("button", { name: "Открыть report.md" }));

    expect(await screen.findByRole("heading", { name: "Report" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Вернуться к артефактам" }));

    const reopened = await screen.findByLabelText("Сведения о задаче");
    const artifactButton = within(reopened).getByRole("button", { name: "Открыть report.md" });
    await waitFor(() => expect(artifactButton).toHaveFocus());
  });

  it("forces an authoritative session refresh from the header", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    renderThread();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Принудительно обновить сессию",
      }),
    );

    expect(
      screen.getByRole("button", {
        name: "Обновляем состояние сессии",
      }),
    ).toBeDisabled();
    await waitFor(() => expect(context.forceRefreshDetail).toHaveBeenCalledWith("thread"));
    expect(
      await screen.findByRole("button", {
        name: "Принудительно обновить сессию",
      }),
    ).toBeEnabled();
  });

  it("keeps a known session after a refresh returns not found", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    context.forceRefreshDetail.mockRejectedValue(
      new ApiClientError("not_found", "Thread not found", 404),
    );
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Принудительно обновить сессию" }));

    await waitFor(() => expect(context.forceRefreshDetail).toHaveBeenCalledWith("thread"));
    expect(context.dispatch).not.toHaveBeenCalledWith({
      type: "thread.remove",
      threadId: "thread",
    });
    expect(screen.getByText("Тестовая задача")).toBeInTheDocument();
  });

  it("restores a local draft and offers retry when history cannot be loaded", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    Reflect.deleteProperty(context.state.details, "thread");
    context.refreshDetail.mockRejectedValue(
      new ApiClientError("not_found", "Session history is unavailable", 404),
    );
    loadLocalDraft.mockResolvedValue({
      value: { input: "Черновик без истории", images: [], annotations: [], goalMode: false },
      updatedAt: 2,
    });
    renderThread();
    expect(await screen.findByDisplayValue("Черновик без истории")).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Повторить загрузку истории" }),
    ).toBeInTheDocument();
    context.refreshDetail.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку истории" }));
    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(2));
    expect(screen.getByDisplayValue("Черновик без истории")).toBeInTheDocument();
  });

  it.each([
    ["null detailDraft", null],
    [
      "empty server detailDraft",
      { input: "", images: [], annotations: [], goalMode: false, updatedAt: 10 },
    ],
  ])(
    "deletes an empty localDraft without sending PUT /draft when opening a thread with %s",
    async (_label, serverDraft) => {
      const api = threadApi();
      mockThreadConnection(api, summary, { draft: serverDraft });
      loadLocalDraft.mockResolvedValue({
        value: { input: "", images: [], annotations: [], goalMode: false },
        updatedAt: 50,
      });
      renderThread();
      await waitFor(() => expect(deleteLocalDraft).toHaveBeenCalledWith(api.settings, "thread"));
      expect(api.updateThreadDraft).not.toHaveBeenCalled();
    },
  );

  it("shows a preserved failed message with a copy action instead of only a sending spinner", () => {
    mockThreadConnection(threadApi(), summary, {
      queuedMessages: [
        {
          id: "failed",
          threadId: "thread",
          text: "Принятое сообщение",
          createdAt: 1,
          status: "dispatching",
          deliveryError: { message: "Сессия недоступна. Сообщение сохранено.", retryable: false },
        },
      ],
    });
    renderThread();
    expect(screen.getByText("Принятое сообщение")).toBeInTheDocument();
    expect(screen.getByText("Сессия недоступна. Сообщение сохранено.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Скопировать сообщение" })).toBeEnabled();
  });

  it("opens the replacement session when retrying a preserved first message", async () => {
    const api = threadApi();
    api.sendQueuedNow.mockResolvedValue({
      turnId: "recovered-turn",
      thread: { ...summary, id: "recovered" },
    });
    const context = mockThreadConnection(api, summary, {
      queuedMessages: [
        {
          id: "saved",
          threadId: "thread",
          text: "Первое сообщение",
          createdAt: 1,
          status: "queued",
          deliveryError: { message: "Сессия недоступна. Сообщение сохранено.", retryable: false },
        },
      ],
    });
    render(forkThreadRoute());
    fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
    await waitFor(() =>
      expect(screen.getByTestId("fork-location")).toHaveTextContent("/threads/recovered:true"),
    );
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "thread",
      thread: expect.objectContaining({ id: "recovered" }),
    });
  });

  it("allows retrying a confirmed stalled message while keeping edit and delete disabled", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary, {
      queuedMessages: [
        {
          id: "stalled",
          threadId: "thread",
          text: "Сохранённое сообщение",
          createdAt: 1,
          status: "dispatching",
          images: ["data:image/png;base64,AA=="],
          deliveryError: { message: "Проверяем, было ли сообщение отправлено.", retryable: false },
        },
      ],
    });
    renderThread();
    const retry = screen.getByRole("button", { name: "Повторить отправку" });
    expect(retry).toBeEnabled();
    expect(screen.getByRole("button", { name: "Изменить сообщение в очереди" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Удалить сообщение из очереди" })).toBeDisabled();
    fireEvent.click(retry);
    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", "stalled", true));
    expect(api.sendQueuedNow).toHaveBeenCalledOnce();
  });

  it("keeps retry disabled while a confirmed message is still being dispatched", () => {
    mockThreadConnection(threadApi(), summary, {
      queuedMessages: [
        {
          id: "sending",
          threadId: "thread",
          text: "Ещё отправляется",
          createdAt: 1,
          status: "dispatching",
        },
      ],
    });
    renderThread();
    expect(screen.queryByRole("button", { name: "Повторить отправку" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Отправить сейчас" })).toBeDisabled();
  });

  it("shows a local draft even when the missing session has no summary", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    context.state.snapshot.threads = [];
    Reflect.deleteProperty(context.state.details, "thread");
    context.refreshDetail.mockRejectedValue(
      new ApiClientError("not_found", "Session history is unavailable", 404),
    );
    loadLocalDraft.mockResolvedValue({
      value: {
        input: "Доступен для копирования",
        images: [{ id: "draft-image", url: "data:image/png;base64,aW1hZ2U=" }],
        annotations: [],
        goalMode: false,
      },
      updatedAt: 2,
    });
    renderThread();
    expect(await screen.findByDisplayValue("Доступен для копирования")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveAttribute("readonly");
    expect(document.querySelector('img[src="data:image/png;base64,aW1hZ2U="]')).not.toBeNull();
    expect(
      await screen.findByRole("button", { name: "Повторить загрузку истории" }),
    ).toBeInTheDocument();
  });

  it("refreshes Git changes when the active turn diff changes", async () => {
    const api = threadApi();
    api.readGitChanges
      .mockResolvedValueOnce({ state: "clean", filesChanged: 0, additions: 0, deletions: 0 })
      .mockResolvedValueOnce({ state: "dirty", filesChanged: 2, additions: 4, deletions: 1 })
      .mockResolvedValueOnce({ state: "clean", filesChanged: 0, additions: 0, deletions: 0 });
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [],
        },
      ],
    });
    const view = renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Показать сведения" }));
    await waitFor(() => expect(api.readGitChanges).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Нет изменений")).toBeInTheDocument();

    context.state.details.thread.turns[0]!.progress = {
      ...progress(),
      filesChanged: 2,
      additions: 4,
      deletions: 1,
    };
    view.rerender(threadRoute());

    await waitFor(() => expect(api.readGitChanges).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("2 файла")).toBeInTheDocument();

    context.state.details.thread.turns[0]!.progress = {
      ...context.state.details.thread.turns[0]!.progress,
      explanation: "Счётчики не изменились",
    };
    view.rerender(threadRoute());
    expect(api.readGitChanges).toHaveBeenCalledTimes(2);

    context.state.details.thread.turns[0]!.progress = progress();
    view.rerender(threadRoute());

    await waitFor(() => expect(api.readGitChanges).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("Нет изменений")).toBeInTheDocument();
  });

  it("queues and interrupts a running task", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, {
      ...summary,
      state: "running",
      currentTurnId: "turn",
    });
    renderThread();

    const textbox = screen.getByRole("textbox", { name: "Направить текущую задачу" });
    fireEvent.change(textbox, {
      target: { value: "Сначала проверь тесты" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Добавить в очередь" }));
    await waitFor(() => expect(textbox).toHaveValue(""));
    await waitFor(() =>
      expect(context.dispatch).toHaveBeenCalledWith({
        type: "optimistic.add",
        message: expect.objectContaining({
          text: "Сначала проверь тесты",
          destination: "queue",
        }),
      }),
    );
    await waitFor(() =>
      expect(api.enqueue).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          input: "Сначала проверь тесты",
          clientMessageId: expect.any(String),
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Остановить задачу" }));
    expect(api.interrupt).toHaveBeenCalledWith("thread", "turn");
    expect(screen.getByRole("button", { name: "Включить режим планирования" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Включить командный режим" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Модель и уровень рассуждений" })).toBeDisabled();
  });

  it("stops a running task with Escape", async () => {
    const api = threadApi();
    mockThreadConnection(api, {
      ...summary,
      state: "running",
      currentTurnId: "turn",
    });
    renderThread();

    const textbox = screen.getByRole("textbox", { name: "Направить текущую задачу" });
    fireEvent.keyDown(textbox, { key: "Escape" });

    await waitFor(() => expect(api.interrupt).toHaveBeenCalledWith("thread", "turn"));
    expect(api.interrupt).toHaveBeenCalledTimes(1);
  });

  it("stops a Team orchestration while the parent is between turns", async () => {
    const api = threadApi();
    mockThreadConnection(api, {
      ...summary,
      state: "running",
      currentTurnId: null,
      settings: { ...summary.settings, collaborationMode: "team" },
    });
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Остановить задачу" }));

    await waitFor(() => expect(api.interrupt).toHaveBeenCalledWith("thread", undefined));
  });

  it("explains why a running Team orchestration cannot be disabled", async () => {
    const api = threadApi();
    const warning =
      "Нельзя выключить Team, пока субагенты работают или их результаты ещё не обработаны. Попросите главного агента завершить или отменить их.";
    api.updateThreadSettings.mockRejectedValueOnce(new Error(warning));
    mockThreadConnection(api, {
      ...summary,
      state: "running",
      currentTurnId: null,
      settings: { ...summary.settings, collaborationMode: "team" },
    });
    renderThread();

    const team = screen.getByRole("button", { name: "Выключить командный режим" });
    expect(team).toBeEnabled();
    expect(screen.getByRole("button", { name: "Включить режим планирования" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Модель и уровень рассуждений" })).toBeDisabled();

    fireEvent.click(team);

    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("thread", {
        collaborationMode: "default",
      }),
    );
    expect(await screen.findByText(warning)).toBeInTheDocument();
    expect(team).toHaveAttribute("aria-pressed", "true");
  });

  it("restores the complete draft and debounces rapid text into one latest local and server save", async () => {
    vi.useFakeTimers();
    try {
      const api = threadApi();
      const annotation = pendingAnnotation();
      mockThreadConnection(api, summary, {
        turns: [completedAgentTurn()],
        draft: {
          input: "Сохранённый текст",
          images: [
            {
              id: "draft-image",
              name: "draft.png",
              url: "data:image/png;base64,AA==",
            },
          ],
          goalMode: true,
          annotations: [annotation],
          updatedAt: 10,
        },
      });
      renderThread();

      const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
      expect(textbox).toHaveValue("Сохранённый текст");
      expect(screen.getByAltText("draft.png")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Выключить режим цели" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.getByRole("button", { name: "Аннотация 1" })).toBeInTheDocument();

      fireEvent.change(textbox, { target: { value: "О" } });
      fireEvent.change(textbox, { target: { value: "Обновлённый" } });
      fireEvent.change(textbox, { target: { value: "Обновлённый текст" } });
      expect(saveLocalDraft).not.toHaveBeenCalled();
      expect(api.updateThreadDraft).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(499));
      expect(saveLocalDraft).not.toHaveBeenCalled();
      expect(api.updateThreadDraft).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(saveLocalDraft).toHaveBeenCalledTimes(1);
      expect(saveLocalDraft).toHaveBeenCalledWith(
        api.settings,
        "thread",
        expect.objectContaining({
          input: "Обновлённый текст",
          images: [expect.objectContaining({ name: "draft.png" })],
          goalMode: true,
          annotations: [annotation],
        }),
        expect.any(Number),
      );
      expect(api.updateThreadDraft).toHaveBeenCalledTimes(1);
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          input: "Обновлённый текст",
          images: [expect.objectContaining({ name: "draft.png" })],
          goalMode: true,
          annotations: [annotation],
        }),
        { keepalive: false },
      );
      expect(saveLocalDraft.mock.invocationCallOrder[0]!).toBeLessThan(
        api.updateThreadDraft.mock.invocationCallOrder[0]!,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps completed agent and plan history memoized across input and unrelated state", () => {
    let agentTextReads = 0;
    let planTextReads = 0;
    const agentMessage: Parameters<typeof Activity>[0]["item"] = {
      ...completedAgentTurn().items[0]!,
      get text() {
        agentTextReads += 1;
        return "Старый ответ";
      },
    };
    const planMessage: Parameters<typeof Activity>[0]["item"] = {
      type: "plan",
      id: "stable-plan",
      status: "completed",
      get text() {
        planTextReads += 1;
        return "# Стабильный план";
      },
      images: [],
      timestamp: 2,
      phase: null,
    };
    mockThreadConnection(
      threadApi(),
      { ...summary, settings: { collaborationMode: "plan" } },
      {
        turns: [
          { ...completedAgentTurn(), id: "agent-turn", items: [agentMessage] },
          { ...completedAgentTurn(), id: "plan-turn", items: [planMessage] },
        ],
      },
    );
    const view = renderThread();
    const readsAfterInitialRender = { agent: agentTextReads, plan: planTextReads };

    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, {
      target: { value: "Новый черновик" },
    });
    expect({ agent: agentTextReads, plan: planTextReads }).toEqual(readsAfterInitialRender);

    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 100 },
    });
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);

    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    expect(textbox).toHaveValue("Новый черновик");
    expect({ agent: agentTextReads, plan: planTextReads }).toEqual(readsAfterInitialRender);
  });

  it("flushes the latest text immediately when the document becomes hidden", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    renderThread();
    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textbox, { target: { value: "Черновик" } });
    fireEvent.change(textbox, { target: { value: "Последний скрытый черновик" } });
    expect(saveLocalDraft).not.toHaveBeenCalled();
    expect(api.updateThreadDraft).not.toHaveBeenCalled();

    const previousVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(saveLocalDraft).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(api.updateThreadDraft).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({ input: "Последний скрытый черновик" }),
          { keepalive: true },
        ),
      );
    } finally {
      if (previousVisibility) {
        Object.defineProperty(document, "visibilityState", previousVisibility);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    }
  });

  it("coalesces draft revisions queued behind a slow save", async () => {
    const api = threadApi();
    const saves: Array<{
      draft: UpdateThreadDraftRequest;
      resolve(value: ThreadDraft | null): void;
    }> = [];
    api.updateThreadDraft.mockImplementation(
      (_id, draft) =>
        new Promise<ThreadDraft | null>((resolve) => {
          saves.push({ draft, resolve });
        }),
    );
    const context = mockThreadConnection(api, summary);
    renderThread();
    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textbox, { target: { value: "Первая версия" } });
    await new Promise((resolve) => window.setTimeout(resolve, 520));
    await waitFor(() => expect(saves).toHaveLength(1));

    fireEvent.change(textbox, { target: { value: "Вторая версия" } });
    await new Promise((resolve) => window.setTimeout(resolve, 520));
    fireEvent.change(textbox, { target: { value: "Последняя версия" } });
    await new Promise((resolve) => window.setTimeout(resolve, 520));
    expect(saves).toHaveLength(1);

    await act(async () => {
      saves[0]!.resolve({ ...saves[0]!.draft, updatedAt: 10 });
      await Promise.resolve();
    });
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves[1]!.draft.input).toBe("Последняя версия");
    expect(
      context.dispatch.mock.calls.some(
        ([action]) => action.type === "draft" && action.draft?.input === "Первая версия",
      ),
    ).toBe(false);

    await act(async () => {
      saves[1]!.resolve({ ...saves[1]!.draft, updatedAt: 20 });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(context.dispatch).toHaveBeenCalledWith({
        type: "draft",
        threadId: "thread",
        draft: expect.objectContaining({ input: "Последняя версия" }),
      }),
    );
    expect(saves).toHaveLength(2);
  });

  it("sends image-only messages, keeps attachments after errors, and clears them after success", async () => {
    const api = threadApi();
    api.startTurn
      .mockRejectedValueOnce(new Error("Сеть недоступна"))
      .mockResolvedValueOnce({ turnId: "turn" });
    mockThreadConnection(api, summary);
    const view = renderThread();
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(fileInput, {
      target: { files: [new File(["image"], "screen.png", { type: "image/png" })] },
    });
    expect(await screen.findByAltText("screen.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    expect(await screen.findByText("Сеть недоступна")).toBeInTheDocument();
    expect(screen.getByAltText("screen.png")).toBeInTheDocument();
    expect(api.startTurn.mock.calls[0]?.[1]).toMatchObject({
      input: "",
      images: [expect.stringMatching(/^data:image\/png;base64,/)],
    });

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(screen.queryByAltText("screen.png")).toBeNull());
  });

  it("uploads and sends a file-only message", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    const view = renderThread();
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(fileInput, {
      target: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] },
    });

    expect(
      await screen.findByRole("button", { name: "Удалить файл notes.txt" }),
    ).toBeInTheDocument();
    expect(api.uploadAttachment).toHaveBeenCalledWith("thread", expect.any(File));
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          input: "",
          files: [expect.objectContaining({ name: "notes.txt", path: "/attachments/notes.txt" })],
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Удалить файл notes.txt" })).toBeNull(),
    );
  });

  it("does not roll back a delivered message when local draft cleanup rejects", async () => {
    deleteLocalDraft.mockRejectedValueOnce(new Error("IndexedDB недоступен"));
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    renderThread();
    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Уже доставлено" } });

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() => expect(api.startTurn).toHaveBeenCalledOnce());
    await waitFor(() => expect(textbox).toHaveValue(""));
    expect(screen.queryByText("IndexedDB недоступен")).not.toBeInTheDocument();
    expect(context.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: "optimistic.remove",
      }),
    );
  });

  it("keeps task settings in the composer without permission controls", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    renderThread();

    expect(
      screen.queryByRole("combobox", { name: "Уровень подтверждений" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Модель и уровень рассуждений" }));
    const modelDialog = screen.getByRole("dialog", { name: "Настройки модели" });
    expect(within(modelDialog).getByRole("radiogroup", { name: "Модель" })).toBeInTheDocument();
    expect(
      within(modelDialog).getByRole("radiogroup", { name: "Уровень рассуждений" }),
    ).toBeInTheDocument();
    fireEvent.click(within(modelDialog).getByRole("button", { name: "Закрыть" }));
    expect(
      screen.queryByRole("combobox", { name: "Проверка подтверждений" }),
    ).not.toBeInTheDocument();
    const plan = screen.getByRole("button", { name: "Включить режим планирования" });
    expect(plan).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(plan);
    await waitFor(() =>
      expect(api.updateThreadSettings).toHaveBeenCalledWith("thread", {
        collaborationMode: "plan",
      }),
    );
  });

  it.each(["saved", "failed"])(
    "blocks message dispatch until a model change is settled: %s",
    async (outcome) => {
      const api = threadApi();
      const context = mockThreadConnection(api, summary, {
        queuedMessages: [
          { id: "queued", threadId: "thread", text: "В очереди", createdAt: 1, status: "queued" },
        ],
      });
      context.state.snapshot.models.push({
        ...context.state.snapshot.models[0]!,
        id: "gpt-6-astra",
        displayName: "6astra",
        isDefault: false,
      });
      let resolveSettings!: (thread: ThreadSummary) => void;
      let rejectSettings!: (error: Error) => void;
      api.updateThreadSettings.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveSettings = resolve;
            rejectSettings = reject;
          }),
      );
      renderThread();
      expect(screen.getByRole("button", { name: "Отправить сейчас" })).toBeEnabled();
      const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.change(textbox, { target: { value: "Первое сообщение" } });
      fireEvent.click(screen.getByRole("button", { name: "Модель и уровень рассуждений" }));
      fireEvent.click(screen.getByRole("radio", { name: "6astra" }));
      expect(api.updateThreadSettings).toHaveBeenCalledWith("thread", { model: "gpt-6-astra" });
      fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));

      expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Отправить сейчас" })).not.toBeInTheDocument();
      fireEvent.keyDown(textbox, { key: "Enter" });
      fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
      expect(context.sendReliable).not.toHaveBeenCalled();
      expect(textbox).toHaveValue("Первое сообщение");

      const configured = { ...summary, settings: { ...summary.settings, model: "gpt-6-astra" } };
      await act(async () => {
        if (outcome === "saved") resolveSettings(configured);
        else rejectSettings(new Error("Модель недоступна"));
      });
      expect(context.sendReliable).not.toHaveBeenCalled();
      expect(textbox).toHaveValue("Первое сообщение");
      if (outcome === "failed") {
        expect(screen.getByText("Модель недоступна")).toBeInTheDocument();
        return;
      }
      expect(context.dispatch).toHaveBeenCalledWith({ type: "thread", thread: configured });
      expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Отправить сейчас" })).toBeEnabled();
      fireEvent.keyDown(textbox, { key: "Enter" });
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    },
  );

  it("shows native goal state and exposes pause and clear actions", async () => {
    const api = threadApi();
    api.updateGoal.mockResolvedValue({
      threadId: "thread",
      objective: "Завершить интерфейс",
      status: "paused",
      tokenBudget: null,
      tokensUsed: 120,
      timeUsedSeconds: 15,
      createdAt: 1,
      updatedAt: 2,
    });
    const context = mockThreadConnection(api, summary);
    Object.assign(context.state, {
      goals: {
        thread: {
          threadId: "thread",
          objective: "Завершить интерфейс",
          status: "active",
          tokenBudget: null,
          tokensUsed: 120,
          timeUsedSeconds: 15,
          createdAt: 1,
          updatedAt: 2,
        },
      },
    });
    renderThread();

    const goalControl = screen.getByLabelText("Управление целью");
    expect(goalControl.querySelector("span")).toBeNull();
    expect(goalControl.querySelectorAll("svg")).toHaveLength(1);
    fireEvent.click(goalControl);
    expect(screen.getByText("Завершить интерфейс")).toBeInTheDocument();
    expect(screen.getByText(/120 токенов/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Включить режим планирования" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Пауза" }));
    await waitFor(() =>
      expect(api.updateGoal).toHaveBeenCalledWith("thread", { status: "paused" }),
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Очистить" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Очистить" }));
    await waitFor(() => expect(api.clearGoal).toHaveBeenCalledWith("thread"));
  });

  it("submits on Enter, keeps Shift+Enter for a newline, and ignores IME composition", async () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Сообщение" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(api.startTurn).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "Сообщение", clientMessageId: expect.any(String) }),
      ),
    );
    expect(api.sendQueuedNow).not.toHaveBeenCalled();
  });

  it("keeps the composer text until reliable delivery has a durable owner", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    let commit: (() => void) | undefined;
    let resolveDelivery: ((delivery: "delivered") => void) | undefined;
    context.sendReliable.mockImplementation(
      (_threadId, _body, onCommitted?: () => void) =>
        new Promise<"delivered">((resolve) => {
          commit = onCommitted;
          resolveDelivery = resolve;
        }),
    );
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Сначала сохрани" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("Сначала сохрани");
    expect(context.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "optimistic.add" }),
    );

    act(() => commit?.());

    expect(textarea).toHaveValue("");
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "optimistic.add",
      message: expect.objectContaining({ text: "Сначала сохрани" }),
    });

    await act(async () => resolveDelivery?.("delivered"));
  });

  it("strips submitted text, pastes and annotations while keeping a character typed before durable commit", async () => {
    const api = threadApi();
    const pasteBlocks = [{ id: "log", text: "# Log\n42" }];
    const inlinePastes = [{ id: "short", start: 0, end: 6 }];
    const annotation = pendingAnnotation();
    const context = mockThreadConnection(api, summary, {
      turns: [completedAgentTurn()],
      draft: {
        input: "помоги пожалуйста",
        inlinePastes,
        pasteBlocks,
        images: [],
        goalMode: false,
        annotations: [annotation],
        updatedAt: 10,
      },
    });
    let commit: (() => void) | undefined;
    let resolveDelivery: ((delivery: "delivered") => void) | undefined;
    context.sendReliable.mockImplementation(
      (_threadId, _body, onCommitted?: () => void) =>
        new Promise<"delivered">((resolve) => {
          commit = onCommitted;
          resolveDelivery = resolve;
        }),
    );
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    expect(document.querySelectorAll(".composer .paste-blocks .paste-card")).toHaveLength(1);

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("помоги пожалуйста");

    fireEvent.change(textarea, { target: { value: "помоги пожалуйстав" } });
    expect(textarea).toHaveValue("помоги пожалуйстав");

    act(() => commit?.());

    expect(textarea).toHaveValue("в");
    expect(document.querySelectorAll(".composer .paste-blocks .paste-card")).toHaveLength(0);
    expect(document.querySelector(".composer mark")).toBeNull();
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "optimistic.add",
      message: expect.objectContaining({
        text: expect.stringContaining("помоги пожалуйста"),
        pasteBlocks,
      }),
    });

    await act(async () => resolveDelivery?.("delivered"));
    expect(textarea).toHaveValue("в");
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "в", images: [], annotations: [] }),
        expect.anything(),
      ),
    );
  });

  it("restores draft accurately after a pre-commit keystroke when delivery fails before or after commit", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    let rejectFirst: ((error: Error) => void) | undefined;
    let commitSecond: (() => void) | undefined;
    let rejectSecond: ((error: Error) => void) | undefined;
    context.sendReliable
      .mockImplementationOnce(
        () =>
          new Promise<"delivered">((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        (_threadId, _body, onCommitted?: () => void) =>
          new Promise<"delivered">((_resolve, reject) => {
            commitSecond = onCommitted;
            rejectSecond = reject;
          }),
      );
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "помоги пожалуйста" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledTimes(1));
    fireEvent.change(textarea, { target: { value: "помоги пожалуйстав" } });

    await act(async () => rejectFirst?.(new Error("Rejected before commit")));
    await screen.findByText("Rejected before commit");
    expect(textarea).toHaveValue("помоги пожалуйстав");

    fireEvent.change(textarea, { target: { value: "помоги пожалуйста" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledTimes(2));
    fireEvent.change(textarea, { target: { value: "помоги пожалуйстав" } });
    act(() => commitSecond?.());
    expect(textarea).toHaveValue("в");

    await act(async () => rejectSecond?.(new Error("Rejected after commit")));
    await screen.findByText("Rejected after commit");
    expect(textarea).toHaveValue("помоги пожалуйста\n\nв");
  });

  it("commits an existing-chat send immediately without waiting for in-flight PUT /draft and cleans up late server draft", async () => {
    const api = threadApi();
    let resolveInFlightDraft!: (value: ThreadDraft | null) => void;
    api.updateThreadDraft
      .mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolveInFlightDraft = resolve;
          }),
      )
      .mockResolvedValue(null);
    let resolveDelivery!: (value: "delivered") => void;
    const context = mockThreadConnection(api, summary);
    context.sendReliable.mockImplementation((_threadId, _body, onCommitted?: () => void) => {
      onCommitted?.();
      return new Promise<"delivered">((resolve) => {
        resolveDelivery = resolve;
      });
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Отправить мгновенно" } });
    // Blur starts an in-flight PUT /threads/:id/draft right before clicking Send.
    fireEvent.blur(textarea);
    await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    // Optimistic message appears and composer clears immediately without awaiting PUT /draft.
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("");
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "optimistic.add",
      message: expect.objectContaining({ text: "Отправить мгновенно" }),
    });

    await act(async () => resolveDelivery("delivered"));
    expect(textarea).toHaveValue("");

    // Late resolution of the superseded PUT /draft must neither repopulate the composer
    // nor leave a stale draft on the server.
    await act(async () => {
      resolveInFlightDraft({
        input: "Отправить мгновенно",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 200,
      });
      await Promise.resolve();
    });
    expect(textarea).toHaveValue("");
    expect(
      context.dispatch.mock.calls.some(
        ([action]) => action.type === "draft" && action.draft?.input === "Отправить мгновенно",
      ),
    ).toBe(false);
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "", images: [], goalMode: false, annotations: [] }),
        { expectedUpdatedAt: 200 },
      ),
    );
  });

  it("does not wipe a newer draft when an older in-flight PUT /draft resolves after send", async () => {
    const api = threadApi();
    let resolveInFlightDraft!: (value: ThreadDraft | null) => void;
    api.updateThreadDraft
      .mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolveInFlightDraft = resolve;
          }),
      )
      .mockImplementation(async (_id, draft) => ({ ...draft, updatedAt: 300 }));
    const context = mockThreadConnection(api, summary);
    context.sendReliable.mockImplementation(async (_threadId, _body, onCommitted?: () => void) => {
      onCommitted?.();
      return "delivered";
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Первое сообщение" } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(textarea).toHaveValue(""));

    // User immediately starts typing the next message while old PUT /draft is still in flight.
    fireEvent.change(textarea, { target: { value: "Новое следующее сообщение" } });

    await act(async () => {
      resolveInFlightDraft({
        input: "Первое сообщение",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 200,
      });
      await Promise.resolve();
    });

    expect(textarea).toHaveValue("Новое следующее сообщение");
    expect(
      api.updateThreadDraft.mock.calls.some(
        ([, draft, options]) => draft?.input === "" && options?.expectedUpdatedAt === 200,
      ),
    ).toBe(false);
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "Новое следующее сообщение" }),
        { keepalive: false },
      ),
    );
  });

  it("clears a stale server draft when an in-flight PUT /draft resolves while sendReliable is still pending", async () => {
    const api = threadApi();
    let resolveInFlightDraft!: (value: ThreadDraft | null) => void;
    api.updateThreadDraft
      .mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolveInFlightDraft = resolve;
          }),
      )
      .mockResolvedValue(null);
    let resolveDelivery!: (value: "delivered") => void;
    const context = mockThreadConnection(api, summary);
    context.sendReliable.mockImplementation((_threadId, _body, onCommitted?: () => void) => {
      onCommitted?.();
      return new Promise<"delivered">((resolve) => {
        resolveDelivery = resolve;
      });
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Текст до доставки" } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("");

    // In-flight PUT /draft resolves BEFORE sendReliable finishes: must wait for send acceptance
    // before clearing, and must not restore the text.
    await act(async () => {
      resolveInFlightDraft({
        input: "Текст до доставки",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 250,
      });
      await Promise.resolve();
    });
    expect(textarea).toHaveValue("");
    expect(api.updateThreadDraft).toHaveBeenCalledTimes(1);

    await act(async () => resolveDelivery("delivered"));
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "", images: [], goalMode: false, annotations: [] }),
        { expectedUpdatedAt: 250 },
      ),
    );
  });

  it("passes the server draftUpdatedAt from an earlier PUT(R1) when R2 is typed during flight and sent immediately (BUG #1)", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      let resolvePutR1!: (value: ThreadDraft | null) => void;
      api.updateThreadDraft.mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolvePutR1 = resolve;
          }),
      );
      let serverDraft: ThreadDraft | null = null;
      const other = { ...summary, id: "other", title: "Другая задача" };
      const context = mockThreadConnection(api, summary);
      const details = context.state.details as Record<string, ThreadDetail>;
      context.state.snapshot.threads = [summary, other];
      details.other = {
        summary: other,
        turns: [],
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: null,
      };
      context.sendReliable.mockImplementation(async (_threadId, body, onCommitted?: () => void) => {
        onCommitted?.();
        if (serverDraft && body.draftUpdatedAt === serverDraft.updatedAt) {
          serverDraft = null;
          details.thread = { ...details.thread!, draft: null };
        }
        return "delivered";
      });
      render(voiceThreadRoute());
      const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

      // R1 starts PUT /threads/:id/draft via blur.
      fireEvent.change(textarea, { target: { value: "Длинное сообщение без" } });
      fireEvent.blur(textarea);
      await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledTimes(1));

      // While PUT(R1) is in flight, user finishes typing the last 3 words (R2).
      fireEvent.change(textarea, {
        target: { value: "Длинное сообщение без последних трёх слов" },
      });

      // PUT(R1) resolves BEFORE user clicks Send.
      serverDraft = {
        input: "Длинное сообщение без",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 420,
      };
      details.thread = { ...details.thread!, draft: serverDraft };
      await act(async () => {
        resolvePutR1(serverDraft);
        await Promise.resolve();
      });

      // User clicks Send immediately: POST /queue must carry draftUpdatedAt=420 (not null).
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
      expect(context.sendReliable.mock.calls[0]?.[1]).toMatchObject({
        input: "Длинное сообщение без последних трёх слов",
        draftUpdatedAt: 420,
      });
      expect(serverDraft).toBeNull();
      expect(textarea).toHaveValue("");

      // Switch to another thread and return: composer remains empty.
      fireEvent.click(screen.getByRole("link", { name: "Открыть B" }));
      await screen.findByRole("heading", { name: "Другая задача" });
      fireEvent.click(screen.getByRole("link", { name: "Открыть A" }));
      await screen.findByRole("heading", { name: summary.title });
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("deletes a superseded in-flight saveLocalDraft even while sendReliable is still active (BUG #3a)", async () => {
    const api = threadApi();
    let resolveLocalSave!: () => void;
    saveLocalDraft.mockImplementationOnce(
      (_settings, threadId, value, updatedAt) =>
        new Promise((resolve) => {
          resolveLocalSave = () =>
            resolve({ key: "k", connectionKey: "c", threadId, value, updatedAt });
        }),
    );
    let resolveDelivery!: (value: "delivered") => void;
    const context = mockThreadConnection(api, summary);
    context.sendReliable.mockImplementation((_threadId, _body, onCommitted?: () => void) => {
      onCommitted?.();
      return new Promise<"delivered">((resolve) => {
        resolveDelivery = resolve;
      });
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Префикс до отправки" } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(saveLocalDraft).toHaveBeenCalledTimes(1));

    fireEvent.change(textarea, { target: { value: "Префикс до отправки полный" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("");

    // saveLocalDraft finishes while sendReliable is still pending (activeThreadSends > 0):
    // superseded local draft must be deleted immediately and must never call PUT /draft.
    await act(async () => {
      resolveLocalSave();
      await Promise.resolve();
    });
    await waitFor(() => expect(deleteLocalDraft).toHaveBeenCalledWith(api.settings, "thread"));
    expect(api.updateThreadDraft).not.toHaveBeenCalled();

    await act(async () => resolveDelivery("delivered"));
  });

  it("keeps composer empty when switching away and back while stale server draft cleanup is still pending (BUG #3b)", async () => {
    const api = threadApi();
    let resolvePutR1!: (value: ThreadDraft | null) => void;
    let resolveClearPut!: (value: ThreadDraft | null) => void;
    api.updateThreadDraft
      .mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolvePutR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ThreadDraft | null>((resolve) => {
            resolveClearPut = resolve;
          }),
      );
    const other = { ...summary, id: "other", title: "Другая задача" };
    const context = mockThreadConnection(api, summary);
    const details = context.state.details as Record<string, ThreadDetail>;
    context.state.snapshot.threads = [summary, other];
    details.other = {
      summary: other,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: null,
    };
    context.sendReliable.mockImplementation(async (_threadId, _body, onCommitted?: () => void) => {
      onCommitted?.();
      return "delivered";
    });
    render(voiceThreadRoute());
    const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textarea, { target: { value: "Устаревший префикс" } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledTimes(1));

    fireEvent.change(textarea, { target: { value: "Устаревший префикс и финал" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("");

    const staleDraft: ThreadDraft = {
      input: "Устаревший префикс",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 515,
    };
    // Late PUT(R1) resolves on the server and triggers pending clearStaleServerDraft (expectedUpdatedAt: 515).
    details.thread = { ...details.thread!, draft: staleDraft };
    await act(async () => {
      resolvePutR1(staleDraft);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(api.updateThreadDraft).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: "" }),
        { expectedUpdatedAt: 515 },
      ),
    );

    // Switch to another thread and immediately come back before clearStaleServerDraft resolves:
    // detail.draft still carries updatedAt=515, but composer must remain empty.
    fireEvent.click(screen.getByRole("link", { name: "Открыть B" }));
    await screen.findByRole("heading", { name: "Другая задача" });
    fireEvent.click(screen.getByRole("link", { name: "Открыть A" }));
    await screen.findByRole("heading", { name: summary.title });
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
    expect(api.updateThreadDraft).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveClearPut(null);
      await Promise.resolve();
    });
  });

  it("seeds savedDraftUpdatedAtRef when detail arrives after the user already started typing (BUG #3c)", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      const context = mockThreadConnection(api, summary);
      // Initially detail has not arrived yet.
      delete (context.state.details as Record<string, ThreadDetail | undefined>).thread;
      context.sendReliable.mockImplementation(
        async (_threadId, _body, onCommitted?: () => void) => {
          onCommitted?.();
          return "delivered";
        },
      );
      const view = render(threadRoute());
      const textarea = screen.getByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.change(textarea, { target: { value: "Напечатал до загрузки detail" } });

      // Detail arrives with a previously saved server draft (updatedAt: 77).
      (context.state.details as Record<string, ThreadDetail>).thread = {
        summary,
        turns: [],
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: {
          input: "Старый черновик на сервере",
          images: [],
          goalMode: false,
          annotations: [],
          updatedAt: 77,
        },
      };
      view.rerender(threadRoute());

      // Local input is preserved, and sending passes draftUpdatedAt=77 so the server clears the old draft.
      expect(textarea).toHaveValue("Напечатал до загрузки detail");
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
      expect(context.sendReliable.mock.calls[0]?.[1]).toMatchObject({
        input: "Напечатал до загрузки detail",
        draftUpdatedAt: 77,
      });
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it.each([
    { modifier: "Meta", keys: { metaKey: true } },
    { modifier: "Control", keys: { ctrlKey: true } },
  ])("sends the new message immediately with $modifier+Enter", async ({ keys }) => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running, {
      queuedMessages: [
        {
          id: "older-message",
          threadId: "thread",
          text: "Старое сообщение",
          createdAt: 1,
          status: "queued",
        },
      ],
    });
    context.sendReliable.mockImplementation(async (threadId, body) => {
      await api.enqueue(threadId, body);
      return "delivered";
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.change(textarea, { target: { value: "Сразу" } });
    fireEvent.keyDown(textarea, { key: "Enter", ...keys });

    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledOnce());
    const clientMessageId = api.enqueue.mock.calls[0]?.[1].clientMessageId;
    expect(clientMessageId).toEqual(expect.any(String));
    expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", clientMessageId);
    expect(api.sendQueuedNow).not.toHaveBeenCalledWith("thread", "older-message");
  });

  it("sends queued messages oldest first with modifier Enter when the composer is empty", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const first = {
      id: "first-message",
      threadId: "thread",
      text: "Первое",
      createdAt: 1,
      status: "queued" as const,
    };
    const second = {
      id: "second-message",
      threadId: "thread",
      text: "Второе",
      createdAt: 2,
      status: "queued" as const,
    };
    const context = mockThreadConnection(api, running, { queuedMessages: [first, second] });
    const view = renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", first.id));
    expect(api.enqueue).not.toHaveBeenCalled();

    context.state.details.thread.queuedMessages = [second];
    view.rerender(threadRoute());
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledTimes(2));
    expect(api.sendQueuedNow.mock.calls).toEqual([
      ["thread", first.id],
      ["thread", second.id],
    ]);
  });

  it("does not skip a dispatching message at the head of the queue", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      queuedMessages: [
        {
          id: "first-message",
          threadId: "thread",
          text: "Первое",
          createdAt: 1,
          status: "dispatching",
        },
        {
          id: "second-message",
          threadId: "thread",
          text: "Второе",
          createdAt: 2,
          status: "queued",
        },
      ],
    });
    renderThread();

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Направить текущую задачу" }), {
      key: "Enter",
      metaKey: true,
    });

    expect(api.sendQueuedNow).not.toHaveBeenCalled();
  });

  it("keeps an accepted immediate message queued when send-now fails", async () => {
    const api = threadApi();
    api.sendQueuedNow.mockRejectedValueOnce(new Error("offline"));
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    context.sendReliable.mockImplementation(async (threadId, body) => {
      await api.enqueue(threadId, body);
      return "delivered";
    });
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.change(textarea, { target: { value: "Сразу" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    expect(
      await screen.findByText("Не удалось отправить сразу — сообщение осталось в очереди"),
    ).toBeInTheDocument();
    expect(textarea).toHaveValue("");
    expect(context.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "optimistic.remove" }),
    );
  });

  it("does not request send-now while reliable delivery is pending", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    context.sendReliable.mockResolvedValueOnce("pending");
    renderThread();
    const textarea = screen.getByRole("textbox", { name: "Направить текущую задачу" });

    fireEvent.change(textarea, { target: { value: "После подключения" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
    expect(api.sendQueuedNow).not.toHaveBeenCalled();
  });

  it("focuses the composer only when navigation marks the session as newly created", () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    const view = renderThread({ focusComposer: true });
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveFocus();

    view.unmount();
    renderThread();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).not.toHaveFocus();
  });

  it.each([
    ["default", "Да, реализуй этот план"],
    ["goal", "Запустить в режиме цели"],
    ["team", "Запустить в режиме оркестратора"],
  ] as const)(
    "durably submits a completed plan in %s mode without a settings request",
    async (mode, label) => {
      const api = threadApi();
      const context = mockThreadConnection(
        api,
        {
          ...summary,
          settings: { collaborationMode: "plan" },
        },
        completedPlanDetail(),
      );
      renderThread();
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() =>
        expect(context.sendReliable).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({
            planImplementationMode: mode,
            clientMessageId: expect.any(String),
            ...(mode === "goal" ? { goal: true } : {}),
          }),
          expect.any(Function),
        ),
      );
      expect(api.updateThreadSettings).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /Отклонить/ })).not.toBeInTheDocument();
    },
  );

  it.each(["plan", "default"] as const)(
    "dismisses a plan in %s mode and keeps implementation and finish actions",
    async (mode) => {
      const api = threadApi();
      const pending = {
        ...summary,
        state: "needsAttention" as const,
        awaitingPlanResponse: true,
        settings: { collaborationMode: mode },
      };
      const dismissed = {
        ...pending,
        state: "completed" as const,
        unread: true,
        awaitingPlanResponse: false,
        dismissedPlanTurnId: "plan-turn",
      };
      let resolve!: (thread: ThreadSummary) => void;
      api.dismissPlan.mockReturnValueOnce(
        new Promise<ThreadSummary>((done) => {
          resolve = done;
        }),
      );
      const context = mockThreadConnection(api, pending, completedPlanDetail());
      const view = renderThread();
      const button = screen.getByRole("button", { name: "Отказаться от плана" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(api.dismissPlan).toHaveBeenCalledExactlyOnceWith("thread", {
        turnId: "plan-turn",
        observedUpdatedAt: summary.updatedAt,
      });
      expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Да, реализуй этот план" }));
      await act(async () => resolve(dismissed));
      expect(context.dispatch).toHaveBeenCalledWith({ type: "thread", thread: dismissed });
      expect(context.sendReliable).not.toHaveBeenCalled();
      expect(api.updateThreadSettings).not.toHaveBeenCalled();
      expect(api.markRead).not.toHaveBeenCalled();
      context.state.snapshot.threads = [dismissed];
      context.state.details.thread.summary = dismissed;
      view.rerender(threadRoute());
      expect(screen.queryByRole("button", { name: "Отказаться от плана" })).toBeNull();
      expect(screen.getByText("Сделать")).toBeInTheDocument();
      for (const name of [
        "Да, реализуй этот план",
        "Запустить в режиме цели",
        "Запустить в режиме оркестратора",
      ]) {
        expect(screen.getByRole("button", { name })).toBeEnabled();
      }
      fireEvent.click(screen.getByRole("button", { name: "Закончить" }));
      await waitFor(() => expect(api.markRead).toHaveBeenCalled());
    },
  );

  it("allows dismissal with an unsent draft and plan annotations, retaining both on failure and success", async () => {
    const api = threadApi();
    api.dismissPlan.mockRejectedValueOnce(new Error("Не удалось отказаться от плана"));
    const pending = {
      ...summary,
      state: "needsAttention" as const,
      awaitingPlanResponse: true,
      settings: { collaborationMode: "plan" as const },
    };
    api.dismissPlan.mockResolvedValueOnce({
      ...pending,
      state: "completed",
      awaitingPlanResponse: false,
      dismissedPlanTurnId: "plan-turn",
    });
    const annotation = pendingAnnotation({
      messageId: "plan",
      source: "plan",
      quote: "Сделать",
      startOffset: 8,
      endOffset: 15,
    });
    const context = mockThreadConnection(api, pending, {
      ...completedPlanDetail(),
      draft: {
        input: "Позже обсудим",
        images: [],
        annotations: [annotation],
        goalMode: false,
        updatedAt: 1,
      },
    });
    renderThread();
    const input = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Отказаться от плана" }));
    await screen.findByText("Не удалось отказаться от плана");
    expect(input).toHaveValue("Позже обсудим");
    expect(screen.getByRole("button", { name: "Отказаться от плана" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Отказаться от плана" }));
    await waitFor(() =>
      expect(context.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "thread" })),
    );
    expect(input).toHaveValue("Позже обсудим");
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    expect(context.sendReliable).not.toHaveBeenCalled();
  });

  it("restores plan actions after a previous client changed mode without delivering acceptance", () => {
    mockThreadConnection(
      threadApi(),
      {
        ...summary,
        state: "needsAttention",
        awaitingPlanResponse: true,
        settings: { collaborationMode: "default" },
      },
      completedPlanDetail(),
    );
    renderThread();
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeEnabled();
  });

  it("keeps the latest plan in chronological order when switching out of Plan mode", () => {
    const planThread = { ...summary, settings: { collaborationMode: "plan" as const } };
    const planTurn = completedPlanDetail().turns![0]!;
    const context = mockThreadConnection(threadApi(), planThread, {
      turns: [{ ...planTurn, items: [...planTurn.items, ...completedAgentTurn().items] }],
    });
    const view = renderThread();
    const plan = screen.getByText("Сделать").closest("article")!;
    const tail = plan.closest(".latest-plan")!;
    expect(tail.closest("[data-turn-id]")).toHaveAttribute("data-turn-id", "plan-turn");
    expect(screen.getAllByText("Сделать")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeEnabled();
    expect(
      plan.compareDocumentPosition(screen.getByText("Готовый фрагмент ответа")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    context.state.snapshot.threads = [summary];
    context.state.details.thread = { ...context.state.details.thread, summary };
    view.rerender(threadRoute());

    expect(screen.queryByRole("button", { name: "Да, реализуй этот план" })).toBeNull();
    expect(screen.getByText("Сделать").closest("article")).toBe(plan);
    expect(screen.getByText("Сделать").closest("[data-turn-id]")).toHaveAttribute(
      "data-turn-id",
      "plan-turn",
    );
    expect(
      screen
        .getByText("Сделать")
        .compareDocumentPosition(screen.getByText("Готовый фрагмент ответа")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps an old plan above its clarification and blocks all implementation choices", () => {
    const api = threadApi();
    const planThread = { ...summary, settings: { collaborationMode: "plan" as const } };
    const planTurn = completedPlanDetail().turns![0]!;
    const clarification: ActivityItem = {
      type: "userMessage",
      id: "clarification",
      status: "completed",
      text: "Добавь прогрев соединений",
      images: [],
      timestamp: 3,
      phase: null,
    };
    const followup = {
      ...completedAgentTurn(),
      items: [clarification, ...completedAgentTurn().items],
    };
    const context = mockThreadConnection(api, planThread, { turns: [planTurn, followup] });
    const view = renderThread();

    const tail = screen.getByText("Сделать").closest(".latest-plan")!;
    expect(tail.closest("[data-turn-id]")).toHaveAttribute("data-turn-id", "plan-turn");
    expect(
      tail.compareDocumentPosition(screen.getByText(clarification.text)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("План ещё не обновлён после уточнений")).toBeVisible();
    for (const button of tail.querySelectorAll(".implement-plan")) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
    expect(api.startTurn).not.toHaveBeenCalled();

    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        planTurn,
        {
          ...followup,
          items: [
            ...followup.items,
            { ...planTurn.items[0]!, id: "revised-plan", text: "План с прогревом соединений" },
          ],
        },
      ],
    };
    view.rerender(threadRoute());

    expect(screen.queryByText("План ещё не обновлён после уточнений")).toBeNull();
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeEnabled();
    expect(screen.getByText("Сделать").closest(".latest-plan")).toBeNull();
    expect(screen.getAllByText("План с прогревом соединений")).toHaveLength(1);
    const revisedTail = screen.getByText("План с прогревом соединений").closest(".latest-plan")!;
    expect(revisedTail.closest("[data-turn-id]")).toHaveAttribute("data-turn-id", followup.id);
    expect(
      screen.getByText(clarification.text).compareDocumentPosition(revisedTail) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Да, реализуй этот план" })).toHaveLength(1);

    view.unmount();
    renderThread();
    expect(screen.getByText("План с прогревом соединений").closest(".latest-plan")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeEnabled();
  });

  it.each(["detached", "same-turn", "queue"] as const)(
    "keeps a %s optimistic clarification below the plan through server confirmation",
    (destination) => {
      const planTurn = completedPlanDetail().turns![0]!;
      const planThread = {
        ...summary,
        settings: { collaborationMode: "plan" as const },
        ...(destination === "same-turn"
          ? { currentTurnId: planTurn.id, state: "running" as const }
          : {}),
      };
      const context = mockThreadConnection(threadApi(), planThread, { turns: [planTurn] });
      const view = renderThread();
      const originalPlan = screen.getByText("Сделать").closest("article")!;
      const message = {
        id: "clarification",
        threadId: "thread",
        text: "Уточнение после плана",
        images: [],
        createdAt: 3,
        destination: destination === "queue" ? ("queue" as const) : ("turn" as const),
        turnId: destination === "same-turn" ? planTurn.id : null,
      };
      context.state.optimisticMessages.thread = [message];
      view.rerender(threadRoute());

      const clarification = screen.getByText(message.text);
      expect(
        originalPlan.compareDocumentPosition(clarification) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
      if (destination === "same-turn") {
        const pending = clarification.closest<HTMLElement>(".turn-pending-messages")!;
        expect(Number(pending.style.gridRow)).toBeGreaterThan(
          Number(originalPlan.parentElement!.style.gridRow),
        );
      }

      context.state.optimisticMessages.thread = [];
      const reply: ActivityItem = {
        type: "userMessage",
        id: message.id,
        text: message.text,
        status: "completed",
        timestamp: 3,
        images: [],
        phase: null,
      };
      context.state.details.thread = {
        ...context.state.details.thread,
        turns:
          destination === "same-turn"
            ? [{ ...planTurn, items: [...planTurn.items, reply] }]
            : [
                planTurn,
                { ...completedAgentTurn(), items: [reply, ...completedAgentTurn().items] },
              ],
      };
      view.rerender(threadRoute());
      expect(screen.getByText("Сделать").closest("article")).toBe(originalPlan);
      expect(screen.getAllByText(message.text)).toHaveLength(1);
      expect(
        originalPlan.compareDocumentPosition(screen.getByText(message.text)) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    },
  );

  it.each(["userMessage", "userInputResponse"] as const)(
    "blocks a plan followed by a %s in the same turn",
    (type) => {
      const planThread = { ...summary, settings: { collaborationMode: "plan" as const } };
      const planTurn = completedPlanDetail().turns![0]!;
      const reply: ActivityItem =
        type === "userMessage"
          ? {
              type,
              id: "reply",
              status: "completed",
              text: "Используем два прокси",
              images: [],
              timestamp: 3,
              phase: null,
            }
          : {
              type,
              id: "reply",
              status: "completed",
              timestamp: 3,
              afterItemId: "plan",
              entries: [{ header: "Прокси", question: "Сколько?", answers: ["Два"] }],
            };
      mockThreadConnection(threadApi(), planThread, {
        turns: [{ ...planTurn, items: [...planTurn.items, reply, ...completedAgentTurn().items] }],
      });
      renderThread();

      expect(screen.getByText("План ещё не обновлён после уточнений")).toBeVisible();
      expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
      expect(
        screen
          .getByText("Сделать")
          .compareDocumentPosition(
            screen.getByText(type === "userMessage" ? "Используем два прокси" : "Два"),
          ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    },
  );

  it("keeps a streaming plan in its turn and enables it only after successful completion", () => {
    const planTurn = completedPlanDetail().turns![0]!;
    const planThread = { ...summary, settings: { collaborationMode: "plan" as const } };
    const running = { ...planThread, state: "running" as const, currentTurnId: planTurn.id };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          ...planTurn,
          status: "inProgress",
          items: [{ ...planTurn.items[0]!, status: "inProgress" }],
        },
      ],
    });
    const view = renderThread();
    expect(screen.getByText("Сделать").closest(".latest-plan")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();

    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [{ ...planTurn, status: "inProgress" }],
    };
    view.rerender(threadRoute());
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();

    context.state.snapshot.threads = [planThread];
    context.state.details.thread = {
      ...context.state.details.thread,
      summary: planThread,
      turns: [planTurn],
    };
    view.rerender(threadRoute());
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeEnabled();
  });

  it.each(["interrupted", "failed"] as const)("does not accept a plan from a %s turn", (status) => {
    const planThread = {
      ...summary,
      state: status,
      settings: { collaborationMode: "plan" as const },
    };
    const planTurn = completedPlanDetail().turns![0]!;
    mockThreadConnection(threadApi(), planThread, { turns: [{ ...planTurn, status }] });
    renderThread();

    expect(screen.getByText("План не завершён")).toBeVisible();
    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Запустить в режиме цели" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Запустить в режиме оркестратора" })).toBeDisabled();
  });

  it.each(["userInput", "fileChangeApproval"] as const)(
    "explains a plan blocked by %s and enables all choices once the request and turn end",
    (kind) => {
      const api = threadApi();
      const planThread = {
        ...summary,
        settings: { collaborationMode: "plan" as const },
      };
      const request: AttentionRequest =
        kind === "userInput"
          ? pendingInputRequest()
          : {
              id: "approval",
              kind,
              threadId: "thread",
              turnId: "turn",
              itemId: "files",
              createdAt: 2,
              reason: null,
              grantRoot: null,
              canAcceptForSession: true,
            };
      const context = mockThreadConnection(
        api,
        { ...planThread, state: "needsAttention", currentTurnId: "turn" },
        { ...completedPlanDetail(), attention: [request] },
      );
      const view = renderThread();
      const reason =
        kind === "userInput"
          ? "Сначала ответьте на вопросы агента"
          : "Сначала обработайте запросы, требующие внимания";
      const buttons = Array.from(view.container.querySelectorAll(".implement-plan"));
      expect(buttons).toHaveLength(3);
      expect(screen.getByText(reason)).toBeVisible();
      expect(screen.getByText(reason)).toHaveAttribute("role", "status");
      for (const button of buttons) {
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute("title", reason);
        fireEvent.click(button);
      }
      expect(api.updateThreadSettings).not.toHaveBeenCalled();
      expect(api.startTurn).not.toHaveBeenCalled();

      context.state.snapshot.attention = [];
      context.state.snapshot.threads = [{ ...planThread, state: "running", currentTurnId: "turn" }];
      view.rerender(threadRoute());
      expect(screen.queryByText(reason)).toBeNull();
      for (const button of buttons) expect(button).toBeDisabled();

      context.state.snapshot.threads = [planThread];
      context.state.details.thread.summary = planThread;
      view.rerender(threadRoute());
      for (const button of buttons) {
        expect(button).toBeEnabled();
        expect(button).not.toHaveAttribute("title");
      }
    },
  );

  it("lets only one completed-plan implementation button start at a time", async () => {
    const api = threadApi();
    const context = mockThreadConnection(
      api,
      {
        ...summary,
        settings: { collaborationMode: "plan" },
      },
      completedPlanDetail(),
    );
    let resolveDelivery!: (value: string) => void;
    context.sendReliable.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelivery = resolve;
        }),
    );
    renderThread();
    const defaultButton = screen.getByRole("button", { name: "Да, реализуй этот план" });
    const teamButton = screen.getByRole("button", { name: "Запустить в режиме оркестратора" });
    act(() => {
      defaultButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      teamButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(context.sendReliable).toHaveBeenCalledOnce();
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
    expect(screen.getByText("Это сообщение уже отправлено")).toBeInTheDocument();
    expect(screen.getByText("Запускаем выполнение плана…")).toBeInTheDocument();
    await act(async () => resolveDelivery("pending"));
    expect(screen.queryByText("Запускаем выполнение плана…")).not.toBeInTheDocument();
  });

  it("does not mutate Plan settings when its implementation message is already active", async () => {
    const api = threadApi();
    const planThread = {
      ...summary,
      settings: { collaborationMode: "plan" as const },
    };
    const context = mockThreadConnection(api, planThread, completedPlanDetail());
    context.state.optimisticMessages.thread = [
      {
        id: "active-plan-acceptance",
        threadId: "thread",
        text: "Да, реализуй этот план",
        images: [],
        createdAt: 3,
        destination: "turn",
        turnId: null,
      },
    ];
    renderThread();

    fireEvent.click(screen.getByRole("button", { name: "Да, реализуй этот план" }));

    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
    expect(api.startTurn).not.toHaveBeenCalled();
  });

  it.each(["Да, реализуй этот план", "Запустить в режиме цели", "Запустить в режиме оркестратора"])(
    "keeps Plan mode and allows retry if %s cannot be saved",
    async (label) => {
      const api = threadApi();
      const context = mockThreadConnection(
        api,
        {
          ...summary,
          settings: { collaborationMode: "plan" },
        },
        completedPlanDetail(),
      );
      context.sendReliable.mockRejectedValueOnce(new Error("Не удалось сохранить сообщение"));
      renderThread();
      const button = screen.getByRole("button", { name: label });
      fireEvent.click(button);
      expect(await screen.findByText("Не удалось сохранить сообщение")).toBeInTheDocument();
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledTimes(2));
      expect(api.updateThreadSettings).not.toHaveBeenCalled();
    },
  );

  it("sends plan annotations as revision feedback and blocks plan acceptance", async () => {
    const api = threadApi();
    const planThread = {
      ...summary,
      settings: { collaborationMode: "plan" as const },
    };
    const annotation = pendingAnnotation({
      messageId: "plan",
      source: "plan",
      quote: "Сделать",
      startOffset: 7,
      endOffset: 14,
    });
    localStorage.setItem(annotationStorageKey("thread"), JSON.stringify([annotation]));
    mockThreadConnection(api, planThread, completedPlanDetail());
    renderThread();

    expect(screen.getByRole("button", { name: "Да, реализуй этот план" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Запустить в режиме цели" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Запустить в режиме оркестратора" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() =>
      expect(api.startTurn).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({ input: expect.stringContaining("### Аннотация 1") }),
      ),
    );
    expect(api.updateThreadSettings).not.toHaveBeenCalled();
  });

  it("shows outgoing messages in the timeline and supports queue actions", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      queuedMessages: [
        {
          id: "queued",
          threadId: "thread",
          text: "Срочная правка",
          createdAt: 1,
          status: "queued",
        },
        {
          id: "second",
          threadId: "thread",
          text: "Следующее сообщение",
          createdAt: 2,
          status: "queued",
        },
      ],
    });
    renderThread();

    const queue = screen.getByRole("region", { name: "Очередь сообщений" });
    expect(queue.closest("form")).toBeNull();
    expect(queue.closest(".timeline")).not.toBeNull();
    expect(
      Array.from(queue.querySelectorAll("[data-message-id]")).map((node) =>
        node.getAttribute("data-message-id"),
      ),
    ).toEqual(["queued", "second"]);
    expect(
      Array.from(queue.querySelectorAll(".queued-message-order")).map((node) => node.textContent),
    ).toEqual([]);
    expect(queue.querySelector(".queued-messages-count")).toBeNull();
    expect(screen.queryByText("Отправлено")).not.toBeInTheDocument();
    expect(screen.getAllByText("В очереди")).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Изменить сообщение в очереди" })[0]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Текст сообщения в очереди" }), {
      target: { value: "Исправленная срочная правка" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(api.updateQueued).toHaveBeenCalledWith("thread", "queued", {
        input: "Исправленная срочная правка",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Текст сообщения в очереди" })).toBeNull(),
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Изменить сообщение в очереди" })[0]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Текст сообщения в очереди" }), {
      target: { value: "Не сохранять" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(api.updateQueued).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getAllByRole("button", { name: "Удалить сообщение из очереди" })[0]!);
    await waitFor(() => expect(api.deleteQueued).toHaveBeenCalledWith("thread", "queued"));

    fireEvent.click(screen.getAllByRole("button", { name: "Отправить сейчас" })[0]!);
    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", "queued"));
  });

  it("shows a submitted user-input response once and hides stale delivery records", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "userInputResponse",
              id: "response",
              status: "completed",
              entries: [
                {
                  header: "Положение",
                  question: "Где разместить точку статуса?",
                  answers: ["Перед поиском"],
                },
              ],
              timestamp: 2,
              afterItemId: "request",
            },
            {
              type: "userMessage",
              id: "user-input:delivered",
              status: "completed",
              text: "Где разместить точку статуса?\nПеред поиском",
              images: [],
              timestamp: 2,
              phase: null,
            },
          ],
        },
      ],
      queuedMessages: [
        {
          id: "server-confirmed-answer",
          threadId: "thread",
          text: "Где разместить точку статуса?\nПеред поиском",
          createdAt: 2,
          status: "dispatching",
          replyToUserInput: {
            turnId: "turn",
            itemId: "request",
            answers: { position: ["Перед поиском"] },
          },
        },
      ],
    });
    context.state.optimisticMessages.thread = [
      {
        id: "user-input:late-optimistic-state",
        threadId: "thread",
        text: "Где разместить точку статуса?\nПеред поиском",
        images: [],
        createdAt: 3,
        destination: "queue",
        turnId: null,
        serverAccepted: true,
      },
    ];

    const view = renderThread();

    expect(screen.getAllByText("Где разместить точку статуса?")).toHaveLength(1);
    expect(screen.getAllByText("Перед поиском")).toHaveLength(1);
    expect(view.container.querySelector('[data-message-id="user-input:delivered"]')).toBeNull();
    expect(screen.queryByRole("region", { name: "Очередь сообщений" })).toBeNull();
  });

  it("hides a dismissed form on text commit and restores its inputs on delivery failure", async () => {
    const api = threadApi();
    const request = pendingInputRequest();
    const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running, { attention: [request] });
    context.dispatch.mockImplementation((action) => {
      if (action.type === "optimistic.add")
        context.state.optimisticMessages.thread = [action.message];
    });
    const view = renderThread();
    fireEvent.click(screen.getByRole("button", { name: /Вопрос 2 из 2:/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Сохранить мой ответ" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Направить текущую задачу" }), {
      target: { value: "Новое указание" },
    });
    expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Добавить в очередь" }));
    await waitFor(() =>
      expect(api.enqueue).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          input: "Новое указание",
          dismissUserInput: { turnId: "turn", itemId: "question" },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull(),
    );
    expect(view.container.querySelector(".attention-stack")).toHaveAttribute("hidden");
    expect(view.container.querySelector(".turn-activity-row")).toHaveTextContent(
      "Ждёт вашего ответа",
    );
    expect(api.enqueue.mock.calls[0]?.[1]).not.toHaveProperty("replyToUserInput");
    context.state.optimisticMessages.thread![0]!.deliveryError = {
      message: "Не удалось доставить",
      retryable: false,
    };
    view.rerender(threadRoute());
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Сохранить мой ответ");
    expect(view.container.querySelector(".turn-activity-row")).toHaveTextContent(
      "Ждёт вашего ответа",
    );
    expect(screen.getByRole("button", { name: /Вопрос 2 из 2:/ })).toHaveAttribute(
      "aria-current",
      "step",
    );
  });

  it("hides only the referenced form across queue reloads and keeps approvals visible", () => {
    const oldQuestion = pendingInputRequest();
    const newQuestion = { ...pendingInputRequest("new-question"), id: "new-attention" };
    const approval: AttentionRequest = {
      id: "approval",
      kind: "fileChangeApproval",
      threadId: "thread",
      turnId: "turn",
      itemId: "files",
      createdAt: 2,
      reason: null,
      grantRoot: null,
      canAcceptForSession: true,
    };
    const context = mockThreadConnection(
      threadApi(),
      { ...summary, state: "needsAttention", currentTurnId: "turn" },
      {
        attention: [oldQuestion, newQuestion, approval],
        queuedMessages: [
          {
            id: "message",
            threadId: "thread",
            text: "Новое указание",
            createdAt: 3,
            status: "queued",
            dismissUserInput: { turnId: "turn", itemId: "question" },
          },
        ],
      },
    );
    const view = renderThread();
    expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(1);
    expect(screen.getAllByRole("textbox", { name: "Свой ответ" })).toHaveLength(1);
    expect(view.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(2);
    view.unmount();
    const reopened = renderThread();
    expect(reopened.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(1);
    context.state.details.thread.queuedMessages = [];
    reopened.rerender(threadRoute());
    expect(screen.getAllByRole("textbox", { name: "Свой ответ" })).toHaveLength(2);
  });

  it.each(["button", "enter"] as const)(
    "steers on %s submit during blocking userInput in supportsSteering, hides the question, and restores its draft on non-retryable failure",
    async (trigger) => {
      const originalSteering = application.supportsSteering;
      application.supportsSteering = true;
      try {
        const api = threadApi();
        const request = pendingInputRequest();
        const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
        const context = mockThreadConnection(api, running, { attention: [request] });
        context.dispatch.mockImplementation((action) => {
          if (action.type === "optimistic.add") {
            context.state.optimisticMessages.thread = [action.message];
          }
        });
        const view = renderThread();
        fireEvent.click(screen.getByRole("button", { name: /Вопрос 2 из 2:/ }));
        fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
          target: { value: "Сохранить мой ответ" },
        });
        const composerInput = screen.getByRole("textbox", { name: "Направить текущую задачу" });
        fireEvent.change(composerInput, {
          target: { value: "Новое указание" },
        });
        expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();

        if (trigger === "button") {
          expect(screen.queryByRole("button", { name: "Добавить в очередь" })).toBeNull();
          fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
        } else {
          expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
          fireEvent.keyDown(composerInput, { key: "Enter" });
        }

        await waitFor(() =>
          expect(api.enqueue).toHaveBeenCalledWith(
            "thread",
            expect.objectContaining({
              input: "Новое указание",
              deliveryMode: "steer",
            }),
          ),
        );
        expect(api.enqueue.mock.calls[0]?.[1]).not.toHaveProperty("dismissUserInput");
        await waitFor(() =>
          expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull(),
        );
        expect(view.container.querySelector(".attention-stack")).toHaveAttribute("hidden");

        // Retryable delivery error keeps the question hidden while retry is in flight.
        context.state.optimisticMessages.thread![0]!.deliveryError = {
          message: "Нет связи — повторим отправку",
          retryable: true,
        };
        view.rerender(threadRoute());
        expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

        // Non-retryable delivery error restores the form with its draft and active step intact.
        context.state.optimisticMessages.thread![0]!.deliveryError = {
          message: "Не удалось доставить",
          retryable: false,
        };
        view.rerender(threadRoute());
        expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue(
          "Сохранить мой ответ",
        );
        expect(screen.getByRole("button", { name: /Вопрос 2 из 2:/ })).toHaveAttribute(
          "aria-current",
          "step",
        );
      } finally {
        application.supportsSteering = originalSteering;
      }
    },
  );

  it("hides only the attention IDs open at steer time and shows a new userInput question in the same turn", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      const firstQuestion = pendingInputRequest("question-1");
      const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
      const context = mockThreadConnection(api, running, { attention: [firstQuestion] });
      context.dispatch.mockImplementation((action) => {
        if (action.type === "optimistic.add") {
          context.state.optimisticMessages.thread = [action.message];
        }
      });
      const view = renderThread();
      const composerInput = screen.getByRole("textbox", { name: "Направить текущую задачу" });
      fireEvent.change(composerInput, { target: { value: "Делай сразу без вопросов" } });
      fireEvent.keyDown(composerInput, { key: "Enter" });

      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull(),
      );

      // A new question in the same turnId with a new attention.id must be shown.
      const secondQuestion: AttentionRequest = {
        ...pendingInputRequest("question-2"),
        id: "attention-2",
        questions: [
          {
            id: "q2",
            header: "Второй вопрос",
            question: "Какой новый вариант выбрать?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Вариант Б", description: "Второй" }],
          },
        ],
      };
      context.state.snapshot.attention = [firstQuestion, secondQuestion];
      view.rerender(threadRoute());

      expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(1);
      expect(view.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(1);
      expect(screen.getByText("Какой новый вариант выбрать?")).toBeVisible();
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it.each(["commandApproval", "fileChangeApproval", "permissionApproval"] as const)(
    "keeps plain Enter queued and keeps %s visible in supportsSteering",
    async (approvalKind) => {
      const originalSteering = application.supportsSteering;
      application.supportsSteering = true;
      try {
        const api = threadApi();
        const approval: AttentionRequest =
          approvalKind === "commandApproval"
            ? {
                id: "approval-1",
                kind: "commandApproval",
                threadId: "thread",
                turnId: "turn",
                itemId: "cmd",
                createdAt: 2,
                command: "npm test",
                cwd: "/tmp/project",
                reason: "Run tests",
                networkHost: null,
                canAcceptForSession: true,
                proposedPolicyChanges: [],
              }
            : approvalKind === "fileChangeApproval"
              ? {
                  id: "approval-1",
                  kind: "fileChangeApproval",
                  threadId: "thread",
                  turnId: "turn",
                  itemId: "files",
                  createdAt: 2,
                  reason: null,
                  grantRoot: null,
                  canAcceptForSession: true,
                }
              : {
                  id: "approval-1",
                  kind: "permissionApproval",
                  threadId: "thread",
                  turnId: "turn",
                  itemId: "perm",
                  createdAt: 2,
                  cwd: "/tmp/project",
                  reason: "Need permissions",
                  permissions: { fileSystem: { write: ["/tmp/project"] } },
                };
        const question = pendingInputRequest();
        const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
        const context = mockThreadConnection(api, running, { attention: [approval, question] });
        context.dispatch.mockImplementation((action) => {
          if (action.type === "optimistic.add") {
            context.state.optimisticMessages.thread = [action.message];
          }
        });
        const view = renderThread();
        const composerInput = screen.getByRole("textbox", { name: "Направить текущую задачу" });
        fireEvent.change(composerInput, { target: { value: "Подожди после подтверждения" } });
        expect(screen.getByRole("button", { name: "Добавить в очередь" })).toBeEnabled();
        fireEvent.keyDown(composerInput, { key: "Enter" });

        await waitFor(() =>
          expect(api.enqueue).toHaveBeenCalledWith(
            "thread",
            expect.objectContaining({
              input: "Подожди после подтверждения",
              deliveryMode: "queue",
            }),
          ),
        );
        expect(api.enqueue.mock.calls[0]?.[1]).not.toHaveProperty("dismissUserInput");
        expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(0);
        expect(view.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(2);
      } finally {
        application.supportsSteering = originalSteering;
      }
    },
  );

  it("keeps plain Enter queued for non-blocking userInput in supportsSteering", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      const nonBlockingQuestion: AttentionRequest = {
        ...pendingInputRequest(),
        isBlocking: false,
      };
      const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
      const context = mockThreadConnection(api, running, { attention: [nonBlockingQuestion] });
      context.dispatch.mockImplementation((action) => {
        if (action.type === "optimistic.add") {
          context.state.optimisticMessages.thread = [action.message];
        }
      });
      const view = renderThread();
      const composerInput = screen.getByRole("textbox", { name: "Направить текущую задачу" });
      fireEvent.change(composerInput, { target: { value: "Сообщение в очередь" } });
      fireEvent.keyDown(composerInput, { key: "Enter" });

      await waitFor(() =>
        expect(api.enqueue).toHaveBeenCalledWith(
          "thread",
          expect.objectContaining({
            input: "Сообщение в очередь",
            deliveryMode: "queue",
          }),
        ),
      );
      expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(0);
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("keeps blocking userInput hidden across ThreadPage unmount/remount during steer and clears dropped deliveries without sticking", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      const request = pendingInputRequest();
      const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
      const context = mockThreadConnection(api, running, { attention: [request] });
      context.dispatch.mockImplementation((action) => {
        if (action.type === "optimistic.add") {
          context.state.optimisticMessages.thread = [action.message];
        }
      });
      const view = renderThread();
      const composerInput = screen.getByRole("textbox", { name: "Направить текущую задачу" });
      fireEvent.change(composerInput, { target: { value: "Переключаюсь на другой тред" } });
      fireEvent.keyDown(composerInput, { key: "Enter" });

      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull(),
      );

      // Unmount and remount ThreadPage (simulates navigating away and back with key="thread:${pathname}").
      view.unmount();
      const reopened = renderThread();
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
      expect(reopened.container.querySelector(".attention-stack")).toHaveAttribute("hidden");

      // If the optimistic steer message vanishes without materializing in turns, do not stick hidden forever.
      context.state.optimisticMessages.thread = [];
      reopened.rerender(threadRoute());
      await waitFor(() =>
        expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible(),
      );
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("optimistically hides blocking userInput during sendQueuedNow in supportsSteering and restores on failure", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      let rejectSendNow!: (error: Error) => void;
      api.sendQueuedNow.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSendNow = reject;
          }),
      );
      const request = pendingInputRequest();
      const running = { ...summary, state: "needsAttention" as const, currentTurnId: "turn" };
      mockThreadConnection(api, running, {
        attention: [request],
        queuedMessages: [
          {
            id: "queued-1",
            threadId: "thread",
            text: "Отправить из очереди",
            createdAt: 3,
            status: "queued",
          },
        ],
      });
      const view = renderThread();
      fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
        target: { value: "Сохранить ответ" },
      });
      expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
      await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", "queued-1"));
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
      expect(view.container.querySelector(".attention-stack")).toHaveAttribute("hidden");

      await act(async () => rejectSendNow(new Error("Failed to dispatch")));
      expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Сохранить ответ");
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("keeps an async answer inside its question card without a second user message", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "async-question",
              status: "completed",
              text: "",
              questions: [{ title: "Как проверять?", options: ["Быстро", "Подробно"] }],
              questionKey: "stable-question",
              delivery: "async",
              images: [],
              timestamp: 1,
              phase: "commentary",
            },
            {
              type: "userMessage",
              id: "async-answer:thread:turn:stable-question",
              status: "completed",
              text: "Как проверять?\nПодробно",
              images: [],
              timestamp: 2,
              phase: null,
            },
          ],
        },
      ],
    });

    const view = renderThread();

    const questionCard = screen.getByRole("region", { name: "Вопросы Codex" });
    expect(questionCard).toHaveTextContent("Как проверять? Подробно");
    expect(
      view.container.querySelector('[data-message-id="async-answer:thread:turn:stable-question"]'),
    ).toBeNull();
  });

  it("keeps failed question replies visible and retryable", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    context.state.optimisticMessages.thread = [
      {
        id: "user-input:failed",
        threadId: "thread",
        text: "Ответ, который не удалось доставить",
        images: [],
        createdAt: 1,
        destination: "queue",
        turnId: null,
        deliveryError: { message: "Нет связи — повторим отправку", retryable: true },
      },
    ];

    const view = renderThread();

    expect(screen.getByRole("region", { name: "Очередь сообщений" })).toBeInTheDocument();
    expect(screen.getByText("Нет связи — повторим отправку")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить отправку" })).toBeEnabled();
    expect(view.container.querySelector('[data-message-id="user-input:failed"]')).not.toBeNull();
  });

  it("disables queue actions until optimistic messages are confirmed", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const context = mockThreadConnection(api, running);
    context.state.optimisticMessages.thread = [
      {
        id: "optimistic",
        threadId: "thread",
        text: "Добавляется",
        images: [],
        createdAt: 1,
        destination: "queue",
        turnId: null,
      },
    ];
    renderThread();

    expect(screen.getByText("Отправляется…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Изменить сообщение в очереди" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Удалить сообщение из очереди" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Отправить сейчас" })).toBeDisabled();
  });

  it("shows chronological plan checklists inside the turn without a composer status pill", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: Date.now() - 5_000,
          completedAt: null,
          durationMs: null,
          progress: {
            startedAt: Date.now() - 5_000,
            explanation: "Проверяем изменения",
            steps: [
              { step: "Прочитать код", status: "completed" },
              { step: "Исправить чат", status: "inProgress" },
              { step: "Запустить тесты", status: "pending" },
            ],
            filesChanged: 2,
            additions: 12,
            deletions: 3,
          },
          items: [
            {
              type: "planChecklist",
              id: "turn-plan-checklist-started",
              status: "inProgress",
              explanation: "Читаем код",
              steps: [
                { step: "Прочитать код", status: "inProgress" },
                { step: "Исправить чат", status: "pending" },
                { step: "Запустить тесты", status: "pending" },
              ],
              timestamp: Date.now() - 2_000,
              afterItemId: null,
            },
            {
              type: "agentMessage",
              id: "progress-message",
              status: "completed",
              text: "Код прочитан",
              images: [],
              timestamp: Date.now() - 1_000,
              phase: "commentary",
            },
            {
              type: "planChecklist",
              id: "turn-plan-checklist-next",
              status: "inProgress",
              explanation: "Проверяем изменения",
              steps: [
                { step: "Прочитать код", status: "completed" },
                { step: "Исправить чат", status: "inProgress" },
                { step: "Запустить тесты", status: "pending" },
              ],
              timestamp: Date.now(),
              afterItemId: null,
            },
          ],
        },
      ],
    });
    const view = renderThread();

    expect(screen.getAllByText("Ход работы")).toHaveLength(2);
    expect(screen.getByText("Код прочитан")).toBeInTheDocument();
    expect(screen.getAllByText("Прочитать код")).toHaveLength(2);
    expect(screen.getAllByText("Исправить чат")).toHaveLength(2);
    expect(screen.getAllByText("Запустить тесты")).toHaveLength(2);
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    expect(screen.getAllByRole("checkbox")[0]).not.toBeChecked();
    expect(screen.getAllByRole("checkbox")[3]).toBeChecked();
    const cards = view.container.querySelectorAll(".plan-checklist");
    expect(cards[0]).toHaveTextContent("Читаем код");
    expect(cards[1]).toHaveTextContent("Проверяем изменения");
    expect(screen.getAllByText("Проверяем изменения").length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector(".turn-progress")).toBeNull();
  });

  it("keeps response order, question focus and draft when steering splits a live response", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const message = (
      type: "agentMessage" | "userMessage",
      id: string,
      text: string,
    ): ActivityItem => ({
      type,
      id,
      text,
      images: [],
      status: "completed",
      timestamp: 1,
      phase: type === "agentMessage" ? "commentary" : null,
    });
    const context = mockThreadConnection(api, running, {
      attention: [pendingInputRequest()],
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            message("userMessage", "user", "Начни работу"),
            message("agentMessage", "agent", "Первый шаг"),
          ],
        },
      ],
    });
    const view = renderThread(undefined, { collapseThoughts: false });
    const input = screen.getByRole("textbox", { name: "Свой ответ" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Сохранить мой ответ" } });
    input.focus();
    input.setSelectionRange(4, 9);
    const originalMessage = screen.getByText("Первый шаг").closest("article");
    expect(view.container.querySelectorAll(".response-surface")).toHaveLength(1);
    expect(input.closest(".turn")?.getAttribute("data-turn-id")).toBe("turn");

    const detail = context.state.details.thread;
    context.state.details.thread = {
      ...detail,
      turns: [
        {
          ...detail.turns[0]!,
          items: [
            ...detail.turns[0]!.items,
            message("userMessage", "steer", "И ещё пожелание"),
            message("agentMessage", "next", "Продолжаю с уточнением"),
          ],
        },
      ],
    };
    view.rerender(threadRoute(undefined, { collapseThoughts: false }));

    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toBe(input);
    expect(input).toHaveValue("Сохранить мой ответ");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 9]);
    expect(screen.getByText("Первый шаг").closest("article")).toBe(originalMessage);
    expect(view.container.querySelectorAll(".response-surface")).toHaveLength(2);
    expect(originalMessage!.parentElement).toHaveClass("response-start", "response-end");
    expect(screen.getByText("Продолжаю с уточнением").closest(".response-piece")).toHaveClass(
      "response-start",
    );
    expect(
      Array.from(
        view.container.querySelectorAll(".turn .message-body"),
        (node) => node.textContent,
      ),
    ).toEqual(["Начни работу", "Первый шаг", "И ещё пожелание", "Продолжаю с уточнением"]);

    const updated = context.state.details.thread;
    context.state.details.thread = { ...updated, turns: [completedAgentTurn(), ...updated.turns] };
    view.rerender(threadRoute(undefined, { collapseThoughts: false }));
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("Сохранить мой ответ");
    await act(async () => undefined);
  });

  it("keeps a question draft and selection when its history arrives after the form", () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary, { attention: [pendingInputRequest()] });
    const view = renderThread();
    const input = screen.getByRole("textbox", { name: "Свой ответ" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Ещё не отправленный ответ" } });
    input.focus();
    input.setSelectionRange(5, 12);
    expect(input.closest(".turn")).toBeNull();

    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [{ ...completedAgentTurn(), id: "turn" }],
    };
    view.rerender(threadRoute());

    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toBe(input);
    expect(input).toHaveValue("Ещё не отправленный ответ");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 12]);
    expect(input.closest(".turn")).toBeNull();
  });

  it("shows a final checklist above its separate final answer", () => {
    const api = threadApi();
    const completed = { ...summary, state: "completed" as const };
    mockThreadConnection(api, completed, {
      turns: [
        {
          id: "turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "final-answer",
              status: "completed",
              text: "Итоговый ответ",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
            {
              type: "planChecklist",
              id: "final-checklist",
              status: "completed",
              explanation: "Работа завершена",
              steps: [{ step: "Проверить результат", status: "completed" }],
              timestamp: 3,
              afterItemId: "unrendered-reasoning-item",
            },
          ],
        },
      ],
    });
    const view = renderThread();

    const checklist = screen.getByText("Проверить результат").closest("article");
    const answer = screen.getByText("Итоговый ответ").closest("article");
    const timing = view.container.querySelector(".turn-activity-row");
    expect(checklist).toHaveClass("plan-checklist");
    expect(checklist).toHaveTextContent("Работа завершена");
    expect(answer).toHaveClass("agentMessage");
    expect(checklist).not.toBe(answer);
    expect(checklist!.compareDocumentPosition(answer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(answer!.compareDocumentPosition(timing!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("does not leave timeline gaps for empty streamed activities", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: Date.now() - 3_000,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "empty-agent",
              status: "inProgress",
              text: "",
              images: [],
              timestamp: Date.now(),
              phase: "commentary",
            },
            {
              type: "reasoning",
              id: "empty-reasoning",
              status: "inProgress",
              text: " \n ",
              images: [],
              timestamp: Date.now(),
              phase: null,
            },
          ],
        },
      ],
    });
    const view = renderThread();

    expect(screen.queryByRole("button", { name: "Копировать сообщение" })).toBeNull();
    expect(view.container.querySelector('.turn > div:not([aria-hidden="true"]):empty')).toBeNull();
    expect(screen.queryByLabelText("Технические детали")).toBeNull();
    expect(view.container.querySelector(".turn-activity-static")).not.toBeNull();
  });

  it("renders attention requests after the active turn inside the timeline", () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    mockThreadConnection(api, running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent",
              status: "completed",
              text: "Перед запросом",
              images: [],
              timestamp: 1,
              phase: "commentary",
            },
          ],
        },
      ],
      attention: [
        {
          id: "attention",
          threadId: "thread",
          turnId: "turn",
          itemId: null,
          createdAt: 1,
          kind: "commandApproval",
          command: "npm test",
          cwd: "/work",
          reason: null,
          networkHost: null,
          canAcceptForSession: false,
          proposedPolicyChanges: [],
        },
      ],
    });
    const view = renderThread();
    const turn = view.container.querySelector(".turn")!;
    const attention = view.container.querySelector(".attention-stack")!;

    expect(turn.compareDocumentPosition(attention) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(attention.closest(".timeline")).not.toBeNull();
  });

  it("renders a reliable optimistic message before the running indicator", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    let resolveStart: ((value: { turnId: string }) => void) | undefined;
    const api = threadApi();
    api.startTurn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    const context = mockThreadConnection(api, summary);
    const view = renderThread();
    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textbox, { target: { value: "Появись сразу" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() => expect(textbox).toHaveValue(""));
    const optimistic = await waitFor(() => {
      const message = context.dispatch.mock.calls.find(
        ([action]) => action.type === "optimistic.add",
      )?.[0].message;
      expect(message).toBeDefined();
      return message;
    });
    expect(optimistic).toMatchObject({
      text: "Появись сразу",
      destination: "queue",
    });

    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    context.state.snapshot.threads = [running];
    context.state.details.thread = {
      ...context.state.details.thread,
      summary: running,
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: Date.now(),
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [],
        },
      ],
    };
    context.state.optimisticMessages.thread = [optimistic];
    view.rerender(threadRoute());

    const message = screen.getByText("Появись сразу").closest("article")!;
    expect(message).toHaveAttribute("data-message-id", optimistic.id);

    await act(async () => resolveStart?.({ turnId: "turn" }));
    delete (HTMLElement.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it.each(["queue", "turn"] as const)(
    "returns to the tail after a submitted message appears in the %s and resumes following",
    async (destination) => {
      const context = mockThreadConnection(threadApi(), summary);
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      let height = 1_000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => height },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: {
          configurable: true,
          value: ({ top }: ScrollToOptions) => {
            scroll.scrollTop = Math.min(top ?? 0, height - scroll.clientHeight);
          },
        },
      });
      fireEvent.wheel(scroll, { deltaY: -30 });
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      fireEvent.change(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
        target: { value: "Продолжим" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
      const optimistic = context.dispatch.mock.calls.find(
        ([action]) => action.type === "optimistic.add",
      )![0].message;
      context.state.optimisticMessages.thread = [{ ...optimistic, destination }];
      view.rerender(threadRoute());
      expect(scroll.scrollTop).toBe(500);
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
      fireEvent.scroll(scroll);
      height = 1_200;
      context.state.details.thread = {
        ...context.state.details.thread,
        turns: [...context.state.details.thread.turns],
      };
      view.rerender(threadRoute());
      expect(scroll.scrollTop).toBe(700);
    },
  );

  it("loads older turns near the top and preserves the visible scroll position", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary, { olderTurnsCursor: "older-page" });
    let scrollHeight = 1_000;
    context.loadOlderDetail.mockImplementation(async () => {
      scrollHeight = 1_300;
      const current = context.state.details.thread;
      context.state.details.thread = {
        ...current,
        turns: [
          {
            id: "older",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [],
          },
          ...current.turns,
        ],
        olderTurnsCursor: null,
      };
      return context.state.details.thread;
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scroll, "clientHeight", { configurable: true, get: () => 500 });
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 50;

    fireEvent.scroll(scroll);

    await waitFor(() =>
      expect(context.loadOlderDetail).toHaveBeenCalledWith("thread", "older-page"),
    );
    await waitFor(() => expect(scroll.scrollTop).toBe(350));
  });

  it("draws the latest turns of a long session and adds earlier ones near the top", async () => {
    const context = mockThreadConnection(threadApi(), summary, {
      turns: Array.from({ length: 25 }, (_, index) => ({
        ...completedAgentTurn(),
        id: `turn-${index}`,
        items: [
          { ...completedAgentTurn().items[0]!, id: `answer-${index}`, text: `Ответ ${index}` },
        ],
      })),
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    Object.defineProperty(scroll, "scrollHeight", {
      configurable: true,
      get: () => 100 * screen.queryAllByText(/^Ответ \d+$/).length,
    });
    Object.defineProperty(scroll, "clientHeight", { configurable: true, get: () => 500 });

    expect(screen.getByText("Ответ 24")).toBeInTheDocument();
    expect(screen.getByText("Ответ 5")).toBeInTheDocument();
    expect(screen.queryByText("Ответ 4")).toBeNull();

    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 50;
    fireEvent.scroll(scroll);

    expect(await screen.findByText("Ответ 0")).toBeInTheDocument();
    expect(scroll.scrollTop).toBe(550);
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
  });

  it.each(["empty", "live tail"])(
    "keeps a bounded history when a %s preview is replaced by the full session",
    (preview) => {
      const turns = Array.from({ length: 25 }, (_, index) => ({
        ...completedAgentTurn(),
        id: `turn-${index}`,
        items: [
          { ...completedAgentTurn().items[0]!, id: `answer-${index}`, text: `Ответ ${index}` },
        ],
      }));
      const context = mockThreadConnection(threadApi(), summary, {
        turns: preview === "empty" ? [] : turns.slice(-1),
      });
      const view = renderThread();
      context.state.details.thread = { ...context.state.details.thread, turns };
      view.rerender(threadRoute());

      expect(screen.getByText("Ответ 24")).toBeInTheDocument();
      expect(screen.getByText("Ответ 5")).toBeInTheDocument();
      expect(screen.queryByText("Ответ 4")).toBeNull();
      expect(view.container.querySelectorAll(".turn")).toHaveLength(20);

      context.state.details.thread = {
        ...context.state.details.thread,
        turns: [...turns, { ...turns[24]!, id: "new-turn", items: [] }],
      };
      view.rerender(threadRoute());
      expect(screen.getByText("Ответ 5")).toBeInTheDocument();
      expect(view.container.querySelectorAll(".turn")).toHaveLength(21);
    },
  );

  it("corrects a late browser scroll without loading older history or losing tail following", async () => {
    const context = mockThreadConnection(threadApi(), summary, { olderTurnsCursor: "older" });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    let height = 1_500;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: {
        configurable: true,
        value: ({ top }: ScrollToOptions) => {
          scroll.scrollTop = Math.min(top ?? 0, height - scroll.clientHeight);
        },
      },
    });
    scroll.scrollTop = 1_000;
    fireEvent.scroll(scroll);
    // A late browser/layout adjustment is not a request to read old messages.
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    fireEvent.scroll(scroll);
    await waitFor(() => expect(scroll.scrollTop).toBe(1_000));
    expect(context.loadOlderDetail).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    height = 1_800;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [...context.state.details.thread.turns],
    };
    view.rerender(threadRoute());
    expect(scroll.scrollTop).toBe(1_300);
  });

  it("leaves the view in place when a saved draft adds cards below the text", () => {
    const context = mockThreadConnection(threadApi(), summary);
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    let height = 1_500;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: {
        configurable: true,
        value: ({ top }: ScrollToOptions) => {
          scroll.scrollTop = Math.min(top ?? 0, height - scroll.clientHeight);
        },
      },
    });
    scroll.scrollTop = 1_000;
    fireEvent.scroll(scroll);

    // The cards above the input extend the scroll range; the saved draft that brings them
    // back is not new history and must not pull the text the reader holds up the screen.
    height = 1_600;
    context.state.details.thread = {
      ...context.state.details.thread,
      draft: { input: "", images: [], goalMode: false, annotations: [], updatedAt: 2 },
    };
    view.rerender(threadRoute());
    expect(scroll.scrollTop).toBe(1_000);

    height = 1_700;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [...context.state.details.thread.turns],
    };
    view.rerender(threadRoute());
    expect(scroll.scrollTop).toBe(1_200);
  });

  it.each(["wheel", "unmount", "session switch"])(
    "cancels a pending tail correction on %s",
    async (action) => {
      const context = mockThreadConnection(threadApi(), summary);
      const other = { ...summary, id: "other" };
      context.state.snapshot.threads.push(other);
      Object.assign(context.state.details, {
        other: { ...context.state.details.thread, summary: other },
      });
      const view = render(voiceThreadRoute());
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      const cancelled = vi.spyOn(window, "cancelAnimationFrame");
      try {
        scroll.scrollTop = 250;
        fireEvent.scroll(scroll);
        if (action === "wheel") fireEvent.wheel(scroll, { deltaY: -30 });
        else if (action === "session switch") {
          fireEvent.click(screen.getByText("Открыть B"));
          scrollTo.mockClear();
        } else view.unmount();
        expect(cancelled).toHaveBeenCalled();
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        expect(scrollTo).not.toHaveBeenCalled();
      } finally {
        cancelled.mockRestore();
      }
    },
  );

  it("respects manual scrolling before the initial history arrives", () => {
    const context = mockThreadConnection(threadApi(), summary, {
      attention: [pendingInputRequest()],
    });
    const detail = context.state.details.thread;
    delete (context.state.details as Record<string, ThreadDetail>).thread;
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_500 },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 600;
    fireEvent.scroll(scroll);
    context.state.details.thread = detail;
    view.rerender(threadRoute());
    expect(scroll.scrollTop).toBe(600);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("lets focus reveal a question without correcting its scroll back to the tail", async () => {
    mockThreadConnection(threadApi(), summary, { attention: [pendingInputRequest()] });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_500 },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 600;
    fireEvent.scroll(scroll);
    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    act(() => input.focus());
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    expect(input).toHaveFocus();
    expect(scroll.scrollTop).toBe(600);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("shows a button away from the latest message and smoothly scrolls back", () => {
    const api = threadApi();
    mockThreadConnection(api, summary);
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });

    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 250;
    fireEvent.scroll(scroll);

    const button = screen.getByRole("button", {
      name: "Прокрутить к последнему сообщению",
    });
    fireEvent.click(button);
    expect(scrollTo).toHaveBeenCalledWith({ top: 1_000, behavior: "smooth" });

    scroll.scrollTop = 400;
    fireEvent.scroll(scroll);
    expect(button).toBeInTheDocument();

    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();
  });

  it.each(["scrollbar", "wheel", "touch", "keyboard"])(
    "follows the stream only at the bottom after %s scrolling",
    (input) => {
      const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
      const item = {
        type: "agentMessage" as const,
        id: "streaming-answer",
        status: "inProgress" as const,
        text: "Первая часть ответа",
        images: [],
        timestamp: 1,
        phase: "commentary" as const,
      };
      const context = mockThreadConnection(threadApi(), running, {
        turns: [
          {
            id: "turn",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [item],
          },
        ],
      });
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      let scrollHeight = 1_000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scroll.scrollTop = 500;
      fireEvent.scroll(scroll);

      if (input === "scrollbar") fireEvent.pointerDown(scroll);
      if (input === "keyboard") fireEvent.keyDown(scroll, { key: "PageUp" });
      if (input === "wheel") fireEvent.wheel(scroll, { deltaY: -30 });
      if (input === "touch") {
        fireEvent.touchStart(scroll, { touches: [{ clientX: 100, clientY: 200 }] });
        fireEvent.touchMove(scroll, { touches: [{ clientX: 102, clientY: 230 }] });
      }
      // A queued event from the previous automatic scroll must not undo the gesture.
      fireEvent.scroll(scroll);
      scroll.scrollTop = 470;
      fireEvent.scroll(scroll);

      expect(
        screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeInTheDocument();

      const appendText = () => {
        scrollHeight += 100;
        context.state.details.thread = {
          ...context.state.details.thread,
          turns: [
            {
              ...context.state.details.thread.turns[0],
              items: [{ ...item, text: `${item.text}. Продолжение ${scrollHeight}` }],
            },
          ],
        };
        view.rerender(threadRoute());
      };

      appendText();

      expect(scrollTo).not.toHaveBeenCalled();
      expect(scroll.scrollTop).toBe(470);

      // Approaching the bottom is insufficient; reaching it resumes following.
      scroll.scrollTop = scrollHeight - scroll.clientHeight - 10;
      fireEvent.scroll(scroll);
      appendText();
      expect(scrollTo).not.toHaveBeenCalled();

      scroll.scrollTop = scrollHeight - scroll.clientHeight - 0.5;
      fireEvent.scroll(scroll);
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
      appendText();
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      scrollTo.mockClear();
      fireEvent.wheel(scroll, { deltaY: -2 });
      scroll.scrollTop = scrollHeight - scroll.clientHeight - 2;
      fireEvent.scroll(scroll);
      appendText();
      expect(scrollTo).not.toHaveBeenCalled();
    },
  );

  it("ignores clicks in empty gutters beside the timeline and scrollbar clicks without dragging up", () => {
    vi.useFakeTimers();
    try {
      const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
      const item = {
        type: "agentMessage" as const,
        id: "streaming-gutter",
        status: "inProgress" as const,
        text: "Начало ответа",
        images: [],
        timestamp: 1,
        phase: "commentary" as const,
      };
      const context = mockThreadConnection(threadApi(), running, {
        turns: [
          {
            id: "turn",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [item],
          },
        ],
      });
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      let scrollHeight = 1_000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, value: 500 },
        clientWidth: { configurable: true, value: 1_096 },
        offsetWidth: { configurable: true, value: 1_108 },
        clientLeft: { configurable: true, value: 0 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scroll.getBoundingClientRect = () =>
        ({
          left: 332,
          right: 1_440,
          width: 1_108,
          top: 0,
          bottom: 500,
          height: 500,
          x: 332,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      scroll.scrollTop = 500;
      fireEvent.scroll(scroll);
      scrollTo.mockClear();

      const appendText = () => {
        scrollHeight += 100;
        context.state.details.thread = {
          ...context.state.details.thread,
          turns: [
            {
              ...context.state.details.thread.turns[0]!,
              items: [{ ...item, text: `${item.text} ${scrollHeight}` }],
            },
          ],
        };
        view.rerender(threadRoute());
      };

      // Clicking the empty margins left or right of `.timeline` must not disable auto-scroll.
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 360,
        clientY: 200,
      });
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_390,
        clientY: 200,
      });
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
      appendText();
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // Clicking the scrollbar without actually dragging up must not stick auto-scroll off.
      scrollTo.mockClear();
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      window.dispatchEvent(new Event("pointerup"));
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      appendText();
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // Dragging the actual scrollbar up pauses tail following.
      scrollTo.mockClear();
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      expect(
        screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeInTheDocument();
      appendText();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps tail following active in a short non-scrollable chat when gestures happen before overflow", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-short",
      status: "inProgress" as const,
      text: "Короткое начало",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 360;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 0;
    scrollTo.mockClear();

    fireEvent.wheel(scroll, { deltaY: -40 });
    fireEvent.pointerDown(scroll, { pointerType: "mouse", button: 0 });
    fireEvent.keyDown(scroll, { key: "PageUp" });
    fireEvent.touchStart(scroll, { touches: [{ clientX: 100, clientY: 200 }] });
    fireEvent.touchMove(scroll, { touches: [{ clientX: 100, clientY: 260 }] });
    fireEvent.touchEnd(scroll);

    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    scrollHeight = 1_100;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...context.state.details.thread.turns[0]!,
          items: [{ ...item, text: "Длинный потоковый ответ, переросший экран" }],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_100, behavior: "auto" });
  });

  it("does not pause tail following when Tab moves out of the timeline at the bottom, but pauses when Tab reveals history", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-tab",
      status: "inProgress" as const,
      text: "Ответ со [ссылкой](https://example.com)",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();

    const link = screen.getByRole("link", { name: "ссылкой" });
    const composer = view.container.querySelector(".composer textarea") as HTMLTextAreaElement;
    expect(composer).not.toBeNull();
    link.focus();
    fireEvent.keyDown(link, { key: "Tab" });
    fireEvent.blur(scroll, { relatedTarget: composer });

    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    scrollHeight = 1_200;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...context.state.details.thread.turns[0]!,
          items: [{ ...item, text: `${item.text} продолжение` }],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_200, behavior: "auto" });

    // Shift+Tab moving viewport up inside history pauses tail following.
    scrollTo.mockClear();
    scroll.scrollTop = 700;
    fireEvent.keyDown(link, { key: "Tab", shiftKey: true });
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
  });

  it.each([1.25, 1.5, 2.625, 2.75])(
    "recognizes subpixel bottom clamping at devicePixelRatio=%s and resumes tail following",
    (dpr) => {
      const previousDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: dpr });
      try {
        const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
        const item = {
          type: "agentMessage" as const,
          id: "streaming-dpr",
          status: "inProgress" as const,
          text: "Ответ при дробном DPR",
          images: [],
          timestamp: 1,
          phase: "commentary" as const,
        };
        const context = mockThreadConnection(threadApi(), running, {
          turns: [
            {
              id: "turn",
              status: "inProgress",
              startedAt: 1,
              completedAt: null,
              durationMs: null,
              progress: progress(),
              items: [item],
            },
          ],
        });
        const view = renderThread();
        const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
        const scrollTo = vi.fn();
        let scrollHeight = 1_000;
        Object.defineProperties(scroll, {
          scrollHeight: { configurable: true, get: () => scrollHeight },
          clientHeight: { configurable: true, value: 500 },
          scrollTo: { configurable: true, value: scrollTo },
        });
        scroll.scrollTop = 500;
        fireEvent.scroll(scroll);

        fireEvent.wheel(scroll, { deltaY: -30 });
        scroll.scrollTop = 200;
        fireEvent.scroll(scroll);
        expect(
          screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
        ).toBeInTheDocument();

        // Browser clamps scrollTop 1.8px short of integer scrollHeight - clientHeight.
        scrollTo.mockClear();
        scroll.scrollTop = scrollHeight - scroll.clientHeight - 1.8;
        fireEvent.scroll(scroll);
        expect(
          screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
        ).toBeNull();

        scrollHeight = 1_250;
        context.state.details.thread = {
          ...context.state.details.thread,
          turns: [
            {
              ...context.state.details.thread.turns[0]!,
              items: [{ ...item, text: `${item.text} ещё текст` }],
            },
          ],
        };
        view.rerender(threadRoute());
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_250, behavior: "auto" });
      } finally {
        if (previousDpr) {
          Object.defineProperty(window, "devicePixelRatio", previousDpr);
        } else {
          delete (window as unknown as { devicePixelRatio?: number }).devicePixelRatio;
        }
      }
    },
  );

  it("finishes scroll-to-bottom cleanly during streaming, on scrollend short of the new bottom, and when interrupted", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-button",
      status: "inProgress" as const,
      text: "Первая строка",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);

    const appendText = () => {
      scrollHeight += 150;
      context.state.details.thread = {
        ...context.state.details.thread,
        turns: [
          {
            ...context.state.details.thread.turns[0]!,
            items: [{ ...item, text: `${item.text} ${scrollHeight}` }],
          },
        ],
      };
      view.rerender(threadRoute());
    };

    // 1. Streaming content arrives mid-smooth-scroll: snaps to the live tail and hides the button.
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1_000, behavior: "smooth" });
    scroll.scrollTop = 350;
    fireEvent.scroll(scroll);
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_150, behavior: "auto" });
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    // 2. Smooth scroll finishes short of the updated bottom: scrollend snaps to the tail and hides the button.
    scroll.scrollTop = scrollHeight - 500;
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
    scrollHeight = 1_300;
    scroll.scrollTop = 650;
    fireEvent(scroll, new Event("scrollend"));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_300, behavior: "auto" });
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    // 3. Upward wheel mid-smooth-scroll cancels it and stays paused.
    scroll.scrollTop = scrollHeight - 500;
    fireEvent.wheel(scroll, { deltaY: -30 });
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
    scroll.scrollTop = 450;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();
    fireEvent.wheel(scroll, { deltaY: -20 });
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    appendText();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("ignores upward wheel events consumed by a nested scrollable container", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-code",
      status: "inProgress" as const,
      text: "```txt\nстрока 1\nстрока 2\n```",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const pre = view.container.querySelector("pre") as HTMLPreElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    Object.defineProperties(pre, {
      scrollHeight: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 120 },
    });
    pre.style.overflowY = "auto";
    pre.scrollTop = 60;
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();

    fireEvent.wheel(pre, { deltaY: -30 });
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();

    scrollHeight = 1_200;
    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...context.state.details.thread.turns[0]!,
          items: [{ ...item, text: `${item.text}\n\nЕщё строка` }],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_200, behavior: "auto" });
  });

  it("attaches the timeline ResizeObserver after a cold load when summary arrives late", () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    const previousResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      const context = mockThreadConnection(threadApi(), summary);
      const savedDetail = context.state.details.thread;
      context.state.snapshot.threads = [];
      delete (context.state.details as Record<string, ThreadDetail>).thread;

      const view = renderThread();
      expect(view.container.querySelector(".timeline")).toBeNull();

      context.state.snapshot.threads = [summary];
      context.state.details.thread = savedDetail;
      view.rerender(threadRoute());

      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const timeline = view.container.querySelector(".timeline") as HTMLElement;
      expect(observed).toContain(timeline);
      expect(observed).toContain(scroll);

      const scrollTo = vi.fn();
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1_400 },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scrollTo.mockClear();

      for (const callback of callbacks) {
        callback([], {} as ResizeObserver);
      }
      expect(scrollTo).toHaveBeenCalledWith({ top: 1_400, behavior: "auto" });
    } finally {
      globalThis.ResizeObserver = previousResizeObserver;
    }
  });

  it("auto-scrolls when a worker handoff reply arrives and pauses when the user expands a long report", async () => {
    let resolveProcesses!: (value: WorkerProcess[]) => void;
    const api = {
      ...threadApi(),
      workerProcesses: vi.fn().mockImplementation(
        () =>
          new Promise<WorkerProcess[]>((resolve) => {
            resolveProcesses = resolve;
          }),
      ),
    };
    const workerParent: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "turn",
      workerSession: {
        name: "Тимлид",
        workerId: "lead",
        processId: "proc-1",
        sessionId: "sess-parent",
        projectKey: "proj",
      },
    };
    mockThreadConnection(api, workerParent, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 100,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "lead-msg",
              status: "inProgress",
              text: "Жду ответ коллеги",
              images: [],
              timestamp: 100,
              phase: "commentary",
            },
          ],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    scrollTo.mockClear();

    scrollHeight = 1_150;
    await act(async () => {
      resolveProcesses([
        {
          id: "proc-1",
          projectKey: "proj",
          projectName: "Проект",
          sessions: [
            {
              id: "sess-parent",
              parentId: null,
              kind: "session",
              workerId: "lead",
              workerName: "Тимлид",
              provider: "codex",
              threadId: "thread",
              title: "Главная",
              status: "running",
              createdAt: 100,
              updatedAt: 200,
              waitingFor: [],
            },
            {
              id: "sess-child",
              parentId: "sess-parent",
              kind: "assignment",
              workerId: "frontend",
              workerName: "Фронтенд",
              provider: "codex",
              threadId: "child-thread",
              title: "Проверка скролла",
              status: "completed",
              createdAt: 120,
              updatedAt: 180,
              result: "Подробный отчёт о выполненной работе",
              waitingFor: [],
            },
          ],
        },
      ]);
    });

    const replySummary = await screen.findByText("Результат от «Фронтенд»");
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_150, behavior: "auto" });

    // Expanding a long worker report extends scrollHeight beyond current scrollTop and pauses tail-following.
    scrollTo.mockClear();
    scroll.scrollTop = 650;
    scrollHeight = 1_700;
    const details = replySummary.closest("details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("uses auto scroll and hides scroll-to-bottom immediately under prefers-reduced-motion: reduce", () => {
    const previousMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      mockThreadConnection(threadApi(), summary);
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scroll.scrollTop = 500;
      fireEvent.scroll(scroll);

      fireEvent.wheel(scroll, { deltaY: -30 });
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      scrollTo.mockClear();

      fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
      expect(scrollTo).toHaveBeenCalledWith({ top: 1_000, behavior: "auto" });
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
    } finally {
      window.matchMedia = previousMatchMedia;
    }
  });

  it("settles smooth scroll via the 250ms fallback timer when scrollend never fires", () => {
    vi.useFakeTimers();
    try {
      mockThreadConnection(threadApi(), summary);
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      let scrollHeight = 1_000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scroll.scrollTop = 500;
      fireEvent.scroll(scroll);

      fireEvent.wheel(scroll, { deltaY: -30 });
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      scrollTo.mockClear();

      fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
      expect(scrollTo).toHaveBeenCalledWith({ top: 1_000, behavior: "smooth" });
      scroll.scrollTop = 420;
      scrollHeight = 1_120;
      fireEvent.scroll(scroll);
      expect(
        screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_120, behavior: "auto" });
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not falsely pause on streaming growth during scrollbar/tab intents and recovers when native scrollbar swallows pointerup", () => {
    vi.useFakeTimers();
    try {
      const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
      const item = {
        type: "agentMessage" as const,
        id: "streaming-intent",
        status: "inProgress" as const,
        text: "Ответ со [ссылкой](https://example.com)",
        images: [],
        timestamp: 1,
        phase: "commentary" as const,
      };
      const context = mockThreadConnection(threadApi(), running, {
        turns: [
          {
            id: "turn",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [item],
          },
        ],
      });
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      const scrollTo = vi.fn();
      let scrollHeight = 1_000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, value: 500 },
        clientWidth: { configurable: true, value: 1_096 },
        offsetWidth: { configurable: true, value: 1_108 },
        clientLeft: { configurable: true, value: 0 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      scroll.getBoundingClientRect = () =>
        ({
          left: 332,
          right: 1_440,
          width: 1_108,
          top: 0,
          bottom: 500,
          height: 500,
          x: 332,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      scroll.scrollTop = 500;
      fireEvent.scroll(scroll);

      const appendText = () => {
        scrollHeight += 120;
        context.state.details.thread = {
          ...context.state.details.thread,
          turns: [
            {
              ...context.state.details.thread.turns[0]!,
              items: [{ ...item, text: `${item.text} ${scrollHeight}` }],
            },
          ],
        };
        view.rerender(threadRoute());
      };

      // 1. Streaming grows scrollHeight while scrollbar intent is active and scroll fires without decreasing scrollTop:
      // must NOT pause; catches up after pointerup + 150ms grace window.
      scrollTo.mockClear();
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      appendText();
      fireEvent.scroll(scroll);
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
      window.dispatchEvent(new Event("pointerup"));
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // 2. Native scrollbar swallows pointerup: pointermove with buttons === 0 releases intent and catches up.
      scrollTo.mockClear();
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      appendText();
      window.dispatchEvent(new MouseEvent("pointermove", { buttons: 0 }));
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // 3. Native scrollbar swallows pointerup: window blur releases intent and catches up.
      scrollTo.mockClear();
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      appendText();
      window.dispatchEvent(new Event("blur"));
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // 4. Tab intent catches up immediately on blur into composer if a streaming chunk arrived before blur.
      scrollTo.mockClear();
      scroll.scrollTop = scrollHeight - 500;
      const link = screen.getByRole("link", { name: "ссылкой" });
      const composer = view.container.querySelector(".composer textarea") as HTMLTextAreaElement;
      link.focus();
      fireEvent.keyDown(link, { key: "Tab" });
      appendText();
      fireEvent.blur(scroll, { relatedTarget: composer });
      expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

      // 5. Tab or scrollbar click without dragging up during smoothTailScroll does NOT cancel smooth return.
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.wheel(scroll, { deltaY: -30 });
      scroll.scrollTop = 100;
      fireEvent.scroll(scroll);
      scrollTo.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }));
      scroll.scrollTop = 300;
      fireEvent.scroll(scroll);
      fireEvent.keyDown(link, { key: "Tab" });
      fireEvent.blur(scroll, { relatedTarget: composer });
      fireEvent.pointerDown(scroll, {
        pointerType: "mouse",
        button: 0,
        clientX: 1_435,
        clientY: 450,
      });
      scroll.scrollTop = 450;
      fireEvent.scroll(scroll);
      window.dispatchEvent(new MouseEvent("pointermove", { buttons: 0 }));
      scroll.scrollTop = scrollHeight - 500;
      fireEvent.scroll(scroll);
      expect(
        screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" }),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks direction reversals within a single continuous touch gesture", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-touch-reversal",
      status: "inProgress" as const,
      text: "Мобильный ответ",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);

    const appendText = () => {
      scrollHeight += 100;
      context.state.details.thread = {
        ...context.state.details.thread,
        turns: [
          {
            ...context.state.details.thread.turns[0]!,
            items: [{ ...item, text: `${item.text} ${scrollHeight}` }],
          },
        ],
      };
      view.rerender(threadRoute());
    };

    // Pull past the bottom (finger moves up y: 200 -> 140), then reverse to scroll chat up (y: 140 -> 180) in one touch.
    scrollTo.mockClear();
    fireEvent.touchStart(scroll, { touches: [{ clientX: 100, clientY: 200 }] });
    fireEvent.touchMove(scroll, { touches: [{ clientX: 100, clientY: 140 }] });
    fireEvent.touchMove(scroll, { touches: [{ clientX: 100, clientY: 180 }] });
    scroll.scrollTop = 440;
    fireEvent.scroll(scroll);
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    appendText();
    expect(scrollTo).not.toHaveBeenCalled();

    // Reverse back toward the bottom (finger moves up y: 180 -> 80) in the same touch: resumes following without re-arming upward intent.
    fireEvent.touchMove(scroll, { touches: [{ clientX: 100, clientY: 80 }] });
    scroll.scrollTop = scrollHeight - 500;
    fireEvent.scroll(scroll);
    fireEvent.touchEnd(scroll);
    expect(screen.queryByRole("button", { name: "Прокрутить к последнему сообщению" })).toBeNull();
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });
  });

  it("ignores zoom wheel, horizontal wheel, scrollable textarea, overscroll-behavior-y contain, and non-edge overlay scrollbar clicks", () => {
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    const item = {
      type: "agentMessage" as const,
      id: "streaming-nested",
      status: "inProgress" as const,
      text: "```txt\nстрока 1\nстрока 2\n```",
      images: [],
      timestamp: 1,
      phase: "commentary" as const,
    };
    const context = mockThreadConnection(threadApi(), running, {
      turns: [
        {
          id: "turn",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [item],
        },
      ],
    });
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const pre = view.container.querySelector("pre") as HTMLPreElement;
    const scrollTo = vi.fn();
    let scrollHeight = 1_000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      clientWidth: { configurable: true, value: 1_108 },
      offsetWidth: { configurable: true, value: 1_108 },
      clientLeft: { configurable: true, value: 0 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    scroll.getBoundingClientRect = () =>
      ({
        left: 332,
        right: 1_440,
        width: 1_108,
        top: 0,
        bottom: 500,
        height: 500,
        x: 332,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);

    const appendText = () => {
      scrollHeight += 100;
      context.state.details.thread = {
        ...context.state.details.thread,
        turns: [
          {
            ...context.state.details.thread.turns[0]!,
            items: [{ ...item, text: `${item.text}\n${scrollHeight}` }],
          },
        ],
      };
      view.rerender(threadRoute());
    };

    // Ctrl+Wheel / Meta+Wheel (browser zoom) and horizontal wheel (|deltaX| > |deltaY|) must not arm pause.
    scrollTo.mockClear();
    fireEvent.wheel(scroll, { deltaY: -40, ctrlKey: true });
    fireEvent.wheel(scroll, { deltaY: -40, metaKey: true });
    fireEvent.wheel(scroll, { deltaX: -80, deltaY: -10 });
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

    // Nested overscroll-behavior-y: contain at scrollTop === 0 must not pause outer chat.
    scrollTo.mockClear();
    scroll.scrollTop = scrollHeight - 500;
    Object.defineProperties(pre, {
      scrollHeight: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 120 },
    });
    pre.style.overflowY = "auto";
    pre.style.overscrollBehaviorY = "contain";
    pre.scrollTop = 0;
    fireEvent.wheel(pre, { deltaY: -30 });
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

    // Nested scrollable <textarea> inside `.timeline` with scrollTop > 0 must not pause outer chat.
    scrollTo.mockClear();
    scroll.scrollTop = scrollHeight - 500;
    const nestedTextarea = document.createElement("textarea");
    Object.defineProperties(nestedTextarea, {
      scrollHeight: { configurable: true, value: 240 },
      clientHeight: { configurable: true, value: 80 },
    });
    nestedTextarea.style.overflowY = "auto";
    nestedTextarea.scrollTop = 40;
    view.container.querySelector(".timeline")!.appendChild(nestedTextarea);
    fireEvent.wheel(nestedTextarea, { deltaY: -30 });
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

    // Overlay scrollbar (offsetWidth === clientWidth): gutter click away from edge is ignored; edge drag pauses.
    scrollTo.mockClear();
    scroll.scrollTop = scrollHeight - 500;
    fireEvent.pointerDown(scroll, {
      pointerType: "mouse",
      button: 0,
      clientX: 1_400,
      clientY: 200,
    });
    appendText();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: scrollHeight, behavior: "auto" });

    scrollTo.mockClear();
    scroll.scrollTop = scrollHeight - 500;
    fireEvent.pointerDown(scroll, {
      pointerType: "mouse",
      button: 0,
      clientX: 1_434,
      clientY: 200,
    });
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    expect(
      screen.getByRole("button", { name: "Прокрутить к последнему сообщению" }),
    ).toBeInTheDocument();
    appendText();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("cleans up scrollbar window listeners when hasConversationView drops to false or on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    try {
      const context = mockThreadConnection(threadApi(), summary);
      const savedDetail = context.state.details.thread;
      const view = renderThread();
      const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 500 },
      });
      scroll.scrollTop = 500;

      addSpy.mockClear();
      removeSpy.mockClear();
      fireEvent.pointerDown(scroll, { pointerType: "mouse", button: 0 });
      expect(addSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
      expect(addSpy).toHaveBeenCalledWith("blur", expect.any(Function), { once: true });

      // Transition hasConversationView: true -> false without changing threadId.
      context.state.snapshot.threads = [];
      delete (context.state.details as Record<string, ThreadDetail>).thread;
      view.rerender(threadRoute());
      expect(removeSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("blur", expect.any(Function));

      // Restore view, arm again, and verify unmount cleanup.
      context.state.snapshot.threads = [summary];
      context.state.details.thread = savedDetail;
      view.rerender(threadRoute());
      const remountedScroll = view.container.querySelector(
        ".conversation-scroll",
      ) as HTMLDivElement;
      Object.defineProperties(remountedScroll, {
        scrollHeight: { configurable: true, value: 1_000 },
        clientHeight: { configurable: true, value: 500 },
      });
      remountedScroll.scrollTop = 500;
      removeSpy.mockClear();
      fireEvent.pointerDown(remountedScroll, { pointerType: "mouse", button: 0 });
      view.unmount();
      expect(removeSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("blur", expect.any(Function));
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("keeps auto-scroll active across the /new to /threads/:id transition", async () => {
    const created: ThreadSummary = {
      ...summary,
      id: "created-thread",
      state: "running",
      currentTurnId: "turn-1",
    };
    const api = {
      ...threadApi(),
      readProjectDraft: vi.fn().mockResolvedValue(null),
      updateProjectDraft: vi.fn().mockImplementation(async (_projectId, draft) => ({
        input: "",
        images: [],
        goalMode: false,
        annotations: [],
        ...draft,
        updatedAt: 1,
      })),
      workerCatalogue: vi.fn().mockResolvedValue({ projects: [] }),
      createProjectThread: vi.fn().mockResolvedValue({ thread: created }),
      createKanbanCard: vi.fn().mockResolvedValue({}),
      updateThreadSettings: vi.fn().mockResolvedValue({ thread: created }),
    };
    const context = mockThreadConnection(api, summary);
    context.sendReliable.mockImplementation(async (_threadId, _request, onAccepted) => {
      onAccepted?.();
      return "delivered";
    });
    const newRoute = () => (
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/new",
            search: "?projectId=project",
            state: { newSessionProjectId: "project", newSessionWorkspaceId: "ws-autoscroll" },
          },
        ]}
      >
        <Routes>
          <Route
            path="*"
            element={
              <ThreadPage
                projects={context.state.snapshot.projects}
                onOpenNavigation={() => undefined}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );
    const view = render(newRoute());
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const scrollTo = vi.fn();
    let scrollHeight = 300;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });

    // Gesture on the short /new screen must not disable auto-scroll once the session starts.
    fireEvent.wheel(scroll, { deltaY: -40 });
    fireEvent.change(textbox, { target: { value: "Первое сообщение" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() => expect(api.createProjectThread).toHaveBeenCalledOnce());
    await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());

    scrollTo.mockClear();
    scrollHeight = 1_300;
    context.state.snapshot.threads = [summary, created];
    (context.state.details as Record<string, ThreadDetail>)["created-thread"] = {
      summary: created,
      olderTurnsCursor: null,
      queuedMessages: [],
      draft: null,
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "first-reply",
              status: "inProgress",
              text: "Ответ в новом чате",
              images: [],
              timestamp: 1,
              phase: "commentary",
            },
          ],
        },
      ],
    };
    view.rerender(newRoute());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_300, behavior: "auto" });
  });

  it("reloads the open chat after a reconnect snapshot without duplicating the initial read", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    const view = renderThread();
    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(1));

    context.streamRecoveryEpoch += 1;
    view.rerender(threadRoute());

    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(2));
    expect(context.refreshDetail).toHaveBeenLastCalledWith("thread", { force: true });
  });

  it("retries a transient detail failure with bounded exponential backoff", async () => {
    vi.useFakeTimers();
    try {
      const context = mockThreadConnection(threadApi(), summary);
      context.refreshDetail
        .mockRejectedValueOnce(new ApiClientError("app_server_unavailable", "retry", 503))
        .mockResolvedValue(context.state.details.thread);
      renderThread();
      await act(async () => Promise.resolve());
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);

      act(() => vi.advanceTimersByTime(999));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      expect(context.refreshDetail).toHaveBeenCalledTimes(2);
      expect(context.refreshDetail).toHaveBeenLastCalledWith("thread", { force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a scheduled detail retry when the connection goes offline", async () => {
    vi.useFakeTimers();
    try {
      const context = mockThreadConnection(threadApi(), summary);
      context.refreshDetail.mockRejectedValue(
        new ApiClientError("app_server_unavailable", "retry", 503),
      );
      const view = renderThread();
      await act(async () => Promise.resolve());
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);

      context.state.network = "offline";
      view.rerender(threadRoute());
      act(() => vi.advanceTimersByTime(30_000));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads the open chat as soon as the native app returns to the foreground", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    const view = renderThread();
    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(1));

    context.foregroundEpoch += 1;
    view.rerender(threadRoute());

    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(2));
    expect(context.refreshDetail).toHaveBeenLastCalledWith("thread", { force: true });
  });

  it("marks an unseen open thread as viewed only while the app is active", async () => {
    const api = threadApi();
    const unseen = {
      ...summary,
      state: "completed" as const,
      unread: true,
      unseen: true,
      updatedAt: 123,
    };
    const context = mockThreadConnection(api, unseen);
    context.appActive = false;
    const view = renderThread();

    expect(api.markViewed).not.toHaveBeenCalled();
    context.appActive = true;
    view.rerender(threadRoute());

    await waitFor(() =>
      expect(api.markViewed).toHaveBeenCalledWith("thread", { observedUpdatedAt: 123 }),
    );
  });

  it("deduplicates viewed marks per thread version and marks a newer outcome", async () => {
    const api = threadApi();
    const unseen = {
      ...summary,
      state: "completed" as const,
      unread: true,
      unseen: true,
      updatedAt: 123,
    };
    const context = mockThreadConnection(api, unseen);
    const view = renderThread();
    await waitFor(() => expect(api.markViewed).toHaveBeenCalledTimes(1));

    view.rerender(threadRoute());
    expect(api.markViewed).toHaveBeenCalledTimes(1);

    const newer = { ...unseen, updatedAt: 456 };
    context.state.snapshot.threads = [newer];
    context.state.details.thread = { ...context.state.details.thread, summary: newer };
    view.rerender(threadRoute());

    await waitFor(() => expect(api.markViewed).toHaveBeenCalledTimes(2));
    expect(api.markViewed).toHaveBeenLastCalledWith("thread", { observedUpdatedAt: 456 });
  });

  it("retries a failed viewed mark after the connection recovers", async () => {
    const api = threadApi();
    api.markViewed.mockRejectedValueOnce(new Error("offline"));
    const unseen = {
      ...summary,
      state: "completed" as const,
      unread: true,
      unseen: true,
      updatedAt: 123,
    };
    const context = mockThreadConnection(api, unseen);
    const view = renderThread();
    await waitFor(() => expect(api.markViewed).toHaveBeenCalledTimes(1));
    await act(async () => Promise.resolve());

    context.state.network = "offline";
    view.rerender(threadRoute());
    context.state.network = "connected";
    view.rerender(threadRoute());

    await waitFor(() => expect(api.markViewed).toHaveBeenCalledTimes(2));
  });

  it("does not poll completed chat content when only a plan is available", () => {
    vi.useFakeTimers();
    try {
      const completed = { ...summary, state: "completed" as const, updatedAt: 3 };
      const context = mockThreadConnection(threadApi(), completed, {
        turns: [
          {
            id: "turn",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "plan",
                id: "plan",
                status: "completed",
                text: "План",
                images: [],
                timestamp: 2,
                phase: null,
              },
            ],
          },
        ],
      });
      renderThread();

      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(499));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(1));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(5_000));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a completed chat that already has a final answer", () => {
    vi.useFakeTimers();
    try {
      const completed = { ...summary, state: "completed" as const, updatedAt: 3 };
      const context = mockThreadConnection(threadApi(), completed, {
        turns: [completedAgentTurn()],
      });
      renderThread();

      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(500));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending completed chat retry when the page closes", () => {
    vi.useFakeTimers();
    try {
      const completed = { ...summary, state: "completed" as const, updatedAt: 3 };
      const context = mockThreadConnection(threadApi(), completed, {
        turns: [
          {
            id: "turn",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "plan",
                id: "plan",
                status: "completed",
                text: "План",
                images: [],
                timestamp: 2,
                phase: null,
              },
            ],
          },
        ],
      });
      const view = renderThread();

      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
      view.unmount();
      act(() => vi.advanceTimersByTime(500));
      expect(context.refreshDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start content-based recovery reads when turn details disagree", async () => {
    const api = threadApi();
    const running = { ...summary, state: "running" as const, currentTurnId: "missing-turn" };
    const context = mockThreadConnection(api, running, {
      turns: [
        {
          id: "plan-turn",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          durationMs: 1,
          progress: progress(),
          items: [
            {
              type: "plan",
              id: "plan",
              status: "completed",
              text: "Одобренный план",
              images: [],
              timestamp: 2,
              phase: null,
            },
          ],
        },
      ],
    });
    const view = renderThread();

    expect(screen.getByText("Codex работает")).toBeInTheDocument();
    await waitFor(() => expect(context.refreshDetail).toHaveBeenCalledTimes(1));
    expect(context.refreshDetail).not.toHaveBeenCalledWith("thread", { authoritative: true });
    expect(context.forceRefreshDetail).not.toHaveBeenCalled();

    context.state.snapshot.threads = [{ ...running, state: "completed", currentTurnId: null }];
    context.state.details.thread = {
      ...context.state.details.thread,
      summary: { ...running, state: "completed", currentTurnId: null },
      turns: [
        {
          id: "stale-turn",
          status: "inProgress",
          startedAt: Date.now(),
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(screen.queryByText(/Codex работает/)).toBeNull();
    expect(context.refreshDetail).toHaveBeenCalledTimes(1);

    context.state.details.thread = {
      ...context.state.details.thread,
      turns: [
        {
          ...context.state.details.thread.turns[0]!,
          status: "completed",
          completedAt: Date.now(),
        },
      ],
    };
    view.rerender(threadRoute());
    expect(context.refreshDetail).toHaveBeenCalledTimes(1);
  });

  it("opens a loaded conversation at the bottom", () => {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => 900,
    });
    const api = threadApi();
    mockThreadConnection(api, summary);
    const view = renderThread();
    const scroll = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    expect(scroll.scrollTop).toBe(900);
    delete (HTMLElement.prototype as unknown as { scrollHeight?: number }).scrollHeight;
  });

  it("offers an explicit retry for a recording retained after reload", async () => {
    const api = threadApi();
    const initialDraft: ThreadDraft = {
      input: "Текущий черновик",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 20,
    };
    const context = mockThreadConnection(api, summary, { draft: initialDraft });
    context.pendingVoiceRecordingThreadIds = ["thread"];
    context.pendingVoiceRecordingErrors = {
      thread: "The draft changed before voice upload",
    };
    render(voiceThreadRoute());

    const retry = await screen.findByRole("button", { name: "Повторить сохранённую запись" });
    expect(
      screen.getByText(
        "Черновик изменился; сохранённая запись не была потеряна. Повторите восстановление.",
      ),
    ).toBeTruthy();
    fireEvent.click(retry);

    await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());
    expect(context.retryPendingVoiceRecording).toHaveBeenCalledWith({
      threadId: "thread",
      mode: "send",
      draft: expect.objectContaining({ input: "Текущий черновик" }),
      draftUpdatedAt: expect.any(Number),
    });
  });

  it("lets the user discard a stuck saved voice recording even without an error banner, disables actions while uploading, and clears local recovery error on completion", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const api = threadApi();
    let resolveNewUpload!: () => void;
    api.createVoiceTranscription.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNewUpload = () => resolve(null);
        }),
    );
    const context = mockThreadConnection(api, summary);
    let rejectRetry!: (error: Error) => void;
    context.retryPendingVoiceRecording.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );
    // Start with a pending recording that has no error text at all: discard must still be available.
    context.pendingVoiceRecordingThreadIds = ["thread"];
    context.pendingVoiceRecordingIds = ["stuck-recording"];
    context.pendingVoiceRecordingErrors = {};
    const view = render(voiceThreadRoute());

    const retry = await screen.findByRole("button", { name: "Повторить сохранённую запись" });
    const discard = screen.getByRole("button", { name: "Удалить запись" });
    expect(discard).toBeEnabled();

    // Starting a new voice upload must disable both retry and discard until it finishes.
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    await waitFor(() => expect(resolveNewUpload).toBeTypeOf("function"));
    expect(screen.getByRole("button", { name: "Повторить сохранённую запись" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeDisabled();
    act(() => resolveNewUpload());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Удалить запись" })).toBeEnabled(),
    );

    // Clicking retry disables discard while recovery is in flight.
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Удалить запись" })).toBeDisabled(),
    );

    act(() => {
      rejectRetry(new Error("Voice upload ID was reused for a different recording"));
    });

    expect(
      await screen.findByText(
        "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую.",
      ),
    ).toBeInTheDocument();
    const discardAfterError = screen.getByRole("button", { name: "Удалить запись" });
    expect(discardAfterError).toBeEnabled();

    fireEvent.click(discardAfterError);
    await waitFor(() =>
      expect(context.discardPendingVoiceRecording).toHaveBeenCalledWith("thread"),
    );

    // An unrelated higher-priority error (e.g. oversized file attachment) keeps discard visible.
    const oversized = new File(["x"], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(oversized, "size", { value: 101 * 1024 * 1024 });
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [oversized] } });
    expect(
      await screen.findByText("Размер одного файла не должен превышать 100 МБ"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeEnabled();

    // Clear the attachment error with a small image upload or test empty Error fallbacks directly.
    const smallFile = new File(["ok"], "ok.txt", { type: "text/plain" });
    api.uploadAttachment.mockResolvedValueOnce({
      id: "att-1",
      name: "ok.txt",
      path: "/work/project/ok.txt",
      mediaType: "text/plain",
      size: 2,
    });
    fireEvent.change(fileInput, { target: { files: [smallFile] } });
    await waitFor(() =>
      expect(
        screen.queryByText("Размер одного файла не должен превышать 100 МБ"),
      ).not.toBeInTheDocument(),
    );

    // An empty Error message falls back to the localized discard/upload failure texts.
    context.discardPendingVoiceRecording.mockRejectedValueOnce(new Error("   "));
    fireEvent.click(screen.getByRole("button", { name: "Удалить запись" }));
    expect(await screen.findByText("Не удалось удалить сохранённую запись")).toBeInTheDocument();

    context.retryPendingVoiceRecording.mockRejectedValueOnce(new Error("   "));
    fireEvent.click(screen.getByRole("button", { name: "Повторить сохранённую запись" }));
    expect(await screen.findByText("Не удалось отправить запись на сервер")).toBeInTheDocument();

    // Simulate background delivery clearing the pending recording after a failed retry error.
    context.pendingVoiceRecordingThreadIds = [];
    context.pendingVoiceRecordingIds = [];
    context.pendingVoiceRecordingErrors = {};
    view.rerender(voiceThreadRoute());

    await waitFor(() =>
      expect(screen.queryByText("Не удалось отправить запись на сервер")).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Повторить сохранённую запись" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Удалить запись" })).not.toBeInTheDocument();
  });

  it("shows a calm background delivery status while auto-retrying instead of red error and manual recovery buttons", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    context.pendingVoiceRecordingThreadIds = ["thread"];
    context.pendingVoiceRecordingIds = ["auto-retry-rec"];
    context.pendingVoiceRecordingErrors = {};
    context.pendingVoiceRecordingRetrying = { thread: "offline" };

    const view = render(voiceThreadRoute());

    expect(
      await screen.findByText(
        "Голосовое сообщение сохранено — отправим автоматически при восстановлении связи",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Повторить сохранённую запись" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Удалить запись" })).not.toBeInTheDocument();

    context.pendingVoiceRecordingRetrying = { thread: "retrying" };
    view.rerender(voiceThreadRoute());
    expect(
      await screen.findByText("Голосовое сообщение сохранено — отправляем в фоне"),
    ).toBeInTheDocument();

    // Permanent conflict switches back to explicit error banner + manual actions.
    context.pendingVoiceRecordingRetrying = {};
    context.pendingVoiceRecordingErrors = {
      thread: "The draft changed before voice upload",
    };
    view.rerender(voiceThreadRoute());
    expect(
      await screen.findByRole("button", { name: "Повторить сохранённую запись" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeInTheDocument();
    expect(
      screen.queryByText("Голосовое сообщение сохранено — отправляем в фоне"),
    ).not.toBeInTheDocument();

    // Delivery completion clears everything.
    context.pendingVoiceRecordingThreadIds = [];
    context.pendingVoiceRecordingIds = [];
    context.pendingVoiceRecordingErrors = {};
    context.pendingVoiceRecordingRetrying = {};
    view.rerender(voiceThreadRoute());
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Повторить сохранённую запись" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("waits for an in-flight image draft save before queuing voice and skips duplicate draft upload", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const api = threadApi();
    let resolveDraftSave!: (draft: ThreadDraft) => void;
    api.updateThreadDraft.mockImplementation(
      () =>
        new Promise<ThreadDraft>((resolve) => {
          resolveDraftSave = resolve;
        }),
    );
    api.createVoiceTranscription.mockResolvedValue(null);
    const context = mockThreadConnection(api, summary, { draft: null });
    const view = render(voiceThreadRoute());

    // Attach an image — triggers an immediate background PUT /draft.
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const photo = new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [photo] } });
    await waitFor(() => expect(api.updateThreadDraft).toHaveBeenCalledOnce());

    // Record and stop voice while PUT /draft is still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    // queueVoiceRecording must wait for the in-flight draft save rather than racing with it.
    await new Promise((resolve) => window.setTimeout(resolve, 20));
    expect(context.queueVoiceRecording).not.toHaveBeenCalled();

    const savedBody = api.updateThreadDraft.mock.calls[0]![1];
    await act(async () => {
      resolveDraftSave({ ...savedBody, updatedAt: 500 });
    });

    await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
    expect(context.queueVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread",
        draftUpdatedAt: 500,
        serverDraftUpdatedAt: 500,
        draft: expect.objectContaining({
          images: [expect.objectContaining({ name: "photo.png" })],
        }),
      }),
    );
    expect(api.updateThreadDraft).toHaveBeenCalledOnce();
  });

  it("blocks background draft saves while a pending voice recording is queued for the thread", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary, { draft: null });
    context.pendingVoiceRecordingThreadIds = ["thread"];
    context.pendingVoiceRecordingIds = ["pending-voice"];
    context.pendingVoiceRecordingRetrying = { thread: "offline" };
    const view = render(voiceThreadRoute());

    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const photo = new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [photo] } });

    await new Promise((resolve) => window.setTimeout(resolve, 30));
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
  });

  it("transitions to calm background delivery status without voiceRecoveryError on temporary 409 during manual retry", async () => {
    const api = threadApi();
    const context = mockThreadConnection(api, summary);
    context.pendingVoiceRecordingThreadIds = ["thread"];
    context.pendingVoiceRecordingIds = ["stuck-rec"];
    context.pendingVoiceRecordingErrors = { thread: "The draft changed before voice upload" };
    context.pendingVoiceRecordingRetrying = {};
    let rejectRetry!: (error: unknown) => void;
    context.retryPendingVoiceRecording.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );

    const view = render(voiceThreadRoute());
    const retry = await screen.findByRole("button", { name: "Повторить сохранённую запись" });
    fireEvent.click(retry);
    await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());

    await act(async () => {
      context.pendingVoiceRecordingErrors = {};
      context.pendingVoiceRecordingRetrying = { thread: "retrying" };
      rejectRetry(
        new ApiClientError(
          "conflict",
          "Voice transcription is already active in this session",
          409,
        ),
      );
      await Promise.resolve();
    });
    view.rerender(voiceThreadRoute());

    expect(
      await screen.findByText("Голосовое сообщение сохранено — отправляем в фоне"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Повторить сохранённую запись" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      "Retry or reconcile the previous voice delivery before creating another",
      "Сначала повторите или удалите предыдущую голосовую запись, прежде чем отправлять новую.",
    ],
    ["Unexpected server conflict", "Unexpected server conflict"],
  ])(
    "shows error and manual recovery buttons instead of background spinner on non-whitelisted 409: %s",
    async (serverMessage, expectedText) => {
      const api = threadApi();
      const context = mockThreadConnection(api, summary);
      context.pendingVoiceRecordingThreadIds = ["thread"];
      context.pendingVoiceRecordingIds = ["stuck-rec"];
      context.pendingVoiceRecordingErrors = { thread: "The draft changed before voice upload" };
      context.pendingVoiceRecordingRetrying = {};
      let rejectRetry!: (error: unknown) => void;
      context.retryPendingVoiceRecording.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectRetry = reject;
          }),
      );

      const view = render(voiceThreadRoute());
      fireEvent.click(await screen.findByRole("button", { name: "Повторить сохранённую запись" }));
      await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());

      await act(async () => {
        context.pendingVoiceRecordingErrors = { thread: serverMessage };
        context.pendingVoiceRecordingRetrying = {};
        rejectRetry(new ApiClientError("conflict", serverMessage, 409));
        await Promise.resolve();
      });
      view.rerender(voiceThreadRoute());

      expect(await screen.findByRole("alert")).toHaveTextContent(expectedText);
      expect(
        screen.queryByText("Голосовое сообщение сохранено — отправляем в фоне"),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Повторить сохранённую запись" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Удалить запись" })).toBeEnabled();
    },
  );

  it("isolates voiceRecoveryPending, voiceDiscardPending, and voiceRecoveryError per thread across navigation", async () => {
    const api = threadApi();
    const other = { ...summary, id: "other", title: "Другая задача" };
    const context = mockThreadConnection(api, summary);
    const details = context.state.details as Record<string, ThreadDetail>;
    context.state.snapshot.threads = [summary, other];
    details.other = {
      summary: other,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: null,
    };
    context.pendingVoiceRecordingThreadIds = ["thread", "other"];
    context.pendingVoiceRecordingIds = ["rec-a", "rec-b"];
    context.pendingVoiceRecordingErrors = {};
    context.pendingVoiceRecordingRetrying = {};

    let rejectRetryA!: (error: Error) => void;
    context.retryPendingVoiceRecording.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetryA = reject;
        }),
    );
    let rejectDiscardB!: (error: Error) => void;
    context.discardPendingVoiceRecording.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDiscardB = reject;
        }),
    );

    render(voiceThreadRoute());

    // Start manual retry on thread A, then switch to thread B while A's retry is in flight.
    fireEvent.click(await screen.findByRole("button", { name: "Повторить сохранённую запись" }));
    await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeDisabled();

    fireEvent.click(screen.getByRole("link", { name: "Открыть B" }));
    await screen.findByRole("heading", { name: "Другая задача" });

    // Thread B's buttons must NOT be disabled by thread A's in-flight retry.
    expect(screen.getByRole("button", { name: "Повторить сохранённую запись" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeEnabled();

    // Thread A's late failure must NOT leak into thread B's UI.
    await act(async () => {
      rejectRetryA(new Error("Thread A permanent failure"));
      await Promise.resolve();
    });
    expect(screen.queryByText("Thread A permanent failure")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Start discard on thread B, then check its failure stays on B without breaking when switching away.
    fireEvent.click(screen.getByRole("button", { name: "Удалить запись" }));
    await waitFor(() => expect(context.discardPendingVoiceRecording).toHaveBeenCalledWith("other"));
    expect(screen.getByRole("button", { name: "Повторить сохранённую запись" })).toBeDisabled();

    await act(async () => {
      rejectDiscardB(new Error("Thread B discard failure"));
      await Promise.resolve();
    });
    expect(await screen.findByText("Thread B discard failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Удалить запись" })).toBeEnabled();
  });

  it("uploads voice for its source session and leaves other sessions usable", async () => {
    installMediaRecorder(async () => {
      return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    });
    let resolveAccepted:
      | ((value: {
          id: string;
          threadId: string;
          mode: "send";
          status: "queued";
          createdAt: number;
          startedAt: null;
          audioDurationMs: number;
          estimatedTotalSeconds: null;
          error: null;
        }) => void)
      | undefined;
    const api = threadApi();
    api.createVoiceTranscription.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAccepted = resolve;
        }),
    );
    const initialDraft: ThreadDraft = {
      input: "Начало конец",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 1,
    };
    const context = mockThreadConnection(api, summary, { draft: initialDraft });
    const other = { ...summary, id: "other", title: "Другая задача" };
    const details = context.state.details as Record<string, ThreadDetail>;
    context.state.snapshot.threads = [summary, other];
    details.other = {
      summary: other,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: null,
    };
    render(voiceThreadRoute());

    const textarea = (await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea).toHaveValue("Начало конец"));
    textarea.setSelectionRange(7, 7);
    fireEvent.select(textarea);
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });
    fireEvent.click(screen.getByRole("link", { name: "Открыть B" }));

    await screen.findByRole("heading", { name: "Другая задача" });
    await waitFor(() => expect(api.createVoiceTranscription).toHaveBeenCalledOnce());
    expect(context.queueVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread",
        draft: expect.objectContaining({ input: "Начало конец" }),
      }),
    );
    expect(api.updateThreadDraft).not.toHaveBeenCalled();
    expect(api.createVoiceTranscription).toHaveBeenCalledWith(
      "thread",
      expect.objectContaining({ type: "audio/webm;codecs=opus" }),
      expect.objectContaining({
        mode: "send",
        selectionStart: 7,
        selectionEnd: 7,
        draftUpdatedAt: expect.any(Number),
      }),
    );
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).not.toHaveAttribute(
      "readonly",
    );
    resolveAccepted?.({
      id: "voice",
      threadId: "thread",
      mode: "send",
      status: "queued",
      createdAt: Date.now(),
      startedAt: null,
      audioDurationMs: 1,
      estimatedTotalSeconds: null,
      error: null,
    });
  });

  it.each([
    { running: false, storedMode: "draft", expectedMode: "send" },
    { running: false, storedMode: "send", expectedMode: "send" },
    { running: true, storedMode: "draft", expectedMode: "steer" },
    { running: true, storedMode: "send", expectedMode: "steer" },
  ] as const)(
    "routes voice to $expectedMode when running=$running with legacy preference=$storedMode",
    async ({ running, storedMode, expectedMode }) => {
      localStorage.setItem("codexnest.voiceInputMode", storedMode);
      installMediaRecorder(async () => {
        return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
      });
      const api = threadApi();
      api.createVoiceTranscription.mockImplementation(() => new Promise(() => undefined));
      const thread = running
        ? { ...summary, state: "running" as const, currentTurnId: "turn" }
        : summary;
      mockThreadConnection(api, thread, {
        draft: {
          input: "Черновик",
          images: [],
          goalMode: false,
          annotations: [],
          updatedAt: 1,
        },
      });
      const view = render(voiceThreadRoute());
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", {
            name: running ? "Направить текущую задачу" : "Сообщение для Codex",
          }),
        ).toHaveValue("Черновик"),
      );

      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

      await waitFor(() =>
        expect(api.createVoiceTranscription).toHaveBeenCalledWith(
          "thread",
          expect.any(Blob),
          expect.objectContaining({ mode: expectedMode }),
        ),
      );
      expect(Boolean(view.container.querySelector(".voice-transcription-message"))).toBe(true);
    },
  );

  it("uses the agent state at recording stop rather than recording start", async () => {
    installMediaRecorder(async () => {
      return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    });
    const api = threadApi();
    api.createVoiceTranscription.mockImplementation(() => new Promise(() => undefined));
    const context = mockThreadConnection(api, summary);
    const view = render(voiceThreadRoute());

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    const stop = await screen.findByRole("button", { name: "Остановить запись" });
    const running = { ...summary, state: "running" as const, currentTurnId: "turn" };
    context.state.snapshot.threads = [running];
    context.state.details.thread.summary = running;
    view.rerender(voiceThreadRoute());
    fireEvent.click(stop);

    await waitFor(() =>
      expect(api.createVoiceTranscription).toHaveBeenCalledWith(
        "thread",
        expect.any(Blob),
        expect.objectContaining({ mode: "steer" }),
      ),
    );
  });

  it("hides questions during voice upload and restores the same form after an upload error", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const api = threadApi();
    let rejectUpload!: (error: Error) => void;
    api.createVoiceTranscription.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectUpload = reject;
        }),
    );
    const context = mockThreadConnection(
      api,
      { ...summary, state: "needsAttention", currentTurnId: "turn" },
      {
        attention: [pendingInputRequest()],
        draft: {
          input: "Текст к записи",
          images: [],
          goalMode: false,
          annotations: [],
          updatedAt: 1,
        },
      },
    );
    const view = render(voiceThreadRoute());
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Несохранённый ответ" },
    });
    const composer = within(view.container.querySelector(".composer")! as HTMLElement);
    fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
    await composer.findByRole("button", { name: "Остановить запись" });
    expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();
    fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));
    await waitFor(() =>
      expect(context.queueVoiceRecording).toHaveBeenCalledWith(
        expect.objectContaining({ dismissUserInput: { turnId: "turn", itemId: "question" } }),
      ),
    );
    expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
    const uploading = await screen.findByRole("status", { name: "Отправляем запись" });
    expect(uploading).toHaveTextContent("Текст к записи");
    expect(composer.getByRole("textbox", { name: "Направить текущую задачу" })).toHaveValue("");
    await act(async () => rejectUpload(new Error("Upload failed")));
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Несохранённый ответ");
    expect(composer.getByRole("textbox", { name: "Направить текущую задачу" })).toHaveValue(
      "Текст к записи",
    );
  });

  it.each(["failed", "cancelled", "draft"])("restores questions for a %s voice job", (outcome) => {
    const context = mockThreadConnection(
      threadApi(),
      { ...summary, state: "needsAttention", currentTurnId: "turn" },
      { attention: [pendingInputRequest()] },
    );
    const job: VoiceTranscriptionJob = {
      id: "voice",
      threadId: "thread",
      mode: "queue",
      status: "transcribing",
      createdAt: 2,
      startedAt: 2,
      audioDurationMs: 1000,
      estimatedTotalSeconds: null,
      error: null,
      dismissUserInput: { turnId: "turn", itemId: "question" },
    };
    context.state.snapshot.voiceTranscriptions = [job];
    const view = render(voiceThreadRoute());
    expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
    context.state.snapshot.voiceTranscriptions =
      outcome === "cancelled"
        ? []
        : [
            {
              ...job,
              ...(outcome === "failed"
                ? { status: "failed" as const, error: "No speech" }
                : { mode: "draft" as const }),
            },
          ];
    view.rerender(voiceThreadRoute());
    expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();
  });

  it("hides blocking userInput without sending dismissUserInput during voice upload in supportsSteering and restores on upload error", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      installMediaRecorder(
        async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      );
      const api = threadApi();
      let rejectUpload!: (error: Error) => void;
      api.createVoiceTranscription.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectUpload = reject;
          }),
      );
      const context = mockThreadConnection(
        api,
        { ...summary, state: "needsAttention", currentTurnId: "turn" },
        {
          attention: [pendingInputRequest()],
        },
      );
      const view = render(voiceThreadRoute());
      fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
        target: { value: "Черновик ответа" },
      });
      const composer = within(view.container.querySelector(".composer")! as HTMLElement);
      fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
      await composer.findByRole("button", { name: "Остановить запись" });
      expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();
      fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));

      await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
      expect(context.queueVoiceRecording.mock.calls[0]?.[0]).not.toHaveProperty("dismissUserInput");
      expect(context.queueVoiceRecording.mock.calls[0]?.[0]?.mode).toBe("steer");
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

      await act(async () => rejectUpload(new Error("Upload failed")));
      expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Черновик ответа");
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it.each(["failed", "cancelled", "draft"] as const)(
    "keeps blocking userInput hidden during voice transcription in supportsSteering and restores on %s outcome",
    async (outcome) => {
      const originalSteering = application.supportsSteering;
      application.supportsSteering = true;
      try {
        installMediaRecorder(
          async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
        );
        const api = threadApi();
        const job: VoiceTranscriptionJob = {
          id: "voice-steer-1",
          threadId: "thread",
          mode: "steer",
          status: "transcribing",
          createdAt: 2,
          startedAt: 2,
          audioDurationMs: 1000,
          estimatedTotalSeconds: null,
          error: null,
        };
        const firstQuestion = pendingInputRequest("question-1");
        const context = mockThreadConnection(
          api,
          { ...summary, state: "needsAttention", currentTurnId: "turn" },
          { attention: [firstQuestion] },
        );
        context.queueVoiceRecording.mockImplementation(async () => {
          context.state.snapshot.voiceTranscriptions = [job];
        });
        const view = render(voiceThreadRoute());
        fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
          target: { value: "Сохранённый черновик" },
        });
        const composer = within(view.container.querySelector(".composer")! as HTMLElement);
        fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
        await composer.findByRole("button", { name: "Остановить запись" });
        fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));

        await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
        expect(context.queueVoiceRecording.mock.calls[0]?.[0]).not.toHaveProperty(
          "dismissUserInput",
        );
        view.rerender(voiceThreadRoute());
        expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

        // A new question arriving in the same turnId while voice is transcribing must be visible.
        const secondQuestion: AttentionRequest = {
          ...pendingInputRequest("question-2"),
          id: "attention-voice-2",
        };
        context.state.snapshot.attention = [firstQuestion, secondQuestion];
        view.rerender(voiceThreadRoute());
        expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(1);
        expect(view.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(1);

        // Removing the second question and failing/cancelling/drafting the voice job restores the first form.
        context.state.snapshot.attention = [firstQuestion];
        context.state.snapshot.voiceTranscriptions =
          outcome === "cancelled"
            ? []
            : [
                {
                  ...job,
                  ...(outcome === "failed"
                    ? { status: "failed" as const, error: "No speech" }
                    : { mode: "draft" as const }),
                },
              ];
        view.rerender(voiceThreadRoute());
        expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue(
          "Сохранённый черновик",
        );
      } finally {
        application.supportsSteering = originalSteering;
      }
    },
  );

  it("keeps blocking userInput hidden across ThreadPage unmount/remount during voice upload and transcribing, and keeps hidden when voice:<jobId> materializes without voiceRemoval", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      installMediaRecorder(
        async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      );
      const api = threadApi();
      let resolveUpload!: () => void;
      const job: VoiceTranscriptionJob = {
        id: "voice-remount-1",
        threadId: "thread",
        mode: "steer",
        status: "transcribing",
        createdAt: 2,
        startedAt: 2,
        audioDurationMs: 1000,
        estimatedTotalSeconds: null,
        error: null,
      };
      const context = mockThreadConnection(
        api,
        { ...summary, state: "needsAttention", currentTurnId: "turn" },
        {
          attention: [pendingInputRequest()],
          turns: [
            {
              id: "turn",
              status: "inProgress",
              startedAt: 1,
              completedAt: null,
              durationMs: null,
              progress: progress(),
              items: [],
            },
          ],
        },
      );
      context.queueVoiceRecording.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveUpload = () => {
              context.state.snapshot.voiceTranscriptions = [job];
              resolve();
            };
          }),
      );

      const view = render(voiceThreadRoute());
      const composer = within(view.container.querySelector(".composer")! as HTMLElement);
      fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
      await composer.findByRole("button", { name: "Остановить запись" });
      fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));

      await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

      // Remount during in-flight voice upload: question stays hidden.
      view.unmount();
      const duringUpload = render(voiceThreadRoute());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

      // Upload resolves and voice job starts transcribing; remount again: question stays hidden.
      await act(async () => resolveUpload());
      duringUpload.rerender(voiceThreadRoute());
      duringUpload.unmount();
      const duringTranscribing = render(voiceThreadRoute());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

      // Voice job disappears without voiceRemoval, while server materialized voice:<jobId> in turns.
      context.state.snapshot.voiceTranscriptions = [];
      context.state.details.thread.turns[0]!.items.push({
        type: "userMessage",
        id: `voice:${job.id}`,
        status: "completed",
        text: "Голосовое указание",
        images: [],
        timestamp: 3,
        phase: null,
      });
      duringTranscribing.rerender(voiceThreadRoute());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("does not hide blocking userInput during voice upload or retry when a blocking approval is open in supportsSteering", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      installMediaRecorder(
        async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      );
      const api = threadApi();
      api.createVoiceTranscription.mockImplementation(() => new Promise(() => undefined));
      const approval: AttentionRequest = {
        id: "approval-voice",
        kind: "commandApproval",
        threadId: "thread",
        turnId: "turn",
        itemId: "cmd",
        createdAt: 2,
        command: "npm test",
        cwd: "/work/project",
        reason: "Run tests",
        networkHost: null,
        canAcceptForSession: true,
        proposedPolicyChanges: [],
      };
      const context = mockThreadConnection(
        api,
        { ...summary, state: "needsAttention", currentTurnId: "turn" },
        { attention: [approval, pendingInputRequest()] },
      );
      const view = render(voiceThreadRoute());
      const composer = within(view.container.querySelector(".composer")! as HTMLElement);
      fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
      await composer.findByRole("button", { name: "Остановить запись" });
      fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));

      await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
      expect(view.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(0);
      expect(view.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(2);

      // Same for retrying a recovered pending voice recording while approval is open.
      context.pendingVoiceRecordingThreadIds = ["thread"];
      context.retryPendingVoiceRecording.mockImplementation(() => new Promise(() => undefined));
      view.unmount();
      const retryView = render(voiceThreadRoute());
      fireEvent.click(screen.getByRole("button", { name: "Повторить сохранённую запись" }));
      await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());
      expect(retryView.container.querySelectorAll(".attention-card[hidden]")).toHaveLength(0);
      expect(retryView.container.querySelectorAll(".attention-card:not([hidden])")).toHaveLength(2);
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("restores blocking userInput when pendingVoiceRecordingErrors reports a voice upload error in supportsSteering", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      installMediaRecorder(
        async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      );
      const api = threadApi();
      const context = mockThreadConnection(
        api,
        { ...summary, state: "needsAttention", currentTurnId: "turn" },
        { attention: [pendingInputRequest()] },
      );
      context.queueVoiceRecording.mockImplementation(() => new Promise(() => undefined));
      const view = render(voiceThreadRoute());
      const composer = within(view.container.querySelector(".composer")! as HTMLElement);
      fireEvent.click(composer.getByRole("button", { name: "Начать запись" }));
      await composer.findByRole("button", { name: "Остановить запись" });
      fireEvent.click(composer.getByRole("button", { name: "Остановить запись" }));

      await waitFor(() => expect(context.queueVoiceRecording).toHaveBeenCalledOnce());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();

      context.pendingVoiceRecordingErrors = { thread: "Network error" };
      view.rerender(voiceThreadRoute());
      await waitFor(() =>
        expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible(),
      );
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("keeps blocking userInput hidden across retryRecoveredVoiceRecording when pendingVoiceRecordingErrors had a stale error, then stays hidden while transcribing", async () => {
    const originalSteering = application.supportsSteering;
    application.supportsSteering = true;
    try {
      const api = threadApi();
      const job: VoiceTranscriptionJob = {
        id: "voice-retry-1",
        threadId: "thread",
        mode: "steer",
        status: "transcribing",
        createdAt: 2,
        startedAt: 2,
        audioDurationMs: 1000,
        estimatedTotalSeconds: null,
        error: null,
      };
      const context = mockThreadConnection(
        api,
        { ...summary, state: "needsAttention", currentTurnId: "turn" },
        { attention: [pendingInputRequest()] },
      );
      context.pendingVoiceRecordingThreadIds = ["thread"];
      context.pendingVoiceRecordingErrors = { thread: "Upload failed" };

      let resolveRetry!: () => void;
      context.retryPendingVoiceRecording.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveRetry = () => {
              context.pendingVoiceRecordingThreadIds = [];
              context.pendingVoiceRecordingErrors = {};
              context.state.snapshot.voiceTranscriptions = [job];
              resolve();
            };
          }),
      );

      const view = render(voiceThreadRoute());
      expect(screen.getByRole("region", { name: "Требуется внимание" })).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Повторить сохранённую запись" }));
      await waitFor(() => expect(context.retryPendingVoiceRecording).toHaveBeenCalledOnce());

      // Even while stale pendingVoiceRecordingErrors.thread has not cleared yet, question stays hidden during retry upload.
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
      expect(view.container.querySelector(".attention-stack")).toHaveAttribute("hidden");

      // After retry succeeds and voice job starts transcribing, question stays hidden.
      await act(async () => resolveRetry());
      view.rerender(voiceThreadRoute());
      expect(screen.queryByRole("region", { name: "Требуется внимание" })).toBeNull();
      expect(view.container.querySelector(".attention-stack")).toHaveAttribute("hidden");
    } finally {
      application.supportsSteering = originalSteering;
    }
  });

  it("blocks for a remote voice job without presenting it as a local recording", async () => {
    const context = mockThreadConnection(threadApi(), summary, {
      draft: {
        input: "Оставить в поле",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 1,
      },
    });
    context.state.snapshot.voiceTranscriptions = [
      {
        id: "voice",
        threadId: "thread",
        mode: "draft",
        status: "queued",
        createdAt: Date.now(),
        startedAt: null,
        audioDurationMs: 2_000,
        estimatedTotalSeconds: null,
        error: null,
      },
    ];
    const view = render(voiceThreadRoute());

    const microphone = view.container.querySelector<HTMLButtonElement>("button.microphone");
    expect(microphone).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveAttribute(
      "readonly",
    );
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(
      "Оставить в поле",
    );
    expect(microphone!).toBeDisabled();
    expect(within(microphone!).queryByText("0:00")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Отменить обработку записи" }));
    await waitFor(() =>
      expect(context.api.cancelVoiceTranscription).toHaveBeenCalledWith("thread"),
    );
  });

  it.each(["send", "queue", "steer"] as const)(
    "restores a %s transcription countdown as a user bubble",
    async (mode) => {
      const context = mockThreadConnection(threadApi(), {
        ...summary,
        state: "completed",
        unread: true,
      });
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice",
          threadId: "thread",
          mode,
          status: "queued",
          createdAt: Date.now(),
          startedAt: null,
          audioDurationMs: 2_000,
          estimatedTotalSeconds: 10,
          error: null,
        },
      ];
      const view = render(voiceThreadRoute());

      const queued = await screen.findByRole("status", { name: "На сервере · ожидание" });
      expect(queued).toHaveTextContent("0:00");
      expect(queued.querySelector(".voice-transcription-status-label")).toHaveClass("working-text");

      context.state.snapshot.voiceTranscriptions[0] = {
        ...context.state.snapshot.voiceTranscriptions[0]!,
        status: "transcribing",
        startedAt: Date.now() - 2_000,
      };
      view.rerender(voiceThreadRoute());

      const progress = await screen.findByRole("status", { name: "Распознаём" });
      expect(progress).toHaveClass("message", "userMessage", "voice-transcription-message");
      expect(progress).toHaveTextContent("Распознаём");
      expect(progress.querySelector(".voice-transcription-status-label")).toHaveClass(
        "working-text",
      );
      expect(progress.querySelector(".voice-transcription-timer")).not.toHaveClass("working-text");
      expect(progress).toHaveTextContent("≈0:08");
      expect(view.container.querySelector(".composer .microphone")).not.toHaveClass("timing");
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveAttribute(
        "readonly",
      );
      expect(screen.queryByRole("button", { name: "Закончить" })).toBeNull();
    },
  );

  it.each(["failed", "cancelled"] as const)(
    "shows the pending voice draft in the chat and restores it when %s",
    async (outcome) => {
      const draft: ThreadDraft = {
        input: "Проверь этот скриншот",
        images: [{ id: "image", name: "screen.png", url: "data:image/png;base64,AA==" }],
        files: [
          {
            id: "file",
            name: "notes.txt",
            path: "/work/project/notes.txt",
            size: 12,
            mediaType: "text/plain",
          },
        ],
        goalMode: false,
        annotations: [],
        updatedAt: 1,
      };
      const context = mockThreadConnection(threadApi(), summary, { draft });
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice",
          threadId: "thread",
          mode: "send",
          status: "transcribing",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: null,
        },
      ];
      const view = render(voiceThreadRoute());

      const progress = await screen.findByRole("status", { name: "Распознаём" });
      expect(progress).toHaveTextContent("Проверь этот скриншот");
      expect(within(progress).getByRole("button", { name: "Открыть изображение 1" })).toBeVisible();
      expect(within(progress).getByRole("button", { name: "notes.txt" })).toBeVisible();
      expect(
        progress
          .querySelector(".voice-transcription-status")!
          .compareDocumentPosition(within(progress).getByText("Проверь этот скриншот")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveAttribute(
        "readonly",
      );
      expect(view.container.querySelector(".composer-attachments")).toBeNull();

      if (outcome === "failed") {
        context.state.snapshot.voiceTranscriptions[0] = {
          ...context.state.snapshot.voiceTranscriptions[0]!,
          status: "failed",
          error: "No speech",
        };
      } else {
        context.state.snapshot.voiceTranscriptions = [];
      }
      view.rerender(voiceThreadRoute());

      expect(screen.queryByRole("status", { name: "Распознаём" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue(
        "Проверь этот скриншот",
      );
      expect(screen.getByRole("button", { name: "Открыть изображение screen.png" })).toBeVisible();
      expect(screen.getByText("notes.txt")).toBeVisible();
    },
  );

  it("shows a recovered local draft in the voice bubble when history is unavailable", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    Reflect.deleteProperty(context.state.details, "thread");
    context.refreshDetail.mockRejectedValue(
      new ApiClientError("not_found", "Session history is unavailable", 404),
    );
    loadLocalDraft.mockResolvedValue({
      value: {
        input: "Сохранённый текст",
        images: [{ id: "image", name: "screen.png", url: "data:image/png;base64,AA==" }],
        goalMode: false,
        annotations: [],
      },
      updatedAt: 2,
    });
    context.state.snapshot.voiceTranscriptions = [
      {
        id: "voice",
        threadId: "thread",
        mode: "send",
        status: "transcribing",
        createdAt: Date.now(),
        startedAt: Date.now(),
        audioDurationMs: 2_000,
        estimatedTotalSeconds: null,
        error: null,
      },
    ];
    render(voiceThreadRoute());

    const progress = await screen.findByRole("status", { name: "Распознаём" });
    await waitFor(() => expect(progress).toHaveTextContent("Сохранённый текст"));
    expect(within(progress).getByRole("button", { name: "Открыть изображение 1" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Повторить загрузку истории" })).toBeVisible();
  });

  it("hides an automatic transcription bubble once its queued message materializes", () => {
    const context = mockThreadConnection(threadApi(), summary, {
      draft: {
        input: "Черновик",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 1,
      },
      queuedMessages: [
        {
          id: "voice",
          threadId: "thread",
          text: "Распознанный текст",
          createdAt: Date.now(),
          status: "queued",
        },
      ],
    });
    context.state.snapshot.voiceTranscriptions = [
      {
        id: "voice",
        threadId: "thread",
        mode: "send",
        status: "applying",
        createdAt: Date.now() - 3_000,
        startedAt: Date.now() - 2_000,
        audioDurationMs: 2_000,
        estimatedTotalSeconds: 2,
        error: null,
      },
    ];
    const view = render(voiceThreadRoute());

    expect(view.container.querySelector(".voice-transcription-message")).toBeNull();
    expect(screen.getByText("Распознанный текст")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
  });

  it("restores a failed voice job without keeping the composer locked", async () => {
    installMediaRecorder(async () => {
      return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    });
    const context = mockThreadConnection(threadApi(), summary);
    context.state.snapshot.voiceTranscriptions = [
      {
        id: "voice",
        threadId: "thread",
        mode: "draft",
        status: "failed",
        createdAt: Date.now(),
        startedAt: Date.now(),
        audioDurationMs: 2_000,
        estimatedTotalSeconds: null,
        error: "No speech was detected in the recording",
      },
    ];
    render(voiceThreadRoute());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "В записи не обнаружена речь. Проверьте микрофон и запишите ещё раз.",
    );
    expect(alert).toHaveClass("voice-transcription-error");
    expect(alert.querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).not.toHaveAttribute(
      "readonly",
    );
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(within(alert).queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(within(alert).getByRole("button", { name: "Закрыть" })).toBeEnabled();
  });

  it("retries a failed server voice job in chat on non-Codex providers with pending lock", async () => {
    const originalIsCodex = application.isCodex;
    application.isCodex = false;
    try {
      const api = threadApi();
      let resolveRetry!: () => void;
      api.retryVoiceTranscription.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveRetry = resolve;
          }),
      );
      const context = mockThreadConnection(api, summary);
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice-failed",
          threadId: "thread",
          mode: "send",
          status: "failed",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: "Voice transcription failed; the recording is saved for retry",
        },
      ];
      render(voiceThreadRoute());

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveClass("voice-transcription-error");
      expect(alert).toHaveTextContent(
        "Не удалось распознать голосовое сообщение; запись сохранена — можно повторить.",
      );
      const retryButton = within(alert).getByRole("button", { name: "Повторить" });
      const dismissButton = within(alert).getByRole("button", { name: "Закрыть" });
      expect(retryButton).toBeEnabled();
      expect(dismissButton).toBeEnabled();

      fireEvent.click(retryButton);
      await waitFor(() =>
        expect(api.retryVoiceTranscription).toHaveBeenCalledWith("thread", "voice-failed"),
      );
      expect(within(alert).getByRole("button", { name: "Повторяем…" })).toBeDisabled();
      expect(dismissButton).toBeDisabled();

      await act(async () => {
        resolveRetry();
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(within(alert).getByRole("button", { name: "Повторить" })).toBeEnabled(),
      );
      expect(dismissButton).toBeEnabled();
    } finally {
      application.isCodex = originalIsCodex;
    }
  });

  it("keeps Retry and Close buttons visible and clickable when failed voice job retry or dismiss errors, and handles blank job error", async () => {
    const originalIsCodex = application.isCodex;
    application.isCodex = false;
    try {
      const api = threadApi();
      api.retryVoiceTranscription.mockRejectedValueOnce(
        new ApiClientError("conflict", "Voice recording is no longer available", 409),
      );
      api.cancelVoiceTranscription.mockRejectedValueOnce(
        new ApiClientError(
          "conflict",
          "Voice input is already being queued; manage its message in the queue",
          409,
        ),
      );
      const context = mockThreadConnection(api, summary);
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice-failed",
          threadId: "thread",
          mode: "send",
          status: "failed",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: "   ",
        },
      ];
      const view = render(voiceThreadRoute());

      // Blank/whitespace job error still shows fallback banner and both action buttons.
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveClass("voice-transcription-error");
      expect(alert).toHaveTextContent("Не удалось распознать запись");
      expect(within(alert).getByRole("button", { name: "Повторить" })).toBeEnabled();
      expect(within(alert).getByRole("button", { name: "Закрыть" })).toBeEnabled();

      // Failing retry displays localized error inside the same banner without hiding the buttons.
      fireEvent.click(within(alert).getByRole("button", { name: "Повторить" }));
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent("Голосовая запись больше недоступна."),
      );
      const alertAfterRetry = screen.getByRole("alert");
      expect(alertAfterRetry).toHaveClass("voice-transcription-error");
      expect(within(alertAfterRetry).getByRole("button", { name: "Повторить" })).toBeEnabled();
      expect(within(alertAfterRetry).getByRole("button", { name: "Закрыть" })).toBeEnabled();

      // Failing dismiss also keeps both buttons visible and enabled.
      fireEvent.click(within(alertAfterRetry).getByRole("button", { name: "Закрыть" }));
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Голосовое сообщение уже добавляется в очередь. Управляйте им в очереди сообщений.",
        ),
      );
      const alertAfterDismiss = screen.getByRole("alert");
      expect(alertAfterDismiss).toHaveClass("voice-transcription-error");
      expect(within(alertAfterDismiss).getByRole("button", { name: "Повторить" })).toBeEnabled();
      expect(within(alertAfterDismiss).getByRole("button", { name: "Закрыть" })).toBeEnabled();

      // When the job changes or exits failed status, the action error clears.
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice-failed-2",
          threadId: "thread",
          mode: "send",
          status: "failed",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: "Voice transcription failed",
        },
      ];
      view.rerender(voiceThreadRoute());
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Не удалось распознать голосовое сообщение.",
        ),
      );
    } finally {
      application.isCodex = originalIsCodex;
    }
  });

  it("isolates voiceCancellationPending and failed voice action errors per thread across navigation", async () => {
    const originalIsCodex = application.isCodex;
    application.isCodex = false;
    try {
      const api = threadApi();
      const other = { ...summary, id: "other", title: "Другая задача" };
      const context = mockThreadConnection(api, summary);
      const details = context.state.details as Record<string, ThreadDetail>;
      context.state.snapshot.threads = [summary, other];
      details.other = {
        summary: other,
        turns: [],
        queuedMessages: [],
        olderTurnsCursor: null,
        draft: null,
      };
      context.state.snapshot.voiceTranscriptions = [
        {
          id: "voice-a",
          threadId: "thread",
          mode: "send",
          status: "failed",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: "Voice transcription failed; the recording is saved for retry",
        },
        {
          id: "voice-b",
          threadId: "other",
          mode: "send",
          status: "failed",
          createdAt: Date.now(),
          startedAt: Date.now(),
          audioDurationMs: 2_000,
          estimatedTotalSeconds: null,
          error: "Voice transcription failed; the recording is saved for retry",
        },
      ];

      let rejectCancelA!: (error: Error) => void;
      api.cancelVoiceTranscription.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectCancelA = reject;
          }),
      );

      render(voiceThreadRoute());
      const alertA = await screen.findByRole("alert");
      fireEvent.click(within(alertA).getByRole("button", { name: "Закрыть" }));
      await waitFor(() => expect(api.cancelVoiceTranscription).toHaveBeenCalledWith("thread"));
      expect(within(alertA).getByRole("button", { name: "Повторить" })).toBeDisabled();
      expect(within(alertA).getByRole("button", { name: "Закрыть" })).toBeDisabled();

      // Switch to thread B while thread A's cancellation is still in flight.
      fireEvent.click(screen.getByRole("link", { name: "Открыть B" }));
      await screen.findByRole("heading", { name: "Другая задача" });

      const alertB = await screen.findByRole("alert");
      expect(within(alertB).getByRole("button", { name: "Повторить" })).toBeEnabled();
      expect(within(alertB).getByRole("button", { name: "Закрыть" })).toBeEnabled();

      // Thread A's late cancellation error must not leak into thread B.
      await act(async () => {
        rejectCancelA(
          new ApiClientError(
            "conflict",
            "Voice input is already being queued; manage its message in the queue",
            409,
          ),
        );
        await Promise.resolve();
      });

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Не удалось распознать голосовое сообщение; запись сохранена — можно повторить.",
      );
      expect(
        within(screen.getByRole("alert")).getByRole("button", { name: "Повторить" }),
      ).toBeEnabled();
      expect(
        within(screen.getByRole("alert")).getByRole("button", { name: "Закрыть" }),
      ).toBeEnabled();
    } finally {
      application.isCodex = originalIsCodex;
    }
  });

  it("refreshes the draft after a background transcription completes", async () => {
    const context = mockThreadConnection(threadApi(), summary);
    const view = render(voiceThreadRoute());
    await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    context.refreshDetail.mockClear();

    context.state.voiceRemovals.thread = {
      jobId: "voice-draft",
      outcome: "draft",
    };
    view.rerender(voiceThreadRoute());

    await waitFor(() =>
      expect(context.refreshDetail).toHaveBeenCalledWith("thread", { force: true }),
    );
  });

  it("clears text and images after background auto-send before refreshing the draft", async () => {
    let finishLocalDraftDelete: (() => void) | undefined;
    deleteLocalDraft.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishLocalDraftDelete = resolve;
        }),
    );
    const api = threadApi();
    const context = mockThreadConnection(api, summary, {
      draft: {
        input: "Текст и голос",
        images: [
          {
            id: "voice-image",
            name: "screenshot.png",
            url: "data:image/png;base64,AA==",
          },
        ],
        goalMode: false,
        annotations: [],
        updatedAt: 1,
      },
    });
    const view = render(voiceThreadRoute());
    const textarea = await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    });
    await waitFor(() => expect(textarea).toHaveValue("Текст и голос"));
    expect(screen.getByAltText("screenshot.png")).toBeInTheDocument();
    context.dispatch.mockClear();
    context.refreshDetail.mockClear();

    context.state.voiceRemovals.thread = {
      jobId: "voice-send",
      outcome: "send",
    };
    view.rerender(voiceThreadRoute());

    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(screen.queryByAltText("screenshot.png")).toBeNull();
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "draft",
      threadId: "thread",
      draft: null,
    });
    expect(deleteLocalDraft).toHaveBeenCalledWith(api.settings, "thread");
    expect(context.refreshDetail).not.toHaveBeenCalled();

    await act(async () => finishLocalDraftDelete?.());

    expect(context.refreshDetail).toHaveBeenCalledWith("thread", { force: true });
  });
});

describe("workerMemorySaved notice", () => {
  it("keeps legacy workerMemorySaved notices without changes non-interactive", () => {
    render(
      <MemoryRouter>
        <Activity
          item={{
            type: "workerMemorySaved",
            id: "memory-legacy",
            status: "completed",
            timestamp: 1,
            afterItemId: null,
          }}
        />
      </MemoryRouter>,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveClass("worker-memory-notice");
    expect(status).toHaveTextContent("Сохранено в память");
    expect(screen.queryByRole("button", { name: "Сохранено в память" })).toBeNull();
  });

  it("toggles single-add memory details by click and keyboard without an Added label", () => {
    const view = render(
      <MemoryRouter>
        <Activity
          item={{
            type: "workerMemorySaved",
            id: "memory-add",
            status: "completed",
            timestamp: 1,
            afterItemId: null,
            target: "user",
            scope: "project",
            changes: [{ action: "add", text: "Предпочитает краткие ответы без вводных." }],
          }}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole("button", { name: "Сохранено в память" });
    expect(toggle).toHaveAttribute("type", "button");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = view.container.querySelector(`#${CSS.escape(panelId!)}`);
    expect(panel).toHaveAttribute("hidden");
    expect(screen.queryByText("Предпочитает краткие ответы без вводных.")).toBeNull();

    toggle.focus();
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).not.toHaveAttribute("hidden");
    expect(screen.getByText("Предпочтения пользователя · проект")).toBeInTheDocument();
    expect(screen.getByText("Предпочитает краткие ответы без вводных.")).toBeInTheDocument();
    expect(screen.queryByText("Добавлено")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(panel).toHaveAttribute("hidden");
  });

  it("renders mixed patch, remove, and add consolidation changes with previousText and English copy", () => {
    localStorage.setItem("codexnest.uiLanguage", "en");
    const item: Extract<ActivityItem, { type: "workerMemorySaved" }> = {
      type: "workerMemorySaved",
      id: "memory-batch",
      status: "completed",
      timestamp: 1,
      afterItemId: null,
      target: "notes",
      scope: "worker",
      changes: [
        {
          action: "patch",
          text: "Use Onest 400 across chat disclosures.",
          previousText: "Use regular typography in chat.",
        },
        {
          action: "patch",
          text: "Unchanged text stays without Was caption.",
          previousText: "Unchanged text stays without Was caption.",
        },
        {
          action: "remove",
          text: "Outdated WebKit note.",
        },
        {
          action: "add",
          text: "Check 320px mobile width alongside 390px.",
        },
      ],
    };

    const view = render(
      <MemoryRouter>
        <I18nProvider>
          <Activity item={item} />
        </I18nProvider>
      </MemoryRouter>,
    );

    const toggle = screen.getByRole("button", { name: "Saved to memory" });
    fireEvent.click(toggle);

    expect(screen.getByText("Working notes · shared memory")).toBeInTheDocument();
    const rows = view.container.querySelectorAll("ul.worker-memory-changes > li");
    expect(rows).toHaveLength(4);
    expect(within(rows[0] as HTMLElement).getByText("Updated")).toBeInTheDocument();
    expect(
      within(rows[0] as HTMLElement).getByText("Use Onest 400 across chat disclosures."),
    ).toBeInTheDocument();
    expect(
      within(rows[0] as HTMLElement).getByText("Was: Use regular typography in chat."),
    ).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByText(/^Was:/)).toBeNull();
    expect(rows[2]).toHaveClass("worker-memory-change-remove");
    expect(within(rows[2] as HTMLElement).getByText("Removed")).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText("Outdated WebKit note.")).toBeInTheDocument();
    expect(within(rows[3] as HTMLElement).getByText("Added")).toBeInTheDocument();
    expect(
      within(rows[3] as HTMLElement).getByText("Check 320px mobile width alongside 390px."),
    ).toBeInTheDocument();
  });

  it("parses non-Codex command and tool worker memory saves into expandable notices", () => {
    const originalProvider = application.provider;
    application.provider = "claude";
    try {
      const api = threadApi();
      const workerThread: ThreadSummary = {
        ...summary,
        workerSession: { name: "Фронтенд", workerId: "frontend", projectKey: "project-key" },
      };
      const commandPayload = JSON.stringify({
        success: true,
        done: true,
        target: "user",
        scope: "project",
        added_entries: { "1": "Сначала показывать превью перед правкой основного UI." },
      });
      const toolPayload = JSON.stringify({
        success: true,
        done: true,
        target: "memory",
        scope: "worker",
        patched_entries: { "1": "Старое правило" },
        patched_entries_after: { "1": "Новое правило без жирного шрифта" },
        removed_entries: { "2": "Устаревшая заметка" },
      });
      mockThreadConnection(api, workerThread, {
        turns: [
          {
            id: "worker-turn",
            status: "completed",
            startedAt: 10,
            completedAt: 20,
            durationMs: 10,
            progress: progress(),
            items: [
              {
                type: "command",
                id: "cmd-memory",
                status: "completed",
                kind: "command",
                command:
                  "node /home/hon/.local/share/nest-apps/kanban/agent.mjs /home/hon/.local/share/nest-apps/kanban/capabilities/worker-1.json memory '{}'",
                cwd: "/work/project",
                exitCode: 0,
                output: `${WORKER_MEMORY_SAVED_MARKER}\n${commandPayload}`,
              },
              {
                type: "tool",
                id: "tool-memory",
                status: "completed",
                title: "memory",
                detail: `${WORKER_MEMORY_SAVED_MARKER}\n${toolPayload}`,
              },
            ],
          },
        ],
      });

      renderThread();

      const toggles = screen.getAllByRole("button", { name: "Сохранено в память" });
      expect(toggles).toHaveLength(2);

      fireEvent.click(toggles[0]!);
      expect(screen.getByText("Предпочтения пользователя · проект")).toBeInTheDocument();
      expect(
        screen.getByText("Сначала показывать превью перед правкой основного UI."),
      ).toBeInTheDocument();

      fireEvent.click(toggles[1]!);
      expect(screen.getByText("Рабочие заметки · общая память")).toBeInTheDocument();
      expect(screen.getByText("Новое правило без жирного шрифта")).toBeInTheDocument();
      expect(screen.getByText("Было: Старое правило")).toBeInTheDocument();
      expect(screen.getByText("Устаревшая заметка")).toBeInTheDocument();
    } finally {
      application.provider = originalProvider;
    }
  });

  it("shows a clickable scheduled-task link in the thread header and routes /schedules markdown links internally", () => {
    const api = threadApi();
    const scheduledThread: ThreadSummary = {
      ...summary,
      scheduledRun: {
        scheduleId: "sched-42",
        scheduleName: "Ежедневный дайджест",
        runId: "run-9",
      },
      workerSession: { name: "Фронтенд", workerId: "frontend", projectKey: "project-key" },
    };
    mockThreadConnection(api, scheduledThread, {
      turns: [
        {
          id: "sched-turn",
          status: "completed",
          startedAt: 10,
          completedAt: 20,
          durationMs: 10,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "sched-msg",
              status: "completed",
              text: "Подтвердите [новую задачу](/schedules?proposal=abc-123) или откройте [расписание](/schedules?task=sched-42).",
              images: [],
              timestamp: 20,
              phase: "final_answer",
            },
          ],
        },
      ],
    });

    renderThread();

    const headerLink = screen.getByRole("link", {
      name: "Задача по расписанию: Ежедневный дайджест",
    });
    expect(headerLink).toHaveAttribute("href", "/schedules?task=sched-42");
    expect(headerLink).toHaveTextContent("Ежедневный дайджест");

    const proposalLink = screen.getByRole("link", { name: "новую задачу" });
    expect(proposalLink).toHaveAttribute("href", "/schedules?proposal=abc-123");
    expect(proposalLink).not.toHaveAttribute("target");

    const taskLink = screen.getByRole("link", { name: "расписание" });
    expect(taskLink).toHaveAttribute("href", "/schedules?task=sched-42");
    expect(taskLink).not.toHaveAttribute("target");
  });
});

function pendingInputRequest(
  itemId = "question",
): Extract<AttentionRequest, { kind: "userInput" }> {
  return {
    id: "attention",
    threadId: "thread",
    turnId: "turn",
    itemId,
    createdAt: 1,
    kind: "userInput",
    autoResolutionMs: null,
    questions: ["Первый", "Второй"].map((header, index) => ({
      id: `question-${index}`,
      header,
      question: `${header} вопрос?`,
      isOther: true,
      isSecret: false,
      options: null,
    })),
  };
}

function renderThread(state?: Record<string, unknown>, options?: { collapseThoughts?: boolean }) {
  return render(threadRoute(state, options));
}

function threadRoute(state?: Record<string, unknown>, options?: { collapseThoughts?: boolean }) {
  return (
    <MemoryRouter initialEntries={[{ pathname: "/threads/thread", state }]}>
      <Routes>
        <Route
          path="/threads/:threadId"
          element={
            <ThreadPage
              collapseThoughts={options?.collapseThoughts}
              onOpenNavigation={() => undefined}
            />
          }
        />
        <Route path="/" element={<div>Нет открытых сессий</div>} />
      </Routes>
    </MemoryRouter>
  );
}

function forkThreadRoute() {
  return (
    <MemoryRouter initialEntries={["/threads/thread"]}>
      <Routes>
        <Route
          path="/threads/:threadId"
          element={
            <>
              <ThreadPage onOpenNavigation={() => undefined} />
              <ForkLocation />
            </>
          }
        />
        <Route path="/fork-operations/:operationId" element={<ForkLocation />} />
      </Routes>
    </MemoryRouter>
  );
}

function ForkLocation() {
  const location = useLocation();
  return (
    <output data-testid="fork-location">
      {location.pathname}:
      {String((location.state as { focusComposer?: unknown } | null)?.focusComposer === true)}
    </output>
  );
}

function voiceThreadRoute() {
  return (
    <MemoryRouter initialEntries={["/threads/thread"]}>
      <Link to="/threads/thread">Открыть A</Link>
      <Link to="/threads/other">Открыть B</Link>
      <Routes>
        <Route
          path="/threads/:threadId"
          element={
            <ThreadPage
              transcriptionConfig={transcriptionConfig}
              transcriptionProvider="local"
              onOpenNavigation={() => undefined}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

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
    sampleCount: 5,
    estimatedFixedProcessingMs: 2_000,
    estimatedProcessingMsPerAudioSecond: 4_000,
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

function completedPlanDetail() {
  return {
    turns: [
      {
        id: "plan-turn",
        status: "completed",
        startedAt: 1,
        completedAt: 2,
        durationMs: 1,
        progress: progress(),
        items: [
          {
            type: "plan",
            id: "plan",
            status: "completed",
            text: "# План\n\nСделать",
            images: [],
            timestamp: 2,
            phase: null,
          },
        ],
      },
    ],
  } satisfies NonNullable<Parameters<typeof mockThreadConnection>[2]>;
}

function threadApi() {
  return {
    readSessionReference: vi.fn().mockResolvedValue({
      threadId: "thread",
      cwd: "/work/project",
      historyPath: "/native/thread.jsonl",
    }),
    settings: { baseUrl: "https://codex.home.arpa", token: "secret" },
    createDownload: vi.fn().mockResolvedValue({
      downloadUrl: "/downloads/ticket/file.bin",
      expiresAt: Date.now() + 60_000,
    }),
    estimateFork: vi.fn().mockResolvedValue({
      sourceBytes: 1_000,
      compressed: {
        available: true,
        estimatedBytes: 300,
        estimatedSeconds: { minSeconds: 1, maxSeconds: 2 },
        unavailableReason: null,
      },
      exact: {
        available: true,
        estimatedBytes: 1_000,
        estimatedSeconds: { minSeconds: 2, maxSeconds: 4 },
        unavailableReason: null,
      },
    }),
    createForkOperation: vi.fn().mockResolvedValue({
      operation: {
        id: "operation",
        sourceThreadId: "thread",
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
      },
    }),
    startTurn: vi.fn().mockResolvedValue({ turnId: "turn" }),
    updateThreadDraft: vi
      .fn()
      .mockImplementation((_id, draft) =>
        Promise.resolve(
          draft.input ||
            draft.images.length ||
            draft.files?.length ||
            draft.goalMode ||
            draft.annotations.length
            ? { ...draft, updatedAt: Date.now() }
            : null,
        ),
      ),
    uploadAttachment: vi.fn().mockImplementation((_id, file: File) =>
      Promise.resolve({
        id: "00000000-0000-0000-0000-000000000001",
        name: file.name,
        path: `/attachments/${file.name}`,
        size: file.size,
        mediaType: file.type || "application/octet-stream",
      }),
    ),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
    enqueue: vi.fn().mockResolvedValue({ id: "queued" }),
    sendQueuedNow: vi.fn().mockResolvedValue({ turnId: "turn" }),
    updateQueued: vi.fn().mockResolvedValue({ id: "queued" }),
    deleteQueued: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    updateThread: vi.fn().mockResolvedValue(summary),
    updateThreadSettings: vi.fn().mockImplementation((_id, patch) =>
      Promise.resolve({
        ...summary,
        settings: { ...summary.settings, ...patch },
      }),
    ),
    archive: vi.fn().mockResolvedValue(undefined),
    markRead: vi.fn().mockResolvedValue(undefined),
    dismissPlan: vi
      .fn<
        (id: string, body: { turnId: string; observedUpdatedAt: number }) => Promise<ThreadSummary>
      >()
      .mockResolvedValue(summary),
    markViewed: vi.fn().mockResolvedValue(undefined),
    readGitChanges: vi
      .fn()
      .mockResolvedValue({ state: "clean", filesChanged: 0, additions: 0, deletions: 0 }),
    readThreadArtifacts: vi.fn().mockResolvedValue({ capability: "explicit", artifacts: [] }),
    readGoal: vi.fn().mockResolvedValue(null),
    updateGoal: vi.fn().mockResolvedValue(null),
    clearGoal: vi.fn().mockResolvedValue(undefined),
    transcribe: vi.fn().mockResolvedValue({
      text: "голос",
      timingEstimate: {
        sampleCount: 5,
        estimatedFixedProcessingMs: 2_000,
        estimatedProcessingMsPerAudioSecond: 4_000,
      },
    }),
    createVoiceTranscription: vi.fn().mockResolvedValue({
      id: "voice",
      threadId: "thread",
      mode: "draft",
      status: "queued",
      createdAt: Date.now(),
      startedAt: null,
      audioDurationMs: 1_000,
      estimatedTotalSeconds: null,
      error: null,
    }),
    cancelVoiceTranscription: vi.fn().mockResolvedValue(undefined),
    retryVoiceTranscription: vi.fn().mockResolvedValue(undefined),
  };
}

function mockThreadConnection(
  api: ReturnType<typeof threadApi>,
  thread: ThreadSummary,
  detailPatch: Partial<{
    turns: Array<{
      id: string;
      status: "inProgress" | "completed" | "failed" | "interrupted";
      failureKind?: "modelCapacity";
      startedAt: number | null;
      completedAt: number | null;
      durationMs: number | null;
      progress: ReturnType<typeof progress>;
      items: Array<Parameters<typeof Activity>[0]["item"]>;
      itemsLoaded?: boolean;
    }>;
    queuedMessages: QueuedMessage[];
    olderTurnsCursor: string | null;
    draft: ThreadDetail["draft"];
    attention: AttentionRequest[];
    capabilities: AppCapabilities;
  }> = {},
) {
  const detail = {
    summary: thread,
    turns: detailPatch.turns ?? [],
    queuedMessages: detailPatch.queuedMessages ?? [],
    olderTurnsCursor: detailPatch.olderTurnsCursor ?? null,
    draft: detailPatch.draft ?? null,
  };
  const value = {
    api,
    appActive: true,
    foregroundEpoch: 0,
    streamRecoveryEpoch: 0,
    state: {
      snapshot: {
        instanceId: "test-instance",
        sequence: 1,
        capabilities: detailPatch.capabilities,
        projects: [
          {
            id: "project",
            displayName: "Проект",
            path: "/work/project",
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
          },
        ],
        threads: [thread] as ThreadSummary[],
        attention: detailPatch.attention ?? [],
        voiceTranscriptions: [] as VoiceTranscriptionJob[],
        models: [
          {
            id: "gpt",
            displayName: "GPT",
            description: "",
            isDefault: true,
            reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
            serviceTiers: [],
            supportsPersonality: true,
          },
        ],
        connection: { state: "ready" },
      },
      details: { thread: detail },
      expandedHistory: {},
      optimisticMessages: {} as Record<string, OptimisticMessage[]>,
      voiceRemovals: {} as Record<
        string,
        { jobId: string; outcome: "draft" | "send" | "cancelled" }
      >,
      network: "connected",
      snapshotEpoch: 1,
    },
    refreshDetail: vi.fn().mockResolvedValue(detail),
    forceRefreshDetail: vi.fn().mockResolvedValue(detail),
    loadOlderDetail: vi.fn().mockResolvedValue(detail),
    loadTurnItems: vi.fn().mockResolvedValue(undefined),
    sendReliable: vi.fn().mockImplementation((threadId, body, onCommitted?: () => void) => {
      const delivery = thread.currentTurnId
        ? api.enqueue(threadId, body)
        : api.startTurn(threadId, body);
      onCommitted?.();
      return delivery;
    }),
    queueVoiceRecording: vi.fn().mockImplementation((recording) =>
      api.createVoiceTranscription(recording.threadId, recording.audio, {
        recordingDurationMs: recording.durationMs,
        mode: recording.mode,
        selectionStart: recording.selectionStart,
        selectionEnd: recording.selectionEnd,
        draftUpdatedAt: recording.draftUpdatedAt,
        clientUploadId: recording.id,
      }),
    ),
    pendingVoiceRecordingThreadIds: [] as string[],
    pendingVoiceRecordingIds: [] as string[],
    isVoiceRecordingPersisted: vi.fn(() => false),
    pendingVoiceRecordingErrors: {} as Record<string, string>,
    pendingVoiceRecordingRetrying: {} as Record<string, "offline" | "retrying">,
    steeringAttentionDismissals: [] as SteeringAttentionDismissal[],
    voiceAttentionDismissals: {} as Record<string, VoiceAttentionDismissal>,
    setSteeringAttentionDismissals: vi.fn((update) => {
      value.steeringAttentionDismissals =
        typeof update === "function" ? update(value.steeringAttentionDismissals) : update;
    }),
    setVoiceAttentionDismissals: vi.fn((update) => {
      value.voiceAttentionDismissals =
        typeof update === "function" ? update(value.voiceAttentionDismissals) : update;
    }),
    retryPendingVoiceRecording: vi.fn().mockResolvedValue(undefined),
    discardPendingVoiceRecording: vi.fn().mockResolvedValue(undefined),
    dispatch: vi.fn(),
  };
  connection.mockReturnValue(value);
  return value;
}

function pendingAnnotation(overrides: Partial<PendingAnnotation> = {}): PendingAnnotation {
  return {
    id: "annotation",
    messageId: "agent-answer",
    source: "agentMessage",
    quote: "фрагмент ответа",
    startOffset: 8,
    endOffset: 23,
    comment: "Уточни формулировку",
    createdAt: 1,
    ...overrides,
  };
}

function completedAgentTurn() {
  return {
    id: "completed-turn",
    status: "completed" as const,
    startedAt: 1,
    completedAt: 2,
    durationMs: 1,
    progress: progress(),
    items: [
      {
        type: "agentMessage" as const,
        id: "agent-answer",
        status: "completed" as const,
        text: "Готовый фрагмент ответа",
        images: [],
        timestamp: 2,
        phase: "final_answer" as const,
      },
    ],
  };
}

function progress(): TurnProgress {
  return {
    startedAt: 1,
    explanation: null,
    steps: [],
    filesChanged: 0,
    additions: 0,
    deletions: 0,
  };
}

function selectText(element: HTMLElement, start: number, end: number) {
  const node = element.firstChild!;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

describe("thought collapse block", () => {
  it("collapses thoughts by default and preserves legacy behavior when collapseThoughts is false", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "running", currentTurnId: "turn-1" },
      {
        turns: [
          {
            id: "turn-1",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [
              {
                type: "reasoning",
                id: "r-1",
                status: "completed",
                text: "Скрытое рассуждение Codex",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "c-1",
                status: "completed",
                text: "Промежуточный комментарий в ленте",
                images: [],
                timestamp: 2,
                phase: "commentary",
              },
            ],
          },
        ],
      },
    );
    const view = renderThread();
    const defaultToggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(defaultToggle).toHaveTextContent("Шаг 2");
    expect(defaultToggle.querySelectorAll(".thought-dots-shuffle > span")).toHaveLength(3);
    expect(defaultToggle.querySelector(".sr-only")).toHaveTextContent("Ход мыслей:");
    expect(defaultToggle.querySelector(".thought-collapse-header-main")?.textContent).not.toContain(
      "Ход мыслей",
    );
    expect(screen.queryByText("Скрытое рассуждение Codex")).not.toBeInTheDocument();
    expect(screen.getByText("Промежуточный комментарий в ленте")).toBeInTheDocument();

    view.rerender(threadRoute(undefined, { collapseThoughts: false }));
    expect(screen.queryByRole("button", { name: /Ход мыслей/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Скрытое рассуждение Codex")).not.toBeInTheDocument();
    expect(screen.getByText("Промежуточный комментарий в ленте")).toBeInTheDocument();
  });

  it("replaces live thought steps in place, expands all steps with manual persistence, and auto-collapses after final answer", () => {
    const api = threadApi();
    const activeSummary: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "turn-1",
    };
    const step1: ActivityItem = {
      type: "reasoning",
      id: "r-1",
      status: "completed",
      text: "Сверяю токены поверхности",
      images: [],
      timestamp: 1,
      phase: null,
    };
    const step2: ActivityItem = {
      type: "agentMessage",
      id: "c-1",
      status: "inProgress",
      text: "Проверяю прокрутку при автозамене текста",
      images: [],
      timestamp: 2,
      phase: "commentary",
    };
    const conn = mockThreadConnection(api, activeSummary, {
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [step1],
        },
      ],
    });

    const view = renderThread(undefined, { collapseThoughts: true });
    const toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.querySelector(".spinner.small")).toBeNull();
    expect(toggle.querySelector(".thought-dots-shuffle")).toHaveAttribute("aria-hidden", "true");
    expect(toggle.querySelectorAll(".thought-dots-shuffle > span")).toHaveLength(3);
    expect(toggle.querySelector(".sr-only")).toHaveTextContent("Ход мыслей:");
    expect(toggle.querySelector(".thought-collapse-header-main")?.textContent).not.toContain(
      "Ход мыслей",
    );
    expect(toggle.querySelector(".thought-collapse-meta")).toHaveTextContent("Шаг 1");
    // Only one spinner runs in the turn — inside TurnActivityStatus below the thought card.
    expect(view.container.querySelectorAll(".turn .spinner.small")).toHaveLength(1);
    expect(view.container.querySelector(".turn-activity-row .spinner.small")).not.toBeNull();
    expect(screen.getByText("Сверяю токены поверхности")).toBeInTheDocument();

    // Step 2 arrives: visible preview replaces step 1 in place.
    conn.state.details.thread = {
      ...conn.state.details.thread,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          items: [step1, step2],
        },
      ],
    };
    view.rerender(threadRoute(undefined, { collapseThoughts: true }));
    expect(screen.getByRole("button", { name: /Ход мыслей/ })).toHaveTextContent("Шаг 2");
    expect(screen.queryByText("Сверяю токены поверхности")).not.toBeInTheDocument();
    expect(screen.getByText("Проверяю прокрутку при автозамене текста")).toBeInTheDocument();

    // Expand manually and ensure state persists when step 3 arrives.
    fireEvent.click(screen.getByRole("button", { name: /Ход мыслей/ }));
    const expandedLiveToggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(expandedLiveToggle).toHaveAttribute("aria-expanded", "true");
    expect(expandedLiveToggle.querySelectorAll(".thought-dots-shuffle > span")).toHaveLength(3);
    expect(expandedLiveToggle.querySelector(".thought-collapse-meta")).toHaveTextContent("2 шага");
    expect(screen.getByText("Шаг 1")).toBeInTheDocument();
    expect(screen.getByText("Шаг 2")).toBeInTheDocument();
    expect(screen.getByText("сейчас")).toBeInTheDocument();
    expect(screen.getByText("Сверяю токены поверхности")).toBeInTheDocument();
    expect(screen.getByText("Проверяю прокрутку при автозамене текста")).toBeInTheDocument();

    const step3: ActivityItem = {
      type: "reasoning",
      id: "r-2",
      status: "inProgress",
      text: "Запускаю unit-тесты",
      images: [],
      timestamp: 3,
      phase: null,
    };
    conn.state.details.thread = {
      ...conn.state.details.thread,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          items: [step1, { ...step2, status: "completed" }, step3],
        },
      ],
    };
    view.rerender(threadRoute(undefined, { collapseThoughts: true }));
    const expandedStep3Toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(expandedStep3Toggle).toHaveAttribute("aria-expanded", "true");
    expect(expandedStep3Toggle.querySelector(".thought-collapse-meta")).toHaveTextContent("3 шага");
    expect(screen.getByText("Шаг 3")).toBeInTheDocument();
    expect(screen.getByText("Запускаю unit-тесты")).toBeInTheDocument();

    // Collapse manually, then finish turn with final_answer -> compact single-line capsule without dots or spinner.
    fireEvent.click(screen.getByRole("button", { name: /Ход мыслей/ }));
    const doneSummary: ThreadSummary = {
      ...summary,
      state: "completed",
      currentTurnId: null,
    };
    conn.state.snapshot.threads = [doneSummary];
    conn.state.details.thread = {
      ...conn.state.details.thread,
      summary: doneSummary,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          status: "completed",
          completedAt: 10,
          durationMs: 9,
          items: [
            step1,
            { ...step2, status: "completed" },
            { ...step3, status: "completed" },
            {
              type: "agentMessage",
              id: "final-1",
              status: "completed",
              text: "Готово, правки внесены.",
              images: [],
              timestamp: 4,
              phase: "final_answer",
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute(undefined, { collapseThoughts: true }));
    const compactToggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(compactToggle).toHaveAttribute("aria-expanded", "false");
    expect(compactToggle.querySelector(".spinner.small")).toBeNull();
    expect(compactToggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(compactToggle.querySelector(".thought-collapse-header-main")?.textContent).not.toContain(
      "Ход мыслей",
    );
    expect(compactToggle.querySelector(".thought-collapse-summary-preview")).toHaveTextContent(
      "Запускаю unit-тесты",
    );
    expect(compactToggle.querySelector(".thought-collapse-meta")).toHaveTextContent("3 шага");
    expect(compactToggle).toHaveAccessibleName("Ход мыслей: Запускаю unit-тесты — 3 шага");
    expect(screen.getByText("Готово, правки внесены.")).toBeInTheDocument();

    // Clicking the compact capsule expands all 3 steps without "сейчас" or shuffling dots.
    fireEvent.click(compactToggle);
    expect(compactToggle).toHaveAttribute("aria-expanded", "true");
    expect(compactToggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(compactToggle.querySelector(".thought-collapse-steps-label")).toHaveTextContent(
      "3 шага",
    );
    expect(compactToggle.querySelector(".thought-collapse-summary-preview")).toBeNull();
    expect(compactToggle.querySelector(".thought-collapse-meta")).toBeNull();
    expect(screen.queryByText("сейчас")).not.toBeInTheDocument();
    expect(screen.getByText("Сверяю токены поверхности")).toBeInTheDocument();
    expect(screen.getByText("Проверяю прокрутку при автозамене текста")).toBeInTheDocument();
  });

  it("never collapses final answers, last completed commentary message, questions, plans, or checklists, and localizes in EN", () => {
    localStorage.setItem("codexnest.uiLanguage", "en");
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-protected",
            status: "completed",
            startedAt: 1,
            completedAt: 20,
            durationMs: 19,
            progress: progress(),
            items: [
              {
                type: "userMessage",
                id: "u-1",
                status: "completed",
                text: "Original question",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "reasoning",
                id: "r-1",
                status: "completed",
                text: "First thought",
                images: [],
                timestamp: 2,
                phase: null,
              },
              {
                type: "planChecklist",
                id: "chk-1",
                status: "completed",
                explanation: "Checklist summary",
                steps: [{ step: "Verify UI", status: "completed" }],
                timestamp: 3,
                afterItemId: "r-1",
              },
              {
                type: "agentMessage",
                id: "q-1",
                status: "completed",
                text: "Need clarification",
                images: [],
                timestamp: 4,
                phase: "commentary",
                questions: [
                  {
                    title: "Pick an option",
                    options: ["Option A"],
                  },
                ],
                questionKey: "q-key-1",
              },
              {
                type: "plan",
                id: "p-1",
                status: "completed",
                text: "Concrete plan text",
                images: [],
                timestamp: 5,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "last-commentary",
                status: "completed",
                text: "Last completed commentary acts as final answer",
                images: [],
                timestamp: 6,
                phase: "commentary",
              },
            ],
          },
        ],
      },
    );

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/threads/thread"]}>
          <Routes>
            <Route
              path="/threads/:threadId"
              element={<ThreadPage collapseThoughts onOpenNavigation={() => undefined} />}
            />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );

    const toggle = screen.getByRole("button", { name: /Thoughts/ });
    expect(toggle.querySelector(".sr-only")).toHaveTextContent("Thoughts:");
    expect(toggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(toggle.querySelector(".thought-collapse-summary-preview")).toHaveTextContent(
      "First thought",
    );
    expect(toggle.querySelector(".thought-collapse-meta")).toHaveTextContent("1 step");
    expect(screen.getByText("Original question")).toBeInTheDocument();
    expect(screen.getByText("Checklist summary")).toBeInTheDocument();
    expect(screen.getByText("Pick an option")).toBeInTheDocument();
    expect(screen.getByText("Concrete plan text")).toBeInTheDocument();
    expect(screen.getByText("Last completed commentary acts as final answer")).toBeInTheDocument();
  });

  it("never collapses intermediate commentary messages that carry images or files", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "running", currentTurnId: "turn-attachments" },
      {
        turns: [
          {
            id: "turn-attachments",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [
              {
                type: "reasoning",
                id: "r-before",
                status: "completed",
                text: "Готовлю скриншот и отчёт",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "c-with-image",
                status: "completed",
                text: "Промежуточный скриншот",
                images: ["data:image/png;base64,AAAA"],
                timestamp: 2,
                phase: "commentary",
              },
              {
                type: "agentMessage",
                id: "c-with-file",
                status: "completed",
                text: "Промежуточный файл",
                images: [],
                files: [{ name: "report.md", path: "/work/project/report.md" }],
                timestamp: 3,
                phase: "commentary",
              },
              {
                type: "reasoning",
                id: "r-after",
                status: "inProgress",
                text: "Продолжаю анализ после вложений",
                images: [],
                timestamp: 4,
                phase: null,
              },
            ],
          },
        ],
      },
    );

    renderThread(undefined, { collapseThoughts: true });
    expect(screen.getByText("Промежуточный скриншот")).toBeInTheDocument();
    expect(screen.getByText("Промежуточный файл")).toBeInTheDocument();
    expect(screen.getByText("report.md")).toBeInTheDocument();
    // Reasoning before attachments is settled; trailing reasoning after attachments is live.
    const toggles = screen.getAllByRole("button", { name: /Ход мыслей/ });
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.querySelector(".spinner.small")).toBeNull();
    expect(toggles[0]!.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(toggles[0]!.querySelector(".thought-collapse-summary-preview")).toHaveTextContent(
      "Готовлю скриншот и отчёт",
    );
    expect(toggles[0]!.querySelector(".thought-collapse-meta")).toHaveTextContent("1 шаг");
    expect(toggles[1]!.querySelector(".spinner.small")).toBeNull();
    expect(toggles[1]!.querySelectorAll(".thought-dots-shuffle > span")).toHaveLength(3);
    expect(toggles[1]!.querySelector(".thought-collapse-meta")).toHaveTextContent("Шаг 1");
    expect(screen.getByText("Продолжаю анализ после вложений")).toBeInTheDocument();
  });

  it("keeps trailing thoughts live in an active turn after a plan or earlier final_answer and preserves snake_case in previews", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "running", currentTurnId: "turn-steered" },
      {
        turns: [
          {
            id: "turn-steered",
            status: "inProgress",
            startedAt: 1,
            completedAt: null,
            durationMs: null,
            progress: progress(),
            items: [
              {
                type: "reasoning",
                id: "r-pre-plan",
                status: "completed",
                text: "Проверяю **user_input_response** и _черновик_ `snake_case_id`",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "plan",
                id: "plan-1",
                status: "completed",
                text: "План доработки",
                images: [],
                timestamp: 2,
                phase: null,
              },
              {
                type: "userMessage",
                id: "u-steer",
                status: "completed",
                text: "Уточни обработку user_input_response",
                images: [],
                timestamp: 3,
                phase: null,
              },
              {
                type: "reasoning",
                id: "r-post-steer",
                status: "inProgress",
                text: "Перепроверяю ветку после уточнения",
                images: [],
                timestamp: 4,
                phase: null,
              },
            ],
          },
        ],
      },
    );

    renderThread(undefined, { collapseThoughts: true });
    const toggles = screen.getAllByRole("button", { name: /Ход мыслей/ });
    expect(toggles).toHaveLength(2);
    // Earlier thought block before plan collapsed into compact capsule preserving snake_case.
    expect(toggles[0]!.querySelector(".spinner.small")).toBeNull();
    expect(toggles[0]!.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(toggles[0]!.querySelector(".thought-collapse-summary-preview")).toHaveTextContent(
      "Проверяю user_input_response и черновик snake_case_id",
    );
    expect(toggles[0]!.querySelector(".thought-collapse-meta")).toHaveTextContent("1 шаг");
    // Trailing thought block after plan + steering stays live with shuffling dots and step counter.
    expect(toggles[1]!.querySelector(".spinner.small")).toBeNull();
    expect(toggles[1]!.querySelectorAll(".thought-dots-shuffle > span")).toHaveLength(3);
    expect(toggles[1]!.querySelector(".thought-collapse-meta")).toHaveTextContent("Шаг 1");
    expect(screen.getByText("Перепроверяю ветку после уточнения")).toBeInTheDocument();
  });

  it("replaces paragraphs in place within one streaming reasoning item, keeps full text on expand, and uses latest paragraph in compact preview and TaskAnchor", () => {
    const api = threadApi();
    const startedAt = Date.now() - 10_000;
    const activeSummary: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "turn-multi-para",
    };
    const userMsg: ActivityItem = {
      type: "userMessage",
      id: "u-multi-para",
      status: "completed",
      text: "Проанализируй архитектуру и проверь edge cases",
      images: [],
      timestamp: startedAt,
      phase: null,
    };
    const conn = mockThreadConnection(api, activeSummary, {
      turns: [
        {
          id: "turn-multi-para",
          status: "inProgress",
          startedAt,
          completedAt: null,
          durationMs: null,
          progress: { ...progress(), startedAt, explanation: null },
          items: [
            userMsg,
            {
              type: "reasoning",
              id: "r-stream",
              status: "inProgress",
              text: "Первый абзац: открываю ThreadPage и проверяю разметку.",
              images: [],
              timestamp: startedAt + 100,
              phase: null,
            },
          ],
        },
      ],
    });

    const view = renderThread();
    expect(
      screen.getByText("Первый абзац: открываю ThreadPage и проверяю разметку."),
    ).toBeInTheDocument();

    // Trailing blank lines while model starts next paragraph must NOT clear the live box.
    conn.state.details.thread = {
      ...conn.state.details.thread,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          items: [
            userMsg,
            {
              type: "reasoning",
              id: "r-stream",
              status: "inProgress",
              text: "Первый абзац: открываю ThreadPage и проверяю разметку.\n\n",
              images: [],
              timestamp: startedAt + 200,
              phase: null,
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(
      screen.getByText("Первый абзац: открываю ThreadPage и проверяю разметку."),
    ).toBeInTheDocument();

    // Paragraph 2 streams in: live box replaces paragraph 1 with full paragraph 2.
    const twoParagraphs =
      "Первый абзац: открываю ThreadPage и проверяю разметку.\n\n" +
      "Второй абзац: нашёл обрезку line-clamp и заменяю вывод на поабзацный рендер целиком.";
    conn.state.details.thread = {
      ...conn.state.details.thread,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          items: [
            userMsg,
            {
              type: "reasoning",
              id: "r-stream",
              status: "inProgress",
              text: twoParagraphs,
              images: [],
              timestamp: startedAt + 300,
              phase: null,
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute());
    expect(
      screen.queryByText("Первый абзац: открываю ThreadPage и проверяю разметку."),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Второй абзац: нашёл обрезку line-clamp и заменяю вывод на поабзацный рендер целиком.",
      ),
    ).toBeInTheDocument();

    // Scroll user message above header -> TaskAnchor live status uses the latest paragraph, not the first.
    const scroller = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const header = view.container.querySelector(".workspace-header") as HTMLElement;
    const userArticle = view.container.querySelector(
      'article[data-message-id="u-multi-para"]',
    ) as HTMLElement;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 880,
      width: 880,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      top: 8,
      bottom: 52,
      left: 20,
      right: 860,
      width: 840,
      height: 44,
      x: 20,
      y: 8,
      toJSON: () => ({}),
    });
    vi.spyOn(userArticle, "getBoundingClientRect").mockReturnValue({
      top: -120,
      bottom: -40,
      left: 28,
      right: 600,
      width: 572,
      height: 80,
      x: 28,
      y: -120,
      toJSON: () => ({}),
    });
    fireEvent.scroll(scroller);
    const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(anchor).not.toBeNull();
    expect(anchor).toHaveTextContent(
      "Второй абзац: нашёл обрезку line-clamp и заменяю вывод на поабзацный рендер целиком.",
    );
    expect(anchor.textContent).not.toContain("Первый абзац");

    // Clicking the header expands all paragraphs in full.
    const toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    const thoughtCard = toggle.closest("article") as HTMLElement;
    fireEvent.click(toggle);
    expect(
      within(thoughtCard).getByText("Первый абзац: открываю ThreadPage и проверяю разметку."),
    ).toBeInTheDocument();
    expect(
      within(thoughtCard).getByText(
        "Второй абзац: нашёл обрезку line-clamp и заменяю вывод на поабзацный рендер целиком.",
      ),
    ).toBeInTheDocument();

    // Collapse and complete turn -> compact single-line summary preview shows the latest paragraph.
    fireEvent.click(toggle);
    const doneSummary: ThreadSummary = {
      ...summary,
      state: "completed",
      currentTurnId: null,
    };
    conn.state.snapshot.threads = [doneSummary];
    conn.state.details.thread = {
      ...conn.state.details.thread,
      summary: doneSummary,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          status: "completed",
          completedAt: startedAt + 500,
          durationMs: 500,
          items: [
            userMsg,
            {
              type: "reasoning",
              id: "r-stream",
              status: "completed",
              text: twoParagraphs,
              images: [],
              timestamp: startedAt + 300,
              phase: null,
            },
            {
              type: "agentMessage",
              id: "final-multi",
              status: "completed",
              text: "Готово.",
              images: [],
              timestamp: startedAt + 400,
              phase: "final_answer",
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute());
    const compactToggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(compactToggle).toHaveTextContent(
      "Второй абзац: нашёл обрезку line-clamp и заменяю вывод на поабзацный рендер целиком.",
    );
    expect(compactToggle.textContent).not.toContain("Первый абзац");
  });

  it("extracts latestThoughtBlock keeping short preceding headings and intact fenced code blocks", () => {
    expect(latestThoughtBlock("Первый абзац\n\n## Проверка стилей\n\nСмотрю chat.css")).toBe(
      "## Проверка стилей\n\nСмотрю chat.css",
    );
    expect(latestThoughtBlock("Первый абзац\n\n**Проверка стилей**\n\nСмотрю chat.css\n\n")).toBe(
      "**Проверка стилей**\n\nСмотрю chat.css",
    );
    expect(latestThoughtBlock("Вводный абзац\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```")).toBe(
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    );
    expect(latestThoughtBlock("Вводный абзац\n\n~~~js\nfunction f() {\n\n  return 1;\n}")).toBe(
      "~~~js\nfunction f() {\n\n  return 1;\n}",
    );
    expect(latestThoughtBlock("   \n\n  ")).toBe("");
  });

  it("falls back to a single steps label on the left without duplication when compact preview is empty", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-empty-preview",
            status: "completed",
            startedAt: 1,
            completedAt: 10,
            durationMs: 9,
            progress: progress(),
            items: [
              {
                type: "reasoning",
                id: "r-empty",
                status: "completed",
                text: "```ts\nconst x = 1;\n```",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "a-empty-done",
                status: "completed",
                text: "Финальный ответ.",
                images: [],
                timestamp: 2,
                phase: "final_answer",
              },
            ],
          },
        ],
      },
    );

    renderThread();
    const toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(toggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(toggle.querySelector(".thought-collapse-summary-preview")).toBeNull();
    expect(toggle.querySelector(".thought-collapse-meta")).toBeNull();
    expect(toggle.querySelector(".thought-collapse-steps-label")).toHaveTextContent("1 шаг");
    expect(toggle.textContent?.match(/1 шаг/g)).toHaveLength(1);
  });

  it("keeps active commentary collapsed in Codex while streaming final_answer directly in chat", () => {
    const api = threadApi();
    const activeSummary: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "turn-codex-phases",
    };
    const reasoning: ActivityItem = {
      type: "reasoning",
      id: "r-codex-1",
      status: "completed",
      text: "Изучаю код Codex",
      images: [],
      timestamp: 1,
      phase: null,
    };
    const commentary: ActivityItem = {
      type: "agentMessage",
      id: "c-codex-1",
      status: "inProgress",
      text: "Промежуточный комментарий Codex",
      images: [],
      timestamp: 2,
      phase: "commentary",
    };
    const conn = mockThreadConnection(api, activeSummary, {
      turns: [
        {
          id: "turn-codex-phases",
          status: "inProgress",
          startedAt: 1,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [reasoning, commentary],
        },
      ],
    });

    const view = renderThread();
    let toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(toggle.closest("article")).toHaveClass("thought-collapse-live");
    expect(toggle.querySelector(".thought-collapse-meta")).toHaveTextContent("Шаг 2");
    expect(view.container.querySelector(".message.agentMessage")).toBeNull();
    expect(screen.getByText("Промежуточный комментарий Codex")).toBeInTheDocument();

    // Once Codex begins streaming phase="final_answer", it renders straight into chat and settles thoughts above it.
    conn.state.details.thread = {
      ...conn.state.details.thread,
      turns: [
        {
          ...conn.state.details.thread.turns[0]!,
          items: [
            reasoning,
            { ...commentary, status: "completed" },
            {
              type: "agentMessage",
              id: "final-codex-1",
              status: "inProgress",
              text: "Финальный ответ Codex стримится сразу в чат",
              images: [],
              timestamp: 3,
              phase: "final_answer",
            },
          ],
        },
      ],
    };
    view.rerender(threadRoute());
    toggle = screen.getByRole("button", { name: /Ход мыслей/ });
    expect(toggle.closest("article")).toHaveClass("thought-collapse-compact");
    expect(toggle.querySelector(".thought-dots-shuffle")).toBeNull();
    expect(toggle.querySelector(".thought-collapse-meta")).toHaveTextContent("2 шага");
    expect(view.container.querySelector(".message.agentMessage")).toHaveTextContent(
      "Финальный ответ Codex стримится сразу в чат",
    );
  });
});

describe("floating task anchor", () => {
  function mockScrollGeometry(
    container: HTMLElement,
    options: {
      headerBottom: number;
      messageTop: number;
      messageBottom: number;
      scrollTop?: number;
      scrollHeight?: number;
      clientHeight?: number;
    },
  ) {
    const scroller = container.querySelector(".conversation-scroll") as HTMLDivElement;
    const header = container.querySelector(".workspace-header") as HTMLElement;
    const message = container.querySelector("article[data-message-id]") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      value: options.scrollHeight ?? 2_000,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: options.clientHeight ?? 600,
    });
    let currentScrollTop = options.scrollTop ?? 1_400;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });
    const scrollTo = vi.fn((arg?: ScrollToOptions | number) => {
      if (typeof arg === "number") currentScrollTop = arg;
      else if (arg && typeof arg.top === "number") currentScrollTop = arg.top;
    });
    Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollTo });
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 880,
      width: 880,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      top: 8,
      bottom: options.headerBottom,
      left: 20,
      right: 860,
      width: 840,
      height: Math.max(0, options.headerBottom - 8),
      x: 20,
      y: 8,
      toJSON: () => ({}),
    });
    vi.spyOn(message, "getBoundingClientRect").mockReturnValue({
      top: options.messageTop,
      bottom: options.messageBottom,
      left: 28,
      right: 600,
      width: 572,
      height: Math.max(1, options.messageBottom - options.messageTop),
      x: 28,
      y: options.messageTop,
      toJSON: () => ({}),
    });
    return { scroller, message, scrollTo };
  }

  it("stays hidden when message is visible, appears when scrolled above header, teleports with followsTail pause and 1.2s highlight, and respects reduced motion", () => {
    vi.useFakeTimers();
    try {
      const api = threadApi();
      const startedAt = Date.now() - 65_000;
      const activeSummary: ThreadSummary = {
        ...summary,
        state: "running",
        currentTurnId: "turn-1",
      };
      const conn = mockThreadConnection(api, activeSummary, {
        turns: [
          {
            id: "turn-1",
            status: "inProgress",
            startedAt,
            completedAt: null,
            durationMs: null,
            progress: {
              ...progress(),
              startedAt,
              explanation: "Проверяю доступность и мобильную вёрстку",
            },
            items: [
              {
                type: "userMessage",
                id: "msg-task-1",
                status: "completed",
                text: "Проверь редизайн как точную рабочую мастерскую",
                images: [],
                timestamp: startedAt,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "msg-agent-1",
                status: "inProgress",
                text: "Начинаю аудит…",
                images: [],
                timestamp: startedAt + 1_000,
                phase: "commentary",
              },
            ],
          },
        ],
      });

      const view = renderThread();
      // Hidden while message is visible below the header.
      const visibleMock = mockScrollGeometry(view.container, {
        headerBottom: 52,
        messageTop: 80,
        messageBottom: 140,
      });
      fireEvent.scroll(visibleMock.scroller);
      expect(view.container.querySelector(".task-anchor")).toBeNull();

      // Appears once message scrolls above the header bottom edge.
      const hiddenMock = mockScrollGeometry(view.container, {
        headerBottom: 52,
        messageTop: -120,
        messageBottom: -40,
        scrollTop: 1_400,
      });
      fireEvent.scroll(hiddenMock.scroller);
      const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
      expect(anchor).not.toBeNull();
      expect(anchor).toHaveTextContent("Проверь редизайн как точную рабочую мастерскую");
      expect(anchor).toHaveTextContent("Проверяю доступность и мобильную вёрстку");
      expect(anchor).toHaveTextContent("1м 5с");
      expect(anchor.querySelector(".spinner.small")).not.toBeNull();
      expect(anchor.textContent).not.toContain("Задача:");
      expect(anchor.textContent).not.toContain("Сейчас:");

      // Live timer updates every second.
      act(() => vi.advanceTimersByTime(1_000));
      expect(anchor).toHaveTextContent("1м 6с");

      // Clicking the anchor pauses followsTail, scrolls smoothly, and highlights the bubble for 1.2s.
      fireEvent.click(anchor);
      expect(hiddenMock.scrollTo).toHaveBeenCalledWith({
        top: 1220,
        behavior: "smooth",
      });
      expect(hiddenMock.message).toHaveClass("task-anchor-highlighted");
      expect(view.container.querySelector(".scroll-to-bottom")).not.toBeNull();

      // Streaming updates must NOT snap back to the bottom while followsTail is paused.
      hiddenMock.scrollTo.mockClear();
      conn.state.details.thread = {
        ...conn.state.details.thread,
        turns: [
          {
            ...conn.state.details.thread.turns[0]!,
            items: [
              ...conn.state.details.thread.turns[0]!.items,
              {
                type: "agentMessage",
                id: "msg-agent-2",
                status: "inProgress",
                text: "Продолжаю проверку…",
                images: [],
                timestamp: startedAt + 2_000,
                phase: "commentary",
              },
            ],
          },
        ],
      };
      view.rerender(threadRoute());
      expect(hiddenMock.scrollTo).not.toHaveBeenCalled();

      // Highlight clears after ~1.2s.
      act(() => vi.advanceTimersByTime(1_250));
      expect(hiddenMock.message).not.toHaveClass("task-anchor-highlighted");

      // Under prefers-reduced-motion: reduce, scroll behavior uses "auto".
      vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
      fireEvent.click(anchor);
      expect(hiddenMock.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "auto" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows single clean line for completed turn and waiting status with ClockIcon when awaiting input", () => {
    const api = threadApi();
    const completedSummary: ThreadSummary = {
      ...summary,
      state: "completed",
      currentTurnId: null,
    };
    const conn = mockThreadConnection(api, completedSummary, {
      turns: [
        {
          id: "turn-done",
          status: "completed",
          startedAt: 1,
          completedAt: 10,
          durationMs: 9,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "msg-done-1",
              status: "completed",
              text: "Сделай компактный якорь задачи",
              images: [],
              timestamp: 1,
              phase: null,
            },
            {
              type: "agentMessage",
              id: "msg-done-2",
              status: "completed",
              text: "Готово.",
              images: [],
              timestamp: 2,
              phase: "final_answer",
            },
          ],
        },
      ],
    });

    const view = renderThread();
    const mock = mockScrollGeometry(view.container, {
      headerBottom: 52,
      messageTop: -100,
      messageBottom: -30,
    });
    fireEvent.scroll(mock.scroller);
    const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(anchor).not.toBeNull();
    expect(anchor).toHaveClass("task-anchor-compact");
    expect(anchor).not.toHaveClass("task-anchor-with-status");
    expect(anchor).toHaveTextContent("Сделай компактный якорь задачи");
    expect(anchor.querySelector(".task-anchor-status")).toBeNull();
    expect(anchor.querySelector(".spinner.small")).toBeNull();

    // Waiting for user input shows ClockIcon + waiting copy, no spinner.
    const waitingSummary: ThreadSummary = {
      ...summary,
      state: "needsAttention",
      currentTurnId: "turn-done",
    };
    conn.state.snapshot.threads = [waitingSummary];
    conn.state.snapshot.attention = [
      {
        id: "att-1",
        threadId: "thread",
        turnId: "turn-done",
        itemId: "item-att-1",
        kind: "userInput",
        createdAt: 5,
        autoResolutionMs: null,
        questions: [],
      },
    ];
    conn.state.details.thread = {
      ...conn.state.details.thread,
      summary: waitingSummary,
    };
    view.rerender(threadRoute());
    const waitingAnchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(waitingAnchor).toHaveClass("task-anchor-with-status");
    expect(waitingAnchor).not.toHaveClass("task-anchor-compact");
    expect(waitingAnchor).toHaveTextContent("Ждёт вашего ответа");
    expect(waitingAnchor.querySelector(".spinner.small")).toBeNull();
    expect(waitingAnchor.querySelector(".task-anchor-status-icon svg")).not.toBeNull();
  });

  it("does not render task anchor in searchTarget mode or on empty new session", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "userMessage",
                id: "msg-1",
                status: "completed",
                text: "Сообщение поиска",
                images: [],
                timestamp: 1,
                phase: null,
              },
            ],
          },
        ],
      },
    );
    const view = renderThread({
      searchTarget: {
        threadId: "thread",
        turnId: "turn-1",
        itemId: "msg-1",
        query: "поиска",
      },
    });
    expect(view.container.querySelector(".task-anchor")).toBeNull();
  });

  it("strips worker launch wrapper text via workerMessagePresentation in the task anchor", () => {
    const api = threadApi();
    const workerId = "11111111-2222-3333-4444-555555555555";
    const wrappedPrompt =
      `Ты работаешь как «Фронтенд».\n\n` +
      `Инструмент работников Nest: '/home/hon/.local/share/nest-apps/kanban/capabilities/worker-codex-${workerId}.json' COMMAND JSON\n` +
      `Используй memory_read для чтения памяти.\n\n` +
      `Задача:\nСделай чистый плавающий якорь задачи`;
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-worker",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "userMessage",
                id: `kanban:${workerId}:start`,
                status: "completed",
                text: wrappedPrompt,
                images: [],
                timestamp: 1,
                phase: null,
              },
            ],
          },
        ],
      },
    );

    const view = renderThread();
    const mock = mockScrollGeometry(view.container, {
      headerBottom: 52,
      messageTop: -120,
      messageBottom: -40,
    });
    fireEvent.scroll(mock.scroller);
    const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(anchor).not.toBeNull();
    expect(anchor.querySelector(".task-anchor-title")).toHaveTextContent(
      "Сделай чистый плавающий якорь задачи",
    );
    expect(anchor.textContent).not.toContain("Ты работаешь как");
    expect(anchor.textContent).not.toContain("Задача:");
  });

  it("moves keyboard focus to the target userMessage article when activating the task anchor so focus is not lost on unmount", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-focus",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "userMessage",
                id: "msg-focus-target",
                status: "completed",
                text: "Верни фокус на сообщение задачи",
                images: [],
                timestamp: 1,
                phase: null,
              },
              {
                type: "agentMessage",
                id: "msg-focus-reply",
                status: "completed",
                text: "Готово.",
                images: [],
                timestamp: 2,
                phase: "final_answer",
              },
            ],
          },
        ],
      },
    );

    const view = renderThread();
    const hiddenMock = mockScrollGeometry(view.container, {
      headerBottom: 52,
      messageTop: -120,
      messageBottom: -40,
      scrollTop: 1_000,
    });
    fireEvent.scroll(hiddenMock.scroller);
    const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(anchor).not.toBeNull();
    anchor.focus();
    expect(document.activeElement).toBe(anchor);

    fireEvent.click(anchor);
    expect(hiddenMock.message).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(hiddenMock.message);

    // After scrolling brings the message back into view, the anchor unmounts while focus stays on the message.
    const visibleMock = mockScrollGeometry(view.container, {
      headerBottom: 52,
      messageTop: 60,
      messageBottom: 120,
      scrollTop: 0,
    });
    fireEvent.scroll(visibleMock.scroller);
    expect(view.container.querySelector("button.task-anchor")).toBeNull();
    expect(document.activeElement).toBe(hiddenMock.message);
  });

  it("syncs --task-anchor-max-width with .workspace-title via ResizeObserver/resize without scroll thrashing or observer churn", () => {
    const api = threadApi();
    mockThreadConnection(
      api,
      { ...summary, state: "completed", currentTurnId: null },
      {
        turns: [
          {
            id: "turn-bounds",
            status: "completed",
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            progress: progress(),
            items: [
              {
                type: "userMessage",
                id: "msg-bounds",
                status: "completed",
                text: "Очень длинная задача для проверки синхронизации ширины плавающей капсулы с заголовком",
                images: [],
                timestamp: 1,
                phase: null,
              },
            ],
          },
        ],
      },
    );

    const headerObservers: Array<{
      callback: ResizeObserverCallback;
      observed: Element[];
      disconnected: boolean;
    }> = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class TrackingResizeObserver implements ResizeObserver {
      private record: {
        callback: ResizeObserverCallback;
        observed: Element[];
        disconnected: boolean;
      };
      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, observed: [], disconnected: false };
      }
      observe(target: Element) {
        this.record.observed.push(target);
        if (
          target.classList.contains("workspace-header") &&
          !headerObservers.includes(this.record)
        ) {
          headerObservers.push(this.record);
        }
      }
      unobserve() {}
      disconnect() {
        this.record.disconnected = true;
      }
    }
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver);

    try {
      const view = renderThread();
      const pane = view.container.querySelector(".conversation-pane") as HTMLElement;
      const header = view.container.querySelector(".workspace-header") as HTMLElement;
      const title = view.container.querySelector(".workspace-title") as HTMLElement;
      const actions = view.container.querySelector(".workspace-actions") as HTMLElement;
      expect(headerObservers).toHaveLength(1);
      const initialObserver = headerObservers[0]!;
      expect(initialObserver.observed).toEqual(expect.arrayContaining([header, title, actions]));

      const mock = mockScrollGeometry(view.container, {
        headerBottom: 52,
        messageTop: -120,
        messageBottom: -40,
      });

      const rect = (width: number, height = 44) => ({
        top: 8,
        bottom: 8 + height,
        left: 20,
        right: 20 + width,
        width,
        height,
        x: 20,
        y: 8,
        toJSON: () => ({}),
      });

      const setPropertySpy = vi.spyOn(pane.style, "setProperty");
      const removePropertySpy = vi.spyOn(pane.style, "removeProperty");

      // 1. Standard title capsule (420px) inside 1000px header with 220px actions -> syncs to 420px via ResizeObserver.
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rect(1000));
      vi.spyOn(title, "getBoundingClientRect").mockReturnValue(rect(420));
      vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(rect(220));
      act(() => {
        initialObserver.callback([], {} as ResizeObserver);
      });
      expect(pane.style.getPropertyValue("--task-anchor-title-width")).toBe("420px");
      expect(pane.style.getPropertyValue("--task-anchor-max-width")).toBe("420px");
      expect(setPropertySpy).toHaveBeenCalledTimes(2);

      // Repeated ResizeObserver / resize callback with unchanged dimensions does not rewrite CSS custom properties.
      setPropertySpy.mockClear();
      removePropertySpy.mockClear();
      act(() => {
        initialObserver.callback([], {} as ResizeObserver);
      });
      fireEvent(window, new Event("resize"));
      expect(setPropertySpy).not.toHaveBeenCalled();
      expect(removePropertySpy).not.toHaveBeenCalled();

      // Scrolling to show and hide the anchor neither writes style properties nor recreates ResizeObserver.
      fireEvent.scroll(mock.scroller);
      const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
      expect(anchor).toHaveClass("task-anchor-compact");
      mockScrollGeometry(view.container, {
        headerBottom: 52,
        messageTop: 80,
        messageBottom: 140,
      });
      fireEvent.scroll(mock.scroller);
      expect(view.container.querySelector("button.task-anchor")).toBeNull();
      expect(setPropertySpy).not.toHaveBeenCalled();
      expect(removePropertySpy).not.toHaveBeenCalled();
      expect(headerObservers).toHaveLength(1);
      expect(initialObserver.disconnected).toBe(false);

      // 2. Tiny title capsule ("Чат", 150px) -> lifts max-width to 300px readability floor while clear of actions.
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rect(1000));
      vi.spyOn(title, "getBoundingClientRect").mockReturnValue(rect(150));
      vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(rect(220));
      fireEvent(window, new Event("resize"));
      expect(pane.style.getPropertyValue("--task-anchor-title-width")).toBe("150px");
      expect(pane.style.getPropertyValue("--task-anchor-max-width")).toBe("300px");

      // 3. Tighter desktop header (500px) with 240px actions + 16px gap -> capped at availableWidth = 244px.
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rect(500));
      vi.spyOn(title, "getBoundingClientRect").mockReturnValue(rect(180));
      vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(rect(240));
      fireEvent(window, new Event("resize"));
      expect(pane.style.getPropertyValue("--task-anchor-title-width")).toBe("180px");
      expect(pane.style.getPropertyValue("--task-anchor-max-width")).toBe("244px");
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });

  it("skips system auto-continuation user messages in favor of the real user task message", () => {
    const api = threadApi();
    const startedAt = Date.now() - 12_000;
    const activeSummary: ThreadSummary = {
      ...summary,
      state: "running",
      currentTurnId: "turn-resumed",
    };
    mockThreadConnection(api, activeSummary, {
      turns: [
        {
          id: "turn-original",
          status: "failed",
          startedAt: startedAt - 60_000,
          completedAt: startedAt - 10_000,
          durationMs: 50_000,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "msg-real-task",
              status: "completed",
              text: "Синхронизируй ширину якоря с капсулой заголовка",
              images: [],
              timestamp: startedAt - 60_000,
              phase: null,
            },
            {
              type: "agentMessage",
              id: "msg-partial",
              status: "completed",
              text: "Начал работу…",
              images: [],
              timestamp: startedAt - 30_000,
              phase: "commentary",
            },
          ],
        },
        {
          id: "turn-resumed",
          status: "inProgress",
          startedAt,
          completedAt: null,
          durationMs: null,
          progress: { ...progress(), startedAt, explanation: "Дописываю тесты" },
          items: [
            {
              type: "userMessage",
              id: "msg-auto-resume",
              status: "completed",
              text:
                "Продолжи последнюю незавершённую задачу из сохранённой истории. " +
                "Выполнение остановилось из-за лимита аккаунта. Учитывай уже выполненные действия " +
                "и результаты инструментов; не повторяй завершённые действия.",
              images: [],
              timestamp: startedAt,
              phase: null,
            },
            {
              type: "userMessage",
              id: "msg-auth-resume",
              status: "completed",
              text:
                "Продолжи последнюю незавершённую задачу из сохранённой истории. " +
                "Выполнение остановилось из-за истёкшей авторизации аккаунта.",
              images: [],
              timestamp: startedAt + 100,
              phase: null,
            },
          ],
        },
      ],
    });

    const view = renderThread();
    const scroller = view.container.querySelector(".conversation-scroll") as HTMLDivElement;
    const header = view.container.querySelector(".workspace-header") as HTMLElement;
    const realMessage = view.container.querySelector(
      'article[data-message-id="msg-real-task"]',
    ) as HTMLElement;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 880,
      width: 880,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      top: 8,
      bottom: 52,
      left: 20,
      right: 860,
      width: 840,
      height: 44,
      x: 20,
      y: 8,
      toJSON: () => ({}),
    });
    vi.spyOn(realMessage, "getBoundingClientRect").mockReturnValue({
      top: -120,
      bottom: -40,
      left: 28,
      right: 600,
      width: 572,
      height: 80,
      x: 28,
      y: -120,
      toJSON: () => ({}),
    });

    fireEvent.scroll(scroller);
    const anchor = view.container.querySelector("button.task-anchor") as HTMLButtonElement;
    expect(anchor).not.toBeNull();
    expect(anchor).toHaveClass("task-anchor-with-status");
    expect(anchor.querySelector(".task-anchor-title")).toHaveTextContent(
      "Синхронизируй ширину якоря с капсулой заголовка",
    );
    expect(anchor.textContent).not.toContain("Продолжи последнюю незавершённую задачу");
    expect(anchor).toHaveTextContent("Дописываю тесты");
  });
});

describe("worker queued follow-ups", () => {
  const childSummary: ThreadSummary = {
    ...summary,
    state: "running",
    currentTurnId: "turn-1",
    workerSession: {
      name: "Фронтенд",
      delegated: true,
      parentThreadId: "parent-thread",
      workerId: "frontend",
      projectKey: "proj",
      processId: "proc-1",
      sessionId: "sess-child",
    },
  };

  function makeChildProcess(
    queuedFollowUps?: WorkerProcess["sessions"][number]["queuedFollowUps"],
  ): WorkerProcess[] {
    return [
      {
        id: "proc-1",
        projectKey: "proj",
        projectName: "Проект",
        sessions: [
          {
            id: "sess-parent",
            parentId: null,
            kind: "session",
            workerId: "lead",
            workerName: "Тимлид",
            provider: "codex",
            threadId: "parent-thread",
            title: "Координация",
            status: "waiting",
            waitingFor: ["sess-child"],
            createdAt: 100,
            updatedAt: 150,
          },
          {
            id: "sess-child",
            parentId: "sess-parent",
            kind: "assignment",
            workerId: "frontend",
            workerName: "Фронтенд",
            provider: "codex",
            threadId: "thread",
            title: "Очередь дополнений",
            status: "running",
            waitingFor: [],
            ...(queuedFollowUps ? { queuedFollowUps } : {}),
            createdAt: 120,
            updatedAt: 200,
          },
        ],
      },
    ];
  }

  it("renders queuedFollowUps in the queue block as read-only without control buttons", async () => {
    const api = {
      ...threadApi(),
      workerProcesses: vi.fn().mockResolvedValue(
        makeChildProcess([
          {
            id: "fu-1",
            senderName: "Тимлид",
            message: "Добавь дедупликацию и тесты",
            createdAt: 300,
          },
          {
            id: "fu-2",
            senderName: "",
            message: "Сообщение без имени отправителя",
            createdAt: 310,
          },
        ]),
      ),
    };
    mockThreadConnection(api, childSummary, {
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          startedAt: 120,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "agentMessage",
              id: "agent-1",
              status: "inProgress",
              text: "Работаю над задачей",
              images: [],
              timestamp: 125,
              phase: "commentary",
            },
          ],
        },
      ],
    });

    renderThread();

    const queue = await screen.findByRole("region", { name: "Очередь сообщений" });
    expect(
      Array.from(queue.querySelectorAll("[data-message-id]")).map((node) =>
        node.getAttribute("data-message-id"),
      ),
    ).toEqual(["kanban:fu-1:resume", "kanban:fu-2:resume"]);
    expect(queue).toHaveTextContent("Продолжение от «Тимлид»");
    expect(queue).toHaveTextContent("Добавь дедупликацию и тесты");
    expect(queue).toHaveTextContent("Сообщение без имени отправителя");
    expect(screen.getAllByText("В очереди")).toHaveLength(2);
    expect(queue.querySelector(".queued-message-actions")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Изменить сообщение в очереди" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Удалить сообщение из очереди" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Отправить сейчас" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить отправку" })).not.toBeInTheDocument();

    // Keyboard shortcut must not send a read-only worker follow-up.
    const composer = screen.getByRole("textbox", { name: "Направить текущую задачу" });
    fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true });
    expect(api.sendQueuedNow).not.toHaveBeenCalled();
  });

  it("deduplicates queuedFollowUps already present in detail.queuedMessages or materialized in turns", async () => {
    const api = {
      ...threadApi(),
      workerProcesses: vi.fn().mockResolvedValue(
        makeChildProcess([
          {
            id: "in-server-queue",
            senderName: "Тимлид",
            message: "Уже в серверной очереди",
            createdAt: 200,
          },
          {
            id: "materialized-by-id",
            senderName: "Тимлид",
            message: "Уже в ленте по id",
            createdAt: 210,
          },
          {
            id: "materialized-by-receipt",
            senderName: "Тимлид",
            message: "Уже в ленте по deliveryReceipt",
            createdAt: 220,
          },
          {
            id: "still-waiting",
            senderName: "Тимлид",
            message: "Ещё ждёт окончания хода",
            createdAt: 230,
          },
        ]),
      ),
    };
    mockThreadConnection(api, childSummary, {
      queuedMessages: [
        {
          id: "kanban:in-server-queue:resume",
          threadId: "thread",
          text: "Продолжение от «Тимлид»\nУже в серверной очереди",
          createdAt: 200,
          status: "queued",
        },
      ],
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          startedAt: 120,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "kanban:materialized-by-id:resume",
              status: "completed",
              text: "Продолжение от «Тимлид»\nУже в ленте по id",
              images: [],
              timestamp: 210,
              phase: null,
            },
            {
              type: "userMessage",
              id: "native-item-1",
              status: "completed",
              text: "Продолжение от «Тимлид»\nУже в ленте по deliveryReceipt",
              images: [],
              timestamp: 220,
              phase: null,
              deliveryReceipt: {
                version: 1,
                clientId: "kanban:materialized-by-receipt:resume",
                threadId: "thread",
                turnId: "turn-1",
              },
            },
          ],
        },
      ],
    });

    renderThread();

    await waitFor(() => {
      const queue = screen.getByRole("region", { name: "Очередь сообщений" });
      expect(
        Array.from(queue.querySelectorAll("[data-message-id]")).map((node) =>
          node.getAttribute("data-message-id"),
        ),
      ).toEqual(["kanban:in-server-queue:resume", "kanban:still-waiting:resume"]);
    });

    const queue = screen.getByRole("region", { name: "Очередь сообщений" });
    expect(queue).not.toHaveTextContent("Уже в ленте по id");
    expect(queue).not.toHaveTextContent("Уже в ленте по deliveryReceipt");
    expect(queue).toHaveTextContent("Ещё ждёт окончания хода");
  });

  it("keeps user queued message actions and shortcut working alongside read-only worker follow-ups", async () => {
    const api = {
      ...threadApi(),
      workerProcesses: vi.fn().mockResolvedValue(
        makeChildProcess([
          {
            id: "fu-early",
            senderName: "Тимлид",
            message: "Дополнение от тимлида",
            createdAt: 100,
          },
        ]),
      ),
    };
    mockThreadConnection(api, childSummary, {
      queuedMessages: [
        {
          id: "user-queued-1",
          threadId: "thread",
          text: "Своё сообщение пользователя",
          createdAt: 200,
          status: "queued",
        },
      ],
    });

    renderThread();

    await waitFor(() => {
      const queue = screen.getByRole("region", { name: "Очередь сообщений" });
      expect(
        Array.from(queue.querySelectorAll("[data-message-id]")).map((node) =>
          node.getAttribute("data-message-id"),
        ),
      ).toEqual(["kanban:fu-early:resume", "user-queued-1"]);
    });

    const queue = screen.getByRole("region", { name: "Очередь сообщений" });
    const workerCard = queue.querySelector('[data-message-id="kanban:fu-early:resume"]')!;
    const userCard = queue.querySelector('[data-message-id="user-queued-1"]')!;
    expect(workerCard.querySelector(".queued-message-actions")).toBeNull();
    expect(userCard.querySelector(".queued-message-actions")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: "Изменить сообщение в очереди" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Удалить сообщение из очереди" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Отправить сейчас" })).toHaveLength(1);

    const composer = screen.getByRole("textbox", { name: "Направить текущую задачу" });
    fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(api.sendQueuedNow).toHaveBeenCalledWith("thread", "user-queued-1"));
  });

  it("displays materialized steer and queue follow-up messages in the timeline", () => {
    const api = {
      ...threadApi(),
      workerProcesses: vi.fn().mockResolvedValue(makeChildProcess()),
    };
    mockThreadConnection(api, childSummary, {
      turns: [
        {
          id: "turn-1",
          status: "inProgress",
          startedAt: 120,
          completedAt: null,
          durationMs: null,
          progress: progress(),
          items: [
            {
              type: "userMessage",
              id: "kanban:steer-1:resume",
              status: "completed",
              text:
                "Дополнение от «Тимлид»\nПроверь также светлую тему\n\n" +
                "Учти это в текущей задаче и включи в общий итог через worker_finish.",
              images: [],
              timestamp: 150,
              phase: null,
            },
            {
              type: "userMessage",
              id: "kanban:queue-1:resume",
              status: "completed",
              text:
                "Продолжение от «Тимлид»\nДобавь проверку шортката\n\n" +
                "Передай итог отправителю через worker_finish.",
              images: [],
              timestamp: 180,
              phase: null,
            },
          ],
        },
      ],
    });

    const view = renderThread();
    const steerCard = view.container.querySelector('[data-message-id="kanban:steer-1:resume"]');
    const queueCard = view.container.querySelector('[data-message-id="kanban:queue-1:resume"]');
    expect(steerCard).not.toBeNull();
    expect(steerCard).toHaveTextContent("Дополнение от «Тимлид»");
    expect(steerCard).toHaveTextContent("Проверь также светлую тему");
    expect(queueCard).not.toBeNull();
    expect(queueCard).toHaveTextContent("Продолжение от «Тимлид»");
    expect(queueCard).toHaveTextContent("Добавь проверку шортката");
  });
});
