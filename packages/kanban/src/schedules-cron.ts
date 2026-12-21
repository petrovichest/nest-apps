import {
  SCHEDULED_TASK_MAX_DELAY_MINUTES,
  SCHEDULED_TASK_MAX_INTERVAL_MINUTES,
  SCHEDULED_TASK_MIN_DELAY_MINUTES,
  SCHEDULED_TASK_MIN_INTERVAL_MINUTES,
  type ScheduledTaskSpec,
} from "@codexnest/protocol";
import { KanbanError } from "./store.js";

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const WEEKDAY_FORMAT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_SEARCH_YEARS = 8;
const MAX_FORMATTER_CACHE = 64;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export type ParsedCronExpression = {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
};

type LocalDateParts = {
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
};

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (formatter) return formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
  } catch {
    throw new KanbanError("invalid_schedule", `Invalid IANA timezone: ${timezone}`, 400);
  }
  if (formatterCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  formatterCache.set(timezone, formatter);
  return formatter;
}

export function resolveTimezone(timezone?: string): string {
  if (timezone === undefined || timezone === "") {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  if (typeof timezone !== "string" || timezone.length > 100 || !timezone.trim()) {
    throw new KanbanError("invalid_schedule", "Timezone must be a valid IANA timezone name", 400);
  }
  const trimmed = timezone.trim();
  getFormatter(trimmed);
  return trimmed;
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  isDow = false,
): number {
  const upper = raw.toUpperCase();
  if (names && Object.hasOwn(names, upper)) return names[upper]!;
  if (!/^\d+$/.test(raw)) {
    throw new KanbanError("invalid_schedule", `Invalid cron value: ${raw}`, 400);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new KanbanError(
      "invalid_schedule",
      `Cron value ${raw} is out of range (${min}-${max})`,
      400,
    );
  }
  return isDow && value === 7 ? 0 : value;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  isDow = false,
): Set<number> {
  if (!field) throw new KanbanError("invalid_schedule", "Empty cron field", 400);
  const result = new Set<number>();
  const segments = field.split(",");
  for (const segment of segments) {
    if (!segment) {
      throw new KanbanError("invalid_schedule", `Invalid cron list segment in "${field}"`, 400);
    }
    const stepParts = segment.split("/");
    if (stepParts.length > 2) {
      throw new KanbanError("invalid_schedule", `Invalid cron step syntax: "${segment}"`, 400);
    }
    const base = stepParts[0]!;
    let step = 1;
    if (stepParts.length === 2) {
      const rawStep = stepParts[1]!;
      if (!/^\d+$/.test(rawStep)) {
        throw new KanbanError("invalid_schedule", `Invalid cron step value: "${rawStep}"`, 400);
      }
      step = Number(rawStep);
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new KanbanError("invalid_schedule", `Cron step must be positive: "${rawStep}"`, 400);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = isDow ? 6 : max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new KanbanError("invalid_schedule", `Invalid cron range: "${base}"`, 400);
      }
      // Keep raw 7 for end of DOW range like 5-7, and allow FRI-SUN (5-0 -> 5-7).
      const startUpper = bounds[0].toUpperCase();
      const endUpper = bounds[1].toUpperCase();
      const rawStart =
        names && Object.hasOwn(names, startUpper)
          ? names[startUpper]!
          : parseFieldAtom(bounds[0], min, max, undefined, false);
      const rawEnd =
        names && Object.hasOwn(names, endUpper)
          ? names[endUpper]!
          : parseFieldAtom(bounds[1], min, max, undefined, false);
      if (isDow) {
        const normalizedStart = rawStart === 7 ? 0 : rawStart;
        const normalizedEnd = rawEnd === 0 && normalizedStart > 0 ? 7 : rawEnd;
        if (normalizedStart > normalizedEnd) {
          throw new KanbanError("invalid_schedule", `Invalid cron range: "${base}"`, 400);
        }
        rangeStart = normalizedStart;
        rangeEnd = normalizedEnd;
      } else {
        if (rawStart > rawEnd) {
          throw new KanbanError("invalid_schedule", `Invalid cron range: "${base}"`, 400);
        }
        rangeStart = rawStart;
        rangeEnd = rawEnd;
      }
    } else {
      const value = parseFieldAtom(base, min, max, names, isDow);
      if (stepParts.length === 2) {
        rangeStart = value;
        rangeEnd = isDow ? 6 : max;
      } else {
        result.add(value);
        continue;
      }
    }

    for (let current = rangeStart; current <= rangeEnd; current += step) {
      result.add(isDow ? current % 7 : current);
    }
  }
  if (result.size === 0) {
    throw new KanbanError("invalid_schedule", `Cron field "${field}" matched no values`, 400);
  }
  return result;
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  if (typeof expression !== "string" || !expression.trim() || expression.length > 200) {
    throw new KanbanError(
      "invalid_schedule",
      "Cron expression must be a non-empty 5-field string",
      400,
    );
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new KanbanError(
      "invalid_schedule",
      `Cron expression must have exactly 5 fields (min hour dom month dow), got ${fields.length}`,
      400,
    );
  }
  const [minField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: parseCronField(minField, 0, 59),
    hours: parseCronField(hourField, 0, 23),
    daysOfMonth: parseCronField(domField, 1, 31),
    months: parseCronField(monthField, 1, 12, MONTH_NAMES),
    daysOfWeek: parseCronField(dowField, 0, 7, DOW_NAMES, true),
    domWildcard: domField === "*",
    dowWildcard: dowField === "*",
  };
}

function extractLocalParts(formatter: Intl.DateTimeFormat, timestampMs: number): LocalDateParts {
  let month = 1;
  let day = 1;
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of formatter.formatToParts(new Date(timestampMs))) {
    switch (part.type) {
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAY_FORMAT_MAP[part.value] ?? 0;
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
    }
  }
  return { month, day, weekday, hour, minute };
}

function matchesDay(parsed: ParsedCronExpression, day: number, weekday: number): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return parsed.daysOfWeek.has(weekday);
  if (parsed.dowWildcard) return parsed.daysOfMonth.has(day);
  return parsed.daysOfMonth.has(day) || parsed.daysOfWeek.has(weekday);
}

/** Compute the first timestamp strictly after `afterMs` matching the 5-field cron expression. */
export function nextCronOccurrence(
  expression: string,
  afterMs: number,
  timezone?: string,
): number | null {
  const parsed = parseCronExpression(expression);
  const tz = resolveTimezone(timezone);
  const formatter = getFormatter(tz);
  const sortedMinutes = [...parsed.minutes].sort((a, b) => a - b);

  // Start at the next whole minute strictly after afterMs.
  let current = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = current + MAX_SEARCH_YEARS * 366 * 24 * 60 * 60 * 1000;

  while (current <= limit) {
    const parts = extractLocalParts(formatter, current);
    if (!parsed.months.has(parts.month) || !matchesDay(parsed, parts.day, parts.weekday)) {
      if (parts.hour < 21) {
        current += ((21 - parts.hour) * 60 - parts.minute) * 60_000;
      } else {
        current += Math.max(1, 60 - parts.minute) * 60_000;
      }
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      current += Math.max(1, Math.min(30, 60 - parts.minute)) * 60_000;
      continue;
    }
    if (!parsed.minutes.has(parts.minute)) {
      const nextMinute = sortedMinutes.find((value) => value > parts.minute);
      const deltaMinutes =
        nextMinute !== undefined
          ? Math.min(30, nextMinute - parts.minute)
          : Math.max(1, Math.min(30, 60 - parts.minute));
      current += deltaMinutes * 60_000;
      continue;
    }
    return current;
  }
  return null;
}

export function validateScheduleSpec(spec: unknown, now = Date.now()): ScheduledTaskSpec {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new KanbanError("invalid_schedule", "Schedule must be an object", 400);
  }
  const record = spec as Record<string, unknown>;
  if (record.kind === "once") {
    const hasRunAt = record.runAt !== undefined;
    const hasDelay = record.delayMinutes !== undefined;
    if (hasRunAt && hasDelay) {
      throw new KanbanError(
        "invalid_schedule",
        "once schedule accepts either runAt or delayMinutes, not both",
        400,
      );
    }
    if (hasDelay) {
      if (
        typeof record.delayMinutes !== "number" ||
        !Number.isFinite(record.delayMinutes) ||
        record.delayMinutes < SCHEDULED_TASK_MIN_DELAY_MINUTES ||
        record.delayMinutes > SCHEDULED_TASK_MAX_DELAY_MINUTES
      ) {
        throw new KanbanError(
          "invalid_schedule",
          `once schedule delayMinutes must be a number between ${SCHEDULED_TASK_MIN_DELAY_MINUTES} and ${SCHEDULED_TASK_MAX_DELAY_MINUTES}`,
          400,
        );
      }
      return { kind: "once", runAt: now + Math.round(record.delayMinutes * 60_000) };
    }
    if (
      typeof record.runAt !== "number" ||
      !Number.isFinite(record.runAt) ||
      !Number.isSafeInteger(Math.trunc(record.runAt)) ||
      record.runAt <= 0
    ) {
      throw new KanbanError(
        "invalid_schedule",
        "once schedule requires either a positive runAt UTC timestamp in milliseconds or delayMinutes",
        400,
      );
    }
    return { kind: "once", runAt: Math.trunc(record.runAt) };
  }
  if (record.kind === "interval") {
    if (
      typeof record.everyMinutes !== "number" ||
      !Number.isInteger(record.everyMinutes) ||
      record.everyMinutes < SCHEDULED_TASK_MIN_INTERVAL_MINUTES ||
      record.everyMinutes > SCHEDULED_TASK_MAX_INTERVAL_MINUTES
    ) {
      throw new KanbanError(
        "invalid_schedule",
        `interval schedule requires integer everyMinutes between ${SCHEDULED_TASK_MIN_INTERVAL_MINUTES} and ${SCHEDULED_TASK_MAX_INTERVAL_MINUTES}`,
        400,
      );
    }
    return { kind: "interval", everyMinutes: record.everyMinutes };
  }
  if (record.kind === "cron") {
    if (typeof record.expression !== "string" || !record.expression.trim()) {
      throw new KanbanError("invalid_schedule", "cron schedule requires a 5-field expression", 400);
    }
    const expression = record.expression.trim().replace(/\s+/g, " ");
    const timezone =
      record.timezone === undefined || record.timezone === ""
        ? undefined
        : resolveTimezone(record.timezone as string);
    const next = nextCronOccurrence(expression, now, timezone);
    if (next === null) {
      throw new KanbanError(
        "invalid_schedule",
        `Cron expression "${expression}" has no valid upcoming occurrence`,
        400,
      );
    }
    return timezone ? { kind: "cron", expression, timezone } : { kind: "cron", expression };
  }
  throw new KanbanError(
    "invalid_schedule",
    'Schedule kind must be "once", "interval", or "cron"',
    400,
  );
}

export function computeNextRunAt(spec: ScheduledTaskSpec, afterMs: number): number | null {
  switch (spec.kind) {
    case "once":
      return spec.runAt;
    case "interval":
      return afterMs + spec.everyMinutes * 60_000;
    case "cron":
      return nextCronOccurrence(spec.expression, afterMs, spec.timezone);
  }
}
