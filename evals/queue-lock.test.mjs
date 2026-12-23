// Queue lock semantics, tested inline (no daemons, no timing luck).
// Model — the same one bin/steroids-queue.mjs withLock() enforces on disk:
//   * the lock is an O_EXCL create: `openSync(lock, 'wx')` can only ever
//     succeed if the file is absent, so exactly ONE claimant wins the create;
//   * a holder that is alive AND has been silent for less than the stale
//     window still OWN the lock — a second acquire must be refused, never
//     stolen (stealing a live hold is how two writers race a read-modify-
//     write and lose a nextId);
//   * a holder that is gone (dead pid), unparseable (no holder), or silent
//     past the stale window is a corpse, and the lock may be taken over so a
//     crashed worker cannot wedge the queue forever.
//
// `acquire` is the real filesystem path (O_EXCL create + statSync mtime);
// `alive` and `now` are injected so the dead/stale cases need no sleeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openSync,
  writeSync,
  closeSync,
  readFileSync,
  existsSync,
  statSync,
  utimesSync,
  writeFileSync,
  unlinkSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const LOCK_STALE_MS = 10_000;
const LOCK_NAME = "queue-lock.test.lock";

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const deadPid = () => {
  for (let p = 2; ; p += 1) {
    try {
      process.kill(p, 0);
    } catch (e) {
      if (e.code === "ESRCH") return p;
    }
  }
};

const scratch = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "queue-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const lockPath = (dir) => path.join(dir, LOCK_NAME);

const seedHolder = (dir, body, mtimeAgoMs) => {
  writeFileSync(
    lockPath(dir),
    typeof body === "string" ? body : JSON.stringify(body),
  );
  if (mtimeAgoMs)
    utimesSync(lockPath(dir), new Date(), new Date(Date.now() - mtimeAgoMs));
};

// The lock carries { pid, startTicks?, bootId? } JSON (wave-13b) or a legacy
// bare pid; anything that does not parse to a holder is a corpse.
const parseHolder = (raw) => {
  try {
    const j = JSON.parse(String(raw));
    if (j && typeof j === "object" && Number.isInteger(j.pid) && j.pid > 0)
      return j;
    if (Number.isInteger(j) && j > 0) return { pid: j };
  } catch {
    /* not JSON: a legacy bare pid may still be there */
  }
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return { pid: n };
  return null;
};

// The pure decision: WHY an existing lock file may be taken over, or null
// when the holder still owns it. No fs, no clock of its own — both injected.
const stealReason = (
  owner,
  { mtimeMs, nowMs, staleMs = LOCK_STALE_MS, alive = pidAlive },
) => {
  if (!owner) return "no-holder";
  if (!alive(owner.pid)) return "dead-holder";
  if (nowMs - mtimeMs > staleMs) return "stale-window";
  return null;
};

// O_EXCL acquire. Returns { ok, reason }:
//   ok:true, 'fresh'        — created by this call (only claimant)
//   ok:true, 'dead-holder'  — took over from a holder whose pid is gone
//   ok:true, 'stale-window' — took over from a holder silent past staleMs
//   ok:true, 'no-holder'    — took over from an unparseable corpse
//   ok:false, 'held'        — refused: a live, in-window holder owns it
//   ok:false, 'busy'        — refused: the create kept losing the race
const acquire = (
  dir,
  { alive = pidAlive, now = () => Date.now(), staleMs = LOCK_STALE_MS } = {},
) => {
  const file = lockPath(dir);
  let stolen = "fresh";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = openSync(file, "wx"); // O_EXCL: create-only, never opens
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, heldAt: now() }));
      } finally {
        closeSync(fd);
      }
      return { ok: true, reason: stolen };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    let st;
    let owner;
    try {
      st = statSync(file);
      owner = parseHolder(readFileSync(file, "utf8"));
    } catch {
      continue;
    } // vanished between open and stat: retry the create
    const reason = stealReason(owner, {
      mtimeMs: st.mtimeMs,
      nowMs: now(),
      staleMs,
      alive,
    });
    if (reason === null) return { ok: false, reason: "held", owner };
    unlinkSync(file); // corpse: next attempt re-creates the lock
    stolen = reason;
  }
  return { ok: false, reason: "busy" };
};

const release = (dir) => {
  try {
    unlinkSync(lockPath(dir));
  } catch {
    /* already gone */
  }
};

test("an O_EXCL acquire creates the lock once, and again after release", () => {
  const dir = scratch(test);
  const first = acquire(dir);
  assert.equal(first.ok, true, "first acquire must win the O_EXCL create");
  assert.equal(first.reason, "fresh");
  const held = JSON.parse(readFileSync(lockPath(dir), "utf8"));
  assert.equal(held.pid, process.pid, "the lock must carry the holder pid");
  release(dir);
  assert.equal(existsSync(lockPath(dir)), false, "release removes the lock");
  assert.equal(acquire(dir).reason, "fresh", "released lock is re-creatable");
});

test("a live holder blocks a second acquire (JSON and legacy bare pid)", () => {
  const dir = scratch(test);
  assert.equal(acquire(dir).ok, true);
  const blocked = acquire(dir);
  assert.equal(blocked.ok, false, "a live holder must NOT be stolen");
  assert.equal(blocked.reason, "held");
  assert.equal(
    blocked.owner.pid,
    process.pid,
    "the refused acquire must name the live holder",
  );
  release(dir);

  // legacy lock: a bare pid, no JSON wrapper — still a live holder
  seedHolder(dir, String(process.pid));
  const legacy = acquire(dir);
  assert.equal(
    legacy.ok,
    false,
    "a legacy bare-pid holder is still a live holder",
  );
  assert.equal(legacy.reason, "held");
  assert.equal(legacy.owner.pid, process.pid);
});

test("a dead holder is taken over", () => {
  const dir = scratch(test);
  const gone = deadPid();
  seedHolder(dir, { pid: gone, startTicks: 1, bootId: "boot-1" });
  const took = acquire(dir);
  assert.equal(took.ok, true, "a dead pid cannot keep the lock");
  assert.equal(took.reason, "dead-holder");
  const held = JSON.parse(readFileSync(lockPath(dir), "utf8"));
  assert.equal(
    held.pid,
    process.pid,
    "takeover must re-stamp the holder as us",
  );
});

test("a holder silent past the stale window is taken over", () => {
  const dir = scratch(test);
  // alive pid (ours), but nobody has refreshed it for two stale windows
  seedHolder(dir, { pid: process.pid }, LOCK_STALE_MS * 2);
  const took = acquire(dir);
  assert.equal(
    took.ok,
    true,
    "a silent holder must not wedge the queue forever",
  );
  assert.equal(took.reason, "stale-window");
  const held = JSON.parse(readFileSync(lockPath(dir), "utf8"));
  assert.equal(
    held.pid,
    process.pid,
    "takeover must re-stamp the holder as us",
  );
});

test("a holder exactly at the stale window still owns the lock", () => {
  const T0 = 1_700_000_000_000;
  const owner = { pid: process.pid };
  const opts = { nowMs: T0, staleMs: LOCK_STALE_MS, alive: () => true };
  const at = (mtimeMs) => stealReason(owner, { ...opts, mtimeMs });
  assert.equal(at(T0), null, "a holder that just wrote still owns the lock");
  // last write exactly staleMs ago: on the boundary, NOT strictly past it
  assert.equal(
    at(T0 - LOCK_STALE_MS),
    null,
    "the boundary is inclusive of the owner",
  );
  assert.equal(
    at(T0 - LOCK_STALE_MS + 1),
    null,
    "one ms inside the window is still owned",
  );
  assert.equal(
    at(T0 - LOCK_STALE_MS - 1),
    "stale-window",
    "one ms past the window is a corpse",
  );
  assert.equal(at(T0 - LOCK_STALE_MS * 3), "stale-window");
});

test("stealReason names the corpse: no holder, dead holder, silent", () => {
  const T0 = 1_700_000_000_000;
  const opts = { nowMs: T0, staleMs: LOCK_STALE_MS };
  assert.equal(stealReason(null, { ...opts, mtimeMs: T0 }), "no-holder");
  const gone = deadPid();
  assert.equal(
    stealReason({ pid: gone }, { ...opts, mtimeMs: T0, alive: pidAlive }),
    "dead-holder",
  );
  assert.equal(
    stealReason({ pid: 0 }, { ...opts, mtimeMs: T0 }),
    "dead-holder",
    "pid 0 is never alive",
  );
  // alive holder, fresh file: owned, never stealable
  assert.equal(
    stealReason(
      { pid: process.pid },
      { ...opts, mtimeMs: T0 - 1, alive: () => true },
    ),
    null,
  );
});

test("parseHolder accepts identity JSON and a legacy bare pid, rejects corpses", () => {
  assert.deepEqual(parseHolder('{"pid":4242,"startTicks":9,"bootId":"b"}'), {
    pid: 4242,
    startTicks: 9,
    bootId: "b",
  });
  assert.deepEqual(parseHolder("4242"), { pid: 4242 });
  assert.deepEqual(parseHolder("  4242\n"), { pid: 4242 });
  assert.equal(parseHolder(""), null);
  assert.equal(parseHolder("not-a-pid"), null);
  assert.equal(parseHolder('{"notPid":1}'), null);
  assert.equal(parseHolder('{"pid":0}'), null, "pid 0 is not a holder");
  assert.equal(parseHolder('{"pid":-1}'), null);
});
