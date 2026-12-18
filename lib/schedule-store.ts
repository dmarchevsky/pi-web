import { existsSync, mkdirSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { serializeByKey } from "./key-serializer";
import { readRegularFileText } from "./regular-file";
import { errorCode, errorMessage } from "./errors";
import { isThinkingLevel } from "./thinking-levels";
import { parsePriority, type SessionPriority } from "./session-priority";
import { normalizeScheduleSpec, ScheduleSpecError } from "./schedule-time";
import {
  MAX_SCHEDULE_NAME_LENGTH,
  MAX_SCHEDULE_CHECK_LENGTH,
  MAX_SCHEDULE_PROMPT_LENGTH,
  MAX_SCHEDULE_RUNS,
  type ScheduleDraft,
  type ScheduleJob,
  type ScheduleRun,
  type ScheduleRunStatus,
  type ScheduleSpec,
  type ScheduleTarget,
} from "./schedule-types";

// Scheduled prompts in `pi-web-schedules.json` beside pi's own files
// (docs/agents/schedules.md). Like the sidebar's UI state it holds what the
// user chose: writes are serialized in-process, locked against other
// processes and replaced atomically, and a file that cannot be parsed is set
// aside, never overwritten. Every change is announced to the runner through
// `onSchedulesChanged`, which re-arms its timers.

const STORE_VERSION = 1;
const MAX_BYTES = 4 * 1024 * 1024;
const QUEUE_KEY: symbol = Symbol.for("pi-web:schedule-store-write-queue");
const LISTENERS_KEY: symbol = Symbol.for("pi-web:schedule-store-listeners");
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] the schedules lock was compromised: ${error.message}`);
  },
};

export class ScheduleInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleInputError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`No scheduled prompt with id ${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

export function getSchedulesPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-schedules.json");
}

type Listener = () => void;

function listeners(): Set<Listener> {
  const store = globalThis as Record<symbol, Set<Listener> | undefined>;
  return (store[LISTENERS_KEY] ??= new Set());
}

/** Called after every write to the schedules file in this process. */
export function onSchedulesChanged(listener: Listener): () => void {
  listeners().add(listener);
  return () => listeners().delete(listener);
}

function announceChange(): void {
  for (const listener of [...listeners()]) {
    try {
      listener();
    } catch (error) {
      console.error("[pi-web] schedules listener failed:", errorMessage(error));
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function normalizeTarget(value: unknown): ScheduleTarget {
  if (!isRecord(value)) throw new ScheduleInputError("target must be an object");
  if (value.mode === "session") {
    const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new ScheduleInputError("Choose the session the prompt is sent to");
    return { mode: "session", sessionId, ...(value.freshContext === true ? { freshContext: true } : {}) };
  }
  if (value.mode === "new") {
    const provider = typeof value.provider === "string" ? value.provider.trim() : "";
    const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
    if (Boolean(provider) !== Boolean(modelId)) throw new ScheduleInputError("provider and modelId go together");
    if (value.thinkingLevel !== undefined && value.thinkingLevel !== "" && !isThinkingLevel(value.thinkingLevel)) {
      throw new ScheduleInputError(`Invalid thinking level: ${String(value.thinkingLevel)}`);
    }
    return {
      mode: "new",
      ...(provider ? { provider, modelId } : {}),
      ...(isThinkingLevel(value.thinkingLevel) ? { thinkingLevel: value.thinkingLevel } : {}),
    };
  }
  throw new ScheduleInputError("target.mode is session or new");
}

function normalizeName(value: unknown, prompt: string): string {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  const fallback = prompt.trim().replace(/\s+/g, " ").slice(0, 40);
  const chosen = name || fallback;
  if (!chosen) throw new ScheduleInputError("Give the schedule a name");
  if (chosen.length > MAX_SCHEDULE_NAME_LENGTH) throw new ScheduleInputError(`A name is at most ${MAX_SCHEDULE_NAME_LENGTH} characters`);
  return chosen;
}

function normalizePrompt(value: unknown): string {
  const prompt = typeof value === "string" ? value.trim() : "";
  if (!prompt) throw new ScheduleInputError("Write the prompt to send");
  if (prompt.length > MAX_SCHEDULE_PROMPT_LENGTH) throw new ScheduleInputError(`A prompt is at most ${MAX_SCHEDULE_PROMPT_LENGTH} characters`);
  return prompt;
}

/** The job's check command, or undefined for none (blank). */
function normalizeCheck(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ScheduleInputError("check is a shell command");
  const check = value.trim();
  if (check.length > MAX_SCHEDULE_CHECK_LENGTH) throw new ScheduleInputError(`A check is at most ${MAX_SCHEDULE_CHECK_LENGTH} characters`);
  return check || undefined;
}

/** The job's session priority, or undefined for the session's own ("" or none). */
function normalizePriority(value: unknown): SessionPriority | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const level = typeof value === "string" ? parsePriority(value) : undefined;
  if (!level) throw new ScheduleInputError("priority is background, low, normal, high or top");
  return level;
}

function normalizeCwd(value: unknown): string {
  const cwd = typeof value === "string" ? value.trim() : "";
  if (!cwd || !isAbsolute(cwd)) throw new ScheduleInputError("Choose the workspace folder");
  if (!existsSync(cwd)) throw new ScheduleInputError(`The folder ${cwd} does not exist`);
  return cwd;
}

function normalizeSpec(value: unknown, now: number, previous?: ScheduleSpec): ScheduleSpec {
  // An unchanged one-shot may keep a time that has passed (its job is being renamed, say).
  const unchanged = previous !== undefined && JSON.stringify(value) === JSON.stringify(previous);
  try {
    return normalizeScheduleSpec(value, now, { allowPastOnce: unchanged });
  } catch (error) {
    if (error instanceof ScheduleSpecError) throw new ScheduleInputError(error.message);
    throw error;
  }
}

/** A new job from a client's draft; throws ScheduleInputError on anything invalid. */
export function createScheduleJob(
  draft: ScheduleDraft,
  options: { now: number; createdBy: ScheduleJob["createdBy"]; createdInSession?: string; id?: string },
): ScheduleJob {
  const prompt = normalizePrompt(draft.prompt);
  const check = normalizeCheck(draft.check);
  return {
    id: options.id ?? randomUUID(),
    name: normalizeName(draft.name, prompt),
    cwd: normalizeCwd(draft.cwd),
    prompt,
    ...(check ? { check } : {}),
    ...(normalizePriority(draft.priority) ? { priority: normalizePriority(draft.priority) } : {}),
    enabled: draft.enabled === undefined ? true : draft.enabled === true,
    schedule: normalizeSpec(draft.schedule, options.now),
    target: normalizeTarget(draft.target),
    createdAt: new Date(options.now).toISOString(),
    createdBy: options.createdBy,
    ...(options.createdInSession ? { createdInSession: options.createdInSession } : {}),
    runCount: 0,
    runs: [],
  };
}

/** `job` with the draft's fields applied; fields the draft leaves out keep their value. */
export function applyScheduleDraft(job: ScheduleJob, draft: ScheduleDraft, now: number): ScheduleJob {
  const prompt = draft.prompt === undefined ? job.prompt : normalizePrompt(draft.prompt);
  const { check: previousCheck, priority: previousPriority, ...rest } = job;
  const check = draft.check === undefined ? previousCheck : normalizeCheck(draft.check);
  const priority = draft.priority === undefined ? previousPriority : normalizePriority(draft.priority);
  return {
    ...rest,
    prompt,
    ...(check ? { check } : {}),
    ...(priority ? { priority } : {}),
    name: draft.name === undefined ? job.name : normalizeName(draft.name, prompt),
    cwd: draft.cwd === undefined ? job.cwd : normalizeCwd(draft.cwd),
    enabled: draft.enabled === undefined ? job.enabled : draft.enabled === true,
    schedule: draft.schedule === undefined ? job.schedule : normalizeSpec(draft.schedule, now, job.schedule),
    target: draft.target === undefined ? job.target : normalizeTarget(draft.target),
  };
}

const RUN_STATUSES = new Set<ScheduleRunStatus>(["running", "ok", "error", "skipped"]);

function readRun(value: unknown): ScheduleRun | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.at !== "string") return null;
  if (!RUN_STATUSES.has(value.status as ScheduleRunStatus)) return null;
  return {
    id: value.id,
    at: value.at,
    status: value.status as ScheduleRunStatus,
    ...(optionalString(value.finishedAt) ? { finishedAt: value.finishedAt as string } : {}),
    ...(optionalString(value.sessionId) ? { sessionId: value.sessionId as string } : {}),
    ...(optionalString(value.error) ? { error: value.error as string } : {}),
    ...(Number.isSafeInteger(value.attempt) && (value.attempt as number) > 0 ? { attempt: value.attempt as number } : {}),
    ...(optionalString(value.retryAt) ? { retryAt: value.retryAt as string } : {}),
    ...(optionalString(value.checkOutput) ? { checkOutput: value.checkOutput as string } : {}),
  };
}

/** A stored job's check; a hand-edited one that is too long is dropped, not the job. */
function readCheck(value: unknown): string | undefined {
  try {
    return normalizeCheck(value);
  } catch {
    return undefined;
  }
}

/** A stored job, or null when it is malformed (a hand edit gone wrong): that job is skipped, the rest load. */
function readJob(value: unknown): ScheduleJob | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  try {
    const prompt = normalizePrompt(value.prompt);
    const cwd = typeof value.cwd === "string" && isAbsolute(value.cwd) ? value.cwd : null;
    if (!cwd) return null;
    const lastStatus = RUN_STATUSES.has(value.lastStatus as ScheduleRunStatus) ? value.lastStatus as ScheduleRunStatus : undefined;
    return {
      id: value.id,
      name: normalizeName(value.name, prompt),
      cwd,
      prompt,
      ...(readCheck(value.check) ? { check: readCheck(value.check) } : {}),
      ...(typeof value.priority === "string" && parsePriority(value.priority) ? { priority: parsePriority(value.priority) } : {}),
      enabled: value.enabled === true,
      schedule: normalizeScheduleSpec(value.schedule, Date.now(), { allowPastOnce: true }),
      target: normalizeTarget(value.target),
      createdAt: optionalString(value.createdAt) ?? new Date(0).toISOString(),
      createdBy: value.createdBy === "agent" ? "agent" : "ui",
      ...(optionalString(value.createdInSession) ? { createdInSession: value.createdInSession as string } : {}),
      runCount: typeof value.runCount === "number" && value.runCount >= 0 ? Math.floor(value.runCount) : 0,
      ...(optionalString(value.lastRunAt) ? { lastRunAt: value.lastRunAt as string } : {}),
      ...(lastStatus ? { lastStatus } : {}),
      ...(optionalString(value.lastError) ? { lastError: value.lastError as string } : {}),
      runs: Array.isArray(value.runs)
        ? value.runs.map(readRun).filter((run): run is ScheduleRun => run !== null).slice(-MAX_SCHEDULE_RUNS)
        : [],
    };
  } catch {
    return null;
  }
}

type Parsed = { ok: true; jobs: ScheduleJob[]; dropped: number } | { ok: false };

function parseStore(text: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!isRecord(raw) || !Array.isArray(raw.jobs)) return { ok: false };
  const jobs = raw.jobs.map(readJob).filter((job): job is ScheduleJob => job !== null);
  return { ok: true, jobs, dropped: raw.jobs.length - jobs.length };
}

/** Every job; a missing or unparsable file reads as none. Never throws. */
export function readSchedules(path?: string): ScheduleJob[] {
  try {
    const target = path ?? getSchedulesPath();
    const text = readRegularFileText(target, MAX_BYTES);
    if (text === undefined) return [];
    const parsed = parseStore(text);
    if (parsed.ok) return parsed.jobs;
    console.warn(`[pi-web] ${target} is not a valid schedules file; reading it as empty until the next change sets it aside`);
    return [];
  } catch (error) {
    console.warn(`[pi-web] could not read the schedules: ${errorMessage(error)}`);
    return [];
  }
}

function backUpCorruptFile(path: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
    console.warn(`[pi-web] ${path} could not be parsed; moved it to ${backup} and started with no schedules`);
  } catch (error) {
    console.warn(`[pi-web] ${path} could not be parsed and could not be moved aside (${errorMessage(error)})`);
  }
}

export interface ScheduleEdit<T> {
  jobs: ScheduleJob[];
  result: T;
  /** False leaves the file as it is. Default true. */
  changed?: boolean;
}

/**
 * Reads the file under the lock, applies `edit`, and replaces the file when it
 * changed something. The edit gets its own copy of the jobs.
 */
export function editSchedules<T>(edit: (jobs: ScheduleJob[]) => ScheduleEdit<T>, path?: string): Promise<T> {
  let target: string;
  try {
    target = path ?? getSchedulesPath();
  } catch (error) {
    return Promise.reject(error);
  }
  return serializeByKey(QUEUE_KEY, target, async () => {
    mkdirSync(dirname(target), { recursive: true });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(target, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") throw new Error("Another process holds the schedules lock");
      throw error;
    }
    let changed = false;
    try {
      const text = readRegularFileText(target, MAX_BYTES);
      let jobs: ScheduleJob[] = [];
      if (text !== undefined) {
        const parsed = parseStore(text);
        if (parsed.ok) jobs = parsed.jobs;
        else backUpCorruptFile(target);
      }
      const outcome = edit(structuredClone(jobs));
      if (outcome.changed === false) return outcome.result;
      const document = { version: STORE_VERSION, jobs: outcome.jobs };
      writePrivateFileAtomicSync(target, JSON.stringify(document, null, 2) + "\n");
      changed = true;
      return outcome.result;
    } finally {
      try {
        await release();
      } catch {
        // A compromised lock was already reported through onCompromised.
      }
      if (changed) announceChange();
    }
  });
}

function findIndex(jobs: ScheduleJob[], id: string): number {
  const index = jobs.findIndex((job) => job.id === id);
  if (index < 0) throw new ScheduleNotFoundError(id);
  return index;
}

function assertUniqueName(jobs: ScheduleJob[], job: ScheduleJob): void {
  if (jobs.some((other) => other.id !== job.id && other.cwd === job.cwd && other.name === job.name)) {
    throw new ScheduleInputError(`This workspace already has a schedule named "${job.name}"`);
  }
}

export function addSchedule(job: ScheduleJob, path?: string): Promise<ScheduleJob> {
  return editSchedules((jobs) => {
    assertUniqueName(jobs, job);
    return { jobs: [...jobs, job], result: job };
  }, path);
}

export function updateSchedule(id: string, draft: ScheduleDraft, now: number, path?: string): Promise<ScheduleJob> {
  return editSchedules((jobs) => {
    const index = findIndex(jobs, id);
    const next = applyScheduleDraft(jobs[index], draft, now);
    assertUniqueName(jobs, next);
    jobs[index] = next;
    return { jobs, result: next };
  }, path);
}

export function removeSchedule(id: string, path?: string): Promise<ScheduleJob> {
  return editSchedules((jobs) => {
    const index = findIndex(jobs, id);
    const [removed] = jobs.splice(index, 1);
    return { jobs, result: removed };
  }, path);
}

/** Appends a run (trimming the history) and updates the job's last-run fields. */
export function recordScheduleRun(
  id: string,
  run: ScheduleRun,
  options: { countRun: boolean; disable?: boolean },
  path?: string,
): Promise<ScheduleJob | null> {
  return editSchedules<ScheduleJob | null>((jobs) => {
    const index = jobs.findIndex((job) => job.id === id);
    if (index < 0) return { jobs, result: null, changed: false };
    const job = jobs[index];
    job.runs = [...job.runs, run].slice(-MAX_SCHEDULE_RUNS);
    if (options.countRun) {
      job.runCount += 1;
      job.lastRunAt = run.at;
    }
    job.lastStatus = run.status;
    if (run.error) job.lastError = run.error;
    else delete job.lastError;
    if (options.disable) job.enabled = false;
    return { jobs, result: job };
  }, path);
}

/** Changes a recorded run by id and mirrors it into the job's last-run fields when it is the newest. */
export function updateScheduleRun(
  id: string,
  runId: string,
  patch: { status?: ScheduleRunStatus; error?: string; sessionId?: string; finishedAt?: string; retryAt?: string; checkOutput?: string },
  options: { disable?: boolean } = {},
  path?: string,
): Promise<ScheduleJob | null> {
  return editSchedules<ScheduleJob | null>((jobs) => {
    const job = jobs.find((candidate) => candidate.id === id);
    const run = job?.runs.find((candidate) => candidate.id === runId);
    if (!job || !run) return { jobs, result: null, changed: false };
    if (patch.status) run.status = patch.status;
    if (patch.finishedAt) run.finishedAt = patch.finishedAt;
    if (patch.sessionId) run.sessionId = patch.sessionId;
    if (patch.error) run.error = patch.error;
    if (patch.retryAt) run.retryAt = patch.retryAt;
    if (patch.checkOutput) run.checkOutput = patch.checkOutput;
    // Only the newest run speaks for the job.
    if (job.runs[job.runs.length - 1] === run) {
      job.lastStatus = run.status;
      if (run.error) job.lastError = run.error;
      else delete job.lastError;
    }
    if (options.disable) job.enabled = false;
    return { jobs, result: job };
  }, path);
}

/**
 * At server start: runs still marked running were cut off by the previous
 * process. They are marked interrupted, so the UI does not show them as live.
 */
export function markInterruptedRuns(now: number, path?: string): Promise<number> {
  return editSchedules((jobs) => {
    let count = 0;
    for (const job of jobs) {
      for (const run of job.runs) {
        if (run.status !== "running") continue;
        run.status = "error";
        run.error = "Interrupted: pi-web stopped during the run";
        run.finishedAt = new Date(now).toISOString();
        count += 1;
      }
      if (job.lastStatus === "running") {
        job.lastStatus = "error";
        job.lastError = "Interrupted: pi-web stopped during the run";
        count += 1;
      }
    }
    return { jobs, result: count, changed: count > 0 };
  }, path);
}
