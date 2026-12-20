# OpenNest backend

OpenNest is a separate Nest application that runs **Claude Code `2.1.289` over
OpenRouter** by default (`OPENNEST_RUNTIME=claude`). Older installations can
continue running the [legacy OpenCode `1.19.5` runtime](#legacy-opencode-runtime).
Its configuration, API token, drafts, queues, receipts, PWA, Android package
(`com.opennest.app`), and Chrome extension (`opennest-browser-latest.zip`) are
independent of CodexNest, ClaudeNest, and GeminiNest, while its Kanban boards and
Workers share `~/.local/share/nest-apps/kanban` and `~/.local/share/nest-apps/workers`.
The API defaults to `127.0.0.1:4313`.

The unified `rolling-latest` channel publishes after `verify`,
`native-account-network`, and `opennest-native-contract` pass on `main`. The
[release safety rules](../../docs/release-safety.md) describe the manual native
diagnostics required for changes to the runtime, installer, or recovery.

## Installing a rolling release

The published backend supports Linux **x86_64** and Node.js **24**. Install Git,
npm, `flock`, bubblewrap (`/usr/bin/bwrap`), Claude Code **2.1.289**, and
OpenCode **1.19.5** first. Set `OPENNEST_CLAUDE_BIN` and `OPENNEST_OPENCODE_BIN`
to absolute paths when the executables are outside `PATH`.

```sh
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-opennest.sh | bash
```

Open `http://127.0.0.1:4313`. The owner token is in `~/.config/opennest/token`
(`0600`); enter your OpenRouter API key in OpenNest settings (plus an optional
upstream proxy) and choose a model from the live OpenRouter catalog. The
[`rolling-latest` release](https://github.com/petrovichest/nest-apps/releases/tag/rolling-latest)
also publishes signed `OpenNest-latest.apk` and `opennest-browser-latest.zip`.

Use **Settings → Maintenance** for regular updates. The updater can skip rolling
releases when the candidate descends from the installed commit and supports the
current runtime and recovery protocol, and restores the previous ready API if a
candidate fails readiness checks. See
[Upgrading a legacy installation](../../deploy/opennest/README.md#upgrading-a-legacy-installation)
for migrating earlier OpenNest installations.

## Default runtime: Claude Code over OpenRouter

New installations set `OPENNEST_RUNTIME=claude` and run Claude Code `2.1.289`
through OpenNest's OpenRouter gateway, keeping OpenNest's own state, runtime
sockets, and session services isolated from ClaudeNest:

- **Core workspace & models:** project folders, native Claude sessions, live
  OpenRouter model catalog and provider endpoint selection, reasoning/effort
  controls, streaming text/thinking/tool activity, interactive questions,
  session-scoped approval grants, steering, durable FIFO queues, drafts, file
  and image attachments, Git changes, skills, and full-text history search.
- **Plan, forks & artifacts:** Plan mode, exact and compressed forks with stable
  operation IDs, and explicitly published artifacts with scoped download tickets.
- **Shared Kanban, Workers & messaging:** OpenNest shares
  [Kanban boards, Workers, Architect, Processes, and worker memory](../../docs/kanban.md)
  with CodexNest, ClaudeNest, and GeminiNest (migrating any older private OpenNest
  boards into the shared store once on upgrade), plus cross-session `nest_sessions`
  MCP messaging.
- **Browser extension & voice:** `opennest-browser-latest.zip` for Chrome tab
  control and network capture, durable Local STT voice transcription, and
  self-hosted Android/browser notifications.
- **Credentials & proxy:** OpenRouter API key stored privately under OpenNest's
  config directory (`openrouter-key.json`), optional upstream HTTP/HTTPS/SOCKS5
  proxy routed through a local bridge without exposing upstream credentials to
  child processes, and in-app updates via `rolling-latest`.

In this default Claude Code + OpenRouter runtime, **Team**, **Goal**, and
**OpenAI STT** are disabled.

## Legacy OpenCode runtime

Older OpenNest installations (or instances explicitly configured with
`OPENNEST_RUNTIME=opencode`) run the external OpenCode **1.19.5** server
(default `127.0.0.1:4097`) alongside OpenNest's API (`127.0.0.1:4313`).

Legacy OpenCode behavior includes:

- **Additional workflows:** native planning agent, persisted **Goal** budgets
  with observed native usage accounting, application-managed **Team** tasks with
  bubblewrap shell/network isolation (disabling native subagents for managed
  parents and children), and both **Local and OpenAI STT** transcription.
- **Core features:** OpenCode OpenRouter model catalog, exact and compressed
  forks, artifacts, browser extension tools, skills, shared Kanban board
  (migrating any older private OpenNest boards into the shared store once on upgrade),
  session-scoped `once` approval grants, and read-only worker-bounded full-text
  search directly against OpenCode's SQLite history.
- **Relay & recovery:** OpenCode remains the conversation source of truth. API
  restarts never kill the native service; managed installations use the native
  plugin's private Unix socket relay (bounded to 256 active parts and 8 MiB) to
  resume live text offsets across reconnects.
- **Legacy credentials & proxy boundaries:** `GET/PUT /api/v1/settings/open`
  writes the OpenRouter key via native `PUT /auth/openrouter` and refreshes only
  the default instance and managed project directories (never `/global/dispose`);
  `POST /api/v1/settings/open/test` verifies native readiness.
  `GET/PUT /api/v1/settings/open/proxy` routes the native wrapper through a local
  proxy bridge with no direct fallback.

## Development and evidence

Requirements: Node 24, Claude Code **2.1.289**, OpenCode **1.19.5**, and
bubblewrap (`/usr/bin/bwrap`). Use only isolated HOME, state, credentials, and
ports for native and lifecycle tests; never point a smoke script at a user's
running service or authentication data.

```sh
npm run build:open
npm run typecheck -w @opennest/server
npm test -w @opennest/server
node apps/open-server/scripts/native-smoke.mjs /absolute/path/to/opencode
node apps/open-server/scripts/proxy-smoke.mjs /absolute/path/to/opencode apps/open-server/dist/native.js apps/open-server/dist/plugin.js
node apps/open-server/scripts/workflows-smoke.mjs /absolute/path/to/opencode
```

The workspace tests cover both the default Claude Code + OpenRouter runtime
(forks, gateway, config, management) and the legacy OpenCode transport,
projection, facade, workflows, isolation, and relay paths. The three OpenCode
smoke scripts exercise the real OpenCode binary against a local controlled model
as narrow integration probes (separate from full lifecycle and rollback
qualification in [docs/release-safety.md](../../docs/release-safety.md)).

Environment configuration uses `OPENNEST_RUNTIME` (`claude` or `opencode`),
`OPENNEST_CLAUDE_BIN`, `OPENNEST_OPENCODE_BIN`, `OPENNEST_CONFIG_DIR`,
`OPENNEST_STATE_DIR`, `OPENNEST_RUNTIME_DIR`, `OPENNEST_EVENT_SOCKET`,
`OPENNEST_NATIVE_URL`, `OPENNEST_NATIVE_USERNAME`, `OPENNEST_NATIVE_PASSWORD`,
`OPENNEST_NATIVE_DATABASE_PATH`, `OPENNEST_PORT`, `OPENNEST_HOST`,
`OPENNEST_RELEASE_PATH`, `OPENNEST_VERSION`, and `OPENNEST_CLIENT_DIST`.
Legacy native authentication also reads `OPENCODE_SERVER_USERNAME` and
`OPENCODE_SERVER_PASSWORD`. Environment and token files must be private regular
files (`0600`).
