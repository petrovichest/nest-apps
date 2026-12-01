import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { PHONE_VIEWPORT, waitForVisualReady } from "../visual/fixtures";
import { installDocsFixture } from "./fixtures";

const root = resolve(import.meta.dirname, "../../../..");
const assets = resolve(root, "docs/assets");
const DOCS_DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;

test("capture the documentation gallery", async ({ browser }) => {
  await mkdir(assets, { recursive: true });
  const failures: string[] = [];

  async function capture(
    name: string,
    theme: "light" | "dark",
    mobile: boolean,
    routePath: string,
    options: {
      scene?: "conversation" | "activity" | "answers";
      viewport?: { width: number; height: number };
      prepare?: (page: Page) => Promise<void>;
    } = {},
  ) {
    const page = await browser.newPage({
      viewport: options.viewport ?? (mobile ? PHONE_VIEWPORT : DOCS_DESKTOP_VIEWPORT),
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    page.on("pageerror", (error) => failures.push(error.message));
    page.on("response", (response) => {
      if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
    });
    // A missed mock must never reach an owner's server or an external service.
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === "http://127.0.0.1:4173" && !url.pathname.startsWith("/api")) {
        return route.continue();
      }
      failures.push(`Unexpected request: ${url.origin}${url.pathname}`);
      return route.abort();
    });
    await installDocsFixture(page, theme, options.scene ?? "conversation");
    await page.goto(`http://127.0.0.1:4173${routePath}`);
    if (options.prepare) await options.prepare(page);
    await waitForVisualReady(page);
    const text = await page.locator("body").innerText();
    expect(text).not.toMatch(/[\u0400-\u04ff]/u);
    expect(text).not.toMatch(/Loading…|Failed to|visual-test-token|\/home\/hon/u);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.mouse.move(0, 0);
    await page.screenshot({
      path: resolve(assets, `${name}.png`),
      animations: "disabled",
      caret: "hide",
    });
    await page.close();
  }

  async function threadScreen(
    name: string,
    theme: "light" | "dark",
    mobile: boolean,
    thread: string,
    prepare?: (page: Page) => Promise<void>,
  ) {
    await capture(name, theme, mobile, `/threads/${thread}`, {
      scene:
        name === "desktop-activity"
          ? "activity"
          : name === "desktop-answers"
            ? "answers"
            : "conversation",
      prepare: async (page) => {
        await expect(
          page.getByRole("heading", { name: /Add project search|Choose search behavior/ }),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: "Show details", exact: true })).toBeVisible();
        if (prepare) await prepare(page);
      },
    });
  }

  await threadScreen("desktop-session", "dark", false, "session-main");

  await capture("desktop-kanban", "light", false, "/projects/project-nest/kanban", {
    prepare: async (page) => {
      await expect(page.getByRole("heading", { name: "Task board", exact: true })).toBeVisible();
      await expect(page.getByText("Add keyboard shortcut to focus search")).toBeVisible();
      await expect(page.getByText("Stream search results in mobile drawer")).toBeVisible();
      await expect(page.getByText("Choose project search filtering trigger")).toBeVisible();
      await expect(page.getByText("Polish empty state and clear control")).toBeVisible();
      await expect(page.locator(".kanban-lane.collapsed")).toHaveCount(1);
    },
  });

  await capture("desktop-workers", "light", false, "/workers", {
    prepare: async (page) => {
      await expect(page.getByRole("heading", { name: "Workers", exact: true })).toBeVisible();
      const tiles = page.locator(".worker-tile");
      await expect(tiles).toHaveCount(5);
      await expect(tiles.filter({ hasText: "Architect" })).toHaveCount(1);
      await expect(tiles.filter({ hasText: "Team Lead" })).toHaveCount(1);
      await expect(tiles.filter({ hasText: "Backend" })).toHaveCount(1);
      await expect(tiles.filter({ hasText: "Frontend" })).toHaveCount(1);
      await expect(tiles.filter({ hasText: "QA Reviewer" })).toHaveCount(1);
    },
  });

  await capture("desktop-processes", "light", false, "/workers/processes", {
    prepare: async (page) => {
      await expect(page.getByRole("heading", { name: "Processes", exact: true })).toBeVisible();
      const overview = page.locator(".process-overview");
      await expect(overview.locator(".process-card")).toHaveCount(5);
      await expect(overview.getByText("Stream search results in mobile drawer")).toBeVisible();
      await expect(overview.getByText("Ship instant project search")).toBeVisible();
      await expect(overview.getByText("Write the getting started guide")).toBeVisible();
    },
  });

  await capture("desktop-accounts", "light", false, "/settings?section=codex", {
    viewport: { width: 1440, height: 1080 },
    prepare: async (page) => {
      const region = page.getByRole("region", { name: "Codex CLI" });
      await expect(region).toBeVisible();
      await expect(region.getByRole("switch")).toHaveCount(2);
      await expect(region.getByText("0.172.0", { exact: false })).toBeVisible();
      await expect(region.getByText("alex@launchpad.dev")).toBeVisible();
      await expect(region.getByText("release-bot@launchpad.dev")).toBeVisible();
      await expect(region.getByText("socks5://us-east.proxy.example:1080")).toBeVisible();
    },
  });

  await threadScreen("desktop-queue", "light", false, "session-attention", async (page) => {
    await expect(page.getByText("Also check the empty state on a narrow screen.")).toBeVisible();
  });

  await threadScreen("desktop-answers", "light", false, "session-main", async (page) => {
    const answers = page.locator(".user-input-response");
    await expect(answers.locator("section")).toHaveCount(2);
    await expect(answers).toContainText("When should the project list update");
    await expect(answers).not.toContainText("(Recommended)");
  });

  await threadScreen("desktop-activity", "dark", false, "session-main", async (page) => {
    await page.locator(".turn-activity-toggle").click();
    await page.locator(".activity-card > summary").filter({ hasText: "npm test" }).click();
    await page
      .locator(".activity-card > summary")
      .filter({ hasText: "src/project-search.ts" })
      .click();
    await expect(page.getByText("Tests: 12 passed, 12 total", { exact: false })).toBeVisible();
    await page.locator(".turn-activity-disclosure").scrollIntoViewIfNeeded();
  });

  await threadScreen("mobile-session", "light", true, "session-main");

  await threadScreen("mobile-sessions", "light", true, "session-main", async (page) => {
    await page.getByRole("button", { name: "Open task list", exact: true }).click();
    const sidebar = page.locator(".sidebar.open");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator('a[href="/threads/session-main"]')).toHaveClass(/\bactive\b/u);
    await expect(sidebar.locator('a[href="/threads/session-active"]')).toBeVisible();
    await expect(sidebar.locator('a[href="/threads/session-complete"]')).toBeVisible();
  });

  await threadScreen("mobile-question", "dark", true, "session-attention", async (page) => {
    await expect(page.getByText("When should the project list update?")).toBeVisible();
  });

  await threadScreen("mobile-report", "dark", true, "session-main", async (page) => {
    await page.getByRole("button", { name: "Show details", exact: true }).click();
    const inspector = page.getByRole("complementary", { name: "Task details" });
    await inspector.getByRole("tab", { name: /^Artifacts/u }).click();
    await inspector.getByRole("button", { name: "Open project-search.md" }).click();
    await expect(page.getByRole("heading", { name: "Project search", exact: true })).toBeVisible();
  });

  expect(failures).toEqual([]);
});

test("render the architecture infographics and covers", async ({ browser }) => {
  await mkdir(assets, { recursive: true });
  const svgDataUri = async (relativePath: string) =>
    `data:image/svg+xml;base64,${(await readFile(resolve(root, relativePath))).toString("base64")}`;

  const replacements: Record<string, string> = {
    FONT: `data:font/woff2;base64,${(await readFile(resolve(root, "apps/client/src/assets/fonts/onest-variable.woff2"))).toString("base64")}`,
    CODEX_LOGO: await svgDataUri("apps/client/public/favicon.svg"),
    CLAUDE_LOGO: await svgDataUri("apps/client/public/claude/favicon.svg"),
    GEMINI_LOGO: await svgDataUri("apps/client/public/gemini/favicon.svg"),
    OPEN_LOGO: await svgDataUri("docs/media/opennest-mark.svg"),
    DESKTOP: `data:image/png;base64,${(await readFile(resolve(assets, "desktop-session.png"))).toString("base64")}`,
    MOBILE: `data:image/png;base64,${(await readFile(resolve(assets, "mobile-session.png"))).toString("base64")}`,
    ILLUSTRATION: `data:image/png;base64,${(await readFile(resolve(root, "docs/media/architecture-illustration.png"))).toString("base64")}`,
  };
  const translations: Record<string, Record<string, string>> = {
    en: {
      LANG: "en",
      TITLE: "How it works",
      HEADLINE: "One Linux host.<br />All your AI agents &amp; devices.",
      SUBTITLE: "Shared projects, Kanban board, workers and live sessions.",
      ILLUSTRATION_ALT: "Four thin clients connected to one headless Linux host running Nest Apps",
      LAPTOP: "Desktop · browser / Chrome",
      TABLET: "Tablet · browser / PWA",
      ANDROID: "Android · APK",
      PHONE: "Phone · browser / PWA",
      HOST_STACK: "CodexNest · ClaudeNest · GeminiNest · OpenNest",
      HOST_SHARED: "Any mix of apps + shared Kanban & Workers",
      UNLIMITED: "As many of your devices as you need",
      NETWORK: "private VPN or trusted LAN",
      CLIENTS: "Clients only need a browser, Android APK or Chrome extension.",
      SERVER: "AI runtimes, project files, Kanban and Workers stay on your host.",
    },
    ru: {
      LANG: "ru",
      TITLE: "Как это работает",
      HEADLINE: "Один Linux-хост.<br />Все ваши AI-агенты и устройства.",
      SUBTITLE: "Общие проекты, Kanban-доска, работники и живые сессии.",
      ILLUSTRATION_ALT:
        "Четыре тонких клиента подключены к одному headless Linux-хосту с Nest Apps",
      LAPTOP: "Компьютер · браузер / Chrome",
      TABLET: "Планшет · браузер / PWA",
      ANDROID: "Android · APK",
      PHONE: "Телефон · браузер / PWA",
      HOST_STACK: "CodexNest · ClaudeNest · GeminiNest · OpenNest",
      HOST_SHARED: "Любой набор приложений + общие Kanban и работники",
      UNLIMITED: "Любое число ваших устройств",
      NETWORK: "приватная VPN или доверенная LAN",
      CLIENTS: "На клиентах — только браузер, Android APK или расширение Chrome.",
      SERVER: "Агенты, файлы проектов, Kanban и работники остаются на сервере.",
    },
  };
  for (const [name, templateName, language, width, height] of [
    ["how-it-works", "how-it-works", "en", 1200, 880],
    ["how-it-works-ru", "how-it-works", "ru", 1200, 880],
    ["cover", "cover", "en", 1600, 900],
    ["architecture-cover", "architecture-cover", "en", 1600, 900],
    ["social-preview", "social-preview", "en", 1280, 640],
  ] as const) {
    const template = await readFile(resolve(root, `docs/media/${templateName}.html`), "utf8");
    const values = { ...replacements, ...translations[language] };
    const html = template.replace(/\{\{(\w+)\}\}/gu, (_, key: string) => {
      if (!(key in values)) throw new Error(`Missing media template value: ${key}`);
      return values[key]!;
    });
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.route("**/*", (route) => route.abort());
    await page.setContent(html);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((image) => image.decode()));
    });
    expect(await page.evaluate(() => document.fonts.check("21px Onest"))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const image = await page.screenshot({ path: resolve(assets, `${name}.png`) });
    if (name === "social-preview") expect(image.byteLength).toBeLessThan(1_000_000);
    await page.close();
  }
});
