// Session label and priority for ollamaMQ (fork-only, docs/agents/session-priority.md): the
// pi-session extension (github.com/dmarchevsky/pi-session) built into pi-web. Pure functions,
// shared by the extension, the API route and tests, plus the registry of live sessions.

/**
 * `background` and `low` are pi-web's own: ollamaMQ schedules `low` after normal work and
 * `background` after `low`, but the pi-session package's `/prio` refuses both (a session set to
 * either there reads as normal).
 */
export type SessionPriority = "background" | "low" | "normal" | "high" | "top";

export const SESSION_PRIORITIES: readonly SessionPriority[] = ["background", "low", "normal", "high", "top"];

/** The custom entry `/prio` appends; the same type the pi-session package writes. */
export const SESSION_PRIORITY_ENTRY = "pi-session";

export interface SessionPriorityState {
  priority: SessionPriority;
  /** `x-session-name`: ASCII slug, at most 64 `[a-z0-9-]`. */
  label: string;
}

export function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function parsePriority(text: string): SessionPriority | undefined {
  const value = text.trim().toLowerCase();
  return (SESSION_PRIORITIES as readonly string[]).includes(value) ? value as SessionPriority : undefined;
}

export function firstWords(text: string): string {
  return slugify(text).split("-").filter(Boolean).slice(0, 4).join("-");
}

export function userText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        const item = part as { type?: unknown; text?: unknown } | null;
        return item?.type === "text" ? String(item.text ?? "") : "";
      })
      .join(" ")
      .trim();
  }
  return "";
}

type BranchEntry = {
  type?: unknown;
  customType?: unknown;
  data?: { prio?: unknown } | null;
  message?: { role?: unknown; content?: unknown } | null;
};

/** The last claim on the branch wins; a fork's fresh branch carries none, so it starts at normal. */
export function lastPriority(entries: readonly unknown[]): SessionPriority {
  let priority: SessionPriority = "normal";
  for (const raw of entries) {
    const entry = raw as BranchEntry | null;
    if (entry?.type === "custom" && entry.customType === SESSION_PRIORITY_ENTRY) {
      const level = parsePriority(String(entry.data?.prio ?? ""));
      if (level) priority = level;
    }
  }
  return priority;
}

export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/** The first user message's first four words, or "" when there is none yet. */
export function firstUserSlug(entries: readonly unknown[]): string {
  for (const raw of entries) {
    const entry = raw as BranchEntry | null;
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const text = userText(entry.message.content);
    if (text) return firstWords(text);
  }
  return "";
}

/** The label ladder: session name, then the first user message's words, then the folder, then "session". */
export function deriveLabel(name: string | undefined, entries: readonly unknown[], cwd: string): string {
  const named = name ? slugify(name) : "";
  if (named) return named;
  return firstUserSlug(entries) || slugify(baseName(cwd)) || "session";
}

/** A live session's handle, registered by the extension while its session runs. */
export interface SessionPriorityHandle {
  get(): SessionPriorityState;
  /** Records the claim in the session (a `pi-session` entry) and sends it from the next request on. */
  set(priority: SessionPriority): void;
}

const REGISTRY_KEY = Symbol.for("pi-web:session-priority");

// On globalThis: the route bundles and the session's own bundle each load this module.
function registry(): Map<string, SessionPriorityHandle> {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Map<string, SessionPriorityHandle> };
  holder[REGISTRY_KEY] ??= new Map();
  return holder[REGISTRY_KEY];
}

export function registerSessionPriority(sessionId: string, handle: SessionPriorityHandle): () => void {
  registry().set(sessionId, handle);
  return () => {
    if (registry().get(sessionId) === handle) registry().delete(sessionId);
  };
}

export function getSessionPriorityHandle(sessionId: string): SessionPriorityHandle | undefined {
  return registry().get(sessionId);
}
