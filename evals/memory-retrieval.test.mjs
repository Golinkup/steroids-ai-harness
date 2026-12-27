// M6: retrieval eval — a real gold set of (query -> expected memory) pairs
// scored with the same scorer/CLI the harness ships. Also covers M1's
// AgentMemory.consolidate() dedupe path directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentMemory } from '../harness/core/memory.mjs';
import { MemoryRetrieval, scoreRetrievalGold } from '../harness/core/retrieval.mjs';

const NOW = new Date().toISOString();

function goldMemory() {
  const memory = new AgentMemory();
  memory.semantic.facts.push(
    {
      id: 'fact-deploy-pm2', content: 'production deploy runs pm2 on the staging vm',
      tags: ['deploy', 'ops'], confidence: 1, createdAt: NOW, updatedAt: NOW,
    },
    {
      id: 'fact-billing-postgres', content: 'billing service stores invoices in postgres',
      tags: ['billing', 'db'], confidence: 1, createdAt: NOW, updatedAt: NOW,
    },
    {
      id: 'fact-fonts-cache', content: 'checkout page caches fonts for thirty days',
      tags: ['web', 'cache'], confidence: 1, createdAt: NOW, updatedAt: NOW,
    },
    {
      id: 'fact-auth-jwt', content: 'api authenticates requests with short lived jwt tokens',
      tags: ['auth', 'security'], confidence: 1, createdAt: NOW, updatedAt: NOW,
    },
  );
  memory.episodic.events.push({
    id: 'evt-redis', type: 'step_failed', timestamp: NOW,
    content: 'incident: redis failover timeout during tuesday deploy',
  });
  memory.procedural.workflows.push({
    id: 'proc-release', name: 'release pipeline',
    steps: [{ action: 'run contract checks' }, { action: 'publish changelog' }],
    successCount: 4, failureCount: 0, lastRun: NOW,
  });
  memory.working.contextWindow.push('owner prefers concise status updates');
  return memory;
}

export const GOLD_SET = [
  { name: 'deploy fact', query: 'production deploy pm2 staging', expected: 'fact-deploy-pm2', topK: 3 },
  { name: 'billing fact', query: 'billing invoices postgres', expected: 'fact-billing-postgres', topK: 3 },
  { name: 'font cache fact', query: 'checkout fonts cache days', expected: 'fact-fonts-cache', topK: 3 },
  { name: 'auth fact', query: 'api jwt tokens authenticate', expected: 'fact-auth-jwt', topK: 3 },
  { name: 'episodic incident', query: 'redis failover timeout', expected: 'evt-redis', topK: 3 },
  { name: 'procedural pipeline', query: 'release pipeline contract checks', expected: 'proc-release', topK: 3 },
  { name: 'working preference', query: 'concise status updates', expected: 'owner prefers concise', topK: 3, types: ['working'] },
];

test('M6: gold set of query -> expected memory pairs scores against retrieval', async () => {
  const retrieval = new MemoryRetrieval(goldMemory(), { maxTokens: 4000 });
  const report = await scoreRetrievalGold(retrieval, GOLD_SET, { topK: 3 });
  assert.equal(report.total, GOLD_SET.length);
  assert.equal(report.failed, 0, JSON.stringify(report.results.filter((r) => !r.passed), null, 2));
  assert.equal(report.score, 1);
  for (const result of report.results) {
    assert.equal(result.passed, true, `${result.name} missed: ${JSON.stringify(result.top)}`);
    assert.ok(result.rank >= 0 && result.rank < 3, `${result.name} rank ${result.rank}`);
  }
  // A miss still reports honestly as a failure (no inflated score).
  const miss = await scoreRetrievalGold(retrieval, [
    { name: 'missing', query: 'deploy pm2', expected: 'kubernetes cluster', topK: 3 },
  ]);
  assert.equal(miss.score, 0);
  assert.equal(miss.results[0].rank, -1);
});

test('M6 CLI: --gold scores the gold fixture via memory-recall.mjs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-gold-'));
  try {
    const fixture = path.join(dir, 'gold.json');
    fs.writeFileSync(fixture, JSON.stringify([
      {
        name: 'deploy fact',
        memories: [
          { type: 'semantic', id: 'fact-deploy-pm2', content: 'production deploy runs pm2 on the staging vm', tags: ['deploy', 'ops'] },
          { type: 'semantic', id: 'fact-fonts-cache', content: 'checkout page caches fonts for thirty days', tags: ['web'] },
        ],
        query: 'production deploy pm2',
        expected: 'fact-deploy-pm2',
        topK: 2,
      },
    ]));
    const { spawnSync } = await import('node:child_process');
    const { NODE } = await import('../node-bin.mjs');
    const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
    const res = spawnSync(NODE, [path.join(root, 'memory-recall.mjs'), '--gold', fixture], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, STEROIDS_GLOBAL_MEMORY: '', STEROIDS_MEMORY_STATE: '' },
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.total, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.score, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: AgentMemory.consolidate merges near-duplicate semantic facts instead of appending', async () => {
  const memory = new AgentMemory();
  await memory.record({ type: 'semantic', content: 'deploy uses pm2 on the staging vm', tags: ['ops'], confidence: 0.5 });
  await memory.record({ type: 'semantic', content: 'deploy uses pm2 on the staging vm now', tags: ['prod'], confidence: 0.9 });
  await memory.record({ type: 'semantic', content: 'checkout caches fonts for thirty days', tags: ['web'], confidence: 1 });
  await memory.processWriteQueue();
  assert.equal(memory.semantic.facts.length, 3);

  await memory.consolidate();
  assert.equal(memory.semantic.facts.length, 2, 'near-duplicate facts must collapse');
  const merged = memory.semantic.facts.find((f) => /pm2/.test(f.content));
  assert.ok(merged);
  assert.match(merged.content, /staging vm now/);
  assert.deepEqual([...merged.tags].sort(), ['ops', 'prod']);
  assert.ok(merged.mergedFrom.length >= 2);
  assert.ok(Number.isFinite(merged.importance));
});
