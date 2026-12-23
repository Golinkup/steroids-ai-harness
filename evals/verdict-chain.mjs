// verdict-chain.mjs — tamper-evident hash chain for verdict ledger rows
// (FEATURE-AMBITION #1). Additive: the writer adds `prevHash` (sha256 of the
// previous row's canonical serialization) and `evidenceManifest` (sha256 of the
// task's evidence pack at rating time) to every verdict row. Legacy rows are
// grandfathered as an explicit leading prefix; the first chained row links to the
// last legacy row, so a delete inside the legacy prefix is caught too. After the
// chain starts every row must carry prevHash — a stripped row cannot smuggle a
// forged score in. wave-24 (red-team F1): back-links alone cannot see a
// self-consistent rewrite of the LAST row, so every append also pins the head
// hash to a durable EXTERNAL ANCHOR sidecar; verifyChain cross-checks it.
// Pure module; fs ops take an injectable fsx.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const GENESIS = crypto.createHash('sha256').update('steroids-verdict-chain-v1').digest('hex');
const sha = (input) => crypto.createHash('sha256').update(input).digest('hex');

// Canonical serialization: every field except the link field itself (prevHash
// — including it would be circular), keys sorted at every level, so reordering
// or renaming fields cannot change the hash silently.
const canon = (v) => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object'
    ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {})
    : v);
export const canonical = (row) => { const { prevHash, ...rest } = row; return JSON.stringify(canon(rest)); };
export const rowHash = (row) => sha(canonical(row));

/** Bounded tail read (readLedgerTail pattern): hash of the ledger's last row.
 * null when missing/empty; fail-closed throw on a corrupt tail, which would
 * otherwise silently re-anchor the chain. */
export function lastChainHash(file, fsx = fs, maxBytes = 256 * 1024) {
  let size;
  try { size = fsx.statSync(file).size; } catch { return null; }
  if (!size) return null;
  const fd = fsx.openSync(file, 'r');
  let buf;
  try { buf = Buffer.alloc(Math.min(maxBytes, size)); fsx.readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length)); } finally { fsx.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
  if (size > maxBytes) lines.shift(); // the window may begin mid-row
  const last = lines[lines.length - 1];
  if (!last) throw new Error(`ledger tail unreadable: ${file}`);
  let row;
  try { row = JSON.parse(last); } catch { throw new Error(`ledger tail corrupt; refusing to chain: ${file}`); }
  return rowHash(row);
}

/** Durable EXTERNAL HEAD ANCHOR (wave-24 F1): <ledger>.chain-head holds the
 * hash of the ledger's current head, refreshed by every appendChained. Beside
 * the ledger: every writer derives it for free (no signature changes, no mutable
 * state in the repo tree), tmp-dir tests stay hermetic; tmp+rename so a crash
 * never leaves a half-written anchor.
 *
 * TRUST BOUNDARY (wave-37 C1b, BOUNDED-BY-THREAT-MODEL): the sidecar lives
 * BESIDE the ledger, so it defends LEDGER-ONLY tamper. A writer with
 * ledger-DIR write access can flip the anchor AND the last row together and
 * verify passes — closing that needs storage the forger cannot reach (a
 * remote/append-only anchor or external signing). Until then the boundary is:
 * ledger-dir write access == full ledger trust. Pinned honestly (not silently)
 * in evals/red-team-corpus3.test.mjs (C1). */
export const anchorPath = (file) => `${file}.chain-head`;

export function readAnchor(file, fsx = fs) {
  try { return JSON.parse(fsx.readFileSync(anchorPath(file), 'utf8')); } catch { return null; }
}

export function writeAnchor(file, head, row, fsx = fs, log = console.error) {
  const p = anchorPath(file);
  const seeded = !fsx.existsSync(p);
  fsx.writeFileSync(`${p}.tmp`, JSON.stringify({ head, ts: new Date().toISOString(), row: row ? { taskId: row.taskId ?? null, ts: row.ts ?? null } : null }));
  fsx.renameSync(`${p}.tmp`, p);
  // stderr, never stdout: CLI stdout is a data channel (auto-rate parses
  // laya-rate's stdout as the rating payload).
  if (seeded) log(`CHAIN ANCHOR SEEDED ${p} <- ${head}`);
}

/** Migration: seed the anchor from the ledger's CURRENT head (idempotent; the
 * CLI reports it). Inherits lastChainHash's fail-closed throw on a corrupt tail.
 * wave-37 (C2b): an EXISTING anchor whose head differs from the current tail is
 * externally suspect — the tail moved after it was anchored (raw append, or a
 * valid-JSON rewrite that keeps prevHash, which no internal re-walk can see).
 * Re-seeding would LAUNDER it (verify would then pass), so seedAnchor REFUSES
 * unless the caller passes { force: true } (the CLI's --force, which logs a
 * loud warning). No anchor (migration) or a matching head (idempotent re-seed)
 * seeds freely; a corrupt/garbage anchor is recoverable by re-seeding. */
export function seedAnchor(file, fsx = fs, log = () => {}, opts = {}) {
  const head = lastChainHash(file, fsx);
  if (!head) throw new Error(`nothing to anchor (empty ledger): ${file}`);
  const prev = readAnchor(file, fsx);
  if (prev && typeof prev.head === 'string' && prev.head !== head) {
    const was = prev.head.slice(0, 12); const now = head.slice(0, 12);
    if (!opts.force)
      throw new Error(`refusing to re-seed over a suspect tail: anchored head ${was}… != current tail ${now}… — the tail moved after it was anchored (rewrite or raw append); review the diff, then pass --force`);
    log(`WARNING: --force re-seed launders the tail past the anchor mismatch (was ${was}…, now ${now}…)`);
  }
  writeAnchor(file, head, null, fsx, log);
  return head;
}

/** Append rows with the chain link attached; append-only, never rewrites bytes.
 * manifestFor(taskId) supplies the evidence-manifest sha at rating time. Every
 * append also refreshes the external head anchor (wave-24 F1). */
export function appendChained(file, rows, { manifestFor = null, fsx = fs } = {}) {
  let prev = lastChainHash(file, fsx);
  let last = null;
  for (const r of rows) {
    const row = { ...r };
    if (manifestFor && row.evidenceManifest === undefined) row.evidenceManifest = manifestFor(row.taskId);
    row.prevHash = prev ?? GENESIS;
    fsx.appendFileSync(file, `${JSON.stringify(row)}\n`);
    prev = rowHash(row);
    last = row;
  }
  if (prev) writeAnchor(file, prev, last, fsx);
}

/** sha256 of the task's evidence pack at rating time — same file set as
 * `run.mjs evidence pack`, scoped to one task: every evidence record whose taskId
 * matches (HARNESS-TASKS/*.evidence.json + the global record) plus its screenshots,
 * as a path-sorted [{bytes,path,sha256}] list. null = no record for this task. */
export function evidenceManifestFor(taskId, home = process.env.HOME || '/home/TWIG', fsx = fs) {
  if (!taskId) return null;
  const dir = path.join(home, 'HARNESS-TASKS');
  const records = [];
  try { for (const n of fsx.readdirSync(dir)) if (n.endsWith('.evidence.json')) records.push(path.join(dir, n)); } catch { /* none */ }
  records.push(path.join(home, 'HARNESS-TASK.evidence.json'));
  const files = [];
  const seen = new Set();
  for (const p of records) {
    let rec = null;
    try { rec = JSON.parse(fsx.readFileSync(p, 'utf8')); } catch { continue; }
    if (rec?.taskId !== taskId) continue;
    const shots = [...(Array.isArray(rec.screenshots) ? rec.screenshots : []).map((s) => s?.path), rec.screenshot?.path].filter(Boolean);
    for (const f of [p, ...shots]) {
      const full = path.isAbsolute(f) ? f : path.join(home, f);
      if (seen.has(full)) continue;
      seen.add(full);
      try { const buf = fsx.readFileSync(full); files.push({ bytes: buf.length, path: full, sha256: sha(buf) }); } catch { /* gone */ }
    }
  }
  if (!files.length) return null;
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha(JSON.stringify(files));
}

/** Re-walk the chain. { ok, code, chained, grandfathered, broken }.
 * code: 0 intact · 1 broken link (first one, with row ids) · 2 unreadable.
 * Legacy rows are grandfathered only as a leading prefix. */
export function verifyChain(file, fsx = fs) {
  let raw;
  try { raw = fsx.readFileSync(file, 'utf8'); } catch { return { ok: false, code: 2, reason: `unreadable: ${file}` }; }
  const rows = raw.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const first = rows.findIndex((r) => r && typeof r.prevHash === 'string');
  if (first < 0) return { ok: true, code: 0, chained: 0, grandfathered: rows.length, broken: null };
  const id = (r) => (r ? { taskId: r.taskId ?? null, ts: r.ts ?? null } : null);
  const fail = (i, reason) => {
    const cur = rows[i];
    return {
      ok: false, code: 1, chained: 0, grandfathered: 0,
      broken: { line: i + 1, reason, row: cur ? { ...id(cur), source: cur.source ?? null } : null, prevLine: i > 0 ? i : null, prevRow: id(rows[i - 1]) },
    };
  };
  for (let i = first; i < rows.length; i += 1) {
    const r = rows[i];
    if (!r) return fail(i, 'row is not valid JSON');
    if (typeof r.prevHash !== 'string') return fail(i, 'unchained row inside the chain — legacy rows must precede the first chained row');
    if (i > 0 && !rows[i - 1]) return fail(i, 'previous row is not valid JSON; cannot recompute this link');
    const expect = i === 0 ? GENESIS : rowHash(rows[i - 1]);
    if (r.prevHash !== expect) return fail(i, `prevHash does not match the previous row (row ${i} was modified, deleted, or reordered)`);
  }
  // wave-24 F1: the back-link loop above cannot see a self-consistent rewrite
  // of the LAST row (nor a tail delete, nor a forged chained append) —
  // cross-check the head against the durable external anchor. Missing anchor
  // = degraded code 2, never a silent pass.
  const anchor = readAnchor(file, fsx);
  if (!anchor || typeof anchor.head !== 'string') {
    return {
      ok: false, code: 2, degraded: true, chained: rows.length - first, grandfathered: first, broken: null,
      reason: `head anchor missing/unreadable: ${anchorPath(file)} — the last row cannot be proven; re-seed with the writer or 'verify-chain.mjs --seed'`,
    };
  }
  if (anchor.head !== rowHash(rows[rows.length - 1])) {
    return fail(rows.length - 1, `head does not match the external anchor ${anchor.head} — the last row was rewritten, deleted, or replaced after it was anchored`);
  }
  return { ok: true, code: 0, chained: rows.length - first, grandfathered: first, broken: null };
}
