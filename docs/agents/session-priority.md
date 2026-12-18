# Session label and priority for ollamaMQ (fork-only)

The pi-session extension ([dmarchevsky/pi-session](https://github.com/dmarchevsky/pi-session) 0.1.3) built into pi-web. Upstream would decline it (a feature that is a pi extension), so it lives only in this fork, mostly in its own files:

- `lib/session-priority.ts`: pure functions (slug ladder, priority parsing, last claim on a branch) and the registry of live sessions' handles, on `globalThis` (`Symbol.for("pi-web:session-priority")`) because route bundles and the session's bundle each load the module.
- `lib/session-priority-extension.ts`: the inline extension `pi-web-session-priority` and `preferPiWebSessionPriorityExtension()`.
- `app/api/sessions/[id]/priority/route.ts`: GET the label and priority.
- `set_session_priority` in `lib/agent-session-wrapper.ts` (rule `waitsForExtensions`).
- `components/SessionPriorityControl.tsx`, in Session info (`components/SessionInfoPanel.tsx`).
- The extension wiring in `lib/rpc-manager.ts`, and the `session.ollamaSection` / `session.priority*` strings.

## Behavior: the package's, plus `low` and `background`

Every provider request carries `x-session-id`, `x-session-name` (the slug: session name, else the first user message's first four words, else the folder, else `session`) and `x-session-priority` (`background` / `low` / `high` / `top`; removed when normal). `/prio [background|low|normal|high|top]` shows or sets the priority and appends a `pi-session` custom entry, so a resume keeps it and a fork (a fresh branch) starts at normal. An unnamed session is named with its slug at start and renamed once to the first user message's words while the name is still its own; a user-set name is never overwritten. Same entry type as the package, so sessions move between the CLI (with the package) and pi-web.

`low` and `background` are pi-web's own additions: the package (0.1.3) knows only normal, high and top. Its `/prio` refuses them, and if its branch reading skips unknown levels as pi-web's port of it does, the CLI reads such a session as the level before it, normal by default. ollamaMQ queues `low` after normal work and `background` after `low` (its lowest class); neither is clamped by its `tenant_priority` setting, since asking to wait is no privilege.

Loaded in normal sessions, side chats, scheduled runs and subagent children; not in Chat only sessions (they load no extensions of the user's either). A subagent child sends its own `x-session-id`, and as its name the slug of its task description: the runtime names the child before it starts (`lib/subagent-runtime.ts`), so the extension takes the name for a user-set one and never renames it. A child starts at normal priority, since its branch holds no `pi-session` entry. The extension is an inline factory, so it loads under `noExtensions`, and `scopeSubagentExtensions()` keeps it. A child whose profile loads extensions gets the same `preferPiWebSessionPriorityExtension()` filter, applied after its profile's scope. Spawn (`lib/subagent-runtime.ts`) and RPC reopen (`lib/rpc-manager.ts`) build a child's loader apart, so both take the extension and the filter from `subagentSessionPriorityLoader()`: spawn once left them out, and every new subagent reached ollamaMQ with no `x-session-*` headers until it was reopened. `lib/subagent-session-headers.integration.test.mjs` pins both paths.

## One source per header

`preferPiWebSessionPriorityExtension()` (in `extensionsOverride`) leaves out any other extension that registers `/prio` and handles `before_provider_headers`: the installed package, which pi-web sessions would otherwise load beside the built-in (two `/prio`s, two writers of each header). The pi CLI keeps loading the package.

## Session info

The control reads `GET /api/sessions/[id]/priority`: a live session answers from its extension's handle; any other is read from its file (`lastPriority()` and `deriveLabel()` over the branch) and never started. A session not saved yet (no file) shows nothing. Choosing a level posts `set_session_priority`, which starts the session as `/prio` would and appends the same entry. The handle skips a level the session already has and its branch already claims (a scheduled job's priority, set before every run: docs/agents/schedules.md); `/prio` itself always appends, as the package does.

## Switch

Settings › General › Fork features › ollamaMQ label and priority (`lib/fork-features.ts`). When it is off, sessions started afterwards don't get `pi-web-session-priority`, so an installed pi-session package is no longer filtered and loads itself. Session info hides the control, and `set_session_priority` refuses (no handle).
