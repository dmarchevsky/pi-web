import { createStoredChoice } from "./useStoredChoice";

/**
 * Where an assistant reply's time shows (fork-only): on each turn's last reply
 * (upstream's rule), or on every step, Process details included. Per browser.
 */
export type StepTimestamps = "last" | "every";

export const STEP_TIMESTAMPS_STORAGE_KEY = "pi-step-timestamps";

const choice = createStoredChoice<StepTimestamps>(
  STEP_TIMESTAMPS_STORAGE_KEY,
  (raw) => (raw === "every" ? "every" : "last"),
  "last",
);

export function setStepTimestamps(every: boolean): void {
  choice.set(every ? "every" : "last");
}

/** Whether every assistant step shows its time. */
export function useStepTimestamps(): boolean {
  return choice.use() === "every";
}
