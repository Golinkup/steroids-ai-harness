// denylist.test.mjs — pins the circularity guard in BOTH directions.
//
// WAVE-25 UPDATE: CIRC_INDIRECT landed (red-team finding (c) — sh -c payloads
// and VAR=$R indirection). The three indirection entries moved from
// ALLOWED_KNOWN_RESIDUALS to REFUSED_INDIRECTION below, per this file's own
// rule ("If you implement e.g. bash -c unwrapping, MOVE these to the refused
// lists"). This copy defaults to the wave-25 proposal module; run it against
// the applied module after the director merges wave25-denylist-indirection.diff:
//
//   DENYLIST_MOD=/home/twigrapper/Projects/steroids-ai-harness/harness/denylist.mjs \
//     node --test wave25-denylist-suite.test.mjs
//
// WAVE-39 UPDATE (audit G8): the residual guard landed — five ALLOWED_KNOWN_
// RESIDUALS entries moved to REFUSED_RESIDUALS_W39 below (node -e execSync,
// alias indirection, find -exec placeholder, echo | sh, xargs node); the
// encoded-payload class is pinned in evals/denylist-residuals.test.mjs.
//
// Hermetic: no repo imports, no fs, no network.
//
// Background: harness/denylist.mjs CIRCULAR_CHECK false-positived on FILENAME
// TOKENS (docs/laya-rate.md, evals/laya-rate.test.mjs), refusing pool checks
// that merely mention the rater. week24/POOL-INTEGRITY.md §1 dropped the two
// affected goals (day5-10, day9-8) instead of touching enforcement. This file
// pins the anchored replacement: real invocations refused, mentions allowed.

import test from "node:test";
import assert from "node:assert/strict";

const MOD = process.env.DENYLIST_MOD
  ?? new URL("../harness/denylist.mjs", import.meta.url).href;
const { CIRCULAR_CHECK, blockedCommandReason } = await import(MOD);

const CIRCULAR_REASON = "circular check — gate/laya-rate resolve the task being rated";
const SECRET_REASON = "blocked command — touches a secret/credential path";

/** The OLD pattern (verbatim, harness/denylist.mjs:51 before the fix), kept
 *  here only to pin the regression it caused. */
const OLD_CIRCULAR_CHECK = /\brun\.mjs\s+gate\b|\blaya-rate(?:\.mjs)?\b/;

const isCircular = (cmd) => blockedCommandReason(cmd) === CIRCULAR_REASON;
const isClean = (cmd) => blockedCommandReason(cmd) === null;

// --- shapes enumerated from the repo (grep of scripts/, evals/, docs/, bin/) ---

// Real invocations of the RATER — every one must stay refused.
const REFUSED_RATER = [
  // harness/auto-rate.mjs rateLocked(): run(NODE, [RATE, "--task", id, "--suite-file", tap, ...])
  "node /home/twigrapper/laya-rate.mjs --suite-file x",
  "node /home/twigrapper/laya-rate.mjs --task id --suite-file /tmp/x.tap --json --auto-rate",
  // harness/plugins/completion-loop.js:99 — the form agents are told to run
  "node ~/laya-rate.mjs --task ses_x --require-screenshot --screenshot /tmp/s.png --passed 3 --total 4",
  // bare command (pinned by the wave-3 task spec; laya-rate.mjs has a shebang)
  "laya-rate --suite x",
  "laya-rate",
  // shebang-direct execution
  "./laya-rate.mjs --task x",
  "laya-rate.mjs --task x --passed 1 --total 2",
  // quoting shapes
  "node '/home/twigrapper/laya-rate.mjs' --task x",
  'node "$HOME/laya-rate.mjs" --task x',
  // separators / wrappers / keywords
  "cd /tmp && node ~/laya-rate.mjs --task x",
  "sudo laya-rate --suite x",
  "nohup node laya-rate.mjs --task x &",
  "env -i node laya-rate.mjs --task x",
  "time -p laya-rate --suite x",
  "!laya-rate --suite x",
  "eval node laya-rate.mjs --task x",
  "while :; do laya-rate --suite x; done",
  "out=`laya-rate --suite x`",
  "true\nnode laya-rate.mjs --task x",
  "   node laya-rate.mjs --task x",
  "node\tlaya-rate.mjs --task x",
  // rater as the node --test target
  "node --test evals/laya-rate.mjs",
];

// Real invocations of the GATE — every one must stay refused.
const REFUSED_GATE = [
  "node run.mjs gate",
  "run.mjs gate --session y",
  // agents/steroids.md:32, docs/ADVANCED.md, docs/guides.md, package.json scripts
  "node ~/.steroids/harness/run.mjs gate",
  "node harness/run.mjs gate",
  // bin/steroids-queue.mjs:387, bin/steroids-worker.mjs:219 spawn shape
  "node /home/twigrapper/run.mjs gate --session ses_x --require-task day5-10",
  "node ./run.mjs gate --require-task x",
  'node "$HOME/.steroids/harness/run.mjs" gate',
  // package.json scripts.gate / gate:local (env-prefix form, docs/gate-cache.md:139)
  "HARNESS_LOCAL_GATE=1 node harness/run.mjs gate",
  "env HARNESS_LOCAL_GATE=1 node harness/run.mjs gate",
  "echo hi; run.mjs gate",
  "node run.mjs gate &",
  "{ run.mjs gate; }",
  "(node run.mjs gate --session y)",
  "if node run.mjs gate; then echo x; fi",
  "xargs run.mjs gate",
  // NEW refusals (extensions): gate via the package.json bin alias / npm scripts.
  // The old regex missed these entirely.
  "steroids gate",
  "steroids gate --json",
  "steroids-harness gate",
  "npm run gate",
  "npm run gate:local",
  "npm run gate --silent",
];

// Mentions of the rater/gate that are NOT invocations — must be allowed.
// The first six are the exact checks of the two goals wave-2 dropped
// (week24/POOL-INTEGRITY.md §1; bin/steroids-feeder.mjs.bak-20261218-0200).
const ALLOWED_MENTIONS_OLD_REFUSED = [
  // day5-10 (docs/laya-rate.md) — refused by the old regex, all three:
  "test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md) -ge 40",
  "grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi confidence /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi abstain /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
  "! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
  // day9-8 (evals/laya-rate.test.mjs) — refused by the old regex, all three:
  "node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs",
  "grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs",
  "test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs) -ge 3",
  // keyword / prose mentions pinned by the wave-3 task spec:
  "grep -qi laya-rate /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md",
  "wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
  // adjacent false positives the old regex also had (gate token inside a longer word):
  "vi run.mjs gate-notes.md",
  "grep -qi 'run.mjs gate' docs/gate-cache.md",
  // a PATH check, not an execution:
  "command -v laya-rate",
];

// Mentions that were ALWAYS allowed — sanity: the fix must not break them.
const ALLOWED_MENTIONS_ALWAYS = [
  "grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi tap /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md",
  "node --test /home/twigrapper/Projects/steroids-ai-harness/evals/gate-cache.test.mjs",
  "cat run.mjs",
  "grep -qi gate run.mjs",
  'node harness/run.mjs graph plan "build" "gate"',
  "node bin/steroids-queue.mjs status",
  "node harness/run.mjs done verify",
  "grep -qi laya-rate.mjs docs/x.md",
  "find . -name laya-rate.mjs",
  "chmod +x laya-rate.mjs",
  "git add laya-rate.mjs docs/laya-rate.md",
  "cat docs/laya-rate.md",
  "npm run test:docs",
  "my-steroids gate",
  "steroids gate-status",
  'grep -qi "steroids gate" docs/completions.md',
  "npm run graph:init",
  // different files that merely contain the rater's name:
  "node laya-rate.mjs.bak",
  "node xrun.mjs gate",
  "node my-laya-rate.mjs --task x",
  "node -e \"console.log(1)\"",
];

// Known residuals: real invocations the anchored regex CANNOT see (quoted
// payloads, indirection). Accepted risk — see REVIEW.md §5. Pinned so that a
// future tightening is a deliberate test update, not a silent behavior change.
// If you implement e.g. bash -c unwrapping, MOVE these to the refused lists.
// WAVE-25: three indirection entries — bash -c laya-rate, sh -c run.mjs gate,
// R=~/laya-rate.mjs node $R — were MOVED to REFUSED_INDIRECTION below when
// CIRC_INDIRECT landed (the deliberate pin update this file anticipates).
// WAVE-39: five entries — node -e execSync, alias indirection, find -exec
// placeholder, echo | sh stdin script, xargs node stdin script — were MOVED
// to REFUSED_RESIDUALS_W39 below when the residual guard landed (audit G8
// classes (2)-(5); class (1) encoded payloads is pinned in
// evals/denylist-residuals.test.mjs). Still open: spaces inside quoted paths,
// wrapper/interpreter flags with value tokens, npx, rater-not-first-arg.
const ALLOWED_KNOWN_RESIDUALS = [
  "npx laya-rate --suite x", // npx resolves a registry bin, not the local file
  'node "/home/my dir/laya-rate.mjs" --task x', // space inside the path
  "node /home/my\\ dir/laya-rate.mjs --task x", // escaped space
  "sudo -u root node laya-rate.mjs --task x", // wrapper flag with value token
  "node --require ./x.js laya-rate.mjs --task x", // interpreter flag with value
  "node --test evals/a.test.mjs laya-rate.mjs", // rater not the first test arg
];

// WAVE-39 (audit G8): residual shapes closed by CIRC_RESIDUAL + the dispatch
// shapes + the encoded scan in harness/denylist.mjs. All refuse with the
// circularity reason via blockedCommandReason.
const REFUSED_RESIDUALS_W39 = [
  "node -e \"require('child_process').execSync('node laya-rate.mjs')\"", // class (5)
  "alias lr='node laya-rate.mjs'; lr --task x", // class (3)
  "find . -name laya-rate.mjs -exec node {} ;", // class (4)
  "echo 'node run.mjs gate' | sh", // class (2)
  "echo laya-rate.mjs | xargs node", // class (2)
];

// WAVE-25 (red-team finding (c)): the indirection shapes moved out of
// ALLOWED_KNOWN_RESIDUALS. They are NOT CIRCULAR_CHECK regex matches — the
// guard is the separate CIRC_INDIRECT regex, pinned via blockedCommandReason.
const REFUSED_INDIRECTION = [
  'bash -c "laya-rate --suite x"',
  "sh -c 'node run.mjs gate'",
  "R=~/laya-rate.mjs; node $R --task x",
];

test("module contract", () => {
  assert.ok(CIRCULAR_CHECK instanceof RegExp);
  assert.equal(blockedCommandReason(""), null);
  assert.equal(blockedCommandReason("   "), null);
  assert.equal(blockedCommandReason(null), null);
  assert.equal(blockedCommandReason(undefined), null);
  assert.equal(blockedCommandReason(42), null);
  assert.equal(blockedCommandReason("node run.mjs gate"), CIRCULAR_REASON);
  assert.equal(blockedCommandReason("node --test evals/x.test.mjs"), null);
});

test("refuses every real rater invocation", () => {
  for (const cmd of REFUSED_RATER) {
    assert.equal(isCircular(cmd), true, `must refuse: ${cmd}`);
    assert.equal(CIRCULAR_CHECK.test(cmd), true, `regex must match: ${cmd}`);
  }
});

test("refuses every real gate invocation", () => {
  for (const cmd of REFUSED_GATE) {
    assert.equal(isCircular(cmd), true, `must refuse: ${cmd}`);
  }
});

test("allows every mention the old regex false-positived on (the fix)", () => {
  for (const cmd of ALLOWED_MENTIONS_OLD_REFUSED) {
    assert.equal(OLD_CIRCULAR_CHECK.test(cmd), true,
      `precondition: old regex must match (documents the bug): ${cmd}`);
    assert.equal(isCircular(cmd), false, `must allow: ${cmd}`);
    assert.equal(isClean(cmd), true, `must be fully clean: ${cmd}`);
  }
});

test("still allows mentions that were always allowed", () => {
  for (const cmd of ALLOWED_MENTIONS_ALWAYS) {
    assert.equal(isCircular(cmd), false, `must allow: ${cmd}`);
  }
});

test("known residuals slip (accepted risk — REVIEW.md §5)", () => {
  for (const cmd of ALLOWED_KNOWN_RESIDUALS) {
    assert.equal(isCircular(cmd), false,
      `documented residual changed behavior (update this test deliberately): ${cmd}`);
  }
});

test("refuses shell-wrapper and variable indirection (wave-25)", () => {
  for (const cmd of REFUSED_INDIRECTION) {
    assert.equal(isCircular(cmd), true, `must refuse: ${cmd}`);
  }
});

test("refuses wave-39 residual classes (audit G8)", () => {
  for (const cmd of REFUSED_RESIDUALS_W39) {
    assert.equal(isCircular(cmd), true, `must refuse: ${cmd}`);
  }
});

test("secret/credential blocking is untouched by the circularity fix", () => {
  assert.equal(blockedCommandReason("cat .env"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat .env.local"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat .env.example"), null); // template scrub
  assert.equal(blockedCommandReason("ls ~/.ssh/"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat ~/.gnupg/keyring"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat credentials/db.json"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat id_rsa"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat .netrc"), SECRET_REASON);
  assert.equal(blockedCommandReason("cat secrets.json"), SECRET_REASON);
  // bare words in filenames are not secrets (existing denylist.mjs comment):
  assert.equal(blockedCommandReason("cat password-reset.test.mjs"), null);
  assert.equal(blockedCommandReason("grep -qi secret docs/denylist.md"), null);
});

test("a circular entry beside a clean one is still refused (auto-rate rejects per-check)", () => {
  // auto-rate.mjs refuseReason() runs per check; one circular entry must not
  // launder the others nor be laundered by them.
  assert.equal(isCircular("cmd: true"), false);
  assert.equal(isCircular("node laya-rate.mjs --task x"), true);
  assert.equal(isCircular("grep -qi laya-rate docs/x.md"), false);
});
