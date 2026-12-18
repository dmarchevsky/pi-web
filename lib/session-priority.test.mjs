import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// Ported from github.com/dmarchevsky/pi-session's pi-session.test.ts (0.1.3), plus the pi-web
// parts: the live-session handle, the file-side label and the installed package's filter.
const jiti = createJiti(import.meta.url, { moduleCache: false });
const {
  deriveLabel, firstWords, getSessionPriorityHandle, lastPriority, parsePriority, slugify,
} = await jiti.import("./session-priority.ts");
const {
  createSessionPriorityExtension, HOST_SESSION_PRIORITY_EXTENSION_NAME, preferPiWebSessionPriorityExtension,
  subagentSessionPriorityLoader,
} = await jiti.import("./session-priority-extension.ts");

test("slugify strips emoji and punctuation, folds accents, drops non-latin, caps at 64", () => {
  assert.equal(slugify("Fix 🐛 login!!"), "fix-login");
  assert.equal(slugify("Café Naïve"), "cafe-naive");
  assert.equal(slugify("Привет мир"), "");
  assert.equal(slugify("a".repeat(70)).length, 64);
  assert.equal(slugify("!!! ☕"), "");
});

test("firstWords keeps four words", () => {
  assert.equal(firstWords("tell me about your capabilities"), "tell-me-about-your");
  assert.equal(firstWords("For git folders, add ability to show git log"), "for-git-folders-add");
  assert.equal(firstWords("Привет мир"), "");
});

test("parsePriority accepts the five levels only", () => {
  assert.equal(parsePriority("background"), "background");
  assert.equal(parsePriority("low"), "low");
  assert.equal(parsePriority("high"), "high");
  assert.equal(parsePriority(" TOP "), "top");
  assert.equal(parsePriority("normal"), "normal");
  assert.equal(parsePriority("urgent"), undefined);
  assert.equal(parsePriority(""), undefined);
});

const claim = (prio) => ({ type: "custom", customType: "pi-session", data: { prio } });

test("lastPriority: no claim is normal; the last valid claim wins", () => {
  assert.equal(lastPriority([]), "normal");
  assert.equal(lastPriority([{ type: "message", message: { role: "user" } }]), "normal");
  assert.equal(lastPriority([claim("high"), claim("top")]), "top");
  assert.equal(lastPriority([claim("top"), claim("normal")]), "normal");
  assert.equal(lastPriority([claim("nope"), claim("high"), { type: "custom", customType: "other", data: { prio: "top" } }]), "high");
  assert.equal(lastPriority([claim("top"), claim("background")]), "background");
  assert.equal(lastPriority([claim(undefined)]), "normal");
});

test("deriveLabel: name, then first user message, then folder, then session", () => {
  const user = (text) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
  assert.equal(deriveLabel("Authentication", [user("ignored here")], "/x/repo"), "authentication");
  assert.equal(deriveLabel(undefined, [user("fix the login bug now")], "/x/repo"), "fix-the-login-bug");
  assert.equal(deriveLabel(undefined, [], "/x/repo/"), "repo");
  assert.equal(deriveLabel(undefined, [], "/"), "session");
});

// A fake pi: captures handlers, commands and entries, and mimics pi's rename event.
let seq = 0;
function harness(cwd = "/home/x/dev-flow", initialName) {
  const id = `s${++seq}`;
  const handlers = {};
  const commands = {};
  const renames = [];
  const entries = [];
  const notes = [];
  let name = initialName;
  const pi = {
    on: (event, handler) => { handlers[event] = handler; },
    registerCommand: (command, options) => { commands[command] = options; },
    appendEntry: (customType, data) => { entries.push({ type: "custom", customType, data }); },
    setSessionName: (value) => {
      renames.push(value);
      name = value;
      handlers.session_info_changed?.({ name: value }, ctx);
    },
  };
  const ctx = {
    sessionManager: {
      getSessionId: () => id,
      getBranch: () => entries,
      getSessionName: () => name,
      getCwd: () => cwd,
    },
    ui: { notify: (text, kind) => notes.push([kind, text]) },
  };
  createSessionPriorityExtension().factory(pi);
  handlers.session_start({}, ctx);
  const userMsg = (text) => handlers.message_start({ message: { role: "user", content: [{ type: "text", text }] } }, ctx);
  const headers = () => {
    const out = {};
    handlers.before_provider_headers({ headers: out }, ctx);
    return out;
  };
  return {
    id, ctx, handlers, commands, renames, entries, notes, userMsg, headers,
    getName: () => name,
    rename: (value) => { name = value; handlers.session_info_changed({ name: value }, ctx); },
  };
}

test("first-message upgrade renames the auto-name so the name and the header slug stay equal", () => {
  const h = harness();
  assert.equal(h.getName(), "dev-flow");
  h.userMsg("some releases need only merge of PR and CHANGELOG update");
  assert.equal(h.getName(), "some-releases-need-only");
  assert.equal(h.headers()["x-session-name"], "some-releases-need-only");
  h.userMsg("second message must not rename again");
  assert.deepEqual(h.renames, ["dev-flow", "some-releases-need-only"]);
});

test("a user-set name wins: no upgrade rename, the header follows the name", () => {
  const h = harness();
  h.rename("authentication");
  h.userMsg("current implementation tangles together remote access");
  assert.equal(h.getName(), "authentication");
  assert.equal(h.headers()["x-session-name"], "authentication");
});

test("a session named before it starts (a subagent child) keeps its name; headers carry its own id", () => {
  const h = harness("/home/x/dev-flow", "Review the auth module");
  assert.deepEqual(h.renames, []);
  h.userMsg("look over lib/auth.ts and report problems");
  assert.equal(h.getName(), "Review the auth module");
  assert.deepEqual(h.renames, []);
  assert.equal(h.headers()["x-session-id"], h.id);
  assert.equal(h.headers()["x-session-name"], "review-the-auth-module");
  assert.equal(h.headers()["x-session-priority"], null);
});

test("an empty first message defers the upgrade to the next real one", () => {
  const h = harness();
  h.userMsg("   ");
  assert.deepEqual(h.renames, ["dev-flow"]);
  h.userMsg("fix the login bug now");
  assert.equal(h.getName(), "fix-the-login-bug");
});

test("headers: session id always, priority only when not normal", () => {
  const h = harness();
  assert.equal(h.headers()["x-session-id"], h.id);
  assert.equal(h.headers()["x-session-priority"], null);
  h.commands.prio.handler("high", h.ctx);
  assert.equal(h.headers()["x-session-priority"], "high");
  assert.deepEqual(h.entries.at(-1), { type: "custom", customType: "pi-session", data: { prio: "high" } });
  h.commands.prio.handler("low", h.ctx);
  assert.equal(h.headers()["x-session-priority"], "low");
  assert.deepEqual(h.entries.at(-1), { type: "custom", customType: "pi-session", data: { prio: "low" } });
  h.commands.prio.handler("background", h.ctx);
  assert.equal(h.headers()["x-session-priority"], "background");
  assert.deepEqual(h.entries.at(-1), { type: "custom", customType: "pi-session", data: { prio: "background" } });
  h.commands.prio.handler("high", h.ctx);
  h.commands.prio.handler("urgent", h.ctx);
  assert.equal(h.notes.at(-1)[0], "error");
  assert.equal(h.headers()["x-session-priority"], "high");
});

test("the live handle sets the priority as /prio does, and goes away at shutdown", () => {
  const h = harness();
  const handle = getSessionPriorityHandle(h.id);
  assert.deepEqual(handle.get(), { priority: "normal", label: "dev-flow" });
  handle.set("top");
  assert.equal(h.headers()["x-session-priority"], "top");
  assert.equal(lastPriority(h.entries), "top");
  // The level it already has, claimed on its branch: no second entry.
  const count = h.entries.length;
  handle.set("top");
  assert.equal(h.entries.length, count);
  // A fresh branch has no claim: the same level is claimed on it again.
  const kept = h.entries.splice(0);
  handle.set("top");
  assert.equal(lastPriority(h.entries), "top");
  h.entries.splice(0, 0, ...kept);
  h.handlers.session_start({}, h.ctx); // a resume rebuilds from the branch
  assert.equal(getSessionPriorityHandle(h.id).get().priority, "top");
  h.handlers.session_shutdown({}, h.ctx);
  assert.equal(getSessionPriorityHandle(h.id), undefined);
});

test("the installed pi-session package is left out; other extensions stay", () => {
  const host = `<inline:${HOST_SESSION_PRIORITY_EXTENSION_NAME}>`;
  const extension = (path, commands, events = []) => ({
    path,
    commands: new Map(commands.map((name) => [name, {}])),
    handlers: new Map(events.map((event) => [event, [() => {}]])),
    tools: new Map(),
  });
  const base = {
    extensions: [
      extension(host, ["prio"], ["before_provider_headers"]),
      extension("/pkg/pi-session/index.ts", ["prio"], ["before_provider_headers"]),
      extension("/pkg/other/index.ts", ["prio"]), // a /prio of its own that sends no headers
    ],
    errors: [{ path: "/pkg/pi-session/index.ts", error: "x" }, { path: "/pkg/other/index.ts", error: "y" }],
  };
  const result = preferPiWebSessionPriorityExtension(base);
  assert.deepEqual(result.extensions.map((e) => e.path), [host, "/pkg/other/index.ts"]);
  assert.deepEqual(result.errors.map((e) => e.path), ["/pkg/other/index.ts"]);
  assert.equal(preferPiWebSessionPriorityExtension({ extensions: base.extensions.slice(1), errors: [] }).extensions.length, 2);
});

test("a subagent child's loader: the extension when on, and the package left out after the profile's scope", () => {
  assert.deepEqual(subagentSessionPriorityLoader(false).factories, []);
  const loader = subagentSessionPriorityLoader(true);
  assert.deepEqual(loader.factories.map((factory) => factory.name), [HOST_SESSION_PRIORITY_EXTENSION_NAME]);
  const host = `<inline:${HOST_SESSION_PRIORITY_EXTENSION_NAME}>`;
  const extension = (path, headers = true) => ({
    path,
    commands: new Map(headers ? [["prio", {}]] : []),
    handlers: new Map(headers ? [["before_provider_headers", [() => {}]]] : []),
    tools: new Map(),
  });
  const base = { extensions: [extension(host), extension("/pkg/pi-session/index.ts"), extension("/x/dropped.ts", false)], errors: [] };
  const scoped = [];
  const override = loader.wrapOverride((input) => {
    scoped.push(input.extensions.length);
    return { ...input, extensions: input.extensions.filter((e) => e.path !== "/x/dropped.ts") };
  });
  assert.deepEqual(override(base).extensions.map((e) => e.path), [host]);
  assert.deepEqual(scoped, [3]); // the profile's scope saw the whole load first
  assert.deepEqual(loader.wrapOverride()(base).extensions.map((e) => e.path), [host, "/x/dropped.ts"]);
});
