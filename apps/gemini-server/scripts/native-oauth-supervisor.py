#!/usr/bin/python3 -I
"""Isolate antigravity-oauth-token via copy+sync under flock for bwrap and direct modes."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time

TOKEN_NAME = "antigravity-oauth-token"
SUMMARY_DB = "conversation_summaries.db"
INSTALL_ID = "installation_id"
PRIVATE_COPY_FILES = ("jetski_state.pbtxt", "jetbox_summaries_proto.pb")
SHARED_SUBDIRS = (
    "annotations",
    "bin",
    "brain",
    "builtin",
    "cache",
    "conversations",
    "crashes",
    "implicit",
    "log",
    "mcp",
)
MAX_TOKEN_BYTES = 1024 * 1024
MAX_COPY_BYTES = 64 * 1024 * 1024
SYNC_INTERVAL_S = 0.25
LOCK_TIMEOUT_S = 10.0


def acquire_lock(fd):
    deadline = time.monotonic() + LOCK_TIMEOUT_S
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


def valid_oauth_payload(raw):
    if not raw or len(raw) > MAX_TOKEN_BYTES:
        return False
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(parsed, dict):
        return False
    token = parsed.get("token")
    if not isinstance(token, dict) or not token:
        return False
    return any(
        isinstance(token.get(key), str) and bool(token[key].strip())
        for key in ("refresh_token", "access_token")
    )


def read_regular_file(path, max_bytes):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                return None
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def read_fd_all(fd, max_bytes):
    os.lseek(fd, 0, os.SEEK_SET)
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError("credential file is too large")
        chunks.append(chunk)
    return b"".join(chunks)


def write_new_private_file(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        view = memoryview(data)
        written = 0
        while written < len(data):
            count = os.write(fd, view[written:])
            if count <= 0:
                raise OSError("short write creating private file")
            written += count
    finally:
        os.close(fd)


def write_in_place(fd, data):
    os.lseek(fd, 0, os.SEEK_SET)
    view = memoryview(data)
    written = 0
    while written < len(data):
        count = os.write(fd, view[written:])
        if count <= 0:
            raise OSError("short write syncing OAuth credential")
        written += count
    os.ftruncate(fd, len(data))
    os.fsync(fd)


class CredentialSyncer:
    def __init__(self, canonical_fd, private_token, initial_bytes, hold_lock):
        self.canonical_fd = canonical_fd
        self.private_token = private_token
        self.last_synced = initial_bytes
        self.hold_lock = hold_lock
        self.last_stat = self._stat_sig()
        self.lock = threading.Lock()
        self.stop_event = threading.Event()

    def _stat_sig(self):
        try:
            info = os.lstat(self.private_token)
        except OSError:
            return None
        if not stat.S_ISREG(info.st_mode):
            return None
        return (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size)

    def sync_once(self, force=False):
        with self.lock:
            sig = self._stat_sig()
            if sig is None:
                return False
            if not force and sig == self.last_stat:
                return False
            raw = read_regular_file(self.private_token, MAX_TOKEN_BYTES)
            if raw is None:
                return False
            if raw == self.last_synced:
                self.last_stat = sig
                return False
            if not valid_oauth_payload(raw):
                return False
            if not self.hold_lock:
                acquire_lock(self.canonical_fd)
            try:
                write_in_place(self.canonical_fd, raw)
            finally:
                if not self.hold_lock:
                    fcntl.flock(self.canonical_fd, fcntl.LOCK_UN)
            self.last_synced = raw
            self.last_stat = sig
            return True

    def run_loop(self):
        while not self.stop_event.wait(SYNC_INTERVAL_S):
            try:
                self.sync_once(force=False)
            except OSError:
                pass


def verify_registry(registry_path, account_id, saved_path_json):
    with open(registry_path, "rb") as handle:
        registry = json.load(handle)
    expected_path = json.loads(saved_path_json)
    accounts = registry.get("accounts", [])
    if not any(
        entry.get("id") == account_id
        and entry.get("authenticated") is True
        and entry.get("credentialPath") == expected_path
        for entry in accounts
    ):
        raise ValueError("stale or inactive Gemini account registry entry")


def prepare_private_dir(shared_native, initial_token, mode):
    shared_app = shared_native / "gemininest"
    shared_app.mkdir(parents=True, exist_ok=True)
    for name in SHARED_SUBDIRS:
        (shared_app / name).mkdir(mode=0o700, exist_ok=True)
    summary_db = shared_app / SUMMARY_DB
    db_fd = os.open(summary_db, os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(db_fd).st_mode):
            raise ValueError("invalid conversation summary database")
    finally:
        os.close(db_fd)

    priv_root = Path(tempfile.mkdtemp(prefix="gemininest-oauth-"))
    try:
        os.chmod(priv_root, 0o700)
        priv_app = priv_root / "gemininest"
        priv_app.mkdir(mode=0o700)
        priv_shared = None
        mount_subdirs = []

        if mode == "bwrap":
            priv_shared = priv_root / "shared"
            priv_shared.mkdir(mode=0o700)
            for entry in sorted(shared_app.iterdir()):
                try:
                    info = entry.lstat()
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    (priv_app / entry.name).mkdir(mode=0o700)
                    mount_subdirs.append(entry.name)
            os.symlink(priv_shared / SUMMARY_DB, priv_app / SUMMARY_DB)
            install_id = shared_app / INSTALL_ID
            try:
                if stat.S_ISREG(install_id.lstat().st_mode):
                    os.symlink(priv_shared / INSTALL_ID, priv_app / INSTALL_ID)
            except FileNotFoundError:
                pass
        else:
            shared_config = shared_native / "config"
            shared_config.mkdir(mode=0o700, exist_ok=True)
            os.symlink(shared_config, priv_root / "config")
            for entry in sorted(shared_app.iterdir()):
                try:
                    info = entry.lstat()
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    os.symlink(entry, priv_app / entry.name)
            os.symlink(summary_db, priv_app / SUMMARY_DB)
            install_id = shared_app / INSTALL_ID
            try:
                if stat.S_ISREG(install_id.lstat().st_mode):
                    os.symlink(install_id, priv_app / INSTALL_ID)
            except FileNotFoundError:
                pass

        for name in PRIVATE_COPY_FILES:
            source = shared_app / name
            payload = read_regular_file(source, MAX_COPY_BYTES)
            if payload is not None:
                write_new_private_file(priv_app / name, payload)
        write_new_private_file(priv_app / TOKEN_NAME, initial_token)
        return priv_root, priv_app, priv_shared, mount_subdirs, shared_app
    except BaseException:
        shutil.rmtree(priv_root, ignore_errors=True)
        raise


def persist_installation_id(priv_app, shared_app):
    target = shared_app / INSTALL_ID
    source = priv_app / INSTALL_ID
    try:
        if source.is_symlink() or target.exists() or target.is_symlink():
            return
        data = read_regular_file(source, 256)
        if not data:
            return
        write_new_private_file(target, data)
    except OSError:
        pass


def parse_args(argv):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--mode", choices=("bwrap", "direct"), required=True)
    parser.add_argument("--credential", required=True)
    parser.add_argument("--native-dir", required=True)
    parser.add_argument("--hold-lock", action="store_true")
    parser.add_argument("--unshare-net", action="store_true")
    parser.add_argument("--disable-dbus", action="store_true")
    parser.add_argument("--registry-path", default="")
    parser.add_argument("--account-id", default="")
    parser.add_argument("--saved-path-json", default="null")
    if "--" not in argv:
        raise ValueError("missing child command separator")
    sep = argv.index("--")
    parsed = parser.parse_args(argv[:sep])
    child_cmd = argv[sep + 1:]
    if not child_cmd:
        raise ValueError("missing child command")
    return parsed, child_cmd


def main(argv):
    os.umask(0o077)
    args, child_cmd = parse_args(argv)
    credential_path = Path(args.credential)
    shared_native = Path(args.native_dir)

    fd = os.open(credential_path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    priv_root = None
    sync_thread = None
    syncer = None
    child = None
    signaled = 0
    try:
        fd_info = os.fstat(fd)
        if not stat.S_ISREG(fd_info.st_mode):
            raise ValueError("credential path is not a regular file")
        acquire_lock(fd)
        try:
            path_info = os.lstat(credential_path)
            if (path_info.st_dev, path_info.st_ino) != (fd_info.st_dev, fd_info.st_ino):
                raise ValueError("credential file was replaced while waiting for lock")
            if args.registry_path:
                verify_registry(args.registry_path, args.account_id, args.saved_path_json)
            initial_token = read_fd_all(fd, MAX_TOKEN_BYTES)
        finally:
            if not args.hold_lock:
                fcntl.flock(fd, fcntl.LOCK_UN)

        priv_root, priv_app, priv_shared, mount_subdirs, shared_app = prepare_private_dir(
            shared_native, initial_token, args.mode,
        )
        syncer = CredentialSyncer(fd, priv_app / TOKEN_NAME, initial_token, args.hold_lock)

        child_env = os.environ.copy()
        if args.mode == "bwrap":
            run_cmd = ["/usr/bin/bwrap"]
            if args.unshare_net:
                run_cmd.append("--unshare-net")
            run_cmd.extend([
                "--die-with-parent",
                "--bind", "/", "/",
                "--proc", "/proc",
                "--dev", "/dev",
                "--bind", str(shared_app), str(priv_shared),
                "--bind", str(priv_app), str(shared_app),
            ])
            for name in mount_subdirs:
                run_cmd.extend(["--bind", str(shared_app / name), str(shared_app / name)])
            if args.disable_dbus:
                run_cmd.extend(["--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:path=/dev/null"])
            run_cmd.append("--")
            run_cmd.extend(child_cmd)
        else:
            native_str = str(shared_native)
            priv_str = str(priv_root)
            run_cmd = [priv_str if part == native_str else part for part in child_cmd]
            if args.disable_dbus:
                child_env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/dev/null"

        def on_signal(signum, _frame):
            nonlocal signaled
            if not signaled:
                signaled = signum
                if child is not None and child.poll() is None:
                    try:
                        child.terminate()
                    except OSError:
                        pass
                    def force_kill():
                        if child is not None and child.poll() is None:
                            try:
                                child.kill()
                            except OSError:
                                pass
                    timer = threading.Timer(1.0, force_kill)
                    timer.daemon = True
                    timer.start()

        signal.signal(signal.SIGTERM, on_signal)
        signal.signal(signal.SIGINT, on_signal)

        child = subprocess.Popen(run_cmd, env=child_env)
        sync_thread = threading.Thread(target=syncer.run_loop, daemon=True)
        sync_thread.start()
        returncode = child.wait()
        if signaled:
            return 128 + signaled
        return returncode if returncode >= 0 else 128 - returncode
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if child is not None and child.poll() is None:
            try:
                child.terminate()
                child.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    child.kill()
                    child.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    pass
        if syncer is not None:
            syncer.stop_event.set()
            if sync_thread is not None:
                sync_thread.join(timeout=2)
            try:
                syncer.sync_once(force=True)
            except OSError:
                pass
        if priv_root is not None:
            persist_installation_id(priv_root / "gemininest", shared_native / "gemininest")
            shutil.rmtree(priv_root, ignore_errors=True)
        try:
            os.close(fd)
        except OSError:
            pass


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as error:
        sys.stderr.write(f"GeminiNest native OAuth supervisor failed: {error}\n")
        sys.exit(1)
