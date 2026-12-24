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
import { verifyContract, appendLedger, saveLatest, failureSignature, failureSummaryLine, renderFailure, renderSummary } from "./verify.mjs";

const safe = (s) => String(s || "default").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
const stateFile = (root, session) => path.join(stateDir(root), "state", `hook-${safe(session)}.json`);

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

// ─── D9: cross-platform hook command quoting ───

/** Quote one argument for the shell a hook/check is spawned through. */
export function shellQuote(value, platform = process.platform) {
  const s = String(value ?? "");
  if (!s) return '""';
  if (platform === "win32") {
    // cmd.exe expands %VAR% even inside double quotes; paths can contain spaces.
    return `"${s.replace(/%/g, "%%").replace(/"/g, '\\"')}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command string `done install` writes for the Stop hook. */
export function hookCommand(runMjs, platform = process.platform) {
  const file = platform === process.platform ? path.resolve(String(runMjs)) : String(runMjs);
  return `node ${shellQuote(file, platform)} done hook`;
}

// ─── D10: finish-event payload adapters ───
//
// Every CLI sends a different finish-event JSON. Adapters only pick the
// canonical fields (session id, cwd, event name) out of the native shape;
// the decision itself stays CLI-agnostic in decideStop.

const WRAPPER_KEYS = ["payload", "hook_input", "hookInput", "data"];

function unwrapPayload(input) {
  let leaf = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const layers = [];
  for (let depth = 0; depth < 3; depth++) {
    const key = WRAPPER_KEYS.find((k) => leaf[k] && typeof leaf[k] === "object" && !Array.isArray(leaf[k]))
      || (leaf.event && typeof leaf.event === "object" && !Array.isArray(leaf.event) ? "event" : null);
    if (!key) break;
    layers.push(leaf);
    leaf = leaf[key];
  }
  return { leaf, layers };
}

function eventNameOf(node) {
  return str(node.hook_event_name) || str(node.hookEventName) || str(node.hookEvent)
    || str(node.event_name) || str(node.eventName)
    || (typeof node.event === "string" ? str(node.event) : null)
    || (typeof node.type === "string" ? str(node.type) : null)
    || str(node.hookName) || str(node.name) || null;
}

/** Which CLI produced this finish-event payload. */
export function detectCli(input) {
  if (!input || typeof input !== "object") return "generic";
  const { leaf, layers } = unwrapPayload(input);
  const all = [...layers, leaf];
  const markers = all.map((n) => str(n.cli) || str(n.agent) || str(n.client) || str(n.source) || str(n.harness) || str(n.adapter)).filter(Boolean).join(" ").toLowerCase();
  if (/opencode|open[-_ ]?code/.test(markers)) return "opencode";
  if (/gemini/.test(markers)) return "gemini";
  if (/aider/.test(markers)) return "aider";
  if (/codex/.test(markers)) return "codex";
  if (/cline/.test(markers)) return "cline";
  if (/claude/.test(markers)) return "claude";

  const names = all.map(eventNameOf).filter(Boolean).map((s) => s.toLowerCase());
  const has = (re) => names.some((n) => re.test(n));
  const anyLeaf = (fn) => all.some((n) => fn(n) || (n.properties && typeof n.properties === "object" && fn(n.properties)));

  if (has(/session\.(idle|completed?|finished|done|stop|end)\b/) || has(/^session_(idle|complete|done)$/)) return "opencode";
  if (anyLeaf((n) => n.type === "session.status" && /idle|complete|finish/i.test(String(n.status?.type || n.properties?.status?.type || "")))) return "opencode";
  if (anyLeaf((n) => n.sessionID && !n.session_id && !n["thread-id"])) return "opencode";
  if (has(/afteragent|beforeagent|aftermodel|beforemodel|beforetool|aftertool|beforetoolselection/)) return "gemini";
  if (anyLeaf((n) => n["thread-id"] !== undefined || n["turn-id"] !== undefined || n["last-assistant-message"] !== undefined || n["input-messages"] !== undefined || n.type === "agent-turn-complete")) return "codex";
  if (has(/taskcomplete|task_complete/) || anyLeaf((n) => n.sessionContext?.rootSessionId || n.taskId)) return "cline";
  if (has(/^aider([._:-]|$)/)) return "aider";
  if (has(/^(stop|subagentstop)$/)) return "claude";
  if (anyLeaf((n) => "stop_hook_active" in n || "transcript_path" in n)) return "claude";
  if (has(/^(done|finished|finish|exit|exited|end|turn[_-]?done|response[_-]?complete|complete)$/)) return "aider";
  return "generic";
}

function firstNested(nodes, keys) {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    for (const k of keys) {
      const v = node[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return null;
}

function nestedObjects(leaf) {
  const out = [leaf];
  for (const key of ["properties", "context", "session", "sessionContext", "data", "metadata", "hook"]) {
    const v = leaf?.[key];
    if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
    if (v && typeof v === "object" && v.properties && typeof v.properties === "object") out.push(v.properties);
  }
  return out;
}

const SESSION_KEYS = [
  "session_id", "sessionId", "sessionID", "session-id", "thread-id", "thread_id", "threadId",
  "conversation_id", "conversationId", "chat_id", "chatId", "taskId", "task_id",
  "rootSessionId", "turn-id", "turn_id", "turnId",
];
const CWD_KEYS = [
  "cwd", "workdir", "work_dir", "workingDirectory", "working_directory", "project_dir", "projectDir",
  "directory", "workspace", "workspace_dir", "repo_root", "repoRoot", "root",
];

/** Map any supported CLI's finish-event payload to canonical fields. */
export function normalizeHookPayload(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const { leaf, layers } = unwrapPayload(raw);
  const nodes = [...nestedObjects(leaf), ...layers.slice().reverse()];
  const cli = detectCli(raw);
  let sessionId = firstNested(nodes, SESSION_KEYS);
  if (!sessionId) {
    for (const n of nodes) {
      const s = n.session;
      if (typeof s === "string" && s.trim()) { sessionId = s.trim(); break; }
      if (s && typeof s === "object") {
        const id = str(s.id) || str(s.session_id) || str(s.sessionId) || str(s.sessionID);
        if (id) { sessionId = id; break; }
      }
    }
  }
  const cwd = firstNested(nodes, CWD_KEYS);
  const event = layers.map(eventNameOf).find(Boolean) || eventNameOf(leaf);
  const out = { ...raw, cli };
  if (event) out.event = event;
  if (sessionId) out.session_id = sessionId;
  if (cwd) out.cwd = cwd;
  return out;
}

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
  // D10: the payload adapter picks the canonical fields (session id, cwd, event)
  // out of whatever CLI shape arrived. decideStop itself stays CLI-agnostic —
  // it only ever sees these canonical fields, never a CLI-specific branch.
  const norm = normalizeHookPayload(input);
  const loaded = loadContract(root);
  // A locked project must fail closed: an agent could otherwise defeat the lock by
  // deleting or corrupting steroids.contract.json (no file / unparseable = no enforcement).
  if (lockInfo(root) && (!loaded.exists || !loaded.ok)) {
    const what = !loaded.exists ? "was removed" : `became invalid (${loaded.errors.join("; ")})`;
    return { action: "block", verdict: "DONE_TAMPERED", reason: `STEROIDS: steroids.contract.json ${what} after the human locked it. Restore it (e.g. git checkout -- steroids.contract.json). If YOU removed or broke it on purpose, run \`done unlock\` — never escape a check by making the contract unreadable.` };
  }
  if (!loaded.exists) return { action: "allow" };
  if (!loaded.ok) return { action: "allow", verdict: "CONTRACT_INVALID", message: `steroids: NOT_VERIFIED — contract is invalid and is NOT being enforced — ${loaded.errors.join("; ")}` };

  const session = norm.session_id ?? input.session_id;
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
  // B9: carry prior failure hypotheses so renderFailure can chain the last 3.
  const priorChain = Array.isArray(st.failureChain) ? st.failureChain : [];
  const chainForPrompt = priorChain.slice(-2);
  st.failureChain = [...priorChain, failureSummaryLine(report)].filter(Boolean).slice(-3);
  writeState(root, session, st);
  // checks + root let renderFailure resolve each failing check's `artifacts`
  // (D6) against the contract and the project, not just against the report.
  return { action: "block", verdict: report.verdict, reason: renderFailure(report, { goal: loaded.contract.goal, attempt: st.blocks, max, repeats: st.repeats, verifyCmd, prev, checks: loaded.contract.checks, root, history: chainForPrompt }) };
}

/** Translate a decision into what Claude Code's Stop hook protocol expects on stdout. */
export function toHookOutput(decision) {
  if (decision.action === "block") return { decision: "block", reason: decision.reason };
  return decision.message ? { systemMessage: decision.message } : {};
}
