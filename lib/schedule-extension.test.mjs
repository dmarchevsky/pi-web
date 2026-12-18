import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The tool writes the default schedules file: keep it in a scratch agent dir.
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-schedule-tool-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { createScheduleExtension, preferPiWebScheduleExtension, SCHEDULE_TOOL_NAME } = await jiti.import("./schedule-extension.ts");
const store = await jiti.import("./schedule-store.ts");

function tool() {
  const tools = new Map();
  createScheduleExtension().factory({ registerTool: (definition) => { tools.set(definition.name, definition); } });
  assert.deepEqual([...tools.keys()], [SCHEDULE_TOOL_NAME, "start_session"]);
  const registered = tools.get(SCHEDULE_TOOL_NAME);
  const ctx = { cwd: agentDir, sessionManager: { getSessionId: () => "session-1" } };
  return async (params) => {
    const result = await registered.execute("call", params, undefined, undefined, ctx);
    return { text: result.content[0].text, isError: result.isError === true };
  };
}

test("the tool adds, lists, updates and removes this workspace's jobs", async () => {
  const run = tool();
  const added = await run({ action: "add", name: "remind", prompt: "look at the PR", schedule: "+10m" });
  assert.equal(added.isError, false, added.text);
  let [job] = store.readSchedules();
  assert.equal(job.schedule.type, "once");
  assert.deepEqual(job.target, { mode: "session", sessionId: "session-1" });
  assert.equal(job.createdBy, "agent");
  assert.equal(job.createdInSession, "session-1");

  const recurring = await run({ action: "add", name: "build", prompt: "check CI", schedule: "2h", target: "new_session", model: "p/m", thinking: "low" });
  assert.equal(recurring.isError, false, recurring.text);
  const build = store.readSchedules().find((candidate) => candidate.name === "build");
  assert.deepEqual(build.schedule, { type: "interval", everyMs: 7_200_000 });
  assert.deepEqual(build.target, { mode: "new", provider: "p", modelId: "m", thinkingLevel: "low" });

  const fresh = await run({ action: "add", name: "digest", prompt: "summarize mail", schedule: "1h", fresh_context: true });
  assert.equal(fresh.isError, false, fresh.text);
  const digest = store.readSchedules().find((candidate) => candidate.name === "digest");
  assert.deepEqual(digest.target, { mode: "session", sessionId: "session-1", freshContext: true });
  assert.equal((await run({ action: "update", id: digest.id, fresh_context: false })).isError, false);
  assert.deepEqual(store.readSchedules().find((candidate) => candidate.id === digest.id).target, { mode: "session", sessionId: "session-1" });
  assert.equal((await run({ action: "update", id: build.id, fresh_context: true })).isError, true);
  assert.equal((await run({ action: "remove", id: digest.id })).isError, false);

  const gated = await run({ action: "add", name: "sync", prompt: "sync pi-web", schedule: "1d", check: "./has-release.sh" });
  assert.equal(gated.isError, false, gated.text);
  assert.match(gated.text, /check: \.\/has-release\.sh/);
  const sync = store.readSchedules().find((candidate) => candidate.name === "sync");
  assert.equal(sync.check, "./has-release.sh");
  assert.equal((await run({ action: "update", id: sync.id, check: "" })).isError, false);
  assert.equal(store.readSchedules().find((candidate) => candidate.id === sync.id).check, undefined);
  assert.equal((await run({ action: "update", id: sync.id, priority: "low" })).isError, false);
  assert.equal(store.readSchedules().find((candidate) => candidate.id === sync.id).priority, "low");
  assert.match((await run({ action: "list" })).text, /priority: low/);
  assert.equal((await run({ action: "update", id: sync.id, priority: "background" })).isError, false);
  assert.equal(store.readSchedules().find((candidate) => candidate.id === sync.id).priority, "background");
  assert.equal((await run({ action: "update", id: sync.id, priority: "session" })).isError, false);
  assert.equal(store.readSchedules().find((candidate) => candidate.id === sync.id).priority, undefined);
  assert.equal((await run({ action: "remove", id: sync.id })).isError, false);

  const listed = await run({ action: "list" });
  assert.match(listed.text, /"remind"/);
  assert.match(listed.text, /"build"/);

  const disabled = await run({ action: "disable", id: job.id });
  assert.equal(disabled.isError, false, disabled.text);
  [job] = store.readSchedules();
  assert.equal(job.enabled, false);

  const updated = await run({ action: "update", id: build.id, schedule: "0 9 * * 1-5" });
  assert.equal(updated.isError, false, updated.text);
  assert.deepEqual(store.readSchedules().find((candidate) => candidate.id === build.id).schedule, { type: "cron", expr: "0 9 * * 1-5" });

  assert.equal((await run({ action: "remove", id: build.id })).isError, false);
  assert.equal(store.readSchedules().length, 1);
  const missing = await run({ action: "remove", id: "nope" });
  assert.equal(missing.isError, true);
  const invalid = await run({ action: "add", prompt: "x", schedule: "every day" });
  assert.equal(invalid.isError, true);
});

test("another extension's schedule_prompt is left out, with its conflict errors", () => {
  const host = { path: "<inline:pi-web-schedules>", tools: new Map([[SCHEDULE_TOOL_NAME, {}]]) };
  const legacy = { path: "/agent/git/github.com/x/pi-schedule-prompt/src/index.ts", tools: new Map([[SCHEDULE_TOOL_NAME, {}]]) };
  const other = { path: "/agent/npm/other/index.ts", tools: new Map([["other", {}]]) };
  const result = preferPiWebScheduleExtension({
    extensions: [legacy, other, host],
    errors: [
      { path: host.path, error: `Tool "${SCHEDULE_TOOL_NAME}" conflicts with ${legacy.path}` },
      { path: other.path, error: "unrelated" },
    ],
  });
  assert.deepEqual(result.extensions, [other, host]);
  assert.deepEqual(result.errors, [{ path: other.path, error: "unrelated" }]);
  const untouched = { extensions: [other], errors: [] };
  assert.equal(preferPiWebScheduleExtension(untouched), untouched);
});
