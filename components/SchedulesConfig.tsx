"use client";

import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { useForkFeatures } from "@/hooks/useForkFeatures";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { shortenPath } from "@/lib/display-path";
import { errorMessage } from "@/lib/errors";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { ModelsData } from "@/lib/models-cache";
import { SESSION_PRIORITIES, type SessionPriority } from "@/lib/session-priority";
import { getLastSettingsSelection, setLastSettingsSelection } from "@/lib/settings-navigation";
import { THINKING_LEVELS } from "@/lib/thinking-levels";
import { formatDuration, normalizeScheduleSpec, parseDuration, upcomingRunTimes } from "@/lib/schedule-time";
import { describeCron } from "@/lib/schedule-cron-text";
import type { ScheduleJobView, ScheduleRun, SchedulesResponse, ScheduleSpec } from "@/lib/schedule-types";
import type { SessionInfo } from "@/lib/types";
import { shortenText } from "@/lib/text-cut";
import { ModelSelector } from "./ModelSelector";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  ConfigListAction,
  ConfigPanelShell,
  ConfigScopeSwitch,
  ConfigSidebar,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigStatusDot,
  ConfigSwitch,
} from "./SettingsUi";

// Settings › Schedules (docs/agents/schedules.md): every scheduled prompt,
// grouped by workspace; the detail edits one or creates one.

const POLL_MS = 5000;

const inputStyle: CSSProperties = {
  width: "100%",
  minWidth: 0,
  height: 34,
  padding: "0 9px",
  border: "1px solid var(--border)",
  borderRadius: 5,
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: 12,
  outline: "none",
};

const hintStyle: CSSProperties = { color: "var(--text-dim)", fontSize: 11, lineHeight: 1.4 };

type ScheduleType = ScheduleSpec["type"];
type TargetMode = "session" | "new";

interface Draft {
  name: string;
  cwd: string;
  prompt: string;
  check: string;
  /** "" leaves the session's own. */
  priority: SessionPriority | "";
  enabled: boolean;
  type: ScheduleType;
  cron: string;
  every: string;
  /** A `datetime-local` value. */
  onceAt: string;
  targetMode: TargetMode;
  sessionId: string;
  freshContext: boolean;
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string;
}

function toLocalInput(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function emptyDraft(cwd: string, sessionId: string | null): Draft {
  return {
    name: "",
    cwd,
    prompt: "",
    check: "",
    priority: "",
    enabled: true,
    type: "cron",
    cron: "0 9 * * 1-5",
    every: "1h",
    onceAt: toLocalInput(Date.now() + 60 * 60_000),
    targetMode: sessionId ? "session" : "new",
    sessionId: sessionId ?? "",
    freshContext: false,
    model: null,
    thinkingLevel: "",
  };
}

function draftOf(job: ScheduleJobView): Draft {
  const base = emptyDraft(job.cwd, null);
  return {
    ...base,
    name: job.name,
    prompt: job.prompt,
    check: job.check ?? "",
    priority: job.priority ?? "",
    enabled: job.enabled,
    type: job.schedule.type,
    cron: job.schedule.type === "cron" ? job.schedule.expr : base.cron,
    every: job.schedule.type === "interval" ? formatDuration(job.schedule.everyMs) : base.every,
    onceAt: job.schedule.type === "once" ? toLocalInput(Date.parse(job.schedule.at)) : base.onceAt,
    targetMode: job.target.mode,
    sessionId: job.target.mode === "session" ? job.target.sessionId : "",
    freshContext: job.target.mode === "session" && job.target.freshContext === true,
    model: job.target.mode === "new" && job.target.provider && job.target.modelId
      ? { provider: job.target.provider, modelId: job.target.modelId }
      : null,
    thinkingLevel: job.target.mode === "new" ? job.target.thinkingLevel ?? "" : "",
  };
}

function scheduleOf(draft: Draft): Record<string, unknown> {
  if (draft.type === "cron") return { type: "cron", expr: draft.cron };
  if (draft.type === "interval") return { type: "interval", everyMs: parseDuration(draft.every) ?? Number.NaN };
  const at = draft.onceAt ? new Date(draft.onceAt) : null;
  return { type: "once", at: at && Number.isFinite(at.getTime()) ? at.toISOString() : "" };
}

function jobBody(draft: Draft) {
  return {
    name: draft.name,
    cwd: draft.cwd,
    prompt: draft.prompt,
    // "" removes a check the job had.
    check: draft.check,
    priority: draft.priority,
    enabled: draft.enabled,
    schedule: scheduleOf(draft),
    target: draft.targetMode === "session"
      ? { mode: "session", sessionId: draft.sessionId, ...(draft.freshContext ? { freshContext: true } : {}) }
      : {
          mode: "new",
          ...(draft.model ? { provider: draft.model.provider, modelId: draft.model.modelId } : {}),
          ...(draft.thinkingLevel ? { thinkingLevel: draft.thinkingLevel } : {}),
        },
  };
}

function formatTime(time: string | number): string {
  return new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function describeSpec(spec: ScheduleSpec): string {
  if (spec.type === "cron") return spec.expr;
  if (spec.type === "interval") return `↻ ${formatDuration(spec.everyMs)}`;
  return formatTime(spec.at);
}

function sessionLabel(session: SessionInfo): string {
  const text = session.name?.trim() || session.firstMessage?.trim() || session.id;
  return shortenText(text, 70);
}

const STATUS_COLOR: Record<ScheduleRun["status"], string> = {
  running: "var(--accent)",
  ok: "var(--text-muted)",
  error: "var(--danger)",
  skipped: "var(--text-dim)",
};

export function SchedulesConfig({
  embedded,
  cwd,
  sessionId,
  onClose,
  onOpenSession,
}: {
  embedded: boolean;
  cwd: string | null;
  sessionId: string | null;
  onClose: () => void;
  onOpenSession?: (session: SessionInfo) => void;
}) {
  const { t, locale } = useI18n();
  const forkFeatures = useForkFeatures();
  const isMobile = useIsMobile();
  const [data, setData] = useState<SchedulesResponse | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [models, setModels] = useState<ModelsData["modelList"]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(() => getLastSettingsSelection("schedules"));
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(cwd ?? "", sessionId));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    const response = await fetch("/api/schedules", { cache: "no-store" });
    const next = await readJsonOrThrow<SchedulesResponse>(response);
    setData(next);
    setNow(Date.now());
    return next;
  }, []);

  const loadSessions = useCallback(async () => {
    const response = await fetch("/api/sessions", { cache: "no-store" });
    const next = await readJsonOrThrow<{ sessions: SessionInfo[] }>(response);
    // Subagents and side chats belong to their parent: a schedule targets a top-level session.
    const listed = next.sessions.filter((session) => session.relation?.kind !== "subagent" && session.relation?.kind !== "side");
    setSessions(listed);
    return listed;
  }, []);

  useEffect(() => {
    void load().catch((cause) => setError(errorMessage(cause)));
    void loadSessions().catch(() => {});
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void load().catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, loadSessions]);

  const modelCwd = draft.cwd || cwd;
  useEffect(() => {
    if (!modelCwd) return;
    const controller = new AbortController();
    void fetch(`/api/models?cwd=${encodeURIComponent(modelCwd)}`, { signal: controller.signal })
      .then((response) => readJsonOrThrow<Partial<ModelsData>>(response))
      .then((result) => setModels(result.modelList ?? []))
      .catch(() => {});
    return () => controller.abort();
  }, [modelCwd]);

  const jobs = useMemo(() => data?.workspaces.flatMap((workspace) => workspace.jobs) ?? [], [data]);
  const selected = creating ? null : jobs.find((job) => job.id === selectedId) ?? null;

  // A selected job's saved state fills the editor until the user changes something.
  useEffect(() => {
    if (selected && !dirty) setDraft(draftOf(selected));
  }, [selected, dirty]);

  const workspaceChoices = useMemo(() => {
    const seen = new Set<string>();
    const choices: string[] = [];
    for (const path of [draft.cwd, cwd, ...jobs.map((job) => job.cwd), ...sessions.map((session) => session.cwd)]) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      choices.push(path);
    }
    return choices;
  }, [cwd, draft.cwd, jobs, sessions]);

  const sessionChoices = useMemo(
    () => sessions
      .filter((session) => session.cwd === draft.cwd && !session.transient)
      .sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified)),
    [draft.cwd, sessions],
  );

  const modelOptions = useMemo(() => models.map((model) => ({
    provider: model.provider,
    providerName: model.providerName,
    modelId: model.id,
    name: model.name,
  })), [models]);

  const cronText = useMemo(
    () => (draft.type === "cron" ? describeCron(draft.cron, locale, t) : null),
    [draft.type, draft.cron, locale, t],
  );
  const preview = useMemo(() => {
    try {
      const spec = normalizeScheduleSpec(scheduleOf(draft), now, { allowPastOnce: !creating });
      return { times: upcomingRunTimes(spec, now, 3), error: null };
    } catch (cause) {
      return { times: [], error: errorMessage(cause) };
    }
  }, [creating, draft, now]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDirty(true);
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const select = (job: ScheduleJobView) => {
    setCreating(false);
    setSelectedId(job.id);
    setLastSettingsSelection("schedules", job.id);
    setDirty(false);
    setError(null);
    setDraft(draftOf(job));
  };

  const beginCreate = () => {
    setCreating(true);
    setSelectedId(null);
    setDirty(false);
    setError(null);
    setDraft(emptyDraft(cwd ?? workspaceChoices[0] ?? "", sessionId && sessions.some((session) => session.id === sessionId && session.cwd === cwd) ? sessionId : null));
    void loadSessions().catch(() => {});
  };

  const post = async (body: Record<string, unknown>) => {
    const response = await fetch("/api/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return readJsonOrThrow<{ job?: ScheduleJobView; ok?: boolean }>(response);
  };

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const save = () => act(async () => {
    const result = await post(creating
      ? { action: "add", job: jobBody(draft) }
      : { action: "update", id: selected?.id, job: jobBody(draft) });
    setDirty(false);
    setCreating(false);
    if (result.job) {
      setSelectedId(result.job.id);
      setLastSettingsSelection("schedules", result.job.id);
    }
    await load();
  });

  const toggle = (enabled: boolean) => {
    if (creating) {
      update("enabled", enabled);
      return;
    }
    if (!selected) return;
    void act(async () => {
      await post({ action: enabled ? "enable" : "disable", id: selected.id });
      setDraft((current) => ({ ...current, enabled }));
      await load();
    });
  };

  const remove = () => {
    if (!selected || !window.confirm(t("schedules.deleteConfirm", { name: selected.name }))) return;
    void act(async () => {
      await post({ action: "remove", id: selected.id });
      setSelectedId(null);
      setDirty(false);
      await load();
    });
  };

  const runNow = () => {
    if (!selected) return;
    void act(async () => {
      await post({ action: "run-now", id: selected.id });
      await load();
    });
  };

  const openSession = async (id: string) => {
    if (!onOpenSession) return;
    let session = sessions.find((candidate) => candidate.id === id);
    if (!session) session = (await loadSessions().catch(() => [] as SessionInfo[])).find((candidate) => candidate.id === id);
    if (session) onOpenSession(session);
    else setError(t("schedules.sessionUnknown", { id }));
  };

  const editing = creating || selected !== null;
  const canSave = editing && !busy && (creating || dirty) && draft.prompt.trim() !== "" && draft.cwd !== ""
    && !preview.error && (draft.targetMode === "new" || draft.sessionId !== "");
  const targetSessionMissing = draft.targetMode === "session" && draft.sessionId !== ""
    && !sessionChoices.some((session) => session.id === draft.sessionId);

  return (
    <ConfigPanelShell embedded={embedded} title={t("settings.schedules")} onClose={onClose}>
      <ConfigSplitView>
        <ConfigSidebar>
          <ConfigSidebarList>
            {data === null ? (
              <div style={{ padding: 10, color: "var(--text-dim)", fontSize: 12 }}>{t("schedules.loading")}</div>
            ) : data.workspaces.length === 0 ? (
              <div style={{ padding: 10, color: "var(--text-dim)", fontSize: 12 }}>{t("schedules.empty")}</div>
            ) : data.workspaces.map((workspace) => (
              <div key={workspace.key} className="config-sidebar-group">
                <ConfigSidebarGroupLabel>{workspace.name}</ConfigSidebarGroupLabel>
                {workspace.jobs.map((job) => (
                  <ConfigSidebarItem key={job.id} active={!creating && selectedId === job.id} onClick={() => select(job)} title={job.prompt}>
                    <ConfigStatusDot active={job.enabled} color={job.running ? "var(--accent)" : job.lastStatus === "error" ? "var(--danger)" : undefined} />
                    <ConfigSidebarText className={`is-grow${job.enabled ? "" : " is-muted"}`}>{job.name}</ConfigSidebarText>
                    <span style={{ color: "var(--text-dim)", fontSize: 11, whiteSpace: "nowrap" }}>
                      {job.running ? t("schedules.status.running") : job.nextRunAt ? formatTime(job.nextRunAt) : describeSpec(job.schedule)}
                    </span>
                  </ConfigSidebarItem>
                ))}
              </div>
            ))}
          </ConfigSidebarList>
          <ConfigListAction active={creating} onClick={beginCreate}>{t("schedules.new")}</ConfigListAction>
        </ConfigSidebar>

        <ConfigDetail>
          <ConfigDetailStack className="is-fill">
            {!editing ? (
              <ConfigEmptyState>{t("schedules.selectHint")}</ConfigEmptyState>
            ) : (
              <ConfigDetailStack>
                <ConfigDetailHeader>
                  <ConfigDetailHeaderInfo>
                    {selected && (
                      <span className="config-detail-path">
                        {selected.running
                          ? t("schedules.status.running")
                          : selected.nextRunAt ? t("schedules.nextRun", { time: formatTime(selected.nextRunAt) }) : t("schedules.notScheduled")}
                      </span>
                    )}
                  </ConfigDetailHeaderInfo>
                  <ConfigDetailActions>
                    {selected && <ConfigButton size="small" onClick={runNow} disabled={busy || selected.running}>{t("schedules.runNow")}</ConfigButton>}
                    {selected && <ConfigButton variant="danger" size="small" onClick={remove} disabled={busy}>{t("schedules.delete")}</ConfigButton>}
                    <ConfigSwitch checked={draft.enabled} disabled={busy} label={t("schedules.enabled")} onChange={toggle} />
                  </ConfigDetailActions>
                </ConfigDetailHeader>

                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1fr) minmax(0, 1fr)", gap: 12 }}>
                  <ConfigField label={t("schedules.name")}>
                    <input aria-label={t("schedules.name")} value={draft.name} disabled={busy} onChange={(event) => update("name", event.target.value)} style={inputStyle} />
                  </ConfigField>
                  <ConfigField label={t("schedules.workspace")}>
                    <select
                      aria-label={t("schedules.workspace")}
                      value={draft.cwd}
                      disabled={busy}
                      onChange={(event) => {
                        update("cwd", event.target.value);
                        update("sessionId", "");
                      }}
                      style={inputStyle}
                    >
                      {workspaceChoices.map((path) => <option key={path} value={path}>{shortenPath(path)}</option>)}
                    </select>
                  </ConfigField>
                </div>

                <ConfigField label={t("schedules.prompt")}>
                  <textarea
                    aria-label={t("schedules.prompt")}
                    value={draft.prompt}
                    disabled={busy}
                    onChange={(event) => update("prompt", event.target.value)}
                    style={{ ...inputStyle, height: 140, minHeight: 100, maxHeight: "50vh", padding: 9, resize: "vertical", lineHeight: 1.5 }}
                  />
                </ConfigField>

                <ConfigField label={t("schedules.check")}>
                  <input
                    aria-label={t("schedules.check")}
                    value={draft.check}
                    disabled={busy}
                    spellCheck={false}
                    placeholder="./scripts/has-work.sh"
                    onChange={(event) => update("check", event.target.value)}
                    style={{ ...inputStyle, fontFamily: "var(--font-mono)" }}
                  />
                </ConfigField>

                <ConfigField label={t("schedules.when")}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <ConfigScopeSwitch<ScheduleType>
                      value={draft.type}
                      label={t("schedules.when")}
                      size="small"
                      options={(["cron", "interval", "once"] as const).map((type) => ({ value: type, label: t(`schedules.type.${type}`), disabled: busy }))}
                      onChange={(type) => update("type", type)}
                    />
                    {draft.type === "cron" && (
                      <>
                        <input aria-label={t("schedules.type.cron")} value={draft.cron} disabled={busy} onChange={(event) => update("cron", event.target.value)} style={{ ...inputStyle, fontFamily: "var(--font-mono)" }} />
                        {cronText && <span style={{ ...hintStyle, color: "var(--text-muted)" }}>{cronText}</span>}
                        <span style={hintStyle}>{t("schedules.cronHint", { tz: data?.timeZone ?? "" })}</span>
                      </>
                    )}
                    {draft.type === "interval" && (
                      <>
                        <input aria-label={t("schedules.type.interval")} value={draft.every} disabled={busy} onChange={(event) => update("every", event.target.value)} style={{ ...inputStyle, maxWidth: 160 }} />
                        <span style={hintStyle}>{t("schedules.intervalHint")}</span>
                      </>
                    )}
                    {draft.type === "once" && (
                      <input type="datetime-local" aria-label={t("schedules.type.once")} value={draft.onceAt} disabled={busy} onChange={(event) => update("onceAt", event.target.value)} style={{ ...inputStyle, maxWidth: 240 }} />
                    )}
                    {preview.error
                      ? <span role="alert" style={{ ...hintStyle, color: "var(--danger)" }}>{preview.error}</span>
                      : preview.times.length > 0 && (
                        <span style={hintStyle}>{t("schedules.upcoming", { times: preview.times.map(formatTime).join(" · ") })}</span>
                      )}
                  </div>
                </ConfigField>

                <ConfigField label={t("schedules.target")}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <ConfigScopeSwitch<TargetMode>
                      value={draft.targetMode}
                      label={t("schedules.target")}
                      size="small"
                      options={(["session", "new"] as const).map((mode) => ({ value: mode, label: t(`schedules.target.${mode}`), disabled: busy }))}
                      onChange={(mode) => update("targetMode", mode)}
                    />
                    {draft.targetMode === "session" ? (
                      <>
                        <select aria-label={t("schedules.target.session")} value={draft.sessionId} disabled={busy} onChange={(event) => update("sessionId", event.target.value)} style={inputStyle}>
                          <option value="" disabled>{t("schedules.chooseSession")}</option>
                          {targetSessionMissing && <option value={draft.sessionId}>{t("schedules.sessionUnknown", { id: draft.sessionId.slice(0, 8) })}</option>}
                          {sessionChoices.map((session) => <option key={session.id} value={session.id}>{sessionLabel(session)}</option>)}
                        </select>
                        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}>
                          <ConfigSwitch checked={draft.freshContext} disabled={busy} size="small" label={t("schedules.freshContext")} onChange={(checked) => update("freshContext", checked)} />
                          <span aria-hidden="true">{t("schedules.freshContext")}</span>
                        </div>
                      </>
                    ) : (
                      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1.5fr) minmax(120px, 0.75fr)", gap: 12 }}>
                        <ConfigField label={t("schedules.model")}>
                          <ModelSelector
                            options={modelOptions}
                            value={draft.model}
                            onChange={(provider, modelId) => update("model", { provider, modelId })}
                            onClear={() => update("model", null)}
                            emptyLabel={t("schedules.default")}
                            disabled={busy}
                            ariaLabel={t("schedules.model")}
                            variant="field"
                            placement="auto"
                          />
                        </ConfigField>
                        <ConfigField label={t("schedules.thinking")}>
                          <select aria-label={t("schedules.thinking")} value={draft.thinkingLevel} disabled={busy} onChange={(event) => update("thinkingLevel", event.target.value)} style={inputStyle}>
                            <option value="">{t("schedules.default")}</option>
                            {THINKING_LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
                          </select>
                        </ConfigField>
                      </div>
                    )}
                  </div>
                </ConfigField>

                {forkFeatures.sessionPriority && (
                  <ConfigField label={t("session.priority")}>
                    <select aria-label={t("session.priority")} value={draft.priority} disabled={busy} onChange={(event) => update("priority", event.target.value as SessionPriority | "")} style={{ ...inputStyle, maxWidth: 240 }}>
                      <option value="">{t("schedules.default")}</option>
                      {SESSION_PRIORITIES.map((level) => <option key={level} value={level}>{t(`session.priority.${level}`)}</option>)}
                    </select>
                  </ConfigField>
                )}

                {selected && (
                  <ConfigField label={t("schedules.runs")}>
                    {selected.runs.length === 0 ? (
                      <span style={hintStyle}>{t("schedules.noRuns")}</span>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {[...selected.runs].reverse().map((run) => (
                          <div key={run.id} style={{ display: "flex", alignItems: "baseline", gap: 10, fontSize: 12, minWidth: 0 }}>
                            <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{formatTime(run.at)}</span>
                            <span style={{ color: STATUS_COLOR[run.status], whiteSpace: "nowrap" }} title={run.checkOutput}>{t(`schedules.status.${run.status}`)}</span>
                            {run.attempt && <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{t("schedules.retryAttempt", { n: run.attempt })}</span>}
                            {run.retryAt && run === selected.runs[selected.runs.length - 1] && !selected.running && (
                              <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{t("schedules.retryAt", { time: formatTime(run.retryAt) })}</span>
                            )}
                            {run.error && <span style={{ color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }} title={run.error}>{run.error}</span>}
                            {run.sessionId && onOpenSession && (
                              <button
                                type="button"
                                onClick={() => void openSession(run.sessionId!)}
                                style={{ marginLeft: "auto", background: "none", border: "none", padding: 0, color: "var(--accent)", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap" }}
                              >
                                {sessions.find((session) => session.id === run.sessionId)?.name ?? run.sessionId.slice(0, 8)} →
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </ConfigField>
                )}
              </ConfigDetailStack>
            )}
          </ConfigDetailStack>
        </ConfigDetail>
      </ConfigSplitView>
      <ConfigFooter status={error && <span role="alert" style={{ color: "var(--danger)" }}>{error}</span>}>
        {editing && (
          <ConfigButton variant="primary" onClick={() => void save()} disabled={!canSave}>
            {busy ? t("schedules.saving") : creating ? t("schedules.create") : t("schedules.save")}
          </ConfigButton>
        )}
      </ConfigFooter>
    </ConfigPanelShell>
  );
}
