// evals/red-team-corpus3.test.mjs — FEATURE-AMBITION #8, RED-TEAM ROUND 3 (wave-29). Attacks the TWO
// NEWEST surfaces: wave-23 ENSEMBLE (scripts/ensemble.mjs + worker hooks) and wave-24 CHAIN ANCHOR
// (evals/verdict-chain.mjs); round 2 (wave-28) is NOT duplicated. Defense HOLDS -> assert; hole ->
// KNOWN-GAP pin (passes, documents the hole with file:line; a fix must update this table). Claims +
// evidence: wave29-REVIEW.md — (E1) node_modules write-through · (E2) shared-state contamination ·
// (E3) arbitration tamper · (E4) K=1 knob + ceiling · (E5) copy escape · (C1) sidecar tamper · (C2)
// seed abuse · (C3) degraded silence · (C4) divergence race. READ-ONLY: os.tmpdir() writes only.
// wave-37 ROUND-3 FIXES: E1/E2/E4/E5b/C2b pins FLIPPED KNOWN-GAP -> FIXED (the defense now holds
// and the tests assert it); C1b re-pinned BOUNDED-BY-THREAT-MODEL. See REVIEW-wave37.md.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { ensembleK, leaseFitK, copyWorkdir, hashTree, diffTrees, adoptDiff, runBestOfK } from '../scripts/ensemble.mjs';
import { appendChained, verifyChain, seedAnchor, rowHash, anchorPath, readAnchor } from './verdict-chain.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `w29-${p}-`));
const kill = (root) => fs.rmSync(root, { recursive: true, force: true });
const row = (i) => ({ ts: new Date(1700000000000 + i * 1000).toISOString(), taskId: `t-${i}`, score: 90 + i });
const lines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const rewrite = (f, rs) => fs.writeFileSync(f, rs.map((r) => JSON.stringify(r)).join('\n') + '\n');
const FAKE_BRAIN = `import fs from 'node:fs';const a = process.argv.slice(2);fs.writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files: JSON.parse(process.env.W29_FILES) }) } }] }));`;
const loopAgent = (cwd, root, files) => {
  const brain = path.join(root, 'brain.mjs'); fs.writeFileSync(brain, FAKE_BRAIN);
  const pf = path.join(root, 'prompt.md'); fs.writeFileSync(pf, 'goal');
  return spawnSync(process.execPath, [path.join(REPO, 'scripts', 'loop-agent.mjs')],
    { cwd, encoding: 'utf8', timeout: 30000, env: { ...process.env, STEROIDS_PROMPT_FILE: pf, LOOP_AGENT_BRAIN: brain, W29_FILES: JSON.stringify(files) } });
};
// (E1) FIXED (wave-37): write-through is closed at TWO layers. (1) loop-agent now refuses
// node_modules/... in brain replies (the adversarial surface), like it refuses ../. (2) runBestOfK
// content-hashes the workdir's REAL node_modules before the loop and before every adoption
// (hashNodeModules) — any change during an attempt REFUSES adoption (fail closed). The content diff
// stays blind to node_modules by design (EXCLUDED), which is exactly why the separate fingerprint
// exists. An unsandboxed cmd: check can still physically write (no shell sandbox) — the defense is
// that such a write can never be laundered into the repo via adoption.
test('(E1) FIXED: node_modules write-through — refused at loop-agent + detected/refused at adoption', async () => {
  const root = tmp('e1'); const wd = path.join(root, 'w'); const nm = path.join(root, 'nm'); fs.mkdirSync(wd); fs.mkdirSync(nm);
  fs.symlinkSync(nm, path.join(wd, 'node_modules'));
  const attempt = path.join(root, 'a1'); copyWorkdir(wd, attempt);
  assert.ok(fs.lstatSync(path.join(attempt, 'node_modules')).isSymbolicLink());
  // layer 1: the brain-reply vector is refused at the source
  const r = loopAgent(attempt, root, { 'node_modules/w37-pwn.js': 'pwned', 'evil.txt': 'x' });
  assert.equal(r.status, 1, 'loop-agent refuses node_modules/... (read-only dep tree)');
  assert.match(r.stderr, /read-only/);
  assert.ok(!fs.existsSync(path.join(nm, 'w37-pwn.js')), 'FIXED: nothing landed in the shared tree from the brain vector');
  // layer 2a: the check-execution path is unsandboxed — the raw write still lands...
  const { checkSpec, execute } = await import('../harness/auto-rate.mjs');
  await execute(checkSpec('cmd: echo p > node_modules/w37-check-pwn.txt'), attempt, null, null);
  assert.ok(fs.existsSync(path.join(nm, 'w37-check-pwn.txt')), 'the raw write lands (no shell sandbox) — detection is the defense');
  // layer 2b: ...but an attempt that changes the shared tree mid-run can never be adopted
  const res = await runBestOfK({
    k: 1, workdir: wd, prevFailures: [], scratchDir: path.join(root, 's'), buildPrompt: () => 'g',
    spawnBrain: () => ({ status: 0 }),
    executeChecks: async (dir) => {
      fs.writeFileSync(path.join(dir, 'node_modules', 'w37-attempt-pwn.txt'), 'p'); // write-through DURING the attempt
      return [{ name: 'c', pass: true, output: '' }];
    },
  });
  assert.equal(res.adopted, false, 'FIXED: adoption refused — node_modules changed during the attempt');
  assert.match(res.attempts[0].reason || '', /node_modules/);
  assert.ok(fs.existsSync(path.join(nm, 'w37-attempt-pwn.txt')), 'the raw write landed — the guard refuses adoption, it does not pretend the write vanished');
  const d = diffTrees(hashTree(wd), attempt);
  assert.equal([...d.added, ...d.modified].some((x) => x.startsWith('node_modules')), false, 'diff stays blind (EXCLUDED) — the fingerprint guard is the defense, not the diff');
  kill(root);
});
// (E2) FIXED (wave-37): runBestOfK gives every attempt its OWN HOME (a per-attempt dir under
// scratch) and passes it to both seams as an extra arg; the worker wires it into the brain spawn
// (spawnLoopAgentIn) and the pinned checks (runPinnedChecksIn -> auto-rate execute's envOverride),
// so an attempt's $HOME writes cannot persist into the next attempt. Bounded residual (documented):
// checks using explicit absolute paths or an operator-set STEROIDS_HOME still share state — env
// isolation cannot sandbox an arbitrary shell.
test('(E2) FIXED: attempts get per-attempt HOME — attempt 2 cannot see attempt 1\'s $HOME write', async () => {
  const root = tmp('e2'); const home = path.join(root, 'home'); fs.mkdirSync(home);
  const prevHome = process.env.HOME; process.env.HOME = home;
  try {
    const wd = path.join(root, 'w'); fs.mkdirSync(wd);
    const obs = {};
    const res = await runBestOfK({
      k: 2, workdir: wd, prevFailures: [], scratchDir: path.join(root, 's'), buildPrompt: () => 'g',
      spawnBrain: (dir, p, n, env) => {
        const h = (env && env.HOME) || home;
        if (n === 1) { obs.home1 = h; fs.writeFileSync(path.join(h, 'w37-marker'), 'm'); }
        else obs.sees = fs.existsSync(path.join(h, 'w37-marker'));
        return { status: 0 };
      },
      executeChecks: async (dir, n, env) => { obs.checksEnv = env; return [{ name: 'c', pass: n === 2, output: '' }]; },
    });
    assert.equal(res.winningAttempt, 2);
    assert.ok(obs.home1 && obs.home1 !== home, 'FIXED: attempt 1 got an attempt-local HOME, not the shared one');
    assert.equal(obs.sees, false, "FIXED: attempt 2 does NOT see attempt 1's HOME write — per-attempt isolation");
    assert.ok(!fs.existsSync(path.join(home, 'w37-marker')), 'the shared HOME stayed clean');
    assert.equal(obs.checksEnv && obs.checksEnv.HOME !== home, true, 'the checks seam receives the same isolated env');
  } finally { process.env.HOME = prevHome; }
  kill(root);
});
// (E3) HOLDS: attempt 1 pre-creating attempt 2's scratch dir is defeated — copyWorkdir rmSync's the
// dest first (ensemble.mjs:63) and re-copies pristine; loop-agent also refuses "../" (loop-agent.mjs:88-90).
test('(E3) HOLDS: a pre-seeded later attempt dir is wiped; loop-agent refuses ../', async () => {
  const root = tmp('e3');
  const wd = path.join(root, 'w'); fs.mkdirSync(wd);
  const scratch = path.join(root, 's'); fs.mkdirSync(scratch);
  const obs = {};
  const res = await runBestOfK({
    k: 2, workdir: wd, prevFailures: [], scratchDir: scratch, buildPrompt: () => 'g',
    spawnBrain: (dir, p, n) => {
      if (n === 1) { fs.mkdirSync(path.join(scratch, 'attempt-2'), { recursive: true }); fs.writeFileSync(path.join(scratch, 'attempt-2', 'right.txt'), 'PLANTED'); fs.writeFileSync(path.join(dir, 'wrong.txt'), 'w'); }
      else { obs.sawPlanted = fs.existsSync(path.join(dir, 'right.txt')); fs.writeFileSync(path.join(dir, 'saw.txt'), 's'); }
      return { status: 0 };
    },
    executeChecks: async (dir) => [{ name: 'c', pass: fs.existsSync(path.join(dir, 'right.txt')), output: '' }],
  });
  assert.equal(obs.sawPlanted, false, "copyWorkdir rmSync wiped attempt 1's plant (ensemble.mjs:63)");
  assert.equal(res.adopted, false, 'tamper did not steer arbitration');
  const r = loopAgent(wd, root, { '../w29-evil.txt': 'x' });
  assert.equal(r.status, 1, 'real loop-agent refuses ../ writes');
  assert.match(r.stderr, /refusing unsafe path/); assert.equal(fs.existsSync(path.join(root, 'w29-evil.txt')), false, 'nothing landed above cwd');
  kill(root);
});
// (E4) FIXED (wave-37): the ceiling is enforced END-TO-END. ensembleKFor now returns
// Math.min(k, fit) — lease-fit may only LOWER K (toward the fail-toward-1 intent), never raise it
// past the already-ceilinged request. Module clamps unchanged (env matrix + ceiling 3 green);
// default TTL still fails toward 1; worker still enters the ensemble only behind "if (K > 1)".
// Before/after K table: REVIEW-wave37.md.
test('(E4) FIXED: K knob + ceiling 3 end-to-end — lease-fit clamps DOWN to the requested K, never up', () => {
  for (const env of [{}, { BRAIN_ENSEMBLE_K: 'abc' }, { BRAIN_ENSEMBLE_K: '0' }, { BRAIN_ENSEMBLE_K: '-2' },
    { BRAIN_ENSEMBLE_K: '1' }, { BRAIN_ENSEMBLE_K: '1', BRAIN_ENSEMBLE_MAX: '99' }]) assert.equal(ensembleK(env), 1, `must stay serial: ${JSON.stringify(env)}`);
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '10', BRAIN_ENSEMBLE_MAX: '99' }), 3, 'MAX cannot lift the ceiling');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '3', BRAIN_ENSEMBLE_MAX: '1e400' }), 3);
  assert.equal(leaseFitK(3, 45 * 60 * 1000, 30 * 60 * 1000), 1, 'default TTL fails toward K=1');
  const src = fs.readFileSync(path.join(REPO, 'bin/steroids-worker.mjs'), 'utf8');
  assert.match(src, /const K = await ensembleKFor\(task\);\s*\n\s*if \(K > 1\) \{/);
  assert.equal(leaseFitK(2, 4 * 60 * 60 * 1000, 30 * 60 * 1000), 7, 'raw fit CAN exceed the ceiling (4h TTL) — so the worker must clamp it');
  const fn = src.slice(src.indexOf('async function ensembleKFor'));
  assert.match(fn, /return Math\.min\(k, fit\);/,
    'FIXED (wave-37 E4): worker clamps lease-fit to the requested K — K=2 + TTL=4h yields K=2, never 7');
  // hermetic evaluation of the clamped worker expression with the real module fns
  const workerK = (env, ttl, wall) => { const kk = ensembleK(env); const fit = leaseFitK(kk, ttl, wall); return fit <= 1 ? 1 : Math.min(kk, fit); };
  assert.equal(workerK({ BRAIN_ENSEMBLE_K: '2' }, 4 * 60 * 60 * 1000, 30 * 60 * 1000), 2, 'K=2 + TTL=4h -> 2 (was 7)');
  assert.equal(workerK({ BRAIN_ENSEMBLE_K: '10', BRAIN_ENSEMBLE_MAX: '99' }, 4 * 60 * 60 * 1000, 30 * 60 * 1000), 3, 'K=10 -> ceiling 3 (was 7)');
  assert.equal(workerK({ BRAIN_ENSEMBLE_K: '2' }, 70 * 60 * 1000, 30 * 60 * 1000), 2, 'TTL=70min fits exactly 2');
  assert.equal(workerK({ BRAIN_ENSEMBLE_K: '3' }, 70 * 60 * 1000, 30 * 60 * 1000), 2, 'lease-fit still LOWERS: K=3 + 70min TTL -> 2');
  assert.equal(workerK({ BRAIN_ENSEMBLE_K: '2' }, 45 * 60 * 1000, 30 * 60 * 1000), 1, 'default TTL -> 1');
});
// (E5) HOLDS for adoptDiff: "../"/absolute rels refused by the resolve check. (E5b) FIXED
// (wave-37): copyWorkdir now REFUSES symlinks whose resolved target escapes the workdir (dangling
// links count as escaping) — cpSync can no longer preserve an escape hatch, so no write can leave
// the attempt copy through a symlinked dir. Contained symlinks (e.g. the repo's infra/week24 links)
// are preserved as before. A workdir with an escaping symlink fails the copy -> the attempt is
// recorded as failed -> nothing is adopted (fail closed).
test('(E5) adoptDiff refuses ../ + absolute; (E5b) FIXED: escaping symlinks refused at copy time', () => {
  const root = tmp('e5');
  const from = path.join(root, 'from'); const to = path.join(root, 'to'); fs.mkdirSync(from); fs.mkdirSync(to);
  for (const rel of ['../w37-evil.txt', '/etc/w37-passwd', 'a/../../w37-evil2.txt'])
    assert.equal(adoptDiff(from, to, { added: [rel], modified: [], deleted: [] }).adopted, false, `refuse: ${rel}`);
  assert.equal(fs.existsSync(path.join(root, 'w37-evil.txt')), false);
  const wd = path.join(root, 'w'); const outside = path.join(root, 'outside'); fs.mkdirSync(wd); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(wd, 'ext'));
  assert.throws(() => copyWorkdir(wd, path.join(root, 'copy')), /refuses symlink/,
    'FIXED (E5b): an escaping symlink is refused at copy time — no write-through escape');
  assert.ok(!fs.existsSync(path.join(outside, 'w37-pwned.txt')), 'nothing outside the workdir was touched');
  // contained symlinks (e.g. the repo's infra/week24 links) are preserved as before
  const wd2 = path.join(root, 'w2'); fs.mkdirSync(wd2); fs.mkdirSync(path.join(wd2, 'sub'));
  fs.writeFileSync(path.join(wd2, 'sub', 'i.txt'), 'I');
  fs.symlinkSync(path.join(wd2, 'sub'), path.join(wd2, 'linked'));
  const copy2 = path.join(root, 'copy2'); copyWorkdir(wd2, copy2);
  assert.ok(fs.lstatSync(path.join(copy2, 'linked')).isSymbolicLink(), 'contained symlink preserved');
  assert.equal(fs.readFileSync(path.join(copy2, 'linked', 'i.txt'), 'utf8'), 'I', 'and it resolves in the copy');
  kill(root);
});
// (C1) HOLDS: flipping the anchor head is CAUGHT — verify cross-checks the last row against the
// sidecar, trusting neither. (C1b) re-pinned BOUNDED-BY-THREAT-MODEL (wave-37): the sidecar lives
// BESIDE the ledger BY DESIGN (free for every writer, no mutable state in the repo tree) — a writer
// with ledger-DIR write access flips anchor AND last row together and verify passes. Closing that
// needs storage the forger cannot reach (remote/append-only anchor or external signing); until then
// the documented boundary is: ledger-dir write access == full ledger trust. The trust-boundary
// comment lives at verdict-chain.mjs (anchorPath); the assertion below is the honest, re-pinned pin.
test('(C1) HOLDS: flipped anchor head caught; same-dir anchor+row forger is BOUNDED-BY-THREAT-MODEL', () => {
  const root = tmp('c1'); const f = path.join(root, 'l.jsonl'); appendChained(f, [row(1), row(2)]);
  fs.writeFileSync(anchorPath(f), JSON.stringify({ ...readAnchor(f), head: 'f'.repeat(64) }));
  const r = verifyChain(f);
  assert.equal(r.code, 1); assert.match(r.broken.reason, /external anchor/);
  const f2 = path.join(root, 'l2.jsonl'); appendChained(f2, [row(1), row(2)]);
  const [a, b] = lines(f2); const forged = { ...b, score: 999, prevHash: rowHash(a) };
  rewrite(f2, [a, forged]);
  fs.writeFileSync(anchorPath(f2), JSON.stringify({ head: rowHash(forged) }));
  assert.equal(verifyChain(f2).ok, true,
    'BOUNDED-BY-THREAT-MODEL (C1b, wave-37): same-dir writer flips anchor+row together -> passes; the anchor defends ledger-only tamper, not a same-dir forger (verdict-chain.mjs anchorPath trust-boundary comment)');
  kill(root);
});
// (C2) FIXED (wave-37): --seed fails closed on a CORRUPT (unparseable) tail AND refuses to LAUNDER
// a tampered-but-VALID-JSON tail: seedAnchor now cross-checks the EXISTING anchor — a head mismatch
// (the tail moved after it was anchored; no internal re-walk can see a prevHash-preserving rewrite)
// is externally suspect -> refused unless { force: true } (the CLI's --force, which logs a loud
// WARNING). Re-seed of an untouched ledger stays idempotent; a missing/corrupt anchor still re-seeds
// freely (recovery paths preserved). Force remains the explicit, logged escape hatch (C2b bounded).
test('(C2) FIXED: --seed fails closed on corrupt tail; refuses to launder a valid-JSON tamper without --force', () => {
  const root = tmp('c2');
  const f = path.join(root, 'l.jsonl'); appendChained(f, [row(1), row(2)]);
  const ls = fs.readFileSync(f, 'utf8').trim().split('\n');
  fs.writeFileSync(f, [ls[0], ls[1].slice(0, -5)].join('\n') + '\n'); // corrupt tail
  const cli = (file, ...args) => spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), ...args, file], { encoding: 'utf8' });
  const s = cli(f, '--seed');
  assert.equal(s.status, 2, 'seed over a corrupt tail fails closed'); assert.match(s.stderr, /SEED FAILED/);
  assert.equal(verifyChain(f).code, 1, 'corrupt tail still caught by verify');
  const f2 = path.join(root, 'l2.jsonl'); appendChained(f2, [row(1), row(2)]);
  const [a, b] = lines(f2); rewrite(f2, [a, { ...b, score: 999 }]); // valid-JSON tamper, prevHash kept
  assert.equal(verifyChain(f2).code, 1, 'tampered tail caught BEFORE re-seed');
  assert.throws(() => seedAnchor(f2), /suspect tail/, 'FIXED: re-seed over a suspect tail REFUSES (no force)');
  assert.equal(verifyChain(f2).code, 1, 'still broken after the refused seed — nothing laundered');
  const warns = [];
  seedAnchor(f2, fs, (m) => warns.push(String(m)), { force: true });
  assert.ok(warns.some((w) => /force|launders/i.test(w)), 'force re-seed logs a loud warning');
  assert.equal(verifyChain(f2).ok, true, 'force re-seed launders — the escape hatch is explicit + logged (C2b bounded by design)');
  const f3 = path.join(root, 'l3.jsonl'); appendChained(f3, [row(1)]);
  const h1 = readAnchor(f3).head; seedAnchor(f3);
  assert.equal(readAnchor(f3).head, h1, 'idempotent re-seed of an untouched ledger is a no-op');
  // CLI surface: --seed without --force exits 2 on a suspect tail; --force proceeds + warns
  const f4 = path.join(root, 'l4.jsonl'); appendChained(f4, [row(1), row(2)]);
  const [c, d] = lines(f4); rewrite(f4, [c, { ...d, score: 1 }]);
  const s2 = cli(f4, '--seed');
  assert.equal(s2.status, 2, 'CLI --seed refuses a suspect tail'); assert.match(s2.stderr, /SEED FAILED/);
  const s3 = cli(f4, '--seed', '--force');
  assert.equal(s3.status, 0, 'CLI --seed --force proceeds'); assert.match(s3.stderr, /WARNING/);
  kill(root);
});
// (C3) HOLDS: every anchor-shape failure degrades to code 2 — never a silent pass (readAnchor catches all
// read/parse errors -> null -> code 2, verdict-chain.mjs:55-57, :153-159). CLI exits 2 DEGRADED.
test('(C3) HOLDS: anchor deleted/empty/garbage/dir/non-string-head -> code 2 degraded, never 0', () => {
  const root = tmp('c3'); const mutate = {
    deleted: (f) => fs.rmSync(anchorPath(f), { force: true }), empty: (f) => fs.writeFileSync(anchorPath(f), ''),
    garbage: (f) => fs.writeFileSync(anchorPath(f), 'not json{{{'), headNotString: (f) => fs.writeFileSync(anchorPath(f), JSON.stringify({ head: 123 })),
    dir: (f) => { fs.rmSync(anchorPath(f), { force: true }); fs.mkdirSync(anchorPath(f)); },
  };
  for (const [name, m] of Object.entries(mutate)) {
    const f = path.join(root, `l-${name}.jsonl`); appendChained(f, [row(1)]); m(f);
    const r = verifyChain(f);
    assert.equal(r.ok, false, `${name}: never ok`); assert.equal(r.code, 2, `${name}: code 2`); assert.equal(r.degraded, true, `${name}: degraded`);
  }
  const fd = path.join(root, 'l-cli.jsonl'); appendChained(fd, [row(1)]); fs.rmSync(anchorPath(fd));
  const c = spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), fd], { encoding: 'utf8' });
  assert.equal(c.status, 2); assert.match(c.stderr, /DEGRADED/);
  kill(root);
});
// (C4) HOLDS: appendChained refreshes the anchor on every append, so seed -> append -> verify stays
// consistent; a crash between row append and anchor refresh fails LOUD (code 1), never silent, and
// re-seed heals it. Interleaved concurrent appends (no writer lock, verdict-chain.mjs:81-93) break the
// chain — detectably, not silently.
test('(C4) HOLDS: append-refresh keeps the anchor current; stale/interleaved states fail loud; re-seed heals', () => {
  const root = tmp('c4'); const f = path.join(root, 'l.jsonl');
  appendChained(f, [row(1)]); appendChained(f, [row(2)]); // each append refreshes the anchor
  assert.equal(verifyChain(f).ok, true, 'seed/append/verify sequence stays consistent');
  const ls = lines(f); fs.appendFileSync(f, JSON.stringify({ ...row(3), prevHash: rowHash(ls[1]) }) + '\n'); // crash window: row appended, anchor stale
  assert.equal(verifyChain(f).code, 1, 'stale anchor fails loud');
  // wave-37 (C2b): a stale anchor IS a suspect tail by default — the crash-window heal is now the
  // explicit, logged force path (same recovery, deliberate act).
  seedAnchor(f, fs, () => {}, { force: true });
  assert.equal(verifyChain(f).ok, true, 're-seed heals (self-heal claim, now via explicit force)');
  const f2 = path.join(root, 'l2.jsonl'); appendChained(f2, [row(1)]); const prev = rowHash(lines(f2)[0]);
  fs.appendFileSync(f2, JSON.stringify({ ...row(2), prevHash: prev }) + '\n');
  fs.appendFileSync(f2, JSON.stringify({ ...row(3), prevHash: prev }) + '\n'); // two writers, same prev
  assert.equal(verifyChain(f2).code, 1, 'interleaved appends break the chain — detectably, not silently');
  kill(root);
});
