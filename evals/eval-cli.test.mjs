// eval-cli.test.mjs — `run.mjs eval …` must execute real evidence or say
// unverifiable (exit 3). The old stubs printed "not yet wired" and exited 0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  EvaluationHarness,
  parseYamlSubset,
  parseEvalMatrixYaml,
  loadEvalMatrix,
  filterCases,
  filterEvalMatrix,
  parseEvalFilter,
  matchesEvalFilter,
  runEvalMatrix,
  renderLeaderboardTable,
  runCheckpointedEval,
} from "./harness-eval.mjs";
import {
  ABCChecklist,
  ABC_RUBRIC_ID,
  ABC_CURRENT_RUBRIC_VERSION,
  ABC_RUBRIC_VERSIONS,
} from "./abc-checklist.mjs";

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

// V6: `eval code --explain` prints which evidence moved the score and by how much.
test('eval code --explain prints per-check contributions and fails closed', () => {
  const good = tmpProject({ "steroids.contract.json": JSON.stringify({ goal: "g", checks: [{ id: "t", run: "true" }] }) });
  const ok = run(good, "code", "--explain");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /eval code explain: PASS \(2\/2 checks passed, score 1\.0000\/1\.0000\)/);
  assert.match(ok.stdout, /✓ \+0\.5000\s+contract-json-parses/);
  assert.match(ok.stdout, /✓ \+0\.5000\s+contract-normalizes/);

  const bad = tmpProject({ "steroids.contract.json": JSON.stringify({ checks: [{ id: "a" }] }) });
  const ko = run(bad, "code", "--explain");
  assert.equal(ko.status, 1, ko.stdout + ko.stderr);
  assert.match(ko.stdout, /eval code explain: FAIL \(1\/2 checks passed, score 0\.5000\/1\.0000\)/);
  assert.match(ko.stdout, /✗ \+0\.0000\s+contract-normalizes/);

  const none = run(tmpProject(), "code", "--explain");
  assert.equal(none.status, 3, "no contract must stay unverifiable even with --explain");
});

// V5: deterministic evidence checks run before any judge and skip the judge
// when checks already decide pass/fail.
test('cheap-first judging: deterministic checks decide before judge; judge skipped when decided', async () => {
  const dir = tmpProject();
  const node = process.execPath;
  const passCase = { id: "pass-v5", name: "pass", agentCommand: `${JSON.stringify(node)} -e "process.exit(0)"`, workdir: dir };
  const failCase = { id: "fail-v5", name: "fail", agentCommand: `${JSON.stringify(node)} -e "process.exit(1)"`, workdir: dir };

  const harness = new EvaluationHarness({ cheapFirst: true });
  let judgeCalls = 0;
  harness.setLLMJudge({ judge: async () => { judgeCalls++; return { ok: true, score: 1 }; } });

  const passResult = await harness.runCase(passCase, "v5");
  assert.equal(passResult.outcome, "pass");
  assert.equal(passResult.details.judgeSkipped, true);
  assert.equal(passResult.details.judgeSource, "deterministic-evidence");
  assert.equal(passResult.details.deterministicOutcome, "pass");
  assert.equal(passResult.details.llmJudge, undefined);

  const failResult = await harness.runCase(failCase, "v5");
  assert.equal(failResult.outcome, "fail");
  assert.equal(failResult.details.judgeSkipped, true);
  assert.equal(failResult.details.deterministicOutcome, "fail");
  assert.equal(judgeCalls, 0, "no judge call allowed once deterministic checks decide");

  // Inconclusive deterministic checks (no code evaluator verdict) fall through to the judge.
  const order = [];
  const harness2 = new EvaluationHarness({ cheapFirst: true });
  harness2.codeEvaluators.clear();
  harness2.registerCodeEvaluator("cheap-evidence", async () => {
    order.push("deterministic-check");
    return { name: "cheap-evidence", passed: false, inconclusive: true, message: "needs judge" };
  });
  harness2.setLLMJudge({
    judge: async () => {
      order.push("judge");
      return { ok: true, score: 0.9 };
    },
  });
  const inconclusive = await harness2.runCase(passCase, "v5");
  assert.deepEqual(order, ["deterministic-check", "judge"], "deterministic evidence must run before the judge");
  assert.equal(inconclusive.details.judgeSkipped, false);
  assert.equal(inconclusive.details.judgeSource, "judge");
  assert.equal(inconclusive.outcome, "pass");

  // A judge that fails closed (<0.7 or ok:false) cannot pass the case.
  harness2.setLLMJudge({ judge: async () => ({ ok: false, error: "unverifiable" }) });
  const failedClosed = await harness2.runCase(passCase, "v5");
  assert.equal(failedClosed.outcome, "fail");

  // forceJudge keeps an explicit judge requirement even with decisive checks.
  let forced = 0;
  const harness3 = new EvaluationHarness({ cheapFirst: true });
  harness3.setLLMJudge({ judge: async () => { forced++; return { ok: true, score: 0.8 }; } });
  const forcedResult = await harness3.runCase({ ...passCase, id: "forced-v5", forceJudge: true }, "v5");
  assert.equal(forced, 1);
  assert.equal(forcedResult.details.judgeSkipped, false);
});

// V3: abc-checklist items are versioned; old sessions pin the rubric they
// were scored with (version + hash) and cannot be silently rescored.
test('rubric versioning: ABC checklist versions items and pins old sessions', () => {
  assert.equal(ABC_CURRENT_RUBRIC_VERSION, "1.0.0");
  assert.equal(ABC_RUBRIC_ID, "abc-checklist");
  assert.deepEqual(Object.keys(ABC_RUBRIC_VERSIONS).sort(), ["0.9.0", "1.0.0"]);
  const current = ABCChecklist.currentRubric();
  const legacy = ABCChecklist.rubricFor("0.9.0");
  assert.equal(current.version, "1.0.0");
  assert.equal(current.items.length, 29);
  assert.equal(legacy.items.length, 26);
  assert.match(current.hash, /^[0-9a-f]{64}$/);
  assert.match(legacy.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(current.hash, legacy.hash);
  assert.ok(current.items.every((item) => item.since === "0.9.0" || item.since === "1.0.0"));
  assert.ok(current.items.some((item) => item.since === "1.0.0"));
  assert.ok(legacy.items.every((item) => item.since === "0.9.0"));
  assert.equal(legacy.items.some((item) => item.id === "O.g.2"), false);

  const oldSession = ABCChecklist.pinSession({ id: "ses_old_rubric" }, "0.9.0");
  assert.equal(oldSession.rubric.version, "0.9.0");
  assert.equal(oldSession.rubric.hash, legacy.hash);
  const profile = { semanticEquivalence: true, acknowledgesWeaknesses: true };
  const oldReport = ABCChecklist.runFullChecklist(profile, { session: oldSession });
  assert.equal(oldReport.rubric.version, "0.9.0");
  assert.equal(oldReport.rubric.hash, legacy.hash);
  assert.equal(oldReport.rubric.pinned, true);
  assert.equal(oldReport.totalChecks, 26);
  assert.equal(oldReport.passedChecks, 2);
  assert.equal(oldReport.outcomeValidity.total, 15);
  assert.equal(oldReport.reporting.total, 2);
  assert.ok(oldReport.details.every((d) => d.rubricVersion === "0.9.0"));
  assert.equal(oldReport.details.some((d) => d.id === "O.g.2"), false);

  const newSession = { id: "ses_new_rubric" };
  const newReport = ABCChecklist.runFullChecklist(profile, { session: newSession });
  assert.equal(newReport.rubric.version, "1.0.0");
  assert.equal(newReport.totalChecks, 29);
  assert.equal(newReport.outcomeValidity.total, 17);
  assert.equal(newReport.reporting.total, 3);
  assert.equal(newSession.rubric.version, "1.0.0");
  assert.equal(newSession.rubric.hash, current.hash);
  assert.equal(newReport.rubric.pinned, true);

  // Pinned sessions refuse rescoring with another rubric version or a tampered hash.
  assert.throws(() => ABCChecklist.runFullChecklist(profile, { session: oldSession, rubricVersion: "1.0.0" }), /pinned to rubric 0\.9\.0/);
  assert.throws(
    () => ABCChecklist.runFullChecklist(profile, { session: { id: "ses_bad", rubric: { ...oldSession.rubric, hash: "deadbeef" } } }),
    /pin hash mismatch/,
  );
  assert.throws(() => ABCChecklist.rubricFor("9.9.9"), /unknown rubric version/);
});

// V4: YAML subset parser + eval matrix runner (N scenarios x M agents -> leaderboard).
const MATRIX_YAML = `# matrix config
name: smoke-matrix
repeat: 1
scenarios:
  - id: write-done
    tags: [smoke, fs]
    prompt: |
      Create done.txt containing ok
    files:
      seed.txt: "seed"
    check: "test -f done.txt && test -f seed.txt"
  - id: needs-seed
    tags: [smoke]
    prompt: "Leave seed.txt in place"
    files:
      seed.txt: "seed"
    check: "test -f seed.txt"
agents:
  - id: good
    tags: [fast]
    command: "node -e \\"require('node:fs').writeFileSync('done.txt','ok')\\""
  - id: bad
    tags: [slow]
    command: "node -e \\"process.exit(0)\\""
`;

test('YAML subset parser handles maps, lists, inline values, comments and block scalars', () => {
  const doc = parseYamlSubset(MATRIX_YAML, "matrix.yaml");
  assert.equal(doc.name, "smoke-matrix");
  assert.equal(doc.repeat, 1);
  assert.deepEqual(doc.scenarios[0].tags, ["smoke", "fs"]);
  assert.match(doc.scenarios[0].prompt, /Create done\.txt containing ok/);
  assert.equal(doc.scenarios[0].files["seed.txt"], "seed");
  assert.equal(doc.agents[0].id, "good");
  assert.equal(doc.agents.length, 2);
  assert.deepEqual(parseYamlSubset("a: {x: 1, y: [true, null, 2.5]}"), { a: { x: 1, y: [true, null, 2.5] } });
  assert.throws(() => parseYamlSubset("a:\n\tb: 1"), /tabs are not allowed/);
  assert.throws(() => parseYamlSubset("a: 1\n   b: 2"), /unexpected indentation/);
});

test('eval matrix runner: N scenarios x M agents -> leaderboard table and JSON report', async () => {
  const dir = tmpProject();
  const matrix = parseEvalMatrixYaml(MATRIX_YAML, "matrix.yaml");
  assert.equal(matrix.name, "smoke-matrix");
  assert.equal(matrix.scenarios.length, 2);
  assert.equal(matrix.agents.length, 2);
  const report = await runEvalMatrix(matrix, { workRoot: path.join(dir, "work") });
  assert.equal(report.ok, true);
  assert.equal(report.scenarioCount, 2);
  assert.equal(report.agentCount, 2);
  assert.equal(report.totalRuns, 4);
  assert.equal(report.results.length, 4);
  assert.equal(report.leaderboard.length, 2);
  assert.equal(report.leaderboard[0].agent, "good");
  assert.equal(report.leaderboard[0].passed, 2);
  assert.equal(report.leaderboard[0].avgScore, 100);
  assert.equal(report.leaderboard[0].rank, 1);
  assert.equal(report.leaderboard[1].agent, "bad");
  assert.equal(report.leaderboard[1].passed, 1);
  assert.equal(report.leaderboard[1].avgScore, 50);
  assert.match(report.leaderboard[1].passRate.toString(), /^0\.5/);
  assert.ok(report.results.every((r) => r.judgeSkipped === true), "matrix runs are cheap-first");
  const table = renderLeaderboardTable(report);
  assert.match(table, /Eval matrix: smoke-matrix/);
  assert.match(table, /\| # \| Agent \| Runs \| Passed \| Pass rate \| Avg score \| Avg latency \|/);
  assert.match(table, /\| 1 \| good \| 2 \| 2 \| 100% \| 100\.0 \|/);
  assert.match(table, /\| 2 \| bad \| 2 \| 1 \| 50% \| 50\.0 \|/);

  // Same YAML via file load + matrix validation errors are fail-closed.
  fs.writeFileSync(path.join(dir, "matrix.yaml"), MATRIX_YAML);
  assert.equal(loadEvalMatrix(path.join(dir, "matrix.yaml")).name, "smoke-matrix");
  assert.throws(() => parseEvalMatrixYaml("name: x\nscenarios: []\nagents: []"), /scenarios must be a non-empty list/);
  assert.throws(() => parseEvalMatrixYaml("scenarios:\n  - id: a\nagents:\n  - id: b"), /requires a non-empty command/);
  assert.throws(() => parseEvalMatrixYaml("scenarios:\n  - id: a\n  - id: a\nagents:\n  - id: b\n    command: 'true'"), /duplicate scenario id/);
});

// B7: `eval run --filter` by id/tag (module side; CLI wiring reported separately).
test('eval filters: id/tag filtering for cases and matrix scenarios/agents', async () => {
  const cases = [
    { id: "alpha", tags: ["smoke", "fast"] },
    { id: "beta", metadata: { tags: ["slow"] } },
    { name: "gamma", tag: "smoke" },
  ];
  assert.deepEqual(filterCases(cases, "alpha").map((c) => c.id ?? c.name), ["alpha"]);
  assert.deepEqual(filterCases(cases, "tag:smoke").map((c) => c.id ?? c.name), ["alpha", "gamma"]);
  assert.deepEqual(filterCases(cases, "id:beta,tag:smoke").map((c) => c.id ?? c.name), ["alpha", "beta", "gamma"]);
  assert.deepEqual(filterCases(cases, "slow").map((c) => c.id ?? c.name), ["beta"]);
  assert.deepEqual(filterCases(cases, "missing"), []);
  assert.deepEqual(filterCases(cases, "").length, 3);
  assert.equal(matchesEvalFilter(cases[0], "fast"), true);
  assert.equal(matchesEvalFilter(cases[1], "fast"), false);
  assert.equal(parseEvalFilter("agent:good, tag:smoke").agentTokens.length, 1);

  const matrix = parseEvalMatrixYaml(MATRIX_YAML, "matrix.yaml");
  const byScenario = filterEvalMatrix(matrix, "scenario:write-done");
  assert.equal(byScenario.scenarios.length, 1);
  assert.equal(byScenario.scenarios[0].id, "write-done");
  assert.equal(byScenario.agents.length, 2);
  const byTag = filterEvalMatrix(matrix, "agent-tag:fast");
  assert.equal(byTag.agents.length, 1);
  assert.equal(byTag.agents[0].id, "good");
  assert.throws(() => filterEvalMatrix(matrix, "tag:no-such-tag"), /matched no scenarios/);
  assert.throws(() => filterEvalMatrix(matrix, "agent:no-such-agent"), /matched no agents/);

  const dir = tmpProject();
  const filteredReport = await runEvalMatrix(matrix, { filter: "tag:smoke", workRoot: path.join(dir, "f") });
  assert.equal(filteredReport.totalRuns, 4);
  const oneScenario = await runEvalMatrix(matrix, { filter: "agent:good,scenario:write-done", workRoot: path.join(dir, "g") });
  assert.equal(oneScenario.totalRuns, 1);
  assert.equal(oneScenario.results[0].agent, "good");
  assert.equal(oneScenario.results[0].scenario, "write-done");
  assert.equal(oneScenario.results[0].passed, true);
});

// G6: eval runs use graph checkpoints so a crashed run resumes without redoing work.
test('runCheckpointedEval resumes after a crash without re-running completed items', async () => {
  const dir = tmpProject();
  const stateDir = path.join(dir, "state");
  const sessionId = "ses_eval_crash";
  const items = [{ key: "a" }, { key: "b" }, { key: "c" }];
  const seen = [];
  await assert.rejects(
    runCheckpointedEval({
      items,
      stateDir,
      sessionId,
      runItem: async (item) => {
        seen.push(item.key);
        if (item.key === "b" && seen.length === 2) throw new Error("simulated crash");
        return `${item.key}-result`;
      },
    }),
    /simulated crash/,
  );
  assert.deepEqual(seen, ["a", "b"], "crash happened after item a was checkpointed");

  const resumedSeen = [];
  const resumed = await runCheckpointedEval({
    items,
    stateDir,
    sessionId,
    runItem: async (item) => {
      resumedSeen.push(item.key);
      return `${item.key}-result`;
    },
  });
  assert.equal(resumed.resumed, true);
  assert.ok(resumed.resumedFrom, "resume reports the checkpoint id it started from");
  assert.ok(resumed.checkpointId);
  assert.deepEqual(resumedSeen, ["b", "c"], "completed item a must not execute again");
  assert.deepEqual(resumed.results, ["a-result", "b-result", "c-result"]);
  assert.equal(resumed.completed, 3);

  // A changed work plan under the same session refuses to resume.
  await assert.rejects(
    runCheckpointedEval({
      items: [{ key: "a" }, { key: "x" }, { key: "c" }],
      stateDir,
      sessionId,
      runItem: async () => "x",
    }),
    /checkpoint plan mismatch/,
  );
});

test('matrix runner checkpoints through graph store and resumes a crashed matrix', async () => {
  const dir = tmpProject();
  const stateDir = path.join(dir, "state");
  const matrix = parseEvalMatrixYaml(MATRIX_YAML, "matrix.yaml");
  let calls = 0;
  const first = await runEvalMatrix(matrix, {
    workRoot: path.join(dir, "work1"),
    stateDir,
    sessionId: "ses_matrix_resume",
    onBeforeRun: async (item) => {
      calls++;
      if (item.key === "good::needs-seed::1") throw new Error("matrix crash");
    },
  }).catch((e) => e);
  assert.match(String(first?.message), /matrix crash/);
  assert.ok(calls >= 1);

  const resumeCalls = [];
  const second = await runEvalMatrix(matrix, {
    workRoot: path.join(dir, "work2"),
    stateDir,
    sessionId: "ses_matrix_resume",
    onBeforeRun: async (item) => { resumeCalls.push(item.key); },
  });
  assert.equal(second.checkpoint.resumed, true);
  assert.equal(second.totalRuns, 4);
  assert.equal(second.leaderboard[0].agent, "good");
  assert.equal(second.leaderboard[0].passed, 2);
  assert.equal(second.leaderboard[1].agent, "bad");
  assert.equal(second.leaderboard[1].passed, 1);
  // First item ("good::write-done::1") was checkpointed before the crash and
  // is not re-run on resume.
  assert.equal(resumeCalls.includes("good::write-done::1"), false);
  assert.ok(resumeCalls.length < 4);
});
