import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// A spawned child loads pi-web's session-priority extension (fork-only,
// docs/agents/session-priority.md), so its requests carry its own x-session-id and its task
// description as x-session-name. Spawn and RPC reopen build a child's loader apart; spawn
// once left it out, and ollamaMQ showed every new subagent unnamed.

const HOST_PATH = "<inline:pi-web-session-priority>";

test("a spawned child, and the same child reopened, send their own session headers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subagent-session-headers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir; });

  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true } });
  const { session: parentSession } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir), model: faux.getModel("faux-model") });
  t.after(() => parentSession.dispose());

  const jiti = createJiti(import.meta.url);
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { getSessionPriorityHandle } = await jiti.import("./session-priority.ts");
  const parentId = parentSession.sessionId;
  const wrappers = new Map();
  const parent = { inner: parentSession, cwd: dir, sessionFile: join(dir, "parent.jsonl"), isAlive: () => true, isRunning: () => false };
  let child;
  const controller = createSubagentController({
    getSession: (id) => id === parentId ? parent : wrappers.get(id),
    registerSession(inner, options) {
      child = new AgentSessionWrapper(inner, options);
      child.start(); child.beginExtensionBinding(); wrappers.set(inner.sessionId, child);
    },
    reopenSession: async () => { throw new Error("unused"); }, resolveSessionPath: async () => child.sessionFile,
    invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true,
  });

  const assertHeaders = (session) => {
    const paths = session.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
    assert.ok(paths.includes(HOST_PATH), `the child loads ${HOST_PATH}: ${paths.join(", ")}`);
    assert.deepEqual(getSessionPriorityHandle(session.sessionId)?.get(), { priority: "normal", label: "review-the-auth-module" });
  };

  faux.setResponses([fauxAssistantMessage([fauxText("completed")])]);
  const execution = await controller.extensionRuntime.start({
    parentContext: parentSession, parentToolCallId: "start", profile: "general-purpose", task: "look over lib/auth.ts", description: "Review the auth module",
  });
  t.after(async () => { if (child?.isAlive()) await child.shutdown(); });
  assert.equal((await execution.completion).status, "completed");
  assertHeaders(child.inner);

  const id = child.inner.sessionId, file = child.sessionFile;
  await child.shutdown();
  const originalCreate = ModelRuntime.create;
  ModelRuntime.create = async (...args) => {
    const runtime = await originalCreate.apply(ModelRuntime, args);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  t.after(() => { ModelRuntime.create = originalCreate; });
  child = (await startRpcSession(id, file)).session;
  await child.waitUntilReady();
  assertHeaders(child.inner);
});
