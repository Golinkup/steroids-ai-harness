#!/usr/bin/env node
import { NODE } from './node-bin.mjs';
// laya-rate.mjs — Vega is the rater/decision maker for task completion.
// Score is deterministic evidence -> 0-100; Vega picks the next action.
// The connected model never flips "done". No human approval gate.
// Every decision request explicitly names model "vega" and /health must report
// Vega loaded — a classic-encoder-only or stand-in server fails closed.
//
// Usage:
//   node ~/laya-rate.mjs --task harness-eval-suite --passed 21 --total 22 --json
//   node ~/laya-rate.mjs --task browser-check --passed 3 --total 3 --screenshot /tmp/shot.png
//   node ~/laya-rate.mjs --task harness-eval-suite --suite-file /tmp/tap.txt --json

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scoreEvidence, scoreSuite, parseTap, THRESHOLD, LEDGER_FILE, HOME, verify, proofOf, tracedSkills } from './evals/harness-score.mjs';
import { appendChained, evidenceManifestFor } from './evals/verdict-chain.mjs';

const PORT = Number(process.env.LOCAL_JEV_PORT || 8766);
const URL = `http://127.0.0.1:${PORT}/v1/systemone`;
// Resolve the launcher from the repo first (the same mechanism as
// harness/core/laya-core.mjs) so a host without the installed symlink still
// starts the real server; the installed path stays only as a fallback.
// globalThis.URL, because `URL` is already taken by the endpoint constant above.
const SERVER_REPO = new globalThis.URL('./laya-server.mjs', import.meta.url).pathname;
const SERVER = fs.existsSync(SERVER_REPO)
  ? SERVER_REPO
  : `${process.env.HOME || '/home/TWIG'}/.local/share/laya/server-v2.mjs`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VEGA_GATE = 'VEGA_GATE';
const vegaGateError = (message) => Object.assign(new Error(message), { code: VEGA_GATE });
// /health is the engine gate: it must report loaded includes "vega". A
// classic-only server or the stand-in gateway fails closed with a clear error
// (never a silent classic-encoder fallback). Plain-text "ok" health from older
// health-only stubs is still accepted; structured /health is authoritative.
async function healthState() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return { ok: false, reachable: true, error: `HTTP ${res.status}` };
    const text = await res.text();
    let info = null;
    try { info = JSON.parse(text); } catch { info = null; }
    if (!info || typeof info !== 'object') {
      return String(text).trim().toLowerCase() === 'ok'
        ? { ok: true, legacy: true }
        : { ok: false, reachable: true, fatal: true, error: `unexpected /health body on :${PORT}` };
    }
    if (info.standin === true || /laya-local-gateway/i.test(String(info.service || ''))) {
      return { ok: false, reachable: true, fatal: true, error: `stand-in gateway on :${PORT} is not Vega (stand-in default is 8767)` };
    }
    const loaded = Array.isArray(info.loaded) ? info.loaded.map((m) => String(m)) : null;
    if (!loaded) {
      return { ok: false, reachable: true, fatal: true, error: `:${PORT}/health does not report loaded models; cannot verify Vega` };
    }
    if (!loaded.some((m) => m.toLowerCase().includes('vega'))) {
      return { ok: false, reachable: true, fatal: true, error: `:${PORT}/health reports loaded=[${loaded.join(', ')}] without Vega; refusing classic encoder fallback` };
    }
    return { ok: true, loaded };
  } catch (e) {
    return { ok: false, reachable: false, error: String(e?.message ?? e) };
  }
}
async function ensure() {
  const first = await healthState();
  if (first.ok) return;
  if (first.fatal) throw vegaGateError(`Vega gate failed: ${first.error}`);
  // Neither the repo copy nor the installed launcher is present: nothing to
  // start, so fall through to the same failure as before (never a fake answer).
  if (!first.reachable && fs.existsSync(SERVER)) {
    const { spawn } = await import('node:child_process');
    spawn(NODE, [SERVER], { detached: true, stdio: 'ignore' }).unref();
  }
  for (let i = 0; i < 20; i++) {
    await sleep(150);
    const st = await healthState();
    if (st.ok) return;
    if (st.fatal) throw vegaGateError(`Vega gate failed: ${st.error}`);
  }
  throw new Error(`Vega server not reachable on ${PORT}`);
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}
const flag = (name) => process.argv.includes(name);
// Execution provenance for the auto-rater path. These three were referenced
// when building the ledger row below but were never read from argv, so every
// checked task threw a ReferenceError (`autoRate is not defined`) and no
// executed `node --test` output could ever reach a score. Read them here, next
// to the other argument parsing, so the auto-rate row carries its fingerprint
// and check count instead of crashing the rater.
const autoRate = flag("--auto-rate");
// auto-rate passes --no-screenshot for tasks with no screenshot/web surface
// (harness/auto-rate.mjs wantsScreenshotEvidence): the screenshot criteria in
// askLayaLive are category errors for those tasks — offering them made the
// router pick "capture screenshot evidence" for docs goals (wave-10, day4-9).
// An explicit --require-screenshot/--auto-shot request wins: the caller asked
// for exactly that evidence.
const noShot = flag("--no-screenshot") && !flag("--require-screenshot") && !flag("--auto-shot");
const executionFingerprint = arg("--task-fingerprint", "");
const checkCount = Number(arg("--check-count", "0")) || 0;
const split = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

async function askLaya(evidenceText, noShotCriteria = false) {
  try {
    return await askLayaLive(evidenceText, noShotCriteria);
  } catch (e) {
    // A health-gate failure (classic-only or stand-in server) must never be
    // swallowed into a silent fallback decision.
    if (e?.code === VEGA_GATE) throw e;
    // Transport errors fail open to a safe continue decision, never lose the ledger row.
    return { choice: 'B', picked: 'fix failing checks and rerun', confidence: 0, escalated: true, probabilities: {}, scores: null, source: 'router-fallback' };
  }
}

async function askLayaLive(evidenceText, noShotCriteria = false) {
  await ensure();
  // noShotCriteria (wave-10): a text-only task has no screenshot surface, so
  // A's screenshot clause and action C are category errors. Offer the
  // text-evidence equivalents instead of inviting a pointless screenshot.
  const criteria = {
    A: noShotCriteria
      ? 'stop: all checks passing, score at least 90, task complete'
      : 'stop: all checks passing, score at least 90, screenshot evidence present, task complete',
    B: 'continue: fix failing checks and rerun verification now',
    C: noShotCriteria
      ? 'continue: capture failing-check output as machine proof and re-rate this task'
      : 'continue: capture a screenshot as evidence and re-rate this task',
    D: 'continue: investigate runtime errors and retry the work',
  };
  // BUG FIX: the request was missing `instructions`, which the real Vega server
  // requires on every question. Without it Vega answers HTTP 400 "no
  // 'instructions'; add the text the model should answer", askLayaLive() threw,
  // and askLaya() silently returned the hardcoded fallback
  // { choice: 'B', confidence: 0, escalated: true }. That meant every
  // layaChoice/layaConfidence in the ledger came from the fallback constant,
  // not from the model. laya-core.mjs already passes `instructions`; match it.
  const res = await fetch(URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    // Vega-only: explicitly name the engine per request so a server default
    // can never drift to classic encoders.
    body: JSON.stringify({
      model: 'vega',
      state: { new_message: { text: `during: ${evidenceText}` } },
      questions: { next: { type: 'choice', instructions: 'Choose the best next action for this agent.', criteria } },
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Vega HTTP ${res.status}`);
  const body = await res.json();
  // Adapted from jev-rs SystemOne / decision-cascade TS SDK response
  // validation (Apache-2.0/MIT): a malformed response without answers is an
  // error, never silently treated as an empty decision.
  if (!body || typeof body !== 'object' || !body.answers || typeof body.answers !== 'object') {
    throw new Error('Vega HTTP response missing answers object');
  }
  const a = body.answers.next || {};
  const p = a.probabilities || {};
  const ranked = Object.entries(p).sort((x, y) => y[1] - x[1]);
  const top = ranked[0] || ['B', 0];
  const tie = ranked.length > 1 && Math.abs(top[1] - ranked[1][1]) <= 0.01;
  // Adapted from vegaml.router.unsettled (Apache-2.0, NandhaKishorM/vegaml):
  // abstain/unbound, non-auto route, or a conformal prediction_set wider than
  // a singleton escalate alongside ties/low confidence; missing fields count
  // as settled so existing legacy-shaped answers keep the confidence gate.
  const predictionSet = Array.isArray(a.prediction_set) ? a.prediction_set : null;
  const vegaUnsettled = a.abstain === true || a.unbound === true
    || (a.route != null && a.route !== 'auto')
    || (predictionSet != null && predictionSet.length > 1);
  const escalated = vegaUnsettled || tie || top[1] < 0.6;
  return {
    choice: a.choice || top[0], confidence: top[1], escalated,
    probabilities: p, scores: a.scores || null,
    picked: (a.choice || top[0]) === 'A' ? 'stop' :
      (a.choice || top[0]) === 'C' ? (noShotCriteria ? 'capture check-output evidence' : 'capture screenshot evidence') :
      (a.choice || top[0]) === 'D' ? 'fix runtime errors' : 'fix failing checks and rerun',
  };
}

function append(rows) {
  // Tamper-evident verdict chain (FEATURE-AMBITION #1): every verdict row gets
  // prevHash + evidenceManifest. Additive fields — existing readers parse
  // per-line JSON and ignore unknown keys (see REVIEW for the reader audit).
  appendChained(LEDGER_FILE, rows.map((r) => ({ ts: new Date().toISOString(), ...r })), {
    manifestFor: (taskId) => evidenceManifestFor(taskId, HOME),
  });
}

async function main() {
  const taskId = arg('--task', 'harness-eval-suite');
  const sessionID = arg('--session', null);
  const suiteFile = arg('--suite-file');
  const suppressMainRow = flag('--no-main-row');
  let rows = [];
  let score;
  let evidenceText;
  let skillsForRow; // only set on the evidence path, so suite runs stay unchanged
  let proofForRow;

  if (suiteFile) {
    const cases = parseTap(fs.readFileSync(suiteFile, 'utf8'));
    const suite = scoreSuite(cases);
    score = suite.minimum;
    // Mark every row from this path. For tasks with checks, the gate and the
    // settle loop ignore rows that did not come from executed checks, so a
    // model-written `--passed/--total` row cannot close the gate.
    rows = suite.scores.map((s) => ({ taskId: s.taskId, score: s.score, pass: s.pass, threshold: THRESHOLD, source: 'suite-file' }));
    evidenceText = `${suite.scores.length} eval cases, ${suite.scores.length - suite.below.length} passing, ${suite.below.length} failing, minimum score ${score} out of 100. Failing: ${suite.below.map((b) => b.taskId).join(', ') || 'none'}.`;
  } else {
    let shot = arg('--screenshot');
    if (!shot && flag('--auto-shot')) {
      const cap = spawnSync(NODE, [path.join(HOME, 'harness-shot.mjs'), 'screen', 'laya-rate'], { encoding: 'utf8', timeout: 45000 });
      if (cap.status === 0) {
        try { shot = JSON.parse(cap.stdout.trim()).path; } catch { /* keep going without evidence */ }
      }
    }
    const requireShot = flag('--require-screenshot') || flag('--auto-shot');
    const screenshot = shot ? verify(process.cwd(), shot) : { exists: false, bytes: 0 };
    if (requireShot && !shot) {
      // Requested evidence but capture/probe failed: force the 85-point cap.
      screenshot.exists = false;
      screenshot.bytes = 0;
      screenshot.required = true;
    } else if (shot && requireShot) screenshot.required = true;
    let metrics = null;
    const metricsJson = arg('--metrics');
    if (metricsJson) {
      try { metrics = JSON.parse(metricsJson); } catch { throw new Error('--metrics must be valid JSON'); }
    } else if (flag('--deepeval')) {
      metrics = {
        taskCompletion: Number(arg('--task-completion', '0')),
        toolCalls: { expected: split(arg('--expected-tools')), used: split(arg('--used-tools')) },
        arguments: { correct: Number(arg('--args-correct', '0')), total: Number(arg('--args-total', '0')) },
        strict: !flag('--lenient'),
      };
    }
    // Skills used are part of the evidence, but a name typed into --skills is
    // a claim. A skill only counts when the harness recorded loading it (see
    // `run.mjs skill <name>` -> skill-trace.jsonl) inside the trace window.
    const claimedSkills = split(arg('--skills'));
    const skillsExpected = split(arg('--skills-expected'));
    const traced = tracedSkills();
    const skillsUsed = claimedSkills.filter((s) => traced.includes(s));
    const skillsUntraced = claimedSkills.filter((s) => !traced.includes(s));
    // Claimed-but-untraced skills earn no credit: they fall back to "no skill
    // evidence" (85 cap) instead of scoring zero, and the row keeps the claim
    // visible so it is obvious why the score stopped at 85.
    const skills = claimedSkills.length && !skillsUsed.length
      ? undefined
      : (claimedSkills.length || skillsExpected.length)
        ? { used: skillsUsed, expected: skillsExpected, claimed: claimedSkills, untraced: skillsUntraced }
        : undefined;
    skillsForRow = (claimedSkills.length || skillsExpected.length)
      ? { used: skillsUsed, expected: skillsExpected, claimed: claimedSkills, untraced: skillsUntraced }
      : undefined;
    // Machine proof must be a real log with pass counts that cover the claim.
    // An existing-but-empty file no longer lifts the 80 cap.
    const verifiedPath = arg('--verified');
    const hasChecks = process.argv.includes('--passed') || process.argv.includes('--total');
    const claimedPassed = Number(arg('--passed', '0')) || 0;
    const verified = verifiedPath ? proofOf(verifiedPath, claimedPassed) : undefined;
    proofForRow = verified;
    const ev = {
      total: Number(arg('--total', '1')),
      passed: Number(arg('--passed', hasChecks ? '0' : (metrics ? '1' : '0'))),
      errors: Number(arg('--errors', '0')), screenshot, metrics, skills, verified,
    };
    score = scoreEvidence(ev);
    const metricText = metrics
      ? ` DeepEval metrics (strict min): task completion ${metrics.taskCompletion}, tool selection ${metrics.toolCalls?.expected?.length || 0} expected, argument correctness ${metrics.arguments?.correct || 0}/${metrics.arguments?.total || 0}.`
      : '';
    const skillText = skills
      ? ` Skills traced as loaded: ${skills.used.join(', ') || 'none'}${skills.expected.length ? ` (expected ${skills.expected.join(', ')})` : ''}${skills.untraced.length ? ` [untraced, not counted: ${skills.untraced.join(', ')}]` : ''}.`
      : ' No skills reported.';
    const proofText = verified
      ? ` Machine proof: ${verifiedPath} ${verified.ok ? `ok (${verified.reason}, sha256 ${verified.sha256}, mtime ${verified.mtime})` : `REJECTED (${verified.reason})`}.`
      : ' No machine proof supplied.';
    evidenceText = `Task ${taskId}: ${ev.passed} of ${ev.total} checks passed, ${ev.errors} runtime errors, screenshot evidence ${screenshot.exists ? `present (${screenshot.bytes} bytes)` : 'missing'},${metricText}${skillText}${proofText} score ${score} out of 100.`;
  }

  // The no-screenshot gate only applies to the suite (auto-rate) path: a
  // direct evidence-path call with --screenshot knows what it is doing.
  const laya = await askLaya(evidenceText, Boolean(suiteFile) && noShot);
  const complete = score >= THRESHOLD;
  // The objective score is authoritative: Vega can never authorize a stop below 90.
  const decision = complete ? 'stop' : (laya.picked === 'stop' ? 'fix failing checks and rerun' : laya.picked);
  const row = {
    ...(sessionID ? { sessionID } : {}),
    taskId, score, threshold: THRESHOLD, complete, decision,
    source: suiteFile ? (autoRate ? 'auto-rate' : 'suite-file') : 'vega-router+deterministic-evidence',
    ...(autoRate ? { taskFingerprint: executionFingerprint, checkCount } : {}),
    ...(process.argv.includes('--skills') || process.argv.includes('--skills-expected')
      ? { skills: skillsForRow }
      : {}),
    ...(arg('--verified') ? { verified: arg('--verified'), verifiedOk: proofForRow?.ok === true, verifiedWhy: proofForRow?.reason, verifiedSha: proofForRow?.sha256 } : {}),
    layaChoice: laya.choice, layaConfidence: laya.confidence,
    escalated: laya.escalated,
  };
  append([...rows, row]);

  const out = { ...row, intent: complete ? 'complete' : 'continue', evidence: evidenceText, ledger: LEDGER_FILE };
  if (flag('--json')) console.log(JSON.stringify(out));
  else console.log(`${taskId}: ${score}/100 -> ${complete ? 'COMPLETE (stop)' : `CONTINUE (${decision})`} | Vega ${laya.choice} ${(laya.confidence * 100).toFixed(0)}%${laya.escalated ? ' [escalated]' : ''}`);
  process.exit(complete ? 0 : 2);
}

main().catch((e) => { console.error(`[laya-rate] ${e.message}`); process.exit(1); });
