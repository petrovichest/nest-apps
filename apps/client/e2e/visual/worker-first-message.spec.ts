import type {
  QueueMessageRequest,
  ServerEvent,
  ThreadSummary,
  UpdateThreadDraftRequest,
  WorkerProfile,
} from "@codexnest/protocol";
import { expect, test } from "@playwright/test";
import {
  DESKTOP_VIEWPORT,
  PHONE_VIEWPORT,
  installVisualFixture,
  mainThread,
  snapshot,
  waitForVisualReady,
} from "./fixtures";

const api = "https://codexnest.visual/api/v1";
const threadId = "worker-first-message";
const threadPath = `/threads/${threadId}`;
const workerId = "frontend";
const privateInstructions = "WORKER_PRIVATE_INSTRUCTIONS";
const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
};

for (const viewport of [DESKTOP_VIEWPORT, PHONE_VIEWPORT]) {
  const mobile = viewport === PHONE_VIEWPORT;
  test.describe(mobile ? "mobile touch" : "desktop keyboard", () => {
    test.use({ viewport, hasTouch: mobile, isMobile: mobile });

    for (const theme of ["light", "dark"] as const) {
      for (const language of ["ru", "en"] as const) {
        test(`opens an empty worker chat and submits one message (${viewport.width} ${theme} ${language})`, async ({
          page,
        }, info) => {
          const ru = language === "ru";
          const project = snapshot.projects[0]!;
          const profile: WorkerProfile = {
            id: workerId,
            name: ru ? "Фронтенд" : "Frontend",
            role: ru ? "Фронтенд-инженер" : "Frontend engineer",
            instructions: privateInstructions,
            projectKey: "codex-nest",
            settings: {},
            revision: 1,
          };
          const summary: ThreadSummary = {
            ...mainThread,
            id: threadId,
            title: profile.name,
            state: "idle",
            pinned: false,
            preview: "",
            workerSession: { name: profile.name, workerId, projectKey: profile.projectKey },
            settings: { ...mainThread.settings, collaborationMode: "default" },
            relation: { kind: "session", sessionId: threadId },
          };
          const seed = {
            ...snapshot,
            attention: [],
            projects: [project],
            threads: [summary],
          };
          await installVisualFixture(page, { theme, language, snapshot: seed });
          await page.route("http://127.0.0.1:4310/**", (route) => route.abort());

          // The fixture models the empty worker session returned by the agreed server contract.
          let sequence = seed.sequence;
          let publish: (event: ServerEvent) => void = () => {
            throw new Error("The fixture event stream is not connected");
          };
          await page.routeWebSocket("wss://codexnest.visual/api/v1/events", (ws) => {
            ws.onMessage((message) => {
              const { type } = JSON.parse(message.toString());
              if (type === "authenticate") {
                ws.send(
                  JSON.stringify({ type: "snapshot", snapshot: { ...seed, uiLanguage: language } }),
                );
              }
              if (type === "ping") ws.send(JSON.stringify({ type: "pong" }));
            });
            publish = (event) =>
              ws.send(JSON.stringify({ type: "event", sequence: ++sequence, event }));
          });
          await page.route(`${api}/workers/catalog**`, (route) =>
            route.fulfill({
              headers,
              json: { common: [], projects: [{ projectId: project.id, workers: [profile] }] },
            }),
          );
          const launches: Array<{ creationId: string }> = [];
          await page.route(
            `${api}/workers/${workerId}/sessions?projectId=${project.id}`,
            (route) => {
              const request = route.request();
              if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
              launches.push(request.postDataJSON());
              return route.fulfill({ headers, json: { threadId } });
            },
          );
          await page.route(`${api}${threadPath}/draft**`, (route) => {
            const request = route.request();
            if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
            const draft: UpdateThreadDraftRequest = request.postDataJSON();
            return route.fulfill({
              headers,
              json: draft.input ? { ...draft, updatedAt: Date.now() } : null,
            });
          });
          const outgoing: QueueMessageRequest[] = [];
          await page.route(
            /\/api\/v1\/threads\/worker-first-message\/(queue|steer|turns)$/u,
            (route) => {
              const request = route.request();
              if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
              if (request.method() !== "POST") return route.fallback();
              const body: QueueMessageRequest = request.postDataJSON();
              outgoing.push(body);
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
            },
          );

          await page.goto("/workers");
          const tile = page.locator(".worker-tile").filter({ hasText: profile.name });
          const detailLoaded = page.waitForResponse(
            (response) =>
              response.url() === `${api}${threadPath}` && response.request().method() === "GET",
          );
          if (mobile) await tile.tap();
          else await tile.press("Enter");
          await expect(page).toHaveURL(threadPath);
          expect((await detailLoaded).ok()).toBe(true);
          expect(launches).toEqual([{ creationId: expect.any(String) }]);

          const composer = page.getByPlaceholder(ru ? "Спросите что угодно" : "Ask anything");
          const send = page.getByRole("button", { name: ru ? "Отправить" : "Submit", exact: true });
          const history = page.locator(".conversation-scroll");
          const preview = `${viewport.width}-${theme}-${language}`;
          await expect(composer).toBeEditable();
          await expect(composer).toHaveValue("");
          await expect(composer).toBeFocused();
          await expect(send).toBeDisabled();
          await expect(history.locator(".turn, .queued-message")).toHaveCount(0);
          await expect(page.locator("body")).not.toContainText(privateInstructions);
          await waitForVisualReady(page);
          await page.screenshot({ path: info.outputPath(`${preview}-empty.png`) });

          await page.keyboard.press("Enter");
          expect(outgoing).toEqual([]);
          if (!mobile) {
            await page.keyboard.press("Tab");
            await expect(page.locator(".composer-add-image")).toBeFocused();
            await page.keyboard.press("Shift+Tab");
            await expect(composer).toBeFocused();
          }

          const message = ru
            ? "Проверь, как открывается пустой чат работника."
            : "Check how the empty worker chat opens.";
          if (mobile) await composer.tap();
          await page.keyboard.insertText(message);
          await expect(composer).toHaveValue(message);
          await expect(send).toBeEnabled();
          expect(outgoing).toEqual([]);
          if (mobile) {
            for (const width of [320, 360, 390, 412]) {
              await page.setViewportSize({ width, height: 460 });
              await expect(send).toBeInViewport();
              expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
            }
            await page.setViewportSize(viewport);
          }
          if (mobile) await send.tap();
          else await page.keyboard.press("Enter");

          await expect(composer).toHaveValue("");
          await expect.poll(() => outgoing.length).toBe(1);
          expect(outgoing).toEqual([{ input: message, clientMessageId: expect.any(String) }]);
          const now = Date.now();
          const turnId = "first-worker-turn";
          publish({
            type: "thread.upserted",
            thread: { ...summary, state: "running", currentTurnId: turnId },
          });
          publish({
            type: "turn.replaced",
            threadId,
            turn: {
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
                  type: "userMessage",
                  id: outgoing[0]!.clientMessageId!,
                  text: outgoing[0]!.input,
                  images: [],
                  phase: null,
                  status: "completed",
                  timestamp: now,
                },
              ],
              itemsLoaded: true,
            },
          });
          await expect(
            history.locator(".turn[data-turn-id] .userMessage .message-body"),
          ).toHaveText(message);
          await expect(history.locator(".message")).toHaveCount(1);
          await expect(history.locator(".queued-message")).toHaveCount(0);
          expect(outgoing).toHaveLength(1);
          await expect(page.locator("body")).not.toContainText(privateInstructions);
          await waitForVisualReady(page);
          await page.screenshot({ path: info.outputPath(`${preview}-sent.png`) });
        });
      }
    }
  });
}
