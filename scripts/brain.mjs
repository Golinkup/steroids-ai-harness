#!/usr/bin/env node
// brain.mjs — LOOP_AGENT_BRAIN adapter: turns a one-shot OpenCode (or Claude) CLI
// call into the chat envelope that scripts/loop-agent.mjs expects, so the 24h
// worker has a real brain without z-ai / a Letta cloud key.
//
// Invoked by loop-agent as:  node brain.mjs chat -p <prompt|text> -t -o <out>
// Writes <out> as: {"choices":[{"message":{"content":"<model text>"}}]}
// Fail-closed: on any error, exit non-zero and leave <out> absent.
// No secrets in argv or logs; key/model come from env only.

import fs from "node:fs";
import { spawnSync } from "node:child_process";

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
    const envelope = { choices: [{ message: { content: text } }] };
    fs.writeFileSync(outFile, JSON.stringify(envelope));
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
