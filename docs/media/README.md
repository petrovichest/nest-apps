# README images

The gallery shows the actual Nest Apps UI with an offline, English-language
Launchpad demo. Project names, messages, accounts, worker processes, Kanban
tasks, paths and report content are fixtures; the screenshots do not use an
owner's sessions or credentials. Mobile images show the responsive web
interface, without native Android controls.

The current gallery was captured from the client at commit `7280364` (v0.1.9).
Re-capture the gallery and rebuild the covers after UI changes; keeping the
cover composition does not mean freezing its images.

The activity scene shows the request, result, command output and patch without
the plan cards. The question scene focuses on the clarification and queued
follow-up. These shorter fixtures keep the relevant content fully in view at
the application's default font sizes.
The submitted-answer scene shows the current question-and-answer card, including
both questions and the selected responses.
The Kanban scene captures the shared Launchpad board across `To do`,
`In progress`, `Awaiting an answer`, `Ready` and collapsed `Published`.
The Workers scenes capture both the `Workers` catalog (built-in Architect and
Launchpad project workers with roles and delegation permissions) and the
`Workers → Processes` overview with floating process cards, status filter pills
and live signals across Launchpad and Field Notes (`CodexNest`, `ClaudeNest`,
`GeminiNest`, `OpenNest`).
The Accounts scene captures `Settings → Codex` (Codex CLI `0.172.0`) with
multi-account quotas, auto-switch, limit warm-up and per-account proxy
configuration.

From the repository root, after the normal development dependencies are installed:

```bash
npm exec -w @codexnest/client -- playwright install chromium
npm run docs:images -w @codexnest/client -- images.spec.ts
```

The command starts a fresh client from this checkout on `127.0.0.1:4173`, mocks
HTTP and WebSocket data, and captures 12 UI screenshots plus 5 branded layouts
(17 PNGs total) in `docs/assets`. The port must be free: the suite always starts
its own server to capture the current source.
It uses fixed time, loaded fonts, reduced motion and a fresh browser context for
every screen. It does not start any API server or invoke an AI CLI. Unmatched
network requests fail the capture.

The separate documentation suite lives in `apps/client/e2e/docs`. It reuses the
visual fixture infrastructure without updating visual regression snapshots and
does not run as part of `npm test` or `test:visual`. The filename filter above
captures only the README gallery, architecture infographics and covers; omit it
to also refresh the separate font-settings documentation images.

To regenerate only the architecture infographics and covers, leaving the actual
UI screenshots unchanged:

```bash
npm run docs:images -w @codexnest/client -- images.spec.ts -g 'render the architecture'
```

## UI gallery (12 PNGs)

- `docs/assets/desktop-session.png` — 1440 × 900, dark theme, sidebar (`Workers`, `Task board`, `Projects`, grouped sessions), plan, progress and compact composer.
- `docs/assets/desktop-kanban.png` — 1440 × 900, light theme, shared Launchpad Kanban board (`To do`, `In progress`, `Awaiting an answer`, `Ready`, collapsed `Published`).
- `docs/assets/desktop-workers.png` — 1440 × 900, light theme, `Workers` catalog with the built-in Architect and Launchpad project workers (roles, portraits and delegation permissions).
- `docs/assets/desktop-processes.png` — 1440 × 900, light theme, `Workers → Processes` overview with floating process cards, status filter pills and live signals across Launchpad and Field Notes.
- `docs/assets/desktop-accounts.png` — 1440 × 1080, light theme, `Settings → Codex` multi-account quotas, auto-switch, warm-up and both complete account cards with proxy settings.
- `docs/assets/desktop-activity.png` — 1440 × 900, dark theme, expanded command output and file diff.
- `docs/assets/desktop-queue.png` — 1440 × 900, light theme, clarification question and queued follow-up.
- `docs/assets/desktop-answers.png` — 1440 × 900, light theme, submitted question-and-answer card.
- `docs/assets/mobile-sessions.png` — 390 × 844, light theme, open mobile navigation drawer.
- `docs/assets/mobile-session.png` — 390 × 844, light theme, conversation and compact composer.
- `docs/assets/mobile-question.png` — 390 × 844, dark theme, clarification question and queued follow-up.
- `docs/assets/mobile-report.png` — 390 × 844, dark theme, Markdown artifact viewer.

## Branded covers and architecture infographics (5 PNGs)

`architecture-illustration.png` is the selected artwork from the built-in
`imagegen` tool; its [final prompt](./illustration-prompt.md) is preserved alongside
it. The illustration shows a compact headless Linux host and four examples of
thin clients. The infinity symbol means any number of the owner's devices, not
four clients or four accounts. Client screens contain abstract conversation
marks, not application screenshots. Any combination of the four Nest Apps
(`CodexNest`, `ClaudeNest`, `GeminiNest`, `OpenNest`), shared Kanban and Workers,
and the working development environment belong on the host.

`cover.html`, `social-preview.html`, `architecture-cover.html` and
`how-it-works.html` compose this artwork and fresh screenshots with the four
application marks (`apps/client/public/{favicon.svg,claude/favicon.svg,gemini/favicon.svg}`
plus `docs/media/opennest-mark.svg` for OpenNest) and the real Onest font. Labels, colors and layout are rendered
deterministically; image generation is not invoked by the capture command. The
templates follow the [design kit](../design-kit.md): `#ffffff` / `#f8f9f6`
surfaces, `#292a29` graphite text and neutral gray connectors, without decorative
acid accents. Translations live in `apps/client/e2e/docs/images.spec.ts`.

- [docs/assets/cover.png](../assets/cover.png) — 1600 × 900, main Nest Apps README cover rebuilt from the current gallery.
- `docs/assets/social-preview.png` — 1280 × 640 (< 1 MB), prepared for the repository's GitHub Social preview setting. Generating it does not change that setting.
- [docs/assets/architecture-cover.png](../assets/architecture-cover.png) — 1600 × 900, alternative Nest Apps architecture cover.
- `docs/assets/how-it-works.png` — 1200 × 880, English architecture infographic.
- `docs/assets/how-it-works-ru.png` — 1200 × 880, Russian architecture infographic.

To install the social preview, upload `docs/assets/social-preview.png` through
the repository's **Settings → Social preview → Edit → Upload an image**. Keep
the PNG under 1 MB. See [GitHub's social preview instructions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview).

Review all images after capture, especially wording, clipped content and loading
states. Check the architecture labels at full size and at README display width;
both languages must describe the same headless host, 4-app family and shared
state. Local client settings, credentials and caches are not the development
environment, so avoid claiming that clients store literally nothing. Keep
screenshot captions in both READMEs in sync. The PNGs are intentional
documentation assets and should be committed alongside the README changes when
publishing an update.
