#!/usr/bin/env node
// laya-server-fitted.mjs — launcher for the REAL Laya Jev-compatible HTTP server
// carrying a FITTED orchestrator policy on the vega lane.
//
// Mirrors laya-server.mjs (untouched): spawns a detached Python process, same
// HF-cache resolution, same /health probe that exits quietly when the port is
// already owned. The two differences:
//   1. it spawns evals/serve-fitted-policy.py, which builds the Router itself with
//      `Router(vega=<already-fitted agent>, vega_default=True)` -- `python -m
//      laya.serve` has no way to install a fitted policy, so a new entrypoint is
//      the only seam;
//   2. it points LOCAL_JEV_PORT at its own port (8792 by default), never 8766,
//      because 8766 is the shared vega server other agents use.
//
//   LOCAL_JEV_PORT=8792 node laya-server-fitted.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.HOME || '/home/TWIG';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LOCAL_JEV_PORT || 8792);
const LAYA_ROOT = process.env.LAYA_ROOT || path.join(HOME, 'laya');
const PYTHON = path.join(LAYA_ROOT, '.venv', 'bin', 'python');
const LOG = path.join(HOME, '.local/state/laya-serve-fitted.log');
const POLICY = process.env.FITTED_POLICY_DIR || path.join(ROOT, 'evals/fitted-orchestrator');

const healthURL = `http://127.0.0.1:${PORT}/health`;
try {
  const res = await fetch(healthURL, { signal: AbortSignal.timeout(800) });
  if (res.ok) process.exit(0);
} catch {}

if (!fs.existsSync(PYTHON)) {
  console.error(`[laya-fitted] missing Python env at ${PYTHON}; run ~/laya/setup_laya.sh first`);
  process.exit(1);
}

const DEFAULT_HF_HOME = path.join(HOME, '.cache', 'huggingface');
const HF_HOME = process.env.HF_HOME
  || (fs.existsSync(path.join(DEFAULT_HF_HOME, 'hub', 'models--Qwen--Qwen3.5-0.8B'))
    ? DEFAULT_HF_HOME
    : path.join(LAYA_ROOT, '.hf-cache'));

fs.mkdirSync(path.dirname(LOG), { recursive: true });
const log = fs.openSync(LOG, 'a');
const env = {
  ...process.env,
  LAYA_HOST: '127.0.0.1',
  LAYA_PORT: String(PORT),
  HF_HOME,
  HF_HUB_DISABLE_XE: '1',
  TOKENIZERS_PARALLELISM: 'false',
  USE_TF: '0',
  USE_TORCH: '1',
};

const child = spawn(PYTHON, [path.join(ROOT, 'evals/serve-fitted-policy.py'), '--policy', POLICY], {
  detached: true,
  stdio: ['ignore', log, log],
  env,
});
child.unref();
console.log(`[laya-fitted] started laya-serve with a fitted orchestrator policy on 127.0.0.1:${PORT} (pid ${child.pid})`);