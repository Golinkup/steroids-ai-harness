// portability.test.mjs — D10 (hook adapters) + S2 (per-contract tool allowlist).
// Zero dependencies; every test runs in its own temp project with its own STEROIDS_HOME.
//
//   (a) each adapter maps its CLI's stop/finish event to the REAL decideStop verdict
//   (b) the allowlist records a violation when a disallowed tool appears and
//       passes when every recorded call is allowed
//   (c) an inapplicable/absent allowlist is a no-op, never an error
//
// The adapters are exercised against the real harness/done/hook.mjs decideStop
// (not a mirror), and the CLI surface (`done hook`, `done verify`) is spawned
// end-to-end where the exit-code/stdout protocol is part of the contract.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "run.mjs");
process.env.STEROIDS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-port-home-"));
process.env.STEROIDS_DISABLE_BROWSER = "1";

const { decideStop } = await import("../harness/done/hook.mjs");
const { ADAPTERS, detectAdapter, runAdapterStop } = await import("../harness/done/adapters.mjs");
const { normalize } = await import("../harness/done/contract.mjs");
const { normalizeToolAllowlist, toolCallVerdict, recordToolCall, readToolCalls, applyToolAllowlist, ALLOWLIST_RESULT_ID } = await import("../harness/done/allowlist.mjs");

function project(contract = null, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-port-proj-"));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  if (contract) fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify(contract, null, 2));
  return dir;
}
const PASSING = { goal: "g", checks: [{ id: "marker", type: "file", path: "marker.txt" }] };
const FAILING = { goal: "g", checks: [{ id: "marker", type: "file", path: "missing.txt" }] };
const cli = (cwd, ...args) => spawnSync(process.execPath, [RUN, "done", ...args], {
  cwd, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
});

// One finish/stop event per CLI, in the shape that CLI actually fires.
const events = (dir) => ({
  claude: { hook_event_name: "Stop", session_id: "sess-claude", cwd: dir, transcript_path: "/tmp/t.jsonl" },
  opencode: { type: "session.idle", properties: { sessionID: "ses_port_1" } },
  codex: { type: "agent-turn-complete", "turn-id": "turn-1", "last-assistant-message": "done" },
  gemini: { cli: "gemini", type: "finish", session_id: "gem-1", cwd: dir },
  aider: { cli: "aider", type: "finish", cwd: dir },
});

// ─────────────────────────── D10: hook adapters ───────────────────────────

test("detectAdapter names the CLI from the event shape; foreign events are null", () => {
  assert.equal(detectAdapter({ hook_event_name: "Stop", session_id: "s", cwd: "/x" })?.cli, "claude");
  assert.equal(detectAdapter({ type: "session.idle", properties: { sessionID: "ses_1" } })?.cli, "opencode");
  assert.equal(detectAdapter({ sessionID: "ses_2" })?.cli, "opencode"); // plugin event shape
  assert.equal(detectAdapter({ type: "agent-turn-complete", "turn-id": "t" })?.cli, "codex");
  assert.equal(detectAdapter({ id: "0", msg: { type: "agent-turn-complete" } })?.cli, "codex"); // exec --json row
  assert.equal(detectAdapter({ cli: "gemini", type: "finish" })?.cli, "gemini");
  assert.equal(detectAdapter({ cli: "aider", type: "finish" })?.cli, "aider");
  assert.equal(detectAdapter({ type: "message.updated", properties: {} }), null); // foreign
  assert.equal(detectAdapter(null), null);
});

test("(a) every adapter maps its CLI's stop/finish event to the real decideStop verdict", async () => {
  for (const name of Object.keys(ADAPTERS)) {
    // passing contract → allow / DONE_PASS
    const okDir = project(PASSING, { "marker.txt": "here" });
    const ok = await runAdapterStop({ root: okDir, raw: events(okDir)[name], verifyCmd: "done verify" });
    assert.equal(ok.adapter, name, `${name}: adapter applied`);
    assert.equal(ok.action, "allow", `${name}: passing contract allows the stop`);
    assert.equal(ok.verdict, "DONE_PASS", `${name}: verdict comes from the executed contract`);

    // failing contract → block / DONE_FAIL
    const badDir = project(FAILING);
    const bad = await runAdapterStop({ root: badDir, raw: events(badDir)[name], verifyCmd: "done verify" });
    assert.equal(bad.action, "block", `${name}: failing contract blocks the stop`);
    assert.equal(bad.verdict, "DONE_FAIL", `${name}: verdict comes from the executed contract`);
  }
});

test("(a) each adapter's output matches its CLI's protocol", async () => {
  const dir = project(FAILING);
  const ev = events(dir);

  const claude = await runAdapterStop({ root: dir, raw: ev.claude });
  assert.equal(claude.output.decision, "block");
  assert.ok(typeof claude.output.reason === "string" && claude.output.reason.length > 0);
  assert.equal(claude.output.systemMessage, undefined);

  const oc = await runAdapterStop({ root: dir, raw: ev.opencode });
  assert.equal(oc.output.block, true);
  assert.ok(typeof oc.output.text === "string" && oc.output.text.length > 0, "opencode block carries continuation text");

  for (const name of ["codex", "gemini", "aider"]) {
    const out = (await runAdapterStop({ root: dir, raw: ev[name] })).output;
    assert.equal(out.block, true, `${name}: block flag`);
    assert.equal(out.exitCode, 1, `${name}: exit code carries the verdict for wrappers`);
    assert.ok(out.message, `${name}: message present`);
  }
});

test("(a) codex notify shapes: exec --json msg unwrap + stable session key", async () => {
  const dir = project(PASSING, { "marker.txt": "x" });
  const jsonl = await runAdapterStop({ root: dir, raw: { id: "0", msg: { type: "agent-turn-complete", "turn-id": "t9" } } });
  assert.equal(jsonl.adapter, "codex");
  assert.equal(jsonl.action, "allow");
  // notify carries a per-turn id, not a session id: block counting needs a
  // stable key, so the default session is "codex" unless a wrapper names one.
  const named = await runAdapterStop({ root: dir, raw: { cli: "codex", type: "finish", session_id: "ses_named" } });
  assert.equal(named.adapter, "codex");
  assert.equal(named.action, "allow");
});

test("(a) the verdict is CLI-agnostic: same contract state, every CLI, same allow", async () => {
  const dir = project(PASSING, { "marker.txt": "x" });
  for (const [name, ev] of Object.entries(events(dir))) {
    const r = await runAdapterStop({ root: dir, raw: ev });
    assert.equal(r.action, "allow", `${name}`);
    assert.equal(r.verdict, "DONE_PASS", `${name}`);
  }
});

test("(a) a foreign event is a no-op: no verdict, contract state untouched", async () => {
  const dir = project(FAILING); // would block if the contract ran at all
  const r = await runAdapterStop({ root: dir, raw: { type: "session.error", properties: {} } });
  assert.equal(r.applied, false);
  assert.equal(r.action, "allow");
  assert.deepEqual(r.output, {});
  assert.equal(fs.existsSync(path.join(dir, ".steroids", "ledger.jsonl")), false, "no stop was judged");
});

test("done hook keeps the Claude Stop-hook protocol on stdin (backward compat)", () => {
  const dir = project(FAILING);
  const r = spawnSync(process.execPath, [RUN, "done", "hook"], {
    cwd: dir, encoding: "utf8", input: JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: dir }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  assert.equal(r.status, 0, "claude reads stdout JSON; the exit code stays 0");
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, "block");
  assert.ok(out.reason);
});

test("done hook --cli codex --payload <file> maps a notify payload to a blocking exit", () => {
  const dir = project(FAILING);
  const file = path.join(dir, "notify.json");
  fs.writeFileSync(file, JSON.stringify({ type: "agent-turn-complete", "turn-id": "t1" }));
  const r = cli(dir, "hook", "--cli", "codex", "--payload", file);
  assert.equal(r.status, 1, "non-claude CLIs: exit 1 on block");
  const out = JSON.parse(r.stdout);
  assert.equal(out.block, true);
  assert.equal(out.verdict, "DONE_FAIL");
});

// ─────────────────────────── S2: tool allowlist ───────────────────────────

test("normalizeToolAllowlist: absent is a no-op, lists are trimmed+deduped, wrong shapes error", () => {
  assert.deepEqual(normalizeToolAllowlist(undefined), { allowlist: null, errors: [] });
  assert.deepEqual(normalizeToolAllowlist(null), { allowlist: null, errors: [] });
  assert.deepEqual(normalizeToolAllowlist([" read ", "write", "read"]), { allowlist: ["read", "write"], errors: [] });
  assert.deepEqual(normalizeToolAllowlist([]), { allowlist: [], errors: [] }, "an explicit [] is kept: no tools allowed");
  assert.match(normalizeToolAllowlist("read").errors.join(), /must be an array/);
  assert.match(normalizeToolAllowlist(["ok", 5]).errors.join(), /\[1\]/);
});

test("normalize carries tool_allowlist; absent stays null with no error", () => {
  const bare = normalize({ checks: [{ run: "true" }] });
  assert.equal(bare.ok, true);
  assert.equal(bare.contract.tool_allowlist, null);
  assert.deepEqual(bare.errors, []);

  const withList = normalize({ checks: [{ run: "true" }], tool_allowlist: ["read", "write"] });
  assert.equal(withList.ok, true);
  assert.deepEqual(withList.contract.tool_allowlist, ["read", "write"]);

  const bad = normalize({ checks: [{ run: "true" }], tool_allowlist: 5 });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(), /tool_allowlist/);
});

test("toolCallVerdict: allowed passes, disallowed is a violation, no allowlist is a no-op", () => {
  assert.deepEqual(toolCallVerdict("read", ["read", "write"]), { tool: "read", allowed: true, reason: null });
  const bad = toolCallVerdict("rm", ["read"]);
  assert.equal(bad.allowed, false);
  assert.match(bad.reason, /not in the contract's tool_allowlist/);
  assert.deepEqual(toolCallVerdict("rm", null), { tool: "rm", allowed: true, reason: null }, "inapplicable allowlist never blocks");
  assert.equal(toolCallVerdict("", ["read"]).allowed, false, "an unnamed call fails closed");
});

test("(b) applyToolAllowlist records a violation like a failed check, and passes when allowed", () => {
  // checks all pass, but a recorded call is outside the allowlist
  const report = { verdict: "DONE_PASS", results: [{ id: "marker", status: "pass" }] };
  applyToolAllowlist(report, { allowlist: ["read"], calls: [{ tool: "read" }, { tool: "rm" }, { tool: "bash" }] });
  const row = report.results.find((r) => r.id === ALLOWLIST_RESULT_ID);
  assert.equal(row.status, "fail");
  assert.match(row.detail, /"rm"/);
  assert.match(row.detail, /"bash"/);
  assert.equal(report.verdict, "DONE_FAIL", "a violation alone fails the verdict");

  // every recorded call allowed → a passing row, verdict untouched
  const clean = { verdict: "DONE_PASS", results: [{ id: "marker", status: "pass" }] };
  applyToolAllowlist(clean, { allowlist: ["read", "write"], calls: [{ tool: "read" }, { tool: "write" }] });
  const okRow = clean.results.find((r) => r.id === ALLOWLIST_RESULT_ID);
  assert.equal(okRow.status, "pass");
  assert.equal(clean.verdict, "DONE_PASS");
});

test("(c) applyToolAllowlist with no allowlist never touches the report", () => {
  const report = { verdict: "DONE_PASS", results: [{ id: "marker", status: "pass" }] };
  const out = applyToolAllowlist(report, { allowlist: null, calls: [{ tool: "rm" }] });
  assert.equal(out, report);
  assert.equal(report.results.length, 1, "no synthetic row");
  assert.equal(report.verdict, "DONE_PASS");
});

test("recordToolCall/readToolCalls round-trip; missing files and garbage never throw", () => {
  const dir = project();
  assert.deepEqual(readToolCalls(dir), [], "no file → empty, not an error");
  assert.equal(recordToolCall(dir, { tool: "read", sessionID: "s1" }), true);
  recordToolCall(dir, { tool: "write" });
  fs.appendFileSync(path.join(dir, ".steroids", "tool-calls.jsonl"), "not json at all\n");
  const calls = readToolCalls(dir);
  assert.equal(calls.length, 2, "garbage lines are skipped");
  assert.deepEqual(calls.map((c) => c.tool), ["read", "write"]);
});

test("(b) decideStop folds the allowlist: a recorded disallowed tool blocks the stop", async () => {
  const dir = project({ ...PASSING, tool_allowlist: ["read"] }, { "marker.txt": "x" });
  recordToolCall(dir, { tool: "read" });
  recordToolCall(dir, { tool: "rm" });
  const d = await decideStop({ root: dir, input: { session_id: "s-al" }, verifyCmd: "done verify" });
  assert.equal(d.action, "block", "checks passed but the allowlist was violated");
  assert.equal(d.verdict, "DONE_FAIL");
  assert.match(d.reason, /tool-allowlist|rm/);
  // recorded like a failed check: the ledger carries it
  const ledger = fs.readFileSync(path.join(dir, ".steroids", "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const last = ledger[ledger.length - 1];
  assert.equal(last.verdict, "DONE_FAIL");
  assert.ok(last.failing.includes(ALLOWLIST_RESULT_ID), "failing ids include tool-allowlist");
});

test("(b) decideStop allows when every recorded call is within the allowlist", async () => {
  const dir = project({ ...PASSING, tool_allowlist: ["read", "write"] }, { "marker.txt": "x" });
  recordToolCall(dir, { tool: "read" });
  recordToolCall(dir, { tool: "write" });
  const d = await decideStop({ root: dir, input: { session_id: "s-ok" } });
  assert.equal(d.action, "allow");
  assert.equal(d.verdict, "DONE_PASS");
});

test("(c) an absent allowlist is a no-op even with recorded calls — never an error", async () => {
  const dir = project(PASSING, { "marker.txt": "x" }); // no tool_allowlist
  recordToolCall(dir, { tool: "rm" }); // recorded anyway; must be ignored
  const d = await decideStop({ root: dir, input: { session_id: "s-noop" } });
  assert.equal(d.action, "allow");
  assert.equal(d.verdict, "DONE_PASS");
  assert.equal(d.reason, undefined);
  // and a malformed allowlist is a contract error, never a crash: the hook
  // fails open honestly instead of throwing.
  const bad = project({ ...PASSING, tool_allowlist: "read" }, { "marker.txt": "x" });
  const b = await decideStop({ root: bad, input: { session_id: "s-bad" } });
  assert.equal(b.action, "allow");
  assert.equal(b.verdict, "CONTRACT_INVALID");
  assert.match(b.message, /tool_allowlist/);
});

test("done verify folds the allowlist into the verdict end-to-end", () => {
  const dir = project({ ...PASSING, tool_allowlist: ["read"] }, { "marker.txt": "x" });
  recordToolCall(dir, { tool: "rm" });
  const bad = cli(dir, "verify", "--json");
  assert.equal(bad.status, 1);
  const out = JSON.parse(bad.stdout);
  assert.equal(out.verdict, "DONE_FAIL");
  assert.ok(out.results.some((r) => r.id === ALLOWLIST_RESULT_ID && r.status === "fail"));

  const okDir = project({ ...PASSING, tool_allowlist: ["read"] }, { "marker.txt": "x" });
  recordToolCall(okDir, { tool: "read" });
  const good = cli(okDir, "verify");
  assert.equal(good.status, 0);
  assert.match(good.stdout, /DONE_PASS/);
});