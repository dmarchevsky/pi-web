import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { startSession } = await jiti.import("./start-session-tool.ts");

function deps(existing = []) {
  const started = [];
  return {
    started,
    async start(cwd, model) {
      const session = { sessionId: `s${started.length + 1}`, cwd, model, sent: [], async send(command) { this.sent.push(command); } };
      started.push(session);
      return session;
    },
    async sessionNames() { return existing; },
  };
}

test("starts a named, prompted session in the workspace and does not wait for it", async () => {
  const d = deps();
  const text = await startSession({ name: "PROJ-1: fix login", prompt: " look at PROJ-1 ", model: "p/m" }, { cwd: "/w/a" }, d);
  assert.match(text, /Started session s1 "PROJ-1: fix login"/);
  assert.equal(d.started[0].cwd, "/w/a");
  assert.deepEqual(d.started[0].model, { provider: "p", modelId: "m" });
  assert.deepEqual(d.started[0].sent, [
    { type: "set_session_name", name: "PROJ-1: fix login" },
    { type: "prompt", message: "look at PROJ-1" },
  ]);
});

test("a name the workspace already has is refused, in any case, and parallel calls start one", async () => {
  const d = deps(["PROJ-2: crash"]);
  assert.match(await startSession({ name: "proj-2: CRASH", prompt: "x" }, { cwd: "/w/b" }, d), /already exists/);
  const both = await Promise.all([
    startSession({ name: "PROJ-3", prompt: "x" }, { cwd: "/w/b" }, d),
    startSession({ name: "PROJ-3", prompt: "x" }, { cwd: "/w/b" }, d),
  ]);
  assert.equal(d.started.length, 1);
  assert.equal(both.filter((text) => /already exists/.test(text)).length, 1);
  // The same name in another workspace is another session.
  await startSession({ name: "PROJ-3", prompt: "x" }, { cwd: "/w/c" }, d);
  assert.equal(d.started.length, 2);
});

test("bad arguments are refused before anything starts", async () => {
  const d = deps();
  await assert.rejects(startSession({ name: " ", prompt: "x" }, { cwd: "/w" }, d), /name is required/);
  await assert.rejects(startSession({ name: "a", prompt: "" }, { cwd: "/w" }, d), /prompt is required/);
  await assert.rejects(startSession({ name: "a", prompt: "x", model: "nomodel" }, { cwd: "/w" }, d), /provider\/modelId/);
  assert.equal(d.started.length, 0);
});
