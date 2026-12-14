#!/usr/bin/env node
// vega-calibration.mjs — replay past queue tasks through live Vega using the
// production orchestrator packets, and measure abstain/accept/agreement
// against the deterministic counter rules. Measurement only: this script
// changes no authority, writes no task state, and never approves done.
//
//   node evals/vega-calibration.mjs [--limit N] [--status done,stalled]
//     [--queue PATH] [--out PATH] [--timeout-ms N] [--live-checks]
//     [--scenarios a,b] [--dry-run]
//
// Default queue: ~/.local/state/steroids-247/queue.json
// Sequential by design (single local Vega server). Progress goes to stderr;
// the final JSON summary goes to stdout and (unless --dry-run) to --out.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packetText, NEXT_ACTIONS } from '../harness/core/orchestrator-core.mjs';
import { askChoice } from '../harness/core/laya-core.mjs';
import {
  scenarioPackets, packetFromCheckResults, scoreRow, summarizeCalibration, calibrationVerdict,
} from '../harness/core/calibration-core.mjs';

const ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const HOME = process.env.HOME || '/home/TWIG';

function parseArgs(argv) {
  const o = { limit: 12, statuses: ['done', 'stalled'], timeoutMs: 20000, liveChecks: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--limit') o.limit = Math.max(0, Number(val()) || 0);
    else if (a === '--status') o.statuses = String(val()).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--queue') o.queue = val();
    else if (a === '--out') o.out = val();
    else if (a === '--timeout-ms') o.timeoutMs = Math.max(1000, Number(val()) || 20000);
    else if (a === '--scenarios') o.scenarios = String(val()).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--live-checks') o.liveChecks = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown arg ${a}`);
  }
  o.queue ??= path.join(HOME, '.local/state/steroids-247/queue.json');
  o.out ??= path.join(ROOT, 'evals/vega-calibration-results.json');
  return o;
}

function runCmdCheck(cmd, cwd, timeoutMs) {
  const r = spawnSync('bash', ['-c', cmd], { cwd, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024 });
  return r.status == null ? (r.error?.code === 'ETIMEDOUT' ? 124 : 1) : r.status;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.error('usage: vega-calibration.mjs [--limit N] [--status done,stalled] [--queue PATH] [--out PATH] [--timeout-ms N] [--live-checks] [--scenarios a,b] [--dry-run]');
    return 0;
  }
  let queue;
  try {
    queue = JSON.parse(fs.readFileSync(opts.queue, 'utf8'));
  } catch (e) {
    console.error(`vega-calibration: cannot read queue ${opts.queue}: ${e.message}`);
    return 2;
  }
  const items = (Array.isArray(queue?.items) ? queue.items : [])
    .filter((it) => opts.statuses.includes(it.status) && Array.isArray(it.checks) && it.checks.length)
    .slice(0, opts.limit);

  const work = [];
  for (const item of items) {
    for (const s of scenarioPackets(item, { scenarios: opts.scenarios })) work.push(s);
    if (opts.liveChecks) {
      const cmdChecks = item.checks.filter((c) => typeof c === 'string' && c.startsWith('cmd:'));
      if (cmdChecks.length) {
        const cwd = item.workdir && fs.existsSync(item.workdir) ? item.workdir : HOME;
        const results = cmdChecks.map((c) => ({
          name: c, exitCode: runCmdCheck(c.slice(4).trim(), cwd, 30000),
        }));
        const live = packetFromCheckResults(item, results);
        if (live && (!opts.scenarios || opts.scenarios.includes('live-failing'))) work.push(live);
        else console.error(`[live] ${item.id}: all ${results.length} cmd checks pass now (no orchestrator packet)`);
      }
    }
  }

  if (opts.dryRun) {
    const labels = {};
    for (const w of work) labels[w.label] = (labels[w.label] || 0) + 1;
    console.log(JSON.stringify({ dryRun: true, items: items.length, packets: work.length, labels,
      scenarios: work.map((w) => `${w.packet.taskId}:${w.scenario}->${w.label}`) }));
    return 0;
  }

  const rows = [];
  for (let i = 0; i < work.length; i++) {
    const w = work[i];
    const started = Date.now();
    const raw = await askChoice({
      stateText: packetText(w.packet),
      instructions: 'Choose the next action from numbers and check names only. Cannot-judge is correct when the evidence is insufficient.',
      criteria: NEXT_ACTIONS,
      question: 'orchestrator_next',
      timeoutMs: opts.timeoutMs,
      fastFail: false,
    }).catch((e) => ({ error: String(e?.message ?? e) }));
    const row = scoreRow({ packet: w.packet, label: w.label, raw, scenario: w.scenario, productionAsk: w.productionAsk });
    rows.push({ ...row, failingNames: w.packet.failingNames, failingCount: w.packet.failingCount, same: w.packet.same, elapsedMs: Date.now() - started });
    console.error(`[${i + 1}/${work.length}] ${row.taskId} ${row.scenario} label=${row.label} choice=${row.choice ?? '-'} route=${row.route ?? '-'} conf=${row.confidence} accepted=${row.accepted} (${row.why}) rawAction=${row.rawAction ?? '-'} agree=${row.rawAgree}`);
  }

  const summary = summarizeCalibration(rows);
  const verdict = calibrationVerdict(summary);
  const report = {
    generatedAt: new Date().toISOString(),
    source: { queue: opts.queue, statuses: opts.statuses, items: items.length, itemIds: items.map((i) => i.id) },
    params: { timeoutMs: opts.timeoutMs, liveChecks: opts.liveChecks, scenarios: opts.scenarios ?? null },
    summary, verdict, rows,
  };
  fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ out: opts.out, summary, verdict }));
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(2); });
