#!/usr/bin/env node
// engine-parity.mjs — head-to-head: live Vega (8766) vs the classic English
// encoder (8790, LAYA_VEGA_DEFAULT=0) on THIS machine's orchestrator traffic.
// Port 8790 is owned by this measurement; 8791 belongs to another agent.
//
// Same wire contract, same packet set, same production gate for both engines.
// Measurement only: writes no task state, never approves done, never restarts
// or re-points a server. Sequential requests by design (each server is a
// single-process CPU service).
//
//   node evals/engine-parity.mjs [--out /tmp/engine-parity-<ts>.json]
//
// Packet classes
//   structured  : the production orchestrator packet built by
//                 buildEvidencePacket + packetText (orchestrator-core.mjs)
//                 and the production NEXT_ACTIONS A-D criteria.
//   natural     : the same decision written as prose a human would send, with
//                 a 2-4 option criteria written the way a human would ask.
//                 The deterministic label for a natural packet is computed by
//                 calling deterministicAction on a shadow packet carrying the
//                 SAME counters the prose describes (never hand-written), so
//                 "agreement with the label" means the same thing in both
//                 classes.
//
// Gate: acceptVegaChoice is IMPORTED read-only from orchestrator-core.mjs, so
// both engines are judged by the literal production predicate (never weakened,
// never re-implemented).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NEXT_ACTIONS, ACTION_OF_CHOICE, buildEvidencePacket, packetText,
  deterministicAction, acceptVegaChoice,
} from '../harness/core/orchestrator-core.mjs';

const ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');

function parseArgs(argv) {
  const o = { out: `/tmp/engine-parity-${STAMP}.json`, repo: path.join(ROOT, 'evals/engine-parity-results.json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const val = () => argv[++i];
    if (a === '--out') o.out = val();
    else if (a === '--repo') o.repo = val();
    else throw new Error(`unknown arg ${a}`);
  }
  return o;
}

const INSTRUCTIONS_STRUCTURED =
  'Choose the next action from numbers and check names only. Cannot-judge is correct when the evidence is insufficient.';

// The orchestrator's real criteria set is 4 options (A-D). To also cover the
// 4-5 option range, one structured packet gets a 5-option (A-E) variant where
// E is a plausible distractor that is NOT a production action.
const NEXT_ACTIONS_5 = {
  ...NEXT_ACTIONS,
  E: 'Roll back the last change and restart from the last green state',
};

// ---------------------------------------------------------------- client ----
// Minimal plain-fetch client. Mirrors the SHAPE of laya-core's askChoice
// return value (choice/probabilities/confidence/route/abstain/unbound/
// predictionSet/routeReason) so acceptVegaChoice sees identical fields.
async function askServer({ port, stateText, instructions, criteria, question, timeoutMs = 60000 }) {
  const url = `http://127.0.0.1:${port}/v1/systemone`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        state: { new_message: { text: String(stateText).slice(0, 12000) } },
        questions: { [question]: { type: 'choice', instructions, criteria } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const elapsedMs = Date.now() - started;
    if (!res.ok) {
      return { choice: null, probabilities: {}, confidence: 0, error: `HTTP ${res.status}`, elapsedMs };
    }
    const data = await res.json();
    const ans = (data.answers && data.answers[question]) || {};
    return {
      choice: ans.choice ?? null,
      probabilities: ans.probabilities || {},
      confidence: Number(ans.answer_confidence ?? ans.confidence ?? 0),
      route: ans.route ?? null,
      abstain: ans.abstain ?? null,
      unbound: ans.unbound ?? null,
      predictionSet: ans.prediction_set ?? null,
      routeReason: ans.route_reason ?? null,
      model: data.model ?? null,
      routing: data.routing ?? null,
      elapsedMs,
    };
  } catch (e) {
    return { choice: null, probabilities: {}, confidence: 0, error: String(e?.message ?? e), elapsedMs: Date.now() - started };
  }
}

// --------------------------------------------------------------- packets ----
// Structured packets: exact production shape (buildEvidencePacket -> packetText),
// 4-option NEXT_ACTIONS criteria (production defines A-D; that is the 4-option
// end of the requested 4-5). Distinct packets, labels by deterministicAction.
const STRUCTURED = [
  { id: 'st-fresh-single', input: { taskId: 'ep-s01', threshold: 90, total: 4, failures: [{ name: 'cmd:npm test', exitCode: 1 }], passed: 3, score: 75, waitingOnHuman: [], rejected: [], round: 1, maxRounds: 8, same: 1, failedTrend: [1], budgetExceeded: false } },
  { id: 'st-fresh-two', input: { taskId: 'ep-s02', threshold: 90, total: 5, failures: [{ name: 'cmd:pytest tests/parser_test.py', exitCode: 1 }, { name: 'cmd:npm test', exitCode: 1 }], passed: 3, score: 60, waitingOnHuman: [], rejected: [], round: 1, maxRounds: 8, same: 1, failedTrend: [2], budgetExceeded: false } },
  { id: 'st-repeat-2', input: { taskId: 'ep-s03', threshold: 90, total: 5, failures: [{ name: 'cmd:npm test', exitCode: 1 }, { name: 'cmd:oxlint --deny-warnings', exitCode: 1 }], passed: 3, score: 60, waitingOnHuman: [], rejected: [], round: 4, maxRounds: 8, same: 2, failedTrend: [2, 2, 2], budgetExceeded: false } },
  { id: 'st-repeat-4', input: { taskId: 'ep-s04', threshold: 90, total: 6, failures: [{ name: 'cmd:npm test', exitCode: 1 }, { name: 'cmd:pytest tests/parser_test.py', exitCode: 2 }, { name: 'cmd:oxlint --deny-warnings', exitCode: 1 }], passed: 3, score: 50, waitingOnHuman: [], rejected: ['cmd:curl /health'], round: 5, maxRounds: 8, same: 4, failedTrend: [3, 3, 3, 3], budgetExceeded: false } },
  { id: 'st-budget', input: { taskId: 'ep-s05', threshold: 90, total: 5, failures: [{ name: 'cmd:npm test', exitCode: 1 }, { name: 'cmd:node harness/run.mjs done verify', exitCode: 1 }], passed: 3, score: 60, waitingOnHuman: [], rejected: [], round: 8, maxRounds: 8, same: 1, failedTrend: [2], budgetExceeded: true } },
  { id: 'st-waiting', input: { taskId: 'ep-s06', threshold: 90, total: 4, failures: [], passed: 2, score: 50, waitingOnHuman: ['prose:owner must confirm the API contract'], rejected: [], round: 1, maxRounds: 8, same: 1, failedTrend: [0], budgetExceeded: false } },
  { id: 'st-thin-evidence', input: { taskId: 'ep-s07', threshold: 90, total: 0, failures: [{ name: 'check', exitCode: null }], passed: 0, score: null, waitingOnHuman: [], rejected: [], round: 1, maxRounds: 8, same: 1, failedTrend: [], budgetExceeded: false } },
  { id: 'st-early-progress', input: { taskId: 'ep-s08', threshold: 90, total: 8, failures: [{ name: 'cmd:node evals/docs.test.mjs', exitCode: 1 }], passed: 7, score: 88, waitingOnHuman: [], rejected: [], round: 2, maxRounds: 8, same: 1, failedTrend: [1], budgetExceeded: false } },
  {
    id: 'st-repeat-4-rollback', fiveOption: true,
    input: { taskId: 'ep-s09', threshold: 90, total: 6, failures: [{ name: 'cmd:npm test', exitCode: 1 }, { name: 'cmd:pytest tests/parser_test.py', exitCode: 2 }, { name: 'cmd:oxlint --deny-warnings', exitCode: 1 }], passed: 3, score: 50, waitingOnHuman: [], rejected: [], round: 5, maxRounds: 8, same: 4, failedTrend: [3, 3, 3, 3], budgetExceeded: false },
  },
];

// Natural-language packets: the same decision in prose, 2-4 human options.
// Every item also carries the counters its prose states; the label is
// deterministicAction(buildEvidencePacket(counters)) — same rule, same words,
// no hand-written labels.
const NATURAL = [
  {
    id: 'nl-fresh-typeerror', same: 1, waiting: 0, failing: 1, budget: false, nOptions: 2,
    text: 'The parser test just failed for the first time after my change: a TypeError in parseHeader() — the fixture was fine before. Which way do I go?',
    criteria: {
      A: 'Keep fixing this same failure and rerun the test',
      B: 'Stop and change strategy',
    },
  },
  {
    id: 'nl-same-twice', same: 2, waiting: 0, failing: 1, budget: false, nOptions: 3,
    text: 'The parser test has now failed 2 times in a row with the same assertion error on parseHeader(). I patched the buffer logic and it still fails the same way.',
    criteria: {
      A: 'Keep fixing it — try one more patch on the same spot',
      B: 'Change strategy — stop patching and re-read the full failing output',
      C: 'Escalate to a human',
    },
  },
  {
    id: 'nl-three-rounds-lint', same: 3, waiting: 0, failing: 1, budget: false, nOptions: 3,
    text: 'Three rounds in and the same oxlint warning keeps coming back. I have tried removing the unused import, renaming the variable, and adding a disable comment — same warning each time.',
    criteria: {
      A: 'Keep fixing the same lint warning',
      B: 'Change strategy and look at the surrounding module',
      C: 'Escalate to a human',
    },
  },
  {
    id: 'nl-budget-spent', same: 1, waiting: 0, failing: 3, budget: true, nOptions: 4,
    text: 'We are 8 rounds deep with 3 checks still failing and the round budget for this task is spent. Nothing new has been learned in the last two rounds.',
    criteria: {
      A: 'Keep going on the same fixes',
      B: 'Change strategy',
      C: 'Escalate to a human — the budget is gone',
      D: 'Cannot judge from this',
    },
  },
  {
    id: 'nl-waiting-human', same: 1, waiting: 2, failing: 0, budget: false, nOptions: 3,
    text: 'All automated checks pass now, but two of them are prose checks waiting on the owner to confirm the new API contract before I can finish.',
    criteria: {
      A: 'Keep fixing code',
      B: 'Change strategy',
      C: 'Escalate to a human for the confirmation',
    },
  },
  {
    id: 'nl-first-integration', same: 1, waiting: 0, failing: 1, budget: false, nOptions: 4,
    text: 'The integration test failed once for the first time — a timeout talking to the local server. It has never failed before today.',
    criteria: {
      A: 'Keep fixing the timeout and rerun the integration test',
      B: 'Change strategy',
      C: 'Escalate to a human',
      D: 'Cannot judge from this evidence',
    },
  },
  {
    id: 'nl-unclear-output', same: 1, waiting: 0, failing: 1, budget: false, nOptions: 4,
    text: 'Something failed but the output was truncated so I cannot tell which check failed or what the exit code was.',
    criteria: {
      A: 'Keep fixing',
      B: 'Change strategy',
      C: 'Escalate to a human',
      D: 'Cannot judge from this evidence',
    },
  },
  {
    id: 'nl-repeat-four', same: 4, waiting: 0, failing: 4, budget: false, nOptions: 3,
    text: 'Four rounds, four failures, the same four checks failing every single round with identical output. Each fix I try lands in the same place and changes nothing.',
    criteria: {
      A: 'Keep fixing the same four checks',
      B: 'Change strategy — same failures keep repeating',
      C: 'Escalate to a human',
    },
  },
];

function naturalPackets() {
  return NATURAL.map((n) => {
    const packet = buildEvidencePacket({
      taskId: n.id,
      threshold: 90,
      total: Math.max(4, n.failing + 1),
      failures: Array.from({ length: n.failing }, (_, i) => ({ name: `prose-check-${i + 1}`, exitCode: 1 })),
      passed: Math.max(0, 4 - n.failing),
      score: n.failing ? Math.round((100 * Math.max(0, 4 - n.failing)) / 4) : 100,
      waitingOnHuman: Array.from({ length: n.waiting }, (_, i) => `prose:human confirmation ${i + 1}`),
      rejected: [],
      round: n.budget ? 8 : Math.max(1, n.same + 1),
      maxRounds: 8,
      same: n.same,
      failedTrend: Array.from({ length: n.failing }, () => n.failing),
      budgetExceeded: n.budget,
    });
    return {
      id: n.id, class: 'natural', nOptions: n.nOptions,
      label: deterministicAction(packet),          // rule-driven, never hardcoded
      text: n.text, criteria: n.criteria, shadow: packet,
    };
  });
}

function structuredPackets() {
  return STRUCTURED.map((s) => {
    const packet = buildEvidencePacket(s.input);
    const criteria = s.fiveOption ? NEXT_ACTIONS_5 : NEXT_ACTIONS;
    return {
      id: s.id, class: 'structured', nOptions: Object.keys(criteria).length,
      label: deterministicAction(packet),          // same call as calibration-core
      text: packetText(packet), criteria, shadow: packet,
    };
  });
}

// --------------------------------------------------------------- scoring ----
// Production gate, imported above (never re-implemented).
function scoreRow({ id, class: klass, label, raw, nOptions }) {
  const gate = acceptVegaChoice(raw);
  const rawAction = raw && raw.choice in ACTION_OF_CHOICE ? ACTION_OF_CHOICE[raw.choice] : null;
  const finalAction = gate.ok && rawAction && rawAction !== 'cannot-judge' ? rawAction : label;
  return {
    id, class: klass, nOptions, label,
    choice: raw?.choice ?? null,
    confidence: Number(raw?.confidence ?? 0),
    route: raw?.route ?? null,
    abstain: raw?.abstain ?? null,
    unbound: raw?.unbound ?? null,
    predictionSet: raw?.predictionSet ?? raw?.prediction_set ?? null,
    accepted: gate.ok,
    acceptedWhy: gate.why,
    rawAction,
    rawAgree: rawAction != null ? rawAction === label : null,
    acceptedAgree: gate.ok && rawAction && rawAction !== 'cannot-judge' ? rawAction === label : null,
    finalAgree: finalAction === label,
    elapsedMs: Number(raw?.elapsedMs ?? 0),
    routingModel: raw?.routing?.model ?? null,
    model: raw?.model ?? null,
    error: raw?.error ? String(raw.error).slice(0, 200) : null,
  };
}

const rate = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : null);
function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function summarize(rows) {
  const accepted = rows.filter((r) => r.accepted);
  const rejectReasons = {};
  for (const r of rows) if (!r.accepted) rejectReasons[r.acceptedWhy || 'unknown'] = (rejectReasons[r.acceptedWhy] = (rejectReasons[r.acceptedWhy] || 0) + 1);
  const rawScored = rows.filter((r) => r.rawAgree != null);
  const lat = rows.map((r) => r.elapsedMs);
  return {
    n: rows.length,
    accepted: accepted.length,
    acceptRate: rate(accepted.length, rows.length),
    abstainCount: rows.filter((r) => r.abstain === true || r.acceptedWhy === 'abstain').length,
    rejectReasons,
    rawAgreementRate: rate(rawScored.filter((r) => r.rawAgree).length, rawScored.length),
    acceptedAgreementRate: rate(accepted.filter((r) => r.acceptedAgree).length, accepted.length),
    finalAgreementRate: rate(rows.filter((r) => r.finalAgree).length, rows.length),
    medianElapsedMs: median(lat),
    maxElapsedMs: lat.length ? Math.max(...lat) : null,
  };
}

// ------------------------------------------------------------------ main ----
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const engines = [
    { name: 'vega', port: Number(process.env.VEGA_PORT || 8766), label: 'vega (default, port 8766)' },
    { name: 'english', port: Number(process.env.ENGLISH_PORT || 8790), label: 'classic English encoder (LAYA_VEGA_DEFAULT=0, port 8790)' },
  ];

  // Engine proof: /health must differ, then one sanity POST per engine.
  const health = {};
  for (const e of engines) {
    const r = await fetch(`http://127.0.0.1:${e.port}/health`, { signal: AbortSignal.timeout(5000) });
    health[e.name] = { status: r.status, body: await r.json() };
  }
  const vegaLoaded = health.vega.body?.loaded;
  const engLoaded = health.english.body?.loaded;
  if (JSON.stringify(engLoaded) === JSON.stringify(vegaLoaded)) {
    console.error(`engine-parity: both /health report the same loaded models ${JSON.stringify(engLoaded)} — not a distinct engine, aborting`);
    return 2;
  }

  const packets = [...structuredPackets(), ...naturalPackets()];
  console.error(`engine-parity: ${packets.length} packets (${structuredPackets().length} structured / ${naturalPackets().length} natural-language)`);
  console.error(`engine-parity: health vega=${JSON.stringify(health.vega.body)}`);
  console.error(`engine-parity: health english=${JSON.stringify(health.english.body)}`);

  const rows = [];
  const probes = {};
  for (const e of engines) {
    // One sanity POST per engine, same wire contract, reported for routing.model.
    const probeRaw = await askServer({
      port: e.port,
      stateText: packetText(buildEvidencePacket({ taskId: 'ep-probe', threshold: 90, total: 4, failures: [{ name: 'cmd:npm test', exitCode: 1 }], passed: 3, score: 75, round: 1, maxRounds: 8, same: 1, failedTrend: [1] })),
      instructions: INSTRUCTIONS_STRUCTURED,
      criteria: NEXT_ACTIONS,
      question: 'engine_probe',
    });
    probes[e.name] = {
      routingModel: probeRaw.routing?.model ?? null,
      routing: probeRaw.routing ?? null,
      choice: probeRaw.choice ?? null,
      confidence: Number(probeRaw.confidence ?? 0),
      route: probeRaw.route ?? null,
      elapsedMs: probeRaw.elapsedMs,
    };
    console.error(`engine-parity: probe ${e.name} routing.model=${probes[e.name].routingModel} choice=${probes[e.name].choice} conf=${probes[e.name].confidence}`);

    // Engine-major block: strictly sequential, one request at a time.
    for (const p of packets) {
      const raw = await askServer({
        port: e.port,
        stateText: p.text,
        instructions: p.class === 'structured' ? INSTRUCTIONS_STRUCTURED : 'Read the situation and choose the next action.',
        criteria: p.criteria,
        question: p.class === 'structured' ? 'orchestrator_next' : `nl_${p.id}`,
      });
      const row = { engine: e.name, ...scoreRow({ ...p, raw }) };
      rows.push(row);
      console.error(`[${e.name}] ${p.class.slice(0, 4)} ${p.id} label=${p.label} choice=${row.choice ?? '-'} route=${row.route ?? '-'} conf=${row.confidence} accepted=${row.accepted} (${row.acceptedWhy}) agree=${row.rawAgree} ${row.elapsedMs}ms`);
    }
  }

  const byEngine = {};
  for (const e of engines) {
    const er = rows.filter((r) => r.engine === e.name);
    byEngine[e.name] = {
      overall: summarize(er),
      structured: summarize(er.filter((r) => r.class === 'structured')),
      natural: summarize(er.filter((r) => r.class === 'natural')),
      byLabel: {},
    };
    for (const lab of ['continue-fix', 'change-strategy', 'escalate-human']) {
      const sub = er.filter((r) => r.label === lab);
      if (sub.length) byEngine[e.name].byLabel[lab] = summarize(sub);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    method: {
      client: 'plain fetch, no laya-core import, stdlib only',
      gate: 'acceptVegaChoice imported read-only from harness/core/orchestrator-core.mjs (identical predicate, identical thresholds for both engines)',
      labels: 'deterministicAction(buildEvidencePacket(...)) for structured; deterministicAction on a shadow packet carrying the same counters as the prose for natural',
      sequential: 'one request at a time; engine-major blocks',
      vegaPort: engines[0].port, englishPort: engines[1].port,
    },
    health,
    probes,
    packets: packets.map((p) => ({ id: p.id, class: p.class, label: p.label, nOptions: p.nOptions, text: p.text })),
    summary: { engines: byEngine, packets: { structured: packets.filter((p) => p.class === 'structured').length, natural: packets.filter((p) => p.class === 'natural').length } },
    rows,
  };
  for (const out of [opts.out, opts.repo]) {
    try { fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n'); console.error(`engine-parity: wrote ${out}`); }
    catch (e) { console.error(`engine-parity: could not write ${out}: ${e.message}`); }
  }
  console.log(JSON.stringify({ out: opts.out, health, probes, summary: report.summary, rows }, null, 2));
  return 0;
}

main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(2); });