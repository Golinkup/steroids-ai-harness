#!/usr/bin/env node
// steroids-mcp.mjs — expose SIM memory (CRSI ledger) as an MCP server.
//
// SIM normally lives in the shell (`sim report`, `sim note`, ...). This small
// stdio server lets OpenCode see and use the same memory as tools, alongside
// the REA MCP server. No dependencies; it just wraps sim-ledger.mjs.

import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { NODE } from './node-bin.mjs';

const SIM = fileURLToPath(new URL('./sim-ledger.mjs', import.meta.url));

const tools = [
  {
    name: 'steroids_memory_report',
    description: 'SIM memory status: open problems, stale attempts, pending notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'steroids_memory_list',
    description: 'List SIM problems with attempt counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'steroids_memory_inbox',
    description: 'List pending SIM notes not yet promoted to problems.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'steroids_memory_note',
    description: 'Write a note into the SIM inbox.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Note text' } },
      required: ['text'],
    },
  },
  {
    name: 'steroids_memory_propose',
    description: 'Commit a prediction BEFORE its outcome (the CRSI step that makes SIM memory).',
    inputSchema: {
      type: 'object',
      properties: {
        problem: { type: 'string' },
        what: { type: 'string', description: 'What will be tried' },
        predict: { type: 'string', description: 'Predicted outcome' },
        targetKind: { type: 'string' },
        target: { type: 'string' },
        file: { type: 'string' },
        evidence: { type: 'string' },
      },
      required: ['problem', 'what', 'predict'],
    },
  },
  {
    name: 'steroids_memory_record',
    description: 'Record the observed outcome of a proposed attempt.',
    inputSchema: {
      type: 'object',
      properties: {
        attempt: { type: 'string', description: 'Attempt id, e.g. A1' },
        fixed: { type: 'string' },
        missed: { type: 'string' },
        accepted: { type: 'boolean' },
        rejected: { type: 'boolean' },
      },
      required: ['attempt'],
    },
  },
  {
    name: 'steroids_memory_audit',
    description: 'Full SIM audit: problems, predictions and observations.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function runSim(args) {
  const out = spawnSync(NODE, [SIM, ...args], { encoding: 'utf8', timeout: 15000 });
  const text = String(out.stdout || '').trimEnd() || String(out.stderr || '').trimEnd();
  return { ok: out.status === 0, text: text || '(no output)' };
}

function callTool(name, a = {}) {
  const args = [];
  switch (name) {
    case 'steroids_memory_report': args.push('report'); break;
    case 'steroids_memory_list': args.push('list'); break;
    case 'steroids_memory_inbox': args.push('inbox'); break;
    case 'steroids_memory_audit': args.push('audit'); break;
    case 'steroids_memory_note': args.push('note', String(a.text ?? '')); break;
    case 'steroids_memory_propose':
      args.push('propose', '--problem', String(a.problem ?? ''),
        '--what', String(a.what ?? ''), '--predict', String(a.predict ?? ''));
      for (const [flag, value] of [
        ['--target-kind', a.targetKind], ['--target', a.target],
        ['--file', a.file], ['--evidence', a.evidence],
      ]) if (value !== undefined && value !== '') args.push(flag, String(value));
      break;
    case 'steroids_memory_record':
      args.push('record', String(a.attempt ?? ''));
      if (a.fixed) args.push('--fixed', String(a.fixed));
      if (a.missed) args.push('--missed', String(a.missed));
      if (a.accepted) args.push('--accepted');
      if (a.rejected) args.push('--rejected');
      break;
    default:
      return { ok: false, text: `unknown tool ${name}` };
  }
  return runSim(args);
}

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = request;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'steroids-ai-harness', version: '0.0.1' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools } }); return; }
  if (method === 'tools/call') {
    const { ok, text } = callTool(params.name, params.arguments || {});
    send({
      jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text }], isError: !ok },
    });
    return;
  }
  send({
    jsonrpc: '2.0', id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
});
