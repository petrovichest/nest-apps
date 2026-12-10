# GeminiNest

Independent Nest client for Google AI Ultra accounts, using the installed
Antigravity CLI's native Google sign-in and ACP v1. Gemini CLI's old individual
subscription login is not used.

Google documents the supported integration in [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/).
Its [remote-control daemon](https://antigravity.google/docs/remote-control/) serves
Google's remote UI; GeminiNest instead owns a local ACP subprocess, using the
documented prompts, permission requests, and elicitation forms.

GeminiNest has a separate web/PWA build, Android application (`GeminiNest-latest.apk`,
`com.gemininest.app`), Chrome extension (`gemininest-browser-latest.zip`), bearer
token, private configuration, and native data directory. CodexNest, ClaudeNest,
and OpenNest remain independent applications. Do not update or restart their
installed instances to install this one.

## Accounts, proxies, and Google sign-in

Open **Settings → Gemini** to manage one or more Google AI Ultra accounts, switch
between them, track quotas, and configure per-account HTTP, HTTPS, or SOCKS5
proxies. Optional `autoSwitch` and `warmLimits` controls let GeminiNest switch
accounts automatically on quota exhaustion and keep quota windows warm.

Two sign-in methods are supported per account:

- **Sign in with Google (OAuth):** Save and test the account's proxy, then choose
  **Sign in with Google**. Open the Google link, select the Ultra account, and
  paste the authorization code or final redirect URL back into GeminiNest. The
  native `agy acp --login` process exchanges the code through the configured
  proxy and owns the credentials. Login links expire after ten minutes. The
  Google consent page runs in your browser and uses that browser's network
  settings; server-side token exchange and agent traffic use GeminiNest's proxy.
- **Sign in with a token (refresh token):** Save the account's proxy and choose
  **Sign in with a token**. Antigravity CLI exchanges the token and verifies
  access to the model catalog before activating the account, and performs
  subsequent refreshes automatically. On the GeminiNest server this sign-in
  method requires `/usr/bin/bwrap` (bubblewrap) with network-namespace support;
  the native CLI runs in an isolated network routed solely through the account's
  configured proxy.

Account metadata and proxy configuration are stored under
`~/.config/gemininest/accounts.json` (`0600`) with per-account OAuth credentials
under `~/.config/gemininest/accounts/<account UUID>/<generation UUID>`; proxy
credentials are redacted from API responses. The daemon owns a loopback CONNECT
bridge with the configured proxy as its mandatory upstream (including remote DNS
for SOCKS5), so child processes never receive the upstream password:

- **Login, token refresh, catalog, and auxiliary traffic** route all connections
  through the configured upstream proxy with no direct fallback.
- **Working ACP sessions** use `google-only` domain routing: Google and
  Antigravity hosts strictly use the account's upstream proxy (no direct
  fallback), while non-Google hosts (local services, package registries, Git
  remotes, and tools spawned by the session) connect directly from the host, and
  `ALL_PROXY`/`all_proxy` are omitted so non-HTTP CLI tools are unaffected.

Native login process output, authorization codes, and ACP traffic are never
logged by Nest. Account/proxy changes wait for idle tasks.

## Build and install

Requirements: Node.js 24 on the host, Linux `systemd` user manager (with linger),
`git`, `curl`, `flock`, and Antigravity CLI (`agy` or `antigravity`) on `PATH`
or set via an absolute `GEMININEST_AGY_BIN`. Refresh-token sign-in additionally
requires `/usr/bin/bwrap`. Native OAuth sign-in may require an unlocked desktop
keyring / D-Bus session. Install Antigravity CLI from Google's official
distribution first.

For the published `rolling-latest` installer:

```sh
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-gemininest.sh | bash
```

To build or install locally from a detached Git checkout:

```sh
git worktree add --detach ~/.local/share/gemininest/releases/COMMIT COMMIT
cd ~/.local/share/gemininest/releases/COMMIT
npm ci --include=dev
npm run build:gemini
node apps/gemini-server/scripts/manage.mjs setup --release "$PWD" --start
```

The installer is `deploy/gemininest/install.sh`; published copies in
`rolling-latest` are pinned to the verified release commit alongside signed
`GeminiNest-latest.apk` and `gemininest-browser-latest.zip`. Setup refuses to
replace running GeminiNest services and creates the private bearer token at
`~/.config/gemininest/token` (`0600`) without printing it. Open
`http://127.0.0.1:4312` and enter that token. For trusted LAN hosting, configure
a private reverse proxy to `127.0.0.1:4312` and add its origin to
`GEMININEST_ALLOWED_ORIGINS` in `~/.config/gemininest/server.env`.

`npm run dev:gemini` starts the development API on `4312` and UI on `5175`. Do
not start it on a port owned by an installed instance. Test fixtures use
temporary state and free ports and never touch user accounts.

## Capabilities, ownership, and updates

`gemininest-daemon.service` owns ACP, pending tool decisions, login, and sessions.
`gemininest.service` forwards authenticated HTTP/WebSocket connections over a
private Unix socket. Restarting the gateway or closing the browser does not stop
agent work. Reconnection provides a full UI snapshot and task history.

ACP session IDs and Nest metadata are durable. Nest stores a local UI projection
so history is viewable without calling the model or launching a CLI. Native
conversation history remains owned by Antigravity. After a daemon/host crash,
unfinished work is marked interrupted; an explicit next message loads the same
native session. Uncertain prompt deliveries are never automatically replayed.
Delivery receipts acknowledge Nest admission, not exactly-once external tool work.

Supported capabilities in GeminiNest:

- **Core workspace:** project folders, conversations, streaming text and
  reasoning, tool output, approvals and session-scoped grants, elicitation forms,
  attachments, native model and reasoning selection, stop, steering, durable FIFO
  queue, drafts, read/pin/archive state, skills, full-text history search,
  artifacts, and Git changes.
- **Shared Kanban, Workers & messaging:** participates in the shared
  [project Kanban board, Workers, Architect, Processes, and worker memory](../../docs/kanban.md)
  with CodexNest and ClaudeNest, plus cross-session `nest_sessions` MCP messaging.
- **Chrome browser extension:** `gemininest-browser-latest.zip` from
  `rolling-latest` provides side-by-side tab control, Side Panel, and full
  network capture via the `gemininest_browser` MCP server.
- **Voice / STT:** supports both local STT (`http://127.0.0.1:8178/inference` by
  default, `whisper.cpp` or `deploy/local-stt-server.py`) and OpenAI Audio API
  transcription, with optional transcript refinement.
- **Model catalog:** read from `antigravity models` after sign-in, on startup,
  and every thirty minutes without opening a conversation. A failed refresh keeps
  the last saved catalog.
- **In-app app & CLI updates:** managed installations support **Settings →
  Maintenance** updates (`rolling-latest`) and also expose authenticated
  Antigravity CLI management endpoints (`GET /api/v1/settings/gemini/cli`,
  `POST /api/v1/settings/gemini/cli/check`, and
  `POST /api/v1/settings/gemini/cli/update`). CLI checks and downloads use the
  configured proxy, require idle tasks and no active login, verify SHA-512 and
  executable version before switching, and roll back the previous CLI link if
  saving `server.env` fails.
- **Android APK:** download signed `GeminiNest-latest.apk` (`com.gemininest.app`)
  from **Settings → Maintenance** or `rolling-latest` for mobile access and
  self-hosted WebSocket notifications. See the
  [Android build guide](../client/android/README.md).
- **Opt-in root working ACP:** for hosts that intentionally delegate `root`
  execution to working Antigravity sessions, see the separate qualification and
  setup guide in [deploy/gemininest/root-working-acp.md](../../deploy/gemininest/root-working-acp.md).
  The ordinary installer leaves this mode disabled.

Plan, Nest Team, Goal, forks, and Codex management remain disabled in GeminiNest.
Changing models while a turn is active is not supported. Real model execution
needs the owner's Google sign-in; automated tests use deterministic ACP agents.

## Checks

```sh
npm test -w @gemininest/server
npm run typecheck -w @gemininest/server
npm run build:gemini
npm run smoke:gemini -w @codexnest/client
```

Tests cover multi-account switching, `google-only` proxy routing and rejection,
native login/code and refresh-token import, idempotent delivery, steering/FIFO
ordering, decisions, attachment ownership, native session reload, authenticated
HTTP, CLI management, root-working-acp guards, and gateway restart.

### Continuing after a local background command

At the start of a turn, GeminiNest provides an optional shell wrapper for a long
command whose result is needed in a later turn. The agent substitutes the command
in the wrapper and submits it through Antigravity's regular `run_command` with
`WaitMsBeforeAsync=500`. The normal approval policy applies. The wrapper runs
the command once, captures its numeric exit status, and writes it to a private
GeminiNest directory. Save stdout/stderr separately when the next step needs them.

GeminiNest recognizes the wrapper in the same turn's ACP `run_command` update
(tolerating whitespace/newline variations, safe double-quoted marker paths, and
`exit $status` while strictly enforcing the exact marker path, `umask 022`,
`set -C`, and no trailing commands).
When the shell writes the exit status and the session is idle, GeminiNest queues
one continuation in the original native session. Exit status zero and nonzero
both trigger delivery. If ACP reports a terminal exit code in the originating
turn, Gemini already receives that result in the turn and the server clears the
wait and removes the marker synchronously so a subsequent wrapped command in the
same turn starts cleanly. An update that reports background launch without an exit code keeps the
registration. Antigravity 1.5.9 reports `in_progress` before approval and again
on launch, including for commands that finish within the same turn. GeminiNest
reserves the marker directory and saves the registration before forwarding
an ACP approval. It begins waiting at a successful `end_turn` if the command
is still registered without a terminal result. The 24-hour window starts then.

While waiting, the originating turn is completed and the session stays
running and can be stopped from chat or Kanban. The originating turn exposes
`backgroundCommand` over HTTP and realtime with the start of waiting and the
state, exit code, or reason. Preparation failures carry the failure time if
waiting never began. The continuation input stays in ACP and delivery storage.
Both ACP modes use the same wrapper and queue. A registered wait keeps the root
ACP process open while the command runs.

The wrapper supports one waiting command per session and requires the command to
return control to its shell. Its wait expires after 24 hours. Interrupting or
archiving the session cancels the wait. A background process can remain alive
depending on the ACP mode and how the command was launched. Restarting the
GeminiNest daemon drops unresolved waits and shows a diagnostic in the
originating turn. GeminiNest does not repeat the command or replay an uncertain
ACP prompt.

If an agent still ends a turn with an unwrapped non-daemon background task
(`run_command` running in the background, `invoke_subagent`, background
`run_workflow`, or non-daemon `schedule`), GeminiNest keeps an in-memory
follow-up guard active: the session stays `running` (keeping the live root ACP
process open so the background child is not terminated on idle release) and
sends up to three hidden continuation checks with backoff (15s, 30s, 60s; 10m
total TTL) into the same ACP process so the agent can report the final result or
move the wait onto the command-wait wrapper. Self-waking replies from
Antigravity (`transcript_full.jsonl` or idle ACP updates), Stop/archive, new
user input, disconnect, or daemon shutdown cancel the guard immediately.

Antigravity 1.5.9 was exercised with synthetic OAuth and model responses in a
network namespace. For a controlled foreground-to-background transition,
ACP sent `run_command` updates and a permission request. It returned
`end_turn` while the shell child was running. The child exited with status 7
without ACP sending a terminal command update in the observation window. In a
separate run the built-in one-shot `schedule` also produced no wake-up frame
after `end_turn`. A new prompt after the exit marker was accepted with the
same ACP session ID.

#### External transient systemd services

GeminiNest can also continue after a service started outside ACP. The first
line of a successful ACP `run_command` must be an unquoted
`systemctl [--system|--user] show NAME.service -p ActiveState -p SubState`.
Additional property selectors and `--no-pager` may follow the unit name. Later
lines can read logs. The ACP output must contain exactly one
`ActiveState=active` and one `SubState=running`. Approval for the command
uses the existing Antigravity flow.

GeminiNest independently reads those properties plus the unit's identity with
`/usr/bin/systemctl show`. Only loaded transient units with `Restart=no` and
a running main process qualify. The process must predate the first ACP tool
frame, and any invocation ID printed by the command must match systemd's.
The wait starts after a successful ACP `end_turn`. Each later read uses the
same manager, unit name, and invocation ID. The daemon only reads properties.
It can query system services in either ACP mode, and the daemon owner's user
manager in normal ACP mode.

A terminal result supplies the original process exit status when systemd
still has it. If the unit unloads, a same-name invocation replaces it, or an
exit status is unavailable, Gemini receives the observed outcome with an
unknown code and should read the existing artifact. A failed manager query
is retried within the existing wait window. Stop cancels the wait independently
of the service. A daemon restart records the cancelled wait in the original
turn. A service that already finished before registration cannot trigger a
continuation.

Reproduce the server scenario with an ACP subprocess, a controlled shell, and
the delivery journal enabled.

```sh
npm run build -w @codexnest/protocol
npm run build -w @nest-apps/kanban
npm run test -w @gemininest/server -- src/command-wait.test.ts
```

To include the real systemd-user cases, run the same test with
`GEMININEST_TEST_USER_SYSTEMD=1`. The test starts uniquely named transient
services via Python calling `systemd-run --user` without `--wait`, then
stops and cleans up only those fixture units.
