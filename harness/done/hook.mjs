// hook.mjs — the part that actually stops an agent from quitting early.
//
// Claude Code runs the Stop hook every time the agent tries to finish. We run the
// contract; if it fails we answer {"decision":"block","reason":...} and the agent is
// forced to keep working with the exact failure in front of it. No contract = no-op.
//
// Safety rails (a hook that can trap an agent forever is worse than no hook):
//   • bounded:   after limits.max_blocks failed attempts we ESCALATE — allow the stop,
//                write .steroids/ESCALATED.md and tell the human. Stuck ≠ lying.
//   • honest:    DONE_UNVERIFIABLE (e.g. no browser) never blocks and never reads as a pass.
//   • tamper:    a contract edited after `done lock` blocks until it is restored.
//   • no-repeat: the 3rd identical failure tells the agent to change approach.

import fs from "node:fs";
import path from "node:path";
import { loadContract, lockStatus, lockInfo, stateDir } from "./contract.mjs";
import { verifyContract, appendLedger, saveLatest, failureSignature, renderFailure, renderSummary } from "./verify.mjs";
import { applyToolAllowlist, readToolCalls } from "./allowlist.mjs";

const safe = (s) => String(s || "default").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
const stateFile = (root, session) => path.join(stateDir(root), "state", `hook-${safe(session)}.json`);

function readState(root, session) {
  try { return JSON.parse(fs.readFileSync(stateFile(root, session), "utf8")); }
  catch { return { blocks: 0, lastSig: null, repeats: 0, escalated: false }; }
}
function writeState(root, session, st) {
  try {
    fs.mkdirSync(path.dirname(stateFile(root, session)), { recursive: true });
    fs.writeFileSync(stateFile(root, session), `${JSON.stringify(st, null, 2)}\n`);
  } catch { /* state is best-effort; the worst case is one extra block */ }
}
export function clearState(root) {
  try { fs.rmSync(path.join(stateDir(root), "state"), { recursive: true, force: true }); return true; } catch { return false; }
}

// The ledger is the floor for the block counter: the state file is a cache an
// agent with shell access can delete or forge, the append-only ledger is how
// much evidence actually happened. Derivation therefore takes the MAX of the
// two and believes `escalated` only when a ledger ESCALATED entry proves it.
// Entries before the last DONE_PASS (this session) or RESET (any session) do
// not count — a pass or a human `done reset` legitimately restarts the count.
function ledgerFloor(root, sessionKey) {
  let entries = [];
  try {
    entries = fs.readFileSync(path.join(stateDir(root), "ledger.jsonl"), "utf8")
      .split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.kind === "stop");
  } catch { return { blocks: 0, escalated: false }; }
  let cut = -1;
  entries.forEach((e, i) => {
    if (e.verdict === "RESET" || (e.verdict === "DONE_PASS" && e.session === sessionKey)) cut = i;
  });
  const mine = entries.slice(cut + 1).filter((e) => e.session === sessionKey);
  return {
    blocks: mine.reduce((m, e) => Math.max(m, Number(e.blocks) || 0), 0),
    escalated: mine.some((e) => e.verdict === "ESCALATED"),
  };
}

function escalate(root, loaded, report, max, why) {
  const lines = [
    "# Steroids: escalated to a human",
    "",
    `The agent tried to finish and was blocked ${max} times; the contract still did not pass (${why}).`,
    "The stop was allowed so the agent is not trapped, but **the work is NOT verified as done**.",
    "",
    `Goal: ${loaded.contract.goal || "(none)"}`,
    "",
    "## Last verification",
    "```",
    report ? renderSummary(report) : "(contract was tampered with; checks not run)",
    "```",
    "",
    "Re-run `node harness/run.mjs done verify` after fixing, or `done reset` to start over.",
  ];
  try {
    fs.mkdirSync(stateDir(root), { recursive: true });
    fs.writeFileSync(path.join(stateDir(root), "ESCALATED.md"), `${lines.join("\n")}\n`);
  } catch { /* best-effort */ }
}

/**
 * Decide whether the agent may stop.
 * Returns { action: "allow" | "block", reason?, message?, verdict? }
 */
export async function decideStop({ root, input = {}, verifyCmd }) {
  const loaded = loadContract(root);
  // A locked project must fail closed: an agent could otherwise defeat the lock by
  // deleting or corrupting steroids.contract.json (no file / unparseable = no enforcement).
  if (lockInfo(root) && (!loaded.exists || !loaded.ok)) {
    const what = !loaded.exists ? "was removed" : `became invalid (${loaded.errors.join("; ")})`;
    return { action: "block", verdict: "DONE_TAMPERED", reason: `STEROIDS: steroids.contract.json ${what} after the human locked it. Restore it (e.g. git checkout -- steroids.contract.json). If YOU removed or broke it on purpose, run \`done unlock\` — never escape a check by making the contract unreadable.` };
  }
  if (!loaded.exists) return { action: "allow" };
  if (!loaded.ok) return { action: "allow", verdict: "CONTRACT_INVALID", message: `steroids: NOT_VERIFIED — contract is invalid and is NOT being enforced — ${loaded.errors.join("; ")}` };

  const session = input.session_id;
  const tampered = lockStatus(root, loaded.fingerprint) === "tampered";
  // A tampered contract must not get to pick its own escape hatch: the human's locked limit wins.
  const max = tampered ? (lockInfo(root)?.max_blocks ?? loaded.contract.limits.max_blocks) : loaded.contract.limits.max_blocks;
  const st = readState(root, session);
  const sessionKey = safe(session);
  const floor = ledgerFloor(root, sessionKey);
  st.blocks = Math.max(st.blocks || 0, floor.blocks);
  st.escalated = floor.escalated;

  // 1. Tampered contract: don't even trust a "pass" against it.
  if (tampered) {
    st.blocks += 1;
    appendLedger(root, { kind: "stop", session: sessionKey, verdict: "DONE_TAMPERED", blocks: st.blocks });
    if (st.blocks > max) { escalate(root, loaded, null, max, "contract tampered"); appendLedger(root, { kind: "stop", session: sessionKey, verdict: "ESCALATED", blocks: st.blocks }); writeState(root, session, { ...st, escalated: true }); return { action: "allow", verdict: "ESCALATED", message: `steroids: NOT_VERIFIED — ESCALATED after ${max} attempts — contract was changed after it was locked. See .steroids/ESCALATED.md` }; }
    writeState(root, session, st);
    return { action: "block", verdict: "DONE_TAMPERED", reason: renderFailure(null, { goal: loaded.contract.goal, attempt: st.blocks, max, verifyCmd, tampered: true }) };
  }

  // 2. Run the real checks. Capture the previous report first so the
  // failure message can say what changed since the last attempt.
  const report = await verifyContract(loaded.contract, root);
  // S2: outcome-side tool allowlist. Recorded tool calls outside the
  // contract's tool_allowlist fold into the report like a failed check, so a
  // dropped live hook block (subagent/MCP) cannot hide them. No allowlist =
  // no-op: the report and verdict are untouched.
  applyToolAllowlist(report, { allowlist: loaded.contract.tool_allowlist, calls: readToolCalls(root) });
  let prev = null;
  try {
    const old = JSON.parse(fs.readFileSync(path.join(stateDir(root), "evidence", "latest.json"), "utf8"));
    if (Array.isArray(old.results)) prev = { failing: old.results.filter((r) => r.status === "fail").map((r) => r.id), checks: Object.fromEntries(old.results.map((r) => [r.id, r.status])) };
  } catch { /* no previous report — first attempt */ }
  saveLatest(root, report, { fingerprint: loaded.fingerprint });
  const failing = report.results.filter((r) => r.status === "fail").map((r) => r.id);
  appendLedger(root, { kind: "stop", session: sessionKey, verdict: report.verdict, failing, blocks: st.blocks, ms: report.ms });

  if (report.verdict === "DONE_PASS") {
    clearState(root);
    try { fs.rmSync(path.join(stateDir(root), "ESCALATED.md"), { force: true }); } catch { /* ignore */ }
    return { action: "allow", verdict: report.verdict, message: `steroids: DONE_PASS — ${report.results.length} check(s) verified independently` };
  }

  if (report.verdict === "DONE_UNVERIFIABLE") {
    const what = report.results.filter((r) => r.status === "unverifiable").map((r) => `${r.id}: ${r.detail}`).join("; ");
    return { action: "allow", verdict: report.verdict, message: `steroids: NOT_VERIFIED (DONE_UNVERIFIABLE) — could not check: ${what}. NOT a pass; a human needs to verify.` };
  }

  // 3. DONE_FAIL — keep the agent working, within limits.
  const sig = failureSignature(report);
  st.repeats = sig === st.lastSig ? st.repeats + 1 : 1;
  st.lastSig = sig;

  if (st.escalated) { writeState(root, session, st); return { action: "allow", verdict: "ESCALATED", message: `steroids: NOT_VERIFIED — still failing (${failing.join(", ")}) — previously escalated, not blocking again. See .steroids/ESCALATED.md` }; }

  st.blocks += 1;
  if (st.blocks > max) {
    escalate(root, loaded, report, max, `failing: ${failing.join(", ")}`);
    appendLedger(root, { kind: "stop", session: sessionKey, verdict: "ESCALATED", failing, blocks: st.blocks });
    writeState(root, session, { ...st, escalated: true });
    return { action: "allow", verdict: "ESCALATED", message: `steroids: NOT_VERIFIED — ESCALATED after ${max} failed attempts (failing: ${failing.join(", ")}). Work is NOT verified. See .steroids/ESCALATED.md` };
  }
  appendLedger(root, { kind: "stop", session: sessionKey, verdict: report.verdict, failing, blocks: st.blocks });
  writeState(root, session, st);
  return { action: "block", verdict: report.verdict, reason: renderFailure(report, { goal: loaded.contract.goal, attempt: st.blocks, max, repeats: st.repeats, verifyCmd, prev }) };
}

/** Translate a decision into what Claude Code's Stop hook protocol expects on stdout. */
export function toHookOutput(decision) {
  if (decision.action === "block") return { decision: "block", reason: decision.reason };
  return decision.message ? { systemMessage: decision.message } : {};
}
