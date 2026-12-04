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
  const ageSeconds = Math.max(0, Math.round((Date.now() - written) / 1000));
  return { state, ageSeconds, stale: ageSeconds * 1000 > GATE_TTL_MS, missing: false, file };
}

/**
 * Kick a background refresh at most once per REFRESH_THROTTLE_MS, so a stale
 * cache heals itself on the next call. Never blocks, never throws.
 */
export function maybeRefresh(file = GATE_FILE) {
  if (process.env.HARNESS_NO_REFRESH) return false;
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
  if (stale) {
    return {
      text: `VM GATE (${state.vm}): STALE ${formatAge(ageSeconds)} old — cached ${state.score}/${state.threshold} is NOT trusted; refresh queued`,
      stale: true,
    };
  }
  return {
    text: `VM GATE (${state.vm}): ${state.status} score=${state.score}/${state.threshold} complete=${state.complete} next=${state.nextAction} (cached ${formatAge(ageSeconds)} ago)`,
    stale: false,
  };
}
