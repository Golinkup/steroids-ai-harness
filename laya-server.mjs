#!/usr/bin/env node
// laya-server.mjs — launcher for the REAL Laya Jev-compatible HTTP server.
//
// The harness used to ship a deterministic keyword-scoring shim here. That was
// never Laya: it had no weights and no model. This launcher starts the upstream
// `laya.serve` server (POST /v1/systemone, GET /health) from the local Python
// checkout, using the same LOCAL_JEV_PORT contract as the shim.
//
// The Python server logs to ~/.local/state/laya-serve.log. If a server already
// owns the port, it exits quietly and the health probe finds the live one.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const PORT = Number(process.env.LOCAL_JEV_PORT || 8766);
const LAYA_ROOT = process.env.LAYA_ROOT || path.join(HOME, 'laya');
const PYTHON = path.join(LAYA_ROOT, '.venv', 'bin', 'python');
const LOG = path.join(HOME, '.local', 'state', 'laya-serve.log');

const healthURL = `http://127.0.0.1:${PORT}/health`;
try {
  const res = await fetch(healthURL, { signal: AbortSignal.timeout(800) });
  if (res.ok) process.exit(0);
} catch {}

if (!fs.existsSync(PYTHON)) {
  console.error(`[laya] missing Python env at ${PYTHON}; run ~/laya/setup_laya.sh first`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(LOG), { recursive: true });
const log = fs.openSync(LOG, 'a');
const env = {
  ...process.env,
  LAYA_HOST: '127.0.0.1',
  LAYA_PORT: String(PORT),
  LAYA_PRELOAD: process.env.LAYA_PRELOAD || '1',
  // Only the English checkpoint is installed here; don't preload or route to
  // the multilingual / typed-decisions checkpoints that aren't on disk.
  LAYA_MODELS: process.env.LAYA_MODELS || 'english',
  // Serve the checkpoint setup_laya.sh already downloaded into ~/laya/models
  // instead of re-downloading 842 MB from the Hub into an empty HF cache:
  // without this, snapshot_download(english) ignores the local weights.
  ...(!process.env.LAYA_EXTRA_MODELS && fs.existsSync(path.join(LAYA_ROOT, 'models', 'laya', 'model.safetensors'))
    ? { LAYA_EXTRA_MODELS: JSON.stringify({ english: path.join(LAYA_ROOT, 'models', 'laya') }) }
    : {}),
  LAYA_DEFAULT_MODEL: process.env.LAYA_DEFAULT_MODEL || 'english',
  LAYA_AUTO_TASK: process.env.LAYA_AUTO_TASK || '0',
  HF_HOME: process.env.HF_HOME || path.join(LAYA_ROOT, '.hf-cache'),
  HF_HUB_DISABLE_XET: '1',
  TOKENIZERS_PARALLELISM: 'false',
  USE_TF: '0',
  USE_TORCH: '1',
};

const child = spawn(PYTHON, ['-m', 'laya.serve'], {
  detached: true,
  stdio: ['ignore', log, log],
  env,
});
child.unref();
console.log(`[laya] started real laya-serve on 127.0.0.1:${PORT} (pid ${child.pid})`);
