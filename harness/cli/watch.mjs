// watch.mjs — `steroids watch`: re-run the done contract when files change.
//
// Dev-loop mode: one-line verdict per verify, re-run only after a real file
// change (stat signature: mtimeNs + size). `--once` keeps the old script/CI
// behavior (verify once, exit 0/1/3/4/2). The watcher ignores VCS, dependency
// and harness-state directories so its own output never triggers a loop.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_FILE, loadContract, lockStatus, projectRoot } from "../done/contract.mjs";
import { verifyContract } from "../done/verify.mjs";
import { stableStringify } from "./json-output.mjs";

export const DEFAULT_IGNORE_DIRS = new Set([
  ".git", "node_modules", ".steroids", "dist", "build", "coverage",
  ".next", ".nuxt", ".cache", "target", "vendor", ".venv", "venv", "__pycache__",
]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RUN_MJS = path.resolve(HERE, "..", "run.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse `watch` argv. Unknown flags are ignored (top-level CLI owns them). */
export function parseWatchArgs(argv = []) {
  const out = { once: false, json: false, intervalMs: 500, debounceMs: 50, maxRuns: Infinity, help: false };
  const value = (arg, i) => {
    const eq = arg.indexOf("=");
    if (eq > 0) return [arg.slice(eq + 1), i];
    return [argv[i + 1], i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") out.once = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--interval" || a.startsWith("--interval=")) {
      const [v, j] = value(a, i);
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) { out.intervalMs = Math.max(1, n); i = j; }
    } else if (a === "--debounce" || a.startsWith("--debounce=") || a === "--debounce-ms" || a.startsWith("--debounce-ms=")) {
      const [v, j] = value(a, i);
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) { out.debounceMs = Math.min(5000, n); i = j; }
    } else if (a === "--max-runs" || a.startsWith("--max-runs=")) {
      const [v, j] = value(a, i);
      const n = Math.trunc(Number(v));
      if (Number.isFinite(n) && n > 0) { out.maxRuns = n; i = j; }
    }
  }
  return out;
}

/**
 * Scan `root` for files and return a deterministic snapshot:
 * { files: { "rel/path": "mtimeNs:size" }, count }. Ignored directories are
 * skipped at any depth; symlinks are skipped (they can cycle).
 */
export function scanFiles(root, { ignoreDirs = DEFAULT_IGNORE_DIRS, extraIgnore = [] } = {}) {
  const ignore = ignoreDirs instanceof Set ? ignoreDirs : new Set(ignoreDirs);
  const files = {};
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (extraIgnore.includes(entry.name)) continue;
      const relName = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignore.has(entry.name)) continue;
        walk(full, relName);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full, { bigint: true });
          files[relName] = `${st.mtimeNs}:${st.size}`;
        } catch { /* vanished mid-scan: treat as absent */ }
      }
    }
  };
  walk(root, "");
  return { files, count: Object.keys(files).length };
}

/** Compare two snapshots. Returns sorted added/changed/deleted relative paths. */
export function diffSnapshots(prev, next) {
  const a = prev?.files ?? {};
  const b = next?.files ?? {};
  const added = [];
  const changed = [];
  const deleted = [];
  for (const name of Object.keys(b)) {
    if (!(name in a)) added.push(name);
    else if (a[name] !== b[name]) changed.push(name);
  }
  for (const name of Object.keys(a)) if (!(name in b)) deleted.push(name);
  added.sort(); changed.sort(); deleted.sort();
  return { added, changed, deleted, count: added.length + changed.length + deleted.length };
}

/** Wait until a file-change diff is observed; resolves { changed, snapshot }. */
export async function waitForChange({
  root,
  prev,
  intervalMs = 500,
  debounceMs = 0,
  signal,
  scan = scanFiles,
} = {}) {
  let base = prev || scan(root);
  while (!signal?.aborted) {
    await sleep(intervalMs);
    if (signal?.aborted) break;
    const next = scan(root);
    const diff = diffSnapshots(base, next);
    if (diff.count > 0) {
      if (debounceMs > 0) {
        await sleep(debounceMs);
        if (signal?.aborted) break;
        const settled = scan(root);
        return { changed: diffSnapshots(base, settled), snapshot: settled };
      }
      return { changed: diff, snapshot: next };
    }
    base = next;
  }
  return null;
}

function summarize(report) {
  const results = Array.isArray(report?.results) ? report.results : [];
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").map((r) => r.id);
  const unverifiable = results.filter((r) => r.status === "unverifiable").map((r) => r.id);
  return { total: results.length, passed, failed, unverifiable };
}

/**
 * One-line verdict for watch/dev-loop output. Never contains newlines except
 * a trailing one added by the caller's writer. JSON mode uses stable keys.
 */
export function formatVerdictLine(report, { tampered = false, changed = null, json = false } = {}) {
  const s = summarize(report);
  const verdict = tampered ? "DONE_TAMPERED" : report?.verdict || "DONE_UNVERIFIABLE";
  const payload = {
    verdict,
    passed: s.passed,
    total: s.total,
    failed: s.failed,
    unverifiable: s.unverifiable,
    ms: Number(report?.ms) || 0,
    ...(changed ? { changed: changed.count, files: [...changed.added, ...changed.changed, ...changed.deleted].slice(0, 8) } : {}),
  };
  if (json) return stableStringify(payload, 0);
  const parts = [verdict, `${s.passed}/${s.total} checks`, `${payload.ms}ms`];
  if (s.failed.length) parts.push(`failing: ${s.failed.join(",")}`);
  if (s.unverifiable.length) parts.push(`unverifiable: ${s.unverifiable.join(",")}`);
  if (changed?.count) parts.push(`changed: ${payload.files.join(", ")}${changed.count > payload.files.length ? "…" : ""}`);
  return parts.join(" | ");
}

const EXIT_FOR_VERDICT = Object.freeze({
  DONE_PASS: 0,
  DONE_FAIL: 1,
  DONE_UNVERIFIABLE: 3,
  DONE_TAMPERED: 4,
  NO_CONTRACT: 2,
  INVALID_CONTRACT: 2,
});

/**
 * Default verify implementation: load the contract, run it, and apply the
 * same tamper/lock rules as `done verify`. Returns a report-shaped object
 * with an explicit verdict (including NO_CONTRACT / INVALID_CONTRACT).
 */
export async function verifyRoot(root, { verifyContractImpl = verifyContract } = {}) {
  const loaded = loadContract(root);
  if (!loaded.exists) {
    return { verdict: "NO_CONTRACT", results: [], ms: 0, error: `No ${CONTRACT_FILE} here. Create one: done init` };
  }
  if (!loaded.ok) {
    return { verdict: "INVALID_CONTRACT", results: [], ms: 0, error: `Invalid contract: ${loaded.errors.join("; ")}` };
  }
  const started = Date.now();
  const report = await verifyContractImpl(loaded.contract, root);
  const tampered = lockStatus(root, loaded.fingerprint) === "tampered";
  return { ...report, verdict: tampered ? "DONE_TAMPERED" : report.verdict, tampered, goal: loaded.contract.goal };
}

/**
 * Core watch loop. `verify` defaults to verifyRoot(root). `write` receives
 * already-newline-terminated lines. Returns the last verdict summary.
 *
 * maxRuns limits verify executions (1 means verify once without watching,
 * matching --once); in watch mode the loop yields initial verify + N re-runs.
 */
export async function runWatch({
  root,
  verify = () => verifyRoot(root),
  once = false,
  intervalMs = 500,
  debounceMs = 50,
  maxRuns = Infinity,
  signal,
  write = (line) => process.stdout.write(`${line}\n`),
  scan = scanFiles,
  json = false,
  onVerify = null,
  onChange = null,
} = {}) {
  let runs = 0;
  let last = null;
  let lastChanged = null;

  const doVerify = async (changed) => {
    const report = await verify(changed);
    runs += 1;
    const tampered = report?.verdict === "DONE_TAMPERED" || report?.tampered === true;
    const line = formatVerdictLine(report, { tampered, changed, json });
    write(line);
    last = report;
    lastChanged = changed;
    if (onVerify) onVerify({ report, changed, line, runs });
    return report;
  };

  if (once) {
    await doVerify(null);
    const verdict = last?.verdict || "DONE_UNVERIFIABLE";
    return { runs, verdict, report: last, changed: null, exitCode: EXIT_FOR_VERDICT[verdict] ?? 1 };
  }

  let snapshot = scan(root);
  await doVerify(null);
  while (!signal?.aborted && runs < maxRuns) {
    const found = await waitForChange({ root, prev: snapshot, intervalMs, debounceMs, signal, scan });
    if (!found) break;
    snapshot = found.snapshot;
    if (onChange) onChange(found.changed);
    await doVerify(found.changed);
  }
  const verdict = last?.verdict || "DONE_UNVERIFIABLE";
  return { runs, verdict, report: last, changed: lastChanged, exitCode: 0 };
}

/** CLI entrypoint for `run.mjs watch`. `ctx` supports root/verify/write for tests. */
export async function cmdWatch(argv = [], ctx = {}) {
  const opts = parseWatchArgs(argv);
  if (opts.help) {
    console.log("usage: steroids watch [--once] [--json] [--interval <ms>] [--debounce <ms>] [--max-runs <n>]\n  Re-runs done verify on file changes and prints a one-line verdict (--once: run once and exit).");
    return 0;
  }
  const root = ctx.root || projectRoot();
  const verify = ctx.verify || (() => verifyRoot(root));
  const write = ctx.write || ((line) => process.stdout.write(`${line}\n`));
  const scan = ctx.scan || scanFiles;
  const writeError = ctx.writeError || ((s) => process.stderr.write(s));
  // Fail fast for an explicitly missing contract in --once mode, without a watcher.
  if (opts.once) {
    const result = await runWatch({ root, verify, once: true, json: opts.json, write, scan });
    const verdict = result.verdict;
    if (verdict === "NO_CONTRACT" || verdict === "INVALID_CONTRACT") {
      const err = result.report?.error || verdict;
      writeError(`${err}\n`);
    }
    return result.exitCode;
  }
  if (!ctx.verify) {
    const loaded = loadContract(root);
    if (!loaded.exists) {
      writeError(`No ${CONTRACT_FILE} here. Create one: done init\n`);
      return 2;
    }
    if (!loaded.ok) {
      writeError(`Invalid contract:\n  - ${loaded.errors.join("\n  - ")}\n`);
      return 2;
    }
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const result = await runWatch({
      root, verify, once: false, intervalMs: opts.intervalMs, debounceMs: opts.debounceMs,
      maxRuns: opts.maxRuns, signal: ctx.signal || controller.signal,
      write, scan, json: opts.json,
    });
    return result.exitCode;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
