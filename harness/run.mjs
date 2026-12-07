#!/usr/bin/env node
import { NODE } from '../node-bin.mjs';
// run.mjs — runs the OpenCode plugins from a shell, which is how Steroids uses
// them. OpenCode gave them a live session; this gives them a process.
//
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
import { readGateCache, maybeRefresh, describeGate, formatAge, GATE_FILE, localGateOpen, localVerdict, vmVerdict } from "./gate-cache.mjs";
import { runDoctor } from "./doctor.mjs";
import { importLib } from "./paths.mjs";
import { buildLessons, renderLessons, readJsonl, GATE_FAIL_FILE, recordGateFail } from "./lessons.mjs";
import { probePair, recordProbe, describeProbe, PROBE_FILE } from "./probe.mjs";
import { rulesSnippet } from "./core/rules-core.mjs";
import { evidencePathFor, readEvidence, evidenceStatus, comparePathFor, parityStatus, imageProofOf } from "./evidence.mjs";
import { spawnSync } from "node:child_process";
import { checkSpec, pinStatus } from "./auto-rate.mjs";
import path from "node:path";
import { createCtx, contextEvent, promptEvent, runHooks } from "./ctx-shim.mjs";

// ../.. consumer: evals/ lives beside the harness on a host, beside harness/ here.
const { activeState, verify, taskPolicy, taskFileFor, writeTask, taskFingerprint, LEDGER_FILE } =
  await importLib("evals/harness-score.mjs");

const HOME = process.env.HOME || "/home/twig";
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
const command = argv[0] ?? "status";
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
function simMemory(limit = 5) {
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
        failed.push({ at: attempt.observed_at || attempt.at, problem, attempt, missed, regressed });
      }
    }
    failed.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // A problem can be open with no recorded attempt yet (notes promoted by
    // hand). Those are the most likely repeat candidates, so name them too.
    const seen = new Set(failed.map((f) => f.problem.id));
    for (const p of db.problems || []) {
      if (p.status !== "open" || seen.has(p.id)) continue;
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
function minedLessons(days) {
  return buildLessons({
    ratings: readJsonl(RATINGS_FILE),
    ledger: readJsonl(LEDGER_FILE),
    probes: readJsonl(PROBE_FILE),
    gateFails: readJsonl(GATE_FAIL_FILE),
    ...(Number(days) > 0 ? { days: Number(days) } : {}),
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

switch (command) {
  case "context": {
    const text = flag("text");
    if (text) await runHooks(hooks.prompt, promptEvent({ text }), "prompt");
    const event = await runHooks(hooks.context, contextEvent(), "context");
    const lines = textOf(event);
    console.log(lines.length ? lines.join("\n\n") : "(no plugin injected context)");
    const memory = simMemory();
    if (memory) console.log(`\n${memory}`);
    // Invariant + domain rules, then the lessons the ledgers actually support.
    // Both are read fresh, so an edit to rules-domain.md lands on the next call.
    const rules = rulesSnippet({ domain: true });
    if (rules) console.log(`\n${rules}`);
    const lessons = renderLessons(minedLessons());
    if (lessons) console.log(`\n${lessons}`);
    const cache = readGateCache();
    if (cache.stale) {
      maybeRefresh();
      console.log(describeGate(cache).text);
    }
    // The VM gate shipped its own lessons (vm-lessons.mjs); print them here so the
    // loop that runs on this machine sees what the VM ledger says, not just the score.
    const vmLessons = cache.state?.lessonsText;
    if (vmLessons) console.log(`\n${vmLessons}`);
    break;
  }

  case "lessons": {
    const lessons = minedLessons(Number(flag("days")));
    if (rest.includes("--json")) {
      console.log(JSON.stringify(lessons, null, 2));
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
      const args = url
        ? [path.join(HOME, "harness-shot.mjs"), "url", url, label, ...sizes]
        : [path.join(HOME, "harness-shot.mjs"), "screen", label, ...sizes];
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
    const cap = spawnSync(NODE, [
      path.join(HOME, "visual-compare.mjs"), "--target", target, "--build", build,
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
    const report = await runDoctor({ json: rest.includes("--json") });
    process.exit(report.exitCode);
  }

  case "gate":
  case "status": {
    const event = await runHooks(hooks.context, contextEvent(), "context");
    const lines = textOf(event);
    const cache = readGateCache();
    const gate = describeGate(cache);
    const { state } = cache;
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
    const vmV = vmVerdict(cache);

    if (command === "status") {
      console.log(`${gate.text} | ${vmV.label} | ${localV.label}${localV.reason ? ` (${localV.reason})` : ""} | ${local}${evidenceLine ? ` | ${evidenceLine}` : ""} | ${simSummary()}`);
      break;
    }

    console.log(gate.text);
    console.log(`LOCAL: ${local}`);
    console.log(`VM_VERDICT: ${vmV.label}${vmV.label === "VM_UNKNOWN" ? " (stale/unreachable cache is unknown, not a pass and not a local fail)" : ""}`);
    console.log(`LOCAL_VERDICT: ${localV.label}${localV.reason ? ` — ${localV.reason}` : localV.taskId ? ` — task ${localV.taskId} ${localV.score}/${localV.threshold}` : ""}`);
    // Reflexion: a LOCAL_FAIL is written down once, here, so the next context
    // injects the reason instead of the agent rediscovering it. Recording
    // never changes the verdict and never throws into the gate.
    if (localV.label === "LOCAL_FAIL") {
      try { recordGateFail({ reason: localV.reason, taskId: task.task?.id ?? null, score: task.score ?? null, threshold: policy.threshold }); } catch { /* ledger is best-effort */ }
    }
    // `tick` uses this: a fresh VM cache is not a task, and an inactive or
    // unapproved task must not let the queue finish an item.
    const required = flag('require-task');
    if (required && (!task.active || task.task.id !== required || !pinCheck.pinned)) {
      console.log(`GATE CLOSED (required task ${required}): no active approved task with that id`);
      process.exit(1);
    }
    if (process.env.HARNESS_LOCAL_GATE === "1") {
      // Opt-in local verdict for a dead VM cache. It ignores the cache entirely
      // (never fabricates a VM pass, never touches ~/.ssh) and decides on the
      // local conditions only: approved pin + score at threshold + evidence/parity
      // when declared + no open prose. Default (env unset) keeps the VM path.
      const verdict = localGateOpen({ task, policy, pin: pinCheck, below, proseOpen, pendingHuman, evidence, parity });
      if (!verdict.open) {
        console.log(`GATE CLOSED (local verdict — VM cache ignored): ${verdict.reason}`);
        process.exit(1);
      }
      console.log(`GATE OPEN (local verdict — VM cache ignored): task ${verdict.taskId} ${verdict.score}/${verdict.threshold}${evidence ? " + evidence" : ""}${parity ? " + parity" : ""}`);
      break;
    }
    if (gate.stale) {
      // VM is UNKNOWN (above), not a local fail. A passing pinned local task
      // opens on the local verdict alone and never fakes a VM pass; anything
      // else stays fail-closed with the LOCAL reason named, not "stale cache".
      maybeRefresh();
      if (localV.open) {
        console.log(`GATE OPEN (local verdict — VM_UNKNOWN, cache ${cache.file}) — refresh: node ~/vm-gate-status.mjs`);
        break;
      }
      console.log(`GATE CLOSED (${localV.label}: ${localV.reason}) — VM_UNKNOWN is not the failure; refresh: node ~/vm-gate-status.mjs`);
      process.exit(1);
    }
    if (!(state.complete || Number(state.score) >= Number(state.threshold))) {
      console.log(`GATE CLOSED: ${state.score}/${state.threshold} — keep working`);
      process.exit(1);
    }
    if (pinCheck.pinned && !pinCheck.ok) {
      console.log(`GATE CLOSED (pin): ${pinCheck.reason}`);
      console.log(`RUN: node "$HOME/bin/steroids-queue.mjs" approve <id>  # re-approve the changed task`);
      process.exit(1);
    }
    if (below) {
      console.log(`GATE CLOSED (task ${task.task.id}): ${task.score}/${policy.threshold} — keep working`);
      process.exit(1);
    }
    if (proseOpen) {
      console.log(`GATE CLOSED (human): ${pendingHuman.length} prose check(s) need acknowledgement: ${pendingHuman.slice(0, 5).join("; ")}`);
      console.log(`RUN: node ~/bin/steroids-queue.mjs ack <task-id>${pinned.sessionID ? `   # session ${pinned.sessionID}` : ""}`);
      process.exit(1);
    }
    if (evidence && !evidence.ok) {
      console.log(`GATE CLOSED (evidence): ${evidence.reason}`);
      console.log(`RUN: node "$HOME/.steroids/harness/run.mjs" evidence${pinned.sessionID ? ` --session ${pinned.sessionID}` : ""}`);
      process.exit(1);
    }
    if (parity && !parity.ok) {
      console.log(`GATE CLOSED (parity): ${parity.reason}`);
      console.log(`RUN: node "$HOME/.steroids/harness/run.mjs" compare --target <url> --build <url>${pinned.sessionID ? ` --session ${pinned.sessionID}` : ""}`);
      process.exit(1);
    }
    console.log(`GATE OPEN: ${state.score}/${state.threshold} (fresh)${evidence ? " + evidence" : ""}${parity ? " + parity" : ""}`);
    break;
  }

  case "browser": {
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
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    const result = await decide(input);
    console.log(JSON.stringify(result, null, 2));
    if (result.action === "error") process.exit(1);
    break;
  }

  default:
    console.error("usage: run.mjs <context|check|doctor|gate|status|skill|lessons|probe|sessions|pin|evidence|compare|craft|browser>");
    process.exit(64);
}

// Plugins start background loops and HTTP listeners; a CLI run ends now.
process.exit(0);
