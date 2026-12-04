import type { Translate } from "./i18n/types";

// A cron expression in words for Settings › Schedules (fork-only, docs/agents/schedules.md).
// Covers the common forms; anything else (L, W, #, names other than days and months, a day of
// the month and a weekday together, a seconds field that is not one value) gets null, and the
// "Next:" preview below the field still shows when it runs. Day, month and time names come from
// Intl in the page's locale.

type Field =
  | { kind: "any" }
  | { kind: "step"; step: number }
  | { kind: "values"; values: number[] }
  | { kind: "range"; from: number; to: number };

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// A list longer than this reads worse than the raw field.
const MAX_LISTED = 6;

function parseValue(text: string, min: number, max: number, names?: string[]): number | null {
  const lower = text.toLowerCase();
  if (names) {
    const index = names.indexOf(lower);
    if (index >= 0) return index + min;
  }
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

function parseField(text: string, min: number, max: number, names?: string[]): Field | null {
  if (text === "*" || text === "?") return { kind: "any" };
  const step = /^(?:\*|0)\/(\d+)$/.exec(text);
  if (step) {
    const value = Number(step[1]);
    return value >= 1 ? { kind: "step", step: value } : null;
  }
  const range = /^([^-,/]+)-([^-,/]+)$/.exec(text);
  if (range) {
    const from = parseValue(range[1], min, max, names);
    const to = parseValue(range[2], min, max, names);
    return from !== null && to !== null && from < to ? { kind: "range", from, to } : null;
  }
  const values: number[] = [];
  for (const part of text.split(",")) {
    const value = parseValue(part, min, max, names);
    if (value === null) return null;
    values.push(value);
  }
  return { kind: "values", values: [...new Set(values)].sort((a, b) => a - b) };
}

export function describeCron(expr: string, locale: string, t: Translate): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length === 6) {
    // Seconds first: only one fixed second reads as the same schedule.
    if (!/^\d+$/.test(fields[0])) return null;
    fields.shift();
  }
  if (fields.length !== 5) return null;
  const minute = parseField(fields[0], 0, 59);
  const hour = parseField(fields[1], 0, 23);
  const dayOfMonth = parseField(fields[2], 1, 31);
  const month = parseField(fields[3], 1, 12, MONTH_NAMES);
  // 0 and 7 are both Sunday; names count from Sunday = 0.
  const weekday = parseField(fields[4], 0, 7, DAY_NAMES);
  if (!minute || !hour || !dayOfMonth || !month || !weekday) return null;

  const list = (items: string[]) => {
    try {
      return new Intl.ListFormat(locale, { type: "conjunction" }).format(items);
    } catch {
      return items.join(", ");
    }
  };
  const time = (h: number, m: number) => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false })
    .format(new Date(2024, 0, 1, h, m));
  // 2024-01-07 was a Sunday.
  const dayName = (day: number) => new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(2024, 0, 7 + (day % 7)));
  const monthName = (value: number) => new Intl.DateTimeFormat(locale, { month: "long" }).format(new Date(2024, value - 1, 1));

  const parts: string[] = [];

  // When in the day.
  if (minute.kind === "any" && hour.kind === "any") {
    parts.push(t("schedules.cron.everyMinute"));
  } else if (minute.kind === "step" && hour.kind === "any") {
    parts.push(t("schedules.cron.everyNMinutes", { n: minute.step }));
  } else if (minute.kind === "values" && minute.values.length === 1) {
    const m = minute.values[0];
    if (hour.kind === "any") parts.push(t("schedules.cron.minuteOfHour", { m }));
    else if (hour.kind === "step") parts.push(t("schedules.cron.minuteEveryNHours", { m, n: hour.step }));
    else if (hour.kind === "range") parts.push(t("schedules.cron.hourlyBetween", { from: time(hour.from, m), to: time(hour.to, m) }));
    else if (hour.values.length <= MAX_LISTED) parts.push(t("schedules.cron.atTimes", { times: list(hour.values.map((h) => time(h, m))) }));
    else return null;
  } else if (minute.kind === "values" && minute.values.length <= MAX_LISTED && hour.kind === "values" && hour.values.length === 1) {
    parts.push(t("schedules.cron.atTimes", { times: list(minute.values.map((m) => time(hour.values[0], m))) }));
  } else {
    return null;
  }

  // Which days. A day of the month and a weekday together mean either one in cron: left out.
  if (dayOfMonth.kind !== "any" && weekday.kind !== "any") return null;
  if (weekday.kind === "range") {
    parts.push(t("schedules.cron.onDays", { days: t("schedules.cron.range", { from: dayName(weekday.from), to: dayName(weekday.to) }) }));
  } else if (weekday.kind === "values") {
    const days = [...new Set(weekday.values.map((day) => day % 7))];
    if (days.length > MAX_LISTED) return null;
    parts.push(t("schedules.cron.onDays", { days: list(days.map(dayName)) }));
  } else if (weekday.kind === "step") {
    return null;
  }
  if (dayOfMonth.kind === "range") {
    parts.push(t("schedules.cron.onMonthDays", { days: t("schedules.cron.range", { from: dayOfMonth.from, to: dayOfMonth.to }) }));
  } else if (dayOfMonth.kind === "values") {
    if (dayOfMonth.values.length > MAX_LISTED) return null;
    parts.push(t("schedules.cron.onMonthDays", { days: list(dayOfMonth.values.map(String)) }));
  } else if (dayOfMonth.kind === "step") {
    return null;
  }
  if (month.kind === "range") {
    parts.push(t("schedules.cron.inMonths", { months: t("schedules.cron.range", { from: monthName(month.from), to: monthName(month.to) }) }));
  } else if (month.kind === "values") {
    if (month.values.length > MAX_LISTED) return null;
    parts.push(t("schedules.cron.inMonths", { months: list(month.values.map(monthName)) }));
  } else if (month.kind === "step") {
    return null;
  }
  // "At 09:00" alone reads as once; say it repeats daily.
  if (parts.length === 1 && hour.kind === "values") {
    parts.push(t("schedules.cron.everyDay"));
  }
  return parts.join(t("schedules.cron.separator"));
}
