import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { runScheduleCheck } = await jiti.import("./schedule-check.ts");

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-schedule-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const posix = process.platform !== "win32";

test("exit 0 runs with its stdout, exit 1 skips, any other exit fails with its output", { skip: !posix }, async (t) => {
  const cwd = folder(t);
  const run = await runScheduleCheck("echo v1.2.3; echo note >&2", { cwd, timeoutMs: 10_000 });
  assert.equal(run.outcome, "run");
  assert.equal(run.stdout.trim(), "v1.2.3");
  assert.match(run.output, /v1\.2\.3/);
  assert.match(run.output, /note/);

  const skip = await runScheduleCheck("echo up to date; exit 1", { cwd, timeoutMs: 10_000 });
  assert.equal(skip.outcome, "skip");
  assert.equal(skip.exitCode, 1);

  const failed = await runScheduleCheck("echo boom >&2; exit 3", { cwd, timeoutMs: 10_000 });
  assert.equal(failed.outcome, "error");
  assert.equal(failed.error, "Check exited with code 3");
  assert.match(failed.output, /boom/);
});

test("the check runs in the job's folder with the job's variables", { skip: !posix }, async (t) => {
  const cwd = folder(t);
  const result = await runScheduleCheck('pwd; echo "$PI_WEB_SCHEDULE_ID"', { cwd, env: { PI_WEB_SCHEDULE_ID: "job-1" }, timeoutMs: 10_000 });
  assert.equal(result.outcome, "run");
  assert.deepEqual(result.stdout.trim().split("\n").slice(-1), ["job-1"]);
  assert.match(result.stdout, new RegExp(cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("a check past its timeout fails, and what it started is ended too", { skip: !posix }, async (t) => {
  const cwd = folder(t);
  const started = Date.now();
  const result = await runScheduleCheck("sleep 30 & sleep 30; wait", { cwd, timeoutMs: 300 });
  assert.equal(result.outcome, "error");
  assert.match(result.error, /timed out/);
  assert.ok(Date.now() - started < 10_000, "the process group was killed");
});

test("a check that cannot start fails", async (t) => {
  const result = await runScheduleCheck("true", { cwd: join(folder(t), "missing"), timeoutMs: 10_000 });
  assert.equal(result.outcome, "error");
});
