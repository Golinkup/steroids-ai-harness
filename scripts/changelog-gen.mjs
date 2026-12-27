#!/usr/bin/env node
// changelog-gen.mjs — P5: generate a release's CHANGELOG section from
// conventional commits reachable at a tag, and verify that VERSION,
// package.json and the release tag agree.
//
//   node scripts/changelog-gen.mjs --tag v0.1.5 [--from v0.1.4] [--date YYYY-MM-DD]
//        [--root dir] [--out release-notes.md] [--changelog CHANGELOG.md] [--json]
//   node scripts/changelog-gen.mjs --check-version [--tag v0.1.5] [--root dir] [--json]
//
// Zero dependencies (node: builtins + git). Exit 0 ok, 1 error/mismatch, 64 usage.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const SECTIONS = Object.freeze([
  { key: "feat", title: "Features" },
  { key: "fix", title: "Bug Fixes" },
  { key: "perf", title: "Performance" },
  { key: "refactor", title: "Refactoring" },
  { key: "docs", title: "Documentation" },
  { key: "test", title: "Tests" },
  { key: "build", title: "Build System" },
  { key: "ci", title: "Continuous Integration" },
  { key: "chore", title: "Chores" },
  { key: "style", title: "Styles" },
  { key: "revert", title: "Reverts" },
  { key: "other", title: "Other Changes" },
]);

const SECTION_KEYS = new Set(SECTIONS.map((s) => s.key));
const CONVENTIONAL_RE = /^([A-Za-z][\w-]*)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;
const BREAKING_RE = /(?:^|\r?\n)BREAKING[ -]CHANGE:\s*(.+)/;

export const normalizeVersion = (v) => String(v ?? "").trim().replace(/^v/i, "");

export const normalizeTag = (tag) => {
  const s = String(tag ?? "").trim();
  if (!s) return s;
  return s.startsWith("v") ? s : `v${s}`;
};

/** Parse one commit (`{hash, subject, body}` or a subject string) as conventional. */
export function parseConventionalCommit(input) {
  const commit = typeof input === "string" ? { subject: input } : (input ?? {});
  const hash = String(commit.hash ?? "").slice(0, 7);
  const subject = String(commit.subject ?? "").split(/\r?\n/)[0].trim();
  const body = String(commit.body ?? "");
  const noteMatch = body.match(BREAKING_RE);
  const breakingNote = noteMatch ? noteMatch[1].trim() : null;
  const m = CONVENTIONAL_RE.exec(subject);
  if (!m) {
    return {
      hash,
      type: "other",
      scope: null,
      description: subject,
      breaking: Boolean(breakingNote),
      breakingNote,
      conventional: false,
    };
  }
  return {
    hash,
    type: m[1].toLowerCase(),
    scope: m[2] ? m[2].trim() : null,
    description: m[4].trim(),
    breaking: Boolean(m[3]) || Boolean(breakingNote),
    breakingNote,
    conventional: true,
  };
}

/** Group raw parsed commits into the ordered changelog sections. */
export function groupCommits(commits = []) {
  const parsed = commits.map((c) => (c && c.description !== undefined && c.conventional !== undefined
    ? c : parseConventionalCommit(c)));
  const buckets = new Map(SECTIONS.map((s) => [s.key, []]));
  for (const item of parsed) {
    const key = SECTION_KEYS.has(item.type) ? item.type : "other";
    buckets.get(key).push(item);
  }
  return SECTIONS
    .map((s) => ({ key: s.key, title: s.title, items: buckets.get(s.key) }))
    .filter((s) => s.items.length > 0);
}

/** Render the `## vX.Y.Z — YYYY-MM-DD` section for a release. */
export function renderReleaseSection({ tag, date, commits = [] } = {}) {
  const day = date ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const lines = [`## ${normalizeTag(tag)} — ${day}`, ""];
  const groups = groupCommits(commits);
  if (!groups.length) {
    lines.push("_No conventional commits._", "");
    return `${lines.join("\n")}\n`;
  }
  for (const group of groups) {
    lines.push(`### ${group.title}`);
    for (const item of group.items) {
      const scope = item.scope ? `**${item.scope}:** ` : "";
      const hash = item.hash ? ` (${item.hash})` : "";
      const breaking = item.breaking ? " — **BREAKING**" : "";
      lines.push(`- ${scope}${item.description}${hash}${breaking}`);
      if (item.breakingNote) lines.push(`  - BREAKING CHANGE: ${item.breakingNote}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Insert (or replace, on regeneration) a release section in a CHANGELOG body.
 * New sections go after `## Unreleased` when present, else before the first
 * existing `## v...` section, else straight after the `# Changelog` header.
 */
export function insertReleaseIntoChangelog(existing, section, tag) {
  const text = String(existing ?? "# Changelog\n").replace(/\r\n/g, "\n");
  const block = String(section ?? "").trim().split("\n");
  const headingRe = new RegExp(`^##\\s+${escapeRe(normalizeTag(tag))}(?:\\s|$)`);
  const lines = text.split("\n");

  let headingAt = lines.findIndex((l) => headingRe.test(l));
  if (headingAt >= 0) {
    let end = lines.findIndex((l, i) => i > headingAt && /^##\s+/.test(l));
    const hasRest = end >= 0;
    if (!hasRest) end = lines.length;
    lines.splice(headingAt, end - headingAt, ...block, ...(hasRest ? [""] : []));
  } else {
    const unreleasedAt = lines.findIndex((l) => /^##\s+Unreleased\b/i.test(l));
    if (unreleasedAt >= 0) {
      let after = lines.findIndex((l, i) => i > unreleasedAt && /^##\s+/.test(l));
      if (after < 0) after = lines.length;
      const before = lines.slice(0, after);
      const rest = lines.slice(after);
      while (before.length && before[before.length - 1].trim() === "") before.pop();
      while (rest.length && rest[0].trim() === "") rest.shift();
      const rebuilt = [...before, "", ...block];
      if (rest.length) rebuilt.push("", ...rest);
      lines.splice(0, lines.length, ...rebuilt);
    } else {
      const firstSection = lines.findIndex((l) => /^##\s+/.test(l));
      if (firstSection >= 0) {
        const before = lines.slice(0, firstSection);
        while (before.length && before[before.length - 1].trim() === "") before.pop();
        const rest = lines.slice(firstSection);
        lines.splice(0, lines.length, ...before, "", ...block, "", ...rest);
      } else {
        const before = lines.slice(0, 1);
        const rest = lines.slice(1);
        while (rest.length && rest[0].trim() === "") rest.shift();
        lines.splice(0, lines.length, ...before, "", ...block, ...(rest.length ? ["", ...rest] : []));
      }
    }
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

function git(root, args) {
  let r;
  try {
    r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return { ok: false, status: 1, stdout: "", stderr: String(e?.message ?? e) };
  }
  return {
    ok: !r.error && r.status === 0,
    status: r.status ?? 1,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? r.error?.message ?? ""),
  };
}

function resolveTagRef(root, tag) {
  const candidates = [...new Set([
    String(tag ?? "").trim(),
    normalizeTag(tag),
    normalizeVersion(tag),
  ].filter(Boolean))];
  for (const ref of candidates) {
    if (git(root, ["rev-parse", "-q", "--verify", `refs/tags/${ref}`]).ok) return ref;
  }
  throw new Error(`tag not found: ${tag}`);
}

/** Commits in `from..tag` (or all commits reachable from tag when from is null). */
export function collectCommits({ root = process.cwd(), tag, from = null } = {}) {
  const ref = resolveTagRef(root, tag);
  let base = from;
  if (!base) {
    const prev = git(root, ["describe", "--tags", "--abbrev=0", `${ref}^`]);
    base = prev.ok ? prev.stdout.trim() || null : null;
  }
  const range = base ? `${base}..${ref}` : ref;
  const log = git(root, ["log", "--no-merges", `--format=%H%x1f%s%x1f%b%x1e`, range]);
  if (!log.ok) throw new Error(`git log ${range} failed: ${log.stderr.trim() || log.status}`);
  const commits = log.stdout
    .split("\x1e")
    .map((rec) => rec.replace(/^\r?\n/, ""))
    .filter((rec) => rec.trim())
    .map((rec) => {
      const parts = rec.split("\x1f");
      const hash = (parts[0] ?? "").trim();
      const subject = (parts[1] ?? "").trim();
      const body = parts.slice(2).join("\x1f").trim();
      return { hash, subject, body };
    });
  return { ref, tag: normalizeTag(ref), from: base, commits };
}

/** Full generation for a tag: commits -> rendered markdown section. */
export function generateRelease({ root = process.cwd(), tag, from = null, date = null } = {}) {
  if (!tag) throw new Error("--tag is required");
  const { ref, tag: normalized, from: since, commits } = collectCommits({ root, tag, from });
  let day = date;
  if (!day) {
    const d = git(root, ["log", "-1", "--format=%cs", ref]);
    day = d.ok && d.stdout.trim() ? d.stdout.trim() : new Date().toISOString().slice(0, 10);
  }
  const section = renderReleaseSection({ tag: normalized, date: day, commits });
  return { tag: normalized, ref, from: since, date: String(day).slice(0, 10), commits, section };
}

/** VERSION == package.json == optional release tag (all normalized without `v`). */
export function checkVersionAgreement({ root = process.cwd(), tag = null } = {}) {
  const errors = [];
  const pkgFile = path.join(root, "package.json");
  const versionFile = path.join(root, "VERSION");
  let packageVersion = null;
  let fileVersion = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
    if (typeof pkg.version !== "string" || !pkg.version.trim()) errors.push("package.json has no version string");
    else packageVersion = pkg.version.trim();
  } catch (e) {
    errors.push(`cannot read package.json version: ${e?.message ?? e}`);
  }
  try {
    fileVersion = fs.readFileSync(versionFile, "utf8").trim();
    if (!fileVersion) errors.push("VERSION is empty");
  } catch (e) {
    errors.push(`cannot read VERSION: ${e?.message ?? e}`);
  }
  if (packageVersion && fileVersion && normalizeVersion(packageVersion) !== normalizeVersion(fileVersion)) {
    errors.push(`VERSION ${fileVersion} != package.json ${packageVersion}`);
  }
  let normalizedTag = null;
  if (tag !== null && tag !== undefined && String(tag).trim()) {
    normalizedTag = normalizeVersion(tag);
    if (packageVersion && normalizedTag !== normalizeVersion(packageVersion)) {
      errors.push(`tag ${tag} != package.json version ${packageVersion}`);
    }
  }
  return {
    ok: errors.length === 0,
    packageVersion,
    fileVersion,
    version: packageVersion,
    tag: normalizedTag,
    errors,
  };
}

// ─── CLI ───────────────────────────────────────────────────────────────────
const flagNames = new Set(["tag", "from", "date", "root", "out", "changelog"]);
const boolNames = new Set(["check-version", "json", "help"]);

export function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { flags._ = [...(flags._ ?? []), a]; continue; }
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (boolNames.has(key)) { flags[key] = true; continue; }
    if (!flagNames.has(key)) throw new Error(`unknown flag: --${key}`);
    const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined || val.startsWith("--")) throw new Error(`--${key} needs a value`);
    flags[key] = val;
  }
  return flags;
}

function usage() {
  return [
    "usage: node scripts/changelog-gen.mjs --tag <vX.Y.Z> [--from <ref>] [--date YYYY-MM-DD]",
    "       [--root <dir>] [--out <release-notes.md>] [--changelog <CHANGELOG.md>] [--json]",
    "       node scripts/changelog-gen.mjs --check-version [--tag <vX.Y.Z>] [--root <dir>] [--json]",
  ].join("\n");
}

function main(argv = process.argv.slice(2)) {
  let flags;
  try { flags = parseCliArgs(argv); }
  catch (e) { console.error(`changelog-gen: ${e.message}\n${usage()}`); return 64; }
  if (flags.help) { console.log(usage()); return 0; }
  const root = path.resolve(flags.root || process.cwd());

  if (flags["check-version"]) {
    const result = checkVersionAgreement({ root, tag: flags.tag ?? null });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) {
      console.log(`VERSION CHECK OK v${normalizeVersion(result.packageVersion)}${result.tag ? ` (tag v${result.tag})` : ""}`);
    } else {
      for (const err of result.errors) console.error(`VERSION CHECK FAILED: ${err}`);
    }
    return result.ok ? 0 : 1;
  }

  if (!flags.tag) { console.error(`changelog-gen: --tag is required (or use --check-version)\n${usage()}`); return 64; }
  try {
    const release = generateRelease({ root, tag: flags.tag, from: flags.from ?? null, date: flags.date ?? null });
    const written = {};
    if (flags.out) {
      const outFile = path.resolve(flags.out);
      fs.writeFileSync(outFile, release.section);
      written.out = outFile;
    }
    if (flags.changelog) {
      const changelogFile = path.resolve(flags.changelog);
      let existing = "# Changelog\n";
      try { existing = fs.readFileSync(changelogFile, "utf8"); } catch { /* new changelog */ }
      fs.writeFileSync(changelogFile, insertReleaseIntoChangelog(existing, release.section, release.tag));
      written.changelog = changelogFile;
    }
    if (flags.json) {
      console.log(JSON.stringify({ ...release, written }, null, 2));
    } else {
      console.log(release.section);
    }
    return 0;
  } catch (e) {
    console.error(`changelog-gen: ${e?.message ?? e}`);
    return 1;
  }
}

const invokedDirectly = (() => {
  try { return process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url; }
  catch { return false; }
})();

if (invokedDirectly) process.exit(main());
