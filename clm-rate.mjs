#!/usr/bin/env node
// clm-rate.mjs — node wrapper for the CLM-8B AFTER-gate trajectory ranker.
//
//   node clm-rate.mjs --state "fix the failing tests" --candidates traj.json
//   node clm-rate.mjs --state "..." --candidate "actually fixed" --candidate "claimed done"
//
// Prints the CLM ranking as JSON on stdout. Exit 0 = ranked (advisory only —
// the done-contract still decides stop/continue). Exit 3 = unverifiable:
// encoder/checkpoint/package missing on this machine, never a fake ranking.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const PYTHON = process.env.CLM_PYTHON || path.join(process.env.HOME || '', 'laya', '.venv', 'bin', 'python');
const SCRIPT = path.join(HERE, 'clm-trajectory.py');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const timeoutMs = Number(arg('--timeout', '600')) * 1000;
const pyArgs = [SCRIPT];
for (const flag of ['--state', '--state-file', '--candidates', '--ckpt', '--encoder-dir']) {
  const v = arg(flag);
  if (v) pyArgs.push(flag, v);
}
if (process.argv.includes('--fake-embedder')) pyArgs.push('--fake-embedder');
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--candidate' && process.argv[i + 1]) pyArgs.push('--candidate', process.argv[i + 1]);
}

if (!fs.existsSync(PYTHON)) {
  console.log(JSON.stringify({ error: 'unverifiable', reason: `no python venv at ${PYTHON} (set CLM_PYTHON)` }));
  process.exit(3);
}

const res = spawnSync(PYTHON, pyArgs, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
if (res.error && res.error.code === 'ETIMEDOUT') {
  console.log(JSON.stringify({ error: 'unverifiable', reason: `CLM ranking timed out after ${timeoutMs / 1000}s (CPU Qwen3-8B encoder)` }));
  process.exit(3);
}
const out = (res.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
if (out) console.log(out);
else console.log(JSON.stringify({ error: 'unverifiable', reason: `clm-trajectory.py produced no output (exit ${res.status})` }));
process.exit(res.status === 0 ? 0 : 3);
