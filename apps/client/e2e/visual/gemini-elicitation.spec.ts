import { expect, test, type Locator, type Page } from "@playwright/test";
import type {
  AttentionRequest,
  AttentionResponse,
  ElicitationSchema,
  ServerEvent,
  ThreadDetail,
  UiLanguage,
} from "@codexnest/protocol";
import {
  attentionThread,
  DESKTOP_VIEWPORT,
  PHONE_VIEWPORT,
  installVisualFixture,
  snapshot,
  waitForVisualReady,
} from "./fixtures";

test.skip(process.env.GEMINI_VISUAL !== "1", "Requires the Gemini client");

type Copy = { ru: string; en: string };
type FixtureQuestion = {
  key: string;
  title: Copy;
  mode: "single" | "multiple" | "text";
  options: { value: string; label: Copy }[];
  otherKey?: string;
};

const questions: FixtureQuestion[] = [
  {
    key: "q1",
    title: {
      ru: "Какую политику хранения выбрать для папки отчётов?",
      en: "Which retention policy should the reports folder use?",
    },
    mode: "single",
    options: [
      {
        value: "1",
        label: { ru: "Сохранить текущую политику", en: "Keep the current policy" },
      },
      {
        value: "2",
        label: { ru: "Использовать общую политику", en: "Use the shared policy" },
      },
      {
        value: "3",
        label: { ru: "Настроить отдельно для отчётов", en: "Set a custom policy for reports" },
      },
    ],
    otherKey: "q1_other",
  },
  {
    key: "q2",
    title: {
      ru: "Что проверить перед включением новой политики для папки отчётов, если она применяется к запущенным задачам и временным файлам?",
      en: "Which checks should run before enabling the new retention policy if it applies to active jobs and temporary files?",
    },
    mode: "multiple",
    options: [
      { value: "1", label: { ru: "Лимиты места", en: "Disk quotas" } },
      { value: "2", label: { ru: "Открытые файлы", en: "Open files" } },
      { value: "3", label: { ru: "Мониторинг", en: "Monitoring" } },
    ],
    otherKey: "q2_other",
  },
  {
    key: "q3",
    title: {
      ru: "Какие исключения нужны для старых отчётов?",
      en: "What exceptions should we consider for older reports?",
    },
    mode: "text",
    options: [],
  },
  {
    key: "q4",
    title: {
      ru: "Когда сверим результаты проверки?",
      en: "When should we review the results?",
    },
    mode: "single",
    options: [
      { value: "1", label: { ru: "После проверки", en: "After the checks" } },
      { value: "2", label: { ru: "Перед включением", en: "Before enabling" } },
    ],
    otherKey: "q4_other",
  },
];

type Choice = { const: string; title: string };
type QuestionField =
  | { type: "string"; title: string; oneOf?: Choice[]; description?: string }
  | { type: "array"; title: string; items: { anyOf: Choice[] } };

function questionFields(language: keyof Copy) {
  const properties: Record<string, QuestionField> = {};
  for (const question of questions) {
    const title = question.title[language];
    const choices = question.options.map(({ value, label }) => ({
      const: value,
      title: label[language],
    }));
    properties[question.key] =
      question.mode === "multiple"
        ? { type: "array", title, items: { anyOf: choices } }
        : { type: "string", title, ...(choices.length ? { oneOf: choices } : {}) };
    if (question.otherKey) {
      properties[question.otherKey] = {
        type: "string",
        title: "Other",
        description: `Optional free-form answer to: ${title}`,
      };
    }
  }
  return properties;
}

async function actionsAreReachable(actions: Locator) {
  await expect
    .poll(() =>
      actions.evaluate((footer) =>
        [...footer.querySelectorAll("button")].every((button) => {
          const { left, right, top, bottom } = button.getBoundingClientRect();
          const x = (left + right) / 2;
          return [top + 4, (top + bottom) / 2, bottom - 4].every((y) =>
            button.contains(document.elementFromPoint(x, y)),
          );
        }),
      ),
    )
    .toBe(true);
}

async function openQuestionForm(
  page: Page,
  {
    language = "ru",
    theme = "light",
    required,
    longIdentifier = false,
    beforeAttention,
    responseStatus,
  }: {
    language?: UiLanguage;
    theme?: "light" | "dark";
    required?: string[];
    longIdentifier?: boolean;
    beforeAttention?: (showAttention: () => void) => Promise<void>;
    responseStatus?: (attempt: number) => Promise<number>;
  } = {},
) {
  const properties = questionFields(language);
  if (longIdentifier) {
    const field = properties.q2!;
    if (field.type !== "array") throw new Error("Expected a multiple-choice question");
    const identifier = "AntigravityPolicyIdentifier".repeat(15);
    field.title = `Проверьте политику для ${identifier} перед запуском`;
    field.items.anyOf[0]!.title = `Активный вариант ${identifier}`;
  }
  const thread = {
    ...attentionThread,
    title: language === "ru" ? "Хранение отчётов" : "Report retention",
    preview: "",
    settings: { ...attentionThread.settings, model: "gemini-3.1-pro-preview" },
  };
  const request: Extract<AttentionRequest, { kind: "elicitation" }> = {
    id: "attention-question-tool-42",
    kind: "elicitation",
    mode: "form",
    message: "The agent has 4 questions.",
    threadId: thread.id,
    turnId: thread.currentTurnId,
    itemId: null,
    url: null,
    schema: { properties, ...(required ? { required } : {}) } as unknown as ElicitationSchema,
    createdAt: thread.updatedAt,
  };
  const seed = {
    ...snapshot,
    uiLanguage: language,
    threads: [thread],
    projects: [{ ...snapshot.projects[0]!, displayName: "Reports" }],
    attention: beforeAttention ? [] : [request],
  };
  const detail: ThreadDetail = {
    summary: thread,
    olderTurnsCursor: null,
    queuedMessages: [],
    draft: null,
    turns: [
      {
        id: thread.currentTurnId!,
        status: "inProgress",
        startedAt: thread.updatedAt,
        completedAt: null,
        durationMs: null,
        items: [
          ...Array.from({ length: beforeAttention ? 18 : 0 }, (_, i) => ({
            type: "agentMessage" as const,
            id: `history-${i}`,
            status: "completed" as const,
            images: [],
            timestamp: thread.updatedAt - 1000,
            phase: "commentary" as const,
            text: `Предыдущее сообщение ${i + 1}.`,
          })),
          {
            type: "userMessage",
            id: "user",
            status: "completed",
            images: [],
            timestamp: thread.updatedAt,
            phase: null,
            text:
              language === "ru"
                ? "Проверь настройки хранения в папке отчётов."
                : "Review the retention settings for the reports folder.",
          },
          {
            type: "agentMessage",
            id: "agent",
            status: "completed",
            images: [],
            timestamp: thread.updatedAt,
            phase: "commentary",
            text:
              language === "ru"
                ? "Перед изменением настроек нужно уточнить политику и условия проверки."
                : "Before changing the settings, I need to confirm the policy and the checks.",
          },
        ],
      },
    ],
  };
  await installVisualFixture(page, {
    language,
    theme,
    storagePrefix: "gemininest",
    snapshot: seed,
  });
  const respond: AttentionResponse[] = [];
  let showAttention = () => {};
  let removeRequest = () => {};
  await page.routeWebSocket("wss://codexnest.visual/api/v1/ui/events", (socket) => {
    let sequence = seed.sequence;
    const send = (event: ServerEvent) =>
      socket.send(JSON.stringify({ type: "event", sequence: ++sequence, event }));
    showAttention = () => send({ type: "attention.upserted", attention: request });
    removeRequest = () => send({ type: "attention.removed", attentionId: request.id });
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.type === "authenticate")
        socket.send(JSON.stringify({ type: "snapshot", snapshot: seed }));
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
    });
  });
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-allow-methods": "POST, OPTIONS",
  };
  await page.route("**/api/v1/threads/session-attention", (route) =>
    route.fulfill({ json: detail, headers }),
  );
  await page.route(`**/api/v1/attention/${request.id}/respond`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    respond.push(route.request().postDataJSON());
    const status = (await responseStatus?.(respond.length)) ?? 204;
    await route.fulfill({
      status,
      headers,
      ...(status === 503 ? { json: { error: { message: "Service unavailable" } } } : {}),
    });
    if (status === 204) removeRequest();
  });
  await page.goto("/threads/session-attention");
  if (beforeAttention) await beforeAttention(() => showAttention());
  await expect(page.locator(".attention-card")).toBeVisible();
  await waitForVisualReady(page);
  return respond;
}

for (const theme of ["light", "dark"] as const) {
  for (const language of ["ru", "en"] as const) {
    for (const [device, viewport] of [
      ["desktop", DESKTOP_VIEWPORT],
      ["phone", PHONE_VIEWPORT],
    ] as const) {
      test(`${device} ${theme} ${language}: first question`, async ({ page }, testInfo) => {
        await page.setViewportSize(viewport);
        await openQuestionForm(page, { theme, language });
        const card = page.locator(".user-input-card");
        await expect(card).toBeVisible();
        await expect(card.locator(".user-input-progress")).toHaveText(
          language === "ru" ? "Вопрос 1 из 4" : "Question 1 of 4",
        );
        await expect(card.locator("legend")).toHaveText(questions[0]!.title[language]);
        await expect(card.locator("legend")).toHaveCSS("font-weight", "400");
        await expect(card.locator("legend")).toHaveCSS("font-family", /^Onest/);
        expect(await page.evaluate(() => document.fonts.check("400 14px Onest"))).toBe(true);
        await expect(card.getByRole("radio")).toHaveCount(3);
        await expect(
          card.getByRole("checkbox", { name: language === "ru" ? "Свой ответ" : "Your answer" }),
        ).toHaveCount(1);
        await expect(card.locator("input:checked, textarea")).toHaveCount(0);
        await expect(card.locator('[aria-current="step"]')).toHaveText("1");
        await expect(card.locator("h3")).toHaveCount(0);
        await expect(card).not.toContainText("The agent has 4 questions.");
        await expect(card.locator(".user-input-actions")).toBeInViewport({ ratio: 1 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
          viewport.width,
        );
        if (language === "ru" || device === "phone") {
          await page.screenshot({
            path: testInfo.outputPath(`${device}-${theme}-${language}.png`),
          });
        }
      });
    }
  }
}

test("keyboard, custom answer, checkboxes, back, and exact response payload", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const responses = await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  const steps = card.locator(".user-input-steps button");
  const next = card.getByRole("button", { name: "Далее" });
  const back = card.getByRole("button", { name: "Назад" });
  const answer = card.getByRole("textbox", { name: "Ваш ответ" });

  await steps.last().focus();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("radio").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const selected = card.getByRole("radio", { name: "Использовать общую политику" });
  await expect(selected).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("button", { name: "Очистить выбор" })).toBeFocused();
  await page.keyboard.press("Tab");
  const custom = card.getByRole("checkbox", { name: "Свой ответ" });
  await expect(custom).toBeFocused();
  await page.keyboard.press("Space");
  await expect(custom).toBeChecked();
  await expect(selected).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(answer).toBeFocused();
  await page.keyboard.type("  Только для новых отчётов  ");
  await expect(card.locator(".user-input-actions")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("phone-light-combined.png"), caret: "hide" });
  await page.keyboard.press("Tab");
  await expect(card.getByRole("button", { name: "Отказать" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(next).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(card.locator("legend")).toBeFocused();
  await expect(card.locator("legend")).toHaveText(questions[1]!.title.ru);
  await expect(card.getByRole("checkbox")).toHaveCount(4);
  await card.getByRole("checkbox", { name: "Лимиты места" }).check();
  await card.getByRole("checkbox", { name: "Открытые файлы" }).check();
  await expect(card.locator(".user-input-actions")).toBeInViewport({ ratio: 1 });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("phone-light-multiple.png") });

  await back.click();
  await expect(answer).toHaveValue("  Только для новых отчётов  ");
  await card.getByRole("button", { name: "Очистить выбор" }).click();
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(answer).toHaveValue("  Только для новых отчётов  ");
  await page.screenshot({ path: testInfo.outputPath("phone-light-text-only.png"), caret: "hide" });
  await next.click();
  await expect(card.getByRole("checkbox", { name: "Открытые файлы" })).toBeChecked();
  await card.getByRole("checkbox", { name: "Свой ответ" }).check();
  await answer.fill("  Проверить журналы  ");
  await next.click();
  await expect(answer).toBeVisible();
  await expect(card.getByRole("radio")).toHaveCount(0);
  await expect(card.getByText("Ваш ответ", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("phone-light-freeform.png") });
  await answer.fill("Test accounts only");
  await next.click();

  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 4 из 4");
  await card.getByRole("radio", { name: "После проверки" }).check();
  await card.getByRole("checkbox", { name: "Свой ответ" }).check();
  const footer = card.locator(".user-input-actions");
  const submit = card.getByRole("button", { name: "Отправить ответы" });
  await actionsAreReachable(footer);
  const customText =
    "  После смены  \nПроверить лимиты.\nСверить открытые файлы.\nСохранить журнал.\nСообщить итог.";
  const initialHeight = (await answer.boundingBox())!.height;
  await answer.fill(customText);
  await answer.press("Enter");
  await expect
    .poll(async () => (await answer.boundingBox())!.height)
    .toBeGreaterThan(initialHeight);
  const decline = card.getByRole("button", { name: "Отказать" });
  expect((await submit.boundingBox())!.y).toBeGreaterThan((await decline.boundingBox())!.y);
  await actionsAreReachable(footer);
  expect(responses).toEqual([]);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("phone-light-submit.png"), caret: "hide" });

  // Scroll away from the footer, then back using the chat scroll surface.
  const scroller = page.locator(".conversation-scroll");
  const scrollTop = await scroller.evaluate((node) => node.scrollTop);
  await page.mouse.move(368, 300);
  await page.mouse.wheel(0, -140);
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeLessThan(scrollTop);
  await page.mouse.wheel(0, 180);
  await actionsAreReachable(footer);

  const { x, y, width, height } = (await submit.boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "elicitation",
      action: "accept",
      content: {
        q1_other: "  Только для новых отчётов  ",
        q2: ["1", "2"],
        q2_other: "  Проверить журналы  ",
        q3: "Test accounts only",
        q4: "1",
        q4_other: `${customText}\n`,
      },
    },
  ]);
});

test("optional steps can be empty and partial payload omits skipped fields", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const responses = await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  const next = card.getByRole("button", { name: "Далее" });
  await next.click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 2 из 4");
  await card.getByRole("checkbox", { name: "Лимиты места" }).check();
  await next.click();
  await card.getByRole("textbox").fill("   ");
  await next.click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 4 из 4");
  await expect(card.getByRole("alert")).toHaveCount(0);
  expect(responses).toEqual([]);
  const submit = card.getByRole("button", { name: "Отправить ответы" });
  await actionsAreReachable(card.locator(".user-input-actions"));
  await page.screenshot({ path: testInfo.outputPath("phone-light-partial.png") });
  await submit.click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([{ kind: "elicitation", action: "accept", content: { q2: ["1"] } }]);
});

test("only the exact field required by the schema blocks submission", async ({ page }) => {
  const responses = await openQuestionForm(page, { required: ["q1"] });
  const card = page.locator(".user-input-card");
  await card.getByRole("checkbox", { name: "Свой ответ" }).check();
  await card.getByRole("textbox").fill("Дополнение");
  await card.getByRole("button", { name: "Далее" }).click();
  await expect(card.getByRole("alert")).toHaveText("Выберите вариант ответа.");
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 1 из 4");
  await expect(card.getByRole("alert")).toHaveText("Выберите вариант ответа.");
  expect(responses).toEqual([]);
  await card.getByRole("radio").first().check();
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    { kind: "elicitation", action: "accept", content: { q1: "1", q1_other: "Дополнение" } },
  ]);
});

test.describe("touch and narrow viewport", () => {
  test.use({ hasTouch: true });
  test("wrapping, short viewport, and decline before answering", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 620 });
    const responses = await openQuestionForm(page, { language: "en", theme: "dark" });
    const card = page.locator(".user-input-card");
    await card.locator(".user-input-steps button").nth(1).tap();
    await expect(card.locator("legend")).toHaveText(questions[1]!.title.en);
    await card.getByRole("checkbox", { name: "Open files" }).tap();
    await expect(card.getByRole("checkbox", { name: "Open files" })).toBeChecked();
    for (const width of [320, 360, 820, 821]) {
      await page.setViewportSize({ width, height: 620 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      for (const name of ["Decline", "Back", "Next"]) {
        const button = card.getByRole("button", { name });
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    }
    await page.setViewportSize({ width: 320, height: 620 });
    await card.getByRole("button", { name: "Decline" }).tap();
    await expect(card).toHaveCount(0);
    expect(responses).toEqual([{ kind: "elicitation", action: "decline", content: null }]);
  });
});

test.describe("focused options on short mobile viewports", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [
    [320, 480],
    [390, 540],
  ]) {
    test(`Space keeps the option and focus ring visible after Back at ${width}x${height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height });
      await openQuestionForm(page, { theme: "dark", language: "en" });
      const card = page.locator(".user-input-card");
      const next = card.getByRole("button", { name: "Next" });
      await next.tap();
      await card.getByText("Your answer", { exact: true }).tap();
      const answer = card.getByRole("textbox");
      const draft = Array.from(
        { length: 12 },
        (_, i) => `Line ${i + 1}. Review open files and disk quotas.`,
      ).join("\n");
      await answer.fill(draft);
      await actionsAreReachable(card.locator(".user-input-actions"));
      await next.tap();
      await card.getByRole("button", { name: "Back" }).tap();

      const question = card.locator("legend");
      await expect(question).toBeFocused();
      const questionIsVisible = () =>
        question.evaluate((node) => {
          const { left, top } = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(left + 8, top + 8));
        });
      await waitForVisualReady(page);
      expect(await questionIsVisible()).toBe(true);
      await expect(answer).toHaveValue(draft);

      await page.keyboard.press("Tab");
      const option = card.getByRole("checkbox", { name: "Disk quotas" });
      const optionIsVisible = (option: Locator) =>
        option.evaluate((input) => {
          const row = input.closest("label")!;
          const { left, right, top, bottom } = row.getBoundingClientRect();
          const header = row.closest(".thread-workspace")!.querySelector(".workspace-header")!;
          const { outlineStyle, outlineWidth } = getComputedStyle(row);
          return (
            input.matches(":focus-visible") &&
            outlineStyle === "solid" &&
            parseFloat(outlineWidth) > 0 &&
            top >= header.getBoundingClientRect().bottom &&
            [top + 6, bottom - 6].every((y) =>
              row.contains(document.elementFromPoint((left + right) / 2, y)),
            )
          );
        });
      const scrollPosition = () =>
        page.locator(".conversation-scroll").evaluate((node) => node.scrollTop);
      await expect(option).toBeFocused();
      await expect.poll(() => optionIsVisible(option)).toBe(true);
      const optionScroll = await scrollPosition();
      await page.keyboard.press("Space");
      await expect(option).toBeChecked();
      await expect(option).toBeFocused();
      await expect.poll(() => optionIsVisible(option)).toBe(true);
      expect(await scrollPosition()).toBe(optionScroll);
      await page.screenshot({ path: testInfo.outputPath(`after-space-${width}x${height}.png`) });

      // A single-choice step with the same long draft must preserve radio focus too.
      await card.locator(".user-input-steps button").first().tap();
      await card.getByText("Your answer", { exact: true }).tap();
      const radioDraft = Array.from(
        { length: 12 },
        (_, i) => `Line ${i + 1}. Keep the recent reports.`,
      ).join("\n");
      await answer.fill(radioDraft);
      await actionsAreReachable(card.locator(".user-input-actions"));
      await next.tap();
      await card.getByRole("button", { name: "Back" }).tap();
      await expect(question).toBeFocused();
      await waitForVisualReady(page);
      expect(await questionIsVisible()).toBe(true);
      await expect(answer).toHaveValue(radioDraft);
      await page.screenshot({
        path: testInfo.outputPath(`after-second-back-${width}x${height}.png`),
      });
      await page.keyboard.press("Tab");
      const radio = card.getByRole("radio").first();
      await expect(radio).toBeFocused();
      await expect.poll(() => optionIsVisible(radio)).toBe(true);
      const radioScroll = await scrollPosition();
      await page.keyboard.press("Space");
      await expect(radio).toBeChecked();
      await expect(radio).toBeFocused();
      await expect.poll(() => optionIsVisible(radio)).toBe(true);
      expect(await scrollPosition()).toBe(radioScroll);
      await page.screenshot({
        path: testInfo.outputPath(`after-radio-space-${width}x${height}.png`),
      });
    });
  }
});

test.describe("first touch submits a combined reply on the phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: PHONE_VIEWPORT });

  for (const textFirst of [true, false]) {
    test(`submits on the first tap with ${textFirst ? "text before choice" : "choice before text"}`, async ({
      page,
    }, testInfo) => {
      const responses = await openQuestionForm(page);
      const card = page.locator(".user-input-card");
      const next = card.getByRole("button", { name: "Далее" });
      for (let step = 1; step < 4; step++) await next.tap();
      const option = card.getByText("После проверки", { exact: true });
      if (!textFirst) await option.tap();
      await card.getByText("Свой ответ", { exact: true }).tap();
      const text = Array.from({ length: 24 }, (_, i) => `Строка ${i + 1}. Проверить отчёт.`).join(
        "\n",
      );
      await card.getByRole("textbox").tap();
      await page.keyboard.insertText(text);
      await waitForVisualReady(page);
      if (textFirst) await option.tap();
      await waitForVisualReady(page);

      const footer = card.locator(".user-input-actions");
      await actionsAreReachable(footer);
      const submit = card.getByRole("button", { name: "Отправить ответы" });
      const back = card.getByRole("button", { name: "Назад" });
      const composer = page.locator(".composer");
      const bounds = (await submit.boundingBox())!;
      const composerTop = (await composer.boundingBox())!.y;
      expect(bounds.y + bounds.height).toBeLessThan(composerTop);
      const backBounds = (await back.boundingBox())!;
      expect(backBounds.y + backBounds.height).toBeLessThan(composerTop);
      expect(responses).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(
          textFirst ? "phone-text-then-choice.png" : "phone-choice-then-text.png",
        ),
        caret: "hide",
      });

      await submit.evaluate((button) => {
        const scroller = button.closest(".conversation-scroll")!;
        const beforeTap = scroller.scrollTop;
        document.addEventListener(
          "click",
          (event) => {
            document.body.dataset.submitTapStable = String(
              event.target instanceof Node &&
                button.contains(event.target) &&
                scroller.scrollTop === beforeTap,
            );
          },
          { capture: true, once: true },
        );
      });
      await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await expect(card).toHaveCount(0);
      await expect(page.locator("body")).toHaveAttribute("data-submit-tap-stable", "true");
      expect(responses).toEqual([
        {
          kind: "elicitation",
          action: "accept",
          content: { q4: "1", q4_other: text },
        },
      ]);
    });
  }
});

test("long identifiers at 320px keep the question and actions reachable", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 620 });
  await openQuestionForm(page, { longIdentifier: true });
  const card = page.locator(".user-input-card");
  await card.locator(".user-input-steps button").nth(1).click();
  const legend = card.locator("legend");
  await expect(legend).toBeFocused();
  expect(
    await legend.evaluate((node) => {
      const { left, right, top } = node.getBoundingClientRect();
      return (
        left >= 0 &&
        right <= innerWidth &&
        !!node.contains(document.elementFromPoint(left + 8, top + 8))
      );
    }),
  ).toBe(true);
  const dimensions = await card.evaluate((node) => {
    const scroll = node.closest(".conversation-scroll")!;
    return {
      cardWidth: node.getBoundingClientRect().width,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
    };
  });
  expect(dimensions.cardWidth).toBeLessThanOrEqual(320);
  expect(dimensions.scrollWidth).toBe(dimensions.clientWidth);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("phone-320-long-identifier-question.png") });

  await card.getByRole("checkbox", { name: "Свой ответ" }).check();
  await card
    .getByRole("textbox")
    .fill("Проверить лимиты.\nПросмотреть открытые файлы.\nСохранить журнал.");
  await actionsAreReachable(card.locator(".user-input-actions"));
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: testInfo.outputPath("phone-320-long-identifier-actions.png"),
    caret: "hide",
  });
});

test("new questions and viewport resizing preserve the history scroll position", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 620 });
  const scroller = page.locator(".conversation-scroll");
  const position = () => scroller.evaluate((node) => node.scrollTop);
  let readingPosition = 0;
  await openQuestionForm(page, {
    beforeAttention: async (showAttention) => {
      await expect(page.getByText("Предыдущее сообщение 18.", { exact: false })).toBeVisible();
      const tailPosition = await position();
      // Stop tail following before positioning the reader. WebKit may keep
      // moving a native wheel gesture after the question reaches the view.
      await scroller.evaluate((node) => {
        node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
        node.scrollTop -= 600;
      });
      await expect.poll(position).toBeLessThan(tailPosition);
      await waitForVisualReady(page);
      readingPosition = await position();
      showAttention();
    },
  });
  expect(await position()).toBe(readingPosition);
  const card = page.locator(".user-input-card");
  const initialWidth = (await card.boundingBox())!.width;
  await page.setViewportSize({ width: 360, height: 620 });
  await waitForVisualReady(page);
  expect((await card.boundingBox())!.width).toBeLessThan(initialWidth);
  expect(await position()).toBe(readingPosition);
});

test("keyboard retry retains focus and payload, and respects focus moved during failure", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const first = Promise.withResolvers<number>();
  const second = Promise.withResolvers<number>();
  const responses = await openQuestionForm(page, {
    responseStatus: (attempt) =>
      attempt === 1 ? first.promise : attempt === 2 ? second.promise : Promise.resolve(204),
  });
  const card = page.locator(".user-input-card");
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("radio", { name: "Перед включением" }).check();
  await card.getByRole("checkbox", { name: "Свой ответ" }).check();
  await card.getByRole("textbox").fill("  После проверки лимитов  ");
  const send = card.locator(".user-input-navigation .primary");
  await send.focus();
  const width = (await send.boundingBox())!.width;
  await page.keyboard.press("Enter");
  await expect(send).toHaveAccessibleName("Отправляем ответы");
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(send).toBeFocused();
  expect((await send.boundingBox())!.width).toBeCloseTo(width, 1);
  await expect.poll(() => responses.length).toBe(1);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await actionsAreReachable(card.locator(".user-input-actions"));
  await page.screenshot({ path: testInfo.outputPath("phone-light-pending.png") });
  first.resolve(503);
  await expect(card.getByRole("alert")).toHaveText(
    "Не удалось выполнить действие. Повторите попытку.",
  );
  await expect(send).toBeFocused();
  await expect(send).toHaveAccessibleName("Отправить ответы");
  await expect(card.getByRole("textbox")).toHaveValue("  После проверки лимитов  ");
  await actionsAreReachable(card.locator(".user-input-actions"));
  await page.screenshot({ path: testInfo.outputPath("phone-light-retry.png") });
  expect(responses).toHaveLength(1);

  await page.keyboard.press("Enter");
  await expect.poll(() => responses.length).toBe(2);
  expect(responses[1]).toEqual(responses[0]);
  const composer = page.locator(".composer textarea");
  await composer.focus();
  second.resolve(503);
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(composer).toBeFocused();
  await send.focus();
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  expect(responses).toEqual(
    Array(3).fill({
      kind: "elicitation",
      action: "accept",
      content: { q4: "2", q4_other: "  После проверки лимитов  " },
    }),
  );
});

test("keyboard decline is pending and sends exactly once", async ({ page }) => {
  const request = Promise.withResolvers<number>();
  const responses = await openQuestionForm(page, { responseStatus: () => request.promise });
  const card = page.locator(".user-input-card");
  const decline = card.locator(".user-input-actions > button");
  await decline.focus();
  await page.keyboard.press("Enter");
  await expect(decline).toHaveAccessibleName("Отправляем…");
  await expect(decline).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => responses.length).toBe(1);
  request.resolve(204);
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([{ kind: "elicitation", action: "decline", content: null }]);
});

test("keyboard clear moves from unchecked radio directly to Other and retains text", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  await card.getByRole("radio").nth(1).check();
  const other = card.getByRole("checkbox", { name: "Свой ответ" });
  await other.check();
  const answer = card.getByRole("textbox");
  await answer.fill("Сохранить этот текст");
  const clear = card.getByRole("button", { name: "Очистить выбор" });
  await clear.focus();
  await page.keyboard.press("Enter");
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(card.getByRole("radio").last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(other).toBeFocused();
  await expect(answer).toHaveValue("Сохранить этот текст");
});
