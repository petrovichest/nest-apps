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
      expect(
        frames.find((frame) => frame.method === "session/prompt").params.prompt[0].text,
      ).toContain(root);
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
