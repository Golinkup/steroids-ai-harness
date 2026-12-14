// vega-calibration.test.mjs — calibration replay must measure Vega honestly:
// labels come from deterministicAction on the same packet, gating reuses
// production acceptVegaChoice, packets carry no goal text, and the widening
// verdict defaults to HOLD unless every bar is met. No live Vega needed here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packetText, deterministicAction } from '../harness/core/orchestrator-core.mjs';
import {
  scenarioPackets, packetFromCheckResults, scoreRow, summarizeCalibration, calibrationVerdict,
} from '../harness/core/calibration-core.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const item = {
  id: 'queue-42', status: 'done', threshold: 100,
  goal: 'SECRET GOAL TEXT token=supersecret123 must never reach Vega',
  checks: ['cmd: node --test evals/x.test.mjs', 'cmd: grep -q foo src/a.mjs', 'capture evidence screenshots'],
};

test('scenarioPackets: labels are deterministicAction(packet), by scenario', () => {
  const rows = scenarioPackets(item);
  const by = Object.fromEntries(rows.map((r) => [r.scenario, r]));
  assert.equal(by['first-failure'].label, 'continue-fix');
  assert.equal(by['repeated-failure'].label, 'change-strategy');
  assert.equal(by['waiting-human'].label, 'escalate-human');
  assert.equal(by['budget-exhausted'].label, 'escalate-human');
  for (const r of rows) assert.equal(r.label, deterministicAction(r.packet));
  assert.equal(by['first-failure'].productionAsk, true);
  assert.equal(by['waiting-human'].productionAsk, false, 'production short-circuits waiting before Vega');
  assert.equal(by['budget-exhausted'].productionAsk, false);
});

test('scenarioPackets: no goal text, no secrets, real check names kept', () => {
  for (const r of scenarioPackets(item)) {
    const text = packetText(r.packet);
    assert.ok(!text.includes('SECRET GOAL'), `${r.scenario} leaks goal`);
    assert.ok(!text.includes('supersecret123'), `${r.scenario} leaks secret`);
  }
  const first = scenarioPackets(item).find((r) => r.scenario === 'first-failure');
  assert.ok(first.packet.failingNames[0].includes('evals/x.test.mjs'), 'real past check name reaches packet');
});

test('scenarioPackets: waiting-human only when prose checks exist; empty checks -> none', () => {
  const cmdOnly = { id: 'q1', checks: ['cmd: true'] };
  assert.ok(!scenarioPackets(cmdOnly).some((r) => r.scenario === 'waiting-human'));
  assert.deepEqual(scenarioPackets({ id: 'q', checks: [] }), []);
  assert.deepEqual(scenarioPackets({ id: 'q' }), []);
});

test('packetFromCheckResults: all-pass -> null; failures -> live-failing packet', () => {
  assert.equal(packetFromCheckResults(item, [{ name: 'cmd: a', exitCode: 0 }]), null);
  const live = packetFromCheckResults(item, [
    { name: 'cmd: a', exitCode: 0 }, { name: 'cmd: b', exitCode: 1 }, { name: 'cmd: c', exitCode: 2 },
  ]);
  assert.equal(live.scenario, 'live-failing');
  assert.equal(live.packet.failingCount, 2);
  assert.equal(live.packet.passed, 1);
  assert.equal(live.packet.total, 3);
  assert.equal(live.label, 'continue-fix');
});

const first = () => scenarioPackets(item).find((r) => r.scenario === 'first-failure');
const agree = { choice: 'A', confidence: 0.7, route: 'auto', abstain: false, unbound: false, predictionSet: ['A'] };

test('scoreRow: accepted singleton agreeing with label scores agree everywhere', () => {
  const s = first();
  const r = scoreRow({ packet: s.packet, label: s.label, raw: agree, scenario: s.scenario, productionAsk: true });
  assert.equal(r.accepted, true);
  assert.equal(r.rawAction, 'continue-fix');
  assert.equal(r.rawAgree, true);
  assert.equal(r.acceptedAgree, true);
  assert.equal(r.finalAction, 'continue-fix');
});

test('scoreRow: abstain/review rejected -> deterministic final action, raw still recorded', () => {
  const s = first();
  const r = scoreRow({ packet: s.packet, label: s.label, scenario: s.scenario,
    raw: { choice: 'B', confidence: 0.477, route: 'review', abstain: true, predictionSet: ['B', 'A', 'C'] } });
  assert.equal(r.accepted, false);
  assert.equal(r.why, 'abstain');
  assert.equal(r.rawAction, 'change-strategy', 'raw Vega pick recorded even when gated out');
  assert.equal(r.rawAgree, false);
  assert.equal(r.acceptedAgree, null);
  assert.equal(r.finalAction, 'continue-fix', 'fallback decides, Vega does not');
});

test('scoreRow: accepted but wrong choice is caught by acceptedAgree=false', () => {
  const s = first();
  const r = scoreRow({ packet: s.packet, label: s.label, scenario: s.scenario,
    raw: { choice: 'B', confidence: 0.7, route: 'auto', abstain: false, unbound: false, predictionSet: ['B'] } });
  assert.equal(r.accepted, true);
  assert.equal(r.acceptedAgree, false);
});

test('summarizeCalibration aggregates rates, abstains, reject reasons, breakdowns', () => {
  const s = first();
  const rows = [
    scoreRow({ packet: s.packet, label: s.label, raw: agree, scenario: 'first-failure' }),
    scoreRow({ packet: s.packet, label: s.label, scenario: 'first-failure',
      raw: { choice: 'B', confidence: 0.9, route: 'review', abstain: true, predictionSet: ['B'] } }),
    scoreRow({ packet: s.packet, label: s.label, scenario: 'first-failure', raw: { error: 'down' } }),
  ];
  const sum = summarizeCalibration(rows);
  assert.equal(sum.n, 3);
  assert.equal(sum.accepted, 1);
  assert.equal(sum.acceptRate, 0.333);
  assert.equal(sum.abstainCount, 1);
  assert.equal(sum.acceptedAgreementRate, 1);
  assert.equal(sum.rawAgreementRate, 0.5);
  assert.equal(sum.rejectReasons.abstain, 1);
  assert.equal(sum.rejectReasons['transport-error'], 1);
  assert.equal(sum.byScenario['first-failure'].n, 3);
  assert.equal(sum.byLabel['continue-fix'].accepted, 1);
});

test('calibrationVerdict holds unless n, acceptRate and accepted agreement all clear bars', () => {
  const hold = calibrationVerdict({ n: 3, acceptRate: 0.333, acceptedAgreementRate: 1 });
  assert.equal(hold.widen, false);
  assert.equal(hold.verdict, 'HOLD');
  assert.ok(hold.reasons.length >= 2);
  const lowAgree = calibrationVerdict({ n: 40, acceptRate: 0.8, acceptedAgreementRate: 0.8 });
  assert.equal(lowAgree.widen, false);
  const ready = calibrationVerdict({ n: 40, acceptRate: 0.8, acceptedAgreementRate: 1 });
  assert.equal(ready.widen, true);
  assert.equal(ready.verdict, 'READY-TO-WIDEN-STEER-ONLY');
  assert.equal(calibrationVerdict(null).widen, false);
});

test('CLI --dry-run over a fixture queue: packets labelled, no Vega call, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-cal-'));
  const q = path.join(dir, 'queue.json');
  fs.writeFileSync(q, JSON.stringify({ items: [item, { id: 'q2', status: 'pending', checks: ['cmd: true'] }] }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'evals/vega-calibration.mjs'), '--dry-run', '--queue', q, '--limit', '5'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.dryRun, true);
  assert.equal(out.items, 1, 'pending item excluded by default statuses');
  assert.equal(out.packets, 4);
  assert.equal(out.labels['continue-fix'], 1);
  assert.equal(out.labels['change-strategy'], 1);
  assert.equal(out.labels['escalate-human'], 2);
});
