// mcp-join.test.mjs — A03: join Basic Memory (or any MCP stdio server) over
// the protocol. Hermetic: uses an inline fake stdio server; no Python, no
// network, no basic-memory checkout required.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ServerRegistry } from "../harness/core/server-registry.mjs";
import {
  BASIC_MEMORY_UNAVAILABLE,
  basicMemoryConfig,
  basicMemoryStatus,
  callMcpTool,
  connectBasicMemory,
  listMcpItems,
  readMcpResource,
  registerBasicMemory,
  resolveBasicMemoryCommand,
} from "../harness/core/mcp-client.mjs";
import { callTool, tools } from "../harness/mcp-server.mjs";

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
    return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'fake-basic-memory', version: '1.0.0', ...(process.env.EXTRA_FLAG ? { extraEnv: process.env.EXTRA_FLAG } : {}) } });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: [
    { name: 'bm_search', description: 'Search notes', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'bm_read', description: 'Read a note', inputSchema: { type: 'object', properties: {} } }
  ]});
  if (method === 'tools/call') {
    if (p.name === 'bm_search') return reply({ content: [{ type: 'text', text: 'found: note-a' }], isError: false });
    if (p.name === 'bm_read') return reply({ content: [{ type: 'text', text: '# Note A\\nhello' }], isError: false });
    return reply({ content: [{ type: 'text', text: 'unknown tool' }], isError: true });
  }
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
  if (method === 'prompts/list') return reply({ prompts: [{ name: 'memory-search', description: 'Search memory', arguments: [{ name: 'query', description: 'What to find', required: true }] }] });
  return fail(-32601, 'Method not found: ' + method);
});
`;

function tmp(prefix = "steroids-mcp-join-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

test("basic_memory is exposed in the tool catalog", () => {
  const tool = tools.find((t) => t.name === "basic_memory");
  assert.ok(tool, "basic_memory tool registered");
  assert.equal(tool.inputSchema.type, "object");
  assert.deepEqual(tool.inputSchema.properties.action.enum, [
    "status",
    "capabilities",
    "tools",
    "resources",
    "prompts",
    "call",
    "read",
    "snapshot",
  ]);
  assert.equal(tool.annotations.readOnlyHint, false);
});

test("basicMemoryConfig builds a stdio config and allows env overrides", () => {
  const cwd = tmp();
  try {
    const cfg = basicMemoryConfig({
      command: process.execPath,
      args: ["-e", FIXTURE],
      env: { CUSTOM_FLAG: "yes" },
      project: "main",
      strictProject: true,
      cwd,
      timeoutMs: 2500,
    });
    assert.equal(cfg.name, "basic-memory");
    assert.equal(cfg.transport, "stdio");
    assert.equal(cfg.command, process.execPath);
    assert.deepEqual(cfg.args, [
      "-e",
      FIXTURE,
      "--project",
      "main",
      "--strict-project",
    ]);
    assert.equal(cfg.env.CUSTOM_FLAG, "yes");
    assert.equal(cfg.env.BASIC_MEMORY_AUTO_UPDATE, "false");
    assert.equal(cfg.requestTimeout, 2500);
    assert.equal(cfg.cwd, path.resolve(cwd));
    assert.equal(cfg.capabilities.tools, true);
    assert.equal(cfg.capabilities.resources, true);
    assert.equal(cfg.capabilities.prompts, true);
    assert.equal(cfg.source, "opts.command");

    // Explicit env wins over the pinned auto-update default.
    const overridden = basicMemoryConfig({
      command: process.execPath,
      args: ["-e", FIXTURE],
      env: { BASIC_MEMORY_AUTO_UPDATE: "true" },
    });
    assert.equal(overridden.env.BASIC_MEMORY_AUTO_UPDATE, "true");

    // Custom name + default args.
    const named = basicMemoryConfig({
      command: process.execPath,
      args: ["-e", FIXTURE],
      name: "bm-alt",
    });
    assert.equal(named.name, "bm-alt");

    assert.throws(
      () =>
        basicMemoryConfig({
          command: process.execPath,
          strictProject: true,
        }),
      /strictProject requires project/,
    );
    assert.throws(
      () =>
        basicMemoryConfig({
          command: process.execPath,
          transport: "streamable-http",
        }),
      /only stdio/,
    );
  } finally {
    cleanup(cwd);
  }
});

test("resolveBasicMemoryCommand honors env, PATH, venv and uv fallbacks", () => {
  const root = tmp();
  try {
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });

    // Env override wins over PATH.
    const fromEnv = resolveBasicMemoryCommand({
      lookupEnv: {
        PATH: "",
        HOME: home,
        STEROIDS_BASIC_MEMORY_COMMAND: process.execPath,
      },
    });
    assert.equal(fromEnv.available, true);
    assert.equal(fromEnv.source, "env");
    assert.equal(fromEnv.command, process.execPath);

    const fromLegacyEnv = resolveBasicMemoryCommand({
      lookupEnv: {
        PATH: "",
        HOME: home,
        BASIC_MEMORY_COMMAND: process.execPath,
      },
    });
    assert.equal(fromLegacyEnv.available, true);
    assert.equal(fromLegacyEnv.source, "env");

    // PATH lookup.
    const binDir = path.join(root, "bin");
    const onPath = path.join(binDir, "basic-memory");
    writeExecutable(onPath, "#!/bin/sh\nexit 0\n");
    const fromPath = resolveBasicMemoryCommand({
      lookupEnv: { PATH: binDir, HOME: home },
    });
    assert.equal(fromPath.available, true);
    assert.equal(fromPath.source, "PATH");
    assert.equal(fromPath.command, onPath);

    // Local checkout venv.
    const projectDir = path.join(home, "Projects", "basic-memory");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "pyproject.toml"), "[project]\n");
    const venvBin = path.join(projectDir, ".venv", "bin", "basic-memory");
    writeExecutable(venvBin, "#!/bin/sh\nexit 0\n");
    const fromVenv = resolveBasicMemoryCommand({
      lookupEnv: { PATH: "", HOME: home },
    });
    assert.equal(fromVenv.available, true);
    assert.equal(fromVenv.source, "venv");
    assert.equal(fromVenv.command, venvBin);

    // uv --offline fallback when no venv binary exists.
    fs.rmSync(path.join(projectDir, ".venv"), { recursive: true, force: true });
    const uvDir = path.join(root, "uvbin");
    writeExecutable(path.join(uvDir, "uv"), "#!/bin/sh\nexit 0\n");
    const fromUv = resolveBasicMemoryCommand({
      lookupEnv: { PATH: uvDir, HOME: home },
    });
    assert.equal(fromUv.available, true);
    assert.equal(fromUv.source, "uv-offline");
    assert.equal(fromUv.projectDir, projectDir);
    assert.deepEqual(fromUv.prefixArgs, [
      "run",
      "--offline",
      "--project",
      projectDir,
      "basic-memory",
    ]);
    const uvConfig = basicMemoryConfig({
      lookupEnv: { PATH: uvDir, HOME: home },
    });
    assert.deepEqual(uvConfig.args, [
      "run",
      "--offline",
      "--project",
      projectDir,
      "basic-memory",
      "mcp",
    ]);

    // Nothing installed -> fail closed with a reason.
    const emptyHome = path.join(root, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const none = resolveBasicMemoryCommand({
      lookupEnv: { PATH: "", HOME: emptyHome },
    });
    assert.equal(none.available, false);
    assert.match(none.reason, /no basic-memory executable found/);
    assert.ok(none.searched.length > 0);
  } finally {
    cleanup(root);
  }
});

test("unavailable basic-memory is reported, never faked", async () => {
  const root = tmp();
  try {
    const lookupEnv = { PATH: "", HOME: root };
    assert.throws(
      () => basicMemoryConfig({ lookupEnv }),
      (error) => error.code === BASIC_MEMORY_UNAVAILABLE,
    );
    const status = basicMemoryStatus({ lookupEnv });
    assert.equal(status.ok, false);
    assert.equal(status.available, false);
    assert.match(status.reason, /unavailable/);
    assert.ok(Array.isArray(status.searched));

    const registry = new ServerRegistry();
    const registered = registerBasicMemory(registry, { lookupEnv });
    assert.equal(registered.ok, false);
    assert.equal(registered.available, false);
    assert.equal(registry.get("basic-memory"), undefined);
    assert.equal(registry.getAll().length, 0);

    const connected = await connectBasicMemory(new ServerRegistry(), {
      lookupEnv,
    });
    assert.equal(connected.ok, false);
    assert.equal(connected.reason, registered.reason);
  } finally {
    cleanup(root);
  }
});

test("registerBasicMemory connects to a stdio MCP server end to end", async () => {
  const registry = new ServerRegistry();
  const registered = registerBasicMemory(registry, {
    command: process.execPath,
    args: ["-e", FIXTURE],
    env: { EXTRA_FLAG: "1" },
  });
  assert.equal(registered.ok, true);
  assert.equal(registered.name, "basic-memory");
  assert.equal(registered.connection.status, "disconnected");
  assert.equal(registered.connection.config.env.EXTRA_FLAG, "1");

  try {
    await registry.connect("basic-memory");
    const server = registry.get("basic-memory");
    assert.equal(server.status, "connected");
    assert.equal(server.serverInfo.name, "fake-basic-memory");
    // config.env was actually passed to the spawned child.
    assert.equal(server.serverInfo.extraEnv, "1");
    assert.equal(server.protocolVersion, "2025-06-18");
    assert.deepEqual(server.tools, ["bm_search", "bm_read"]);
    assert.deepEqual(server.resources, [
      "memory://notes/note-b",
      "memory://notes/note-a",
    ]);
    assert.deepEqual(server.prompts, ["memory-search"]);
    assert.deepEqual(server.resourceTemplates, ["memory://notes/{path}"]);

    const toolList = await listMcpItems(
      server.client,
      "tools/list",
      "tools",
    );
    assert.equal(toolList.supported, true);
    assert.equal(toolList.items.length, 2);
    const resources = await listMcpItems(
      server.client,
      "resources/list",
      "resources",
    );
    assert.equal(resources.items.length, 2);
    const prompts = await listMcpItems(
      server.client,
      "prompts/list",
      "prompts",
    );
    assert.equal(prompts.items[0].name, "memory-search");

    const called = await callMcpTool(server.client, "bm_search", {
      query: "note",
    });
    assert.equal(called.isError, false);
    assert.match(called.content[0].text, /found: note-a/);

    const contents = await readMcpResource(
      server.client,
      "memory://notes/note-a",
    );
    assert.equal(contents.length, 1);
    assert.match(contents[0].text, /hello world/);

    await assert.rejects(
      () => readMcpResource(server.client, "memory://missing"),
      /unknown resource/,
    );
  } finally {
    await registry.shutdown();
  }
  assert.equal(registry.get("basic-memory").status, "disconnected");
  assert.equal(registry.get("basic-memory").client, null);
});

test("mcp-server basic_memory tool lists, calls and reads over the join", async () => {
  const opts = { command: process.execPath, args: ["-e", FIXTURE] };

  const status = await callTool("basic_memory", { action: "status", ...opts });
  assert.equal(status.ok, true, status.text);
  assert.equal(JSON.parse(status.text).available, true);

  const capabilities = await callTool("basic_memory", {
    action: "capabilities",
    ...opts,
  });
  assert.equal(capabilities.ok, true, capabilities.text);
  const caps = JSON.parse(capabilities.text);
  assert.equal(caps.server.serverInfo.name, "fake-basic-memory");
  assert.deepEqual(caps.tools, ["bm_search", "bm_read"]);
  assert.equal(caps.counts.resources, 2);
  assert.deepEqual(caps.prompts, ["memory-search"]);
  assert.deepEqual(caps.resourceTemplates, ["memory://notes/{path}"]);

  const listedTools = JSON.parse(
    (await callTool("basic_memory", { action: "tools", ...opts })).text,
  );
  assert.deepEqual(
    listedTools.tools.map((t) => t.name),
    ["bm_search", "bm_read"],
  );

  const listedResources = JSON.parse(
    (await callTool("basic_memory", { action: "resources", ...opts })).text,
  );
  assert.equal(listedResources.resources.length, 2);
  assert.equal(listedResources.templates[0].uriTemplate, "memory://notes/{path}");

  const listedPrompts = JSON.parse(
    (await callTool("basic_memory", { action: "prompts", ...opts })).text,
  );
  assert.equal(listedPrompts.prompts[0].name, "memory-search");
  assert.equal(listedPrompts.prompts[0].description, "Search memory");

  const called = await callTool("basic_memory", {
    action: "call",
    tool: "bm_search",
    arguments: { query: "note" },
    ...opts,
  });
  assert.equal(called.ok, true, called.text);
  assert.match(called.text, /found: note-a/);

  const errorCall = await callTool("basic_memory", {
    action: "call",
    tool: "does_not_exist",
    ...opts,
  });
  assert.equal(errorCall.ok, false);

  const read = await callTool("basic_memory", {
    action: "read",
    uri: "memory://notes/note-a",
    ...opts,
  });
  assert.equal(read.ok, true, read.text);
  assert.match(read.text, /hello world/);

  const missingUri = await callTool("basic_memory", { action: "read", ...opts });
  assert.equal(missingUri.ok, false);
  assert.match(missingUri.text, /requires uri/);

  const unknown = await callTool("basic_memory", {
    action: "not-an-action",
    ...opts,
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /unknown basic_memory action/);
});

test("basic_memory tool fails closed when unavailable or the server dies", async () => {
  const home = tmp();
  try {
    const ctx = {
      basicMemory: { lookupEnv: { PATH: "", HOME: home }, home, useUv: false },
    };
    const status = await callTool("basic_memory", { action: "status" }, ctx);
    assert.equal(status.ok, false);
    const parsed = JSON.parse(status.text);
    assert.equal(parsed.available, false);
    assert.match(parsed.reason, /unavailable/);

    const caps = await callTool("basic_memory", { action: "capabilities" }, ctx);
    assert.equal(caps.ok, false);
    assert.match(caps.text, /basic-memory unavailable/);

    const dead = await callTool("basic_memory", {
      action: "capabilities",
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      timeoutMs: 2000,
    });
    assert.equal(dead.ok, false);
    assert.match(dead.text, /basic_memory capabilities failed/);

    const registry = new ServerRegistry();
    const failed = await connectBasicMemory(registry, {
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      timeoutMs: 2000,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.available, true);
    assert.match(failed.reason, /connect failed/);
    await registry.shutdown();
  } finally {
    cleanup(home);
  }
});
