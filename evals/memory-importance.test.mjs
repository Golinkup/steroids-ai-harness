// A04: importance scoring, mem0-style update decisions, LangMem-style merge
// summarization and consolidation integration (deterministic, zero deps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentMemory,
  appendGlobalMemory,
  consolidateGlobalMemory,
  decideMemoryUpdate,
  normalizeGlobalMemoryRow,
  normalizeMemoryImportance,
  readGlobalMemoryRows,
  scoreMemoryImportance,
  summarizeMemories,
  summarizeMergedMemory,
} from '../harness/core/memory.mjs';
import { MemoryConsolidation } from '../harness/core/consolidation.mjs';
import { MemoryRetrieval } from '../harness/core/retrieval.mjs';

const NOW = '2026-12-21T00:00:00.000Z';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-importance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('A04: scoreMemoryImportance is bounded 0..1 and reacts to every heuristic', () => {
  const base = { content: 'deploy uses pm2 on staging', confidence: 0.5, createdAt: NOW };
  const fresh = scoreMemoryImportance(base, { now: NOW });
  assert.ok(fresh >= 0 && fresh <= 1);

  const stale = scoreMemoryImportance(
    { ...base, createdAt: '2025-01-01T00:00:00.000Z' },
    { now: NOW },
  );
  assert.ok(stale < fresh, 'stale memory scores below fresh memory');

  const explicit = scoreMemoryImportance({ ...base, importance: 1 }, { now: NOW });
  assert.ok(explicit > fresh, 'explicit importance raises the score');

  const accessed = scoreMemoryImportance({ ...base, accessCount: 5, retrievalCount: 4 }, { now: NOW });
  assert.ok(accessed > fresh, 'access/retrieval count raises the score');

  const genericTag = scoreMemoryImportance({ ...base, tags: ['ops'] }, { now: NOW });
  const keyTag = scoreMemoryImportance({ ...base, tags: ['important', 'pinned'] }, { now: NOW });
  assert.ok(genericTag > fresh, 'tags boost');
  assert.ok(keyTag > genericTag, 'important tags boost more');

  const penalized = scoreMemoryImportance(
    { ...base, importance: 1, tags: ['important'], duplicatePenalty: 0.5 },
    { now: NOW },
  );
  assert.ok(penalized < scoreMemoryImportance({ ...base, importance: 1, tags: ['important'] }, { now: NOW }));
  assert.ok(penalized >= 0);
  assert.equal(scoreMemoryImportance({ ...base, duplicateCount: 3 }, { now: NOW }) < fresh, true);
  assert.equal(scoreMemoryImportance(null), 0);
});

test('A04: old rows without importance are normalized and stored with a score', (t) => {
  const dir = tempDir(t);
  const normalized = normalizeGlobalMemoryRow(
    { content: 'old fact without a score', project: 'p', createdAt: '2026-01-01T00:00:00.000Z' },
    { now: NOW },
  );
  assert.ok(Number.isFinite(normalized.importance));
  assert.ok(normalized.importance >= 0 && normalized.importance <= 1);

  const explicit = normalizeGlobalMemoryRow(
    { content: 'explicit', project: 'p', importance: 0.77 },
    { now: NOW },
  );
  assert.equal(explicit.importance, 0.77);

  const file = path.join(dir, 'memory.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({
    id: 'legacy', project: 'p', type: 'semantic', content: 'legacy row no score',
    tags: ['ops'], createdAt: '2026-01-01T00:00:00.000Z',
  })}\n`);
  const rows = readGlobalMemoryRows(file);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].importance >= 0 && rows[0].importance <= 1);

  const stored = appendGlobalMemory({ content: 'new fact', project: 'p', importance: 0.9 }, { file });
  assert.equal(stored.importance, 0.9);
  assert.equal(normalizeMemoryImportance({ content: 'x', importance: -4 }).importance >= 0, true);
});

test('A04: importance drives retrieval ranking and consolidation normalization', async () => {
  const memory = new AgentMemory();
  const now = new Date().toISOString();
  memory.semantic.facts.push(
    {
      id: 'low', content: 'cache uses redis for sessions', confidence: 1,
      tags: [], importance: 0.1, createdAt: now, updatedAt: now,
    },
    {
      id: 'high', content: 'cache uses redis for sessions too', confidence: 1,
      tags: ['important', 'pinned'], importance: 1, createdAt: now, updatedAt: now,
    },
  );
  const hits = await new MemoryRetrieval(memory).retrieveSemantic('redis sessions', 10);
  assert.equal(hits[0].id, 'high', 'higher importance ranks first');
  assert.equal(hits[0].importance, 1);

  const legacy = new AgentMemory();
  legacy.semantic.facts.push({ content: 'legacy no importance', confidence: 0.8 });
  await legacy.consolidate();
  assert.ok(Number.isFinite(legacy.semantic.facts[0].importance), 'consolidate normalizes missing score');
  assert.ok(legacy.semantic.facts[0].importance >= 0 && legacy.semantic.facts[0].importance <= 1);
});

test('A04: decideMemoryUpdate returns ADD/UPDATE/DELETE/NOOP with target id and reason', () => {
  const existing = [{ id: 'mem-1', content: 'service uses postgres' }];
  const same = decideMemoryUpdate('service uses postgres', existing);
  assert.equal(same.action, 'NOOP');
  assert.equal(same.targetId, 'mem-1');
  assert.match(same.reason, /near-duplicate|present/);

  const detail = decideMemoryUpdate('deploy uses pm2 on the staging vm now', [
    { id: 'mem-2', content: 'deploy uses pm2 on the staging vm' },
  ]);
  assert.equal(detail.action, 'UPDATE');
  assert.equal(detail.targetId, 'mem-2');
  assert.match(detail.reason, /detail|duplicate/);

  const contradiction = decideMemoryUpdate('service uses mysql', existing);
  assert.equal(contradiction.action, 'UPDATE');
  assert.equal(contradiction.targetId, 'mem-1');
  assert.equal(contradiction.conflict, true);
  assert.match(contradiction.reason, /contradiction/);

  const negation = decideMemoryUpdate('service does not use postgres', existing);
  assert.equal(negation.action, 'DELETE');
  assert.equal(negation.targetId, 'mem-1');
  assert.equal(negation.conflict, true);

  const fresh = decideMemoryUpdate('billing uses redis', existing);
  assert.equal(fresh.action, 'ADD');
  assert.equal(fresh.targetId, null);
  assert.match(fresh.reason, /new information/);

  const empty = decideMemoryUpdate('', existing);
  assert.equal(empty.action, 'NOOP');
  assert.equal(empty.targetId, null);
});

test('A04: summarizeMergedMemory keeps most informative content, metadata and importance', () => {
  const merged = summarizeMergedMemory([
    {
      id: 'a', content: 'deploy uses pm2', tags: ['ops'], confidence: 0.4,
      metadata: { source: 'manual', region: 'eu' }, accessCount: 2,
    },
    {
      id: 'b', content: 'deploy uses pm2 on the staging vm', tags: ['prod', 'ops'],
      confidence: 0.9, metadata: { region: 'us', extra: true }, accessCount: 3,
    },
  ], { now: NOW });
  assert.equal(merged.content, 'deploy uses pm2 on the staging vm', 'longer/informative content wins');
  assert.deepEqual([...merged.tags].sort(), ['ops', 'prod']);
  assert.equal(merged.confidence, 0.9);
  assert.equal(merged.accessCount, 5);
  assert.deepEqual(merged.metadata, { source: 'manual', region: 'us', extra: true });
  assert.deepEqual([...merged.mergedFrom].sort(), ['a', 'b']);
  assert.ok(merged.importance >= 0 && merged.importance <= 1);
  assert.equal(summarizeMemories, summarizeMergedMemory);

  const preferred = summarizeMergedMemory([
    { id: 'old', content: 'service uses postgres' },
    { id: 'new', content: 'service uses mysql' },
  ], { now: NOW, preferContent: 'service uses mysql' });
  assert.equal(preferred.content, 'service uses mysql');
});

test('A04: MemoryConsolidation applies update decisions and summary on merge', async () => {
  const memory = new AgentMemory();
  memory.semantic.facts.push(
    {
      id: 'a', content: 'billing service uses postgres', confidence: 0.5,
      tags: ['db'], updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'b', content: 'billing service uses mysql', confidence: 0.8,
      tags: ['prod'], updatedAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-02-01T00:00:00.000Z',
    },
  );
  const consolidation = new MemoryConsolidation(memory);
  const results = await consolidation.consolidate({ extractPatterns: false, buildProcedural: false });
  assert.equal(memory.semantic.facts.length, 1, 'contradiction updated in place instead of piling up');
  assert.match(memory.semantic.facts[0].content, /mysql/);
  assert.ok(memory.semantic.facts[0].importance >= 0 && memory.semantic.facts[0].importance <= 1);
  assert.ok(results.factsMerged >= 1);
});

test('A04: consolidateGlobalMemory merges contradictions and carries importance', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'memory.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({
      id: 'a', project: 'p', type: 'semantic', content: 'service uses postgres',
      tags: ['db'], confidence: 0.5, createdAt: '2026-01-01T00:00:00.000Z', source: 'test',
    }),
    JSON.stringify({
      id: 'b', project: 'p', type: 'semantic', content: 'service uses mysql',
      tags: ['prod'], confidence: 0.9, createdAt: '2026-02-01T00:00:00.000Z', source: 'test',
    }),
  ].join('\n') + '\n');
  const res = consolidateGlobalMemory({ file });
  assert.equal(res.merged, 1);
  const rows = readGlobalMemoryRows(file);
  assert.equal(rows.length, 1);
  assert.match(rows[0].content, /mysql/);
  assert.deepEqual([...rows[0].tags].sort(), ['db', 'prod']);
  assert.equal(rows[0].confidence, 0.9);
  assert.ok(Number.isFinite(rows[0].importance) && rows[0].importance >= 0 && rows[0].importance <= 1);
  assert.deepEqual([...rows[0].mergedFrom].sort(), ['a', 'b']);
});
