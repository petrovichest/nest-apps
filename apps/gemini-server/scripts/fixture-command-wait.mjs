// ACP subprocess fixture. The shell child waits for a test-controlled release file.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const root = process.argv[2];
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const record = (event) => appendFileSync(join(root, "trace"), JSON.stringify(event) + "\n");
let sessionId, active, approval, command, serviceCheck;

function finish(stopReason = "end_turn") {
  send({ id: active, result: { stopReason } });
  active = undefined;
}

async function receive(frame) {
  const { id, method, params, result } = frame;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === "session/new" || method === "session/load") {
    sessionId = params.sessionId ?? randomUUID();
    record({ method, sessionId, cwd: params.cwd });
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    if (active) record({ overlap: true });
    if (params.sessionId !== sessionId) throw new Error("Unexpected native session");
    active = id;
    const text = params.prompt[0].text.split("\n\n").at(-1);
    record({ method, sessionId, text });
    if (text === "check service") {
      serviceCheck = JSON.parse(readFileSync(join(root, "service-check.json"), "utf8"));
      const toolCall = {
        name: "run_command",
        toolCallId: randomUUID(),
        status: "in_progress",
        kind: "execute",
        title: serviceCheck.command,
        rawInput: { CommandLine: serviceCheck.command, WaitMsBeforeAsync: 500 },
      };
      serviceCheck.tool = toolCall;
      send({
        method: "session/update",
        params: { sessionId, update: { ...toolCall, sessionUpdate: "tool_call" } },
      });
      approval = { id: randomUUID(), service: true };
      send({
        method: "session/request_permission",
        id: approval.id,
        params: {
          sessionId,
          toolCall,
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
        },
      });
    } else if (text.startsWith("launch ")) {
      const wrapper = params.prompt[1].text.split("\n").at(-1);
      const statusPath = /> '([^']+)'/.exec(wrapper)?.[1];
      if (!statusPath) throw new Error("Missing marker in command wait hint");
      writeFileSync(join(root, "marker-path"), statusPath);
      const exitCode = Number(text.split(" ")[1]);
      const script = `echo started >> runs; for i in $(seq 300); do [ -f release ] && break; sleep 0.05; done; exit ${exitCode}`;
      const foreground = text.endsWith(" foreground");
      approval = {
        commandLine: wrapper.replace("YOUR_COMMAND", foreground ? `exit ${exitCode}` : script),
        foreground,
        id: randomUUID(),
      };
      const toolCall = {
        name: "run_command",
        toolCallId: "shell",
        title: approval.commandLine,
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: approval.commandLine, toolSummary: "Fixture script" },
      };
      for (const sessionUpdate of ["tool_call", "tool_call_update"])
        send({
          method: "session/update",
          params: { sessionId, update: { ...toolCall, sessionUpdate } },
        });
      if (exists("native-autoapproval")) {
        await startCommand();
        return;
      }
      send({
        method: "session/request_permission",
        id: approval.id,
        params: {
          sessionId,
          toolCall,
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        },
      });
    } else if (text.startsWith("[GeminiNest] Transient systemd service ")) {
      writeFileSync(join(root, "next-step"), text);
      writeFileSync(join(root, "consumed"), readFileSync(join(root, "result-artifact"), "utf8"));
      finish();
    } else if (text.startsWith("[GeminiNest] Background command ")) {
      if (exists("fail-continuation")) {
        send({ id: active, error: { code: -32603, message: "Fixture delivery error" } });
        active = undefined;
        return;
      }
      writeFileSync(join(root, "next-step"), text);
      while (!exists("release-continuation")) await delay(25);
      finish();
    } else {
      while (!exists("release-turn")) await delay(25);
      finish();
    }
  } else if (method === "session/cancel" && active) {
    finish("cancelled");
  } else if (approval && id === approval.id) {
    if (result?.outcome?.optionId !== "allow") {
      approval = undefined;
      finish();
      return;
    }
    if (approval.service) {
      approval = undefined;
      finishServiceCheck();
    } else await startCommand();
  }
}

function finishServiceCheck() {
  const { tool, name, output: fixtureOutput } = serviceCheck;
  const output =
    fixtureOutput ??
    execFileSync(
      "/usr/bin/systemctl",
      ["--user", "show", name, "-p", "ActiveState", "-p", "SubState", "-p", "Result", "--no-pager"],
      {
        encoding: "utf8",
        env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` },
      },
    ) + execFileSync("/usr/bin/tail", ["-n", "10", join(root, "stage.log")], { encoding: "utf8" });
  for (let i = 0; i < 2; i++) {
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          ...tool,
          sessionUpdate: "tool_call_update",
          status: "completed",
          rawOutput: { exit_code: 0, output: `Command exited with code 0.\n\n${output}` },
        },
      },
    });
  }
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I will check again in five minutes." },
      },
    },
  });
  finish();
}

async function startCommand() {
  if (exists("fail-origin")) {
    approval = undefined;
    send({ id: active, error: { code: -32603, message: "Fixture originating turn error" } });
    active = undefined;
    return;
  }
  command = spawn("/bin/sh", ["-c", approval.commandLine], { cwd: root, stdio: "ignore" });
  const foreground = approval.foreground;
  const commandLine = approval.commandLine;
  approval = undefined;
  const update = (rawOutput) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "shell",
          status: "completed",
          rawOutput,
        },
      },
    });
  command.once("exit", (code) => {
    record({ exitCode: code });
    if (foreground) {
      update({ exit_code: code, output: `Command exited with code ${code}.` });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Handled native exit." },
          },
        },
      });
      finish();
    }
  });
  if (!foreground) {
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "shell",
          name: "run_command",
          status: "in_progress",
          rawInput: { CommandLine: commandLine },
        },
      },
    });
    while (exists("hold-end-turn") && !exists("release-end-turn") && active) await delay(25);
    if (active) finish(exists("limit-turn") ? "max_tokens" : "end_turn");
  }
}

function exists(name) {
  return existsSync(join(root, name));
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  void receive(JSON.parse(line)).catch((error) => {
    record({ error: error.message });
    process.exit(1);
  });
});
input.on("close", () => {
  command?.kill();
  process.exit();
});
