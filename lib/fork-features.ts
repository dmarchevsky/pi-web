import { mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { errorCode, errorMessage } from "./errors";
import { serializeByKey } from "./key-serializer";
import { readRegularFileText } from "./regular-file";
import { DEFAULT_FORK_FEATURES, FORK_FEATURES, type ForkFeature, type ForkFeatures } from "./fork-feature-types";

// The switches of the fork's features in `pi-web-features.json` beside pi's own files
// (fork-only, docs/fork-release.md). A missing file or key is on. Sessions read it at every
// start, so a read is cached by the file's mtime and size. Writes are serialized, locked and
// atomic; a file that cannot be parsed reads as all on and is set aside, never overwritten, by
// the next change. Every change is announced: the scheduler re-arms or stands down at once.

const STORE_VERSION = 1;
const MAX_BYTES = 64 * 1024;
const QUEUE_KEY: symbol = Symbol.for("pi-web:fork-features-write-queue");
const LISTENERS_KEY: symbol = Symbol.for("pi-web:fork-features-listeners");
const CACHE_KEY: symbol = Symbol.for("pi-web:fork-features-cache");

const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
};

export function getForkFeaturesPath(): string {
  return join(getAgentDir(), "pi-web-features.json");
}

type Listener = () => void;
type Cache = { path: string; stamp: string; features: ForkFeatures };

function listeners(): Set<Listener> {
  const holder = globalThis as typeof globalThis & { [LISTENERS_KEY]?: Set<Listener> };
  holder[LISTENERS_KEY] ??= new Set();
  return holder[LISTENERS_KEY];
}

function cache(): { current?: Cache } {
  const holder = globalThis as typeof globalThis & { [CACHE_KEY]?: { current?: Cache } };
  holder[CACHE_KEY] ??= {};
  return holder[CACHE_KEY];
}

export function onForkFeaturesChanged(listener: Listener): () => void {
  listeners().add(listener);
  return () => listeners().delete(listener);
}

function announceChange(): void {
  for (const listener of [...listeners()]) {
    try {
      listener();
    } catch (error) {
      console.error("[pi-web] fork features listener failed:", errorMessage(error));
    }
  }
}

/** The stored switches, or null when the text is not a features file. */
function parseFeatures(text: string): ForkFeatures | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const document = parsed as { version?: unknown; features?: unknown } | null;
  if (!document || typeof document !== "object" || document.version !== STORE_VERSION) return null;
  const stored = document.features;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const features = { ...DEFAULT_FORK_FEATURES };
  for (const name of FORK_FEATURES) {
    const value = (stored as Record<string, unknown>)[name];
    if (typeof value === "boolean") features[name] = value;
  }
  return features;
}

/** Never throws: anything unreadable is the defaults, all on. */
export function readForkFeatures(path?: string): ForkFeatures {
  let target: string;
  try {
    target = path ?? getForkFeaturesPath();
  } catch {
    return { ...DEFAULT_FORK_FEATURES };
  }
  let stamp: string;
  try {
    const stat = statSync(target);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return { ...DEFAULT_FORK_FEATURES };
  }
  const cached = cache().current;
  if (cached && cached.path === target && cached.stamp === stamp) return { ...cached.features };
  let features: ForkFeatures;
  try {
    const text = readRegularFileText(target, MAX_BYTES);
    features = (text === undefined ? null : parseFeatures(text)) ?? { ...DEFAULT_FORK_FEATURES };
  } catch (error) {
    console.warn(`[pi-web] could not read the fork features: ${errorMessage(error)}`);
    return { ...DEFAULT_FORK_FEATURES };
  }
  cache().current = { path: target, stamp, features };
  return { ...features };
}

export function isForkFeatureEnabled(name: ForkFeature, path?: string): boolean {
  return readForkFeatures(path)[name];
}

/** Applies `patch` under the lock and returns every switch as stored. */
export function writeForkFeatures(patch: Partial<ForkFeatures>, path?: string): Promise<ForkFeatures> {
  let target: string;
  try {
    target = path ?? getForkFeaturesPath();
  } catch (error) {
    return Promise.reject(error);
  }
  return serializeByKey(QUEUE_KEY, target, async () => {
    mkdirSync(dirname(target), { recursive: true });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(target, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") throw new Error("Another process holds the fork features lock");
      throw error;
    }
    let changed = false;
    try {
      const text = readRegularFileText(target, MAX_BYTES);
      let current = { ...DEFAULT_FORK_FEATURES };
      if (text !== undefined) {
        const parsed = parseFeatures(text);
        if (parsed) current = parsed;
        else {
          const backup = `${target}.corrupt-${Date.now()}`;
          renameSync(target, backup);
          console.warn(`[pi-web] ${target} could not be parsed; moved it to ${backup}`);
        }
      }
      const next = { ...current };
      for (const name of FORK_FEATURES) {
        if (typeof patch[name] === "boolean") next[name] = patch[name];
      }
      if (FORK_FEATURES.every((name) => next[name] === current[name]) && text !== undefined && parseFeatures(text)) {
        return next;
      }
      writePrivateFileAtomicSync(target, JSON.stringify({ version: STORE_VERSION, features: next }, null, 2) + "\n");
      cache().current = undefined;
      changed = true;
      return next;
    } finally {
      try {
        await release();
      } catch {
        // A compromised lock was already reported.
      }
      if (changed) announceChange();
    }
  });
}
