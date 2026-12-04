import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

test('auto-rate writes task-bound execution provenance', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-auto-rate-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = `
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const server = http.createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answers: { next: {
        choice: 'B', probabilities: { B: 1 },
      } } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      process.env.LOCAL_JEV_PORT = String(server.address().port);
      const root = process.env.HARNESS_LIB;
      const load = (file) => import(pathToFileURL(path.join(root, file)).href);
      const score = await load('evals/harness-score.mjs');
      const { rateTask } = await load('harness/auto-rate.mjs');
      const sessionID = 'ses_auto_rate_test';
      const id = 'auto-rate-test-' + process.pid;
      const taskFile = score.taskFileFor(sessionID);
      const task = {
        id, goal: 'execute the approved check', sessionID, status: 'active',
        threshold: 100, taskFile, checks: ['cmd: true'],
      };
      score.writeTask(task, taskFile);
      const rated = await rateTask(task, { sessionID, taskId: id });
      if (!rated.rated || rated.score !== 100) throw new Error(JSON.stringify(rated));
      let state = score.activeState(sessionID);
      if (state.score !== 100 || state.below || state.latest?.source !== 'auto-rate') {
        throw new Error('auto-rate row was not accepted: ' + JSON.stringify(state));
      }
      if (state.latest.taskFingerprint !== score.taskFingerprint(
        task.goal, task.checks, { workdir: task.workdir, ...score.taskPolicy(task) },
      ) || state.latest.checkCount !== 1) throw new Error('execution provenance missing');
      score.writeTask({ ...task, goal: 'changed after rating' }, taskFile);
      state = score.activeState(sessionID);
      if (state.score !== 0 || !state.below) throw new Error('stale fingerprint was accepted');
      fs.rmSync(rated.tap, { force: true });
      console.log('auto-rate provenance accepted; changed fingerprint rejected');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, HARNESS_LIB: ROOT },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /changed fingerprint rejected/);
});
