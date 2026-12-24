import { NODE } from '../node-bin.mjs';
// Staleness rules for the cached VM gate status.
//
// A cache older than GATE_TTL_MS must never be reported as a passing gate: a
// dead refresh looks exactly like a green gate, and that is how the loop ends up
// with no active task while every session is told "100/90 complete".
//
// Consumers therefore fail closed (stale => gate closed) and queue a throttled
// background refresh so the next call sees fresh data without blocking this one.

import { readFileSync, writeFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { resolveLib } from "./paths.mjs";
import { verifyGateCache, signGateCache, writeSignedGateCache } from "./vm-lessons.mjs";

export { verifyGateCache, signGateCache, writeSignedGateCache };

export const GATE_TTL_MS = 15 * 60 * 1000;
export const REFRESH_THROTTLE_MS = 60 * 1000;
export const GATE_FILE = process.env.HARNESS_GATE_CACHE || path.join(process.env.HOME || "/home/TWIG", "vm-loop-status.json");

const REFRESH_SCRIPT = resolveLib("vm-gate-status.mjs");

/** "45s", "3m 20s", "17h 42m" */
export function formatAge(ageSeconds) {
  const s = Math.max(0, Math.round(Number(ageSeconds) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/**
 * Read the cache and decide whether it may be trusted.
 * missing | stale | fresh — a malformed or undated cache counts as missing.
 */
export function readGateCache(file = GATE_FILE) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: null, ageSeconds: null, stale: true, missing: true, file };
  }
  const written = Date.parse(state?.ts ?? "");
  if (!Number.isFinite(written)) {
    return { state, ageSeconds: null, stale: true, missing: true, file };
  }
  const signature = verifyGateCache(state);
  const signed = signature.signed;
  const signatureValid = signature.ok;
  const unsigned = !signed;
  const forged = signed && !signatureValid && /mismatch|malformed/i.test(signature.reason);
  const unverifiable = signed && !signatureValid && !forged;
  const signatureState = signatureValid
    ? "valid"
    : forged
      ? "invalid"
      : unsigned
        ? "unsigned"
        : "unverifiable";
  const sigMeta = {
    signed,
    signatureValid,
    unsigned,
    forged,
    unverifiable,
    signature: signatureState,
    signatureReason: signature.reason,
  };
  const ageMs = Date.now() - written;
  if (ageMs < -60_000) {
    return { state, ageSeconds: 0, stale: true, missing: false, future: true, file, ...sigMeta };
  }
  const ageSeconds = Math.max(0, Math.round(ageMs / 1000));
  // A fresh unsigned or tampered row is never a pass: deleting/editing the
  // signature must fail closed just like an expired cache.
  return {
    state,
    ageSeconds,
    stale: ageMs > GATE_TTL_MS || !signatureValid,
    missing: false,
    future: false,
    file,
    ...sigMeta,
  };
}

/**
 * Kick a background refresh at most once per REFRESH_THROTTLE_MS, so a stale
 * cache heals itself on the next call. Never blocks, never throws.
 */
export function maybeRefresh(file = GATE_FILE) {
  if (process.env.HARNESS_NO_REFRESH) return false;
  // Local-first default: with no VM_HOST configured there is no VM to refresh
  // from — never SSH at a host nobody opted into.
  if (!process.env.VM_HOST) return false;
  const stamp = `${file}.refresh`;
  const now = Date.now();
  try {
    if (now - statSync(stamp).mtimeMs < REFRESH_THROTTLE_MS) return false;
  } catch {
    /* no stamp yet: allow the first refresh */
  }
  try {
    writeFileSync(stamp, `${now}\n`);
    const child = spawn(NODE, [REFRESH_SCRIPT], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, HARNESS_GATE_CACHE: file },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** One-line gate description. `stale` is true whenever the score must be ignored. */
export function describeGate(cache) {
  const { state, ageSeconds, stale, missing } = cache;
  if (missing || !state) {
    return { text: "VM GATE: no usable status cache — run: node ~/vm-gate-status.mjs", stale: true };
  }
  if (state.ok === false) {
    return { text: `VM GATE (${state.vm}): refresh failed — ${state.error ?? "unknown"}`, stale: true };
  }
  if (cache.future) {
    return {
      text: `VM GATE (${state.vm}): FUTURE timestamp — cached ${state.score}/${state.threshold} is NOT trusted; refresh queued`,
      stale: true,
    };
  }
  if (cache.forged) {
    return {
      text: `VM GATE (${state.vm}): INVALID HMAC — cached ${state.score}/${state.threshold} was forged or modified and is NOT trusted; refresh with a signed cache`,
      stale: true,
    };
  }
  if (cache.unsigned) {
    return {
      text: `VM GATE (${state.vm}): UNSIGNED cache — cached ${state.score}/${state.threshold} is NOT trusted; sign vm-loop-status.json with HMAC`,
      stale: true,
    };
  }
  if (stale) {
    return {
      text: `VM GATE (${state.vm}): STALE ${formatAge(ageSeconds)} old (TTL ${formatAge(GATE_TTL_MS / 1000)}) — cached ${state.score}/${state.threshold} is NOT trusted; refresh queued`,
      stale: true,
    };
  }
  return {
    text: `VM GATE (${state.vm}): ${state.status} score=${state.score}/${state.threshold} complete=${state.complete} next=${state.nextAction} (cached ${formatAge(ageSeconds)} ago)`,
    stale: false,
  };
}

/**
 * Local, token-free completion verdict used only by `HARNESS_LOCAL_GATE=1`.
 * It is the SAME set of local conditions `run.mjs gate` enforces after the VM
 * score: an active, approved (pin ok) task at or above its threshold, no open
 * prose, and — when the task declares them — machine-verified evidence and
 * visual parity. The VM cache is deliberately NOT consulted here. This never
 * invents a VM pass; it just refuses to let a dead cache block real local work.
 * Fail-closed: anything missing, changed-after-approval, or below the threshold
 * keeps the gate closed.
 */
export function localGateOpen(parts = {}) {
  const { task, policy = {}, pin, below, proseOpen, evidence, parity } = parts;
  if (!task?.active) return { open: false, reason: "no active task" };
  if (!pin?.pinned) return { open: false, reason: "task is not approved (no valid pin sidecar)" };
  if (pin.ok !== true) return { open: false, reason: pin.reason || "pin does not match the approved task" };
  if (below) return { open: false, reason: `task ${task.task?.id} ${task.score}/${policy.threshold} below threshold` };
  if (proseOpen) {
    const n = Array.isArray(parts.pendingHuman) ? parts.pendingHuman.length : "";
    return { open: false, reason: `${n} prose check(s) need acknowledgement` };
  }
  if (evidence && evidence.ok !== true) return { open: false, reason: `evidence ${evidence.reason}` };
  if (parity && parity.ok !== true) return { open: false, reason: `parity ${parity.reason}` };
  return {
    open: true, taskId: task.task?.id, score: task.score, threshold: policy.threshold,
    evidenceOk: !evidence || evidence.ok, parityOk: !parity || parity.ok,
  };
}

/**
 * Truthful one-token verdicts so a dead VM cache stops masquerading as a
 * local failure (546/547 below-gate runs taught agents to ignore the score).
 * VM_UNKNOWN means only "we could not refresh the remote cache" — never a
 * pass, never a local fail. LOCAL_UNKNOWN means no task to judge yet.
 */
export function localVerdict(parts = {}) {
  const verdict = localGateOpen(parts);
  if (!parts.task?.active) return { label: "LOCAL_UNKNOWN", open: false, reason: verdict.reason };
  return verdict.open
    ? { label: "LOCAL_PASS", open: true, ...verdict }
    : { label: "LOCAL_FAIL", open: false, reason: verdict.reason };
}

export function vmVerdict(cache = {}) {
  if (cache.stale || cache.missing || !cache.state || cache.state.ok === false) return { label: "VM_UNKNOWN", pass: false };
  const { state } = cache;
  const pass = Boolean(state.complete || Number(state.score) >= Number(state.threshold));
  return { label: pass ? "VM_PASS" : "VM_FAIL", pass };
}
