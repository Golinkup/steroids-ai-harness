#!/usr/bin/env node
// audit.mjs — FEATURE-AMBITION #7: the ORCHESTRATION.md tick checklist, repo-ized.
// The orchestrator's manual 3h audit (worker health, pool probes, quality-check on
// new worker docs) becomes ONE executed command with a JSON verdict — audit output
// is executed, not vibes. Every check DELEGATES to an existing script (spawn) or
// module (import, noted per check); none reinvent logic. READ-ONLY: never writes,
// never restarts, no network; findings get promoted through the queue like any goal.
// Exit: 0 clean · 1 findings · 2 critical (chain unreadable).
import { spawnSync } from 'node:child_process';
import { statSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { verifyChain } from '../evals/verdict-chain.mjs'; // IMPORT: ledger rows/parse

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, '..');
const HOME = process.env.HOME || '/home/TWIG';
const TICK_MS = 3 * 3600 * 1000; // ORCHESTRATION tick cadence: every 3h

/** --since parser: epoch ms, ISO date, or default (one tick ago). */
export const sinceMsOf = (v, now = Date.now()) => {
  if (v == null || v === '') return now - TICK_MS;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : now - TICK_MS;
};

/** Recursive *.md set with mtime >= sinceMs (the "new worker docs" of tick step 4). */
function mdFiles(dir, sinceMs) {
  const out = [];
  const walk = (d) => {
    let names; try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (n.endsWith('.md') && st.mtimeMs >= sinceMs) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** The full battery. Every dependency is injectable so evals/audit.test.mjs runs
 * it hermetically (fake spawn + tmp fixtures); production uses the defaults. */
export function runAudit(opts = {}) {
  const {
    spawn = spawnSync, now = Date.now(), root = REPO,
    docsDir = path.join(root, 'docs'),
    ledgerFile = path.join(HOME, '.harness-completion.jsonl'),
    stateFile = path.join(HOME, '.local/state/steroids-247/worker-state.json'),
    service = 'steroids-worker', nrestartsMax = 10,
    ledgerMaxBytes = 64 * 1024 * 1024, // wave-4 growth-hygiene scale (6.6M today)
    sinceMs = now - TICK_MS,
  } = opts;
  const checks = [];
  const add = (name, status, detail, exit) => checks.push({ name, status, detail, ...(exit != null ? { exit } : {}) });
  const sc = (rel) => path.join(root, rel);
  /** Spawn wrapper that never throws; a missing tool comes back as { missing }. */
  const sh = (cmd, args) => {
    try {
      const r = spawn(cmd, args, { encoding: 'utf8', timeout: 30000 });
      if (r.error) return { missing: true, detail: String(r.error.code ?? r.error.message ?? r.error) };
      return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
    } catch (e) { return { missing: true, detail: String(e?.message ?? e) }; }
  };

  // 1. chain — tick rule 3 ("claims verifiable", unlocked by FEATURE-AMBITION #1):
  //    SPAWN evals/verify-chain.mjs; its exit passes through (0 pass · 1 fail · 2 critical).
  {
    const r = sh(process.execPath, [sc('evals/verify-chain.mjs'), ledgerFile]);
    if (r.missing) add('chain', 'skip', `verify-chain unavailable: ${r.detail}`);
    else if (r.status === 0) add('chain', 'pass', r.out.trim().split('\n')[0], 0);
    else if (r.status === 2) add('chain', 'critical', r.out.trim().split('\n')[0], 2);
    else add('chain', 'fail', r.out.trim().split('\n')[0] || `exit ${r.status}`, r.status ?? 1);
  }

  // 2-4. docs newer than --since (tick step 4): quality SPAWN (the LIKELY-SOUP count is the
  //    ORCHESTRATION rule-5 spot-read trigger; a non-zero exit is a CRASHED delegate — wave-33
  //    F3: never read as pass), then structural + doc-links SPAWN per doc (0 pass · 1 fail · 2).
  const docs = mdFiles(docsDir, sinceMs);
  if (!docs.length) {
    for (const n of ['quality', 'structural', 'doclinks']) add(n, 'skip', `no docs newer than ${new Date(sinceMs).toISOString()}`);
  } else {
    const q = sh(process.execPath, [sc('scripts/quality/quality-check.mjs'), ...docs]);
    if (q.missing) add('quality', 'skip', q.detail);
    else if (q.status !== 0) add('quality', 'fail', `quality-check exited ${q.status} — crashed delegate is not a pass`); // wave-33 F3
    else {
      const m = /LIKELY-SOUP=(\d+)\s+REVIEW=(\d+)\s+OK=(\d+)/.exec(q.out);
      if (!m) add('quality', 'fail', `no summary line in quality-check output (exit ${q.status})`);
      else add('quality', Number(m[1]) > 0 ? 'fail' : 'pass', `LIKELY-SOUP=${m[1]} REVIEW=${m[2]} OK=${m[3]} of ${docs.length} doc(s)`);
    }
    for (const [name, rel] of [['structural', 'scripts/quality/structural-check.mjs'], ['doclinks', 'scripts/quality/check-doc-links.mjs']]) {
      const bad = [];
      for (const d of docs) {
        const r = sh(process.execPath, [sc(rel), d]);
        if (r.missing) { bad.push(`${path.basename(d)}: ${r.detail}`); break; }
        if (r.status !== 0) bad.push(`${path.basename(d)}: exit ${r.status} ${r.out.trim().split('\n')[0]}`);
      }
      add(name, bad.length ? 'fail' : 'pass', bad.slice(0, 3).join('; ') + (bad.length > 3 ? ` (+${bad.length - 3} more)` : '') || `${docs.length} doc(s) clean`);
    }
  }

  // 5. pool integrity — tick step 2 pool-exhausted probe: SPAWN
  //    bin/steroids-feeder.mjs --status (read-only); parse poolSize + next id.
  {
    const r = sh(process.execPath, [sc('bin/steroids-feeder.mjs'), '--status']);
    if (r.missing) add('pool', 'skip', r.detail);
    else if (r.status !== 0) add('pool', 'fail', `feeder --status exited ${r.status} — crashed delegate is not a pass`); // wave-33 F3
    else {
      let s = null; try { s = JSON.parse(r.out); } catch { /* unparseable -> fail below */ }
      if (!s || typeof s.poolSize !== 'number') add('pool', 'fail', `feeder --status unparseable (exit ${r.status})`);
      else {
        const left = s.poolSize - (s.state?.nextIndex ?? 0);
        add('pool', left > 0 ? 'pass' : 'fail', `poolSize=${s.poolSize} nextIndex=${s.state?.nextIndex} remaining=${left} next=${s.next?.id ?? 'NONE (exhausted)'}`);
      }
    }
  }

  // 6. worker health — tick step 2: SPAWN systemctl --user is-active + NRestarts
  //    (skip when systemctl itself is missing: hermetic-host rule) + read
  //    worker-state.json deadlineAt (expired deadline = window not renewed).
  {
    const act = sh('systemctl', ['--user', 'is-active', service]);
    if (act.missing) add('worker', 'skip', `systemctl unavailable: ${act.detail}`);
    else {
      const bad = [];
      const active = act.out.trim();
      if (active !== 'active') bad.push(`is-active=${active || '?'}`);
      const nr = sh('systemctl', ['--user', 'show', service, '-p', 'NRestarts', '--value']);
      // wave-33 F3: an unqueryable NRestarts (failed/missing query) is NOT 0 —
      // Number('') === 0 once read a crashed probe as "no restarts".
      if (nr.missing || nr.status !== 0) bad.push(`NRestarts query failed (exit ${nr.status ?? 'missing'})`);
      else {
        const n = Number(nr.out.trim());
        if (Number.isFinite(n) && n > nrestartsMax) bad.push(`NRestarts=${n} > ${nrestartsMax}`);
      }
      let st = null; try { st = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* missing */ }
      const dl = st ? Date.parse(st.deadlineAt) : NaN;
      if (!st) bad.push('worker-state.json missing/unreadable');
      else if (!Number.isFinite(dl)) bad.push('deadlineAt missing/unparseable');
      else if (dl < now) bad.push(`deadline expired ${new Date(dl).toISOString()} (window not renewed)`);
      add('worker', bad.length ? 'fail' : 'pass', bad.join('; ') || `active, NRestarts=${nr.out.trim() || '?'}, deadline fresh`);
    }
  }

  // 7. ledger growth sanity — MONITOR/wave-4 growth probe: IMPORT verifyChain
  //    (parse + row count, same code path verify-chain.mjs runs) + statSync size
  //    against the rotation ceiling.
  {
    try {
      const v = verifyChain(ledgerFile);
      const size = statSync(ledgerFile).size;
      const rows = (v.chained ?? 0) + (v.grandfathered ?? 0);
      if (!v.ok) add('ledger', 'fail', `verifyChain: ${v.reason ?? `code ${v.code}`}`);
      else if (!rows) add('ledger', 'fail', 'ledger has 0 rows — no verdicts recorded');
      else if (size > ledgerMaxBytes) add('ledger', 'fail', `${size}B > ceiling ${ledgerMaxBytes}B — rotation due (wave-4 proposal)`);
      else add('ledger', 'pass', `${rows} row(s) (${v.chained} chained, ${v.grandfathered} legacy), ${size}B`);
    } catch (e) { add('ledger', 'fail', `unreadable: ${e?.message ?? e}`); }
  }

  const overall = checks.some((c) => c.status === 'critical') ? 2 : checks.some((c) => c.status === 'fail') ? 1 : 0;
  return {
    ok: overall === 0, exitCode: overall, since: new Date(sinceMs).toISOString(),
    generatedAt: new Date(now).toISOString(), docsChecked: docs.length, checks,
  };
}
