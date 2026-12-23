#!/usr/bin/env node
// verify-chain.mjs — re-walk the tamper-evident verdict chain of the completion
// ledger. Read-only: never writes, never repairs, no network. Exit codes:
// 0 chain intact · 1 broken link (first broken row reported) · 2 unreadable or
// DEGRADED (head anchor missing/unreadable — the last row cannot be proven;
// never a silent pass). Legacy rows without prevHash are grandfathered.
//   node evals/verify-chain.mjs [--seed] [--force] [ledger-file]
// --seed: migration — anchor the ledger's current head once (idempotent, logged).
// --force (wave-37 C2b): with --seed, proceed even when the existing anchor's
// head disagrees with the current tail (a suspect tail) — logged loudly. Without
// it, --seed fails closed (exit 2) rather than laundering a rewritten tail.
import fs from 'node:fs';
import path from 'node:path';
import { verifyChain, seedAnchor } from './verdict-chain.mjs';

const HOME = process.env.HOME || '/home/TWIG';
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--')) || process.env.LEDGER_FILE || path.join(HOME, '.harness-completion.jsonl');
if (args.includes('--seed')) {
  const force = args.includes('--force'); // wave-37 (C2b): laundering a suspect tail must be explicit + logged
  try {
    // throws on a corrupt tail or a suspect anchor/tail mismatch (fail-closed)
    const head = seedAnchor(file, fs, console.error, { force });
    console.log(`ANCHOR SEEDED — head ${head} -> ${path.basename(file)}.chain-head (idempotent${force ? ', FORCED' : ''})`);
  } catch (e) { console.error(`SEED FAILED: ${e?.message ?? e}`); process.exit(2); }
  process.exit(0);
}
const r = verifyChain(file);
if (r.ok) {
  console.log(`CHAIN INTACT — ${r.chained} chained row(s), ${r.grandfathered} legacy row(s) grandfathered (${file})`);
  process.exit(0);
}
if (r.degraded) { console.error(`VERIFY DEGRADED — ${r.reason}`); process.exit(2); }
if (r.code === 2) { console.error(`VERIFY FAILED (unreadable): ${r.reason}`); process.exit(2); }
const b = r.broken;
console.error(`CHAIN BROKEN at row ${b.line} of ${file}: ${b.reason}`);
console.error(`  row:      ${JSON.stringify(b.row)}`);
if (b.prevRow) console.error(`  prev row: line ${b.prevLine} ${JSON.stringify(b.prevRow)}`);
process.exit(1);