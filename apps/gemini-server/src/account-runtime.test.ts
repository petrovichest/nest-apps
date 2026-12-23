import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_RUNTIME_PROTOCOL_VERSION,
  accountRuntimeSocketPath,
  accountRuntimeUnitName,
  daemonRuntimeStatePath,
  readPrivateJson,
  stateDirHash,
  type AccountRuntimeState,
  type DaemonRuntimeState,
} from "./account-runtime-protocol";
import {
  AccountRuntimeManager,
  DetachedAccountRuntimeLauncher,
  RemoteAcpClient,
} from "./account-runtime";
import { buildApp } from "./app";
import { AppManager } from "./app-management";
import { paths, type Config } from "./config";
import { Engine, type EngineOptions } from "./engine";
import { createGateway } from "./gateway";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

const CONTROLLABLE_AGENT_SOURCE = `#!${process.execPath}
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  process.stdout.write("1.5.29-seamless-fixture\\n");
  process.exit(0);
}

const ctrlDir = process.env.SEAMLESS_CTRL_DIR || "";
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const waitForFile = (name, cb) => {
  const full = join(ctrlDir, name);
  const poll = () => {
    if (existsSync(full)) {
      cb();
      return;
    }
    setTimeout(poll, 15);
  };
  poll();
};

const sessions = new Set();
const pending = new Map();
const options = [
  {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "gemini-fixture",
    type: "select",
    options: [{ value: "gemini-fixture", name: "Gemini Fixture" }],
  },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "seamless-fixture", version: "1.5.29" },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
    return;
  }
  if (method === "session/new" || method === "session/load") {
    const sessionId = params.sessionId || randomUUID();
    sessions.add(sessionId);
    send({ id, result: { sessionId, configOptions: options } });
    return;
  }
  if (method === "session/set_config_option") {
    send({ id, result: { configOptions: options } });
    return;
  }
  if (method === "session/prompt") {
    if (!sessions.has(params.sessionId)) {
      send({ id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    const text = params.prompt?.[0]?.text ?? "";
    const hintText = params.prompt?.[1]?.text ?? "";
    const emitChunk = (chunk) =>
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunk },
          },
        },
      });

    if (text.includes("stream-restart")) {
      emitChunk("Before-restart ");
      if (ctrlDir) writeFileSync(join(ctrlDir, "before-sent"), "1");
      waitForFile("send-offline", () => {
        emitChunk("During-offline ");
        if (ctrlDir) writeFileSync(join(ctrlDir, "offline-sent"), "1");
        waitForFile("finish", () => {
          emitChunk("After-reattach.");
          send({ id, result: { stopReason: "end_turn" } });
        });
      });
      return;
    }

    if (text.includes("complete-while-offline")) {
      emitChunk("Part1 ");
      if (ctrlDir) writeFileSync(join(ctrlDir, "started"), "1");
      waitForFile("complete-now", () => {
        emitChunk("Part2-offline.");
        send({ id, result: { stopReason: "end_turn" } });
        if (ctrlDir) writeFileSync(join(ctrlDir, "completed"), "1");
      });
      return;
    }

    if (text.includes("ask-question")) {
      const reqId = randomUUID();
      pending.set(reqId, { request, kind: "question" });
      send({
        id: reqId,
        method: "elicitation/create",
        params: {
          sessionId: params.sessionId,
          mode: "form",
          message: "Choose deployment target",
          requestedSchema: {
            type: "object",
            properties: {
              q1: {
                type: "string",
                title: "Target",
                description: "Pick one",
                oneOf: [
                  { const: "staging", title: "Staging" },
                  { const: "prod", title: "Production" },
                ],
              },
            },
            required: ["q1"],
          },
        },
      });
      return;
    }

    if (text.includes("approval")) {
      const reqId = randomUUID();
      pending.set(reqId, { request, kind: "approval" });
      send({
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: randomUUID(), title: "Write config file", kind: "edit" },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        },
      });
      return;
    }

    if (text.includes("shell-command-wait")) {
      const markerMatch = />\\s+'([^']+)'/.exec(hintText);
      const markerPath = markerMatch?.[1];
      const cmdLine = \`if ( echo building ); then status=0; else status=$?; fi; (umask 022; set -C; printf '%s\\\\n' "$status" > '\${markerPath}'); exit "$status"\`;
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-shell-wait",
            name: "run_command",
            status: "in_progress",
            title: "Long build",
            rawInput: { CommandLine: cmdLine, toolSummary: "Long build" },
          },
        },
      });
      emitChunk("Started background build.");
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("service-command-wait")) {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-svc-wait",
            name: "run_command",
            status: "in_progress",
            title: "Check systemd build",
            rawInput: {
              CommandLine:
                "systemctl --user show gemininest-test-wait.service -p ActiveState,SubState,InvocationID",
              toolSummary: "Check systemd build",
            },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-svc-wait",
            name: "run_command",
            status: "completed",
            rawOutput: {
              exit_code: 0,
              output:
                "ActiveState=active\\nSubState=running\\nInvocationID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n",
            },
          },
        },
      });
      emitChunk("Started systemd service.");
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("[GeminiNest]")) {
      emitChunk("Continued after background command.");
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    emitChunk("Default reply.");
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (method === "session/cancel") {
    for (const [key, item] of pending) {
      if (item.request.params.sessionId === params.sessionId) {
        pending.delete(key);
        send({ id: item.request.id, result: { stopReason: "cancelled" } });
      }
    }
    return;
  }
  if (pending.has(id)) {
    const item = pending.get(id);
    pending.delete(id);
    const chunk =
      item.kind === "question"
        ? \`Answered:\${request.result?.content?.q1 ?? "none"}\`
        : \`Permission:\${request.result?.outcome?.optionId ?? request.result?.outcome?.outcome}\`;
    send({
      method: "session/update",
      params: {
        sessionId: item.request.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      },
    });
    send({ id: item.request.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (method) send({ id, error: { code: -32601, message: "Unsupported method" } });
});
`;

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

async function setupFixtureEnv(
  options: {
    useRepoFixtureAgent?: boolean;
    startPaused?: boolean;
    managedInstall?: boolean;
    idleReleaseMs?: number;
    readSystemdService?: EngineOptions["readSystemdService"];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "gemininest-seamless-"));
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const runtimeDir = await mkdtemp("/tmp/gn-");
  const ctrlDir = join(root, "ctrl");
  const projectDir = join(root, "project");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(runtimeDir, 0o700);
  await mkdir(ctrlDir, { recursive: true, mode: 0o700 });
  await mkdir(projectDir, { recursive: true, mode: 0o700 });

  let agyBin: string;
  if (options.useRepoFixtureAgent) {
    agyBin = resolve(import.meta.dirname, "../scripts/fixture-agent.mjs");
  } else {
    agyBin = join(root, "controllable-agent.mjs");
    await writeFile(agyBin, CONTROLLABLE_AGENT_SOURCE, { mode: 0o700 });
    await chmod(agyBin, 0o700);
  }

  const accountId = randomUUID();
  await writeFile(
    join(configDir, "accounts.json"),
    JSON.stringify({
      version: 1,
      autoSwitch: true,
      warmLimits: false,
      currentAccountId: accountId,
      accounts: [
        {
          id: accountId,
          email: "seamless@example.com",
          plan: "Google AI Ultra",
          proxy: null,
          proxyConfigured: true,
          authenticated: true,
          credentialPath: null,
          legacy: true,
          connectionError: null,
          rateLimits: { limits: null, updatedAt: null, refreshing: false, refreshError: false },
          addedAt: Date.now(),
        },
      ],
    }),
    { mode: 0o600 },
  );

  const workerPath = resolve(import.meta.dirname, "../dist/account-runtime-main.js");
  const launcher = new DetachedAccountRuntimeLauncher();
  const prevCtrlDir = process.env.SEAMLESS_CTRL_DIR;
  process.env.SEAMLESS_CTRL_DIR = ctrlDir;

  cleanups.push(async () => {
    if (prevCtrlDir === undefined) delete process.env.SEAMLESS_CTRL_DIR;
    else process.env.SEAMLESS_CTRL_DIR = prevCtrlDir;
    const daemonState = await readPrivateJson<DaemonRuntimeState>(
      daemonRuntimeStatePath(stateDir),
    ).catch(() => undefined);
    for (const binding of Object.values(daemonState?.runtimes ?? {})) {
      await launcher.stop(binding.descriptor).catch(() => undefined);
    }
    await rm(runtimeDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  const makeConfig = (overrides: Record<string, string> = {}): Config => ({
    ...paths({
      GEMININEST_CONFIG_DIR: configDir,
      GEMININEST_STATE_DIR: stateDir,
      GEMININEST_RUNTIME_DIR: runtimeDir,
      GEMININEST_AGY_BIN: agyBin,
      GEMININEST_START_PAUSED: options.startPaused ? "1" : "0",
      ...(options.managedInstall ? { GEMININEST_MANAGED_INSTALL: "1" } : {}),
      ...overrides,
    }),
    token: "t".repeat(48),
  });

  const makeEngine = (
    overrides: {
      startPaused?: boolean;
      managedInstall?: boolean;
      rootWorkingAcp?: boolean;
      idleReleaseMs?: number;
      rootIdleReleaseMs?: number;
      pollModels?: boolean;
      pollRateLimits?: boolean;
      readModels?: EngineOptions["readModels"];
      readRateLimits?: EngineOptions["readRateLimits"];
      readVersion?: () => Promise<string | null>;
      readSystemdService?: EngineOptions["readSystemdService"];
    } = {},
  ) =>
    new Engine(
      makeConfig({
        GEMININEST_START_PAUSED: (overrides.startPaused ?? options.startPaused) ? "1" : "0",
        ...((overrides.managedInstall ?? options.managedInstall)
          ? { GEMININEST_MANAGED_INSTALL: "1" }
          : {}),
        ...(overrides.rootWorkingAcp ? { GEMININEST_ROOT_WORKING_ACP: "1" } : {}),
      }),
      undefined,
      {
        pollRateLimits: overrides.pollRateLimits ?? false,
        pollModels: overrides.pollModels ?? false,
        ...(overrides.readModels ? { readModels: overrides.readModels } : {}),
        ...(overrides.readRateLimits ? { readRateLimits: overrides.readRateLimits } : {}),
        ...(overrides.rootIdleReleaseMs !== undefined
          ? { rootIdleReleaseMs: overrides.rootIdleReleaseMs }
          : {}),
        generateTitle: async () => null,
        checkReply: async () => ({ status: "done" }),
        readSystemdService: overrides.readSystemdService ?? options.readSystemdService,
        accounts: {
          poll: false,
          readVersion: overrides.readVersion ?? (async () => "1.5.29"),
        },
        accountRuntime: {
          enabled: true,
          launcher,
          workerPath,
          idleReleaseMs: overrides.idleReleaseMs ?? options.idleReleaseMs,
        },
      },
    );

  return {
    root,
    configDir,
    stateDir,
    runtimeDir,
    ctrlDir,
    projectDir,
    accountId,
    launcher,
    workerPath,
    makeConfig,
    makeEngine,
  };
}

function agentText(engine: Engine, threadId: string): string {
  const detail = engine.detail(threadId);
  return detail.turns
    .flatMap((turn) => turn.items)
    .filter((item) => item.type === "agentMessage")
    .map((item) => item.text)
    .join("");
}

describe("GeminiNest Account ACP Runtime & Seamless Updates", () => {
  it("isolates systemd unit names and socket paths per stateDir hash", () => {
    const id = randomUUID();
    const hashA = stateDirHash("/tmp/gemininest-a");
    const hashB = stateDirHash("/tmp/gemininest-b");
    expect(hashA).toHaveLength(8);
    expect(hashB).toHaveLength(8);
    expect(hashA).not.toBe(hashB);
    expect(accountRuntimeUnitName("/tmp/gemininest-a", id)).toBe(
      `gemininest-acp-${hashA}-${id}.service`,
    );
    expect(accountRuntimeSocketPath("/run/user/1000/gemininest", "/tmp/gemininest-a", id)).toBe(
      `/run/user/1000/gemininest/account-runtimes/${hashA}/${id}.sock`,
    );
  });

  it("1) survives daemon restart mid-turn without losing or duplicating chunks", async () => {
    const env = await setupFixtureEnv();
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    const project = await daemon1.addProject(env.projectDir);
    const { thread } = await daemon1.createThread(project.id, "mid-turn");

    await daemon1.send(thread.id, { input: "stream-restart", clientMessageId: randomUUID() });
    await waitForCondition(async () => {
      const exists = await access(join(env.ctrlDir, "before-sent")).then(
        () => true,
        () => false,
      );
      return exists && agentText(daemon1, thread.id).includes("Before-restart ");
    });

    // Detach daemon 1 while turn is still actively streaming.
    await daemon1.close();

    // Verify private permissions on daemon-state.json and socket.
    const dsStat = await stat(daemonRuntimeStatePath(env.stateDir));
    expect(dsStat.mode & 0o077).toBe(0);
    const ds = await readPrivateJson<DaemonRuntimeState>(daemonRuntimeStatePath(env.stateDir));
    const runtimeBinding = Object.values(ds!.runtimes)[0]!;
    const sockStat = await stat(runtimeBinding.descriptor.socketPath);
    expect(sockStat.mode & 0o077).toBe(0);

    // Emit chunk while daemon is offline.
    await writeFile(join(env.ctrlDir, "send-offline"), "1");
    await waitForCondition(() =>
      access(join(env.ctrlDir, "offline-sent")).then(
        () => true,
        () => false,
      ),
    );

    // Start daemon 2 and reattach.
    const daemon2 = env.makeEngine();
    await daemon2.initialize();
    cleanups.push(() => daemon2.close());

    await waitForCondition(() =>
      agentText(daemon2, thread.id).includes("Before-restart During-offline "),
    );
    expect(daemon2.summary(thread.id).state).toBe("running");

    // Finish turn after reattach.
    await writeFile(join(env.ctrlDir, "finish"), "1");
    await waitForCondition(() => daemon2.summary(thread.id).state === "completed");
    expect(agentText(daemon2, thread.id)).toBe("Before-restart During-offline After-reattach.");
  });

  it("2) recovers turn that completed completely while daemon was offline", async () => {
    const env = await setupFixtureEnv();
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    const project = await daemon1.addProject(env.projectDir);
    const { thread } = await daemon1.createThread(project.id, "offline-complete");

    await daemon1.send(thread.id, {
      input: "complete-while-offline",
      clientMessageId: randomUUID(),
    });
    await waitForCondition(async () => {
      const started = await access(join(env.ctrlDir, "started")).then(
        () => true,
        () => false,
      );
      return started && agentText(daemon1, thread.id).includes("Part1 ");
    });

    await daemon1.close();

    // Complete the turn while daemon is completely offline.
    await writeFile(join(env.ctrlDir, "complete-now"), "1");
    await waitForCondition(() =>
      access(join(env.ctrlDir, "completed")).then(
        () => true,
        () => false,
      ),
    );
    // Give runtime a moment to buffer prompt.settled.
    await new Promise((resolve) => setTimeout(resolve, 60));

    const daemon2 = env.makeEngine();
    await daemon2.initialize();
    cleanups.push(() => daemon2.close());

    await waitForCondition(() => daemon2.summary(thread.id).state === "completed");
    expect(agentText(daemon2, thread.id)).toBe("Part1 Part2-offline.");
    expect(daemon2.detail(thread.id).turns.at(-1)?.status).toBe("completed");
  });

  it("3) preserves pending commandApproval and ask_question (elicitation) across daemon restarts", async () => {
    const env = await setupFixtureEnv();
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    daemon1.data.permission = "standard";
    const project = await daemon1.addProject(env.projectDir);
    const { thread: approvalThread } = await daemon1.createThread(project.id, "approval-thread");
    const { thread: questionThread } = await daemon1.createThread(project.id, "question-thread");

    // Start approval turn (also works with repo fixture-agent).
    await daemon1.send(approvalThread.id, { input: "approval", clientMessageId: randomUUID() });
    await waitForCondition(() =>
      daemon1
        .snapshot()
        .attention.some((a) => a.threadId === approvalThread.id && a.kind === "commandApproval"),
    );

    // Start ask_question elicitation turn on second thread.
    await daemon1.send(questionThread.id, {
      input: "ask-question",
      clientMessageId: randomUUID(),
    });
    await waitForCondition(() =>
      daemon1
        .snapshot()
        .attention.some((a) => a.threadId === questionThread.id && a.kind === "userInput"),
    );

    const approvalIdBefore = daemon1
      .snapshot()
      .attention.find((a) => a.threadId === approvalThread.id)!.id;
    const questionIdBefore = daemon1
      .snapshot()
      .attention.find((a) => a.threadId === questionThread.id)!.id;

    // Restart daemon while both attentions are pending.
    await daemon1.close();

    const daemon2 = env.makeEngine();
    await daemon2.initialize();
    cleanups.push(() => daemon2.close());

    await waitForCondition(
      () =>
        daemon2.snapshot().attention.some((a) => a.id === approvalIdBefore) &&
        daemon2.snapshot().attention.some((a) => a.id === questionIdBefore),
    );
    expect(daemon2.summary(approvalThread.id).state).toBe("needsAttention");
    expect(daemon2.summary(questionThread.id).state).toBe("needsAttention");

    // Answer both attentions after restart.
    daemon2.respond(approvalIdBefore, { kind: "approval", decision: "accept" });
    daemon2.respond(questionIdBefore, { kind: "userInput", answers: { q1: ["Production"] } });

    await waitForCondition(
      () =>
        daemon2.summary(approvalThread.id).state === "completed" &&
        daemon2.summary(questionThread.id).state === "completed",
    );
    expect(agentText(daemon2, approvalThread.id)).toContain("Permission:allow");
    expect(agentText(daemon2, questionThread.id)).toContain("Answered:prod");
  });

  it("4) preserves shell and systemd commandWait across restart when runner is alive and cancels shell wait when runner died", async () => {
    let serviceRunning = true;
    const readService = vi.fn(async () =>
      serviceRunning
        ? new Map<string, string>([
            ["Id", "gemininest-test-wait.service"],
            ["LoadState", "loaded"],
            ["Transient", "yes"],
            ["Restart", "no"],
            ["ActiveState", "active"],
            ["SubState", "running"],
            ["InvocationID", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
            ["Result", "success"],
            ["ExecMainCode", "0"],
            ["ExecMainStatus", "0"],
            ["ExecMainStartTimestampMonotonic", "1000"],
            ["ExecMainExitTimestampMonotonic", "0"],
          ])
        : new Map<string, string>([
            ["Id", "gemininest-test-wait.service"],
            ["LoadState", "loaded"],
            ["Transient", "yes"],
            ["Restart", "no"],
            ["ActiveState", "inactive"],
            ["SubState", "dead"],
            ["InvocationID", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
            ["Result", "success"],
            ["ExecMainCode", "1"],
            ["ExecMainStatus", "0"],
            ["ExecMainStartTimestampMonotonic", "1000"],
            ["ExecMainExitTimestampMonotonic", "2000"],
          ]),
    );

    const env = await setupFixtureEnv({ readSystemdService: readService });
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    const project = await daemon1.addProject(env.projectDir);
    const { thread: shellThread } = await daemon1.createThread(project.id, "shell-wait");
    const { thread: svcThread } = await daemon1.createThread(project.id, "svc-wait");

    await daemon1.send(shellThread.id, {
      input: "shell-command-wait",
      clientMessageId: randomUUID(),
    });
    await daemon1.send(svcThread.id, {
      input: "service-command-wait",
      clientMessageId: randomUUID(),
    });
    await waitForCondition(
      () =>
        Boolean(daemon1.data.threads[shellThread.id]?.commandWait?.expiresAt) &&
        Boolean(daemon1.data.threads[svcThread.id]?.commandWait?.expiresAt),
    );
    const shellTurnId = daemon1.data.threads[shellThread.id]!.commandWait!.turnId;

    // Restart daemon while runner is ALIVE -> both waits must survive.
    await daemon1.close();
    const daemon2 = env.makeEngine();
    await daemon2.initialize();

    expect(daemon2.data.threads[shellThread.id]?.commandWait?.expiresAt).toBeTypeOf("number");
    expect(daemon2.data.threads[svcThread.id]?.commandWait?.expiresAt).toBeTypeOf("number");
    expect(daemon2.hasPendingCommandWaits).toBe(true);

    // Complete the shell command marker -> daemon2 automatically resumes the shell thread.
    await writeFile(join(env.stateDir, "command-waits", shellTurnId, "exit"), "0\n", {
      mode: 0o600,
    });
    await waitForCondition(() =>
      agentText(daemon2, shellThread.id).includes("Continued after background command."),
    );

    // Create a second shell wait, then kill the runner before restarting daemon3 ->
    // shell wait must be cancelled while systemd service wait still survives!
    const { thread: deadShellThread } = await daemon2.createThread(project.id, "dead-shell-wait");
    await daemon2.send(deadShellThread.id, {
      input: "shell-command-wait",
      clientMessageId: randomUUID(),
    });
    await waitForCondition(() =>
      Boolean(daemon2.data.threads[deadShellThread.id]?.commandWait?.expiresAt),
    );
    await daemon2.close();

    // Stop the runner process externally (simulating runner crash / reboot).
    const ds = await readPrivateJson<DaemonRuntimeState>(daemonRuntimeStatePath(env.stateDir));
    for (const binding of Object.values(ds!.runtimes)) {
      await env.launcher.stop(binding.descriptor);
    }

    const daemon3 = env.makeEngine();
    await daemon3.initialize();
    cleanups.push(() => daemon3.close());

    // Dead runner's shell commandWait is cancelled, systemd service commandWait survives!
    expect(daemon3.data.threads[deadShellThread.id]?.commandWait).toBeUndefined();
    expect(daemon3.summary(deadShellThread.id).state).toBe("interrupted");
    expect(daemon3.data.threads[svcThread.id]?.commandWait?.service).toBeDefined();

    // Finish the systemd service and verify daemon3 resumes it.
    serviceRunning = false;
    await waitForCondition(() =>
      agentText(daemon3, svcThread.id).includes("Continued after background command."),
    );
  }, 15_000);

  it("5) rolls back safely from startPaused=1 (draining) so old daemon finishes active turn without loss", async () => {
    const env = await setupFixtureEnv();
    const oldDaemon1 = env.makeEngine();
    await oldDaemon1.initialize();
    const project = await oldDaemon1.addProject(env.projectDir);
    const { thread } = await oldDaemon1.createThread(project.id, "rollback-test");

    await oldDaemon1.send(thread.id, { input: "stream-restart", clientMessageId: randomUUID() });
    await waitForCondition(async () => {
      const exists = await access(join(env.ctrlDir, "before-sent")).then(
        () => true,
        () => false,
      );
      return exists && agentText(oldDaemon1, thread.id).includes("Before-restart ");
    });
    await oldDaemon1.close();

    const stateJsonBefore = await readFile(join(env.stateDir, "state.json"), "utf8");
    const daemonStateBefore = await readFile(daemonRuntimeStatePath(env.stateDir), "utf8");

    // Emit chunk while old daemon is stopped.
    await writeFile(join(env.ctrlDir, "send-offline"), "1");
    await waitForCondition(() =>
      access(join(env.ctrlDir, "offline-sent")).then(
        () => true,
        () => false,
      ),
    );

    // Candidate starts in draining (startPaused=1), attaches non-destructively, then fails before resume!
    const candidate = env.makeEngine({ startPaused: true });
    await candidate.initialize();
    expect(candidate.accepting).toBe(false);
    expect(candidate.activeCount).toBe(1);
    // Stop candidate WITHOUT calling resumeAccepting() (simulated failed health/rollback).
    await candidate.close();

    // Neither state.json nor daemon-state.json should have been destructively overwritten.
    expect(await readFile(join(env.stateDir, "state.json"), "utf8")).toBe(stateJsonBefore);
    expect(await readFile(daemonRuntimeStatePath(env.stateDir), "utf8")).toBe(daemonStateBefore);

    // Old daemon starts back up and finishes the active turn cleanly without losing During-offline.
    const oldDaemon2 = env.makeEngine({ startPaused: false });
    await oldDaemon2.initialize();
    cleanups.push(() => oldDaemon2.close());

    await waitForCondition(() =>
      agentText(oldDaemon2, thread.id).includes("Before-restart During-offline "),
    );
    await writeFile(join(env.ctrlDir, "finish"), "1");
    await waitForCondition(() => oldDaemon2.summary(thread.id).state === "completed");
    expect(agentText(oldDaemon2, thread.id)).toBe("Before-restart During-offline After-reattach.");
  });

  it("6) checks protocol compatibility in prepareRestart and reports canUpdateWithActiveTurns accurately", async () => {
    const env = await setupFixtureEnv({ managedInstall: true, useRepoFixtureAgent: true });
    const daemon = env.makeEngine({ managedInstall: true });
    await daemon.initialize();
    cleanups.push(() => daemon.close());

    // AppManager reports canUpdateWithActiveTurns=true when managedInstall && usesAccountRuntime.
    const managerWithRuntime = new AppManager(
      daemon.config,
      undefined,
      () => daemon.usesAccountRuntime,
    );
    expect((await managerWithRuntime.status()).canUpdateWithActiveTurns).toBe(true);
    const managerWithoutRuntime = new AppManager(daemon.config, undefined, () => false);
    expect((await managerWithoutRuntime.status()).canUpdateWithActiveTurns).toBe(false);

    // Idle (no live runners): incompatible protocol is still allowed to restart.
    const idleResult = await daemon.prepareRestart([]);
    expect(idleResult.canRestart).toBe(true);
    daemon.resumeAccepting();

    // Start a real runner via fixture-agent.mjs.
    const project = await daemon.addProject(env.projectDir);
    const { thread } = await daemon.createThread(project.id, "proto-check");
    await daemon.send(thread.id, { input: "hello", clientMessageId: randomUUID() });
    await waitForCondition(() => daemon.summary(thread.id).state === "completed");

    // Live runner with protocolVersion=1: empty or mismatched protocols must be rejected.
    const rejectedEmpty = await daemon.prepareRestart([]);
    expect(rejectedEmpty.canRestart).toBe(false);
    expect(rejectedEmpty.reason).toBe("protocol_incompatible");
    expect(rejectedEmpty.unsupportedSessionIds.length).toBe(1);
    expect(daemon.accepting).toBe(true);

    const rejectedMismatch = await daemon.prepareRestart([2]);
    expect(rejectedMismatch.canRestart).toBe(false);
    expect(rejectedMismatch.reason).toBe("protocol_incompatible");

    // Compatible protocol [1] succeeds and flips accepting=false.
    const accepted = await daemon.prepareRestart([ACCOUNT_RUNTIME_PROTOCOL_VERSION]);
    expect(accepted.canRestart).toBe(true);
    expect(daemon.accepting).toBe(false);

    // Verify runner-protocol.json manifest in repo.
    const manifest = JSON.parse(
      await readFile(resolve(import.meta.dirname, "../runner-protocol.json"), "utf8"),
    );
    expect(manifest).toEqual({ supportedRunnerProtocols: [1] });
  });

  it("7) gateway holds MCP requests across brief daemon.sock restart while returning fast 503 on /api/v1/health", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gemininest-gw-mcp-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "daemon.sock");

    const gateway = createGateway(sockPath, { mcpRetryWindowMs: 4_000, mcpRetryDelayMs: 50 });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => gateway.close());
    const port = (gateway.server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // /api/v1/health must return fast 503 (no retry delay) while daemon.sock is absent.
    const healthStart = Date.now();
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    const healthElapsed = Date.now() - healthStart;
    expect(healthRes.status).toBe(503);
    expect(healthElapsed).toBeLessThan(1_000);

    // Start two concurrent MCP requests (session-mcp & browser-mcp) with JSON bodies while daemon.sock is missing.
    const sessionReq = fetch(`${baseUrl}/api/v1/internal/session-mcp/thread-1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const browserReq = fetch(`${baseUrl}/api/v1/internal/browser-mcp/thread-1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "browser/ping" }),
    });

    // Bring up the daemon Unix socket 250ms later.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const receivedBodies: Record<string, string> = {};
    const fakeDaemon = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        receivedBodies[req.url ?? ""] = body;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url, body: JSON.parse(body) }));
      });
    });
    await new Promise<void>((resolve) => fakeDaemon.listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => fakeDaemon.close(() => resolve())));

    const [sessionRes, browserRes] = await Promise.all([sessionReq, browserReq]);
    expect(sessionRes.status).toBe(200);
    expect(browserRes.status).toBe(200);
    expect(await sessionRes.json()).toMatchObject({
      ok: true,
      path: "/api/v1/internal/session-mcp/thread-1",
      body: { id: 1, method: "tools/list" },
    });
    expect(await browserRes.json()).toMatchObject({
      ok: true,
      path: "/api/v1/internal/browser-mcp/thread-1",
      body: { id: 2, method: "browser/ping" },
    });
  });

  it("8) gracefully shuts down runner on explicit reset and auto-exits detached idle runner on idleReleaseMs", async () => {
    const env = await setupFixtureEnv({ useRepoFixtureAgent: true, idleReleaseMs: 250 });

    // Part A: Explicit graceful shutdown via resetConnection().
    const daemon = env.makeEngine({ idleReleaseMs: 30_000 });
    await daemon.initialize();
    const project = await daemon.addProject(env.projectDir);
    const { thread } = await daemon.createThread(project.id, "shutdown-test");
    await daemon.send(thread.id, { input: "hello", clientMessageId: randomUUID() });
    await waitForCondition(() => daemon.summary(thread.id).state === "completed");

    const dsBefore = await readPrivateJson<DaemonRuntimeState>(
      daemonRuntimeStatePath(env.stateDir),
    );
    const runtimeA = Object.values(dsBefore!.runtimes)[0]!;
    expect(runtimeA).toBeDefined();

    await daemon.resetConnection();
    const stateA = await readPrivateJson<AccountRuntimeState>(
      join(runtimeA.descriptor.directory, "runtime.json"),
    );
    expect(stateA?.state).toBe("exited");
    expect(stateA?.exitCode).toBe(0);
    expect(
      await access(runtimeA.descriptor.socketPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    await daemon.close();

    // Part B: Detached idle runner self-exits after idleReleaseMs, and does NOT exit while commandWait is active.
    const manager = new AccountRuntimeManager({
      configDir: env.configDir,
      stateDir: env.stateDir,
      runtimeDir: env.runtimeDir,
      nativeDir: join(env.stateDir, "native"),
      agyBin: resolve(import.meta.dirname, "../scripts/fixture-agent.mjs"),
      rootWorkingAcp: false,
      nodeBin: process.execPath,
      releasePath: resolve(import.meta.dirname, "../../.."),
      launcher: env.launcher,
      workerPath: env.workerPath,
      idleReleaseMs: 250,
    });
    const descriptor = manager.createDescriptor({
      accountId: env.accountId,
      fingerprint: "idle-test-fp",
      credentialPath: null,
      savedPath: null,
      registryPath: join(env.configDir, "accounts.json"),
      proxy: null,
    });
    const { client } = await manager.launchAndAttach(descriptor, 0);
    // Mark commandWait active, detach, and verify runner stays alive past 400ms.
    await client.setCommandWait(true);
    client.detach();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const reattached = await manager.tryReattach(descriptor, 0);
    expect(reattached).not.toBeNull();
    expect(reattached!.attach.hasCommandWait).toBe(true);

    // Clear commandWait, detach, and verify runner cleanly auto-exits after ~250ms.
    await reattached!.client.setCommandWait(false);
    reattached!.client.detach();
    await waitForCondition(async () => {
      const state = await readPrivateJson<AccountRuntimeState>(
        join(descriptor.directory, "runtime.json"),
      );
      return state?.state === "exited" && state.exitCode === 0;
    }, 5_000);
    expect(
      await access(descriptor.socketPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  it("integrates with Fastify app health, restart/prepare, and restart/resume endpoints", async () => {
    const env = await setupFixtureEnv({ managedInstall: true, useRepoFixtureAgent: true });
    const daemon = env.makeEngine({ startPaused: true, managedInstall: true });
    await daemon.initialize();
    cleanups.push(() => daemon.close());
    const app = await buildApp(daemon);
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${daemon.config.token}` };

    const drainingHealth = await app.inject({ url: "/api/v1/health", headers });
    expect(drainingHealth.statusCode).toBe(200);
    expect(drainingHealth.json()).toMatchObject({
      status: "ok",
      recoveryState: "draining",
      restartProtocolVersion: 1,
      transport: "daemon",
      appServer: { state: "ready" },
    });

    const resumed = await app.inject({
      method: "POST",
      url: "/api/v1/internal/restart/resume",
      headers,
      payload: {},
    });
    expect(resumed.statusCode).toBe(200);

    const readyHealth = await app.inject({ url: "/api/v1/health", headers });
    expect(readyHealth.json()).toMatchObject({
      status: "ok",
      recoveryState: "ready",
      restartProtocolVersion: 1,
      transport: "daemon",
      appServer: { state: "ready" },
    });

    const appStatus = await app.inject({ url: "/api/v1/settings/app", headers });
    expect(appStatus.json()).toMatchObject({
      supported: true,
      canUpdateWithActiveTurns: true,
    });
  });

  it("defers full-access auto-approval during startPaused=1 draining and approves on resumeAccepting()", async () => {
    const env = await setupFixtureEnv();
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    daemon1.data.permission = "standard";
    const project = await daemon1.addProject(env.projectDir);
    const { thread } = await daemon1.createThread(project.id, "full-access-draining");

    await daemon1.send(thread.id, { input: "approval", clientMessageId: randomUUID() });
    await waitForCondition(() =>
      daemon1
        .snapshot()
        .attention.some((a) => a.threadId === thread.id && a.kind === "commandApproval"),
    );

    // Switch permission to full-access on disk before restarting in paused mode.
    daemon1.data.permission = "full-access";
    await daemon1.close();

    // Candidate in startPaused=1 must NOT auto-approve while draining.
    const candidate = env.makeEngine({ startPaused: true });
    await candidate.initialize();
    cleanups.push(() => candidate.close());
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(candidate.summary(thread.id).state).not.toBe("completed");

    // Once resumeAccepting() runs, full-access auto-approves the held permission and completes the turn.
    candidate.resumeAccepting();
    await waitForCondition(() => candidate.summary(thread.id).state === "completed");
    expect(agentText(candidate, thread.id)).toContain("Permission:allow");
  });

  it("regression 1a: preserves attach.events and live events arriving during accounts.initialize() in exact seq order", async () => {
    const env = await setupFixtureEnv();
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    const project = await daemon1.addProject(env.projectDir);
    const { thread } = await daemon1.createThread(project.id, "attach-race");

    await daemon1.send(thread.id, { input: "stream-restart", clientMessageId: randomUUID() });
    await waitForCondition(async () => {
      const exists = await access(join(env.ctrlDir, "before-sent")).then(
        () => true,
        () => false,
      );
      return exists && agentText(daemon1, thread.id).includes("Before-restart ");
    });
    await daemon1.close();

    // Emit chunk while daemon is offline (will arrive inside attach.events).
    await writeFile(join(env.ctrlDir, "send-offline"), "1");
    await waitForCondition(() =>
      access(join(env.ctrlDir, "offline-sent")).then(
        () => true,
        () => false,
      ),
    );

    // Start daemon2 with a hook inside accounts.initialize() (readVersion) that triggers
    // live events (After-reattach + prompt.settled) AFTER attach but BEFORE finishAccountRuntimeRecovery().
    const daemon2 = env.makeEngine({
      readVersion: async () => {
        await writeFile(join(env.ctrlDir, "finish"), "1");
        // Give the live runtime.event frames time to arrive over the socket while accounts.initialize() is still running.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return "1.5.29";
      },
    });
    await daemon2.initialize();
    cleanups.push(() => daemon2.close());

    await waitForCondition(() => daemon2.summary(thread.id).state === "completed");
    expect(agentText(daemon2, thread.id)).toBe("Before-restart During-offline After-reattach.");
  });

  it("regression 1b: RemoteAcpClient buffers runtime.event arriving in the same chunk as runtime.attach until consumeEvents()", async () => {
    const dir = await mkdtemp("/tmp/gn-early-");
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "runtime.sock");
    const runtimeId = randomUUID();
    const accountId = randomUUID();

    const server = createNetServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === "runtime.attach") {
            const attachReply = JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
                id: runtimeId,
                accountId,
                fingerprint: "fp",
                pid: process.pid,
                startedAt: Date.now(),
                initializeResult: { protocolVersion: 1 },
                acpConnected: true,
                latestSeq: 1,
                oldestBufferedSeq: 1,
                gap: false,
                events: [],
                loadedSessions: [],
                activePrompts: [],
                pendingRequests: [],
                hasCommandWait: false,
              },
            });
            const earlyEvent = JSON.stringify({
              jsonrpc: "2.0",
              method: "runtime.event",
              params: {
                event: {
                  seq: 2,
                  ts: Date.now(),
                  payload: { kind: "acp.notification", method: "session/update", params: { n: 2 } },
                },
              },
            });
            // Write attach response + live event in a single socket chunk.
            socket.write(`${attachReply}\n${earlyEvent}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const client = new RemoteAcpClient(
      {
        protocolVersion: ACCOUNT_RUNTIME_PROTOCOL_VERSION,
        id: runtimeId,
        accountId,
        fingerprint: "fp",
        configDir: dir,
        stateDir: dir,
        nativeDir: dir,
        agyBin: "/bin/true",
        rootWorkingAcp: false,
        credentialPath: null,
        savedPath: null,
        registryPath: join(dir, "accounts.json"),
        proxy: null,
        routeMode: "google-only",
        socketPath: sockPath,
        directory: dir,
      },
      new DetachedAccountRuntimeLauncher(),
    );
    cleanups.push(async () => client.detach());

    await client.attach(1);
    const received: number[] = [];
    client.consumeEvents((event) => received.push(event.seq));
    expect(received).toEqual([2]);
  });

  it("regression 2: gateway handles sequential MCP requests before and after daemon.sock restart without stale socket reuse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gemininest-gw-seq-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "daemon.sock");

    const gateway = createGateway(sockPath, { mcpRetryWindowMs: 4_000, mcpRetryDelayMs: 40 });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => gateway.close());
    const port = (gateway.server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const startFakeDaemon = async (gen: number) => {
      await unlink(sockPath).catch(() => undefined);
      const srv = createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ gen, path: req.url, body: JSON.parse(body) }));
        });
      });
      await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
      return async () => {
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        await unlink(sockPath).catch(() => undefined);
      };
    };

    const stopDaemon1 = await startFakeDaemon(1);
    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/api/v1/internal/session-mcp/thread-seq`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: i }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ gen: 1, body: { step: i } });
    }

    // Stop daemon 1 and send request 4 across the restart gap.
    await stopDaemon1();
    const acrossRestart = fetch(`${baseUrl}/api/v1/internal/browser-mcp/thread-seq`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ step: 4 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    const stopDaemon2 = await startFakeDaemon(2);
    cleanups.push(stopDaemon2);

    const res4 = await acrossRestart;
    expect(res4.status).toBe(200);
    expect(await res4.json()).toMatchObject({ gen: 2, body: { step: 4 } });

    // Sequential follow-up requests after restart must all cleanly route to daemon 2.
    for (let i = 5; i <= 7; i++) {
      const res = await fetch(`${baseUrl}/api/v1/internal/session-mcp/thread-seq`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: i }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ gen: 2, body: { step: i } });
    }
  });

  it("regression 3: candidate in draining (startPaused=1) stays fully passive and does not poll or shutdown warm runners until resumeAccepting()", async () => {
    const env = await setupFixtureEnv({ useRepoFixtureAgent: true });
    const daemon1 = env.makeEngine();
    await daemon1.initialize();
    const project = await daemon1.addProject(env.projectDir);
    const { thread } = await daemon1.createThread(project.id, "passive-draining");
    await daemon1.send(thread.id, { input: "hello", clientMessageId: randomUUID() });
    await waitForCondition(() => daemon1.summary(thread.id).state === "completed");
    await daemon1.close();

    const dsBefore = await readPrivateJson<DaemonRuntimeState>(
      daemonRuntimeStatePath(env.stateDir),
    );
    const warmRuntime = Object.values(dsBefore!.runtimes)[0]!;
    expect(warmRuntime).toBeDefined();

    const readModels = vi.fn(async () => []);
    const readRateLimits = vi.fn(async () => ({
      rateLimits: {
        limits: null,
        updatedAt: null,
        refreshing: false,
        refreshError: false,
      },
    }));

    const candidate = env.makeEngine({
      startPaused: true,
      rootWorkingAcp: true,
      rootIdleReleaseMs: 0,
      pollModels: true,
      pollRateLimits: true,
      readModels,
      readRateLimits,
    });
    await candidate.initialize();
    cleanups.push(() => candidate.close());

    // Explicitly invoking releaseIdleRootClients during draining must be a no-op.
    await candidate.releaseIdleRootClients({ immediate: true });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(readModels).not.toHaveBeenCalled();
    expect(readRateLimits).not.toHaveBeenCalled();

    // Warm runner must still be alive and ready for rollback!
    const rtStateDuringDraining = await readPrivateJson<AccountRuntimeState>(
      join(warmRuntime.descriptor.directory, "runtime.json"),
    );
    expect(rtStateDuringDraining?.state).toBe("ready");
    expect(
      await access(warmRuntime.descriptor.socketPath).then(
        () => true,
        () => false,
      ),
    ).toBe(true);

    // After resumeAccepting(), background polling starts normally.
    candidate.resumeAccepting();
    await waitForCondition(
      () => readModels.mock.calls.length > 0 && readRateLimits.mock.calls.length > 0,
    );
  });
});
