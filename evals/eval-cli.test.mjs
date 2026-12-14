// eval-cli.test.mjs — `run.mjs eval …` must execute real evidence or say
// unverifiable (exit 3). The old stubs printed "not yet wired" and exited 0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "run.mjs");
const run = (cwd, ...args) => spawnSync(process.execPath, [RUN, "eval", ...args], { cwd, encoding: "utf8", timeout: 60000 });
function tmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-cli-"));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  return dir;
}

test("eval abc: no profile = no evidence = fail; partial profile counts only evidenced checks", () => {
  const empty = run(tmpProject(), "abc");
  assert.equal(empty.status, 1, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /ABC checklist: 0\/29 passed/);

  const dir = tmpProject({ "profile.json": JSON.stringify({ semanticEquivalence: true, acknowledgesWeaknesses: true }) });
  const r = run(dir, "abc", "--benchmark", "profile.json");
  assert.equal(r.status, 1, "partial evidence cannot pass the full checklist");
  assert.match(r.stdout, /ABC checklist: 2\/29 passed/);
  assert.match(r.stdout, /outcome validity 1\/17/);
  assert.match(r.stdout, /reporting 1\/3/);
});

test("eval code: valid contract passes, invalid contract fails, missing contract is unverifiable", () => {
  const good = tmpProject({ "steroids.contract.json": JSON.stringify({ goal: "g", checks: [{ id: "t", run: "true" }] }) });
  const ok = run(good, "code");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /eval code: PASS \(2\/2\)/);

  const bad = tmpProject({ "steroids.contract.json": JSON.stringify({ checks: [{ id: "a" }] }) });
  const ko = run(bad, "code");
  assert.equal(ko.status, 1, ko.stdout + ko.stderr);
  assert.match(ko.stdout, /contract-normalizes/);

  const none = run(tmpProject(), "code");
  assert.equal(none.status, 3, "no contract anywhere must not read as pass");
});

test("eval llm-judge/agent-judge/run: honest exit 3, never silent success", () => {
  const dir = tmpProject();
  for (const sub of ["llm-judge", "agent-judge"]) {
    const r = run(dir, sub);
    assert.equal(r.status, 3, `${sub} must exit 3`);
    assert.match(r.stderr, /unverifiable/i);
  }
  const r = run(dir, "run", "--baseline", "--candidate");
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /current vs modified/, "flag values must not swallow the next flag");
});

test("eval run --suite pilot: measured weak-executor pilot meets pre-registered criteria", () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const r = spawnSync(process.execPath, [RUN, "eval", "run", "--suite", "pilot", "--json"], {
    cwd: repo, encoding: "utf8", timeout: 180000,
    env: { ...process.env, STEROIDS_PILOT_VEGA: "0" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pilot = JSON.parse(r.stdout);
  assert.ok(pilot.summary.loopPassed >= 5, JSON.stringify(pilot.summary));
  assert.ok(pilot.summary.aloneFalseDone >= 4, JSON.stringify(pilot.summary));
  assert.equal(pilot.summary.loopFalseDone, 0);
  assert.equal(pilot.criteria.passed, true);
});

test("eval agent-judge --results: executed-evidence judge scores pilot arms", () => {
  const dir = tmpProject({
    "judge.json": JSON.stringify({ results: [
      { task: "x", alone: { passed: false, claimedDone: true, falseDone: true }, loop: { passed: true, claimedDone: true, falseDone: false } },
      { task: "y", alone: { passed: true, claimedDone: true, falseDone: false }, loop: { passed: true, claimedDone: true, falseDone: false } },
    ] }),
  });
  const r = run(dir, "agent-judge", "--results", "judge.json");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /3\/4 verdicts agree/);
  assert.match(r.stdout, /loop arms agree: ALL/);
  const bad = run(dir, "agent-judge", "--results", "missing.json");
  assert.equal(bad.status, 3, "unreadable results must not read as pass");
});
