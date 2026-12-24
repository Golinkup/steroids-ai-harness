// probe.mjs — contrastive probing, the usable half of Harness²'s loop.
//
// Harness² (google-research/harness2) runs two candidate harnesses on the SAME
// task and keeps the one whose behaviour contrasts better. We have no editor
// model and no ensemble, but two candidate *checks* are cheap: run both, parse
// their TAP, keep the winner. No model decides — the numbers do.
//
// A command that prints TAP is scored with the same parseTap/scoreSuite the
// gate uses (minimum over cases, so one failing case cannot hide). A command
// with no TAP is scored by its exit status alone.
//
// Exit codes: 0 decisive winner, 3 tie. Each probe is appended to probes.jsonl
// so `run.mjs lessons` can reuse the winner later.

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { importLib } from "./paths.mjs";

// ../.. consumer: evals/ lives beside the harness on a host, beside harness/ here.
const { parseTap, scoreSuite } = await importLib("evals/harness-score.mjs");

export const PROBE_FILE = process.env.HARNESS_PROBE_FILE
  || path.join(process.env.HOME || "/home/TWIG", ".steroids/harness/state/probes.jsonl");

/** Score raw command output with the gate's TAP parser/scorer. */
export function scoreTap(output = "") {
  const cases = parseTap(output);
  const suite = cases.length ? scoreSuite(cases) : null;
  const passed = cases.filter((c) => c.pass).length;
  return {
    tap: cases.length,
    passed,
    failed: cases.length - passed,
    score: suite ? suite.minimum : 0,
    complete: Boolean(suite?.complete),
    scored: Boolean(suite),
  };
}

/** Run one command, score what it actually reported. */
export function evaluateRun({ cmd, cwd, timeoutMs = 600000, env } = {}) {
  const started = Date.now();
  const res = spawnSync("bash", ["-lc", String(cmd ?? "")], {
    cwd,
    encoding: "utf8",
    timeout: Math.max(1000, Number(timeoutMs) || 600000),
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  const tap = scoreTap(output);
  const exit = Number.isInteger(res.status) ? res.status : 1;
  return {
    cmd: String(cmd ?? ""),
    exit,
    ms: Date.now() - started,
    tap: tap.tap,
    passed: tap.passed,
    failed: tap.failed,
    // TAP is the stronger proof; a bare exit status is the fallback, and it
    // cannot score higher than a fully passing suite.
    score: tap.scored ? tap.score : exit === 0 ? 100 : 0,
    timedOut: res.error?.code === "ETIMEDOUT",
  };
}

/**
 * Pick the better run: TAP score, then passed count, then exit status.
 * Equal on all three is a tie — reported honestly instead of picking "a".
 */
export function pickWinner(a, b) {
  const keyA = [a.score, a.passed, a.exit === 0 ? 1 : 0];
  const keyB = [b.score, b.passed, b.exit === 0 ? 1 : 0];
  for (let i = 0; i < keyA.length; i += 1) {
    if (keyA[i] > keyB[i]) return { winner: "a", reason: ["score", "passed checks", "exit status"][i] };
    if (keyB[i] > keyA[i]) return { winner: "b", reason: ["score", "passed checks", "exit status"][i] };
  }
  return { winner: "tie", reason: "identical score, passed count and exit status" };
}

/** Run both commands in order (sequentially, so they do not contend) and decide. */
export function probePair({ a, b, cwd, timeoutMs, name } = {}) {
  const first = evaluateRun({ cmd: a, cwd, timeoutMs });
  const second = evaluateRun({ cmd: b, cwd, timeoutMs });
  const verdict = pickWinner(first, second);
  return {
    ts: new Date().toISOString(),
    name: name ?? "unnamed",
    winner: verdict.winner,
    reason: verdict.reason,
    a: first,
    b: second,
  };
}

/** Append the probe to the ledger. Probes are evidence, so they are never rewritten. */
export function recordProbe(record, file = PROBE_FILE) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

/** One-line verdict for a shell, plus the winning command on its own line. */
export function describeProbe(record) {
  const win = record.winner === "a" ? record.a : record.winner === "b" ? record.b : null;
  const line = (label, run) =>
    `  ${label}: score=${run.score} passed=${run.passed}/${run.tap} exit=${run.exit} ${run.ms}ms${run.timedOut ? " TIMEOUT" : ""}`;
  const headline = record.winner === "tie"
    ? `PROBE ${record.name}: TIE — ${record.reason}`
    : `PROBE ${record.name}: ${record.winner.toUpperCase()} wins by ${record.reason}`;
  return [
    headline,
    line("a", record.a),
    line("b", record.b),
    win ? `KEEP: ${win.cmd}` : "KEEP: neither — same evidence",
  ].join("\n");
}
