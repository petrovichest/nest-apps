# Host opt-in for a root Antigravity worker

GeminiNest keeps its current URL, bearer token, queues, API and permissions preset.
Enabling this mode delegates host root execution to all existing authorized
sources of GeminiNest tasks, including devices using that bearer over Caddy.
The operating-system UID and Antigravity's own tool policies are independent.

The user services and both update paths keep their normal UID. Only working
`agy acp` sessions use the host launcher. Login, catalog, quota, warm-up and
auxiliary prompts still launch the ordinary CLI. The ordinary installer leaves
this mode disabled.

## Prepare on the host

First qualify the exact Antigravity version in a disposable Linux VM using the
checks below. Use the host owner account and its private group in the following
steps (for example, `<user>:<user>`). Review and install the launcher from this release
into `/usr/local/libexec/gemininest-working-acp` as root-owned mode 0755. Install a
verified Antigravity binary and its trusted dependencies into root-owned paths.
The launcher expects the executable at `/usr/local/libexec/gemininest-root/agy`.
Keep the executables, their parent directories and loaded dependencies outside
the ordinary CLI updater's writable tree. The launch requires the system Python
3.12 or later, Linux mount namespaces (`CLONE_NEWNS` + `MS_BIND`), sudo, flock
and a working `/usr/bin/bwrap` for the ordinary CLI. The privileged child
creates a private mount namespace that mounts a per-process 0700 app directory
(containing a private copy of `antigravity-oauth-token`) over
`/var/lib/gemininest-root/native/gemininest`, bind-mounts all shared
subdirectories (`annotations`, `bin`, `brain`, `builtin`, `cache`,
`conversations`, `crashes`, `implicit`, `log`, `mcp`) back from the host app
directory, and symlinks `conversation_summaries.db` into the shared host app
directory so SQLite `-wal`/`-shm` files stay shared. The supervisor holds the
exclusive `flock` on the verified canonical credential FD and syncs valid
rotated OAuth JSON back in-place (`lseek` + write + `ftruncate` + `fsync`) both
periodically during the session and on shutdown before releasing the lock. This
preserves the canonical file's inode and permissions for both in-place writes
(Antigravity 1.5.9) and atomic temp-file renames (Antigravity 1.5.29+). The
child retains its existing host capabilities, resets its child `umask` to `0022`
after bind-mounting the private app directory (while the supervisor keeps `0077`
and `/var/lib/gemininest-root` remains `0700 root:root`), and applies
`PR_SET_PDEATHSIG` and `PR_SET_NO_NEW_PRIVS` before executing the pinned CLI.
During the session and on shutdown, the supervisor also mirrors regular,
non-hidden image artifacts (`.avif`, `.gif`, `.jpeg`, `.jpg`, `.png`, `.webp`,
up to 25 MB, skipping symlinks, dotfiles, `scratch`, `.system_generated`,
`.user_uploaded`, and `*.metadata.json`) for active session IDs observed in ACP
frames (`session/load`, `session/resume`, `session/prompt`) from
`/var/lib/gemininest-root/native/gemininest/brain/<sessionId>/` into
`<nativeDir>/gemininest/brain/<sessionId>/` under `as_owner(uid)` with
`validate_owner_dir`, `O_NOFOLLOW`, atomic temp+replace, and mode `0600` so the
unprivileged GeminiNest server can deliver generated images without widening
access to `/var/lib/gemininest-root`.

Drain and stop the user services to prepare the separate native working
history. Record the configured GeminiNest directory, native state directory
and gateway port. Create `/etc/gemininest-root.json` as a regular root-owned
file with mode 0644. For example, on `workstation`:

```json
{
  "uid": 1000,
  "configDir": "/home/<user>/.config/gemininest",
  "nativeDir": "/home/<user>/.local/state/gemininest/native",
  "gatewayPort": 4314
}
```

Use the actual service user's numeric UID and absolute paths. Parent directories
may belong to root or that UID, with group and world write disabled. The launcher
checks the caller's sudo UID, reads the ordinary registry and OAuth file under
the owner's effective UID, and revalidates the selected account generation and
opened inode under an exclusive lock before launching. Ordinary native users
also lock the credential inode and reject a stale registry generation. The
launcher does not take credential paths or token values as arguments.

Ordinary sign-in and relogin store credentials in the existing
`<configDir>/accounts/<account UUID>/<generation UUID>` layout. No manual copy
or repeat sign-in is needed. While replacing an account, the daemon closes an
idle old working client and waits on the previous credential lock before
committing the registry. An active task must finish before relogin can commit.
The native legacy account still reads the single file
`<nativeDir>/gemininest/antigravity-oauth-token` when its registry path is null.
A legacy imported account uses the existing
`<configDir>/imported-antigravity-oauth-token` path and refreshes that file in
place. The next successful regular login
promotes either legacy account into the normal UUID layout. The earlier
prototype's root-private credential directory is not an accepted source.
If it was provisioned, stop it and return its latest credential to the normal
registry location once before switching to this version.

Create `/var/lib/gemininest-root/{home,home/tmp,workspace,native,native/gemininest}`
as root-owned directories with mode 0700 and trusted ancestors. Copy native
conversation data needed by `session/load` into the matching root-owned
directory. Copy regular conversation, brain and index data only. Exclude
symlinks, credentials, settings, hooks, MCP definitions, plugins and executable
caches. Keep the workspace empty and under owner administration. Original
project paths remain in GeminiNest and are supplied to the agent as text.

The launcher accepts `initialize`, `session/new`, `session/load`,
`session/resume`, `session/set_config_option`, `session/set_model`,
`session/prompt` and `session/cancel`. GeminiNest inspects the installed host
launcher before sending `session/resume`, staying on `session/load` on older
launchers until the host launcher is updated. The launcher accepts only
`gemininest_browser` and `nest_sessions` as HTTP MCP,
at the two existing capability routes on the pinned loopback gateway. Browser
tokens in root mode are scoped to the browser binding and thread. Session tokens
retain the daemon's existing per-thread HMAC checks. Arbitrary addresses,
transport types, additional headers and cross-thread capabilities are rejected.

Use `visudo` to authorize **only** the fixed launcher as the host user who runs
GeminiNest. This entry works with sudo implementations that lack argument
regex support, including `sudo-rs` builds. For the `<user>` account:

```sudoers
<user> ALL=(root) NOPASSWD: NOSETENV: /usr/local/libexec/gemininest-working-acp
```

Validate the rule with `visudo` and the VM. The helper checks the account and generation IDs, file identity, proxy port
and scoped MCP capabilities independently. It uses its own environment (`HOME=/var/lib/gemininest-root/home`, base
`PATH=/usr/local/bin:/usr/bin:/bin`) and workspace. When the owner's home directory from `pwd` passes symlink-free
ownership and permission checks, the launcher forwards `<owner_home>/.config/gh` via `GH_CONFIG_DIR` (allowing
group-write only for a verified private owner group) and appends `<owner_home>/.local/bin` to the end of `PATH` only
when it has no group or world write permissions. The root binary is independent of `GEMININEST_AGY_BIN`.

Set `GEMININEST_ROOT_WORKING_ACP=1` in the ordinary GeminiNest `server.env` and
start the standard user services. Use the existing GeminiNest chat. A missing
host launcher, failed authorization, or unsupported credential fails the working
launch without falling back to an ordinary conversation. Idle root workers
close so ordinary credential consumers can take the same lock. Routine requests
for an account with an active root turn can wait for the lock or time out.

## Disable and restore

Stop the user services and confirm their ACP workers have exited. Remove the
opt-in, root-owned settings and scoped launcher rule. Credentials already live
in the ordinary registry locations. Keep those current files and avoid
restoring older snapshots. Copy back newly written native conversation data
as needed, with the ordinary user's ownership. Keep the root native history
until the ordinary instance can resume a stored thread and refresh the
selected account.

## VM acceptance before enabling

Use separate HOME, state, systemd units and test OAuth credentials, and keep
external traffic on the fixture's isolated model/OAuth routes. Verify that only
working ACP and its tools have host UID 0. Exercise a test root-owned file,
system service and separately targeted owner user service. Confirm child cleanup
on cancel, daemon stop, EOF and launch error. Verify same-thread reload and both
manual and quota-driven account switching. Force OAuth rotation with overlapping
ordinary usage and working sessions, and verify both consume the same authoritative
file, permissions and inode survive renewal (for both in-place writes and atomic
renames), and rollback uses the latest credential. Check the same behavior with
the actual pinned CLI, because the synthetic ACP launch test cannot qualify
Google's refresh, `session/resume`, or history behavior. Verify the ordinary
bearer policy, the existing permissions preset and the absence of a new
listener. Test disabling before any rollout.

### Reproducible probes

From the same checkout on a disposable Linux VM with systemd as PID 1, Python 3,
sudo, bubblewrap, util-linux and a working systemd user bus, run as the VM's root:

```sh
GEMININEST_DISPOSABLE_VM=1 python3 deploy/gemininest/qualify-root-working-acp.py
GEMININEST_DISPOSABLE_VM=1 python3 deploy/gemininest/qualify-root-working-acp.py --cli /path/to/verified/agy
```

The harness inserts a deterministic ACP fixture behind the real launcher and
its actual sudo rule. It uses only an ephemeral VM account and synthetic state.
It exercises the effective UID, root-owned file access, system and user unit
starts, a child that ignores SIGTERM, cleanup on input EOF and SIGTERM,
credential locking, `session/resume`, and atomic rename + in-place OAuth sync.
With `--cli`, a second phase sends a model turn through the actual privileged
launcher and reopens its native ID from a fresh worker (`session/load` on 1.5.9
or `session/resume` without history replay on 1.5.29). That phase pins the
tested 1.5.9 or 1.5.29 digest and temporarily trusts a fixture CA inside the VM.
Use restricted guest networking with no external route. QEMU in TCG mode is
sufficient. An offline VM can get the checkout and a
matching bubblewrap package from read-only installation media.

Probe the pinned Antigravity CLI separately as an ordinary user:

```sh
python3 deploy/gemininest/qualify-antigravity-oauth.py /path/to/verified/agy
python3 deploy/gemininest/qualify-antigravity-oauth.py --acp /path/to/verified/agy
python3 deploy/gemininest/qualify-antigravity-oauth.py --acp --single-use /path/to/verified/agy
python3 deploy/gemininest/qualify-antigravity-oauth.py --turn /path/to/verified/agy
```

The probe creates a temporary CA and a loopback TLS OAuth fixture with no
external network access. It does not use an installed profile or let the CLI
reach Google. It runs both the non-bwrap `copy-sync-direct` supervisor mode
(inside an unprivileged `--unshare-all` bubblewrap sandbox) and the production
`copy-sync-bwrap` supervisor mode (with `--unshare-net` and Unix-socket proxy
relay), printing request paths and the results of the inode, permissions,
refresh, and reopen checks. The model catalog fixture intentionally stops after
the OAuth-related requests, so a nonzero exit from `agy models` may coexist
with a successful refresh/storage check. For ACP the probe also requires a
successful `session/new`. The optional turn fixture also supplies the model
catalog and an SSE prediction response, then reopens the conversation from a
fresh process (`session/load` on 1.5.9, `session/resume` with zero replay
updates on 1.5.29).

### Observed results

The launcher fixture passed under Ubuntu 26.04.1 in QEMU 10.2.1 with TCG,
restricted user-mode networking, real sudo and systemd, and ordinary-user
bubblewrap 0.11.1. The ACP fixture had UID 0 in the guest's initial user
namespace. It started the system unit and reached the owner's user unit via
`systemctl --user --machine=<owner>@.host`. It rejected unsafe paths, a stale
credential generation, a replaced inode, a symlink, a hardlink and a file
owned by a different UID. It verified cleanup after EOF and supervisor
termination, lock sharing with the ordinary user, and in-place persistence.

The qualified builds are:

- Antigravity `1.5.9` (SHA-256 `39816d49d5ab92229952987225c23ea3fed7580699dcb4a444e0388e0ac1ce43`)
- Antigravity `1.5.29` (SHA-256 `1cb441ddb6f4dd38e8c3a1e1bf1e11b9509da7a2deac5d1e9bba9de27111a608`)

In the independent unprivileged copy+sync probes (`copy-sync-direct` and
`copy-sync-bwrap`), both `1.5.9` (in-place OAuth write) and `1.5.29` (atomic
temp-file rename) persisted the synthetic access and rotated refresh tokens
in-place on the canonical credential file without changing inode or mode
(`0o660`). Under `--single-use`, `1.5.29` had `duplicateRefreshDenials=0`
(eliminating the duplicate startup refresh seen in `1.5.9`, where
`duplicateRefreshDenials=1` still completed `session/new` and kept the rotated
token). In `--turn --single-use` mode, both `1.5.9` and `1.5.29` reopened the session
via `session/resume` with `replayUpdatesOnReopen=0`.
This exercises a newly generated native history. It does not read or migrate
an existing user's history or use a real Google profile.
