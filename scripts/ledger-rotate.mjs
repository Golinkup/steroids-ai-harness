#!/usr/bin/env node
// ledger-rotate.mjs — size-gated rotation of the harness completion ledger
// (~/.harness-completion.jsonl). Hybrid design per wave-4 proposal
// (infra/week24/propose/rotation-proposal.md): the timer fires often, the
// service only acts when the file actually exceeded the limit, so quiet weeks
// are no-ops and eval floods stay bounded.
//
// Mechanism (the rename-cap pattern proven by harness/plugins/observability.js
// — stat, atomic rename, fresh create — and the claude-nim-logrotate unit
// precedent):
//   1. stat the ledger; absent or <= limit -> no-op.
//   2. with LEDGER_ROTATE_KEEP >= 2, shift generations .N -> .N+1 (anchors
//      travel with their generation); the oldest beyond retention is removed —
//      the ONLY row removal in the system, and it never touches the live
//      ledger. With KEEP=1 (default) the rename atomically replaces the
//      previous .1 archive (proposal + observability precedent).
//   3. rename ledger -> .1. The chain-head anchor is renamed WITH its
//      generation: the sidecar proves the head of the file it is named after.
//   4. reconcile the archive anchor with the archive's true tail head — a
//      writer racing the rename can leave it one row stale (REVIEW-wave36 §3).
//   5. create the fresh ledger with O_EXCL ('wx'): if a writer appended
//      between the rename and the create, the file EXISTS and we abort
//      WITHOUT clobbering — the writer's row stays in the live ledger.
//
// Chain safety (evals/verdict-chain.mjs): every ledger writer goes through
// appendChained, which links each row to the previous one and pins the head
// to <ledger>.chain-head. Rotation moves bytes, never rewrites them, so the
// archive verifies with its own anchor; the fresh generation starts empty
// (verifyChain: empty file = ok code 0) and the first appendChained re-seeds
// the anchor with prevHash = GENESIS — verdict-chain.mjs:146 requires the
// first chained row OF A FILE to carry GENESIS, so a cross-generation link is
// impossible without a verdict-chain change (REVIEW-wave36 §3, follow-up F1).
//
// Concurrency: no process holds the ledger open (proposal's /proc/*/fd scan:
// every writer is appendFileSync = open-write-close per row, every reader
// readFileSync, no fs.watch), so writer-side coordination is neither possible
// nor needed — worst case an append lands in the generation it raced and is
// NEVER lost. An O_EXCL rotator lock (bin/steroids-queue.mjs withLock pattern,
// stale-steal) serializes the only parties that could double-shift: rotators.
//
// Env: LEDGER_FILE (default ~/.harness-completion.jsonl — same override name
// as evals/verify-chain.mjs), LEDGER_ROTATE_BYTES (default 8 MiB),
// LEDGER_ROTATE_KEEP (default 1, clamped >= 1).
// Output: one JSON report line on stdout (diagnostics on stderr — CLI stdout
// is a data channel, verdict-chain.mjs:64). Exit 0 for no-op/raced/locked
// (not service failures; the journal carries the report); 1 on unexpected
// errors only. Pure module + CLI: fs ops take an injectable fsx
// (verdict-chain.mjs pattern) so tests can race the rename deterministically.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyChain, lastChainHash, readAnchor, writeAnchor, anchorPath } from '../evals/verdict-chain.mjs';

export const DEFAULT_LIMIT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_KEEP = 1;
const LOCK_STALE_MS = 60_000;

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// O_EXCL lock with stale-steal (pattern: bin/steroids-queue.mjs withLock).
// Writers never take this lock (they cannot — no writer changes here); it
// exists to serialize ROTATORS, the only parties that could double-shift.
function acquireLock(lock, fsx) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fsx.openSync(lock, 'wx');
      try { fsx.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { fsx.closeSync(fd); }
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fsx.statSync(lock);
        const owner = JSON.parse(fsx.readFileSync(lock, 'utf8'));
        // Fresh holder: alive pid AND recent heartbeat. Else reap + retry once.
        if (pidAlive(owner?.pid) && Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
        fsx.unlinkSync(lock);
      } catch { return false; } // unreadable/vanished lock: back off, never steal blindly
    }
  }
  return false;
}

const renameIfExists = (fsx, from, to) => {
  try { fsx.renameSync(from, to); return true; } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
};
const countRows = (f, fsx) => { try { return fsx.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length; } catch { return 0; } };

/** Rotate one ledger generation. Returns a JSON-serializable report; expected
 * states (absent / under-limit / locked / raced) never throw. */
export function rotateOnce({ ledger, limitBytes = DEFAULT_LIMIT_BYTES, keep = DEFAULT_KEEP, fsx = fs, log = console.error } = {}) {
  const keepN = Number.isInteger(keep) && keep >= 1 ? keep : DEFAULT_KEEP;
  const report = { rotated: false, ledger, limit: limitBytes, keep: keepN };
  let size;
  try { size = fsx.statSync(ledger).size; } catch { return { ...report, reason: 'ledger-absent' }; }
  report.size = size;
  if (size <= limitBytes) return { ...report, reason: 'under-limit' };

  const lock = `${ledger}.rotate.lock`;
  if (!acquireLock(lock, fsx)) return { ...report, reason: 'rotation-in-progress', locked: true };
  try {
    // Pre-flight chain state: diagnostic only — rotation never blocks on it
    // (a degraded/broken chain is the auditor's signal, not the rotator's).
    try { const v = verifyChain(ledger, fsx); report.chainPre = { ok: v.ok, code: v.code }; }
    catch (e) { report.chainPre = { ok: false, code: 2, error: String(e?.message ?? e) }; }

    if (keepN >= 2) {
      // Shift generations; anchors travel with their generation; the oldest
      // beyond retention is removed (policy — never the live ledger).
      for (let n = keepN; n >= 1; n -= 1) {
        renameIfExists(fsx, `${ledger}.${n}`, `${ledger}.${n + 1}`);
        renameIfExists(fsx, anchorPath(`${ledger}.${n}`), anchorPath(`${ledger}.${n + 1}`));
      }
      const oldest = `${ledger}.${keepN + 1}`;
      for (const p of [oldest, anchorPath(oldest)]) { try { fsx.rmSync(p, { force: true }); } catch { /* retention never blocks */ } }
      report.retentionRemoved = oldest;
    }

    const archive = `${ledger}.1`;
    // The anchor travels with its generation (it proves THAT file's head);
    // then the ledger itself moves atomically. With keep=1 this replaces the
    // previous archive (proposal: "one archive generation ... replaces").
    renameIfExists(fsx, anchorPath(ledger), `${archive}.chain-head`);
    if (!renameIfExists(fsx, ledger, archive)) throw new Error(`ledger vanished mid-rotation: ${ledger}`);

    // Reconcile the archive anchor with the archive's true tail: a writer
    // racing this rotation can append after the anchor moved (its writeAnchor
    // then lands on the live path), leaving .1.chain-head one row stale.
    // Same head in the common case -> no write, no log noise.
    if (fsx.existsSync(anchorPath(archive))) {
      try {
        const trueHead = lastChainHash(archive, fsx);
        const cur = readAnchor(archive, fsx);
        if (trueHead && (!cur || cur.head !== trueHead)) {
          writeAnchor(archive, trueHead, null, fsx, log);
          report.archiveAnchorReconciled = true;
        }
      } catch (e) { report.archiveAnchorWarning = String(e?.message ?? e); }
    }

    // Fresh ledger, O_EXCL: EEXIST means a writer appended between the rename
    // and the create — its row belongs to the live ledger; NEVER clobber it.
    try {
      const fd = fsx.openSync(ledger, 'wx');
      fsx.closeSync(fd);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      report.raced = true;
      report.reason = 'writer-appended-during-rotation; fresh ledger not created, existing rows kept';
      report.rowsLive = countRows(ledger, fsx);
      return report;
    }
    report.rotated = true;
    report.archive = archive;
    report.rowsArchived = countRows(archive, fsx);
    return report;
  } finally {
    try { fsx.unlinkSync(lock); } catch { /* already gone */ }
  }
}

function main() {
  const home = process.env.HOME || '/home/twigrapper';
  const ledger = process.env.LEDGER_FILE || path.join(home, '.harness-completion.jsonl');
  const limitRaw = Number(process.env.LEDGER_ROTATE_BYTES);
  const limitBytes = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : DEFAULT_LIMIT_BYTES;
  const keepRaw = Number(process.env.LEDGER_ROTATE_KEEP);
  const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.floor(keepRaw) : DEFAULT_KEEP;
  try {
    console.log(JSON.stringify(rotateOnce({ ledger, limitBytes, keep })));
  } catch (e) {
    console.error(`LEDGER ROTATE FAILED: ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
