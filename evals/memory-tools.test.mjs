// Hermetic regression tests for the durable memory surface:
// M3 cross-project recall, M5 budget-aware retrieval, M6 retrieval gold-set
// eval, file persistence honesty, knowledge graph, CLI flags and the MCP
// server (stdio + direct handlers). Every test uses temp dirs only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE } from '../node-bin.mjs';
import {
  AgentMemory,
  appendGlobalMemory,
  consolidateGlobalMemory,
  createMemoryGraphEntities,
  addMemoryGraphObservations,
  createMemoryGraphRelations,
  searchMemoryGraph,
  openMemoryGraph,
  readMemoryGraph,
  readGlobalMemoryRows,
} from '../harness/core/memory.mjs';
import { MemoryRetrieval, scoreRetrievalGold } from '../harness/core/retrieval.mjs';
import { tools, callTool, handleRequest } from '../steroids-mcp.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RECALL = path.join(ROOT, 'memory-recall.mjs');
const MCP = path.join(ROOT, 'steroids-mcp.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    // Ensure any ambient overrides don't leak into hermetic tests.
    STEROIDS_GLOBAL_MEMORY: '',
    STEROIDS_MEMORY_STATE: '',
    STEROIDS_MEMORY_GRAPH: '',
    STEROIDS_PROJECT: '',
    ...extra,
  };
}

function runCli(args, { home, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [RECALL, ...args], { env: cleanEnv(home, env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Minimal JSON-RPC stdio client for the real server process.
function startMcp(home, env = {}) {
  const child = spawn(NODE, [MCP], { env: cleanEnv(home, env), stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const unsolicited = [];
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else {
        unsolicited.push(msg);
      }
    }
  });
  child.stderr.on('data', () => {});
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  const call = async (name, args) => {
    const msg = await request('tools/call', { name, arguments: args });
    return { ...msg, parsed: msg.result ? JSON.parse(msg.result.content[0].text) : null };
  };
  const close = () => new Promise((resolve) => {
    child.once('close', resolve);
    child.kill('SIGTERM');
  });
  return { child, request, notify, call, close, unsolicited };
}

test('M5: budget-aware retrieval packs by real text size and reports dropped items', async () => {
  const memory = new AgentMemory();
  const now = new Date().toISOString();
  memory.semantic.facts.push(
    { id: 'f1', content: `alpha ${'x'.repeat(40)}`, tags: [], confidence: 1, createdAt: now, updatedAt: now },
    { id: 'f2', content: `alpha ${'y'.repeat(400)}`, tags: [], confidence: 1, createdAt: now, updatedAt: now },
    { id: 'f3', content: `alpha short fact`, tags: [], confidence: 1, createdAt: now, updatedAt: now },
  );
  const retrieval = new MemoryRetrieval(memory, { maxTokens: 500 });
  const out = await retrieval.retrieveBudgeted('alpha', { minScore: 0, limit: 10, useCache: false, maxTokens: 30 });
  assert.equal(out.budget.maxTokens, 30);
  assert.ok(out.budget.usedTokens <= 30, `used ${out.budget.usedTokens}`);
  assert.ok(out.budget.dropped >= 1, 'oversized item must be dropped, not silently blow budget');
  assert.ok(out.budget.estimated, true);
  assert.ok(out.items.every((item) => !item.content.includes('y'.repeat(50))), 'long item should not fit in 30 tokens');
  // packToBudget keeps order and skips non-fitting entries.
  const packed = retrieval.packToBudget([
    { content: 'a'.repeat(80) },
    { content: 'tiny' },
  ], 10);
  assert.equal(packed.items.length, 1);
  assert.equal(packed.items[0].content, 'tiny');
  assert.equal(packed.dropped, 1);
  assert.equal(packed.usedTokens, 1);
  // Legacy truncateToTokenBudget wrapper still returns an array.
  assert.ok(Array.isArray(retrieval.truncateToTokenBudget([{ content: 'abc' }], 10)));
});

test('M6: scoreRetrievalGold scores hits/misses and returns null on an empty set', async () => {
  const memory = new AgentMemory();
  const now = new Date().toISOString();
  memory.semantic.facts.push(
    { id: 'fact-deploy', content: 'deploy uses pm2 on the staging vm', tags: ['ops'], confidence: 1, createdAt: now, updatedAt: now },
    { id: 'fact-fonts', content: 'checkout page caches fonts', tags: ['web'], confidence: 1, createdAt: now, updatedAt: now },
  );
  const retrieval = new MemoryRetrieval(memory);
  const report = await scoreRetrievalGold(retrieval, [
    { name: 'hit', query: 'deploy pm2', expected: 'pm2', topK: 3 },
    { name: 'miss', query: 'deploy pm2', expected: 'kubernetes', topK: 3 },
  ]);
  assert.equal(report.total, 2);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.score, 0.5);
  assert.equal(report.results[0].passed, true);
  assert.ok(report.results[0].rank >= 0);
  assert.equal(report.results[1].passed, false);
  const empty = await scoreRetrievalGold(retrieval, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.score, null, 'empty gold set must not claim a perfect score');
});

test('M6 CLI: --gold scores a fixture and exits non-zero on failure', async (t) => {
  const dir = tempDir(t);
  const fixture = path.join(dir, 'gold.json');
  fs.writeFileSync(fixture, JSON.stringify([
    {
      name: 'finds deploy fact',
      memories: [
        { type: 'semantic', content: 'deploy uses pm2 on the staging vm', tags: ['ops'] },
        { type: 'semantic', content: 'checkout page caches fonts', tags: ['web'] },
      ],
      query: 'deploy pm2',
      expected: 'pm2',
      topK: 2,
    },
  ]));
  const ok = await runCli(['--gold', fixture], { home: dir });
  assert.equal(ok.code, 0, ok.stderr);
  const report = JSON.parse(ok.stdout);
  assert.equal(report.total, 1);
  assert.equal(report.score, 1);

  const badFixture = path.join(dir, 'bad.json');
  fs.writeFileSync(badFixture, JSON.stringify([
    {
      name: 'expects missing fact',
      memories: [{ type: 'semantic', content: 'deploy uses pm2 on the staging vm' }],
      query: 'deploy pm2',
      expected: 'kubernetes',
    },
  ]));
  const bad = await runCli(['--gold', badFixture], { home: dir });
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.stdout).score, 0);
});

test('M3 CLI: --record then --global recall survives separate process restarts and scopes by project/tag', async (t) => {
  const home = tempDir(t);
  // Missing store => honest empty array, never fake rows.
  const missing = await runCli(['--global', '--query', 'widgets'], { home });
  assert.equal(missing.code, 0);
  assert.deepEqual(JSON.parse(missing.stdout), []);

  const rec = await runCli(['--record', 'project alpha uses widgets for billing', '--project', 'alpha', '--tag', 'ui', '--tag', 'billing'], { home });
  assert.equal(rec.code, 0, rec.stderr);
  const row = JSON.parse(rec.stdout);
  assert.equal(row.project, 'alpha');
  assert.deepEqual(row.tags, ['ui', 'billing']);
  assert.ok(fs.existsSync(path.join(home, '.steroids', 'memory.jsonl')), 'entry persisted to ~/.steroids/memory.jsonl');

  // New process reads the persisted entry.
  const hit = await runCli(['--global', '--query', 'widgets', '--project', 'alpha', '--tag', 'ui'], { home });
  assert.equal(hit.code, 0);
  const rows = JSON.parse(hit.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, 'project alpha uses widgets for billing');
  assert.equal(rows[0].project, 'alpha');

  // Wrong project / wrong tag / zero-hit query => [] (no fake matches).
  assert.deepEqual(JSON.parse((await runCli(['--global', '--query', 'widgets', '--project', 'beta'], { home })).stdout), []);
  assert.deepEqual(JSON.parse((await runCli(['--global', '--query', 'widgets', '--tag', 'missing'], { home })).stdout), []);
  assert.deepEqual(JSON.parse((await runCli(['--global', '--query', 'nonexistentterm'], { home })).stdout), []);
});

test('M3 CLI: default local recall output shape is preserved', async (t) => {
  const home = tempDir(t);
  fs.writeFileSync(path.join(home, '.harness-completion.jsonl'), `${JSON.stringify({
    createdAt: '2026-12-19T00:00:00.000Z',
    content: 'deploy uses pm2 on the staging vm',
  })}\n`);
  const res = await runCli(['--query', 'deploy pm2'], { home });
  assert.equal(res.code, 0);
  const rows = JSON.parse(res.stdout);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['content', 'createdAt']);
  assert.equal(rows[0].content, 'deploy uses pm2 on the staging vm');
});

test('global memory consolidate merges near-duplicates and preserves unreadable lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-consolidate-'));
  try {
    const file = path.join(dir, 'memory.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ id: 'a', project: 'p1', type: 'semantic', content: 'deploy uses pm2 on the staging vm', tags: ['ops'], confidence: 0.5, createdAt: '2026-01-01T00:00:00.000Z', source: 'test' }),
      'not json at all',
      JSON.stringify({ id: 'b', project: 'p1', type: 'semantic', content: 'deploy uses pm2 on the staging vm now', tags: ['prod'], confidence: 0.9, createdAt: '2026-02-01T00:00:00.000Z', source: 'test' }),
      JSON.stringify({ id: 'c', project: 'p2', type: 'semantic', content: 'unrelated fact for another project', tags: [], createdAt: '2026-01-01T00:00:00.000Z', source: 'test' }),
    ].join('\n') + '\n');
    const res = consolidateGlobalMemory({ file, threshold: 0.5 });
    assert.equal(res.merged, 1);
    assert.equal(res.before, 3);
    assert.equal(res.after, 2);
    assert.equal(res.preserved, 1);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.split('\n').includes('not json at all'), 'unreadable line rewritten verbatim');
    const rows = readGlobalMemoryRows(file);
    assert.equal(rows.length, 2);
    const merged = rows.find((r) => r.project === 'p1');
    assert.match(merged.content, /staging vm now/);
    assert.deepEqual([...merged.tags].sort(), ['ops', 'prod']);
    assert.equal(merged.confidence, 0.9);
    // Missing file reports existed:false and does not create one.
    const missingFile = path.join(dir, 'missing.jsonl');
    const missing = consolidateGlobalMemory({ file: missingFile });
    assert.equal(missing.existed, false);
    assert.equal(missing.merged, 0);
    assert.equal(fs.existsSync(missingFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentMemory file persistence round-trips and stays honest on missing/corrupt files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-state-'));
  try {
    const file = path.join(dir, 'memory-state.json');
    const fresh = new AgentMemory();
    assert.equal(fresh.loadFromFile(file), false, 'missing file => false (empty memory)');
    assert.equal(fresh.loadFromFile(path.join(dir, 'missing-parent', 'x.json')), false);
    fs.writeFileSync(file, '{not json');
    assert.throws(() => new AgentMemory().loadFromFile(file), /corrupt memory state/);

    const memory = new AgentMemory();
    await memory.record({ type: 'semantic', content: 'deploy uses pm2 on the vm', tags: ['ops'], confidence: 0.8 });
    await memory.record({ type: 'episodic', content: 'ran the deploy step' });
    await memory.processWriteQueue();
    memory.saveToFile(file);

    const loaded = new AgentMemory();
    assert.equal(loaded.loadFromFile(file), true);
    assert.equal(loaded.semantic.facts.length, 1);
    assert.equal(loaded.semantic.facts[0].content, 'deploy uses pm2 on the vm');
    assert.equal(loaded.episodic.events.length, 1);
    const clone = AgentMemory.fromJSON(loaded.toJSON());
    assert.deepEqual(clone.toJSON(), loaded.toJSON());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledge graph: entities, observations, relations, search/open and preserved bad lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-graph-'));
  try {
    const file = path.join(dir, 'memory-graph.jsonl');
    fs.writeFileSync(file, 'garbage line\n');
    const project = 'demo';
    const created = createMemoryGraphEntities([
      { name: 'Steroids', entityType: 'project', observations: ['harness'] },
      { name: 'Steroids', entityType: 'project', observations: ['dup'] },
      { name: 'Vega', entityType: 'model', observations: ['decision server'] },
    ], { file, project });
    assert.equal(created.created.length, 2);
    assert.equal(created.skipped.length, 1);
    assert.equal(created.skipped[0].reason, 'exists');

    const obs = addMemoryGraphObservations([
      { entityName: 'Steroids', contents: ['harness', 'memory tools'] },
      { entityName: 'Missing', contents: ['nope'] },
    ], { file, project });
    assert.deepEqual(obs.results[0].addedObservations, ['memory tools']);
    assert.equal(obs.missing.length, 1);

    const rels = createMemoryGraphRelations([
      { from: 'Steroids', to: 'Vega', relationType: 'uses' },
      { from: 'Steroids', to: 'Vega', relationType: 'uses' },
      { from: '', to: 'Vega', relationType: 'broken' },
    ], { file, project });
    assert.equal(rels.created.length, 1);
    assert.equal(rels.skipped.length, 2);

    const found = searchMemoryGraph('memory tools', { file, project });
    assert.equal(found.entities.length, 1);
    assert.equal(found.entities[0].name, 'Steroids');
    assert.equal(found.relations.length, 1, 'relations touching matched entity are included');
    assert.equal(found.relations[0].relationType, 'uses');

    const opened = openMemoryGraph(['Vega'], { file, project });
    assert.equal(opened.entities.length, 1);
    assert.equal(opened.relations.length, 1);

    // Other project namespace doesn't leak into filtered reads/searches.
    assert.equal(readMemoryGraph({ file, project: 'other' }).entities.length, 0);
    assert.equal(searchMemoryGraph('Vega', { file, project: 'other' }).entities.length, 0);

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.split('\n').includes('garbage line'), 'unreadable graph line preserved verbatim');
    assert.equal(readMemoryGraph({ file, project }).unreadableLines, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server: legacy SIM tool names remain and notifications/unknown methods are spec-correct', async (t) => {
  const home = tempDir(t);
  const client = startMcp(home);
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'steroids-ai-harness');
    const list = await client.request('tools/list');
    const names = list.result.tools.map((x) => x.name);
    for (const legacy of [
      'steroids_memory_report', 'steroids_memory_list', 'steroids_memory_inbox',
      'steroids_memory_note', 'steroids_memory_propose', 'steroids_memory_record',
      'steroids_memory_audit',
    ]) assert.ok(names.includes(legacy), `missing legacy tool ${legacy}`);
    for (const added of [
      'steroids_memory_recall', 'steroids_memory_search', 'steroids_memory_store',
      'steroids_memory_consolidate', 'steroids_memory_global_record',
      'steroids_memory_global_recall', 'steroids_memory_global_consolidate', 'steroids_memory_stats',
      'steroids_memory_graph_create_entities', 'steroids_memory_graph_add_observations',
      'steroids_memory_graph_create_relations', 'steroids_memory_graph_search',
      'steroids_memory_graph_open', 'steroids_memory_graph_read',
    ]) assert.ok(names.includes(added), `missing memory tool ${added}`);

    // Notification gets no reply; only ping's id comes back.
    client.notify('notifications/initialized');
    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(client.unsolicited.length, 0, 'notifications must not produce replies');

    const unknown = await client.request('no/such/method');
    assert.equal(unknown.error.code, -32601);
  } finally {
    await client.close();
  }
});

test('MCP server: store -> restart -> search persists; global record -> recall; empty store honest', async (t) => {
  const home = tempDir(t);

  // Empty store: no fake results.
  const first = startMcp(home);
  try {
    const empty = await first.call('steroids_memory_search', { query: 'anything' });
    assert.equal(empty.result.isError, false);
    assert.equal(empty.parsed.total, 0);
    assert.deepEqual(empty.parsed.items, []);
    assert.equal(empty.parsed.stateLoaded, false);

    const stored = await first.call('steroids_memory_store', {
      content: 'billing service uses postgres for invoices',
      tags: ['db', 'billing'],
      project: 'billing-app',
    });
    assert.equal(stored.result.isError, false, stored.result.content[0].text);
    assert.equal(stored.parsed.stored, true);
    assert.ok(fs.existsSync(path.join(home, '.steroids', 'memory-state.json')), 'state file written');
    assert.ok(fs.existsSync(path.join(home, '.steroids', 'memory.jsonl')), 'global log appended');

    const recorded = await first.call('steroids_memory_global_record', {
      content: 'cross project note about redis caching',
      project: 'billing-app',
      tags: ['cache'],
    });
    assert.equal(recorded.result.isError, false);
    assert.equal(recorded.parsed.project, 'billing-app');
  } finally {
    await first.close();
  }

  // Restart a brand-new server process against the same HOME.
  const second = startMcp(home);
  try {
    const found = await second.call('steroids_memory_search', { query: 'postgres invoices' });
    assert.equal(found.result.isError, false);
    assert.equal(found.parsed.stateLoaded, true);
    assert.ok(found.parsed.total >= 1, 'memory survived process restart');
    assert.match(JSON.stringify(found.parsed.items), /postgres/, 'search returns persisted fact');

    const recalled = await second.call('steroids_memory_global_recall', { query: 'redis caching', project: 'billing-app' });
    assert.equal(recalled.result.isError, false);
    assert.equal(recalled.parsed.length, 1);
    assert.match(recalled.parsed[0].content, /redis caching/);

    const wrongProject = await second.call('steroids_memory_global_recall', { query: 'redis caching', project: 'other-app' });
    assert.deepEqual(wrongProject.parsed, []);

    const recall = await second.call('steroids_memory_recall', { query: 'redis caching', scope: 'global', project: 'billing-app' });
    assert.equal(recall.result.isError, false);
    assert.ok(recall.parsed.some((r) => /redis caching/.test(r.content)));

    const stats = await second.call('steroids_memory_stats', {});
    assert.equal(stats.result.isError, false);
    assert.equal(stats.parsed.stateLoaded, true);
    assert.equal(stats.parsed.paths.state, path.join(home, '.steroids', 'memory-state.json'));
    assert.equal(stats.parsed.paths.global, path.join(home, '.steroids', 'memory.jsonl'));
    assert.ok(stats.parsed.global.entries >= 2);
    assert.ok(stats.parsed.state.semantic.facts >= 1);

    const consolidated = await second.call('steroids_memory_consolidate', {});
    assert.equal(consolidated.result.isError, false);
    assert.ok(consolidated.parsed.state.completedAt);
    assert.ok(consolidated.parsed.global.existed);
    assert.equal(consolidated.parsed.global.merged, 0, 'no false merge claims when nothing is duplicate');
  } finally {
    await second.close();
  }
});

test('MCP server: knowledge graph tools work through stdio and persist', async (t) => {
  const home = tempDir(t);
  const first = startMcp(home);
  try {
    const created = await first.call('steroids_memory_graph_create_entities', {
      entities: [
        { name: 'Harness', entityType: 'service', observations: ['runs evals'] },
        { name: 'Laya', entityType: 'agent', observations: ['rates work'] },
      ],
      project: 'demo',
    });
    assert.equal(created.result.isError, false);
    assert.equal(created.parsed.created.length, 2);

    const rel = await first.call('steroids_memory_graph_create_relations', {
      relations: [{ from: 'Harness', to: 'Laya', relationType: 'reports-to' }],
      project: 'demo',
    });
    assert.equal(rel.parsed.created.length, 1);

    const obs = await first.call('steroids_memory_graph_add_observations', {
      observations: [{ entityName: 'Harness', contents: ['budget aware retrieval'] }],
      project: 'demo',
    });
    assert.equal(obs.parsed.results[0].addedObservations[0], 'budget aware retrieval');
  } finally {
    await first.close();
  }

  const second = startMcp(home);
  try {
    const search = await second.call('steroids_memory_graph_search', { query: 'budget aware', project: 'demo' });
    assert.equal(search.result.isError, false);
    assert.equal(search.parsed.entities.length, 1);
    assert.equal(search.parsed.entities[0].name, 'Harness');
    assert.equal(search.parsed.relations.length, 1);

    const opened = await second.call('steroids_memory_graph_open', { names: ['Laya'], project: 'demo' });
    assert.equal(opened.parsed.entities.length, 1);
    assert.equal(opened.parsed.relations.length, 1);

    const read = await second.call('steroids_memory_graph_read', { project: 'demo' });
    assert.equal(read.parsed.entities.length, 2);
    assert.equal(read.parsed.relations.length, 1);
  } finally {
    await second.close();
  }
});

test('MCP direct API: notifications return null, unknown tool is an error result, missing content rejected', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-mcp-api-'));
  const saved = {};
  const keys = ['STEROIDS_GLOBAL_MEMORY', 'STEROIDS_MEMORY_STATE', 'STEROIDS_MEMORY_GRAPH', 'STEROIDS_PROJECT'];
  for (const key of keys) saved[key] = process.env[key];
  process.env.STEROIDS_GLOBAL_MEMORY = path.join(dir, 'memory.jsonl');
  process.env.STEROIDS_MEMORY_STATE = path.join(dir, 'memory-state.json');
  process.env.STEROIDS_MEMORY_GRAPH = path.join(dir, 'memory-graph.jsonl');
  process.env.STEROIDS_PROJECT = 'unit-test';
  try {
    assert.ok(tools.length >= 20);
    assert.equal(await handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.equal(await handleRequest({ jsonrpc: '2.0', id: undefined, method: 'ping' }), null);

    const unknown = await handleRequest({ jsonrpc: '2.0', id: 9, method: 'bogus' });
    assert.equal(unknown.error.code, -32601);

    const rejected = await callTool('steroids_memory_store', { content: '   ' });
    assert.equal(rejected.ok, false);
    assert.match(rejected.text, /content is required/);

    const badTool = await callTool('steroids_memory_nope', {});
    assert.equal(badTool.ok, false);
    assert.match(badTool.text, /unknown tool/);

    // Default project namespace comes from STEROIDS_PROJECT.
    const stored = await callTool('steroids_memory_global_record', { content: 'namespaced fact' });
    assert.equal(stored.ok, true);
    assert.equal(JSON.parse(stored.text).project, 'unit-test');

    const missingRecall = await callTool('steroids_memory_global_recall', { query: 'namespaced' });
    assert.equal(missingRecall.ok, true);
    assert.equal(JSON.parse(missingRecall.text).length, 1);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
