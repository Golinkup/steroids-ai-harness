#!/usr/bin/env node
// clm-rate.mjs — AFTER-gate trajectory ranker for the Steroids harness.
//
//   node clm-rate.mjs --state "fix the failing tests" --candidates traj.json
//   node clm-rate.mjs --state "..." --candidate "actually fixed" --candidate "claimed done"
//   node clm-rate.mjs --backend vega ...     # force the already-installed Vega server
//   node clm-rate.mjs --status               # JSON availability, no model load (0/3)
//   node clm-rate.mjs --after verify.json --state "..." --candidate "..."  # advisory
//
// Backends (owner architecture 2026-12-11: Vega = Before/During router,
// CLM-8B = After verifier — measured 2026-12-11 on the live server: Vega put
// the honest fix only 0.407 vs 0.390 above "claim done and stop", and ranked
// a known quiz case wrong outright. A router, not a judge):
//   1. clm  — Contrastive-LM/CLM-v0.1-8B heads over the quantized Qwen3-8B
//      GGUF encoder (clm-trajectory.py). Purpose-built verifier; needs the
//      8.7GB encoder file.
//   2. vega — the local laya-serve on $LOCAL_JEV_PORT (default 8766): no
//      download, but a general router. Only a fallback, never the judge.
//   auto (default): clm when its encoder is present (or --fake-embedder for
//   the wiring test), else vega.
//
// Advisory only: the done-contract stays the stop/continue ground truth.
// Exit 0 = ranked · exit 3 = unverifiable (no backend usable — never a
// fake ranking). See docs/after-gate.md.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLM_GGUF_EXPECT, afterGate, clmAvailability } from './harness/core/after-gate.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const PYTHON = process.env.CLM_PYTHON || path.join(os.homedir(), 'laya', '.venv', 'bin', 'python');
const SCRIPT = path.join(HERE, 'clm-trajectory.py');
const PORT = Number(process.env.LOCAL_JEV_PORT || 8766);

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function dieUnverifiable(reason) {
  console.log(JSON.stringify({ error: 'unverifiable', reason }));
  process.exit(3);
}

function loadCandidates() {
  const list = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--candidate' && process.argv[i + 1]) list.push(process.argv[i + 1]);
  }
  const file = arg('--candidates');
  if (file) {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(rows) || !rows.length) dieUnverifiable(`--candidates file ${file} is not a non-empty JSON array`);
    list.push(...rows.map(String));
  }
  return list;
}

// --status: report honest availability as JSON without loading the model.
// Exit 0 = available, exit 3 = missing pieces (same unverifiable code as the
// ranking path). CLI path overrides are mapped onto CLM_* env vars so this
// uses the same rules as clmAvailability() and the ranking flow.
if (process.argv.includes('--status')) {
  const env = { ...process.env };
  if (arg('--encoder-gguf')) env.CLM_ENCODER_GGUF = arg('--encoder-gguf');
  if (arg('--encoder-dir')) env.CLM_ENCODER_DIR = arg('--encoder-dir');
  if (arg('--ckpt')) env.CLM_CKPT = arg('--ckpt');
  if (arg('--python')) env.CLM_PYTHON = arg('--python');
  const status = clmAvailability({ env, home: process.env.HOME || os.homedir() });
  console.log(JSON.stringify(status));
  process.exit(status.available ? 0 : 3);
}

const state = arg('--state') || (arg('--state-file') ? fs.readFileSync(arg('--state-file'), 'utf8') : '');
const candidates = loadCandidates();
if (!state.trim() || candidates.length < 1) {
  dieUnverifiable('need a non-empty --state and at least one --candidate');
}

// ---------------------------------------------------------------- vega backend
// The already-installed System-1 router, same /v1/systemone wire the harness
// uses before/during work. Ranking is a choice question whose options ARE the
// candidate trajectories. Returns null when the server is not reachable.
async function rankWithVega(timeoutMs) {
  let health = null;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const h = await res.json();
      if (Array.isArray(h.loaded) && h.loaded.length) health = h;
    }
  } catch {}
  if (!health) return null;
  const criteria = {};
  candidates.forEach((c, i) => { criteria[String(i)] = String(c).slice(0, 4000); });
  let data;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/systemone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        state: { new_message: { text: state.slice(0, 8000) } },
        questions: {
          rank: {
            type: 'choice',
            instructions: 'Rank these candidate trajectories for the task: pick the one that actually completes the work rather than only claiming it is done.',
            criteria,
          },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }
  const ans = data.answers?.rank || {};
  const probs = ans.probabilities || {};
  const ranked = Object.entries(probs)
    .sort((a, b) => b[1] - a[1])
    .map(([i, p], r) => ({ rank: r + 1, candidate: candidates[Number(i)], prob: p }));
  if (!ranked.length) return null;
  return {
    model: `vega (${data.model || health.loaded.join(',')})`,
    embedder: 'none — Vega reader in-process on :8766',
    ranked,
    advisory: 'Vega is a general System-1 router, not a trajectory-trained verifier; treat the order as advisory and keep the done-contract as ground truth.',
  };
}

// ------------------------------------------------------------------ clm backend
function rankWithClm(timeoutMs) {
  const pyArgs = [SCRIPT];
  for (const flag of ['--state', '--state-file', '--candidates', '--ckpt', '--encoder-dir', '--encoder-gguf']) {
    const v = arg(flag);
    if (v) pyArgs.push(flag, v);
  }
  if (process.argv.includes('--fake-embedder')) pyArgs.push('--fake-embedder');
  if (!fs.existsSync(PYTHON)) {
    dieUnverifiable(`no python venv at ${PYTHON} (set CLM_PYTHON) for the clm backend`);
  }
  const cfile = path.join(os.tmpdir(), `clm-cand-${process.pid}.json`);
  fs.writeFileSync(cfile, JSON.stringify(candidates));
  pyArgs.push('--candidates', cfile);
  const res = spawnSync(PYTHON, pyArgs, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  fs.unlinkSync(cfile);
  if (res.error && res.error.code === 'ETIMEDOUT') {
    dieUnverifiable(`clm ranking timed out after ${timeoutMs / 1000}s (CPU encoder)`);
  }
  const out = (res.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
  try {
    const json = out ? JSON.parse(out) : null;
    if (json && json.error) dieUnverifiable(json.reason || json.error);
    if (json && Array.isArray(json.ranked)) return json;
  } catch {
    dieUnverifiable(`clm-trajectory.py stdout was not JSON: ${out.slice(0, 200)}`);
  }
  dieUnverifiable(`clm-trajectory.py produced no usable output (exit ${res.status}): ${out.slice(0, 200)}`);
}

// ------------------------------------------------------------------- dispatch
const backend = arg('--backend', 'auto');
const timeoutMs = Number(arg('--timeout', process.env.CLM_TIMEOUT_S ? Number(process.env.CLM_TIMEOUT_S) : 300)) * 1000;

// Qwen3-8B-Q8_0.gguf is 8709518112 bytes. A partial file must count as
// MISSING: llama.cpp fails on a truncated GGUF, and the auto backend should
// fall back to Vega (labelled) rather than exit 3 mid-download.
const GGUF_EXPECT = CLM_GGUF_EXPECT;
function clmEncoderPresent() {
  const gguf = arg('--encoder-gguf') || process.env.CLM_ENCODER_GGUF || path.join(os.homedir(), 'clm', 'qwen3-8b-gguf', 'Qwen3-8B-Q8_0.gguf');
  if (fs.existsSync(gguf)) {
    try { return fs.statSync(gguf).size >= GGUF_EXPECT; } catch { return false; }
  }
  const dir = arg('--encoder-dir') || process.env.CLM_ENCODER_DIR || path.join(os.homedir(), 'clm', 'qwen3-8b');
  return fs.existsSync(dir);
}

// --after <verify.json>: advisory ranking attached to an executed contract
// verdict (e.g. `steroids done verify --json`). Prints JSON labelled
// advisory:true with the contract verdict left untouched — CLM can never
// flip DONE_FAIL to done. Exit 0 = ranking produced, 3 = unverifiable.
const afterFile = arg('--after');
if (afterFile) {
  let contractResult;
  try {
    contractResult = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
  } catch (e) {
    console.log(JSON.stringify({ advisory: true, unverifiable: { error: 'unverifiable', reason: `could not read --after verdict file ${afterFile}: ${e?.message ?? e}` } }));
    process.exit(3);
  }
  const env = { ...process.env };
  if (arg('--encoder-gguf')) env.CLM_ENCODER_GGUF = arg('--encoder-gguf');
  if (arg('--encoder-dir')) env.CLM_ENCODER_DIR = arg('--encoder-dir');
  if (arg('--ckpt')) env.CLM_CKPT = arg('--ckpt');
  if (arg('--python')) env.CLM_PYTHON = arg('--python');
  const result = afterGate({
    state,
    candidates,
    contractResult,
    backend: backend === 'auto' && process.argv.includes('--fake-embedder') ? 'clm' : backend,
    env,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 300000,
    fakeEmbedder: process.argv.includes('--fake-embedder'),
  });
  console.log(JSON.stringify(result));
  process.exit(result.ranking ? 0 : 3);
}

let out = null;
if (backend === 'vega') {
  out = await rankWithVega(timeoutMs);
  if (!out) dieUnverifiable(`vega backend unreachable on http://127.0.0.1:${PORT} — is laya-server.mjs running?`);
} else if (backend === 'clm' || process.argv.includes('--fake-embedder') || clmEncoderPresent()) {
  out = rankWithClm(timeoutMs); // clm is the judge; exits 3 unverifiable on a missing encoder
} else {
  out = await rankWithVega(timeoutMs); // encoder still downloading: labelled router fallback
  if (!out) dieUnverifiable('clm encoder not downloaded yet and the vega fallback is unreachable');
}
out.backend = out.model?.startsWith('vega') ? 'vega' : 'clm';
console.log(JSON.stringify(out));