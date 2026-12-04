#!/usr/bin/env node
// Fork-only (docs/fork-release.md): prints a fork release's notes in Markdown.
//
//   node scripts/fork-release-notes.mjs <tag> <sha>
//
// What's new: the fork's own commits since the previous fork tag (upstream's are left out:
// anything reachable from upstream's main, fetched into refs/upstream/main). Upstream: the base
// version, and the step from the previous build's. Fork features: the "## Fork features" list
// of docs/fork-release.md, each line's "since" tag reached by <sha> (or <tag> itself).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const UPSTREAM_REPO = "agegr/pi-web";
const UPSTREAM_REF = "refs/upstream/main";
const FORK_TAG = /^(?:dm-)?v\d+\.\d+\.\d+[-+]dm\.\d+$/;

const [tag, sha] = process.argv.slice(2);
if (!tag || !sha) {
  console.error("usage: fork-release-notes.mjs <tag> <sha>");
  process.exit(2);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...args) => {
  try {
    return git(...args);
  } catch {
    return null;
  }
};

if (!tryGit("rev-parse", "--verify", "--quiet", UPSTREAM_REF)) {
  git("fetch", "--quiet", "--no-tags", `https://github.com/${UPSTREAM_REPO}.git`, `main:${UPSTREAM_REF}`);
}

// Markdown would read "<version>" as an HTML tag and drop it.
const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const repo = process.env.GITHUB_REPOSITORY || "dmarchevsky/pi-web";

const versionAt = (ref) => JSON.parse(git("show", `${ref}:package.json`)).version;
const reaches = (ancestor, descendant) => tryGit("merge-base", "--is-ancestor", ancestor, descendant) !== null;

// The newest fork tag below <sha>: git describe walks first parents, tags of every era.
function previousForkTag() {
  const candidates = git("tag", "--merged", `${sha}^`).split("\n").filter((name) => FORK_TAG.test(name) && name !== tag);
  let best = null;
  for (const candidate of candidates) {
    if (!best || reaches(best, candidate)) best = candidate;
  }
  return best;
}

const previous = previousForkTag();
const version = versionAt(sha);
const previousVersion = previous ? versionAt(previous) : null;

// The fork's commits: non-merge, in this range, not upstream's.
const range = previous ? [`${previous}..${sha}`] : [sha];
const SEP = "\u001e";
const log = git("log", "--no-merges", "--reverse", `--format=%h%x1f%s%x1f%b${SEP}`, ...range, "--not", UPSTREAM_REF);
const commits = log.split(SEP).map((record) => record.trim()).filter(Boolean).map((record) => {
  const [hash, subject, body = ""] = record.split("\u001f");
  const match = /^(\w+)(?:\(([^)]*)\))?!?:\s*(.*)$/.exec(subject);
  const firstParagraph = body.split(/\n\s*\n/)[0]
    .split("\n")
    .filter((line) => !/^(?:Co-Authored-By|Claude-Session|Signed-off-by):/i.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return { hash, type: match?.[1] ?? "other", scope: match?.[2] ?? "", title: match?.[3] ?? subject, detail: firstParagraph };
});

const GROUPS = [
  ["Features", (type) => type === "feat"],
  ["Fixes", (type) => type === "fix"],
  ["Maintenance", (type) => type !== "feat" && type !== "fix"],
];

const out = [];
out.push(`Fork build of [pi-web ${version}](https://github.com/${UPSTREAM_REPO}/releases/tag/v${version}) with the fork's own features, at \`${sha.slice(0, 7)}\`.`);
out.push("");
out.push("### What's new in this build");
out.push("");
if (commits.length === 0) {
  out.push(previousVersion && previousVersion !== version ? "Upstream update only." : "No changes.");
} else {
  for (const [label, matches] of GROUPS) {
    const group = commits.filter((commit) => matches(commit.type));
    if (group.length === 0) continue;
    out.push(`**${label}**`);
    out.push("");
    for (const commit of group) {
      const bare = commit.title.replace(/\s*\(fork-only\)\s*$/i, "");
      const title = bare.charAt(0).toUpperCase() + bare.slice(1);
      out.push(`- ${escapeHtml(title)} (${commit.hash})${commit.detail ? `: ${escapeHtml(commit.detail)}` : ""}`);
    }
    out.push("");
  }
  out.pop();
}
out.push("");
out.push("### Upstream");
out.push("");
if (!previousVersion) {
  out.push(`Based on pi-web ${version}: [release notes](https://github.com/${UPSTREAM_REPO}/releases/tag/v${version}).`);
} else if (previousVersion !== version) {
  out.push(`Updated from ${previousVersion} to ${version}: [release notes](https://github.com/${UPSTREAM_REPO}/releases/tag/v${version}).`);
} else {
  out.push(`Unchanged (${version}).`);
}

// "- **Name** (since `tag`): what it does", from the doc at HEAD so old releases get the same wording.
const doc = readFileSync(new URL("../docs/fork-release.md", import.meta.url), "utf8");
const section = /^## Fork features\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(doc)?.[1] ?? "";
const features = section.split("\n").filter((line) => line.startsWith("- ")).filter((line) => {
  const since = /\(since `([^`]+)`\)/.exec(line)?.[1];
  return since && (since === tag || (tryGit("rev-parse", "--verify", "--quiet", `refs/tags/${since}`) && reaches(since, sha)));
});
if (features.length > 0) {
  out.push("");
  out.push("### Fork features in this build");
  out.push("");
  // The doc's links are relative to docs/; a release page needs them whole.
  out.push(...features.map((line) => line.replace(/\]\((?!https?:)([^)]+)\)/g, (_, path) => `](https://github.com/${repo}/blob/${sha}/docs/${path})`)));
}

const encodedTag = tag.replace(/\+/g, "%2B");
const asset = `agegr-pi-web-${tag.replace(/^(?:dm-)?v/, "").replace(/\+/g, "_")}.tgz`;
out.push("");
out.push("### Install");
out.push("");
out.push("```bash");
out.push(`npm install -g https://github.com/${repo}/releases/download/${encodedTag}/${asset}`);
out.push("```");
out.push("");
out.push(`Latest fork build: \`npm install -g https://github.com/${repo}/releases/latest/download/pi-web.tgz\``);
out.push("");
out.push("Do not run `pi-web update`: it installs upstream `@agegr/pi-web@latest` from npm.");

process.stdout.write(`${out.join("\n")}\n`);
