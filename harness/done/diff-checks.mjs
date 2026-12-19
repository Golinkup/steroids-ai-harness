// diff-checks.mjs — D8: pick the checks whose declared inputs changed since a git ref.
//
// `done verify --changed-since <ref>` must be honest:
//   • git missing / not a repo / unknown ref -> explicit error, never a silent full pass
//   • checks with `inputs` (paths/globs, root-relative) run only when a matching
//     file changed (including untracked files); checks without `inputs` have an
//     unknown mapping and run conservatively.
//   • matching input files are content-hashed into .steroids/input-hashes.json
//     for traceability (best effort, never affects the verdict).
// Zero dependencies: node: builtins only.
//
// Adaptation notes (cloned under ~/third_party for reference, not vendored):
//   • changed-file command decomposition (committed vs ref...HEAD + staged +
//     ls-files --other --modified --exclude-standard) follows Jest's
//     packages/jest-changed-files/src/git.ts (MIT, commit a47fa64).
//   • content-hash-per-file cache keyed by path (not mtime) follows the core
//     idea of pytest-testmon's testmon/codec.py (MIT, commit 5b8a03d).
//   • glob matching is a minimal builtins-only subset inspired by minimatch
//     (Blue Oak 1.0.0, commit d01c4a3) — no external runtime dependency.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { stateDir } from "./contract.mjs";

const normalizeRel = (p) => String(p ?? "")
  .replace(/\\/g, "/")
  .replace(/^\.\//, "")
  .replace(/^\/+/, "")
  .replace(/\/+$/, "");
const isStatePath = (f) => f === ".steroids" || f.startsWith(".steroids/")
  || f === ".git" || f.startsWith(".git/")
  || f === "node_modules" || f.startsWith("node_modules/");

function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return {
    ok: !r.error && r.status === 0,
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: (r.stderr ?? "").trim(),
    error: r.error || null,
  };
}

function splitZ(out) {
  return [...new Set(String(out ?? "").split("\0")
    .map(normalizeRel)
    .filter((f) => f && !isStatePath(f)))].sort();
}

/** Changed files (tracked vs ref + untracked) as root-relative POSIX paths. */
export function listChangedFiles(root, ref) {
  const refLabel = typeof ref === "string" ? ref.trim() : "";
  if (!refLabel || refLabel.startsWith("-")) {
    return { ok: false, code: "UNKNOWN_REF", error: `invalid git ref ${JSON.stringify(ref)} — --changed-since needs an existing commit/branch/tag` };
  }
  const inside = git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error) {
    return {
      ok: false, code: "GIT_UNAVAILABLE",
      error: `git is not available (${inside.error.message}) — --changed-since needs git to compute changed files; refusing to guess or fall back to a full pass`,
    };
  }
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return {
      ok: false, code: "NOT_GIT_REPO",
      error: `not a git repository: ${root}${inside.stderr ? ` (${inside.stderr.split("\n")[0]})` : ""} — --changed-since needs a git repo`,
    };
  }
  const resolved = git(root, ["rev-parse", "--verify", "--quiet", `${refLabel}^{commit}`]);
  if (resolved.error) {
    return { ok: false, code: "GIT_UNAVAILABLE", error: `git is not available (${resolved.error.message}) — --changed-since needs git` };
  }
  if (!resolved.ok) {
    return { ok: false, code: "UNKNOWN_REF", error: `unknown git ref "${refLabel}" — --changed-since cannot compare against a ref that does not exist (use a commit/branch/tag from this repo)` };
  }
  // Same union Jest uses for --changedSince: committed since the merge-base
  // with the ref, staged changes, plus modified/untracked working-tree files.
  const committed = git(root, ["diff", "--name-only", "--no-renames", "--relative", "-z", `${refLabel}...HEAD`, "--"]);
  if (!committed.ok) {
    return { ok: false, code: "GIT_ERROR", error: `git diff failed for ${refLabel}: ${committed.stderr || `exit ${committed.status}`}` };
  }
  const staged = git(root, ["diff", "--cached", "--name-only", "--no-renames", "--relative", "-z", "--"]);
  if (!staged.ok) {
    return { ok: false, code: "GIT_ERROR", error: `git diff --cached failed: ${staged.stderr || `exit ${staged.status}`}` };
  }
  const live = git(root, ["ls-files", "--other", "--modified", "--exclude-standard", "-z"]);
  if (!live.ok) {
    return { ok: false, code: "GIT_ERROR", error: `git ls-files failed: ${live.stderr || `exit ${live.status}`}` };
  }
  const files = [...new Set([...splitZ(committed.stdout), ...splitZ(staged.stdout), ...splitZ(live.stdout)])].sort();
  return { ok: true, ref: refLabel, commit: resolved.stdout.trim(), files };
}

function expandBraces(pattern) {
  const out = [];
  const walk = (p, depth) => {
    if (depth > 8 || out.length >= 64) { out.push(p); return; }
    const start = p.indexOf("{");
    if (start < 0) { out.push(p); return; }
    let level = 0, end = -1;
    const commas = [];
    for (let i = start; i < p.length; i++) {
      const c = p[i];
      if (c === "{") level++;
      else if (c === "}") { level--; if (level === 0) { end = i; break; } }
      else if (c === "," && level === 1) commas.push(i);
    }
    if (end < 0) { out.push(p); return; }
    const prefix = p.slice(0, start);
    const suffix = p.slice(end + 1);
    if (!commas.length) {
      walk(prefix + p.slice(start + 1, end) + suffix, depth + 1);
      return;
    }
    const bounds = [start, ...commas, end];
    for (let i = 0; i < bounds.length - 1; i++) {
      walk(prefix + p.slice(bounds[i] + 1, bounds[i + 1]) + suffix, depth + 1);
    }
  };
  walk(pattern, 0);
  return out.length ? out : [pattern];
}

/** Compile one glob (supports *, **, ?, [...] and {a,b}) to an anchored regex. */
export function globToRegExp(glob) {
  let g = String(glob ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  let re = "^";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; }
        else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "[") {
      const close = g.indexOf("]", i + 1);
      if (close < 0) re += "\\[";
      else {
        let cls = g.slice(i + 1, close);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        cls = cls.replace(/\\/g, "\\\\");
        re += `[${cls}]`;
        i = close;
      }
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${re}$`);
}

const hasGlob = (p) => /[*?[\]{}]/.test(p);

/** Does a root-relative path match a declared input path/glob? */
export function pathMatches(pattern, relPath) {
  const raw = String(pattern ?? "").trim();
  if (!raw || relPath == null) return false;
  const rel = normalizeRel(relPath);
  const pat = normalizeRel(raw);
  if (!rel || !pat) return false;
  if (!hasGlob(pat)) return rel === pat || rel.startsWith(`${pat}/`);
  return expandBraces(pat).some((g) => globToRegExp(g).test(rel));
}

export function normalizeInputList(inputs) {
  const list = Array.isArray(inputs) ? inputs : inputs == null ? [] : [inputs];
  return [...new Set(list.filter((p) => typeof p === "string").map((p) => p.trim()).filter(Boolean))];
}

/**
 * Split checks into ran/skipped using the changed-files list.
 * Unknown mapping (no `inputs`) runs conservatively; declared inputs skip
 * unless at least one changed path matches one of them.
 */
export function selectChecks(checks, changedFiles = [], ref = "HEAD") {
  const ran = [];
  const skipped = [];
  const ranChecks = [];
  const files = [...new Set((changedFiles || []).map(normalizeRel).filter((f) => f && !isStatePath(f)))].sort();
  for (const c of checks || []) {
    if (!c || typeof c !== "object") continue;
    const id = String(c.id ?? "");
    const inputs = normalizeInputList(c.inputs);
    if (!inputs.length) {
      ran.push({ id, reason: "no inputs declared — conservative: running because the check's input mapping is unknown" });
      ranChecks.push(c);
      continue;
    }
    const matched = files.filter((f) => inputs.some((p) => pathMatches(p, f)));
    if (matched.length) {
      ran.push({
        id, inputs, matched,
        reason: `inputs changed since ${ref}: ${matched.slice(0, 5).join(", ")}${matched.length > 5 ? ` (+${matched.length - 5} more)` : ""}`,
      });
      ranChecks.push(c);
    } else {
      skipped.push({ id, inputs, reason: `inputs unchanged since ${ref}: ${inputs.join(", ")}` });
    }
  }
  return { ran, skipped, ranChecks };
}

/** All project files git knows about (tracked + untracked), root-relative. */
export function projectFileList(root) {
  const r = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  if (!r.ok) return [];
  return splitZ(r.stdout).filter((f) => {
    try { return fs.existsSync(path.join(root, f)); } catch { return false; }
  });
}

/** Content hash of the files matched by a check's declared inputs. */
export function hashCheckInputs(root, check, projectFiles = null) {
  const inputs = normalizeInputList(check?.inputs);
  if (!inputs.length) return null;
  const files = (projectFiles || projectFileList(root)).filter((f) => inputs.some((p) => pathMatches(p, f)));
  const h = crypto.createHash("sha256");
  for (const f of files) {
    let fileHash = "missing";
    try { fileHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex"); } catch { /* unreadable stays marked */ }
    h.update(`${f}\0${fileHash}\n`);
  }
  return { digest: h.digest("hex"), files: files.length, paths: files.slice(0, 200) };
}

/** Merge per-check input digests into .steroids/input-hashes.json (best effort). */
export function updateInputHashCache(root, ref, entries = []) {
  try {
    const dir = stateDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "input-hashes.json");
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* fresh cache */ }
    const checks = { ...(prev && typeof prev.checks === "object" && !Array.isArray(prev.checks) ? prev.checks : {}) };
    const at = new Date().toISOString();
    for (const e of entries) {
      if (!e || !e.id || !e.digest) continue;
      checks[e.id] = { digest: e.digest, files: Number(e.files) || 0, inputs: e.inputs || [], changed_since: ref, at };
    }
    fs.writeFileSync(file, `${JSON.stringify({ schema: 1, updated_at: at, checks }, null, 2)}\n`);
    return file;
  } catch { return null; }
}
