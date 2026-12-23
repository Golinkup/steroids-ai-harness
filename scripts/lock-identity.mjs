// lock-identity.mjs — process identity for lock holders (pid alone is not identity).
//
// A lock file carrying only { pid } cannot tell a live holder from a PID that
// was reused after the holder died: PID reuse (wrap, or reuse after crash)
// makes a stale lock look alive (dead worker holds the lock forever) or a
// live lock look stealable. Identity = { pid, startTicks, bootId }:
// startTicks is /proc/<pid>/stat field 22 (process start time in clock ticks
// since boot), bootId identifies the current boot (pattern: letta
// process-identity.ts). All three must match for an identified holder to be
// live; a reboot invalidates every lock at once.
import fs from 'node:fs';

const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

export function bootId(file = BOOT_ID_FILE) {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

// starttime is field 22 of /proc/<pid>/stat. comm (field 2) may contain
// spaces and parens, so split after the LAST ')' and count from field 3:
// field 22 is index 19 of the remainder.
export function startTicks(pid, statFile = `/proc/${pid}/stat`) {
  try {
    const s = fs.readFileSync(statFile, 'utf8');
    const ticks = Number(s.slice(s.lastIndexOf(')') + 2).split(/\s+/)[19]);
    return Number.isFinite(ticks) && ticks > 0 ? ticks : null;
  } catch { return null; }
}

// The identity of a process; null when unreadable (gone, or non-Linux).
// Lock writers spread this over their holder record.
export function identity(pid = process.pid) {
  const ticks = startTicks(pid);
  const boot = bootId();
  return ticks !== null && boot ? { pid, startTicks: ticks, bootId: boot } : null;
}

export const hasIdentity = (holder) =>
  Boolean(holder && (holder.startTicks !== undefined || holder.bootId !== undefined));

// An identified holder is stale the moment its boot_id differs (reboot) or
// its pid now belongs to a different process (startTicks mismatch = reuse).
export function identityValid(holder) {
  if (!hasIdentity(holder)) return false;
  return holder.bootId === bootId() && startTicks(holder.pid) === holder.startTicks;
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

// Is this holder a live process? Legacy holders (no identity fields, written
// before this module existed) fall back to pid-alive, so an upgrade never
// strands a running queue; identified holders must also pass identityValid.
export function holderLive(holder, { now = Date.now(), maxAgeMs = Infinity, isAlive = pidAlive } = {}) {
  if (!holder || !Number.isInteger(holder.pid) || !holder.pid) return false;
  if (Number.isFinite(holder.at) && now - holder.at > maxAgeMs) return false;
  if (!isAlive(holder.pid)) return false;
  return hasIdentity(holder) ? identityValid(holder) : true;
}

// Ownership for heartbeat/release: same pid AND same identity. A reused pid
// must never renew or delete a lock it did not create.
export function ownsLock(holder, pid = process.pid) {
  if (!holder || holder.pid !== pid) return false;
  return hasIdentity(holder) ? identityValid(holder) : true;
}
