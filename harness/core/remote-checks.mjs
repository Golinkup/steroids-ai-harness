// remote-checks.mjs — R6: cross-repo contract checks.
//
// A contract can gate on another checkout (path or URL) by declaring:
//   "remote_checks": [{ "repo": "../other-checkout", "run": "npm test" }]
//
// Paths resolve relative to the gating project. URL repos are cloned into a
// deterministic cache directory; the clone function and spawn are injectable
// so tests stay hermetic (no network). Failures are always fail-closed:
// a missing checkout, failed clone, timeout or non-zero exit is a failed check.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REMOTE_DEFAULT_TIMEOUT_S = 300;
const REMOTE_MAX_TIMEOUT_S = 3600;
const OUTPUT_TAIL_CHARS = 3500;
const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i;

/** True when `repo` looks like a URL (http/https/ssh/git/file) or scp-like git@host:path. */
export function isRemoteUrl(repo) {
  return URL_RE.test(String(repo ?? "").trim());
}

/** Validate and normalise a `remote_checks` array. Never throws. */
export function normalizeRemoteChecks(raw) {
  if (raw == null) return { ok: true, errors: [], entries: [] };
  if (!Array.isArray(raw)) return { ok: false, errors: ["`remote_checks` must be an array"], entries: [] };
  const errors = [];
  const entries = [];
  const seen = new Set();
  raw.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`remote_checks[${i}] must be an object`);
      return;
    }
    const repo = typeof item.repo === "string" ? item.repo.trim() : "";
    const run = typeof item.run === "string" ? item.run.trim() : "";
    if (!repo) errors.push(`remote_checks[${i}]: \`repo\` must be a non-empty string`);
    if (!run) errors.push(`remote_checks[${i}]: \`run\` must be a non-empty string`);
    const id = String(item.id ?? `remote-${i + 1}`).trim() || `remote-${i + 1}`;
    if (seen.has(id)) errors.push(`remote_checks[${i}]: duplicate id "${id}"`);
    seen.add(id);
    if (item.cwd !== undefined && !(typeof item.cwd === "string" && item.cwd.trim())) {
      errors.push(`remote_checks[${i}]: \`cwd\` must be a non-empty string when set`);
    }
    let timeout_s = REMOTE_DEFAULT_TIMEOUT_S;
    if (item.timeout_s !== undefined) {
      const n = Number(item.timeout_s);
      if (!Number.isFinite(n) || n <= 0 || n > REMOTE_MAX_TIMEOUT_S) {
        errors.push(`remote_checks[${i}]: \`timeout_s\` must be a number in (0, ${REMOTE_MAX_TIMEOUT_S}]`);
      } else {
        timeout_s = n;
      }
    }
    if (!repo || !run) return;
    entries.push({
      id,
      repo,
      run,
      ...(typeof item.cwd === "string" && item.cwd.trim() ? { cwd: item.cwd.trim() } : {}),
      timeout_s,
    });
  });
  return { ok: errors.length === 0, errors, entries };
}

/** Deterministic cache directory for a remote repo URL. */
export function remoteCacheDir(repo, { cacheDir } = {}) {
  const base = cacheDir
    || process.env.STEROIDS_REMOTE_CACHE
    || path.join(process.env.STEROIDS_HOME || path.join(os.homedir(), ".steroids"), "remotes");
  const tail = String(repo).replace(/\.git$/i, "").split(/[\\/]/).filter(Boolean).pop() || "repo";
  const slug = tail.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "repo";
  const hash = crypto.createHash("sha256").update(String(repo)).digest("hex").slice(0, 12);
  return path.join(base, `${slug}-${hash}`);
}

function tailOf(text) {
  const clean = String(text ?? "").replace(/\r/g, "").trim();
  return clean.length > OUTPUT_TAIL_CHARS ? `…${clean.slice(-OUTPUT_TAIL_CHARS)}` : clean;
}

/** Default URL fetcher: git clone --depth 1 into the cache dir (or reuse it). */
export function defaultClone(repo, dir, { spawnSync: spawnImpl = spawnSync, timeoutMs = 120000 } = {}) {
  try {
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir);
      if (entries.length === 0) {
        // `git clone` accepts an existing empty directory.
      } else if (fs.existsSync(path.join(dir, ".git"))) {
        return { ok: true, reused: true };
      } else {
        return { ok: false, detail: `remote cache path exists and is not a git checkout: ${dir}` };
      }
    } else {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
    }
    const r = spawnImpl("git", ["clone", "--depth", "1", repo, dir], {
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (r.error) return { ok: false, detail: `git clone failed: ${r.error.message}` };
    if (r.status !== 0) {
      const out = tailOf(`${r.stdout ?? ""}${r.stderr ?? ""}`);
      return { ok: false, detail: `git clone exited ${r.status}${out ? `: ${out}` : ""}` };
    }
    return { ok: true, cloned: true };
  } catch (e) {
    return { ok: false, detail: `git clone failed: ${String(e?.message ?? e).slice(0, 200)}` };
  }
}

/** Resolve a repo entry to a local directory, cloning URLs into the cache. */
export function resolveRemoteRepo(entry, { root = process.cwd(), cacheDir, clone = defaultClone } = {}) {
  const repo = String(entry?.repo ?? "").trim();
  if (!repo) return { ok: false, kind: null, path: null, detail: "remote repo is empty" };
  if (isRemoteUrl(repo)) {
    if (/^file:\/\//i.test(repo)) {
      try {
        return { ok: true, kind: "file-url", path: fileURLToPath(repo), cloned: false, reused: true };
      } catch (e) {
        return { ok: false, kind: "file-url", path: null, detail: `invalid file URL: ${String(e?.message ?? e).slice(0, 160)}` };
      }
    }
    const dir = remoteCacheDir(repo, { cacheDir });
    if (fs.existsSync(dir) && fs.existsSync(path.join(dir, ".git"))) {
      return { ok: true, kind: "url", path: dir, cloned: false, reused: true };
    }
    try {
      const out = clone(repo, dir) || {};
      if (out.ok === false) {
        return { ok: false, kind: "url", path: dir, detail: out.detail || `clone failed for ${repo}` };
      }
      return { ok: true, kind: "url", path: dir, cloned: out.cloned === true || !out.reused };
    } catch (e) {
      return { ok: false, kind: "url", path: dir, detail: String(e?.message ?? e).slice(0, 200) };
    }
  }
  return { ok: true, kind: "path", path: path.resolve(root, repo), cloned: false };
}

function failure(id, label, startedAt, detail, extra = {}) {
  return {
    id,
    type: "remote",
    label,
    ms: Date.now() - startedAt,
    status: "fail",
    detail,
    ...extra,
  };
}

/** Run one normalised remote check, returning a verify-compatible result. */
function runOne(entry, root, opts = {}) {
  const t0 = Date.now();
  const label = `${entry.repo}: ${entry.run}`;
  const resolved = resolveRemoteRepo(entry, { root, cacheDir: opts.cacheDir, clone: opts.clone });
  if (!resolved.ok) {
    return failure(entry.id, label, t0, resolved.detail || "could not resolve remote repo", {
      remote: { repo: entry.repo, run: entry.run, resolvedPath: resolved.path },
    });
  }
  let stat;
  try { stat = fs.statSync(resolved.path); } catch { stat = null; }
  if (!stat || !stat.isDirectory()) {
    return failure(entry.id, label, t0, `remote repo not found: ${resolved.path} (from ${entry.repo})`, {
      remote: { repo: entry.repo, run: entry.run, resolvedPath: resolved.path },
    });
  }
  const cwd = entry.cwd ? path.resolve(resolved.path, entry.cwd) : resolved.path;
  let cwdStat;
  try { cwdStat = fs.statSync(cwd); } catch { cwdStat = null; }
  if (!cwdStat || !cwdStat.isDirectory()) {
    return failure(entry.id, label, t0, `remote cwd not found: ${cwd}`, {
      remote: { repo: entry.repo, run: entry.run, resolvedPath: resolved.path, cwd },
    });
  }
  const timeoutMs = opts.timeoutMs
    ?? Math.max(1, Math.round((Number(entry.timeout_s) || REMOTE_DEFAULT_TIMEOUT_S) * 1000));
  const spawnImpl = opts.spawnSync || spawnSync;
  const env = { ...process.env, ...opts.env };
  const r = spawnImpl(entry.run, {
    shell: true,
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env,
    maxBuffer: 4 * 1024 * 1024,
  });
  const ms = Date.now() - t0;
  const combined = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const tail = tailOf(combined);
  const remote = {
    repo: entry.repo,
    run: entry.run,
    resolvedPath: resolved.path,
    cwd,
    kind: resolved.kind,
    cloned: resolved.cloned === true,
    exitCode: typeof r.status === "number" ? r.status : null,
    signal: r.signal ?? null,
  };
  if (r.error) {
    const timedOut = r.error.code === "ETIMEDOUT" || r.signal === "SIGTERM";
    const detail = timedOut
      ? `remote check timed out after ${timeoutMs}ms: ${entry.run}`
      : `remote check failed to start: ${String(r.error.message ?? r.error).slice(0, 200)}`;
    return { id: entry.id, type: "remote", label, ms, status: "fail", detail, ...(tail ? { tail } : {}), remote };
  }
  if (r.status === 0) {
    return { id: entry.id, type: "remote", label, ms, status: "pass", detail: `remote check passed: ${entry.run}`, ...(tail ? { tail } : {}), remote };
  }
  const why = r.status == null && r.signal
    ? `signal ${r.signal}`
    : `exit ${r.status}`;
  return {
    id: entry.id,
    type: "remote",
    label,
    ms,
    status: "fail",
    detail: `remote check failed (${why}): ${entry.run}`,
    ...(tail ? { tail } : {}),
    remote,
  };
}

/** Run one remote check (contract check shape or raw `{ repo, run }`). */
export function runRemoteCheck(check, root = process.cwd(), opts = {}) {
  const norm = normalizeRemoteChecks([check]);
  if (!norm.ok) {
    const id = String(check?.id || "remote");
    const label = `${check?.repo ?? ""}: ${check?.run ?? ""}`;
    return failure(id, label, Date.now(), `invalid remote check: ${norm.errors.join("; ")}`);
  }
  return runOne(norm.entries[0], root, opts);
}

/** Validate + run every `remote_checks` entry. Never throws. */
export function runRemoteChecks(raw, root = process.cwd(), opts = {}) {
  const norm = normalizeRemoteChecks(raw);
  if (!norm.ok) return { ok: false, errors: norm.errors, results: [], passed: 0, failed: 0 };
  const results = norm.entries.map((entry) => runOne(entry, root, opts));
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.length - passed;
  return { ok: failed === 0, errors: [], results, passed, failed };
}

/** Human-readable summary for a single result or a `runRemoteChecks` report. */
export function renderRemoteChecks(report) {
  const results = Array.isArray(report)
    ? report
    : Array.isArray(report?.results)
      ? report.results
      : report
        ? [report]
        : [];
  const lines = [];
  for (const r of results) {
    lines.push(`${r.status === "pass" ? "PASS" : "FAIL"} ${r.id} (${r.label || "remote"}) in ${r.ms ?? 0}ms — ${r.detail ?? ""}`);
    if (r.tail) {
      for (const line of String(r.tail).split("\n")) lines.push(`    ${line}`);
    }
  }
  if (report && !Array.isArray(report) && Array.isArray(report.errors) && report.errors.length) {
    for (const err of report.errors) lines.push(`INVALID ${err}`);
  }
  return lines.join("\n");
}
