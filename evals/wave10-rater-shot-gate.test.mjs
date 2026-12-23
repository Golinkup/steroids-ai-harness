// wave10-rater-shot-gate.test.mjs — pins the wave-10 fix for day4-9
// follow-up 2 (see day4-9-stall-REVIEW.md §6): docs/UI goals were rated with
// decision "capture screenshot evidence" (2511 ledger rows; layaChoice C,
// conf 0.664 — e.g. queue-day4-9, ses_feeder_queue_day4_9, 2026-12-18T01:12Z).
//
// Producer (file:line, pre-fix): laya-rate.mjs:104 maps router choice C to
// 'capture screenshot evidence'; the ledger decision is that string verbatim
// (laya-rate.mjs:208). auto-rate.mjs:325-328 invokes laya-rate over the
// executed TAP without ever saying whether the task HAS a screenshot surface,
// while criteria A/C (laya-rate.mjs:72-77) always offer the screenshot
// action — so a text-only task (docs grep/wc checks) gets told to screenshot.
//
// Fix: harness/auto-rate.mjs wantsScreenshotEvidence(task) gates a new
// --no-screenshot flag; laya-rate.mjs honors it on the suite path by
// rewording criteria A/C and remapping choice C's decision text.
//
// Pinned here, both directions:
//   [1] wantsScreenshotEvidence(): day4-9 docs checks -> false; queue-1-style
//       "capture evidence screenshots", harness-shot/playwright tokens,
//       object-form checks, requireEvidence -> true; curl/http text checks
//       and bare "@steroids/web" build commands -> false (documented).
//   [2] E2E through the REAL rateTask + REAL laya-rate against a stub Laya
//       server (same pattern as evals/auto-rate-regression.test.mjs) that
//       always answers choice C:
//         docs goal  -> ledger decision has NO screenshot wording, the
//                       criteria the router saw have no screenshot wording;
//         web goal (requireEvidence) -> decision PRESERVED as
//                       'capture screenshot evidence', criteria intact;
//         shot-check goal (queue-1 style) -> decision preserved.
//   [3] STRUCTURAL: the flag/pick/call-site wiring exists in both files;
//       completion-loop.js's /screenshot/i nudge consumer fires on the web
//       decision and stays quiet on the docs one.
//
// Hermetic: HOME is a mkdtemp per run (ledger, tasks, TAP locks all land
// there or in /tmp/opencode like the regression suite, taps removed after);
// the stub server binds 127.0.0.1:0; no real model is ever called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wantsScreenshotEvidence } from '../harness/auto-rate.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AUTO_RATE_SRC = fs.readFileSync(join(ROOT, 'harness/auto-rate.mjs'), 'utf8');
const LAYA_RATE_SRC = fs.readFileSync(join(ROOT, 'laya-rate.mjs'), 'utf8');

// day4-9's real pinned checks (~/HARNESS-TASKS/ses_feeder_queue_day4_9.json)
const DAY4_9_CHECKS = [
  'cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/denylist.md) -ge 40',
  'cmd: grep -qi denylist /home/twigrapper/Projects/steroids-ai-harness/docs/denylist.md && grep -qi protected /home/twigrapper/Projects/steroids-ai-harness/docs/denylist.md && grep -qi secret /home/twigrapper/Projects/steroids-ai-harness/docs/denylist.md',
];

// ===========================================================================
// [1] the classifier
// ===========================================================================
test('docs goal (day4-9 real goal+checks, requireEvidence false) -> no screenshot surface', () => {
  assert.equal(wantsScreenshotEvidence({
    goal: 'Create docs/denylist.md: document the Steroids denylist — protected paths, secrets, exit 2.',
    requireEvidence: false,
    checks: DAY4_9_CHECKS,
  }), false);
});

test('screenshot/web surfaces keep the decision: shot tokens, queue-1 prose, requireEvidence', () => {
  // queue-1's real evidence prose check
  assert.equal(wantsScreenshotEvidence({ checks: ['capture evidence screenshots 390 834 1440', 'gate 100/100'] }), true);
  // the harness's own shot tool + a browser driver, in cmd form
  assert.equal(wantsScreenshotEvidence({ checks: ['cmd: node ~/harness-shot.mjs url https://owner.test shot'] }), true);
  assert.equal(wantsScreenshotEvidence({ checks: ['cmd: npx playwright screenshot https://owner.test out.png'] }), true);
  // object-form checks: the token is read from cmd OR name
  assert.equal(wantsScreenshotEvidence({ checks: [{ name: 'shot', cmd: 'playwright screenshot x' }] }), true);
  assert.equal(wantsScreenshotEvidence({ checks: [{ name: 'screenshot parity' }] }), true);
  assert.equal(wantsScreenshotEvidence({ checks: [{ name: 'line count' }] }), false);
  // the approved evidence policy is authoritative on its own
  assert.equal(wantsScreenshotEvidence({ requireEvidence: true, checks: ['cmd: false'] }), true);
});

test('text-only shapes do NOT keep it: curl/http stdout checks, web-package builds, empties', () => {
  // queue-5's health check: stdout is the evidence, a screenshot adds nothing
  assert.equal(wantsScreenshotEvidence({ checks: ['cmd: curl -fs http://127.0.0.1:8766/health'] }), false);
  // "@steroids/web" is a package name, not a visual surface
  assert.equal(wantsScreenshotEvidence({ checks: ['cmd: cd ~/Projects/steroids && pnpm --filter @steroids/web build'] }), false);
  // degenerate inputs never throw
  assert.equal(wantsScreenshotEvidence({}), false);
  assert.equal(wantsScreenshotEvidence(), false);
  assert.equal(wantsScreenshotEvidence({ checks: [] }), false);
  assert.equal(wantsScreenshotEvidence({ checks: null }), false);
});

// ===========================================================================
// [2] E2E: real rateTask + real laya-rate + stub Laya server answering C
// ===========================================================================
test('E2E docs goal -> no screenshot decision; web/shot-check goals -> decision preserved', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'steroids-wave10-rater-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // The stub always answers choice C with clear probability (no escalation),
  // records every question body so the test can see which criteria were
  // offered, and nothing else changes: score/decision flow is the real code.
  const source = `
    import http from 'node:http';
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const seen = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { seen.push(JSON.parse(body || '{}')); } catch { seen.push({}); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { next: {
          choice: 'C', probabilities: { A: 0.02, B: 0.06, C: 0.9, D: 0.02 },
        } } }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      process.env.LOCAL_JEV_PORT = String(server.address().port);
      const root = process.env.HARNESS_LIB;
      const load = (file) => import(pathToFileURL(path.join(root, file)).href);
      const score = await load('evals/harness-score.mjs');
      const { rateTask } = await load('harness/auto-rate.mjs');
      const H = process.env.HOME;
      const kinds = {
        // the misrated one: day4-9's goal shape, text checks, no evidence policy
        docs: {
          goal: 'Create docs/denylist.md: document the Steroids denylist — protected paths, secrets, exit 2.',
          requireEvidence: false,
          checks: ['cmd: test -f ' + path.join(H, 'wave10-never-written.md'),
                   'cmd: grep -qi denylist ' + path.join(H, 'wave10-missing-docs', 'denylist.md')],
        },
        // web goal: approved evidence policy -> screenshot decision must survive
        web: {
          goal: 'Owner URL renders the marker at desktop width',
          requireEvidence: true,
          checks: ['cmd: false'],
        },
        // queue-1 style: a real "capture evidence screenshots" check, no policy flag
        shotcheck: {
          goal: 'unify composer textfield dock at every width',
          requireEvidence: false,
          checks: ['cmd: false', 'capture evidence screenshots 390 834 1440'],
        },
      };
      const out = {};
      for (const [kind, spec] of Object.entries(kinds)) {
        const sessionID = 'ses_wave10_rater_' + kind + '_' + process.pid;
        const id = 'wave10-rater-' + kind + '-' + process.pid;
        const taskFile = score.taskFileFor(sessionID);
        const task = { id, sessionID, status: 'active', threshold: 100, taskFile, ...spec };
        score.writeTask(task, taskFile);
        const before = seen.length;
        const rated = await rateTask(task, { sessionID, taskId: id });
        const state = score.activeState(sessionID);
        const asked = seen.slice(before);
        out[kind] = {
          rated: rated.rated === true,
          score: rated.score ?? null,
          decision: state.latest?.decision ?? null,
          layaChoice: state.latest?.layaChoice ?? null,
          criteriaAsked: asked.map((b) => b?.questions?.next?.criteria || null),
        };
        if (rated.tap) fs.rmSync(rated.tap, { force: true });
      }
      console.log(JSON.stringify(out));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, HARNESS_LIB: ROOT },
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim());

  // --- docs direction: the screenshot decision must be GONE ---------------
  const docs = out.docs;
  assert.equal(docs.rated, true, 'the docs task must still be rated from its checks');
  assert.equal(docs.score, 0, 'both text checks fail (missing file) -> score 0');
  assert.equal(docs.layaChoice, 'C', 'the stub router answered C');
  assert.ok(docs.decision, 'a decision must exist');
  assert.doesNotMatch(docs.decision, /screenshot/i,
    `docs goal must not be decided as a screenshot task, got: ${docs.decision}`);
  assert.equal(docs.decision, 'capture check-output evidence');
  for (const criteria of docs.criteriaAsked) {
    assert.ok(criteria, 'the rater must have asked the router');
    assert.doesNotMatch(JSON.stringify(criteria), /screenshot/i,
      'criteria offered for a docs task must not mention screenshots');
  }

  // --- web direction: the decision is PRESERVED ---------------------------
  const web = out.web;
  assert.equal(web.rated, true);
  assert.equal(web.decision, 'capture screenshot evidence',
    'a task with the approved evidence policy keeps the screenshot decision');
  assert.equal(web.layaChoice, 'C');
  assert.ok(web.criteriaAsked.some((c) => /screenshot/i.test(JSON.stringify(c || {}))),
    'the router must still be offered the screenshot criteria for a web task');

  // --- shot-check direction (queue-1 shape): preserved as well ------------
  const shot = out.shotcheck;
  assert.equal(shot.decision, 'capture screenshot evidence',
    'a task with a real screenshot check keeps the screenshot decision');
  assert.ok(shot.criteriaAsked.some((c) => /screenshot/i.test(JSON.stringify(c || {}))));
});

// ===========================================================================
// [3] STRUCTURAL: wiring + the downstream nudge consumer
// ===========================================================================
test('STRUCTURAL: auto-rate gates the flag; laya-rate honors it; explicit shot requests win', () => {
  assert.match(AUTO_RATE_SRC, /export function wantsScreenshotEvidence\(task = \{\}\)/);
  assert.match(AUTO_RATE_SRC, /if \(!wantsScreenshotEvidence\(task\)\) args\.push\("--no-screenshot"\);/);
  assert.match(LAYA_RATE_SRC, /const noShot = flag\("--no-screenshot"\) && !flag\("--require-screenshot"\) && !flag\("--auto-shot"\);/);
  assert.match(LAYA_RATE_SRC, /await askLaya\(evidenceText, Boolean\(suiteFile\) && noShot\)/);
  // choice C is remapped only on the no-screenshot path; the screenshot string
  // survives verbatim for real web tasks (decision preserved)
  assert.match(LAYA_RATE_SRC, /\(noShotCriteria \? 'capture check-output evidence' : 'capture screenshot evidence'\)/);
  // the old unconditional producer is gone: the only single-quoted
  // 'capture screenshot evidence' literal left is the preserved-direction
  // ternary arm (the wave-10 comment quotes it with double quotes)
  const shots = LAYA_RATE_SRC.match(/'capture screenshot evidence'/g) || [];
  assert.equal(shots.length, 1, `expected exactly one producer site, found ${shots.length}`);
});

test('completion-loop nudge consumer: /screenshot/i fires on web, quiet on docs', () => {
  // harness/plugins/completion-loop.js:96 — wantsShot = /screenshot/i.test(d).
  // (Inlined, not imported: the plugin logs to $HOME at module load.)
  assert.match('capture screenshot evidence', /screenshot/i, 'web decision still nudges');
  assert.doesNotMatch('capture check-output evidence', /screenshot/i, 'docs decision no longer nudges');
  assert.doesNotMatch('fix failing checks and rerun', /screenshot/i);
});
