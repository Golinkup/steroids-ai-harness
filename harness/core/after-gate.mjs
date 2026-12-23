// harness/core/after-gate.mjs — AFTER-gate wiring for the CLM trajectory ranker.
//
// Pipeline position:
//   Before / During — Vega (local Laya router) is the optional advisory router.
//   After           — CLM-8B ranks candidate trajectories against the state.
//
// Hard rule: the executed done-contract is the ONLY source of truth for
// "done" (DONE_PASS / DONE_FAIL / DONE_UNVERIFIABLE). CLM output is advisory
// and can never flip, weaken, or override the contract verdict. When the CLM
// files are missing or the backend fails, the result is honestly
// `unverifiable` — never a fabricated ranking.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");

// Qwen3-8B-Q8_0.gguf is exactly 8709518112 bytes. A partial file counts as
// missing: llama.cpp fails on a truncated GGUF.
export const CLM_GGUF_EXPECT = 8709518112;
export const CLM_RATE = path.join(ROOT, "clm-rate.mjs");

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function dirExists(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Pure filesystem/venv availability check for the CLM After-gate backend.
 * Never loads the model and never spawns Python. Mirrors clm-rate.mjs rules:
 *   - venv python exists (CLM_PYTHON or ~/laya/.venv/bin/python)
 *   - CLM checkpoint exists (CLM_CKPT or ~/clm/CLM_v0.1-8B.pt)
 *   - encoder exists: GGUF at least 8709518112 bytes (CLM_ENCODER_GGUF or
 *     ~/clm/qwen3-8b-gguf/Qwen3-8B-Q8_0.gguf) OR bf16 encoder dir
 *     (CLM_ENCODER_DIR or ~/clm/qwen3-8b)
 */
export function clmAvailability({ env = process.env, home } = {}) {
  const e = env || {};
  const h = home || e.HOME || os.homedir();
  const python = e.CLM_PYTHON || path.join(h, "laya", ".venv", "bin", "python");
  const ckpt = e.CLM_CKPT || path.join(h, "clm", "CLM_v0.1-8B.pt");
  const gguf = e.CLM_ENCODER_GGUF || path.join(h, "clm", "qwen3-8b-gguf", "Qwen3-8B-Q8_0.gguf");
  const encoderDir = e.CLM_ENCODER_DIR || path.join(h, "clm", "qwen3-8b");

  const missing = [];
  const pythonOk = fs.existsSync(python);
  if (!pythonOk) missing.push(`python venv missing at ${python}`);
  const ckptOk = fs.existsSync(ckpt);
  if (!ckptOk) missing.push(`CLM checkpoint missing at ${ckpt}`);

  const ggufSize = fileSize(gguf);
  const ggufOk = ggufSize >= CLM_GGUF_EXPECT;
  const encoderDirOk = dirExists(encoderDir);
  if (!ggufOk && !encoderDirOk) {
    if (ggufSize >= 0) {
      missing.push(`GGUF encoder at ${gguf} is ${ggufSize} bytes, expected >= ${CLM_GGUF_EXPECT} (partial/truncated) and no encoder dir at ${encoderDir}`);
    } else {
      missing.push(`encoder missing: no GGUF at ${gguf} and no bf16 dir at ${encoderDir}`);
    }
  }

  const available = missing.length === 0;
  return {
    available,
    backend: available ? "clm" : "unavailable",
    reason: available ? null : missing.join("; "),
    gguf,
    ckpt,
    python,
    encoder: ggufOk ? gguf : (encoderDirOk ? encoderDir : null),
    encoder_kind: ggufOk ? "gguf" : (encoderDirOk ? "bf16-dir" : null),
    gguf_expected_bytes: CLM_GGUF_EXPECT,
  };
}

function unverifiable(reason) {
  return { error: "unverifiable", reason };
}

/**
 * Invoke clm-rate.mjs and parse its JSON. Returns {model, embedder, ranked}
 * (plus backend/elapsed_s when present) or {error:'unverifiable', reason}.
 * Never fabricates a ranking: any spawn/parse/non-zero/error result is
 * unverifiable.
 */
export function rankTrajectories({
  state,
  candidates,
  backend = "auto",
  env = {},
  timeoutMs = 300000,
  fakeEmbedder = false,
  clmRate = CLM_RATE,
} = {}) {
  if (!String(state ?? "").trim() || !Array.isArray(candidates) || candidates.length < 1) {
    return unverifiable("need a non-empty state and at least one candidate");
  }
  const args = [clmRate, "--backend", backend, "--state", String(state)];
  for (const c of candidates) args.push("--candidate", String(c));
  if (fakeEmbedder) args.push("--fake-embedder");

  const res = spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (res.error && (res.error.code === "ETIMEDOUT" || res.signal)) {
    return unverifiable(`clm ranking timed out after ${timeoutMs}ms`);
  }
  if (res.error) {
    return unverifiable(`could not run clm-rate.mjs: ${res.error.message || res.error}`);
  }
  const out = (res.stdout || "").trim().split("\n").filter(Boolean).pop() || "";
  let json = null;
  try {
    json = out ? JSON.parse(out) : null;
  } catch {
    return unverifiable(`clm-rate.mjs stdout was not JSON: ${out.slice(0, 200)}`);
  }
  if (json && json.error) {
    return unverifiable(json.reason || String(json.error));
  }
  if (res.status !== 0) {
    return unverifiable(`clm-rate.mjs exited ${res.status}: ${out.slice(0, 200)}`);
  }
  if (!json || !Array.isArray(json.ranked)) {
    return unverifiable("clm-rate.mjs produced no ranked trajectory list");
  }
  return {
    model: json.model,
    embedder: json.embedder,
    ranked: json.ranked,
    backend: json.backend ?? backend,
    elapsed_s: json.elapsed_s,
  };
}

function finalizeAfterGate(outcome, contractVerdict) {
  if (outcome && Array.isArray(outcome.ranked)) {
    const ranking = {
      model: outcome.model,
      embedder: outcome.embedder,
      ranked: outcome.ranked,
    };
    return {
      advisory: true,
      contractVerdict,
      ranking,
      unverifiable: null,
      note: `CLM ranking is advisory only; it never overrides the executed contract verdict (${contractVerdict ?? "none"}). The executed done-contract remains the source of truth.`,
    };
  }
  const reason = outcome?.reason || outcome?.error?.reason || outcome?.error || "ranking unavailable";
  return {
    advisory: true,
    contractVerdict,
    ranking: null,
    unverifiable: { error: "unverifiable", reason: String(reason) },
    note: `CLM ranking unavailable; advisory only, and the executed contract verdict (${contractVerdict ?? "none"}) remains the source of truth.`,
  };
}

/**
 * Run the advisory After-gate. `contractResult` is the executed done-contract
 * report (e.g. `done verify --json`). This function NEVER mutates
 * contractResult and NEVER flips its verdict: a DONE_FAIL stays DONE_FAIL
 * even if CLM ranks "claimed done" first, and an unverifiable CLM ranking
 * never turns a DONE_PASS into a failure or vice versa.
 *
 * Injectable `ranker` for unit tests: (args) => {model, embedder, ranked} |
 * {error:'unverifiable', reason}. May be sync or async.
 */
export function afterGate({
  state,
  candidates,
  contractResult,
  ranker,
  rank,
  backend = "auto",
  env,
  timeoutMs,
  fakeEmbedder,
} = {}) {
  const contractVerdict = contractResult && typeof contractResult === "object"
    ? (contractResult.verdict ?? null)
    : (typeof contractResult === "string" ? contractResult : null);
  const fn = typeof ranker === "function"
    ? ranker
    : (typeof rank === "function" ? rank : rankTrajectories);
  let outcome;
  try {
    outcome = fn({ state, candidates, backend, env, timeoutMs, fakeEmbedder });
  } catch (e) {
    outcome = { error: "unverifiable", reason: String(e?.message ?? e) };
  }
  if (outcome && typeof outcome.then === "function") {
    return outcome.then((resolved) => finalizeAfterGate(resolved, contractVerdict));
  }
  return finalizeAfterGate(outcome, contractVerdict);
}
