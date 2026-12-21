// A06: temporal edges (validAt/invalidAt) for the memory knowledge graph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createMemoryGraphEntities,
  createMemoryGraphRelations,
  invalidateMemoryGraphRelation,
  normalizeRelationRecord,
  openMemoryGraph,
  readMemoryGraph,
  relationHistory,
  searchMemoryGraph,
} from '../harness/core/memory.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-temporal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedGraph(file, project = 'demo') {
  createMemoryGraphEntities([
    { name: 'Service', entityType: 'service', observations: ['billing'] },
    { name: 'Postgres', entityType: 'db', observations: [] },
  ], { file, project });
}

test('A06: relation aliases valid_at/invalid_at map to validAt/invalidAt and default validAt=now', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'graph.jsonl');
  seedGraph(file);

  const normalized = normalizeRelationRecord({
    from: 'Service',
    to: 'Postgres',
    relationType: 'uses',
    valid_at: '2026-01-01T00:00:00.000Z',
    invalid_at: '2026-02-01T00:00:00.000Z',
    project: 'demo',
  });
  assert.equal(normalized.validAt, '2026-01-01T00:00:00.000Z');
  assert.equal(normalized.invalidAt, '2026-02-01T00:00:00.000Z');

  const alias = createMemoryGraphRelations([{
    from: 'Service', to: 'Postgres', relationType: 'uses',
    valid_at: '2026-01-01T00:00:00.000Z',
  }], { file, project: 'demo' });
  assert.equal(alias.created.length, 1);
  assert.equal(alias.created[0].validAt, '2026-01-01T00:00:00.000Z');
  assert.equal(alias.created[0].invalidAt, null);

  const before = Date.now();
  const def = createMemoryGraphRelations([{
    from: 'Service', to: 'Other', relationType: 'calls',
  }], { file, project: 'demo' });
  assert.equal(def.created.length, 1);
  const validMs = Date.parse(def.created[0].validAt);
  assert.ok(Number.isFinite(validMs) && validMs >= before - 5, 'validAt defaults to now');
  assert.ok(Math.abs(validMs - Date.now()) < 5000);
  assert.equal(def.created[0].invalidAt, null);
});

test('A06: validity window boundaries filter read/search/open asOf', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'graph.jsonl');
  seedGraph(file);
  const created = createMemoryGraphRelations([{
    from: 'Service', to: 'Postgres', relationType: 'uses',
    validAt: '2026-01-01T00:00:00.000Z',
    invalidAt: '2026-02-01T00:00:00.000Z',
  }], { file, project: 'demo' });
  assert.equal(created.created.length, 1);

  const at = (asOf) => readMemoryGraph({ file, project: 'demo', asOf }).relations.length;
  assert.equal(at('2025-12-31T23:59:59.999Z'), 0, 'before validAt excluded');
  assert.equal(at('2026-01-01T00:00:00.000Z'), 1, 'validAt boundary is inclusive');
  assert.equal(at('2026-01-31T23:59:59.999Z'), 1, 'inside window included');
  assert.equal(at('2026-02-01T00:00:00.000Z'), 0, 'invalidAt boundary is exclusive');
  assert.equal(at(undefined), 0, 'default asOf=now excludes expired edge');

  assert.equal(searchMemoryGraph('Service', { file, project: 'demo', asOf: '2026-01-15T00:00:00.000Z' }).relations.length, 1);
  assert.equal(searchMemoryGraph('Service', { file, project: 'demo', asOf: '2026-02-15T00:00:00.000Z' }).relations.length, 0);
  assert.equal(openMemoryGraph(['Service'], { file, project: 'demo', asOf: '2026-01-15T00:00:00.000Z' }).relations.length, 1);
  assert.equal(openMemoryGraph(['Service'], { file, project: 'demo', asOf: '2026-02-15T00:00:00.000Z' }).relations.length, 0);
});

test('A06: invalidation hides the edge at now but preserves history and past asOf', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'graph.jsonl');
  seedGraph(file);
  fs.appendFileSync(file, 'garbage line\n');
  createMemoryGraphRelations([{
    from: 'Service', to: 'Postgres', relationType: 'uses',
    validAt: '2026-01-01T00:00:00.000Z',
  }], { file, project: 'demo' });

  const inv = invalidateMemoryGraphRelation({
    from: 'Service', to: 'Postgres', relationType: 'uses',
  }, { file, project: 'demo', at: '2026-03-01T00:00:00.000Z', reason: 'migrated' });
  assert.equal(inv.invalidated, 1);
  assert.equal(inv.relations[0].invalidAt, '2026-03-01T00:00:00.000Z');

  assert.equal(readMemoryGraph({ file, project: 'demo' }).relations.length, 0, 'hidden at now');
  assert.equal(
    readMemoryGraph({ file, project: 'demo', asOf: '2026-02-28T00:00:00.000Z' }).relations.length,
    1,
    'visible before invalidation',
  );
  assert.equal(
    readMemoryGraph({ file, project: 'demo', asOf: '2026-03-01T00:00:00.000Z' }).relations.length,
    0,
    'hidden at invalidAt boundary',
  );

  const history = relationHistory({ file, project: 'demo' });
  assert.ok(Array.isArray(history));
  assert.equal(history.length, 1);
  assert.equal(history.relations.length, 1);
  assert.equal(history[0].invalidAt, '2026-03-01T00:00:00.000Z');
  assert.equal(relationHistory({ file, project: 'demo', asOf: '2026-02-28T00:00:00.000Z' }).length, 1);
  assert.equal(relationHistory({ file, project: 'demo', asOf: '2026-03-02T00:00:00.000Z' }).length, 0);

  // Idempotent: already-invalidated edges are not re-invalidated.
  assert.equal(invalidateMemoryGraphRelation({
    from: 'Service', to: 'Postgres', relationType: 'uses',
  }, { file, project: 'demo' }).invalidated, 0);

  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.split('\n').includes('garbage line'), 'unreadable line preserved on rewrite');
});

test('A06: an invalidated edge can be re-added, an active duplicate is still skipped', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'graph.jsonl');
  seedGraph(file);
  const relation = {
    from: 'Service', to: 'Postgres', relationType: 'uses',
    validAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(createMemoryGraphRelations([relation], { file, project: 'demo' }).created.length, 1);
  assert.equal(createMemoryGraphRelations([relation], { file, project: 'demo' }).skipped[0].reason, 'exists');

  invalidateMemoryGraphRelation(relation, { file, project: 'demo', at: '2026-03-01T00:00:00.000Z' });
  const readded = createMemoryGraphRelations([{
    ...relation,
    validAt: '2026-04-01T00:00:00.000Z',
  }], { file, project: 'demo' });
  assert.equal(readded.created.length, 1, 'expired edge can be re-added as a new valid edge');
  assert.equal(readded.created[0].validAt, '2026-04-01T00:00:00.000Z');

  const current = readMemoryGraph({ file, project: 'demo' }).relations;
  assert.equal(current.length, 1);
  assert.equal(current[0].validAt, '2026-04-01T00:00:00.000Z');
  assert.equal(relationHistory({ file, project: 'demo' }).length, 2);
});

test('A06: legacy relation rows without timestamps stay valid at any asOf', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'graph.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'entity', name: 'Old', entityType: 'svc', observations: [], project: 'legacy' }),
    JSON.stringify({ type: 'entity', name: 'Db', entityType: 'db', observations: [], project: 'legacy' }),
    JSON.stringify({ type: 'relation', from: 'Old', to: 'Db', relationType: 'uses', project: 'legacy' }),
  ].join('\n') + '\n');

  const read = readMemoryGraph({ file, project: 'legacy' });
  assert.equal(read.relations.length, 1);
  assert.equal(read.relations[0].validAt, null);
  assert.equal(read.relations[0].invalidAt, null);
  assert.equal(readMemoryGraph({ file, project: 'legacy', asOf: '2000-01-01T00:00:00.000Z' }).relations.length, 1);
  assert.equal(searchMemoryGraph('Old', { file, project: 'legacy', asOf: '2000-01-01T00:00:00.000Z' }).relations.length, 1);
  assert.equal(openMemoryGraph(['Old'], { file, project: 'legacy', asOf: '2000-01-01T00:00:00.000Z' }).relations.length, 1);
  assert.equal(relationHistory({ file, project: 'legacy' }).length, 1);
});
