import type {
  ExtensionAPI,
  ExtensionContext,
  InlineExtension,
  LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import {
  baseName,
  firstWords,
  lastPriority,
  parsePriority,
  registerSessionPriority,
  SESSION_PRIORITY_ENTRY,
  slugify,
  userText,
  type SessionPriority,
} from "./session-priority";

// The pi-session extension (github.com/dmarchevsky/pi-session 0.1.3) built into pi-web
// (fork-only, docs/agents/session-priority.md): x-session-id, x-session-name and
// x-session-priority on every provider request, and /prio. Same behavior as the package, plus a
// handle per live session (lib/session-priority.ts) for Session info's priority control. The
// installed package is left out of pi-web sessions, or each header would have two sources.

export const HOST_SESSION_PRIORITY_EXTENSION_NAME = "pi-web-session-priority";
const HOST_PATH = `<inline:${HOST_SESSION_PRIORITY_EXTENSION_NAME}>`;
export const SESSION_PRIORITY_COMMAND = "prio";

export function createSessionPriorityExtension(): InlineExtension {
  return {
    name: HOST_SESSION_PRIORITY_EXTENSION_NAME,
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      // Keyed by session id: /new, /resume and /fork replace the session inside one wrapper.
      const priority = new Map<string, SessionPriority>();
      const slug = new Map<string, string>();
      const slugNamed = new Set<string>(); // the slug came from a user-set name, which wins
      const slugUpgraded = new Set<string>(); // already upgraded from the first user message
      const autoName = new Map<string, string>(); // the name this extension set (id -> slug)
      const unregister = new Map<string, () => void>();

      const setPriority = (id: string, level: SessionPriority) => {
        priority.set(id, level);
        pi.appendEntry(SESSION_PRIORITY_ENTRY, { prio: level });
      };

      const rebuild = (ctx: ExtensionContext) => {
        const sm = ctx.sessionManager;
        const id = sm.getSessionId();
        const entries = sm.getBranch() as unknown[];
        priority.set(id, lastPriority(entries));
        slugNamed.delete(id);
        slugUpgraded.delete(id);
        const name = sm.getSessionName();
        const nameSlug = name ? slugify(name) : "";
        if (nameSlug) {
          slug.set(id, nameSlug);
          if (nameSlug !== autoName.get(id)) slugNamed.add(id);
        } else {
          let textSlug = "";
          for (const raw of entries) {
            const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown } };
            if (entry?.type === "message" && entry.message?.role === "user" && userText(entry.message.content)) {
              textSlug = firstWords(userText(entry.message.content));
              break;
            }
          }
          slug.set(id, textSlug || slugify(baseName(sm.getCwd())) || "session");
          if (textSlug) slugUpgraded.add(id);
        }
        if (!name && !autoName.has(id)) {
          const value = slug.get(id)!;
          autoName.set(id, value);
          pi.setSessionName(value); // readable names in /resume
        }
      };

      pi.on("session_start", (_event, ctx) => {
        rebuild(ctx);
        const id = ctx.sessionManager.getSessionId();
        unregister.get(id)?.();
        unregister.set(id, registerSessionPriority(id, {
          get: () => ({ priority: priority.get(id) ?? "normal", label: slug.get(id) || "session" }),
          // A level the session already has, claimed on this branch, writes no new entry: a
          // scheduled job sets it before every run. A fresh branch has no claim, so it gets one.
          set: (level) => {
            if (priority.get(id) === level && lastPriority(ctx.sessionManager.getBranch() as unknown[]) === level) return;
            setPriority(id, level);
          },
        }));
      });

      pi.on("session_shutdown", (_event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        unregister.get(id)?.();
        unregister.delete(id);
      });

      pi.on("session_info_changed", (event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        const value = event.name ? slugify(event.name) : "";
        if (!value) return rebuild(ctx); // name cleared: back down the ladder
        slug.set(id, value);
        if (value !== autoName.get(id)) slugNamed.add(id);
      });

      pi.on("message_start", (event, ctx) => {
        const message = event.message as { role?: unknown; content?: unknown };
        if (message?.role !== "user") return;
        const id = ctx.sessionManager.getSessionId();
        if (slugNamed.has(id) || slugUpgraded.has(id)) return;
        const text = userText(message.content);
        if (!text) return;
        slugUpgraded.add(id);
        const words = firstWords(text);
        if (!words) return;
        slug.set(id, words);
        // The shown name follows the header's slug while it is still this extension's own;
        // autoName first, so session_info_changed does not take the rename for the user's.
        if (autoName.get(id) === ctx.sessionManager.getSessionName()) {
          autoName.set(id, words);
          pi.setSessionName(words);
        }
      });

      pi.on("before_provider_headers", (event, ctx) => {
        const id = ctx.sessionManager.getSessionId();
        event.headers["x-session-id"] = id;
        event.headers["x-session-name"] = slug.get(id) || "session";
        const level = priority.get(id) ?? "normal";
        event.headers["x-session-priority"] = level === "normal" ? null : level; // null deletes it
      });

      pi.registerCommand(SESSION_PRIORITY_COMMAND, {
        description: "ollamaMQ session priority: /prio [background|low|normal|high|top]",
        handler: async (args, ctx) => {
          const id = ctx.sessionManager.getSessionId();
          const arg = (args ?? "").trim();
          if (!arg) {
            ctx.ui.notify(`priority=${priority.get(id) ?? "normal"} name=${slug.get(id) ?? "session"} id=${id}`, "info");
            return;
          }
          const level = parsePriority(arg);
          if (!level) {
            ctx.ui.notify("usage: /prio background|low|normal|high|top", "error");
            return;
          }
          setPriority(id, level);
          ctx.ui.notify(`priority=${level}`, "info");
        },
      });
    },
  };
}

/**
 * Leaves out another extension that sends the same headers (the installed pi-session package):
 * one registering /prio and handling before_provider_headers.
 */
export function preferPiWebSessionPriorityExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const host = base.extensions.find((extension) => extension.path === HOST_PATH);
  if (!host?.commands.has(SESSION_PRIORITY_COMMAND)) return base;
  const others = new Set(base.extensions
    .filter((extension) => extension.path !== HOST_PATH
      && extension.commands.has(SESSION_PRIORITY_COMMAND)
      && (extension.handlers.get("before_provider_headers")?.length ?? 0) > 0)
    .map((extension) => extension.path));
  if (others.size === 0) return base;
  return {
    ...base,
    extensions: base.extensions.filter((extension) => !others.has(extension.path)),
    errors: base.errors.filter((error) => !others.has(error.path)),
  };
}

/**
 * What a subagent child loads for its session headers: the extension, and the override that
 * leaves out an installed pi-session package after the profile's own scope. Spawn
 * (lib/subagent-runtime.ts) and reopen (lib/rpc-manager.ts) build a child's loader apart, so
 * both take it from here; a child spawned without it sent no x-session-* headers at all.
 */
export function subagentSessionPriorityLoader(enabled: boolean): {
  factories: InlineExtension[];
  wrapOverride: (
    override?: (base: LoadExtensionsResult) => LoadExtensionsResult,
  ) => (base: LoadExtensionsResult) => LoadExtensionsResult;
} {
  return {
    factories: enabled ? [createSessionPriorityExtension()] : [],
    wrapOverride: (override) => (base) => preferPiWebSessionPriorityExtension(override ? override(base) : base),
  };
}
