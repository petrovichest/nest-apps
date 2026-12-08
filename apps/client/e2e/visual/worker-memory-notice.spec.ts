import { expect, test } from "@playwright/test";
import type { ActivityItem, ThreadDetail, ThreadSummary } from "@codexnest/protocol";
import {
  DESKTOP_VIEWPORT,
  PHONE_VIEWPORT,
  installVisualFixture,
  mainThread,
  snapshot,
  waitForVisualReady,
} from "./fixtures";

function buildMemoryThread(language: "ru" | "en"): {
  summary: ThreadSummary;
  detail: ThreadDetail;
} {
  const en = language === "en";
  const summary: ThreadSummary = {
    ...mainThread,
    id: "worker-memory-session",
    title: en ? "Worker memory disclosure" : "Раскрытие записи в память",
    state: "completed",
    currentTurnId: null,
    relation: { kind: "session", sessionId: "worker-memory-session" },
    settings: {
      ...mainThread.settings,
      collaborationMode: "default",
    },
    browserStatus: "disabled",
    workerSession: {
      name: en ? "Frontend" : "Фронтенд",
      workerId: "frontend",
      projectKey: "canonical-project",
    },
  };

  const timestamp = Date.UTC(2026, 7, 3, 12, 0);
  const items: ActivityItem[] = [
    {
      type: "userMessage",
      id: "user-memory-prompt",
      status: "completed",
      text: en
        ? "Remember our preview workflow and clean up outdated notes."
        : "Запомни наше правило превью и обнови рабочие заметки.",
      images: [],
      timestamp: timestamp - 60_000,
    },
    {
      type: "agentMessage",
      id: "agent-memory-reply",
      status: "completed",
      text: en
        ? "Saved the preference and consolidated the shared working notes for future frontend sessions."
        : "Записал предпочтение и обновил общие рабочие заметки для следующих фронтенд-сессий.",
      images: [],
      timestamp: timestamp - 20_000,
      phase: "final_answer",
    },
    {
      type: "workerMemorySaved",
      id: "memory-single-add",
      status: "completed",
      timestamp: timestamp - 15_000,
      afterItemId: "agent-memory-reply",
      target: "user",
      scope: "project",
      changes: [
        {
          action: "add",
          text: en
            ? "Always share desktop and mobile preview screenshots before touching production UI."
            : "Перед правкой основного интерфейса всегда показывать превью на desktop и mobile.",
        },
      ],
    },
    {
      type: "workerMemorySaved",
      id: "memory-mixed-batch",
      status: "completed",
      timestamp: timestamp - 10_000,
      afterItemId: "memory-single-add",
      target: "notes",
      scope: "worker",
      changes: [
        {
          action: "patch",
          text: en
            ? "Use Onest 400 across chat disclosures without bold text or nested row cards."
            : "Использовать Onest 400 в раскрытиях чата без жирного начертания и вложенных карточек.",
          previousText: en
            ? "Keep chat disclosures compact."
            : "Держать раскрытия в чате компактными.",
        },
        {
          action: "remove",
          text: en
            ? "Legacy fallback for pre-2026 sidebar tokens."
            : "Устаревший обходной путь для старых токенов боковой панели.",
        },
        {
          action: "add",
          text: en
            ? "Verify long paths like apps/client/e2e/visual/worker-memory-notice.spec.ts at 320px width."
            : "Проверять перенос длинных путей вроде apps/client/e2e/visual/worker-memory-notice.spec.ts на ширине 320px.",
        },
      ],
    },
    {
      type: "workerMemorySaved",
      id: "memory-legacy",
      status: "completed",
      timestamp: timestamp - 5_000,
      afterItemId: "memory-mixed-batch",
    },
  ];

  const detail: ThreadDetail = {
    summary,
    olderTurnsCursor: null,
    queuedMessages: [],
    draft: null,
    turns: [
      {
        id: "memory-turn",
        status: "completed",
        startedAt: timestamp - 60_000,
        completedAt: timestamp,
        durationMs: 60_000,
        progress: {
          startedAt: timestamp - 60_000,
          explanation: null,
          steps: [],
          filesChanged: 0,
          additions: 0,
          deletions: 0,
        },
        items,
      },
    ],
  };

  return { summary, detail };
}

for (const viewport of [DESKTOP_VIEWPORT, PHONE_VIEWPORT, { ...PHONE_VIEWPORT, width: 320 }]) {
  for (const theme of ["light", "dark"] as const) {
    for (const language of ["ru", "en"] as const) {
      test(`worker memory notice at ${viewport.width}px in ${theme}/${language}`, async ({
        page,
      }, info) => {
        const en = language === "en";
        const { summary, detail } = buildMemoryThread(language);
        const floatingColor = theme === "dark" ? "rgb(36, 39, 34)" : "rgb(248, 249, 246)";

        await page.setViewportSize(viewport);
        await installVisualFixture(page, {
          theme,
          language,
          snapshot: {
            ...snapshot,
            attention: [],
            threads: [summary, ...snapshot.threads.filter((thread) => thread.id !== summary.id)],
          },
        });
        await page.route(
          (url) => url.pathname === `/api/v1/threads/${summary.id}`,
          (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            return route.fulfill({ json: detail, headers: { "access-control-allow-origin": "*" } });
          },
        );

        await page.goto(`/threads/${summary.id}`);
        const timeline = page.locator(".timeline");
        const toggles = timeline.locator("button.worker-memory-toggle");
        await expect(toggles).toHaveCount(2);

        const singleToggle = toggles.nth(0);
        const batchToggle = toggles.nth(1);
        const legacyStatus = timeline.locator(
          ".message.worker-memory-notice:not(.worker-memory-notice-expandable)",
        );
        await expect(legacyStatus).toHaveCount(1);
        await expect(legacyStatus).toHaveAttribute("role", "status");
        await expect(legacyStatus.locator("button")).toHaveCount(0);

        await expect(singleToggle).toHaveAttribute("aria-expanded", "false");
        await expect(batchToggle).toHaveAttribute("aria-expanded", "false");
        await expect(singleToggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(singleToggle).toHaveCSS("box-shadow", "none");
        await expect(singleToggle).toHaveCSS("font-family", /^Onest,/u);
        await expect(singleToggle).toHaveCSS("font-weight", "400");

        await waitForVisualReady(page);

        // Verify compact hit area (empty row space to the right is not part of the button)
        // and check left edge alignment with agent message text and legacy notice icon.
        const agentTextBox = await timeline
          .locator(".message.agentMessage .message-body")
          .boundingBox();
        const singleCheckBox = await singleToggle.locator(".worker-memory-check").boundingBox();
        const legacyCheckBox = await legacyStatus.locator("svg").boundingBox();
        const toggleBox = await singleToggle.boundingBox();
        const noticeRowBox = await timeline
          .locator(".worker-memory-notice-expandable")
          .first()
          .boundingBox();
        expect(agentTextBox).not.toBeNull();
        expect(singleCheckBox).not.toBeNull();
        expect(legacyCheckBox).not.toBeNull();
        expect(toggleBox).not.toBeNull();
        expect(noticeRowBox).not.toBeNull();
        expect(Math.abs(singleCheckBox!.x - agentTextBox!.x)).toBeLessThanOrEqual(1.5);
        expect(Math.abs(singleCheckBox!.x - legacyCheckBox!.x)).toBeLessThanOrEqual(1.5);
        expect(toggleBox!.width).toBeLessThan(noticeRowBox!.width - 24);

        const rightEdgeClickTarget = await page.evaluate(
          ({ x, y }) => {
            const element = document.elementFromPoint(x, y);
            return Boolean(element?.closest("button.worker-memory-toggle"));
          },
          { x: noticeRowBox!.x + noticeRowBox!.width - 8, y: toggleBox!.y + toggleBox!.height / 2 },
        );
        expect(rightEdgeClickTarget).toBe(false);

        await page.screenshot({
          path: info.outputPath(
            `worker-memory-collapsed-${viewport.width}-${theme}-${language}.png`,
          ),
        });

        if (viewport.width === DESKTOP_VIEWPORT.width) {
          await singleToggle.hover();
          await expect(singleToggle).toHaveCSS("background-color", floatingColor);
          await expect(singleToggle).not.toHaveCSS("box-shadow", "none");
          await page.mouse.move(0, 0);
        }

        // Open single-add notice via keyboard Enter.
        await singleToggle.focus();
        await expect(singleToggle).toHaveCSS("background-color", floatingColor);
        await page.keyboard.press("Enter");
        await expect(singleToggle).toHaveAttribute("aria-expanded", "true");

        const singleCardId = await singleToggle.getAttribute("aria-controls");
        const singleCard = page.locator(`#${singleCardId}`);
        await expect(singleCard).toBeVisible();
        await expect(singleCard).toHaveCSS("background-color", floatingColor);
        await expect(singleCard).toHaveCSS("border-radius", "20px");
        await expect(singleCard).toHaveCSS("border-top-width", "0px");
        await expect(singleCard).not.toHaveCSS("box-shadow", "none");
        await expect(singleCard.locator(".worker-memory-meta")).toHaveText(
          en ? "User preferences · project" : "Предпочтения пользователя · проект",
        );
        await expect(singleCard.locator(".worker-memory-change-action")).toHaveCount(0);

        // Open mixed-batch notice via Space key.
        await batchToggle.focus();
        await page.keyboard.press("Space");
        await expect(batchToggle).toHaveAttribute("aria-expanded", "true");

        const batchCardId = await batchToggle.getAttribute("aria-controls");
        const batchCard = page.locator(`#${batchCardId}`);
        await expect(batchCard).toBeVisible();
        await expect(batchCard.locator(".worker-memory-meta")).toHaveText(
          en ? "Working notes · shared memory" : "Рабочие заметки · общая память",
        );
        await expect(batchCard.locator(".worker-memory-change-action")).toHaveText(
          en ? ["Updated", "Removed", "Added"] : ["Обновлено", "Удалено", "Добавлено"],
        );
        await expect(batchCard.locator(".worker-memory-change-previous")).toContainText(
          en
            ? "Was: Keep chat disclosures compact."
            : "Было: Держать раскрытия в чате компактными.",
        );
        await expect(
          batchCard.locator(".worker-memory-change-remove .worker-memory-change-text"),
        ).toHaveCSS("text-decoration-line", "line-through");

        // Verify Onest 400 typography everywhere inside expanded cards and zero horizontal overflow.
        for (const locator of [
          singleCard.locator(".worker-memory-meta"),
          singleCard.locator(".worker-memory-change-text"),
          batchCard.locator(".worker-memory-meta"),
          batchCard.locator(".worker-memory-change-action").first(),
          batchCard.locator(".worker-memory-change-text").first(),
          batchCard.locator(".worker-memory-change-previous"),
        ]) {
          await expect(locator).toHaveCSS("font-family", /^Onest,/u);
          await expect(locator).toHaveCSS("font-weight", "400");
        }

        // Verify meta caption and list entries align along the same left vertical line (no stray ul padding or p margin).
        for (const card of [singleCard, batchCard]) {
          const metaLocator = card.locator(".worker-memory-meta");
          const firstEntryText = card.locator(".worker-memory-change-text").first();
          await expect(metaLocator).toHaveCSS("margin-bottom", "0px");
          await expect(card.locator(".worker-memory-changes")).toHaveCSS("padding-left", "0px");
          const metaBox = await metaLocator.boundingBox();
          const entryBox = await firstEntryText.boundingBox();
          expect(metaBox).not.toBeNull();
          expect(entryBox).not.toBeNull();
          expect(Math.abs(metaBox!.x - entryBox!.x)).toBeLessThanOrEqual(1.5);
        }

        // Blur focus so the screenshot shows calm resting toggle + expanded cards cleanly.
        await batchToggle.evaluate((element) => (element as HTMLElement).blur());
        await waitForVisualReady(page);

        for (const container of [timeline, singleCard, batchCard]) {
          expect(
            await container.evaluate((element) => element.scrollWidth - element.clientWidth),
          ).toBeLessThanOrEqual(1);
        }

        await page.screenshot({
          path: info.outputPath(
            `worker-memory-expanded-${viewport.width}-${theme}-${language}.png`,
          ),
        });
      });
    }
  }
}

test.describe("worker memory notice touch target", () => {
  test.use({ hasTouch: true, viewport: PHONE_VIEWPORT });

  test("provides at least a 44px touch target on coarse pointers", async ({ page }) => {
    const { summary, detail } = buildMemoryThread("ru");
    await installVisualFixture(page, {
      theme: "light",
      language: "ru",
      snapshot: {
        ...snapshot,
        attention: [],
        threads: [summary, ...snapshot.threads.filter((thread) => thread.id !== summary.id)],
      },
    });
    await page.route(
      (url) => url.pathname === `/api/v1/threads/${summary.id}`,
      (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        return route.fulfill({ json: detail, headers: { "access-control-allow-origin": "*" } });
      },
    );

    await page.goto(`/threads/${summary.id}`);
    const toggle = page.locator("button.worker-memory-toggle").first();
    await expect(toggle).toBeVisible();
    const box = await toggle.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });
});
