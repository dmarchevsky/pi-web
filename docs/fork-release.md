# Fork releases (dmarchevsky/pi-web)

This fork builds its own releases with `.github/workflows/fork-release.yml`. Upstream's npm and Docker publishing (`publish.yml`), its desktop apps (`macos-app.yml`, `windows-app.yml`) and its demo site (`demo-pages.yml`) are turned off in this fork's Actions settings.

## Fork features

What this fork adds to upstream pi-web. Each release's notes copy the lines whose `since` tag the build contains, so add a line here in the commit that adds a feature, with the tag its first build will get (`v<upstream>+dm.<N>`, the next N).

- **Context usage map** (since `dm-v0.15.0-dm.1`): Session Info's dropdown ends with a folded map of what the next request carries (system prompt, instruction files, skills, tools, messages), with per-category previews; a port of pi-context-view's usage view. See [sessions.md](agents/sessions.md).
- **Scheduled prompts** (since `v0.21.0+dm.1`): Settings › Schedules (and the top bar's Schedules button) runs prompts on cron, interval or one-time schedules, per workspace, in an existing session or a new session each run, from the server even with no page open; the agent can schedule through the `schedule_prompt` tool, and hand work to a new session of the workspace through `start_session` (since `v0.21.0+dm.6`). See [schedules.md](agents/schedules.md).
- **ollamaMQ session label and priority** (since `v0.21.0+dm.2`): the pi-session extension built in: `x-session-id`, `x-session-name` and `x-session-priority` on every provider request, `/prio`, and a priority control in Session info; subagent children send their own id and name (since `v0.21.0+dm.7`). A `background` level below `low`, for ollamaMQ's lowest class (since `v0.23.0+dm.1`). See [session-priority.md](agents/session-priority.md).
- **A time on every step** (since `v0.22.2+dm.2`): General › Chat's "Show a time on every step" puts the time on every reasoning and tool step, Process details included, not only on a turn's last reply. Per browser, off by default, so it is its own switch, not a Fork features one. See [chat-transcript.md](agents/chat-transcript.md).

Each feature has a switch under Settings › General › Fork features, all on by default. The switches are stored in `~/.pi/agent/pi-web-features.json` (`lib/fork-features.ts`, `GET/PUT /api/fork-features`), so instances that share an agent dir share them. A switch changes the page and the scheduler at once. What a session loads (`schedule_prompt`, the pi-session extension) changes only when the session next opens.

## Release notes

`scripts/fork-release-notes.mjs <tag> <sha>` writes them, in CI and locally:

- **What's new in this build:** the fork's own non-merge commits since the previous fork tag, grouped by Conventional Commit type, each with its subject and the first paragraph of its body. Upstream's commits are left out (anything reachable from upstream's `main`). So write fork commit messages for a reader of the release: the subject says what changed, the first paragraph why it matters.
- **Upstream:** the base version, and whether it moved since the previous build.
- **Fork features in this build:** from the list above.

To rewrite an older release's notes: `node scripts/fork-release-notes.mjs <tag> $(git rev-list -n1 <tag>) > notes.md`, edit, then `gh release edit <tag> -R dmarchevsky/pi-web --notes-file notes.md`.

## How a release happens

1. Push to `main`, for example after merging a branch or syncing upstream.
2. `CI` (`ci.yml`) runs lint, typecheck, unit tests and e2e.
3. If CI passes, **Fork release** builds the package and creates a GitHub Release with:
   - `agegr-pi-web-<upstream version>_dm.<N>.tgz` (GitHub would rename the `+` of the version in an asset name)
   - `pi-web.tgz` (the same file under a fixed name, so `releases/latest/download/pi-web.tgz` always points at the newest build)

You can also start a release by hand from the Actions tab (Fork release → Run workflow). A commit that already has a fork tag (`v<version>+dm.<N>`, or an older `dm-v…`) is skipped.

## Versions

- Version: `<upstream version>+dm.<N>`, for example `0.17.0+dm.3`. N starts at 1 for each upstream version and goes up with every build; it continues past the older `<upstream version>-dm.<N>` tags.
- `+dm.N` is semver build metadata: semver ranks the build equal to upstream's version, so a newer upstream release sorts above it, and it never ranks one fork build above another of the same upstream version. Release order comes from N and the release dates.
- CI writes the version with `npm pkg set version=…`: `npm version` refuses build metadata as unchanged.
- Tag: `v<version>`, for example `v0.18.0+dm.1`. In a download URL write the `+` as `%2B`. Older builds were tagged `dm-v<version>`; N continues past them.
- `package.json` in git keeps upstream's version; CI sets the `+dm.N` version only while building. Never commit a fork version, or every upstream release will conflict.
- The app shows the `+dm.N` version. pi-web's check against npm accepts only a plain `x.y.z` current version, so it never reports an upstream update.

## Install

```bash
npm uninstall -g @agegr/pi-web   # if upstream's package is installed
npm install -g https://github.com/dmarchevsky/pi-web/releases/latest/download/pi-web.tgz
pi-web
```

To update, run the same `npm install -g` again. Settings and sessions in `~/.pi/agent/` are kept.

Or run `scripts/install-fork.sh`. It installs the newest release's tarball if it is newer than the installed one, then restarts the `pi-web.service` systemd user unit if it is running. `--check` only compares the versions, `--no-restart` leaves the service alone, `--force` reinstalls, and `--tag <tag>` installs a given build.

Don't run `pi-web update` or `npx @agegr/pi-web@latest`: both install upstream's package from npm.

## Syncing upstream

```bash
git fetch upstream
git checkout main && git merge upstream/main
git push origin main          # no --tags
```

Don't push with `--tags`. Upstream's `v*` tags would match `publish.yml` if it were turned back on.

## One-time setup

```bash
gh workflow disable publish.yml -R dmarchevsky/pi-web
gh workflow disable demo-pages.yml -R dmarchevsky/pi-web
gh workflow disable macos-app.yml -R dmarchevsky/pi-web
gh workflow disable windows-app.yml -R dmarchevsky/pi-web
```

The desktop app workflows (`macos-app.yml`, `windows-app.yml`, from upstream 0.23.0) build upstream's apps and attach them to a draft release whenever a `v*` tag is pushed. The fork's releases ship the npm tarball only.

GitHub turns off Actions on new forks until you enable them in the repository's Actions tab.
