// loop-runner.test.mjs — the async agent spawn behind `done loop`:
// cost lines parsed from live output (L2), wall-clock kill fail-closed (L2),
// attempt logs + prompt piping (L3 plumbing), and lane abort (L1).
// Every child is a local `node`/`echo`; nothing touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runAgentAttempt } from "../harness/done/loop-runner.mjs";

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-runner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function attempt(t, opts) {
  const dir = rig(t);
  return runAgentAttempt({
    cwd: dir,
    prompt: "",
    promptFile: path.join(dir, "prompt.md"),
    attempt: 1,
    lane: 0,
    env: process.env,
    logFile: path.join(dir, "log", "attempt-1.log"),
    ...opts,
  });
}

test("an attempt logs stdout+stderr and reports a clean exit", async (t) => {
  const dir = rig(t);
  const logFile = path.join(dir, "attempt-1.log");
  const result = await runAgentAttempt({
    cmd: "echo out-line; echo err-line >&2",
    cwd: dir, prompt: "", promptFile: path.join(dir, "p.md"),
    attempt: 1, lane: 0, env: process.env, logFile,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.equal(result.spawnError, null);
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(log, /out-line/);
  assert.match(log, /err-line/);
  assert.ok(result.wallMs >= 0);
});

test("cost lines in the agent's own output are parsed (L2)", async (t) => {
  const res = await attempt(t, { cmd: "echo 'Total cost: $0.0123'; echo 'cost: 0.5'" });
  assert.equal(res.costUsd, 0.5, "the largest reported value wins");

  const none = await attempt(t, { cmd: "echo 'no money mentioned here'" });
  assert.equal(none.costUsd, 0);
});

test("the wall deadline kills a runaway agent fail-closed (L2)", async (t) => {
  const started = Date.now();
  const res = await attempt(t, {
    cmd: "sleep 30",
    wallDeadline: Date.now() + 400,
  });
  const elapsed = Date.now() - started;
  assert.equal(res.timedOut, true);
  assert.equal(res.budget, "wall");
  assert.ok(elapsed < 10000, `killed promptly, took ${elapsed}ms`);
});

test("an already-expired deadline never spawns the agent", async (t) => {
  const res = await attempt(t, { cmd: "echo should-not-run", wallDeadline: Date.now() - 1 });
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, null);
});

test("an abort signal stops the attempt (another lane already won)", async (t) => {
  const ctrl = new AbortController();
  const promise = attempt(t, { cmd: "sleep 30", signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 200);
  const res = await promise;
  assert.equal(res.aborted, true);
  assert.equal(res.killedBy, "abort");
});

test("an already-aborted signal resolves without spawning", async (t) => {
  const ctrl = new AbortController();
  ctrl.abort();
  const res = await attempt(t, { cmd: "echo nope", signal: ctrl.signal });
  assert.equal(res.aborted, true);
  assert.equal(res.exitCode, null);
});

test("a prompt is piped to stdin when the command does not use the prompt file", async (t) => {
  const dir = rig(t);
  const logFile = path.join(dir, "attempt-1.log");
  const res = await runAgentAttempt({
    cmd: "cat",
    cwd: dir,
    prompt: "TASK BODY FROM THE LOOP",
    promptFile: path.join(dir, "p.md"),
    usesFile: false,
    attempt: 1, lane: 0, env: process.env, logFile,
  });
  assert.equal(res.exitCode, 0);
  assert.match(fs.readFileSync(logFile, "utf8"), /TASK BODY FROM THE LOOP/);
});

test("lane identity is exported to the child environment", async (t) => {
  const dir = rig(t);
  const res = await runAgentAttempt({
    cmd: "env | grep -E '^STEROIDS_(LANE|LANES|ATTEMPT|PROMPT_FILE)=' | sort",
    cwd: dir, prompt: "", promptFile: path.join(dir, "p.md"),
    attempt: 7, lane: 2, laneCount: 3, env: process.env,
    logFile: path.join(dir, "attempt-1.log"),
  });
  const log = fs.readFileSync(path.join(dir, "attempt-1.log"), "utf8");
  assert.match(log, /STEROIDS_LANE=2/);
  assert.match(log, /STEROIDS_LANES=3/);
  assert.match(log, /STEROIDS_ATTEMPT=7/);
  assert.match(log, /STEROIDS_PROMPT_FILE=/);
  assert.equal(res.exitCode, 0);
});

test("a spawn failure is reported, not thrown", async (t) => {
  const dir = rig(t);
  const res = await runAgentAttempt({
    cmd: "echo hi",
    cwd: path.join(dir, "does", "not", "exist"),
    prompt: "", promptFile: path.join(dir, "p.md"),
    attempt: 1, lane: 0, env: process.env,
    logFile: path.join(dir, "attempt-1.log"),
  });
  assert.equal(typeof res.spawnError, "string");
  assert.match(res.spawnError, /ENOENT|spawn/);
  assert.equal(res.exitCode, null);
});