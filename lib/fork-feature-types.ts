// The fork's own features and their switches (fork-only, docs/fork-release.md). Client-safe:
// Settings › General, the top bar and Session info read these through GET /api/fork-features.

export const FORK_FEATURES = ["contextMap", "schedules", "sessionPriority"] as const;

export type ForkFeature = (typeof FORK_FEATURES)[number];

export type ForkFeatures = Record<ForkFeature, boolean>;

/** A fresh install: everything on, as before the switches existed. */
export const DEFAULT_FORK_FEATURES: ForkFeatures = {
  contextMap: true,
  schedules: true,
  sessionPriority: true,
};

export function isForkFeature(value: unknown): value is ForkFeature {
  return typeof value === "string" && (FORK_FEATURES as readonly string[]).includes(value);
}
