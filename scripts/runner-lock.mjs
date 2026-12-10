// runner-lock.mjs — one runner owns the queue at a time.
//
// Several agents can try to continue the same queue (this session, the
// scheduled continuation fleet). Two runners in one task dir would spawn two
// agents in it and both try to archive it, so the queue takes a lock: a file
// holding { pid, at }. The lock is stale when its holder is gone or has gone
// silent past maxAgeMs — a runner heartbeats after every task — and a stale
// lock is taken over, so a crashed runner can never block the queue.
import fs from 'node:fs';
import path from 'node:path';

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

// Returns { held: true } when this runner owns the queue,
// or { held: false, holder } when a live runner already does.
export function acquire(lockFile, { pid = process.pid, now = Date.now(), isAlive = isRunning, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreate(lockFile, { pid, at: now })) return { held: true, holder: null };
    const holder = readLock(lockFile);
    const fresh = holder !== null && now - holder.at <= maxAgeMs;
    if (fresh && holder.pid !== pid && isAlive(holder.pid)) return { held: false, holder };
    remove(lockFile); // stale: holder gone, silent too long, or malformed
  }
  return { held: false, holder: readLock(lockFile) };
}

// A running runner renews its lock so other runners can tell it is alive.
export function heartbeat(lockFile, pid = process.pid, now = Date.now()) {
  if (readLock(lockFile)?.pid !== pid) return false;
  fs.writeFileSync(lockFile, JSON.stringify({ pid, at: now }));
  return true;
}

// Only the holder may release.
export function release(lockFile, pid = process.pid) {
  return readLock(lockFile)?.pid === pid ? remove(lockFile) : false;
}
