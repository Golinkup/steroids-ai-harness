// Score regression fixtures (ROADMAP V2): recorded (input -> score) pairs for
// the pure scoring functions in harness-score.mjs. The snapshot lives in
// score-fixtures.json; the drift gate fails when live scoring moves more than
// `tolerance` points away from a recorded score, so a scoring change cannot
// slip through unnoticed. Re-recording is deliberate: run
//   node evals/score-fixtures.mjs --bump --reason "what changed and why"
// which rewrites the snapshot and stamps version/bumpedAt/bumpReason. A
// snapshot at version > 1 without a bumpReason is rejected as invalid, so a
// bumped score always carries the intent that changed it.
// Pure logic, node: builtins only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreAgentMetrics, scoreEvidence, scoreSkills, parseTap, scoreSuite } from './harness-score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_FILE = path.join(HERE, 'score-fixtures.json');

// Every fixture scorer maps its input to a 0-100 integer, so one tolerance
// means the same thing for every case.
export const FIXTURE_SCORERS = {
  scoreEvidence: (input) => scoreEvidence(input),
  scoreAgentMetrics: (input) => scoreAgentMetrics(input),
  scoreSkillsPct: (input) => Math.round(scoreSkills(input) * 100),
  suiteMinimum: (input) => scoreSuite(parseTap(String(input?.tap ?? ''))).minimum,
};

// Shape validation, fail-closed: a fixture that cannot be trusted is an error,
// never a silent pass.
export function validateFixture(fixture) {
  const errors = [];
  if (!Number.isInteger(fixture?.version) || fixture.version < 1) errors.push('fixture.version must be a positive integer');
  if (!Number.isFinite(fixture?.tolerance) || fixture.tolerance < 0) errors.push('fixture.tolerance must be a number >= 0');
  if (!Array.isArray(fixture?.cases) || !fixture.cases.length) errors.push('fixture.cases must be a non-empty array');
  // A snapshot that changed without saying why is not a deliberate bump.
  if (fixture?.version > 1 && !String(fixture?.bumpReason || '').trim()) errors.push(`version ${fixture.version} has no bumpReason`);
  for (const [i, c] of (Array.isArray(fixture?.cases) ? fixture.cases : []).entries()) {
    if (!c?.id) errors.push(`cases[${i}].id is required`);
    if (!FIXTURE_SCORERS[c?.fn]) errors.push(`cases[${i}] (${c?.id ?? 'no id'}): unknown fn "${c?.fn}"`);
    if (!Number.isFinite(c?.score)) errors.push(`cases[${i}] (${c?.id ?? 'no id'}): score must be a number`);
  }
  return errors;
}

export function loadScoreFixtures(file = FIXTURE_FILE) {
  let fixture;
  try { fixture = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { fixture: null, errors: [`score fixtures unreadable (${file}): ${e.message}`] }; }
  return { fixture, errors: validateFixture(fixture) };
}

/**
 * Compare live scoring against the snapshot. Drift = |actual - expected|
 * greater than the fixture tolerance (">1 point" drift fails; exactly the
 * tolerance still passes). A scorer that throws is an error, fail-closed.
 */
export function checkScoreFixtures(fixture) {
  const errors = validateFixture(fixture);
  const drift = [];
  let checked = 0;
  if (!errors.length) {
    for (const c of fixture.cases) {
      let actual;
      try { actual = FIXTURE_SCORERS[c.fn](c.input); }
      catch (e) { errors.push(`${c.id}: scorer "${c.fn}" threw: ${e.message}`); continue; }
      checked += 1;
      const delta = actual - c.score;
      if (Math.abs(delta) > fixture.tolerance) {
        drift.push({ id: c.id, fn: c.fn, expected: c.score, actual, delta });
      }
    }
  }
  return { checked, drift, errors, ok: errors.length === 0 && drift.length === 0 };
}

/**
 * Deliberate re-record: rewrite every score from live scoring, bump the
 * version, and stamp when/why. Refuses an empty reason and an invalid fixture.
 */
export function bumpScoreFixtures(file = FIXTURE_FILE, reason = '') {
  const text = String(reason).trim();
  if (!text) throw new Error('bump requires a reason: a bumped snapshot must say what changed and why');
  const { fixture, errors } = loadScoreFixtures(file);
  if (errors.length) throw new Error(`cannot bump an invalid fixture: ${errors.join('; ')}`);
  const cases = fixture.cases.map((c) => ({ ...c, score: FIXTURE_SCORERS[c.fn](c.input) }));
  const next = { ...fixture, version: fixture.version + 1, bumpedAt: new Date().toISOString(), bumpReason: text, cases };
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// CLI: check mode is the CI gate (exit 1 on drift or invalid fixture);
// --bump --reason "..." re-records the snapshot deliberately.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--file');
  const file = fileIdx >= 0 && args[fileIdx + 1] ? args[fileIdx + 1] : FIXTURE_FILE;
  const reasonIdx = args.indexOf('--reason');
  const reason = reasonIdx >= 0 ? args[reasonIdx + 1] : '';
  if (args.includes('--bump')) {
    const next = bumpScoreFixtures(file, reason);
    console.log(`score fixtures bumped to version ${next.version}: ${next.bumpReason}`);
  } else {
    const { fixture, errors } = loadScoreFixtures(file);
    const report = fixture ? checkScoreFixtures(fixture) : { checked: 0, drift: [], errors, ok: false };
    for (const e of report.errors) console.error(`FIXTURE ERROR: ${e}`);
    for (const d of report.drift) {
      console.error(`DRIFT: ${d.id} (${d.fn}) recorded ${d.expected}, live ${d.actual} (delta ${d.delta > 0 ? '+' : ''}${d.delta})`);
    }
    if (!report.ok) {
      console.error('score fixtures: scoring drifted from the snapshot. If the change is deliberate, re-record with:');
      console.error('  node evals/score-fixtures.mjs --bump --reason "what changed and why"');
      process.exit(1);
    }
    console.log(`score fixtures: ${report.checked} case(s) within tolerance ${fixture.tolerance} (version ${fixture.version})`);
  }
}