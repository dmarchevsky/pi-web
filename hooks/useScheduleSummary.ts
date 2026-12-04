"use client";

import { useEffect, useState } from "react";
import type { ScheduleSummary } from "@/lib/schedule-types";

// The top bar's Schedules badge (fork-only, docs/agents/schedules.md): the
// counts, polled while the page is visible and fetched again on `refreshKey`
// (Settings closing, where jobs are edited).
const POLL_MS = 15_000;

/** `enabled`: Settings › General's Scheduled prompts switch; off, nothing is polled. */
export function useScheduleSummary(refreshKey: unknown, enabled = true): ScheduleSummary | null {
  const [summary, setSummary] = useState<ScheduleSummary | null>(null);

  useEffect(() => {
    if (!enabled) {
      setSummary(null);
      return;
    }
    let cancelled = false;
    let controller: AbortController | null = null;
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      controller?.abort();
      controller = new AbortController();
      try {
        const response = await fetch("/api/schedules?summary=1", { cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const data = await response.json() as ScheduleSummary;
        if (!cancelled) {
          setSummary((previous) => previous?.active === data.active && previous.running === data.running ? previous : data);
        }
      } catch {
        // Offline or aborted: keep the last counts.
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshKey, enabled]);

  return summary;
}
