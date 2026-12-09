import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const store = await jiti.import("./schedule-store.ts");

const NOW = Date.parse("2026-03-02T10:00:00Z");

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-schedules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "pi-web-schedules.json") };
}

function draft(cwd, overrides = {}) {
  return {
    cwd,
    prompt: "check the build",
    schedule: { type: "interval", every: "30m" },
    target: { mode: "new" },
    ...overrides,
  };
}

test("a job round-trips through the file and changes are announced", async (t) => {
  const { dir, path } = workspace(t);
  let announced = 0;
  const stop = store.onSchedulesChanged(() => { announced += 1; });
  t.after(stop);
  const job = store.createScheduleJob(draft(dir), { now: NOW, createdBy: "ui" });
  assert.equal(job.name, "check the build");
  await store.addSchedule(job, path);
  assert.deepEqual(store.readSchedules(path), [job]);
  const updated = await store.updateSchedule(job.id, { enabled: false, name: "Build" }, NOW, path);
  assert.equal(updated.enabled, false);
  assert.equal(updated.name, "Build");
  await store.removeSchedule(job.id, path);
  assert.deepEqual(store.readSchedules(path), []);
  assert.equal(announced, 3);
});

test("drafts are validated", (t) => {
  const { dir } = workspace(t);
  const create = (overrides) => store.createScheduleJob(draft(dir, overrides), { now: NOW, createdBy: "ui" });
  assert.throws(() => create({ prompt: " " }), store.ScheduleInputError);
  assert.throws(() => create({ cwd: "relative/path" }), /workspace folder/);
  assert.throws(() => create({ cwd: join(dir, "missing") }), /does not exist/);
  assert.throws(() => create({ target: { mode: "session" } }), /Choose the session/);
  assert.throws(() => create({ target: { mode: "new", provider: "anthropic" } }), /go together/);
  assert.throws(() => create({ schedule: { type: "interval", every: "10s" } }), store.ScheduleInputError);
  assert.deepEqual(create({ target: { mode: "new", provider: "p", modelId: "m", thinkingLevel: "high" } }).target,
    { mode: "new", provider: "p", modelId: "m", thinkingLevel: "high" });
  assert.equal(create({ priority: "low" }).priority, "low");
  assert.equal("priority" in create({ priority: "" }), false);
  assert.throws(() => create({ priority: "urgent" }), /priority is/);
  assert.equal("priority" in store.applyScheduleDraft(create({ priority: "low" }), { priority: "" }, NOW), false);
  assert.equal(create({ check: "  ./has-work.sh  " }).check, "./has-work.sh");
  assert.equal("check" in create({ check: " " }), false);
  assert.throws(() => create({ check: "x".repeat(4001) }), /at most/);
  const checked = create({ check: "./has-work.sh" });
  assert.equal(store.applyScheduleDraft(checked, { prompt: "other" }, NOW).check, "./has-work.sh");
  assert.equal("check" in store.applyScheduleDraft(checked, { check: "" }, NOW), false);
  assert.deepEqual(create({ target: { mode: "session", sessionId: "abc", freshContext: true } }).target,
    { mode: "session", sessionId: "abc", freshContext: true });
  assert.deepEqual(create({ target: { mode: "session", sessionId: "abc", freshContext: "yes" } }).target,
    { mode: "session", sessionId: "abc" });
});

test("names are unique within a workspace", async (t) => {
  const { dir, path } = workspace(t);
  await store.addSchedule(store.createScheduleJob(draft(dir, { name: "a" }), { now: NOW, createdBy: "ui" }), path);
  await assert.rejects(
    store.addSchedule(store.createScheduleJob(draft(dir, { name: "a" }), { now: NOW, createdBy: "ui" }), path),
    /already has a schedule named/,
  );
});

test("an unchanged past one-shot can still be edited", async (t) => {
  const { dir, path } = workspace(t);
  const job = store.createScheduleJob(draft(dir, { schedule: { type: "once", at: "+5m" } }), { now: NOW, createdBy: "ui" });
  await store.addSchedule(job, path);
  const later = NOW + 60 * 60_000;
  const renamed = await store.updateSchedule(job.id, { name: "renamed", schedule: job.schedule }, later, path);
  assert.equal(renamed.name, "renamed");
  await assert.rejects(store.updateSchedule(job.id, { schedule: { type: "once", at: new Date(NOW).toISOString() } }, later, path), /already passed/);
});

test("runs are recorded, trimmed and finished; interrupted ones are marked at start", async (t) => {
  const { dir, path } = workspace(t);
  const job = store.createScheduleJob(draft(dir), { now: NOW, createdBy: "ui" });
  await store.addSchedule(job, path);
  for (let index = 0; index < 25; index += 1) {
    await store.recordScheduleRun(job.id, { id: `r${index}`, at: new Date(NOW + index).toISOString(), status: "ok" }, { countRun: true }, path);
  }
  let saved = store.readSchedules(path)[0];
  assert.equal(saved.runs.length, 20);
  assert.equal(saved.runCount, 25);
  await store.recordScheduleRun(job.id, { id: "live", at: new Date(NOW).toISOString(), status: "running" }, { countRun: true }, path);
  await store.updateScheduleRun(job.id, "live", { sessionId: "s1" }, {}, path);
  assert.equal(await store.markInterruptedRuns(NOW, path), 2);
  saved = store.readSchedules(path)[0];
  const live = saved.runs.at(-1);
  assert.equal(live.status, "error");
  assert.equal(live.sessionId, "s1");
  assert.equal(saved.lastStatus, "error");
  assert.match(saved.lastError, /Interrupted/);
});

test("a corrupt file reads as empty and is set aside on the next write, never overwritten", async (t) => {
  const { dir, path } = workspace(t);
  writeFileSync(path, "{ not json");
  assert.deepEqual(store.readSchedules(path), []);
  await store.addSchedule(store.createScheduleJob(draft(dir), { now: NOW, createdBy: "ui" }), path);
  const backups = readdirSync(dir).filter((name) => name.includes(".corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dir, backups[0]), "utf8"), "{ not json");
  assert.equal(store.readSchedules(path).length, 1);
});

test("a malformed job is skipped and the rest load", (t) => {
  const { dir, path } = workspace(t);
  const good = store.createScheduleJob(draft(dir), { now: NOW, createdBy: "ui" });
  writeFileSync(path, JSON.stringify({ version: 1, jobs: [{ id: "bad" }, good] }));
  assert.deepEqual(store.readSchedules(path).map((job) => job.id), [good.id]);
});
