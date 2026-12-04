#!/usr/bin/env node
// sim-ledger.mjs — SIM (CRSI, arXiv:2611.18856) ledger CLI, Node stdlib only.
//
// Predictions are written before outcomes; problems key the history. Every
// command tolerates missing files and auto-initialises the ledger as needed.

import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const STALE_MS = 10 * 60 * 1000;

// Global --dir may appear anywhere in argv; strip it before command parsing.
const rawArgs = process.argv.slice(2);
let dir = path.join(HOME, '.local/state/sim-ledger');
const args = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === '--dir') {
    if (rawArgs[i + 1] !== undefined) dir = rawArgs[i + 1];
    i += 1;
  } else {
    args.push(rawArgs[i]);
  }
}
const cmd = args.shift() ?? '';

const LEDGER = path.join(dir, 'ledger.json');
const INBOX = path.join(dir, 'inbox.jsonl');
const AUDIT = path.join(dir, 'audit.jsonl');

const emptyLedger = () => ({ problems: [], nextProblem: 1, nextAttempt: 1 });

function ensureDir() {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}

function loadLedger() {
  let db;
  try { db = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return emptyLedger(); }
  if (!db || typeof db !== 'object' || !Array.isArray(db.problems)) return emptyLedger();
  db.nextProblem = Number(db.nextProblem) || 1;
  db.nextAttempt = Number(db.nextAttempt) || 1;
  return db;
}

function saveLedger(db) {
  ensureDir();
  const tmp = `${LEDGER}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(db, null, 2)}\n`);
  fs.renameSync(tmp, LEDGER);
}

function readNotes() {
  let raw;
  try { raw = fs.readFileSync(INBOX, 'utf8'); } catch { return []; }
  const notes = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const note = JSON.parse(line);
      if (note && typeof note === 'object') notes.push(note);
    } catch { /* skip malformed line */ }
  }
  return notes;
}

function writeNotes(notes) {
  ensureDir();
  const body = notes.map((n) => JSON.stringify(n)).join('\n');
  fs.writeFileSync(INBOX, body ? `${body}\n` : '');
}

function appendAudit(row) {
  ensureDir();
  try {
    fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
  } catch {}
}

/**
 * Parse flags after the command. `spec` maps flag -> 'value' | 'multi' | 'bool'.
 * Unlisted flags are booleans; every non-flag token goes to `_`.
 */
function parseFlags(spec = {}) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (typeof a === 'string' && a.startsWith('--')) {
      const name = a.slice(2);
      const kind = spec[name];
      if (kind === 'value' || kind === 'multi') {
        const value = args[i + 1];
        i += 1;
        if (kind === 'multi') (out[name] ||= []).push(value);
        else out[name] = value;
      } else {
        out[name] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

const usage = () => {
  console.error('usage: sim [--dir <dir>] <init|note|inbox|promote|propose|record|report|audit|list> ...');
  process.exit(64);
};

switch (cmd) {
  case 'init': {
    saveLedger(emptyLedger());
    appendAudit({ event: 'init' });
    console.log('initialized');
    break;
  }

  case 'note': {
    const text = args.join(' ').trim();
    if (!text) { console.error('usage: sim note <text>'); process.exit(64); }
    const notes = readNotes();
    const n = notes.reduce((max, x) => Math.max(max, Number(x.n) || 0), 0) + 1;
    const ts = new Date().toISOString();
    notes.push({ n, ts, at: ts, note: text });
    writeNotes(notes);
    appendAudit({ event: 'note', n, note: text });
    console.log(`${n} ${text}`);
    break;
  }

  case 'inbox': {
    for (const note of readNotes()) console.log(`${note.n} ${note.note ?? ''}`);
    break;
  }

  case 'promote': {
    const f = parseFlags({ new: 'value' });
    const n = Number(f._[0]);
    const name = f.new;
    if (!Number.isFinite(n) || !name) {
      console.error('usage: sim promote <n> --new <problem>');
      process.exit(64);
    }
    const notes = readNotes();
    const note = notes.find((x) => Number(x.n) === n);
    if (!note) { console.error(`no note ${n}`); process.exit(1); }
    const db = loadLedger();
    const id = `P${db.nextProblem}`;
    db.nextProblem += 1;
    db.problems.push({
      id, name, status: 'open', attempts: [], createdAt: new Date().toISOString(),
    });
    saveLedger(db);
    note.promoted_to = id;
    note.promotedAt = new Date().toISOString();
    writeNotes(notes);
    appendAudit({ event: 'promote', n, problem: id, name });
    console.log(`promoted → ${id}`);
    break;
  }

  case 'propose': {
    const f = parseFlags({
      problem: 'value', 'target-kind': 'value', target: 'value', what: 'value',
      predict: 'value', file: 'value', evidence: 'value', domain: 'multi',
    });
    const pid = f.problem || f._[0] || 'P1';
    const db = loadLedger();
    let problem = db.problems.find((p) => p.id === pid);
    if (!problem) {
      problem = { id: pid, name: pid, status: 'open', attempts: [], createdAt: new Date().toISOString() };
      db.problems.push(problem);
    }
    if (!Array.isArray(problem.attempts)) problem.attempts = [];
    const id = `A${db.nextAttempt}`;
    db.nextAttempt += 1;
    const at = new Date().toISOString();
    // The prediction and its timestamp are committed here, before any outcome.
    problem.attempts.push({
      id, at, proposedAt: at,
      targetKind: f['target-kind'] ?? 'none',
      target: f.target ?? '',
      what: f.what ?? '',
      predict: f.predict ?? '',
      file: f.file ?? '',
      evidence: f.evidence ?? '',
      domain: f.domain ?? [],
      observed: null,
    });
    saveLedger(db);
    appendAudit({ event: 'propose', problem: pid, attempt: id, at, predict: f.predict ?? '', what: f.what ?? '' });
    console.log(id);
    break;
  }

  case 'record': {
    const f = parseFlags({ fixed: 'value', missed: 'value', accepted: 'bool', rejected: 'bool' });
    const aid = f._[0];
    if (!aid) { console.error('usage: sim record <aid> [--fixed <signal> --accepted | --missed <signal> --rejected]'); process.exit(64); }
    const db = loadLedger();
    let owner = null;
    let attempt = null;
    for (const p of db.problems) {
      const found = (p.attempts || []).find((a) => a.id === aid);
      if (found) { owner = p; attempt = found; break; }
    }
    if (!attempt) { console.error(`unknown attempt ${aid}`); process.exit(1); }
    const fixed = f.fixed !== undefined ? [f.fixed] : [];
    const missed = f.missed !== undefined ? [f.missed] : [];
    const outcome = f.accepted ? 'accepted'
      : f.rejected ? 'rejected'
        : fixed.length ? 'accepted' : missed.length ? 'rejected' : 'recorded';
    const observed_at = new Date().toISOString();
    attempt.observed = {
      fixed, missed, regressed: [], outcome, accepted: outcome === 'accepted',
    };
    attempt.observed_at = observed_at;
    saveLedger(db);
    appendAudit({
      event: 'record', problem: owner.id, attempt: aid,
      at: attempt.at || attempt.proposedAt || null, observed_at, outcome,
    });
    console.log(`recorded ${aid} ${outcome}`);
    break;
  }

  case 'report': {
    const f = parseFlags({ json: 'bool' });
    const db = loadLedger();
    const pendingNotes = readNotes().filter((n) => !n.promoted_to).length;
    const cutoff = Date.now() - STALE_MS;
    const stale_attempts = [];
    for (const p of db.problems) {
      for (const a of p.attempts || []) {
        if (a.observed) continue;
        const at = a.at || a.proposedAt;
        const ts = Date.parse(at || '') || 0;
        if (!ts) continue;
        if (ts < cutoff) stale_attempts.push({
          problem: p.id, name: p.name, attempt: a.id, at,
          what: a.what, predict: a.predict,
        });
      }
    }
    const open_problems = db.problems
      .filter((p) => p.status === 'open')
      .map((p) => ({
        id: p.id, name: p.name, status: p.status,
        createdAt: p.createdAt ?? null, attempts: (p.attempts || []).length,
      }));
    const report = { open_problems, stale_attempts, pending_notes: pendingNotes };
    if (f.json) {
      console.log(JSON.stringify(report));
    } else {
      console.log(`open problems: ${open_problems.length ? open_problems.map((p) => `${p.id} ${p.name}`).join('; ') : 'none'}`);
      console.log(`stale attempts: ${stale_attempts.length}`);
      console.log(`pending notes: ${pendingNotes}`);
    }
    break;
  }

  case 'audit': {
    const db = loadLedger();
    for (const p of db.problems) {
      console.log(`${p.id} ${p.name} [${p.status}] created ${p.createdAt ?? '-'}`);
      for (const a of p.attempts || []) {
        const proposed = a.at || a.proposedAt || '-';
        const observed = a.observed_at || '-';
        console.log(`  ${a.id} proposed ${proposed} | predicted ${a.predict || '-'} | observed ${observed} | outcome ${a.observed?.outcome ?? 'PENDING'}`);
      }
    }
    if (!db.problems.length) console.log('no problems recorded');
    break;
  }

  case 'list': {
    const db = loadLedger();
    for (const p of db.problems) {
      const open = (p.attempts || []).filter((a) => !a.observed).length;
      console.log(`${p.id} [${p.status}] ${p.name} — ${(p.attempts || []).length} attempt(s), ${open} unrecorded`);
    }
    if (!db.problems.length) console.log('no problems recorded');
    break;
  }

  default:
    usage();
}
