// artifacts.test.mjs — per-check artifact semantics for failure rendering (ROADMAP D6).
// REAL PIN (was WAVE-8 PINS-PLANNED inline copy): everything below imports the real
// modules — artifactsOf from harness/done/contract.mjs, artifactLines/renderFailure/
// verifyContract from harness/done/verify.mjs. A failing check names files the agent
// must read next; the names survive normalize, ride on the result, and reach the
// blocked agent through renderFailure (present AND missing files both named).
// Pure logic + one temp project: node:test, node:assert, node:fs only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { normalize, artifactsOf } = await import("../harness/done/contract.mjs");
const { artifactLines, renderFailure, verifyContract } = await import("../harness/done/verify.mjs");

process.env.STEROIDS_DISABLE_BROWSER = "1"; // artifacts never touch a browser; kept for hermeticity

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-artifacts-"));

test("artifactsOf: string or list, non-paths dropped, absent is empty (real contract.mjs)", () => {
  assert.deepEqual(artifactsOf({ artifacts: "one.txt" }), ["one.txt"]);
  assert.deepEqual(artifactsOf({ artifacts: ["a.txt", "b.log"] }), ["a.txt", "b.log"]);
  assert.deepEqual(artifactsOf({ artifacts: ["ok.txt", 42, "", null, "also.txt"] }), ["ok.txt", "also.txt"]);
  assert.deepEqual(artifactsOf({}), []);
  assert.deepEqual(artifactsOf({ artifacts: null }), []);
  assert.deepEqual(artifactsOf(undefined), []);
});

test("normalize: artifacts validated at approval time and preserved on the check", () => {
  const ok = normalize({ checks: [{ id: "shot", run: "exit 1", artifacts: ["out/report.png", "out/log.txt"] }] });
  assert.equal(ok.ok, true, ok.errors.join(" | "));
  assert.deepEqual(ok.contract.checks[0].artifacts, ["out/report.png", "out/log.txt"]);
  assert.equal(normalize({ checks: [{ id: "s", run: "exit 1", artifacts: "single.txt" }] }).ok, true, "a bare string is legal");
  assert.match(normalize({ checks: [{ id: "s", run: "exit 1", artifacts: [""] }] }).errors.join(), /artifacts/);
  assert.match(normalize({ checks: [{ id: "s", run: "exit 1", artifacts: [42] }] }).errors.join(), /artifacts/);
  assert.match(normalize({ checks: [{ id: "s", run: "exit 1", artifacts: 7 }] }).errors.join(), /artifacts/);
});

test("artifactLines: present files read as `artifact:`, missing ones are named, not skipped", () => {
  const check = { id: "shot", artifacts: ["present.txt", "gone.png"] };
  assert.deepEqual(artifactLines(check, () => true), ["artifact: present.txt", "artifact: gone.png"]);
  assert.deepEqual(artifactLines(check, (p) => p === "present.txt"), ["artifact: present.txt", "missing artifact: gone.png"]);
  assert.deepEqual(artifactLines({ id: "a" }), [], "no artifacts field, no lines");
  assert.deepEqual(artifactLines({ id: "b", artifacts: [] }), []);
});

test("verifyContract: a failing check's result carries its artifacts (real verifier)", async () => {
  const report = await verifyContract({
    checks: [{ id: "vis", type: "command", timeout_s: 5, run: "exit 1", artifacts: ["out/report.png", "out/log.txt"] }],
  }, dir);
  assert.equal(report.verdict, "DONE_FAIL");
  assert.deepEqual(report.results[0].artifacts, ["out/report.png", "out/log.txt"]);
  // a check without artifacts carries no field at all
  const plain = await verifyContract({ checks: [{ id: "p", type: "command", timeout_s: 5, run: "exit 0" }] }, dir);
  assert.equal(plain.results[0].artifacts, undefined);
});

test("renderFailure: failing check's artifacts reach the agent, joined by id (real renderer)", () => {
  fs.writeFileSync(path.join(dir, "present.txt"), "evidence");
  const report = {
    root: dir,
    results: [
      { id: "bad", label: "bad", status: "fail", detail: "exited 1", artifacts: ["present.txt", "gone.png"] },
      { id: "ok", label: "ok", status: "pass", detail: "exited 0", artifacts: ["ok-evidence.txt"] },
    ],
  };
  const out = renderFailure(report, { goal: "g" });
  assert.match(out, /artifact: present\.txt/);
  assert.match(out, /missing artifact: gone\.png/, "a named artifact that does not exist must be reported, not silently skipped");
  assert.doesNotMatch(out, /ok-evidence\.txt/, "artifacts render only for the failing check");
  // checks param wins for id-joined resolution when the result itself has none
  const viaChecks = renderFailure(
    { root: dir, results: [{ id: "bad", label: "bad", status: "fail", detail: "exited 1" }] },
    { goal: "g", checks: [{ id: "bad", artifacts: ["present.txt"] }], exists: (p) => p === "present.txt" },
  );
  assert.match(viaChecks, /artifact: present\.txt/);
});

test("renderFailure: an injected exists() overrides the filesystem probe (real renderer)", () => {
  const out = renderFailure(
    { results: [{ id: "x", label: "x", status: "fail", detail: "exited 1", artifacts: ["a.txt", "b.txt"] }] },
    { goal: "g", exists: (p) => p === "a.txt" },
  );
  assert.match(out, /artifact: a\.txt/);
  assert.match(out, /missing artifact: b\.txt/);
});

test("end to end: a real failing run's renderFailure names the artifact relative to the project root", async () => {
  fs.writeFileSync(path.join(dir, "clue.txt"), "read me");
  const report = await verifyContract({
    checks: [{ id: "vis", type: "command", timeout_s: 5, run: "exit 1", artifacts: ["clue.txt", "never-made.log"] }],
  }, dir);
  const out = renderFailure(report, { goal: "g" }); // report.root resolves relative artifacts
  assert.match(out, /artifact: clue\.txt/);
  assert.match(out, /missing artifact: never-made\.log/);
});

test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });