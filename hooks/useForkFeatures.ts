"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_FORK_FEATURES, type ForkFeature, type ForkFeatures } from "@/lib/fork-feature-types";

// The fork's feature switches for the page (fork-only, docs/fork-release.md). One store per page:
// fetched on first use and again whenever the page shows; until then all on, the default, so
// nothing appears and vanishes on load. Settings › General changes them through setForkFeature.

let state: ForkFeatures = DEFAULT_FORK_FEATURES;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: ForkFeatures): void {
  if ((Object.keys(next) as ForkFeature[]).every((name) => next[name] === state[name])) return;
  state = next;
  for (const listener of listeners) listener();
}

function load(): Promise<void> {
  loading ??= fetch("/api/fork-features", { cache: "no-store" })
    .then(async (response) => {
      if (response.ok) publish({ ...DEFAULT_FORK_FEATURES, ...await response.json() as Partial<ForkFeatures> });
    })
    .catch(() => {})
    .finally(() => { loading = null; });
  return loading;
}

function onVisible(): void {
  if (document.visibilityState === "visible") void load();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    void load();
    document.addEventListener("visibilitychange", onVisible);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) document.removeEventListener("visibilitychange", onVisible);
  };
}

export function useForkFeatures(): ForkFeatures {
  return useSyncExternalStore(subscribe, () => state, () => DEFAULT_FORK_FEATURES);
}

/** Saves one switch; every subscriber sees the stored answer. */
export async function setForkFeature(feature: ForkFeature, enabled: boolean): Promise<void> {
  const response = await fetch("/api/fork-features", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ feature, enabled }),
  });
  const body = await response.json().catch(() => ({})) as Partial<ForkFeatures> & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  publish({ ...DEFAULT_FORK_FEATURES, ...body });
}
