import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SessionPriority } from "./session-priority";

// Scheduled prompts (docs/agents/schedules.md). Shared by the server's store and
// runner, the schedule_prompt tool, the API and Settings › Schedules: no Node APIs.

export type ScheduleSpec =
  /** 5 fields (minute precision) or 6 (seconds first), in the server's local time unless `tz`. */
  | { type: "cron"; expr: string; tz?: string }
  | { type: "interval"; everyMs: number }
  /** An absolute ISO time; a relative "+10m" is resolved when the job is saved. */
  | { type: "once"; at: string };

export type ScheduleTarget =
  /**
   * Each run is a prompt to this session, queued as a follow-up while it is busy. With
   * `freshContext`, each run starts a new branch from before the session's first user
   * message instead, so no earlier run is in its context; a busy session skips the run.
   */
  | { mode: "session"; sessionId: string; freshContext?: boolean }
  /** Each run starts a session of its own in the job's cwd. */
  | { mode: "new"; provider?: string; modelId?: string; thinkingLevel?: ThinkingLevel };

export type ScheduleRunStatus = "running" | "ok" | "error" | "skipped";

export interface ScheduleRun {
  id: string;
  /** When the run fired. */
  at: string;
  finishedAt?: string;
  sessionId?: string;
  status: ScheduleRunStatus;
  error?: string;
  /** A retry of a run that failed on a transient model error: 1 for the first retry. */
  attempt?: number;
  /** On a failed run: when its retry is due. */
  retryAt?: string;
  /** The end of the job's check script's output, stdout and stderr together. */
  checkOutput?: string;
}

export interface ScheduleJob {
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  /**
   * A shell command run in `cwd` before each run: exit 0 runs the agent with its stdout
   * appended to the prompt, exit 1 skips the run, anything else fails it.
   */
  check?: string;
  /**
   * The ollamaMQ priority each run sets on its session before the prompt, as /prio does
   * (docs/agents/session-priority.md); the session's own when undefined.
   */
  priority?: SessionPriority;
  enabled: boolean;
  schedule: ScheduleSpec;
  target: ScheduleTarget;
  createdAt: string;
  createdBy: "ui" | "agent";
  /** The session whose agent created the job (createdBy "agent"). */
  createdInSession?: string;
  runCount: number;
  lastRunAt?: string;
  lastStatus?: ScheduleRunStatus;
  lastError?: string;
  /** Newest last, at most MAX_SCHEDULE_RUNS. */
  runs: ScheduleRun[];
}

export const MAX_SCHEDULE_RUNS = 20;
/** Waits before each retry of a run that failed on a transient model error. */
export const SCHEDULE_RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000] as const;
export const MIN_SCHEDULE_INTERVAL_MS = 60_000;
export const MAX_SCHEDULE_INTERVAL_MS = 366 * 24 * 60 * 60_000;
export const MAX_SCHEDULE_NAME_LENGTH = 80;
export const MAX_SCHEDULE_PROMPT_LENGTH = 32_000;
export const MAX_SCHEDULE_CHECK_LENGTH = 4_000;
export const SCHEDULE_CHECK_TIMEOUT_MS = 120_000;
/** The most of a check's stdout appended to the prompt. */
export const SCHEDULE_CHECK_PROMPT_CHARS = 8_000;
/** The most of a check's output kept on its run. */
export const SCHEDULE_CHECK_OUTPUT_CHARS = 2_000;

/** What a client sends to create or edit a job; every field is checked by `normalizeScheduleDraft`. */
export interface ScheduleDraft {
  name?: unknown;
  cwd?: unknown;
  prompt?: unknown;
  /** A string; "" removes the job's check. */
  check?: unknown;
  /** A level; "" leaves the session's own. */
  priority?: unknown;
  enabled?: unknown;
  schedule?: unknown;
  target?: unknown;
}

/** A job as GET /api/schedules lists it. */
export interface ScheduleJobView extends ScheduleJob {
  nextRunAt: string | null;
  running: boolean;
}

export interface ScheduleWorkspaceView {
  key: string;
  root: string;
  name: string;
  jobs: ScheduleJobView[];
}

export interface SchedulesResponse {
  workspaces: ScheduleWorkspaceView[];
  timeZone: string;
}

/** GET /api/schedules?summary=1: the top bar's badge. */
export interface ScheduleSummary {
  /** Enabled jobs that will fire again. */
  active: number;
  running: number;
}

/** The session name a new-session run gets. */
export function scheduledSessionName(jobName: string): string {
  return `⏱ ${jobName}`;
}
