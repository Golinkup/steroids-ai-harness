#!/usr/bin/env node
// gitignore-guard.mjs — P4: `.steroids/` holds local runtime state (ledger,
// block counters, evidence) and must never be committed. A project that
// tracks state under `.steroids/` gets a clear warning with the one-line fix.
//
// Pure helper + optional CLI:
//   node harness/core/gitignore-guard.mjs [--root <dir>] [--json]
// exit 0 = state dir is ignored (or unused); exit 1 = warning (tracked or
// present-but-not-ignored).
//
// Zero dependencies (node: builtins only), usable from doctor/status or a
// pre-commit/CI step. Git is consulted when the directory is a work tree;
// otherwise `.gitignore` patterns are read directly so non-git projects and
// hosts without git still get an answer.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { emitJson } from "../cli/json-output.mjs";

export const STATE_DIR = ".steroids";
export const STATE_GITIGNORE_ENTRY = ".steroids/";

/** True when a .gitignore body ignores the `.steroids/` state directory. */
export function gitignoreCoversStateDir(text, stateDir = STATE_DIR) {
  const name = String(stateDir).replace(/^\/+|\/+$/g, "");
  let ignored = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    let pattern = (negated ? line.slice(1) : line).trim();
    if (!pattern) continue;
    pattern = pattern.replace(/^\/+/, "");
    pattern = pattern.replace(/\/+$/, "");
    // Common forms that cover the whole state dir: `.steroids`, `.steroids/`,
    // `.steroids/**`, `/.steroids/`. A file-only pattern like `.steroids/x` does
    // not keep the directory itself out of git.
    const covers = pattern === name || pattern === `${name}/**` || pattern === `${name}/*`;
    if (covers) ignored = !negated;
  }
  return ignored;
}

function defaultRunGit(root, args) {
  try {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 5000 });
    return r.error ? null : { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  } catch {
    return null;
  }
}

/**
 * Check whether `.steroids/` state is safely local for `root`.
 *
 * Returns {
 *   ok, warning, code, ignored, tracked, stateExists, isGitRepo,
 *   suggestion, root, stateDir
 * }
 * `ok` is false only when the guard has something to warn about: tracked files
 * under `.steroids/`, or a `.steroids/` directory that is present but not
 * ignored. A project that never uses the state dir stays ok.
 */
export function checkStateDirGuard(root = process.cwd(), { runGit = defaultRunGit, fsm = fs } = {}) {
  const abs = path.resolve(root);
  let isGitRepo = false;
  try {
    const probe = runGit(abs, ["rev-parse", "--is-inside-work-tree"]);
    isGitRepo = !!probe && probe.status === 0 && probe.stdout.trim() === "true";
  } catch {
    isGitRepo = false;
  }

  let tracked = [];
  if (isGitRepo) {
    try {
      const listed = runGit(abs, ["ls-files", "-z", "--", STATE_DIR]);
      if (listed && listed.status === 0) {
        tracked = listed.stdout.split("\0").filter(Boolean).sort();
      }
    } catch {
      tracked = [];
    }
  }

  let ignored = false;
  let ignoreSource = "gitignore-file";
  if (isGitRepo) {
    try {
      const checked = runGit(abs, ["check-ignore", "-q", "--no-index", `${STATE_DIR}/ledger.jsonl`]);
      if (checked && checked.status === 0) { ignored = true; ignoreSource = "git"; }
      else if (checked && checked.status === 1) { ignored = false; ignoreSource = "git"; }
      else ignored = null;
    } catch {
      ignored = null;
    }
  }
  if (ignored === null || !isGitRepo) {
    let body = "";
    try { body = fsm.readFileSync(path.join(abs, ".gitignore"), "utf8"); } catch { /* no .gitignore */ }
    ignored = gitignoreCoversStateDir(body, STATE_DIR);
    ignoreSource = ignored ? "gitignore-file" : "none";
  }

  const stateExists = Boolean(fsm.existsSync(path.join(abs, STATE_DIR)));
  let code = "OK";
  let warning = null;
  if (tracked.length) {
    code = "STATE_TRACKED";
    warning = `state directory ${STATE_DIR}/ has ${tracked.length} tracked file(s) — harness state must stay local and never be committed (${tracked.slice(0, 3).join(", ")}${tracked.length > 3 ? ", …" : ""}). Fix: git rm --cached -r ${STATE_DIR} && add "${STATE_GITIGNORE_ENTRY}" to .gitignore`;
  } else if (stateExists && !ignored) {
    code = "STATE_NOT_IGNORED";
    warning = `state directory ${STATE_DIR}/ exists but is not gitignored — harness state must stay local. Fix: add "${STATE_GITIGNORE_ENTRY}" to .gitignore`;
  }

  return {
    ok: warning === null,
    warning,
    code,
    ignored: Boolean(ignored),
    ignoreSource,
    tracked,
    stateExists,
    isGitRepo,
    suggestion: warning ? STATE_GITIGNORE_ENTRY : null,
    root: abs,
    stateDir: path.join(abs, STATE_DIR),
  };
}

/** One-line rendering for logs/doctor/status; null when the guard is clean. */
export function formatStateDirWarning(result) {
  return result?.warning ? `gitignore guard: ${result.warning}` : null;
}

// ─── CLI ───────────────────────────────────────────────────────────────────
const invokedDirectly = (() => {
  try { return process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url; }
  catch { return false; }
})();

if (invokedDirectly) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: node harness/core/gitignore-guard.mjs [--root <dir>] [--json]");
    process.exit(0);
  }
  const rootIdx = argv.indexOf("--root");
  const root = rootIdx >= 0 && argv[rootIdx + 1] && !argv[rootIdx + 1].startsWith("--")
    ? path.resolve(argv[rootIdx + 1]) : process.cwd();
  const result = checkStateDirGuard(root);
  if (argv.includes("--json")) emitJson(result);
  else if (result.warning) console.error(formatStateDirWarning(result));
  else console.log(`gitignore guard: ok (${STATE_DIR}/ ${result.ignored ? "ignored" : "unused"})`);
  process.exitCode = result.ok ? 0 : 1;
}
