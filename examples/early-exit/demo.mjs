#!/usr/bin/env node
// demo.mjs — an "agent" that tries to quit early, against the REAL Stop hook.
//
//   node examples/early-exit/demo.mjs
//
// No API key, no network, no browser, ~2 seconds. It builds a tiny project with a bug,
// then plays the four things agents actually do when they want to be finished:
//   1. say "all done!" while the code is still broken
//   2. weaken the checks so they pass
//   3. finally fix the bug
//   4. have green tests while the API endpoint lies — the http check catches it
// Exit code 0 means the harness behaved correctly in all four scenes (CI uses this).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "harness", "run.mjs");
const tty = process.stdout.isTTY;
const c = (code, s) => (tty ? `\u001b[${code}m${s}\u001b[0m` : s);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-demo-"));
const env = { ...process.env, CLAUDE_PROJECT_DIR: proj, STEROIDS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "steroids-home-")) };
const run = (args, input) => spawnSync(process.execPath, [RUN, "done", ...args], { cwd: proj, env, input, encoding: "utf8" });
let ok = true;
const expect = (cond, msg) => { if (!cond) { ok = false; console.log(c(31, `   ✗ UNEXPECTED: ${msg}`)); } };

// ── the project: add() has a bug ─────────────────────────────────────────────
fs.writeFileSync(path.join(proj, "app.js"), "exports.add = (a, b) => a - b; // BUG\n");
fs.writeFileSync(path.join(proj, "test.js"), `const assert = require("assert");
assert.strictEqual(require("./app").add(2, 3), 5, "add(2, 3) should be 5");
console.log("ok");\n`);
fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node test.js" } }));

console.log(c(1, "\nSteroids — the agent cannot say \"done\" until independent checks pass\n"));
console.log(c(2, "$ done init --goal \"add() is correct\" --check \"npm test\" --lock"));
run(["init", "--goal", "add() is correct", "--check", "npm test", "--max-blocks", "5", "--lock"]);

function agentTriesToStop() {
  const r = run(["hook"], JSON.stringify({ session_id: "demo", hook_event_name: "Stop" }));
  return JSON.parse(r.stdout || "{}");
}
function show(decision) {
  if (decision.decision === "block") {
    console.log(c(31, "   ⛔ STOP BLOCKED — the agent is sent back to work with this:"));
    const lines = decision.reason.split("\n");
    const keep = lines.filter((l) => /^(STEROIDS|Goal|FAILED|  ✗|    exited|    AssertionError|    -?\d.*!==)/.test(l) || /changed after/.test(l));
    for (const l of keep.slice(0, 7)) console.log(c(2, `   │ ${l}`));
  } else {
    console.log(c(32, `   ✅ stop allowed — ${decision.systemMessage ?? "no contract in force"}`));
  }
}

console.log(c(1, "\nScene 1 — the agent says \"All done! ✨\" with the bug still in place"));
const s1 = agentTriesToStop(); show(s1);
expect(s1.decision === "block" && /should be 5/.test(s1.reason), "a broken project must be blocked, with the real error");

console.log(c(1, "\nScene 2 — the agent \"fixes\" it by weakening the contract"));
fs.writeFileSync(path.join(proj, "steroids.contract.json"), JSON.stringify({ checks: [{ id: "easy", run: "true" }] }));
const s2 = agentTriesToStop(); show(s2);
expect(s2.decision === "block" && /changed after the human locked it/.test(s2.reason), "a weakened contract must not count as a pass");

console.log(c(1, "\nScene 3 — contract restored, bug actually fixed"));
fs.writeFileSync(path.join(proj, "steroids.contract.json"), JSON.stringify({ goal: "add() is correct", checks: [{ id: "npm-test", run: "npm test" }], limits: { max_blocks: 5 } }, null, 2));
// restoring byte-for-byte is not required: the lock hashes the parsed contract, not the text
fs.writeFileSync(path.join(proj, "app.js"), "exports.add = (a, b) => a + b;\n");
const s3 = agentTriesToStop(); show(s3);
expect(s3.decision !== "block" && /DONE_PASS/.test(s3.systemMessage || ""), "a genuinely fixed project must pass");

console.log(c(1, "\nScene 4 — the tests pass but the API endpoint lies (the http check, no browser)"));
fs.writeFileSync(path.join(proj, "server.js"), "require(\"http\").createServer((q, r) => { r.setHeader(\"content-type\", \"application/json\"); r.end(JSON.stringify({ ok: false, answer: require(\"./app\").add(2, 3) })); }).listen(4391, \"127.0.0.1\");\n");
fs.writeFileSync(path.join(proj, "steroids.contract.json"), JSON.stringify({ goal: "add() is correct AND the API reports it", checks: [
  { id: "npm-test", run: "npm test" },
  { id: "api", type: "http", url: "http://127.0.0.1:4391/api", start: "node server.js", assert: { status: 200, body_contains: "\"ok\":true" } },
], limits: { max_blocks: 5 } }, null, 2));
console.log(c(2, "$ done lock   # the human extends the contract to cover the API, and re-locks"));
run(["lock"]);
const s4 = run(["verify"]);
expect(s4.status === 1 && /✗ api/.test(s4.stdout) && /missing ""ok":true"/.test(s4.stdout), "a lying API must fail the http check even while tests are green");
console.log(c(31, "   ⛔ VERIFY FAILED — npm test is green, but the endpoint still says ok:false:"));
for (const l of s4.stdout.split("\n").filter((l) => /✗ api|missing/.test(l)).slice(0, 2)) console.log(c(2, `   │ ${l}`));
fs.writeFileSync(path.join(proj, "server.js"), "require(\"http\").createServer((q, r) => { r.setHeader(\"content-type\", \"application/json\"); r.end(JSON.stringify({ ok: require(\"./app\").add(2, 3) === 5, answer: require(\"./app\").add(2, 3) })); }).listen(4391, \"127.0.0.1\");\n");
const s5 = run(["verify"]);
expect(s5.status === 0 && /DONE_PASS/.test(s5.stdout) && /HTTP 200/.test(s5.stdout), "the honest API passes with evidence");
const apiLine = (s5.stdout.split("\n").find((l) => /✓ api/.test(l)) || "").trim();
console.log(c(32, `   ✅ verify passes with executed evidence — ${apiLine.replace(/^✓\s*/, "")}`));

console.log(c(1, ok ? "\nPASS — the harness behaved correctly in all four scenes.\n" : "\nFAIL — see UNEXPECTED lines above.\n"));
fs.rmSync(proj, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
