// Regression tests for the memory core modules (AgentMemory, retrieval,
// consolidation). Each case pins a defect found in the v0.0.2 self-debug pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentMemory } from '../harness/core/memory.mjs';
import { MemoryRetrieval } from '../harness/core/retrieval.mjs';
import { MemoryConsolidation } from '../harness/core/consolidation.mjs';

test('episodic retrieval tolerates events without payload/metadata', async () => {
  const m = new AgentMemory();
  m.episodic.events.push({ id: '1', type: 'step_complete', timestamp: new Date().toISOString() });
  const out = await new MemoryRetrieval(m).retrieveEpisodic('step', 10);
  assert.equal(out.length, 1);
});

test('episodic content recorded via record() is findable by retrieve and retrieval', async () => {
  const m = new AgentMemory();
  await m.record({ type: 'episodic', content: 'deploy uses pm2 on the vm' });
  await m.processWriteQueue();
  const hits = await m.retrieve('pm2');
  assert.ok(hits.some((h) => String(h.content || '').includes('pm2')), 'AgentMemory.retrieve finds recorded content');
  m.episodic.events.push({ id: '2', type: 'note', content: 'checkout page caches fonts', timestamp: new Date().toISOString() });
  const [top] = await new MemoryRetrieval(m).retrieveEpisodic('fonts', 10);
  assert.match(String(top.content || ''), /fonts/, 'MemoryRetrieval scores top-level content');
});

test('procedural retrieval tolerates workflows without steps', async () => {
  const m = new AgentMemory();
  m.procedural.workflows.push({ name: 'ship it', successCount: 1, failureCount: 0 });
  const out = await new MemoryRetrieval(m).retrieveProcedural('ship', 10);
  assert.equal(out.length, 1);
});

test('working retrieval preserves string items instead of exploding them into characters', async () => {
  const m = new AgentMemory();
  m.working.contextWindow.push('the build failed on linux');
  const [hit] = await new MemoryRetrieval(m).retrieveWorking('build', 10);
  assert.equal(hit.content, 'the build failed on linux');
  assert.equal(hit['0'], undefined);
});

test('semantic search tolerates facts without tags', () => {
  const m = new AgentMemory();
  m.semantic.facts.push({ content: 'deploy uses pm2', confidence: 1 });
  assert.equal(m.searchSemantic('deploy').length, 1);
});

test('record rejects unknown types and working writes reach the context window', async () => {
  const m = new AgentMemory();
  assert.equal((await m.record({ type: 'nonsense' })).status, 'rejected');
  await m.record({ type: 'working', content: 'user said hi' });
  await m.processWriteQueue();
  assert.deepEqual(m.working.contextWindow, ['user said hi']);
});

test('mergeSimilarFacts tolerates facts without tags', async () => {
  const m = new AgentMemory();
  m.semantic.facts.push(
    { content: 'alpha beta gamma delta', confidence: 1 },
    { content: 'alpha beta gamma delta', confidence: 0.5 },
  );
  const merged = await new MemoryConsolidation(m).mergeSimilarFacts();
  assert.equal(merged, 1);
  assert.deepEqual(m.semantic.facts[0].tags, []);
});

test('extracted pattern content never contains [object Object]', () => {
  const c = new MemoryConsolidation(new AgentMemory());
  const events = Array.from({ length: 3 }, () => ({
    type: 'step_complete', step: 1, payload: { node: 'x' }, metadata: {},
  }));
  const patterns = c.extractPatterns(events);
  assert.ok(patterns.length >= 1);
  assert.ok(!patterns.some((p) => p.content.includes('[object Object]')));
});

test('successful tool patterns clear minConfidence', () => {
  const c = new MemoryConsolidation(new AgentMemory());
  const events = Array.from({ length: 3 }).flatMap(() => [
    { type: 'tool_call', payload: { tool: 'bash' } },
    { type: 'tool_result', payload: { tool: 'bash', success: true } },
  ]);
  const pattern = c.extractToolPatterns(events).find((x) => x.metadata.toolName === 'bash');
  assert.ok(pattern);
  assert.ok(pattern.confidence >= c.minConfidence);
});

test('re-consolidating the same evidence does not inflate workflow counts', async () => {
  const m = new AgentMemory();
  const t = new Date().toISOString();
  for (let i = 0; i < 3; i += 1) {
    m.episodic.events.push(
      { type: 'step_start', timestamp: t, payload: { node: 'a' } },
      { type: 'step_start', timestamp: t, payload: { node: 'b' } },
    );
  }
  const c = new MemoryConsolidation(m);
  await c.buildProceduralWorkflows();
  const first = m.procedural.workflows.map((w) => [w.name, w.successCount]).sort();
  await c.buildProceduralWorkflows();
  const second = m.procedural.workflows.map((w) => [w.name, w.successCount]).sort();
  assert.deepEqual(second, first);
});
