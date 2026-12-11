#!/usr/bin/python3
"""Disposable Linux VM acceptance of the real GeminiNest host launcher."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import select
import shutil
import subprocess
import sys
import tempfile
import time

ACCOUNT = "00000000-0000-0000-0000-000000000001"
ACCOUNT_B = "00000000-0000-0000-0000-000000000002"
GEN_A = "00000000-0000-0000-0000-000000000003"
GEN_B = "00000000-0000-0000-0000-000000000004"
GEN_NEXT = "00000000-0000-0000-0000-000000000005"
SETTINGS = Path("/etc/gemininest-root.json")
OWNER = "gemini-acp-fixture"
STATE = Path("/var/lib/gemininest-root")
HELPER = Path("/usr/local/libexec/gemininest-working-acp")
BIN_DIR = HELPER.with_name("gemininest-root")
RULE = Path("/etc/sudoers.d/gemini-acp-fixture")
SYSTEM_UNIT = Path("/run/systemd/system/gemini-acp-fixture.service")
USER_UNIT = Path("/etc/systemd/user/gemini-acp-fixture-user.service")
UNIT = "[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/true\n"
FIXTURE = r'''#!/usr/bin/python3 -I
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

state = Path("/var/lib/gemininest-root")
app = state / "native/gemininest"
owner = "gemini-acp-fixture"
for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method == "initialize":
        result = {"uid": os.geteuid(), "home": os.environ["HOME"], "protocolVersion": 1,
                  "userNamespace": os.readlink("/proc/self/ns/user"),
                  "agentCapabilities": {"loadSession": True, "sessionCapabilities": {"resume": {}, "load": {}}}}
    elif method in ("session/new", "session/load", "session/resume"):
        result = req["params"]
    elif method == "session/prompt":
        assert os.geteuid() == 0
        assert (state / "private").read_text() == "root-only"
        (state / "private").write_text("root-updated")
        subprocess.run(["systemctl", "start", "gemini-acp-fixture.service"], check=True)
        user_command = subprocess.run(
            ["systemctl", "--user", f"--machine={owner}@.host",
             "start", "gemini-acp-fixture-user.service"], capture_output=True, text=True)
        user_route = "machine"
        if user_command.returncode:
            uid = subprocess.check_output(["id", "-u", owner], text=True).strip()
            user_command = subprocess.run(
                ["systemd-run", "--quiet", "--wait", "--pipe", f"--uid={owner}",
                 f"--setenv=XDG_RUNTIME_DIR=/run/user/{uid}",
                 f"--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus",
                 "systemctl", "--user", "start", "gemini-acp-fixture-user.service"],
                capture_output=True, text=True)
            user_route = "systemd-run"
        token = app / "antigravity-oauth-token"
        assert not token.is_symlink()
        rotated_payload = json.dumps({
            "auth_method": "consumer",
            "token": {"access_token": "synthetic-access", "refresh_token": "synthetic-rotated"},
        })
        # Exercise atomic rename (antigravity 1.5.29+) — must succeed without EBUSY.
        with tempfile.NamedTemporaryFile(dir=app, delete=False) as candidate:
            candidate.write(rotated_payload.encode())
            candidate_path = candidate.name
        os.replace(candidate_path, token)
        # Verify shared conversation_summaries.db symlink and shared brain mount.
        assert (app / "conversation_summaries.db").is_symlink()
        (app / "brain" / "fixture-marker").write_text("shared-brain-ok")
        descendant = subprocess.Popen(
            [sys.executable, "-c", "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); print('ready',flush=True); time.sleep(600)"],
            stdout=subprocess.PIPE, text=True,
        )
        assert descendant.stdout.readline().strip() == "ready"
        result = {"pid": descendant.pid, "renameOk": True,
                  "userRoute": user_route, "userStatus": user_command.returncode,
                  "userError": user_command.stderr.strip()}
    else:
        raise AssertionError("Unexpected ACP method")
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}), flush=True)
'''


def run(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


def owner_userctl(uid, *args):
    return run(
        "runuser", "-u", OWNER, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{uid}",
        f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus", "systemctl", "--user", *args,
    )


def rpc(child, ident, method, params):
    child.stdin.write(json.dumps({
        "jsonrpc": "2.0", "id": ident, "method": method, "params": params,
    }) + "\n")
    child.stdin.flush()
    if not select.select([child.stdout], [], [], 30)[0]:
        raise TimeoutError(method)
    line = child.stdout.readline()
    if not line:
        raise RuntimeError(f"{method}: launcher exited ({child.poll()})")
    reply = json.loads(line)
    assert reply["id"] == ident, reply
    return reply["result"]


def alive(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().split(") ", 1)[1][0] != "Z"
    except FileNotFoundError:
        return False


def main():
    if os.getenv("GEMININEST_DISPOSABLE_VM") != "1" or os.geteuid() != 0:
        sys.exit("Run as root only in a disposable VM with GEMININEST_DISPOSABLE_VM=1.")
    run("systemd-detect-virt", "--vm", "--quiet")
    assert Path("/proc/1/comm").read_text().strip() == "systemd"
    for item in (STATE, HELPER, BIN_DIR, RULE, SETTINGS, SYSTEM_UNIT, USER_UNIT, Path("/home") / OWNER):
        assert not item.exists() and not item.is_symlink(), item
    for command in ("sudo", "visudo", "bwrap", "runuser", "useradd", "flock", "loginctl"):
        assert shutil.which(command), command
    launcher = Path(__file__).with_name("gemininest-working-acp")
    run("useradd", "--create-home", "--user-group", "--shell", "/bin/sh", OWNER)
    uid = run("id", "-u", OWNER, capture_output=True).stdout.strip()
    child = None
    try:
        home = Path("/home") / OWNER
        config = home / "gemini"
        native = home / "native"
        run("install", "-d", "-m", "0700", str(STATE / "home/tmp"), str(STATE / "native/gemininest"), str(STATE / "workspace"))
        run("install", "-D", "-m", "0755", str(launcher), str(HELPER))
        BIN_DIR.mkdir(mode=0o755)
        (BIN_DIR / "agy").write_text(FIXTURE)
        (BIN_DIR / "agy").chmod(0o755)
        SETTINGS.write_text(json.dumps({"uid": int(uid), "configDir": str(config),
                                        "nativeDir": str(native), "gatewayPort": 4314}))
        ordinary = ("runuser", "-u", OWNER, "--")
        run(*ordinary, "mkdir", "-p", "-m", "0700",
            str(config / "accounts" / ACCOUNT), str(config / "accounts" / ACCOUNT_B))

        def owned_write(path, value):
            run(*ordinary, "/usr/bin/python3", "-c",
                "import os,sys; from pathlib import Path; os.umask(0o077); Path(sys.argv[1]).write_text(sys.argv[2])",
                str(path), value)

        def credential(account, generation):
            return config / "accounts" / account / generation

        def registry(generation=GEN_A):
            owned_write(config / "accounts.json", json.dumps({
                "version": 1, "accounts": [
                    {"id": ACCOUNT, "credentialPath": str(credential(ACCOUNT, generation)), "authenticated": True},
                    {"id": ACCOUNT_B, "credentialPath": str(credential(ACCOUNT_B, GEN_B)), "authenticated": True},
                ],
            }))

        def launcher_args(account, generation, identity=None):
            info = identity or credential(account, generation).stat()
            return (str(HELPER), account, generation, str(info.st_dev), str(info.st_ino), "0")

        for account, generation in ((ACCOUNT, GEN_A), (ACCOUNT_B, GEN_B), (ACCOUNT, GEN_NEXT)):
            owned_write(credential(account, generation), "synthetic-original")
        registry()
        private = STATE / "private"
        private.write_text("root-only")
        private.chmod(0o600)
        SYSTEM_UNIT.write_text(UNIT)
        USER_UNIT.write_text(UNIT)
        RULE.write_text(f"{OWNER} ALL=(root) NOPASSWD: NOSETENV: {HELPER}\n")
        RULE.chmod(0o440)
        run("visudo", "-c", "-f", str(RULE))
        run("systemctl", "daemon-reload")
        run("loginctl", "enable-linger", OWNER)
        run("systemctl", "start", f"user@{uid}.service")
        owner_userctl(uid, "daemon-reload")
        assert subprocess.run((*ordinary, "test", "-r", str(private))).returncode != 0
        denial = subprocess.run((*ordinary, "sudo", "-n", "--", "/usr/bin/id"),
                                capture_output=True, text=True)
        assert denial.returncode != 0
        def rejected(*args):
            result = subprocess.run((*ordinary, "sudo", "-n", "--", *args),
                                    input="", capture_output=True, text=True, timeout=10)
            assert result.returncode != 0 and "rejected" in result.stderr, result

        rejected(str(HELPER), "../unknown", GEN_A, "0", "0", "0")
        old_args = launcher_args(ACCOUNT, GEN_A)
        registry(GEN_NEXT)
        rejected(*old_args)
        current_path = credential(ACCOUNT, GEN_NEXT)
        os.link(current_path, current_path.with_suffix(".hardlink"))
        rejected(*launcher_args(ACCOUNT, GEN_NEXT))
        current_path.with_suffix(".hardlink").unlink()
        remembered = launcher_args(ACCOUNT, GEN_NEXT)
        current_path.rename(current_path.with_suffix(".bak"))
        current_path.symlink_to(current_path.with_suffix(".bak"))
        rejected(*remembered)
        current_path.unlink()
        owned_write(current_path, "synthetic-original")
        rejected(*remembered)
        os.chown(current_path, 0, 0)
        rejected(*launcher_args(ACCOUNT, GEN_NEXT))
        os.chown(current_path, int(uid), -1)
        print("PASS: unsafe path, old generation, inode replacement, symlink, hardlink, UID", flush=True)
        for stop, account, generation in (("eof", ACCOUNT, GEN_NEXT), ("signal", ACCOUNT_B, GEN_B)):
            private.write_text("root-only")
            cred_path = credential(account, generation)
            before_stat = cred_path.stat()
            child = subprocess.Popen(
                ("/usr/bin/sudo", "-n", "--", *launcher_args(account, generation)),
                user=OWNER, group=OWNER, extra_groups=[], cwd="/tmp",
                env={"PATH": "/usr/bin:/bin", "HOME": "/tmp/untrusted-home", "LANG": "C.UTF-8"},
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
            assert rpc(child, 1, "initialize", {}) == {
                "uid": 0, "home": str(STATE / "home"), "protocolVersion": 1,
                "userNamespace": os.readlink("/proc/1/ns/user"),
                "agentCapabilities": {"loadSession": True, "sessionCapabilities": {"resume": {}, "load": {}}},
            }
            assert rpc(child, 2, "session/new", {
                "cwd": "/tmp/untrusted", "mcpServers": [],
            }) == {"cwd": str(STATE / "workspace"), "mcpServers": []}
            assert rpc(child, 3, "session/resume", {
                "sessionId": "native-fixture-1", "cwd": "/tmp/untrusted", "mcpServers": [],
            }) == {"sessionId": "native-fixture-1", "cwd": str(STATE / "workspace"), "mcpServers": []}
            result = rpc(child, 4, "session/prompt", {})
            assert private.read_text() == "root-updated"
            run("systemctl", "is-active", "--quiet", SYSTEM_UNIT.name)
            assert result["renameOk"] is True, result
            assert (STATE / "native/gemininest/brain/fixture-marker").read_text() == "shared-brain-ok"
            # Wait briefly for periodic in-place sync while the worker is still running.
            sync_deadline = time.monotonic() + 3
            while time.monotonic() < sync_deadline:
                written = run(*ordinary, "cat", str(cred_path), capture_output=True)
                if "synthetic-rotated" in written.stdout:
                    break
                time.sleep(0.05)
            assert json.loads(written.stdout)["token"]["refresh_token"] == "synthetic-rotated"
            ordinary_bwrap = run(*ordinary, "/usr/bin/bwrap", "--bind", "/", "/",
                                 "--proc", "/proc", "--", "/usr/bin/cat",
                                 str(cred_path), capture_output=True)
            assert json.loads(ordinary_bwrap.stdout)["token"]["refresh_token"] == "synthetic-rotated"
            blocked = subprocess.run((*ordinary, "flock", "-n", str(cred_path), "/bin/true"))
            assert blocked.returncode == 1
            descendant = result["pid"]
            assert alive(descendant)
            if stop == "eof":
                child.stdin.close()
            else:
                child.terminate()
            child.wait(timeout=15)
            child.stdin.close()
            child.stdout.close()
            deadline = time.monotonic() + 5
            while alive(descendant) and time.monotonic() < deadline:
                time.sleep(0.05)
            assert not alive(descendant), f"ACP descendant survived {stop}"
            after_stat = cred_path.stat()
            assert (before_stat.st_dev, before_stat.st_ino) == (after_stat.st_dev, after_stat.st_ino)
            assert (before_stat.st_mode & 0o777) == (after_stat.st_mode & 0o777)
            assert not list((STATE / "home/tmp").glob("acp-oauth-*"))
            run(*ordinary, "flock", "-n", str(cred_path), "/bin/true")
            assert result["userStatus"] == 0, result["userError"]
            owner_userctl(uid, "is-active", "--quiet", USER_UNIT.name)
            print(f"PASS: {stop}, host user namespace, user unit via {result['userRoute']}", flush=True)
        print("PASS: sudo host UID 0, ordinary bwrap, system/user units, copy+sync rename/inode, session/resume, EOF, SIGTERM and lock")
        if len(sys.argv) == 3 and sys.argv[1] == "--cli":
            vendor = Path(sys.argv[2])
            with vendor.open("rb") as binary:
                digest = hashlib.file_digest(binary, "sha256").hexdigest()
            assert digest in {
                "39816d49d5ab92229952987225c23ea3fed7580699dcb4a444e0388e0ac1ce43",  # 1.5.9
                "1cb441ddb6f4dd38e8c3a1e1bf1e11b9509da7a2deac5d1e9bba9de27111a608",  # 1.5.29
            }, digest
            run("install", "-m", "0755", str(vendor), str(BIN_DIR / "agy"))
            probe = runpy.run_path(str(Path(__file__).with_name("qualify-antigravity-oauth.py")))
            credential_file = credential(ACCOUNT, GEN_NEXT)
            owned_write(credential_file, json.dumps(probe["START"]))
            system_ca = Path("/etc/ssl/certs/ca-certificates.crt")
            original_ca = system_ca.read_bytes()
            with tempfile.TemporaryDirectory(prefix="gemini-test-ca-") as folder:
                cert_dir = Path(folder)
                cert, _ = probe["make_ca"](cert_dir)
                try:
                    system_ca.write_bytes(original_ca + b"\n" + cert.read_bytes())
                    code = probe["run_fixture"]("sudo-launcher", True, True, True, guest={
                        "token": credential_file, "binary": str(BIN_DIR / "agy"),
                        "workspace": str(STATE / "workspace"), "native": STATE / "native",
                        "owner": OWNER, "args": launcher_args(ACCOUNT, GEN_NEXT)[:-1],
                        "certDir": cert_dir,
                    })
                    assert code == 0, "real launcher model turn or history reload/resume failed"
                finally:
                    system_ca.write_bytes(original_ca)
    finally:
        if child and child.poll() is None:
            child.stdin.close()
            try:
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        subprocess.run(["loginctl", "disable-linger", OWNER])
        subprocess.run(["systemctl", "stop", f"user@{uid}.service", SYSTEM_UNIT.name])
        for path in (RULE, HELPER, SETTINGS, SYSTEM_UNIT, USER_UNIT):
            path.unlink(missing_ok=True)
        for path in (BIN_DIR, STATE):
            if path.is_dir():
                shutil.rmtree(path)
        subprocess.run(["systemctl", "daemon-reload"])
        subprocess.run(["userdel", "--remove", OWNER])


if __name__ == "__main__":
    main()
