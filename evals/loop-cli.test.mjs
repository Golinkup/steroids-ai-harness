// loop-cli.test.mjs — end-to-end `done loop` wiring for ROADMAP L1–L7,
// hermetic inside mkdtemp directories. Every agent is a local `node -e`
// snippet or a fake preset binary; no network or model is ever used.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN = path.join(REPO, "harness", "run.mjs");

function rig(t, contract, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify({
    goal: "loop cli test fixture",
    limits: { max_blocks: 5 },
    ...contract,
  }));
  fs.writeFileSync(path.join(dir, "task.md"), "TASK-BODY do the thing\n");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

function runLoop(dir, args, env = {}) {
  const r = spawnSync(process.execPath, [RUN, "done", "loop", ...args], {
    cwd: dir, encoding: "utf8", timeout: 60000, env: { ...process.env, ...env },
  });
  return { status: r.status, out: `${r.stdout || ""}\n${r.stderr || ""}`, stdout: r.stdout || "", stderr: r.stderr || "" };
}

const ledgerRows = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, ".steroids", "ledger.jsonl"), "utf8")
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

test("L1: parallel lanes run the same contract, first DONE_PASS is adopted", (t) => {
  const contract = {
    goal: "lane answer",
    checks: [{
      id: "answer",
      run: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'answer.txt\')&&fs.readFileSync(\'answer.txt\',\'utf8\').trim()===\'2\'?0:1)"',
      expect: { exit: 0 },
    }],
  };
  const dir = rig(t, contract);
  const agent = 'node -e \'const fs=require("fs");fs.writeFileSync("answer.txt", process.env.STEROIDS_LANE||"solo")\'';
  const r = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "2", "--lanes", "2"]);

  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /DONE_PASS/);
  assert.match(r.out, /adopting lane 2 \(first to DONE_PASS\)/);
  assert.equal(fs.readFileSync(path.join(dir, "answer.txt"), "utf8"), "2");
  const loops = ledgerRows(dir).filter((x) => x.kind === "loop");
  assert.equal(loops.at(-1).lanes, 2);
  assert.equal(loops.at(-1).winnerLane, 2);
  const laneRoot = path.join(dir, ".steroids", "loop", "lanes");
  if (fs.existsSync(laneRoot)) assert.deepEqual(fs.readdirSync(laneRoot), [], "lane copies are cleaned up");
  assert.ok(fs.existsSync(path.join(dir, ".steroids", "loop", "checkpoints", "attempt-1", "tree", "answer.txt")));
});

test("L1: with no passing lane, probe.mjs TAP scoring picks the best lane", (t) => {
  const contract = {
    goal: "lane scoring",
    checks: [
      {
        id: "a",
        run: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'answer.txt\')&&fs.readFileSync(\'answer.txt\',\'utf8\').includes(\'good\')?0:1)"',
        expect: { exit: 0 },
      },
      {
        id: "b",
        run: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'answer.txt\')&&fs.readFileSync(\'answer.txt\',\'utf8\').includes(\'perfect\')?0:1)"',
        expect: { exit: 0 },
      },
    ],
  };
  const dir = rig(t, contract);
  const agent = 'node -e \'const fs=require("fs");fs.writeFileSync("answer.txt", process.env.STEROIDS_LANE==="2"?"good":"bad")\'';
  const r = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "1", "--lanes", "2"]);

  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /adopting lane 2 \(best probe score; no lane passed\)/);
  assert.equal(fs.readFileSync(path.join(dir, "answer.txt"), "utf8"), "good");
});

test("L2: max cost parsed from agent output stops the loop fail-closed", (t) => {
  const contract = {
    goal: "cost budget",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "BUDGET-NEVER-PRINTED" } }],
  };
  const dir = rig(t, contract);
  const agent = 'node -e \'console.log("Total cost: $0.50")\'';
  const r = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "5", "--max-cost", "0.25"]);

  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /budget exhausted \(cost \$0\.25, spent \$0\.5\)/);
  const loops = ledgerRows(dir).filter((x) => x.kind === "loop");
  assert.equal(loops.length, 1, "only the first attempt ran before the cost cap fired");
  assert.equal(loops[0].costUsd, 0.5);
});

test("L3: --verbose streams agent stdout live; default keeps it in the attempt log", (t) => {
  const contract = {
    goal: "streaming",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "NEVER" } }],
  };
  const dir = rig(t, contract);
  const agent = 'node -e \'console.log("LIVE-MARKER-123")\'';
  const quiet = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "1"]);
  assert.equal(quiet.status, 1, quiet.out);
  assert.doesNotMatch(quiet.out, /LIVE-MARKER-123/);
  assert.match(fs.readFileSync(path.join(dir, ".steroids", "loop", "attempt-1.log"), "utf8"), /LIVE-MARKER-123/);

  const verbose = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "1", "--verbose"]);
  assert.equal(verbose.status, 1, verbose.out);
  assert.match(verbose.out, /LIVE-MARKER-123/);
});

test("L4: --resume continues from the ledger attempt counter and spent cost", (t) => {
  const contract = {
    goal: "resume",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "NEVER" } }],
  };
  const dir = rig(t, contract);
  const ledger = [
    { ts: "t1", kind: "loop", attempt: 1, verdict: "DONE_FAIL", costUsd: 0.1 },
    { ts: "t2", kind: "loop", attempt: 2, verdict: "DONE_FAIL" },
    { ts: "t3", kind: "loop", attempt: 3, verdict: "DONE_FAIL" },
  ].map((r) => JSON.stringify(r)).join("\n");
  fs.mkdirSync(path.join(dir, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids", "ledger.jsonl"), `${ledger}\n`);

  const agent = 'node -e \'const fs=require("fs");fs.mkdirSync(".steroids",{recursive:true});fs.appendFileSync(".steroids/attempts.txt", process.env.STEROIDS_ATTEMPT+"\\n")\'';
  const r = runLoop(dir, ["--agent", agent, "--prompt-file", "task.md", "--max", "4", "--resume"]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /--resume: ledger shows 3 attempt\(s\); resuming at 4/);
  assert.equal(fs.readFileSync(path.join(dir, ".steroids", "attempts.txt"), "utf8").trim(), "4");
  const loops = ledgerRows(dir).filter((x) => x.kind === "loop");
  assert.equal(loops.at(-1).attempt, 4);

  // Resume also enforces cost already spent according to the ledger.
  const dir2 = rig(t, contract);
  fs.mkdirSync(path.join(dir2, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(dir2, ".steroids", "ledger.jsonl"),
    `${JSON.stringify({ kind: "loop", attempt: 1, verdict: "DONE_FAIL", costUsd: 0.6 })}\n`);
  const spent = runLoop(dir2, ["--agent", agent, "--prompt-file", "task.md", "--max", "5", "--resume", "--max-cost", "0.5"]);
  assert.equal(spent.status, 1, spent.out);
  assert.match(spent.out, /budget exhausted \(cost \$0\.5, spent \$0\.6\)/);
  assert.ok(!fs.existsSync(path.join(dir2, ".steroids", "attempts.txt")), "the agent never spawned");
});

test("L5: repeated failures are condensed in the next prompt", (t) => {
  const contract = {
    goal: "feedback limits",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "NEVER" } }],
  };
  const dir = rig(t, contract);
  const r = runLoop(dir, ["--agent", "node -e ''", "--prompt-file", "task.md", "--max", "3"]);
  assert.equal(r.status, 1, r.out);

  const p1 = fs.readFileSync(path.join(dir, ".steroids", "loop", "prompt-1.md"), "utf8");
  const p2 = fs.readFileSync(path.join(dir, ".steroids", "loop", "prompt-2.md"), "utf8");
  const p3 = fs.readFileSync(path.join(dir, ".steroids", "loop", "prompt-3.md"), "utf8");
  assert.match(p1, /TASK-BODY/);
  assert.doesNotMatch(p1, /independent verification failed/);
  assert.match(p2, /independent verification failed/);
  assert.match(p3, /Repeated failure: same verifier signature as attempt 1 \(2x\)/);
  assert.ok(p3.length <= 1700, `repeated feedback stays bounded (${p3.length} chars)`);
});

test("L6: each attempt writes a checkpoint and --rollback restores the latest one", (t) => {
  const contract = {
    goal: "checkpoints",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "NEVER" } }],
  };
  const dir = rig(t, contract, { "answer.txt": "orig\n" });
  const first = runLoop(dir, ["--agent", "node -e ''", "--prompt-file", "task.md", "--max", "1"]);
  assert.equal(first.status, 1, first.out);
  const ckpt = path.join(dir, ".steroids", "loop", "checkpoints", "attempt-1");
  assert.equal(fs.readFileSync(path.join(ckpt, "tree", "answer.txt"), "utf8"), "orig\n");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ckpt, "meta.json"), "utf8")).attempt, 1);

  fs.writeFileSync(path.join(dir, "answer.txt"), "wrecked\n");
  const rolled = runLoop(dir, [
    "--rollback", "--agent", "node -e ''", "--prompt-file", "task.md", "--max", "1", "--no-checkpoints",
  ]);
  assert.equal(rolled.status, 1, rolled.out);
  assert.match(rolled.stdout, /Rolled back to checkpoint attempt 1/);
  assert.equal(fs.readFileSync(path.join(dir, "answer.txt"), "utf8"), "orig\n");
});

test("L7: --agent 'claude -p' runs the preset command and passes the prompt file", (t) => {
  const contract = {
    goal: "preset claude",
    checks: [{
      id: "answer",
      run: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'answer.txt\')&&fs.readFileSync(\'answer.txt\',\'utf8\').trim()===\'preset-ok\'?0:1)"',
      expect: { exit: 0 },
    }],
  };
  const dir = rig(t, contract);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-fake-bin-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const bin = path.join(binDir, "fake-claude");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
fs.writeFileSync("answer.txt", (args.includes("-p") && prompt.includes("TASK-BODY")) ? "preset-ok" : "bad");
`, { mode: 0o755 });

  const r = runLoop(dir, ["--agent", "claude -p", "--prompt-file", "task.md", "--max", "1", "--no-checkpoints"], {
    STEROIDS_CLAUDE_BIN: bin,
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /DONE_PASS/);
  assert.equal(fs.readFileSync(path.join(dir, "answer.txt"), "utf8"), "preset-ok");
});
