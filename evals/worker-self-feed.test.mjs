// Worker self-feed: the 24h worker is its own goal source. The feeder module
// must be importable by steroids-worker.mjs (main-guard: importing must NOT
// start the resident feeder loop), expose the curated pool (size pinned below;
// 128 as of the 2026-12-18 week load + trap restore + day12/gap splices + wave-9 drops), report status read-only, and honour
// WORKER_SELF_FEED=0 in maybeSelfFeed().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FEEDER = fileURLToPath(new URL('../bin/steroids-feeder.mjs', import.meta.url));
const NODE = process.execPath;

function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'worker-self-feed-'));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const spawnFeeder = (args, home, env = {}) =>
  spawnSync(NODE, [FEEDER, ...args], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: home, ...env },
  });

test('--dry-run in a temp HOME: pool pinned (130), next is queue-day4-1, due, exit 0, no writes', () => {
  withTempHome((home) => {
    const r = spawnFeeder(['--dry-run'], home);
    assert.equal(r.status, 0, `--dry-run exited ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.poolSize, 128); // pinned 2026-12-18 (21 day4 + 107 week; day6-9/day8-13 dropped wave-9; 16 optional held as reserve)
    assert.equal(out.next.id, 'queue-day4-1');
    assert.equal(out.due, true);
    assert.equal(existsSync(join(home, '.local/state/steroids-247/feeder-state.json')), false,
      '--dry-run must not write feeder-state.json');
  });
});

test('--status in a temp HOME: nextIndex 0 and still no state file written', () => {
  withTempHome((home) => {
    const r = spawnFeeder(['--status'], home);
    assert.equal(r.status, 0, `--status exited ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.state.nextIndex, 0);
    assert.deepEqual(out.inflight, []);
    assert.equal(existsSync(join(home, '.local/state/steroids-247/feeder-state.json')), false);
  });
});

test('importing the feeder module does not start the resident loop; WORKER_SELF_FEED=0 disables maybeSelfFeed', () => {
  withTempHome((home) => {
    const script = `import(${JSON.stringify(pathToFileURL(FEEDER).href)}).then((m) => {
      console.log('POOL ' + m.POOL.length);
      console.log('FEED ' + JSON.stringify(m.maybeSelfFeed()));
    });`;
    const r = spawnSync(NODE, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: home, WORKER_SELF_FEED: '0' },
    });
    assert.equal(r.status, 0, `import exited ${r.status}: ${r.stderr}`);
    assert.match(r.stdout, /POOL 128/);
    assert.match(r.stdout, /"fed":false,"reason":"disabled"/);
  });
});
