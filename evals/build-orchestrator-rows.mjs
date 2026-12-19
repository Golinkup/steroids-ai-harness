#!/usr/bin/env node
// build-orchestrator-rows.mjs — labelled laya/vegaml fit rows for the orchestrator's own
// question, built from the real queue. Measurement only: reads the queue, writes JSONL,
// changes no task state and never approves done.
//
// The packets and the labels are produced by the SAME production modules the harness uses
// (harness/core/orchestrator-core.mjs and harness/core/calibration-core.mjs), imported
// read-only. Nothing here is a re-implementation: packetText(), buildEvidencePacket(),
// deterministicAction(), ACTION_OF_CHOICE and NEXT_ACTIONS are the production functions,
// and the gold label is deterministicAction()'s own verdict mapped back onto the choice
// letter production would have needed (deterministicAction -> ACTION_OF_CHOICE, reversed).
// The instruction string is the exact string decideNextAction() sends (mirrored verbatim
// by evals/vega-calibration.mjs), so a fitted head reads features built from the wording
// that will actually be asked.
//
//   node evals/build-orchestrator-rows.mjs [--queue PATH] [--out PATH]
//     [--status done,stalled] [--limit N] [--exclude queue-1,queue-2] [--dry-run]
//
// Output: JSONL, one row per line. laya's fit() reads state/questions/gold and ignores the
// rest; item/scenario/label/packet are kept so the same file can be split into a held-out
// gate set and re-scored by gate-fitted-policy.mjs with the production acceptVegaChoice.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packetText, NEXT_ACTIONS, ACTION_OF_CHOICE } from '../harness/core/orchestrator-core.mjs';
import { scenarioPackets } from '../harness/core/calibration-core.mjs';

const ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const HOME = process.env.HOME || '/home/TWIG';

// The instruction string production actually sends Vega (orchestrator-core.mjs
// decideNextAction, mirrored verbatim by evals/vega-calibration.mjs).
export const ORCHESTRATOR_INSTRUCTIONS =
  'Choose the next action from numbers and check names only. Cannot-judge is correct when the evidence is insufficient.';

// deterministicAction's action name -> the choice letter production maps it to.
const LETTER_OF_ACTION = Object.fromEntries(
  Object.entries(ACTION_OF_CHOICE).map(([letter, action]) => [action, letter]));

export const ORCHESTRATOR_QUESTIONS = {
  orchestrator_next: { type: 'choice', instructions: ORCHESTRATOR_INSTRUCTIONS, criteria: NEXT_ACTIONS },
};

function parseArgs(argv) {
  const o = { limit: 0, statuses: ['done', 'stalled'], exclude: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--limit') o.limit = Math.max(0, Number(val()) || 0);
    else if (a === '--status') o.statuses = String(val()).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--exclude') o.exclude = String(val()).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--queue') o.queue = val();
    else if (a === '--out') o.out = val();
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown arg ${a}`);
  }
  o.queue ??= path.join(HOME, '.local/state/steroids-247/queue.json');
  o.out ??= path.join(ROOT, 'evals/fitted-orchestrator/rows.jsonl');
  return o;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.error('usage: build-orchestrator-rows.mjs [--queue PATH] [--out PATH] [--status done,stalled] [--limit N] [--exclude queue-1,queue-2] [--dry-run]');
    return 0;
  }
  let queue;
  try {
    queue = JSON.parse(fs.readFileSync(opts.queue, 'utf8'));
  } catch (e) {
    console.error(`build-orchestrator-rows: cannot read queue ${opts.queue}: ${e.message}`);
    return 2;
  }
  const excluded = new Set(opts.exclude);
  const items = (Array.isArray(queue?.items) ? queue.items : [])
    .filter((it) => opts.statuses.includes(it.status) && Array.isArray(it.checks) && it.checks.length)
    .filter((it) => !excluded.has(it.id));
  const used = opts.limit ? items.slice(0, opts.limit) : items;

  const rows = [];
  for (const item of used) {
    for (const w of scenarioPackets(item)) {
      // Gold is deterministicAction's own verdict, re-expressed as the choice letter.
      const letter = LETTER_OF_ACTION[w.label];
      if (!letter) throw new Error(`deterministicAction returned ${w.label}, which maps to no choice letter`);
      rows.push({
        state: packetText(w.packet),
        questions: ORCHESTRATOR_QUESTIONS,
        gold: { orchestrator_next: letter },
        packet: w.packet,
        item: item.id,
        scenario: w.scenario,
        label: w.label,
      });
    }
  }

  const byLabel = {};
  for (const r of rows) byLabel[r.label] = (byLabel[r.label] || 0) + 1;
  const byScenario = {};
  for (const r of rows) byScenario[r.scenario] = (byScenario[r.scenario] || 0) + 1;
  const summary = { queue: opts.queue, statuses: opts.statuses, excluded: opts.exclude,
                    items: used.length, rows: rows.length, byLabel, byScenario };

  if (opts.dryRun) {
    console.log(JSON.stringify({ ...summary, dryRun: true }, null, 2));
    return 0;
  }
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(JSON.stringify({ ...summary, out: opts.out }, null, 2));
  return 0;
}

process.exit(main());