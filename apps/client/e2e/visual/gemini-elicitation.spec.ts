import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  geminiQuestionsToUserInput,
  parseGeminiQuestionSchema,
  type AttentionRequest,
  type AttentionResponse,
  type ElicitationSchema,
  type ServerEvent,
  type ThreadDetail,
  type UiLanguage,
  type UpdateUserInputDraftRequest,
  type UserInputDraft,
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

async function installFakeMediaRecorder(page: Page) {
  await page.addInitScript(() => {
    class FakeMediaRecorder extends EventTarget {
      static isTypeSupported = () => true;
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

    (window as unknown as { MediaRecorder: typeof FakeMediaRecorder }).MediaRecorder =
      FakeMediaRecorder;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop() {} }],
        }),
      },
    });
  });
}

async function openQuestionForm(
  page: Page,
  {
    language = "ru",
    theme = "light",
    mode = "userInput",
    required,
    longIdentifier = false,
    beforeAttention,
    responseStatus,
    transcribeText,
  }: {
    language?: UiLanguage;
    theme?: "light" | "dark";
    mode?: "userInput" | "elicitation";
    required?: string[];
    longIdentifier?: boolean;
    beforeAttention?: (showAttention: () => void) => Promise<void>;
    responseStatus?: (attempt: number) => Promise<number>;
    transcribeText?: string;
  } = {},
) {
  if (transcribeText !== undefined) {
    await installFakeMediaRecorder(page);
  }
  const properties = questionFields(language);
  if (longIdentifier) {
    const field = properties.q2!;
    if (field.type !== "array") throw new Error("Expected a multiple-choice question");
    const identifier = "AntigravityPolicyIdentifier".repeat(15);
    field.title = `Проверьте политику для ${identifier} перед запуском`;
    field.items.anyOf[0]!.title = `Активный вариант ${identifier}`;
  }
  const schema = {
    properties,
    ...(required ? { required } : {}),
  } as unknown as ElicitationSchema;
  const parsed = parseGeminiQuestionSchema(schema);
  if (!parsed) throw new Error("Fixture schema failed parseGeminiQuestionSchema");

  const thread = {
    ...attentionThread,
    title: language === "ru" ? "Хранение отчётов" : "Report retention",
    preview: "",
    settings: { ...attentionThread.settings, model: "gemini-3.1-pro-preview" },
  };
  const requestId = "attention-question-tool-42";
  const userInputQuestions = geminiQuestionsToUserInput(parsed);
  const request: AttentionRequest =
    mode === "userInput"
      ? {
          id: requestId,
          kind: "userInput",
          threadId: thread.id,
          turnId: thread.currentTurnId,
          itemId: "tool-call-42",
          createdAt: thread.updatedAt,
          isBlocking: true,
          autoResolutionMs: null,
          draftKey: requestId,
          draft: null,
          questions: userInputQuestions,
        }
      : {
          id: requestId,
          kind: "elicitation",
          mode: "form",
          message: "The agent has 4 questions.",
          threadId: thread.id,
          turnId: thread.currentTurnId,
          itemId: null,
          url: null,
          schema,
          createdAt: thread.updatedAt,
        };
  const seed = {
    ...snapshot,
    provider: "gemini" as const,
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
  const draftUpdates: UpdateUserInputDraftRequest[] = [];
  let draftRevision = 0;
  let showAttention = () => {};
  let removeRequest: (response?: AttentionResponse) => void = () => {};
  await page.routeWebSocket("wss://codexnest.visual/api/v1/ui/events", (socket) => {
    let sequence = seed.sequence;
    const send = (event: ServerEvent) =>
      socket.send(JSON.stringify({ type: "event", sequence: ++sequence, event }));
    showAttention = () => send({ type: "attention.upserted", attention: request });
    removeRequest = (payload?: AttentionResponse) => {
      if (payload?.kind === "userInput") {
        const turn = detail.turns[0]!;
        const updatedTurn = {
          ...turn,
          items: [
            ...turn.items,
            {
              type: "userInputResponse" as const,
              id: "tool-call-42-response",
              status: "completed" as const,
              entries: userInputQuestions.map((question) => {
                const answers = (payload.answers[question.id] ?? []).filter((value) =>
                  value.trim(),
                );
                const other = payload.otherAnswers?.[question.id];
                if (typeof other === "string" && other.trim().length > 0) {
                  answers.push(other);
                }
                return {
                  header: question.header,
                  question: question.question,
                  answers,
                };
              }),
              timestamp: thread.updatedAt + 1000,
              afterItemId: null,
            },
          ],
        };
        detail.turns[0] = updatedTurn;
        send({ type: "turn.replaced", threadId: thread.id, turn: updatedTurn });
      }
      send({ type: "attention.removed", attentionId: request.id });
    };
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
    "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  };
  await page.route("**/api/v1/threads/session-attention", (route) =>
    route.fulfill({ json: detail, headers }),
  );
  await page.route(`**/api/v1/attention/${request.id}/draft`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const body = route.request().postDataJSON() as UpdateUserInputDraftRequest;
    draftUpdates.push(body);
    const saved: UserInputDraft = {
      answers: body.answers,
      ...(body.otherAnswers ? { otherAnswers: body.otherAnswers } : {}),
      currentQuestionId: body.currentQuestionId,
      revision: ++draftRevision,
      updatedAt: thread.updatedAt + draftRevision,
    };
    await route.fulfill({ json: saved, headers });
  });
  if (transcribeText !== undefined) {
    await page.route("**/api/v1/transcriptions", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      await route.fulfill({
        json: {
          text: transcribeText,
          timingEstimate: {
            sampleCount: 4,
            estimatedFixedProcessingMs: 700,
            estimatedProcessingMsPerAudioSecond: 150,
          },
        },
        headers,
      });
    });
  }
  await page.route(`**/api/v1/attention/${request.id}/respond`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const payload = route.request().postDataJSON() as AttentionResponse;
    respond.push(payload);
    const status = (await responseStatus?.(respond.length)) ?? 204;
    await route.fulfill({
      status,
      headers,
      ...(status === 503 ? { json: { error: { message: "Service unavailable" } } } : {}),
    });
    if (status === 204) removeRequest(payload);
  });
  await page.goto("/threads/session-attention");
  if (beforeAttention) await beforeAttention(() => showAttention());
  await expect(page.locator(".attention-card")).toBeVisible();
  await waitForVisualReady(page);
  return { responses: respond, draftUpdates };
}

for (const theme of ["light", "dark"] as const) {
  for (const language of ["ru", "en"] as const) {
    for (const [device, viewport] of [
      ["desktop", DESKTOP_VIEWPORT],
      ["phone", PHONE_VIEWPORT],
    ] as const) {
      test(`${device} ${theme} ${language}: unified UserInputForm`, async ({
        page,
        browserName,
      }, testInfo) => {
        await page.setViewportSize(viewport);
        await openQuestionForm(page, { theme, language });
        const card = page.locator(".user-input-card");
        await expect(card).toBeVisible();
        await expect(card.locator("h3")).toHaveText(
          language === "ru" ? "Gemini просит уточнение" : "Gemini needs clarification",
        );
        await expect(card.locator(".user-input-progress")).toHaveText(
          language === "ru" ? "Вопрос 1 из 4" : "Question 1 of 4",
        );
        await expect(card.locator("fieldset > legend")).toHaveClass(/sr-only/);
        await expect(card.locator("fieldset > p")).toHaveText(questions[0]!.title[language]);
        await expect(card.locator("fieldset > p")).toHaveCSS("font-weight", "400");
        await expect(card.locator("fieldset > p")).toHaveCSS("font-family", /^Onest/);
        expect(await page.evaluate(() => document.fonts.check("400 14px Onest"))).toBe(true);
        await expect(card.getByRole("radio")).toHaveCount(3);
        await expect(card.getByRole("checkbox")).toHaveCount(0);
        await expect(card.locator(".check small")).toHaveCount(0);

        const field = card.getByRole("textbox", {
          name: language === "ru" ? "Свой ответ" : "Your answer",
        });
        await expect(field).toBeVisible();
        await expect(field).toHaveAttribute("rows", "1");
        const microphone = card.locator(".user-input-microphone");
        await expect(microphone).toBeVisible();
        if (browserName === "chromium") {
          await expect(microphone).toBeEnabled();
          await expect(microphone).toHaveAccessibleName(
            language === "ru" ? "Начать запись" : "Start recording",
          );
        }
        await expect(
          card.getByRole("button", { name: language === "ru" ? "Отказать" : "Decline" }),
        ).toHaveCount(0);
        await expect(card.locator('[aria-current="step"]')).toHaveText("1");
        await expect(card.locator(".user-input-actions")).toBeInViewport({ ratio: 1 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
          viewport.width,
        );
        await page.screenshot({
          path: testInfo.outputPath(`${device}-${theme}-${language}.png`),
        });
      });
    }
  }
}

test("keyboard, radio toggle, combined answers, drafts, auto-growth, and userInputResponse timeline", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const { responses, draftUpdates } = await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  const steps = card.locator(".user-input-steps button");
  const next = card.getByRole("button", { name: "Далее" });
  const back = card.getByRole("button", { name: "Назад" });
  const answer = card.getByRole("textbox", { name: "Свой ответ" });

  // Keyboard selection and combined custom answer on step 1.
  await steps.last().focus();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("radio").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const selected = card.getByRole("radio", { name: "Использовать общую политику" });
  await expect(selected).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(answer).toBeFocused();
  await page.keyboard.type("  Только для новых отчётов  ");
  await expect(selected).toBeChecked();
  await expect(answer).toHaveValue("  Только для новых отчётов  ");
  await expect(card.getByRole("button", { name: "Очистить ответ" })).toBeVisible();
  await expect(card.locator(".user-input-actions")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("phone-light-combined.png"), caret: "hide" });

  // Clicking the already-selected radio clears only the radio, keeping text intact.
  await selected.click();
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(answer).toHaveValue("  Только для новых отчётов  ");
  await page.screenshot({ path: testInfo.outputPath("phone-light-text-only.png"), caret: "hide" });

  await next.click();
  await expect(card.locator("fieldset > p")).toHaveText(questions[1]!.title.ru);
  await expect(card.getByRole("checkbox")).toHaveCount(3);
  await card.getByRole("checkbox", { name: "Лимиты места" }).check();
  await card.getByRole("checkbox", { name: "Открытые файлы" }).check();
  await answer.fill("  Проверить журналы  ");
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("phone-light-multiple.png"), caret: "hide" });

  await next.click();
  await expect(card.locator("fieldset > p")).toHaveText(questions[2]!.title.ru);
  await expect(card.getByRole("radio")).toHaveCount(0);
  await expect(answer).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("phone-light-freeform.png") });
  await answer.fill("Test accounts only");

  await back.click();
  await expect(card.getByRole("checkbox", { name: "Открытые файлы" })).toBeChecked();
  await expect(answer).toHaveValue("  Проверить журналы  ");
  await next.click();
  await expect(answer).toHaveValue("Test accounts only");
  await next.click();

  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 4 из 4");
  await card.getByRole("radio", { name: "После проверки" }).check();
  const footer = card.locator(".user-input-actions");
  const submit = card.getByRole("button", { name: "Отправить ответы" });
  const initialHeight = (await answer.boundingBox())!.height;
  const customText =
    "  После смены  \nПроверить лимиты.\nСверить открытые файлы.\nСохранить журнал.\nСообщить итог.";
  await answer.fill(customText);
  await answer.press("Shift+Enter");
  await expect
    .poll(async () => (await answer.boundingBox())!.height)
    .toBeGreaterThan(initialHeight);
  await submit.scrollIntoViewIfNeeded();
  await actionsAreReachable(footer);
  expect(responses).toEqual([]);
  await expect.poll(() => draftUpdates.length).toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("phone-light-submit.png"), caret: "hide" });

  await submit.click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: {
        q2: ["Лимиты места", "Открытые файлы"],
        q3: ["Test accounts only"],
        q4: ["После проверки"],
      },
      otherAnswers: {
        q1: "  Только для новых отчётов  ",
        q2: "  Проверить журналы  ",
        q4: `${customText}\n`,
      },
    },
  ]);

  // Timeline renders userInputResponse without empty .user-input-topic elements.
  const responseCard = page.locator(".user-input-response");
  await expect(responseCard).toBeVisible();
  await expect(responseCard.locator(".user-input-topic")).toHaveCount(0);
  await expect(responseCard.locator(".user-input-question")).toHaveCount(4);
  await expect(responseCard).toContainText("После проверки");
  await page.screenshot({ path: testInfo.outputPath("phone-light-response-card.png") });
});

test("synchronous voice dictation inserts text while keeping the selected radio option", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const { responses } = await openQuestionForm(page, {
    transcribeText: "Только для новых отчётов",
  });
  const card = page.locator(".user-input-card");
  const shared = card.getByRole("radio", { name: "Использовать общую политику" });
  await shared.check();

  await card.getByRole("button", { name: "Начать запись" }).click();
  await expect(card.getByRole("button", { name: "Остановить запись" })).toBeVisible();
  await card.getByRole("button", { name: "Остановить запись" }).click();

  const answer = card.getByRole("textbox", { name: "Свой ответ" });
  await expect(answer).toHaveValue("Только для новых отчётов");
  await expect(shared).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("phone-light-voice-combined.png") });

  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: {
        q1: ["Использовать общую политику"],
      },
      otherAnswers: {
        q1: "Только для новых отчётов",
      },
    },
  ]);
});

test("optional steps can be empty and partial payload omits skipped fields", async ({ page }) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const { responses } = await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  const next = card.getByRole("button", { name: "Далее" });
  await next.click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 2 из 4");
  await card.getByRole("checkbox", { name: "Лимиты места" }).check();
  await next.click();
  await card.getByRole("textbox", { name: "Свой ответ" }).fill("   ");
  await next.click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 4 из 4");
  await expect(card.getByRole("alert")).toHaveCount(0);
  expect(responses).toEqual([]);
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([{ kind: "userInput", answers: { q2: ["Лимиты места"] } }]);
});

test("required and otherRequired fields block navigation and jump back on submit", async ({
  page,
}, testInfo) => {
  const { responses } = await openQuestionForm(page, { required: ["q1", "q1_other"] });
  const card = page.locator(".user-input-card");
  const answer = card.getByRole("textbox", { name: "Свой ответ" });

  await answer.fill("Дополнение");
  await card.getByRole("button", { name: "Далее" }).click();
  await expect(card.getByRole("alert")).toHaveText("Выберите вариант ответа.");
  await page.screenshot({ path: testInfo.outputPath("desktop-light-required-error.png") });

  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 1 из 4");
  await expect(card.getByRole("alert")).toHaveText("Выберите вариант ответа.");
  expect(responses).toEqual([]);

  await card.getByRole("radio").first().check();
  await answer.fill("   ");
  await card.getByRole("button", { name: "Далее" }).click();
  await expect(card.getByRole("alert")).toHaveText("Введите ответ.");
  await expect(answer).toHaveAttribute("aria-invalid", "true");

  await answer.fill("Дополнение");
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: { q1: ["Сохранить текущую политику"] },
      otherAnswers: { q1: "Дополнение" },
    },
  ]);
});

test("fallback elicitation mode renders unified UserInputForm with voice and skips draft PUTs", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const { responses, draftUpdates } = await openQuestionForm(page, {
    mode: "elicitation",
    transcribeText: "Голосовое дополнение",
  });
  const card = page.locator(".user-input-card");
  await expect(card.locator("h3")).toHaveText("Gemini просит уточнение");
  const radio = card.getByRole("radio", { name: "Использовать общую политику" });
  await radio.check();
  await card.getByRole("button", { name: "Начать запись" }).click();
  await card.getByRole("button", { name: "Остановить запись" }).click();
  await expect(card.getByRole("textbox", { name: "Свой ответ" })).toHaveValue(
    "Голосовое дополнение",
  );
  await expect(radio).toBeChecked();

  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "elicitation",
      action: "accept",
      content: { q1: "2", q1_other: "Голосовое дополнение" },
    },
  ]);
  expect(draftUpdates).toEqual([]);
});

test.describe("touch and narrow viewport", () => {
  test.use({ hasTouch: true });
  test("wrapping across breakpoints and long identifiers at 320px", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 620 });
    await openQuestionForm(page, { language: "ru", theme: "dark", longIdentifier: true });
    const card = page.locator(".user-input-card");
    await card.getByRole("button", { name: "Далее" }).tap();
    await expect(card.locator("fieldset > p")).toContainText("AntigravityPolicyIdentifier");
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
    await page.screenshot({ path: testInfo.outputPath("phone-320-dark-long-identifier.png") });

    for (const width of [320, 360, 820, 821]) {
      await page.setViewportSize({ width, height: 620 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      for (const name of ["Назад", "Далее"]) {
        const button = card.getByRole("button", { name });
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    }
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

test("submit failure preserves answers and allows retry", async ({ page }) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const { responses } = await openQuestionForm(page, {
    responseStatus: async (attempt) => (attempt === 1 ? 503 : 204),
  });
  const card = page.locator(".user-input-card");
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("radio", { name: "Перед включением" }).check();
  await card.getByRole("textbox", { name: "Свой ответ" }).fill("  После проверки лимитов  ");

  const submit = card.getByRole("button", { name: "Отправить ответы" });
  await submit.click();
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(card.getByRole("radio", { name: "Перед включением" })).toBeChecked();
  await expect(card.getByRole("textbox", { name: "Свой ответ" })).toHaveValue(
    "  После проверки лимитов  ",
  );

  await submit.click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: { q4: ["Перед включением"] },
      otherAnswers: { q4: "  После проверки лимитов  " },
    },
    {
      kind: "userInput",
      answers: { q4: ["Перед включением"] },
      otherAnswers: { q4: "  После проверки лимитов  " },
    },
  ]);
});

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: error-banner keeps >= 12px gap below freeform input and actions`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(PHONE_VIEWPORT);
    await openQuestionForm(page, {
      theme,
      required: ["q1", "q1_other"],
      responseStatus: async (attempt) => (attempt === 1 ? 503 : 204),
    });
    const card = page.locator(".user-input-card");
    const freeform = card.locator(".user-input-freeform");
    const actions = card.locator(".user-input-actions");
    const answer = card.getByRole("textbox", { name: "Свой ответ" });

    // Validation banner inside fieldset sits at least 12px below .user-input-freeform.
    await card.getByRole("button", { name: "Далее" }).click();
    const validationBanner = card.locator("fieldset > .error-banner");
    await expect(validationBanner).toBeVisible();
    const freeformBox = (await freeform.boundingBox())!;
    const validationBox = (await validationBanner.boundingBox())!;
    expect(validationBox.y - (freeformBox.y + freeformBox.height)).toBeGreaterThanOrEqual(12);
    await page.screenshot({ path: testInfo.outputPath(`phone-${theme}-validation-banner.png`) });

    // Submit error (503) banner on .attention-card sits at least 12px below .user-input-actions.
    await card.getByRole("radio", { name: "Сохранить текущую политику" }).check();
    await answer.fill("Дополнение");
    await card.locator(".user-input-steps button").last().click();
    await card.getByRole("button", { name: "Отправить ответы" }).click();
    const submitBanner = card.locator(":scope > .error-banner");
    await expect(submitBanner).toBeVisible();
    const actionsBox = (await actions.boundingBox())!;
    const submitBannerBox = (await submitBanner.boundingBox())!;
    expect(submitBannerBox.y - (actionsBox.y + actionsBox.height)).toBeGreaterThanOrEqual(12);
    await page.screenshot({ path: testInfo.outputPath(`phone-${theme}-submit-error-banner.png`) });
  });
}

test("typing an option label in Other without radio keeps radio unchecked and sends otherAnswers", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const optionLabel = "Сохранить текущую политику";
  const { responses } = await openQuestionForm(page);
  const card = page.locator(".user-input-card");
  const answer = card.getByRole("textbox", { name: "Свой ответ" });
  await answer.fill(optionLabel);
  await expect(answer).toHaveValue(optionLabel);
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: {},
      otherAnswers: { q1: optionLabel },
    },
  ]);
});

test("typing an option label in Other with required + otherRequired and another radio succeeds", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const optionLabel = "Сохранить текущую политику";
  const otherOptionLabel = "Использовать общую политику";
  const { responses } = await openQuestionForm(page, { required: ["q1", "q1_other"] });
  const card = page.locator(".user-input-card");
  const answer = card.getByRole("textbox", { name: "Свой ответ" });
  const firstRadio = card.getByRole("radio", { name: optionLabel });
  const secondRadio = card.getByRole("radio", { name: otherOptionLabel });

  await answer.fill(optionLabel);
  await expect(answer).toHaveValue(optionLabel);
  await expect(firstRadio).not.toBeChecked();
  await card.getByRole("button", { name: "Далее" }).click();
  await expect(card.getByRole("alert")).toHaveText("Выберите вариант ответа.");
  await expect(answer).toHaveValue(optionLabel);

  await secondRadio.check();
  await expect(secondRadio).toBeChecked();
  await expect(firstRadio).not.toBeChecked();
  await expect(answer).toHaveValue(optionLabel);

  await card.getByRole("button", { name: "Далее" }).click();
  await expect(card.locator(".user-input-progress")).toHaveText("Вопрос 2 из 4");
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "userInput",
      answers: { q1: [otherOptionLabel] },
      otherAnswers: { q1: optionLabel },
    },
  ]);
});

test("fallback elicitation sends option-label Other text in qN_other without toggling radio", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const optionLabel = "Сохранить текущую политику";
  const otherOptionLabel = "Использовать общую политику";
  const { responses } = await openQuestionForm(page, {
    mode: "elicitation",
    required: ["q1", "q1_other"],
  });
  const card = page.locator(".user-input-card");
  const answer = card.getByRole("textbox", { name: "Свой ответ" });
  await card.getByRole("radio", { name: otherOptionLabel }).check();
  await answer.fill(optionLabel);
  await expect(answer).toHaveValue(optionLabel);
  await expect(card.getByRole("radio", { name: otherOptionLabel })).toBeChecked();
  await expect(card.getByRole("radio", { name: optionLabel })).not.toBeChecked();
  await card.locator(".user-input-steps button").last().click();
  await card.getByRole("button", { name: "Отправить ответы" }).click();
  await expect(card).toHaveCount(0);
  expect(responses).toEqual([
    {
      kind: "elicitation",
      action: "accept",
      content: { q1: "2", q1_other: optionLabel },
    },
  ]);
});
