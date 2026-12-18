# Scheduled prompts (fork-only)

Upstream declines schedulers (CONTRIBUTING.md, "Out of scope"), so this feature lives only in the dmarchevsky fork. Keep it in its own files and touch shared files as little as possible, so upstream merges stay easy.

Files: `lib/schedule-types.ts`, `lib/schedule-time.ts`, `lib/schedule-check.ts`, `lib/schedule-store.ts`, `lib/schedule-runner.ts`, `lib/schedule-extension.ts`, `app/api/schedules/route.ts`, `components/SchedulesConfig.tsx`. Hooks in shared files:
- the scheduler start in `instrumentation-node.ts`;
- `createScheduleExtension()` and `preferPiWebScheduleExtension()` in `lib/rpc-manager.ts`;
- the `schedules` section in `lib/settings-navigation.ts` and `components/SettingsPanel.tsx`;
- the top bar's Schedules button after Tools (`renderSchedulesButton`, badge from `hooks/useScheduleSummary.ts` → `GET /api/schedules?summary=1`) and `onOpenSession` in `components/AppShell.tsx`.

## Why the server runs it, not pi-schedule-prompt

pi-schedule-prompt arms its timers inside a session's extension. Nothing fires while no session of that project is loaded: after a restart, or once every session has idled out. Its separate-model runs are in-memory child sessions that pi-web cannot stream. The pi-web scheduler starts at boot and needs no open page or session. Every run goes through a regular `AgentSessionWrapper`, so it streams, shows as running, and notifies like any other run.

## Store

`~/.pi/agent/pi-web-schedules.json` follows the same rules as `pi-web-session-state.json`:
- writes are serialized and locked with `proper-lockfile`, then written atomically;
- a file that won't parse is renamed `.corrupt-<time>` on the next write, never overwritten;
- a malformed job is skipped when read, and the other jobs still load.

Every write in this process calls the `onSchedulesChanged` listeners, which live on globalThis because route bundles each have their own copy of the module. The runner re-arms all timers on each call.

## Runner

- **Singleton:** one `Scheduler` under `Symbol.for("pi-web:scheduler")`. `getScheduler()` starts it. It runs from instrumentation at boot, and again when a route first uses it if boot failed.
- **Start:** runs still marked `running` become `error: Interrupted`.
- **Missed runs:**
  - a cron or interval job moves on to its next slot; an interval keeps its phase;
  - a one-shot whose time passed while the server was down runs once at boot.
- **One-shots:** a one-shot is disabled as it fires. `nextRunTime` treats it as done once `lastRunAt >= at`, so moving its time later makes it due again.
- **Cron double-fire guard:** the next cron slot is counted from `lastRunAt + 1s`, so a timer that fires a hair early can't hit the same slot twice.
- **Overlap:** a slot that comes while the job's previous run is still going is recorded as `skipped`. It is not queued.
- **Session mode:** opens the session if it isn't loaded (`getRpcSession`, else `resolveSessionPath` + `startRpcSession`). A busy session gets the prompt with `streamingBehavior: "followUp"`, as pi-schedule-prompt delivers it. A session that is gone fails the run and disables the job.
- **Fresh context** (`target.freshContext`, the session target's "Fresh context each run" switch, the tool's `fresh_context`): pi has no `/clear`, and a session-mode run otherwise sends the whole history again. Before the prompt, `AgentSessionWrapper.startFreshBranch()` navigates to the session's first user message (`navigateTree()`, as "Edit from here" does), so the leaf sits before every message and the run starts a new branch. One session id and one sidebar row per job, the model and thinking entries ahead of that message kept, earlier runs readable as branches in the BranchNavigator. A new-session job would also clear the context, but leaves a row per run. A busy session cannot move its leaf (pi refuses mid-run) and a follow-up would land on the old branch, so the run is recorded `skipped` ("The session was busy"); a `session_before_tree` handler that cancels the move fails the run, with nothing sent.
- **New mode:** starts the session the way `POST /api/agent/new` does (one-time `__new__` key, `allowFileRoot`, `invalidateSessionListCache`), names it `⏱ <job name>`, then prompts it.
- **End of a run:** the run ends when the wrapper is no longer running or no longer alive. The check runs after `agent_settled`, `prompt_done`, `prompt_error` and `session_ended`, and on a 15 s poll in case an event is missed. A `prompt_error` or an assistant `message_end` with `stopReason: "error"` marks the run failed.
- **Retries:** pi's own auto-retry (`retry.*` in settings.json, by default 3 tries over about 15 s) runs first, inside the turn. A run that still ends on a transient model error (`isTransientModelError`: network failures, timeouts, overload, 429 or 5xx) is fired again after 5 min, then after 15 min (`SCHEDULE_RETRY_DELAYS_MS`):
  - the retry is recorded as a run with `attempt`, not counted in `runCount`, and the failed run gets `retryAt`;
  - a new-session job's retry prompts the session the failed run made;
  - there is no retry when the job's next slot comes first, for setup errors (`prompt_error`), for a Run now of a disabled job, or once the job is disabled or the feature is off. A run the schedule or Run now starts replaces a retry that is still waiting;
  - a later successful assistant `message_end` clears an earlier error, so a turn that pi's auto-retry recovers ends `ok`.
- **Idle timeout:** a liveness provider (`pi-web-scheduler`, `lib/session-liveness.ts`) holds two kinds of session:
  - the target of every enabled session-mode job;
  - every session a run is still using.

  A finished new-mode run's session then idles out normally, so per-run sessions don't pile up in memory.

## Check script

A job's optional `check` is a shell command that runs before the agent, so a slot with nothing to do (no new release for a sync job, say) costs no model turn (`lib/schedule-check.ts`).
- **Verdict:** exit 0 runs the agent; exit 1 records the run `skipped` with "Nothing to do"; any other exit, a signal, a failed spawn or the 2-minute timeout (`SCHEDULE_CHECK_TIMEOUT_MS`) fails it. A failed check is not a model error, so it is never retried.
- **Prompt:** on exit 0, trimmed stdout (the last 8000 chars) is appended to the prompt under `Check output:`, so the agent is told what was found. The end of the combined output (2000 chars) is kept on the run as `checkOutput`, the status's tooltip in Settings › Schedules.
- **Process:** `$SHELL -c` (else `/bin/sh`) in the job's cwd, stdin closed, in its own process group so a timeout ends whatever it started (SIGTERM, then SIGKILL after 2 s); `shell: true` on Windows. Env adds `PI_WEB_SCHEDULE_ID`, `PI_WEB_SCHEDULE_NAME`, and `PI_WEB_SCHEDULE_LAST_OK_AT` (the newest `ok` run's `at`), so a script can ask "anything since the last successful run?" without keeping state.
- **Order:** the run is recorded `running` (overlap and holds as for any run), then the check runs before any session is opened or started: a skipped slot loads no wrapper. The check runs detached from `fire()`, so Run now answers at once rather than after the check. The fresh-context busy test comes after it. The feature switched off during the check fails the run.
- **Retries** send the prompt the failed run sent (`RetryOptions.prompt`) without checking again: the slot's check already passed.
- **Who sets it:** Settings › Schedules and the `schedule_prompt` tool's `check` (`""` removes it). The command later runs unattended outside any agent turn, so extension guards on `bash` never see it; that is accepted, as the agent can already run any command in the workspace.

## Priority

A job's optional `priority` (background, low, normal, high, top; none leaves the session's own) is the ollamaMQ level each run sets on its session (docs/agents/session-priority.md). The runner sends `set_session_priority` after the fresh-context move and before the prompt, so it is claimed on the branch the prompt goes to (it survives a reload) and every request of the run carries it, the first included. Asking the agent to run `/prio` cannot do this: the model has no tool for a slash command, and its first request has gone out by then. The handle writes no entry when the session already has the level, claimed on its branch, so a recurring job does not add one per run. With the priority switch off the session has no handle: the refusal is logged and the run goes ahead at the session's own level. Settings › Schedules shows the field only while that switch is on; the tool's `priority` takes `session` for none.

## Tool

`schedule_prompt` belongs to the inline extension `pi-web-schedules`. It is scoped to the session's cwd, and `target` defaults to this session. Any other extension that registers `schedule_prompt`, such as pi-schedule-prompt from the user's packages, is left out of pi-web sessions along with its conflict errors. This is the same pattern `preferPiWebSubagentExtension` uses for `pi-subagents`. Without it, the extension's own timers would fire the same jobs a second time.

## start_session

`lib/start-session-tool.ts`, registered by the same extension, so the Scheduled prompts switch covers it too. It lets a scheduled check hand each item it finds (a new Jira ticket, say) to a sidebar session of its own, in the same workspace, and go on without waiting.
- It starts the session through `startWorkspaceSession()` (the same path a new-session run takes), names it, sends the prompt, and returns. A running session never idles out, so nothing holds it.
- A name already used by a session of the workspace (case-insensitive, saved or live) is refused, so a later check that sees the same item doesn't start it twice. The agent is told to put the item's key in the name.
- Names being started are also kept in-process for a minute, so parallel calls see each other before pi writes the file (it waits for the first reply).

## Switch

Settings › General › Fork features › Scheduled prompts (`lib/fork-features.ts`). When it is off:
- the scheduler clears its timers and target holds; a run under way finishes and lets go;
- `runNow` and the API's POST refuse (409); `?summary=1` answers zeros;
- the top bar button and the Settings section go away;
- sessions started afterwards don't get `pi-web-schedules`, so `preferPiWebScheduleExtension` has nothing to prefer and an installed pi-schedule-prompt loads again.

The jobs stay in their file. Switching it back on re-arms them at once through `onForkFeaturesChanged`.
