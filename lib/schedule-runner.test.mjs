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
    freshBranchCancelled: false,
    isAlive() { return this.alive; },
    isRunning() { return this.running; },
    async send(command) {
      this.sent.push(command);
      if (command.type === "prompt") this.running = true;
      return {};
    },
    async startFreshBranch() {
      this.sent.push({ type: "fresh_branch" });
      return { cancelled: this.freshBranchCancelled };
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
  const checks = [];
  const check = { result: { outcome: "run", stdout: "", output: "", exitCode: 0 } };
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
    async runCheck(command, options) {
      checks.push({ command, options });
      return check.result;
    },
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
    checks,
    check,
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

test("a fresh-context job starts a new branch before each prompt; a busy session skips the run", async (t) => {
  const h = harness(t);
  const target = fakeSession("abc");
  h.existing.set("abc", target);
  await h.scheduler.start();
  const job = await h.add({ target: { mode: "session", sessionId: "abc", freshContext: true } });
  await waitFor(() => h.timers.size === 1, "the job's timer");
  h.advance(30 * 60_000);
  await waitFor(() => target.sent.length === 2, "the prompt");
  assert.deepEqual(target.sent, [{ type: "fresh_branch" }, { type: "prompt", message: "check the build" }]);
  target.running = false;
  target.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "ok", "the outcome");

  // Busy with something else: no follow-up lands on that branch's context.
  target.sent = [];
  target.running = true;
  h.advance(30 * 60_000);
  await waitFor(() => h.job(job.id).lastStatus === "skipped", "the skip");
  assert.deepEqual(target.sent, []);
  assert.match(h.job(job.id).lastError, /busy/);

  // An extension cancels the move: the run fails, and nothing is sent.
  target.running = false;
  target.freshBranchCancelled = true;
  h.advance(30 * 60_000);
  await waitFor(() => h.job(job.id).lastStatus === "error", "the failure");
  assert.deepEqual(target.sent, [{ type: "fresh_branch" }]);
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

function failRun(session, errorMessage) {
  session.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage } });
  session.running = false;
  session.emit({ type: "agent_settled" });
}

const CONNECT_TIMEOUT = "Request timed out.: Connect Timeout Error (attempted address: 192.168.6.9:8080, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";

test("a run that fails on a transient model error is retried after 5 and 15 minutes, in the same session", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ name: "daily", schedule: { type: "cron", expr: "0 4 * * *" } });
  await waitFor(() => h.timers.size === 1, "the job's timer");
  await h.scheduler.runNow(job.id);
  const session = h.created[0];
  await waitFor(() => session.sent.length === 2, "the prompt");

  failRun(session, CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[0].retryAt, "the first retry");
  assert.equal(h.job(job.id).runs[0].status, "error");
  assert.equal(Date.parse(h.job(job.id).runs[0].retryAt), NOW + 5 * 60_000);

  h.advance(5 * 60_000);
  await waitFor(() => session.sent.length === 3, "the retry's prompt");
  assert.equal(h.created.length, 1);
  assert.deepEqual(session.sent[2], { type: "prompt", message: "check the build" });
  assert.equal(h.job(job.id).runs[1].attempt, 1);
  assert.equal(h.job(job.id).runCount, 1);

  failRun(session, CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[1].retryAt, "the second retry");
  h.advance(15 * 60_000);
  await waitFor(() => session.sent.length === 4, "the second retry's prompt");
  assert.equal(h.job(job.id).runs[2].attempt, 2);

  failRun(session, CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[2].status === "error", "the last failure");
  assert.equal(h.job(job.id).runs[2].retryAt, undefined);
  h.advance(60 * 60_000);
  assert.equal(session.sent.length, 4);
});

test("a run pi's own auto-retry recovers ends ok, and nothing is retried", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({});
  await h.scheduler.runNow(job.id);
  const session = h.created[0];
  await waitFor(() => session.sent.length === 2, "the prompt");
  session.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: CONNECT_TIMEOUT } });
  session.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  session.running = false;
  session.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "ok", "the outcome");
});

test("no retry for an error that is not transient, a setup failure, or when the next slot comes first", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const lasting = await h.add({ name: "lasting", schedule: { type: "cron", expr: "0 4 * * *" } });
  await h.scheduler.runNow(lasting.id);
  failRun(h.created[0], "401 Unauthorized: invalid api key");
  h.advance(0);
  await waitFor(() => h.job(lasting.id).lastStatus === "error", "the failure");
  assert.equal(h.job(lasting.id).runs[0].retryAt, undefined);

  const soon = await h.add({ name: "soon", schedule: { type: "interval", every: "2m" } });
  await h.scheduler.runNow(soon.id);
  failRun(h.created[1], CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(soon.id).lastStatus === "error", "the failure");
  assert.equal(h.job(soon.id).runs[0].retryAt, undefined);
});

test("a pending retry goes away when the feature is turned off or the job is disabled", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ schedule: { type: "cron", expr: "0 4 * * *" } });
  await h.scheduler.runNow(job.id);
  failRun(h.created[0], CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[0].retryAt, "the retry");
  h.setEnabled(false);
  h.setEnabled(true);
  h.advance(5 * 60_000);
  assert.equal(h.created[0].sent.length, 2);

  await h.scheduler.runNow(job.id);
  failRun(h.created[1], CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[1].retryAt, "the second run's retry");
  await store.updateSchedule(job.id, { enabled: false }, NOW, h.path);
  h.advance(5 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.created[1].sent.length, 2);
});

test("a check that finds nothing skips the run without opening a session; a failing one fails it", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ name: "sync", check: "./has-release.sh" });
  h.check.result = { outcome: "skip", stdout: "", output: "up to date\n", exitCode: 1 };
  await h.scheduler.runNow(job.id);
  await waitFor(() => h.job(job.id).lastStatus === "skipped", "the skip");
  assert.equal(h.created.length, 0);
  assert.equal(h.checks[0].command, "./has-release.sh");
  assert.equal(h.checks[0].options.cwd, h.dir);
  assert.equal(h.checks[0].options.env.PI_WEB_SCHEDULE_ID, job.id);
  assert.equal(h.job(job.id).lastError, "Nothing to do");
  assert.equal(h.job(job.id).runs[0].checkOutput, "up to date");

  h.check.result = { outcome: "error", stdout: "", output: "boom", exitCode: 2, error: "Check exited with code 2" };
  await h.scheduler.runNow(job.id);
  await waitFor(() => h.job(job.id).lastStatus === "error", "the failure");
  assert.equal(h.created.length, 0);
  assert.equal(h.job(job.id).lastError, "Check exited with code 2");
  // Not a model error: nothing is retried.
  assert.equal(h.job(job.id).runs.at(-1).retryAt, undefined);
});

test("a check that finds work runs the agent with its stdout; a retry resends that prompt without checking again", async (t) => {
  const h = harness(t);
  await h.scheduler.start();
  const job = await h.add({ name: "sync", check: "./has-release.sh", schedule: { type: "cron", expr: "0 4 * * *" } });
  h.check.result = { outcome: "run", stdout: "v1.2.3\n", output: "v1.2.3\n", exitCode: 0 };
  await h.scheduler.runNow(job.id);
  await waitFor(() => h.created[0]?.sent.length === 2, "the prompt");
  const session = h.created[0];
  assert.deepEqual(session.sent[1], { type: "prompt", message: "check the build\n\nCheck output:\nv1.2.3" });
  await waitFor(() => h.job(job.id).runs[0]?.checkOutput === "v1.2.3", "the stored output");

  failRun(session, CONNECT_TIMEOUT);
  h.advance(0);
  await waitFor(() => h.job(job.id).runs[0].retryAt !== undefined, "the retry");
  h.check.result = { outcome: "skip", stdout: "", output: "", exitCode: 1 };
  h.advance(5 * 60_000);
  await waitFor(() => session.sent.length === 3, "the retried prompt");
  assert.deepEqual(session.sent[2], { type: "prompt", message: "check the build\n\nCheck output:\nv1.2.3" });
  assert.equal(h.checks.length, 1);
});

test("a job's priority is set on its session before each prompt, after the fresh branch", async (t) => {
  const h = harness(t);
  const target = fakeSession("abc");
  h.existing.set("abc", target);
  await h.scheduler.start();
  const job = await h.add({ priority: "low", target: { mode: "session", sessionId: "abc", freshContext: true } });
  await h.scheduler.runNow(job.id);
  await waitFor(() => target.sent.length === 3, "the prompt");
  assert.deepEqual(target.sent, [
    { type: "fresh_branch" },
    { type: "set_session_priority", priority: "low" },
    { type: "prompt", message: "check the build" },
  ]);

  // No handle (the priority switch off): the run goes ahead at the session's own level.
  target.running = false;
  target.emit({ type: "agent_settled" });
  h.advance(0);
  await waitFor(() => h.job(job.id).lastStatus === "ok", "the first run's outcome");
  const send = target.send.bind(target);
  target.send = async (command) => {
    if (command.type === "set_session_priority") throw new Error("Session priority is not available in this session");
    return send(command);
  };
  target.sent = [];
  await h.scheduler.runNow(job.id);
  await waitFor(() => target.sent.length === 2, "the second prompt");
  assert.deepEqual(target.sent.map((command) => command.type), ["fresh_branch", "prompt"]);
});
