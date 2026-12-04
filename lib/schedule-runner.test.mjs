import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const store = await jiti.import("./schedule-store.ts");
const { Scheduler } = await jiti.import("./schedule-runner.ts");

const NOW = Date.parse("2026-03-02T10:00:00Z");

function fakeSession(sessionId) {
  const listeners = new Set();
  return {
    sessionId,
    alive: true,
    running: false,
    sent: [],
    isAlive() { return this.alive; },
    isRunning() { return this.running; },
    async send(command) {
      this.sent.push(command);
      if (command.type === "prompt") this.running = true;
      return {};
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) { for (const listener of [...listeners]) listener(event); },
    get listenerCount() { return listeners.size; },
  };
}

async function waitFor(condition, message = "condition") {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${message}`);
}

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-scheduler-"));
  const path = join(dir, "pi-web-schedules.json");
  let now = NOW;
  let timerId = 0;
  const timers = new Map();
  const created = [];
  const existing = new Map();
  const held = new Set();
  let enabled = true;
  const scheduler = new Scheduler({
    isEnabled: () => enabled,
    now: () => now,
    setTimer(callback, ms) {
      timerId += 1;
      timers.set(timerId, { callback, at: now + ms });
      return timerId;
    },
    clearTimer(id) { timers.delete(id); },
    async startNewSession(job) {
      const session = fakeSession(`new-${created.length + 1}`);
      session.job = job;
      created.push(session);
      return session;
    },
    async openSession(id) { return existing.get(id) ?? null; },
    holdSession(id) {
      held.add(id);
      return () => held.delete(id);
    },
    storePath: path,
  });
  t.after(() => {
    scheduler.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    setEnabled(value) {
      enabled = value;
      scheduler.sync(); // what the switch's change announcement does
    },
    dir,
    path,
    scheduler,
    created,
    existing,
    held,
    timers,
    /** Moves the clock and fires every timer that came due, in order. */
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        timers.delete(due[0]);
        due[1].callback();
      }
    },
    add(overrides) {
      const job = store.createScheduleJob({
        cwd: dir,
        prompt: "check the build",
        schedule: { type: "interval", every: "30m" },
        target: { mode: "new" },
        ...overrides,
      }, { now, createdBy: "ui" });
      return store.addSchedule(job, path);
    },
    job(id) { return store.readSchedules(path).find((candidate) => candidate.id === id); },
  };
}

test("a new-session job starts, names and prompts a session per run, held open until it settles", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ name: "nightly", target: { mode: "new", provider: "p", modelId: "m" } });
  await waitFor(() => h.timers.size === 1, "the job's timer");
  h.advance(30 * 60_000);
  await waitFor(() => h.created[0]?.sent.length === 2, "the prompt");
  const session = h.created[0];
  assert.equal(session.job.target.modelId, "m");
  assert.deepEqual(session.sent, [
    { type: "set_session_name", name: "⏱ nightly" },
    { type: "prompt", message: "check the build" },
  ]);
  await waitFor(() => h.job(job.id).runs[0]?.sessionId === "new-1", "the run's session");
  assert.equal(h.job(job.id).lastStatus, "running");
  assert.equal(h.scheduler.isJobRunning(job.id), true);
  assert.ok(h.held.has("new-1"));

  session.running = false;
  session.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "ok", "the run's outcome");
  assert.equal(h.scheduler.isJobRunning(job.id), false);
  assert.equal(h.held.has("new-1"), false);
  assert.equal(session.listenerCount, 0);
  assert.equal(h.job(job.id).runCount, 1);
});

test("a slot that comes while the previous run is still going is skipped", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ schedule: { type: "interval", every: "1m" } });
  await waitFor(() => h.timers.size === 1, "the job's timer");
  h.advance(60_000);
  await waitFor(() => h.created[0]?.sent.length === 2, "the first run");
  await waitFor(() => h.timers.size === 1, "the next timer");
  h.advance(60_000);
  await waitFor(() => h.job(job.id).runs.some((run) => run.status === "skipped"), "the skipped run");
  assert.equal(h.created.length, 1);
  assert.equal(h.job(job.id).runCount, 1);
});

test("a run's model error marks it failed", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({});
  await waitFor(() => h.timers.size === 1, "the job's timer");
  h.advance(30 * 60_000);
  await waitFor(() => h.created[0]?.sent.length === 2, "the prompt");
  const session = h.created[0];
  session.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "rate limited" } });
  session.running = false;
  session.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "error", "the failure");
  assert.equal(h.job(job.id).lastError, "rate limited");
});

test("a session-mode job prompts its session, as a follow-up while it is busy, and holds it open while enabled", async (t) => {
  const h = harness(t);
  const target = fakeSession("abc");
  target.running = true;
  h.existing.set("abc", target);
  await h.scheduler.start();
  const job = await h.add({ target: { mode: "session", sessionId: "abc" } });
  await waitFor(() => h.held.has("abc"), "the hold on the target");
  h.advance(30 * 60_000);
  await waitFor(() => target.sent.length === 1, "the prompt");
  assert.deepEqual(target.sent, [{ type: "prompt", message: "check the build", streamingBehavior: "followUp" }]);
  target.running = false;
  target.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "ok", "the outcome");
  // Still enabled: the target stays held between runs.
  assert.ok(h.held.has("abc"));
  await store.updateSchedule(job.id, { enabled: false }, NOW, h.path);
  await waitFor(() => !h.held.has("abc"), "the hold's release");
});

test("a session-mode job whose session is gone fails and is disabled", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ target: { mode: "session", sessionId: "gone" } });
  await waitFor(() => h.timers.size === 1, "the job's timer");
  h.advance(30 * 60_000);
  await waitFor(() => h.job(job.id).lastStatus === "error", "the failure");
  assert.equal(h.job(job.id).enabled, false);
  assert.match(h.job(job.id).lastError, /no longer exists/);
});

test("a one-shot runs once and is spent; Run now runs any job at once", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const once = await h.add({ name: "once", schedule: { type: "once", at: "+5m" } });
  await waitFor(() => h.timers.size === 1, "the one-shot's timer");
  h.advance(5 * 60_000);
  await waitFor(() => h.created.length === 1 && h.job(once.id).enabled === false, "the one-shot's run");
  await waitFor(() => h.timers.size === 0, "no timer left");

  const manual = await h.add({ name: "manual", enabled: false });
  await h.scheduler.runNow(manual.id);
  assert.equal(h.created.length, 2);
  await assert.rejects(h.scheduler.runNow(manual.id), /still going/);
});

test("start marks runs a previous process left running as interrupted", async (t) => {
  const h = harness(t);
  const job = await h.add({});
  await store.recordScheduleRun(job.id, { id: "r1", at: new Date(NOW).toISOString(), status: "running" }, { countRun: true }, h.path);
  await h.scheduler.start();
  assert.equal(h.job(job.id).runs[0].status, "error");
  assert.equal(h.timers.size, 1);
});

test("turned off in Settings, nothing fires and no target is held; back on, it re-arms", async (t) => {
  const h = harness(t);
  const target = fakeSession("target-1");
  h.existing.set("target-1", target);
  await h.scheduler.start();
  const job = await h.add({ target: { mode: "session", sessionId: "target-1" } });
  await waitFor(() => h.timers.size === 1 && h.held.has("target-1"), "the timer and the hold");

  h.setEnabled(false);
  assert.equal(h.timers.size, 0);
  assert.equal(h.held.has("target-1"), false);
  await assert.rejects(h.scheduler.runNow(job.id), /turned off/);
  assert.equal(h.job(job.id).runCount, 0);

  h.setEnabled(true);
  assert.equal(h.timers.size, 1);
  assert.ok(h.held.has("target-1"));
});
