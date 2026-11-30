#!/usr/bin/python3
"""Force a synthetic OAuth refresh of a pinned CLI without external network or host HOME."""
import argparse
import json
import os
from pathlib import Path
import select
import shutil
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time

APP = "native/gemininest"
TOKEN = "antigravity-oauth-token"
START = {
    "auth_method": "consumer",
    "token": {
        "access_token": "synthetic-expired",
        "refresh_token": "synthetic-initial",
        "expiry": "2000-01-01T00:00:00Z",
    },
}


def acp_session(command, env, turn=False, cwd="/fixture", owner=None, reload=None):
    identity = {"user": owner, "group": owner, "extra_groups": []} if owner else {}
    session = reload
    with subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, **identity) as child:
        pending = b""
        try:
            commands = [
                (1, "initialize", {"protocolVersion": 1, "clientInfo": {"name": "fixture", "version": "1"}}),
            ]
            workspace = {"cwd": cwd, "mcpServers": []}
            commands.append((2, "session/new", workspace) if not reload else
                            (2, "session/load", dict(workspace, sessionId=reload)))
            transcript = []
            last_updates = []
            for ident, method, params in commands:
                child.stdin.write(json.dumps({
                    "jsonrpc": "2.0", "id": ident, "method": method, "params": params,
                }).encode() + b"\n")
                child.stdin.flush()
                deadline = time.monotonic() + 12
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
                        if update.get("sessionUpdate") == "agent_message_chunk":
                            transcript.append(update.get("content", {}).get("text", ""))
                    if reply.get("id") == ident and "method" not in reply:
                        if "error" in reply:
                            return f"{method}:error:{reply['error'].get('code')}:{reply['error'].get('message', '')[:200]}", session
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
                                return f"session/prompt:missing fixture text:{reply['result'].get('stopReason')}:{last_updates[-3:]}", session
                        matched = True
                        break
                if not matched:
                    return f"{method}:transport closed or timed out", session
            operation = "session/load:ok" if reload else "session/prompt:ok" if turn else "session/new:ok"
            return operation, session
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()


def run_fixture(bound, acp, single_use, turn, guest=None):
    profile = Path("/fixture")
    token = guest["token"] if guest else profile / APP / TOKEN
    log_dir = guest["native"] / "gemininest/log" if guest else profile / APP / "log"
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

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Proxy) as proxy:
        proxy.daemon_threads = True
        relay = threading.Thread(target=proxy.serve_forever, daemon=True)
        relay.start()
        url = f"http://127.0.0.1:{proxy.server_address[1]}"
        env = {
            **os.environ, "HTTP_PROXY": url, "HTTPS_PROXY": url, "http_proxy": url,
            "https_proxy": url, "SSL_CERT_FILE": "/fixture/cert.pem",
            "SSL_CERT_DIR": "/fixture/empty-ca", "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        }
        binary = guest["binary"] if guest else "/agy"
        version = subprocess.run([binary, "--version"], env=env, check=True, text=True, capture_output=True)
        assert version.stdout.strip() == "1.5.9", version.stdout
        if acp:
            cwd, owner = (guest["workspace"], guest["owner"]) if guest else ("/fixture", None)
            if guest:
                command = ["/usr/bin/sudo", "-n", "--", *guest["args"], str(proxy.server_address[1])]
                acp_env = {"PATH": "/usr/bin:/bin", "HOME": "/tmp/untrusted-home", "LANG": "C.UTF-8"}
            else:
                command = [binary, "acp", "--gemini-dir", "/fixture/native",
                           "--app-data-dir", "gemininest", "--disable-telemetry"]
                acp_env = env
            operation, session_id = acp_session(command, acp_env, turn, cwd, owner)
            if operation == "session/prompt:ok":
                operation, _ = acp_session(command, acp_env, cwd=cwd, owner=owner, reload=session_id)
        else:
            result = subprocess.run(
                [binary, "--gemini_dir", "/fixture/native", "--app_data_dir", "gemininest", "models"],
                env=env, capture_output=True, text=True, timeout=35,
            )
            operation = f"models:exit:{result.returncode}"
        proxy.shutdown()
    after = token.stat()
    value = json.loads(token.read_text())["token"]
    rotated = value["refresh_token"] == "synthetic-rotated"
    evidence = {
        "mode": "sudo-launcher" if guest else "file-bind" if bound else "regular-file",
        "cli": version.stdout.strip(),
        "requests": seen,
        "operation": operation,
        "duplicateRefreshDenials": denied,
        "inodeChanged": (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino),
        "modeBefore": oct(before.st_mode & 0o777),
        "modeAfter": oct(after.st_mode & 0o777),
        "persistedRotatedRefresh": rotated,
        "persistedAccess": value.get("access_token") == "synthetic-access",
    }
    print(json.dumps(evidence), flush=True)
    if turn and operation != "session/load:ok":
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
        rotated and evidence["persistedAccess"] and not evidence["inodeChanged"] and
        evidence["modeBefore"] == evidence["modeAfter"] and (not acp or operation == ("session/load:ok" if turn else "session/new:ok"))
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", nargs="?")
    parser.add_argument("--acp", action="store_true", help="probe the actual working ACP entrypoint")
    parser.add_argument("--turn", action="store_true", help="attempt a model turn and native reload")
    parser.add_argument("--single-use", action="store_true", help="invalidate the old token after one exchange")
    parser.add_argument("--inside", choices=("regular", "bound"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.inside:
        return run_fixture(args.inside == "bound", args.acp or args.turn, args.single_use, args.turn)
    cli = Path(args.cli or "/not-present").resolve(strict=True)
    if os.geteuid() == 0:
        raise SystemExit("Run this probe as a non-root user.")
    outcomes = []
    with tempfile.TemporaryDirectory(prefix="gemini-native-oauth-") as tmp:
        root = Path(tmp)
        cert, key = make_ca(root)
        for bound in (False, True):
            profile = root / ("bound" if bound else "regular")
            for name in (APP, "home", "run", "tmp", "empty-ca"):
                (profile / name).mkdir(parents=True)
            shutil.copyfile(__file__, profile / "probe.py")
            shutil.copyfile(cert, profile / "cert.pem")
            shutil.copyfile(key, profile / "key.pem")
            mount_target = profile / APP / TOKEN
            source = profile / "credential" if bound else mount_target
            source.write_text(json.dumps(START))
            source.chmod(0o660)
            mount_target.touch(exist_ok=True)
            base = [
                "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--clearenv",
                "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
                "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
                "--dev", "/dev", "--proc", "/proc", "--bind", str(profile), "/fixture",
                "--ro-bind", str(cli), "/agy", "--symlink", "fixture/tmp", "/tmp",
                "--chdir", "/fixture", "--setenv", "HOME", "/fixture/home",
                "--setenv", "XDG_RUNTIME_DIR", "/fixture/run", "--setenv", "PATH", "/usr/bin:/bin",
                "--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:path=/dev/null",
            ]
            if bound:
                base += ["--bind", str(source), f"/fixture/{APP}/{TOKEN}"]
            outcomes.append(subprocess.run(
                [*base, "--", "/usr/bin/python3", "-I", "/fixture/probe.py",
                 "--inside", "bound" if bound else "regular",
                 *(["--acp"] if args.acp else []), *(["--single-use"] if args.single_use else []),
                 *(["--turn"] if args.turn else [])],
                env={}, timeout=55,
            ).returncode)
    return max(outcomes)


if __name__ == "__main__":
    sys.exit(main())
