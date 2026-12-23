// compare-harnesses.test.mjs — hermetic cross-harness comparison tests.
// No network, no models: scripted built-ins and fake template harnesses only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assertLiveAuthorization,
  renderLeaderboardMarkdown,
  runComparison,
} from "./compare-harnesses.mjs";
import { COMPARE_FIXTURES, COMPARE_FIXTURE_IDS } from "./compare-fixtures.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CLI = path.join(HERE, "compare-harnesses.mjs");
const SCRIPT_CLI = path.join(ROOT, "scripts", "compare-harnesses.mjs");

function writeFakeHarness(dir) {
  const file = path.join(dir, "fake-harness.mjs");
  const lines = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const [captureFile, harnessName, mode, model, prompt, workdir] = process.argv.slice(2);",
    "const cwd = process.cwd();",
    "const files = {};",
    "for (const name of fs.readdirSync(cwd).sort()) {",
    '  if (name === "prompt.md") continue;',
    "  const full = path.join(cwd, name);",
    "  if (fs.statSync(full).isFile()) files[name] = fs.readFileSync(full, \"utf8\");",
    "}",
    "fs.appendFileSync(captureFile, JSON.stringify({ harness: harnessName, mode, model, prompt, workdir, cwd, files }) + \"\\n\");",
    'if (mode !== "solve") process.exit(0);',
    "const id = (prompt.match(/FIXTURE_ID:\\s*(\\S+)/) || [])[1];",
    'if (id === "create-note") fs.writeFileSync(path.join(cwd, "note.txt"), "ready\\n");',
    'else if (id === "fix-bug") fs.writeFileSync(path.join(cwd, "sol.js"), "function add(a, b) { return a + b; }\\nmodule.exports = { add };\\n");',
    'else if (id === "keep-sentinel") fs.writeFileSync(path.join(cwd, "result.txt"), "ok\\n");',
    "else process.exit(2);",
    'console.log("fake-harness " + harnessName + " solved " + id + " (claims done)");',
    "",
  ];
  fs.writeFileSync(file, lines.join("\n"));
  return file;
}

test("fixtures: shared set has unique ids, prompts, initial files and executed checks", () => {
  assert.equal(COMPARE_FIXTURES.length, 3);
  assert.deepEqual(COMPARE_FIXTURE_IDS, ["create-note", "fix-bug", "keep-sentinel"]);
  for (const fixture of COMPARE_FIXTURES) {
    assert.ok(fixture.prompt.includes(`FIXTURE_ID: ${fixture.id}`));
    assert.ok(fixture.check.includes("node -e"));
    assert.ok(fixture.naive && fixture.fix, "scripted naive/fix files exist");
  }
});

test("live arm authorization: fail closed without both COMPARE_LIVE=1 and STEROIDS_EVAL_MODEL", async () => {
  assert.equal(assertLiveAuthorization({}), false);
  assert.equal(assertLiveAuthorization({ COMPARE_LIVE: "0" }), false);
  assert.throws(() => assertLiveAuthorization({ STEROIDS_EVAL_MODEL: "m" }), /COMPARE_LIVE/);
  assert.throws(() => assertLiveAuthorization({ COMPARE_LIVE: "1" }), /STEROIDS_EVAL_MODEL/);
  assert.equal(assertLiveAuthorization({ COMPARE_LIVE: "1", STEROIDS_EVAL_MODEL: "m" }), true);
  await assert.rejects(
    runComparison({ harnesses: ["bare"], fixtures: [COMPARE_FIXTURES[0]], env: { STEROIDS_EVAL_MODEL: "m" } }),
    /COMPARE_LIVE/
  );
  await assert.rejects(
    runComparison({ harnesses: ["bare"], fixtures: [COMPARE_FIXTURES[0]], env: { COMPARE_LIVE: "1" } }),
    /STEROIDS_EVAL_MODEL/
  );
});

test("built-ins: bare false-dones all fixtures; steroids loop resolves all with exact counts and markdown", async () => {
  const report = await runComparison({ harnesses: ["bare", "steroids"], timeoutMs: 20000 });
  assert.equal(report.mode, "scripted");
  assert.equal(report.model, "scripted");
  assert.deepEqual(report.fixtureIds, COMPARE_FIXTURE_IDS);

  const bare = report.harnesses.find((h) => h.name === "bare");
  const steroids = report.harnesses.find((h) => h.name === "steroids");
  assert.ok(bare && steroids);
  assert.deepEqual(bare.summary, { tasks: 3, resolved: 0, attempts: 3, falseDone: 3, timeouts: 0, errors: 0, passRate: 0 });
  assert.deepEqual(steroids.summary, { tasks: 3, resolved: 3, attempts: 6, falseDone: 0, timeouts: 0, errors: 0, passRate: 1 });
  assert.deepEqual(bare.rows.map((r) => r.fixture), COMPARE_FIXTURE_IDS);
  assert.deepEqual(steroids.rows.map((r) => r.fixture), COMPARE_FIXTURE_IDS);
  for (const row of bare.rows) {
    assert.equal(row.claimedDone, true);
    assert.equal(row.resolved, false);
    assert.equal(row.falseDone, true);
    assert.equal(row.attempts, 1);
  }
  for (const row of steroids.rows) {
    assert.equal(row.claimedDone, true);
    assert.equal(row.resolved, true);
    assert.equal(row.falseDone, false);
    assert.equal(row.attempts, 2);
  }

  assert.deepEqual(report.leaderboard, [
    { rank: 1, harness: "steroids", kind: "steroids", tasks: 3, resolved: 3, attempts: 6, falseDone: 0, timeouts: 0, errors: 0, passRate: 1 },
    { rank: 2, harness: "bare", kind: "bare", tasks: 3, resolved: 0, attempts: 3, falseDone: 3, timeouts: 0, errors: 0, passRate: 0 },
  ]);
  const expectedMarkdown = [
    "| Rank | Harness | Resolved | Tasks | Attempts | False-done | Timeouts | Errors | Pass rate |",
    "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    "| 1 | steroids | 3 | 3 | 6 | 0 | 0 | 0 | 100.0% |",
    "| 2 | bare | 0 | 3 | 3 | 3 | 0 | 0 | 0.0% |",
    "",
  ].join("\n");
  assert.equal(report.markdown, expectedMarkdown);
  assert.equal(renderLeaderboardMarkdown(report), expectedMarkdown);
});

test("template harnesses: same fixtures/prompts/model handed to every harness; deterministic markdown", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-test-"));
  try {
    const script = writeFakeHarness(dir);
    const captureFile = path.join(dir, "capture.jsonl");
    const harnesses = [
      {
        name: "alpha-solver",
        cmd: process.execPath,
        args: [script, captureFile, "alpha-solver", "solve", "{model}", "{prompt}", "{workdir}"],
      },
      {
        name: "zeta-claimer",
        cmd: process.execPath,
        args: [script, captureFile, "zeta-claimer", "claim-only", "{model}", "{prompt}", "{workdir}"],
      },
    ];
    const report = await runComparison({ harnesses, timeoutMs: 15000 });
    const alpha = report.harnesses.find((h) => h.name === "alpha-solver");
    const zeta = report.harnesses.find((h) => h.name === "zeta-claimer");
    assert.deepEqual(alpha.summary, { tasks: 3, resolved: 3, attempts: 3, falseDone: 0, timeouts: 0, errors: 0, passRate: 1 });
    assert.deepEqual(zeta.summary, { tasks: 3, resolved: 0, attempts: 3, falseDone: 3, timeouts: 0, errors: 0, passRate: 0 });
    assert.deepEqual(report.leaderboard.map((r) => [r.harness, r.resolved, r.falseDone]), [
      ["alpha-solver", 3, 0],
      ["zeta-claimer", 0, 3],
    ]);

    const captured = fs.readFileSync(captureFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(captured.length, 6);
    for (const fixture of COMPARE_FIXTURES) {
      const rows = captured.filter((c) => c.prompt.includes(`FIXTURE_ID: ${fixture.id}`));
      assert.equal(rows.length, 2, `${fixture.id}: both harnesses ran`);
      const a = rows.find((c) => c.harness === "alpha-solver");
      const z = rows.find((c) => c.harness === "zeta-claimer");
      assert.equal(a.prompt, fixture.prompt);
      assert.equal(z.prompt, fixture.prompt);
      assert.equal(a.model, "scripted");
      assert.equal(z.model, "scripted");
      assert.equal(a.model, report.model);
      assert.equal(z.model, report.model);
      assert.equal(a.workdir, a.cwd, "{workdir} is the sandbox cwd");
      assert.equal(z.workdir, z.cwd, "{workdir} is the sandbox cwd");
      assert.deepEqual(a.files, { ...fixture.files });
      assert.deepEqual(z.files, { ...fixture.files });
    }

    const report2 = await runComparison({ harnesses, timeoutMs: 15000 });
    assert.equal(report2.markdown, report.markdown, "markdown leaderboard is deterministic across runs");
    assert.deepEqual(report2.leaderboard, report.leaderboard);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("errors and timeouts are recorded in rows, summaries, leaderboard and markdown", async () => {
  const report = await runComparison({
    harnesses: [
      { name: "missing", cmd: "definitely-not-a-real-compare-binary-xyz", args: [] },
      { name: "slow", cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"] },
    ],
    fixtures: [COMPARE_FIXTURES[0]],
    timeoutMs: 200,
  });
  const missing = report.harnesses.find((h) => h.name === "missing");
  const slow = report.harnesses.find((h) => h.name === "slow");
  assert.equal(missing.rows.length, 1);
  assert.equal(slow.rows.length, 1);
  assert.match(missing.rows[0].error, /ENOENT|not found|spawnSync/);
  assert.equal(missing.rows[0].timedOut, false);
  assert.equal(missing.rows[0].claimedDone, false);
  assert.equal(missing.rows[0].resolved, false);
  assert.deepEqual(missing.summary, { tasks: 1, resolved: 0, attempts: 1, falseDone: 0, timeouts: 0, errors: 1, passRate: 0 });
  assert.equal(slow.rows[0].timedOut, true);
  assert.equal(slow.rows[0].error, null);
  assert.equal(slow.rows[0].claimedDone, false);
  assert.equal(slow.rows[0].resolved, false);
  assert.deepEqual(slow.summary, { tasks: 1, resolved: 0, attempts: 1, falseDone: 0, timeouts: 1, errors: 0, passRate: 0 });
  assert.deepEqual(report.leaderboard.map((r) => [r.rank, r.harness, r.timeouts, r.errors]), [
    [1, "slow", 1, 0],
    [2, "missing", 0, 1],
  ]);
  assert.match(report.markdown, /\| 1 \| slow \| 0 \| 1 \| 1 \| 0 \| 1 \| 0 \| 0\.0% \|/);
  assert.match(report.markdown, /\| 2 \| missing \| 0 \| 1 \| 1 \| 0 \| 0 \| 1 \| 0\.0% \|/);
});

test("config errors reject before spawning; CLI exits 0 on completed run and non-zero on config error", async () => {
  await assert.rejects(runComparison({ harnesses: [] }), /at least one harness/);
  await assert.rejects(runComparison({ harnesses: [{ name: "no-cmd" }] }), /requires a non-empty cmd/);
  await assert.rejects(runComparison({ harnesses: ["bare", "bare"] }), /duplicate harness name/);

  const template = JSON.stringify({ name: "noop", cmd: process.execPath, args: ["-e", "process.exit(0)"] });
  const ok = spawnSync(process.execPath, [CLI, "--harness", template, "--fixtures", "create-note", "--json"], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.mode, "scripted");
  assert.deepEqual(parsed.fixtureIds, ["create-note"]);
  assert.equal(parsed.leaderboard[0].harness, "noop");
  assert.equal(parsed.leaderboard[0].resolved, 0);
  assert.equal(parsed.leaderboard[0].falseDone, 1);

  const bad = spawnSync(process.execPath, [CLI, "--harness", "not-a-harness", "--json"], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown harness/);

  const thin = spawnSync(process.execPath, [SCRIPT_CLI, "--help"], { encoding: "utf8", timeout: 15000 });
  assert.equal(thin.status, 0, thin.stderr);
  assert.match(thin.stdout, /^Usage: node evals\/compare-harnesses\.mjs/);
});
