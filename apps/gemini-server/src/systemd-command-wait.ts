import { execFile } from "node:child_process";
import { promisify } from "node:util";

type Unit = { manager: "system" | "user"; name: string };
export type ServiceInvocation = Unit & { invocationId: string };
export type ServiceObservation = Unit & { beforeUs: number };
export type CommandExit = { description: string; exitCode?: number };

const fields = [
  "Id",
  "LoadState",
  "ActiveState",
  "SubState",
  "Transient",
  "InvocationID",
  "Restart",
  "Result",
  "ExecMainCode",
  "ExecMainStatus",
  "ExecMainStartTimestampMonotonic",
  "ExecMainExitTimestampMonotonic",
];

const unitName = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,246}\.service$/;
const invocationId = /^(?!0{32}$)[0-9a-f]{32}$/;
const exec = promisify(execFile);

export function serviceObservation(command: unknown): ServiceObservation | undefined {
  if (typeof command !== "string") return;
  const line = command.split("\n", 1)[0]!.trim();
  if (line.length > 1024) return;
  const args = line.split(/[ \t]+/);
  if (args.shift() !== "systemctl") return;
  const first = args[0];
  if (first === "--system" || first === "--user") args.shift();
  if (args.shift() !== "show") return;
  const name = args.shift();
  if (!name || !unitName.test(name)) return;
  const properties = new Set<string>();
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--no-pager") continue;
    const value =
      arg === "-p" || arg === "--property"
        ? args.shift()
        : arg.startsWith("--property=")
          ? arg.slice("--property=".length)
          : undefined;
    if (!value || !/^[A-Za-z][A-Za-z0-9]*(,[A-Za-z][A-Za-z0-9]*)*$/.test(value)) return;
    for (const property of value.split(",")) properties.add(property);
  }
  if (!properties.has("ActiveState") || !properties.has("SubState")) return;
  return {
    manager: first === "--user" ? "user" : "system",
    name,
    beforeUs: Number(process.hrtime.bigint() / 1000n),
  };
}

function properties(output: string) {
  const result = new Map<string, string>();
  for (const match of output.matchAll(/^([A-Za-z][A-Za-z0-9]*)=([^\r\n]*)\r?$/gm)) {
    const key = match[1]!;
    if (!fields.includes(key)) continue;
    if (result.has(key)) return;
    result.set(key, match[2]!);
  }
  return result;
}

export function reportedRunning(rawOutput: unknown): { invocationId?: string } | undefined {
  const result = rawOutput as { exit_code?: number; output?: string } | undefined;
  if (result?.exit_code !== 0 || typeof result.output !== "string") return;
  if (result.output.length > 64 * 1024) return;
  const state = properties(result.output);
  if (state?.get("ActiveState") !== "active" || state.get("SubState") !== "running") return;
  const id = state.get("InvocationID");
  if (id !== undefined && !invocationId.test(id)) return;
  return { invocationId: id };
}

export async function readSystemdService(unit: Unit): Promise<Map<string, string> | undefined> {
  if (!unitName.test(unit.name) || (unit.manager !== "system" && unit.manager !== "user")) return;
  const uid = process.getuid?.();
  if (unit.manager === "user" && !uid) return;
  const { stdout } = await exec(
    "/usr/bin/systemctl",
    [`--${unit.manager}`, "--no-pager", `--property=${fields.join(",")}`, "show", "--", unit.name],
    {
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C",
        ...(unit.manager === "user" ? { XDG_RUNTIME_DIR: `/run/user/${uid}` } : {}),
      },
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 16 * 1024,
    },
  ).catch((error) => ({ stdout: [1, 4].includes(error.code) ? error.stdout : undefined }));
  if (typeof stdout !== "string") return;
  const state = properties(stdout);
  if (state?.get("Id") === unit.name && state.has("LoadState")) return state;
}

export function confirmInvocation(
  observed: ServiceObservation,
  reported: { invocationId?: string },
  state: Map<string, string> | undefined,
): ServiceInvocation | undefined {
  if (
    !state ||
    state.get("Id") !== observed.name ||
    state.get("LoadState") !== "loaded" ||
    state.get("Transient") !== "yes" ||
    state.get("Restart") !== "no" ||
    state.get("ActiveState") !== "active" ||
    state.get("SubState") !== "running"
  )
    return;
  const id = state.get("InvocationID");
  const started = Number(state.get("ExecMainStartTimestampMonotonic"));
  // If the original show did not print an invocation ID, a replacement that
  // started after the ACP tool was observed cannot be the one it inspected.
  if (
    !id ||
    !invocationId.test(id) ||
    (reported.invocationId && reported.invocationId !== id) ||
    !Number.isSafeInteger(started) ||
    started <= 0 ||
    started > observed.beforeUs
  )
    return;
  return { manager: observed.manager, name: observed.name, invocationId: id };
}

export function serviceExit(
  service: ServiceInvocation,
  state: Map<string, string>,
): CommandExit | undefined {
  const subject = `Transient systemd service ${JSON.stringify(service.name)} (${service.manager} manager, invocation ${service.invocationId})`;
  if (state.get("Id") !== service.name) return;
  if (state.get("LoadState") === "not-found")
    return { description: `${subject} is no longer loaded. Its exit code is unknown.` };
  const id = state.get("InvocationID");
  if (id && invocationId.test(id) && id !== service.invocationId)
    return {
      description: `${subject} was replaced by another invocation. The original exit code is unknown.`,
    };
  if (id !== service.invocationId) return;
  const active = state.get("ActiveState");
  if (
    active !== "inactive" &&
    active !== "failed" &&
    !(active === "active" && state.get("SubState") === "exited")
  )
    return;
  const value = state.get("ExecMainStatus");
  const exitCode =
    state.get("ExecMainCode") === "1" &&
    Number(state.get("ExecMainExitTimestampMonotonic")) > 0 &&
    value &&
    /^(0|[1-9][0-9]{0,2})$/.test(value) &&
    Number(value) <= 255
      ? Number(value)
      : undefined;
  if (exitCode === 0 && (active === "failed" || state.get("Result") !== "success"))
    return {
      description: `${subject} has stopped and systemd did not report success. Its unit exit code is unknown.`,
    };
  return exitCode === undefined
    ? { description: `${subject} has stopped. Its exit code is unknown.` }
    : { description: `${subject} exited with status ${exitCode}.`, exitCode };
}
