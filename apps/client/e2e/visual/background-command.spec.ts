import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  KanbanBoard,
  ServerEvent,
  ThreadDetail,
  TurnView,
  UiLanguage,
} from "@codexnest/protocol";

import {
  DESKTOP_VIEWPORT,
  PHONE_VIEWPORT,
  installVisualFixture,
  mainThread,
  snapshot,
  waitForVisualReady,
} from "./fixtures";

const now = Date.UTC(2026, 7, 3, 12);
const threadId = mainThread.id;
const threadPath = `/threads/${threadId}`;
const boardPath = "/projects/project-nest/kanban";
const gemini = process.env.GEMINI_VISUAL === "1";
const geminiFailure =
  "Gemini не завершил запрос. Проверьте вход, прокси и доступ к модели. Запрос автоматически не повторялся.";
const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

type Command = NonNullable<TurnView["backgroundCommand"]>;

async function seedChat(
  page: Page,
  theme: "light" | "dark",
  language: UiLanguage,
  worker: boolean,
) {
  const ru = language === "ru";
  const title = ru ? "Сбор отчёта" : "Generate report";
  const summary = {
    ...mainThread,
    title,
    state: "running" as ThreadDetail["summary"]["state"],
    currentTurnId: "origin" as string | null,
    workerSession: worker ? { name: ru ? "Работник Gemini" : "Gemini worker" } : undefined,
    settings: {
      ...mainThread.settings,
      collaborationMode: "default" as const,
      ...(gemini ? { model: "gemini-3.8-flash" } : {}),
    },
  };
  const seed = {
    ...snapshot,
    uiLanguage: language,
    attention: [],
    threads: [summary],
    models: gemini ? [] : snapshot.models,
    projects: [{ ...snapshot.projects[0]!, displayName: ru ? "Проверка Gemini" : "Gemini QA" }],
  };
  const origin: TurnView = {
    id: "origin",
    status: "inProgress",
    startedAt: now - 64_000,
    completedAt: null,
    durationMs: null,
    progress: {
      startedAt: now - 64_000,
      explanation: null,
      steps: [],
      filesChanged: 0,
      additions: 0,
      deletions: 0,
    },
    items: [
      {
        id: "user",
        type: "userMessage",
        status: "completed",
        text: ru ? "Собери отчёт по тестовому запуску." : "Generate a report for the test run.",
        timestamp: now - 64_000,
        images: [],
        phase: null,
      },
      {
        id: "reply",
        type: "agentMessage",
        status: "completed",
        text: ru ? "Запускаю сбор отчёта." : "Starting report generation.",
        timestamp: now - 52_000,
        images: [],
        phase: null,
      },
      {
        id: "command",
        type: "command",
        status: "completed",
        kind: "command",
        cwd: null,
        command: "generate-report",
        output: "",
        exitCode: null,
      },
    ],
  };
  const detail: ThreadDetail = {
    summary,
    turns: [origin],
    olderTurnsCursor: null,
    queuedMessages: [],
    draft: null,
  };
  const board: KanbanBoard = {
    id: "board",
    projectPath: summary.cwd,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    stages: [
      { id: "working", role: "working", name: ru ? "В работе" : "In progress", description: "" },
    ],
    categories: [],
    cards: [
      {
        id: "report",
        title,
        description: ru
          ? "Собрать отчёт по тестовому запуску."
          : "Generate a report for the test run.",
        stageId: "working",
        categoryId: null,
        classification: "ready",
        error: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    runs: [
      {
        id: "run",
        kind: "execute",
        cardIds: ["report"],
        provider: "gemini",
        threadId,
        sessionUrl: threadPath,
        status: "running",
        error: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
  const respond = (route: Route, json: unknown) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers })
      : route.fulfill({ json, headers });
  await installVisualFixture(page, {
    theme,
    language,
    snapshot: seed,
    storagePrefix: gemini ? "gemininest" : "codexnest",
  });
  await page.route("**/api/v1/projects/project-nest/kanban**", (route) => respond(route, board));
  await page.route(`**/api/v1/threads/${threadId}`, (route) => respond(route, detail));
  let send!: (event: ServerEvent) => void;
  await page.routeWebSocket(
    gemini ? "wss://codexnest.visual/api/v1/ui/events" : "wss://codexnest.visual/api/v1/events",
    (socket) => {
      send = (event) =>
        socket.send(JSON.stringify({ type: "event", sequence: ++seed.sequence, event }));
      socket.onMessage((message) => {
        const frame = JSON.parse(message.toString());
        if (frame.type === "authenticate")
          socket.send(JSON.stringify({ type: "snapshot", snapshot: seed }));
        if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      });
    },
  );
  const setCommand = (command: Omit<Command, "startedAt">) => {
    const waiting = command.state === "waiting";
    origin.status = "completed";
    origin.completedAt = now - 42_000;
    origin.durationMs = 22_000;
    origin.backgroundCommand = { startedAt: now - 42_000, ...command };
    summary.currentTurnId = waiting ? origin.id : null;
    summary.state =
      command.state === "cancelled"
        ? "interrupted"
        : command.state === "failed"
          ? "failed"
          : waiting
            ? "running"
            : "completed";
    send({ type: "turn.replaced", threadId, turn: origin });
    send({ type: "thread.upserted", thread: summary });
  };
  const interrupts: unknown[] = [];
  await page.route(`**/api/v1/threads/${threadId}/interrupt`, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    expect(route.request().method()).toBe("POST");
    interrupts.push(route.request().postDataJSON());
    setCommand({ state: "cancelled", reason: "stopped" });
    await route.fulfill({ status: 204, headers });
  });
  if (worker) {
    await page.goto(boardPath);
    await page
      .getByRole("button", {
        name: ru ? `Изменить задачу «${title}»` : `Edit task “${title}”`,
      })
      .click();
    await page.getByRole("link", { name: ru ? "Открыть сессию" : "Open session" }).click();
    await expect(page).toHaveURL(new RegExp(`${threadPath}$`));
  } else {
    await page.goto(threadPath);
  }
  const addFailedContinuation = () => {
    const continuation: TurnView = {
      ...origin,
      id: "continuation",
      backgroundCommand: undefined,
      status: "failed",
      items: [{ id: "error", type: "error", status: "failed", message: geminiFailure }],
    };
    detail.turns.push(continuation);
    send({ type: "turn.replaced", threadId, turn: continuation });
    summary.state = "failed";
    send({ type: "thread.upserted", thread: summary });
  };
  return { setCommand, interrupts, addFailedContinuation };
}

for (const [device, viewport] of [
  ["desktop", DESKTOP_VIEWPORT],
  ["phone", PHONE_VIEWPORT],
] as const) {
  test.describe(device, () => {
    test.use({ viewport, isMobile: device === "phone", hasTouch: device === "phone" });
    for (const worker of [false, true]) {
      for (const theme of ["light", "dark"] as const) {
        for (const language of ["ru", "en"] as const) {
          test(`${worker ? "Kanban" : "direct"} wait ${theme} ${language}`, async ({
            page,
          }, info) => {
            const { setCommand, interrupts } = await seedChat(page, theme, language, worker);
            const ru = language === "ru";
            const origin = page.locator('[data-turn-id="origin"]');
            const phase = origin.locator(".turn-activity-phase");
            const stop = page.getByRole("button", { name: ru ? "Остановить задачу" : "Stop task" });
            const waiting = ru ? "Ожидание фоновой команды" : "Waiting for the background command";
            const journal = origin.getByRole("button", {
              name: worker
                ? ru
                  ? "Журнал действий"
                  : "Activity log"
                : `${waiting} — ${ru ? "Технические детали" : "Technical details"}`,
            });

            await expect(origin.locator(".turn-activity-state-active .spinner")).toBeVisible();
            setCommand({ state: "waiting" });
            await expect(phase).toHaveText(waiting);
            await expect(origin.locator(".turn-activity-state-waiting svg")).toBeVisible();
            await expect(origin.locator(".turn-activity-duration")).toHaveText(ru ? "42с" : "42s");
            await expect(stop).toBeEnabled();
            await waitForVisualReady(page);
            await page.screenshot({ path: info.outputPath("01-waiting.png") });
            expect(
              await phase.evaluate((element) => element.scrollWidth <= element.clientWidth),
            ).toBe(true);
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            ).toBe(true);

            await journal.focus();
            await page.keyboard.press("Shift+Tab");
            await expect(journal).not.toBeFocused();
            await page.keyboard.press("Tab");
            await expect(journal).toBeFocused();
            await page.keyboard.press("Enter");
            await expect(journal).toHaveAttribute("aria-expanded", "true");
            await page.keyboard.press("Space");
            await expect(journal).toHaveAttribute("aria-expanded", "false");

            await page.reload();
            await expect(phase).toHaveText(waiting);
            await expect(stop).toBeEnabled();
            await stop.focus();
            await page.keyboard.press("Shift+Tab");
            await expect(stop).not.toBeFocused();
            await page.keyboard.press("Tab");
            await expect(stop).toBeFocused();
            await page.keyboard.press("Enter");
            expect(interrupts).toEqual([{ turnId: "origin" }]);
            await expect(phase).toHaveText(
              ru ? "Ожидание фоновой команды отменено" : "Background command wait cancelled",
            );
            await expect(stop).toHaveCount(0);
            await expect(origin.locator(".turn-activity-duration")).toHaveCount(0);
            await expect(origin.locator(".turn-activity-state-interrupted svg")).toBeVisible();
            await expect(page.locator(".timeline .userMessage")).toHaveCount(1);
            await waitForVisualReady(page);
            await page.screenshot({ path: info.outputPath("02-cancelled.png") });
          });
        }
      }
    }
  });
}

for (const language of ["ru", "en"] as const) {
  test(`distinguishes command results and continuation on ${language}`, async ({ page }, info) => {
    const ru = language === "ru";
    await page.setViewportSize(ru ? PHONE_VIEWPORT : DESKTOP_VIEWPORT);
    const { setCommand, addFailedContinuation } = await seedChat(
      page,
      ru ? "dark" : "light",
      language,
      ru,
    );
    const origin = page.locator('[data-turn-id="origin"]');
    const phase = origin.locator(".turn-activity-phase");
    await expect(origin.locator(".turn-activity-state-active .spinner")).toBeVisible();
    for (const [command, label, file] of [
      [
        { state: "exited", exitCode: 7 },
        ru ? "Ошибка фоновой команды (код 7)" : "Background command failed (exit code 7)",
        "01-nonzero",
      ],
      [
        { state: "cancelled", reason: "restart" },
        ru
          ? "Ожидание фоновой команды прервано перезапуском"
          : "Background command wait interrupted by a restart",
        "02-restart",
      ],
      [
        { state: "failed", reason: "deliveryFailed" },
        ru
          ? "Не удалось передать результат фоновой команды в сессию"
          : "Could not deliver the background command result to the session",
        "03-delivery-failed",
      ],
      [
        { state: "exited", exitCode: 0 },
        ru ? "Фоновая команда завершилась (код 0)" : "Background command finished (exit code 0)",
        "04-zero",
      ],
    ] as const) {
      setCommand(command);
      await expect(phase).toHaveText(label);
      if (command.state === "cancelled") {
        await expect(origin.locator(".turn-activity-state-interrupted svg")).toBeVisible();
      } else if (command.state === "failed" || command.exitCode !== 0) {
        await expect(origin.locator(".turn-activity-state-failed svg")).toBeVisible();
      }
      await expect(origin.locator(".message-footer .turn-activity-row")).toHaveCount(0);
      await waitForVisualReady(page);
      await page.screenshot({ path: info.outputPath(`${file}.png`) });
    }
    addFailedContinuation();
    await expect(
      page.getByText(ru ? geminiFailure : /Gemini did not finish the request/),
    ).toBeVisible();
    await expect(page.locator(".timeline .userMessage")).toHaveCount(1);
    await page.reload();
    await expect(phase).toHaveText(
      ru ? "Фоновая команда завершилась (код 0)" : "Background command finished (exit code 0)",
    );
    await expect(
      page.locator('[data-turn-id="continuation"] .turn-activity-state-failed'),
    ).toBeVisible();
    await waitForVisualReady(page);
    await page.screenshot({ path: info.outputPath("05-continuation-failed.png") });
  });
}
