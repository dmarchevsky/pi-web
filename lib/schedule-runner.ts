import { randomUUID } from "node:crypto";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { existsSync } from "node:fs";
import { errorMessage } from "./errors";
import { isForkFeatureEnabled, onForkFeaturesChanged } from "./fork-features";
import { registerSessionLivenessProvider } from "./session-liveness";
import {
  markInterruptedRuns,
  onSchedulesChanged,
  readSchedules,
  recordScheduleRun,
  updateScheduleRun,
} from "./schedule-store";
import { nextRunTime } from "./schedule-time";
import type { SessionPriority } from "./session-priority";
import { runScheduleCheck, type ScheduleCheckOptions, type ScheduleCheckResult } from "./schedule-check";
import {
  SCHEDULE_CHECK_OUTPUT_CHARS,
  SCHEDULE_CHECK_PROMPT_CHARS,
  SCHEDULE_CHECK_TIMEOUT_MS,
  SCHEDULE_RETRY_DELAYS_MS,
  scheduledSessionName,
  type ScheduleJob,
  type ScheduleRunStatus,
} from "./schedule-types";

// The server's scheduler for scheduled prompts (docs/agents/schedules.md). One
// per process, on globalThis: it arms a timer per enabled job, re-arms after
// every change to the schedules file, and runs each prompt through a regular
// pi-web session wrapper, so a run streams, shows as running in the sidebar and
// notifies like one the user started. Sessions it drives are held open through
// the session liveness registry instead of idling out.

/** The part of a session wrapper (`AgentSessionWrapper`) a run needs. */
export interface ScheduledSession {
  readonly sessionId: string;
  isAlive(): boolean;
  isRunning(): boolean;
  send(command: Record<string, unknown>): Promise<unknown>;
  /** Moves the leaf back to before the first user message, so the next prompt starts a new branch. */
  startFreshBranch(): Promise<{ cancelled: boolean }>;
  onEvent(listener: (event: { type: string }) => void): () => void;
}

export interface SchedulerDeps {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** A new session in the job's cwd, with the job's model; not yet prompted. */
  startNewSession(job: ScheduleJob): Promise<ScheduledSession>;
  /** The live wrapper of an existing session, opened when needed; null when the session is gone. */
  openSession(sessionId: string): Promise<ScheduledSession | null>;
  /** Keeps a session from idling out until the returned release is called. */
  holdSession(sessionId: string): () => void;
  /** The schedules file; the default one when undefined. */
  storePath?: string;
  /** Runs a job's check script; runScheduleCheck when undefined. */
  runCheck?(command: string, options: ScheduleCheckOptions): Promise<ScheduleCheckResult>;
  /** Settings › General's Scheduled prompts switch (lib/fork-features.ts); on when undefined. */
  isEnabled?(): boolean;
}

const TURNED_OFF_ERROR = "Scheduled prompts are turned off in Settings › General";

// Node's timers overflow above a signed 32-bit delay; a later job re-arms on the way.
const MAX_TIMER_MS = 2_147_483_647;
// The events say when a run may have ended; this catches anything they miss.
const RUN_POLL_MS = 15_000;
const SESSION_GONE_ERROR = "The target session no longer exists";
const CHECK_SKIPPED = "Nothing to do";
const SESSION_BUSY_ERROR = "The session was busy";
const BRANCH_CANCELLED_ERROR = "An extension cancelled the move to a fresh branch";

// A model error that an endpoint coming back would cure: network failures, timeouts,
// overload and 5xx. pi has already spent its own short auto-retry on it by the time it
// ends the run; the scheduler's retries cover a longer outage, such as an endpoint reboot.
const TRANSIENT_MODEL_ERROR = /UND_ERR_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|timed? ?out|other side closed|socket hang up|fetch failed|network error|overloaded|unavailable|rate.?limit|too many requests|(?:^|[^0-9])(?:429|5\d\d)(?:[^0-9]|$)/i;

/** What a check script is told about its job. */
function checkEnv(job: ScheduleJob): Record<string, string> {
  const lastOk = [...job.runs].reverse().find((run) => run.status === "ok");
  return {
    PI_WEB_SCHEDULE_ID: job.id,
    PI_WEB_SCHEDULE_NAME: job.name,
    ...(lastOk ? { PI_WEB_SCHEDULE_LAST_OK_AT: lastOk.at } : {}),
  };
}

/** The prompt with what the check printed, so the agent knows what it found. */
export function withCheckOutput(prompt: string, stdout: string): string {
  const found = stdout.trim();
  if (!found) return prompt;
  const kept = found.length > SCHEDULE_CHECK_PROMPT_CHARS ? `…${found.slice(-SCHEDULE_CHECK_PROMPT_CHARS)}` : found;
  return `${prompt}\n\nCheck output:\n${kept}`;
}

export function isTransientModelError(message: string): boolean {
  return TRANSIENT_MODEL_ERROR.test(message);
}

interface ActiveRun {
  runId: string;
  session?: ScheduledSession;
  error?: string;
  /** The error came from the model's reply, not from setting the run up. */
  modelError?: boolean;
  release?: () => void;
  /** 0 for a run its schedule or Run now started; n for its nth retry. */
  attempt: number;
  /** Run now started it. */
  manual: boolean;
  /** The prompt sent, the check's output appended. */
  prompt?: string;
  /** The end of the check's output, kept on the run. */
  checkOutput?: string;
}

/** How a retry fires: which try it is, and the failed run's session to prompt again. */
interface RetryOptions {
  attempt: number;
  session?: ScheduledSession;
  /** The prompt the failed run sent, with its check's output. */
  prompt?: string;
}

export class Scheduler {
  private readonly timers = new Map<string, unknown>();
  /** Pending retries by job id, apart from the schedule's timers, which every sync re-arms. */
  private readonly retryTimers = new Map<string, unknown>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly held = new Map<string, () => void>();
  private unsubscribe: (() => void) | null = null;
  private unsubscribeFeatures: (() => void) | null = null;
  private started = false;

  constructor(private readonly deps: SchedulerDeps) {}

  /** Marks runs the previous process left running as interrupted, then arms every job. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = onSchedulesChanged(() => this.sync());
    // Switched off, it stands down; back on, it re-arms at once.
    this.unsubscribeFeatures = onForkFeaturesChanged(() => this.sync());
    try {
      await markInterruptedRuns(this.deps.now(), this.deps.storePath);
    } catch (error) {
      console.error("[pi-web] could not mark interrupted scheduled runs:", errorMessage(error));
    }
    this.sync();
  }

  /** Clears every timer and hold; runs in progress keep going unwatched. */
  stop(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeFeatures?.();
    this.unsubscribeFeatures = null;
    for (const handle of this.timers.values()) this.deps.clearTimer(handle);
    this.timers.clear();
    this.clearRetries();
    for (const release of this.held.values()) release();
    this.held.clear();
  }

  isEnabled(): boolean {
    return this.deps.isEnabled?.() ?? true;
  }

  isJobRunning(jobId: string): boolean {
    return this.active.has(jobId);
  }

  /** Re-reads the jobs and re-arms every timer. */
  sync(): void {
    if (!this.started) return;
    for (const handle of this.timers.values()) this.deps.clearTimer(handle);
    this.timers.clear();
    if (!this.isEnabled()) {
      // Turned off: nothing armed, no retry pending, no target held; runs under way finish and let go.
      this.clearRetries();
      this.syncHolds([]);
      return;
    }
    const jobs = readSchedules(this.deps.storePath);
    for (const job of jobs) this.arm(job);
    this.syncHolds(jobs);
  }

  private arm(job: ScheduleJob): void {
    const now = this.deps.now();
    const due = nextRunTime(job, now);
    if (due === null) return;
    const delay = Math.max(0, due - now);
    const handle = this.deps.setTimer(() => {
      this.timers.delete(job.id);
      if (delay > MAX_TIMER_MS) {
        const current = readSchedules(this.deps.storePath).find((candidate) => candidate.id === job.id);
        if (current) this.arm(current);
        return;
      }
      void this.fire(job.id);
    }, Math.min(delay, MAX_TIMER_MS));
    this.timers.set(job.id, handle);
  }

  /**
   * Sessions held open: the target of every enabled session-mode job, so it
   * stays loaded between runs, and every session a run is still using.
   */
  private syncHolds(jobs: readonly ScheduleJob[] = this.isEnabled() ? readSchedules(this.deps.storePath) : []): void {
    const wanted = new Set<string>();
    for (const job of jobs) {
      if (job.enabled && job.target.mode === "session") wanted.add(job.target.sessionId);
    }
    for (const run of this.active.values()) {
      if (run.session) wanted.add(run.session.sessionId);
    }
    for (const [sessionId, release] of this.held) {
      if (wanted.has(sessionId)) continue;
      release();
      this.held.delete(sessionId);
    }
    for (const sessionId of wanted) {
      if (this.held.has(sessionId)) continue;
      try {
        this.held.set(sessionId, this.deps.holdSession(sessionId));
      } catch (error) {
        console.error("[pi-web] could not hold a scheduled session open:", errorMessage(error));
      }
    }
  }

  /** Runs the job now, whatever its schedule says, unless a run of it is still going. */
  async runNow(jobId: string): Promise<void> {
    await this.fire(jobId, { manual: true });
  }

  private async fire(jobId: string, options: { manual?: boolean; retry?: RetryOptions } = {}): Promise<void> {
    if (!this.isEnabled()) {
      if (options.manual) throw new Error(TURNED_OFF_ERROR);
      return;
    }
    const job = readSchedules(this.deps.storePath).find((candidate) => candidate.id === jobId);
    if (!job) return;
    const retry = options.retry;
    // A retry needs the job still on; a one-shot is off once it fires, so only its own retry runs.
    if (!job.enabled && !options.manual && !(retry && job.schedule.type === "once")) return;
    // A run its schedule or the user starts takes the place of a retry still waiting.
    if (!retry) this.clearRetry(jobId);
    const at = new Date(this.deps.now()).toISOString();
    const runId = randomUUID();
    if (this.active.has(jobId)) {
      // Still at the previous run: this slot is skipped, not queued.
      await this.record(job.id, { id: runId, at, status: "skipped", error: "The previous run was still going" }, { countRun: false });
      if (options.manual) throw new Error("The previous run is still going");
      return;
    }
    const run: ActiveRun = { runId, attempt: retry?.attempt ?? 0, manual: !!options.manual };
    this.active.set(jobId, run);
    // A one-shot is spent once it fires, even if the run fails.
    const spent = job.schedule.type === "once" && !options.manual && !retry;
    const record = { id: runId, at, status: "running" as const, ...(retry ? { attempt: retry.attempt } : {}) };
    // A retry is the same slot again: it is not counted as a run of its own.
    if (!await this.record(job.id, record, { countRun: !retry, disable: spent })) {
      this.active.delete(jobId);
      return;
    }
    // A retry's check already passed for its slot: it sends the prompt that check made.
    if (job.check && !retry) {
      // The check can take minutes: Run now answers once the run has started, as without one.
      void this.checkThenStart(job, run);
      return;
    }
    await this.startRun(job, run, retry?.prompt ?? job.prompt, retry);
  }

  /** Runs the job's check script, then the agent when the check says there is work. */
  private async checkThenStart(job: ScheduleJob, run: ActiveRun): Promise<void> {
    let prompt: string;
    try {
      const result = await (this.deps.runCheck ?? runScheduleCheck)(job.check!, {
        cwd: job.cwd,
        env: checkEnv(job),
        timeoutMs: SCHEDULE_CHECK_TIMEOUT_MS,
      });
      const output = result.output.trim();
      if (output) run.checkOutput = output.slice(-SCHEDULE_CHECK_OUTPUT_CHARS);
      if (result.outcome === "skip") {
        await this.finish(job.id, run, "skipped", CHECK_SKIPPED);
        return;
      }
      if (result.outcome === "error") {
        await this.finish(job.id, run, "error", result.error ?? "The check failed");
        return;
      }
      prompt = withCheckOutput(job.prompt, result.stdout);
    } catch (error) {
      await this.finish(job.id, run, "error", errorMessage(error));
      return;
    }
    // Switched off while the check ran: no agent run starts.
    if (!this.isEnabled()) {
      await this.finish(job.id, run, "error", TURNED_OFF_ERROR);
      return;
    }
    await this.startRun(job, run, prompt);
  }

  /**
   * Sets the job's ollamaMQ priority on the run's session before its prompt, on the branch
   * the prompt goes to, so every request of the run carries it. With the priority switch off
   * the session has no handle: the run goes ahead at the session's own level.
   */
  private async applyPriority(session: ScheduledSession, priority: SessionPriority): Promise<void> {
    try {
      await session.send({ type: "set_session_priority", priority });
    } catch (error) {
      console.warn(`[pi-web] a scheduled run could not set its session's priority: ${errorMessage(error)}`);
    }
  }

  /** Opens or starts the run's session and sends it the prompt. */
  private async startRun(job: ScheduleJob, run: ActiveRun, prompt: string, retry?: RetryOptions): Promise<void> {
    const jobId = job.id;
    run.prompt = prompt;
    try {
      // A new-session job's retry prompts the session the failed run made, not another.
      const reused = retry?.session?.isAlive() ? retry.session : undefined;
      const session = reused ?? (job.target.mode === "new"
        ? await this.deps.startNewSession(job)
        : await this.deps.openSession(job.target.sessionId));
      if (!session) {
        await this.finish(jobId, run, "error", SESSION_GONE_ERROR, { disable: true });
        return;
      }
      if (job.target.mode === "session" && job.target.freshContext) {
        // A follow-up would land on the branch the session is running on, old context and all.
        if (session.isRunning()) {
          await this.finish(jobId, run, "skipped", SESSION_BUSY_ERROR);
          return;
        }
        if ((await session.startFreshBranch()).cancelled) {
          await this.finish(jobId, run, "error", BRANCH_CANCELLED_ERROR);
          return;
        }
      }
      if (job.priority) await this.applyPriority(session, job.priority);
      run.session = session;
      this.syncHolds();
      this.watch(jobId, run, session);
      if (job.target.mode === "new" && !reused) {
        await session.send({ type: "set_session_name", name: scheduledSessionName(job.name) });
      }
      await updateScheduleRun(job.id, run.runId, {
        sessionId: session.sessionId,
        ...(run.checkOutput ? { checkOutput: run.checkOutput } : {}),
      }, {}, this.deps.storePath);
      // A busy session gets it as a follow-up, as pi-schedule-prompt delivers it.
      await session.send({
        type: "prompt",
        message: prompt,
        ...(session.isRunning() ? { streamingBehavior: "followUp" } : {}),
      });
      this.check(jobId, run);
    } catch (error) {
      await this.finish(jobId, run, "error", errorMessage(error));
    }
  }

  private async record(
    jobId: string,
    run: { id: string; at: string; status: ScheduleRunStatus; error?: string },
    options: { countRun: boolean; disable?: boolean },
  ): Promise<boolean> {
    try {
      return await recordScheduleRun(jobId, run, options, this.deps.storePath) !== null;
    } catch (error) {
      console.error("[pi-web] could not record a scheduled run:", errorMessage(error));
      return false;
    }
  }

  private watch(jobId: string, run: ActiveRun, session: ScheduledSession): void {
    const unsubscribe = session.onEvent((event) => {
      const record = event as { type: string; errorMessage?: unknown; message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown } };
      if (record.type === "prompt_error" && typeof record.errorMessage === "string") {
        run.error = record.errorMessage;
        run.modelError = false;
      }
      if (record.type === "message_end" && record.message?.role === "assistant") {
        if (record.message.stopReason === "error") {
          run.error = typeof record.message.errorMessage === "string" ? record.message.errorMessage : "The model returned an error";
          run.modelError = true;
        } else if (run.modelError) {
          // pi's own auto-retry got a reply after the failed attempt: the run goes on.
          run.error = undefined;
          run.modelError = undefined;
        }
      }
      if (record.type === "agent_settled" || record.type === "prompt_done" || record.type === "session_ended" || record.type === "prompt_error") {
        // After the wrapper has finished its own bookkeeping for the event.
        this.deps.setTimer(() => this.check(jobId, run), 0);
      }
    });
    const poll = setInterval(() => this.check(jobId, run), RUN_POLL_MS);
    poll.unref?.();
    run.release = () => {
      unsubscribe();
      clearInterval(poll);
    };
  }

  private check(jobId: string, run: ActiveRun): void {
    if (this.active.get(jobId) !== run || !run.session) return;
    if (run.session.isAlive() && run.session.isRunning()) return;
    void this.finish(jobId, run, run.error ? "error" : "ok", run.error);
  }

  private async finish(
    jobId: string,
    run: ActiveRun,
    status: ScheduleRunStatus,
    error?: string,
    options: { disable?: boolean } = {},
  ): Promise<void> {
    if (this.active.get(jobId) !== run) return;
    this.active.delete(jobId);
    run.release?.();
    run.release = undefined;
    // The run's session is let go now: its hold depends on the active runs, not on the record,
    // which a reader may see before the store change's own sync gets here.
    this.syncHolds();
    const retryAt = status === "error" && error && run.modelError && !options.disable
      ? this.armRetry(jobId, run, error)
      : null;
    try {
      await updateScheduleRun(jobId, run.runId, {
        status,
        finishedAt: new Date(this.deps.now()).toISOString(),
        ...(error ? { error } : {}),
        ...(run.checkOutput ? { checkOutput: run.checkOutput } : {}),
        ...(retryAt !== null ? { retryAt: new Date(retryAt).toISOString() } : {}),
      }, options, this.deps.storePath);
    } catch (cause) {
      console.error("[pi-web] could not record a scheduled run's outcome:", errorMessage(cause));
    }
  }

  /**
   * Arms the next retry of a run that failed on a transient model error, unless its
   * retries are spent or the schedule's own next slot comes first. Returns when it is due.
   */
  private armRetry(jobId: string, run: ActiveRun, error: string): number | null {
    if (!this.started || !this.isEnabled() || !isTransientModelError(error)) return null;
    const delay = SCHEDULE_RETRY_DELAYS_MS[run.attempt];
    if (delay === undefined) return null;
    const job = readSchedules(this.deps.storePath).find((candidate) => candidate.id === jobId);
    // A Run now of a disabled job is not retried: the user is there to see it fail.
    if (!job || !(job.enabled || (job.schedule.type === "once" && !run.manual))) return null;
    const now = this.deps.now();
    const due = now + delay;
    const nextSlot = job.enabled ? nextRunTime(job, now) : null;
    if (nextSlot !== null && nextSlot <= due) return null;
    const retry: RetryOptions = { attempt: run.attempt + 1, session: run.session, prompt: run.prompt };
    this.clearRetry(jobId);
    const handle = this.deps.setTimer(() => {
      if (this.retryTimers.get(jobId) !== handle) return;
      this.retryTimers.delete(jobId);
      void this.fire(jobId, { retry }).catch((cause) => {
        console.error("[pi-web] a scheduled retry did not start:", errorMessage(cause));
      });
    }, delay);
    this.retryTimers.set(jobId, handle);
    return due;
  }

  private clearRetry(jobId: string): void {
    const handle = this.retryTimers.get(jobId);
    if (handle === undefined) return;
    this.deps.clearTimer(handle);
    this.retryTimers.delete(jobId);
  }

  private clearRetries(): void {
    for (const handle of this.retryTimers.values()) this.deps.clearTimer(handle);
    this.retryTimers.clear();
  }
}

/**
 * A new session in `cwd`, not yet prompted, as POST /api/agent/new starts one: a new-session
 * run's, or start_session's. rpc-manager is imported on first use, not when the server boots.
 */
export async function startWorkspaceSession(
  cwd: string,
  options: { provider?: string; modelId?: string; thinkingLevel?: ThinkingLevel } = {},
): Promise<ScheduledSession> {
  if (!existsSync(cwd)) throw new Error(`The folder ${cwd} does not exist`);
  const [{ startRpcSession }, { allowFileRoot }, { invalidateSessionListCache }] = await Promise.all([
    import("./rpc-manager"),
    import("./file-access"),
    import("./session-reader"),
  ]);
  // A one-time key, as POST /api/agent/new uses: concurrent starts sharing one coalesce.
  const { session } = await startRpcSession(`__new__${randomUUID()}`, "", cwd, {
    ...(options.provider && options.modelId ? { initialModel: { provider: options.provider, modelId: options.modelId } } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
  });
  allowFileRoot(cwd);
  invalidateSessionListCache();
  return session;
}

/** The real session plumbing. */
export function createDefaultSchedulerDeps(): SchedulerDeps {
  return {
    now: () => Date.now(),
    isEnabled: () => isForkFeatureEnabled("schedules"),
    setTimer: (callback, ms) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return handle;
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    async startNewSession(job) {
      const target = job.target.mode === "new" ? job.target : undefined;
      return startWorkspaceSession(job.cwd, {
        ...(target?.provider && target.modelId ? { provider: target.provider, modelId: target.modelId } : {}),
        ...(target?.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
      });
    },
    async openSession(sessionId) {
      const [{ getRpcSession, startRpcSession }, { resolveSessionPath }] = await Promise.all([
        import("./rpc-manager"),
        import("./session-reader"),
      ]);
      const existing = getRpcSession(sessionId);
      if (existing?.isAlive()) return existing;
      const filePath = await resolveSessionPath(sessionId);
      if (!filePath || !existsSync(filePath)) return null;
      const { session } = await startRpcSession(sessionId, filePath, undefined);
      return session;
    },
    holdSession: (sessionId) => registerSessionLivenessProvider({
      name: "pi-web-scheduler",
      sessionId,
      isActive: () => true,
    }),
  };
}

const SCHEDULER_KEY: symbol = Symbol.for("pi-web:scheduler");

/** The process's scheduler, started on first use. */
export function getScheduler(): Scheduler {
  const store = globalThis as Record<symbol, Scheduler | undefined>;
  let scheduler = store[SCHEDULER_KEY];
  if (!scheduler) {
    scheduler = new Scheduler(createDefaultSchedulerDeps());
    store[SCHEDULER_KEY] = scheduler;
    void scheduler.start().catch((error) => {
      console.error("[pi-web] the scheduler did not start:", errorMessage(error));
    });
  }
  return scheduler;
}
