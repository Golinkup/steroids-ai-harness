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
//
// System-1 engine (2026-12-11): Vega by default. `vegaml` ships inside the
// laya package (>=0.4.23); LAYA_VEGA_DEFAULT=1 routes ALL text to the Vega
// engine (frozen reader + physics heads: conformal set, abstain, route)
// instead of the classic encoder checkpoints under ~/laya/models. The wire
// contract (/v1/systemone) is identical; harness clients explicitly send
// model:"vega" and verify /health loaded includes "vega" (fail closed).
// Roll back to the classic encoders only deliberately: LAYA_VEGA_DEFAULT=0
// (clients will refuse that server; it is for engine-parity comparisons).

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
  if (res.ok) {
    const text = await res.text();
    let info = null;
    try { info = JSON.parse(text); } catch { info = null; }
    const loaded = Array.isArray(info?.loaded) ? info.loaded.map(String) : null;
    if (loaded?.some((m) => m.toLowerCase().includes('vega'))) process.exit(0);
    if (String(text).trim().toLowerCase() === 'ok' && !info) process.exit(0);
    // A classic-only or stand-in server already owns the port: never pretend
    // it is Vega. Exit non-zero with the reason instead of silently passing.
    const who = info?.standin === true || /laya-local-gateway/i.test(String(info?.service || ''))
      ? 'stand-in gateway (not Vega)'
      : loaded ? `loaded=[${loaded.join(', ')}] without Vega` : 'unknown non-Vega service';
    console.error(`[laya] port ${PORT} already served by ${who}; refusing to masquerade as Vega`);
    process.exit(1);
  }
} catch {}

if (!fs.existsSync(PYTHON)) {
  console.error(`[laya] missing Python env at ${PYTHON}; run ~/laya/setup_laya.sh first`);
  process.exit(1);
}

// HF cache: prefer the default ~/.cache/huggingface when the Vega reader is
// already cached there (Xet CAS blobs are symlinked from hub/blobs, so a
// copied cache breaks). Falls back to ~/laya/.hf-cache (classic checkpoints).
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
  LAYA_PRELOAD: process.env.LAYA_PRELOAD || '1',
  // Vega by default (see header): preload only the vega lane, never the
  // classic checkpoints. Set LAYA_VEGA_DEFAULT=0 only for explicit rollback.
  LAYA_VEGA_DEFAULT: process.env.LAYA_VEGA_DEFAULT || '1',
  LAYA_MODELS: process.env.LAYA_MODELS || (process.env.LAYA_VEGA_DEFAULT === '0' ? 'english' : 'vega'),
  // Classic-encoder fallback wiring, only served when Vega is off. Point it
  // at the checkpoint setup_laya.sh already downloaded into ~/laya/models
  // instead of re-downloading 842 MB from the Hub into an empty HF cache:
  // without this, snapshot_download(english) ignores the local weights.
  ...(process.env.LAYA_VEGA_DEFAULT !== '0' ? {} : {
    ...(!process.env.LAYA_EXTRA_MODELS && fs.existsSync(path.join(LAYA_ROOT, 'models', 'laya', 'model.safetensors'))
      ? { LAYA_EXTRA_MODELS: JSON.stringify({ english: path.join(LAYA_ROOT, 'models', 'laya') }) }
      : {}),
    LAYA_DEFAULT_MODEL: process.env.LAYA_DEFAULT_MODEL || 'english',
  }),
  LAYA_AUTO_TASK: process.env.LAYA_AUTO_TASK || '0',
  HF_HOME,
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
console.log(`[laya] started real laya-serve (Vega) on 127.0.0.1:${PORT} (pid ${child.pid})`);
