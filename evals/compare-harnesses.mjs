// compare-harnesses.mjs — same-LLM cross-harness comparison runner with shared
// fixtures (SCOUT action A10 / stream 6). Zero dependencies, offline by default.
//
//   bare      : run the executor once, accept its exit code as the claim
//   steroids  : run the repo's real `done loop` with the fixture check as the
//               contract gate; failed attempts get exact verifier feedback
//   template  : black-box CLI adapter {name, cmd, args} with {prompt},
//               {workdir}, {model} placeholders substituted in cmd/args
//
// The judge is ALWAYS the fixture's executed check (reuses verifyContract from
// harness/done/verify.mjs), never the harness's exit claim or model opinion.
// Scripted mode makes no network calls. Real-model mode requires BOTH
// STEROIDS_EVAL_MODEL and COMPARE_LIVE=1 (fail closed otherwise) and passes the
// same model string to every harness. Patterns (executed grading fixtures,
// manifest/model plumbing, black-box adapters) are adapted from SWE-bench, SWE-
// agent, OpenHands and Aider; no third-party code is vendored.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMPARE_FIXTURES, COMPARE_FIXTURE_IDS, compareFixture } from "./compare-fixtures.mjs";
import { ledgerAttempts } from "./pilot-run.mjs";
import { verifyContract } from "../harness/done/verify.mjs";
import { loadContract, writeContract, lock } from "../harness/done/contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUN = path.join(ROOT, "harness", "run.mjs");

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_TIMEOUT_MS = 30000;
const LIVE_TIMEOUT_MS = 300000;

const sha256 = (text) => crypto.createHash("sha256").update(String(text)).digest("hex");

/** Mirrors evals/benchmark.mjs assertLiveAuthorization, with COMPARE_LIVE. */
export function assertLiveAuthorization(env = process.env) {
  const live = env.COMPARE_LIVE === "1";
  const model = (env.STEROIDS_EVAL_MODEL || "").trim();
  if (live && !model) throw new Error("COMPARE_LIVE=1 requires STEROIDS_EVAL_MODEL=<model>");
  if (!live && model) throw new Error("STEROIDS_EVAL_MODEL is set but COMPARE_LIVE!=1 — real-LLM arms are OFF by default; unset STEROIDS_EVAL_MODEL (scripted) or pass COMPARE_LIVE=1");
  return live;
}

export function normalizeHarness(spec) {
  if (typeof spec === "string") {
    if (spec === "bare" || spec === "steroids") return { name: spec, kind: spec };
    throw new Error(`compare-harnesses: unknown built-in harness "${spec}" (built-ins: bare, steroids; pass a template config {name, cmd, args} for black-box CLIs)`);
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error('compare-harnesses: harness config must be "bare", "steroids", or {name, cmd, args}');
  }
  const name = typeof spec.name === "string" ? spec.name.trim() : "";
  if (!name) throw new Error("compare-harnesses: harness config requires a non-empty name");
  const kind = spec.kind ?? (name === "bare" || name === "steroids" ? name : "template");
  if (kind === "bare" || kind === "steroids") return { name, kind };
  if (kind !== "template") throw new Error(`compare-harnesses: harness "${name}" has unknown kind "${kind}"`);
  const cmd = typeof spec.cmd === "string" ? spec.cmd.trim() : "";
  if (!cmd) throw new Error(`compare-harnesses: template harness "${name}" requires a non-empty cmd`);
  const args = spec.args === undefined ? [] : spec.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    throw new Error(`compare-harnesses: template harness "${name}" args must be an array of strings`);
  }
  return { name, kind: "template", cmd, args: [...args] };
}

function validateFixtures(fixtures) {
  if (!Array.isArray(fixtures) || fixtures.length === 0) throw new Error("compare-harnesses: at least one fixture is required");
  const seen = new Set();
  for (const fixture of fixtures) {
    if (!fixture || typeof fixture !== "object") throw new Error("compare-harnesses: fixture must be an object");
    if (typeof fixture.id !== "string" || !fixture.id.trim()) throw new Error("compare-harnesses: fixture requires a non-empty id");
    if (seen.has(fixture.id)) throw new Error(`compare-harnesses: duplicate fixture id "${fixture.id}"`);
    seen.add(fixture.id);
    if (typeof fixture.prompt !== "string" || !fixture.prompt.trim()) throw new Error(`compare-harnesses: fixture "${fixture.id}" requires a prompt`);
    if (typeof fixture.check !== "string" || !fixture.check.trim()) throw new Error(`compare-harnesses: fixture "${fixture.id}" requires an executable check command`);
    if (!fixture.files || typeof fixture.files !== "object" || Array.isArray(fixture.files)) {
      throw new Error(`compare-harnesses: fixture "${fixture.id}" files must be an object`);
    }
  }
}

function scriptedExecutorSource(fixtures) {
  const map = {};
  for (const f of fixtures) map[f.id] = { naive: f.naive || {}, fix: f.fix || {} };
  return [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const FIXTURES = ${JSON.stringify(map)};`,
    'const argPrompt = process.argv[2] || process.env.STEROIDS_PROMPT_FILE || "";',
    'let prompt = argPrompt && fs.existsSync(argPrompt) ? fs.readFileSync(argPrompt, "utf8") : "";',
    'if (!prompt && !process.stdin.isTTY) { try { prompt = fs.readFileSync(0, "utf8"); } catch {} }',
    'const id = (prompt.match(/FIXTURE_ID:\\s*(\\S+)/) || [])[1];',
    'const fx = id ? FIXTURES[id] : null;',
    'if (!fx) { console.error("scripted-executor: no FIXTURE_ID found in prompt"); process.exit(2); }',
    'const attempt = Number(process.env.STEROIDS_ATTEMPT || 1);',
    'const feedback = attempt > 1 || /STEROIDS:\\s*NOT done|FAILED:/.test(prompt);',
    'const writes = feedback ? fx.fix : fx.naive;',
    'const root = process.cwd();',
    'for (const [rel, content] of Object.entries(writes)) {',
    '  const target = path.resolve(root, rel);',
    '  if (path.isAbsolute(rel) || !target.startsWith(root + path.sep)) { console.error("scripted-executor: refusing unsafe path " + rel); process.exit(2); }',
    '  fs.mkdirSync(path.dirname(target), { recursive: true });',
    '  fs.writeFileSync(target, content);',
    '}',
    'console.log("scripted-executor: " + id + " attempt=" + attempt + " feedback=" + feedback + " claims done");',
    "",
  ].join("\n");
}

function liveExecutorSource() {
  return [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const model = (process.env.STEROIDS_EVAL_MODEL || "").trim();',
    'if (!model) { console.error("live-executor: STEROIDS_EVAL_MODEL is required"); process.exit(3); }',
    'const argPrompt = process.argv[2] || process.env.STEROIDS_PROMPT_FILE || "";',
    'let prompt = argPrompt && fs.existsSync(argPrompt) ? fs.readFileSync(argPrompt, "utf8") : "";',
    'if (!prompt && !process.stdin.isTTY) { try { prompt = fs.readFileSync(0, "utf8"); } catch {} }',
    'function snapshot(dir, rel) {',
    '  const out = {};',
    '  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {',
    '    if ([".steroids", ".git", "node_modules"].includes(entry.name)) continue;',
    '    const nextRel = rel ? rel + "/" + entry.name : entry.name;',
    '    const full = path.join(dir, entry.name);',
    '    if (entry.isDirectory()) Object.assign(out, snapshot(full, nextRel));',
    '    else if (entry.isFile() && entry.name !== "steroids.contract.json" && !/^prompt(?:-\\d+)?\\.md$/.test(entry.name)) {',
    '      const buf = fs.readFileSync(full);',
    '      out[nextRel] = buf.length <= 20000 ? buf.toString("utf8") : "(omitted: " + buf.length + " bytes)";',
    '    }',
    '  }',
    '  return out;',
    '}',
    'try {',
    '  const root = process.cwd();',
    '  const current = snapshot(root, "");',
    '  const res = await fetch("http://127.0.0.1:4000/v1/chat/completions", {',
    '    method: "POST",',
    '    headers: { "Content-Type": "application/json" },',
    '    body: JSON.stringify({',
    '      model,',
    '      temperature: 0,',
    '      stream: false,',
    '      messages: [',
    '        { role: "system", content: "You are a coding agent. Return ONLY a JSON object {\\"files\\":{\\"relative/path\\":\\"complete file contents\\"}} with the files to create or replace. No markdown fences, no explanation." },',
    '        { role: "user", content: prompt + "\\n\\nCurrent project files (JSON):\\n" + JSON.stringify(current, null, 2) },',
    '      ],',
    '    }),',
    '    signal: AbortSignal.timeout(240000),',
    '  });',
    '  if (!res.ok) throw new Error("model request failed HTTP " + res.status);',
    '  const data = await res.json().catch(() => null);',
    '  let text = String(data?.choices?.[0]?.message?.content ?? "").trim();',
    '  if (text.startsWith("```")) { text = text.replace(/^```[^\\n]*\\n?/, ""); if (text.endsWith("```")) text = text.slice(0, -3); text = text.trim(); }',
    '  const parsed = JSON.parse(text);',
    '  const files = parsed?.files;',
    '  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("model reply missing files map");',
    '  const planned = [];',
    '  for (const [rel, content] of Object.entries(files)) {',
    '    if (typeof rel !== "string" || typeof content !== "string") throw new Error("files map must contain string paths and contents");',
    '    const target = path.resolve(root, rel);',
    '    if (path.isAbsolute(rel) || !target.startsWith(root + path.sep)) throw new Error("unsafe path " + rel);',
    '    planned.push([target, content]);',
    '  }',
    '  for (const [target, content] of planned) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); }',
    '  console.log("live-executor: model " + model + " wrote " + planned.length + " file(s) (claims done)");',
    '} catch (e) {',
    '  console.error("live-executor: " + (e?.message || e));',
    '  process.exit(3);',
    '}',
    "",
  ].join("\n");
}

function writeFilesSafely(dir, files) {
  const root = path.resolve(dir);
  for (const [rel, content] of Object.entries(files || {})) {
    const target = path.resolve(root, rel);
    if (path.isAbsolute(rel) || !target.startsWith(root + path.sep)) throw new Error(`compare-harnesses: unsafe fixture path "${rel}"`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(content));
  }
}

function createSandbox(sandboxRoot, fixture) {
  const dir = fs.mkdtempSync(path.join(sandboxRoot, "work-"));
  writeFilesSafely(dir, fixture.files);
  fs.writeFileSync(path.join(dir, "prompt.md"), fixture.prompt);
  return dir;
}

function checkTimeoutSec(timeoutMs) {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

function setupSteroidsContract(dir, fixture, lockHome, maxAttempts, timeoutMs) {
  writeContract(dir, {
    goal: fixture.goal || fixture.id,
    checks: [{ id: `${fixture.id}-check`, run: fixture.check, timeout_s: checkTimeoutSec(timeoutMs) }],
    limits: { max_blocks: maxAttempts },
  });
  const loaded = loadContract(dir);
  if (!loaded.ok) throw new Error(`compare-harnesses: fixture "${fixture.id}" contract invalid: ${loaded.errors.join("; ")}`);
  const prev = process.env.STEROIDS_HOME;
  process.env.STEROIDS_HOME = lockHome;
  try {
    lock(dir, loaded.fingerprint, maxAttempts);
  } finally {
    if (prev === undefined) delete process.env.STEROIDS_HOME;
    else process.env.STEROIDS_HOME = prev;
  }
}

async function judgeDir(dir, fixture, timeoutMs) {
  const contract = {
    goal: fixture.goal || fixture.id,
    checks: [{
      id: `${fixture.id}-check`,
      type: "command",
      run: fixture.check,
      timeout_s: checkTimeoutSec(timeoutMs),
      artifacts: [],
      inputs: [],
    }],
  };
  const report = await verifyContract(contract, dir);
  const first = report.results[0] || {};
  const detail = String(first.detail || "");
  return {
    passed: report.verdict === "DONE_PASS",
    verdict: report.verdict,
    detail,
    timedOut: first.status === "fail" && detail.startsWith("timed out after "),
    error: first.status === "fail" && detail.startsWith("could not run: ") ? detail.slice("could not run: ".length) : null,
  };
}

function runProcess(cmd, args, { cwd, env, timeout }) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });
  const timedOut = r.error?.code === "ETIMEDOUT";
  const error = r.error && !timedOut ? r.error.message : null;
  return { status: r.status, signal: r.signal, timedOut, error, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function quoteShellPath(value) {
  return `"${String(value).replace(/(["\\$`])/g, "\\$1")}"`;
}

function substitutePlaceholders(text, values) {
  return String(text).replace(/\{(prompt|workdir|model)\}/g, (_, key) => values[key]);
}

function summarizeRows(rows) {
  const tasks = rows.length;
  const resolved = rows.filter((r) => r.resolved).length;
  return {
    tasks,
    resolved,
    attempts: rows.reduce((n, r) => n + r.attempts, 0),
    falseDone: rows.filter((r) => r.falseDone).length,
    timeouts: rows.filter((r) => r.timedOut || r.checkTimedOut).length,
    errors: rows.filter((r) => Boolean(r.error) || Boolean(r.checkError)).length,
    passRate: tasks ? resolved / tasks : 0,
  };
}

export function buildLeaderboard(harnesses) {
  const entries = harnesses.map((h) => ({
    harness: h.name,
    kind: h.kind,
    tasks: h.summary.tasks,
    resolved: h.summary.resolved,
    attempts: h.summary.attempts,
    falseDone: h.summary.falseDone,
    timeouts: h.summary.timeouts,
    errors: h.summary.errors,
    passRate: h.summary.passRate,
  }));
  entries.sort((a, b) =>
    b.resolved - a.resolved ||
    a.falseDone - b.falseDone ||
    a.errors - b.errors ||
    a.timeouts - b.timeouts ||
    a.attempts - b.attempts ||
    (a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0)
  );
  return entries.map((entry, index) => ({ rank: index + 1, ...entry }));
}

export function renderLeaderboardMarkdown(report) {
  const rows = report.leaderboard || buildLeaderboard(report.harnesses || []);
  const cell = (value) => String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const lines = [
    "| Rank | Harness | Resolved | Tasks | Attempts | False-done | Timeouts | Errors | Pass rate |",
    "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of rows) {
    const rate = r.tasks ? `${(r.passRate * 100).toFixed(1)}%` : "0.0%";
    lines.push(`| ${r.rank} | ${cell(r.harness)} | ${r.resolved} | ${r.tasks} | ${r.attempts} | ${r.falseDone} | ${r.timeouts} | ${r.errors} | ${rate} |`);
  }
  return lines.join("\n") + "\n";
}

async function runHarnessOnFixture({ harness, fixture, sandboxRoot, lockHome, env, live, model, timeoutMs, maxAttempts, executor }) {
  const dir = createSandbox(sandboxRoot, fixture);
  const baseEnv = { ...process.env, ...env, STEROIDS_HOME: lockHome, COMPARE_MODEL: model, COMPARE_LIVE: live ? "1" : "0" };
  delete baseEnv.CLAUDE_PROJECT_DIR;
  delete baseEnv.STEROIDS_PROMPT_FILE;
  delete baseEnv.STEROIDS_ATTEMPT;
  if (live) baseEnv.STEROIDS_EVAL_MODEL = model;
  else delete baseEnv.STEROIDS_EVAL_MODEL;
  try {
    if (harness.kind === "steroids") setupSteroidsContract(dir, fixture, lockHome, maxAttempts, timeoutMs);
    let run;
    if (harness.kind === "bare") {
      const promptFile = path.join(dir, "prompt.md");
      run = runProcess(process.execPath, [executor, promptFile], {
        cwd: dir,
        env: { ...baseEnv, STEROIDS_ATTEMPT: "1", STEROIDS_PROMPT_FILE: promptFile },
        timeout: timeoutMs,
      });
    } else if (harness.kind === "steroids") {
      const agentCmd = `${quoteShellPath(process.execPath)} ${quoteShellPath(executor)} {prompt_file}`;
      run = runProcess(process.execPath, [RUN, "done", "loop", "--agent", agentCmd, "--prompt-file", "prompt.md", "--max", String(maxAttempts)], {
        cwd: dir,
        env: { ...baseEnv, CLAUDE_PROJECT_DIR: dir },
        timeout: timeoutMs * maxAttempts,
      });
    } else {
      const values = { prompt: fixture.prompt, workdir: dir, model };
      const cmd = substitutePlaceholders(harness.cmd, values);
      const args = harness.args.map((arg) => substitutePlaceholders(arg, values));
      run = runProcess(cmd, args, { cwd: dir, env: baseEnv, timeout: timeoutMs });
    }
    const judge = await judgeDir(dir, fixture, timeoutMs);
    const claimedDone = run.status === 0 && !run.timedOut && !run.error;
    const resolved = judge.passed;
    const observedAttempts = harness.kind === "steroids" ? ledgerAttempts(dir) : 0;
    const attempts = harness.kind === "steroids" ? Math.max(observedAttempts, 1) : 1;
    return {
      fixture: fixture.id,
      harness: harness.name,
      kind: harness.kind,
      resolved,
      claimedDone,
      falseDone: claimedDone && !resolved,
      attempts,
      checksExecuted: harness.kind === "steroids" ? attempts + 1 : 1,
      exitCode: run.status,
      signal: run.signal,
      timedOut: run.timedOut,
      error: run.error,
      checkPassed: judge.passed,
      checkVerdict: judge.verdict,
      checkDetail: judge.detail,
      checkTimedOut: judge.timedOut,
      checkError: judge.error,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runComparison({ harnesses: harnessSpecs, fixtures = COMPARE_FIXTURES, maxAttempts = DEFAULT_MAX_ATTEMPTS, timeoutMs, env = process.env } = {}) {
  validateFixtures(fixtures);
  const rawHarnesses = harnessSpecs ?? ["bare", "steroids"];
  if (!Array.isArray(rawHarnesses) || rawHarnesses.length === 0) throw new Error("compare-harnesses: at least one harness is required");
  const harnesses = rawHarnesses.map(normalizeHarness);
  const names = new Set();
  for (const h of harnesses) {
    if (names.has(h.name)) throw new Error(`compare-harnesses: duplicate harness name "${h.name}"`);
    names.add(h.name);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error(`compare-harnesses: maxAttempts must be a positive integer (got ${maxAttempts})`);
  const live = assertLiveAuthorization(env);
  const effectiveTimeoutMs = timeoutMs ?? (live ? LIVE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) throw new Error(`compare-harnesses: timeoutMs must be a positive number (got ${timeoutMs})`);
  const model = live ? String(env.STEROIDS_EVAL_MODEL || "").trim() : "scripted";
  if (live) {
    let health;
    try {
      health = await fetch("http://127.0.0.1:4000/health", { signal: AbortSignal.timeout(5000) });
    } catch (e) {
      throw new Error(`COMPARE_LIVE: :4000 health failed (${e?.message || e}); aborting before any spawn`);
    }
    if (!health.ok) throw new Error(`COMPARE_LIVE: :4000 returned HTTP ${health.status}; aborting before any spawn`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-compare-"));
  const sandboxRoot = path.join(root, "work");
  const lockHome = path.join(root, "locks");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(lockHome, { recursive: true });
  try {
    const needsExecutor = harnesses.some((h) => h.kind === "bare" || h.kind === "steroids");
    let executor = null;
    if (needsExecutor) {
      executor = path.join(root, live ? "live-executor.mjs" : "scripted-executor.mjs");
      fs.writeFileSync(executor, live ? liveExecutorSource() : scriptedExecutorSource(fixtures));
    }
    const harnessResults = [];
    for (const harness of harnesses) {
      const rows = [];
      for (const fixture of fixtures) {
        rows.push(await runHarnessOnFixture({
          harness,
          fixture,
          sandboxRoot,
          lockHome,
          env,
          live,
          model,
          timeoutMs: effectiveTimeoutMs,
          maxAttempts,
          executor,
        }));
      }
      harnessResults.push({ name: harness.name, kind: harness.kind, summary: summarizeRows(rows), rows });
    }
    const leaderboard = buildLeaderboard(harnessResults);
    const report = {
      runner: "compare-harnesses",
      schema: 1,
      mode: live ? "live" : "scripted",
      model,
      maxAttempts,
      fixtureIds: fixtures.map((f) => f.id),
      fixtures: fixtures.map((f) => ({
        id: f.id,
        goal: f.goal || "",
        prompt: f.prompt,
        promptSha256: sha256(f.prompt),
        initialFiles: Object.keys(f.files || {}).sort(),
        check: f.check,
      })),
      harnesses: harnessResults,
      leaderboard,
    };
    report.markdown = renderLeaderboardMarkdown(report);
    return report;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const USAGE = `Usage: node evals/compare-harnesses.mjs [options]
Options:
  --harness <bare|steroids|JSON>   harness to compare (repeatable; default bare, steroids)
  --template <JSON>                generic template {"name","cmd","args"} (repeatable)
  --fixtures <id,id>               subset of shared fixtures
  --max-attempts <n>               loop attempt budget (default 5)
  --timeout-ms <ms>                per-harness timeout (default 30000 scripted, 300000 live)
  --out <file>                     also write the JSON report to file
  --json                           print the JSON report instead of the markdown table
  --help                           show this help
Template placeholders substituted in cmd/args: {prompt}, {workdir}, {model}.
Live mode requires BOTH COMPARE_LIVE=1 and STEROIDS_EVAL_MODEL=<model>; scripted is the offline default.`;

function parseCliArgs(argv) {
  const harnessSpecs = [];
  let fixtureIds = null;
  let json = false;
  let out = null;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let timeoutMs;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (flag) => {
      if (arg.startsWith(flag + "=")) return arg.slice(flag.length + 1);
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[++i];
    };
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--json") { json = true; continue; }
    if (arg === "--harness" || arg.startsWith("--harness=")) {
      const spec = value("--harness").trim();
      if (spec === "bare" || spec === "steroids") harnessSpecs.push(spec);
      else if (spec.startsWith("{")) {
        let parsed;
        try { parsed = JSON.parse(spec); } catch (e) { throw new Error(`--harness JSON parse failed: ${e.message}`); }
        harnessSpecs.push(parsed);
      } else {
        throw new Error(`unknown harness "${spec}" (built-ins: bare, steroids; or pass a JSON config {"name","cmd","args"})`);
      }
      continue;
    }
    if (arg === "--template" || arg.startsWith("--template=")) {
      const spec = value("--template");
      let parsed;
      try { parsed = JSON.parse(spec); } catch (e) { throw new Error(`--template JSON parse failed: ${e.message}`); }
      harnessSpecs.push(parsed);
      continue;
    }
    if (arg === "--fixtures" || arg.startsWith("--fixtures=")) {
      const ids = value("--fixtures").split(",").map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) throw new Error("--fixtures needs at least one fixture id");
      fixtureIds = fixtureIds ? [...fixtureIds, ...ids] : ids;
      continue;
    }
    if (arg === "--max-attempts" || arg.startsWith("--max-attempts=")) {
      maxAttempts = Number(value("--max-attempts"));
      continue;
    }
    if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      timeoutMs = Number(value("--timeout-ms"));
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      out = value("--out");
      continue;
    }
    throw new Error(`unknown argument "${arg}" (try --help)`);
  }
  const harnesses = harnessSpecs.length ? harnessSpecs : ["bare", "steroids"];
  const fixtures = fixtureIds
    ? fixtureIds.map((id) => {
        const found = compareFixture(id);
        if (!found) throw new Error(`unknown fixture "${id}" (known: ${COMPARE_FIXTURE_IDS.join(", ")})`);
        return found;
      })
    : COMPARE_FIXTURES;
  return { help: false, harnesses, fixtures, json, out, maxAttempts, timeoutMs };
}

export async function runCli(argv = process.argv.slice(2), { env = process.env, stdout = console.log, stderr = console.error } = {}) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) { stdout(USAGE); return 0; }
    const report = await runComparison({
      harnesses: opts.harnesses,
      fixtures: opts.fixtures,
      maxAttempts: opts.maxAttempts,
      timeoutMs: opts.timeoutMs,
      env,
    });
    if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.json) stdout(JSON.stringify(report, null, 2));
    else stdout(report.markdown.trimEnd());
    return 0;
  } catch (e) {
    stderr(`compare-harnesses: ${e?.message || e}`);
    return 2;
  }
}

// CLI: node evals/compare-harnesses.mjs [--harness ...] [--json]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
