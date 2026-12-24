// done-contract.test.mjs — the "agent cannot say done until checks pass" layer.
// Zero dependencies. Every test runs in its own temp project with its own STEROIDS_HOME.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "run.mjs");
process.env.STEROIDS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-home-"));
// wave-46 (class A, eval hygiene): this mkdtemp used to leak one directory per
// npm-test run into /tmp (tens of thousands accumulated across runs). Remove
// it when the test process exits — mkdtemp names are unique, so the fixture
// tree is exactly this one directory.
process.on("exit", () => {
  try { fs.rmSync(process.env.STEROIDS_HOME, { recursive: true, force: true }); } catch { /* best-effort */ }
});
process.env.STEROIDS_DISABLE_BROWSER = "1"; // browser behaviour is covered separately, below

const { normalize, loadContract, lock, lockStatus, fingerprint, DEFAULT_LIMITS } = await import("../harness/done/contract.mjs");
const { verifyContract, renderFailure, decisiveLines, likelyCause, checkEnv } = await import("../harness/done/verify.mjs");
const { decideStop, toHookOutput } = await import("../harness/done/hook.mjs");
const { parseArgs, detectChecks } = await import("../harness/done/cli.mjs");

function project(files = {}, contract = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-proj-"));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  if (contract) fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify(contract, null, 2));
  return dir;
}
const cli = (cwd, ...args) => spawnSync(process.execPath, [RUN, "done", ...args], {
  cwd, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
});
const FAIL = (n = 3) => ({ goal: "g", checks: [{ id: "t", run: "exit 1" }], limits: { max_blocks: n } });

test("normalize: rejects empty/duplicate/unknown checks and clamps limits", () => {
  assert.equal(normalize({}).ok, false);
  assert.equal(normalize({ checks: [] }).ok, false);
  assert.match(normalize({ checks: [{ id: "a", run: "x" }, { id: "a", run: "y" }] }).errors.join(), /duplicate/);
  assert.match(normalize({ checks: [{ id: "a" }] }).errors.join(), /unknown type/);
  assert.match(normalize({ checks: [{ url: "ftp://x" }] }).errors.join(), /http/);
  const n = normalize({ checks: [{ run: "true" }], limits: { max_blocks: 9999 } });
  assert.equal(n.ok, true);
  assert.equal(n.contract.limits.max_blocks, 50);
  assert.equal(n.contract.checks[0].id, "check-1");
});

test("fingerprint ignores key order but not content", () => {
  assert.equal(fingerprint({ a: 1, b: [{ y: 1, x: 2 }] }), fingerprint({ b: [{ x: 2, y: 1 }], a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
});

test("command check: pass, fail, expected exit, output expectations, timeout", async () => {
  const dir = project();
  // wave-30: the pass-case default is a real command — a bare `true` is now a
  // refused no-op (see the no-op refusal test below), not a passing check.
  const c = (o) => ({ id: "c", type: "command", timeout_s: 5, run: "node -e \"process.exit(0)\"", ...o });
  const run = async (check) => (await verifyContract({ checks: [check] }, dir)).results[0];
  assert.equal((await run(c({}))).status, "pass");
  assert.equal((await run(c({ run: "exit 3" }))).status, "fail");
  assert.equal((await run(c({ run: "exit 3", expect: { exit: 3 } }))).status, "pass");
  assert.equal((await run(c({ run: "echo hello", expect: { stdout_contains: "hello" } }))).status, "pass");
  assert.match((await run(c({ run: "echo hello", expect: { stdout_contains: "nope" } }))).detail, /missing "nope"/);
  assert.match((await run(c({ run: "echo FATAL", expect: { stdout_not_contains: "FATAL" } }))).detail, /forbidden/);
  // wave-49 director call: standalone `sleep N` is a refused no-op (always succeeds —
  // REVIEW-wave49 §94 scope kept; "sleep 5 && curl ..." stays legal). Timeout fixture
  // re-pinned to a node hang — wave-30 precedent: fixtures re-pinned when behavior tightened.
  const slow = await run(c({ run: "node -e \"setTimeout(()=>{},2000)\"", timeout_s: 0.3 }));
  assert.equal(slow.status, "fail");
  assert.match(slow.detail, /timed out/);
});

test("verify: check env prepends ~/.local/bin so bare commands resolve in hook PATHs", async () => {
  // Claude Code's Stop hook can run with a PATH that lacks ~/.local/bin
  // (login shells add it; hook subprocesses often don't) — a bare
  // `claude --version` check then died 127 in the hook while passing in a
  // terminal. checkEnv() must put the real ~/.local/bin first, once.
  const dir = project();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-fakehome-"));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const exe = path.join(bin, "st-hello-check");
  fs.writeFileSync(exe, "#!/bin/sh\necho st-hello-ok\n");
  fs.chmodSync(exe, 0o755);
  const saveHome = process.env.HOME, savePath = process.env.PATH;
  try {
    process.env.HOME = home;
    process.env.PATH = "/usr/local/bin:/usr/bin:/bin";
    assert.equal(checkEnv().PATH.split(path.delimiter)[0], bin);
    process.env.PATH = `${bin}:/usr/bin`;
    assert.equal(checkEnv().PATH.split(path.delimiter).filter((p) => p === bin).length, 1, "no duplicate entries");
    process.env.PATH = "/usr/local/bin:/usr/bin:/bin";
    const r = (await verifyContract({ checks: [{ id: "c", type: "command", timeout_s: 5, run: "st-hello-check", expect: { stdout_contains: "st-hello-ok" } }] }, dir)).results[0];
    assert.equal(r.status, "pass", `bare command in ~/.local/bin must resolve (got: ${r.detail})`);
  } finally {
    if (saveHome === undefined) delete process.env.HOME; else process.env.HOME = saveHome;
    if (savePath === undefined) delete process.env.PATH; else process.env.PATH = savePath;
  }
});

test("verify: no-op command checks are refused before they run; real checks pass clean", async () => {
  // wave-30 (red-team (a) FIXED): a command that always succeeds no matter what
  // the agent did is REFUSED at the check-spec level — it never runs, never
  // passes, and carries the reason. The old warn-only behaviour is gone.
  const dir = project();
  const run = async (check) => (await verifyContract({ checks: [check] }, dir)).results[0];
  const trivial = await run({ id: "t", type: "command", timeout_s: 5, run: "true" });
  assert.equal(trivial.status, "fail");
  assert.match(trivial.detail, /no-op check/i);
  assert.equal(trivial.ms, 0, "refused before running");
  const real = await run({ id: "r", type: "command", timeout_s: 5, run: "node -e \"process.exit(0)\"" });
  assert.equal(real.status, "pass");
  assert.equal(real.warning, undefined);
  const echoed = await run({ id: "e", type: "command", timeout_s: 5, run: "echo hello", expect: { stdout_contains: "hello" } });
  assert.equal(echoed.status, "pass");
  assert.equal(echoed.warning, undefined, "echo with an output expectation is an assertion, not a no-op");
  // The warn layer still covers the residual weak shapes that are not refused.
  const weak = await run({ id: "w", type: "command", timeout_s: 5, run: "echo hi > weak.txt" });
  assert.equal(weak.status, "pass");
  assert.match(weak.warning || "", /weak check/i);
  const { renderSummary } = await import("../harness/done/verify.mjs");
  const report = await verifyContract({ checks: [{ id: "t", type: "command", timeout_s: 5, run: "true" }] }, dir);
  assert.match(renderSummary(report), /no-op check/i);
});

test("verify: retry re-runs failing checks with attempts recorded; normalize validates retry", async () => {
  const dir = project();
  // Counter-file flaky command: fails first run, passes after. Written as a
  // script file so quoting stays simple across shells.
  fs.writeFileSync(path.join(dir, "flaky.mjs"), "import fs from 'node:fs'; let n = 0; try { n = +fs.readFileSync('count.txt', 'utf8'); } catch {} fs.writeFileSync('count.txt', String(n + 1)); process.exit(n >= 1 ? 0 : 1);\n");
  const run = async (check) => (await verifyContract({ checks: [check] }, dir)).results[0];
  const noRetry = await run({ id: "f", type: "command", timeout_s: 5, run: "node flaky.mjs" });
  assert.equal(noRetry.status, "fail", "without retry the flaky check fails");
  assert.equal(noRetry.retries, undefined);
  fs.rmSync(path.join(dir, "count.txt"), { force: true });
  const retried = await run({ id: "f", type: "command", timeout_s: 5, run: "node flaky.mjs", retry: 2, retry_delay_ms: 10 });
  assert.equal(retried.status, "pass", "retry rides out the flake");
  assert.equal(retried.retries, 1);
  assert.match(retried.detail, /attempt 2 of 3/);
  assert.equal(normalize({ checks: [{ run: "x", retry: 9 }] }).ok, false, "retry > 5 rejected");
  assert.equal(normalize({ checks: [{ run: "x", retry: 2 }] }).ok, true);
});

test("CLI verify --only: partial recorded in ledger, never overwrites latest.json or passes the hook", async () => {
  const dir = project({}, { goal: "g", checks: [{ id: "good", run: "node -e \"process.exit(0)\"" }, { id: "bad", run: "exit 1" }], limits: { max_blocks: 3 } });
  const full = cli(dir, "verify");
  assert.equal(full.status, 1, full.stdout + full.stderr);
  const latestBefore = fs.readFileSync(path.join(dir, ".steroids", "evidence", "latest.json"), "utf8");
  const partial = cli(dir, "verify", "--only", "good");
  assert.equal(partial.status, 0, partial.stdout + partial.stderr);
  assert.match(partial.stdout, /DONE_PASS/, "partial run reports its own subset verdict");
  assert.equal(fs.readFileSync(path.join(dir, ".steroids", "evidence", "latest.json"), "utf8"), latestBefore,
    "partial must not overwrite the full latest.json");
  const ledger = fs.readFileSync(path.join(dir, ".steroids", "ledger.jsonl"), "utf8");
  assert.match(ledger, /"kind":"verify-partial"/);
  assert.match(ledger, /PARTIAL_DONE_PASS/);
  // The hook still runs the FULL contract: a partial pass does not let it stop.
  const stop = await decideStop({ root: dir, input: { session_id: "partial-test" } });
  assert.equal(stop.action, "block", "hook ignores partial passes and blocks on the full contract");
});

test("CLI status: ESCALATED names the failing checks, evidence time, and smallest human step (D12)", () => {
  const dir = project({}, { goal: "g", checks: [{ id: "t", run: "exit 1" }], limits: { max_blocks: 3 } });
  fs.mkdirSync(path.join(dir, ".steroids", "evidence"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids", "ESCALATED.md"), "# escalated\n");
  fs.writeFileSync(path.join(dir, ".steroids", "evidence", "latest.json"), JSON.stringify({
    verdict: "DONE_FAIL", startedAt: "2026-12-10T00:00:00.000Z",
    results: [{ id: "t", status: "fail", detail: "exited 1 (expected 0)" }, { id: "ok", status: "pass", detail: "exited 0" }],
  }));
  const r = cli(dir, "status");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ESCALATED/);
  assert.match(r.stdout, /still failing: t \(exited 1/);
  assert.match(r.stdout, /last verified: 2026-12-10T00:00:00\.000Z/);
  assert.match(r.stdout, /done verify/);
  assert.match(r.stdout, /done reset/);
});

test("command check: failure output tail reaches the agent, and ANSI colour is stripped", async () => {
  const dir = project();
  const r = (await verifyContract({ checks: [{ id: "c", type: "command", timeout_s: 5, run: "printf '\\033[31mBOOM\\033[0m\\n' >&2; exit 1" }] }, dir)).results[0];
  assert.equal(r.status, "fail");
  assert.equal(r.tail, "BOOM");
});

test("file check: exists / min_bytes / contains", async () => {
  const dir = project({ "out.txt": "hello world" });
  const run = async (o) => (await verifyContract({ checks: [{ id: "f", type: "file", path: "out.txt", ...o }] }, dir)).results[0].status;
  assert.equal(await run({}), "pass");
  assert.equal(await run({ path: "missing.txt" }), "fail");
  assert.equal(await run({ min_bytes: 100 }), "fail");
  assert.equal(await run({ contains: "world" }), "pass");
  assert.equal(await run({ contains: "mars" }), "fail");
});

test("web check with no browser is UNVERIFIABLE — never a pass, never a fail", async () => {
  const dir = project();
  const rep = await verifyContract({ checks: [{ id: "w", type: "web", url: "http://127.0.0.1:1", timeout_s: 5 }] }, dir);
  assert.equal(rep.verdict, "DONE_UNVERIFIABLE");
  assert.match(rep.results[0].detail, /playwright/);
});

test("verdict: a failure outranks an unverifiable check", async () => {
  const dir = project();
  const rep = await verifyContract({ checks: [{ id: "a", type: "command", run: "exit 1", timeout_s: 5 }, { id: "w", type: "web", url: "http://127.0.0.1:1", timeout_s: 5 }] }, dir);
  assert.equal(rep.verdict, "DONE_FAIL");
});

test("hook: no contract is a silent no-op", async () => {
  const d = await decideStop({ root: project(), input: { session_id: "s" } });
  assert.equal(d.action, "allow");
  assert.deepEqual(toHookOutput(d), {});
});

test("hook: invalid contract is allowed with a loud warning (it cannot be enforced)", async () => {
  const dir = project({ "steroids.contract.json": "{ not json" });
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "allow");
  assert.match(d.message, /NOT being enforced/);
});

test("hook: blocks on failure with the real reason, then passes once fixed, then resets", async () => {
  const dir = project({}, { goal: "make ok.txt", checks: [{ id: "has-file", type: "file", path: "ok.txt" }] });
  const d1 = await decideStop({ root: dir, input: { session_id: "s" }, verifyCmd: "VERIFY-ME" });
  assert.equal(d1.action, "block");
  assert.match(d1.reason, /NOT done/);
  assert.match(d1.reason, /ok\.txt does not exist/);
  assert.match(d1.reason, /VERIFY-ME/);
  assert.equal(toHookOutput(d1).decision, "block");
  fs.writeFileSync(path.join(dir, "ok.txt"), "x");
  const d2 = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d2.action, "allow");
  assert.equal(d2.verdict, "DONE_PASS");
  fs.rmSync(path.join(dir, "ok.txt"));
  const d3 = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.match(d3.reason, /attempt 1 of/, "a pass must reset the attempt counter");
});

test("hook: 3rd identical failure tells the agent to change approach", async () => {
  const dir = project({}, FAIL(8));
  const r = [];
  for (let i = 0; i < 3; i++) r.push((await decideStop({ root: dir, input: { session_id: "s" } })).reason);
  assert.doesNotMatch(r[1], /Do NOT retry the same fix/);
  assert.match(r[2], /Do NOT retry the same fix/);
});

test("hook: escalates after max_blocks instead of trapping the agent forever", async () => {
  const dir = project({}, FAIL(2));
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "allow");
  assert.equal(d.verdict, "ESCALATED");
  assert.match(d.message, /NOT verified/);
  const note = fs.readFileSync(path.join(dir, ".steroids", "ESCALATED.md"), "utf8");
  assert.match(note, /blocked 2 times/);
  // after escalation it keeps allowing (no re-trap) …
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "allow");
});

test("hook: sessions are independent", async () => {
  const dir = project({}, FAIL(1));
  assert.equal((await decideStop({ root: dir, input: { session_id: "a" } })).action, "block");
  assert.equal((await decideStop({ root: dir, input: { session_id: "b" } })).action, "block");
});

test("hook: deleting the state file does not reset the attempt counter (ledger is the floor)", async () => {
  const dir = project({}, FAIL(8));
  for (let i = 0; i < 2; i++) assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  fs.rmSync(path.join(dir, ".steroids", "state"), { recursive: true, force: true });
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "block");
  assert.match(d.reason, /attempt 3 of/, "the counter survives state-file deletion");
});

test("hook: a forged escalated flag in the state file is ignored without a ledger escalation", async () => {
  const dir = project({}, FAIL(8));
  fs.mkdirSync(path.join(dir, ".steroids", "state"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids", "state", "hook-s.json"), JSON.stringify({ blocks: 0, lastSig: null, repeats: 0, escalated: true }));
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "block", "state-file escalation alone must not disarm the hook");
});

test("hook: unverifiable allows the stop but says plainly it is not a pass", async () => {
  const dir = project({}, { checks: [{ id: "w", type: "web", url: "http://127.0.0.1:1" }] });
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "allow");
  assert.equal(d.verdict, "DONE_UNVERIFIABLE");
  assert.match(d.message, /NOT a pass/);
  assert.match(d.message, /NOT_VERIFIED/, "unverifiable must carry the NOT_VERIFIED token, never render as green");
});

test("tamper: weakening a locked contract blocks even though the weak contract passes", async () => {
  const dir = project({}, FAIL(3));
  const orig = loadContract(dir);
  lock(dir, orig.fingerprint, 3);
  assert.equal(lockStatus(dir, loadContract(dir).fingerprint), "locked");
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify({ checks: [{ id: "easy", run: "true" }], limits: { max_blocks: 1 } }));
  assert.equal(lockStatus(dir, loadContract(dir).fingerprint), "tampered");
  const d = await decideStop({ root: dir, input: { session_id: "s" } });
  assert.equal(d.action, "block");
  assert.equal(d.verdict, "DONE_TAMPERED");
  assert.match(d.reason, /changed after the human locked it/);
  // the tampered contract's own max_blocks:1 must NOT shorten the leash — the locked 3 applies
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).verdict, "ESCALATED");
});

test("tamper: restoring the contract unblocks", async () => {
  const dir = project({ "ok.txt": "x" }, { checks: [{ id: "f", type: "file", path: "ok.txt" }] });
  lock(dir, loadContract(dir).fingerprint, 8);
  const good = fs.readFileSync(path.join(dir, "steroids.contract.json"), "utf8");
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), '{"checks":[{"run":"true"}]}');
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).action, "block");
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), good);
  assert.equal((await decideStop({ root: dir, input: { session_id: "s" } })).verdict, "DONE_PASS");
});

test("CLI verify: exit codes 0 pass / 1 fail / 2 no contract / 3 unverifiable / 4 tampered", () => {
  assert.equal(cli(project(), "verify").status, 2);
  assert.equal(cli(project({}, { checks: [{ run: "node -e \"process.exit(0)\"" }] }), "verify").status, 0);
  assert.equal(cli(project({}, FAIL()), "verify").status, 1);
  const web = project({}, { checks: [{ id: "w", type: "web", url: "http://127.0.0.1:1" }] });
  assert.equal(cli(web, "verify").status, 3);
  const t = project({}, { checks: [{ run: "true" }] });
  lock(t, loadContract(t).fingerprint, 8);
  fs.writeFileSync(path.join(t, "steroids.contract.json"), '{"checks":[{"run":"true"},{"run":"true"}]}');
  assert.equal(cli(t, "verify").status, 4);
});

test("CLI verify --json is machine-readable", () => {
  const out = JSON.parse(cli(project({}, { checks: [{ id: "a", run: "node -e \"process.exit(0)\"" }] }), "verify", "--json").stdout);
  assert.equal(out.verdict, "DONE_PASS");
  assert.equal(out.results[0].id, "a");
});

test("CLI init: explicit checks, autodetect, refuses to overwrite, --lock", () => {
  const d = project();
  assert.equal(cli(d, "init", "--goal", "g", "--check", "npm test", "--check", "make x", "--lock").status, 0);
  const c = loadContract(d);
  assert.deepEqual(c.contract.checks.map((x) => x.id), ["npm-test", "make-x"]);
  assert.equal(lockStatus(d, c.fingerprint), "locked");
  assert.equal(cli(d, "init", "--check", "true").status, 2, "must not clobber an existing contract");
  const auto = project({ "package.json": JSON.stringify({ scripts: { test: "node t.js", build: "node b.js" } }) });
  assert.equal(cli(auto, "init").status, 0);
  assert.deepEqual(loadContract(auto).contract.checks.map((x) => x.run), ["npm test", "npm run build"]);
  assert.equal(cli(project(), "init").status, 2, "nothing to detect and nothing given is an error, not an empty contract");
});

test("detectChecks ignores npm's placeholder test script", () => {
  const d = project({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  assert.deepEqual(detectChecks(d), []);
});

test("CLI install: writes the Stop hook, is idempotent, preserves existing settings, refuses corrupt JSON", () => {
  const d = project();
  fs.mkdirSync(path.join(d, ".claude"));
  const f = path.join(d, ".claude", "settings.json");
  fs.writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
  assert.equal(cli(d, "install").status, 0);
  assert.equal(cli(d, "install").status, 0);
  const s = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(s.permissions, { allow: ["Bash(ls)"] });
  assert.equal(s.hooks.Stop.length, 2, "kept the user's own hook and added exactly one of ours");
  assert.match(s.hooks.Stop[1].hooks[0].command, /done hook$/);
  fs.writeFileSync(f, "{ broken");
  assert.equal(cli(d, "install").status, 2);
  assert.equal(fs.readFileSync(f, "utf8"), "{ broken", "never overwrite a settings file we could not parse");
});

test("CLI hook: speaks Claude Code's protocol over stdin/stdout, and fails open on garbage input", () => {
  const d = project({}, FAIL());
  const r = spawnSync(process.execPath, [RUN, "done", "hook"], { cwd: d, input: JSON.stringify({ session_id: "x", cwd: d }), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: "" } });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).decision, "block");
  const none = spawnSync(process.execPath, [RUN, "done", "hook"], { cwd: project(), input: "not json", encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: "" } });
  assert.equal(none.status, 0);
  assert.deepEqual(JSON.parse(none.stdout), {});
});

test("loop: re-runs a hook-less agent with the failure fed back until the contract passes", () => {
  const d = project({
    // fake agent: creates ok.txt only on its 2nd run, and only if it was shown the failure
    "agent.mjs": `import fs from "node:fs";
const n = Number(process.env.STEROIDS_ATTEMPT);
const prompt = fs.readFileSync(process.env.STEROIDS_PROMPT_FILE, "utf8");
if (n >= 2 && /ok\\.txt does not exist/.test(prompt)) fs.writeFileSync("ok.txt", "done");`,
    "task.md": "Create ok.txt",
  }, { goal: "ok.txt exists", checks: [{ id: "f", type: "file", path: "ok.txt" }] });
  const r = cli(d, "loop", "--agent", `${process.execPath} agent.mjs`, "--prompt-file", "task.md", "--max", "4");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DONE_PASS/);
  assert.match(r.stderr, /attempt 2\/4/);
  assert.doesNotMatch(r.stderr, /attempt 3\/4/);
});

test("loop: gives up honestly (exit 1) when the agent never fixes it", () => {
  const d = project({ "task.md": "x" }, { checks: [{ id: "f", type: "file", path: "never.txt" }] });
  const r = cli(d, "loop", "--agent", "true", "--prompt-file", "task.md", "--max", "2");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DONE_FAIL/);
});

test("parseArgs: repeated flags, booleans don't swallow the next token, -- passthrough", () => {
  const { flags, positional } = parseArgs(["--check", "a", "--check", "b", "--lock", "pos", "--goal=x y", "--", "--raw"]);
  assert.deepEqual(flags.check, ["a", "b"]);
  assert.deepEqual(flags.lock, [true]);
  assert.deepEqual(flags.goal, ["x y"]);
  assert.deepEqual(positional, ["pos", "--raw"]);
});

// ── real browser: only runs where a browser driver exists (skipped, not faked, elsewhere) ──
const hasBrowser = (() => {
  const r = spawnSync(process.execPath, ["-e", "require('playwright')"], { env: { ...process.env, STEROIDS_DISABLE_BROWSER: "" } });
  return r.status === 0;
})();

test("web check (real browser): blank page fails with a screenshot, real page passes", { skip: !hasBrowser && "playwright not installed" }, async () => {
  delete process.env.STEROIDS_DISABLE_BROWSER;
  try {
    const dir = project({
      "page.html": "<html><body></body></html>",
      "server.js": "require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end(require('fs').readFileSync('page.html','utf8'))}).listen(4391,'127.0.0.1')",
    });
    const check = { id: "w", type: "web", url: "http://127.0.0.1:4391", start: "node server.js", timeout_s: 30, assert: { text_contains: "Checkout" } };
    const bad = (await verifyContract({ checks: [check] }, dir)).results[0];
    assert.equal(bad.status, "fail");
    assert.match(bad.detail, /blank page/);
    assert.ok(bad.evidence && fs.existsSync(path.join(dir, bad.evidence.file)), "a screenshot was captured");
    assert.match(bad.evidence.sha256, /^[0-9a-f]{64}$/);
    fs.writeFileSync(path.join(dir, "page.html"), "<html><body><h1>Checkout</h1></body></html>");
    const good = (await verifyContract({ checks: [check] }, dir)).results[0];
    assert.equal(good.status, "pass", good.detail);
    assert.ok(good.evidence.bytes > 500);
  } finally { process.env.STEROIDS_DISABLE_BROWSER = "1"; }
});

test("hook: a LOCKED project fails closed when the contract is deleted, corrupted, or schema-broken", async () => {
  const base = () => ({ goal: "g", checks: [{ id: "t", run: "exit 1" }], limits: { max_blocks: 8 } });
  const lockedProj = (mutate) => { const d = project({}, base()); lock(d, loadContract(d).fingerprint, 8); mutate(d); return d; };
  const gone = lockedProj((d) => fs.rmSync(path.join(d, "steroids.contract.json")));
  const d1 = await decideStop({ root: gone, input: { session_id: "s" } });
  assert.equal(d1.action, "block", "a locked project must not become unenforced because the file vanished");
  assert.equal(d1.verdict, "DONE_TAMPERED");
  const bad = lockedProj((d) => fs.writeFileSync(path.join(d, "steroids.contract.json"), "{ not json"));
  assert.equal((await decideStop({ root: bad, input: { session_id: "s" } })).action, "block");
  const schema = lockedProj((d) => fs.writeFileSync(path.join(d, "steroids.contract.json"), JSON.stringify({ checks: "x" })));
  assert.equal((await decideStop({ root: schema, input: { session_id: "s" } })).action, "block");
  // unlocked drafting behaviour is unchanged: invalid = loud allow, never a trap
  const draft = project({ "steroids.contract.json": "{ not json" });
  const d4 = await decideStop({ root: draft, input: { session_id: "s" } });
  assert.equal(d4.action, "allow");
  assert.match(d4.message, /NOT being enforced/);
});

test("loop: refuses a tampered locked contract (exit 4) instead of enforcing the weakened version", () => {
  const d = project({ "task.md": "x" }, { checks: [{ id: "t", run: "exit 1" }], limits: { max_blocks: 2 } });
  lock(d, loadContract(d).fingerprint, 2);
  fs.writeFileSync(path.join(d, "steroids.contract.json"), JSON.stringify({ checks: [{ run: "true" }] }));
  const r = cli(d, "loop", "--agent", "true", "--prompt-file", "task.md", "--max", "2");
  assert.equal(r.status, 4);
  assert.match(r.stderr, /DONE_TAMPERED/);
});

test("normalize: http and json check types validate their required fields", () => {
  const errs = (checks) => normalize({ checks }).errors.join(" | ");
  assert.match(errs([{ id: "h", type: "http" }]), /url/);
  assert.match(errs([{ id: "h", type: "http", url: "ftp://x" }]), /http/);
  assert.match(errs([{ id: "j", type: "json" }]), /run/);
  assert.match(errs([{ id: "j", type: "json", run: "x" }]), /expect\.path/);
  assert.match(errs([{ id: "j", type: "json", run: "x", expect: { path: "a" } }]), /equals\/exists/);
  assert.match(errs([{ id: "c", type: "command", run: "x", expect: { path: "a" } }]), /type "json"/);
  const inferred = normalize({ checks: [{ id: "j", run: "x", expect: { path: "a.b[0]", equals: 1 } }] });
  assert.equal(inferred.ok, true);
  assert.equal(inferred.contract.checks[0].type, "json", "run + expect.path infers json");
  assert.equal(normalize({ checks: [{ id: "c", run: "x", expect: { stdout_contains: "ok" } }] }).contract.checks[0].type, "command", "command expectations stay command");
});

test("http check: status/body/headers with its own server, no browser needed", async () => {
  const dir = project({
    "server.js": `require('http').createServer((q, r) => {
      if (q.url === '/api') { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true })); }
      else { r.setHeader('content-type', 'text/html'); r.end('<html>hello</html>'); }
    }).listen(4392, '127.0.0.1')`,
  });
  const mk = (o) => ({ id: "h", type: "http", url: "http://127.0.0.1:4392/api", start: "node server.js", ready_timeout_s: 15, timeout_s: 10, ...o });
  const run = async (o) => (await verifyContract({ checks: [mk(o)] }, dir)).results[0];
  const good = await run({ assert: { status: 200, body_contains: '"ok"', header_equals: { "content-type": "application/json" } } });
  assert.equal(good.status, "pass", good.detail);
  assert.equal(good.evidence.http_status, 200);
  assert.ok(good.evidence.bytes > 0);
  assert.match((await run({ assert: { status: 201 } })).detail, /expected 201/);
  assert.match((await run({ assert: { body_contains: "nope" } })).detail, /missing "nope"/);
  assert.match((await run({ assert: { header_equals: { "content-type": "text/plain" } } })).detail, /content-type is "application\/json/);
  const down = await run({ url: "http://127.0.0.1:1/api", start: "", ready_timeout_s: 2 });
  assert.equal(down.status, "fail");
  assert.match(down.detail, /not reachable/);
});

test("json check: path assertions over a command's JSON output", async () => {
  const dir = project({
    "emit.js": `console.log(JSON.stringify({ summary: { passed: 21, total: 22 }, results: [{ id: "a", status: "PASS" }], tags: ["x"] }))`,
  });
  const run = async (o) => (await verifyContract({ checks: [{ id: "j", type: "json", timeout_s: 10, run: "node emit.js", ...o }] }, dir)).results[0];
  assert.equal((await run({ expect: { path: "summary.passed", equals: 21 } })).status, "pass");
  assert.equal((await run({ expect: { path: "results[0].status", equals: "PASS" } })).status, "pass");
  assert.equal((await run({ expect: { path: "tags", contains: "x" } })).status, "pass");
  assert.equal((await run({ expect: { path: "results[0]", exists: true } })).status, "pass");
  assert.match((await run({ expect: { path: "summary.passed", gte: 21 } })).detail, /"summary\.passed" = 21/);
  assert.match((await run({ expect: { path: "summary.passed", gt: 21 } })).detail, /expected > 21/);
  assert.match((await run({ expect: { path: "summary.passed", equals: 99 } })).detail, /is 21 \(expected 99\)/);
  assert.match((await run({ expect: { path: "nope.deep", exists: true } })).detail, /is missing/);
  const bad = await run({ run: "echo not-json", expect: { path: "a", exists: true } });
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /not valid JSON/);
});

test("CLI init: presets expand their conditions against the real project", async () => {
  const { expandPreset } = await import("../harness/done/presets.mjs");
  const d = project({ "package.json": JSON.stringify({ scripts: { test: "node t.js", lint: "node l.js" } }) });
  assert.equal(cli(d, "init", "--preset", "node").status, 0);
  const c = loadContract(d);
  assert.deepEqual(c.contract.checks.map((x) => x.id), ["npm-run-lint", "npm-test"], "build is skipped: no build script");
  assert.match(c.contract.goal, /Node app/);
  const web = project({
    "package.json": JSON.stringify({ scripts: { build: "next build", start: "next start" } }),
    "next.config.mjs": "export default {}",
  });
  assert.equal(cli(web, "init", "--preset", "nextjs").status, 0);
  const nc = loadContract(web).contract.checks;
  assert.equal(nc.filter((x) => x.type === "web").length, 1, "next.config.js/.mjs/.ts collapse to ONE web check");
  assert.equal(nc.find((x) => x.type === "web").start, "npm run start");
  assert.match((cli(project(), "init", "--preset", "nope").stderr || ""), /unknown preset "nope" \(available: node, nextjs, python-uv, rust\)/);
  assert.equal(cli(project(), "init", "--preset", "rust").status, 2, "a preset that matches nothing is an error, not an empty contract");
  assert.equal(cli(project({ "uv.lock": "" }), "init", "--preset", "python-uv").status, 0, "uv.lock alone → just the sync check");
  assert.equal(expandPreset("python-uv", project({ "uv.lock": "", tests: "" })).checks.length, 2, "uv.lock + tests → sync AND pytest");
  assert.equal(expandPreset("python-uv", project({ tests: "" })).checks[0].run, "python3 -m pytest -q", "no uv.lock → plain pytest");
});

test("explain: prints why the last block happened (ROADMAP D11)", () => {
  const explain = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "done", "explain.mjs");
  const runExplain = (ledgerPath, cwd) => spawnSync(process.execPath, [explain, ...(ledgerPath ? [ledgerPath] : [])], { cwd, encoding: "utf8" });
  const ledger = [
    { ts: "2026-12-09T10:00:00.000Z", kind: "verify", verdict: "DONE_FAIL", failing: ["npm-run-ci"] },
    { ts: "2026-12-09T10:01:00.000Z", kind: "install", verdict: "DONE_PASS" },
    { ts: "2026-12-09T10:02:00.000Z", kind: "verify", verdict: "DONE_PASS", failing: [] },
    { ts: "2026-12-09T10:03:00.000Z", kind: "verify", verdict: "DONE_FAIL", failing: ["npm-run-ci", "lint-clean"] },
    "not json at all",
    { ts: "2026-12-09T10:04:00.000Z", kind: "verify", verdict: "DONE_FAIL", failing: ["docs-current", "lint-clean"] },
    { ts: "2026-12-09T10:05:00.000Z", kind: "verify", verdict: "DONE_FAIL", failing: ["npm-run-ci"] },
    { ts: "2026-12-09T10:06:00.000Z", kind: "verify", verdict: "DONE_PASS", failing: [] },
  ].map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n") + "\n";
  const d = project({ "fixture-ledger.jsonl": ledger });
  const r = runExplain(path.join(d, "fixture-ledger.jsonl"), d);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "EXPLAIN last: DONE_PASS",
    "EXPLAIN failing: npm-run-ci",
    "EXPLAIN recent: DONE_PASS, DONE_FAIL, DONE_FAIL, DONE_FAIL, DONE_PASS",
    "EXPLAIN first: 2026-12-09T10:00:00.000Z",
    "EXPLAIN repeats: npm-run-ci=3, lint-clean=2",
  ]);
  // no failure at all → none everywhere it matters
  const clean = project({ "l.jsonl": JSON.stringify({ ts: "t", kind: "verify", verdict: "DONE_PASS", failing: [] }) + "\n" });
  const r2 = runExplain(path.join(clean, "l.jsonl"), clean);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /EXPLAIN failing: none/);
  assert.match(r2.stdout, /EXPLAIN first: none/);
  assert.match(r2.stdout, /EXPLAIN repeats: none/);
  // unreadable / empty ledgers: exit 1, one stderr message naming the path, no EXPLAIN lines
  const missing = runExplain(path.join(d, "nope.jsonl"), d);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /nope\.jsonl/);
  assert.ok(!missing.stdout.includes("EXPLAIN"));
  const empty = project({ "l.jsonl": "{}\n" });
  assert.equal(runExplain(path.join(empty, "l.jsonl"), empty).status, 1);
});

test("renderFailure: decisive line + likely cause + since-last-attempt, no blame headline", () => {
  const report = { verdict: "DONE_FAIL", results: [
    { id: "mod", label: "mod", status: "fail", detail: "exited 1", tail: "boot ok\nError: Cannot find module 'x'\n    at f (/tmp/a/x.js:12:3)\nnoise line" },
    { id: "ok1", label: "ok1", status: "pass", detail: "ok" },
  ] };
  const out = renderFailure(report, { goal: "g", attempt: 2, max: 8, prev: { failing: ["mod", "old"], checks: { mod: "fail", old: "fail", ok1: "pass" } } });
  assert.match(out, /NOT done/);
  assert.doesNotMatch(out, /you are NOT done/);
  assert.match(out, /Cannot find module/);
  assert.match(out, /x\.js:12/);
  assert.match(out, /likely cause \(\d+%\)/);
  assert.match(out, /next step:/);
  assert.match(out, /Since the previous attempt: fixed: old · still failing: mod/);
  assert.match(renderFailure(report, { goal: "g", attempt: 3, max: 8, repeats: 3 }), /Do NOT retry the same fix/);
  // Stage ladder: diagnose -> fix+reverify -> change approach -> last block.
  assert.match(renderFailure(report, { goal: "g", attempt: 1, max: 12 }), /STAGE 1\/4 DIAGNOSE/);
  assert.match(out, /STAGE 2\/4 FIX \+ RE-VERIFY/);
  assert.match(renderFailure(report, { goal: "g", attempt: 3, max: 12, repeats: 3 }), /STAGE 3\/4 CHANGE APPROACH/);
  assert.match(renderFailure(report, { goal: "g", attempt: 12, max: 12 }), /STAGE 4\/4 LAST BLOCK.*escalates to NOT_VERIFIED/);
  assert.equal(DEFAULT_LIMITS.max_blocks, 12);
  const cause = likelyCause({ detail: "exited 1", tail: "Error: Cannot find module 'x'\n    at f (/tmp/a/x.js:12:3)" });
  assert.match(cause.cause, /not installed/);
  assert.match(String(cause.site), /x\.js:12/);
  const picked = decisiveLines("a\nTypeError: boom\n    at f (x.js:1:1)\nz");
  assert.ok(picked.some((l) => l.includes("TypeError: boom")));
  assert.ok(picked.some((l) => l.includes("x.js:1")));
  // Regression: signal as the final line (no trailing newline) must not crash —
  // `firstSignal + 1` pointed past the end and done-loop died instead of feeding back.
  const tailSignal = decisiveLines("running tests\nFAIL below: expected 0 got -3");
  assert.ok(tailSignal.some((l) => l.includes("FAIL below")), tailSignal.join(" | "));
});

test("CLI init --from-queue: converts cmd: checks, skips prose, refuses overwrite/missing/prose-only", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-qhome-"));
  const qf = path.join(home, ".local/state/steroids-247/queue.json");
  fs.mkdirSync(path.dirname(qf), { recursive: true });
  fs.writeFileSync(qf, JSON.stringify({ nextId: 100, items: [
    { id: "queue-99", goal: "Ship the thing", checks: ["cmd: true", "a prose wish", "cmd: exit 0"] },
    { id: "queue-98", goal: "g", checks: ["only prose"] },
  ] }));
  const prevEnv = process.env.STEROIDS_QUEUE_FILE;
  process.env.STEROIDS_QUEUE_FILE = qf;
  try {
    const d = project();
    assert.equal(cli(d, "init", "--from-queue", "queue-99").status, 0);
    const c = loadContract(d);
    assert.equal(c.contract.goal, "Ship the thing");
    assert.deepEqual(c.contract.checks.map((x) => x.run), ["true", "exit 0"]);
    assert.equal(cli(d, "init", "--from-queue", "queue-99").status, 2, "must not clobber an existing contract");
    assert.equal(cli(project(), "init", "--from-queue", "queue-98").status, 2, "prose-only item is an error, not an empty contract");
    assert.equal(cli(project(), "init", "--from-queue", "queue-nope").status, 2);
  } finally {
    if (prevEnv === undefined) delete process.env.STEROIDS_QUEUE_FILE; else process.env.STEROIDS_QUEUE_FILE = prevEnv;
  }
});

test("CLI install: also wires SessionStart/UserPromptSubmit context hooks exactly once", () => {
  const d = project();
  fs.mkdirSync(path.join(d, ".claude"));
  const f = path.join(d, ".claude", "settings.json");
  fs.writeFileSync(f, "{}");
  assert.equal(cli(d, "install").status, 0);
  assert.equal(cli(d, "install").status, 0);
  const s = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(s.hooks.SessionStart.length, 1);
  assert.match(s.hooks.SessionStart[0].hooks[0].command, /claude-context\.mjs/);
  assert.equal(s.hooks.UserPromptSubmit.length, 1);
  assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /claude-context\.mjs/);
});

test("CLI init --web (B1): --selector and --no-console-errors plumb into the web assert", () => {
  const d = project();
  const r = cli(d, "init", "--web", "http://localhost:3000", "--selector", "#app", "--selector", ".cta", "--no-console-errors");
  assert.equal(r.status, 0, r.stderr);
  const c = loadContract(d);
  const web = c.contract.checks.find((x) => x.type === "web");
  assert.deepEqual(web.assert.selector, ["#app", ".cta"]);
  assert.equal(web.assert.no_console_errors, true);
});

test("renderFailure (B9): chains the last 3 failure hypotheses into one line", () => {
  const report = { verdict: "DONE_FAIL", results: [{ id: "t", status: "fail", label: "t", detail: "HTTP 500 boom" }] };
  const out = renderFailure(report, { goal: "g", history: ["t: module missing", "t: HTTP 4xx wrong route"] });
  assert.match(out, /Failure chain \(last 3\): t: module missing -> t: HTTP 4xx wrong route -> /);
});
