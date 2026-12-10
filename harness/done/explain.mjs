#!/usr/bin/env node
// explain.mjs — why did the last block happen?
//
// ROADMAP D11. Reads a done-ledger (JSONL: one JSON object per line, see
// .steroids/ledger.jsonl), looks only at kind === "verify" entries, and
// prints five lines that say why the last block happened:
//
//   EXPLAIN last: <verdict of the newest verify>
//   EXPLAIN failing: <failing check ids of the newest DONE_FAIL, or none>
//   EXPLAIN recent: <the last 5 verify verdicts, oldest first, or none>
//   EXPLAIN first: <timestamp of the earliest DONE_FAIL, or none>
//   EXPLAIN repeats: <id=count for every id that failed 2+ times, or none>
//
// "failing" reports the newest failure even when the newest verdict is a
// pass: it explains the last block, which the pass already cleared.
// Usage: node explain.mjs [ledger-path]   (default .steroids/ledger.jsonl)
// Exit 0 with the five lines; exit 1 when the ledger is unreadable or holds
// no verify verdicts at all. No dependencies; Node >= 18.

import fs from "node:fs";

const file = process.argv[2] || ".steroids/ledger.jsonl";

let raw;
try {
  raw = fs.readFileSync(file, "utf8");
} catch (e) {
  console.error("EXPLAIN: cannot read " + file + " (" + e.message + ")");
  process.exit(1);
}

const verifies = raw
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .filter((e) => e && e.kind === "verify");

if (!verifies.length) {
  console.error("EXPLAIN: no verify verdicts in " + file);
  process.exit(1);
}

const join = (list) => (list.length ? list.join(", ") : "none");

const last = verifies[verifies.length - 1];
const failures = verifies.filter((e) => e.verdict === "DONE_FAIL");
const lastFailure = failures[failures.length - 1];
const recent = verifies.slice(-5).map((e) => e.verdict);

const counts = new Map(); // insertion order = first-seen order
for (const f of failures) {
  for (const id of f.failing || []) counts.set(id, (counts.get(id) || 0) + 1);
}
const repeats = [...counts.entries()].filter(([, n]) => n >= 2).map(([id, n]) => id + "=" + n);

console.log("EXPLAIN last: " + last.verdict);
console.log("EXPLAIN failing: " + join(lastFailure ? lastFailure.failing || [] : []));
console.log("EXPLAIN recent: " + join(recent));
console.log("EXPLAIN first: " + (failures.length ? failures[0].ts : "none"));
console.log("EXPLAIN repeats: " + join(repeats));
