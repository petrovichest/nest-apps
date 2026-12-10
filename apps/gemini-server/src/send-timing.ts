import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

const SLOW_MS = 1_000;
const OBSERVE_MS = 60_000;

type Route = "turns" | "steer" | "queue" | "sendQueued";
type Phase =
  | "clientWait"
  | "acquisition"
  | "initialize"
  | "sessionWait"
  | "sessionLoad"
  | "sessionSave"
  | "settings"
  | "queueSave"
  | "dispatchSave";
type Observation = "activity" | "overlap" | "ended" | "failed" | "timeout";
type Emit = (event: Record<string, unknown>) => void;

/** One record for a validated send with slow HTTP or a slow ACP observation. All offsets use a monotonic clock. */
export class SendTiming {
  private readonly started: number;
  private id?: string;
  private validatedAtMs?: number;
  private httpMs?: number;
  private status: number | null = null;
  private handlerDone = false;
  private dispatchPending = false;
  private dispatchDoneAt?: number;
  private promptAt?: number;
  private handoffMs?: number;
  private firstUpdateMs?: number;
  private observation?: Observation;
  private observedMs?: number;
  private timer?: NodeJS.Timeout;
  private onStop?: () => void;
  private readonly phasesMs: Partial<Record<Phase, number>> = {};
  client?: "cold" | "starting" | "warm";
  session?: "new" | "load";

  constructor(
    elapsedMs: number,
    private readonly route: Route,
    private readonly emit: Emit,
  ) {
    this.started = performance.now() - elapsedMs;
  }

  validate() {
    this.id = randomUUID();
    this.validatedAtMs = Math.round(performance.now() - this.started);
  }

  response(elapsedMs: number, status: number | null) {
    if (this.httpMs !== undefined) return;
    this.httpMs = Math.round(elapsedMs);
    this.status = status;
    this.report();
  }

  handlerFinished() {
    this.handlerDone = true;
    this.report();
  }

  deferDispatch() {
    this.dispatchPending = true;
  }

  dispatchFinished() {
    if (!this.dispatchPending) return;
    this.dispatchPending = false;
    this.dispatchDoneAt = performance.now();
    this.report();
  }

  time<T>(phase: Phase, action: () => Promise<T>): Promise<T> {
    const start = performance.now();
    return action().finally(() => {
      this.phasesMs[phase] = (this.phasesMs[phase] ?? 0) + performance.now() - start;
    });
  }

  promptStarted() {
    this.promptAt = performance.now();
  }

  promptWritten() {
    if (this.promptAt !== undefined) this.handoffMs = Math.round(performance.now() - this.promptAt);
  }

  watch(onStop: () => void) {
    this.onStop = onStop;
    this.timer = setTimeout(() => this.stop("timeout"), OBSERVE_MS);
    this.timer.unref();
  }

  update(activity: boolean) {
    if (this.promptAt === undefined || this.observation) return;
    this.firstUpdateMs ??= Math.round(performance.now() - this.promptAt);
    if (activity) this.stop("activity");
  }

  stop(outcome: Observation) {
    if (this.observation || this.promptAt === undefined) return;
    this.observation = outcome;
    this.observedMs = Math.round(performance.now() - this.promptAt);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.onStop?.();
    this.onStop = undefined;
    this.report();
  }

  private report() {
    if (!this.id || this.httpMs === undefined || !this.handlerDone) return;
    if (this.dispatchPending) return;
    if (this.promptAt !== undefined && !this.observation) return;
    const id = this.id;
    this.id = undefined;
    const dispatchMs =
      this.dispatchDoneAt === undefined
        ? undefined
        : Math.round(this.dispatchDoneAt - this.started);
    if (Math.max(this.httpMs, dispatchMs ?? 0, this.observedMs ?? 0) < SLOW_MS) return;
    this.emit({
      event: "gemini.send.timing",
      id,
      route: this.route,
      startedAtMs: Math.round(performance.timeOrigin + this.started),
      httpMs: this.httpMs,
      ...(dispatchMs !== undefined ? { dispatchMs } : {}),
      status: this.status,
      validatedAtMs: this.validatedAtMs,
      client: this.client,
      session: this.session,
      phasesMs: Object.fromEntries(
        Object.entries(this.phasesMs).map(([phase, ms]) => [phase, Math.round(ms)]),
      ),
      promptAtMs:
        this.promptAt === undefined ? undefined : Math.round(this.promptAt - this.started),
      handoffMs: this.handoffMs,
      firstUpdateMs: this.firstUpdateMs,
      observation: this.observation,
      observedMs: this.observedMs,
    });
  }
}

export function sendPhase<T>(
  timing: SendTiming | undefined,
  phase: Phase,
  action: () => Promise<T>,
): Promise<T> {
  return timing ? timing.time(phase, action) : action();
}

export function sendTimingHooks(emit: Emit) {
  const timings = new WeakMap<FastifyRequest, SendTiming>();
  return {
    // A route onResponse hook enables Fastify's elapsedTime clock before onRequest.
    onResponse: async (req: FastifyRequest, reply: FastifyReply) => {
      const timing = timings.get(req);
      timings.delete(req);
      timing?.response(reply.elapsedTime, reply.statusCode);
    },
    async run<T>(
      req: FastifyRequest,
      reply: FastifyReply,
      route: Route,
      action: (timing: SendTiming) => Promise<T>,
    ): Promise<T> {
      const timing = new SendTiming(reply.elapsedTime, route, emit);
      timings.set(req, timing);
      reply.raw.once("close", () => {
        if (reply.raw.writableFinished) return;
        timings.delete(req);
        timing.response(reply.elapsedTime, null);
      });
      try {
        return await action(timing);
      } finally {
        timing.handlerFinished();
      }
    },
  };
}
