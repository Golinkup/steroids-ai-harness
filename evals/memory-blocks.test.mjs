// A05: Letta-style named memory blocks + visible MemFS layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentMemory,
  MemoryBlocks,
  createMemoryBlocks,
} from '../harness/core/memory.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-blocks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const paths = (home, label) => ({
  block: path.join(home, '.steroids', 'memory', 'blocks', `${label}.md`),
  meta: path.join(home, '.steroids', 'memory', 'blocks', `${label}.json`),
  memfs: path.join(home, '.steroids', 'memory', 'memfs', `${label}.md`),
});

test('A05: create/read/list/append/rewrite with persistence roundtrip', (t) => {
  const home = tempDir(t);
  const blocks = new MemoryBlocks({ home });
  const created = blocks.create({
    label: 'persona',
    description: 'Who the agent is',
    value: 'helpful',
    limit: 40,
  });
  assert.equal(created.label, 'persona');
  assert.equal(created.description, 'Who the agent is');
  assert.equal(created.value, 'helpful');
  assert.equal(created.limit, 40);
  assert.equal(created.read_only, false);
  assert.equal(created.readOnly, false);

  const p = paths(home, 'persona');
  assert.equal(fs.readFileSync(p.block, 'utf8'), 'helpful');
  assert.equal(fs.readFileSync(p.memfs, 'utf8'), 'helpful');
  assert.ok(fs.existsSync(p.meta), 'metadata sidecar persisted');

  assert.equal(blocks.append('persona', ' and concise').value, 'helpful and concise');
  assert.equal(blocks.rewrite('persona', 'fresh value').value, 'fresh value');

  // A fresh instance reads the same persisted state.
  const again = createMemoryBlocks({ home });
  assert.equal(again.read('persona').value, 'fresh value');
  assert.equal(again.readBlock('persona').description, 'Who the agent is');

  blocks.create({ label: 'human', value: 'owner', limit: 20 });
  const listed = again.list().map((b) => b.label).sort();
  assert.deepEqual(listed, ['human', 'persona']);
  assert.deepEqual(again.listBlocks().map((b) => b.label).sort(), ['human', 'persona']);
});

test('A05: limit is enforced honestly on create/append/rewrite without partial writes', (t) => {
  const home = tempDir(t);
  const blocks = new MemoryBlocks({ home });
  assert.throws(
    () => blocks.create({ label: 'too-big', value: '123456', limit: 5 }),
    /exceeds limit/,
  );
  assert.equal(blocks.exists('too-big'), false, 'failed create leaves nothing behind');

  blocks.create({ label: 'notes', value: 'abc', limit: 5 });
  assert.equal(blocks.append('notes', 'de').value, 'abcde');
  assert.throws(() => blocks.append('notes', '!'), /exceeds limit/);
  assert.equal(blocks.read('notes').value, 'abcde', 'refused append did not mutate');

  assert.throws(() => blocks.rewrite('notes', '123456'), /exceeds limit/);
  assert.equal(blocks.read('notes').value, 'abcde', 'refused rewrite did not mutate');
  assert.equal(fs.readFileSync(paths(home, 'notes').memfs, 'utf8'), 'abcde');
});

test('A05: read_only blocks refuse append/rewrite', (t) => {
  const home = tempDir(t);
  const blocks = new MemoryBlocks({ home });
  const block = blocks.create({
    label: 'system',
    value: 'fixed instructions',
    limit: 100,
    read_only: true,
  });
  assert.equal(block.read_only, true);
  assert.equal(block.readOnly, true);
  assert.throws(() => blocks.append('system', ' more'), /read_only/);
  assert.throws(() => blocks.rewrite('system', 'changed'), /read_only/);
  assert.equal(blocks.read('system').value, 'fixed instructions');
  assert.equal(blocks.read('system').read_only, true);
});

test('A05: external edits to MemFS/canonical files reconcile on read', (t) => {
  const home = tempDir(t);
  const blocks = new MemoryBlocks({ home });
  blocks.create({ label: 'persona', value: 'v1', limit: 100 });
  const p = paths(home, 'persona');

  // User edits the visible MemFS file.
  fs.writeFileSync(p.memfs, 'edited from memfs');
  assert.equal(blocks.read('persona').value, 'edited from memfs');
  assert.equal(fs.readFileSync(p.block, 'utf8'), 'edited from memfs', 'canonical reconciled');

  // User edits the canonical block file directly.
  fs.writeFileSync(p.block, 'edited from canonical');
  assert.equal(blocks.read('persona').value, 'edited from canonical');
  assert.equal(fs.readFileSync(p.memfs, 'utf8'), 'edited from canonical', 'memfs reconciled');

  // A brand-new MemFS file created externally is discoverable and readable.
  fs.writeFileSync(path.join(home, '.steroids', 'memory', 'memfs', 'scratch.md'), 'new file');
  assert.ok(blocks.list().some((b) => b.label === 'scratch'));
  assert.equal(blocks.read('scratch').value, 'new file');
  assert.equal(fs.readFileSync(paths(home, 'scratch').block, 'utf8'), 'new file');

  // External edits over the limit are refused honestly instead of truncated.
  fs.writeFileSync(p.memfs, 'x'.repeat(101));
  assert.throws(() => blocks.read('persona'), /exceeds limit/);
});

test('A05: file path injection works and legacy AgentMemory APIs are unaffected', async (t) => {
  const dir = tempDir(t);
  const blocks = new MemoryBlocks({ file: path.join(dir, 'custom-blocks') });
  blocks.create({ label: 'project', value: 'harness', limit: 50 });
  assert.ok(fs.existsSync(path.join(dir, 'custom-blocks', 'project.md')));
  assert.ok(fs.existsSync(path.join(dir, 'memfs', 'project.md')));
  assert.equal(new MemoryBlocks({ file: path.join(dir, 'custom-blocks') }).read('project').value, 'harness');

  // Legacy durable memory behavior remains independent and unchanged.
  const memory = new AgentMemory();
  await memory.record({ type: 'semantic', content: 'deploy uses pm2 on the vm', tags: ['ops'] });
  await memory.processWriteQueue();
  const hits = await memory.retrieve('pm2');
  assert.ok(hits.some((h) => String(h.content).includes('pm2')));
  assert.equal(memory.getStats().semantic.facts, 1);
});
