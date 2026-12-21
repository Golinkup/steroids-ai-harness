// mcp-snapshots.test.mjs — A11: capture MCP resources/prompts as a bounded,
// deterministic evidence snapshot with sha256 manifest. Hermetic fake stdio
// server; no Python, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ServerRegistry } from "../harness/core/server-registry.mjs";
import { registerBasicMemory } from "../harness/core/mcp-client.mjs";
import {
  MCP_SNAPSHOT_SCHEMA,
  canonicalJson,
  readMcpSnapshot,
  sha256Of,
  snapshotMcpServer,
  verifyMcpSnapshot,
} from "../harness/evidence.mjs";
import { callTool } from "../harness/mcp-server.mjs";

const FIXTURE = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const failResources = process.env.FAKE_MCP_FAIL === 'resources';
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  const method = msg.method;
  const p = msg.params || {};
  if (method === 'initialize') {
    const caps = p.capabilities || {};
    if (Object.values(caps).some((v) => typeof v === 'boolean')) return fail(-32602, 'Invalid request parameters');
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'fake-basic-memory', version: '1.0.0' } });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: [{ name: 'bm_search', description: 'Search notes' }] });
  if (method === 'tools/call') return reply({ content: [{ type: 'text', text: 'found: note-a' }], isError: false });
  if (method === 'resources/list') {
    if (failResources) return fail(-32603, 'resources backend down');
    return reply({ resources: [
      { uri: 'memory://notes/note-b', name: 'Note B', description: 'Second note', mimeType: 'text/markdown' },
      { uri: 'memory://notes/note-a', name: 'Note A', description: 'First note', mimeType: 'text/markdown' }
    ]});
  }
  if (method === 'resources/templates/list') return reply({ resourceTemplates: [{ uriTemplate: 'memory://notes/{path}', name: 'Note by path', description: 'Read a note by path' }] });
  if (method === 'resources/read') {
    if (p.uri === 'memory://notes/note-a') return reply({ contents: [{ uri: p.uri, mimeType: 'text/markdown', text: '# Note A\\nhello world' }] });
    if (p.uri === 'memory://notes/note-b') return reply({ contents: [{ uri: p.uri, mimeType: 'text/markdown', text: '# Note B\\nsecond' }] });
    return fail(-32602, 'unknown resource');
  }
  if (method === 'prompts/list') return reply({ prompts: [{ name: 'memory-search', description: 'Search memory', arguments: [{ name: 'query', description: 'What to find', required: true }] }, { name: 'memory-recent', description: 'Recent notes' }] });
  return fail(-32601, 'Method not found: ' + method);
});
`;

const FIXED_NOW = "2026-12-21T12:00:00Z";
const FIXED_TS = "2026-12-21T12:00:00.000Z";

function tmp(prefix = "steroids-mcp-snap-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function connectedRegistry(env = {}) {
  const registry = new ServerRegistry();
  const reg = registerBasicMemory(registry, {
    command: process.execPath,
    args: ["-e", FIXTURE],
    env,
  });
  assert.equal(reg.ok, true);
  await registry.connect("basic-memory");
  return registry;
}

test("snapshot captures resources, templates and prompts with sha256 manifest", async () => {
  const dir = tmp();
  const registry = await connectedRegistry();
  try {
    const outFile = path.join(dir, "snapshot.json");
    const result = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile,
      now: FIXED_NOW,
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.file, path.resolve(outFile));
    assert.equal(result.manifestSha256, result.snapshot.manifest.sha256);
    assert.equal(fs.existsSync(outFile), true);

    const snapshot = readMcpSnapshot(outFile);
    assert.equal(snapshot.schema, MCP_SNAPSHOT_SCHEMA);
    assert.equal(snapshot.ts, FIXED_TS);
    assert.equal(snapshot.server.name, "basic-memory");
    assert.equal(snapshot.server.transport, "stdio");
    assert.equal(snapshot.server.serverInfo.name, "fake-basic-memory");
    // Config env (API keys etc.) must never leak into evidence.
    assert.equal(JSON.stringify(snapshot).includes("BASIC_MEMORY_AUTO_UPDATE"), false);

    // Resources are sorted by uri regardless of server order.
    assert.deepEqual(
      snapshot.resources.map((r) => r.uri),
      ["memory://notes/note-a", "memory://notes/note-b"],
    );
    const noteA = snapshot.resources[0];
    assert.equal(noteA.name, "Note A");
    assert.equal(noteA.mimeType, "text/markdown");
    assert.match(noteA.sha256, /^[a-f0-9]{64}$/);
    assert.ok(noteA.bytes > 0);
    assert.equal(noteA.read.ok, true);
    assert.equal(noteA.read.truncated, false);
    assert.match(noteA.read.text, /hello world/);
    assert.match(noteA.read.sha256, /^[a-f0-9]{64}$/);
    assert.ok(noteA.read.bytes > 0);
    // Content hash is over canonical JSON of the full contents array.
    const expectedReadHash = sha256Of(
      Buffer.from(
        canonicalJson([
          {
            uri: "memory://notes/note-a",
            mimeType: "text/markdown",
            text: "# Note A\nhello world",
          },
        ]),
        "utf8",
      ),
    );
    assert.equal(noteA.read.sha256, expectedReadHash);

    assert.deepEqual(
      snapshot.resourceTemplates.map((t) => t.uriTemplate),
      ["memory://notes/{path}"],
    );

    assert.deepEqual(
      snapshot.prompts.map((p) => p.name),
      ["memory-recent", "memory-search"],
    );
    const search = snapshot.prompts.find((p) => p.name === "memory-search");
    assert.equal(search.description, "Search memory");
    assert.deepEqual(search.arguments, [
      { name: "query", description: "What to find", required: true },
    ]);
    assert.match(search.sha256, /^[a-f0-9]{64}$/);
    // absent prompt in fixture has no arguments
    assert.deepEqual(
      snapshot.prompts.find((p) => p.name === "memory-recent").arguments,
      [],
    );

    // Manifest lists every item with bytes + sha256.
    assert.deepEqual(
      snapshot.manifest.resources.map((r) => r.uri),
      ["memory://notes/note-a", "memory://notes/note-b"],
    );
    assert.equal(snapshot.manifest.resources[0].sha256, noteA.sha256);
    assert.equal(snapshot.manifest.resources[0].readSha256, noteA.read.sha256);
    assert.equal(snapshot.manifest.resources[0].readBytes, noteA.read.bytes);
    assert.equal(snapshot.manifest.prompts.length, 2);
    assert.equal(snapshot.manifest.prompts.find((p) => p.name === "memory-search").sha256, search.sha256);
    assert.match(snapshot.manifest.sha256, /^[a-f0-9]{64}$/);
    assert.equal(snapshot.complete, true);

    const verified = verifyMcpSnapshot(snapshot);
    assert.equal(verified.ok, true, verified.reason);
    assert.deepEqual(verified.checks, {
      schema: true,
      sorted: true,
      items: true,
      manifest: true,
    });
  } finally {
    await registry.shutdown();
    cleanup(dir);
  }
});

test("snapshot manifest is deterministic across runs with the same now", async () => {
  const dir = tmp();
  const registry = await connectedRegistry();
  try {
    const first = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "a.json"),
      now: FIXED_NOW,
    });
    const second = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "b.json"),
      now: FIXED_NOW,
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.manifestSha256, second.manifestSha256);
    assert.deepEqual(first.snapshot, second.snapshot);
    assert.equal(
      fs.readFileSync(first.file, "utf8"),
      fs.readFileSync(second.file, "utf8"),
    );

    // A different timestamp changes ts but not the content manifest.
    const later = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "c.json"),
      now: "2026-12-22T00:00:00Z",
    });
    assert.equal(later.ok, true);
    assert.equal(later.manifestSha256, first.manifestSha256);
    assert.notEqual(later.snapshot.ts, first.snapshot.ts);
    assert.equal(verifyMcpSnapshot(later.snapshot).ok, true);
  } finally {
    await registry.shutdown();
    cleanup(dir);
  }
});

test("snapshot bounds resource content and item counts", async () => {
  const dir = tmp();
  const registry = await connectedRegistry();
  try {
    const full = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "full.json"),
      now: FIXED_NOW,
    });
    assert.equal(full.ok, true);
    const fullNote = full.snapshot.resources[0];

    const bounded = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "bounded.json"),
      now: FIXED_NOW,
      maxResourceBytes: 8,
    });
    assert.equal(bounded.ok, true);
    const note = bounded.snapshot.resources[0];
    assert.equal(note.read.ok, true);
    assert.equal(note.read.truncated, true);
    assert.ok(Buffer.byteLength(note.read.text, "utf8") <= 8);
    // The hash still covers the full server response, not the snippet.
    assert.equal(note.read.sha256, fullNote.read.sha256);
    assert.equal(note.read.bytes, fullNote.read.bytes);

    const capped = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "capped.json"),
      now: FIXED_NOW,
      maxItems: 1,
    });
    assert.equal(capped.ok, true);
    assert.equal(capped.snapshot.resources.length, 1);
    assert.equal(capped.snapshot.truncated.resources, true);
    assert.equal(capped.snapshot.complete, false);
    assert.equal(verifyMcpSnapshot(capped.snapshot).ok, true);
  } finally {
    await registry.shutdown();
    cleanup(dir);
  }
});

test("snapshot works from a raw stdio client", async () => {
  const dir = tmp();
  const registry = new ServerRegistry();
  const client = await registry.createStdioClient({
    command: process.execPath,
    args: ["-e", FIXTURE],
  });
  try {
    const outFile = path.join(dir, "raw.json");
    const result = await snapshotMcpServer(client, {
      serverName: "raw-fixture",
      outFile,
      now: FIXED_NOW,
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.snapshot.server.name, "raw-fixture");
    assert.equal(result.snapshot.server.transport, "stdio");
    assert.equal(result.snapshot.resources.length, 2);
  } finally {
    await client.close();
    cleanup(dir);
  }
});

test("unreachable or broken servers fail closed and write nothing", async () => {
  const dir = tmp();
  // Unreachable: process exits before initialize.
  const dead = new ServerRegistry();
  registerBasicMemory(dead, {
    command: process.execPath,
    args: ["-e", "process.exit(1)"],
    timeoutMs: 2000,
  });
  const deadFile = path.join(dir, "dead.json");
  const deadResult = await snapshotMcpServer(dead, {
    serverName: "basic-memory",
    outFile: deadFile,
    now: FIXED_NOW,
  });
  assert.equal(deadResult.ok, false);
  assert.match(deadResult.reason, /failed to start|exited|connect failed|snapshot failed/);
  assert.equal(fs.existsSync(deadFile), false);
  await dead.shutdown();
  cleanup(dir);

  // Broken: initialize works, resources/list returns an error.
  const brokenDir = tmp();
  const broken = await connectedRegistry({ FAKE_MCP_FAIL: "resources" });
  try {
    const brokenFile = path.join(brokenDir, "nested", "broken.json");
    const brokenResult = await snapshotMcpServer(broken, {
      serverName: "basic-memory",
      outFile: brokenFile,
      now: FIXED_NOW,
    });
    assert.equal(brokenResult.ok, false);
    assert.match(brokenResult.reason, /resources backend down/);
    assert.equal(fs.existsSync(brokenFile), false);
    // No directory fabricated on failure either.
    assert.equal(fs.existsSync(path.dirname(brokenFile)), false);

    // Missing registration / missing serverName return structured errors.
    const unregistered = await snapshotMcpServer(broken, {
      serverName: "nope",
      outFile: path.join(brokenDir, "x.json"),
    });
    assert.equal(unregistered.ok, false);
    assert.match(unregistered.reason, /not registered/);
    const noName = await snapshotMcpServer(broken, {
      outFile: path.join(brokenDir, "y.json"),
    });
    assert.equal(noName.ok, false);
    assert.match(noName.reason, /serverName is required/);
    assert.equal(fs.readdirSync(brokenDir).length, 0);
  } finally {
    await broken.shutdown();
    cleanup(brokenDir);
  }
});

test("verifyMcpSnapshot rejects tampered items and manifests", async () => {
  const dir = tmp();
  const registry = await connectedRegistry();
  try {
    const result = await snapshotMcpServer(registry, {
      serverName: "basic-memory",
      outFile: path.join(dir, "snap.json"),
      now: FIXED_NOW,
    });
    assert.equal(result.ok, true);
    const snapshot = result.snapshot;

    const tamperedPrompt = structuredClone(snapshot);
    tamperedPrompt.prompts[0].description = "changed after capture";
    const promptCheck = verifyMcpSnapshot(tamperedPrompt);
    assert.equal(promptCheck.ok, false);
    assert.match(promptCheck.reason, /prompt hash mismatch/);
    assert.equal(promptCheck.checks.items, false);

    const tamperedManifest = structuredClone(snapshot);
    tamperedManifest.manifest.sha256 = "0".repeat(64);
    const manifestCheck = verifyMcpSnapshot(tamperedManifest);
    assert.equal(manifestCheck.ok, false);
    assert.match(manifestCheck.reason, /manifest digest mismatch/);

    const unsorted = structuredClone(snapshot);
    unsorted.resources.reverse();
    const sortedCheck = verifyMcpSnapshot(unsorted);
    assert.equal(sortedCheck.ok, false);
    assert.match(sortedCheck.reason, /not sorted/);

    assert.equal(readMcpSnapshot(path.join(dir, "missing.json")), null);
  } finally {
    await registry.shutdown();
    cleanup(dir);
  }
});

test("mcp-server basic_memory snapshot action writes the evidence file", async () => {
  const dir = tmp();
  try {
    const outFile = path.join(dir, "tool-snapshot.json");
    const response = await callTool(
      "basic_memory",
      {
        action: "snapshot",
        command: process.execPath,
        args: ["-e", FIXTURE],
        outFile,
      },
      { now: FIXED_NOW },
    );
    assert.equal(response.ok, true, response.text);
    const summary = JSON.parse(response.text);
    assert.equal(summary.file, path.resolve(outFile));
    assert.equal(summary.server, "basic-memory");
    assert.equal(summary.resources, 2);
    assert.equal(summary.prompts, 2);
    assert.equal(summary.complete, true);
    assert.equal(summary.ts, FIXED_TS);

    const snapshot = readMcpSnapshot(outFile);
    assert.equal(snapshot.manifest.sha256, summary.manifestSha256);
    assert.equal(verifyMcpSnapshot(snapshot).ok, true);
    assert.equal(snapshot.resources[0].read.ok, true);
    assert.match(snapshot.resources[0].read.text, /hello world/);
  } finally {
    cleanup(dir);
  }
});
