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
// service, nrestarts, worker-state, ledger. Optional: pool, brain, agents,
// worker-lock (wave-40 M8), parked-items (wave-40 M2).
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
import { holderLive } from "./lock-identity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SVC = process.env.WATCHDOG_SERVICE || "steroids-worker";
const STATE_DIR = process.env.WATCHDOG_STATE_DIR || join(homedir(), ".local/state/steroids-247");
const LEDGER = process.env.WATCHDOG_LEDGER || join(homedir(), ".harness-completion.jsonl");
const BRAIN_URL = process.env.WATCHDOG_BRAIN_URL || "http://127.0.0.1:4000/health";
const FEEDER = process.env.WATCHDOG_FEEDER || join(HERE, "..", "bin", "steroids-feeder.mjs");
const TICK_WARN_MS = 35 * 60e3; // work-loop spawn blocks ticks up to 30min + slack
const TICK_CRIT_MS = 4 * 3600e3; // service active but silent >4h = wedged
const TICK_SKEW_MS = 5 * 60e3; // wave-33 (red-team d1, F4): lastTick farther in the FUTURE = skew/forgery, never "ok"
const LEDGER_SILENT_MS = 24 * 3600e3;
// wave-40 M8: worker.lock staleness window — same value the worker itself uses
// (steroids-worker.mjs:66; = 2x the 15min heartbeat at steroids-worker.mjs:69).
const LOCK_STALE_MS = Number(process.env.WATCHDOG_LOCK_STALE_MS) || 30 * 60e3;
// wave-40 M2: canonical queue (steroids-queue.mjs:50-51), HOME-based like the
// worker's read (steroids-worker.mjs:52); HARNESS-TASKS/ holds ses_*.json task
// files, not queue.json. Lane WORKER_STATE_DIRs never hold queue.json.
const QUEUE_JSON = process.env.WATCHDOG_QUEUE || join(homedir(), ".local/state/steroids-247/queue.json");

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
  const skew = tick > Date.now() + TICK_SKEW_MS; // wave-33 F4: future lastTick = skew/forgery, never "ok"
  const ageMin = Math.round((Date.now() - tick) / 60000);
  const parts = [skew ? `lastTick future-dated (${new Date(tick).toISOString()})` : `lastTick ${ageMin}m ago`];
  let status = "ok";
  if (skew) status = "warn";
  else if (Date.now() - tick > TICK_CRIT_MS) status = "fail";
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

await add("worker-lock", false, () => {
  // wave-40 M8: lock age + wave-13b identity. Stale = older than LOCK_STALE_MS
  // (2x heartbeat) AND holder dead/identity-broken per lock-identity.mjs
  // holderLive (pid-reuse + reboot aware, scripts/lock-identity.mjs:55).
  // wave-49 (d1): a DEAD holder warns regardless of age — ok requires the holder
  // alive (or no lock); a fresh `at`/mtime over a dead pid is a lock that was
  // never released, not health. An old lock with a LIVE holder is a slow tick
  // (brain wall ~21min), never "stale". Report-only: the next worker acquire
  // reaps a stale lock itself (steroids-worker.mjs:137-139).
  const parts = [];
  const readHolder = (p) => {
    if (!existsSync(p)) return null;
    try {
      const j = JSON.parse(readFileSync(p, "utf8"));
      return typeof j === "number" && j > 0 ? { pid: j } : j; // legacy bare-pid lock (steroids-queue.mjs:151-154)
    } catch { return {}; } // unreadable: not a holder
  };
  let status = "ok";
  const wl = fixtures ? join(fixtures, "worker.lock") : join(STATE_DIR, "worker.lock"); // steroids-worker.mjs:49
  const w = readHolder(wl);
  if (w === null) parts.push("worker.lock absent");
  else if (!w || !Number.isInteger(w.pid) || !w.pid) { status = "warn"; parts.push("worker.lock unreadable"); }
  else {
    const ageMs = Date.now() - (Number.isFinite(w.at) ? w.at : statSync(wl).mtimeMs);
    const dead = !holderLive(w, { maxAgeMs: Infinity });
    const ageMin = Math.max(0, Math.round(ageMs / 60000));
    // wave-49 (d1 FIXED): "ok" requires the holder ALIVE (or no lock). A fresh
    // `at`/mtime over a DEAD pid is not health — the holder died recently and the
    // lock was never released (a forged fresh heartbeat over a dead pid read ok
    // while the detail only half-said "gone"). Old + dead keeps the STALE verdict.
    if (dead) {
      status = "warn";
      parts.push(ageMs > LOCK_STALE_MS
        ? `worker.lock STALE ${ageMin}m > ${Math.round(LOCK_STALE_MS / 60000)}m (2x15m heartbeat), holder pid ${w.pid} dead/identity-broken — reaped on next acquire; service restart is owner-gated`
        : `worker.lock ${ageMin}m, holder pid ${w.pid} gone (died recently, lock never released — reaped on next acquire)`);
    } else {
      parts.push(`worker.lock ${ageMin}m, pid ${w.pid} alive`);
    }
  }
  const ql = fixtures ? join(fixtures, "queue.lock") : join(dirname(QUEUE_JSON), "queue.lock"); // steroids-queue.mjs:119
  const q = readHolder(ql);
  if (q === null) parts.push("queue.lock absent");
  else {
    const ageS = Math.round((Date.now() - statSync(ql).mtimeMs) / 1000);
    const qDead = !q || !Number.isInteger(q.pid) || !q.pid || !holderLive(q, { maxAgeMs: Infinity });
    // Transient write lock: withLock self-heals a >10s stale hold (steroids-queue.mjs:134,159-163).
    if (ageS > 10 && qDead) { status = "warn"; parts.push(`queue.lock stale ${ageS}s, holder dead (self-heals on next withLock)`); }
    else parts.push(`queue.lock ${ageS}s`);
  }
  return { status: w === null && q === null ? "skip" : status, detail: parts.join("; ") };
});

await add("parked-items", false, () => {
  // wave-40 M2: waiting-human/stalled/missed items are parked human-gated
  // revives (park sites: steroids-queue.mjs:649-659 no-runnable-checks,
  // :674-685 pendingHuman prose, :457-460 stalled, :448-455 missed).
  // Report-only — NO auto-revive, no notifications beyond this artifact.
  // Revive: ack (steroids-queue.mjs:905, waiting/active; re-queues when
  // runnable checks remain, :925-927) or repin (:796, human re-pin -> pending,
  // :838; missed re-arms immediately per :104/:446).
  const p = fixtures ? join(fixtures, "queue.json") : QUEUE_JSON;
  if (!existsSync(p)) return { status: "skip", detail: `no queue at ${p}` };
  const q = JSON.parse(readFileSync(p, "utf8")); // corrupt -> error verdict, never a crash
  // wave-49 (d2 FIXED): normalize BOTH valid-JSON shapes — items as an array
  // (canonical) or as an {id: item} object (the key IS the id) — and casefold the
  // status match. Before this, an exact-case filter hid `Waiting` and a
  // non-array `items` degraded to a "0 parked of 0 items" skip that hid every
  // parked item behind valid JSON of the wrong shape.
  const rawItems = Array.isArray(q?.items)
    ? q.items
    : q?.items && typeof q.items === "object"
      ? Object.entries(q.items).map(([id, v]) => (v && typeof v === "object" ? { id, ...v } : { id, status: v }))
      : [];
  const PARKED = new Set(["waiting", "stalled", "missed"]);
  const parked = rawItems
    .map((i) => (i && typeof i === "object" ? { ...i, status: String(i.status ?? "").toLowerCase() } : null))
    .filter((i) => i && PARKED.has(i.status));
  if (!parked.length) return { status: "skip", detail: `0 parked of ${rawItems.length} items` };
  const since = { waiting: "waitingSince", stalled: "stalledAt", missed: "missedAt" };
  const revive = { waiting: "ack", stalled: "repin", missed: "repin" };
  const age = (i) => {
    const t = Date.parse(i[since[i.status]] || "");
    if (!Number.isFinite(t)) return "age ?";
    const h = Math.floor((Date.now() - t) / 3600e3);
    return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ""}`;
  };
  const shown = parked.slice(0, 12).map((i) =>
    `${i.id} ${i.status} ${age(i)} revive: node ~/bin/steroids-queue.mjs ${revive[i.status]} ${i.id}`);
  const more = parked.length > 12 ? `; +${parked.length - 12} more` : "";
  return { status: "warn", detail: `${parked.length} parked (human-gated, report-only): ${shown.join("; ")}${more}` };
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
