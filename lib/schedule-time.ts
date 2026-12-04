import { Cron } from "croner";
import {
  MAX_SCHEDULE_INTERVAL_MS,
  MIN_SCHEDULE_INTERVAL_MS,
  type ScheduleJob,
  type ScheduleSpec,
} from "./schedule-types";

// When a scheduled prompt runs next. croner only parses and steps cron
// expressions here: the runner arms its own timers.

const DURATION_UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)\s*([smhd])$/i;

/** "90s", "30m", "2h", "1d" → milliseconds; undefined for anything else. */
export function parseDuration(text: string): number | undefined {
  const match = DURATION_PATTERN.exec(text.trim());
  if (!match) return undefined;
  const ms = Math.round(Number(match[1]) * DURATION_UNITS[match[2].toLowerCase()]);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The largest whole unit that divides `ms`: 5400000 → "90m", 86400000 → "1d". */
export function formatDuration(ms: number): string {
  for (const unit of ["d", "h", "m", "s"] as const) {
    const size = DURATION_UNITS[unit];
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.round(ms / 1000)}s`;
}

function cronOf(expr: string, tz?: string): Cron {
  return new Cron(expr, { paused: true, ...(tz ? { timezone: tz } : {}) });
}

export class ScheduleSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleSpecError";
  }
}

/**
 * A checked copy of `value`, or a ScheduleSpecError saying what is wrong.
 * A `once` time may be relative ("+10m"); it is resolved against `now`.
 * Unless `allowPastOnce`, a `once` time must not already have passed.
 */
export function normalizeScheduleSpec(value: unknown, now: number, options: { allowPastOnce?: boolean } = {}): ScheduleSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScheduleSpecError("schedule must be an object");
  const spec = value as Record<string, unknown>;
  switch (spec.type) {
    case "cron": {
      const expr = typeof spec.expr === "string" ? spec.expr.trim().replace(/\s+/g, " ") : "";
      if (!expr) throw new ScheduleSpecError("A cron schedule needs an expression");
      const fields = expr.split(" ").length;
      if (fields !== 5 && fields !== 6) {
        throw new ScheduleSpecError("A cron expression has 5 fields (minute hour day month weekday) or 6 (seconds first)");
      }
      const tz = typeof spec.tz === "string" && spec.tz.trim() ? spec.tz.trim() : undefined;
      let next: Date | null;
      try {
        next = cronOf(expr, tz).nextRun(new Date(now));
      } catch (error) {
        throw new ScheduleSpecError(`Invalid cron expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!next) throw new ScheduleSpecError("The cron expression never matches");
      // A seconds field that matches every second would prompt the session nonstop.
      const after = cronOf(expr, tz).nextRun(next);
      if (after && after.getTime() - next.getTime() < MIN_SCHEDULE_INTERVAL_MS) {
        throw new ScheduleSpecError("A cron schedule may run at most once a minute");
      }
      return { type: "cron", expr, ...(tz ? { tz } : {}) };
    }
    case "interval": {
      const everyMs = typeof spec.everyMs === "number"
        ? spec.everyMs
        : typeof spec.every === "string" ? parseDuration(spec.every) : undefined;
      if (everyMs === undefined || !Number.isFinite(everyMs)) {
        throw new ScheduleSpecError("An interval is a number with a unit: 30m, 2h, 1d");
      }
      if (everyMs < MIN_SCHEDULE_INTERVAL_MS) throw new ScheduleSpecError("An interval is at least 1 minute");
      if (everyMs > MAX_SCHEDULE_INTERVAL_MS) throw new ScheduleSpecError("An interval is at most 366 days");
      return { type: "interval", everyMs: Math.round(everyMs) };
    }
    case "once": {
      const raw = typeof spec.at === "string" ? spec.at.trim() : "";
      if (!raw) throw new ScheduleSpecError("A one-time schedule needs a time");
      let at: number;
      if (raw.startsWith("+")) {
        const offset = parseDuration(raw.slice(1));
        if (offset === undefined) throw new ScheduleSpecError("A relative time is + and a duration: +10m, +2h");
        at = now + offset;
      } else {
        at = Date.parse(raw);
        if (!Number.isFinite(at)) throw new ScheduleSpecError(`Not a date and time: ${raw}`);
      }
      if (!options.allowPastOnce && at < now - 1000) throw new ScheduleSpecError("That time has already passed");
      return { type: "once", at: new Date(at).toISOString() };
    }
    default:
      throw new ScheduleSpecError("schedule.type is cron, interval or once");
  }
}

/**
 * When `job` fires next, as an epoch time, or null when it never will.
 * A recurring job that missed slots (the server was down) moves on to its
 * next one; a one-shot that has not run yet is due at once when its time passed.
 */
export function nextRunTime(job: Pick<ScheduleJob, "enabled" | "schedule" | "createdAt" | "lastRunAt">, now: number): number | null {
  if (!job.enabled) return null;
  const spec = job.schedule;
  switch (spec.type) {
    case "cron": {
      // From a second past the last run: a timer that fires a hair early must not find the same slot again.
      const lastRun = job.lastRunAt ? Date.parse(job.lastRunAt) : NaN;
      const from = Number.isFinite(lastRun) ? Math.max(now, lastRun + 1000) : now;
      try {
        return cronOf(spec.expr, spec.tz).nextRun(new Date(from))?.getTime() ?? null;
      } catch {
        return null;
      }
    }
    case "interval": {
      const base = Date.parse(job.lastRunAt ?? job.createdAt);
      if (!Number.isFinite(base)) return now + spec.everyMs;
      const due = base + spec.everyMs;
      if (due > now) return due;
      // Skip the missed slots, keeping the job's phase.
      return now + (spec.everyMs - ((now - base) % spec.everyMs));
    }
    case "once": {
      const at = Date.parse(spec.at);
      if (!Number.isFinite(at)) return null;
      // Ran at (or after) its time: done. Moving the time later lets it run again.
      const lastRun = job.lastRunAt ? Date.parse(job.lastRunAt) : NaN;
      if (Number.isFinite(lastRun) && lastRun >= at) return null;
      return Math.max(at, now);
    }
  }
}

/** The next `count` times a spec fires after `now`, for the editor's preview. */
export function upcomingRunTimes(spec: ScheduleSpec, now: number, count: number): number[] {
  if (spec.type === "once") {
    const at = Date.parse(spec.at);
    return Number.isFinite(at) && at >= now ? [at] : [];
  }
  if (spec.type === "interval") {
    return Array.from({ length: count }, (_, index) => now + spec.everyMs * (index + 1));
  }
  try {
    return cronOf(spec.expr, spec.tz).nextRuns(count, new Date(now)).map((date) => date.getTime());
  } catch {
    return [];
  }
}

/** A short text for the schedule: the cron expression, "every 30m", or the one-shot's ISO time. */
export function describeScheduleSpec(spec: ScheduleSpec): string {
  if (spec.type === "cron") return spec.tz ? `${spec.expr} (${spec.tz})` : spec.expr;
  if (spec.type === "interval") return `every ${formatDuration(spec.everyMs)}`;
  return `once at ${spec.at}`;
}
