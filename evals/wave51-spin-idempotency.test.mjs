// wave51-spin-idempotency.test.mjs — ledger spinner fix (wave-51): a task whose
// latest rating is complete:true AND decision:"stop" is TERMINAL for the
// completion loop — no re-evaluation, no appended ledger rows.
//
// Hermetic: scratch HOME, fixture task + fixture ledger, localhost router stub
// (deterministic choice, no model). Never touches live state. ROOT is the code
// under test: WAVE51_LIB overrides it (so the test can run against a fixtree
// while the repo stays read-only); inside evals/ the default is the repo root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.WAVE51_LIB || fileURLToPath(new URL('../', import.meta.url));

// Child runs one scenario against $HARNESS_LIB with HOME pointed at a scratch
// dir. The plugin is the LIVE copy (plugins/opencode/, what the opencode
// symlink loads); its harness/ imports resolve inside the same tree.
const CHILD = `
  import fs from 'node:fs';
  import http from 'node:http';
  import path from 'node:path';
  import { pathToFileURL } from 'node:url';
  const scenario = process.env.SCENARIO;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answers: { next: {
      choice: process.env.STUB_CHOICE || 'B',
      probabilities: { [process.env.STUB_CHOICE || 'B']: 1 },
    } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    process.env.LOCAL_JEV_PORT = String(server.address().port);
    const root = process.env.HARNESS_LIB;
    const load = (file) => import(pathToFileURL(path.join(root, file)).href);
    const score = await load('evals/harness-score.mjs');
    const { settleAndRate } = await load('plugins/opencode/completion-loop.js');
    const sessionID = 'ses_wave51_test';
    const id = 'wave51-' + scenario + '-' + process.pid;
    const taskFile = score.taskFileFor(sessionID);
    const checks = scenario === 'unrated12'
      ? Array.from({ length: 12 }, (_, i) => ({ name: 'check ' + (i + 1), cmd: 'true' }))
      : scenario === 'failing'
        ? [{ name: 'doomed', cmd: 'exit 7' }]
        : [{ name: 'ok', cmd: 'true' }];
    const task = { id, goal: 'wave51 fixture ' + scenario, sessionID, status: 'active', threshold: 90, taskFile, checks };
    score.writeTask(task, taskFile);
    // Valid pin sidecar: without it the rating path fails closed on the pin and
    // a broken terminal guard could NOT be detected (no rows would ever append).
    const fingerprint = score.taskFingerprint(task.goal, task.checks, { workdir: task.workdir, ...score.taskPolicy(task) });
    fs.writeFileSync(taskFile + '.pin', JSON.stringify({
      taskId: id, sessionID, fingerprint, ...score.taskPolicy(task),
      approvedAt: new Date().toISOString(), pinnedAt: task.pinnedAt,
    }, null, 2) + '\\n');
    const terminalRow = () => ({
      ts: new Date().toISOString(), sessionID, taskId: id, score: 100, threshold: 90,
      complete: true, decision: 'stop', source: 'auto-rate',
      taskFingerprint: fingerprint, checkCount: task.checks.length,
    });

    if (scenario === 'terminal') {
      // Fixture ledger: one complete:true + decision:"stop" auto-rate row for
      // the CURRENT fingerprint — exactly what laya-rate writes on a pass.
      fs.writeFileSync(score.LEDGER_FILE, JSON.stringify(terminalRow()) + '\\n');
      const before = score.readLedger(score.LEDGER_FILE).length;
      let last = null;
      for (let i = 0; i < 5; i += 1) last = await settleAndRate(sessionID, { since: 0 });
      const after = score.readLedger(score.LEDGER_FILE);
      if (after.length !== before) {
        throw new Error('TERMINAL TASK RE-RATED: ledger grew ' + before + ' -> ' + after.length + ' rows');
      }
      if (last?.terminal !== true) throw new Error('settleAndRate did not report terminal: ' + JSON.stringify(last));
      if (last.below) throw new Error('terminal state reported below-threshold');
      const tap = '/tmp/opencode/auto-' + String(id).replace(/[^\\w.-]+/g, '_') + '.tap';
      if (fs.existsSync(tap)) throw new Error('terminal task executed its checks (TAP artifact written)');
      console.log('TERMINAL-IDEMPOTENT');
    } else if (scenario === 'failing') {
      // No ledger rows: a genuinely failing task must still loop (pinned behavior).
      let last = null;
      for (let i = 0; i < 2; i += 1) last = await settleAndRate(sessionID, { since: 0 });
      const rows = score.readLedger(score.LEDGER_FILE);
      const main = rows.filter((r) => r.taskId === id);
      if (main.length < 2) throw new Error('failing task did not re-rate on the second cycle: ' + main.length + ' rows');
      if (main[main.length - 1].complete !== false) throw new Error('failing rating marked complete: ' + JSON.stringify(main[main.length - 1]));
      if (!last?.below) throw new Error('failing task not below threshold');
      console.log('FAILING-STILL-LOOPS');
    } else if (scenario === 'unrated12') {
      // Genuinely unrated 12-check task: the suite-file tagging path must work.
      const last = await settleAndRate(sessionID, { since: 0 });
      const rows = score.readLedger(score.LEDGER_FILE);
      const suite = rows.filter((r) => r.source === 'suite-file');
      const main = rows.filter((r) => r.source === 'auto-rate' && r.taskId === id);
      if (suite.length !== 12) throw new Error('expected 12 suite-file rows, got ' + suite.length);
      if (!suite.every((r) => String(r.taskId).startsWith('harness-eval:'))) throw new Error('suite rows not tagged harness-eval:*');
      if (main.length !== 1) throw new Error('expected 1 auto-rate row, got ' + main.length);
      const m = main[0];
      if (m.score !== 100 || m.complete !== true || m.decision !== 'stop' || m.checkCount !== 12) {
        throw new Error('auto-rate row wrong: ' + JSON.stringify({ score: m.score, complete: m.complete, decision: m.decision, checkCount: m.checkCount }));
      }
      if (last?.terminal) throw new Error('first rating must not report terminal on entry');
      console.log('UNRATED-12-TAGGED');
    } else if (scenario === 'edited') {
      // Terminal row + task edited after the stop verdict: the fingerprint no
      // longer matches, so the task is NOT terminal and the loop must re-enter
      // the rating path (which fails closed on the pin mismatch, appending nothing).
      fs.writeFileSync(score.LEDGER_FILE, JSON.stringify(terminalRow()) + '\\n');
      score.writeTask({ ...task, goal: task.goal + ' — edited after completion' }, taskFile);
      const last = await settleAndRate(sessionID, { since: 0 });
      if (last?.terminal === true) throw new Error('edited task treated as terminal — fingerprint scope lost');
      if (!last?.autoRate?.error) throw new Error('edited task did not re-enter the rating path: ' + JSON.stringify(last));
      const rows = score.readLedger(score.LEDGER_FILE);
      if (rows.length !== 1) throw new Error('pin-mismatch rating appended rows: ' + rows.length);
      console.log('EDITED-REVIVES');
    } else {
      throw new Error('unknown scenario ' + scenario);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
`;

function runScenario(t, scenario, stubChoice) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wave51-spin-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', CHILD], {
    cwd: ROOT,
    env: {
      ...process.env, HOME: home, HARNESS_LIB: ROOT,
      HARNESS_SETTLE_MS: '1', SCENARIO: scenario, STUB_CHOICE: stubChoice,
      STEROIDS_AUTOPIN: '0',
    },
    encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, `scenario ${scenario} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
}

test('terminal (complete:true + decision:stop) appends zero rows over 5 loop cycles', (t) => {
  assert.match(runScenario(t, 'terminal', 'A'), /TERMINAL-IDEMPOTENT/);
});

test('genuinely failing task still rates and loops (existing behavior pinned)', (t) => {
  assert.match(runScenario(t, 'failing', 'B'), /FAILING-STILL-LOOPS/);
});

test('unrated 12-check task still tags 12 harness-eval:* suite rows + 1 auto-rate row', (t) => {
  assert.match(runScenario(t, 'unrated12', 'A'), /UNRATED-12-TAGGED/);
});

test('task edited after the stop verdict is not terminal (fingerprint scope)', (t) => {
  assert.match(runScenario(t, 'edited', 'A'), /EDITED-REVIVES/);
});