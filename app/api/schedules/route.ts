import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { errorMessage } from "@/lib/errors";
import { projectIdentityKey } from "@/lib/project-identity";
import { readSessionUiState } from "@/lib/session-ui-state";
import { resolveProject } from "@/lib/worktree";
import { projectNameOf } from "@/lib/session-tree";
import { getScheduler } from "@/lib/schedule-runner";
import {
  addSchedule,
  createScheduleJob,
  readSchedules,
  removeSchedule,
  ScheduleInputError,
  ScheduleNotFoundError,
  updateSchedule,
} from "@/lib/schedule-store";
import { nextRunTime } from "@/lib/schedule-time";
import type { ScheduleDraft, ScheduleSummary, ScheduleWorkspaceView, SchedulesResponse } from "@/lib/schedule-types";

export const dynamic = "force-dynamic";

// GET: every scheduled prompt, grouped by workspace as the sidebar groups sessions.
// ?summary=1: only the counts the top bar's Schedules badge shows.
export async function GET(req: Request) {
  try {
    const scheduler = getScheduler();
    const jobs = readSchedules();
    if (new URL(req.url).searchParams.get("summary") === "1") {
      const now = Date.now();
      const body: ScheduleSummary = !scheduler.isEnabled() ? { active: 0, running: 0 } : {
        active: jobs.filter((job) => job.enabled && nextRunTime(job, now) !== null).length,
        running: jobs.filter((job) => scheduler.isJobRunning(job.id)).length,
      };
      return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
    }
    const names = readSessionUiState().projectNames ?? {};
    const now = Date.now();
    const workspaces = new Map<string, ScheduleWorkspaceView>();
    const roots = new Map<string, string>();
    await Promise.all([...new Set(jobs.map((job) => job.cwd))].map(async (cwd) => {
      try {
        roots.set(cwd, (await resolveProject(cwd)).projectRoot);
      } catch {
        roots.set(cwd, cwd);
      }
    }));
    for (const job of jobs) {
      const root = roots.get(job.cwd) ?? job.cwd;
      const key = projectIdentityKey(root);
      let workspace = workspaces.get(key);
      if (!workspace) {
        workspace = { key, root, name: Object.hasOwn(names, key) ? names[key] : projectNameOf(root), jobs: [] };
        workspaces.set(key, workspace);
      }
      const next = nextRunTime(job, now);
      workspace.jobs.push({
        ...job,
        nextRunAt: next === null ? null : new Date(next).toISOString(),
        running: scheduler.isJobRunning(job.id),
      });
    }
    const body: SchedulesResponse = {
      workspaces: [...workspaces.values()].sort((a, b) => a.name.localeCompare(b.name)),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

type Body =
  | { action: "add"; job?: ScheduleDraft }
  | { action: "update"; id?: unknown; job?: ScheduleDraft }
  | { action: "remove" | "enable" | "disable" | "run-now"; id?: unknown };

// POST { action: add | update | remove | enable | disable | run-now, id?, job? }
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    const body = await req.json() as Body;
    const now = Date.now();
    const scheduler = getScheduler();
    if (!scheduler.isEnabled()) {
      return NextResponse.json({ error: "Scheduled prompts are turned off in Settings › General" }, { status: 409 });
    }
    if (body.action === "add") {
      const job = await addSchedule(createScheduleJob(body.job ?? {}, { now, createdBy: "ui" }));
      return NextResponse.json({ job });
    }
    if (typeof body.id !== "string" || !body.id) {
      return NextResponse.json({ error: "id is required" }, { status: 400 });
    }
    switch (body.action) {
      case "update":
        return NextResponse.json({ job: await updateSchedule(body.id, body.job ?? {}, now) });
      case "enable":
      case "disable":
        return NextResponse.json({ job: await updateSchedule(body.id, { enabled: body.action === "enable" }, now) });
      case "remove":
        return NextResponse.json({ job: await removeSchedule(body.id) });
      case "run-now": {
        if (!readSchedules().some((job) => job.id === body.id)) throw new ScheduleNotFoundError(body.id);
        // Answers once the run has started; it goes on in the background.
        await scheduler.runNow(body.id);
        return NextResponse.json({ ok: true });
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (error) {
    const status = error instanceof ScheduleInputError ? 400 : error instanceof ScheduleNotFoundError ? 404 : 500;
    return NextResponse.json({ error: errorMessage(error) }, { status });
  }
}
