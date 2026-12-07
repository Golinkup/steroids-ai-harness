// Regression tests for the MCP/tool core: stdio JSON-RPC routing, connect
// cleanup, rate limiting, tool annotations and prompts/get contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServerRegistry } from '../harness/core/server-registry.mjs';
import { ToolDiscovery } from '../harness/core/tool-discovery.mjs';
import { StandardTool } from '../harness/tools/standard-tool.mjs';
import { MCPPrompts } from '../mcp/resources.mjs';

const FAKE_SERVER = `
  const readline = require('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return; // notification
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'echo' }] });
    else reply({});
  });
`;

test('stdio client matches responses to requests by id', async () => {
  const registry = new ServerRegistry();
  const client = await registry.createStdioClient({
    command: process.execPath,
    args: ['-e', FAKE_SERVER],
  });
  try {
    const init = await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const tools = await client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(tools.result.tools, [{ name: 'echo' }]);
    // Notifications have no id and must resolve without waiting for a reply.
    assert.deepEqual(await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' }), {});
  } finally {
    await client.close();
  }
});

test('a failed connect closes the client and leaves no half-open record', async () => {
  const registry = new ServerRegistry();
  registry.register({
    name: 'bad',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
    requestTimeout: 1000,
  });
  await assert.rejects(() => registry.connect('bad'));
  assert.equal(registry.servers.get('bad').client, null);
  assert.equal(registry.servers.get('bad').status, 'error');
});

test('concurrent ensureConnected spawns one connection', async () => {
  const discovery = new ToolDiscovery();
  discovery.registry.register({ name: 's', transport: 'stdio', tools: [] });
  let spawns = 0;
  discovery.registry.connectStdio = async () => {
    spawns += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { type: 'stdio' };
  };
  await Promise.all([
    discovery.registry.ensureConnected('s'),
    discovery.registry.ensureConnected('s'),
  ]);
  assert.equal(spawns, 1);
});

test('an explicit idempotentHint:false is preserved', async () => {
  const discovery = new ToolDiscovery();
  discovery.catalog.registerServer({
    name: 'srv',
    tools: [{ name: 'once', description: 'not retry-safe', idempotentHint: false }],
  });
  const schema = await discovery.getToolSchema('once');
  assert.equal(schema.annotations.idempotentHint, false);
});

class NoisyTool extends StandardTool {
  get name() { return 'noisy'; }
  get description() { return 'test tool'; }
  get inputSchema() { return { type: 'object', properties: {} }; }
  get outputSchema() { return { type: 'object', properties: {} }; }
  get annotations() { return {}; }
  get version() { return '1.0.0'; }
  get rateLimit() { return { maxCalls: 1, windowMs: 60000 }; }
  async executeIdempotent() { return { ok: true }; }
}

test('rate limiting is per tool, not per request id', async () => {
  const tool = new NoisyTool();
  await tool.checkRateLimit('req-1');
  await assert.rejects(() => tool.checkRateLimit('req-2'), (error) => error.code === 'RATE_LIMITED');
  assert.equal(tool.callCounts.size, 1);
});

test('prompts/get is spec-valid and tolerates omitted arguments', async () => {
  const prompts = new MCPPrompts();
  for (const prompt of prompts.listPrompts()) {
    const args = {};
    for (const a of prompt.arguments || []) args[a.name] = a.schema?.type === 'number' ? 7 : 'x';
    const result = await prompts.getPrompt(prompt.name, args);
    for (const message of result.messages) {
      assert.ok(['user', 'assistant'].includes(message.role), `${prompt.name} role ${message.role}`);
      assert.equal(typeof message.content, 'object', `${prompt.name} content`);
      assert.ok(message.content.type, `${prompt.name} content.type`);
    }
  }
  const resumed = await prompts.getPrompt('steroids:resume');
  assert.equal(resumed.messages[0].role, 'user');
});
