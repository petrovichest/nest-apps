#!/usr/bin/python3
"""Force a synthetic OAuth refresh of a pinned CLI without external network or host HOME."""
import argparse
import json
import os
from pathlib import Path
import select
import shutil
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time

APP = "native/gemininest"
TOKEN = "antigravity-oauth-token"
SUPPORTED_VERSIONS = {"1.5.9", "1.5.29"}
START = {
    "auth_method": "consumer",
    "token": {
        "access_token": "synthetic-expired",
        "refresh_token": "synthetic-initial",
        "expiry": "2000-01-01T00:00:00Z",
    },
}


def supports_session_resume(init_result):
    caps = (init_result or {}).get("agentCapabilities") or {}
    session_caps = caps.get("sessionCapabilities") or caps.get("session_capabilities") or {}
    resume = session_caps.get("resume")
    return resume is not None and resume is not False


def acp_session(command, env, turn=False, cwd="/fixture", owner=None, reload=None):
    identity = {"user": owner, "group": owner, "extra_groups": []} if owner else {}
    session = reload
    reopen_method = None
    reopen_updates = []
    with subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, **identity) as child:
        pending = b""
        try:
            commands = [
                (1, "initialize", {"protocolVersion": 1, "clientInfo": {"name": "fixture", "version": "1"}}),
            ]
            workspace = {"cwd": cwd, "mcpServers": []}
            transcript = []
            last_updates = []
            idx = 0
            while idx < len(commands):
                ident, method, params = commands[idx]
                idx += 1
                child.stdin.write(json.dumps({
                    "jsonrpc": "2.0", "id": ident, "method": method, "params": params,
                }).encode() + b"\n")
                child.stdin.flush()
                deadline = time.monotonic() + 15
                matched = False
                while time.monotonic() < deadline:
                    if b"\n" not in pending:
                        ready, _, _ = select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))
                        chunk = os.read(child.stdout.fileno(), 65536) if ready else b""
                        if not chunk:
                            break
                        pending += chunk
                        continue
                    line, pending = pending.split(b"\n", 1)
                    reply = json.loads(line)
                    if reply.get("method") == "session/update":
                        update = reply["params"]["update"]
                        last_updates.append(str(update)[:250])
                        if method in ("session/load", "session/resume"):
                            reopen_updates.append(update.get("sessionUpdate"))
                        if update.get("sessionUpdate") == "agent_message_chunk":
                            transcript.append(update.get("content", {}).get("text", ""))
                    if reply.get("id") == ident and "method" not in reply:
                        if "error" in reply:
                            return (
                                f"{method}:error:{reply['error'].get('code')}:{reply['error'].get('message', '')[:200]}",
                                session,
                                reopen_method,
                                reopen_updates,
                            )
                        if method == "initialize":
                            if not reload:
                                commands.append((2, "session/new", workspace))
                            else:
                                reopen_method = (
                                    "session/resume"
                                    if supports_session_resume(reply.get("result"))
                                    else "session/load"
                                )
                                commands.append((2, reopen_method, dict(workspace, sessionId=reload)))
                        if turn and method == "session/new":
                            session = reply["result"]["sessionId"]
                            commands.append((3, "session/set_model", {
                                "sessionId": session, "modelId": "gemini-2.5-flash",
                            }))
                            commands.append((4, "session/prompt", {
                                "sessionId": session,
                                "prompt": [{"type": "text", "text": "Reply with fixture text."}],
                            }))
                        if method == "session/prompt":
                            if "fixture-model-turn" not in "".join(transcript):
                                return (
                                    f"session/prompt:missing fixture text:{reply['result'].get('stopReason')}:{last_updates[-3:]}",
                                    session,
                                    reopen_method,
                                    reopen_updates,
                                )
                        matched = True
                        break
                if not matched:
                    return f"{method}:transport closed or timed out", session, reopen_method, reopen_updates
            operation = (
                f"{reopen_method}:ok" if reload else "session/prompt:ok" if turn else "session/new:ok"
            )
            return operation, session, reopen_method, reopen_updates
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()


def start_unix_proxy_bridge(sock_path, tcp_port):
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(sock_path))
    server.listen(64)
    server.settimeout(0.2)
    stop = threading.Event()
    sockets = []

    def pipe(src, dst):
        try:
            while data := src.recv(65536):
                dst.sendall(data)
        except OSError:
            pass
        finally:
            for sock in (src, dst):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass

    def accept_loop():
        while not stop.is_set():
            try:
                client, _ = server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                upstream = socket.create_connection(("127.0.0.1", tcp_port), timeout=5)
            except OSError:
                client.close()
                continue
            sockets.extend((client, upstream))
            threading.Thread(target=pipe, args=(client, upstream), daemon=True).start()
            threading.Thread(target=pipe, args=(upstream, client), daemon=True).start()

    thread = threading.Thread(target=accept_loop, daemon=True)
    thread.start()

    def close():
        stop.set()
        try:
            server.close()
        except OSError:
            pass
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
        thread.join(timeout=2)

    return close


def run_fixture(mode, acp, single_use, turn, guest=None, host_bwrap=None):
    profile = Path(host_bwrap["profile"]) if host_bwrap else Path("/fixture")
    token = (
        guest["token"]
        if guest
        else host_bwrap["credential"]
        if host_bwrap
        else profile / "credential"
    )
    native_dir = (
        guest["native"]
        if guest
        else host_bwrap["native"]
        if host_bwrap
        else profile / "native"
    )
    log_dir = native_dir / "gemininest/log"
    before = token.stat()
    seen = []
    exchanges = 0
    denied = 0
    oauth_lock = threading.Lock()
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    cert_dir = guest["certDir"] if guest else profile
    tls.load_cert_chain(cert_dir / "cert.pem", cert_dir / "key.pem")

    class Proxy(socketserver.StreamRequestHandler):
        def handle(self):
            first = self.rfile.readline().decode().split()
            if len(first) != 3 or first[0] != "CONNECT":
                return
            while self.rfile.readline() not in (b"\r\n", b""):
                pass
            host = first[1].split(":")[0]
            self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            self.wfile.flush()
            try:
                with tls.wrap_socket(self.connection, server_side=True) as conn:
                    self.reply(conn, host)
            except (ConnectionError, ssl.SSLError):
                return

        def reply(self, conn, host):
            request = conn.makefile("rb")
            line = request.readline().decode().split()
            if len(line) != 3:
                return
            method, path, _ = line
            path = path.split("?")[0]
            headers = {}
            while (line := request.readline()) not in (b"\r\n", b""):
                key, value = line.decode().split(":", 1)
                headers[key.lower()] = value.strip()
            payload = b""
            if headers.get("transfer-encoding", "").lower() == "chunked":
                while length := int(request.readline().split(b";")[0], 16):
                    payload += request.read(length)
                    request.read(2)
                while request.readline() not in (b"\r\n", b""):
                    pass
            else:
                payload = request.read(int(headers.get("content-length", "0")))
            seen.append((host, method, path))
            if method == "POST" and path.endswith("/token"):
                nonlocal exchanges, denied
                with oauth_lock:
                    if b"synthetic-initial" not in payload:
                        raise AssertionError("request did not use the synthetic refresh token")
                    exchanges += 1
                    if single_use and exchanges > 1:
                        denied += 1
                        result, status = {"error": "invalid_grant"}, "400 Bad Request"
                    else:
                        result = {
                            "access_token": "synthetic-access",
                            "refresh_token": "synthetic-rotated",
                            "token_type": "Bearer",
                            "expires_in": 3600,
                        }
                        status = "200 OK"
            elif "userinfo" in path.lower():
                result = {"email": "fixture@example.test", "id": "synthetic-id", "verified_email": True}
                status = "200 OK"
            elif turn and "loadCodeAssist" in path:
                tier = {"id": "g1-pro-tier", "name": "Fixture", "description": "Synthetic"}
                result, status = {
                    "cloudaicompanionProject": "gemini-fixture",
                    "currentTier": tier, "paidTier": tier, "allowedTiers": [tier],
                }, "200 OK"
            elif turn and "fetchAvailableModels" in path:
                name = "gemini-2.5-flash"
                result, status = {
                    "models": {name: {"displayName": "Fixture Flash", "recommended": True,
                                      "maxTokens": 1000000, "maxOutputTokens": 5000,
                                      "model": "MODEL_GOOGLE_GEMINI_2_5_FLASH",
                                      "apiProvider": "API_PROVIDER_GOOGLE_EVERGREEN"}},
                    "defaultAgentModelId": name,
                    "agentModelSorts": [{"displayName": "Fixture", "groups": [{"modelIds": [name]}]}],
                }, "200 OK"
            elif turn and any(endpoint in path for endpoint in ("listExperiments", "fetchAdminControls",
                                  "fetchUserInfo", "retrieveUserQuotaSummary")):
                result, status = {}, "200 OK"
            elif turn and ("streamGenerateContent" in path or "generateContent" in path):
                result = {"response": {
                    "candidates": [{"index": 0, "finishReason": "STOP", "content": {
                        "role": "model", "parts": [{"text": "fixture-model-turn"}],
                    }}],
                }}
                if "streamGenerateContent" in path:
                    body = b"data: " + json.dumps(result).encode() + b"\n\n"
                    conn.sendall(
                        f"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {len(body)}\r\n"
                        f"Connection: close\r\n\r\n".encode() + body
                    )
                    return
                status = "200 OK"
            else:
                # The probe qualifies credential storage, not the Google model catalog.
                result, status = {"error": {"code": 404, "message": "fixture ends here"}}, "404 Not Found"
            body = json.dumps(result).encode()
            conn.sendall(
                f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body
            )

    reopen_method = None
    reopen_updates = []
    close_bridge = None
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Proxy) as proxy:
        proxy.daemon_threads = True
        relay = threading.Thread(target=proxy.serve_forever, daemon=True)
        relay.start()
        proxy_port = proxy.server_address[1]
        url = f"http://127.0.0.1:{proxy_port}"
        env = {
            **os.environ,
            "HTTP_PROXY": url, "HTTPS_PROXY": url, "http_proxy": url, "https_proxy": url,
            "SSL_CERT_FILE": str(cert_dir / "cert.pem"),
            "SSL_CERT_DIR": str(profile / "empty-ca"),
            "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/dev/null",
        }
        if host_bwrap:
            env.update({
                "HOME": str(profile / "home"),
                "XDG_RUNTIME_DIR": str(profile / "run"),
                "TMPDIR": str(profile / "tmp"),
                "PATH": "/usr/bin:/bin",
            })
            sock_path = profile / "proxy.sock"
            close_bridge = start_unix_proxy_bridge(sock_path, proxy_port)
        binary = guest["binary"] if guest else host_bwrap["binary"] if host_bwrap else "/agy"
        version = subprocess.run([binary, "--version"], env=env, check=True, text=True, capture_output=True)
        cli_version = version.stdout.strip()
        assert cli_version in SUPPORTED_VERSIONS, cli_version

        def build_supervised_command(inner_cmd):
            if host_bwrap:
                return [
                    "/usr/bin/python3", "-I", str(host_bwrap["supervisor"]),
                    "--mode", "bwrap",
                    "--credential", str(token),
                    "--native-dir", str(native_dir),
                    "--hold-lock", "--unshare-net", "--disable-dbus",
                    "--",
                    str(host_bwrap["node"]), str(host_bwrap["proxyRelay"]),
                    str(profile / "proxy.sock"), str(proxy_port),
                    *inner_cmd,
                ]
            return [
                "/usr/bin/python3", "-I", "/fixture/native-oauth-supervisor.py",
                "--mode", "direct",
                "--credential", str(token),
                "--native-dir", str(native_dir),
                "--hold-lock", "--disable-dbus",
                "--",
                *inner_cmd,
            ]

        try:
            if acp:
                cwd, owner = (
                    (guest["workspace"], guest["owner"])
                    if guest
                    else (str(profile), None)
                )
                if guest:
                    command = ["/usr/bin/sudo", "-n", "--", *guest["args"], str(proxy_port)]
                    acp_env = {"PATH": "/usr/bin:/bin", "HOME": "/tmp/untrusted-home", "LANG": "C.UTF-8"}
                else:
                    command = build_supervised_command([
                        binary, "acp", "--gemini-dir", str(native_dir),
                        "--app-data-dir", "gemininest", "--disable-telemetry",
                    ])
                    acp_env = env
                operation, session_id, _, _ = acp_session(command, acp_env, turn, cwd, owner)
                if operation == "session/prompt:ok":
                    operation, _, reopen_method, reopen_updates = acp_session(
                        command, acp_env, cwd=cwd, owner=owner, reload=session_id,
                    )
            else:
                command = build_supervised_command([
                    binary, "--gemini_dir", str(native_dir), "--app_data_dir", "gemininest", "models",
                ])
                result = subprocess.run(
                    command, env=env, capture_output=True, text=True, timeout=35,
                )
                operation = f"models:exit:{result.returncode}"
        finally:
            if close_bridge:
                close_bridge()
            proxy.shutdown()
    after = token.stat()
    value = json.loads(token.read_text())["token"]
    rotated = value["refresh_token"] == "synthetic-rotated"
    expected_reopen = f"{reopen_method}:ok" if reopen_method in ("session/load", "session/resume") else "session/load:ok"
    replay_ok = (reopen_method != "session/resume") or (len(reopen_updates) == 0)
    evidence = {
        "mode": "sudo-launcher" if guest else mode,
        "cli": cli_version,
        "requests": seen,
        "operation": operation,
        "reopenedWith": reopen_method,
        "replayUpdatesOnReopen": len(reopen_updates),
        "duplicateRefreshDenials": denied,
        "inodeChanged": (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino),
        "modeBefore": oct(before.st_mode & 0o777),
        "modeAfter": oct(after.st_mode & 0o777),
        "persistedRotatedRefresh": rotated,
        "persistedAccess": value.get("access_token") == "synthetic-access",
    }
    print(json.dumps(evidence), flush=True)
    if turn and operation != expected_reopen:
        for log in log_dir.glob("*"):
            if not log.is_file():
                continue
            for line in log.read_text(errors="replace").splitlines()[-200:]:
                if any(key in line.lower() for key in ("fetchavailable", "unmarshal", "model configurations", "plan model not", "streamgenerate", "errorreport.go", "invalid")):
                    print(line[:320], flush=True)
    if not any(method == "POST" and path.endswith("/token") for _, method, path in seen):
        print("OAuth endpoint not reached.", file=sys.stderr)
        return 1
    return int(not (
        rotated
        and evidence["persistedAccess"]
        and not evidence["inodeChanged"]
        and evidence["modeBefore"] == evidence["modeAfter"]
        and (denied == 0 or cli_version == "1.5.9")
        and replay_ok
        and (not acp or operation == (expected_reopen if turn else "session/new:ok"))
    ))


def make_ca(root):
    cert, key = root / "cert.pem", root / "key.pem"
    subprocess.run(
        ["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-noenc", "-days", "1",
         "-subj", "/CN=Gemini disposable OAuth fixture",
         "-addext", "subjectAltName=DNS:*.googleapis.com,DNS:accounts.google.com,DNS:*.google.com,DNS:*.antigravity.google",
         "-keyout", str(key), "-out", str(cert)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return cert, key


def find_node():
    for candidate in (
        os.environ.get("NODE_BIN"),
        shutil.which("node"),
        str(Path.home() / ".local/node-v24/bin/node"),
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    raise SystemExit("Could not find node binary for bwrap proxy relay.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", nargs="?")
    parser.add_argument("--acp", action="store_true", help="probe the actual working ACP entrypoint")
    parser.add_argument("--turn", action="store_true", help="attempt a model turn and native reload/resume")
    parser.add_argument("--single-use", action="store_true", help="invalidate the old token after one exchange")
    parser.add_argument("--inside", choices=("copy-sync-direct",), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.inside:
        return run_fixture(args.inside, args.acp or args.turn, args.single_use, args.turn)
    cli = Path(args.cli or "/not-present").resolve(strict=True)
    if os.geteuid() == 0:
        raise SystemExit("Run this probe as a non-root user.")
    repo_root = Path(__file__).resolve().parents[2]
    supervisor = repo_root / "apps/gemini-server/scripts/native-oauth-supervisor.py"
    proxy_relay = repo_root / "apps/gemini-server/scripts/native-proxy.mjs"
    if not supervisor.is_file() or not proxy_relay.is_file():
        raise SystemExit("Missing apps/gemini-server/scripts/native-oauth-supervisor.py or native-proxy.mjs")
    node_bin = find_node()
    outcomes = []
    with tempfile.TemporaryDirectory(prefix="gemini-native-oauth-") as tmp:
        root = Path(tmp)
        cert, key = make_ca(root)

        # 1. Non-bwrap direct copy+sync inside a fully unshared network/FS sandbox.
        direct_profile = root / "direct"
        for name in (APP, "home", "run", "tmp", "empty-ca"):
            (direct_profile / name).mkdir(parents=True)
        shutil.copyfile(__file__, direct_profile / "probe.py")
        shutil.copyfile(supervisor, direct_profile / "native-oauth-supervisor.py")
        shutil.copyfile(cert, direct_profile / "cert.pem")
        shutil.copyfile(key, direct_profile / "key.pem")
        direct_cred = direct_profile / "credential"
        direct_cred.write_text(json.dumps(START))
        direct_cred.chmod(0o660)
        base = [
            "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--clearenv",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
            "--dev", "/dev", "--proc", "/proc", "--bind", str(direct_profile), "/fixture",
            "--ro-bind", str(cli), "/agy", "--symlink", "fixture/tmp", "/tmp",
            "--chdir", "/fixture", "--setenv", "HOME", "/fixture/home",
            "--setenv", "XDG_RUNTIME_DIR", "/fixture/run", "--setenv", "TMPDIR", "/fixture/tmp",
            "--setenv", "PATH", "/usr/bin:/bin",
            "--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:path=/dev/null",
        ]
        outcomes.append(subprocess.run(
            [*base, "--", "/usr/bin/python3", "-I", "/fixture/probe.py",
             "--inside", "copy-sync-direct",
             *(["--acp"] if args.acp else []), *(["--single-use"] if args.single_use else []),
             *(["--turn"] if args.turn else [])],
            env={}, timeout=65,
        ).returncode)

        # 2. Production bwrap + copy+sync + --unshare-net Unix-socket relay.
        bwrap_profile = root / "bwrap"
        for name in (APP, "home", "run", "tmp", "empty-ca"):
            (bwrap_profile / name).mkdir(parents=True)
        shutil.copyfile(cert, bwrap_profile / "cert.pem")
        shutil.copyfile(key, bwrap_profile / "key.pem")
        bwrap_cred = bwrap_profile / "credential"
        bwrap_cred.write_text(json.dumps(START))
        bwrap_cred.chmod(0o660)
        outcomes.append(run_fixture(
            "copy-sync-bwrap",
            args.acp or args.turn,
            args.single_use,
            args.turn,
            host_bwrap={
                "profile": bwrap_profile,
                "credential": bwrap_cred,
                "native": bwrap_profile / "native",
                "binary": str(cli),
                "supervisor": supervisor,
                "proxyRelay": proxy_relay,
                "node": node_bin,
            },
        ))
    return max(outcomes)


if __name__ == "__main__":
    sys.exit(main())
