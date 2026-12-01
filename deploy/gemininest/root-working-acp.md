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
3.12 or later, Linux with `open_tree` and `move_mount` (Linux 5.2+ and glibc
2.36+), sudo, flock and a working `/usr/bin/bwrap` for the ordinary CLI.
The privileged child creates only a private mount namespace for the OAuth
inode, retains its existing host capabilities, and applies no-new-privileges
before executing the pinned CLI.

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

The launcher accepts only `gemininest_browser` and `nest_sessions` as HTTP MCP,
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
and scoped MCP capabilities independently. It uses its own environment and
workspace. The root binary is independent of `GEMININEST_AGY_BIN`.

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
file, permissions survive renewal, and rollback uses the latest credential. The
native credential bind relies on Antigravity's supported write behavior at the
mounted file. A CLI that replaces this mount by rename or changes its group
access fails acceptance. Check the same behavior with the actual pinned CLI,
because the synthetic ACP launch test cannot qualify Google's refresh or history
behavior. Verify the ordinary bearer policy, the existing permissions preset and
the absence of a new listener. Test disabling before any rollout.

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
credential locking, and replacement of a file mount. With `--cli`, a second phase sends a model turn through the actual
privileged launcher and reopens its native ID from a fresh worker. That phase
pins the tested 1.5.9 digest and temporarily trusts a fixture CA inside the VM.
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

The probe creates a temporary CA and a loopback TLS OAuth fixture inside an
unprivileged bubblewrap network namespace. It does not use an installed
profile or let the CLI reach Google. It prints request paths and the results
of the inode, permissions and refresh checks for a regular file and a file
mount. The model catalog fixture intentionally stops after the OAuth-related
requests, so a nonzero exit from `agy models` may coexist with a successful
refresh/storage check. For ACP the probe also requires a successful
`session/new`. The optional turn fixture also supplies the model catalog and an
SSE prediction response, then attempts native history reload from a fresh
process.

### Observed results

The launcher fixture passed under Ubuntu 26.04.1 in QEMU 10.2.1 with TCG,
restricted user-mode networking, real sudo and systemd, and ordinary-user
bubblewrap 0.11.1. The ACP fixture had UID 0 in the guest's initial user
namespace. It started the system unit and reached the owner's user unit via
`systemctl --user --machine=<owner>@.host`. It rejected unsafe paths, a stale
credential generation, a replaced inode, a symlink, a hardlink and a file
owned by a different UID. It verified cleanup after EOF and supervisor
termination, lock sharing with the ordinary user, in-place persistence and
`EBUSY` when it tried to replace the file mount by rename.

Binding the ordinary user's 0600 file through the earlier privileged bwrap
path failed in the VM. The qualified launcher instead clones a detached mount
from the verified open FD before unsharing, then attaches it inside the
private namespace. This avoids resolving a mutable source path and keeps the
credential's ownership and mode. The ordinary CLI still uses bubblewrap.

The tested Antigravity 1.5.9 build had SHA-256
`39816d49d5ab92229952987225c23ea3fed7580699dcb4a444e0388e0ac1ce43`.
In the independent unprivileged probe, both the catalog command and the ACP
entrypoint persisted the synthetic access and rotated refresh tokens without
changing inode or mode 0660, for ordinary files and file binds. The single-use
OAuth fixture rejected a duplicate exchange of the old token with
`invalid_grant`. `session/new` still completed and the new refresh token remained
on disk. In the same VM the actual pinned binary then ran through sudo and the
privileged launcher using the synthetic TLS/OAuth/model endpoints. It emitted
the fixture model response, persisted the rotated token at mode 0600 on the
same inode, and loaded the same native session in a fresh launcher process.
This exercises a newly generated native history. It does not read or migrate
an existing user's history or use a real Google profile.
