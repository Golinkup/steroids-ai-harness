#!/usr/bin/env node
// replay.mjs — ROADMAP Z4: `steroids replay <ledger-id>`.
//
// Reconstructs what an id (a task id or a session id) did, from the records
// the harness already writes:
//
//   ~/.harness-completion.jsonl   rating / heartbeat / provisional rows,
//                                matched on taskId or sessionID
//   .steroids/ledger.jsonl        done-ledger rows with a matching `session`
//                                field (kind verify / verify-partial / loop / stop)
//   HARNESS-TASKS/*.evidence.json (+ the global HARNESS-TASK.evidence.json)
//                                screenshot evidence records for the id
//
// The result is one ordered timeline, oldest first: verdicts, attempts and
// evidence refs. A done-ledger `verify` row carries no session field, so it
// cannot be attributed to an id and is honestly left out; rate rows and
// session-attributed done rows still tell the story.
//
// STRICTLY READ-ONLY: every source is opened for reading and nothing is ever
// written, created or deleted, so replaying can never alter the record it
// replays. Unknown id: exit 1 with a clear message. No dependencies; Node >= 18.

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_HOME = process.env.HOME || "/home/twig";

/** Parse JSONL text; blank and corrupt lines are skipped, never fatal. */
export function parseJsonl(text) {
  const rows = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
  }
  return rows;
}

/** Read one ledger file; missing or unreadable is an empty source, not an error. */
function readRows(file) {
  try { return parseJsonl(fs.readFileSync(file, "utf8")); } catch { return []; }
}

const tsOf = (row) => (typeof row?.ts === "string" ? row.ts : "");

/**
 * One timeline for every source that names the id, sorted oldest first.
 * Events keep their file order as a tiebreak so equal timestamps stay stable.
 */
export function buildTimeline({ id, ledgerFile, doneLedgerFile, taskDir, home = DEFAULT_HOME }) {
  if (!id) throw new Error("replay: an id is required");
  const events = [];
  let order = 0;

  // 1. Completion ledger: ratings are verdict attempts, heartbeats and
  //    provisional rows are attempts, anything else is a note.
  for (const row of readRows(ledgerFile)) {
    if (row.taskId !== id && row.sessionID !== id && row.session !== id) continue;
    const ev = { ts: tsOf(row), order: order++, source: "completion", file: ledgerFile };
    if (row.source === "worker-heartbeat") {
      ev.kind = "attempt";
      ev.detail = `heartbeat${Number.isInteger(row.pid) ? ` pid=${row.pid}` : ""}`;
    } else if (row.source === "autoloop-provisional") {
      ev.kind = "attempt";
      ev.detail = `provisional score=${row.score ?? 0}`;
    } else if (Number.isFinite(Number(row.score)) || typeof row.pass === "boolean") {
      ev.kind = "verdict";
      ev.verdict = row.pass === true ? "PASS" : row.pass === false ? "FAIL" : "SCORED";
      ev.detail = `score=${row.score ?? "?"}/${row.threshold ?? "?"} source=${row.source ?? "?"}`
        + (Number.isInteger(row.checkCount) ? ` checks=${row.checkCount}` : "");
    } else {
      ev.kind = "note";
      ev.detail = String(row.source ?? "row");
    }
    events.push(ev);
  }

  // 2. Done ledger: only rows that name the session can be attributed.
  for (const row of readRows(doneLedgerFile)) {
    if (row.session !== id && row.sessionID !== id) continue;
    const kind = row.kind === "loop" ? "attempt" : "verdict";
    const ev = { ts: tsOf(row), order: order++, source: "done", file: doneLedgerFile, kind, verdict: row.verdict };
    if (Array.isArray(row.failing) && row.failing.length) ev.failing = row.failing;
    if (row.kind === "loop") ev.detail = `attempt=${row.attempt ?? "?"} kind=loop`;
    else if (Number.isInteger(row.blocks)) ev.detail = `kind=${row.kind ?? "?"} blocks=${row.blocks}`;
    else ev.detail = `kind=${row.kind ?? "?"}`;
    events.push(ev);
  }

  // 3. Evidence records: per-session files first, then the global one.
  const evidenceFiles = [];
  try {
    for (const name of fs.readdirSync(taskDir)) {
      if (name.endsWith(".evidence.json")) evidenceFiles.push(path.join(taskDir, name));
    }
  } catch { /* no task dir yet */ }
  const globalRecord = path.join(home, "HARNESS-TASK.evidence.json");
  if (fs.existsSync(globalRecord)) evidenceFiles.push(globalRecord);
  for (const file of evidenceFiles) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    if (!rec || typeof rec !== "object") continue;
    if (rec.taskId !== id && rec.sessionID !== id) continue;
    events.push({
      ts: tsOf(rec), order: order++, source: "evidence", file, kind: "evidence", ref: file,
      detail: `taskId=${rec.taskId ?? "?"} screenshots=${Array.isArray(rec.screenshots) ? rec.screenshots.length : 0}`,
    });
  }

  events.sort((a, b) => ((Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0)) || (a.order - b.order));
  const counts = { verdict: 0, attempt: 0, evidence: 0, note: 0 };
  for (const ev of events) counts[ev.kind] = (counts[ev.kind] || 0) + 1;
  return { id, events, counts };
}

/** Human-readable timeline: a summary line, then one line per event, oldest first. */
export function renderReplay({ id, events, counts }) {
  const lines = [
    `REPLAY ${id} — ${events.length} event(s): ${counts.verdict} verdict(s), ${counts.attempt} attempt(s), ${counts.evidence} evidence ref(s)${counts.note ? `, ${counts.note} note(s)` : ""}`,
  ];
  for (const ev of events) {
    const verdict = ev.verdict ? ` ${ev.verdict}` : "";
    const failing = ev.failing?.length ? ` failing=${ev.failing.join(",")}` : "";
    const ref = ev.ref ? ` ref=${ev.ref}` : "";
    lines.push(`${ev.ts || "----------"}  [${ev.source}] ${ev.kind}${verdict} ${ev.detail ?? ""}${failing}${ref}`.trimEnd());
  }
  return lines.join("\n");
}

/**
 * CLI entry. Returns the exit code the caller must exit with:
 *   0  timeline printed · 1  unknown id (nothing to replay) · 64  no id given.
 * `defaults` lets run.mjs pin HOME/TASK_DIR and tests capture output:
 *   { home, taskDir, ledgerFile, doneLedgerFile, log, warn }
 */
export async function replayMain(argv = [], defaults = {}) {
  let home = defaults.home || DEFAULT_HOME;
  const log = defaults.log ?? ((s) => console.log(s));
  const warn = defaults.warn ?? ((s) => console.error(s));
  const VALUE_FLAGS = new Set(["--id", "--ledger", "--done-ledger", "--task-dir", "--home"]);
  let id = defaults.id ?? null;
  let ledgerFile = defaults.ledgerFile;
  let doneLedgerFile = defaults.doneLedgerFile;
  let taskDir = defaults.taskDir;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") { json = true; continue; }
    if (!a.startsWith("--")) { if (!id) id = a; continue; }
    const name = a.slice(2);
    const value = argv[i + 1];
    if (name === "ledger") ledgerFile = value;
    else if (name === "done-ledger") doneLedgerFile = value;
    else if (name === "task-dir") taskDir = value;
    else if (name === "home") home = value;
    else if (name === "id") id = value;
    if (VALUE_FLAGS.has(a)) i += 1;
  }
  if (!id) {
    warn('usage: steroids replay <ledger-id> [--ledger <file>] [--done-ledger <file>] [--task-dir <dir>] [--json]\n       reconstructs what a task/session id did from the ledgers; read-only');
    return 64;
  }
  ledgerFile = ledgerFile || path.join(home, ".harness-completion.jsonl");
  doneLedgerFile = doneLedgerFile || path.join(process.cwd(), ".steroids", "ledger.jsonl");
  taskDir = taskDir || path.join(home, "HARNESS-TASKS");

  const timeline = buildTimeline({ id, ledgerFile, doneLedgerFile, taskDir, home });
  if (!timeline.events.length) {
    warn(`REPLAY: no ledger events for id "${id}" — checked: ${ledgerFile}, ${doneLedgerFile}, ${taskDir}`);
    return 1;
  }
  log(json ? JSON.stringify(timeline, null, 2) : renderReplay(timeline));
  return 0;
}