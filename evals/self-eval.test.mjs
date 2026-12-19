// self-eval.test.mjs — ROADMAP Z1: the harness grades its own enforcement.
// Acceptance: (a) a fixture ledger yields the correct block-accuracy figure,
// (b) two timestamps yield a delta over time, (c) a run is provably
// read-only (sha256+mtime snapshots unchanged). Fixtures live in temp dirs
// only; the real ledgers under $HOME are never touched by this suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  selfEval, verdictsOf, blockAccuracy, accuracyDelta,
  snapshotSources, defaultSources, renderSelfEval,
} from "../harness/self-eval.mjs";

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `steroids-self-eval-${name}-`));
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

const completionRows = () => [
  { ts: "2026-12-01T00:00:00.000Z", taskId: "t-a", score: 40, threshold: 90, complete: false }, // backed block
  { ts: "2026-12-01T06:00:00.000Z", taskId: "t-a2", score: 0, threshold: 90, complete: false }, // backed block
  { ts: "2026-12-02T00:00:00.000Z", taskId: "t-b", score: 95, threshold: 90, complete: false }, // FALSE block: score already above gate
  { ts: "2026-12-03T00:00:00.000Z", taskId: "t-c", score: 91, threshold: 90, complete: true }, // pass: not a block
  { ts: "2026-12-04T00:00:00.000Z", taskId: "t-d", score: "n/a", threshold: 90, complete: false }, // unjudgeable
  { ts: "2026-12-05T00:00:00.000Z", taskId: "t-e", source: "worker-heartbeat" }, // not a verdict row
];

const doneRows = () => [
  { ts: "2026-12-01T12:00:00.000Z", kind: "stop", verdict: "DONE_FAIL", failing: ["claude-version"], blocks: 1 }, // backed: names the check
  { ts: "2026-12-06T12:00:00.000Z", kind: "verify", verdict: "DONE_FAIL", failing: [] }, // FALSE block: names nothing
  { ts: "2026-12-07T12:00:00.000Z", kind: "verify", verdict: "DONE_PASS", failing: [] }, // pass
];

const gateFailRows = () => [
  { ts: "2026-12-08T00:00:00.000Z", kind: "gate", label: "LOCAL_FAIL", reason: "task t1 0/90 below threshold", taskId: "t1", score: 0, threshold: 90 },
];

test("verdict normalization per ledger kind", () => {
  const comp = verdictsOf(completionRows(), "completion");
  assert.equal(comp.length, 5, "the heartbeat row is not a verdict row");
  const blocked = comp.filter((v) => v.blocked);
  assert.equal(blocked.length, 4);
  assert.equal(blocked.filter((v) => v.corroborated === true).length, 2);
  assert.equal(blocked.filter((v) => v.corroborated === false).length, 1);
  assert.equal(blocked.filter((v) => v.corroborated === null).length, 1);
  assert.equal(comp.find((v) => v.taskId === "t-c").corroborated, null, "pass rows are never judged");

  assert.deepEqual(
    verdictsOf(doneRows(), "done").map((v) => [v.blocked, v.corroborated]),
    [[true, true], [true, false], [false, null]],
  );
  assert.deepEqual(verdictsOf(gateFailRows(), "gate-fails").map((v) => [v.blocked, v.corroborated]), [[true, true]]);
  assert.throws(() => verdictsOf([], "bogus"), /unknown ledger source/);
});

test("(a) a fixture ledger yields the correct block-accuracy figure", () => {
  const dir = tmp("fixture");
  const files = {
    completion: path.join(dir, "completion.jsonl"),
    done: path.join(dir, "ledger.jsonl"),
    "gate-fails": path.join(dir, "gate-fails.jsonl"),
  };
  fs.writeFileSync(files.completion, jsonl(completionRows()));
  fs.writeFileSync(files.done, jsonl(doneRows()));
  fs.writeFileSync(files["gate-fails"], jsonl(gateFailRows()));
  const sources = Object.entries(files).map(([name, file]) => ({ name, file }));

  const report = selfEval({ sources });
  const byName = Object.fromEntries(report.sources.map((s) => [s.name, s]));

  // completion: 4 blocked rows — 3 judgeable (2 backed, 1 false), 1 unjudgeable
  assert.equal(byName.completion.blocks, 4);
  assert.equal(byName.completion.judged, 3);
  assert.equal(byName.completion.correct, 2);
  assert.equal(byName.completion.falseBlocks, 1);
  assert.equal(byName.completion.unjudged, 1);
  assert.equal(byName.completion.accuracy, 2 / 3);

  // done: 2 DONE_FAIL rows, both judgeable — 1 backed, 1 false
  assert.equal(byName.done.blocks, 2);
  assert.equal(byName.done.judged, 2);
  assert.equal(byName.done.accuracy, 0.5);

  // gate-fails: 1 backed block
  assert.equal(byName["gate-fails"].blocks, 1);
  assert.equal(byName["gate-fails"].accuracy, 1);

  // pooled: 4 of 6 judgeable blocked verdicts are evidence-backed
  assert.equal(report.blockAccuracy.blocks, 7);
  assert.equal(report.blockAccuracy.judged, 6);
  assert.equal(report.blockAccuracy.correct, 4);
  assert.equal(report.blockAccuracy.accuracy, 4 / 6);
  assert.equal(report.asOf, "2026-12-08T00:00:00.000Z", "asOf is the newest ledger timestamp");

  // deterministic: same bytes in, byte-identical report out
  assert.deepEqual(selfEval({ sources }), report);
});

test("(b) two timestamps yield a delta over time", () => {
  const verdicts = verdictsOf([
    { ts: "2026-12-01T00:00:00.000Z", taskId: "a", score: 40, threshold: 90, complete: false }, // backed
    { ts: "2026-12-05T00:00:00.000Z", taskId: "b", score: 95, threshold: 90, complete: false }, // false block arrives
    { ts: "2026-12-06T00:00:00.000Z", taskId: "c", score: 80, threshold: 90, complete: false }, // backed
  ], "completion");

  const d = accuracyDelta(verdicts, "2026-12-03T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
  assert.equal(d.from.accuracy, 1, "only the backed block existed at the first cutoff");
  assert.equal(d.from.judged, 1);
  assert.equal(d.to.accuracy, 2 / 3, "the false block dragged accuracy down by the second cutoff");
  assert.equal(d.to.judged, 3);
  assert.ok(d.delta < 0);
  assert.ok(Math.abs(d.delta - (d.to.accuracy - d.from.accuracy)) < 1e-12);

  // cutoffs with nothing judgeable yield null, never a fabricated figure
  const empty = accuracyDelta(verdicts, "2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z");
  assert.equal(empty.from.accuracy, null);
  assert.equal(empty.delta, null);
  assert.equal(blockAccuracy([]).accuracy, null);
});

test("(c) a full run is provably read-only: sha256+mtime snapshots unchanged", () => {
  const dir = tmp("readonly");
  const files = {
    completion: path.join(dir, "completion.jsonl"),
    done: path.join(dir, "ledger.jsonl"),
    "gate-fails": path.join(dir, "gate-fails.jsonl"),
  };
  fs.writeFileSync(files.completion, jsonl(completionRows()));
  fs.writeFileSync(files.done, jsonl(doneRows()));
  fs.writeFileSync(files["gate-fails"], jsonl(gateFailRows()));
  const sources = Object.entries(files).map(([name, file]) => ({ name, file }));

  const before = snapshotSources(sources);
  assert.equal(before.completion.exists, true);
  assert.match(before.completion.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(before.completion.mtimeMs));

  const report = selfEval({ sources });
  assert.ok(report.blockAccuracy.judged > 0, "the run actually judged verdicts");

  assert.deepEqual(snapshotSources(sources), before, "every sha256, mtime and size is untouched");
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    ["completion.jsonl", "gate-fails.jsonl", "ledger.jsonl"],
    "the run created no sidecar files",
  );
});

test("self-eval.mjs itself has no path to mutate anything", () => {
  const src = fs.readFileSync(new URL("../harness/self-eval.mjs", import.meta.url), "utf8");
  const fsImports = [...src.matchAll(/import\s*\{([^}]+)\}\s*from\s*"node:fs"/g)]
    .flatMap((m) => m[1].split(",").map((s) => s.trim()).filter(Boolean));
  assert.ok(fsImports.length > 0, "expected node:fs imports to check");
  for (const name of fsImports) {
    assert.ok(["readFileSync", "existsSync", "statSync"].includes(name), `non-read-only fs import: ${name}`);
  }
  for (const token of ["writeFile", "appendFile", "createWriteStream", "mkdir", "rmSync", "unlink", "rename", "copyFile", "truncate", "openSync"]) {
    assert.ok(!src.includes(token), `self-eval.mjs mentions ${token}`);
  }
});

test("missing ledgers contribute nothing and never throw", () => {
  const dir = tmp("missing");
  const report = selfEval({ sources: [{ name: "completion", file: path.join(dir, "nope.jsonl") }] });
  assert.equal(report.blockAccuracy.blocks, 0);
  assert.equal(report.blockAccuracy.accuracy, null);
  assert.equal(report.asOf, null);
  assert.equal(renderSelfEval(report), null);
});

test("renderSelfEval emits a lessons-shaped block for context", () => {
  const dir = tmp("render");
  const file = path.join(dir, "completion.jsonl");
  fs.writeFileSync(file, jsonl(completionRows()));
  const text = renderSelfEval(selfEval({ sources: [{ name: "completion", file }] }));
  assert.match(text, /HARNESS SELF-EVAL/);
  assert.match(text, /combined: 2\/3 blocked verdict\(s\) evidence-backed → 66\.7%/);
  assert.match(text, /completion: 2\/3 backed/);
  assert.match(text, /as-of 2026-12-05T00:00:00\.000Z/);
});

test("default sources point at the three ledgers", () => {
  const sources = defaultSources("/home/fake");
  assert.deepEqual(sources.map((s) => s.name), ["completion", "done", "gate-fails"]);
  assert.ok(sources[0].file.endsWith(path.join(".harness-completion.jsonl")));
  assert.ok(sources[1].file.endsWith(path.join(".steroids", "ledger.jsonl")));
  assert.ok(sources[2].file.endsWith("gate-fails.jsonl"));
});