<h1 align="center">Nest Apps</h1>

<p align="center">English · <a href="./README.ru.md">Русский</a></p>

<p align="center">
  <a href="./docs/assets/cover.png"><img src="./docs/assets/cover.png" width="1600" alt="Nest Apps: desktop and mobile workspaces across CodexNest, ClaudeNest, GeminiNest, and OpenNest" /></a>
</p>

<p align="center">
  <strong>Self-hosted desktop and mobile workspaces for your coding CLIs.</strong><br />
  Run Codex CLI, Claude Code, Antigravity (Gemini), and OpenRouter on one Linux host — use them from any browser, PWA, or Android phone.
</p>

<p align="center">
  <a href="https://github.com/petrovichest/nest-apps/actions/workflows/ci.yml"><img src="https://github.com/petrovichest/nest-apps/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://github.com/petrovichest/nest-apps/releases/tag/rolling-latest"><img src="https://img.shields.io/github/v/release/petrovichest/nest-apps?label=rolling-latest&amp;color=646660" alt="rolling-latest release" /></a>
  <a href="https://github.com/petrovichest/nest-apps/releases/tag/opennest-rolling"><img src="https://img.shields.io/badge/release-opennest--rolling-4f5b66" alt="opennest-rolling release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-292a29" alt="License: Apache 2.0" /></a>
</p>

<p align="center">
  <a href="#choose-your-app">Choose your app</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#ecosystem-capabilities">Capabilities</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="./docs/getting-started.md">Getting started</a> ·
  <a href="#security-boundary">Security</a>
</p>

Nest Apps is an unofficial, self-hosted suite for a single owner. It is not affiliated with or
endorsed by OpenAI, Anthropic, Google, or OpenRouter.

## Choose your app

All four applications share the same UI principles and run independently side by side on one Linux
host with separate ports, tokens, PWAs, Android APKs, and Chrome extensions:

- **Use [CodexNest](./deploy/DEPLOYMENT.md)** if you work with ChatGPT/Codex subscriptions and want
  the full feature set: Plan, Team orchestration, Goal budgets, forks, artifacts, and shared Kanban.
- **Use [ClaudeNest](./apps/claude-server/README.md)** if you work with native Claude Code
  subscriptions and want multi-account switching, Plan mode, Chrome tools, and shared Kanban.
- **Use [GeminiNest](./apps/gemini-server/README.md)** if you use Google AI Ultra via Antigravity
  CLI (ACP v1) and want per-account proxies, `google-only` routing, artifacts, and shared Kanban.
- **Use [OpenNest](./apps/open-server/README.md)** if you prefer pay-as-you-go OpenRouter models
  through Claude Code with forks, artifacts, and a private Kanban board.

| App (port)                                                 | Native runtime                                                                   | Channel            | Accounts & network                                                                                                                                                                               | Workflows & board                                                                    | Extension, voice & APK                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| **[CodexNest](./deploy/DEPLOYMENT.md)** (`:4310`)          | Codex CLI `>=0.172.0` (bundled Node `24.18.0`)                                   | `rolling-latest`   | ChatGPT OAuth device-code; multi-account, proxy, `autoSwitch`, `warmLimits`                                                                                                                      | Plan, Team, Goal, forks, artifacts, **shared Kanban** & Workers, `nest_sessions`     | `codexnest-browser-*`, Local + OpenAI STT, `CodexNest-latest.apk`                |
| **[ClaudeNest](./apps/claude-server/README.md)** (`:4311`) | Claude Code `2.1.289` (bundled Node `24.18.0`)                                   | `rolling-latest`   | Native CLI login; multi-account, proxy, `autoSwitch`, `warmLimits`                                                                                                                               | Plan, **shared Kanban** & Workers, `nest_sessions` (no Team, Goal, forks, artifacts) | `claudenest-browser-*`, Local STT, `ClaudeNest-latest.apk`                       |
| **[GeminiNest](./apps/gemini-server/README.md)** (`:4312`) | Antigravity CLI ACP v1 (`agy`/`antigravity`, host Node 24)                       | `rolling-latest`   | Google AI Ultra OAuth & refresh token (`bwrap`); multi-account, per-account proxy, `google-only` routing, `autoSwitch`, `warmLimits`, [opt-in root ACP](./deploy/gemininest/root-working-acp.md) | Artifacts, **shared Kanban** & Workers, `nest_sessions` (no Plan, Team, Goal, forks) | `gemininest-browser-*`, Local + OpenAI STT, `GeminiNest-latest.apk`, CLI updater |
| **[OpenNest](./apps/open-server/README.md)** (`:4313`)     | Default: Claude Code `2.1.289` via OpenRouter (Linux `x86_64`, Node 24, `bwrap`) | `opennest-rolling` | OpenRouter API key + optional proxy                                                                                                                                                              | Plan, forks, artifacts, **private Kanban** & Workers, `nest_sessions`                | `opennest-browser-*`, Local STT, `OpenNest-latest.apk`                           |

> **OpenNest legacy runtime:** Older installations using OpenCode `1.19.5` (with Team, Goal, and
> OpenAI STT) remain documented in [apps/open-server/README.md](./apps/open-server/README.md#legacy-opencode-runtime).

## Quick start

> **Private access only.** Keep ports `4310–4313` on the host, a fully trusted LAN, or your private
> WireGuard/Tailscale VPN. Never expose Nest Apps to the public internet. Review the
> [security boundary](#security-boundary) before connecting.

Run the installer for the app you want as a regular Linux user (never `root`):

```bash
# CodexNest (:4310)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install.sh | bash

# ClaudeNest (:4311)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-claudenest.sh | bash

# GeminiNest (:4312)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-gemininest.sh | bash

# OpenNest (:4313, separate opennest-rolling channel)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/opennest-rolling/install-opennest.sh | bash
```

### Preflight requirements

| App            | OS / Arch                                    | Node.js           | Required host CLI & tools                                                               | Owner bearer token                    |
| -------------- | -------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------- | ------------------------------------- |
| **CodexNest**  | Ubuntu/Debian (`amd64`, `arm64`) + `systemd` | Bundled `24.18.0` | Signed-in Codex CLI `>=0.172.0`, `curl`, `git`                                          | Printed once on first install         |
| **ClaudeNest** | Linux (`amd64`, `arm64`) + `systemd`         | Bundled `24.18.0` | Signed-in Claude Code `2.1.289`, `curl`, `git`, `flock`                                 | `~/.config/claudenest/token` (`0600`) |
| **GeminiNest** | Linux + `systemd`                            | Host Node `24`    | Antigravity CLI (`agy`/`antigravity`), `git`, `curl`, `flock` (`bwrap` for token login) | `~/.config/gemininest/token` (`0600`) |
| **OpenNest**   | Linux `x86_64` + `systemd`                   | Host Node `24`    | Claude Code `2.1.289`, OpenCode `1.19.5`, `bwrap`, `git`, `npm`, `flock`                | `~/.config/opennest/token` (`0600`)   |

Follow the step-by-step **[10-minute Getting Started guide](./docs/getting-started.md)** to sign in,
connect browsers and Android phones, configure accounts/proxies, and run your first Kanban card and
Worker.

## How it works

**One Linux host. Up to four independent apps. Any number of your devices.** Run the Nest backends
and native CLIs on a workstation, mini-PC, or headless server. Code checkouts, build tools, tokens,
and running tasks stay on that host; connected browsers, PWAs, and Android apps need no local CLI or
repository checkout.

[![One Linux host runs CodexNest, ClaudeNest, GeminiNest, and OpenNest with a shared Kanban and Workers bus for the three subscription apps, serving any number of desktop and mobile clients over a private VPN or trusted LAN](./docs/assets/how-it-works.png)](./docs/assets/how-it-works.png)

CodexNest (`:4310`), ClaudeNest (`:4311`), and GeminiNest (`:4312`) share one local
[Kanban board, Workers, Architect, and Processes bus](./docs/kanban.md) under
`~/.local/share/nest-apps/kanban`, so a project can mix sessions across providers and jump straight
to the owning app. OpenNest (`:4313`) keeps an isolated private board in its own state directory.

## Ecosystem capabilities

- **Kanban, Workers, Architect, Processes & Memory:** Create tasks by text, voice, or images; let
  the classifier title, categorize, and split multi-part tasks. Design project-scoped Workers with
  the **Architect**, delegate and follow up across colleagues, monitor cross-app execution trees in
  **Processes**, curate persistent worker memory, and message other sessions via `nest_sessions` MCP
  across all four apps.
- **Multi-account pools, auto-switch & proxies:** Manage multiple ChatGPT, Claude, or Google AI
  Ultra accounts with per-account HTTP/HTTPS/SOCKS5 proxies, quota tracking, automatic switching
  (`autoSwitch`), and quota warm-up (`warmLimits`). GeminiNest additionally routes working sessions
  through a `google-only` domain bridge so non-Google tools connect directly from the host.
- **Structured workflows & live control:** Follow streamed reasoning, commands, diffs, and
  interactive questions; steer active turns or queue durable FIFO follow-ups; use Plan mode,
  application-managed Team tasks and Goal budgets (CodexNest), exact/compressed forks, artifact
  previews, full-text history search, and Git change inspection.
- **Chrome extension & network capture:** Four side-by-side extensions (`codexnest-browser-*`,
  `claudenest-browser-*`, `gemininest-browser-*`, `opennest-browser-*`) provide a toolbar popup,
  Chrome Side Panel, tab-group bindings, `chrome.debugger` automation, and complete unredacted
  network capture (last 1,000 exchanges/tab, 100 MiB/body, 1 GiB/binding).
- **Android APK, PWA, notifications & voice:** Install independent signed APKs
  (`com.codexnest.app`, `com.claudenest.app`, `com.gemininest.app`, `com.opennest.app`) or add any
  HTTPS instance to an iOS Home Screen. Android notifications are fully self-hosted over a
  foreground WebSocket (no Firebase or Play Services). Dictate prompts via local STT (`whisper.cpp`
  or [`deploy/local-stt-server.py`](./deploy/local-stt-server.py)) or OpenAI STT (CodexNest and
  GeminiNest).

## Screenshots

All projects, accounts, boards, and conversations shown below are prepared demonstration data.
Select any image to view it at full size.

### Chat workspace and shared project Kanban

[![Dark desktop workspace with floating project sidebar, conversation, plan, and compact composer](./docs/assets/desktop-session.png)](./docs/assets/desktop-session.png)

[![Light desktop view of a shared project Kanban board with stages, cards, and task details](./docs/assets/desktop-kanban.png)](./docs/assets/desktop-kanban.png)

### Workers, Architect, Processes, and multi-account management

[![Desktop Workers catalog with project Worker cards and the built-in Architect (Workers → Workers)](./docs/assets/desktop-workers.png)](./docs/assets/desktop-workers.png)

[![Desktop Processes overview tracing cross-app delegations and worker sessions (Workers → Processes)](./docs/assets/desktop-processes.png)](./docs/assets/desktop-processes.png)

[![Desktop settings showing multi-account pool, quotas, auto-switch, and per-account proxies](./docs/assets/desktop-accounts.png)](./docs/assets/desktop-accounts.png)

### Activity inspection, clarification questions, and queues

[![Expanded desktop activity log showing commands, test output, and file patches](./docs/assets/desktop-activity.png)](./docs/assets/desktop-activity.png)

[![Desktop clarification question alongside a queued follow-up message](./docs/assets/desktop-queue.png)](./docs/assets/desktop-queue.png)

### Mobile web and Android APK

<p align="center">
  <a href="./docs/assets/mobile-sessions.png"><img src="./docs/assets/mobile-sessions.png" width="260" alt="Mobile session list with projects, pinned, and active sessions" /></a>
  <a href="./docs/assets/mobile-session.png"><img src="./docs/assets/mobile-session.png" width="260" alt="Mobile conversation workspace with plan and compact composer" /></a>
</p>

<p align="center"><sub>Switch sessions · Continue work on the go</sub></p>

<p align="center">
  <a href="./docs/assets/mobile-question.png"><img src="./docs/assets/mobile-question.png" width="260" alt="Mobile clarification options and queued follow-up" /></a>
  <a href="./docs/assets/mobile-report.png"><img src="./docs/assets/mobile-report.png" width="260" alt="Mobile artifact and Markdown report viewer" /></a>
</p>

<p align="center"><sub>Answer questions · Review artifacts</sub></p>

## Security boundary

Nest Apps is single-owner, local-first software. Run ports `4310–4313` only on the host, a fully
trusted private LAN, or your private WireGuard/Tailscale network. Never expose them through public
port forwarding, UPnP, public tunnels, or open cloud firewall rules.

The bearer token grants owner-level control, and each server operates with the Linux user's
filesystem permissions (enabling GeminiNest's [opt-in root ACP](./deploy/gemininest/root-working-acp.md)
delegates host `root` execution to authorized GeminiNest callers). Plain HTTP does not protect
tokens, prompts, output, or approvals — use it only inside an encrypted VPN or fully trusted LAN,
and use private HTTPS everywhere else. Install Chrome extensions only in trusted browser profiles.
See [deploy/DEPLOYMENT.md](./deploy/DEPLOYMENT.md) and
[apps/client/android/README.md](./apps/client/android/README.md).

## Repository architecture

The repository is an npm workspace built on Node.js 24 LTS:

- `apps/server` — CodexNest API/WebSocket server, Codex app-server bridge, and account runtime.
- `apps/claude-server` — ClaudeNest API/WebSocket server, per-session systemd runners, and accounts.
- `apps/gemini-server` — GeminiNest gateway, Antigravity ACP v1 daemon, proxy bridge, and accounts.
- `apps/open-server` — OpenNest API server (default Claude Code + OpenRouter; legacy OpenCode).
- `apps/client` — Shared React/Vite web/PWA UI (built per app) and Capacitor Android project.
- `apps/extension` — Chrome browser-control extension packaged separately for all four apps.
- `packages/kanban` — [Shared project boards, Workers, Architect, Processes, and memory](./docs/kanban.md).
- `packages/protocol` — Shared TypeScript DTO and event contract across servers and clients.
- `deploy` — Installers, systemd units, proxy configs, local STT server, update recovery, and probes.

## Development, CI and releases

Requirements: Node.js `24` LTS, npm `>=10`, `bubblewrap`, and the native CLI for the backend you
develop. Android builds also require JDK `21` and the Android SDK.

```bash
npm install
npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
npm run package:build -w @codexnest/extension   # dist/chrome, dist/claude, dist/gemini, dist/open + ZIPs
```

Use `npm run dev` (CodexNest `:4310`/`:5173`), `npm run dev:claude` (`:4311`/`:5174`),
`npm run dev:gemini` (`:4312`/`:5175`), or `npm run dev:open` (`:4313`/`:5176` — do not bind a port
already owned by an installed service).

**Release channels:**

- **`rolling-latest`** publishes on pushes to `main` after `verify` and `native-account-network`
  pass. It ships `install.sh`, `install-claudenest.sh`, `install-gemininest.sh`, signed
  `CodexNest-latest.apk`, `ClaudeNest-latest.apk`, `GeminiNest-latest.apk`, Chrome extensions
  (`codexnest-browser-*`, `claudenest-browser-*`, `gemininest-browser-*`), `SHA256SUMS`, and
  `NestApps-latest.json` (mirrored as `CodexNest-latest.json`).
- **`opennest-rolling`** publishes independently on `main` after `verify` and
  `opennest-native-contract` pass, shipping `install-opennest.sh`, signed `OpenNest-latest.apk`, and
  `opennest-browser-latest.zip` alongside `opennest-v*` tags. See
  [docs/release-safety.md](./docs/release-safety.md) before changing native runtimes or updaters.

## Documentation and license

- [10-minute Getting Started](./docs/getting-started.md) · [Project Kanban & Workers](./docs/kanban.md)
- [CodexNest Deployment](./deploy/DEPLOYMENT.md) · [Codex Accounts](./docs/codex-accounts.md)
- [ClaudeNest](./apps/claude-server/README.md) · [GeminiNest](./apps/gemini-server/README.md) · [OpenNest](./apps/open-server/README.md)
- [Android Build & Signing](./apps/client/android/README.md) · [Release Safety](./docs/release-safety.md) · [Design Kit](./docs/design-kit.md)
- [Contributing](./CONTRIBUTING.md) · [Screenshot & Cover Pipeline](./docs/media/README.md)

Nest Apps is licensed under the [Apache License 2.0](./LICENSE). Bundled font licenses live next to
the assets in `apps/client/src/assets/fonts`.
