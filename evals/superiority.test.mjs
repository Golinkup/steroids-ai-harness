// superiority.test.mjs — executable superiority pins (2026-12-19).
//
// WHAT THESE PROVE: the deterministic mechanisms Steroids claims over rival
// harnesses actually hold in code — an executed done-contract that blocks a
// false "done", fail-closed tamper/state handling, Vega-only verdict gating
// with deterministic fallback, honest evidence scoring, real-image evidence
// status, cross-project memory, read-only replay, bounded worker actions, and
// a frozen benchmark seal.
//
// WHAT THESE DO NOT PROVE: that the same model solves more tasks inside
// Steroids. That is a hypothesis to measure with a same-model A/B run
// (see docs/COMPARISON-2026-12-19.md); no test here fakes it.
//
// Hermetic: temp projects/homes only, no network, no models, Node builtins only.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Must be set before importing modules that may read it at load time.
process.env.STEROIDS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-sup-home-"));
process.env.STEROIDS_DISABLE_BROWSER = "1";

const { decideStop } = await import("../harness/done/hook.mjs");
const { verifyContract, weakCheckWarning } = await import("../harness/done/verify.mjs");
const { lock, loadContract } = await import("../harness/done/contract.mjs");
const { scoreEvidence, taskFingerprint, THRESHOLD } = await import("./harness-score.mjs");
const {
  acceptVegaChoice, decideNextAction, deterministicAction,
  buildEvidencePacket, packetText, resetOrchestratorBreaker,
} = await import("../harness/core/orchestrator-core.mjs");
const { evidenceStatus } = await import("../harness/evidence.mjs");
const { appendGlobalMemory, readGlobalMemoryRows } = await import("../harness/core/memory.mjs");
const { buildTimeline, replayMain } = await import("../harness/replay.mjs");
const { verifySeal, loadCriteria } = await import("./benchmark.mjs");

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function project(contract, files = {}) {
  const dir = tmp("steroids-sup-proj-");
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  if (contract) fs.writeFileSync(path.join(dir, "steroids.contract.json"), `${JSON.stringify(contract, null, 2)}\n`);
  return dir;
}

const FAILING = { goal: "g", checks: [{ id: "must-pass", type: "command", run: 'node -e "process.exit(1)"' }], limits: { max_blocks: 3 } };
const PASSING = { goal: "g", checks: [{ id: "must-pass", type: "command", run: 'node -e "process.exit(0)"' }], limits: { max_blocks: 3 } };

// ---------- 1. done-contract: a false "done" is refused; only executed pass allows ----------

test("done-contract: failing check blocks the stop; executed pass allows it", async () => {
  const bad = await decideStop({ root: project(FAILING), input: { session_id: "s-fail" } });
  assert.equal(bad.action, "block", "a failing check must not let the agent stop");
  assert.equal(bad.verdict, "DONE_FAIL");
  assert.match(bad.reason, /must-pass/);

  const good = await decideStop({ root: project(PASSING), input: { session_id: "s-pass" } });
  assert.equal(good.action, "allow");
  assert.equal(good.verdict, "DONE_PASS");
});

test("done-contract: locked contract tamper or deletion blocks (fail closed)", async () => {
  const contract = structuredClone(FAILING);
  const dir = project(contract);
  const fp = loadContract(dir).fingerprint;
  lock(dir, fp, 2);

  // Agent weakens the locked contract to a passing check.
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), `${JSON.stringify(PASSING, null, 2)}\n`);
  const tampered = await decideStop({ root: dir, input: { session_id: "s-tamper" } });
  assert.equal(tampered.action, "block");
  assert.equal(tampered.verdict, "DONE_TAMPERED");

  // Agent deletes the contract to escape enforcement.
  fs.unlinkSync(path.join(dir, "steroids.contract.json"));
  const deleted = await decideStop({ root: dir, input: { session_id: "s-tamper" } });
  assert.equal(deleted.action, "block");
  assert.equal(deleted.verdict, "DONE_TAMPERED");
});

test("done-contract: deleting hook state cannot reset the block count (ledger floor)", async () => {
  const dir = project({ ...FAILING, limits: { max_blocks: 1 } });
  const first = await decideStop({ root: dir, input: { session_id: "s-floor" } });
  assert.equal(first.action, "block");
  assert.equal(first.verdict, "DONE_FAIL");

  // Wipe the state cache an agent could try to forge/delete; the append-only
  // ledger still knows one block happened, so the second attempt escalates.
  fs.rmSync(path.join(dir, ".steroids", "state"), { recursive: true, force: true });
  const second = await decideStop({ root: dir, input: { session_id: "s-floor" } });
  assert.equal(second.verdict, "ESCALATED");
  assert.equal(second.action, "allow");
  assert.match(second.message, /NOT_VERIFIED/);
  assert.ok(fs.existsSync(path.join(dir, ".steroids", "ESCALATED.md")));
});

// ---------- 2. weak checks are flagged; executed checks carry the verdict ----------

test("weak checks are warned, real checks are not", async () => {
  assert.match(weakCheckWarning({ run: "true" }) || "", /weak check/i);
  assert.match(weakCheckWarning({ run: "echo ok" }) || "", /weak check/i);
  assert.equal(weakCheckWarning({ run: "echo ok", expect: { stdout_contains: "ok" } }), null);
  assert.equal(weakCheckWarning({ run: "npm test" }), null);

  const dir = project(null);
  const report = await verifyContract({ checks: [{ id: "t", type: "command", timeout_s: 5, run: "true" }] }, dir);
  assert.equal(report.verdict, "DONE_PASS");
  assert.match(report.results[0].warning || "", /weak check/i, "a trivially true check must be labelled");
});

// ---------- 3. score honesty floors (below the 90 gate without proof) ----------

test("scoreEvidence: unproven checks cap at 80, missing skills at 85, metrics take the minimum", () => {
  assert.equal(THRESHOLD, 90);
  const full = { total: 4, passed: 4, skills: { used: ["x"], expected: ["x"] }, verified: { ok: true } };
  assert.equal(scoreEvidence(full), 100);

  assert.equal(scoreEvidence({ ...full, verified: { ok: false } }), 80);
  assert.ok(scoreEvidence({ ...full, verified: { ok: false } }) < THRESHOLD);
  assert.equal(scoreEvidence({ ...full, skills: undefined }), 85);
  assert.ok(scoreEvidence({ ...full, skills: undefined }) < THRESHOLD);
  assert.equal(scoreEvidence({ ...full, screenshot: { required: true, exists: false, bytes: 0 } }), 85);
  assert.equal(scoreEvidence({
    ...full,
    metrics: { taskCompletion: 0.5, toolCalls: { expected: ["a"], used: ["a"] }, arguments: { total: 2, correct: 1 } },
  }), 50, "DeepEval-style metrics take the minimum, never an average");
});

test("taskFingerprint binds workdir, policy and check timeouts", () => {
  const checks = [{ name: "t", cmd: "npm test", timeoutMs: 5000 }];
  const base = taskFingerprint("goal", checks, { threshold: 90 });
  assert.match(base, /^[0-9a-f]{32}$/);
  assert.equal(base, taskFingerprint("goal", [{ timeoutMs: 5000, cmd: "npm test", name: "t" }], { threshold: 90 }));
  assert.notEqual(base, taskFingerprint("goal", checks, { threshold: 90, workdir: "app" }));
  assert.notEqual(base, taskFingerprint("goal", checks, { threshold: 10 }));
  assert.notEqual(base, taskFingerprint("goal", checks, { threshold: 90, requireEvidence: true }));
  assert.notEqual(base, taskFingerprint("goal", [{ ...checks[0], timeoutMs: 1 }], { threshold: 90 }));
});

// ---------- 4. Vega-only gating: withheld verdicts and route-less answers never steer ----------

test("acceptVegaChoice: only route=auto singleton answers at confidence pass", () => {
  const auto = (over = {}) => ({
    choice: "A", confidence: 0.9, route: "auto", predictionSet: ["A"],
    abstain: false, unbound: false, probabilities: { A: 0.9 }, ...over,
  });
  assert.deepEqual(acceptVegaChoice(auto()), { ok: true, why: "route-auto-singleton" });
  assert.equal(acceptVegaChoice({ choice: "A", confidence: 0.99, probabilities: { A: 1 } }).why, "no-route-fields");
  assert.equal(acceptVegaChoice({ error: "down" }).why, "transport-error");
  assert.equal(acceptVegaChoice(auto({ abstain: true })).why, "abstain");
  assert.equal(acceptVegaChoice(auto({ unbound: true })).why, "unbound");
  assert.equal(acceptVegaChoice(auto({ predictionSet: ["A", "B"] })).why, "prediction-set-not-singleton");
  assert.equal(acceptVegaChoice(auto({ route: "review" })).why, "route-review");
  assert.equal(acceptVegaChoice(auto({ confidence: 0.2 })).why, "confidence");
  assert.equal(acceptVegaChoice(auto({ choice: "Z" })).why, "no-choice");
});

test("decideNextAction: withheld or failing Vega falls back deterministically, never 'done'", async () => {
  const packet = buildEvidencePacket({
    taskId: "t1", score: 85, threshold: 90, passed: 3, total: 4,
    failures: [{ name: "check-1", exitCode: 1 }], same: 1, round: 1, maxRounds: 3, failedTrend: [1],
  });
  const autoA = { choice: "A", confidence: 0.9, route: "auto", predictionSet: ["A"], probabilities: { A: 0.9 } };

  resetOrchestratorBreaker();
  const accepted = await decideNextAction(packet, { ask: async () => autoA });
  assert.equal(accepted.source, "vega");
  assert.equal(accepted.action, "continue-fix");
  assert.equal(accepted.uncertain, false);

  resetOrchestratorBreaker();
  const lowConf = await decideNextAction(packet, { ask: async () => ({ ...autoA, confidence: 0.2 }) });
  assert.equal(lowConf.source, "deterministic-fallback");
  assert.equal(lowConf.action, deterministicAction(packet));
  assert.equal(lowConf.uncertain, true);

  resetOrchestratorBreaker();
  const abstained = await decideNextAction(packet, { ask: async () => ({ ...autoA, abstain: true, route: "review" }) });
  assert.equal(abstained.source, "deterministic-fallback");
  assert.equal(abstained.why, "abstain");
  assert.equal(abstained.uncertain, true);

  resetOrchestratorBreaker();
  const down = await decideNextAction(packet, { ask: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(down.source, "deterministic-fallback");
  assert.equal(down.why, "transport-error");
  assert.equal(down.action, deterministicAction(packet));
  assert.equal(down.uncertain, true);

  resetOrchestratorBreaker();
  const cannotJudge = await decideNextAction(packet, { ask: async () => ({ ...autoA, choice: "D", predictionSet: ["D"] }) });
  assert.equal(cannotJudge.source, "cannot-judge-fallback");
  assert.equal(cannotJudge.why, "cannot-judge");
  assert.equal(cannotJudge.uncertain, false);
  resetOrchestratorBreaker();
});

test("deterministic fallback escalates human-needed and budget cases without calling Vega", async () => {
  let called = false;
  const ask = async () => { called = true; return { choice: "A", confidence: 0.9, route: "auto", predictionSet: ["A"] }; };

  const waiting = await decideNextAction(buildEvidencePacket({ taskId: "t", waitingOnHuman: ["human review"] }), { ask });
  assert.equal(waiting.action, "escalate-human");
  assert.equal(waiting.source, "deterministic");
  assert.equal(waiting.why, "waiting-on-human");

  const budget = await decideNextAction(buildEvidencePacket({ taskId: "t", budgetExceeded: true }), { ask });
  assert.equal(budget.action, "escalate-human");
  assert.equal(budget.source, "deterministic");
  assert.equal(budget.why, "budget-exceeded");
  assert.equal(called, false, "human-needed and budget cases must not spend a Vega call");

  const stuck = buildEvidencePacket({ taskId: "t", failures: [{ name: "check-1" }], same: 2 });
  assert.equal(deterministicAction(stuck), "change-strategy");
});

// ---------- 5. evidence: structured packet scrubs secrets; screenshots must be real ----------

test("evidence packet carries numbers and scrubbed check names only", () => {
  const p = buildEvidencePacket({
    taskId: "task/with spaces?!",
    score: 85, threshold: 90, passed: 3, total: 4,
    failures: [{ name: "api_key=supersecretvalue123 token=mytokenvalue sk-abcdefghijklmnop1234", exitCode: 2 }],
    waitingOnHuman: ["needs review\nline2"], rejected: [1, 2], same: 2, round: 2, maxRounds: 3, failedTrend: [1, 2],
  });
  const text = packetText(p);
  assert.doesNotMatch(text, /supersecretvalue123|mytokenvalue|sk-abcdefghijklmnop1234/);
  assert.match(text, /\[REDACTED\]/);
  assert.doesNotMatch(text, /\nline2/);
  assert.equal(p.failingCount, 1);
  assert.deepEqual(p.failingExitCodes, [2]);
  assert.match(p.taskId, /^[A-Za-z0-9._-]+$/);
  assert.equal(p.budgetExceeded, false);
});

test("evidenceStatus: real image proof required; wrong task, stale or altered shot rejected", () => {
  const home = tmp("steroids-sup-ev-");
  const taskDir = path.join(home, "HARNESS-TASKS");
  fs.mkdirSync(taskDir, { recursive: true });
  const pinFile = path.join(taskDir, "t1.json");
  fs.writeFileSync(pinFile, "{}");
  const task = { task: { id: "t1", pinnedAt: new Date(Date.now() - 10_000).toISOString() }, taskFile: pinFile };
  const shot = path.join(home, "shot.png");
  fs.writeFileSync(shot, Buffer.alloc(200, 7));
  const ev = { taskId: "t1", ts: new Date().toISOString(), screenshots: [{ path: "shot.png", bytes: 200, exists: true }] };
  const validator = (p) => (p === shot
    ? { ok: true, decodable: true, colors: 8 }
    : { ok: false, decodable: false, reason: "not a decodable image" });

  const ok = evidenceStatus(ev, task, Date.now(), fs, home, validator);
  assert.equal(ok.ok, true);
  assert.equal(ok.checks.realImage, true);
  assert.equal(ok.checks.fresh, true);

  const fake = evidenceStatus(ev, task, Date.now(), fs, home, () => ({ ok: false, reason: "not a decodable image" }));
  assert.equal(fake.ok, false);
  assert.match(fake.reason, /not a real image/);

  const stale = evidenceStatus({ ...ev, ts: new Date(Date.now() - 60_000).toISOString() }, task, Date.now(), fs, home, validator);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /predates/);

  const other = evidenceStatus({ ...ev, taskId: "other" }, task, Date.now(), fs, home, validator);
  assert.equal(other.ok, false);
  assert.match(other.reason, /belongs to task/);

  const altered = evidenceStatus({ ...ev, screenshots: [{ path: "shot.png", bytes: 999, exists: true }] }, task, Date.now(), fs, home, validator);
  assert.equal(altered.ok, false);
  assert.match(altered.reason, /changed/);
});

// ---------- 6. memory: cross-project round-trip, empty content rejected ----------

test("memory: rows round-trip with project namespace and tags; empty content throws", () => {
  const file = path.join(tmp("steroids-sup-mem-"), "memory.jsonl");
  const row = appendGlobalMemory(
    { content: "Use retry backoff when checks are flaky", type: "procedural", tags: ["retry", "flaky"], confidence: 0.8 },
    { file, project: "p1" },
  );
  const rows = readGlobalMemoryRows(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, row.id);
  assert.equal(rows[0].project, "p1");
  assert.equal(rows[0].content, "Use retry backoff when checks are flaky");
  assert.deepEqual(rows[0].tags, ["retry", "flaky"]);
  assert.throws(() => appendGlobalMemory({ content: "   " }, { file, project: "p1" }), /content is required/);
});

// ---------- 7. replay: ordered timeline, read-only, unknown id fails ----------

test("replay: ordered timeline across ledgers, read-only, unknown id exits 1", async () => {
  const dir = tmp("steroids-sup-replay-");
  const ledger = path.join(dir, ".harness-completion.jsonl");
  fs.writeFileSync(ledger, [
    { ts: "2026-12-18T01:00:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "auto-rate", score: 0, pass: false, threshold: 90, checkCount: 4 },
    { ts: "2026-12-18T01:05:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "worker-heartbeat", pid: 42 },
    { ts: "2026-12-18T01:10:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "auto-rate", score: 100, pass: true, threshold: 90, checkCount: 4 },
    { ts: "2026-12-18T02:00:00.000Z", taskId: "other-task", source: "auto-rate", score: 50, pass: false },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const doneLedger = path.join(dir, ".steroids", "ledger.jsonl");
  fs.mkdirSync(path.dirname(doneLedger), { recursive: true });
  fs.writeFileSync(doneLedger, [
    { ts: "2026-12-18T01:02:00.000Z", kind: "verify", session: "ses_x", verdict: "DONE_FAIL", failing: ["c1"], blocks: 1 },
    { ts: "2026-12-18T01:20:00.000Z", kind: "verify", session: "ses_x", verdict: "DONE_PASS", blocks: 0 },
    { ts: "2026-12-18T03:00:00.000Z", kind: "verify", session: "ses_other", verdict: "DONE_FAIL", failing: ["nope"] },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const taskDir = path.join(dir, "HARNESS-TASKS");
  fs.mkdirSync(taskDir, { recursive: true });
  const evFile = path.join(taskDir, "ses_x.evidence.json");
  fs.writeFileSync(evFile, JSON.stringify({ ts: "2026-12-18T01:12:00.000Z", taskId: "queue-x", sessionID: "ses_x", screenshots: [{ path: "/tmp/x.png", bytes: 5000, exists: true }] }));

  const sources = [ledger, doneLedger, evFile];
  const before = sources.map(sha);
  const opts = { id: "ses_x", ledgerFile: ledger, doneLedgerFile: doneLedger, taskDir, home: dir };
  const { events, counts } = buildTimeline(opts);
  assert.deepEqual(counts, { verdict: 4, attempt: 1, evidence: 1, note: 0 });
  assert.deepEqual(events.map((e) => e.ts), [...events].map((e) => e.ts).sort((a, b) => Date.parse(a) - Date.parse(b)));
  assert.ok(events.every((e) => e.source !== "done" || e.file === doneLedger), "decoy rows must not leak in");

  const logs = [];
  const warns = [];
  const code = await replayMain(
    ["ses_x", "--json", "--home", dir, "--ledger", ledger, "--done-ledger", doneLedger, "--task-dir", taskDir],
    { log: (s) => logs.push(s), warn: (s) => warns.push(s) },
  );
  assert.equal(code, 0);
  assert.equal(JSON.parse(logs[0]).id, "ses_x");

  const unknown = await replayMain(["nope", "--home", dir, "--ledger", ledger, "--done-ledger", doneLedger, "--task-dir", taskDir], { log: () => {}, warn: (s) => warns.push(s) });
  assert.equal(unknown, 1);
  assert.ok(warns.some((w) => /no ledger events/.test(w)));
  assert.equal(await replayMain([], { log: () => {}, warn: () => {} }), 64);

  assert.deepEqual(sources.map(sha), before, "replay must be strictly read-only");
});

// ---------- 8. worker caps: bounded attempts; park-on-failure wiring present ----------

test("worker caps: loop budget/attempt defaults and verifier park wiring are pinned", () => {
  const src = fs.readFileSync(new URL("../scripts/work-loop.mjs", import.meta.url), "utf8");
  assert.match(src, /WORK_LOOP_MAX\)\s*\|\|\s*10/, "default run budget is 10 completed tasks");
  assert.match(src, /WORK_LOOP_ATTEMPTS\)\s*\|\|\s*3/, "default verifier attempts per task is 3");
  assert.match(src, /type:\s*'verifier_park'/, "a task that fails verification is parked for review");
  assert.match(src, /passed >= MAX/, "run budget stops the loop instead of running unbounded");
});

// ---------- 9. benchmark seal: frozen task set aborts on drift ----------

test("benchmark seal: frozen tasks/executor hashes match and drift aborts", () => {
  const c = loadCriteria();
  const seal = verifySeal(c);
  assert.match(seal.tasksSha, /^[0-9a-f]{64}$/);
  assert.match(seal.executorSha, /^[0-9a-f]{64}$/);
  assert.throws(
    () => verifySeal({ ...c, sealed: { ...c.sealed, tasksSha256: "0".repeat(64) } }),
    /seal mismatch/,
    "a drifted task set must abort before any run so comparisons stay like-for-like",
  );
});
