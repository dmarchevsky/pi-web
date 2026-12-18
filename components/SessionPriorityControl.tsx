"use client";

import { useEffect, useState } from "react";
import { sendAgentCommand } from "@/lib/agent-client";
import { errorMessage } from "@/lib/errors";
import type { MessageKey, Translate } from "@/lib/i18n/types";
import { SESSION_PRIORITIES, type SessionPriority, type SessionPriorityState } from "@/lib/session-priority";

// Session info's ollamaMQ section (fork-only, docs/agents/session-priority.md): the label sent as
// x-session-name and the priority /prio sets. Reading never starts the session; setting does,
// as /prio would.

const PRIORITY_KEYS: Record<SessionPriority, MessageKey> = {
  background: "session.priority.background",
  low: "session.priority.low",
  normal: "session.priority.normal",
  high: "session.priority.high",
  top: "session.priority.top",
};

export function SessionPriorityControl({ sessionId, translate }: { sessionId: string; translate: Translate }) {
  const [state, setState] = useState<SessionPriorityState | null>(null);
  const [saving, setSaving] = useState<SessionPriority | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setState(null);
    setError(null);
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/priority`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return; // not saved yet (a fresh composer) or gone: nothing to show
        setState(await response.json() as SessionPriorityState);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [sessionId]);

  if (!state) return null;

  const choose = async (priority: SessionPriority) => {
    if (saving || priority === state.priority) return;
    setSaving(priority);
    setError(null);
    try {
      setState(await sendAgentCommand<SessionPriorityState>(sessionId, { type: "set_session_priority", priority }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{translate("session.ollamaSection")}</div>
      <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 12, rowGap: 6, alignItems: "center" }}>
        <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{translate("session.priorityLabel")}</div>
        <div style={{ color: "var(--text-muted)", minWidth: 0, overflowWrap: "anywhere" }}>#{state.label}</div>
        <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{translate("session.priority")}</div>
        <div role="radiogroup" aria-label={translate("session.priority")} style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {SESSION_PRIORITIES.map((priority) => {
            const selected = state.priority === priority;
            return (
              <button
                key={priority}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={saving !== null}
                onClick={() => void choose(priority)}
                style={{
                  padding: "2px 10px",
                  fontSize: 11,
                  fontFamily: "inherit",
                  borderRadius: 4,
                  border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                  background: selected ? "var(--bg-selected)" : "transparent",
                  color: selected ? "var(--text)" : "var(--text-muted)",
                  cursor: saving !== null ? "default" : "pointer",
                  opacity: saving !== null && saving !== priority ? 0.6 : 1,
                }}
              >
                {translate(PRIORITY_KEYS[priority])}
              </button>
            );
          })}
        </div>
        {error && <div role="alert" style={{ gridColumn: "1 / -1", color: "var(--danger)" }}>{error}</div>}
      </div>
    </div>
  );
}
