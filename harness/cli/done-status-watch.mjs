// done-status-watch.mjs — `done status --watch`: one-line status verdict,
// re-printed when project files change.
//
// `done status` answers "where does this project stand"; `--watch` turns it
// into a dev-loop line: initial status is read from disk (contract, lock,
// ledger), and each file change re-runs verification and prints the fresh
// one-line verdict. The scanner ignores .steroids/ so writing evidence never
// retriggers itself.

import fs from "node:fs";
import path from "node:path";
import { CONTRACT_FILE, loadContract, lockStatus, projectRoot, stateDir } from "../done/contract.mjs";
import { scanFiles, waitForChange, verifyRoot } from "./watch.mjs";
import { stableStringify } from "./json-output.mjs";

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function readLedger(root) {
  const file = path.join(stateDir(root), "ledger.jsonl");
  try {
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    let last = null;
    try { last = JSON.parse(lines[lines.length - 1]); } catch { /* best effort */ }
    return { entries: lines.length, last };
  } catch {
    return { entries: 0, last: null };
  }
}

/** One-line status read from disk (no verification run). */
export function statusFromDisk(root) {
  const loaded = loadContract(root);
  if (!loaded.exists) {
    return {
      exists: false,
      valid: false,
      verdict: "NO_CONTRACT",
      exitCode: 0,
      line: `NO_CONTRACT | no ${CONTRACT_FILE} here — nothing to verify`,
    };
  }
  if (!loaded.ok) {
    return {
      exists: true,
      valid: false,
      verdict: "INVALID_CONTRACT",
      exitCode: 2,
      line: `INVALID_CONTRACT | ${oneLine(loaded.errors.join("; "))}`,
    };
  }
  const lock = lockStatus(root, loaded.fingerprint);
  const ledger = readLedger(root);
  const escalated = fs.existsSync(path.join(stateDir(root), "ESCALATED.md"));
  const checks = loaded.contract.checks.length;
  const verdict = ledger.last?.verdict || "never verified";
  const line = [
    "status",
    `goal="${oneLine(loaded.contract.goal || "")}"`,
    `checks=${checks}`,
    `lock=${lock}`,
    `last=${verdict}${ledger.last?.ts ? `@${ledger.last.ts}` : ""}`,
    `ledger=${ledger.entries}`,
    ...(escalated ? ["escalated"] : []),
  ].join(" | ");
  return { exists: true, valid: true, verdict, exitCode: 0, line };
}

/** One-line verdict from a verify report. */
export function formatStatusVerdict(report, { changed = null, lock = null, json = false, tampered: forcedTampered = false } = {}) {
  const results = Array.isArray(report?.results) ? report.results : [];
  const failed = results.filter((r) => r.status === "fail").map((r) => r.id);
  const unverifiable = results.filter((r) => r.status === "unverifiable").map((r) => r.id);
  const passed = results.filter((r) => r.status === "pass").length;
  const tampered = forcedTampered || report?.verdict === "DONE_TAMPERED" || report?.tampered === true;
  const verdict = tampered ? "DONE_TAMPERED" : report?.verdict || "DONE_UNVERIFIABLE";
  const changedFiles = changed ? [...changed.added, ...changed.changed, ...changed.deleted] : [];
  const payload = {
    verdict,
    passed,
    total: results.length,
    failed,
    unverifiable,
    tampered,
    lock,
    goal: report?.goal ?? null,
    changed: changedFiles.length,
  };
  if (json) return stableStringify(payload, 0);
  const parts = [
    verdict,
    `${passed}/${results.length} checks`,
    `lock=${tampered ? "tampered" : lock ?? "?"}`,
  ];
  if (report?.goal) parts.push(`goal="${oneLine(report.goal)}"`);
  if (failed.length) parts.push(`failing=${failed.join(",")}`);
  if (unverifiable.length) parts.push(`unverifiable=${unverifiable.join(",")}`);
  if (changedFiles.length) parts.push(`changed=${changedFiles.length}`);
  if (Number.isFinite(Number(report?.ms))) parts.push(`${Number(report.ms)}ms`);
  return parts.join(" | ");
}

/** Watch the project and re-verify + re-print on every file change. */
export async function runStatusWatch({
  root,
  once = false,
  intervalMs = 500,
  debounceMs = 50,
  maxRuns = Infinity,
  verify = () => verifyRoot(root),
  write = (line) => process.stdout.write(`${line}\n`),
  scan = scanFiles,
  signal,
  json = false,
  onVerify = null,
} = {}) {
  const initial = statusFromDisk(root);
  if (once) {
    write(initial.line);
    return { runs: 0, verdict: initial.verdict, exitCode: initial.exitCode, line: initial.line };
  }
  write(initial.line);
  let snapshot = scan(root);
  let runs = 0;
  let last = null;
  while (!signal?.aborted && runs < maxRuns) {
    const found = await waitForChange({ root, prev: snapshot, intervalMs, debounceMs, signal, scan });
    if (!found) break;
    snapshot = found.snapshot;
    const report = await verify(found.changed);
    runs += 1;
    const verdict = report?.verdict === "DONE_TAMPERED" || report?.tampered === true
      ? "DONE_TAMPERED"
      : report?.verdict || "DONE_UNVERIFIABLE";
    const current = report?.verdict === "NO_CONTRACT" ? { ok: false } : loadContract(root);
    const lockNow = current.ok ? lockStatus(root, current.fingerprint) : null;
    const line = report?.verdict === "NO_CONTRACT" || report?.verdict === "INVALID_CONTRACT"
      ? `${verdict} | ${oneLine(report.error || "")}`
      : formatStatusVerdict(report, { changed: found.changed, lock: lockNow, json });
    write(line);
    last = report;
    if (onVerify) onVerify({ report, changed: found.changed, line, runs });
  }
  return { runs, verdict: last?.verdict || initial.verdict, exitCode: 0, last };
}

export function parseDoneStatusArgs(argv = []) {
  const out = { watch: false, once: false, intervalMs: 500, debounceMs: 50, maxRuns: Infinity, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "status") continue;
    if (a === "--watch" || a === "-w") out.watch = true;
    else if (a === "--once") out.once = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--interval" || a.startsWith("--interval=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) out.intervalMs = Math.max(1, n);
    } else if (a === "--debounce" || a.startsWith("--debounce=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) out.debounceMs = Math.min(5000, n);
    } else if (a === "--max-runs" || a.startsWith("--max-runs=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Math.trunc(Number(raw));
      if (Number.isFinite(n) && n >= 0) out.maxRuns = n;
    }
  }
  return out;
}

/** CLI entrypoint for `done status --watch` (also handles one-shot `status`). */
export async function cmdDoneStatusWatch(argv = [], ctx = {}) {
  const opts = parseDoneStatusArgs(argv);
  if (opts.help) {
    console.log("usage: steroids done status [--watch] [--once] [--interval <ms>] [--json]\n  One-line status; with --watch, re-verify and re-print the verdict when files change.");
    return 0;
  }
  const root = ctx.root || projectRoot();
  const write = ctx.write || ((line) => process.stdout.write(`${line}\n`));
  if (!opts.watch || opts.once) {
    const state = statusFromDisk(root);
    write(state.line);
    return state.exitCode;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const result = await runStatusWatch({
      root,
      intervalMs: opts.intervalMs,
      debounceMs: opts.debounceMs,
      maxRuns: ctx.maxRuns ?? opts.maxRuns,
      verify: ctx.verify || (() => verifyRoot(root)),
      write,
      scan: ctx.scan || scanFiles,
      signal: ctx.signal || controller.signal,
      json: opts.json,
    });
    return result.exitCode;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
