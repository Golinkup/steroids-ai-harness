// Pure, token-free logic for the Laya-rated completion loop.
// No network, no model, no side effects. Shared by rater, plugin, and evals.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const THRESHOLD = 90;
export const HOME = process.env.HOME || '/home/TWIG';
export const TASK_FILE = path.join(HOME, 'HARNESS-TASK.json');
export const TASK_DIR = path.join(HOME, 'HARNESS-TASKS');
export const LEDGER_FILE = path.join(HOME, '.harness-completion.jsonl');
export const LAYA_LOG = path.join(HOME, '.laya-checkins.jsonl');
// SKILL_TRACE can be pointed at a scratch file so evals stay hermetic.
export const SKILL_TRACE = process.env.SKILL_TRACE || path.join(HOME, '.steroids/harness/skill-trace.jsonl');

const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

// DeepEval-style agent metrics, ported token-free from
// refs/agent-repos/deepeval (task_completion, tool_correctness,
// argument_correctness). DeepEval's key rule is strict: the final score is the
// MINIMUM of the metrics, not an average. One bad metric cannot be hidden.
export function scoreAgentMetrics(m = {}) {
  const completion = Math.max(0, Math.min(1, Number(m.taskCompletion) || 0));
  const expected = Array.isArray(m.toolCalls?.expected) ? m.toolCalls.expected : [];
  const used = Array.isArray(m.toolCalls?.used) ? m.toolCalls.used : [];
  const selection = expected.length === 0 ? 1 : expected.filter((t) => used.includes(t)).length / expected.length;
  const argsTotal = Number(m.arguments?.total) || 0;
  const args = argsTotal === 0 ? 1 : Math.max(0, Math.min(1, (Number(m.arguments?.correct) || 0) / argsTotal));
  const strict = m.strict !== false;
  const raw = Math.round(Math.min(completion, selection, args) * 100);
  return strict ? raw : clamp(Math.round((completion + selection + args) / 3 * 100));
}

// Fraction of the skills actually used. An empty expected list means "any
// skill counts"; no used skills at all means no skill evidence.
export function scoreSkills(s = {}) {
  const used = Array.isArray(s?.used) ? s.used.filter(Boolean) : [];
  const expected = Array.isArray(s?.expected) ? s.expected.filter(Boolean) : [];
  if (!used.length) return 0;
  if (!expected.length) return 1;
  return expected.filter((x) => used.includes(x)).length / expected.length;
}

// 70% checks passed, 15% screenshot evidence (or waived = full), 15% no runtime errors.
// Two honesty rules sit on top, because `--passed 10 --total 10` used to score
// 100 with nothing behind it and could not be reproduced by a second look:
//   - no skill evidence caps at 85 (below the gate), and
//   - no *parsed* machine proof caps at 80. A file that merely exists is not
//     proof: it has to contain pass/fail counts that cover the claim (see
//     proofOf). `echo x > t.log` used to lift the cap; now it does not.
// When DeepEval-style metrics are supplied the final score is the MINIMUM of
// the evidence score and the metric score, so 100 requires both to be perfect.
export function scoreEvidence(ev = {}) {
  const total = Math.max(1, Number(ev.total) || 0);
  const passed = Math.min(total, Math.max(0, Number(ev.passed) || 0));
  const checks = (passed / total) * 70;
  const shot = ev.screenshot?.required
    ? (ev.screenshot.exists && Number(ev.screenshot.bytes) > 0 ? 15 : 0)
    : 15;
  const errors = Math.max(0, Number(ev.errors) || 0);
  const clean = Math.max(0, 15 - errors * 5);
  let score = clamp(checks + shot + clean);

  // Skills are part of the rating, not decoration: a run that used no skill
  // cannot be rated complete, and a partially matched skill list caps the score.
  score = ev.skills === undefined
    ? Math.min(score, 85)
    : Math.min(score, Math.round(scoreSkills(ev.skills) * 100));

  // Checks the caller typed in are a claim, not evidence. `ok` is set by
  // proofOf() after parsing real pass/fail counts; `exists` alone is not enough.
  if (ev.verified?.ok !== true) score = Math.min(score, 80);

  return ev.metrics ? Math.min(score, scoreAgentMetrics(ev.metrics)) : score;
}

export function parseTap(tap = '') {
  const cases = [];
  for (const line of String(tap).split(/\r?\n/)) {
    const ok = /^ok\s+\d+\s*-\s*(.+)$/.exec(line);
    const bad = /^not ok\s+\d+\s*-\s*(.+)$/.exec(line);
    if (ok) cases.push({ name: ok[1].trim(), pass: true });
    else if (bad) cases.push({ name: bad[1].trim(), pass: false });
  }
  return cases;
}

export function scoreSuite(cases = []) {
  if (!cases.length) return { scores: [], minimum: 0, below: [], complete: false };
  const scores = cases.map((c) => ({ taskId: `harness-eval:${c.name}`, score: c.pass ? 100 : 0, pass: c.pass }));
  const minimum = Math.min(...scores.map((s) => s.score));
  const below = scores.filter((s) => s.score < THRESHOLD);
  return { scores, minimum, below, complete: below.length === 0 };
}

export function readTask(file = TASK_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Fields that decide pass/fail, not just describe the task. All of them are
// part of the approved fingerprint: lowering `threshold` to 0 (or disabling
// evidence/parity after approval) must not silently turn a failing task green.
export const POLICY_KEYS = ['threshold', 'parityThreshold', 'requireEvidence', 'requireParity'];
export const DEFAULT_POLICY = {
  threshold: 90, parityThreshold: 95, requireEvidence: false, requireParity: false,
};
const numberish = (v, fallback) => (
  v === undefined || v === null || v === '' ? fallback
    : Number.isFinite(Number(v)) ? Number(v) : fallback
);
export function taskPolicy(task = {}) {
  return {
    threshold: numberish(task.threshold, DEFAULT_POLICY.threshold),
    parityThreshold: numberish(task.parityThreshold, DEFAULT_POLICY.parityThreshold),
    requireEvidence: task.requireEvidence === true,
    requireParity: task.requireParity === true,
  };
}

export function writeTask(task, file = TASK_FILE) {
  // A missing HARNESS-TASKS/ used to throw here, after the queue had already
  // marked an item active: the task file never appeared and the queue hung.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Policy flags survive tools that rebuild the task object (autoloop, etc.).
  // Dropping requireEvidence silently disabled the evidence gate; the same
  // applies to threshold/parity/prose acknowledgement on a re-pin.
  const prev = readTask(file);
  const next = { ...task };
  for (const key of [...POLICY_KEYS, 'proseAcknowledged']) {
    if (next[key] === undefined && prev && prev[key] !== undefined) next[key] = prev[key];
  }
  // Evidence freshness must survive a routine re-pin: autoloop rewrites this
  // file every 15 minutes, and comparing against the file mtime made valid
  // evidence look stale after each run. Keep the first pin time for this id.
  next.pinnedAt = (prev?.id === next.id && prev.pinnedAt) || new Date().toISOString();
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function readLedger(file = LEDGER_FILE) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
  }
  return rows;
}

/**
 * Tail-bounded ledger read for hot paths (growth-scan 2026-12-18). The
 * completion ledger is append-only chronological, so the newest rows are at
 * the end: read at most `maxBytes` from the end, drop the leading partial
 * line, and parse the rest. The globally newest row is always inside the
 * window, and a row that can outrank one inside it would have to be newer —
 * so for "what is the latest row for task X" questions a tail read is
 * equivalent to the full read whenever the window spans longer than the
 * question's time horizon (e.g. the queue's claim TTL). Full-fidelity reads
 * stay in readLedger(); this is purely additive. Fail-closed: a missing or
 * unreadable file returns [].
 */
export function readLedgerTail(file, { maxBytes = 2 * 1024 * 1024 } = {}) {
  let size;
  try { size = fs.statSync(file).size; } catch { return []; }
  if (!Number.isFinite(size) || size < 0) return [];
  let raw;
  try {
    if (size <= maxBytes) {
      raw = fs.readFileSync(file, 'utf8');
    } else {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(maxBytes, size));
        fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
        raw = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    }
  } catch { return []; }
  const lines = raw.split(/\r?\n/);
  // The window can start mid-row: the first element is then a partial line
  // and is never trusted. (If the boundary happened to land on a row start,
  // this drops one extra complete — always older — row; the returned list is
  // still an exact suffix of the full rows, newest last.)
  if (size > maxBytes) lines.shift();
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
  }
  return rows;
}

export function latestFor(taskId, file = LEDGER_FILE, sessionID = null) {
  const rows = readLedger(file).filter((r) => r.taskId === taskId && (!sessionID || r.sessionID === sessionID));
  return rows.length ? rows[rows.length - 1] : null;
}

export function taskFileFor(sessionID) {
  return path.join(TASK_DIR, `${sessionID}.json`);
}

/**
 * What is being tested, not just the result. The checks a task is rated on are
 * typed in by the same agent that does the work, so the queue pins
 * sha256(goal + checks) when the item is created and the rater refuses a task
 * file whose goal or checks no longer hash to it. That closes two gaps at once:
 * re-writing `--checks "cmd: true"` after the fact, and a re-pinned task id
 * whose old rating is being reused for new work.
 */
export function taskFingerprint(goal = '', checks = [], extra = {}) {
  // Everything that changes what gets executed, where, or what counts as a
  // pass. `workdir` decides which `npm test` resolves; `timeoutMs` decides how
  // long a check may hang; the four policy fields decide whether a score,
  // screenshot or parity result is enough. All are part of the approval.
  const opts = typeof extra === 'string' ? { workdir: extra } : (extra || {});
  const workdir = String(opts.workdir ?? '');
  const p = taskPolicy(opts);
  const policy = [p.threshold, p.parityThreshold, p.requireEvidence ? 1 : 0, p.requireParity ? 1 : 0].join('|');
  const norm = (Array.isArray(checks) ? checks : []).map((c) => {
    if (typeof c === 'string') return c.trim();
    if (!c || typeof c !== 'object') return String(c);
    // Fixed key order: the same check written with keys reordered is the same
    // check, so it must hash the same.
    return [String(c.name ?? ''), String(c.cmd ?? ''), Number(c.timeoutMs) || 0].join('\u0000');
  });
  return crypto.createHash('sha256')
    .update(`${String(goal).trim()}\nworkdir=${workdir.trim()}\npolicy=${policy}\n${norm.join('\n')}`)
    .digest('hex').slice(0, 32);
}

// Only auto-rate writes this provenance. Re-read its TAP so a ledger row alone,
// or a row whose artifact changed afterwards, cannot complete a checked task.
function validExecutedSuite(row, fingerprint) {
  if (row?.source !== 'auto-rate' || row.taskFingerprint !== fingerprint) return false;
  if (!Number.isInteger(row.checkCount) || row.checkCount < 1) return false;
  if (typeof row.suiteFile !== 'string' || typeof row.suiteSha256 !== 'string') return false;
  try {
    const tap = fs.readFileSync(row.suiteFile, 'utf8');
    const actual = crypto.createHash('sha256').update(tap).digest('hex');
    if (actual !== row.suiteSha256) return false;
    const cases = parseTap(tap);
    return cases.length === row.checkCount && scoreSuite(cases).minimum === Number(row.score);
  } catch {
    return false;
  }
}

// Optional sessionID scopes the gate to one OpenCode tab. A task without
// sessionID keeps the legacy global behaviour, so all existing callers work.
// A per-tab task file (HARNESS-TASKS/<sessionID>.json) wins over the shared one,
// which is what lets five tabs hold five different tasks instead of colliding.
export function activeState(sessionID = null) {
  const task = (sessionID && readTask(taskFileFor(sessionID))) || readTask();
  if (!task || task.status !== 'active') return { active: false };
  if (task.sessionID && sessionID && task.sessionID !== sessionID) return { active: false };
  const rows = readLedger(LEDGER_FILE).filter((r) => r.taskId === task.id && (!task.sessionID || r.sessionID === task.sessionID));
  // A checked task may only be completed by executed checks. A row written by
  // `laya-rate --passed/--total` is a claim, not evidence, even if it scores 100.
  const checked = Array.isArray(task.checks) && task.checks.length > 0;
  // autoloop writes a provisional 0 when a rating run starts. While that run is
  // alive it is not a failure, so rate the last completed row; once the writer
  // is gone the 0 stands, so a crashed run still cannot leave a stale 100.
  const liveProvisional = (r) => {
    if (r.source !== 'autoloop-provisional') return false;
    if (!Number.isInteger(r.pid) || r.pid <= 0) return false;
    try { process.kill(r.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  };
  const settled = rows.filter((r) => !liveProvisional(r));
  // Generic --suite-file rows are useful for eval reports, but they are not
  // execution evidence for a checked task. Only the auto-rater's provenance and
  // the current goal/checks/workdir/policy fingerprint may satisfy this path.
  const fingerprint = checked
    ? taskFingerprint(task.goal, task.checks, { workdir: task.workdir, ...taskPolicy(task) })
    : null;
  const latest = checked
    ? (rows.filter((r) => r.source === 'auto-rate'
      && r.taskFingerprint === fingerprint
      && Number.isInteger(r.checkCount) && r.checkCount > 0).pop() ?? null)
    : (settled[settled.length - 1] ?? latestFor(task.id, LEDGER_FILE, task.sessionID || null));
  const score = latest?.score ?? 0;
  return { active: true, task, score, threshold: task.threshold ?? THRESHOLD, below: score < (task.threshold ?? THRESHOLD), latest };
}

/**
 * Pass/fail counts out of a real test log. Supports the formats this machine
 * actually produces: node --test / TAP, JUnit XML, and jest-style summaries.
 * Returns nulls when nothing parseable is there, which is the point.
 */
export function parseProof(text = '') {
  const s = String(text);
  let passed = null;
  let failed = null;
  const tapPass = /^#\s*pass\s+(\d+)\s*$/m.exec(s);
  const tapFail = /^#\s*fail\s+(\d+)\s*$/m.exec(s);
  if (tapPass) {
    passed = Number(tapPass[1]);
    failed = tapFail ? Number(tapFail[1]) : 0;
  }
  if (passed === null) {
    const ok = (s.match(/^ok\s+\d+/gm) || []).length;
    const bad = (s.match(/^not ok\s+\d+/gm) || []).length;
    if (ok || bad) { passed = ok; failed = bad; }
  }
  if (passed === null) {
    const suites = [...s.matchAll(/<testsuite\b[^>]*>/gi)];
    if (suites.length) {
      let tests = 0;
      let unsuccessful = 0;
      let skipped = 0;
      for (const [tag] of suites) {
        // JUnit attributes are usually double-quoted, but some tools emit
        // single quotes; accept both so a valid log is not read as empty.
        const attr = (name) => Number(new RegExp(`\\b${name}=["'](\\d+)["']`, 'i').exec(tag)?.[1] || 0);
        tests += attr('tests');
        unsuccessful += attr('failures') + attr('errors');
        // `skipped` and `disabled` name the same thing across JUnit flavours;
        // take the larger rather than the sum, so a suite that reports both is
        // not double-subtracted (which could report passing tests as failures).
        skipped += Math.max(attr('skipped'), attr('disabled'));
      }
      passed = Math.max(0, tests - unsuccessful - skipped);
      failed = unsuccessful;
      const total = tests;
      return { passed, failed, total };
    }
  }
  if (passed === null) {
    const p = /\b(\d+)\s+passing\b/.exec(s);
    const f = /\b(\d+)\s+failing\b/.exec(s);
    if (p) { passed = Number(p[1]); failed = f ? Number(f[1]) : 0; }
  }
  const total = passed === null ? null : passed + (failed ?? 0);
  return { passed, failed, total };
}

/**
 * Machine proof: a real file whose parsed pass counts cover the claimed checks.
 * A hash and mtime are kept in the ledger row so the proof can be re-checked
 * later rather than taken on faith.
 */
export function proofOf(file, claimedPassed = 0) {
  const v = verify(process.cwd(), file);
  if (!v.exists) return { ...v, ok: false, reason: 'proof file missing' };
  let text = '';
  try { text = fs.readFileSync(v.path, 'utf8'); } catch {
    return { ...v, ok: false, reason: 'proof file unreadable' };
  }
  const counts = parseProof(text);
  const sha256 = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  let mtime = '';
  try { mtime = fs.statSync(v.path).mtime.toISOString(); } catch { /* keep empty */ }
  if (!text.trim()) return { ...v, ...counts, sha256, mtime, ok: false, reason: 'proof file is empty' };
  if (counts.passed === null) return { ...v, ...counts, sha256, mtime, ok: false, reason: 'no pass/fail counts in proof file' };
  if (counts.failed > 0) return { ...v, ...counts, sha256, mtime, ok: false, reason: `${counts.failed} failing in proof` };
  const need = Math.max(1, Number(claimedPassed) || 0);
  if (counts.passed < need) {
    return { ...v, ...counts, sha256, mtime, ok: false, reason: `proof has ${counts.passed} passes, claim was ${need}` };
  }
  return { ...v, ...counts, sha256, mtime, ok: true, reason: `parsed ${counts.passed} passing` };
}

/**
 * Skills the harness actually recorded freeing up. The trace is written by
 * `run.mjs skill <name>`, which is the load action itself, so a typed-in
 * --skills list no longer counts on its own.
 */
export function tracedSkills({ withinHours = 6, file = SKILL_TRACE } = {}) {
  const cutoff = Date.now() - withinHours * 3600 * 1000;
  const names = new Set();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row?.name) continue;
      const at = Date.parse(row.ts || '');
      if (Number.isFinite(at) && at < cutoff) continue;
      names.add(String(row.name));
    }
  } catch { /* no trace yet */ }
  return [...names];
}

export function verify(dir, file) {
  const p = path.isAbsolute(file || '') ? file : path.join(dir, file || 'screenshot.png');
  try {
    const st = fs.statSync(p);
    return { exists: true, bytes: st.size, path: p };
  } catch { return { exists: false, bytes: 0, path: p }; }
}

// Scoring snapshot version for the recorded session -> score fixtures
// (evals/fixtures/score-regression.json, ROADMAP V2). Any intentional change
// to scoring semantics must bump SCORING_SNAPSHOT, bump the fixture's
// `scoringVersion`, and re-record the expected scores. Drift >1 point on any
// fixture without that bump fails evals/scoring-regression.test.mjs in CI.
export const SCORING_SNAPSHOT = 1;

/**
 * Deterministic session-level score (0-100) used by regression fixtures.
 * Inputs are the existing harness-score shapes:
 *   { suite: [{name, pass}] }            TAP case results (minimum score)
 *   { evidence: {...} }                  scoreEvidence fields
 *   { metrics: {...} }                   DeepEval-style metrics only
 *   { skills: {expected, used} }         skill evidence only
 */
export function scoreSession(session = {}) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw new Error('scoreSession: session must be an object');
  }
  if (Array.isArray(session.suite)) {
    const result = scoreSuite(session.suite);
    return { kind: 'suite', score: result.minimum, details: result };
  }
  if (session.evidence && typeof session.evidence === 'object' && !Array.isArray(session.evidence)) {
    const evidence = { ...session.evidence };
    if (session.skills !== undefined && evidence.skills === undefined) evidence.skills = session.skills;
    if (session.metrics !== undefined && evidence.metrics === undefined) evidence.metrics = session.metrics;
    return { kind: 'evidence', score: scoreEvidence(evidence), details: { evidence } };
  }
  if (session.metrics && typeof session.metrics === 'object' && !Array.isArray(session.metrics)) {
    const score = scoreAgentMetrics(session.metrics);
    return { kind: 'metrics', score, details: { metrics: session.metrics } };
  }
  if (session.skills && typeof session.skills === 'object') {
    const score = Math.round(scoreSkills(session.skills) * 100);
    return { kind: 'skills', score, details: { skills: session.skills } };
  }
  throw new Error('scoreSession: session needs suite, evidence, metrics or skills');
}

/**
 * Verify recorded (session -> score) pairs against a scorer, fail-closed.
 * A fixture whose scoringVersion differs from SCORING_SNAPSHOT is stale
 * (snapshot not bumped) and fails even if the numbers happen to match.
 * Any pair drifting more than `tolerance` points (default 1) fails.
 */
export function verifyScoreFixtures(fixture, { scoreFn = (session) => scoreSession(session).score } = {}) {
  if (!fixture || typeof fixture !== 'object' || !Array.isArray(fixture.pairs) || fixture.pairs.length === 0) {
    return { ok: false, error: 'invalid-fixture', reason: 'fixture needs a non-empty pairs[] array', checked: 0, drifts: [] };
  }
  if (!Number.isInteger(fixture.scoringVersion)) {
    return { ok: false, error: 'invalid-fixture', reason: 'fixture.scoringVersion must be an integer', checked: 0, drifts: [] };
  }
  if (fixture.scoringVersion !== SCORING_SNAPSHOT) {
    return {
      ok: false, error: 'snapshot-not-bumped', checked: 0, drifts: [],
      reason: `fixture scoringVersion ${fixture.scoringVersion} != current SCORING_SNAPSHOT ${SCORING_SNAPSHOT}; bump fixtures/score-regression.json and re-record expected scores`,
    };
  }
  const tolerance = fixture.tolerance === undefined ? 1 : Number(fixture.tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) {
    return { ok: false, error: 'invalid-fixture', reason: 'fixture.tolerance must be a finite number in [0, 1]', checked: 0, drifts: [] };
  }
  const drifts = [];
  let checked = 0;
  for (const pair of fixture.pairs) {
    if (!pair || typeof pair !== 'object' || typeof pair.score !== 'number' || !Number.isFinite(pair.score)) {
      return { ok: false, error: 'invalid-fixture', reason: 'each pair needs a session object and numeric score', checked, drifts };
    }
    checked++;
    const actual = Number(scoreFn(pair.session));
    const delta = Number.isFinite(actual) ? actual - pair.score : NaN;
    if (!Number.isFinite(actual) || Math.abs(delta) > tolerance + 1e-9) {
      const sessionId = pair.session && typeof pair.session === 'object' ? (pair.session.id ?? '(no id)') : String(pair.session);
      drifts.push({ session: sessionId, expected: pair.score, actual: Number.isFinite(actual) ? actual : null, delta: Number.isFinite(delta) ? delta : null });
    }
  }
  if (drifts.length > 0) {
    return {
      ok: false, error: 'score-drift', checked, drifts, tolerance,
      reason: `scoring drifted >${tolerance} point(s) on ${drifts.length}/${checked} fixture(s): ${drifts.map((d) => `${d.session} expected ${d.expected} got ${d.actual}`).join('; ')} — bump snapshot + re-record`,
    };
  }
  return { ok: true, checked, drifts: [], tolerance };
}
