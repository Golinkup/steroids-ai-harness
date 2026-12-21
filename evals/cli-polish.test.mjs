// cli-polish.test.mjs — A17 CLI polish: watch debounce/fan-out + loop,
// NO_COLOR/--plain ANSI stripping, zsh completions and --json consistency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDebouncer, watchLoop, parseWatchArgs, isIgnoredWatchPath } from "../harness/watch.mjs";
import { colorEnabled, createColors, stripAnsi } from "../harness/cli-color.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN = path.join(ROOT, "harness", "run.mjs");
const ZSH = path.join(ROOT, "completions", "steroids-completion.zsh");

function tempDir(prefix = "cli-polish-") {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function envFor(home, extra = {}) {
  const env = { ...process.env };
  delete env.NO_COLOR;
  delete env.FORCE_COLOR;
  Object.assign(env, {
    HOME: home,
    STEROIDS_HOME: path.join(home, "steroids-home"),
    HARNESS_GRAPH_DIR: path.join(home, "graph"),
  }, extra);
  return env;
}

function runCli(args, { cwd = ROOT, home, env = {} } = {}) {
  const h = home || tempDir("cli-home-");
  return spawnSync(process.execPath, [RUN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    env: envFor(h, env),
  });
}

const tick = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    advance(ms) {
      now += ms;
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) {
        timers.delete(id);
        t.fn();
      }
    },
    get pending() {
      return timers.size;
    },
  };
}

test("parseWatchArgs parses flags/env defaults and rejects bad values", () => {
  const once = parseWatchArgs(["--once"]);
  assert.equal(once.once, true);
  assert.equal(once.debounceMs, 250);
  assert.equal(once.maxRuns, Infinity);

  const opts = parseWatchArgs(["--debounce", "40", "--max-runs=3", "--json", "--plain"]);
  assert.equal(opts.debounceMs, 40);
  assert.equal(opts.maxRuns, 3);
  assert.equal(opts.json, true);
  assert.equal(opts.plain, true);
  assert.equal(parseWatchArgs(["--interval", "75"]).debounceMs, 75);
  assert.equal(parseWatchArgs(["--debounce=0"]).debounceMs, 0);

  const env = parseWatchArgs([], { STEROIDS_WATCH_DEBOUNCE_MS: "15", STEROIDS_WATCH_MAX_RUNS: "4" });
  assert.equal(env.debounceMs, 15);
  assert.equal(env.maxRuns, 4);

  assert.match(parseWatchArgs(["--nope"]).error, /unknown watch option/);
  assert.match(parseWatchArgs(["--debounce", "-1"]).error, /non-negative/);
  assert.match(parseWatchArgs(["--max-runs", "0"]).error, /positive/);
  assert.match(parseWatchArgs(["--debounce"]).error, /requires a value/);
  assert.match(parseWatchArgs(["--max-runs=abc"]).error, /positive/);
});

test("debouncer fans out a burst of changes into one run after the quiet window", async () => {
  const clock = fakeTimers();
  const calls = [];
  const debouncer = createDebouncer({
    delayMs: 50,
    run: ({ run }) => {
      calls.push(run);
    },
    timers: clock.timers,
  });

  debouncer.trigger();
  clock.advance(30);
  debouncer.trigger();
  clock.advance(30);
  debouncer.trigger();
  assert.equal(debouncer.runs, 0);
  clock.advance(49);
  await tick();
  assert.equal(debouncer.runs, 0, "still inside the quiet window");
  clock.advance(1);
  await tick();
  assert.equal(debouncer.runs, 1, "one run for the whole burst");
  assert.deepEqual(calls, [1]);
  assert.equal(debouncer.pending, false);
  clock.advance(500);
  await tick();
  assert.equal(debouncer.runs, 1, "no extra run without new changes");
});

test("debouncer queues one follow-up for changes during an in-flight run", async () => {
  const clock = fakeTimers();
  const starts = [];
  const releases = [];
  const debouncer = createDebouncer({
    delayMs: 20,
    run: ({ run }) =>
      new Promise((resolve) => {
        starts.push(run);
        releases.push(resolve);
      }),
    timers: clock.timers,
  });

  debouncer.trigger();
  clock.advance(20);
  await tick();
  assert.deepEqual(starts, [1]);

  debouncer.trigger();
  debouncer.trigger();
  debouncer.trigger();
  clock.advance(20);
  await tick();
  assert.deepEqual(starts, [1], "runs never overlap");

  releases[0]();
  await tick();
  assert.equal(debouncer.pending, true, "follow-up scheduled after in-flight finishes");
  clock.advance(20);
  await tick();
  assert.deepEqual(starts, [1, 2], "burst during the run coalesced to one follow-up");

  releases[1]();
  await tick();
  assert.equal(debouncer.pending, false);
  assert.equal(debouncer.runs, 2);
  debouncer.cancel();
});

test("isIgnoredWatchPath ignores harness state dirs and accepts source paths", () => {
  for (const p of [".steroids/evidence/latest.json", "node_modules/x/y.js", ".git/index", "coverage/lcov.info", ".harness/state.json"]) {
    assert.equal(isIgnoredWatchPath(p), true, p);
  }
  for (const p of ["src/app.js", "harness/run.mjs", "README.md", ""]) {
    assert.equal(isIgnoredWatchPath(p), false, p);
  }
});

test("watchLoop re-verifies once per debounced burst, ignores state paths and stops at maxRuns", async () => {
  let listener = null;
  let closed = false;
  const calls = [];
  const loop = watchLoop({
    root: "/tmp/fake-watch-root",
    debounceMs: 10,
    maxRuns: 2,
    runOnce: async ({ run }) => {
      calls.push(run);
      return {
        verdict: "DONE_PASS",
        tampered: false,
        exitCode: 0,
        report: { results: [{ id: "a", status: "pass", ms: 1 }] },
      };
    },
    watchFactory: (_dir, cb) => {
      listener = cb;
      return {
        on() {},
        close() {
          closed = true;
        },
      };
    },
  });
  assert.equal(typeof listener, "function", "watcher opened before initial run");
  await tick();
  assert.deepEqual(calls, [1]);

  listener("change", ".steroids/evidence/latest.json");
  listener("change", "node_modules/pkg/index.js");
  listener("change", ".git/index");
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(calls, [1], "ignored paths never re-trigger verification");

  listener("change", "src/a.js");
  listener("change", "src/b.js");
  listener("change", "src/c.js");
  const results = await loop;
  assert.deepEqual(calls, [1, 2], "burst coalesced into exactly one re-run");
  assert.equal(results.length, 2);
  assert.equal(closed, true);
});

test("color helper honours NO_COLOR, --plain, FORCE_COLOR and TTY detection", () => {
  assert.equal(colorEnabled({ argv: [], env: {}, stream: { isTTY: false } }), false);
  assert.equal(colorEnabled({ argv: [], env: {}, stream: { isTTY: true } }), true);
  assert.equal(colorEnabled({ argv: ["--plain"], env: { FORCE_COLOR: "1" }, stream: { isTTY: true } }), false);
  assert.equal(colorEnabled({ argv: [], env: { NO_COLOR: "1", FORCE_COLOR: "1" }, stream: { isTTY: true } }), false);
  assert.equal(colorEnabled({ argv: [], env: { NO_COLOR: "" }, stream: { isTTY: true } }), false);
  assert.equal(colorEnabled({ argv: [], env: { FORCE_COLOR: "0" }, stream: { isTTY: true } }), false);
  assert.equal(colorEnabled({ argv: [], env: { FORCE_COLOR: "1" }, stream: { isTTY: false } }), true);

  const off = createColors({ argv: ["--plain"], env: { FORCE_COLOR: "1" } });
  assert.equal(off.green("x"), "x");
  const on = createColors({ argv: [], env: { FORCE_COLOR: "1" } });
  assert.ok(on.green("x").includes("\u001b["));
  assert.equal(stripAnsi(on.green("x")), "x");
});

test("NO_COLOR and --plain remove ANSI escapes from CLI status output", () => {
  const home = tempDir("cli-color-");
  try {
    const colored = runCli(["status"], { home, env: { FORCE_COLOR: "1" } });
    assert.equal(colored.status, 0, colored.stderr);
    assert.ok(colored.stdout.includes("\u001b["), "FORCE_COLOR enables ANSI when allowed");

    const noColor = runCli(["status"], { home, env: { FORCE_COLOR: "1", NO_COLOR: "1" } });
    assert.equal(noColor.status, 0, noColor.stderr);
    assert.ok(!noColor.stdout.includes("\u001b["), "NO_COLOR must strip ANSI");

    for (const args of [["--plain", "status"], ["status", "--plain"]]) {
      const plain = runCli(args, { home, env: { FORCE_COLOR: "1" } });
      assert.equal(plain.status, 0, plain.stderr);
      assert.ok(!plain.stdout.includes("\u001b["), `--plain must strip ANSI: ${args.join(" ")}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zsh completion contains all top-level commands and second-level subcommands", () => {
  const zsh = readFileSync(ZSH, "utf8");
  assert.match(zsh, /^#compdef steroids/);
  assert.match(zsh, /compdef _steroids steroids/);
  const topLevel = [
    "done", "init-all", "gate", "status", "evidence", "check", "lessons", "memory",
    "context", "probe", "eval", "sessions", "replay", "pin", "graph", "resume",
    "server", "tools", "browser", "craft", "compare", "skill", "doctor", "audit",
    "watch", "steroids", "mcp:capabilities", "mcp:inspect", "help",
  ];
  for (const command of topLevel) assert.ok(zsh.includes(command), `missing top-level: ${command}`);
  const groups = {
    done: ["init", "verify", "status", "install", "hook", "loop", "lock", "unlock", "reset"],
    graph: ["init", "step", "run", "resume", "checkpoint", "state", "plan"],
    tools: ["search", "schema", "call", "catalog", "meta", "stats", "progressive"],
    memory: ["retrieve", "record", "consolidate", "stats"],
    eval: ["run", "abc", "code", "llm-judge", "agent-judge"],
    server: ["list", "connect", "disconnect", "auto"],
  };
  for (const [sub, words] of Object.entries(groups)) {
    assert.match(zsh, new RegExp(`${sub}\\)\\s+subcommands=\\(`), `missing group ${sub}`);
    for (const word of words) assert.ok(zsh.includes(word), `missing ${sub} subcommand: ${word}`);
  }
});

test("watch --once keeps the original human output and exit codes", () => {
  const dir = tempDir("watch-once-");
  const home = tempDir("watch-once-home-");
  try {
    writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify({
      goal: "watch once fixture",
      checks: [{ id: "ok", run: "true" }],
    }));
    const r = runCli(["watch", "--once"], { cwd: dir, home });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /✓ ok/);
    assert.match(r.stdout, /\nDONE_PASS\n$/);

    const failing = tempDir("watch-once-fail-");
    try {
      writeFileSync(path.join(failing, "steroids.contract.json"), JSON.stringify({
        goal: "watch once fail",
        checks: [{ id: "bad", run: "false" }],
      }));
      const f = runCli(["watch", "--once"], { cwd: failing, home });
      assert.equal(f.status, 1, f.stdout + f.stderr);
      assert.match(f.stdout, /\nDONE_FAIL\n$/);
      const j = runCli(["watch", "--once", "--json"], { cwd: failing, home });
      assert.equal(j.status, 1, j.stdout + j.stderr);
      const parsed = JSON.parse(j.stdout);
      assert.equal(parsed.verdict, "DONE_FAIL");
      assert.equal(parsed.exitCode, 1);
    } finally {
      rmSync(failing, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("watch loop bounded run prints one-line verdict and rejects bad flags", () => {
  const dir = tempDir("watch-bounded-");
  const home = tempDir("watch-bounded-home-");
  try {
    writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify({
      goal: "watch bounded fixture",
      checks: [{ id: "ok", run: "true" }],
    }));
    const human = runCli(["watch", "--max-runs", "1", "--debounce", "5"], { cwd: dir, home });
    assert.equal(human.status, 0, human.stdout + human.stderr);
    assert.match(human.stdout, /^watch: DONE_PASS \(1\/1 checks, \d+ms\)\n$/);

    const json = runCli(["watch", "--max-runs", "1", "--json"], { cwd: dir, home });
    assert.equal(json.status, 0, json.stdout + json.stderr);
    const lines = json.stdout.trim().split("\n");
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.event, "watch-result");
    assert.equal(parsed.run, 1);
    assert.equal(parsed.verdict, "DONE_PASS");
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.total, 1);

    const bad = runCli(["watch", "--bogus"], { cwd: dir, home });
    assert.equal(bad.status, 64);
    assert.match(bad.stderr, /unknown watch option/);
    assert.match(bad.stderr, /--debounce/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("--json commands emit valid JSON with stable shapes", () => {
  const home = tempDir("cli-json-");
  const cwd = tempDir("cli-json-cwd-");
  try {
    const status = runCli(["status", "--json"], { home, cwd });
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    for (const key of ["verdict", "open", "reason", "task", "evidence", "parity", "humanPending", "sim"]) {
      assert.ok(key in statusJson, `status --json missing ${key}`);
    }
    assert.equal(typeof statusJson.verdict, "string");
    assert.equal(statusJson.task, null);

    const gate = runCli(["gate", "--json"], { home, cwd });
    assert.equal(gate.status, 1, gate.stdout + gate.stderr);
    const gateJson = JSON.parse(gate.stdout);
    for (const key of ["verdict", "open", "reason", "taskId", "score", "threshold", "pinned", "evidence", "parity", "humanPending", "requiredTask"]) {
      assert.ok(key in gateJson, `gate --json missing ${key}`);
    }
    assert.equal(gateJson.open, false);

    const lessons = runCli(["lessons", "--json"], { home, cwd });
    assert.equal(lessons.status, 0, lessons.stderr);
    assert.ok(Array.isArray(JSON.parse(lessons.stdout)));

    const doctor = runCli(["doctor", "--json"], { home, cwd });
    const doctorJson = JSON.parse(doctor.stdout);
    assert.equal(typeof doctorJson, "object");
    assert.ok(doctorJson !== null && !Array.isArray(doctorJson));

    const skills = runCli(["skill", "list", "--json"], { home, cwd });
    assert.equal(skills.status, 0, skills.stderr);
    assert.ok(Array.isArray(JSON.parse(skills.stdout)));

    const abc = runCli(["eval", "abc", "--json"], { home, cwd });
    assert.equal(abc.status, 1, abc.stdout + abc.stderr);
    const abcJson = JSON.parse(abc.stdout);
    assert.equal(typeof abcJson.verdict, "string");

    const fixture = tempDir("cli-json-watch-");
    try {
      writeFileSync(path.join(fixture, "steroids.contract.json"), JSON.stringify({
        goal: "json watch fixture",
        checks: [{ id: "ok", run: "true" }],
      }));
      const watch = runCli(["watch", "--once", "--json"], { home, cwd: fixture });
      assert.equal(watch.status, 0, watch.stdout + watch.stderr);
      const watchJson = JSON.parse(watch.stdout);
      assert.equal(watchJson.event, "watch-result");
      assert.equal(watchJson.verdict, "DONE_PASS");
      assert.equal(watchJson.goal, "json watch fixture");
      assert.ok(Array.isArray(watchJson.checks));
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
