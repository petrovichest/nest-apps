import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { ThreadDetail } from "@codexnest/protocol";

import { installVisualFixture, snapshot, waitForVisualReady } from "./fixtures";

const session = "/threads/session-main";
const downloadsEndpoint = `/api/v1${session}/downloads`;
const corsHeaders = { "access-control-allow-origin": "*" };
const cwd = "/work/codex-nest";
const source = `${cwd}/src/export-files.ts`;
const yaml = `${cwd}/config/export.yml`;
const archive = `${cwd}/output/export-example.zip`;
const attachment = `${cwd}/output/notes.txt`;
const csv = `${cwd}/export.csv`;
const reviewNotes = `${cwd}/docs/review-notes.md`;
const chart = `${cwd}/chart.png`;
const gemini = process.env.GEMINI_VISUAL === "1";
const plan = "/native/gemininest/brain/current-session/implementation_plan.md";
const longName = "report-" + "grouped-transaction-totals-".repeat(6) + "final.txt";
const longPath = `${cwd}/reports/${longName}`;
const sourceText = [
  'import { writeFile } from "node:fs/promises";',
  "",
  "export async function saveReport(path: string, rows: string[]) {",
  '  const output = rows.join("\\n");',
  '  await writeFile(path, output, "utf8");',
  "  return { count: rows.length, path };",
  "}",
].join("\n");
const files = new Map<string, string | Buffer>([
  [source, sourceText],
  [yaml, "export:\n  format: csv\n  encoding: utf-8"],
  [archive, "ZIP fixture"],
  [attachment, "Export one record per row."],
  [csv, "id,total\n1,24"],
  [
    reviewNotes,
    [
      "# Review notes",
      ...Array.from({ length: 142 }, (_, index) =>
        index === 117 ? "## Finding 119" : `Detail ${index + 2}`,
      ),
    ].join("\n"),
  ],
  [chart, readFileSync(new URL("../../public/pwa-192.png", import.meta.url))],
  ...(gemini ? [[plan, "# Implementation plan\nExport the report."] as const] : []),
  [longPath, Array.from({ length: 150 }, (_, index) => `Record ${index + 1}`).join("\n")],
]);

async function installFiles(page: Page, theme: "light" | "dark", language: "ru" | "en") {
  const seed = structuredClone(snapshot);
  seed.attention = [];
  const summary = seed.threads.find(({ id }) => id === "session-main")!;
  if (gemini) {
    const project = seed.projects.find(({ id }) => id === summary.projectId);
    if (project) project.displayName = "GeminiNest";
    summary.settings.model = "gemini-3-flash";
  }
  const ru = language === "ru";
  summary.title = ru ? "Экспорт отчёта" : "Export report";
  summary.browserStatus = "disabled";
  summary.settings.collaborationMode = "default";
  const detail: ThreadDetail = {
    summary,
    olderTurnsCursor: null,
    queuedMessages: [],
    draft: null,
    turns: [
      {
        id: "turn",
        status: "completed",
        startedAt: summary.updatedAt - 12_000,
        completedAt: summary.updatedAt,
        durationMs: 12_000,
        items: [
          {
            id: "request",
            type: "userMessage",
            text: ru
              ? "Покажи, где сохраняется отчёт, и приложи пример выгрузки."
              : "Show me where the report is saved and attach a sample export.",
            images: [],
            status: "completed",
            timestamp: summary.updatedAt - 12_000,
            phase: null,
          },
          {
            id: "reply",
            type: "agentMessage",
            text: [
              ru
                ? "Подготовил экспорт отчёта. Вот файлы:"
                : "The report export is ready. Here are the files:",
              "",
              `- ${ru ? "Запись отчёта" : "Report writer"} — [export-files.ts:5](src/export-files.ts:5).`,
              `- ${ru ? "Настройки" : "Settings"} — \`config/export.yml\`.`,
              `- ${ru ? "Пример выгрузки" : "Sample export"} — [export-example.zip](${archive}).`,
              "",
              ru
                ? "Параметры передаются через `options.format`."
                : "Pass the settings through `options.format`.",
            ].join("\n"),
            files: [{ name: "notes.txt", path: attachment }],
            images: [],
            status: "completed",
            timestamp: summary.updatedAt,
            phase: "final_answer",
          },
        ],
      },
    ],
  };
  const issued: string[] = [];
  const consumed: string[] = [];
  const artifactReads: string[] = [];
  const tickets = new Map<string, string>();
  await installVisualFixture(page, {
    theme,
    language,
    snapshot: seed,
    storagePrefix: gemini ? "gemininest" : "codexnest",
  });
  await page.route("**/api/v1/threads/session-main", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: detail, headers: corsHeaders })
      : route.fallback(),
  );
  await page.route("**/api/v1/threads/session-main/artifacts", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    artifactReads.push(route.request().url());
    return route.fulfill({
      headers: corsHeaders,
      json: {
        capability: "explicit",
        artifacts: [source, archive].map((path) => ({
          id: path,
          path,
          label: path.split("/").at(-1),
          fileName: path.split("/").at(-1),
          relativePath: path.slice(cwd.length + 1),
          turnId: "turn",
          createdAt: summary.updatedAt,
        })),
      },
    });
  });
  await page.route(`**${downloadsEndpoint}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    const path = body.path as string;
    expect(body).toEqual({ path });
    issued.push(path);
    const data = files.get(path);
    if (data === undefined) return route.fulfill({ status: 403, headers: corsHeaders });
    const fileName = path.split("/").at(-1)!;
    const downloadUrl = gemini
      ? `/api/v1/downloads/${issued.length}`
      : `/downloads/${issued.length}/${encodeURIComponent(fileName)}`;
    tickets.set(downloadUrl, path);
    return route.fulfill({
      status: gemini ? 200 : 201,
      headers: corsHeaders,
      json: {
        downloadUrl,
        fileName,
        size: Buffer.byteLength(data),
        expiresAt: Date.now() + 60_000,
      },
    });
  });
  await page.route("**/downloads/**", (route) => {
    const key = new URL(route.request().url()).pathname;
    const path = tickets.get(key);
    if (!path) return route.fulfill({ status: 404, headers: corsHeaders });
    tickets.delete(key);
    consumed.push(path);
    return route.fulfill({
      headers: {
        ...corsHeaders,
        "content-disposition": `attachment; filename="${path.split("/").at(-1)}"`,
      },
      contentType: "application/octet-stream",
      body: files.get(path),
    });
  });
  const agentMessage = detail.turns[0]!.items[1]!;
  return { agentMessage, issued, consumed, artifactReads };
}

function waitForDownload(page: Page, browserName: string) {
  // WPE WebKit exercises the attachment GET but does not emit a download event for route.fulfill.
  if (browserName !== "chromium") return Promise.resolve(null);
  return page.waitForEvent("download").then(async (download) => {
    expect(await download.failure()).toBeNull();
    return download;
  });
}

for (const theme of ["light", "dark"] as const) {
  for (const language of ["ru", "en"] as const) {
    for (const width of [390, 1440]) {
      test.describe(`${width}px · ${theme} · ${language}`, () => {
        test.use({
          viewport: { width, height: width === 390 ? 844 : 1000 },
          hasTouch: width === 390,
        });

        test("opens and downloads agent files and inspector artifacts independently", async ({
          page,
          browserName,
        }) => {
          const { issued, consumed } = await installFiles(page, theme, language);
          const ru = language === "ru";
          const open = ru ? "Открыть" : "Open";
          const download = ru ? "Скачать" : "Download";
          const activate = width === 390 ? "tap" : "click";
          await page.goto(session);
          const reply = page.locator(".message.agentMessage");
          const sourceButton = reply.getByRole("button", {
            name: `export-files.ts:5 ${open} src/export-files.ts:5`,
            exact: true,
          });
          const sourceArrow = reply.getByRole("button", {
            name: `${download} src/export-files.ts:5`,
            exact: true,
          });
          await expect(sourceButton).toBeVisible();
          await expect(sourceArrow).toBeVisible();
          await expect(reply.locator("code").getByText("options.format")).toBeVisible();
          await expect(reply.getByRole("button", { name: /options\.format/ })).toHaveCount(0);
          await waitForVisualReady(page);
          expect(issued).toEqual([]);
          await expect(sourceButton).toHaveCSS("font-family", /Onest/);
          await expect(sourceButton).toHaveCSS("font-weight", "400");
          expect(
            await page
              .locator(".conversation-scroll")
              .evaluate((el) => el.scrollWidth <= el.clientWidth),
          ).toBe(true);

          await sourceButton.focus();
          await page.keyboard.press("Tab");
          await expect(sourceArrow).toBeFocused();
          await expect(sourceArrow).toHaveCSS("outline-style", "solid");
          await page.keyboard.press("Shift+Tab");
          await expect(sourceButton).toBeFocused();
          if (width === 1440) await page.keyboard.press("Enter");
          else await sourceButton.tap();

          const viewer = page.locator(".artifact-viewer");
          await expect(viewer.locator(".artifact-text")).toHaveText(sourceText, {
            useInnerText: true,
          });
          await expect(viewer.locator("mark")).toHaveText('await writeFile(path, output, "utf8");');
          const downloadInViewer = viewer.getByRole("button", {
            name: `${download} export-files.ts`,
            exact: true,
          });
          await expect(downloadInViewer).toBeVisible();
          const close = viewer.getByRole("button", {
            name: ru ? "Закрыть предпросмотр" : "Close preview",
          });
          await expect(close).toBeFocused();
          if (width === 1440) await page.keyboard.press("Escape");
          else await close.tap();
          await expect(sourceButton).toBeFocused();

          const directDownload = waitForDownload(page, browserName);
          await sourceArrow[activate]();
          await directDownload;
          await expect(viewer).toHaveCount(0);
          await expect.poll(() => consumed).toEqual([source, source]);
          expect(issued).toEqual([source, source]);

          const settingsLink = reply.getByRole("button", {
            name: `config/export.yml ${open} config/export.yml`,
            exact: true,
          });
          await settingsLink[activate]();
          await expect(viewer.locator(".artifact-text")).toContainText("encoding: utf-8");
          await close[activate]();
          const notesLink = reply.getByRole("button", {
            name: `notes.txt ${open} output/notes.txt`,
            exact: true,
          });
          await notesLink[activate]();
          await expect(viewer.locator(".artifact-text")).toContainText("Export one record");
          await close[activate]();

          const beforeArchive = issued.slice();
          const archiveButton = reply.getByRole("button", {
            name: `export-example.zip ${open} output/export-example.zip`,
            exact: true,
          });
          await archiveButton[activate]();
          await expect(
            viewer.getByText(
              ru ? "Предпросмотр этого формата недоступен" : "This file format cannot be previewed",
            ),
          ).toBeVisible();
          expect(issued).toEqual(beforeArchive);
          const archiveDownload = waitForDownload(page, browserName);
          await viewer.getByRole("button", { name: download, exact: true })[activate]();
          const downloadedArchive = await archiveDownload;
          if (downloadedArchive) {
            expect(downloadedArchive.suggestedFilename()).toContain("export-example");
          }
          await expect.poll(() => consumed.at(-1)).toBe(archive);
          expect(issued.at(-1)).toBe(archive);
          await close[activate]();

          const details = page.getByRole("button", {
            name: ru ? "Показать сведения" : "Show details",
            exact: true,
          });
          await details[activate]();
          const shelf = page.getByRole("tab", { name: ru ? /^Артефакты/u : /^Artifacts/u });
          await shelf[activate]();
          const inspector = page.locator(".session-inspector");
          const shelfFile = inspector.getByRole("button", {
            name: `${open} export-example.zip`,
            exact: true,
          });
          await shelfFile[activate]();
          await expect(viewer.locator(".artifact-viewer-unsupported")).toBeVisible();
          const back = viewer.getByRole("button", {
            name: ru ? "Вернуться к артефактам" : "Back to artifacts",
          });
          await back[activate]();
          await expect(shelfFile).toBeFocused();
          const shelfSource = inspector.getByRole("button", {
            name: `${open} export-files.ts`,
            exact: true,
          });
          await shelfSource[activate]();
          await expect(viewer.locator(".artifact-text")).toContainText("return { count");
          expect(issued.at(-1)).toBe(source);
        });

        test("downloads beside a gallery link and switches from text to an archive", async ({
          page,
          browserName,
        }) => {
          const { agentMessage, issued, consumed } = await installFiles(page, theme, language);
          const ru = language === "ru";
          const label = ru ? "Снимок" : "Snapshot";
          const embeddedLabel = ru ? "Встроенное изображение" : "Embedded image";
          const open = ru ? "Открыть" : "Open";
          const activate = width === 390 ? "tap" : "click";
          agentMessage.text += `\n\n[${label}](./chart.png)\n\n![${embeddedLabel}](./chart.png)`;
          await page.goto(session);
          const reply = page.locator(".message.agentMessage");
          const gallery = reply.locator(".message-image-gallery");
          const opener = reply
            .getByRole("button", {
              name: ru ? "Снимок Открыть изображение chart.png" : "Snapshot Open image chart.png",
              exact: true,
            })
            .first();
          const arrow = reply.getByRole("button", {
            name: ru ? "Скачать chart.png" : "Download chart.png",
            exact: true,
          });
          await expect(gallery.locator(".gallery-thumbnail.is-ready")).toHaveCount(1);
          await expect(gallery.getByRole("button")).toHaveCount(1);
          await expect(arrow).toHaveCount(1);
          expect(issued).toEqual([chart]);
          await opener.focus();
          await page.keyboard.press("Tab");
          await expect(arrow).toBeFocused();
          const download = waitForDownload(page, browserName);
          await arrow[activate]();
          await download;
          await expect.poll(() => consumed).toEqual([chart, chart]);
          await expect(page.locator(".image-viewer-backdrop")).toHaveCount(0);
          await opener[activate]();
          const imageViewer = page.locator(".image-viewer-backdrop");
          await expect(imageViewer.getByAltText(label)).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(opener).toBeFocused();

          const viewer = page.locator(".artifact-viewer");
          const sourceLink = reply.getByRole("button", {
            name: `export-files.ts:5 ${open} src/export-files.ts:5`,
          });
          await sourceLink[activate]();
          await expect(viewer.locator(".artifact-text")).toContainText("saveReport");
          if (width === 390)
            await viewer
              .getByRole("button", { name: ru ? "Закрыть предпросмотр" : "Close preview" })
              .tap();
          const archiveOpener = reply.getByRole("button", {
            name: `export-example.zip ${open} output/export-example.zip`,
          });
          await archiveOpener[activate]();
          await expect(viewer.locator(".artifact-viewer-title strong")).toHaveText(
            "export-example.zip",
          );
          await expect(viewer.locator(".artifact-viewer-title > span")).toHaveText("ZIP");
          await expect(viewer.locator(".artifact-text")).toHaveCount(0);
          await page.keyboard.press("Escape");
          await expect(archiveOpener).toBeFocused();
          expect(issued).toEqual([chart, chart, source]);
        });
      });
    }
  }
}

for (const width of [320, 821]) {
  test(`${width}px · a long name wraps and its line range opens in view`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { agentMessage, issued } = await installFiles(page, "light", "en");
    agentMessage.text =
      `Read [reports/${longName}](reports/${longName}#L115-L116), then [portal](https://example.test/report.html).\n\n` +
      "[outside](../private.txt), `example.com`, `options.format`.\n\n" +
      "An example command:\n\n```sh\ncat ./config/export.yml\n```";
    await page.goto(session);
    const reply = page.locator(".message.agentMessage");
    const opener = reply.getByRole("button", {
      name: `reports/${longName} Open reports/${longName}:115-116`,
      exact: true,
    });
    const arrow = reply.getByRole("button", {
      name: `Download reports/${longName}:115-116`,
      exact: true,
    });
    await expect(opener).toBeVisible();
    await expect(arrow).toBeVisible();
    await expect(
      reply.locator(".message-markdown").getByRole("button", { name: / Open / }),
    ).toHaveCount(1);
    await expect(reply.getByRole("link", { name: "portal" })).toHaveAttribute("target", "_blank");
    await expect(reply.getByRole("link", { name: "outside" })).toHaveAttribute(
      "href",
      "../private.txt",
    );
    await waitForVisualReady(page);
    expect(issued).toEqual([]);
    expect(await reply.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect((await arrow.boundingBox())!.x + (await arrow.boundingBox())!.width).toBeLessThan(width);
    await opener.click();
    const stage = page.locator(".artifact-viewer-stage");
    const selected = stage.locator("mark");
    await expect(selected).toHaveText("Record 115 Record 116");
    await expect(selected).toBeInViewport();
    const document = stage.locator(".artifact-text");
    await expect.poll(() => document.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await document.focus();
    await expect(document).toBeFocused();
    expect(issued).toEqual([longPath]);
  });
}

test("Gemini brain links use the session ticket without reading the artifact list", async ({
  page,
  browserName,
}) => {
  test.skip(!gemini, "Run with GEMINI_VISUAL=1");
  const { agentMessage, issued, consumed, artifactReads } = await installFiles(page, "light", "en");
  const other = plan
    .replace("current-session", "another-session")
    .replace("implementation_plan", "other_plan");
  agentMessage.text = [
    `[Implementation plan](file://${plan})`,
    `[Another session](file://${other})`,
    `[Metadata](file://${plan}.metadata.json)`,
    "[Outside](file:///native/private.md)",
  ].join("\n\n");
  await page.goto(session);
  await expect(page.locator("html")).toHaveAttribute("data-application", "gemininest");
  const reply = page.locator(".message.agentMessage");
  const opener = reply.getByRole("button", { name: `Implementation plan Open ${plan}` });
  await expect(opener).toBeVisible();
  expect(issued).toEqual([]);
  for (const label of ["Metadata", "Outside"])
    await expect(reply.getByText(label)).not.toHaveAttribute("href");
  await opener.click();
  const viewer = page.locator(".artifact-viewer");
  await expect(viewer.getByRole("heading", { name: "Implementation plan" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  const download = waitForDownload(page, browserName);
  await reply.getByRole("button", { name: `Download ${plan}` }).click();
  await download;
  await expect.poll(() => consumed).toEqual([plan, plan]);
  await reply.getByRole("button", { name: `Another session Open ${other}` }).click();
  await expect(viewer.getByText("Could not open the file")).toBeVisible();
  expect(issued).toEqual([plan, plan, other]);
  expect(artifactReads).toEqual([]);
  await expect(page).toHaveURL(new RegExp(`${session}$`));
});

test("file URLs open inside cwd and other blocked schemes stay filtered", async ({ page }) => {
  const { agentMessage, issued } = await installFiles(page, "light", "en");
  agentMessage.text = [
    `[Export CSV](file://${csv})`,
    "[Outside](file:///work/private.csv)",
    `[Remote host](file://remote.test${csv})`,
    "[Script](javascript:void%200)",
    "[Data](data:text/plain,example)",
  ].join("\n\n");
  await page.goto(session);
  if (gemini) await expect(page.locator("html")).toHaveAttribute("data-application", "gemininest");
  const markdown = page.locator(".message.agentMessage .message-markdown");
  const open = markdown.getByRole("button", { name: "Export CSV Open export.csv", exact: true });
  await expect(open).toHaveText("Export CSV");
  await expect(markdown.getByRole("button", { name: "Download export.csv" })).toBeVisible();
  for (const label of ["Outside", "Remote host", "Script", "Data"]) {
    const link = markdown.getByText(label, { exact: true });
    await expect(link).toBeVisible();
    expect((await link.getAttribute("href")) || "").toBe("");
  }
  expect(issued).toEqual([]);
  await open.click();
  await expect(page.locator(".artifact-text")).toContainText("1,24");
  expect(issued).toEqual([csv]);
});

for (const variant of [
  { width: 320, theme: "dark", language: "ru" },
  { width: 320, theme: "dark", language: "en" },
  { width: 390, theme: "light", language: "ru" },
  { width: 390, theme: "dark", language: "en" },
  { width: 1440, theme: "light", language: "ru" },
  { width: 1440, theme: "dark", language: "en" },
] as const) {
  const { width, theme, language } = variant;
  test.describe(`inline punctuation · ${width}px · ${theme} · ${language}`, () => {
    test.use({
      viewport: { width, height: width === 1440 ? 1000 : 844 },
      hasTouch: width < 820,
    });

    test("keeps both actions and punctuation in the sentence", async ({ page, browserName }) => {
      const { agentMessage, issued, consumed } = await installFiles(page, theme, language);
      const ru = language === "ru";
      const open = ru ? "Открыть" : "Open";
      const download = ru ? "Скачать" : "Download";
      const imageLabel = ru ? "Снимок" : "Snapshot";
      const longLink = `[reports/${longName}](${longPath})`;
      agentMessage.text = ru
        ? `Откройте ${longLink}, затем проверьте итог ${longLink}.\n\nПерейдите к [export-files.ts:5](src/export-files.ts:5), чтобы сверить запись.\n\nОткройте [${imageLabel}](./chart.png), чтобы сверить результат.`
        : `Open ${longLink}, then check the result in ${longLink}.\n\nGo to [export-files.ts:5](src/export-files.ts:5), then verify the write.\n\nOpen the [${imageLabel}](./chart.png), then compare the results.`;
      await page.goto(session);
      const reply = page.locator(".message.agentMessage");
      await expect(reply.locator(".gallery-thumbnail.is-ready")).toHaveCount(1);
      await waitForVisualReady(page);
      const links = reply.locator(".message-markdown .preview-link-container");
      await expect(links).toHaveCount(4);
      const layout = await links.evaluateAll((elements) =>
        elements.map((element) => {
          const opener = element.querySelector(".preview-link-open")!;
          const openerRects = [...opener.getClientRects()];
          const tail = element.querySelector(".preview-link-download")!.getBoundingClientRect();
          const punctuation = document.createRange();
          const next = element.nextSibling!;
          punctuation.setStart(next, 0);
          punctuation.setEnd(next, 1);
          const point = punctuation.getBoundingClientRect();
          const last = openerRects.at(-1)!;
          return {
            rows: openerRects.length,
            startsInProse:
              openerRects[0]!.left > element.parentElement!.getBoundingClientRect().left,
            arrowBesideName:
              last.bottom > tail.top && tail.bottom > last.top && tail.left >= last.right - 1,
            punctuationAfterArrow:
              point.bottom > tail.top && tail.bottom > point.top && point.left >= tail.right - 1,
          };
        }),
      );
      expect(layout[0]!.startsInProse).toBe(true);
      if (width <= 390) expect(layout[0]!.rows).toBeGreaterThan(1);
      for (const link of layout) {
        expect(link.arrowBesideName).toBe(true);
        expect(link.punctuationAfterArrow).toBe(true);
      }
      expect(
        await page
          .locator(".conversation-scroll")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);

      const opener = reply.getByRole("button", {
        name: `export-files.ts:5 ${open} src/export-files.ts:5`,
        exact: true,
      });
      const arrow = reply.getByRole("button", {
        name: `${download} src/export-files.ts:5`,
        exact: true,
      });
      await opener.focus();
      await page.keyboard.press("Tab");
      await expect(arrow).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(opener).toBeFocused();
      await page.keyboard.press("Space");
      const viewer = page.locator(".artifact-viewer");
      const fileName = viewer.locator(".artifact-viewer-title strong");
      await expect(fileName).toHaveText("export-files.ts");
      await expect(fileName).toHaveCSS("font-family", /Onest/);
      await expect(fileName).toHaveCSS("font-weight", "400");
      await expect(viewer.locator("mark")).toContainText("await writeFile");
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();
      const saved = waitForDownload(page, browserName);
      await arrow.press("Enter");
      await saved;
      await expect.poll(() => consumed.filter((path) => path === source)).toEqual([source, source]);

      const imageOpener = links.last().getByRole("button", {
        name: ru ? "Снимок Открыть изображение chart.png" : "Snapshot Open image chart.png",
        exact: true,
      });
      if (width < 820) await imageOpener.tap();
      else await imageOpener.click();
      const imageViewer = page.locator(".image-viewer-backdrop");
      await expect(imageViewer.getByAltText(imageLabel)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(imageOpener).toBeFocused();
      expect(issued.filter((path) => path === chart)).toEqual([chart]);
    });
  });
}

test("visible file labels and their destinations form accessible names", async ({ page }) => {
  const { agentMessage, issued } = await installFiles(page, "light", "en");
  agentMessage.text = [
    "Compare [export-files.ts:4](src/export-files.ts:4) and [export-files.ts:5](src/export-files.ts:5).",
    "Откройте [строку 4](src/export-files.ts:4) и [строку 5](src/export-files.ts:5).",
    "Open `config/export.yml` or [**Export settings**](config/export.yml).",
    `Open [Export CSV](file://${csv}).`,
  ].join("\n\n");
  await page.goto(session);
  const markdown = page.locator(".message.agentMessage .message-markdown");
  for (const name of [
    "export-files.ts:4 Open src/export-files.ts:4",
    "export-files.ts:5 Open src/export-files.ts:5",
    "строку 4 Open src/export-files.ts:4",
    "строку 5 Open src/export-files.ts:5",
    "config/export.yml Open config/export.yml",
    "Export settings Open config/export.yml",
    "Export CSV Open export.csv",
  ]) {
    await expect(markdown.getByRole("button", { name, exact: true })).toBeVisible();
  }
  for (const line of [4, 5]) {
    await expect(
      markdown.getByRole("button", { name: `Download src/export-files.ts:${line}`, exact: true }),
    ).toHaveCount(2);
  }
  const audit = await new AxeBuilder({ page })
    .include(".message.agentMessage .message-markdown")
    .withRules(["label-content-name-mismatch"])
    .analyze();
  expect(audit.violations).toEqual([]);
  expect(audit.passes.map(({ id }) => id)).toContain("label-content-name-mismatch");
  expect(issued).toEqual([]);
});

test("a numbered Markdown link opens the visible source line at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { agentMessage, issued } = await installFiles(page, "dark", "en");
  agentMessage.text =
    "Read [review-notes.md:119](docs/review-notes.md#L119) or open [the full document](docs/review-notes.md).";
  await page.goto(session);
  const line = page.getByRole("button", {
    name: "review-notes.md:119 Open docs/review-notes.md:119",
    exact: true,
  });
  await line.click();
  const viewer = page.locator(".artifact-viewer");
  const text = viewer.locator(".artifact-text");
  await expect(text.locator("mark")).toHaveText("## Finding 119");
  await expect(text.locator("mark")).toBeInViewport();
  await expect.poll(() => text.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(viewer.locator(".artifact-markdown")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(line).toBeFocused();
  await page
    .getByRole("button", { name: "the full document Open docs/review-notes.md", exact: true })
    .click();
  await expect(viewer.getByRole("heading", { name: "Review notes" })).toBeVisible();
  await expect(viewer.getByRole("heading", { name: "Finding 119" })).toBeAttached();
  await expect(text).toHaveCount(0);
  expect(issued).toEqual([reviewNotes, reviewNotes]);
});

for (const width of [820, 821, 1279, 1280, 1440]) {
  test(`viewer keyboard boundary at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await installFiles(page, "dark", "en");
    const opener = page.getByRole("button", {
      name: "export-files.ts:5 Open src/export-files.ts:5",
      exact: true,
    });
    await page.goto(session);
    await opener.click();
    const viewer = page.locator(".artifact-viewer");
    const refresh = viewer.getByRole("button", { name: "Refresh preview" });
    const last = viewer.locator(".artifact-text");
    await expect(last).toContainText("saveReport");
    await refresh.focus();
    await page.keyboard.press("Shift+Tab");
    if (width <= 1279) {
      await expect(viewer).toHaveCSS("position", "absolute");
      await expect(last).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(refresh).toBeFocused();
    } else {
      expect(await viewer.evaluate((element) => element.contains(document.activeElement))).toBe(
        false,
      );
    }
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
  });
}

for (const png of [false, true]) {
  test(`retry after a download 404 keeps keyboard focus on the ${png ? "PNG" : "source"} arrow`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { agentMessage, consumed } = await installFiles(page, "dark", "en");
    const path = png ? chart : source;
    if (png) agentMessage.text += `\n\nOpen [Snapshot](file://${chart}).`;
    await page.goto(session);
    if (png) await expect(page.locator(".gallery-thumbnail.is-ready")).toHaveCount(1);
    const { promise: firstAttempt, resolve: finishFirst } = Promise.withResolvers<void>();
    let requests = 0;
    await page.route(`**${downloadsEndpoint}`, async (route) => {
      if (route.request().method() !== "POST" || route.request().postDataJSON().path !== path)
        return route.fallback();
      requests++;
      if (requests > 1) return route.fallback();
      await firstAttempt;
      await route.fulfill({
        status: 404,
        headers: corsHeaders,
        json: { error: { code: "not_found", message: "The file could not be found." } },
      });
    });
    const arrow = page.getByRole("button", {
      name: png ? "Download chart.png" : "Download src/export-files.ts:5",
      exact: true,
    });
    await page
      .getByRole("button", {
        name: png
          ? "Snapshot Open image chart.png"
          : "export-files.ts:5 Open src/export-files.ts:5",
        exact: true,
      })
      .focus();
    await page.keyboard.press("Tab");
    await expect(arrow).toBeFocused();
    await expect(arrow).toHaveCSS("width", "32px");
    await expect(arrow).toHaveCSS("height", "32px");
    await expect(arrow).toHaveCSS("border-radius", /^(?:50%|999px)$/u);
    await expect(arrow).toHaveCSS("outline-offset", "-2px");
    await page.keyboard.press("Enter");
    await expect(arrow).toHaveAttribute("aria-disabled", "true");
    await expect(arrow).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => requests).toBe(1);
    finishFirst();
    await expect(page.getByRole("alert")).toHaveText("Failed to download the file. Click again.");
    await expect(arrow).toBeFocused();
    expect(
      await arrow.evaluate((button) => {
        const trailing = button.closest(".preview-link-container")?.nextSibling;
        if (trailing?.textContent?.[0] !== ".") return false;
        const range = document.createRange();
        range.setStart(trailing, 0);
        range.setEnd(trailing, 1);
        const point = range.getBoundingClientRect();
        const icon = button.getBoundingClientRect();
        return point.left >= icon.right - 1 && point.bottom > icon.top && icon.bottom > point.top;
      }),
    ).toBe(true);
    const saved = waitForDownload(page, browserName);
    await page.keyboard.press("Enter");
    await saved;
    await expect.poll(() => requests).toBe(2);
    await expect.poll(() => consumed).toEqual(png ? [chart, chart] : [source]);
  });
}

test("switching from TS to ZIP isolates concurrent viewer downloads", async ({
  page,
  browserName,
}) => {
  const { consumed } = await installFiles(page, "dark", "ru");
  const { promise: sourcePending, resolve: releaseSource } = Promise.withResolvers<void>();
  const { promise: archivePending, resolve: releaseArchive } = Promise.withResolvers<void>();
  let sourceRequests = 0;
  const requested: string[] = [];
  await page.route(`**${downloadsEndpoint}`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { path } = route.request().postDataJSON();
    requested.push(path);
    if (path === archive) {
      await archivePending;
      return route.fallback();
    }
    if (path !== source || ++sourceRequests !== 2) return route.fallback();
    await sourcePending;
    await route.fulfill({
      status: 404,
      headers: corsHeaders,
      json: { error: { code: "not_found", message: "Source download failed." } },
    });
  });
  await page.goto(session);
  const reply = page.locator(".message.agentMessage");
  await reply
    .getByRole("button", {
      name: "export-files.ts:5 Открыть src/export-files.ts:5",
      exact: true,
    })
    .click();
  const viewer = page.locator(".artifact-viewer");
  await expect(viewer.locator(".artifact-text")).toContainText("saveReport");
  const sourceDownload = viewer.getByRole("button", {
    name: "Скачать export-files.ts",
    exact: true,
  });
  await sourceDownload.click();
  await expect(sourceDownload).toBeDisabled();
  await expect(sourceDownload.locator(".artifact-download-spinner")).toBeVisible();
  await expect.poll(() => requested).toEqual([source, source]);
  const zipOpener = reply.getByRole("button", {
    name: "export-example.zip Открыть output/export-example.zip",
    exact: true,
  });
  await zipOpener.click();
  const zipDownload = viewer.getByRole("button", {
    name: "Скачать export-example.zip",
    exact: true,
  });
  await expect(zipDownload).toBeEnabled();
  await expect(viewer.locator(".artifact-download-spinner")).toHaveCount(0);
  await expect(viewer.locator(".artifact-viewer-title strong")).toHaveText("export-example.zip");
  await expect(viewer.locator(".artifact-viewer-title > span")).toHaveText("ZIP");

  const saved = waitForDownload(page, browserName);
  await zipDownload.click();
  await expect(zipDownload).toBeDisabled();
  await expect(zipDownload.locator(".artifact-download-spinner")).toBeVisible();
  await expect.poll(() => requested).toEqual([source, source, archive]);
  const sourceRejection = page.waitForResponse(
    (response) =>
      response.status() === 404 &&
      response.url().endsWith(downloadsEndpoint) &&
      response.request().postDataJSON().path === source,
  );
  releaseSource();
  await (await sourceRejection).finished();
  await waitForVisualReady(page);
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  await expect(zipDownload).toBeDisabled();
  await expect(zipDownload.locator(".artifact-download-spinner")).toBeVisible();
  releaseArchive();
  await saved;
  await expect.poll(() => consumed).toEqual([source, archive]);
  await expect(zipDownload).toBeEnabled();
  await expect(viewer.locator(".artifact-download-spinner")).toHaveCount(0);
  expect(requested).toEqual([source, source, archive]);
});

test("file URL and relative PNG share a zoomable image and one gallery tile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { agentMessage, issued } = await installFiles(page, "dark", "ru");
  agentMessage.text = [
    `Откройте [Снимок](file://${chart}) или [Тот же снимок](./chart.png).`,
    `![Встроенное изображение](file://${chart})`,
    "[Другой каталог](file:///tmp/outside.png) и [Удалённый хост](file://host/work/codex-nest/chart.png).",
  ].join("\n\n");
  await page.goto(session);
  const reply = page.locator(".message.agentMessage");
  const gallery = reply.locator(".message-image-gallery");
  await expect(gallery.locator(".gallery-thumbnail.is-ready")).toHaveCount(1);
  await expect(gallery.getByRole("button")).toHaveCount(1);
  await expect(reply.getByRole("button", { name: "Скачать chart.png", exact: true })).toHaveCount(
    2,
  );
  for (const label of ["Другой каталог", "Удалённый хост"])
    await expect(reply.getByText(label, { exact: true })).not.toHaveAttribute("href");
  const fileOpener = reply.getByRole("button", {
    name: "Снимок Открыть изображение chart.png",
    exact: true,
  });
  const relative = reply.getByRole("button", {
    name: "Тот же снимок Открыть изображение chart.png",
    exact: true,
  });
  expect(
    await relative.evaluate((element) => {
      const word = [...element.getClientRects()].at(-1)!;
      const arrow = element
        .closest(".preview-link-container")!
        .querySelector(".preview-link-download")!
        .getBoundingClientRect();
      return arrow.left >= word.right && arrow.top < word.bottom && arrow.bottom > word.top;
    }),
  ).toBe(true);

  const imageViewer = page.locator(".image-viewer-backdrop");
  const image = imageViewer.locator(".image-viewer-image");
  await fileOpener.click();
  await expect(image).toBeVisible();
  const blobUrl = await image.getAttribute("src");
  await expect(page.locator(".artifact-viewer")).toHaveCount(0);
  await page.keyboard.press("+");
  await expect(image).toHaveClass(/is-zoomed/);
  await page.keyboard.press("Escape");
  await expect(fileOpener).toBeFocused();
  await relative.click();
  await expect(image).toHaveAttribute("src", blobUrl!);
  await expect(image).not.toHaveClass(/is-zoomed/);
  await page.keyboard.press("+");
  await expect(image).toHaveClass(/is-zoomed/);
  await page.keyboard.press("Escape");
  await expect(relative).toBeFocused();
  expect(issued).toEqual([chart]);
});

test.describe("accessible names of image aliases on mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  for (const first of ["link", "image"] as const) {
    test(`keeps distinct captions when the ${first} appears first`, async ({ page }) => {
      const { agentMessage, issued, consumed } = await installFiles(page, "dark", "ru");
      const aliases = [`[Снимок](file://${chart})`, "![Встроенное изображение](./chart.png)"];
      agentMessage.text = [
        ...(first === "link" ? aliases : aliases.toReversed()),
        "[**Произвольная** подпись](./chart.png)",
        "![](./chart.png)",
        aliases[1],
      ].join("\n\n");
      await page.goto(session);
      const reply = page.locator(".message.agentMessage");
      const markdown = reply.locator(".message-markdown");
      const snapshot = markdown.getByRole("button", {
        name: "Снимок Открыть изображение chart.png",
        exact: true,
      });
      const embedded = markdown.getByRole("button", {
        name: "Открыть изображение Встроенное изображение",
        exact: true,
      });
      await expect(embedded).toHaveCount(2);
      await expect(snapshot).toBeVisible();
      await expect(
        markdown.getByRole("button", {
          name: "Произвольная подпись Открыть изображение chart.png",
          exact: true,
        }),
      ).toBeVisible();
      const unnamed = markdown.getByRole("button", {
        name: "Открыть изображение chart.png",
        exact: true,
      });
      await expect(unnamed).toHaveText("chart.png");
      await expect(reply.locator(".gallery-thumbnail.is-ready")).toHaveCount(1);
      await expect(
        reply.getByRole("button", { name: "Скачать chart.png", exact: true }),
      ).toHaveCount(2);
      const audit = await new AxeBuilder({ page })
        .include(".message.agentMessage")
        .withRules(["label-content-name-mismatch"])
        .analyze();
      expect(audit.violations).toEqual([]);
      expect(audit.passes.map(({ id }) => id)).toContain("label-content-name-mismatch");

      await embedded.first().tap();
      const image = page.locator(".image-viewer-image");
      await expect(image).toBeVisible();
      const blobUrl = await image.getAttribute("src");
      await page.keyboard.press("Escape");
      await expect(embedded.first()).toBeFocused();
      await snapshot.focus();
      await page.keyboard.press("Enter");
      await expect(image).toHaveAttribute("src", blobUrl!);
      await page.keyboard.press("Escape");
      await expect(snapshot).toBeFocused();
      expect(issued).toEqual([chart]);
      expect(consumed).toEqual([chart]);
    });
  }
});

for (const action of ["header", "body", "too-large", "move-focus", "close"] as const) {
  test(`viewer download feedback, retry and keyboard focus — ${action}`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const { consumed } = await installFiles(page, "dark", "ru");
    const path = action === "too-large" ? source : archive;
    let serveLargePreview = action === "too-large";
    let requests = 0;
    const { promise: pending, resolve: rejectDownload } = Promise.withResolvers<void>();
    await page.route(`**${downloadsEndpoint}`, async (route) => {
      if (route.request().method() !== "POST" || route.request().postDataJSON().path !== path)
        return route.fallback();
      if (serveLargePreview) {
        serveLargePreview = false;
        return route.fulfill({
          status: 201,
          headers: corsHeaders,
          json: {
            downloadUrl: "/downloads/unused",
            fileName: "export-files.ts",
            size: 3 * 1024 * 1024,
            expiresAt: Date.now() + 60_000,
          },
        });
      }
      if (++requests > 1) return route.fallback();
      await pending;
      return route.fulfill({
        status: 404,
        headers: corsHeaders,
        json: { error: { code: "not_found", message: "The file could not be found." } },
      });
    });
    await page.goto(session);
    const opener = page.getByRole("button", {
      name:
        action === "too-large"
          ? "export-files.ts:5 Открыть src/export-files.ts:5"
          : "export-example.zip Открыть output/export-example.zip",
      exact: true,
    });
    await opener.focus();
    await page.keyboard.press("Enter");
    const viewer = page.locator(".artifact-viewer");
    const close = viewer.getByRole("button", { name: "Закрыть предпросмотр", exact: true });
    const fromBody = action === "body" || action === "too-large";
    const headerDownload = viewer.getByRole("button", {
      name: path === source ? "Скачать export-files.ts" : "Скачать export-example.zip",
      exact: true,
    });
    const bodyDownload = viewer.getByRole("button", { name: "Скачать", exact: true });
    const download = fromBody ? bodyDownload : headerDownload;
    const controls = [headerDownload, bodyDownload];
    const indicator = viewer.locator(".artifact-download-spinner");
    await expect(close).toBeFocused();
    await expect(download).toBeVisible();
    await page.keyboard.press(fromBody ? "Tab" : "Shift+Tab");
    await expect(download).toBeFocused();
    await expect(indicator).toHaveCount(0);
    const idleBoxes = await Promise.all(controls.map((control) => control.boundingBox()));
    await page.keyboard.press("Enter");
    for (const control of controls) {
      await expect(control).toHaveAttribute("aria-disabled", "true");
      await expect(control).toHaveAttribute("aria-busy", "true");
      const spinner = control.locator(".artifact-download-spinner");
      await expect(spinner).toBeVisible();
      await expect(spinner).toHaveCSS("width", "18px");
      await expect(spinner).toHaveCSS("height", "18px");
    }
    expect(await Promise.all(controls.map((control) => control.boundingBox()))).toEqual(idleBoxes);
    await expect(download).toBeFocused();
    await expect(download).toHaveCSS("outline-style", "solid");
    const checkPointer = action === "header" || action === "body" || action === "too-large";
    await page.keyboard.press("Enter");
    await expect.poll(() => requests).toBe(1);

    if (checkPointer) {
      const pointerStyle = (element: Element) => {
        const { backgroundColor, boxShadow, cursor } = getComputedStyle(element);
        return { backgroundColor, boxShadow, cursor };
      };
      for (const control of controls) {
        const before = await control.evaluate(pointerStyle);
        const box = (await control.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        expect(await control.evaluate(pointerStyle)).toEqual({ ...before, cursor: "default" });
        await page.mouse.down();
        expect(await control.evaluate(pointerStyle)).toEqual(before);
        await page.mouse.up();
        await page.mouse.move(0, 0);
        await expect(download).toBeFocused();
      }
      expect(requests).toBe(1);
    }

    if (action === "move-focus" || action === "close") {
      await page.keyboard.press("Tab");
      await expect(close).toBeFocused();
      if (action === "close") {
        await page.keyboard.press("Escape");
        await expect(opener).toBeFocused();
      }
    }
    const response = page.waitForResponse(
      (candidate) => candidate.url().endsWith(downloadsEndpoint) && candidate.status() === 404,
    );
    rejectDownload();
    await (await response).finished();
    if (action === "close") {
      await expect(viewer).toHaveCount(0);
      await expect(opener).toBeFocused();
      expect(requests).toBe(1);
      return;
    }
    await expect(viewer.getByRole("alert")).toHaveText("Не удалось скачать файл. Нажмите ещё раз.");
    await expect(indicator).toHaveCount(0);
    for (const control of controls) {
      await expect(control).toBeEnabled();
      await expect(control).not.toHaveAttribute("aria-busy", "true");
    }
    if (action === "move-focus") {
      await expect(close).toBeFocused();
      expect(requests).toBe(1);
      return;
    }

    await expect(download).toBeFocused();
    const saved = waitForDownload(page, browserName);
    await page.keyboard.press("Enter");
    await saved;
    await expect.poll(() => consumed).toEqual([path]);
    await expect(indicator).toHaveCount(0);
    expect(requests).toBe(2);
  });
}
