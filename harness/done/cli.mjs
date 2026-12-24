// cli.mjs — `run.mjs done <command>`: the enforced "done contract".
//
//   done init [--goal t] [--check cmd]... [--preset node|nextjs|python-uv|rust] [--from-queue <id>] [--web url [--start cmd] [--text s] [--selector css]... [--no-console-errors]] [--file p] [--lock]
//   done verify [--json] [--only id]... [--changed-since <ref>]     exit 0 DONE_PASS | 1 DONE_FAIL | 3 UNVERIFIABLE | 4 TAMPERED | 2 no contract
//   done lock | unlock                      freeze the contract so the agent can't weaken it
//   done install [--dry-run] [--global]     add the Stop hook to .claude/settings.json (or ~/.claude with --global)
//   done hook                               (called by Claude Code; reads the hook JSON on stdin)
//   done loop --agent "<cmd>" --prompt-file f [--max n] [--lanes N] [--verbose] [--resume]
//          [--rollback [n]] [--max-wall-s s] [--max-cost usd] [--no-checkpoints]
//          for agents without hooks; --agent accepts presets (opencode, claude -p, ...)
//   done status | reset

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  CONTRACT_FILE, loadContract, writeContract, lock, unlock, lockStatus, projectRoot, stateDir, contractPath,
} from "./contract.mjs";
import { expandPreset } from "./presets.mjs";
import {
  verifyContract, appendLedger, saveLatest, renderSummary, renderFailure, failureSignature, failureSummaryLine,
} from "./verify.mjs";
import { decideStop, toHookOutput, clearState, hookCommand, shellQuote } from "./hook.mjs";
import { emitJson } from "../cli/json-output.mjs";
import { resolveAgentCommand } from "./loop-adapters.mjs";
import { runAgentAttempt } from "./loop-runner.mjs";
import { readLoopLedger, createFeedbackLimiter } from "./loop-core.mjs";
import { pickBestLane } from "./loop-lanes.mjs";
import {
  snapshotWorktree, restoreCheckpoint, resolveRollbackAttempt, checkpointsRoot,
  copyWorktree, hashWorktree, applyWorktreeDiff,
} from "./loop-checkpoint.mjs";

const RUN_MJS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "run.mjs");
const VERIFY_CMD = `node "${RUN_MJS}" done verify`;
const BOOLEAN = new Set(["json", "lock", "force", "dry-run", "quiet", "global", "verbose", "resume", "no-checkpoints", "no-console-errors"]);

export function parseArgs(argv) {
  const flags = {}; const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    let val = eq > 0 ? a.slice(eq + 1) : true;
    if (eq < 0 && !BOOLEAN.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) val = argv[++i];
    (flags[key] ??= []).push(val);
  }
  return { flags, positional };
}
const one = (f, k) => (f[k] ? f[k][f[k].length - 1] : undefined);
const many = (f, k) => (f[k] || []).filter((v) => typeof v === "string");

async function readStdin() {
  if (process.stdin.isTTY) return "";
  let s = ""; process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "check";

/** Look at the project and guess sensible checks, so `done init` works with zero arguments. */
export function detectChecks(root) {
  const found = [];
  const has = (f) => fs.existsSync(path.join(root, f));
  if (has("package.json")) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts || {};
      if (s.test && !/no test specified/i.test(s.test)) found.push("npm test");
      if (s.build) found.push("npm run build");
      if (s.lint) found.push("npm run lint");
    } catch { /* unreadable package.json: skip */ }
  }
  if (has("pytest.ini") || has("pyproject.toml") || has("tox.ini") || has("tests")) found.push("python3 -m pytest -q");
  if (has("Cargo.toml")) found.push("cargo test");
  if (has("go.mod")) found.push("go test ./...");
  if (has("Makefile") && /^test:/m.test(fs.readFileSync(path.join(root, "Makefile"), "utf8"))) found.push("make test");
  return [...new Set(found)];
}

function cmdInit(flags, root) {
  if (fs.existsSync(contractPath(root)) && !flags.force) {
    console.error(`${CONTRACT_FILE} already exists. Use --force to overwrite.`); return 2;
  }
  const checks = []; const used = new Set();
  const add = (c) => { let id = c.id, n = 2; while (used.has(id)) id = `${c.id}-${n++}`; used.add(id); checks.push({ ...c, id }); };

  let presetGoal = "";
  let detected = false;
  const fromQueue = one(flags, "from-queue");
  if (typeof fromQueue === "string") {
    const queueFile = process.env.STEROIDS_QUEUE_FILE || path.join(process.env.HOME || "/home/twig", ".local/state/steroids-247/queue.json");
    let item = null;
    try { item = (JSON.parse(fs.readFileSync(queueFile, "utf8")).items || []).find((i) => i.id === fromQueue); } catch { /* unreadable below */ }
    if (!item) { console.error(`Queue item ${fromQueue} not found in ${queueFile}. List: node ~/bin/steroids-queue.mjs list`); return 2; }
    let skipped = 0;
    for (const c of item.checks || []) {
      const raw = typeof c === "string" ? c : (c && typeof c === "object" ? (c.cmd || c.run || "") : "");
      const m = String(raw).match(/^\s*(?:cmd|run):\s*([\s\S]+)$/);
      const run = m ? m[1].trim() : "";
      if (!run) { skipped += 1; continue; }
      add({ id: slug(run), run });
    }
    if (skipped) console.error(`Skipped ${skipped} prose check(s) — a contract needs runnable "cmd: <shell>" checks.`);
    if (!checks.length) { console.error(`Queue item ${fromQueue} has no runnable checks. Rewrite its checks as "cmd: <shell>" first.`); return 2; }
    presetGoal = item.goal || "";
    if (item.workdir) console.error(`Note: queue workdir "${item.workdir}" ignored — the contract is written to the current project (${root}). Run this from the project dir the checks belong to.`);
  } else if (typeof one(flags, "preset") === "string") {
    const preset = one(flags, "preset");
    const p = expandPreset(preset, root);
    if (p.error) { console.error(p.error); return 2; }
    for (const c of p.checks) add({ ...c, id: c.id || slug(c.run || c.url || c.path || "check") });
    presetGoal = p.goal;
  } else {
    let cmds = many(flags, "check");
    if (!cmds.length && !one(flags, "web") && !many(flags, "file").length) { cmds = detectChecks(root); detected = true; }
    for (const run of cmds) add({ id: slug(run), run });
  }

  const web = one(flags, "web");
  if (typeof web === "string") {
    const c = { id: "web", type: "web", url: web, assert: { non_empty: true } };
    if (typeof one(flags, "start") === "string") c.start = one(flags, "start");
    const texts = many(flags, "text"); if (texts.length) c.assert.text_contains = texts.length === 1 ? texts[0] : texts;
    // B1: --selector (repeatable) and --no-console-errors plumb into web asserts.
    const selectors = many(flags, "selector");
    if (selectors.length) c.assert.selector = selectors.length === 1 ? selectors[0] : selectors;
    if (flags["no-console-errors"]) c.assert.no_console_errors = true;
    add(c);
  }
  for (const p of many(flags, "file")) add({ id: `file-${slug(p)}`, type: "file", path: p });

  if (!checks.length) {
    console.error("No checks given and none detected. Example:\n  done init --goal \"login works\" --check \"npm test\" --web http://localhost:3000 --start \"npm start\"\n  or start from a preset: done init --preset node|nextjs|python-uv|rust");
    return 2;
  }
  const mb = Number(one(flags, "max-blocks"));
  const contract = { goal: String(one(flags, "goal") || presetGoal || ""), checks, limits: { max_blocks: mb > 0 ? mb : 12 } };
  writeContract(root, contract);
  console.log(`Wrote ${CONTRACT_FILE}${detected ? " (checks auto-detected — edit to taste)" : ""}:`);
  for (const c of checks) console.log(`  • ${c.id}: ${c.run || c.url || c.path}`);
  if (flags.lock) { const l = loadContract(root); lock(root, l.fingerprint, l.contract.limits.max_blocks); console.log("Locked."); }
  console.log("\nNext:\n  1. node harness/run.mjs done lock       # freeze it so the agent can't weaken the checks\n  2. node harness/run.mjs done install    # make the agent unable to stop until it passes\n  3. node harness/run.mjs done verify     # try it yourself");
  return 0;
}

async function cmdVerify(flags, root) {
  const loaded = loadContract(root);
  if (!loaded.exists) { console.error(`No ${CONTRACT_FILE} here. Create one: done init`); return 2; }
  if (!loaded.ok) { console.error(`Invalid contract:\n  - ${loaded.errors.join("\n  - ")}`); return 2; }
  const only = many(flags, "only");
  const changedSince = one(flags, "changed-since");
  const report = await verifyContract(loaded.contract, root, { only, changedSince });
  const tampered = lockStatus(root, loaded.fingerprint) === "tampered";
  const verdict = tampered ? "DONE_TAMPERED" : report.verdict;
  // D4: --only partials are recorded (kind "verify-partial", verdict prefixed
  // PARTIAL_) so the Stop hook / humans can see them, but they never overwrite
  // latest.json and never count as a full verdict — a partial PASS cannot
  // weaken the gate. The hook always re-runs the FULL contract itself.
  if (!only.length) {
    saveLatest(root, report, { fingerprint: loaded.fingerprint });
    appendLedger(root, { kind: "verify", verdict, failing: report.results.filter((r) => r.status === "fail").map((r) => r.id) });
    // E1: one evidence-bundle.zip per full verify run (report + screenshots +
    // video/HAR/trees when present). Best-effort: bundling never changes verdicts.
    try {
      const { bundleVerifyEvidence } = await import("../evidence.mjs");
      bundleVerifyEvidence(root, report);
    } catch { /* evidence bundling is best-effort */ }
  } else appendLedger(root, { kind: "verify-partial", verdict: `PARTIAL_${verdict}`, only, failing: report.results.filter((r) => r.status === "fail").map((r) => r.id) });
  if (flags.json) emitJson({ verdict, tampered, goal: loaded.contract.goal, ...report });
  else {
    console.log(renderSummary(report));
    if (tampered) console.log(`\n⚠ ${CONTRACT_FILE} changed after it was locked — restore it (git checkout -- ${CONTRACT_FILE}) or re-lock if YOU changed it.`);
    console.log(`\n${verdict}`);
  }
  return tampered ? 4 : { DONE_PASS: 0, DONE_FAIL: 1, DONE_UNVERIFIABLE: 3 }[report.verdict];
}

function cmdStatus(root) {
  const loaded = loadContract(root);
  if (!loaded.exists) { console.log(`no contract (${CONTRACT_FILE} not found) — the Stop hook is a no-op here`); return 0; }
  if (!loaded.ok) { console.log(`contract INVALID: ${loaded.errors.join("; ")}`); return 2; }
  console.log(`goal:   ${loaded.contract.goal || "(none)"}`);
  console.log(`checks: ${loaded.contract.checks.map((c) => c.id).join(", ")}`);
  console.log(`lock:   ${lockStatus(root, loaded.fingerprint)}   max_blocks: ${loaded.contract.limits.max_blocks}`);
  try {
    const lines = fs.readFileSync(path.join(stateDir(root), "ledger.jsonl"), "utf8").trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]);
    console.log(`last:   ${last.verdict} at ${last.ts} (${lines.length} ledger entries)`);
  } catch { console.log("last:   never verified"); }
  const escalatedPath = path.join(stateDir(root), "ESCALATED.md");
  if (fs.existsSync(escalatedPath)) {
    // D12: name the exact evidence + the smallest human step, not just a file.
    console.log(`⚠ ESCALATED — ${path.relative(root, escalatedPath)}`);
    try {
      const latest = JSON.parse(fs.readFileSync(path.join(stateDir(root), "evidence", "latest.json"), "utf8"));
      const failing = (latest.results || []).filter((r) => r.status === "fail");
      if (failing.length) console.log(`  still failing: ${failing.map((r) => `${r.id} (${r.detail})`).join("; ")}`);
      if (latest.startedAt) console.log(`  last verified: ${latest.startedAt}`);
    } catch { /* no captured report — the ESCALATED.md text is the evidence */ }
    console.log(`  smallest next step: read ${path.relative(root, escalatedPath)}, fix the checks above, then \`node harness/run.mjs done verify\` — or \`done reset\` if a human accepts the risk.`);
  }
  return 0;
}

function cmdInstall(flags, root) {
  // --global targets ~/.claude/settings.json (the hook is a no-op in projects
  // without a contract, so one global install covers every queued workdir;
  // per-project installs dirty each workdir's git tree). Backup-first.
  const file = flags.global
    ? path.join(process.env.HOME || "/home/twig", ".claude", "settings.json")
    : path.join(root, ".claude", "settings.json");
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (fs.existsSync(file)) { console.error(`${file} exists but is not valid JSON (${e.message}). Fix it first; not touching it.`); return 2; } }
  settings.hooks ??= {}; settings.hooks.Stop ??= [];
  const command = hookCommand(RUN_MJS);
  const already = settings.hooks.Stop.some((g) => (g.hooks || []).some((h) => /done hook/.test(h.command || "")));
  // Reach during work, not only punishment at the end: inject the same
  // context OpenCode gets (rules, lessons, gate state) at session start
  // and a fast short form on every prompt. Fail-open wrapper, capped.
  const ctxCommand = `node ${shellQuote(path.join(path.dirname(RUN_MJS), "done", "claude-context.mjs"))}`;
  const hasCtx = (ev) => (settings.hooks[ev] || []).some((g) => (g.hooks || []).some((h) => /claude-context/.test(h.command || "")));
  const willAdd = !already || !hasCtx("SessionStart") || !hasCtx("UserPromptSubmit");
  if (!already) settings.hooks.Stop.push({ hooks: [{ type: "command", command, timeout: 900 }] });
  if (!hasCtx("SessionStart")) (settings.hooks.SessionStart ??= []).push({ hooks: [{ type: "command", command: ctxCommand, timeout: 30 }] });
  if (!hasCtx("UserPromptSubmit")) (settings.hooks.UserPromptSubmit ??= []).push({ hooks: [{ type: "command", command: ctxCommand, timeout: 30 }] });
  if (flags["dry-run"]) { console.log(JSON.stringify(settings, null, 2)); return 0; }
  if (!willAdd) { console.log(`Stop hook already installed in ${file}`); return 0; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().slice(0, 10)}`);
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  console.log(already ? `Updated hooks in ${file}` : `Installed Stop hook in ${file}`);
  console.log("Also installed SessionStart + UserPromptSubmit context hooks (claude-context.mjs, fail-open).");
  console.log("The agent will now refuse to finish while steroids.contract.json fails. (No contract = no effect.)");
  return 0;
}

async function cmdHook(root0) {
  let input = {};
  try { const raw = (await readStdin()).trim(); if (raw) input = JSON.parse(raw); } catch { /* malformed input: treat as empty */ }
  const root = process.env.CLAUDE_PROJECT_DIR ? root0 : path.resolve(input.cwd || root0);
  let decision;
  try { decision = await decideStop({ root, input, verifyCmd: VERIFY_CMD }); }
  catch (e) { decision = { action: "allow", message: `steroids: hook crashed and is NOT enforcing (${String(e.message).slice(0, 160)})` }; }
  process.stdout.write(`${JSON.stringify(toHookOutput(decision))}\n`);
  return 0;
}

/**
 * For agents with no hook system: run the agent, verify, feed the failure
 * back, repeat. Wiring (ROADMAP L1–L7):
 *   L1 --lanes N — N isolated worktree copies run the same contract in
 *      parallel; the first DONE_PASS wins, its diff is adopted, the rest are
 *      aborted. With no pass, lanes are ranked with probe.mjs TAP scoring.
 *   L2 --max-wall-s / --max-cost — hard wall deadline per attempt plus cost
 *      parsed from the agent's own output lines (plus LOOP_ATTEMPT_COST_USD
 *      declared by a wrapper). Fail-closed.
 *   L3 --verbose — agent stdout/stderr tee'd live to the terminal as well as
 *      the attempt log (default: buffered into .steroids/loop/attempt-*.log).
 *   L4 --resume — continue from the attempt counter in .steroids/ledger.jsonl
 *      after a crash, carrying spent cost and the last failure context.
 *   L5 failure context — huge tails truncated, repeated failure blocks
 *      deduped/condensed before re-prompting (loop-core limiter).
 *   L6 checkpoints — each attempt snapshots the worktree under
 *      .steroids/loop/checkpoints/attempt-<n>; --rollback [n] restores one.
 *   L7 --agent opencode | claude -p — preset map expands to real CLIs.
 */
async function cmdLoop(flags, root) {
  const agentSpecs = many(flags, "agent"); const pf = one(flags, "prompt-file");
  if (!agentSpecs.length || typeof pf !== "string") { console.error('usage: done loop --agent "<cmd, may contain {prompt_file}, or preset: opencode|claude -p>" --prompt-file task.md [--max 5] [--lanes N] [--verbose] [--resume] [--rollback [n]] [--max-wall-s s] [--max-cost usd] [--no-checkpoints]'); return 2; }
  const loaded = loadContract(root);
  if (!loaded.ok) { console.error(loaded.exists ? `Invalid contract: ${loaded.errors.join("; ")}` : `No ${CONTRACT_FILE}. Run: done init`); return 2; }
  if (lockStatus(root, loaded.fingerprint) === "tampered") { console.error(`DONE_TAMPERED — ${CONTRACT_FILE} changed after it was locked. Restore it (git checkout -- ${CONTRACT_FILE}) or re-lock if YOU changed it. Loop mode will not enforce a contract the human did not approve.`); return 4; }
  const base = fs.readFileSync(path.resolve(root, pf), "utf8");
  const max = Number(one(flags, "max")) || loaded.contract.limits.max_blocks;
  // Loop budget guard (FEATURES #9 + L2): wall-clock bound and cost bound.
  // max_wall_s / max_cost may come from flags or contract limits. Cost is the
  // max USD line parsed from the attempt's output plus LOOP_ATTEMPT_COST_USD
  // (declared by an agent wrapper); unmetered runs count 0.
  const maxWallS = Number(one(flags, "max-wall-s") ?? loaded.contract.limits?.max_wall_s) || 0;
  const maxCost = Number(one(flags, "max-cost") ?? loaded.contract.limits?.max_cost) || 0;
  const lanes = Math.max(1, Math.min(8, Math.trunc(Number(one(flags, "lanes"))) || 1));
  const verbose = one(flags, "verbose") !== undefined;
  const wantCheckpoints = one(flags, "no-checkpoints") === undefined;

  // L6 rollback: restore a snapshot before starting (--rollback = latest).
  if (one(flags, "rollback") !== undefined) {
    const n = resolveRollbackAttempt(root, one(flags, "rollback"));
    if (!n) { console.error(`--rollback: no checkpoint under ${checkpointsRoot(root)}`); return 2; }
    const r = restoreCheckpoint(root, n);
    console.log(`Rolled back to checkpoint attempt ${n} (${r.restored} files restored).`);
  }

  // L4 resume: continue from the ledger's attempt counter after a crash.
  const ledger = readLoopLedger(path.join(stateDir(root), "ledger.jsonl"));
  let startAttempt = 1;
  let spentUsd = ledger.spentUsd;
  if (one(flags, "resume") !== undefined && ledger.lastAttempt > 0) {
    startAttempt = ledger.lastAttempt + 1;
    console.error(`[steroids] --resume: ledger shows ${ledger.lastAttempt} attempt(s); resuming at ${startAttempt}${spentUsd > 0 ? ` with $${spentUsd} already spent` : ""}`);
  }
  if (startAttempt > max) { console.log(`DONE_FAIL — attempt budget already exhausted (${startAttempt - 1} recorded, max ${max})`); return 1; }

  // L5/L4: the limiter bounds + dedupes failure context across attempts; when
  // resuming, rebuild the first feedback from the last captured evidence.
  const limiter = createFeedbackLimiter();
  let feedback = "";
  let resumedSig = null;
  if (one(flags, "resume") !== undefined) {
    try {
      const latest = JSON.parse(fs.readFileSync(path.join(stateDir(root), "evidence", "latest.json"), "utf8"));
      if (latest && Array.isArray(latest.results) && latest.results.some((r) => r.status === "fail")) {
        resumedSig = failureSignature(latest);
        feedback = limiter.prepare(renderFailure(latest, { goal: loaded.contract.goal, verifyCmd: VERIFY_CMD }), {
          signature: resumedSig, attempt: startAttempt - 1,
        }).text;
      }
    } catch { /* no prior evidence — resume with the bare task */ }
  }

  // L7: expand agent presets (opencode, claude -p, ...) to real CLI commands.
  const variants = agentSpecs.map((spec) => resolveAgentCommand(spec, { env: process.env }));
  const dir = path.join(stateDir(root), "loop"); fs.mkdirSync(dir, { recursive: true });
  const startedAt = Date.now();
  const wallDeadline = maxWallS ? startedAt + maxWallS * 1000 : 0;
  let baseline = wantCheckpoints || lanes > 1 ? hashWorktree(root) : null;
  let lastSig = resumedSig; let repeats = 0;
  const failureHistory = [];

  for (let attempt = startAttempt; attempt <= max; attempt++) {
    if (maxWallS && Date.now() >= wallDeadline) {
      console.log(`DONE_FAIL — loop budget exhausted (wall-clock ${maxWallS}s, attempt ${attempt})`);
      return 1;
    }
    if (maxCost && spentUsd >= maxCost) {
      console.log(`DONE_FAIL — loop budget exhausted (cost $${maxCost}, spent $${Math.round(spentUsd * 1e6) / 1e6})`);
      return 1;
    }
    const prompt = feedback ? `${base}\n\n---\n${feedback}\n` : base;
    const promptFile = path.join(dir, `prompt-${attempt}.md`); fs.writeFileSync(promptFile, prompt);
    const quotedPrompt = shellQuote(promptFile);
    console.error(`\n[steroids] attempt ${attempt}/${max}: running agent${lanes > 1 ? ` in ${lanes} lane(s)` : ""}`);

    // L1/L3: run the attempt (possibly in parallel isolated lanes) with a
    // shared wall deadline; a lane that reaches DONE_PASS aborts the others.
    const ctrl = new AbortController();
    const laneDirs = [];
    const jobs = [];
    for (let i = 0; i < lanes; i++) {
      const spec = variants[i % variants.length];
      const cmd = spec.split("{prompt_file}").join(quotedPrompt);
      const usesFile = spec.includes("{prompt_file}");
      let cwd = root;
      if (lanes > 1) {
        const laneDir = path.join(dir, "lanes", `attempt-${attempt}-lane-${i + 1}`);
        copyWorktree(root, laneDir);
        laneDirs[i] = laneDir;
        cwd = laneDir;
      }
      jobs.push({
        lane: i + 1,
        cwd,
        promise: runAgentAttempt({
          cmd, cwd, prompt, promptFile, usesFile, attempt,
          lane: lanes > 1 ? i + 1 : 0, laneCount: lanes,
          env: process.env,
          logFile: path.join(dir, `attempt-${attempt}${lanes > 1 ? `-lane-${i + 1}` : ""}.log`),
          verbose, wallDeadline, signal: ctrl.signal,
        }),
      });
    }

    let firstPass = -1;
    const outcomes = await Promise.all(jobs.map(async (job) => {
      const result = await job.promise;
      let report = null;
      if (!result.aborted && !result.spawnError && lanes > 1) {
        try { report = await verifyContract(loaded.contract, job.cwd); } catch { report = null; }
        if (report?.verdict === "DONE_PASS" && firstPass < 0) { firstPass = job.lane; ctrl.abort(); }
      }
      return { ...job, result, report };
    }));
    const cleanupLanes = () => {
      for (const laneDir of laneDirs) { try { fs.rmSync(laneDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
    };

    const attemptCost = outcomes.reduce((sum, o) => sum + (o.result.costUsd || 0), 0)
      + (Number(process.env.LOOP_ATTEMPT_COST_USD) || 0);
    spentUsd += attemptCost;

    let report;
    if (lanes === 1) {
      const killed = outcomes[0]?.result;
      if (killed?.budget === "wall") {
        console.log(`DONE_FAIL — loop budget exhausted (wall-clock ${maxWallS}s, attempt ${attempt})`);
        return 1;
      }
      report = await verifyContract(loaded.contract, root);
    } else {
      // Lane copies must survive until the winning diff is adopted; they are
      // removed on every path out of this branch (finally), including the
      // wall-budget abort.
      try {
        const verified = outcomes.filter((o) => o.report);
        const bestLane = verified.length
          ? pickBestLane(verified.map((o) => ({ lane: o.lane, report: o.report, ms: o.result?.wallMs || 0 }))).lane
          : null;
        const winnerLane = firstPass > 0 ? firstPass : bestLane;
        const winner = winnerLane ? outcomes.find((o) => o.lane === winnerLane) : null;
        if (winner) {
          console.error(`[steroids] adopting lane ${winner.lane}${firstPass > 0 ? " (first to DONE_PASS)" : " (best probe score; no lane passed)"}`);
          const adoption = applyWorktreeDiff({ fromDir: winner.cwd, toDir: root, baseline, protect: [CONTRACT_FILE] });
          for (const rel of adoption.skipped) console.error(`[steroids] lane diff skipped protected/unsafe path: ${rel}`);
          // Later attempts diff against the post-adoption state, not the
          // pre-loop one.
          baseline = hashWorktree(root);
        } else if (outcomes.some((o) => o.result.budget === "wall")) {
          console.log(`DONE_FAIL — loop budget exhausted (wall-clock ${maxWallS}s, attempt ${attempt})`);
          return 1;
        }
      } finally {
        cleanupLanes();
      }
      report = await verifyContract(loaded.contract, root);
    }

    saveLatest(root, report, { fingerprint: loaded.fingerprint });
    appendLedger(root, {
      kind: "loop", attempt, verdict: report.verdict,
      failing: report.results.filter((r) => r.status === "fail").map((r) => r.id),
      costUsd: Math.round(attemptCost * 1e6) / 1e6,
      ...(lanes > 1 ? { lanes, winnerLane: firstPass > 0 ? firstPass : null } : {}),
    });
    // L6: snapshot after every attempt (including a pass) so any attempt can
    // be rolled back with --rollback [n].
    if (wantCheckpoints) {
      try { snapshotWorktree(root, attempt, { verdict: report.verdict, costUsd: Math.round(attemptCost * 1e6) / 1e6, ...(lanes > 1 ? { lanes, winnerLane: firstPass > 0 ? firstPass : null } : {}) }); }
      catch (e) { console.error(`[steroids] checkpoint attempt ${attempt} failed: ${String(e?.message || e).slice(0, 160)}`); }
    }
    console.error(renderSummary(report));
    if (report.verdict === "DONE_PASS") { console.log("DONE_PASS"); return 0; }
    if (report.verdict === "DONE_UNVERIFIABLE") { console.log("DONE_UNVERIFIABLE (a human must verify)"); return 3; }

    // L5: bound + dedupe the failure context before it goes into the next prompt.
    const sig = failureSignature(report); repeats = sig === lastSig ? repeats + 1 : 1; lastSig = sig;
    feedback = limiter.prepare(
      renderFailure(report, { goal: loaded.contract.goal, attempt, max, repeats, verifyCmd: VERIFY_CMD, history: failureHistory.slice(-2) }),
      { signature: sig, attempt },
    ).text;
    failureHistory.push(failureSummaryLine(report));
    if (maxCost && spentUsd >= maxCost) {
      console.log(`DONE_FAIL — loop budget exhausted (cost $${maxCost}, spent $${Math.round(spentUsd * 1e6) / 1e6})`);
      return 1;
    }
  }
  console.log(`DONE_FAIL — still failing after ${max} attempts; escalating to a human`);
  return 1;
}

export async function main(argv) {
  const [sub, ...rest] = argv;
  const { flags } = parseArgs(rest);
  const root = projectRoot();
  switch (sub) {
    case "init": return cmdInit(flags, root);
    case "verify": return cmdVerify(flags, root);
    case "status": return cmdStatus(root);
    case "install": return cmdInstall(flags, root);
    case "hook": return cmdHook(root);
    case "loop": return cmdLoop(flags, root);
    case "lock": {
      const l = loadContract(root);
      if (!l.ok) { console.error(l.exists ? `Invalid contract: ${l.errors.join("; ")}` : `No ${CONTRACT_FILE}. Run: done init`); return 2; }
      lock(root, l.fingerprint, l.contract.limits.max_blocks); console.log("Locked. If the contract changes, the Stop hook blocks until it is restored or you run `done lock` again."); return 0;
    }
    case "unlock": console.log(unlock(root) ? "Unlocked." : "Was not locked."); return 0;
    case "reset": clearState(root); appendLedger(root, { kind: "stop", verdict: "RESET" }); try { fs.rmSync(path.join(stateDir(root), "ESCALATED.md"), { force: true }); } catch { /* ignore */ } console.log("Cleared block counters."); return 0;
    default:
      console.log(`steroids done — an agent cannot say "done" until independent checks pass.

  done init [--goal t] [--check cmd]... [--preset node|nextjs|python-uv|rust] [--from-queue <id>] [--web url [--start cmd] [--text s] [--selector css]... [--no-console-errors]] [--file p] [--lock]
  done verify [--json] [--only id] [--changed-since <ref>]     exit 0 PASS | 1 FAIL | 3 UNVERIFIABLE | 4 TAMPERED | 2 no contract
  done lock | unlock                   freeze / release the contract
  done install [--dry-run] [--global]  add the Stop hook to .claude/settings.json (or ~/.claude with --global)
  done loop --agent "<cmd>" --prompt-file task.md [--max n]   for agents without hooks
  done status | reset`);
      return sub ? 2 : 0;
  }
}
