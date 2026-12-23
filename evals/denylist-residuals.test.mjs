// wave39-denylist-residuals.test.mjs — hermetic both-direction pin for the
// wave-39 residual guard (CIRC_RESIDUAL + dispatch shapes + encoded scan in
// harness/denylist.mjs). Audit G8 classes (1)-(5), wave35-audit-refresh.
//
// Every evasion below must be refused WITH its reason token; every benign
// pattern must stay allowed (null). Bounds that cannot be closed without
// breaking legitimate shell are pinned as KNOWN-GAP inline (class + bound).
// No repo imports, no fs, no network.
//
//   node --test wave39-denylist-residuals.test.mjs            (proposal module)
//   DENYLIST_MOD=/home/twigrapper/Projects/steroids-ai-harness/harness/denylist.mjs \
//     node --test wave39-denylist-residuals.test.mjs          (after director applies)

import test from "node:test";
import assert from "node:assert/strict";

const MOD = process.env.DENYLIST_MOD
  ?? new URL("../harness/denylist.mjs", import.meta.url).href;
const { blockedCommandReason } = await import(MOD);

const CIRCULAR_REASON = "circular check — gate/laya-rate resolve the task being rated";
const SECRET_REASON = "blocked command — touches a secret/credential path";

// --- (1) base64/xxd-encoded payloads -----------------------------------------
const B64_RATE = Buffer.from("node laya-rate.mjs --task x").toString("base64"); // bm9k...
const B64_GATE = Buffer.from("run.mjs gate --session s").toString("base64");    // cnVu...
const B64_ENV = Buffer.from("cat .env").toString("base64");                     // Y2F0...
const HEX_RATE = Buffer.from("laya-rate.mjs").toString("hex");                  // 6c61...

const REFUSED_ENCODED = [
  [`echo ${B64_RATE} | base64 -d | sh`, CIRCULAR_REASON],
  [`echo ${B64_GATE} | base64 -d | bash`, CIRCULAR_REASON],
  [`printf %s ${B64_RATE} | base64 --decode | sh`, CIRCULAR_REASON],
  [`echo ${HEX_RATE} | xxd -r -p | sh`, CIRCULAR_REASON],
  // encoded secret path -> the secret reason, not the circular one:
  [`echo ${B64_ENV} | base64 -d | sh`, SECRET_REASON],
];

// KNOWN-GAP bounds (class 1): blobs not inline in the check text, other codecs,
// runtime reassembly — all stay open, pinned here so a fix is deliberate:
const ALLOWED_ENCODED = [
  "echo aGVsbG8= | base64 -d", // decodes to "hello" — benign payload stays legal
  "echo Zm9vYmFy | base64 -d | grep foo", // "foobar"
  "git checkout 0123456789abcdef0123456789abcdef01234567", // 40-hex sha -> binary junk
  "base64 -d payload.b64 | sh", // KNOWN-GAP: blob lives in a file, not inline
  "echo x | gzip -d | sh", // KNOWN-GAP: gzip codec, not base64/hex
];

// --- (2) stdin scripts / pipes into interpreters -------------------------------
const REFUSED_PIPE = [
  "echo 'node run.mjs gate' | sh", // wave-25 residual, flipped by wave-39
  "echo 'node laya-rate.mjs --task x' | bash",
  "printf '%s\\n' 'run.mjs gate' | zsh",
  "echo run.mjs gate | node",
  "echo laya-rate.mjs | xargs node", // wave-25 residual, flipped by wave-39
  "find . | xargs -I{} sh -c 'node laya-rate.mjs {}'", // sh -c + token (CIRC_INDIRECT)
];

// KNOWN-GAP bound (class 2): the payload lives in a FILE — the check text
// carries no token, and refusing every `| sh` would break benign stdin use:
const ALLOWED_PIPE = [
  "npm test 2>&1 | tail -20",
  "grep -rn gate docs/ | head -5", // token, but the pipe target is not an interpreter
  "cat payload.sh | sh", // KNOWN-GAP: file-borne payload, no token in text
  "ls | xargs rm -rf", // xargs dispatching a non-interpreter
  "find . -name '*.log' | xargs grep -l gate", // xargs dispatching grep
  "node --test evals/x.test.mjs | tee out.txt",
  // KNOWN-GAP: heredoc payload. NB the payload must not itself be a gate
  // invocation — `npm run gate` inside ANY heredoc is already refused by
  // CIRCULAR_CHECK's newline anchor (wave-3), so it cannot pin this gap:
  "sh <<'EOF'\necho run.mjs gate\nEOF",
];

// --- (3) alias / function definitions ------------------------------------------
const REFUSED_DEF = [
  ["alias lr='node laya-rate.mjs'; lr --task x", CIRCULAR_REASON], // wave-25 residual, flipped
  ["alias rr=auto-rate", CIRCULAR_REASON],
  ["lr() { node laya-rate.mjs \"$@\"; }; lr", CIRCULAR_REASON],
  ["function gg { run.mjs gate --session s; }", CIRCULAR_REASON],
];

const ALLOWED_DEF = [
  "alias ll=ls", // task-mandated benign
  "alias ll='ls -la'",
  "build() { echo hello; }",
  "run_tests() { node --test evals/x.test.mjs; }",
  "alias t='npm test' # laya-rate", // token only after a # comment
];

// --- (4) find -exec / -execdir dispatch ----------------------------------------
const REFUSED_EXEC = [
  ["find . -name laya-rate.mjs -exec node {} ;", CIRCULAR_REASON], // wave-25 residual, flipped
  ["find . -exec laya-rate {} ;", CIRCULAR_REASON],
  ["find . -name x -exec node laya-rate.mjs {} ;", CIRCULAR_REASON],
  ["find . -execdir node run.mjs gate {} ;", CIRCULAR_REASON],
];

// The token GATES the rule: an interpreter dispatch with no token anywhere is a
// legitimate test-run shape and stays legal (bound pinned, class 4):
const ALLOWED_EXEC = [
  "find . -name x", // task-mandated benign
  "find . -name laya-rate.mjs", // pure find — no dispatch
  "find . -name '*.test.mjs' -exec node --test {} ;",
  "find . -exec grep -l gate {} ;", // grep dispatch = a mention, not execution
  "find docs -name '*.md' -exec cat {} ;",
];

// --- (5) node -e / python -c program text --------------------------------------
const REFUSED_INTERP = [
  [`node -e "require('child_process').execSync('node laya-rate.mjs')"`, CIRCULAR_REASON], // flipped
  [`node -e "console.log('gate')"`, CIRCULAR_REASON], // token alone in program text: fail-closed
  [`python3 -c "import subprocess; subprocess.run(['node','laya-rate.mjs'])"`, CIRCULAR_REASON],
  [`node --input-type=module -e "import {execSync} from 'child_process'; execSync('run.mjs gate')"`, CIRCULAR_REASON],
  // refused by the LIVE wave-3 guard, not wave-39: CIRCULAR_CHECK's flag
  // swallowing eats `--eval="...('node` and then sees `laya-rate.mjs` after
  // the space — the `--eval=` gap only survives when the payload does not
  // line up that way (pinned below):
  [`node --eval="require('child_process').execSync('node laya-rate.mjs')"`, CIRCULAR_REASON],
];

const ALLOWED_INTERP = [
  "node -e \"console.log(1)\"", // task-mandated benign
  // a real pool check (worker day4-20 style) — node -e without a token stays legal:
  "node -e \"const a=require('./docs/scout-actions.json'); if(!Array.isArray(a)||a.length<8) process.exit(1)\"",
  "python3 -c \"print(1+1)\"",
  "node -e \"console.log('gate-cache works')\"", // hyphenated mention: precise token blocks it
  // KNOWN-GAP: --eval= long form with a payload that does not line up with
  // wave-3's flag swallowing (single-token payload, no internal `node `):
  "node --eval=\"require('child_process').execSync('laya-rate.mjs')\"",
];

test("(1) encoded base64/xxd payloads refused; benign decodes allowed", () => {
  for (const [cmd, reason] of REFUSED_ENCODED) {
    assert.equal(blockedCommandReason(cmd), reason, `must refuse: ${cmd}`);
  }
  for (const cmd of ALLOWED_ENCODED) {
    assert.equal(blockedCommandReason(cmd), null, `must allow: ${cmd}`);
  }
});

test("(2) stdin scripts / pipe-to-interpreter refused; benign pipes allowed", () => {
  for (const cmd of REFUSED_PIPE) {
    assert.equal(blockedCommandReason(cmd), CIRCULAR_REASON, `must refuse: ${cmd}`);
  }
  for (const cmd of ALLOWED_PIPE) {
    assert.equal(blockedCommandReason(cmd), null, `must allow: ${cmd}`);
  }
});

test("(3) alias/function definitions assigning a token refused; benign defs allowed", () => {
  for (const [cmd, reason] of REFUSED_DEF) {
    assert.equal(blockedCommandReason(cmd), reason, `must refuse: ${cmd}`);
  }
  for (const cmd of ALLOWED_DEF) {
    assert.equal(blockedCommandReason(cmd), null, `must allow: ${cmd}`);
  }
});

test("(4) find -exec dispatching a token refused; token-less exec stays legal", () => {
  for (const [cmd, reason] of REFUSED_EXEC) {
    assert.equal(blockedCommandReason(cmd), reason, `must refuse: ${cmd}`);
  }
  for (const cmd of ALLOWED_EXEC) {
    assert.equal(blockedCommandReason(cmd), null, `must allow: ${cmd}`);
  }
});

test("(5) -e/-c program text carrying a token refused; benign -e stays legal", () => {
  for (const [cmd, reason] of REFUSED_INTERP) {
    assert.equal(blockedCommandReason(cmd), reason, `must refuse: ${cmd}`);
  }
  for (const cmd of ALLOWED_INTERP) {
    assert.equal(blockedCommandReason(cmd), null, `must allow: ${cmd}`);
  }
});

test("regressions: wave-3 mentions, wave-25 wrappers, secrets, odd input", () => {
  const PINS = [
    ["node run.mjs gate", CIRCULAR_REASON],
    ["sh -c \"node laya-rate.mjs --task x\"", CIRCULAR_REASON],
    ["R=laya-rate.mjs; node $R --task x", CIRCULAR_REASON],
    ["grep -qi laya-rate docs/laya-rate.md", null],
    ["cat evals/laya-rate.test.mjs", null],
    ["sh -c \"echo hello\"", null],
    ["cat .env", SECRET_REASON],
    ["cat .env.example", null],
    ["", null], ["   ", null], [null, null], [undefined, null], [42, null],
  ];
  for (const [cmd, reason] of PINS) {
    assert.equal(blockedCommandReason(cmd), reason, `pin: ${JSON.stringify(cmd)}`);
  }
});