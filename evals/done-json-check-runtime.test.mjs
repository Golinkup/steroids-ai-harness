// done-json-check-runtime.test.mjs — runtime behavior of the done contract's json
// check type (runJson/jsonGet in harness/done/verify.mjs) plus the fail-closed
// shape guards around it (timeout fallback, malformed-path refusal, normalize
// validation). Zero dependencies, no LLM, no network: every check command is a
// trivial node -e JSON printer and every write stays inside a mkdtemp project.
// evals/done-contract.test.mjs covers json-type normalize validation basics;
// this file covers execution end to end, in the same verifyContract-in-a-temp-
// project pattern.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STEROIDS_DISABLE_BROWSER = "1"; // json checks never touch a browser; kept for hermeticity

const { verifyContract } = await import("../harness/done/verify.mjs");
const { normalize } = await import("../harness/done/contract.mjs");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "st-jsonrt-"));
const run = async (check) => (await verifyContract({ checks: [{ timeout_s: 5, ...check }] }, dir)).results[0];
// A check command that prints a fixed JSON document: trivial, hermetic, no LLM.
const j = (o) => `node -e ${JSON.stringify(`console.log(JSON.stringify(${JSON.stringify(o)}))`)}`;

test("json check: dot-path equals passes on match and fails on mismatch with a clear detail", async () => {
  const doc = j({ summary: { passed: 21, total: 22 } });
  const ok = await run({ id: "j", type: "json", run: doc, expect: { path: "summary.passed", equals: 21 } });
  assert.equal(ok.status, "pass", ok.detail);
  const bad = await run({ id: "j", type: "json", run: doc, expect: { path: "summary.passed", equals: 99 } });
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /"summary\.passed" is 21 \(expected 99\)/, "detail must name the path, the actual and the expected value");
});

test("json check: exists and contains semantics (string, array, deep object)", async () => {
  const doc = j({ rule: "removed by Verifier PASS", tags: ["x", "y"], items: [{ id: 7 }] });
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "rule", exists: true } })).status, "pass");
  const missing = await run({ id: "j", type: "json", run: doc, expect: { path: "nope.deep", exists: true } });
  assert.equal(missing.status, "fail");
  assert.match(missing.detail, /is missing/);
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "nope", exists: false } })).status, "pass");
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "rule", contains: "Verifier PASS" } })).status, "pass");
  const miss = await run({ id: "j", type: "json", run: doc, expect: { path: "rule", contains: "nope" } });
  assert.equal(miss.status, "fail");
  assert.match(miss.detail, /does not contain/);
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "tags", contains: "y" } })).status, "pass", "array contains a matching element");
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "items", contains: { id: 7 } } })).status, "pass", "array contains a deep-equal object");
});

test("json check: gt/gte/lt/lte compare numerically with exact boundaries", async () => {
  const doc = j({ v: 5 });
  const at = async (op, bound) => (await run({ id: "j", type: "json", run: doc, expect: { path: "v", [op]: bound } })).status;
  assert.equal(await at("gt", 4), "pass");
  assert.equal(await at("gt", 5), "fail", "gt is strict at the boundary");
  assert.equal(await at("gte", 5), "pass", "gte includes the boundary");
  assert.equal(await at("lt", 6), "pass");
  assert.equal(await at("lt", 5), "fail", "lt is strict at the boundary");
  assert.equal(await at("lte", 5), "pass", "lte includes the boundary");
  const nonNum = await run({ id: "j", type: "json", run: j({ v: "abc" }), expect: { path: "v", gt: 1 } });
  assert.equal(nonNum.status, "fail", "a non-numeric value cannot satisfy a numeric comparison");
});

test("json check: nested array paths like results[0].id resolve", async () => {
  const doc = j({ results: [{ id: "x1", status: "PASS" }, { id: "x2", status: "FAIL" }] });
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "results[0].id", equals: "x1" } })).status, "pass");
  assert.equal((await run({ id: "j", type: "json", run: doc, expect: { path: "results[1].status", equals: "FAIL" } })).status, "pass");
  const bad = await run({ id: "j", type: "json", run: doc, expect: { path: "results[2].id", exists: true } });
  assert.equal(bad.status, "fail", "an out-of-range index is missing, not silently ignored");
  const arr = await run({ id: "j", type: "json", run: `node -e ${JSON.stringify('console.log(JSON.stringify([{ id: "a" }]))')}`, expect: { path: "0.id", equals: "a" } });
  assert.equal(arr.status, "pass", "a top-level array document resolves through numeric segments");
});

test("json check: a command printing non-JSON fails honestly instead of crashing the verifier", async () => {
  const bad = await run({ id: "j", type: "json", run: "echo 'not json at all'", expect: { path: "a", exists: true } });
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /not valid JSON/, "the failure must say the command must print JSON, not throw a parse error");
  const empty = await run({ id: "j", type: "json", run: "true", expect: { path: "a", exists: true } });
  assert.equal(empty.status, "fail");
  assert.match(empty.detail, /not valid JSON/);
  // reaching here at all proves the verifier survived both malformed documents
  const rep = await verifyContract({ checks: [{ id: "j", type: "json", timeout_s: 5, run: "echo x", expect: { path: "a", exists: true } }] }, dir);
  assert.equal(rep.verdict, "DONE_FAIL");
});

test("json check: missing timeout_s degrades to the contract default instead of crashing", async () => {
  // verifyContract is exported and called directly (evals, one-off scripts) with
  // hand-built checks. A missing timeout_s used to reach spawnSync as NaN and
  // throw ERR_OUT_OF_RANGE — no verdict at all. It must now run and decide.
  const ok = await run({ id: "j", type: "json", run: j({ a: 1 }), expect: { path: "a", equals: 1 }, timeout_s: undefined });
  assert.equal(ok.status, "pass", ok.detail);
  // wave-30: not a bare `true` — that is now a refused no-op; a real command
  // still exercises the same missing-timeout path.
  const cmd = await run({ id: "c", type: "command", run: "node -e \"process.exit(0)\"", timeout_s: undefined });
  assert.equal(cmd.status, "pass", "command checks share the same timeout path");
});

test("json check: malformed or missing expect.path fails closed instead of asserting the wrong node", async () => {
  // jsonGet silently skips a segment it cannot parse, so "a[-1].x" used to walk
  // the ROOT object and pass by accident. Shape errors must fail, never pass.
  const doc = j({ x: 1, a: { z: 2 } });
  const malformed = await run({ id: "j", type: "json", run: doc, expect: { path: "a[-1].x", exists: true } });
  assert.equal(malformed.status, "fail", "a malformed path must not resolve against the wrong node");
  assert.match(malformed.detail, /malformed/);
  const noPath = await run({ id: "j", type: "json", run: doc });
  assert.equal(noPath.status, "fail", "a json check with no expect.path proves nothing and must not pass vacuously");
  assert.match(noPath.detail, /requires expect\.path/);
});

test("normalize: json expect.path syntax and boolean exists are validated at approval time", () => {
  const errs = (expect) => normalize({ checks: [{ id: "j", type: "json", run: "x", expect }] }).errors.join(" | ");
  assert.match(errs({ path: "a[-1]", exists: true }), /malformed/, "negative index is not walkable");
  assert.match(errs({ path: "a..b", exists: true }), /malformed/, "empty segments are not walkable");
  assert.match(errs({ path: "results[0x]", equals: 1 }), /malformed/, "garbage index is not walkable");
  assert.match(errs({ path: "a", exists: "false" }), /boolean/, 'exists: "false" would read as true — reject it');
  const good = normalize({ checks: [{ id: "j", type: "json", run: "x", expect: { path: "summary.passed", gte: 21 } }] });
  assert.equal(good.ok, true, "well-formed contracts must still normalize cleanly");
  const indexed = normalize({ checks: [{ id: "j", type: "json", run: "x", expect: { path: "results[0].id", exists: false } }] });
  assert.equal(indexed.ok, true, "index chains and boolean exists normalize cleanly");
});
