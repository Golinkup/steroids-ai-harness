// runner-lock.mjs — one runner owns the queue at a time.
//
// Several agents can try to continue the same queue (this session, the
// scheduled continuation fleet). Two runners in one task dir would spawn two
// agents in it and both try to archive it, so the queue takes a lock: a file
// holding { pid, at, startTicks, bootId }. The lock is stale when its holder
// is gone, has gone silent past maxAgeMs (a runner heartbeats after every
// task), or its process identity no longer matches (PID reuse / reboot) —
// and a stale lock is taken over, so a crashed runner can never block the
// queue. Every reap leaves a `<lock>.reaped` marker file as an audit trail.
import fs from 'node:fs';
import path from 'node:path';
import { identity, hasIdentity, identityValid, ownsLock } from './lock-identity.mjs';

export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;

const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

const remove = (file) => {
  try { fs.unlinkSync(file); return true; } catch { return false; }
};

function readLock(lockFile) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (Number.isInteger(holder.pid) && Number.isFinite(holder.at)) return holder;
  } catch { return null; } // missing or malformed: treated as stale
  return null;
}

// Create the lock only if it does not exist yet (wx), so two runners racing
// for a free queue agree on exactly one winner.
function tryCreate(lockFile, holder) {
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify(holder), { flag: 'wx' });
    return true;
  } catch { return false; }
}

// Audit trail for a stale takeover: best-effort marker recording who held
// the lock and why it was reaped. Never fatal.
function reapMarker(lockFile, holder, now) {
  try {
    fs.writeFileSync(`${lockFile}.reaped`, JSON.stringify({ reapedAt: now, prev: holder ?? null }));
  } catch { /* audit only */ }
}

// Returns { held: true } when this runner owns the queue,
// or { held: false, holder } when a live runner already does.
export function acquire(lockFile, { pid = process.pid, now = Date.now(), isAlive = isRunning, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreate(lockFile, { pid, at: now, ...(identity(pid) || {}) })) return { held: true, holder: null };
    const holder = readLock(lockFile);
    const fresh = holder !== null && now - holder.at <= maxAgeMs;
    // Live = fresh + different pid + alive + identity intact. An identified
    // holder whose boot_id or startTicks no longer match is PID reuse or a
    // reboot: stale, however alive its pid looks. Legacy (no identity) keeps
    // the old pid-alive rule so an upgrade never strands a live queue.
    const live = fresh && holder.pid !== pid && isAlive(holder.pid)
      && (!hasIdentity(holder) || identityValid(holder));
    if (live) return { held: false, holder };
    reapMarker(lockFile, holder, now);
    remove(lockFile); // stale: holder gone, silent, malformed, or identity mismatch
  }
  return { held: false, holder: readLock(lockFile) };
}

// A running runner renews its lock so other runners can tell it is alive.
// Ownership is identity-checked: a reused pid cannot renew someone else's lock.
export function heartbeat(lockFile, pid = process.pid, now = Date.now()) {
  const holder = readLock(lockFile);
  if (!ownsLock(holder, pid)) return false;
  fs.writeFileSync(lockFile, JSON.stringify({ ...holder, at: now }));
  return true;
}

// Only the holder may release.
export function release(lockFile, pid = process.pid) {
  return ownsLock(readLock(lockFile), pid) ? remove(lockFile) : false;
}
