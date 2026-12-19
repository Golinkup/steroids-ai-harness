#!/usr/bin/env node
// watchdog.mjs — read-only health verdict for the 24h steroids-worker run.
// Repo-izes /tmp/opencode/verify-24h-alive.mjs + ORCHESTRATION.md tick steps 0/2.
// BOUNDED: report-only. No restarts, kills, feeds, writes, or LLM calls.
// Owner-gated interventions (NOT performed here — owner/director decide):
//   1. systemctl --user restart steroids-worker  (service inactive/failed)
//   2. re-dispatch failedStalled agents          (agents.json via agent-sweep)
//   3. pause wave dispatch                       (brain :4000 down)
//   4. load buffer goals / repin pool            (pool exhausted or <=2 left)
//   5. renew deadlineAt                          (24h window expired)
// Exit 0 healthy / 1 degraded / 2 critical. Unreadable state => critical
// verdict in JSON, never a crash. Rules: any fail, or error on a required
// check => critical; any warn/error => degraded; else healthy. Required:
// service, nrestarts, worker-state, ledger. Optional: pool, brain, agents.
//   node scripts/watchdog.mjs                  live: systemctl + feeder
//                                               --status + GET :4000/health
//   node scripts/watchdog.mjs --fixtures DIR   hermetic: reads DIR only,
//                                               no exec, no network (evals)
//   --agents PATH   agent ledger (default /tmp/opencode/week24/agents.json)
// Env: WATCHDOG_SERVICE, WATCHDOG_STATE_DIR, WATCHDOG_LEDGER, WATCHDOG_BRAIN_URL,
//      WATCHDOG_FEEDER (feeder .mjs path; default <repo>/bin/steroids-feeder.mjs)
import { readFileSync, existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sweepAgents, DEFAULT_LEDGER } from "./agent-sweep.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SVC = process.env.WATCHDOG_SERVICE || "steroids-worker";
const STATE_DIR = process.env.WATCHDOG_STATE_DIR || join(homedir(), ".local/state/steroids-247");
const LEDGER = process.env.WATCHDOG_LEDGER || join(homedir(), ".harness-completion.jsonl");
const BRAIN_URL = process.env.WATCHDOG_BRAIN_URL || "http://127.0.0.1:4000/health";
const FEEDER = process.env.WATCHDOG_FEEDER || join(HERE, "..", "bin", "steroids-feeder.mjs");
const TICK_WARN_MS = 35 * 60e3; // work-loop spawn blocks ticks up to 30min + slack
const TICK_CRIT_MS = 4 * 3600e3; // service active but silent >4h = wedged
const LEDGER_SILENT_MS = 24 * 3600e3;

const argv = process.argv.slice(2);
let fixtures = null;
let agentsPath = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--fixtures" && argv[i + 1]) fixtures = argv[++i];
  else if (argv[i] === "--agents" && argv[i + 1]) agentsPath = argv[++i];
  else {
    console.error("usage: watchdog.mjs [--fixtures DIR] [--agents PATH]");
    process.exit(2);
  }
}
if (!agentsPath) agentsPath = fixtures ? join(fixtures, "agents.json") : process.env.WATCHDOG_AGENTS || DEFAULT_LEDGER;

const fRead = (n) => readFileSync(join(fixtures, n), "utf8");
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000 });
  if (r.error) throw r.error;
  return r.stdout || "";
};

const checks = [];
const add = async (name, required, fn) => {
  let r;
  try {
    r = await fn();
  } catch (e) {
    r = { status: "error", detail: String(e.message || e).slice(0, 160) };
  }
  checks.push({ name, required, ...r });
};

await add("service", true, () => {
  const out = (fixtures ? fRead("is-active.txt") : run("systemctl", ["--user", "is-active", SVC])).trim();
  if (out === "active") return { status: "ok", detail: "active" };
  if (out === "activating" || out === "reloading") return { status: "warn", detail: out };
  return { status: "fail", detail: `is-active=${out || "?"}` };
});

await add("nrestarts", true, () => {
  const out = (fixtures ? fRead("nrestarts.txt")
    : run("systemctl", ["--user", "show", SVC, "-p", "NRestarts", "--value"])).trim();
  const n = Number(out);
  if (!Number.isInteger(n)) return { status: "error", detail: `NRestarts=${out || "?"}` };
  return n === 0 ? { status: "ok", detail: "NRestarts=0" }
    : { status: "warn", detail: `NRestarts=${n} (flap regression)` };
});

await add("worker-state", true, () => {
  const raw = fixtures ? fRead("worker-state.json") : readFileSync(join(STATE_DIR, "worker-state.json"), "utf8");
  const w = JSON.parse(raw);
  const tick = Date.parse(w.lastTick);
  const dl = Date.parse(w.deadlineAt);
  if (!Number.isFinite(tick)) throw new Error("lastTick missing/invalid");
  if (!Number.isFinite(dl)) throw new Error("deadlineAt missing/invalid");
  const ageMin = Math.round((Date.now() - tick) / 60000);
  const parts = [`lastTick ${ageMin}m ago`];
  let status = "ok";
  if (Date.now() - tick > TICK_CRIT_MS) status = "fail";
  else if (Date.now() - tick > TICK_WARN_MS) status = "warn";
  if (dl <= Date.now()) {
    if (status === "ok") status = "warn";
    parts.push(`deadline past (${new Date(dl).toISOString()})`);
  }
  return { status, detail: parts.join("; ") };
});

await add("ledger", true, () => {
  const path = fixtures ? join(fixtures, "completion-ledger.jsonl") : LEDGER;
  const raw = readFileSync(path, "utf8");
  const mtime = statSync(path).mtimeMs;
  const cut = Date.now() - LEDGER_SILENT_MS;
  let rows = 0;
  let parsed = 0;
  let recent = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    rows++;
    try {
      const row = JSON.parse(line);
      parsed++;
      if (Date.parse(row.ts) >= cut) recent++;
    } catch {}
  }
  if (rows > 0 && parsed === 0) throw new Error("no parseable ledger rows");
  const ageMin = Math.round((Date.now() - mtime) / 60000);
  return recent === 0
    ? { status: "warn", detail: `0 rows in 24h (total ${rows}, mtime ${ageMin}m ago)` }
    : { status: "ok", detail: `${recent} rows/24h, total ${rows}, mtime ${ageMin}m ago` };
});

await add("pool", false, () => {
  let j;
  if (fixtures) j = JSON.parse(fRead("feeder-status.json"));
  else j = JSON.parse(run(process.execPath, [FEEDER, "--status"]));
  if (!j.next) return { status: "warn", detail: "POOL EXHAUSTED" };
  const remaining = Math.max(0, (j.poolSize || 0) - (j.state?.nextIndex || 0));
  return remaining <= 2
    ? { status: "warn", detail: `pool ${remaining} left of ${j.poolSize}` }
    : { status: "ok", detail: `pool ${remaining}/${j.poolSize} left, next ${j.next.id}${j.due ? " DUE" : ""}` };
});

await add("brain", false, async () => {
  if (fixtures) {
    const code = fRead("brain-health.txt").trim();
    return code === "200"
      ? { status: "ok", detail: "GET /health 200" }
      : { status: "warn", detail: code === "ERR" ? "GET /health unreachable" : `GET /health -> ${code}` };
  }
  const r = await fetch(BRAIN_URL, { signal: AbortSignal.timeout(4000) }); // GET-only
  return r.status === 200
    ? { status: "ok", detail: "GET /health 200" }
    : { status: "warn", detail: `GET /health -> ${r.status}` };
});

await add("agents", false, () => {
  if (!existsSync(agentsPath)) return { status: "skip", detail: `no ledger at ${agentsPath}` };
  const ledger = JSON.parse(readFileSync(agentsPath, "utf8"));
  if (!ledger || !Array.isArray(ledger.agents)) throw new Error("agents[] missing");
  const s = sweepAgents(agentsPath);
  return s.failedStalled.length
    ? { status: "warn", detail: `failedStalled: ${s.failedStalled.map((f) => f.wave).join(",")} (re-dispatch owner-gated)` }
    : { status: "ok", detail: `${s.inFlight} in flight, ${s.deliverablesReady.length} ready` };
});

const critical = checks.some((c) => c.status === "fail" || (c.status === "error" && c.required));
const degraded = checks.some((c) => c.status === "warn" || c.status === "error");
const verdict = critical ? "critical" : degraded ? "degraded" : "healthy";
console.log(JSON.stringify({
  tool: "watchdog",
  mode: fixtures ? "fixtures" : "live",
  generatedAt: new Date().toISOString(),
  verdict,
  exit: { healthy: 0, degraded: 1, critical: 2 }[verdict],
  interventions: "none — report-only; owner-gated list in scripts/watchdog.mjs header",
  checks,
}, null, 1));
process.exit({ healthy: 0, degraded: 1, critical: 2 }[verdict]);
