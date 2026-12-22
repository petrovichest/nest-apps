import type * as childProcess from "node:child_process";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "./app";
import { paths } from "./config";
import { Engine } from "./engine";
import { bwrapSupport, spawnNative } from "./native-process";
import { ROOT_ACP_WORKSPACE, rootWorkingAcpSupportsSessionResume } from "./root-working-acp";

const launches = vi.hoisted(() => [] as string[][]);

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return {
    ...original,
    spawn: (executable: string, args: string[], options: any) => {
      if (executable !== "/usr/bin/sudo") return original.spawn(executable, args, options);
      launches.push(args);
      return original.spawn(process.execPath, [process.env.TEST_WORKING_ACP!, args[3]!], {
        ...options,
        env: { ...options.env, TEST_ACP_LOG: process.env.TEST_ACP_LOG },
      });
    },
  };
});

it("uses the scoped launcher through the existing API, switches accounts and reloads history on quota failover", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemini-root-acp-test-"));
  const script = join(root, "acp.mjs");
  const log = join(root, "acp.jsonl");
  vi.stubEnv("TEST_WORKING_ACP", script);
  vi.stubEnv("TEST_ACP_LOG", log);
  launches.length = 0;
  await writeFile(
    script,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const account = process.argv[2];
let heldPrompt;
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  const { id, method, params } = frame;
  appendFileSync(process.env.TEST_ACP_LOG, JSON.stringify({ account, method, params }) + "\\n");
  if (method === "session/prompt" && params.prompt[0].text.endsWith("hold turn")) {
    heldPrompt = id;
    return;
  }
  if (method === "session/cancel") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: heldPrompt, result: { stopReason: "cancelled" },
    }) + "\\n");
    return;
  }
  const envelope = { jsonrpc: "2.0", id };
  const result = method === "initialize" ? { protocolVersion: 1 } :
    method === "session/new" || method === "session/load" ? { sessionId: "original-native-id" } :
    { stopReason: "end_turn" };
  if (method === "session/prompt" && params.prompt[0].text.endsWith("hit quota")) {
    process.stdout.write(JSON.stringify({
      ...envelope, error: { code: 429, message: "RESOURCE_EXHAUSTED: 5-hour quota limit exceeded" },
    }) + "\\n");
  } else process.stdout.write(JSON.stringify({ ...envelope, result }) + "\\n");
});
`,
  );
  const config = {
    ...paths({
      GEMININEST_CONFIG_DIR: root,
      GEMININEST_RUNTIME_DIR: root,
      GEMININEST_STATE_DIR: join(root, "state"),
      GEMININEST_AGY_BIN: "/bin/true",
      GEMININEST_ROOT_WORKING_ACP: "1",
    }),
    token: "test".repeat(12),
  };
  const now = Date.now();
  let exhausted = false;
  let second: string;
  const engine = new Engine(config, undefined, {
    pollRateLimits: false,
    pollModels: false,
    accounts: {
      poll: false,
      now: () => now,
      verifyToken: async (token) => ({
        email: `${token.split("-")[0]}@example.test`,
        token: { refresh_token: token, access_token: "test-access" },
      }),
      readUsage: async (profile) => ({
        primary: {
          usedPercent: exhausted && profile.id === second ? 100 : 10,
          windowDurationMins: 300,
          resetsAt: now + 3600_000,
        },
        secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now + 7 * 86400_000 },
      }),
    },
  });
  try {
    await engine.initialize();
    const add = (token: string, accountId?: string) =>
      engine.accounts.importRefreshToken({
        refreshToken: token,
        proxy: { enabled: false, protocol: "http", value: "" },
        accountId,
      });
    const first = (await add("first-initial")).accounts[0]!.id;
    second = (await add("second-initial")).accounts[1]!.id;
    const app = await buildApp(engine);
    try {
      const project = await engine.addProject(root);
      const { thread } = await engine.createThread(project.id, "root-acp");
      const { thread: other } = await engine.createThread(project.id, "other-root-acp");
      for (const id of [thread.id, other.id]) {
        await engine.mutateBrowser(id, (current) => {
          current.browserEnabled = true;
          current.browserBinding = { bindingId: id, instanceId: "fixture", attachedAt: Date.now() };
        });
      }
      const url = `/api/v1/threads/${thread.id}/turns`;
      const headers = { authorization: `Bearer ${config.token}` };
      const send = (input: string) =>
        app.inject({
          method: "POST",
          url,
          headers,
          payload: { input, clientMessageId: input },
        });
      expect(
        (await app.inject({ method: "POST", url, payload: { input: "unauthenticated" } }))
          .statusCode,
      ).toBe(401);
      expect(launches).toEqual([]);
      expect((await send("first message")).statusCode).toBe(200);
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
      expect(launches.map((args) => args[3])).toEqual([first]);
      expect(launches[0]).toEqual([
        "-n",
        "--",
        "/usr/local/libexec/gemininest-working-acp",
        first,
        expect.stringMatching(/^[0-9a-f-]{36}$/),
        expect.stringMatching(/^[0-9]+$/),
        expect.stringMatching(/^[0-9]+$/),
        "0",
      ]);

      expect(
        (
          await app.inject({
            method: "POST",
            headers,
            url: `/api/v1/settings/gemini/accounts/${second}/select`,
          })
        ).statusCode,
      ).toBe(200);
      exhausted = true;
      expect((await send("hit quota")).statusCode).toBe(200);
      await vi.waitFor(() => {
        expect(engine.accounts.status().currentAccountId).toBe(first);
        expect(engine.summary(thread.id).state).toBe("completed");
        expect(launches.map((args) => args[3])).toEqual([first, second, first]);
      });
      const frames = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(frames.filter((frame) => frame.method === "session/load")).toEqual(
        [second, first].map((account) => ({
          account,
          method: "session/load",
          params: {
            sessionId: "original-native-id",
            cwd: ROOT_ACP_WORKSPACE,
            _meta: { threadId: thread.id },
            mcpServers: [
              expect.objectContaining({ name: "gemininest_browser" }),
              expect.objectContaining({ name: "nest_sessions" }),
            ],
          },
        })),
      );
      const firstPrompt = frames.find((frame) => frame.method === "session/prompt").params.prompt;
      expect(firstPrompt[0].text).toContain(root);
      expect(
        firstPrompt.some(
          (part: any) =>
            part.type === "text" &&
            part.text.includes("rootWorkingAcp") &&
            part.text.includes("/var/lib/gemininest-root/") &&
            part.text.includes("chmod a+r"),
        ),
      ).toBe(true);
      const scopes = frames.find((frame) => frame.method === "session/new").params.mcpServers;
      for (const { url, headers } of scopes) {
        const pathname = new URL(url).pathname;
        const post = (url: string) =>
          app.inject({
            method: "POST",
            url,
            headers: Object.fromEntries(
              headers.map(({ name, value }: { name: string; value: string }) => [name, value]),
            ),
            payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
          });
        const listed = (await post(pathname)).json().result.tools;
        expect(listed.length).toBeGreaterThan(0);
        for (const tool of listed) {
          expect(tool._meta).toEqual({ "antigravity/alwaysLoad": true });
        }
        expect((await post(pathname.replace(thread.id, other.id))).statusCode).toBe(403);
      }
      const former = launches[0]![4];
      await add("first-renewed", first);
      expect((await send("after relogin")).statusCode).toBe(200);
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("completed"));
      expect(launches.at(-1)?.[3]).toBe(first);
      expect(launches.at(-1)?.[4]).not.toBe(former);
      expect((await send("hold turn")).statusCode).toBe(200);
      await expect(add("first-disallowed", first)).rejects.toThrow("Дождитесь завершения");
      engine.cancel(thread.id);
      await vi.waitFor(() => expect(engine.summary(thread.id).state).toBe("interrupted"));
      expect(await readFile(log, "utf8")).toContain("session/cancel");
    } finally {
      await app.close();
    }
  } finally {
    await engine.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

it("the host launcher admits only exact scoped local MCP HTTP routes", () => {
  const path = resolve(import.meta.dirname, "../../../deploy/gemininest/gemininest-working-acp");
  execFileSync("/usr/bin/python3", [
    "-I",
    "-c",
    `
import json
import runpy
import sys
frame = runpy.run_path(sys.argv[1])["acp_frame"]
thread = "00000000-0000-0000-0000-000000000001"
base = "http://127.0.0.1:4314/api/v1/internal/"
browser = {"name": "gemininest_browser", "type": "http", "url": base + "browser-mcp/binding",
           "headers": [{"name": "x-gemininest-browser-secret", "value": thread + "." + "a" * 43}]}
sessions = {"name": "nest_sessions", "type": "http", "url": base + "session-mcp/" + thread,
            "headers": [{"name": "Authorization", "value": "Bearer " + "0" * 64}]}
params = {"sessionId": "old-id", "cwd": "/home/user", "_meta": {"threadId": thread},
          "mcpServers": [browser, sessions]}
request = {"jsonrpc": "2.0", "id": 1, "method": "session/load", "params": params}
def run(value):
    return json.loads(frame(json.dumps(value), 4314))
for method in ("session/load", "session/resume"):
    req = dict(request, method=method)
    assert run(req)["params"] == {"sessionId": "old-id", "cwd": "/var/lib/gemininest-root/workspace",
                                  "mcpServers": [browser, sessions]}
    for bad_session in ("", "../bad", "a" * 129, 123):
        try:
            run(dict(req, params=dict(params, sessionId=bad_session)))
        except ValueError:
            pass
        else:
            raise AssertionError("invalid sessionId crossed the host boundary")
for servers in ([dict(browser, type="stdio", command="unsafe")],
                [dict(browser, url="https://example.test")],
                [dict(sessions, url=base + "session-mcp/other")],
                [dict(browser, headers=[{"name": "Cookie", "value": "arbitrary"}])],
                [dict(browser, headers=[{"name": "x-gemininest-browser-secret", "value": "other." + "a"*43}])]):
    for method in ("session/load", "session/resume"):
        try:
            run(dict(request, method=method, params=dict(params, mcpServers=servers)))
        except ValueError:
            pass
        else:
            raise AssertionError("untrusted input crossed the host boundary")
`,
    path,
  ]);
});

it("the host launcher isolates HOME while forwarding validated owner GH_CONFIG_DIR and PATH", () => {
  const path = resolve(import.meta.dirname, "../../../deploy/gemininest/gemininest-working-acp");
  execFileSync("/usr/bin/python3", [
    "-I",
    "-c",
    `
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace

mod = runpy.run_path(sys.argv[1])
build_env = mod["build_child_environment"]
HOME = "/var/lib/gemininest-root/home"
BASE_PATH = "/usr/local/bin:/usr/bin:/bin"

uid = os.getuid() if os.getuid() > 0 else 1000
gid = os.getgid() if os.getuid() > 0 else 1000
owner_name = "owner"


def make_dir(target, mode, *, own_as_owner=True):
    target.mkdir(parents=False, exist_ok=True)
    if os.getuid() == 0:
        if own_as_owner:
            os.chown(target, uid, gid)
        else:
            os.chown(target, 0, 0)
    os.chmod(target, mode)
    return target


def pw_entry(pw_dir, *, entry_uid=uid, entry_gid=gid, name=owner_name):
    return SimpleNamespace(pw_name=name, pw_uid=entry_uid, pw_gid=entry_gid, pw_dir=str(pw_dir))


def gr_entry(gr_gid=gid, members=()):
    return SimpleNamespace(gr_gid=gr_gid, gr_mem=list(members))


def call_env(
    owner_home,
    root,
    *,
    port="0",
    pw_gid=gid,
    gr_mem=(),
    extra_pwd=(),
    missing_user=False,
):
    entry = pw_entry(owner_home, entry_gid=pw_gid)

    def fake_getpwuid(requested_uid):
        if missing_user or requested_uid != uid:
            raise KeyError(requested_uid)
        return entry

    def fake_getgrgid(requested_gid):
        if requested_gid != pw_gid:
            raise KeyError(requested_gid)
        return gr_entry(pw_gid, gr_mem)

    def fake_getpwall():
        return [entry, *extra_pwd]

    env = build_env(
        HOME,
        uid,
        port,
        getpwuid=fake_getpwuid,
        getgrgid=fake_getgrgid,
        getpwall=fake_getpwall,
        root=root,
    )
    assert env["HOME"] == HOME, env
    assert env["TMPDIR"] == f"{HOME}/tmp", env
    return env


with tempfile.TemporaryDirectory(prefix="gemini-gh-env-") as tmp:
    root = Path(tmp).resolve()
    os.chmod(root, 0o755)
    homes = make_dir(root / "home", 0o755, own_as_owner=False)

    # 1. Missing directories -> no GH_CONFIG_DIR, base PATH only, HOME isolated.
    empty_home = make_dir(homes / "empty", 0o750)
    env = call_env(empty_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # 2. Missing pwd user or invalid pw_dir -> safely skipped without failing.
    env_missing = call_env(empty_home, root, missing_user=True)
    assert "GH_CONFIG_DIR" not in env_missing and env_missing["PATH"] == BASE_PATH
    for bad_dir in ("", "relative/home", "/", f"{homes}/../escape"):
        env_bad = call_env(bad_dir, root)
        assert "GH_CONFIG_DIR" not in env_bad and env_bad["PATH"] == BASE_PATH

    # 3. Valid owner ~/.config/gh (0700, 0770, 0771 with private owner group) and ~/.local/bin (0700, 0755).
    valid_home = make_dir(homes / "valid", 0o750)
    cfg = make_dir(valid_home / ".config", 0o700)
    gh = make_dir(cfg / "gh", 0o771)
    local = make_dir(valid_home / ".local", 0o710)
    local_bin = make_dir(local / "bin", 0o700)

    for gh_mode in (0o700, 0o770, 0o771):
        os.chmod(gh, gh_mode)
        for bin_mode in (0o700, 0o755):
            os.chmod(local_bin, bin_mode)
            env = call_env(valid_home, root, port="4319")
            assert env["GH_CONFIG_DIR"] == str(gh), (oct(gh_mode), env)
            assert env["PATH"] == f"{BASE_PATH}:{local_bin}", (oct(bin_mode), env)
            assert env["HTTP_PROXY"] == "http://127.0.0.1:4319", env

    # 4. Private group enforcement on ~/.config/gh when group-writable (0771/0770).
    os.chmod(gh, 0o771)
    os.chmod(local_bin, 0o755)
    # Other member in gr_mem -> rejected for 0771 GH_CONFIG_DIR, while strict 0755 ~/.local/bin still works.
    env = call_env(valid_home, root, gr_mem=("otheruser",))
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == f"{BASE_PATH}:{local_bin}", env

    # Another pwd entry sharing pw_gid -> rejected for 0771 GH_CONFIG_DIR.
    other_pw = pw_entry(homes / "other", entry_uid=uid + 1, entry_gid=gid, name="other")
    env = call_env(valid_home, root, extra_pwd=(other_pw,))
    assert "GH_CONFIG_DIR" not in env, env

    # Different st_gid != pw_gid -> rejected for 0771 GH_CONFIG_DIR.
    env = call_env(valid_home, root, pw_gid=gid + 1)
    assert "GH_CONFIG_DIR" not in env, env

    # Group-writable ~/.local/bin (0770) -> ALWAYS rejected, even with a private owner group.
    os.chmod(gh, 0o771)
    os.chmod(local_bin, 0o770)
    env = call_env(valid_home, root)
    assert env["GH_CONFIG_DIR"] == str(gh), env
    assert env["PATH"] == BASE_PATH, env

    # 5. World-writable targets (0777) -> rejected.
    os.chmod(gh, 0o777)
    os.chmod(local_bin, 0o777)
    env = call_env(valid_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # World-writable ancestor -> rejected even when targets are 0700.
    os.chmod(gh, 0o700)
    os.chmod(local_bin, 0o700)
    os.chmod(cfg, 0o777)
    os.chmod(local, 0o777)
    env = call_env(valid_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env
    os.chmod(cfg, 0o700)
    os.chmod(local, 0o700)

    # 6. Symlinks anywhere on the path -> rejected.
    real_target = make_dir(root / "real_target", 0o700)

    sym_home = make_dir(homes / "sym", 0o750)
    sym_cfg = make_dir(sym_home / ".config", 0o700)
    (sym_cfg / "gh").symlink_to(real_target)
    sym_local = make_dir(sym_home / ".local", 0o700)
    (sym_local / "bin").symlink_to(real_target)
    env = call_env(sym_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # Symlink on intermediate parent (.config / .local) -> rejected.
    sym_mid_home = make_dir(homes / "sym_mid", 0o750)
    real_cfg = make_dir(root / "real_cfg", 0o700)
    make_dir(real_cfg / "gh", 0o700)
    real_local = make_dir(root / "real_local", 0o700)
    make_dir(real_local / "bin", 0o700)
    (sym_mid_home / ".config").symlink_to(real_cfg)
    (sym_mid_home / ".local").symlink_to(real_local)
    env = call_env(sym_mid_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # Symlink on owner_home itself -> rejected.
    sym_owner = homes / "sym_owner"
    sym_owner.symlink_to(valid_home)
    env = call_env(sym_owner, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # 7. Regular files instead of directories -> rejected.
    file_home = make_dir(homes / "files", 0o750)
    f_cfg = make_dir(file_home / ".config", 0o700)
    (f_cfg / "gh").write_text("not a dir")
    f_local = make_dir(file_home / ".local", 0o700)
    (f_local / "bin").write_text("not a dir")
    env = call_env(file_home, root)
    assert "GH_CONFIG_DIR" not in env, env
    assert env["PATH"] == BASE_PATH, env

    # 8. Default root="/" rejects paths under world-writable /tmp.
    if os.stat("/tmp").st_mode & 0o002:
        with tempfile.TemporaryDirectory(prefix="gemini-gh-tmp-", dir="/tmp") as tmp_world:
            w_home = make_dir(Path(tmp_world) / "owner", 0o700)
            w_cfg = make_dir(w_home / ".config", 0o700)
            make_dir(w_cfg / "gh", 0o700)
            w_local = make_dir(w_home / ".local", 0o700)
            make_dir(w_local / "bin", 0o700)
            env = call_env(w_home, Path("/"))
            assert "GH_CONFIG_DIR" not in env, env
            assert env["PATH"] == BASE_PATH, env
`,
    path,
  ]);
});

it("auto-detects session/resume support in the host launcher safely (fail-closed on old launchers)", async () => {
  const repoLauncher = resolve(
    import.meta.dirname,
    "../../../deploy/gemininest/gemininest-working-acp",
  );
  expect(rootWorkingAcpSupportsSessionResume(repoLauncher)).toBe(true);

  const root = await mkdtemp(join(tmpdir(), "gemini-launcher-detect-"));
  try {
    expect(rootWorkingAcpSupportsSessionResume(join(root, "missing"))).toBe(false);

    const oldLauncher = join(root, "old-launcher");
    await writeFile(
      oldLauncher,
      `METHODS = {"initialize", "session/new", "session/load", "session/prompt"}\n` +
        `def acp_frame(raw, port):\n    elif method in ("session/new", "session/load"):\n        pass\n`,
    );
    expect(rootWorkingAcpSupportsSessionResume(oldLauncher)).toBe(false);

    const commentOnlyLauncher = join(root, "comment-only");
    await writeFile(
      commentOnlyLauncher,
      `# Future: support "session/resume"\n` +
        `METHODS = {"initialize", "session/new", "session/load"}\n` +
        `def acp_frame(raw, port):\n    elif method in ("session/new", "session/load"):\n        pass\n`,
    );
    expect(rootWorkingAcpSupportsSessionResume(commentOnlyLauncher)).toBe(false);

    // Updating the file in place invalidates the stat cache and enables resume.
    await writeFile(
      oldLauncher,
      `METHODS = {"initialize", "session/new", "session/load", "session/resume", "session/prompt"}\n` +
        `def acp_frame(raw, port):\n    elif method in ("session/new", "session/load", "session/resume"):\n        pass\n`,
    );
    expect(rootWorkingAcpSupportsSessionResume(oldLauncher)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("the host launcher sets child umask 0022, tracks active_session_id, and safely mirrors brain images", () => {
  const path = resolve(import.meta.dirname, "../../../deploy/gemininest/gemininest-working-acp");
  execFileSync("/usr/bin/python3", [
    "-I",
    "-c",
    `
from contextlib import contextmanager
import inspect
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile
from types import SimpleNamespace

mod = runpy.run_path(sys.argv[1])
parse_acp_frame = mod["parse_acp_frame"]
BrainArtifactSyncer = mod["BrainArtifactSyncer"]
private_app_mount = mod["private_app_mount"]

# 1. Child mount resets umask to 0022 after bind mounts and before PR_SET_NO_NEW_PRIVS.
mount_src = inspect.getsource(private_app_mount)
bind_pos = mount_src.rfind("bind shared subdirectory")
umask_pos = mount_src.find("os.umask(0o022)")
prctl_pos = mount_src.find("PR_SET_NO_NEW_PRIVS")
assert 0 < bind_pos < umask_pos < prctl_pos, (bind_pos, umask_pos, prctl_pos)

# 2. parse_acp_frame extracts active_session_id from session/load, session/resume, and session/prompt.
thread = "00000000-0000-0000-0000-000000000001"
for method in ("session/load", "session/resume"):
    encoded, sid = parse_acp_frame(json.dumps({
        "jsonrpc": "2.0", "id": 1, "method": method,
        "params": {"sessionId": "sess-123", "cwd": "/tmp", "_meta": {"threadId": thread}, "mcpServers": []},
    }), 4314)
    assert sid == "sess-123", (method, sid)
    assert json.loads(encoded)["params"]["sessionId"] == "sess-123"

encoded, sid = parse_acp_frame(json.dumps({
    "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
    "params": {"sessionId": "sess.prompt_42", "prompt": [{"type": "text", "text": "hi"}]},
}), 4314)
assert sid == "sess.prompt_42", sid

for bad_sid in ("..", ".", "../escape", "a/b", "a" * 129, 123):
    _, sid = parse_acp_frame(json.dumps({
        "jsonrpc": "2.0", "id": 3, "method": "session/prompt",
        "params": {"sessionId": bad_sid, "prompt": []},
    }), 4314)
    assert sid is None, (bad_sid, sid)

# 3. BrainArtifactSyncer safely mirrors only regular non-hidden image files under owner context.
uid = os.getuid() if os.getuid() > 0 else 1000
gid = os.getgid() if os.getuid() > 0 else 1000
owner_calls = []

@contextmanager
def fake_owner(target_uid):
    owner_calls.append(target_uid)
    if os.getuid() == 0:
        os.seteuid(target_uid)
        try:
            yield
        finally:
            os.seteuid(0)
    else:
        yield

def fake_getpwuid(req_uid):
    if req_uid != uid:
        raise KeyError(req_uid)
    return SimpleNamespace(pw_name="owner", pw_uid=uid, pw_gid=gid, pw_dir="/home/owner")

def fake_getgrgid(req_gid):
    if req_gid != gid:
        raise KeyError(req_gid)
    return SimpleNamespace(gr_gid=gid, gr_mem=[])

def fake_getpwall():
    return [fake_getpwuid(uid)]

def make_dir(target, mode, *, own_as_owner=True):
    target.mkdir(parents=False, exist_ok=True)
    if os.getuid() == 0:
        os.chown(target, uid if own_as_owner else 0, gid if own_as_owner else 0)
    os.chmod(target, mode)
    return target

with tempfile.TemporaryDirectory(prefix="gemini-brain-sync-", dir="/tmp") as tmp:
    root = Path(tmp).resolve()
    os.chmod(root, 0o755)
    shared_app = make_dir(root / "shared_app", 0o700, own_as_owner=False)
    shared_brain = make_dir(shared_app / "brain", 0o700, own_as_owner=False)
    sess_dir = make_dir(shared_brain / "sess-1", 0o700, own_as_owner=False)
    other_sess_dir = make_dir(shared_brain / "other-sess", 0o700, own_as_owner=False)
    nested_dir = make_dir(sess_dir / "shots", 0o700, own_as_owner=False)
    scratch_dir = make_dir(sess_dir / "scratch", 0o700, own_as_owner=False)
    sys_dir = make_dir(sess_dir / ".system_generated", 0o700, own_as_owner=False)
    upl_dir = make_dir(sess_dir / ".user_uploaded", 0o700, own_as_owner=False)

    (sess_dir / "hero.png").write_bytes(b"png-v1")
    (nested_dir / "detail.webp").write_bytes(b"webp-v1")
    (sess_dir / "notes.md").write_text("not an image")
    (sess_dir / "hero.png.metadata.json").write_text("{}")
    (sess_dir / ".hidden.png").write_bytes(b"hidden")
    (scratch_dir / "temp.png").write_bytes(b"scratch")
    (sys_dir / "internal.png").write_bytes(b"sys")
    (upl_dir / "upload.png").write_bytes(b"upl")
    (other_sess_dir / "untracked.png").write_bytes(b"other")
    outside_secret = root / "secret.png"
    outside_secret.write_bytes(b"secret")
    (sess_dir / "link.png").symlink_to(outside_secret)
    sym_dir_target = make_dir(root / "sym_target", 0o700, own_as_owner=False)
    (sym_dir_target / "escaped.png").write_bytes(b"escaped")
    (sess_dir / "symdir").symlink_to(sym_dir_target)

    # Oversized file (> MAX_BRAIN_IMAGE_BYTES) is skipped; test via patching constant temporarily.
    orig_max = mod["MAX_BRAIN_IMAGE_BYTES"]
    (sess_dir / "huge.jpg").write_bytes(b"x" * 2048)

    owner_parent = make_dir(root / "owner_home", 0o750, own_as_owner=True)
    user_native = make_dir(owner_parent / "native", 0o700, own_as_owner=True)

    syncer = BrainArtifactSyncer(
        shared_app,
        user_native,
        uid,
        owner_context=fake_owner,
        getpwuid=fake_getpwuid,
        getgrgid=fake_getgrgid,
        getpwall=fake_getpwall,
        root=root,
        expected_src_uid=os.getuid(),
    )

    # No active session yet -> no writes and no owner_context transition.
    assert syncer.sync_once() == 0
    assert owner_calls == []

    # Invalid session ID is ignored.
    assert syncer.set_active_session("../bad") is False
    assert syncer.active_session_id is None

    assert syncer.set_active_session("sess-1") is True
    assert syncer.active_session_id == "sess-1"

    # Patch MAX_BRAIN_IMAGE_BYTES in syncer's globals to 1024 to verify size cap without allocating 25MB.
    syncer._collect_dir.__globals__["MAX_BRAIN_IMAGE_BYTES"] = 1024
    try:
        mirrored = syncer.sync_once()
        assert mirrored == 2, mirrored
        assert owner_calls == [uid]

        dst_root = user_native / "gemininest" / "brain" / "sess-1"
        hero_dst = dst_root / "hero.png"
        detail_dst = dst_root / "shots" / "detail.webp"
        assert hero_dst.read_bytes() == b"png-v1"
        assert detail_dst.read_bytes() == b"webp-v1"
        assert stat.S_IMODE(hero_dst.lstat().st_mode) == 0o600
        assert stat.S_IMODE(detail_dst.lstat().st_mode) == 0o600
        assert not (dst_root / "notes.md").exists()
        assert not (dst_root / "hero.png.metadata.json").exists()
        assert not (dst_root / ".hidden.png").exists()
        assert not (dst_root / "scratch").exists()
        assert not (dst_root / ".system_generated").exists()
        assert not (dst_root / ".user_uploaded").exists()
        assert not (dst_root / "link.png").exists()
        assert not (dst_root / "symdir").exists()
        assert not (dst_root / "huge.jpg").exists()
        assert not (user_native / "gemininest" / "brain" / "other-sess").exists()

        # Re-running with unchanged (size, mtime_ns) is a no-op and does not even enter owner_context.
        owner_calls.clear()
        assert syncer.sync_once() == 0
        assert owner_calls == []

        # Modifying hero.png triggers an atomic update.
        (sess_dir / "hero.png").write_bytes(b"png-v2-updated")
        assert syncer.sync_once() == 1
        assert hero_dst.read_bytes() == b"png-v2-updated"
        assert owner_calls == [uid]

        # Replacing destination with a symlink prevents overwrite.
        target_victim = root / "victim.png"
        target_victim.write_bytes(b"untouched")
        hero_dst.unlink()
        hero_dst.symlink_to(target_victim)
        (sess_dir / "hero.png").write_bytes(b"png-v3-attempt")
        assert syncer.sync_once() == 0
        assert target_victim.read_bytes() == b"untouched"
        hero_dst.unlink()

        # World-writable user_native is rejected by validate_owner_dir.
        os.chmod(user_native, 0o777)
        (sess_dir / "fresh.gif").write_bytes(b"gif-data")
        assert syncer.sync_once() == 0
        assert not (dst_root / "fresh.gif").exists()
        os.chmod(user_native, 0o700)
        assert syncer.sync_once() == 2  # fresh.gif + hero.png (unlinked above)
        assert (dst_root / "fresh.gif").read_bytes() == b"gif-data"
    finally:
        syncer._collect_dir.__globals__["MAX_BRAIN_IMAGE_BYTES"] = orig_max
`,
    path,
  ]);
});

it.skipIf(!bwrapSupport().mount)(
  "keeps the real unprivileged bwrap consumer behind the credential lock",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-root-acp-lock-"));
    const lock = join(root, "lock");
    await writeFile(lock, "credential-fixture");
    const held = spawn("/usr/bin/flock", [
      "--close",
      lock,
      process.execPath,
      "-e",
      "console.log('locked'); process.stdin.resume();",
    ]);
    try {
      await once(held.stdout, "data");
      const consumer = spawnNative(
        {
          agyBin: process.execPath,
          credentialLock: lock,
          nativeDir: root,
          isolation: { credential: lock, disableDbus: true },
        },
        [
          "-e",
          `console.log(require("node:fs").readFileSync(${JSON.stringify(join(root, "gemininest", "antigravity-oauth-token"))}, "utf8"))`,
        ],
        process.env,
      );
      try {
        const done = once(consumer, "close");
        let output = "";
        consumer.stdout.on("data", (part) => {
          output += part.toString();
        });
        await expect(
          Promise.race([
            done.then(() => "finished"),
            new Promise((resolveDelay) => setTimeout(() => resolveDelay("blocked"), 150)),
          ]),
        ).resolves.toBe("blocked");
        expect(output).toBe("");
        held.stdin.end();
        await expect(done).resolves.toEqual([0, null]);
        expect(output.trim()).toBe("credential-fixture");
      } finally {
        consumer.kill();
      }
    } finally {
      held.stdin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
);
