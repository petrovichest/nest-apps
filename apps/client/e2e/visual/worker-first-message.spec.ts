import type {
  QueueMessageRequest,
  ServerEvent,
  ThreadDetail,
  ThreadSummary,
  UpdateThreadDraftRequest,
  WorkerProfile,
} from "@codexnest/protocol";
import { expect, test, type Page } from "@playwright/test";
import {
  DESKTOP_VIEWPORT,
  PHONE_VIEWPORT,
  installVisualFixture,
  mainThread,
  snapshot,
  waitForVisualReady,
} from "./fixtures";

const api = "https://codexnest.visual/api/v1";
const project = snapshot.projects[0]!;
const projectPath = `/projects/${project.id}`;
const workerId = "frontend";
const workerPath = `/new?projectId=${project.id}&workerId=${workerId}`;
const threadId = "worker-first-message";
const threadPath = `/threads/${threadId}`;
const privateInstructions = "WORKER_PRIVATE_INSTRUCTIONS";
const ordinaryDraft = "Draft for the ordinary plus button";
// Deliberately invalid address samples with characters outside the Base58 alphabet.
const walletContext = [
  "DEMO_SOLANA_WALLET_0000000000000000000000000000000000000000",
  "DEMO_SOLANA_WALLET_1111111111111111111111111111111111111111",
  "DEMO_SOLANA_WALLET_2222222222222222222222222222222222222222",
  "DEMO_SOLANA_WALLET_3333333333333333333333333333333333333333",
].join("\n");
const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
};

async function installWorkerFixture(
  page: Page,
  theme: "light" | "dark",
  language: "ru" | "en",
  {
    failFirstCreation = false,
    failFirstEnqueue = false,
    emptyProjectDraft = false,
    preserveLocalStorage = false,
  } = {},
) {
  const profile: WorkerProfile = {
    id: workerId,
    name: language === "ru" ? "Тимлид исследований Solana" : "Solana research team lead",
    role: language === "ru" ? "Исследования Solana" : "Solana research",
    instructions: privateInstructions,
    projectKey: "codex-nest",
    settings: {},
    revision: 1,
  };
  const other = { ...profile, id: "backend", name: "Backend" };
  const summary: ThreadSummary = {
    ...mainThread,
    id: threadId,
    title: "Без названия",
    state: "idle",
    pinned: false,
    preview: "",
    workerSession: { name: profile.name, workerId, projectKey: profile.projectKey },
    settings: { ...mainThread.settings, collaborationMode: "default" },
    relation: { kind: "session", sessionId: threadId },
  };
  const seed = {
    ...snapshot,
    instanceId: "worker-first-message-fixture",
    attention: [],
    projects: [project],
    threads: [],
  };
  const emptyDraft = { input: "", annotations: [], images: [], goalMode: false };
  let detail: ThreadDetail | undefined;
  let sequence = seed.sequence;
  let publish: (event: ServerEvent) => void = () => {
    throw new Error("The fixture event stream is not connected");
  };

  await installVisualFixture(page, { theme, language, snapshot: seed, preserveLocalStorage });
  await page.route("http://127.0.0.1:4310/**", (route) => route.abort());
  await page.routeWebSocket("wss://codexnest.visual/api/v1/events", (ws) => {
    ws.onMessage((message) => {
      const { type } = JSON.parse(message.toString());
      if (type === "authenticate") {
        ws.send(
          JSON.stringify({
            type: "snapshot",
            snapshot: {
              ...seed,
              sequence,
              uiLanguage: language,
              threads: detail ? [detail.summary] : [],
            },
          }),
        );
      }
      if (type === "ping") ws.send(JSON.stringify({ type: "pong" }));
    });
    publish = (event) => ws.send(JSON.stringify({ type: "event", sequence: ++sequence, event }));
  });
  await page.route(`${api}/workers/catalog**`, (route) =>
    route.fulfill({
      headers,
      json: { common: [], projects: [{ projectId: project.id, workers: [profile, other] }] },
    }),
  );
  const postPaths: string[] = [];
  let projectDraftReads = 0;
  page.on("request", (request) => {
    if (!request.url().startsWith(api)) return;
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/u, "");
    if (request.method() === "POST" && !["/workers/catalog", "/settings/app/check"].includes(path))
      postPaths.push(path);
    if (request.method() === "GET" && path === `${projectPath}/draft`) projectDraftReads++;
  });
  await page.route(`${api}${projectPath}/draft**`, (route) =>
    route.fulfill({
      headers,
      json: emptyProjectDraft ? null : { ...emptyDraft, input: ordinaryDraft, updatedAt: 1 },
    }),
  );
  const creations: {
    clientCreationId: string;
    workerId?: string;
    draft?: UpdateThreadDraftRequest;
  }[] = [];
  await page.route(`${api}${projectPath}/threads`, (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    creations.push(request.postDataJSON());
    if (failFirstCreation && creations.length === 1) {
      return route.fulfill({
        status: 503,
        headers,
        json: { error: { code: "app_server_unavailable", message: "Network unavailable" } },
      });
    }
    detail ??= {
      summary,
      turns: [],
      queuedMessages: [],
      olderTurnsCursor: null,
      draft: { ...emptyDraft, ...creations.at(-1)?.draft, updatedAt: 2 },
    };
    return route.fulfill({ status: 201, headers, json: { thread: summary, draft: detail.draft } });
  });
  await page.route(`${api}${threadPath}`, (route) =>
    route.fulfill({
      status: detail ? 200 : 404,
      headers,
      json: detail
        ? { ...detail, version: { instanceId: seed.instanceId, sequence } }
        : { error: { code: "not_found" } },
    }),
  );
  const messages: QueueMessageRequest[] = [];
  await page.route(`${api}${threadPath}/queue`, (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const body: QueueMessageRequest = request.postDataJSON();
    // Codex's ordinary queue does not accept the steering providers' draft revision.
    expect(body).not.toHaveProperty("draftUpdatedAt");
    messages.push(body);
    if (failFirstEnqueue && messages.length === 1) {
      return route.fulfill({
        status: 503,
        headers,
        json: { error: { code: "app_server_unavailable", message: "Network unavailable" } },
      });
    }
    if (detail) detail.draft = null;
    return route.fulfill({
      headers,
      json: {
        id: body.clientMessageId,
        threadId,
        text: body.input,
        createdAt: Date.now(),
        status: "dispatching",
      },
    });
  });

  function confirmMessage(requestTitle?: string) {
    if (!detail || !messages[0]?.clientMessageId) throw new Error("First message was not accepted");
    const body = messages[0];
    const now = Date.now();
    const turnId = "first-worker-turn";
    detail.summary = {
      ...summary,
      title: requestTitle ?? body.input,
      state: "running",
      currentTurnId: turnId,
      updatedAt: now,
    };
    detail.draft = null;
    const turn: ThreadDetail["turns"][number] = {
      id: turnId,
      status: "inProgress",
      startedAt: now,
      completedAt: null,
      durationMs: null,
      progress: {
        startedAt: now,
        explanation: null,
        steps: [],
        filesChanged: 0,
        additions: 0,
        deletions: 0,
      },
      items: [
        {
          id: messages[0].clientMessageId,
          type: "userMessage",
          text: body.input,
          images: body.images ?? [],
          files: body.files,
          pasteBlocks: body.pasteBlocks,
          phase: null,
          status: "completed",
          timestamp: now,
        },
      ],
      itemsLoaded: true,
    };
    detail.turns = [turn];
    publish({ type: "thread.upserted", thread: detail.summary });
    publish({ type: "turn.replaced", threadId, turn });
  }

  return {
    profile,
    other,
    postPaths,
    creations,
    messages,
    confirmMessage,
    projectDraftReads: () => projectDraftReads,
  };
}

function workerTile(page: Page, name: string) {
  return page.locator(".worker-tile").filter({ has: page.getByText(name, { exact: true }) });
}

for (const viewport of [DESKTOP_VIEWPORT, PHONE_VIEWPORT]) {
  const mobile = viewport === PHONE_VIEWPORT;
  test.describe(mobile ? "mobile touch" : "desktop keyboard", () => {
    test.use({ viewport, hasTouch: mobile, isMobile: mobile });

    for (const theme of ["light", "dark"] as const) {
      for (const language of ["ru", "en"] as const) {
        test(`opens a worker draft and creates a chat on first send (${viewport.width} ${theme} ${language})`, async ({
          page,
        }, info) => {
          const ru = language === "ru";
          const fixture = await installWorkerFixture(page, theme, language, {
            emptyProjectDraft: mobile,
          });
          const composer = page.getByPlaceholder(ru ? "Спросите что угодно" : "Ask anything");
          const composerBox = page.locator(".composer-box");
          const modelLabel = composerBox.locator(".model-toggle > span");
          const openTasks = page.getByRole("button", {
            name: ru ? "Открыть список задач" : "Open task list",
          });
          const readMobileComposer = async () => ({
            box: await composerBox.boundingBox(),
            toolbar: await composerBox.locator(".composer-toolbar").boundingBox(),
            model: await modelLabel.evaluate((element) => ({
              text: element.textContent,
              width: element.clientWidth,
              contentWidth: element.scrollWidth,
              overflow: getComputedStyle(element).textOverflow,
            })),
          });
          await page.goto("/workers");
          const readOrdinaryComposer = async () => {
            await openTasks.tap();
            await page
              .getByRole("button", {
                name: ru
                  ? "Создать новую сессию в проекте CodexNest"
                  : "Create a new session in CodexNest",
              })
              .tap();
            await expect(page).toHaveURL(`/new?projectId=${project.id}`);
            await expect(composer).toHaveValue("");
            await expect(composer).toBeFocused();
            await expect(page.locator(".workspace-worker-name")).toHaveCount(0);
            await waitForVisualReady(page);
            const geometry = await readMobileComposer();
            await page.goBack();
            await expect(page).toHaveURL("/workers");
            return geometry;
          };
          const ordinaryComposer = mobile ? await readOrdinaryComposer() : null;
          const ordinaryDraftReads = fixture.projectDraftReads();
          const tile = workerTile(page, fixture.profile.name);
          if (mobile) await tile.tap();
          else await tile.press("Enter");
          await expect(page).toHaveURL(workerPath);

          const send = page.getByRole("button", { name: ru ? "Отправить" : "Submit", exact: true });
          const stop = page.getByRole("button", { name: ru ? "Остановить задачу" : "Stop task" });
          const header = page.locator(".workspace-header");
          const history = page.locator(".conversation-scroll");
          const preview = `${viewport.width}-${theme}-${language}`;
          await expect(composer).toBeEditable();
          await expect(composer).toHaveValue("");
          await expect(composer).toBeFocused();
          await expect(send).toBeDisabled();
          await expect(
            page.getByText(
              ru ? "Введите сообщение или добавьте контекст." : "Enter a message or add context.",
            ),
          ).toBeVisible();
          await expect(
            header.getByRole("heading", {
              level: 1,
              name: ru ? "Новая задача" : "New task",
              exact: true,
            }),
          ).toBeVisible();
          await expect(header.locator(".workspace-worker-name")).toHaveText(fixture.profile.name);
          await expect(header.locator(".workspace-worker-name")).toBeVisible();
          await expect(
            page.locator(".sidebar").getByText(ru ? "Пока нет задач" : "No tasks yet", {
              exact: true,
            }),
          ).toHaveCount(1);
          await expect(page.locator(`.sidebar a[href="${threadPath}"]`)).toHaveCount(0);
          await expect(history.locator(".turn, .queued-message")).toHaveCount(0);
          await expect(stop).toHaveCount(0);
          await expect(page.locator("body")).not.toContainText(privateInstructions);
          await waitForVisualReady(page);
          if (ordinaryComposer) expect(await readMobileComposer()).toEqual(ordinaryComposer);
          await page.screenshot({ path: info.outputPath(`${preview}-empty.png`) });

          await page.keyboard.press("Enter");
          expect(fixture.postPaths).toEqual([]);
          if (!mobile) {
            await page.keyboard.press("Tab");
            await expect(page.locator(".composer-add-image")).toBeFocused();
            await page.keyboard.press("Shift+Tab");
            await expect(composer).toBeFocused();
          }
          const requestTitle = ru
            ? "Разбор кошелька Solana за октябрь и ноябрь"
            : "Solana wallet review for October and November";
          const message = ru
            ? "Разбери операции кошелька Solana за октябрь и ноябрь. Сгруппируй переводы по месяцам."
            : "Review Solana wallet activity for October and November. Group transfers by month.";
          if (mobile) await composer.tap();
          await page.keyboard.insertText(message);
          await composer.evaluate((element, text) => {
            const data = new DataTransfer();
            data.setData("text/plain", text);
            element.dispatchEvent(
              new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
            );
          }, walletContext);
          await expect(composer).toHaveValue(message);
          await expect(page.locator(".composer .paste-card")).toHaveCount(1);
          await expect(send).toBeEnabled();
          if (mobile) {
            for (const width of [320, 360, 390, 412]) {
              await page.setViewportSize({ width, height: 460 });
              await expect(send).toBeInViewport();
              expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
            }
            await page.setViewportSize(viewport);
          }
          expect(fixture.postPaths).toEqual([]);
          expect(fixture.projectDraftReads()).toBe(ordinaryDraftReads);
          await expect(history.locator(".turn, .queued-message")).toHaveCount(0);
          await expect(stop).toHaveCount(0);
          if (mobile) await send.tap();
          else await page.keyboard.press("Enter");

          await expect(page).toHaveURL(threadPath);
          await expect.poll(() => fixture.messages.length).toBe(1);
          const pasteBlocks = [{ id: expect.any(String), text: walletContext }];
          expect(fixture.creations).toEqual([
            {
              workerId,
              clientCreationId: expect.any(String),
              draft: { input: message, images: [], annotations: [], goalMode: false, pasteBlocks },
            },
          ]);
          expect(fixture.messages).toEqual([
            {
              input: message,
              clientMessageId: expect.any(String),
              pasteBlocks,
            },
          ]);

          const heading = header.getByRole("heading", { level: 1 });
          const workerBadge = header.locator(".workspace-worker-name");
          const sidebar = page.locator(".sidebar");
          const threadLink = sidebar.getByRole("link", { name: requestTitle });
          const userMessage = history.locator(".turn[data-turn-id] .userMessage");
          await expect(heading).not.toHaveText(fixture.profile.name);
          const assertThread = async () => {
            await expect(heading).toHaveText(requestTitle);
            await expect(heading).toBeVisible();
            await expect(workerBadge).toHaveText(fixture.profile.name);
            await expect(workerBadge).toBeVisible();
            await expect(header.getByText(fixture.profile.name, { exact: true })).toHaveCount(1);
            await expect(stop).toBeVisible();
            await expect(userMessage.locator(".message-body")).toHaveText(message);
            await expect(userMessage.locator(".paste-card")).toHaveCount(1);
            await expect(history.locator(".message")).toHaveCount(1);
            await expect(history.locator(".queued-message")).toHaveCount(0);
            await expect(page.locator("body")).not.toContainText(privateInstructions);
          };
          const captureThread = async (stage: "sent" | "reload") => {
            await assertThread();
            await waitForVisualReady(page);
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
              viewport.width,
            );
            if (mobile) {
              await page.screenshot({ path: info.outputPath(`${preview}-${stage}.png`) });
              await openTasks.tap();
            }
            await expect(threadLink).toBeInViewport();
            await expect(threadLink).toHaveAttribute("href", threadPath);
            await expect(threadLink.locator(".thread-link-title-text")).toHaveText(requestTitle);
            await expect(threadLink).toHaveAttribute(
              "aria-description",
              ru ? "Сессия работника" : "Worker session",
            );
            await expect(sidebar.locator(`a[href="${threadPath}"]`)).toHaveCount(1);
            await page.screenshot({
              path: info.outputPath(`${preview}-${stage}${mobile ? "-sidebar" : ""}.png`),
            });
            if (mobile) {
              await threadLink.tap();
              await expect(threadLink).not.toBeInViewport();
            }
          };

          // The server publishes its own request title on the existing summary.
          fixture.confirmMessage(requestTitle);
          await captureThread("sent");
          await page.reload();
          await expect(page).toHaveURL(threadPath);
          await captureThread("reload");
          if (mobile) {
            for (const width of [320, 820, 821]) {
              await page.setViewportSize({ width, height: viewport.height });
              const titleBox = (await header.locator(".workspace-title").boundingBox())!;
              const actionsBox = (await header.locator(".workspace-actions").boundingBox())!;
              expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(actionsBox.x);
              expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
            }
          }
          expect(fixture.postPaths).toEqual([`${projectPath}/threads`, `${threadPath}/queue`]);
        });
      }
    }
  });
}

test("keeps unsent worker drafts separate across Back, reload and the ordinary plus form", async ({
  page,
}) => {
  const fixture = await installWorkerFixture(page, "light", "ru");
  const field = page.getByPlaceholder("Спросите что угодно");
  await page.goto("/workers");
  await workerTile(page, fixture.profile.name).click();
  await expect(page).toHaveURL(workerPath);
  await field.fill("Черновик для фронтенда");
  await page.goBack();
  await expect(page).toHaveURL("/workers");
  await workerTile(page, fixture.other.name).click();
  await expect(page).toHaveURL(`/new?projectId=${project.id}&workerId=${fixture.other.id}`);
  await expect(field).toHaveValue("");
  await field.fill("Черновик для бэкенда");
  await page.goBack();
  await expect(page).toHaveURL("/workers");
  await page.getByRole("button", { name: "Создать новую сессию в проекте CodexNest" }).click();
  await expect(page).toHaveURL(`/new?projectId=${project.id}`);
  await expect(field).toHaveValue(ordinaryDraft);
  await expect(page.getByRole("heading", { level: 1, name: "Новая задача" })).toBeVisible();
  await expect(page.locator(".workspace-worker-name")).toHaveCount(0);
  await page.goBack();
  await workerTile(page, fixture.profile.name).click();
  await expect(field).toHaveValue("Черновик для фронтенда");
  await page.reload();
  await expect(field).toHaveValue("Черновик для фронтенда");
  await expect(field).toBeFocused();
  expect(fixture.postPaths).toEqual([]);
});

test("resumes a submitted worker draft after reload with the same creation ID", async ({
  page,
}) => {
  const fixture = await installWorkerFixture(page, "light", "en", { failFirstCreation: true });
  await page.goto("/workers");
  await workerTile(page, fixture.profile.name).click();
  const message = "Resume my explicitly submitted message.";
  await page.getByPlaceholder("Ask anything").fill(message);
  const firstFailure = page.waitForResponse(
    (response) => response.url() === `${api}${projectPath}/threads` && response.status() === 503,
  );
  await page.keyboard.press("Enter");
  await firstFailure;
  await expect(page).toHaveURL(workerPath);
  await page.reload();
  await expect(page).toHaveURL(threadPath);
  await expect.poll(() => fixture.messages.length).toBe(1);
  expect(fixture.creations).toHaveLength(2);
  expect(fixture.creations[1]).toEqual(fixture.creations[0]);
  expect(fixture.creations[1]?.workerId).toBe(workerId);
  expect(fixture.messages[0]?.input).toBe(message);
  fixture.confirmMessage();
  await expect(page.locator(".turn[data-turn-id] .userMessage .message-body")).toHaveText(message);
  expect(fixture.postPaths).toEqual([
    `${projectPath}/threads`,
    `${projectPath}/threads`,
    `${threadPath}/queue`,
  ]);
});

for (const [language, saved] of [
  ["ru", false],
  ["en", true],
] as const) {
  test(`restores an unsent worker draft on immediate reload (${saved ? "saved prefix" : "new draft"})`, async ({
    page,
  }) => {
    const ru = language === "ru";
    const fixture = await installWorkerFixture(page, "light", language, {
      preserveLocalStorage: true,
    });
    const field = page.getByPlaceholder(ru ? "Спросите что угодно" : "Ask anything");
    const text = ru ? "Новый черновик" : "A new draft";
    await page.goto("/workers");
    await workerTile(page, fixture.profile.name).click();
    await field.fill(text);
    if (saved) {
      // Commit the prefix, then reload immediately after the next edit.
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              new Promise<string[]>((resolve, reject) => {
                const open = indexedDB.open("codexnest-offline");
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                  const db = open.result;
                  const request = db.transaction("drafts").objectStore("drafts").getAll();
                  request.onerror = () => reject(request.error);
                  request.onsuccess = () => {
                    db.close();
                    resolve(request.result.map((record) => record.value.input));
                  };
                };
              }),
          ),
        )
        .toContain(text);
      await field.press("End");
      await page.keyboard.insertText(" NOW");
    }
    await page.reload();
    await expect(page).toHaveURL(workerPath);
    await expect(field).toHaveValue(saved ? `${text} NOW` : text);
    await expect(
      page.locator(".sidebar").getByText(ru ? "Пока нет задач" : "No tasks yet", {
        exact: true,
      }),
    ).toHaveCount(1);
    expect(fixture.postPaths).toEqual([]);
    expect(fixture.creations).toEqual([]);
    expect(fixture.messages).toEqual([]);
  });
}

test("keeps a worker attachment local until first send", async ({ page }) => {
  const fixture = await installWorkerFixture(page, "light", "en");
  const file = {
    id: "stored-brief",
    name: "brief.txt",
    path: "/work/codex-nest/brief.txt",
    size: 5,
    mediaType: "text/plain",
  };
  const uploadedContents: string[] = [];
  await page.exposeFunction("recordWorkerUpload", (contents: string) => {
    uploadedContents.push(contents);
  });
  // WebKit request interception does not expose the body of a Blob upload.
  await page.addInitScript(() => {
    const fetchRequest = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).includes("/attachments?") && init?.body instanceof Blob) {
        const recorder = window as Window & { recordWorkerUpload(contents: string): Promise<void> };
        await recorder.recordWorkerUpload(await init.body.text());
      }
      return fetchRequest(input, init);
    };
  });
  await page.route(`${api}${threadPath}/attachments?**`, (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    return route.fulfill({ status: 201, headers, json: file });
  });
  await page.goto("/workers");
  await workerTile(page, fixture.profile.name).click();
  const field = page.getByPlaceholder("Ask anything");
  await field.fill("Read my attachment.");
  await page.locator('input[type="file"]').setInputFiles({
    name: file.name,
    mimeType: file.mediaType,
    buffer: Buffer.from("brief"),
  });
  await expect(page.getByText(file.name, { exact: true })).toBeVisible();
  await page.goBack();
  await workerTile(page, fixture.profile.name).click();
  await expect(page.getByText(file.name, { exact: true })).toBeVisible();
  expect(fixture.postPaths).toEqual([]);
  await field.press("Enter");
  await expect(page).toHaveURL(threadPath);
  await expect.poll(() => fixture.messages[0]?.files).toEqual([file]);
  expect(uploadedContents).toEqual(["brief"]);
  expect(fixture.creations[0]?.draft?.files).toEqual([]);
  expect(fixture.postPaths).toEqual([
    `${projectPath}/threads`,
    `${threadPath}/attachments`,
    `${threadPath}/queue`,
  ]);
});

test("recovers the first message from the outbox without creating another chat", async ({
  page,
}) => {
  const fixture = await installWorkerFixture(page, "light", "en", { failFirstEnqueue: true });
  await page.goto("/workers");
  await workerTile(page, fixture.profile.name).click();
  const message = "Deliver the message already staged in my outbox.";
  await page.getByPlaceholder("Ask anything").fill(message);
  const firstFailure = page.waitForResponse(
    (response) => response.url() === `${api}${threadPath}/queue` && response.status() === 503,
  );
  await page.keyboard.press("Enter");
  await firstFailure;
  await expect(page).toHaveURL(threadPath);
  await page.reload();
  await expect.poll(() => fixture.messages.length).toBe(2);
  expect(fixture.creations).toHaveLength(1);
  expect(fixture.messages[1]).toEqual(fixture.messages[0]);
  fixture.confirmMessage();
  await expect(page.locator(".turn[data-turn-id] .userMessage .message-body")).toHaveText(message);
});
