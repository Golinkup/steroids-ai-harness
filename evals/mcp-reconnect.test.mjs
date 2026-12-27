// evals/mcp-reconnect.test.mjs — S1: `server connect` health checks with an
// exponential capped reconnect policy, and per-server state for doctor.
// Hermetic: fake stdio servers spawned locally, tiny delays, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ServerRegistry,
  DEFAULT_RECONNECT_POLICY,
  backoffDelayMs,
  normalizeReconnectPolicy,
} from '../harness/core/server-registry.mjs';

const FAKE_SERVER = `
  const readline = require('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'echo' }] });
    else reply({});
  });
`;

function fakeConfig(overrides = {}) {
  return {
    name: 'fake',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', FAKE_SERVER],
    healthCheck: { interval: 20 },
    reconnect: { baseDelayMs: 10, factor: 2, maxDelayMs: 50, maxAttempts: 3 },
    ...overrides,
  };
}

async function waitFor(fn, { timeoutMs = 3000, stepMs = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return fn();
}

// ─── pure policy math ────────────────────────────────────────────────────────

test('reconnect policy defaults are exponential and capped', () => {
  assert.equal(DEFAULT_RECONNECT_POLICY.baseDelayMs, 500);
  assert.equal(DEFAULT_RECONNECT_POLICY.factor, 2);
  assert.equal(DEFAULT_RECONNECT_POLICY.maxDelayMs, 30_000);
  assert.equal(DEFAULT_RECONNECT_POLICY.maxAttempts, 5);
  assert.equal(DEFAULT_RECONNECT_POLICY.enabled, true);
});

test('backoffDelayMs grows exponentially and caps at maxDelayMs', () => {
  const p = { baseDelayMs: 100, factor: 2, maxDelayMs: 800, maxAttempts: 10 };
  assert.equal(backoffDelayMs(p, 1), 100);
  assert.equal(backoffDelayMs(p, 2), 200);
  assert.equal(backoffDelayMs(p, 3), 400);
  assert.equal(backoffDelayMs(p, 4), 800);
  assert.equal(backoffDelayMs(p, 5), 800, 'capped, never above maxDelayMs');
  assert.equal(backoffDelayMs(p, 50), 800);
});

test('normalizeReconnectPolicy clamps garbage and honors enabled:false', () => {
  const p = normalizeReconnectPolicy({ baseDelayMs: -5, factor: 0, maxDelayMs: 1e12, maxAttempts: -3, enabled: false });
  assert.equal(p.enabled, false);
  assert.equal(p.baseDelayMs, 1);
  assert.equal(p.factor, 1);
  assert.equal(p.maxDelayMs, 3_600_000);
  assert.equal(p.maxAttempts, 0);
  const d = normalizeReconnectPolicy(undefined);
  assert.deepEqual(d, DEFAULT_RECONNECT_POLICY);
});

// ─── integration: health-check failure triggers the retry chain ─────────────

test('a killed server is reconnected by the backoff policy (recovery resets attempts)', async () => {
  const registry = new ServerRegistry();
  registry.register(fakeConfig());
  await registry.connect('fake');
  assert.equal(registry.get('fake').status, 'connected');

  // Kill the child: the next health ping fails and the policy must reconnect.
  registry.get('fake').client.process.kill('SIGKILL');

  const recovered = await waitFor(() => registry.get('fake').status === 'connected');
  assert.equal(recovered, true, 'server reconnects after health-check failure');
  const state = registry.get('fake').reconnect;
  assert.equal(state.attempts, 0, 'a successful reconnect resets the attempt chain');
  assert.equal(state.gaveUp, false);
  assert.equal(state.timer, null);
  await registry.shutdown();
});

test('a permanently failing server gives up honestly at maxAttempts', async () => {
  const registry = new ServerRegistry();
  registry.register({
    name: 'doomed',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
    requestTimeout: 1000,
    reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxAttempts: 2 },
  });
  const server = registry.get('doomed');
  // Simulate the post-health-failure state without a successful first connect.
  server.status = 'error';
  server.reconnect.lastError = 'simulated health failure';
  registry.scheduleReconnect(server);

  const gaveUp = await waitFor(() => server.reconnect.gaveUp === true);
  assert.equal(gaveUp, true, 'retry chain ends at maxAttempts with gaveUp, not an endless loop');
  assert.equal(server.reconnect.attempts, 2);
  assert.equal(server.reconnect.nextRetryAt, null, 'no retry pending after giving up');
  await registry.shutdown();
});

test('disconnect cancels a pending reconnect retry', async () => {
  const registry = new ServerRegistry();
  registry.register({
    name: 'doomed',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
    requestTimeout: 1000,
    reconnect: { baseDelayMs: 5000, maxAttempts: 5 },
  });
  const server = registry.get('doomed');
  server.status = 'error';
  registry.scheduleReconnect(server);
  assert.ok(server.reconnect.timer, 'retry is pending');

  await registry.disconnect('doomed');
  assert.equal(server.reconnect.timer, null, 'disconnect clears the pending retry');
  assert.equal(server.reconnect.nextRetryAt, null);
  assert.equal(server.reconnect.attempts, 0);
  assert.equal(server.status, 'disconnected');
  await registry.shutdown();
});

test('a public connect() after giving up starts a fresh attempt chain', async () => {
  const registry = new ServerRegistry();
  registry.register(fakeConfig({ name: 'fresh' }));
  const server = registry.get('fresh');
  server.status = 'error';
  server.reconnect.attempts = 3;
  server.reconnect.gaveUp = true;

  await registry.connect('fresh');
  assert.equal(server.status, 'connected');
  assert.equal(server.reconnect.gaveUp, false);
  assert.equal(server.reconnect.attempts, 0);
  await registry.shutdown();
});

// ─── per-server state for doctor ─────────────────────────────────────────────

test('describeServers exposes status, counts, and reconnect state', async () => {
  const registry = new ServerRegistry();
  registry.register(fakeConfig({ name: 'described' }));
  await registry.connect('described');

  const [d] = registry.describeServers();
  assert.equal(d.name, 'described');
  assert.equal(d.status, 'connected');
  assert.equal(d.tools, 1);
  assert.equal(d.connectedAt !== null, true);
  assert.equal(d.lastError, null);
  assert.equal(d.reconnect.enabled, true);
  assert.equal(d.reconnect.attempts, 0);
  assert.equal(d.reconnect.maxAttempts, 3);
  assert.equal(d.reconnect.gaveUp, false);
  assert.equal(d.client, undefined, 'no client refs leak into the description');

  // An errored server carries its last error for doctor to surface.
  const bad = registry.register({ name: 'bad', transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(1)'], requestTimeout: 1000 });
  await assert.rejects(() => registry.connect('bad'));
  const [described] = registry.describeServers().filter((s) => s.name === 'bad');
  assert.equal(described.status, 'error');
  assert.match(described.lastError, /exited|failed to start/);
  await registry.shutdown();
});