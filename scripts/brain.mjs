#!/usr/bin/env node
// brain.mjs — LOOP_AGENT_BRAIN adapter: turns a one-shot OpenCode (or Claude) CLI
// call into the chat envelope that scripts/loop-agent.mjs expects, so the 24h
// worker has a real brain without z-ai / a Letta cloud key.
//
// Invoked by loop-agent as:  node brain.mjs chat -p <prompt|text> -t -o <out>
// Writes <out> as: {"choices":[{"message":{"content":"<model text>"}}]}
// Fail-closed: on any error, exit non-zero and leave <out> absent.
// No secrets in argv or logs; key/model come from env only.
//
// Dual-engine opt-in (BRAIN_VEGA=1, default off = byte-identical rollback):
// after the LLM proposes text, Vega gates the proposal on a bounded structured
// summary (no anchoring trick: Vega sees the proposal it is asked to decide on,
// while executed checks stay the sole done authority).
//   A accepted -> deliver
//   B accepted -> retry the LLM (skip backoff), bounded by the same 3 attempts
//   C accepted -> reject and fail closed (exit 1, no out file)
//   withheld   -> BRAIN_VEGA_STRICT=1 fails closed; otherwise deliver with
//                 honest proposal + vega metadata marked uncertain:true
// Gate reuses acceptVegaChoice semantics (route=auto, singleton conformal
// prediction_set, !abstain/!unbound, confidence floor, no classic route-less
// answers). Patterns adapted from vegaml (Apache-2.0) GateViolation /
// router.unsettled and decision-cascade response validation.

import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { normalizeVegaAnswer } from "../harness/core/laya-core.mjs";
import { acceptVegaChoice } from "../harness/core/orchestrator-core.mjs";

const argv = process.argv.slice(2);
const oi = argv.indexOf("-o");
const pi = argv.indexOf("-p");
if (oi < 0 || pi < 0 || !argv[oi + 1] || !argv[pi + 1]) {
  process.stderr.write("brain: usage: brain.mjs chat -p <prompt> -t -o <out>\n");
  process.exit(2);
}
const outFile = argv[oi + 1];
let prompt = argv[pi + 1];
// loop-agent current source passes prompt TEXT; older contract passes a file path.
try { if (fs.existsSync(prompt) && fs.statSync(prompt).isFile()) prompt = fs.readFileSync(prompt, "utf8"); }
catch { /* treat as literal text */ }

try { fs.unlinkSync(outFile); } catch { /* stale out removal */ }

// Default brain model (2026-12-17): opencode/muse-ember-1.1-free exhausted the
// OpenCode free-tier usage limit (QuotaExceeded, first seen 2026-12-15), so the
// 24h worker burned goal attempts on a brain that could never reply. Step 5
// Preview via the local NIM proxy (:4000) does not have that wall — verified
// end-to-end (brain.mjs exit 0 + file write). Override with BRAIN_MODEL env.
const MODEL = process.env.BRAIN_MODEL || "nvidia/stepfun-ai/step-5-preview";
// spawnSync does not inherit the interactive shell PATH; use absolute CLI paths.
// claude was removed from this machine on 2026-12-17 (binary gone); opencode
// is now the only available one-shot brain. Absolute path avoids PATH issues.
const PROVIDER = (process.env.BRAIN_PROVIDER || "opencode").toLowerCase();
const CLAUDE_BIN = process.env.BRAIN_CLAUDE_BIN || "/home/twigrapper/.local/bin/claude";
const OPENCODE_BIN = process.env.BRAIN_OPENCODE_BIN || "/usr/bin/opencode";
const TIMEOUT = Number(process.env.BRAIN_TIMEOUT_MS) || 200000;
const RATE = /429|rate.?limit|quota|too many requests|exceeded|capacity|overloaded/i;

// Vega proposal gate config (only consulted when BRAIN_VEGA=1).
const VEGA_ON = process.env.BRAIN_VEGA === "1";
const VEGA_STRICT = process.env.BRAIN_VEGA_STRICT === "1";
const VEGA_PORT = Number(process.env.LOCAL_JEV_PORT || 8766);
const VEGA_URL = process.env.BRAIN_VEGA_URL || `http://127.0.0.1:${VEGA_PORT}/v1/systemone`;
const VEGA_TIMEOUT = Number(process.env.BRAIN_VEGA_TIMEOUT_MS) || 15000;
const VEGA_MIN_CONF = Number(process.env.BRAIN_VEGA_MIN_CONFIDENCE ?? 0.5);
const VEGA_CRITERIA = {
  A: "Accept the proposal: deliver it unchanged; executed checks remain the only authority that can mark the task done.",
  B: "Reject and retry: the proposal is incomplete, off-task, or fails to address the prompt; generate a fresh attempt.",
  C: "Reject and stop: fail closed with no deliverable.",
};

function runOnce() {
  if (PROVIDER === "claude") {
    return spawnSync(CLAUDE_BIN, ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions", prompt],
      { encoding: "utf8", timeout: TIMEOUT, maxBuffer: 8 * 1024 * 1024 });
  }
  return spawnSync(OPENCODE_BIN, ["run", "--archived", "--format", "json", "-m", MODEL, prompt],
    { encoding: "utf8", timeout: TIMEOUT, maxBuffer: 8 * 1024 * 1024 });
}

function extractText(stdout, stderr) {
  if (PROVIDER === "claude") {
    try {
      const rows = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const last = rows[rows.length - 1];
      if (last && typeof last.result === "string") return last.result;
    } catch { /* fall through */ }
    return `${stdout || ""}${stderr || ""}`.trim();
  }
  // opencode --format json is JSONL: take the last part.type==="text" text.
  let text = "";
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && row.part && row.part.type === "text" && typeof row.part.text === "string") text = row.part.text;
    } catch { /* ignore non-json lines */ }
  }
  return text.trim();
}

function proposalMeta(text, attempts) {
  return {
    attempts,
    chars: text.length,
    sha256: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

async function vegaGate(text, attempt) {
  const summary = proposalMeta(text, attempt);
  const stateText = [
    "brain proposal gate: decide whether this LLM proposal should be delivered.",
    "Worker checks remain fail-closed and executed checks are the sole done authority.",
    `prompt (bounded): ${String(prompt).slice(0, 1000)}`,
    `proposal_summary: ${JSON.stringify(summary)}`,
    "proposal (bounded):",
    String(text).slice(0, 2000),
  ].join("\n").slice(0, 4000);
  let verdict;
  try {
    const res = await fetch(VEGA_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "vega",
        state: { new_message: { text: stateText } },
        questions: { brain_proposal: { type: "choice", instructions: "Choose whether the LLM proposal should be delivered.", criteria: VEGA_CRITERIA } },
      }),
      signal: AbortSignal.timeout(VEGA_TIMEOUT),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    verdict = normalizeVegaAnswer(data.answers?.brain_proposal || {}, data);
  } catch (e) {
    verdict = { ...normalizeVegaAnswer({}), error: String(e?.message ?? e) };
  }
  const accepted = acceptVegaChoice(verdict, { validChoices: VEGA_CRITERIA, minConfidence: VEGA_MIN_CONF });
  return {
    meta: summary,
    accepted,
    verdict: { ...verdict, accepted: accepted.ok, why: accepted.why, uncertain: !accepted.ok },
  };
}

function writeEnvelope(text, meta = null) {
  const envelope = { choices: [{ message: { content: text } }] };
  if (VEGA_ON && meta) {
    envelope.proposal = meta.meta;
    envelope.vega = meta.verdict;
    envelope.uncertain = meta.verdict.uncertain === true;
  }
  fs.writeFileSync(outFile, JSON.stringify(envelope));
}

async function main() {
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = runOnce();
    const combined = `${r.stdout || ""}${r.stderr || ""}`;
    const text = extractText(r.stdout, r.stderr);
    // Success = clean exit + parsed text. Do NOT gate on RATE over successful
    // output: goals whose required content contains 429/quota/exceeded words
    // (brain-adapter.md's checks literally grep for 429) would fail by
    // construction. RATE still drives retry decisions for FAILED runs below.
    // A killed run (timeout/signal => status null + .signal) is a FAILED run,
    // even with flushed text: fail-closed per docs/brain-adapter.md "a failed
    // brain never produces output"; the retry loop regenerates instead.
    const clean = r.status === 0 || (r.status === null && !r.signal && !r.error);
    if (clean && text) {
      if (!VEGA_ON) {
        writeEnvelope(text);
        process.exit(0);
      }
      const gate = await vegaGate(text, attempt + 1);
      if (gate.accepted.ok && gate.verdict.choice === "A") {
        writeEnvelope(text, gate);
        process.exit(0);
      }
      if (gate.accepted.ok && gate.verdict.choice === "C") {
        lastErr = `vega rejected proposal (C): ${gate.verdict.routeReason || "reject"}`;
        break;
      }
      if (gate.accepted.ok && gate.verdict.choice === "B") {
        lastErr = "vega requested a fresh LLM attempt (B)";
        // Retry the LLM immediately (skip backoff), bounded by the same 3 attempts.
        continue;
      }
      if (VEGA_STRICT) {
        lastErr = `vega withheld proposal in strict mode (${gate.verdict.why})`;
        break;
      }
      // Non-strict withheld verdict: deliver, but say so honestly in the envelope.
      writeEnvelope(text, gate);
      process.exit(0);
    }
    lastErr = combined.slice(0, 400);
    if (!RATE.test(combined) && r.status !== null && r.status !== 0) break; // non-rate failure: no retry
    if (attempt < 2) {
      // bounded backoff via Atomics.wait (no timers in this runtime's spirit; node supports it)
      const ms = 1000 * Math.pow(2, attempt);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  }
  try { fs.unlinkSync(outFile); } catch { /* ensure no stale success */ }
  process.stderr.write(`brain: failed after retries (${PROVIDER}): ${lastErr.replace(/[\r\n]+/g, " ").slice(0, 300)}\n`);
  process.exit(1);
}

await main();
