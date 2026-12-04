import { Type } from "typebox";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./errors";
import { MAX_SCHEDULE_NAME_LENGTH, MAX_SCHEDULE_PROMPT_LENGTH } from "./schedule-types";

// The start_session tool (fork-only, docs/agents/schedules.md): the agent starts a session of its
// own workspace, named and prompted, and goes on without waiting for it. Meant for a scheduled
// check that hands each thing it finds (a new ticket, a failed build) to a session of its own.
// A name already used by a session of the workspace is refused, so a check that sees the same
// ticket again does not start a second session for it: name each one after what it handles.
// Part of the pi-web-schedules extension, so the Scheduled prompts switch covers it.

export const START_SESSION_TOOL_NAME = "start_session";

const parameters = Type.Object({
  name: Type.String({ description: "The session's name in the sidebar. Unique in this workspace: put the key of what it handles in it (\"PROJ-123: fix the login timeout\"). A name already in use is refused." }),
  prompt: Type.String({ description: "The first message of the new session: everything it needs, since it does not see this conversation." }),
  model: Type.Optional(Type.String({ description: "provider/modelId for the new session. Defaults to the default model." })),
});

type Params = { name: string; prompt: string; model?: string };

/** What a started session needs from the wrapper. */
interface StartedSession {
  readonly sessionId: string;
  send(command: Record<string, unknown>): Promise<unknown>;
}

export interface StartSessionDeps {
  start(cwd: string, model?: { provider: string; modelId: string }): Promise<StartedSession>;
  /** The names of the workspace's sessions, saved or live. */
  sessionNames(cwd: string): Promise<string[]>;
}

const STARTING_KEY: symbol = Symbol.for("pi-web:start-session-names");

/** Names started by this process, until their file lists them: parallel calls see each other. */
function startingNames(): Set<string> {
  const holder = globalThis as typeof globalThis & { [STARTING_KEY]?: Set<string> };
  holder[STARTING_KEY] ??= new Set();
  return holder[STARTING_KEY];
}

const nameKey = (cwd: string, name: string) => `${cwd}\u0000${name.trim().toLowerCase()}`;

export function createDefaultStartSessionDeps(): StartSessionDeps {
  return {
    async start(cwd, model) {
      const { startWorkspaceSession } = await import("./schedule-runner");
      return startWorkspaceSession(cwd, model ?? {});
    },
    async sessionNames(cwd) {
      const [{ listAllSessions }, { getRpcSessionInfos }] = await Promise.all([
        import("./session-reader"),
        import("./rpc-manager"),
      ]);
      const saved = (await listAllSessions({ force: true })).filter((session) => session.cwd === cwd).map((session) => session.name ?? "");
      // Live ones too: pi writes a new session's file only with its first reply.
      const live = getRpcSessionInfos({ includeTransient: true }).filter((session) => session.cwd === cwd).map((session) => session.name ?? "");
      return [...saved, ...live];
    },
  };
}

export async function startSession(params: Params, ctx: Pick<ExtensionContext, "cwd">, deps: StartSessionDeps): Promise<string> {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
  if (!name) throw new Error("name is required");
  if (name.length > MAX_SCHEDULE_NAME_LENGTH) throw new Error(`name is longer than ${MAX_SCHEDULE_NAME_LENGTH} characters`);
  if (!prompt) throw new Error("prompt is required");
  if (prompt.length > MAX_SCHEDULE_PROMPT_LENGTH) throw new Error(`prompt is longer than ${MAX_SCHEDULE_PROMPT_LENGTH} characters`);
  let model: { provider: string; modelId: string } | undefined;
  const modelText = params.model?.trim();
  if (modelText) {
    const separator = modelText.indexOf("/");
    if (separator <= 0 || separator === modelText.length - 1) throw new Error("model is provider/modelId");
    model = { provider: modelText.slice(0, separator), modelId: modelText.slice(separator + 1) };
  }

  const key = nameKey(ctx.cwd, name);
  const starting = startingNames();
  const taken = starting.has(key)
    || (await deps.sessionNames(ctx.cwd)).some((existing) => nameKey(ctx.cwd, existing) === key)
    || starting.has(key); // a parallel call that got there while the names were read
  if (taken) {
    return `Not started: a session named "${name}" already exists in this workspace.`;
  }
  starting.add(key);
  try {
    const session = await deps.start(ctx.cwd, model);
    await session.send({ type: "set_session_name", name });
    // Not awaited past the hand-over: the session runs on its own, and a running session does not idle out.
    await session.send({ type: "prompt", message: prompt });
    return `Started session ${session.sessionId} "${name}" in ${ctx.cwd}. It runs on its own; it is in the sidebar.`;
  } finally {
    // The session's file lists the name from here on; keep it a while for listings that lag.
    setTimeout(() => starting.delete(key), 60_000).unref?.();
  }
}

export function registerStartSessionTool(pi: ExtensionAPI, deps: StartSessionDeps = createDefaultStartSessionDeps()): void {
  pi.registerTool(defineTool({
    name: START_SESSION_TOOL_NAME,
    label: "Start session",
    description: "Start a new session in this workspace with a first prompt, and go on without waiting for it. It shows in the sidebar and runs on its own; its result does not come back here. A name already used by a session of this workspace is refused, so the same item is never handed off twice.",
    promptSnippet: "Start a separate session in this workspace for a task, without waiting for it",
    promptGuidelines: [
      "Use start_session to hand an independent task (for example each new ticket a scheduled check finds) to a session of its own.",
      "Name each started session after the key of what it handles, so a later check that sees the same item is refused instead of starting it twice.",
    ],
    parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const text = await startSession(params as Params, ctx, deps);
        return { content: [{ type: "text", text }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: errorMessage(error) }], details: undefined, isError: true };
      }
    },
  }));
}
