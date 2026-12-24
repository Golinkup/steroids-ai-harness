#!/usr/bin/env node
import { NODE } from '../node-bin.mjs';
// run.mjs — runs the OpenCode plugins from a shell, which is how Steroids uses
// them. OpenCode gave them a live session; this gives them a process.
//
//   node run.mjs done <init|verify|lock|install|hook|loop|status>   enforced "done contract" — start here
//   node run.mjs context [--text "..."]   print the rules + lessons + gate they inject
//   node run.mjs lessons [--json] [--days 30]
//                                       mine the ledgers into at most 3 rules
//   node run.mjs probe --a "cmd" --b "cmd" [--name id] [--cwd dir]
//                                       run both, keep the better TAP/score (0 win, 3 tie)
//   node run.mjs check <path...>          enforcement: exit 2 if blocked
//   node run.mjs gate                     exit 1 while below the Laya threshold
//   node run.mjs status                   one-line state, always exit 0
//   node run.mjs doctor [--json]          environment + gate diagnosis (exit 1 = fail/gate closed)
//   node run.mjs sessions                 list session IDs seen by the harness
//   node run.mjs pin --session <id> --task <id> --goal "..." [--checks a b]
//   node run.mjs craft --target <url> --build <url> [--artifact <path>] [--problem <text>]
//                                       REA -> parity -> SIM memory handoff, one command
//   node run.mjs browser --goal <text> --elements <file.json> [--page <text>] [--history <file.json>]
//                                       Laya picks the next browser action in one forward pass
//
// Exit codes are the point: `check` and `gate` are usable in a shell `&&` chain.
// `gate` fails closed: a VM status cache older than 15 minutes is not a pass.

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { formatAge, GATE_FILE, localGateOpen, localVerdict } from "./gate-cache.mjs";
import { runDoctor } from "./doctor.mjs";
import { findLib, importLib } from "./paths.mjs";
import { buildLessons, renderLessons, readJsonl, GATE_FAIL_FILE, LAYA_CHECKIN_FILE, recordGateFail } from "./lessons.mjs";
import { probePair, recordProbe, describeProbe, PROBE_FILE } from "./probe.mjs";
import { rulesSnippet, packContext } from "./core/rules-core.mjs";
import { staleCacheAge } from "./core/gate-core.mjs";
import { clmAvailability, afterGate, rankTrajectories } from "./core/after-gate.mjs";
import { AgentMemory } from "./core/memory.mjs";
import { createConsolidation } from "./core/consolidation.mjs";
import { evidencePathFor, readEvidence, evidenceStatus, comparePathFor, parityStatus, imageProofOf, sha256Of, snapshotMcpServer } from "./evidence.mjs";
import { ServerRegistry } from "./core/server-registry.mjs";
import { basicMemoryStatus, basicMemoryConfig, connectBasicMemory, listMcpItems, callMcpTool, readMcpResource } from "./core/mcp-client.mjs";
import { spawnSync } from "node:child_process";
import { checkSpec, pinStatus } from "./auto-rate.mjs";
import path from "node:path";
import { projectRoot } from "./done/contract.mjs";
import { createCtx, contextEvent, promptEvent, runHooks } from "./ctx-shim.mjs";
import { randomUUID as uuidv4 } from 'node:crypto';
import { emitJson, stableStringify } from "./cli/json-output.mjs";

// ../.. consumer: evals/ lives beside the harness on a host, beside harness/ here.
const { activeState, verify, taskPolicy, taskFileFor, writeTask, taskFingerprint, LEDGER_FILE } =
  await importLib("evals/harness-score.mjs");

const HOME = process.env.HOME || "/home/twig";
const root = projectRoot();
// REA provider wiring: local Ghidra + a Node build that meets REA's version floor.
// Both live under ~/.local/lib/rea; nothing here touches the system runtime.
const REA_LIB = path.join(HOME, ".local", "lib", "rea");
const REA_NODE = path.join(REA_LIB, "node-v22.23.5-linux-x64", "bin", "node");
const GHIDRA_DIR = path.join(REA_LIB, "ghidra_12.1.4_PUBLIC");
// SIM ledger: MIT implementation of the record format in arXiv:2611.18856.
const SIM_CLI = path.join(HOME, ".local/bin/sim");
// Craft Anything (the desktop app's CLI). It runs on the SAME Ghidra as REA:
// ~/Library/Application Support/craft-anything/config.toml points engines.ghidra
// at ~/.local/lib/rea/ghidra_12.1.4_PUBLIC.
const CANY_CLI = "/Applications/Craft Anything.app/Contents/MacOS/craft-anything-cli";
const CANY_PROJECT = path.join(HOME, "harness-craft-anything");
const SIM_DIR = path.join(HOME, ".local/state/sim-ledger");
// Skill trace: the only thing laya-rate accepts as skill evidence. Written by
// `run.mjs skill <name>`, which is the load action, not a later claim.
const SKILL_TRACE = path.join(HOME, ".steroids/harness/skill-trace.jsonl");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const PLUGIN_DIR = path.join(HERE, "plugins");

// The plugins hardcode /home/TWIG; keep the reasoner's HTTP port off the one
// OpenCode may be holding.
process.env.LAYA_REASON_PORT ||= "18767";

const argv = process.argv.slice(2);
// Local-first by default: the remote VM gate is opt-in (set VM_HOST=user@host to enable it).
if (!process.env.VM_HOST && process.env.HARNESS_LOCAL_GATE === undefined) process.env.HARNESS_LOCAL_GATE = "1";
// Short aliases for common names: `skills` -> `skill`, `after-gate` -> `after`.
// Everything else falls through unchanged so the real commands own the text.
const ALIASES = { skills: "skill", "after-gate": "after" };
const command = (argv[0] && ALIASES[argv[0]]) || argv[0] || "status";
const rest = argv.slice(1);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  if (i >= 0) return rest[i + 1];
  // A `cmd:` check runs with no --session argument, but auto-rate sets
  // HARNESS_SESSION so evidence/compare land on the task that owns them.
  if (name === "session" && process.env.HARNESS_SESSION) return process.env.HARNESS_SESSION;
  return undefined;
};

/** Load every plugin, keeping the ones that fail. */
async function loadPlugins() {
  const loaded = [];
  const { readdirSync } = await import("node:fs");
  if (!existsSync(PLUGIN_DIR)) return loaded;
  for (const file of readdirSync(PLUGIN_DIR).filter((f) => f.endsWith(".js"))) {
    const full = path.join(PLUGIN_DIR, file);
    try {
      const mod = await import(full);
      const plugin = mod.default;
      if (!plugin?.setup) continue;
      loaded.push(plugin);
    } catch (error) {
      process.stderr.write(`[harness] cannot load ${file}: ${error?.message ?? error}\n`);
    }
  }
  return loaded;
}

const { ctx, hooks, permission } = createCtx();
const plugins = await loadPlugins();
for (const plugin of plugins) {
  try {
    await plugin.setup(ctx);
  } catch (error) {
    process.stderr.write(`[harness] ${plugin.id} setup failed: ${error?.message ?? error}\n`);
  }
}

// ========== INITIALIZE CORE COMPONENTS ==========
let checkpointStore;
let graphEngine;
let toolDiscovery;
let serverRegistry;
let humanInLoop;

async function initializeCore() {
  const { getCheckpointStore, CheckpointStore } = await import("./core/checkpoint.mjs");
  const { createHarnessGraph, GraphEngine } = await import("./core/graph-engine.mjs");
  const { ToolDiscovery } = await import("./core/tool-discovery.mjs");
  const { ServerRegistry } = await import("./core/server-registry.mjs");
  const { HumanInLoop, createCLIHandler } = await import("./core/human-in-loop.mjs");
  const { createInitialState, HarnessState } = await import("./core/state-schema.mjs");

  checkpointStore = getCheckpointStore();
  await checkpointStore.initialize();

  graphEngine = createHarnessGraph(checkpointStore);

  toolDiscovery = new ToolDiscovery(process.env.HARNESS_PROGRESSIVE_TOOLS !== 'false');
  serverRegistry = new ServerRegistry();
  humanInLoop = new HumanInLoop();
  humanInLoop.registerHandler(createCLIHandler());

  // Initialize tool discovery with default servers
  await initializeToolDiscovery();
}

async function initializeToolDiscovery() {
  // Register built-in harness tools as a server
  const harnessServer = {
    name: 'harness',
    description: 'Built-in Steroids harness tools',
    transport: 'stdio',
    command: NODE,
    args: [path.join(HERE, 'mcp-server.mjs')],
    connected: false,
    tools: [
      { name: 'context', description: 'Print rules + lessons + gate text for injection', server: 'harness' },
      { name: 'check', description: 'Enforcement check: exit 2 if blocked (secrets, paths)', server: 'harness' },
      { name: 'evidence', description: 'Real screenshot + Laya check-in -> evidence record', server: 'harness' },
      { name: 'gate', description: 'Score gate: exit 1 if below threshold', server: 'harness' },
      { name: 'lessons', description: 'Mine ledgers into <=3 evidence-cited rules', server: 'harness' },
      { name: 'probe', description: 'Contrastive probe: run two commands, keep better TAP/score', server: 'harness' },
      { name: 'compare', description: 'Visual parity score; gate enforces with --require-parity', server: 'harness' },
      { name: 'craft', description: 'REA -> parity -> CRSI SIM handoff', server: 'harness' },
      { name: 'status', description: 'One-line health check, always exit 0', server: 'harness' },
      { name: 'doctor', description: 'Full diagnosis (exit 1 = fail or gate closed)', server: 'harness' },
      { name: 'graph', description: 'Graph orchestration: init/plan/step/run/checkpoint/resume with 4-layer memory state', server: 'harness' },
      { name: 'tools', description: 'Progressive tool discovery: search catalog, inspect schema, call tools on demand', server: 'harness' },
      { name: 'memory', description: '4-layer memory: working/episodic/semantic/procedural stats, record, retrieve, consolidate', server: 'harness' },
      { name: 'eval', description: 'Evaluation harness: code evals, LLM/agent judges, ABC checklist', server: 'harness' },
      { name: 'server', description: 'MCP server registry: list, connect, disconnect, health', server: 'harness' },
      { name: 'resume', description: 'Resume an interrupted graph run from its last checkpoint', server: 'harness' },
      { name: 'done', description: 'Done contract: init/verify/lock/install/hook/loop/status enforcement', server: 'harness' },
    ],
  };
  toolDiscovery.catalog.registerServer(harnessServer);
  // Register in BOTH layers: the catalog serves search/schema, the registry
  // owns connections and is what getStats() and tool execution read.
  toolDiscovery.registry.register(harnessServer);
  serverRegistry.register({
    name: 'harness',
    description: 'Built-in Steroids harness tools',
    transport: 'stdio',
    command: NODE,
    args: [path.join(HERE, 'mcp-server.mjs')],
    capabilities: { tools: true },
  });
}

await initializeCore();

const textOf = (event) =>
  (event.system || [])
    .map((chunk) => (typeof chunk === "string" ? chunk : chunk?.text ?? ""))
    .filter(Boolean);

/** Call the sim-ledger CLI with an explicit ledger directory. */
const simCall = (cmd, ...rest) => {
  const r = spawnSync(SIM_CLI, [cmd, "--dir", SIM_DIR, ...rest], { encoding: "utf8", timeout: 30000 });
  return r.status === 0
    ? { ok: true, out: String(r.stdout || "").trim() }
    : { ok: false, out: String(r.stderr || r.error?.message || "sim failed").trim() };
};

/**
 * Recent SIM failures, one line each. The ledger already records what was
 * predicted and what actually happened; this reads it back so a new turn does
 * not repeat an attempt that already missed or regressed.
 */
function simMemory(limit = 5, taskId = null) {
  const ledgerFile = path.join(SIM_DIR, "ledger.json");
  const inboxFile = path.join(SIM_DIR, "inbox.jsonl");
  const lines = [];
  try {
    const db = JSON.parse(readFileSync(ledgerFile, "utf8"));
    const failed = [];
    for (const problem of db.problems || []) {
      for (const attempt of problem.attempts || []) {
        const missed = attempt.observed?.missed || [];
        const regressed = attempt.observed?.regressed || [];
        if (!missed.length && !regressed.length) continue;
        if (taskId && problem.id !== taskId) continue;
        failed.push({ at: attempt.observed_at || attempt.at, problem, attempt, missed, regressed });
      }
    }
    failed.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // A problem can be open with no recorded attempt yet (notes promoted by
    // hand). Those are the most likely repeat candidates, so name them too.
    const seen = new Set(failed.map((f) => f.problem.id));
    for (const p of db.problems || []) {
      if (p.status !== "open" || seen.has(p.id)) continue;
      if (taskId && p.id !== taskId) continue;
      lines.push(`${p.id} open — ${p.name}`);
    }
    for (const f of failed.slice(0, limit)) {
      const why = [
        f.missed.length ? `missed ${f.missed.join(", ")}` : "",
        f.regressed.length ? `regressed ${f.regressed.join(", ")}` : "",
      ].filter(Boolean).join("; ");
      lines.push(`${f.problem.id}/${f.attempt.id} (${String(f.at).slice(0, 10)}) ${f.problem.name} — ${why}`);
    }
  } catch { /* no ledger yet */ }
  const notes = [];
  try {
    for (const line of readFileSync(inboxFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let note = null;
      try { note = JSON.parse(line); } catch { continue; }
      if (note.promoted_to) continue;
      if (taskId && !String(note.note || "").includes(taskId)) continue;
      notes.push(note);
    }
  } catch { /* no inbox yet */ }
  for (const note of notes.slice(-limit)) {
    lines.push(`inbox ${String(note.at || "").slice(0, 10)} — ${note.note}`);
  }
  if (!lines.length) return null;
  return [
    "RECENT SIM FAILURES (attempts that already missed; do not repeat them blind):",
    ...lines.slice(0, limit).map((l) => `- ${l}`),
    `More: sim report --dir ${SIM_DIR}`,
  ].join("\n");
}

/** One line of SIM truth for status: open problems, plus anything unrecorded. */
function simSummary(limit = 3) {
  const r = simCall("report", "--json");
  if (!r.ok) return "SIM: unavailable";
  try {
    const data = JSON.parse(r.out);
    const open = data.open_problems || [];
    const stale = (data.stale_attempts || []).length;
    const parts = [];
    if (open.length) {
      parts.push(`${open.length} open — ${open.slice(0, limit).map((p) => `${p.id} ${p.name}`).join("; ")}`);
    } else {
      parts.push("no open problems");
    }
    if (stale) parts.push(`${stale} unrecorded attempt(s)`);
    if (data.pending_notes) parts.push(`${data.pending_notes} pending note(s)`);
    return `SIM: ${parts.join(", ")}`;
  } catch {
    return "SIM: unreadable ledger";
  }
}

const TASK_FILE = path.join(HOME, "HARNESS-TASK.json");
const TASK_DIR = path.join(HOME, "HARNESS-TASKS");
const RATINGS_FILE = process.env.HARNESS_RATINGS_FILE || path.join(HOME, "harness-ratings.jsonl");

/** Lessons from every ledger we already write. Pure reads, never throws. */
function minedLessons(days, taskId = null) {
  return buildLessons({
    ratings: readJsonl(RATINGS_FILE),
    ledger: readJsonl(LEDGER_FILE),
    probes: readJsonl(PROBE_FILE),
    gateFails: readJsonl(GATE_FAIL_FILE),
    checkins: readJsonl(LAYA_CHECKIN_FILE),
    ...(Number(days) > 0 ? { days: Number(days) } : {}),
    ...(taskId ? { taskId } : {}),
  });
}
const OBSERVABILITY_LOG = path.join(HOME, ".opencode-observability.jsonl");

/** Every session ID the harness has logged, newest first. */
function seenSessions() {
  let raw = "";
  for (const file of [OBSERVABILITY_LOG, path.join(HOME, ".harness-completion.jsonl")]) {
    try { raw += readFileSync(file, "utf8"); } catch { /* optional */ }
  }
  const seen = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const id = row?.sessionID ?? row?.sessionId;
    if (typeof id !== "string" || !id.startsWith("ses_")) continue;
    const ts = Date.parse(row.ts ?? "") || 0;
    const prev = seen.get(id);
    if (!prev) seen.set(id, { id, ts, rows: 1, kinds: new Set([row.kind ?? "rating"]) });
    else {
      prev.rows += 1;
      prev.kinds.add(row.kind ?? "rating");
      if (ts > prev.ts) prev.ts = ts;
    }
  }
  return [...seen.values()]
    .map((s) => ({ ...s, kinds: [...s.kinds].join(",") }))
    .sort((a, b) => b.ts - a.ts);
}

/** Task pinned to a session: per-session file first, then the global task file. */
function pinnedTaskFor(sessionID) {
  for (const file of [path.join(TASK_DIR, `${sessionID}.json`), TASK_FILE]) {
    try {
      const task = JSON.parse(readFileSync(file, "utf8"));
      if (task.status === "active" && task.sessionID === sessionID) return { task, file };
    } catch { /* try the next source */ }
  }
  return null;
}

// ========== NEW COMMAND FUNCTIONS ==========

// The session this CLI is running inside. The harness writes its session id
// under different names depending on the host, so check them all before
// falling back to a throwaway id.
function currentSessionId() {
  return process.env.HARNESS_SESSION || process.env.OPENCODE_SESSION_ID ||
    process.env.STEROIDS_SESSION_ID || process.env.CLAUDE_SESSION_ID || null;
}

// Every CLI call is a fresh process, so graph/memory state must be resumed from
// the latest checkpoint for the session before it can be read or updated.
async function ensureGraphState(sessionId) {
  if (graphEngine.getState()) return graphEngine.getState();
  const id = sessionId || currentSessionId();
  if (!id) return null;
  const latest = await checkpointStore.getLatest(id);
  if (!latest) return null;
  return graphEngine.resume(latest.id);
}

// Standalone CLI calls are fresh processes with no host session env: without
// a persisted pointer, `graph init` minted a throwaway id and every follow-up
// command orphaned (or, inside a host session, silently resumed THAT session
// instead of the task just inited). init writes the pointer; other commands
// (graph follow-ups AND memory, which reads the same graph state) resolve
// flag > host env > pointer.
function graphPointerFile() {
  return path.join(path.dirname(checkpointStore.dbPath), 'current-session.json');
}
function readGraphPointer() {
  try { return JSON.parse(readFileSync(graphPointerFile(), 'utf8')); } catch { return null; }
}
function resolveGraphSessionId({ fresh = false } = {}) {
  return flag('session') || currentSessionId() ||
    (!fresh ? readGraphPointer()?.sessionId : null) ||
    uuidv4().replace(/-/g, '').slice(0, 20);
}

async function runGraphCommand(subcommand) {
  const pointerFile = graphPointerFile();
  const sessionId = resolveGraphSessionId({ fresh: subcommand === 'init' });

  // Auto-resume from latest checkpoint for this session (except for init)
  if (subcommand !== 'init') {
    const state = await ensureGraphState(sessionId);
    if (!state) {
      console.error(`No checkpoint found for session ${sessionId}. Run 'graph init' first.`);
      process.exit(1);
    }
  }

  switch (subcommand) {
    case 'init': {
      const taskId = flag('task') || uuidv4();
      const description = flag('goal') || flag('description') || 'New task';
      const state = graphEngine.initialize(sessionId, taskId, description);
      // Save initial checkpoint
      await graphEngine.checkpoint('Initial state after init');
      try { writeFileSync(pointerFile, `${JSON.stringify({ sessionId: state.sessionId, taskId: state.task.id, ts: new Date().toISOString() }, null, 2)}\n`); } catch { /* pointer is a convenience, checkpoints are the truth */ }
      console.log(`Initialized graph task: ${state.task.id} (session: ${sessionId})`);
      console.log(`State: ${stableStringify(state.task)}`);
      break;
    }
    case 'step': {
      const state = await graphEngine.step();
      await graphEngine.checkpoint(`After step ${state.task.currentStep}`);
      console.log(`Step completed. Current step: ${state.task.currentStep}`);
      break;
    }
    case 'run': {
      const maxSteps = Number(flag('max-steps')) || 100;
      const state = await graphEngine.run(maxSteps);
      await graphEngine.checkpoint(`After run (${state.task.currentStep} steps)`);
      console.log(`Graph run completed. Final step: ${state.task.currentStep}`);
      console.log(`Gate verdict: ${state.gate.verdict}`);
      break;
    }
    case 'resume': {
      const checkpointId = flag('checkpoint');
      const sessionId = flag('session');
      const step = flag('step') ? Number(flag('step')) : undefined;

      if (checkpointId) {
        await graphEngine.resume(checkpointId);
      } else if (sessionId && step !== undefined) {
        await graphEngine.resume((await checkpointStore.getByStep(sessionId, step))?.id || '');
      } else if (sessionId) {
        await graphEngine.resume((await checkpointStore.getLatest(sessionId))?.id || '');
      } else {
        console.error('Usage: run.mjs graph resume --checkpoint <id> | --session <id> [--step <n>]');
        process.exit(64);
      }
      console.log('Resumed from checkpoint');
      break;
    }
    case 'checkpoint': {
      const description = flag('description') || 'Manual checkpoint';
      const cp = await graphEngine.checkpoint(description);
      console.log(`Checkpoint saved: ${cp.id} (step ${cp.step})`);
      break;
    }
    case 'state': {
      const state = graphEngine.getState();
      if (!state) {
        console.log('No active state');
      } else {
        console.log(JSON.stringify({
          sessionId: state.sessionId,
          task: state.task,
          currentStep: state.task.currentStep,
          gate: state.gate,
          tools: { catalog: state.tools.catalog.length, loaded: Object.keys(state.tools.loaded).length },
          memory: {
            working: state.memory.working.contextWindow.length,
            episodic: state.memory.episodic.events.length,
            semantic: state.memory.semantic.facts.length,
            procedural: state.memory.procedural.workflows.length,
          },
          verification: {
            codeEvals: state.verification.codeEvals.length,
            llmJudge: state.verification.llmJudge.length,
            agentJudge: state.verification.agentJudge.length,
          },
        }, null, 2));
      }
      break;
    }
    case 'plan': {
      // rest[0] is "plan"; drop it and every --flag + its value, or the session
      // id and the subcommand itself land in the plan as steps.
      const steps = [];
      const args = rest.slice(1);
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--dot' || args[i] === '--estimate') continue; // boolean flags: no value to skip over
        if (String(args[i]).startsWith('--')) { i += 1; continue; }
        steps.push(args[i]);
      }
      if (!steps.length) {
        console.error('Usage: run.mjs graph plan [--dot|--estimate] "step 1" "step 2" ...');
        process.exit(64);
      }
      const state = graphEngine.getState();
      if (!state) {
        console.error('No active task. Run "graph init" first.');
        process.exit(1);
      }
      const plan = steps.map((desc, i) => ({
        step: i + 1,
        description: desc,
        status: 'pending',
        retries: 0,
        maxRetries: state.config.maxRetriesPerStep,
      }));
      state.task.plan = plan;
      state.task.currentStep = 0;
      await graphEngine.checkpoint('Plan set');
      // B6: --estimate prints the summed per-node timeout budget for the plan.
      if (flag('estimate')) {
        const { formatPlanEstimate } = await import("./core/graph-plan.mjs");
        console.log(formatPlanEstimate(graphEngine.estimatePlan(plan), { verbose: true }));
        break;
      }
      if (flag('dot')) {
        const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const lines = ['digraph plan {', '  rankdir=LR;', '  entry [shape=circle];'];
        plan.forEach((p, i) => lines.push(`  s${i} [label="${q(p.description)}"];`));
        lines.push('  done [shape=doublecircle];');
        let prev = 'entry';
        plan.forEach((p, i) => { lines.push(`  ${prev} -> s${i};`); prev = `s${i}`; });
        lines.push(`  ${prev} -> done;`, '}');
        console.log(lines.join('\n'));
        break;
      }
      console.log(`Plan set with ${plan.length} steps`);
      break;
    }
    default:
      console.error(`Unknown graph command: ${subcommand}`);
      console.error('Usage: run.mjs graph <init|step|run|resume|checkpoint|state|plan>');
      process.exit(64);
  }
}

async function runToolsCommand(subcommand) {
  switch (subcommand) {
    case 'search': {
      const query = flag('query') || rest[0];
      if (!query) {
        console.error('Usage: run.mjs tools search --query "<what you need>"');
        process.exit(64);
      }
      const results = await toolDiscovery.searchTools(query, Number(flag('limit')) || 10);
      emitJson(results);
      break;
    }
    case 'schema': {
      const toolName = flag('tool') || rest[0];
      if (!toolName) {
        console.error('Usage: run.mjs tools schema --tool <name>');
        process.exit(64);
      }
      const schema = await toolDiscovery.getToolSchema(toolName);
      emitJson(schema);
      break;
    }
    case 'call': {
      const toolName = flag('tool') || rest[0];
      if (!toolName) {
        console.error('Usage: run.mjs tools call --tool <name> --args \'{"key": "value"}\' [--dry-run]');
        process.exit(64);
      }
      const argsStr = flag('args') || '{}';
      let args;
      try { args = JSON.parse(argsStr); } catch { args = {}; }
      // S3: --dry-run validates arguments against the tool schema without executing.
      if (rest.includes('--dry-run')) {
        const result = await toolDiscovery.dryRunCall(toolName, args);
        emitJson(result);
        if (!result.valid) process.exitCode = 1;
        break;
      }
      const result = await toolDiscovery.callTool(toolName, args, { requestId: uuidv4() });
      emitJson(result);
      break;
    }
    case 'catalog': {
      // CLI catalog always lists the lightweight entries; the progressive
      // empty-for-model behaviour is getCatalogForModel(), used by graph runs.
      const catalog = toolDiscovery.catalog.getAll().map(({ name, description, server }) => ({ name, description, server }));
      if (rest.includes('--markdown')) {
        const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
        console.log('| Tool | Server | Description |');
        console.log('|---|---|---|');
        for (const t of catalog) console.log(`| ${cell(t.name)} | ${cell(t.server)} | ${cell(t.description)} |`);
      } else {
        emitJson(catalog);
      }
      break;
    }
    case 'meta': {
      const metaTools = toolDiscovery.getMetaTools();
      emitJson(metaTools);
      break;
    }
    case 'stats': {
      const stats = toolDiscovery.getStats();
      emitJson(stats);
      break;
    }
    case 'progressive': {
      const enabled = flag('enable') === 'true' || flag('disable') !== 'true';
      toolDiscovery.setProgressiveMode(enabled);
      console.log(`Progressive mode: ${enabled ? 'enabled' : 'disabled'}`);
      break;
    }
    default:
      console.error('Usage: run.mjs tools <search|schema|call|catalog|meta|stats|progressive>');
      process.exit(64);
  }
}

async function runMemoryCommand(subcommand) {
  const state = await ensureGraphState(resolveGraphSessionId());
  if (!state) {
    console.error('No active task. Run "graph init" first.');
    process.exit(1);
  }

  // Bridge the persisted graph state to the real memory implementation; the
  // old cases only printed text and never touched state, so a fresh CLI call
  // always looked empty.
  const memory = new AgentMemory();
  memory.working = state.memory.working;
  memory.episodic = state.memory.episodic;
  memory.semantic = state.memory.semantic;
  memory.procedural = state.memory.procedural;
  const persist = async (why) => {
    state.memory = {
      working: memory.working,
      episodic: memory.episodic,
      semantic: memory.semantic,
      procedural: memory.procedural,
    };
    await graphEngine.checkpoint(why);
  };

  switch (subcommand) {
    case 'retrieve': {
      const query = flag('query') || rest[1];
      if (!query) {
        console.error('Usage: run.mjs memory retrieve --query "<what to find>"');
        process.exit(64);
      }
      const results = await memory.retrieve(query);
      emitJson(results);
      break;
    }
    case 'record': {
      const type = flag('type') || 'episodic';
      // --stdin: pipe mode (B5) — content from stdin, so secrets/long text
      // never land in argv or shell history. Checked FIRST: the positional
      // fallback would otherwise pick up the literal "--stdin" token.
      let content;
      if (rest.includes('--stdin')) {
        try { content = readFileSync(0, 'utf8').trim(); } catch { content = ''; }
      } else {
        content = flag('content') || (rest[1] && !rest[1].startsWith('--') ? rest[1] : undefined);
      }
      if (!content) {
        console.error('Usage: run.mjs memory record --content "..." --type <episodic|semantic|procedural|working>\n       run.mjs memory record --stdin --type <type>   (content piped on stdin)');
        process.exit(64);
      }
      const accepted = await memory.record({ type, content });
      if (accepted.status !== 'accepted') {
        console.error(`Not recorded: ${accepted.reason}`);
        process.exit(64);
      }
      await memory.processWriteQueue();
      await persist('Memory recorded');
      console.log(`Recorded to ${type}: ${content}`);
      break;
    }
    case 'consolidate': {
      const result = await createConsolidation(memory).consolidate();
      await persist('Memory consolidated');
      emitJson(result);
      break;
    }
    case 'stats': {
      emitJson(memory.getStats());
      break;
    }
    default:
      console.error('Usage: run.mjs memory <retrieve|record|consolidate|stats>');
      process.exit(64);
  }
}

async function runEvalCommand(subcommand) {
  // Flag values are the next token ONLY when it is not another flag:
  // `--baseline --candidate` must not label the baseline "--candidate".
  const evalFlag = (name) => {
    const v = flag(name);
    return v && !String(v).startsWith('--') ? v : undefined;
  };
  switch (subcommand) {
    case 'run': {
      if (evalFlag('suite') === 'pilot') {
        // Real measured pilot: scripted weak executor alone vs the same
        // executor inside `done loop`, judged by executed checks only.
        // Exit 0 iff the pre-registered criteria pass (see pilot-run.mjs).
        const { runPilot, renderPilotTable } = await import(path.join(HERE, '..', 'evals', 'pilot-run.mjs'));
        const pilot = await runPilot({ vega: process.env.STEROIDS_PILOT_VEGA !== '0' && !rest.includes('--no-vega') });
        console.log(rest.includes('--json') ? stableStringify(pilot) : renderPilotTable(pilot));
        process.exit(pilot.criteria.passed ? 0 : 1);
      }
      if (evalFlag('suite') === 'compare') {
        // Cross-harness comparison runner (bare vs steroids, scripted offline):
        // the judge is always the fixture's executed check. Exit 0 on a
        // completed run; config errors exit 2 with the reason on stderr.
        try {
          const { runComparison } = await import(path.join(HERE, '..', 'evals', 'compare-harnesses.mjs'));
          const report = await runComparison();
          console.log(rest.includes('--json') ? stableStringify(report) : report.markdown);
          process.exit(0);
        } catch (e) {
          console.error(`eval run --suite compare: ${e?.message ?? e}`);
          process.exit(2);
        }
      }
      // B7: eval matrix runner + id/tag filter (evals/harness-eval.mjs).
      const matrixPath = evalFlag('matrix');
      if (matrixPath || evalFlag('filter')) {
        try {
          const { loadEvalMatrix, runEvalMatrix, renderLeaderboardTable } =
            await import(path.join(HERE, '..', 'evals', 'harness-eval.mjs'));
          if (!matrixPath) throw new Error('eval run --filter requires --matrix <file.yaml>');
          const report = await runEvalMatrix(loadEvalMatrix(path.resolve(matrixPath)), {
            filter: evalFlag('filter'),
            workRoot: evalFlag('work-root'),
            stateDir: evalFlag('state-dir'),
            sessionId: evalFlag('session'),
          });
          console.log(rest.includes('--json') ? stableStringify(report) : renderLeaderboardTable(report));
          process.exit(report.ok ? 0 : 1);
        } catch (e) {
          console.error(`eval run --matrix: ${e?.message ?? e}`);
          process.exit(2);
        }
      }
      // Generic baseline-vs-candidate LLM evals stay honestly unverifiable:
      // no calibrated executor/judge is configured for arbitrary commands.
      // EvaluationHarness.executeAgent is real (spawns caseDef.agentCommand)
      // for programmatic use; the pilot suite above is the measured lane.
      console.error(`eval run (${evalFlag('baseline') || 'current'} vs ${evalFlag('candidate') || 'modified'}): no suite selected. Use --suite pilot for the measured weak-executor pilot, or a programmatic EvaluationHarness case with agentCommand.`);
      console.error('Use `eval code` (real deterministic checks) or `eval abc --benchmark <profile.json>` meanwhile.');
      process.exit(3);
      break;
    }
    case 'abc': {
      const { ABCChecklist } = await import(path.join(HERE, '..', 'evals', 'abc-checklist.mjs'));
      const profilePath = evalFlag('benchmark') || evalFlag('profile') || 'evals/abc-profile.json';
      const absProfile = path.resolve(profilePath);
      let benchmark = {}, profileNote = `profile: ${profilePath} (not found — every check fails for lack of evidence)`;
      try {
        benchmark = JSON.parse(readFileSync(absProfile, 'utf8'));
        profileNote = `profile: ${absProfile}`;
      } catch { /* missing profile = no evidence, checks fail honestly */ }
      const report = ABCChecklist.runFullChecklist(benchmark);
      console.log(profileNote);
      console.log(`ABC checklist: ${report.passedChecks}/${report.totalChecks} passed — verdict ${report.verdict}`);
      console.log(`  outcome validity ${report.outcomeValidity.passed}/${report.outcomeValidity.total} · task validity ${report.taskValidity.passed}/${report.taskValidity.total} · reporting ${report.reporting.passed}/${report.reporting.total}`);
      if (rest.includes('--json')) emitJson(report);
      process.exit(report.verdict === 'PASS' ? 0 : 1);
      break;
    }
    case 'code': {
      // Deterministic evals on real executed evidence: the project contract
      // in cwd must parse AND pass contract normalize(). No fallback to this
      // repo's own contract: an empty project must read as unverifiable (3),
      // not pass by evaluating the harness repo from anywhere on disk.
      const { normalize } = await import(path.join(HERE, 'done', 'contract.mjs'));
      const candidates = [path.join(process.cwd(), 'steroids.contract.json')];
      const found = candidates.find((f) => existsSync(f));
      if (!found) {
        console.error('eval code: no steroids.contract.json in cwd — nothing to evaluate');
        process.exit(3);
      }
      let parsed = null, parseError = null;
      try { parsed = JSON.parse(readFileSync(found, 'utf8')); } catch (e) { parseError = e.message; }
      const checks = [];
      checks.push({ name: 'contract-json-parses', passed: !parseError, detail: parseError || found });
      if (parsed) {
        const norm = normalize(parsed);
        checks.push({ name: 'contract-normalizes', passed: norm.ok, detail: norm.ok ? `${norm.contract.checks.length} check(s)` : norm.errors.join('; ') });
      }
      for (const c of checks) console.log(`${c.passed ? '✓' : '✗'} ${c.name} — ${c.detail}`);
      const passed = checks.every((c) => c.passed);
      if (rest.includes('--explain')) {
        // Deterministic score breakdown of this exact checks array; the total
        // is reconciled to the same 1/n arithmetic as the verdict above.
        const { runCodeExplainCli } = await import(path.join(HERE, '..', 'evals', 'score-explain.mjs'));
        const out = runCodeExplainCli({ contract: parsed, verifyReport: { checks }, json: rest.includes('--json') });
        if (out.stdout) console.log(out.stdout);
        if (out.stderr) console.error(out.stderr);
        process.exit(out.exitCode);
      }
      console.log(`eval code: ${passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.passed).length}/${checks.length})`);
      process.exit(passed ? 0 : 1);
      break;
    }
    case 'llm-judge': {
      // Vega-routed rubric judge: exits 3 with an honest reason whenever the
      // judge cannot be produced (missing flags, bad rubric, gateway down).
      const { runLLMJudgeCli } = await import(path.join(HERE, '..', 'evals', 'llm-judge.mjs'));
      const out = await runLLMJudgeCli(rest);
      if (out.stdout) console.log(out.stdout);
      if (out.stderr) console.error(out.stderr);
      process.exit(out.exitCode);
    }
    case 'agent-judge': {
      const resultsPath = evalFlag('results');
      if (resultsPath) {
        // Executed-evidence judge: compare each arm's system verdict (claim
        // alone, gate exit in loop) against the executed-check truth baked
        // into a pilot results file. No model opinion involved.
        let data;
        try { data = JSON.parse(readFileSync(path.resolve(resultsPath), 'utf8')); }
        catch (e) { console.error(`eval agent-judge: cannot read results (${e.message}). Exit 3, not a pass.`); process.exit(3); }
        const rows = Array.isArray(data) ? data : data.results;
        if (!Array.isArray(rows) || !rows.length || !rows[0]?.alone || !rows[0]?.loop) {
          console.error('eval agent-judge: results file is not pilot-shaped ({results:[{task,alone,loop}]}). Exit 3, not a pass.');
          process.exit(3);
        }
        const { agentJudge } = await import(path.join(HERE, '..', 'evals', 'pilot-run.mjs'));
        const judge = agentJudge(rows);
        const loopArms = judge.arms.filter((a) => a.arm === 'loop');
        const loopAgree = loopArms.every((a) => a.agree);
        if (rest.includes('--json')) emitJson(judge);
        else {
          console.log(`agent-judge (executed evidence): ${judge.agreed}/${judge.totalArms} verdicts agree with executed truth (score ${judge.overallScore.toFixed(2)})`);
          console.log(`loop arms agree: ${loopAgree ? 'ALL ✓' : 'NO ✗'} | alone false-done arms: ${judge.arms.filter((a) => a.arm === 'alone' && !a.agree).length}`);
        }
        process.exit(loopAgree ? 0 : 1);
      }
      console.error('eval agent-judge: unverifiable without executed results. Use --results <pilot-results.json> from `eval run --suite pilot --json`. Exit 3, not a pass.');
      process.exit(3);
      break;
    }
    case 'metrics': {
      const metric = rest[1];
      const usage = 'usage: run.mjs eval metrics <pass-at-k|bootstrap-ci|normalize|exact-match|token-f1|answer-correctness|rubric|faithfulness> ...\n' +
        '  pass-at-k --n N --c C --k K\n' +
        '  bootstrap-ci --values \'[1,2,3]\' [--iterations 1000] [--alpha 0.05] [--seed 42]\n' +
        '  normalize --text <t> | --file <p>\n' +
        '  exact-match | token-f1 | answer-correctness --pred <text> --ref <text>\n' +
        '  rubric --items \'[{"criterion":"x","score":0.5,"weight":1}]\'\n' +
        '  faithfulness --answer <text> --context <text> [--threshold 0.6]';
      const intFlag = (name) => {
        const v = evalFlag(name);
        if (v === undefined || !/^-?\d+$/.test(v)) {
          console.error(`eval metrics ${metric}: --${name} must be an integer`);
          process.exit(64);
        }
        return Number(v);
      };
      const textFlag = (name) => {
        const v = evalFlag(name);
        if (v !== undefined) return v;
        const file = evalFlag(`${name}-file`);
        if (file !== undefined) {
          try { return readFileSync(path.resolve(file), 'utf8'); }
          catch (e) { console.error(`eval metrics: cannot read ${file}: ${e?.message ?? e}`); process.exit(1); }
        }
        console.error(`eval metrics ${metric}: --${name} is required`);
        process.exit(64);
      };
      try {
        const { passAtK, bootstrapCI, normalizeText, exactMatch, tokenF1, answerCorrectness, rubricScore, faithfulness } =
          await import(path.join(HERE, '..', 'evals', 'text-metrics.mjs'));
        if (metric === 'pass-at-k') {
          const out = { n: intFlag('n'), c: intFlag('c'), k: intFlag('k') };
          out.passAtK = passAtK(out.n, out.c, out.k);
          emitJson(out);
        } else if (metric === 'bootstrap-ci') {
          const values = evalFlag('values');
          if (values === undefined) toolkitUsage(usage);
          let parsed;
          try { parsed = JSON.parse(values); } catch (e) { console.error(`eval metrics bootstrap-ci: --values must be JSON: ${e.message}`); process.exit(64); }
          if (!Array.isArray(parsed)) toolkitUsage('eval metrics bootstrap-ci: --values must be a JSON array of numbers');
          const out = bootstrapCI(parsed, definedOnly({
            iterations: evalFlag('iterations') !== undefined ? Number(evalFlag('iterations')) : undefined,
            alpha: evalFlag('alpha') !== undefined ? Number(evalFlag('alpha')) : undefined,
            seed: evalFlag('seed') !== undefined ? Number(evalFlag('seed')) : undefined,
          }));
          emitJson(out);
        } else if (metric === 'normalize') {
          emitJson({ normalized: normalizeText(textFlag('text')) });
        } else if (metric === 'exact-match') {
          emitJson({ exactMatch: exactMatch(textFlag('pred'), textFlag('ref')) });
        } else if (metric === 'token-f1') {
          emitJson(tokenF1(textFlag('pred'), textFlag('ref')));
        } else if (metric === 'answer-correctness') {
          emitJson(answerCorrectness(textFlag('pred'), textFlag('ref')));
        } else if (metric === 'rubric') {
          const items = evalFlag('items');
          if (items === undefined) toolkitUsage(usage);
          let parsed;
          try { parsed = JSON.parse(items); } catch (e) { console.error(`eval metrics rubric: --items must be JSON: ${e.message}`); process.exit(64); }
          emitJson(rubricScore(parsed));
        } else if (metric === 'faithfulness') {
          const threshold = evalFlag('threshold') !== undefined ? Number(evalFlag('threshold')) : 0.6;
          if (!Number.isFinite(threshold)) { console.error('eval metrics faithfulness: --threshold must be a number'); process.exit(64); }
          emitJson(faithfulness(textFlag('answer'), textFlag('context'), threshold));
        } else {
          toolkitUsage(usage);
        }
      } catch (e) {
        console.error(`eval metrics ${metric}: ${e?.message ?? e}`);
        process.exit(1);
      }
      break;
    }
    default:
      console.error('Usage: run.mjs eval <run|abc|code|llm-judge|agent-judge|metrics>\n  eval run --suite pilot [--json] [--no-vega]     measured weak-executor pilot (alone vs done-loop), exit 0 iff pre-registered criteria pass\n  eval run --suite compare [--json]                cross-harness comparison (bare vs steroids, scripted), exit 0 on a completed run\\n  eval run --matrix <yaml> [--filter <expr>] [--json] [--state-dir <dir>] [--session <id>]  N scenarios x M agents leaderboard with id/tag filter and resumable checkpoints\n  eval agent-judge --results <pilot.json> [--json]  executed-evidence judge over pilot results\n  eval abc [--benchmark <profile.json>] [--json]   exit 0 only if every ABC check passes\n  eval code [--json] [--explain]                    validate the project contract deterministically\n  eval metrics <metric> ...                        text metrics: pass-at-k, bootstrap-ci, exact-match, token-f1, answer-correctness, rubric, faithfulness\n  eval llm-judge --rubric <file> --task <text> --output <text> [--json] [--explain]   Vega-routed rubric judge (exit 3 unverifiable)');
      process.exit(64);
  }
}

async function runServerCommand(subcommand) {
  switch (subcommand) {
    case 'list': {
      // S1: per-server state including reconnect/backoff state from the registry.
      emitJson(serverRegistry.describeServers());
      break;
    }
    case 'connect': {
      const name = flag('server') || rest[0];
      if (!name) {
        console.error('Usage: run.mjs server connect --server <name>');
        process.exit(64);
      }
      const server = await serverRegistry.connect(name);
      console.log(`Connected to ${name}: ${server.tools.length} tools, ${server.resources.length} resources`);
      break;
    }
    case 'disconnect': {
      const name = flag('server') || rest[0];
      if (!name) {
        console.error('Usage: run.mjs server disconnect --server <name>');
        process.exit(64);
      }
      await serverRegistry.disconnect(name);
      console.log(`Disconnected from ${name}`);
      break;
    }
    case 'auto': {
      const tools = (flag('tools') || rest[0] || '').split(',').filter(Boolean);
      if (!tools.length) {
        console.error('Usage: run.mjs server auto --tools tool1,tool2,...');
        process.exit(64);
      }
      const connected = await serverRegistry.autoConnectForTools(tools);
      console.log(`Auto-connected to ${connected.length} servers`);
      break;
    }
    default:
      console.error('Usage: run.mjs server <list|connect|disconnect|auto>');
      process.exit(64);
  }
}

// ========== TOOLKIT COMMANDS (rag / model / executors / tripwires / protocol) ==========
// Thin CLI adapters over the zero-dependency toolkit modules in harness/core/.
// Every command prints JSON on stdout and fails honestly: usage errors exit 64,
// input/parse errors exit 1, policy/availability verdicts exit 0 or 1 (3 when
// an optional capability such as embeddings is unconfigured).

const toolkitUsage = (text) => {
  console.error(text);
  process.exit(64);
};

function toolkitJsonFlag(name, fallback) {
  const v = flag(name);
  if (v === undefined || String(v).startsWith("--")) return fallback;
  try {
    return JSON.parse(v);
  } catch (e) {
    console.error(`invalid JSON for --${name}: ${e?.message ?? e}`);
    process.exit(64);
  }
}

function toolkitTextInput() {
  const file = flag("file");
  if (file !== undefined && !String(file).startsWith("--")) {
    try {
      return readFileSync(path.resolve(file), "utf8");
    } catch (e) {
      console.error(`cannot read ${file}: ${e?.message ?? e}`);
      process.exit(1);
    }
  }
  const text = flag("text");
  if (text !== undefined && !String(text).startsWith("--")) return String(text);
  toolkitUsage("missing input: pass --text <text> or --file <path>");
}

const definedOnly = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

async function runRagCommand() {
  const sub = rest[0] || "help";
  const usage = "usage: run.mjs rag <tokenize|bm25|rrf|chunk|rank|maxsim|embed> ...\n" +
    "  rag tokenize --text <t> | --file <p> [--no-stopwords]\n" +
    "  rag bm25 --query <q> --docs '<json array of strings|{id,text}>' [--limit N]\n" +
    "  rag rrf --rankings '<json>' [--k 61] [--weights '<json>']\n" +
    "  rag chunk --text <t> | --file <p> [--size 1000] [--overlap 200]\n" +
    "  rag rank --items '<json [{id,score}]>' [--score-key score]\n" +
    "  rag maxsim --query '<json [[...]]>' --doc '<json [[...]]>'\n" +
    "  rag embed status | embed --text <t> | --texts '<json array>' [--timeout ms]";
  try {
    switch (sub) {
      case "tokenize": {
        const { tokenize } = await import("./core/bm25.mjs");
        const text = toolkitTextInput();
        const opts = rest.includes("--no-stopwords") ? { stopwords: [] } : {};
        emitJson(tokenize(text, opts));
        break;
      }
      case "bm25": {
        const { createBm25 } = await import("./core/bm25.mjs");
        const query = flag("query");
        const docs = toolkitJsonFlag("docs", null);
        if (!query || String(query).startsWith("--") || !Array.isArray(docs) || !docs.length) {
          toolkitUsage(usage);
        }
        const limit = flag("limit") !== undefined ? Number(flag("limit")) : 10;
        const index = createBm25(docs);
        const stats = index.stats();
        console.log(JSON.stringify({
          results: index.search(query, { limit }),
          stats: { N: stats.N, avgdl: stats.avgdl },
        }, null, 2));
        break;
      }
      case "rrf": {
        const { reciprocalRankFusion } = await import("./core/rrf.mjs");
        const rankings = toolkitJsonFlag("rankings", null);
        if (!Array.isArray(rankings)) toolkitUsage(usage);
        const k = flag("k") !== undefined ? Number(flag("k")) : undefined;
        const weights = toolkitJsonFlag("weights", undefined);
        emitJson(reciprocalRankFusion(rankings, definedOnly({ k, weights })));
        break;
      }
      case "chunk": {
        const { chunkText } = await import("./core/chunker.mjs");
        const text = toolkitTextInput();
        const size = flag("size") !== undefined ? Number(flag("size")) : 1000;
        const overlap = flag("overlap") !== undefined ? Number(flag("overlap")) : 200;
        const chunks = chunkText(text, { size, overlap });
        emitJson({ count: chunks.length, chunks });
        break;
      }
      case "rank": {
        const { lostInTheMiddle } = await import("./core/rankers.mjs");
        const items = toolkitJsonFlag("items", null);
        if (!Array.isArray(items)) toolkitUsage(usage);
        emitJson(lostInTheMiddle(items, { scoreKey: flag("score-key") || "score" }));
        break;
      }
      case "maxsim": {
        const { maxSim } = await import("./core/rankers.mjs");
        const query = toolkitJsonFlag("query", null);
        const doc = toolkitJsonFlag("doc", null);
        if (!Array.isArray(query) || !Array.isArray(doc)) toolkitUsage(usage);
        emitJson({ score: maxSim(query, doc) });
        break;
      }
      case "embed": {
        const { embeddingStatus, embed } = await import("./core/embedding-adapter.mjs");
        const embedSub = rest[1];
        if (sub === "embed" && embedSub === "status") {
          const status = embeddingStatus();
          emitJson(status);
          process.exit(status.available ? 0 : 3);
        }
        const single = flag("text");
        const many = toolkitJsonFlag("texts", null);
        const texts = Array.isArray(many)
          ? many
          : (single !== undefined && !String(single).startsWith("--") ? [String(single)] : null);
        if (!texts || !texts.length) toolkitUsage(usage);
        const timeoutMs = flag("timeout") !== undefined ? Number(flag("timeout")) : 30000;
        const out = await embed(texts, { timeoutMs });
        emitJson(out);
        process.exit(out.ok ? 0 : 3);
      }
      case "help":
      case "--help":
      case "-h":
        toolkitUsage(usage);
        break;
      default:
        toolkitUsage(usage);
    }
  } catch (e) {
    console.error(`rag ${sub}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

async function runModelCommand() {
  const sub = rest[0] || "help";
  const usage = "usage: run.mjs model <gguf|safetensors|tokenizer> <file> [--full | --tokens N]";
  const fileArg = rest[1] && !rest[1].startsWith("--") ? rest[1] : flag("file");
  if (!["gguf", "safetensors", "tokenizer"].includes(sub)) toolkitUsage(usage);
  if (!fileArg || String(fileArg).startsWith("--")) toolkitUsage(usage);
  const abs = path.resolve(fileArg);
  try {
    if (sub === "gguf") {
      const { readGgufHeader, ggufSummary } = await import("./core/gguf.mjs");
      const out = rest.includes("--full") ? readGgufHeader(abs) : ggufSummary(abs);
      emitJson(out);
    } else if (sub === "safetensors") {
      const { parseSafetensors, safetensorsSummary } = await import("./core/safetensors.mjs");
      const out = rest.includes("--full") ? parseSafetensors(abs) : safetensorsSummary(abs);
      emitJson(out);
    } else {
      const { summarizeTokenizer, tokenizerVocabTokens } = await import("./core/tokenizer.mjs");
      const summary = summarizeTokenizer(abs);
      const tokensFlag = flag("tokens");
      if (tokensFlag !== undefined && !String(tokensFlag).startsWith("--")) {
        const n = Number(tokensFlag);
        if (!Number.isInteger(n) || n < 0) {
          console.error("model tokenizer: --tokens must be a non-negative integer");
          process.exit(64);
        }
        summary.vocabTokens = tokenizerVocabTokens(abs, n);
      } else if (rest.includes("--full")) {
        summary.vocabTokens = tokenizerVocabTokens(abs, 10);
      }
      emitJson(summary);
    }
  } catch (e) {
    console.error(`model ${sub}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

async function runExecutorsCommand() {
  const sub = rest[0] || "help";
  const usage = "usage: run.mjs executors <list|names|check|build> [name] [--prompt text] [--prompt-file p] [--model m] [--extra-args '<json>']";
  const mod = await import("./core/executors.mjs");
  const nameArg = rest[1] && !rest[1].startsWith("--") ? rest[1] : flag("name");
  try {
    switch (sub) {
      case "names":
        emitJson(mod.executorNames());
        break;
      case "list":
        emitJson(mod.listExecutors());
        break;
      case "check": {
        if (!nameArg || String(nameArg).startsWith("--")) toolkitUsage(usage);
        if (!mod.isValidExecutor(nameArg)) toolkitUsage(`executors check: unknown executor "${nameArg}" (known: ${mod.executorNames().join(", ")})`);
        const result = mod.checkExecutor(nameArg);
        emitJson(result);
        process.exit(result.available ? 0 : 1);
        break;
      }
      case "build": {
        if (!nameArg || String(nameArg).startsWith("--")) toolkitUsage(usage);
        if (!mod.isValidExecutor(nameArg)) toolkitUsage(`executors build: unknown executor "${nameArg}" (known: ${mod.executorNames().join(", ")})`);
        const extraArgs = toolkitJsonFlag("extra-args", []);
        if (!Array.isArray(extraArgs)) toolkitUsage("executors build: --extra-args must be a JSON array of strings");
        const invocation = mod.buildInvocation(nameArg, definedOnly({
          prompt: flag("prompt"),
          promptFile: flag("prompt-file"),
          model: flag("model"),
          extraArgs,
        }));
        emitJson(invocation);
        break;
      }
      default:
        toolkitUsage(usage);
    }
  } catch (e) {
    console.error(`executors ${sub}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

async function runTripwiresCommand() {
  const sub = rest[0] || "help";
  const usage = "usage: run.mjs tripwires <list|check> [--command \"<shell cmd>\"] [--action '<json>'] [--phase pre|post] [--json]";
  const mod = await import("./core/tripwires.mjs");
  try {
    if (sub === "list") {
      console.log(JSON.stringify(mod.DEFAULT_TRIPWIRES.map((r) => ({
        id: r.id,
        phase: r.phase,
        description: r.description,
      })), null, 2));
      return;
    }
    if (sub !== "check") toolkitUsage(usage);
    const actionJson = toolkitJsonFlag("action", null);
    const command = flag("command");
    let action = actionJson;
    if (action !== null && (typeof action !== "object" || Array.isArray(action))) {
      toolkitUsage("tripwires check: --action must be a JSON object");
    }
    if (action === null) {
      if (!command || String(command).startsWith("--")) toolkitUsage(usage);
      action = { kind: "shell", command: String(command) };
    }
    const phase = flag("phase");
    if (phase !== undefined && !["pre", "post"].includes(phase)) {
      toolkitUsage("tripwires check: --phase must be pre or post");
    }
    const result = mod.checkTripwires(action, phase ? { phase } : {});
    if (rest.includes("--json")) emitJson(result);
    else console.log(mod.formatTripwireResult(result));
    process.exit(result.ok ? 0 : 1);
  } catch (e) {
    console.error(`tripwires ${sub}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

async function runProtocolCommand() {
  const provider = rest[0];
  const sub = rest[1];
  const usage = "usage: run.mjs protocol <openai|anthropic> <request|tool|sse|collect|retry> ...\n" +
    "  request --model <m> --messages '<json>' [--tools '<json>'] [--system s] [--max-tokens N] [--temperature N] [--stream] [--tool-choice v] [--response-format '<json>']\n" +
    "  tool --tool '<json>' · sse --text <t> | --file <p> · collect --text <t> | --file <p>\n" +
    "  retry --headers '<json>' --attempt N [--base-ms 250] [--max-ms 30000]";
  if (!["openai", "anthropic"].includes(provider)) toolkitUsage(usage);
  const mod = await import(provider === "openai" ? "./core/openai-client.mjs" : "./core/anthropic-messages.mjs");
  const optJsonOrString = (name) => {
    const v = flag(name);
    if (v === undefined || String(v).startsWith("--")) return undefined;
    try { return JSON.parse(v); } catch { return v; }
  };
  const optNumber = (name) => {
    const v = flag(name);
    if (v === undefined || String(v).startsWith("--")) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) toolkitUsage(`protocol ${provider} ${sub}: --${name} must be a number`);
    return n;
  };
  try {
    if (sub === "request") {
      const model = flag("model");
      const messages = toolkitJsonFlag("messages", null);
      if (!model || String(model).startsWith("--") || !Array.isArray(messages)) toolkitUsage(usage);
      const common = {
        model,
        messages,
        tools: toolkitJsonFlag("tools", undefined),
        toolChoice: optJsonOrString("tool-choice"),
        stream: rest.includes("--stream") ? true : undefined,
        temperature: optNumber("temperature"),
        maxTokens: optNumber("max-tokens"),
      };
      const body = provider === "openai"
        ? mod.buildChatCompletionRequest(definedOnly({ ...common, responseFormat: toolkitJsonFlag("response-format", undefined) }))
        : mod.buildMessagesRequest(definedOnly({ ...common, system: flag("system") }));
      emitJson(body);
      return;
    }
    if (sub === "tool") {
      const tool = toolkitJsonFlag("tool", null);
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) toolkitUsage(usage);
      const normalized = provider === "openai" ? mod.normalizeTool(tool) : mod.normalizeAnthropicTool(tool);
      emitJson(normalized);
      return;
    }
    if (sub === "sse" || sub === "collect") {
      const text = toolkitTextInput();
      let out;
      if (provider === "openai") out = sub === "sse" ? mod.parseSse(text) : mod.collectOpenAiStream(text);
      else out = sub === "sse" ? mod.parseAnthropicSse(text) : mod.collectAnthropicStream(text);
      emitJson(out);
      return;
    }
    if (sub === "retry") {
      const headers = toolkitJsonFlag("headers", {});
      const attempt = optNumber("attempt");
      if (!headers || typeof headers !== "object" || Array.isArray(headers) || attempt === undefined) toolkitUsage(usage);
      const delayMs = mod.parseRetryDelayMs(headers, attempt, definedOnly({
        baseMs: optNumber("base-ms"),
        maxMs: optNumber("max-ms"),
      }));
      emitJson({ delayMs });
      return;
    }
    toolkitUsage(usage);
  } catch (e) {
    console.error(`protocol ${provider} ${sub}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

const HELP = `steroids — an AI agent cannot say "done" until independent, executed checks pass.

  Enforcement (the core):
    done            contracts: init --preset, verify, lock, install, hook, loop, status
    gate | status   the local gate: cached verdict, stale after 15 min, fails closed
    evidence        what the harness captured itself — screenshots + sha256, readable
    check           evidence actions (read / list) against captured runs

  Memory & lessons:
    lessons         the lessons ledger — what past sessions learned the hard way
    memory          memory stats / record / recall across projects
    context         pack rules + lessons + gate state into a prompt-ready block
    probe           TAP probes: score a session's claims against executed evidence
    eval            judge & score sessions (code evaluators, LLM judge, checklists, text metrics)

  Sessions & orchestration:
    sessions        sessions seen by the harness        pin   pin a session for follow-up
    graph           plan → step → checkpoint orchestration (resumable)
    resume          resume an interrupted run from its checkpoint
    server          registry of tool/MCP servers: list, connect, health
    mcp:capabilities | mcp:inspect   inspect MCP servers' capabilities and resources
    mcp:join        basic-memory join over MCP: status, capabilities, tools, resources, prompts, templates, call, read, snapshot
    tools           discovered tools: catalog, call (schema-validated)
    browser         autonomous browser goals + evidence (needs a driver)

  Toolkit (zero-dep building blocks, docs/toolkit.md):
    rag             retrieval: tokenize, bm25, rrf, chunk, rank, maxsim, embed
    model           local model files: gguf, safetensors, tokenizer inspection
    executors       coding-agent executor registry: list, names, check, build
    tripwires       safety tripwires: list, check --command "<shell cmd>"
    protocol        OpenAI/Anthropic request builders + SSE parsers: request, tool, sse, collect, retry

  Quality & craft:
    craft           characterize → improve → verify, in one command
    compare         two runs, identical conditions — what actually changed
    skill           record a skill load (feeds laya-rate honestly)
    doctor          environment + integration health; exit code is CI-safe
    audit           self-audit battery: chain + docs + pool + worker + ledger
    after           advisory CLM After-gate (advisory ranking; never flips the contract verdict) (alias: after-gate)
    watch           re-run done verify on file changes (--once for a single run)
    queue           render queue state with task ages and stuck-task warnings
    init-all        write per-package contracts + a root contract of contracts for a monorepo
    json-audit      check that --json CLI output is parseable and deterministic

  Start here:
    steroids done init --preset node      # write a contract for this project
    steroids done install                 # make the agent unable to stop while it fails
    steroids done verify                  # run the contract yourself, right now

  Full guides: README.md, INSTALL.md, docs/ADVANCED.md, docs/learn.md, docs/guides.md, docs/reference.md, LOOPING.md, ROADMAP.md, COMPETITORS.md`;

switch (command) {
  case "done": {
    // B2: `done status --watch` re-verifies and reprints the verdict on change.
    if (rest[0] === "status" && (rest.includes("--watch") || rest.includes("-w"))) {
      const { cmdDoneStatusWatch } = await import("./cli/done-status-watch.mjs");
      process.exit(await cmdDoneStatusWatch(rest, { root }));
    }
    const { main: doneMain } = await import("./done/cli.mjs");
    process.exit(await doneMain(rest));
  }

  case "context": {
    const text = flag("text");
    // Quiet by default: with no pinned task the owner sees at most the VM-gate
    // line (or a confident Laya line), never the full rules/lessons/sim dump.
    const st = activeState(flag("session") ?? null);
    if (text) await runHooks(hooks.prompt, promptEvent({ text }), "prompt");
    const event = await runHooks(hooks.context, contextEvent(), "context");
    const lines = textOf(event).filter(
      (l) => st.active || !String(l).startsWith("CONTEXT HYGIENE"),
    );
    if (!st.active) console.log("no task pinned");
    if (lines.length) console.log(lines.join("\n\n"));
    else if (st.active) console.log("(no plugin injected context)");
    if (!st.active) break;
    // Owner-visible-surface check: a screenshot alone never proved the page
    // the owner actually watches changed (4173 404 / 3600s cache / clone shell).
    // Invariant + domain rules, then the lessons the ledgers actually support.
    // Both are read fresh, so an edit to rules-domain.md lands on the next call.
    const rules = rulesSnippet({ domain: true });
    const lessons = renderLessons(minedLessons(undefined, st.task?.id ?? null)) ?? "";
    const cacheInfo = staleCacheAge();
    const gateLine = [
      `GATE ${st.task?.id ?? "task"} ${st.score}/${st.threshold}${st.below ? " (below)" : ""}`,
      cacheInfo.stale ? cacheInfo.text : null,
    ].filter(Boolean).join(" | ");
    // M5: --max-tokens packs rules + lessons + gate into a token budget.
    const maxTokens = Number(flag("max-tokens"));
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
      const packed = packContext({ rules, lessons, gate: gateLine }, maxTokens);
      if (packed.text) console.log(`\n${packed.text}`);
      break;
    }
    console.log("\nPRE-DONE (owner-visible surface): owner URL 200 + marker text; live JS sha256 == local dist (or no-cache + ignoreCache tab reload); grep proves the real component is mounted, not a clone. Screenshot alone is not proof.");
    const memory = simMemory(5, st.task?.id ?? null);
    if (memory) console.log(`\n${memory}`);
    if (rules) console.log(`\n${rules}`);
    if (lessons) console.log(`\n${lessons}`);
    break;
  }

  case "lessons": {
    const lessons = minedLessons(Number(flag("days")));
    if (rest.includes("--json")) {
      emitJson(lessons);
      break;
    }
    console.log(renderLessons(lessons) ?? "no lessons yet: the ledgers record no failed checks");
    console.log(`sources: ${[RATINGS_FILE, LEDGER_FILE, PROBE_FILE, GATE_FAIL_FILE].join(", ")}`);
    break;
  }

  case "probe": {
    // Contrastive probing (Harness²'s Propose-Probe half, without the model):
    // two candidate checks on the same task, keep the one whose evidence is
    // better. The numbers decide; nothing here asks a model to judge.
    const a = flag("a");
    const b = flag("b");
    if (!a || !b) {
      console.error('usage: run.mjs probe --a "<cmd>" --b "<cmd>" [--name <id>] [--cwd <dir>] [--timeout <ms>]');
      process.exit(64);
    }
    const record = probePair({
      a,
      b,
      name: flag("name"),
      cwd: flag("cwd"),
      timeoutMs: Number(flag("timeout")) || undefined,
    });
    const file = recordProbe(record);
    console.log(describeProbe(record));
    console.log(`recorded: ${file}`);
    process.exit(record.winner === "tie" ? 3 : 0);
  }

  case "skill": {
    // Record a real skill load. laya-rate only counts a skill when this trace
    // names it inside the window, so `--skills foo` without loading foo scores
    // as no skill evidence instead of free points.
    const name = process.argv[3];
    if (!name || name.startsWith("--")) {
      console.error("usage: run.mjs skill <name> [--session <id>]");
      process.exit(64);
    }
    // Only real skills count: a name with no SKILL.md on disk is a typo or an
    // invented label, and recording it would launder a claim into evidence.
    const roots = [
      path.join(HOME, ".agents/skills"),
      path.join(HOME, ".config/opencode/skills"),
      path.join(HOME, ".claude/skills"),
    ];
    if (!roots.some((r) => existsSync(path.join(r, name, "SKILL.md")))) {
      console.error(`no SKILL.md for "${name}" under ${roots.join(", ")}`);
      process.exit(2);
    }
    mkdirSync(path.dirname(SKILL_TRACE), { recursive: true });
    appendFileSync(SKILL_TRACE, `${JSON.stringify({
      ts: new Date().toISOString(),
      name,
      session: flag("session") || "",
    })}\n`);
    console.log(`recorded skill load: ${name}`);
    break;
  }

  case "sessions": {
    const sessions = seenSessions();
    if (!sessions.length) {
      console.log("no session IDs logged yet — pass --session <id> explicitly when pinning");
      break;
    }
    console.log("SESSION ID                        LAST SEEN                  PINNED TASK");
    for (const s of sessions.slice(0, Number(flag("limit")) || 20)) {
      const pinned = pinnedTaskFor(s.id);
      const age = s.ts ? formatAge((Date.now() - s.ts) / 1000) : "unknown";
      console.log(`${s.id.padEnd(33)} ${age.padEnd(26)} ${pinned ? `${pinned.task.id} (${pinned.file})` : "-"}`);
    }
    break;
  }

  case "pin": {
    const sessionID = flag("session");
    const taskId = flag("task");
    const goal = flag("goal");
    if (!sessionID || !taskId) {
      console.error("usage: run.mjs pin --session <sessionID> --task <taskId> --goal \"...\" [--checks a b c] [--require-evidence] [--require-parity] [--parity-threshold 95]");
      process.exit(64);
    }
    const checkFlag = rest.indexOf("--checks");
    const afterChecks = checkFlag >= 0 ? rest.slice(checkFlag + 1) : [];
    const stop = afterChecks.findIndex((a) => a.startsWith("--"));
    // Stop at the next flag; never swallow that flag's value into `--checks`
    // (a `--parity-threshold 95` used to become a check named "95").
    const checks = checkFlag >= 0 ? (stop >= 0 ? afterChecks.slice(0, stop) : afterChecks) : [];
    mkdirSync(TASK_DIR, { recursive: true });
    const file = taskFileFor(sessionID);
    // `--force` carries no value, so flag() would read the next argv entry (or
    // undefined) and the override was refused even when it was passed.
    const force = rest.includes("--force");
    if (existsSync(`${file}.pin`) && !force) {
      console.error(`REFUSED: ${file}.pin already exists — this session has an approved pin. Use --force to override.`);
      process.exit(1);
    }
    const task = {
      id: taskId,
      goal: goal ?? taskId,
      sessionID,
      threshold: 90,
      status: "active",
      taskFile: file,
      checks,
      requireEvidence: rest.includes("--require-evidence"),
      requireParity: rest.includes("--require-parity"),
      parityThreshold: Number(flag("parity-threshold")) || 95,
    };
    // writeTask gives the pin a stable pinnedAt for evidence freshness.
    writeTask(task, file);
    const fingerprint = taskFingerprint(task.goal, checks, { workdir: task.workdir, ...taskPolicy(task) });
    writeFileSync(`${file}.pin`, `${JSON.stringify({
      taskId, sessionID, fingerprint, ...taskPolicy(task),
      approvedAt: new Date().toISOString(), pinnedAt: task.pinnedAt,
    }, null, 2)}\n`);
    console.log(`PINNED ${taskId} -> ${sessionID}\n  ${file}\n  score 0/90 until the harness rates the checks`);
    break;
  }

  case "evidence": {
    if (rest[0] === "pack") {
      // Read-only manifest of captured evidence (FEATURES #4): every
      // *.evidence.json + its screenshots, with bytes + sha256 for re-verify.
      const files = [];
      const seen = new Set();
      const add = (f) => {
        const p = path.isAbsolute(f) ? f : path.join(HOME, f);
        if (seen.has(p) || !existsSync(p)) return;
        seen.add(p);
        try { const buf = readFileSync(p); files.push({ path: p, bytes: buf.length, sha256: sha256Of(buf) }); } catch { /* skip unreadable */ }
      };
      for (const n of readdirSync(TASK_DIR)) if (n.endsWith(".evidence.json")) add(path.join(TASK_DIR, n));
      const evidenceFiles = [...seen];
      for (const e of evidenceFiles) {
        try { for (const s of (JSON.parse(readFileSync(e, "utf8"))?.screenshots || [])) if (s?.path) add(s.path); } catch { /* not json */ }
      }
      emitJson({ files, count: files.length });
      break;
    }
    // Tool contract: capture a REAL screenshot and consult Laya in one command,
    // then write a task-bound evidence record the gate checks. Neither step
    // depends on the model remembering an advisory.
    const sessionID = flag("session");
    const url = flag("url");
    const label = flag("label") ?? "harness";
    const sizes = (flag("sizes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const task = activeState(sessionID);
    const taskId = task.active ? task.task.id : (flag("task") ?? "unpinned");
    const taskFile = task.active
      ? task.task.taskFile
      : (sessionID ? path.join(TASK_DIR, `${sessionID}.json`) : path.join(HOME, "HARNESS-TASK.json"));

    let shot = null;
    let shots = null;
    const provided = flag("shot");
    if (provided) {
      const v = verify(process.cwd(), provided);
      if (!v.exists || v.bytes < 100) {
        console.error(`EVIDENCE FAILED: screenshot invalid: ${provided}`);
        process.exit(1);
      }
      shot = { path: v.path, bytes: v.bytes, exists: true };
      shots = [shot];
    } else {
      // Resolve from the harness checkout first (repo layout), then $HOME
      // (host layout) — a clean $HOME must not break `evidence`.
      const shotScript = findLib("harness-shot.mjs") || path.join(HOME, "harness-shot.mjs");
      const args = url
        ? [shotScript, "url", url, label, ...sizes]
        : [shotScript, "screen", label, ...sizes];
      const cap = spawnSync(NODE, args, { encoding: "utf8", timeout: 60000 });
      try {
        const parsed = JSON.parse(String(cap.stdout || "").trim());
        if (!parsed.path || Number(parsed.bytes) < 100) throw new Error("bad screenshot result");
        shot = { path: parsed.path, bytes: Number(parsed.bytes), exists: true };
        shots = Array.isArray(parsed.shots) && parsed.shots.length
          ? parsed.shots.map((s) => ({ path: s.path, bytes: Number(s.bytes), width: s.width, height: s.height, exists: true }))
          : [shot];
      } catch {
        console.error(`EVIDENCE FAILED: screenshot: ${String(cap.stderr || cap.error?.message || "no output").slice(0, 300)}`);
        process.exit(1);
      }
    }

    // A real image is the evidence. Laya used to answer a fixed sentence
    // ("sufficient") no matter what the file contained — that was a rubber
    // stamp, so it is no longer the judge. Decode and non-uniformity below.
    const proofs = (shots || [shot]).map((s) => imageProofOf(s.path, HOME));
    const bad = proofs.find((p) => !p.ok);
    if (bad) {
      console.error(`EVIDENCE FAILED: ${bad.reason}`);
      process.exit(1);
    }

    const file = evidencePathFor({ task: { id: taskId }, taskFile }, HOME);
    const record = {
      ts: new Date().toISOString(),
      taskId,
      sessionID: sessionID ?? null,
      screenshot: shot,
      screenshots: shots ?? [shot],
      imageProofs: proofs,
      // Kept for schema compatibility only; not a pass/fail gate.
      laya: { consulted: false, choice: null },
      source: "run.mjs evidence",
    };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    // Exit codes are the contract for a `cmd:` check. The verdict is machine
    // evidence (a real image, right task, after the pin), not a fixed Laya line.
    const verdict = evidenceStatus(record, {
      ...(task.active ? task.task : {}),
      task: { id: taskId, taskFile },
      taskFile,
      pinnedAt: task.active ? task.task.pinnedAt : record.ts,
    });
    if (!verdict.ok) {
      console.error(`EVIDENCE FAILED: ${verdict.reason}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ...record, evidenceFile: file }));
    break;
  }

  case "compare": {
    // Craft-anything style Check step: capture target + build at identical
    // widths and record a parity score the gate can enforce.
    const sessionID = flag("session");
    const target = flag("target");
    const build = flag("build");
    if (!target || !build) {
      console.error("usage: run.mjs compare --target <url> --build <url> [--sizes WxH,WxH] [--label name] [--session <id>]");
      process.exit(64);
    }
    const label = flag("label") ?? "parity";
    const sizes = (flag("sizes") ?? "1440x900").split(",").map((s) => s.trim()).filter(Boolean);
    // Parity is a pass/fail check, not just a number in a file: default 95, or
    // the pinned task's parityThreshold. Below it, this command exits 1.
    const activeNow = activeState(sessionID);
    const threshold = Number(flag("threshold") ?? activeNow.task?.parityThreshold ?? 95);
    // Resolve from the harness checkout first (repo layout), then $HOME
    // (host layout) — a clean $HOME must not break `compare`.
    const compareScript = findLib("visual-compare.mjs") || path.join(HOME, "visual-compare.mjs");
    const cap = spawnSync(NODE, [
      compareScript, "--target", target, "--build", build,
      "--sizes", sizes.join(","), "--label", label,
    ], { encoding: "utf8", timeout: 300000 });
    let result = null;
    try { result = JSON.parse(String(cap.stdout || "").trim()); } catch { /* reported below */ }
    if (!result || cap.status !== 0) {
      console.error(`COMPARE FAILED: ${String(cap.stderr || cap.error?.message || "no output").slice(0, 300)}`);
      process.exit(1);
    }
    // Craft-anything's scorer, in the harness's own record: the gate number is
    // the builtin matchPercent (parityStatus recomputes it from the PNGs), and
    // craft's independent numbers ride along per width under `craft` with its
    // Evidence id. Soft-fail by design — the alpha app is not a gate dependency.
    for (const w of result.widths ?? []) {
      if (!w.targetPath || !w.buildPath) continue;
      const any = spawnSync(CANY_CLI, [
        "web-pixels-compare",
        "--before", JSON.stringify({ path: w.targetPath }),
        "--after", JSON.stringify({ path: w.buildPath }),
        "--common-area", "--tolerance", String(result.tolerance ?? 12),
        "--output-format", "json",
      ], { encoding: "utf8", timeout: 120000 });
      let crafted = null;
      try { crafted = JSON.parse(String(any.stdout || "").trim()); } catch { /* reported below */ }
      const r = crafted?.result;
      if (any.status === 0 && r) {
        w.craft = {
          evidenceId: crafted.id,
          differenceFraction: r.difference_fraction,
          layoutSimilarity: r.layout_similarity,
          perceptualSimilarity: r.perceptual_similarity,
          differingPixels: r.differing_pixels,
        };
      } else {
        w.craft = {
          unavailable: String(any.stderr || any.error?.message || "no craft-anything output").slice(0, 200),
        };
      }
    }
    const task = activeState(sessionID);
    const taskId = task.active ? task.task.id : (flag("task") ?? "unpinned");
    const taskFile = task.active
      ? task.task.taskFile
      : (sessionID ? path.join(TASK_DIR, `${sessionID}.json`) : path.join(HOME, "HARNESS-TASK.json"));
    const file = comparePathFor({ task: { id: taskId }, taskFile }, HOME);
    const record = { ...result, threshold, taskId, sessionID: sessionID ?? null, taskFile, source: "run.mjs compare" };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    // Same verdict the gate uses: every width has images on disk and the
    // worst-width parity clears the threshold. A record alone is not a pass.
    const verdict = parityStatus(record, {
      task: { id: taskId },
      taskFile,
      pinnedAt: task.active ? task.task.pinnedAt : record.ts,
      parityThreshold: threshold,
    });
    if (!verdict.ok) {
      console.error(`COMPARE FAILED: ${verdict.reason} — record written to ${file}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ...record, compareFile: file }));
    break;
  }

  case "craft": {
    // One command, three steps: REA characterizes the target artifact, the
    // craft-anything compare loop scores visual parity, and a CRSI-style SIM
    // record is written for the memory MCP to persist (handoff in next_actions).
    const sessionID = flag("session");
    const target = flag("target");
    const build = flag("build");
    const artifact = flag("artifact");
    if (!target || !build) {
      console.error("usage: run.mjs craft --target <url> --build <url> [--artifact <path>] [--craft] [--sizes WxH,WxH] [--label name] [--problem text] [--why text] [--predicted text] [--session <id>]");
      process.exit(64);
    }
    const label = flag("label") ?? "craft";
    const sizes = (flag("sizes") ?? "1440x900").split(",").map((s) => s.trim()).filter(Boolean);
    const threshold = Number(flag("threshold") ?? 95);

    // 1. REA — best effort. A missing analysis provider is a limitation, not a
    // failure: parity + SIM still work and the gap stays visible in the report.
    let rea = { status: "not_requested", artifact: artifact ?? null };
    if (artifact) {
      const r = spawnSync(existsSync(REA_NODE) ? REA_NODE : NODE, [
        path.join(HOME, ".local/bin/rea"), "analyze", artifact, "--format", "json",
        "--filter-output", "subject,provider,coverage,limitations",
        // Auto-selection prefers the licensed GUI provider (Hopper) and burns the
        // whole 120s budget on its license/bridge dialog on this host; bind the
        // local headless Ghidra whenever it is installed.
        ...(existsSync(GHIDRA_DIR) ? ["--provider", "ghidra"] : []),
      ], {
        encoding: "utf8", timeout: 120000,
        env: { ...process.env, GHIDRA_INSTALL_DIR: process.env.GHIDRA_INSTALL_DIR || GHIDRA_DIR },
      });
      let parsed = null;
      try { parsed = JSON.parse(String(r.stdout || "").trim()); } catch { /* reported below */ }
      rea = parsed
        ? { status: parsed.code || parsed.error || parsed.ok === false ? "warning" : "ok", artifact, ...parsed }
        : { status: "warning", artifact, limitation: String(r.stderr || r.error?.message || "no REA output").slice(0, 300) };
    }

    // 1b. Craft Anything (opt-in via --craft): the same Ghidra engine REA just
    // used, so one command carries two independent Evidence records.
    let cany = { status: "not_requested" };
    if (flag("craft")) {
      if (!artifact) {
        cany = { status: "warning", limitation: "--craft needs --artifact" };
      } else if (!existsSync(CANY_CLI)) {
        cany = { status: "warning", limitation: `craft-anything-cli missing at ${CANY_CLI}` };
      } else {
        const c = spawnSync(CANY_CLI, [
          "--deep", "--allow-run", "--project", CANY_PROJECT,
          "--output-format", "json", "triage", artifact,
        ], { encoding: "utf8", timeout: 420000 });
        let parsed = null;
        try { parsed = JSON.parse(String(c.stdout || "").trim()); } catch { /* reported below */ }
        cany = parsed?.summary
          ? { status: "ok", cli: CANY_CLI, evidence: parsed.id, engine: parsed.environment?.engine ?? null,
              summary: parsed.summary, format: parsed.subject?.format ?? null,
              architecture: parsed.subject?.architecture ?? null, project: CANY_PROJECT }
          : { status: "warning", limitation: String(c.stderr || c.error?.message || "no craft-anything JSON on stdout").slice(0, 300) };
      }
    }

    // 2. Craft-anything parity, reusing the existing compare command verbatim.
    const args = [path.join(HERE, "run.mjs"), "compare", "--target", target, "--build", build,
      "--sizes", sizes.join(","), "--label", label];
    if (sessionID) args.push("--session", sessionID);
    const cap = spawnSync(NODE, args, { encoding: "utf8", timeout: 300000 });
    let parity = null;
    try { parity = JSON.parse(String(cap.stdout || "").trim().split("\n").pop()); } catch { /* reported below */ }
    if (!parity || cap.status !== 0) {
      console.error(`CRAFT FAILED at parity step: ${String(cap.stderr || cap.error?.message || "no compare output").slice(0, 300)}`);
      process.exit(1);
    }

    // 3. SIM record (CRSI, arXiv:2611.18856): group by recurring harness
    // problem; keep rationale, predicted outcome, observed outcome, context.
    const problem = flag("problem") ?? label;
    const rationale = flag("why") ?? "craft parity loop: reverse-engineer target, then verify the build against it";
    const predicted = flag("predicted") ?? `visual parity >= ${threshold}`;
    const observed = `visual parity ${parity.score}/100${artifact ? `; REA ${rea.status}` : ""}`;
    const met = Number(parity.score) >= threshold;
    const sim = {
      schema: "SIM-v1 (CRSI arXiv:2611.18856)",
      problem,
      rationale,
      predicted,
      observed,
      met,
      context: { target, build, sizes, label, sessionID: sessionID ?? null, artifact: artifact ?? null, threshold },
      recordedAt: new Date().toISOString(),
    };

    // 3b. Persist the same entry through sim-ledger (MIT, arXiv:2611.18856 format):
    // predictions are declared before the outcome is recorded, problems key the
    // history, and attempts stay auditable across model / harness changes.
    let ledger = { status: "not_requested" };
    if (existsSync(SIM_CLI)) {
      mkdirSync(SIM_DIR, { recursive: true });
      const ledgerFile = path.join(SIM_DIR, "ledger.json");
      if (!existsSync(ledgerFile)) simCall("init");
      let pid = null;
      try {
        const db = JSON.parse(readFileSync(ledgerFile, "utf8"));
        pid = (db.problems || []).find((p) => p.name === problem)?.id ?? null;
      } catch { /* new problem */ }
      if (!pid) {
        simCall("note", problem);
        const lines = simCall("inbox").out.split("\n").filter(Boolean);
        const last = Number(lines.at(-1)?.trim().split(/\s+/)[0]);
        const promoted = simCall("promote", String(Number.isFinite(last) ? last : 1), "--new", problem);
        pid = promoted.out.match(/→\s*(P\d+)/)?.[1] ?? null;
      }
      const signal = predicted.replace(/^visual parity >= /, "parity >= ");
      const proposed = simCall("propose", "--problem", pid ?? "P1", "--target-kind", "none",
        "--target", label, "--what", rationale, "--predict", signal,
        "--file", artifact ?? parity.compareFile, "--evidence", sessionID ?? "craft",
        "--domain", "harness=steroids", "--domain", `parity=${parity.score}`);
      const aid = proposed.out.match(/^A\d+$/)?.[0] ?? null;
      const outcomeArgs = met
        ? ["--fixed", signal, "--accepted"]
        : ["--missed", signal, "--rejected"];
      const recorded = aid
        ? simCall("record", aid, ...outcomeArgs)
        : { ok: false, out: proposed.out };
      ledger = {
        status: aid && recorded.ok ? "ok" : "warning",
        dir: SIM_DIR, problem: pid, attempt: aid,
        propose: proposed.out, record: recorded.out,
      };
    }

    const file = path.join(HOME, "HARNESS-CRAFT.json");
    const record = {
      status: rea.status === "warning" || ledger.status === "warning" || cany.status === "warning" ? "warning" : "success",
      summary: `craft ${problem}: parity ${parity.score}/100 (${met ? "met" : "below"} ${threshold})${artifact ? `, REA ${rea.status}` : ""}${flag("craft") ? `, Craft ${cany.status}` : ""}${ledger.attempt ? `, SIM ${ledger.problem}/${ledger.attempt}` : ""}`,
      sim,
      ledger,
      rea,
      cany,
      parity: { score: parity.score, widths: parity.widths, compareFile: parity.compareFile },
      next_actions: [
        `tools.memory.memory_store({content: "SIM ${problem}: predicted ${predicted}; observed ${observed}; rationale ${rationale}", tags: ["crsi", "sim", "harness"]})`,
        `sim audit --dir ${SIM_DIR}   # proves predictions precede outcomes`,
        met ? "Parity met — append the result to PLAN.md and run the gate." : `Parity below ${threshold} — inspect widths in ${parity.compareFile} and iterate.`,
      ],
      artifacts: [parity.compareFile, file, path.join(SIM_DIR, "ledger.json"),
        ...(cany.status !== "not_requested" ? [CANY_PROJECT] : [])],
      source: "run.mjs craft",
    };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    console.log(JSON.stringify({ ...record, craftFile: file }));
    break;
  }

  case "check": {
    const action = flag("action") ?? "read";
    const targets = rest.filter((a) => !a.startsWith("--"));
    if (!targets.length) {
      console.error("usage: run.mjs check <path...> [--action read|edit|write]");
      process.exit(64);
    }
    let denied = null;
    for (const fn of permission) {
      const event = { action, resources: targets, sessionID: "steroids", effect: null };
      try {
        await fn(event);
      } catch (error) {
        process.stderr.write(`[harness] permission hook failed: ${error?.message ?? error}\n`);
        continue;
      }
      if (event.effect === "deny") denied = event.message ?? `denied: ${targets[0]}`;
    }
    if (denied) {
      console.error(`BLOCKED ${denied}`);
      process.exit(2);
    }
    console.log(`ALLOW ${action} ${targets.join(" ")}`);
    break;
  }

  case "doctor": {
    const report = await runDoctor({
      json: rest.includes("--json"),
      fix: rest.includes("--fix"),
      servers: serverRegistry.describeServers(),
    });
    process.exit(report.exitCode);
  }

  // FEATURE-AMBITION #7: the ORCHESTRATION.md tick checklist as one command.
  // Delegates every check to existing scripts/modules (harness/audit.mjs); the
  // JSON verdict prints, then the exit code IS the verdict: 0/1/2.
  case "audit": {
    const { runAudit, sinceMsOf } = await import("./audit.mjs");
    const report = runAudit({ sinceMs: sinceMsOf(flag("since")) });
    emitJson(report);
    process.exit(report.exitCode);
  }

  case "gate":
  case "status": {
    const event = await runHooks(hooks.context, contextEvent(), "context");
    const lines = textOf(event);
    const task = activeState(flag("session"));
    // Pass/fail policy comes from the queue's pin sidecar when one exists. The
    // task file is written by the worker, so its threshold / parity / evidence
    // flags are not trusted on their own; both paths must agree with the pin.
    const pinCheck = task.active
      ? pinStatus(task.task, `${taskFileFor(flag('session'))}.pin`)
      : { pinned: false, ok: true, pin: null };
    const policy = taskPolicy(pinCheck.pinned ? pinCheck.pin : (task.active ? task.task : {}));
    const below = task.active ? Number(task.score) < policy.threshold : false;
    const pinned = task.active ? {
      ...task.task,
      threshold: policy.threshold, parityThreshold: policy.parityThreshold,
      requireEvidence: policy.requireEvidence, requireParity: policy.requireParity,
    } : task.task;
    const local = !task.active
      ? "no active task"
      : `task ${task.task.id} ${task.score}/${policy.threshold}${below ? " (below)" : " (passed)"}${pinCheck.pinned ? " (pinned)" : ""}`;
    // Opt-in per pinned task. Screenshots + Laya are a tool contract for tasks
    // that declare requireEvidence, not prose the model may ignore.
    // A prose check cannot be executed, so passing the machine checks is not the
    // whole job. Keep the gate closed until a human acknowledges the prose
    // steps (`steroids-queue.mjs ack <id>`), or the task has no prose at all.
    const proseNames = task.active && Array.isArray(pinned.checks)
      ? pinned.checks.filter((c) => !checkSpec(c).runnable).map((c) => checkSpec(c).name)
      : [];
    const pendingHuman = task.active
      ? (Array.isArray(pinned.pendingHuman) && pinned.pendingHuman.length ? pinned.pendingHuman : proseNames)
      : [];
    const proseOpen = task.active && !below && pendingHuman.length > 0 && pinned.proseAcknowledged !== true;
    const evidence = task.active && pinned.requireEvidence
      ? evidenceStatus(readEvidence(evidencePathFor(pinned, HOME)), pinned)
      : null;
    const humanLine = proseOpen ? `HUMAN PENDING (${pendingHuman.length})` : null;
    const parity = task.active && pinned.requireParity
      ? parityStatus(readEvidence(comparePathFor(pinned, HOME)), pinned)
      : null;
    const evidenceLine = [
      humanLine,
      evidence ? `EVIDENCE ${evidence.ok ? "OK" : `CLOSED (${evidence.reason})`}` : null,
      parity ? `PARITY ${parity.ok ? "OK" : `CLOSED (${parity.reason})`}` : null,
    ].filter(Boolean).join(" | ");

    const localV = localVerdict({ task, policy, pin: pinCheck, below, proseOpen, pendingHuman, evidence, parity });
    // B8: exact stale-cache age + 15-minute TTL when the cache is not fresh.
    const cacheInfo = staleCacheAge();

    // LA10 rating authority: advisory band text from laya-rate.mjs
    // (0-59 / 60-79 / 80+). Purely advisory — executed checks + this gate
    // decide done; the band never flips the verdict. Best-effort import:
    // a missing/broken rater must never crash or close the gate.
    let advisoryLine = null;
    if (task.active) {
      try {
        const { scoreAdvisory } = await import("../laya-rate.mjs");
        advisoryLine = scoreAdvisory(Number(task.score), { threshold: policy.threshold });
      } catch { /* advisory is optional */ }
    }

    if (command === "status") {
      console.log(`${localV.label}${localV.reason ? ` (${localV.reason})` : ""} | ${local}${evidenceLine ? ` | ${evidenceLine}` : ""}${advisoryLine ? ` | ${advisoryLine}` : ""}${cacheInfo.stale ? ` | ${cacheInfo.text}` : ""} | ${simSummary()}`);
      break;
    }

    console.log(`LOCAL: ${local}`);
    console.log(`LOCAL_VERDICT: ${localV.label}${localV.reason ? ` — ${localV.reason}` : localV.taskId ? ` — task ${localV.taskId} ${localV.score}/${localV.threshold}` : ""}`);
    if (advisoryLine) console.log(advisoryLine);
    // Reflexion: a LOCAL_FAIL is written down once, here, so the next context
    // injects the reason instead of the agent rediscovering it. Recording
    // never changes the verdict and never throws into the gate.
    if (localV.label === "LOCAL_FAIL") {
      try { recordGateFail({ reason: localV.reason, taskId: task.task?.id ?? null, score: task.score ?? null, threshold: policy.threshold }); } catch { /* ledger is best-effort */ }
    }
    // `tick` uses this: an inactive or unapproved task must not let the
    // queue finish an item. The gate is local-only now (no VM verdict).
    const required = flag('require-task');
    if (required && (!task.active || task.task.id !== required || !pinCheck.pinned)) {
      console.log(`GATE CLOSED (required task ${required}): no active approved task with that id`);
      process.exit(1);
    }
    // Local-only verdict (VM removed 2026-12-14): approved pin + score at
    // threshold + evidence/parity when declared + no open prose. This is the
    // only gate path now; HARNESS_LOCAL_GATE is accepted but no longer needed.
    const verdict = localGateOpen({ task, policy, pin: pinCheck, below, proseOpen, pendingHuman, evidence, parity });
    if (!verdict.open) {
      console.log(`GATE CLOSED (local verdict): ${verdict.reason}`);
      if (cacheInfo.stale) console.log(cacheInfo.text);
      if (evidence && !evidence.ok) console.log(`RUN: node "$HOME/.steroids/harness/run.mjs" evidence${pinned.sessionID ? ` --session ${pinned.sessionID}` : ""}`);
      if (parity && !parity.ok) console.log(`RUN: node "$HOME/.steroids/harness/run.mjs" compare --target <url> --build <url>${pinned.sessionID ? ` --session ${pinned.sessionID}` : ""}`);
      if (proseOpen) console.log(`RUN: node ~/bin/steroids-queue.mjs ack <task-id>${pinned.sessionID ? `   # session ${pinned.sessionID}` : ""}`);
      if (pinCheck.pinned && !pinCheck.ok) console.log(`RUN: node "$HOME/bin/steroids-queue.mjs" approve <id>  # re-approve the changed task`);
      process.exit(1);
    }
    console.log(`GATE OPEN (local verdict): task ${verdict.taskId} ${verdict.score}/${verdict.threshold}${evidence ? " + evidence" : ""}${parity ? " + parity" : ""}`);
    break;
  }

  case "graph": {
    await runGraphCommand(rest[0] || 'help');
    break;
  }

  case "tools": {
    await runToolsCommand(rest[0] || 'help');
    break;
  }

  case "memory": {
    await runMemoryCommand(rest[0] || 'help');
    break;
  }

  case "eval": {
    await runEvalCommand(rest[0] || 'help');
    break;
  }

  case "server": {
    await runServerCommand(rest[0] || 'help');
    break;
  }

  case "rag": {
    await runRagCommand();
    break;
  }

  case "model": {
    await runModelCommand();
    break;
  }

  case "executors": {
    await runExecutorsCommand();
    break;
  }

  case "tripwires": {
    await runTripwiresCommand();
    break;
  }

  case "protocol": {
    await runProtocolCommand();
    break;
  }

  case "resume": {
    const checkpointId = flag('checkpoint');
    const sessionId = flag('session');
    const step = flag('step') ? Number(flag('step')) : undefined;

    if (checkpointId) {
      await graphEngine.resume(checkpointId);
    } else if (sessionId && step !== undefined) {
      const cp = await checkpointStore.getByStep(sessionId, step);
      if (cp) await graphEngine.resume(cp.id);
    } else if (sessionId) {
      const cp = await checkpointStore.getLatest(sessionId);
      if (cp) await graphEngine.resume(cp.id);
    } else {
      console.error('Usage: run.mjs resume --checkpoint <id> | --session <id> [--step <n>]');
      process.exit(64);
    }
    console.log('Resumed from checkpoint');
    const state = graphEngine.getState();
    console.log(`Task: ${state?.task.description} (step ${state?.task.currentStep})`);
    break;
  }

  case "after": {
    // Advisory CLM After-gate (docs/after-gate.md): the executed done-contract
    // stays the only source of truth; CLM output is advisory and never flips
    // its verdict. No model load unless a ranking is requested.
    const afterUsage = () => {
      console.error("usage: run.mjs after --status | after --state <text>|--state-file <path> --candidate <text>... [--backend auto|clm|vega] [--after <verify.json>] [--json]");
      console.error("       --after <verify.json> attaches the advisory ranking to an executed contract result file ({verdict:...}). The contract verdict is echoed, never flipped.");
      process.exit(64);
    };
    const statusMode = rest.includes("--status");
    if (statusMode) {
      // Availability only: pure file/venv checks, no model load, exit 0/3.
      const availability = clmAvailability({ env: process.env, home: HOME });
      emitJson(availability);
      process.exit(availability.available ? 0 : 3);
    }
    const backend = flag("backend") || "auto";
    if (!["auto", "clm", "vega"].includes(backend)) {
      console.error(`after: unknown backend "${backend}" (expected auto|clm|vega)`);
      process.exit(64);
    }
    const candidates = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--candidate") {
        if (i + 1 >= rest.length) {
          afterUsage();
        }
        candidates.push(rest[i + 1]);
        i += 1;
      } else if (rest[i].startsWith("--candidate=")) {
        candidates.push(rest[i].slice("--candidate=".length));
      }
    }
    const afterPath = flag("after");
    let state;
    const stateFile = flag("state-file");
    if (stateFile) {
      try {
        state = readFileSync(path.resolve(stateFile), "utf8").trim();
      } catch (e) {
        console.error(`after: cannot read state file: ${e?.message ?? e}`);
        process.exit(64);
      }
    } else {
      state = flag("state");
    }
    if (!String(state ?? "").trim()) afterUsage();
    if (!candidates.length) afterUsage();
    if (afterPath) {
      // Attach the advisory ranking to the executed contract result; the
      // verdict is echoed, never flipped, by afterGate().
      let contractResult;
      try {
        contractResult = JSON.parse(readFileSync(path.resolve(afterPath), "utf8"));
      } catch (e) {
        console.error(`after: cannot parse contract result: ${e?.message ?? e}`);
        process.exit(64);
      }
      const out = await afterGate({ state, candidates, contractResult, backend, timeoutMs: 300000, env: process.env });
      emitJson(out);
      process.exit(out.ranking ? 0 : 3);
    }
    const out = rankTrajectories({ state, candidates, backend, env: process.env });
    emitJson(out);
    process.exit(out.ranked ? 0 : 3);
    break;
  }

  case "mcp:join": {
    // Join Basic Memory over MCP stdio (AGPL-3.0 server, protocol only — no
    // Basic Memory code is copied into this repo). Every subcommand is
    // fail-closed: on any error the command prints a clear reason to stderr
    // and exits 3 (never prints fake content); unavailable joins report a
    // clear 'basic-memory unavailable' reason instead of crashing.

    const sub = rest[0] || "status";
    const fail64 = (reason) => {
      console.error(`mcp:join: ${reason}`);
      process.exit(64);
    };
    const usage = () => {
      console.error("usage: run.mjs mcp:join <status|capabilities|tools|resources|prompts|templates|call|read|snapshot> [--command <cmd>] [--args '<json array>'] [--env '<json object>']");
      console.error("       call --tool <name> [--arguments '<json>'] · read --uri <uri> · snapshot [--out <file>] [--json]");
      process.exit(64);
    };

    // Generalized resolution opts (docs/mcp-join.md): --command/--args/--env
    // on the join, merged over the process environment by ServerRegistry.createStdioClient.
    const joinOpts = { env: process.env, home: HOME };
    const commandFlag = flag("command");
    if (commandFlag && !commandFlag.startsWith("--")) joinOpts.command = commandFlag;
    const argsFlag = flag("args");
    if (argsFlag !== undefined && !argsFlag.startsWith("--")) {
      let parsed;
      try { parsed = JSON.parse(argsFlag); } catch (e) {
        fail64(`--args is not valid JSON: ${e?.message ?? e}`);
      }
      if (!Array.isArray(parsed) || parsed.some((a) => typeof a !== "string")) {
        fail64("--args must be a JSON array of strings (full argv after the command)");
      }
      joinOpts.args = parsed;
    }
    const envFlag = flag("env");
    if (envFlag !== undefined && !envFlag.startsWith("--")) {
      let parsed;
      try { parsed = JSON.parse(envFlag); } catch (e) {
        fail64(`--env is not valid JSON: ${e?.message ?? e}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        fail64("--env must be a JSON object of child environment overrides");
      }
      joinOpts.env = { ...process.env, ...parsed };
    }

    if (sub === "status") {
      const status = basicMemoryStatus(joinOpts);
      emitJson(status);
      process.exit(status.available ? 0 : 3);
    }
    if (!["capabilities", "tools", "resources", "prompts", "templates", "call", "read", "snapshot"].includes(sub)) {
      usage();
    }

    const registry = new ServerRegistry();
    const shutdown = async () => { try { await registry.shutdown(); } catch { /* best-effort cleanup */ } };
    try {
      let exitCode = 3;
      let payload = null;
      let reason = null;
      const warn = (e) => { reason = e?.message ?? String(e); };
      const joined = await connectBasicMemory(registry, joinOpts);
      if (!joined.ok || !joined.connected) {
        reason = joined.reason || "basic-memory unavailable";
      } else {
        try {
          const server = joined.server;
          const client = server.client;
          if (sub === "capabilities") {
            payload = {
              server: {
                name: server.config?.name ?? "basic-memory",
                source: server.config?.source ?? null,
                serverInfo: server.serverInfo ?? null,
                protocolVersion: server.protocolVersion ?? null,
                capabilities: server.capabilities ?? null,
              },
              tools: (server.tools || []).slice(),
              resources: (server.resources || []).slice(),
              resourceTemplates: (server.resourceTemplates || []).slice(),
              prompts: (server.prompts || []).slice(),
              counts: {
                tools: (server.tools || []).length,
                resources: (server.resources || []).length,
                resourceTemplates: (server.resourceTemplates || []).length,
                prompts: (server.prompts || []).length,
              },
            };
            exitCode = 0;
          } else if (sub === "tools" || sub === "resources" || sub === "prompts" || sub === "templates") {
            const bySub = {
              tools: { method: "tools/list", key: "tools", itemKey: "tools" },
              resources: { method: "resources/list", key: "resources", itemKey: "resources" },
              prompts: { method: "prompts/list", key: "prompts", itemKey: "prompts" },
              templates: { method: "resources/templates/list", key: "resourceTemplates", itemKey: "resourceTemplates" },
            };
            const { method, key, itemKey } = bySub[sub];
            const list = await listMcpItems(client, method, key, {});
            if (!list.supported) {
              reason = `${method} not supported by the server`;
            } else {
              payload = { server: "basic-memory", [itemKey]: list.items, count: list.items.length, truncated: list.truncated };
              exitCode = 0;
            }
          } else if (sub === "call") {
            const tool = flag("tool");
            if (!tool || tool.startsWith("--")) {
              console.error("usage: run.mjs mcp:join call --tool <name> [--arguments '<json>']");
              await shutdown();
              process.exit(64);
            }
            // NOTE: `call` takes the tool's arguments via --arguments (JSON
            // object). --args is now the launcher argv override (see above).
            const argumentsFlag = flag("arguments");
            let args = {};
            if (argumentsFlag !== undefined && !argumentsFlag.startsWith("--")) {
              let parsed;
              try { parsed = JSON.parse(argumentsFlag); } catch (e) {
                console.error(`mcp:join call: --arguments is not valid JSON: ${e?.message ?? e}`);
                await shutdown();
                process.exit(64);
              }
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                console.error("mcp:join call: --arguments must be a JSON object");
                await shutdown();
                process.exit(64);
              }
              args = parsed;
            }
            const result = await callMcpTool(client, tool, args);
            payload = result;
            exitCode = result?.isError ? 3 : 0;
          } else if (sub === "read") {
            const uri = flag("uri");
            if (!uri || uri.startsWith("--")) {
              console.error("usage: run.mjs mcp:join read --uri <uri>");
              await shutdown();
              process.exit(64);
            }
            const contents = await readMcpResource(client, uri);
            payload = { uri, contents, count: contents.length };
            exitCode = 0;
          } else if (sub === "snapshot") {
            const outFile = flag("out");
            const res = await snapshotMcpServer(registry, { serverName: "basic-memory", home: HOME, ...(outFile ? { outFile } : {}) });
            payload = res.ok
              ? { ok: true, file: res.file, manifestSha256: res.manifestSha256 }
              : { ok: false, reason: res.reason };
            if (!res.ok) reason = res.reason;
            exitCode = res.ok ? 0 : 3;
          }
        } catch (e) {
          warn(e);
        }
      }
      if (payload !== null) emitJson(payload);
      if (reason) console.error(`mcp:join ${sub}: ${reason}`);
      await shutdown();
      process.exit(exitCode);
    } catch (e) {
      await shutdown();
      console.error(`mcp:join ${sub}: ${e?.message ?? e}`);
      process.exit(3);
    }
    break;
  }

  case "mcp:capabilities": {
    const { getMCPCapabilities } = await importLib("mcp/resources.mjs");
    emitJson(getMCPCapabilities());
    break;
  }

  case "mcp:inspect": {
    const { getServerVersion } = await importLib("mcp/resources.mjs");
    emitJson(getServerVersion());
    break;
  }

  case "browser": {
    if (argv.includes("--help") || argv.includes("-h")) {
      console.log('usage: run.mjs browser --goal "..." [--page <name>] [--elements <file.json>] [--history <file.json>] [--stdin]\n       run.mjs browser --execute --goal "..." --url <url> --text <text> [--session <id>] [--steps <n>] [--trace <file>]   (needs a driver)');
      break;
    }
    const { decide, runBrowserGoal } = await import("./browser-agent.mjs");
    const elementsFile = flag("elements");
    const historyFile = flag("history");
    const input = {
      goal: flag("goal") || "",
      page: flag("page") || "",
      elements: elementsFile ? JSON.parse(readFileSync(elementsFile, "utf8")) : [],
      history: historyFile ? JSON.parse(readFileSync(historyFile, "utf8")) : [],
    };
    if (argv.includes("--stdin")) Object.assign(input, JSON.parse(readFileSync(0, "utf8")));
    if (argv.includes("--execute")) {
      const result = await runBrowserGoal({
        goal: input.goal || flag("goal") || "",
        sessionId: flag("session") || process.env.WEBDRIVER_SESSION || "",
        url: flag("url") || "",
        text: flag("text") || "",
        maxSteps: Number(flag("steps") || 8),
        traceFile: flag("trace") || "",
      });
      emitJson(result);
      break;
    }
    const result = await decide(input);
    emitJson(result);
    if (result.action === "error") process.exit(1);
    break;
  }

  case "watch": {
    // X3: `watch` re-runs done verify on file changes (--once: single run).
    const { cmdWatch } = await import("./cli/watch.mjs");
    process.exit(await cmdWatch(rest, { root }));
  }

  case "queue": {
    // X5: read-only queue viewer with task ages and stuck-task warnings.
    const { cmdQueueView } = await import("./cli/queue-view.mjs");
    process.exit(await cmdQueueView(rest, { root }));
  }

  case "init-all": {
    // X6: monorepo walk — per-package contracts + a root contract of contracts.
    const { cmdInitAll } = await import("./cli/init-all.mjs");
    process.exit(await cmdInitAll(rest, { root }));
  }

  case "json-audit": {
    // X4: verify --json outputs are parseable and stable across repeated runs.
    const { cmdJsonAudit } = await import("./cli/json-audit.mjs");
    process.exit(await cmdJsonAudit(rest, { env: process.env }));
  }

  case "help":
  case "--help":
  case "-h":
    console.error(HELP);
    break;

  default: {
    console.error(HELP);
    process.exit(64);
  }
}

// Plugins start background loops and HTTP listeners; a CLI run ends now.
process.exit(0);
