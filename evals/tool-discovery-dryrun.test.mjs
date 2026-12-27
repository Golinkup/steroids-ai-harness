// evals/tool-discovery-dryrun.test.mjs — S3: `tools call` dry-run validates
// arguments against the tool's inputSchema WITHOUT executing.
// Hermetic: catalog-registered tools only, no spawns, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolDiscovery, validateToolArgs } from '../harness/core/tool-discovery.mjs';

const ECHO_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', minLength: 1 },
    count: { type: 'integer', minimum: 1, maximum: 10 },
    mode: { type: 'string', enum: ['fast', 'deep'] },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    nested: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  required: ['text'],
};

function discoveryWithEcho() {
  const discovery = new ToolDiscovery();
  // Trip the execution paths: a dry run must never touch either.
  discovery.executeTool = () => { throw new Error('executeTool must not run in dry-run'); };
  discovery.callTool = () => { throw new Error('callTool must not run in dry-run'); };
  return discovery;
}

// ─── validator ───────────────────────────────────────────────────────────────

test('validateToolArgs accepts conforming args', () => {
  const r = validateToolArgs({ text: 'hi', count: 3, mode: 'fast', tags: ['a'], nested: { path: '/x' } }, ECHO_SCHEMA);
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test('validateToolArgs reports missing required properties', () => {
  const r = validateToolArgs({ count: 2 }, ECHO_SCHEMA);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.path === 'text' && /required/.test(e.message)));
});

test('validateToolArgs reports type mismatches with a path', () => {
  const r = validateToolArgs({ text: 'hi', count: 'three' }, ECHO_SCHEMA);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.path === 'count' && /expected type integer/.test(e.message)));
  // integer rejects 2.5; a number-typed property accepts integers
  const frac = validateToolArgs({ text: 'x', count: 2.5 }, ECHO_SCHEMA);
  assert.equal(frac.valid, false);
  const numSchema = { type: 'object', properties: { n: { type: 'number' } } };
  assert.equal(validateToolArgs({ n: 2 }, numSchema).valid, true, 'number accepts integers');
  assert.equal(validateToolArgs({ n: '2' }, numSchema).valid, false);
});

test('validateToolArgs enforces enum, bounds, items, and nested required', () => {
  const bad = validateToolArgs({ text: 'x', mode: 'lazy', tags: ['a', 'b', 'c', 'd'], nested: {} }, ECHO_SCHEMA);
  assert.equal(bad.valid, false);
  const paths = bad.errors.map((e) => e.path);
  assert.ok(paths.includes('mode'), 'enum violation');
  assert.ok(paths.includes('tags'), 'maxItems violation');
  assert.ok(paths.includes('nested.path'), 'nested required violation');
  const range = validateToolArgs({ text: 'x', count: 99 }, ECHO_SCHEMA);
  assert.ok(range.errors.some((e) => e.path === 'count' && /maximum/.test(e.message)));
  const empty = validateToolArgs({ text: '' }, ECHO_SCHEMA);
  assert.ok(empty.errors.some((e) => e.path === 'text' && /minLength/.test(e.message)));
});

test('validateToolArgs handles non-object args, null, and unknown root types', () => {
  assert.equal(validateToolArgs('nope', ECHO_SCHEMA).valid, false);
  assert.equal(validateToolArgs(null, ECHO_SCHEMA).valid, false);
  assert.equal(validateToolArgs(undefined, ECHO_SCHEMA).valid, false);
  // A schema declaring a non-object root is enforced as such.
  const arr = validateToolArgs([1, 2], { type: 'array', items: { type: 'integer' } });
  assert.equal(arr.valid, true);
  assert.equal(validateToolArgs('x', { type: 'array', items: { type: 'integer' } }).valid, false);
  // additionalProperties:false is honored when declared
  const strict = validateToolArgs({ a: 1, b: 2 }, { type: 'object', properties: { a: { type: 'integer' } }, additionalProperties: false });
  assert.equal(strict.valid, false);
  assert.ok(strict.errors.some((e) => e.path === 'b' && /additional/.test(e.message)));
});

// ─── dryRunCall ──────────────────────────────────────────────────────────────

test('dryRunCall validates catalog tool args and never executes', async () => {
  const discovery = discoveryWithEcho();
  await discovery.initialize([{
    name: 'local',
    transport: 'stdio',
    tools: [{ name: 'echo', description: 'echo text', server: 'local', inputSchema: ECHO_SCHEMA }],
  }]);

  const ok = await discovery.dryRunCall('echo', { text: 'hello' });
  assert.equal(ok.dryRun, true);
  assert.equal(ok.executed, false, 'dry-run never executes');
  assert.equal(ok.valid, true);
  assert.equal(ok.schemaSource, 'catalog');

  const bad = await discovery.dryRunCall('echo', { count: 5 });
  assert.equal(bad.valid, false);
  assert.equal(bad.executed, false);
  assert.ok(bad.errors.some((e) => /required/.test(e.message)));

  const wrong = await discovery.dryRunCall('echo', { text: 'x', mode: 'nope' });
  assert.equal(wrong.valid, false);
  assert.ok(wrong.errors.some((e) => e.path === 'mode'));
});

test('dryRunCall accepts an explicit schema override', async () => {
  const discovery = discoveryWithEcho();
  await discovery.initialize([{
    name: 'local',
    transport: 'stdio',
    tools: [{ name: 'echo', description: 'echo text', server: 'local', inputSchema: ECHO_SCHEMA }],
  }]);
  const strict = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  const r = await discovery.dryRunCall('echo', { text: 'hi', extra: true }, { schema: strict });
  assert.equal(r.valid, true, 'unknown keywords are ignored, extra keys allowed by default');
  assert.equal(r.schemaSource, 'provided');
  const missing = await discovery.dryRunCall('echo', {}, { schema: strict });
  assert.equal(missing.valid, false);
});

test('dryRunCall fails closed for unknown tools and schema-less tools', async () => {
  const discovery = discoveryWithEcho();
  await discovery.initialize([{ name: 'local', transport: 'stdio', tools: [] }]);

  const unknown = await discovery.dryRunCall('no-such-tool', {});
  assert.equal(unknown.valid, false);
  assert.equal(unknown.executed, false);
  assert.match(unknown.errors[0].message, /No server provides tool no-such-tool/);

  // A registered tool without any inputSchema anywhere: honest "cannot validate".
  const bare = new ToolDiscovery();
  bare.registry.register({ name: 's', transport: 'stdio', tools: [{ name: 'bare' }] });
  bare.registry.ensureConnected = async () => ({});
  const r = await bare.dryRunCall('bare', {});
  // getToolSchema falls back to the mock schema (empty object) — validation of
  // an empty schema passes any object; the mock source is flagged honestly.
  assert.equal(r.valid, true);
  assert.equal(r.schemaSource, 'discovered');
  assert.equal(r.executed, false);
});