import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const {
  formatDuration,
  nextRunTime,
  normalizeScheduleSpec,
  parseDuration,
  upcomingRunTimes,
} = await jiti.import("./schedule-time.ts");

const NOW = Date.parse("2026-03-02T10:00:30Z");

test("durations parse and format by their largest whole unit", () => {
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("2H"), 7_200_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  assert.equal(parseDuration("10"), undefined);
  assert.equal(parseDuration("-5m"), undefined);
  assert.equal(formatDuration(5_400_000), "90m");
  assert.equal(formatDuration(86_400_000), "1d");
});

test("cron specs are checked and normalized", () => {
  assert.deepEqual(normalizeScheduleSpec({ type: "cron", expr: " 0  9 * * 1-5 " }, NOW), { type: "cron", expr: "0 9 * * 1-5" });
  assert.throws(() => normalizeScheduleSpec({ type: "cron", expr: "* *" }, NOW), /5 fields/);
  assert.throws(() => normalizeScheduleSpec({ type: "cron", expr: "nope * * * *" }, NOW), /Invalid cron/);
  assert.throws(() => normalizeScheduleSpec({ type: "cron", expr: "* * * * * *" }, NOW), /once a minute/);
});

test("intervals need a unit and at least a minute", () => {
  assert.deepEqual(normalizeScheduleSpec({ type: "interval", every: "15m" }, NOW), { type: "interval", everyMs: 900_000 });
  assert.throws(() => normalizeScheduleSpec({ type: "interval", every: "30s" }, NOW), /at least 1 minute/);
  assert.throws(() => normalizeScheduleSpec({ type: "interval", everyMs: Number.NaN }, NOW), /number with a unit/);
});

test("a relative one-shot resolves against now and a past one is refused", () => {
  assert.deepEqual(normalizeScheduleSpec({ type: "once", at: "+10m" }, NOW), { type: "once", at: new Date(NOW + 600_000).toISOString() });
  assert.throws(() => normalizeScheduleSpec({ type: "once", at: "2020-01-01T00:00:00Z" }, NOW), /already passed/);
  assert.deepEqual(
    normalizeScheduleSpec({ type: "once", at: "2020-01-01T00:00:00Z" }, NOW, { allowPastOnce: true }),
    { type: "once", at: "2020-01-01T00:00:00.000Z" },
  );
});

test("next run: cron steps from now, and from a second past its last run", () => {
  const job = { enabled: true, schedule: { type: "cron", expr: "*/5 * * * *" }, createdAt: new Date(0).toISOString() };
  const next = nextRunTime(job, NOW);
  assert.equal(new Date(next).getUTCMinutes() % 5, 0);
  assert.ok(next > NOW && next - NOW <= 5 * 60_000);
  // A timer that fires a hair early must not find the slot it just ran.
  const slot = next;
  assert.ok(nextRunTime({ ...job, lastRunAt: new Date(slot).toISOString() }, slot - 2) > slot);
  assert.equal(nextRunTime({ ...job, enabled: false }, NOW), null);
});

test("next run: an interval keeps its phase and skips slots missed while down", () => {
  const job = { enabled: true, schedule: { type: "interval", everyMs: 600_000 }, createdAt: new Date(NOW - 60_000).toISOString() };
  assert.equal(nextRunTime(job, NOW), NOW + 540_000);
  const missed = { ...job, lastRunAt: new Date(NOW - 25 * 60_000).toISOString() };
  assert.equal(nextRunTime(missed, NOW), NOW + 5 * 60_000);
});

test("next run: a one-shot is due at once when its time passed unrun, and never after it ran", () => {
  const at = new Date(NOW - 60_000).toISOString();
  const job = { enabled: true, schedule: { type: "once", at }, createdAt: new Date(0).toISOString() };
  assert.equal(nextRunTime(job, NOW), NOW);
  assert.equal(nextRunTime({ ...job, lastRunAt: new Date(NOW - 30_000).toISOString() }, NOW), null);
  // Moved later than its last run: due again.
  const later = { ...job, schedule: { type: "once", at: new Date(NOW + 60_000).toISOString() }, lastRunAt: at };
  assert.equal(nextRunTime(later, NOW), NOW + 60_000);
});

test("upcoming times preview a spec", () => {
  assert.deepEqual(upcomingRunTimes({ type: "interval", everyMs: 60_000 }, NOW, 2), [NOW + 60_000, NOW + 120_000]);
  assert.equal(upcomingRunTimes({ type: "cron", expr: "0 9 * * *" }, NOW, 3).length, 3);
  assert.deepEqual(upcomingRunTimes({ type: "once", at: new Date(NOW - 1).toISOString() }, NOW, 3), []);
});
