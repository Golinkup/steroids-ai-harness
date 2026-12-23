#!/usr/bin/env node
// gate-fitted-policy.mjs — run the SAME production gate (acceptVegaChoice,
// imported read-only from harness/core/orchestrator-core.mjs) over the SAME
// orchestrator packets against a fitted Vega router and the unfitted baseline,
// and report accepted / acceptRate / rejectReasons / rawAgreementRate for both.
//
// Measurement only: no task state is written and nothing is approved.
//
//   node evals/gate-fitted-policy.mjs --rows evals/fitted-orchestrator/gate-rows.jsonl \
//        --base http://127.0.0.1:8766 --fitted http://127.0.0.1:8792 \
//        [--out evals/fitted-orchestrator/gate.json]
//
// The packets are the held-out ones the fit never saw (built by
// build-orchestrator-rows.mjs from real queue items via the production
// scenarioPackets/packetText/deterministicAction). The question asked of both servers
// is byte-identical: the orchestrator's own instructions and criteria, verbatim from
// NEXT_ACTIONS.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NEXT_ACTIONS, packetText } from '../harness/core/orchestrator-core.mjs';
import { scoreRow, summarizeCalibration, calibrationVerdict } from '../harness/core/calibration-core.mjs';

const HOME = process.env.HOME || '/home/TWIG';
const INSTRUCTIONS = 'Choose the next action from numbers and check names only. Cannot-judge is correct when the evidence is insufficient.';

function parseArgs(argv) {
  const o = { base: null, fitted: null, timeoutMs: 60000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--rows') o.rows = val();
    else if (a === '--out') o.out = val();
    else if (a === '--base') o.base = val();
    else if (a === '--fitted') o.fitted = val();
    else if (a === '--timeout-ms') o.timeoutMs = Math.max(1000, Number(val()) || 60000);
    else if (a === '--limit') o.limit = Math.max(0, Number(val()) || 0);
    else throw new Error(`unknown arg ${a}`);
  }
  o.rows ??= path.join(path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))),
    'evals/fitted-orchestrator/gate-rows.jsonl');
  o.out ??= path.join(path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))),
    'evals/fitted-orchestrator/gate.json');
  return o;
}

async function ask(url, stateText, timeoutMs) {
  const started = Date.now();
  try {
    const res = await fetch(`${url}/v1/systemone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        state: { new_message: { text: stateText } },
        questions: { orchestrator_next: { type: 'choice', instructions: INSTRUCTIONS, criteria: NEXT_ACTIONS } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ans = data.answers?.orchestrator_next || {};
    return {
      choice: ans.choice,
      probabilities: ans.probabilities || {},
      confidence: Number(ans.answer_confidence ?? ans.confidence ?? 0),
      route: ans.route ?? null,
      abstain: ans.abstain ?? null,
      unbound: ans.unbound ?? null,
      predictionSet: ans.prediction_set ?? null,
      routeReason: ans.route_reason ?? null,
      readout: ans.readout ?? null,
      calibrated: ans.calibrated ?? null,
      elapsedMs: Date.now() - started,
    };
  } catch (e) {
    return { choice: null, probabilities: {}, confidence: 0, error: String(e?.message ?? e), elapsedMs: Date.now() - started };
  }
}

async function runOne(url, row) {
  const raw = await ask(url, row.state, 60000);
  const scored = scoreRow({ packet: row.packet, label: row.label ?? row.gold?.orchestrator_next, raw, scenario: row.scenario ?? 'unknown' });
  return { ...scored, item: row.item, routeReason: raw.routeReason, readout: raw.readout,
           calibrated: raw.calibrated, elapsedMs: raw.elapsedMs, error: raw.error ?? null };
}

async function runAll(url, rows, tag) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const r = await runOne(url, rows[i]);
    out.push(r);
    console.error(`[${tag} ${i + 1}/${rows.length}] ${r.item} ${r.scenario} label=${r.label} choice=${r.choice ?? '-'} route=${r.route ?? '-'} abstain=${r.abstain} accepted=${r.accepted} (${r.why})`);
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rows;
  try {
    rows = fs.readFileSync(opts.rows, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch (e) {
    console.error(`gate-fitted-policy: cannot read ${opts.rows}: ${e.message}`);
    return 2;
  }
  if (opts.limit) rows = rows.slice(0, opts.limit);
  console.error(`gate-fitted-policy: ${rows.length} held-out packets, same gate (acceptVegaChoice) for both`);
  const targets = [['baseline', opts.base], ['fitted', opts.fitted]].filter(([, u]) => u);
  const per = {};
  for (const [tag, url] of targets) {
    const rowsOut = await runAll(url, rows, tag);
    per[tag] = { url, rows: rowsOut, summary: summarizeCalibration(rowsOut), verdict: calibrationVerdict(summarizeCalibration(rowsOut)) };
  }
  const report = { generatedAt: new Date().toISOString(), packets: rows.length, rowsFile: opts.rows, per };
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n');
  const summaryOut = {};
  for (const tag of Object.keys(per)) {
    const s = per[tag].summary;
    summaryOut[tag] = {
      accepted: s.accepted, acceptRate: s.acceptRate, abstainCount: s.abstainCount,
      rejectReasons: s.rejectReasons, rawAgreementRate: s.rawAgreementRate,
      acceptedAgreementRate: s.acceptedAgreementRate, verdict: per[tag].verdict.verdict,
    };
  }
  console.log(JSON.stringify({ out: opts.out, packets: rows.length, per: summaryOut }, null, 2));
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(2); });