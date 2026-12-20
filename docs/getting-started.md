# Getting started with Nest Apps

English · [Русский](./getting-started.ru.md) · [Back to README](../README.md)

Go from a fresh Linux machine to your first connected devices, Kanban task, and project Worker in
about 10 minutes.

> **Private access only.** Keep Nest Apps (`4310–4313`) on the host, inside a fully trusted private
> LAN, or behind your personal WireGuard/Tailscale VPN. Never expose these ports to the public
> internet.

## Step 1: Choose an app and check host requirements

You can install one app or run all four side by side under the same Linux user account. Each app has
its own port, bearer token, PWA identity, Android APK, and Chrome extension.

| App            | Default port | Native CLI prerequisite                   | Node.js           | Other host tools                                                                   |
| -------------- | ------------ | ----------------------------------------- | ----------------- | ---------------------------------------------------------------------------------- |
| **CodexNest**  | `4310`       | Codex CLI `>=0.174.0` (signed in)         | Bundled `24.18.0` | Ubuntu/Debian (`amd64`/`arm64`), `systemd`, `curl`, `git`                          |
| **ClaudeNest** | `4311`       | Claude Code `2.1.289` (signed in)         | Bundled `24.18.0` | Linux (`amd64`/`arm64`), `systemd`, `curl`, `git`, `flock`                         |
| **GeminiNest** | `4312`       | Antigravity CLI (`agy` or `antigravity`)  | Host Node `24`    | Linux, `systemd`, `git`, `curl`, `flock`; `/usr/bin/bwrap` for refresh-token login |
| **OpenNest**   | `4313`       | Claude Code `2.1.289` + OpenCode `1.19.5` | Host Node `24`    | Linux `x86_64`, `systemd`, `git`, `npm`, `flock`, `/usr/bin/bwrap`                 |

Quick preflight on the Linux host (as your regular non-root user):

```bash
uname -s -m
systemctl --user is-system-running || true
loginctl show-user "$(id -un)" -p Linger --value
```

If linger is not `yes`, enable it so user services keep running after you close SSH:

```bash
sudo loginctl enable-linger "$(id -un)"
```

## Step 2: Install, read the token, and sign in

Run the installer for the app you chose as a regular user:

```bash
# CodexNest (rolling-latest)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install.sh | bash

# ClaudeNest (rolling-latest)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-claudenest.sh | bash

# GeminiNest (rolling-latest)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-gemininest.sh | bash

# OpenNest (rolling-latest)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-opennest.sh | bash
```

### Get your owner bearer token

- **CodexNest:** The installer prints `Bearer token (shown once)` at the end of the first install.
  Save it in your password manager (only a SHA-256 verifier is stored on disk; rotate anytime with
  `npm run --silent auth:generate -w @codexnest/server -- --rotate` inside the active release).
- **ClaudeNest:** Read `~/.config/claudenest/token` (`chmod 0600`).
- **GeminiNest:** Read `~/.config/gemininest/token` (`chmod 0600`).
- **OpenNest:** Read `~/.config/opennest/token` (`chmod 0600`).

### First sign-in

1. **On the host:** Check health (`curl -fsS http://127.0.0.1:<port>/api/v1/health`) and open
   `http://127.0.0.1:<port>` in your browser.
2. **Over WireGuard, Tailscale, or trusted LAN:** Open `http://<host-vpn-or-lan-ip>:<port>`. Use
   plain HTTP only inside an encrypted VPN or a fully trusted LAN.
3. **Behind a private HTTPS reverse proxy (recommended on shared networks and required for iOS PWA
   or browser notifications):** Proxy your private hostname to `127.0.0.1:<port>` and add that
   exact origin (for example `https://claude.lan`) to `CODEXNEST_ALLOWED_ORIGINS`,
   `CLAUDENEST_ALLOWED_ORIGINS`, `GEMININEST_ALLOWED_ORIGINS`, or `OPENNEST_ALLOWED_ORIGINS` in the
   app's `~/.config/<app>/server.env`, then restart only that service.
4. Paste the server URL and bearer token on the sign-in screen.

## Step 3: Connect your devices

Connected clients share projects, conversation history, boards, and live progress while navigating
independently.

- **Desktop browser / PWA:** Open your Nest URL in Chrome, Edge, or Brave and install it as an app
  from the address bar. Each of the four apps has its own icon and PWA identity.
- **iOS (Safari):** Open the private HTTPS URL in Safari, tap **Share → Add to Home Screen**, and
  launch it as a standalone web app.
- **Android APK:** Download the matching signed APK (`CodexNest-latest.apk`, `ClaudeNest-latest.apk`,
  `GeminiNest-latest.apk`, or `OpenNest-latest.apk`) directly from **Settings → Maintenance** in the
  web UI, or from the GitHub Releases page
  ([`rolling-latest`](https://github.com/petrovichest/nest-apps/releases/tag/rolling-latest)).
  All four APKs have distinct application IDs (`com.codexnest.app`, `com.claudenest.app`,
  `com.gemininest.app`, `com.opennest.app`) and can be installed side by side.
- **Background notifications:** Android runs a self-hosted foreground WebSocket service directly to
  your server — no Firebase, Google Play Services, or third-party push relay is used. Keep the
  low-priority connection notification allowed in Android settings so alerts arrive reliably in the
  background.

## Step 4: Your first 10 minutes

### 1. Add a project

Click **Add project** in the sidebar and enter the absolute path to an existing repository or folder
on the Linux host (for example `/home/<user>/git/my-project`). The Linux user running the Nest
service must have read/write permissions to that directory.

### 2. Start your first chat and use the queue

Open the project, press **+** to start a session, pick a model (and Plan/Team/Goal where supported),
and send a prompt:

- **Live steering:** Sending a regular message while the agent is working delivers guidance without
  losing context.
- **Durable FIFO queue:** Queue follow-up instructions while a turn is running (for example with
  `Ctrl/Cmd+Enter` in ClaudeNest/OpenNest or the queue control); queued messages survive browser
  disconnects and API restarts.
- **Questions, approvals & activity:** Answer interactive clarification cards directly in the chat,
  inspect commands/tests in the expandable activity log, and check Git diffs in the inspector.

### 3. Configure accounts, proxies, and API keys

- **CodexNest (`Settings → Codex → Accounts`):** Your existing Codex CLI login is imported
  automatically. Add more ChatGPT accounts via device-code OAuth, assign per-account proxies, and
  optionally enable `autoSwitch` and `warmLimits`. See [docs/codex-accounts.md](./codex-accounts.md).
- **ClaudeNest (`Settings → Claude`):** Manage multiple native Claude accounts, per-account
  HTTP/HTTPS/SOCKS5 proxies, `autoSwitch`, and `warmLimits`.
- **GeminiNest (`Settings → Gemini`):** Configure an HTTP/HTTPS/SOCKS5 proxy, sign in with Google AI
  Ultra OAuth or import a refresh token (uses `/usr/bin/bwrap`), add additional accounts, and enable
  `autoSwitch` / `warmLimits`. Working sessions automatically use `google-only` domain routing so
  non-Google tools connect directly from the host.
- **OpenNest (`Settings → OpenRouter`):** Enter your OpenRouter API key, test connectivity, pick a
  model from the live catalog, and optionally configure an upstream proxy.

### 4. Run your first Kanban card

Open **Task board** from a project's menu or header icon:

- Click **+** to create a card with text, up to 10 images (paste/drop/upload), or a voice recording
  (the header microphone records a card directly in the background).
- By default, the classifier titles, categorizes, and splits multi-task descriptions into separate
  cards in **To do**.
- Drag a card into **In progress** (or tick several cards and press **Start together**) to launch
  sessions. Cards move automatically across **In progress → Waiting for answer → Ready → Published**.
- CodexNest, ClaudeNest, GeminiNest, and OpenNest share one board per project directory (with
  cross-app session links using ports `4310–4313`, or `KANBAN_CODEX_URL`, `KANBAN_CLAUDE_URL`,
  `KANBAN_GEMINI_URL`, and `KANBAN_OPEN_URL`). See [docs/kanban.md](./kanban.md) for all details.

### 5. Create your first project Worker and check Processes

- Open **Workers** in the sidebar, launch the **Architect**, select a project, describe the role you
  need (for example a backend or QA specialist), and approve the proposed profile.
- Assign the Worker to Kanban cards or open a direct project chat with it.
- Grant coordination rights via the Architect if you want a lead Worker to delegate tasks and send
  follow-ups to colleague Workers.
- Open the **Processes** tab under **Workers** to trace active and completed delegations across your
  local Nest apps and jump straight to any session. Workers automatically curate persistent notes
  and preferences in their memory, and any root session can also reach sibling sessions through the
  `nest_sessions` MCP server.

### 6. Add the Chrome extension and voice input (optional)

- **Chrome extension:** Download `codexnest-browser-latest.zip`, `claudenest-browser-latest.zip`,
  `gemininest-browser-latest.zip`, or `opennest-browser-latest.zip` from `rolling-latest`, unzip
  it, open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**. Enter the
  app's URL and bearer token in the popup, click **Open side panel** to dock controls in Chrome Side
  Panel, enable **Browser** in a session, and attach tabs. All four extensions have unique IDs and
  can be installed together.
- **Voice / STT:** Point the app's local STT URL (`http://127.0.0.1:8178/inference` by default) to
  either `whisper.cpp` or the bundled [`deploy/local-stt-server.py`](../deploy/local-stt-server.py)
  (`faster-whisper`). CodexNest and GeminiNest also support OpenAI Audio API transcription.

## Step 5: Safe updates and further reading

- **Updating Nest Apps:** Open **Settings → Maintenance**, click **Check for updates**, and run the
  update button. Managed updaters build an immutable release, run protocol/readiness checks, keep
  active work safe where supported, and roll back automatically if readiness fails.
- **Updating Antigravity CLI (GeminiNest):** Managed GeminiNest installations also expose CLI check
  and update controls with SHA-512 and version verification before switching.
- **Updating Android APKs:** Download the latest signed APK from **Settings → Maintenance** or the
  release page and install it over the existing app (all official releases share the same signing
  key).

### Documentation map

- **Overview:** [README.md](../README.md) · [README.ru.md](../README.ru.md)
- **Apps:** [CodexNest Deployment](../deploy/DEPLOYMENT.md) ·
  [ClaudeNest](../apps/claude-server/README.md) · [GeminiNest](../apps/gemini-server/README.md) ·
  [OpenNest](../apps/open-server/README.md)
- **Workflows & accounts:** [Project Kanban & Workers](./kanban.md) ·
  [Codex Accounts](./codex-accounts.md)
- **Operations & mobile:** [Android Build & Signing](../apps/client/android/README.md) ·
  [GeminiNest opt-in root ACP](../deploy/gemininest/root-working-acp.md) ·
  [Release Safety](./release-safety.md)
