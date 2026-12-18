import { Type } from "typebox";
import {
  defineTool,
  type ExtensionContext,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./errors";
import { shortenText } from "./text-cut";
import { registerStartSessionTool } from "./start-session-tool";
import {
  addSchedule,
  createScheduleJob,
  readSchedules,
  removeSchedule,
  updateSchedule,
} from "./schedule-store";
import { describeScheduleSpec, nextRunTime, parseDuration } from "./schedule-time";
import type { ScheduleDraft, ScheduleJob } from "./schedule-types";

// The schedule_prompt tool (docs/agents/schedules.md): the agent reads and
// edits the scheduled prompts of its own workspace, the same jobs Settings ›
// Schedules shows. pi-schedule-prompt registers a tool of the same name and
// runs its own timers; pi-web's sessions leave that extension out.

export const HOST_SCHEDULE_EXTENSION_NAME = "pi-web-schedules";
const HOST_SCHEDULE_EXTENSION_PATH = `<inline:${HOST_SCHEDULE_EXTENSION_NAME}>`;
export const SCHEDULE_TOOL_NAME = "schedule_prompt";

const ACTIONS = ["add", "list", "update", "remove", "enable", "disable"] as const;
type Action = typeof ACTIONS[number];

function stringEnum<T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

const parameters = Type.Object({
  action: stringEnum(ACTIONS, "What to do. list shows this workspace's scheduled prompts with their ids."),
  id: Type.Optional(Type.String({ description: "The job id from add or list. Required for update, remove, enable and disable." })),
  name: Type.Optional(Type.String({ description: "Short unique name for the job. Derived from the prompt when omitted on add." })),
  prompt: Type.Optional(Type.String({
    description: "Required for add. The message sent when the job fires. Sent to this chat it arrives as a user message, so write it as an instruction to yourself; a new session has no history, so include every detail it needs.",
  })),
  check: Type.Optional(Type.String({
    description: "Optional shell command run in this workspace before each run, so a run with nothing to do costs no turn. Exit 0: the run goes ahead, and what the command printed to stdout is appended to the prompt under 'Check output:'. Exit 1: nothing to do, the run is skipped. Any other exit, or 2 minutes without finishing: the run fails. It sees PI_WEB_SCHEDULE_ID, PI_WEB_SCHEDULE_NAME and PI_WEB_SCHEDULE_LAST_OK_AT (the last successful run's ISO time). On update, an empty string removes it.",
  })),
  priority: Type.Optional(stringEnum(["background", "low", "normal", "high", "top", "session"] as const, "ollamaMQ priority each run sets on its session before the prompt, as /prio does. session (the default) leaves the session's own level; on update it removes the job's.")),
  type: Type.Optional(stringEnum(["cron", "interval", "once"] as const, "How 'schedule' is read. Inferred when omitted: +10m or an ISO time is once, 30m/2h/1d is interval, anything else cron.")),
  schedule: Type.Optional(Type.String({
    description: "Required for add. cron: 5 fields 'min hour day month weekday' in the server's local time ('0 9 * * 1-5' = weekdays at 9:00), or 6 with seconds first. interval: a duration of at least 1m ('30m', '2h', '1d'). once: '+10m', '+2h' or an ISO time.",
  })),
  target: Type.Optional(stringEnum(["this_session", "new_session"] as const, "Where each run goes. this_session (default on add): sent to this chat, queued as a follow-up when busy. new_session: every run starts a fresh session in this workspace, listed in the sidebar.")),
  fresh_context: Type.Optional(Type.Boolean({
    description: "Session targets only: when true, each run starts a new branch from the session's start, so no earlier run is in its context; the session stays one sidebar entry. A run is skipped while the session is busy.",
  })),
  model: Type.Optional(Type.String({ description: "new_session only: provider/modelId for the run's session. Defaults to the default model." })),
  thinking: Type.Optional(stringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, "new_session only: reasoning level for the run's session.")),
});

type Params = {
  action: Action;
  id?: string;
  name?: string;
  prompt?: string;
  check?: string;
  priority?: "background" | "low" | "normal" | "high" | "top" | "session";
  type?: "cron" | "interval" | "once";
  schedule?: string;
  target?: "this_session" | "new_session";
  fresh_context?: boolean;
  model?: string;
  thinking?: string;
};

function inferType(schedule: string): "cron" | "interval" | "once" {
  const text = schedule.trim();
  if (text.startsWith("+") || (/\d{4}-\d{2}-\d{2}/.test(text) && Number.isFinite(Date.parse(text)))) return "once";
  if (parseDuration(text) !== undefined) return "interval";
  return "cron";
}

function scheduleDraft(params: Params): ScheduleDraft["schedule"] {
  if (params.schedule === undefined) return undefined;
  const type = params.type ?? inferType(params.schedule);
  if (type === "cron") return { type, expr: params.schedule };
  if (type === "interval") return { type, every: params.schedule };
  return { type, at: params.schedule };
}

function targetDraft(params: Params, ctx: ExtensionContext, fallback: "this_session" | undefined): ScheduleDraft["target"] {
  const target = params.target ?? fallback;
  if (target === undefined) return undefined;
  if (target === "this_session") {
    return {
      mode: "session",
      sessionId: ctx.sessionManager.getSessionId(),
      ...(params.fresh_context ? { freshContext: true } : {}),
    };
  }
  if (params.fresh_context) throw new Error("fresh_context is for session targets; a new session has no earlier context");
  const model = params.model?.trim();
  const separator = model ? model.indexOf("/") : -1;
  if (model && separator <= 0) throw new Error("model is provider/modelId");
  return {
    mode: "new",
    ...(model ? { provider: model.slice(0, separator), modelId: model.slice(separator + 1) } : {}),
    ...(params.thinking ? { thinkingLevel: params.thinking } : {}),
  };
}

/** An update that sets only fresh_context: the job's own session target, switched. */
function freshContextTarget(job: ScheduleJob, freshContext: boolean): ScheduleDraft["target"] {
  if (job.target.mode !== "session") throw new Error("fresh_context is for session targets; a new session has no earlier context");
  return { mode: "session", sessionId: job.target.sessionId, ...(freshContext ? { freshContext: true } : {}) };
}

/** "session" is the tool's word for none: the store's "". */
function priorityDraft(priority: NonNullable<Params["priority"]>): string {
  return priority === "session" ? "" : priority;
}

function describeJob(job: ScheduleJob, ctx: ExtensionContext, now: number): string {
  const next = nextRunTime(job, now);
  const target = job.target.mode === "new"
    ? "new session each run"
    : `${job.target.sessionId === ctx.sessionManager.getSessionId() ? "this session" : `session ${job.target.sessionId}`}${job.target.freshContext ? ", fresh context each run" : ""}`;
  return [
    `- ${job.id} "${job.name}" ${job.enabled ? "enabled" : "disabled"}, ${describeScheduleSpec(job.schedule)}, ${target}`,
    `  next: ${next === null ? "none" : new Date(next).toISOString()}; runs: ${job.runCount}${job.lastStatus ? `; last: ${job.lastStatus}${job.lastError ? ` (${job.lastError})` : ""}` : ""}`,
    `  prompt: ${shortenText(job.prompt, 200)}`,
    ...(job.check ? [`  check: ${job.check}`] : []),
    ...(job.priority ? [`  priority: ${job.priority}`] : []),
  ].join("\n");
}

function workspaceJob(id: string | undefined, ctx: ExtensionContext): ScheduleJob {
  if (!id) throw new Error("id is required");
  const job = readSchedules().find((candidate) => candidate.id === id && candidate.cwd === ctx.cwd);
  if (!job) throw new Error(`No scheduled prompt ${id} in this workspace`);
  return job;
}

async function runAction(params: Params, ctx: ExtensionContext): Promise<string> {
  const now = Date.now();
  switch (params.action) {
    case "list": {
      const jobs = readSchedules().filter((job) => job.cwd === ctx.cwd);
      if (jobs.length === 0) return "No scheduled prompts in this workspace.";
      return `Scheduled prompts in ${ctx.cwd}:\n${jobs.map((job) => describeJob(job, ctx, now)).join("\n")}`;
    }
    case "add": {
      const job = createScheduleJob({
        name: params.name,
        cwd: ctx.cwd,
        prompt: params.prompt,
        ...(params.check !== undefined ? { check: params.check } : {}),
        ...(params.priority !== undefined ? { priority: priorityDraft(params.priority) } : {}),
        schedule: scheduleDraft(params),
        target: targetDraft(params, ctx, "this_session"),
      }, { now, createdBy: "agent", createdInSession: ctx.sessionManager.getSessionId() });
      const saved = await addSchedule(job);
      return `Scheduled:\n${describeJob(saved, ctx, now)}`;
    }
    case "update": {
      const job = workspaceJob(params.id, ctx);
      const saved = await updateSchedule(job.id, {
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
        ...(params.check !== undefined ? { check: params.check } : {}),
        ...(params.priority !== undefined ? { priority: priorityDraft(params.priority) } : {}),
        ...(params.schedule !== undefined ? { schedule: scheduleDraft(params) } : {}),
        ...(params.target !== undefined
          ? { target: targetDraft(params, ctx, undefined) }
          : params.fresh_context !== undefined ? { target: freshContextTarget(job, params.fresh_context) } : {}),
      }, now);
      return `Updated:\n${describeJob(saved, ctx, now)}`;
    }
    case "enable":
    case "disable": {
      const job = workspaceJob(params.id, ctx);
      const saved = await updateSchedule(job.id, { enabled: params.action === "enable" }, now);
      return `${params.action === "enable" ? "Enabled" : "Disabled"}:\n${describeJob(saved, ctx, now)}`;
    }
    case "remove": {
      const job = workspaceJob(params.id, ctx);
      await removeSchedule(job.id);
      return `Removed "${job.name}".`;
    }
  }
}

export function createScheduleExtension(): InlineExtension {
  return {
    name: HOST_SCHEDULE_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.registerTool(defineTool({
        name: SCHEDULE_TOOL_NAME,
        label: "Schedule prompt",
        description: "Schedule prompts to run later or repeatedly in this workspace: reminders, deferred tasks, recurring checks. Runs fire on the pi-web server even when no browser is open. The user sees and edits the same jobs in Settings › Schedules.",
        promptSnippet: "Schedule a prompt to run later or on a recurring schedule",
        promptGuidelines: [
          "Use schedule_prompt when the user asks to be reminded, to do something later, or to repeat a task on a schedule.",
          "Prefer target new_session for recurring background work, so this chat is not interrupted.",
        ],
        parameters,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          try {
            const text = await runAction(params as Params, ctx);
            return { content: [{ type: "text", text }], details: undefined };
          } catch (error) {
            return { content: [{ type: "text", text: errorMessage(error) }], details: undefined, isError: true };
          }
        },
      }));
      // Hands a task to a session of its own, e.g. each new ticket a scheduled check finds.
      registerStartSessionTool(pi);
    },
  };
}

/** Leaves out another extension's schedule_prompt (pi-schedule-prompt): its timers would fire the same work twice. */
export function preferPiWebScheduleExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const host = base.extensions.find((extension) => extension.path === HOST_SCHEDULE_EXTENSION_PATH);
  if (!host?.tools.has(SCHEDULE_TOOL_NAME)) return base;
  const others = new Set(base.extensions
    .filter((extension) => extension.path !== HOST_SCHEDULE_EXTENSION_PATH && extension.tools.has(SCHEDULE_TOOL_NAME))
    .map((extension) => extension.path));
  if (others.size === 0) return base;
  return {
    ...base,
    extensions: base.extensions.filter((extension) => !others.has(extension.path)),
    errors: base.errors.filter((error) => {
      if (others.has(error.path)) return false;
      if (error.path !== HOST_SCHEDULE_EXTENSION_PATH) return true;
      return ![...others].some((path) => error.error === `Tool "${SCHEDULE_TOOL_NAME}" conflicts with ${path}`);
    }),
  };
}
