// ROADMAP Z4 acceptance for `steroids replay <ledger-id>`:
//   (a) a fixture ledger id replays as an ordered timeline of
//       verdicts / attempts / evidence refs,
//   (b) an unknown id exits non-zero with a clear message,
//   (c) replay is read-only — it never mutates the ledger it reads.
// Plus one CLI-wiring check that run.mjs actually dispatches `replay`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildTimeline, renderReplay, replayMain, parseJsonl } from "../harness/replay.mjs";

const RUN = fileURLToPath(new URL("../harness/run.mjs", import.meta.url));
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `replay-${name}-`));

/**
 * A small but complete fixture: two ledgers + one evidence record, one task
 * ("queue-x") worked in one session ("ses_x"), plus decoy rows for other ids.
 */
function fixture(dir) {
  const ledger = path.join(dir, ".harness-completion.jsonl");
  const rows = [
    { ts: "2026-12-18T01:00:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "auto-rate", score: 0, pass: false, threshold: 90, checkCount: 4, taskFingerprint: "abc123" },
    { ts: "2026-12-18T01:05:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "worker-heartbeat", pid: 4242 },
    { ts: "2026-12-18T01:10:00.000Z", taskId: "queue-x", sessionID: "ses_x", source: "auto-rate", score: 100, pass: true, threshold: 90, checkCount: 4 },
    { ts: "2026-12-18T02:00:00.000Z", taskId: "other-task", source: "auto-rate", score: 50, pass: false },
  ];
  fs.writeFileSync(ledger, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const doneLedger = path.join(dir, ".steroids", "ledger.jsonl");
  fs.mkdirSync(path.dirname(doneLedger), { recursive: true });
  const done = [
    { ts: "2026-12-18T01:02:00.000Z", kind: "verify", session: "ses_x", verdict: "DONE_FAIL", failing: ["check-1", "check-2"], blocks: 1 },
    { ts: "2026-12-18T01:06:00.000Z", kind: "loop", session: "ses_x", attempt: 2, verdict: "DONE_FAIL", failing: ["check-1"] },
    { ts: "2026-12-18T01:20:00.000Z", kind: "verify", session: "ses_x", verdict: "DONE_PASS", blocks: 0 },
    { ts: "2026-12-18T03:00:00.000Z", kind: "verify", session: "ses_other", verdict: "DONE_FAIL", failing: ["nope"] },
  ];
  fs.writeFileSync(doneLedger, `${done.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const taskDir = path.join(dir, "HARNESS-TASKS");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "ses_x.evidence.json"), `${JSON.stringify({
    ts: "2026-12-18T01:12:00.000Z", taskId: "queue-x", sessionID: "ses_x",
    screenshots: [{ path: "/tmp/shot.png", bytes: 5000, exists: true }],
  })}\n`);

  return { ledger, doneLedger, taskDir, home: dir };
}

const capture = () => {
  const out = { lines: [], errs: [] };
  return { out, log: (s) => out.lines.push(s), warn: (s) => out.errs.push(s) };
};

const optsFor = (f, id, extra = {}) => ({
  id, ledgerFile: f.ledger, doneLedgerFile: f.doneLedger, taskDir: f.taskDir, home: f.home, ...extra,
});

// ---------- (a) ordered timeline of verdicts / attempts / evidence refs ----------

test("replaying a session id reconstructs an ordered timeline from all three sources", () => {
  const f = fixture(tmp("timeline"));
  const { events, counts } = buildTimeline(optsFor(f, "ses_x"));
  // 01:00 rating FAIL, 01:02 done FAIL, 01:05 heartbeat, 01:06 loop,
  // 01:10 rating PASS, 01:12 evidence, 01:20 done PASS. Decoys excluded.
  assert.equal(events.length, 7);
  const ts = events.map((e) => e.ts);
  assert.deepEqual(ts, [...ts].sort(), "timeline must be oldest first");
  assert.deepEqual(
    events.map((e) => `${e.source}:${e.kind}`),
    ["completion:verdict", "done:verdict", "completion:attempt", "done:attempt", "completion:verdict", "evidence:evidence", "done:verdict"],
  );
  assert.deepEqual(counts, { verdict: 4, attempt: 2, evidence: 1, note: 0 });
  // Verdicts carry the facts: scores, done verdicts, failing check ids.
  assert.equal(events[0].verdict, "FAIL");
  assert.match(events[0].detail, /score=0\/90/);
  assert.equal(events[1].verdict, "DONE_FAIL");
  assert.deepEqual(events[1].failing, ["check-1", "check-2"]);
  assert.equal(events[4].verdict, "PASS");
  assert.match(events[4].detail, /score=100\/90/);
  assert.equal(events[6].verdict, "DONE_PASS");
  // Attempts name what they were.
  assert.match(events[2].detail, /heartbeat pid=4242/);
  assert.match(events[3].detail, /attempt=2/);
  // Evidence ref points at the real record file.
  assert.equal(events[5].ref, path.join(f.taskDir, "ses_x.evidence.json"));
  assert.match(events[5].detail, /screenshots=1/);
  // The other task's rows never leak in.
  assert.ok(!events.some((e) => e.file === f.doneLedger && e.verdict === "DONE_FAIL" && e.failing?.includes("nope")));
});

test("replaying a task id reconstructs its completion verdicts, attempt and evidence", () => {
  const f = fixture(tmp("by-task"));
  const { events } = buildTimeline(optsFor(f, "queue-x"));
  assert.equal(events.length, 4); // 2 ratings + heartbeat + evidence (done rows key on session, not task)
  assert.deepEqual(events.map((e) => e.kind), ["verdict", "attempt", "verdict", "evidence"]);
  assert.equal(events[0].verdict, "FAIL");
  assert.equal(events[2].verdict, "PASS");
});

test("renderReplay prints a summary line then one line per event", () => {
  const f = fixture(tmp("render"));
  const text = renderReplay(buildTimeline(optsFor(f, "ses_x")));
  const lines = text.split("\n");
  assert.match(lines[0], /^REPLAY ses_x — 7 event\(s\): 4 verdict\(s\), 2 attempt\(s\), 1 evidence ref\(s\)$/);
  assert.equal(lines.length, 8);
  assert.match(text, /DONE_FAIL .*failing=check-1,check-2/);
  assert.match(text, /\[evidence\] evidence .*ses_x\.evidence\.json/);
});

test("parseJsonl skips blank and corrupt lines without throwing", () => {
  assert.deepEqual(parseJsonl('{"a":1}\n\nnot json\n{"b":2}\n'), [{ a: 1 }, { b: 2 }]);
});

// ---------- (b) unknown id exits non-zero with a clear message ----------

test("an unknown id fails with exit 1 and a message naming the id and sources", async () => {
  const f = fixture(tmp("unknown"));
  const { out, log, warn } = capture();
  const code = await replayMain(["no-such-id"], optsFor(f, "no-such-id", { log, warn }));
  assert.equal(code, 1);
  assert.equal(out.lines.length, 0, "nothing may be printed on stdout for an unknown id");
  assert.equal(out.errs.length, 1);
  assert.match(out.errs[0], /no ledger events for id "no-such-id"/);
  assert.ok(out.errs[0].includes(f.ledger), "message must name the ledger it checked");
});

test("a missing id is a usage error (exit 64)", async () => {
  const f = fixture(tmp("noid"));
  const { out, log, warn } = capture();
  const code = await replayMain([], optsFor(f, undefined, { log, warn }));
  assert.equal(code, 64);
  assert.match(out.errs[0], /usage: steroids replay <ledger-id>/);
});

// ---------- (c) replay is read-only ----------

test("replay never mutates the ledger, evidence or any file it reads", async () => {
  const f = fixture(tmp("readonly"));
  const snapshot = () => {
    const files = {};
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const st = fs.statSync(full);
          files[path.relative(f.home, full)] = { sha256: crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"), mtimeMs: st.mtimeMs, size: st.size };
        }
      }
    };
    walk(f.home);
    return files;
  };
  const before = snapshot();
  const { log, warn } = capture();
  for (const id of ["ses_x", "queue-x", "no-such-id"]) {
    const code = await replayMain([id, "--json"], optsFor(f, id, { log, warn }));
    assert.ok(code === 0 || code === 1, `unexpected exit ${code} for ${id}`);
  }
  assert.deepEqual(snapshot(), before, "replay must not create, modify or delete anything");
});

// ---------- CLI wiring: run.mjs dispatches `replay` ----------

test("run.mjs replay prints the fixture timeline and exits 0; unknown id exits non-zero", () => {
  const f = fixture(tmp("cli"));
  const env = { HOME: f.home, HARNESS_GRAPH_DIR: path.join(f.home, "graph") };
  const run = (args) => spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60000 });

  const ok = run(["replay", "ses_x", "--done-ledger", f.doneLedger, "--task-dir", f.taskDir]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^REPLAY ses_x — 7 event\(s\)/);
  assert.match(ok.stdout, /DONE_FAIL/);
  assert.match(ok.stdout, /heartbeat pid=4242/);
  assert.match(ok.stdout, /ses_x\.evidence\.json/);

  const missing = run(["replay", "no-such-id", "--done-ledger", f.doneLedger, "--task-dir", f.taskDir]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no ledger events for id "no-such-id"/);
});