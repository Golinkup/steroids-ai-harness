// X5: `steroids queue` viewer — ages, stuck warnings, read-only and hermetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatAge, readQueueFile, computeQueueView, renderQueueView, queueViewJson, cmdQueueView,
} from '../harness/cli/queue-view.mjs';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60 * 1000).toISOString();

function tempFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-qview-'));
  const file = path.join(dir, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}

const QUEUE = {
  nextId: 8,
  items: [
    { id: 'queue-1', goal: 'fix login flow', status: 'active', checks: ['npm test'], claimedAt: minutesAgo(52), createdAt: minutesAgo(60) },
    { id: 'queue-2', goal: 'add docs', status: 'active', checks: ['node --test'], claimedAt: minutesAgo(5), createdAt: minutesAgo(10) },
    { id: 'queue-3', goal: 'needs human ack', status: 'waiting', checks: ['a', 'b'], waitingSince: minutesAgo(180), createdAt: minutesAgo(200) },
    { id: 'queue-4', goal: 'stale pending', status: 'pending', checks: ['npm test'], approvedAt: minutesAgo(25 * 60), createdAt: minutesAgo(30 * 60) },
    { id: 'queue-5', goal: 'waiting approval', status: 'proposed', checks: ['echo ok'], createdAt: minutesAgo(120) },
  ],
};

test('formatAge renders seconds, minutes, hours and days', () => {
  assert.equal(formatAge(0), '0s');
  assert.equal(formatAge(45_000), '45s');
  assert.equal(formatAge(200_000), '3m 20s');
  assert.equal(formatAge(2 * 3_600_000 + 5 * 60_000), '2h 5m');
  assert.equal(formatAge(86_400_000 + 3 * 3_600_000), '1d 3h');
});

test('readQueueFile handles missing, malformed and valid state without throwing', () => {
  assert.equal(readQueueFile(tempFile('absent.json')).exists, false);
  assert.equal(readQueueFile(tempFile('missing.json')).items.length, 0);

  const bad = readQueueFile(tempFile('bad.json', '{oops'));
  assert.equal(bad.exists, true);
  assert.match(bad.error, /invalid queue JSON/);

  const wrong = readQueueFile(tempFile('wrong.json', '{"nextId":1,"items":"nope"}'));
  assert.equal(wrong.exists, true);
  assert.match(wrong.error, /items array/);

  const array = readQueueFile(tempFile('array.json', '[]'));
  assert.match(array.error, /must be a JSON object/);

  const ok = readQueueFile(tempFile('ok.json', JSON.stringify(QUEUE)));
  assert.equal(ok.error, null);
  assert.equal(ok.items.length, 5);
  assert.equal(ok.nextId, 8);
});

test('computeQueueView reports ages and stuck warnings with thresholds', () => {
  const view = computeQueueView(QUEUE, { now: NOW, env: {} });
  assert.equal(view.summary.total, 5);
  assert.equal(view.summary.active, 2);
  assert.equal(view.summary.pending, 1);
  assert.equal(view.summary.waiting, 1);
  assert.equal(view.summary.proposed, 1);
  assert.equal(view.summary.activeSlots, 2);
  assert.equal(view.summary.maxActive, 3);
  assert.equal(view.summary.slotsFull, false);

  const byId = Object.fromEntries(view.items.map((it) => [it.id, it]));
  assert.equal(byId['queue-1'].age, '52m 0s');
  assert.ok(byId['queue-1'].warnings.some((w) => w.code === 'stuck-active' && w.stuck));
  assert.equal(byId['queue-2'].warnings.length, 0);
  assert.ok(byId['queue-3'].warnings.some((w) => w.code === 'stuck-waiting'));
  assert.ok(byId['queue-4'].warnings.some((w) => w.code === 'stuck-pending'));
  assert.equal(byId['queue-5'].warnings.length, 0);
  assert.equal(view.summary.stuck, 3);
  assert.equal(view.summary.warnings, 3);

  // Threshold overrides from the environment change what counts as stuck.
  const relaxed = computeQueueView(QUEUE, { now: NOW, env: { FREEQUEUE_CLAIM_TTL_MS: String(120 * 60 * 1000) } });
  assert.equal(relaxed.items[0].warnings.length, 0);
});

test('active missing checks and missing timestamps are flagged', () => {
  const view = computeQueueView({
    items: [
      { id: 'a', goal: 'g', status: 'active', checks: [], claimedAt: minutesAgo(1) },
      { id: 'b', goal: 'g', status: 'pending', createdAt: 'not-a-date' },
    ],
  }, { now: NOW, env: {} });
  assert.ok(view.items[0].warnings.some((w) => w.code === 'no-checks'));
  assert.ok(view.items[1].warnings.some((w) => w.code === 'missing-timestamp'));
  assert.equal(view.items[1].age, '?');
});

test('slotsFull is reported when active count reaches FREEQUEUE_MAX_ACTIVE', () => {
  const items = [1, 2].map((n) => ({ id: `q-${n}`, goal: 'g', status: 'active', checks: ['x'], claimedAt: minutesAgo(1) }));
  const view = computeQueueView({ items }, { now: NOW, env: { FREEQUEUE_MAX_ACTIVE: '2' } });
  assert.equal(view.summary.maxActive, 2);
  assert.equal(view.summary.activeSlots, 2);
  assert.equal(view.summary.slotsFull, true);
  assert.match(renderQueueView(view), /slots 2\/2 full/);
});

test('renderQueueView prints ages, ids, goals and warnings; empty/missing text is honest', () => {
  const view = computeQueueView(QUEUE, { now: NOW, env: {} });
  const text = renderQueueView(view, { file: '/tmp/queue.json', exists: true });
  assert.match(text, /steroids queue — 5 items \(2 active, 1 pending, 1 proposed, 1 waiting\) \| slots 2\/3/);
  assert.match(text, /queue-1\s+active\s+52m 0s\s+checks=1\s+"fix login flow"/);
  assert.match(text, /queue-4\s+pending\s+1d 1h\s+checks=1\s+"stale pending"/);
  assert.match(text, /⚠ active 52m 0s > 45m 0s claim lease/);
  assert.match(text, /warnings: 3 \(3 stuck\)/);
  assert.equal(renderQueueView({ summary: { total: 0 }, items: [], warnings: [] }, { file: 'q.json', exists: true }).includes('(empty)'), true);
  assert.match(renderQueueView({ summary: { total: 0 }, items: [], warnings: [] }, { exists: false }), /no queue state/);
});

test('cmdQueueView renders a hermetic temp queue file and stable JSON', async () => {
  const file = tempFile('queue.json', JSON.stringify(QUEUE));
  const out = [];
  const code = await cmdQueueView([], { file, env: {}, now: NOW, write: (s) => out.push(s) });
  assert.equal(code, 0);
  const text = out.join('');
  assert.match(text, /fix login flow/);
  assert.match(text, /stuck/);
  assert.equal(text.endsWith('\n'), true);

  const jsonOut = [];
  const env = { STEROIDS_QUEUE_FILE: file };
  const jcode = await cmdQueueView(['--json'], { env, now: NOW, write: (s) => jsonOut.push(s) });
  assert.equal(jcode, 0);
  const parsed = JSON.parse(jsonOut.join(''));
  assert.equal(parsed.schema, 'steroids.queue-view.v1');
  assert.equal(parsed.exists, true);
  assert.equal(parsed.summary.total, 5);
  assert.equal(parsed.items.length, 5);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).sort(), 'JSON keys are sorted');
  assert.deepEqual(queueViewJson(parsed, { file, exists: true }).file, file);
});

test('cmdQueueView: missing state exits 0, malformed state exits 1 with a message', async () => {
  const env = { STEROIDS_QUEUE_FILE: tempFile('none.json') };
  const out = [];
  assert.equal(await cmdQueueView([], { env, write: (s) => out.push(s) }), 0);
  assert.match(out.join(''), /no queue state/);

  const jsonOut = [];
  assert.equal(await cmdQueueView(['--json'], { env, write: (s) => jsonOut.push(s) }), 0);
  const parsed = JSON.parse(jsonOut.join(''));
  assert.equal(parsed.exists, false);
  assert.equal(parsed.summary.total, 0);

  const err = [];
  const badFile = tempFile('bad.json', '{not json');
  const code = await cmdQueueView(['--file', badFile], { env: {}, write: () => {}, writeError: (s) => err.push(s) });
  assert.equal(code, 1);
  assert.match(err.join(''), /invalid queue JSON/);
});
