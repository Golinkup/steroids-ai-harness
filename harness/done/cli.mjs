// cli.mjs — `run.mjs done <command>`: the enforced "done contract".
//
//   done init [--goal t] [--check cmd]... [--preset node|nextjs|python-uv|rust] [--from-queue <id>] [--web url [--start cmd] [--text s]] [--file p] [--lock]
//   done verify [--json] [--only id]... [--changed-since <ref>]
//                                           exit 0 DONE_PASS | 1 DONE_FAIL | 3 UNVERIFIABLE | 4 TAMPERED | 2 no contract
//                                           --changed-since runs only checks whose declared inputs changed
//                                           since <ref> (unknown mapping runs conservatively); partial-style verdict
//   done lock | unlock                      freeze the contract so the agent can't weaken it
//   done install [--dry-run] [--global]     add the Stop hook to .claude/settings.json (or ~/.claude with --global)
//   done hook [--cli <claude|opencode|gemini|aider|codex>] [--payload <json|file>]
//                                           (D10: one stop-decision path for every CLI;
//                                            default: Claude Code's Stop-hook stdin JSON)
//   done loop --agent "<cmd>" --prompt-file f [--max n]   for agents without hooks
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
  verifyContract, appendLedger, saveLatest, renderSummary, renderFailure, failureSignature,
} from "./verify.mjs";
import { clearState } from "./hook.mjs";
import { runAdapterStop } from "./adapters.mjs";
import { applyToolAllowlist, readToolCalls } from "./allowlist.mjs";
import {
  listChangedFiles, selectChecks, normalizeInputList, hashCheckInputs, projectFileList, updateInputHashCache,
} from "./diff-checks.mjs";

const RUN_MJS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "run.mjs");
const VERIFY_CMD = `node "${RUN_MJS}" done verify`;
const BOOLEAN = new Set(["json", "lock", "force", "dry-run", "quiet", "global"]);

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
  const hasChangedSince = flags["changed-since"] !== undefined;
  const changedSince = one(flags, "changed-since");
  if (hasChangedSince && typeof changedSince !== "string") {
    console.error("--changed-since requires a git ref (e.g. done verify --changed-since HEAD)");
    return 2;
  }
  const isPartial = only.length > 0 || hasChangedSince;
  let report;
  let selection = null;
  let changedInfo = null;
  let ranIds = null;
  let skippedIds = null;
  if (hasChangedSince) {
    // D8: honest failure when git/ref is unusable — never a silent full pass.
    changedInfo = listChangedFiles(root, changedSince);
    if (!changedInfo.ok) { console.error(changedInfo.error); return 2; }
    const baseChecks = only.length ? loaded.contract.checks.filter((c) => only.includes(c.id)) : loaded.contract.checks;
    selection = selectChecks(baseChecks, changedInfo.files, changedSince);
    ranIds = selection.ran.map((x) => x.id);
    skippedIds = selection.skipped.map((x) => x.id);
    // Hash declared inputs into .steroids/input-hashes.json (best effort).
    try {
      const files = projectFileList(root);
      const entries = [];
      const byId = new Map(baseChecks.map((c) => [c.id, c]));
      for (const item of [...selection.ran, ...selection.skipped]) {
        const check = byId.get(item.id);
        if (!check || !normalizeInputList(check.inputs).length) continue;
        const hashed = hashCheckInputs(root, check, files);
        if (!hashed) continue;
        item.digest = hashed.digest;
        item.input_files = hashed.files;
        entries.push({ id: item.id, digest: hashed.digest, files: hashed.files, inputs: normalizeInputList(check.inputs) });
      }
      updateInputHashCache(root, changedSince, entries);
    } catch { /* cache is best effort and never changes the verdict */ }
    report = await verifyContract({ ...loaded.contract, checks: selection.ranChecks }, root);
  } else {
    report = await verifyContract(loaded.contract, root, { only });
  }
  // S2: fold the contract's tool allowlist into full verifies like a failed
  // check (the Stop hook does the same in decideStop). Partials stay pure:
  // a --only or --changed-since run never overwrites latest.json, so it never
  // carries the row.
  if (!isPartial) applyToolAllowlist(report, { allowlist: loaded.contract.tool_allowlist, calls: readToolCalls(root) });
  const tampered = lockStatus(root, loaded.fingerprint) === "tampered";
  const verdict = tampered ? "DONE_TAMPERED" : report.verdict;
  // D4: --only partials are recorded (kind "verify-partial", verdict prefixed
  // PARTIAL_) so the Stop hook / humans can see them, but they never overwrite
  // latest.json and never count as a full verdict — a partial PASS cannot
  // weaken the gate. The hook always re-runs the FULL contract itself.
  const failing = report.results.filter((r) => r.status === "fail").map((r) => r.id);
  if (!isPartial) { saveLatest(root, report, { fingerprint: loaded.fingerprint }); appendLedger(root, { kind: "verify", verdict, failing }); }
  else if (hasChangedSince) {
    appendLedger(root, {
      kind: "verify-partial", verdict: `PARTIAL_${verdict}`,
      ...(only.length ? { only } : {}),
      changed_since: changedSince, changed_files: changedInfo.files.length,
      ran: ranIds, skipped: skippedIds, failing,
    });
  }
  else appendLedger(root, { kind: "verify-partial", verdict: `PARTIAL_${verdict}`, only, failing });
  if (flags.json) {
    const extra = hasChangedSince ? {
      partial: true,
      partial_verdict: `PARTIAL_${verdict}`,
      ledger_kind: "verify-partial",
      changed_since: changedSince,
      resolved_ref: changedInfo.commit,
      changed_files: changedInfo.files,
      ran: selection.ran,
      skipped: selection.skipped,
    } : {};
    console.log(JSON.stringify({ ...extra, verdict, tampered, goal: loaded.contract.goal, ...report }, null, 2));
  }
  else {
    console.log(renderSummary(report));
    if (tampered) console.log(`\n⚠ ${CONTRACT_FILE} changed after it was locked — restore it (git checkout -- ${CONTRACT_FILE}) or re-lock if YOU changed it.`);
    if (hasChangedSince) {
      console.log(`\nRAN (${selection.ran.length}) since ${changedSince}: ${selection.ran.map((x) => `${x.id} — ${x.reason}`).join("; ") || "(none)"}`);
      console.log(`SKIPPED (${selection.skipped.length}): ${selection.skipped.map((x) => `${x.id} — ${x.reason}`).join("; ") || "(none)"}`);
      console.log(`\nPARTIAL_${verdict}`);
    } else console.log(`\n${verdict}`);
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
  const command = `node "${RUN_MJS}" done hook`;
  const already = settings.hooks.Stop.some((g) => (g.hooks || []).some((h) => /done hook/.test(h.command || "")));
  // Reach during work, not only punishment at the end: inject the same
  // context OpenCode gets (rules, lessons, gate state) at session start
  // and a fast short form on every prompt. Fail-open wrapper, capped.
  const ctxCommand = `node "${path.join(path.dirname(RUN_MJS), "done", "claude-context.mjs")}"`;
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

async function cmdHook(root0, { cli, payload } = {}) {
  // D10: one stop-decision path for every CLI. The event arrives on stdin
  // (Claude Code's Stop hook, OpenCode shims) or as --payload — Codex notify
  // hands a JSON string, or a path to a JSON file, in the last argv.
  let raw = {};
  try {
    const text = typeof payload === "string" && payload ? payload : (await readStdin()).trim();
    const s = String(text ?? "").trim();
    if (s) {
      const body = !s.startsWith("{") && fs.existsSync(s) ? fs.readFileSync(s, "utf8") : s;
      raw = JSON.parse(body);
    }
  } catch { /* malformed input: treat as empty */ }
  // The event may carry the project dir (claude: cwd, opencode bus: properties.cwd).
  const cwd = raw?.cwd || raw?.properties?.cwd;
  const root = process.env.CLAUDE_PROJECT_DIR ? root0 : path.resolve(cwd || root0);
  const result = await runAdapterStop({ root, raw, cli, verifyCmd: VERIFY_CMD });
  process.stdout.write(`${JSON.stringify(result.output ?? {})}\n`);
  // Claude Code reads the stdout JSON and ignores the exit code (always 0, as
  // before); every other CLI's stop signal is fire-and-forget (notify /
  // wrappers), so for those the exit code carries the verdict: 0 allow, 1 block.
  return result.adapter && result.adapter !== "claude" && result.action === "block" ? 1 : 0;
}

/** For agents with no hook system: run the agent, verify, feed the failure back, repeat. */
async function cmdLoop(flags, root) {
  const agent = one(flags, "agent"); const pf = one(flags, "prompt-file");
  if (typeof agent !== "string" || typeof pf !== "string") { console.error('usage: done loop --agent "<cmd, may contain {prompt_file}>" --prompt-file task.md [--max 5]'); return 2; }
  const loaded = loadContract(root);
  if (!loaded.ok) { console.error(loaded.exists ? `Invalid contract: ${loaded.errors.join("; ")}` : `No ${CONTRACT_FILE}. Run: done init`); return 2; }
  if (lockStatus(root, loaded.fingerprint) === "tampered") { console.error(`DONE_TAMPERED — ${CONTRACT_FILE} changed after it was locked. Restore it (git checkout -- ${CONTRACT_FILE}) or re-lock if YOU changed it. Loop mode will not enforce a contract the human did not approve.`); return 4; }
  const base = fs.readFileSync(path.resolve(root, pf), "utf8");
  const max = Number(one(flags, "max")) || loaded.contract.limits.max_blocks;
  // Loop budget guard (FEATURES #9): wall-clock bound is enforced here;
  // max_wall_s / max_cost may come from flags or contract limits. Cost is a
  // declared-cost hook (LOOP_ATTEMPT_COST_USD per attempt, set by the agent
  // wrapper) — shell agents report no meter, so unmetered runs count 0.
  const maxWallS = Number(one(flags, "max-wall-s") ?? loaded.contract.limits?.max_wall_s) || 0;
  const maxCost = Number(one(flags, "max-cost") ?? loaded.contract.limits?.max_cost) || 0;
  const startedAt = Date.now();
  let spentUsd = 0;
  const dir = path.join(stateDir(root), "loop"); fs.mkdirSync(dir, { recursive: true });
  let feedback = ""; let lastSig = null; let repeats = 0;
  for (let attempt = 1; attempt <= max; attempt++) {
    if (maxWallS && Date.now() - startedAt > maxWallS * 1000) {
      console.log(`DONE_FAIL — loop budget exhausted (wall-clock ${maxWallS}s, attempt ${attempt})`);
      return 1;
    }
    if (maxCost && spentUsd >= maxCost) {
      console.log(`DONE_FAIL — loop budget exhausted (cost $${maxCost}, spent $${spentUsd})`);
      return 1;
    }
    const prompt = feedback ? `${base}\n\n---\n${feedback}\n` : base;
    const promptFile = path.join(dir, `prompt-${attempt}.md`); fs.writeFileSync(promptFile, prompt);
    const usesFile = agent.includes("{prompt_file}");
    console.error(`\n[steroids] attempt ${attempt}/${max}: running agent`);
    spawnSync(agent.split("{prompt_file}").join(`"${promptFile}"`), {
      shell: true, cwd: root, stdio: [usesFile ? "inherit" : "pipe", "inherit", "inherit"], input: usesFile ? undefined : prompt,
      env: { ...process.env, STEROIDS_PROMPT_FILE: promptFile, STEROIDS_ATTEMPT: String(attempt) },
    });
    spentUsd += Number(process.env.LOOP_ATTEMPT_COST_USD) || 0;
    const report = await verifyContract(loaded.contract, root);
    // S2: loop-driven agents (gemini/aider/pipe-mode) get the same outcome-side
    // allowlist enforcement the Stop hook has — violations fail the attempt.
    applyToolAllowlist(report, { allowlist: loaded.contract.tool_allowlist, calls: readToolCalls(root) });
    saveLatest(root, report, { fingerprint: loaded.fingerprint });
    appendLedger(root, { kind: "loop", attempt, verdict: report.verdict, failing: report.results.filter((r) => r.status === "fail").map((r) => r.id) });
    console.error(renderSummary(report));
    if (report.verdict === "DONE_PASS") { console.log("DONE_PASS"); return 0; }
    if (report.verdict === "DONE_UNVERIFIABLE") { console.log("DONE_UNVERIFIABLE (a human must verify)"); return 3; }
    const sig = failureSignature(report); repeats = sig === lastSig ? repeats + 1 : 1; lastSig = sig;
    feedback = renderFailure(report, { goal: loaded.contract.goal, attempt, max, repeats, verifyCmd: VERIFY_CMD });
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
    case "hook": return cmdHook(root, { cli: one(flags, "cli"), payload: one(flags, "payload") });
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

  done init [--goal t] [--check cmd]... [--preset node|nextjs|python-uv|rust] [--from-queue <id>] [--web url [--start cmd] [--text s]] [--file p] [--lock]
  done verify [--json] [--only id] [--changed-since <ref>]
                                       exit 0 PASS | 1 FAIL | 3 UNVERIFIABLE | 4 TAMPERED | 2 no contract
                                       --changed-since <ref>  run only checks whose declared inputs changed (partial; never overwrites latest.json)
  done lock | unlock                   freeze / release the contract
  done install [--dry-run] [--global]  add the Stop hook to .claude/settings.json (or ~/.claude with --global)
  done hook [--cli claude|opencode|gemini|aider|codex] [--payload <json|file>]   one stop decision for every CLI
  done loop --agent "<cmd>" --prompt-file task.md [--max n]   for agents without hooks
  done status | reset`);
      return sub ? 2 : 0;
  }
}
