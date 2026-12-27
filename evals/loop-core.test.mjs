// loop-core.test.mjs — the pure halves of the done-loop budget guard (L2),
// failure-context limits (L5) and ledger resume (L4). No spawns, no network:
// every input is a string or a temp-dir file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  stripAnsi, shellQuote, parseCostLine, parseCostUsd,
  truncateFeedback, dedupeFailureBlocks, createFeedbackLimiter, readLoopLedger,
} from "../harness/done/loop-core.mjs";

const ESC = String.fromCharCode(27);

test("parseCostLine reads the cost shapes real CLIs print", () => {
  assert.deepEqual(parseCostLine("Total cost: $0.0123"), [0.0123]);
  assert.deepEqual(parseCostLine('  "total_cost_usd": 0.0123  '), [0.0123]);
  assert.deepEqual(parseCostLine("cost=$0.05 more text"), [0.05]);
  assert.deepEqual(parseCostLine("spent: 0.10 USD"), [0.1]);
  assert.deepEqual(parseCostLine("Usage cost: 2 usd"), [2]);
  assert.deepEqual(parseCostLine("no money here"), []);
  assert.deepEqual(parseCostLine("cost: -5"), []);
});

test("parseCostLine ignores ANSI colour codes around the amount", () => {
  assert.deepEqual(parseCostLine(`${ESC}[32mTotal cost: $1.50${ESC}[0m`), [1.5]);
});

test("parseCostUsd takes the largest line value (cumulative totals are not double-counted)", () => {
  const out = [
    "working…",
    "cost: $0.02",
    "Total cost: $0.07",
    "done",
  ].join("\n");
  assert.equal(parseCostUsd(out), 0.07);
  assert.equal(parseCostUsd("nothing reports money"), 0);
  assert.equal(stripAnsi(`${ESC}[1mplain${ESC}[0m`), "plain");
});

test("shellQuote keeps simple paths readable and quotes the rest", () => {
  assert.equal(shellQuote("/tmp/x/prompt-1.md"), "/tmp/x/prompt-1.md");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("truncateFeedback keeps head and tail and names how much was dropped", () => {
  const head = "H".repeat(500);
  const mid = "M".repeat(20000);
  const tail = "T".repeat(500);
  const out = truncateFeedback(`${head}\n${mid}\n${tail}`, 2000);
  assert.ok(out.length <= 2000, `length ${out.length}`);
  assert.ok(out.startsWith("H"), "head survives");
  assert.ok(out.endsWith("T"), "tail survives");
  const m = /(\d+) chars of failure context truncated/.exec(out);
  assert.ok(m, "marker names the dropped count");
  assert.ok(Number(m[1]) > 10000, `dropped ${m?.[1]} is the middle bulk`);
  assert.equal(truncateFeedback("short", 2000), "short");
  assert.equal(truncateFeedback("", 10), "");
});

test("dedupeFailureBlocks replaces a repeated failure body with a pointer", () => {
  const report = [
    "2 of 3 checks failed:",
    "  ✗ alpha — exploded",
    "    Error: boom",
    "    at thing (x.mjs:1:1)",
    "  ✗ beta — exploded",
    "    Error: boom",
    "    at thing (x.mjs:1:1)",
    "  ✗ gamma — unique",
    "    Error: other",
  ].join("\n");
  const out = dedupeFailureBlocks(report);
  assert.equal(out.match(/Error: boom/g).length, 1, "the second identical body is not pasted twice");
  assert.match(out, /duplicate failure detail — same as alpha/);
  assert.match(out, /✗ gamma — unique/);
  // A block repeated under the SAME id is the same check, not a duplicate.
  const same = dedupeFailureBlocks([
    "  ✗ alpha — x",
    "    same body",
    "  ✗ alpha — x",
    "    same body",
  ].join("\n"));
  assert.equal(same.match(/same body/g).length, 2);
});

test("createFeedbackLimiter bounds the first sight and condenses repeats", () => {
  const limiter = createFeedbackLimiter({ maxChars: 800, repeatMaxChars: 300 });
  const big = "  ✗ alpha — fail\n    " + "x".repeat(3000) + "\n";
  const first = limiter.prepare(big, { signature: "sig1", attempt: 1 });
  assert.equal(first.repeated, false);
  assert.equal(first.count, 1);
  assert.ok(first.text.length <= 800, `first bounded to ${first.text.length}`);

  const second = limiter.prepare(big, { signature: "sig1", attempt: 2 });
  assert.equal(second.repeated, true);
  assert.equal(second.count, 2);
  assert.equal(second.firstAttempt, 1);
  assert.match(second.text, /Repeated failure: same verifier signature as attempt 1 \(2x\)/);
  assert.ok(second.text.length <= 300, `repeat condensed to ${second.text.length}`);

  const other = limiter.prepare("  ✗ beta — different\n", { signature: "sig2", attempt: 3 });
  assert.equal(other.repeated, false);
  assert.equal(limiter.seenCount(), 2);

  // No signature: always bounded, never marked repeated.
  const bare = limiter.prepare("y".repeat(5000));
  assert.equal(bare.repeated, false);
  assert.ok(bare.text.length <= 800);
});

test("readLoopLedger reads the attempt counter and spent cost from ledger.jsonl", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.jsonl");

  const missing = readLoopLedger(path.join(dir, "nope.jsonl"));
  assert.equal(missing.exists, false);
  assert.equal(missing.lastAttempt, 0);
  assert.equal(missing.spentUsd, 0);

  fs.writeFileSync(file, [
    JSON.stringify({ ts: "t0", kind: "verify", verdict: "DONE_FAIL", attempt: 99 }), // wrong kind: ignored
    "{corrupt json",
    "",
    JSON.stringify({ ts: "t1", kind: "loop", attempt: 1, verdict: "DONE_FAIL", costUsd: 0.4 }),
    JSON.stringify({ ts: "t2", kind: "loop", attempt: 2, verdict: "DONE_FAIL" }), // no cost: counts 0
    JSON.stringify({ ts: "t3", kind: "loop", attempt: 3, verdict: "DONE_FAIL", costUsd: 0.25 }),
    JSON.stringify({ ts: "t4", kind: "stop", verdict: "RESET" }),
  ].join("\n"));

  const ledger = readLoopLedger(file);
  assert.equal(ledger.exists, true);
  assert.equal(ledger.entries.length, 3);
  assert.equal(ledger.lastAttempt, 3, "highest attempt wins, verify entries ignored");
  assert.equal(ledger.spentUsd, 0.65, "loop costs sum");
  assert.equal(ledger.lastEntry.attempt, 3);
});