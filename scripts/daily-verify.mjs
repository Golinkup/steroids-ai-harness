#!/usr/bin/env node
// daily-verify.mjs — the consolidated DAILY health battery, report-only.
// Wave-38 ops package: one command that answers "is the 24h run healthy TODAY"
// by delegating to the existing verdict scripts and consolidating their exits
// into ONE durable JSON artifact. BOUNDED, same philosophy as watchdog.mjs:
// never restarts, never feeds, never kills, no LLM calls, writes ONLY the
// artifact under the state dir. The five owner-gated interventions (watchdog
// header) stay owner-gated — this script only ever reports on them.
// Battery (worst-of decides the exit; a delegate that cannot run is degraded,
// never fatal — same fail-visible-not-crash rule as watchdog.mjs):
//   watchdog  scripts/watchdog.mjs                   exit 0/1/2 passthrough
//   chain     evals/verify-chain.mjs (live ledger)   exit 0/1/2 passthrough
//   audit     harness/run.mjs audit --since 24h      exit 0/1/2 passthrough
//   agents    scripts/agent-sweep.mjs                SKIP when no ledger;
//                                                    failedStalled/landed-
//                                                    Incomplete/error -> 1
//   quality   scripts/quality/quality-check.mjs on docs/*.md newer than 24h;
//             SKIP when none; LIKELY-SOUP>0 -> 1 (audit.mjs rule: a spot-read
//             trigger, quality-check itself always exits 0)
//   pool      bin/steroids-feeder.mjs --status       remaining<=2 or no next
//                                                    -> 1 (refill owner-gated)
// Artifact: <stateDir>/daily-verify-<YYYY-MM-DD local>.json (version 1) plus
//   latest.json (a COPY of the newest run — portable, and it survives the
//   later pruning of its dated file). Same-day rerun overwrites the dated
//   file: one artifact per day, latest.json always tracks the newest run.
// Prune rule: keep the newest KEEP=14 dated daily-verify-*.json (env
//   DAILY_VERIFY_KEEP or --keep, >=1; the run about to be written always
//   counts as one of the KEEP). Only files matching that dated pattern are
//   ever removed — latest.json and daily-verify.log are never pruned.
//   Future-dated or calendar-invalid artifacts are not history: they are
//   excluded from the keep window and pruned (wave-49 b2-2/b3).
// Exit: 0 healthy / 1 degraded / 2 critical (worst delegate).
//   node scripts/daily-verify.mjs [--state-dir DIR] [--repo DIR] [--agents PATH] [--keep N]
// Env: DAILY_VERIFY_STATE_DIR, DAILY_VERIFY_REPO, DAILY_VERIFY_AGENTS, DAILY_VERIFY_KEEP
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_LEDGER } from "./agent-sweep.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 24 * 3600e3;
const TIMEOUT = 600e3; // generous per-delegate bound; the unit caps the whole run
const VERDICT = { 0: "healthy", 1: "degraded", 2: "critical" };

/** Spawn that never throws: a delegate that cannot run is degraded (1), not fatal. */
const sh = (spawn, cmd, args) => {
  try {
    const r = spawn(cmd, args, { encoding: "utf8", timeout: TIMEOUT });
    if (r.error || r.status == null) {
      return { ok: false, detail: String(r.error?.code || r.error?.message || `signal ${r.signal} / exit ${r.status}`).slice(0, 160) };
    }
    return { ok: true, exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  } catch (e) { return { ok: false, detail: String(e?.message || e).slice(0, 160) }; }
};
const firstLine = (s) => String(s).trim().split("\n")[0].slice(0, 200);
const jsonOf = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Recursively collect docs/*.md with mtime >= sinceMs (the audit.mjs mdFiles rule). */
function mdFresh(dir, sinceMs) {
  const out = [];
  const walk = (d) => {
    let names; try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (n.endsWith(".md") && st.mtimeMs >= sinceMs) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** The full battery. Every dependency is injectable so evals/daily-verify.test.mjs
 * runs it hermetically (fake spawn + tmp fixtures); production uses the defaults. */
export function runBattery(opts = {}) {
  const {
    spawn = spawnSync, now = Date.now(), repo = join(HERE, ".."),
    stateDir = join(homedir(), ".local/state/steroids-247"),
    agentsPath = process.env.DAILY_VERIFY_AGENTS || DEFAULT_LEDGER,
    docsDir = join(repo, "docs"), keep = undefined, keepOpt = undefined,
  } = opts;
  // wave-49 (b2-1 FIXED): the CLI/env set `keep`; older callers pass `keepOpt`.
  // Honor BOTH — a documented knob (DAILY_VERIFY_KEEP/--keep) must never be dead.
  const keepN = Math.max(1, Math.trunc(Number(keep ?? keepOpt)) || 14);
  const checks = [];
  const sc = (rel) => join(repo, rel);
  const add = (name, fn) => {
    let c;
    try { c = fn(); } catch (e) { c = { status: "error", severity: 1, detail: String(e?.message || e).slice(0, 160) }; }
    checks.push({ name, ...c });
  };
  // wave-49 (b1 FIXED): worst-of must reflect the delegate's EXIT STATUS regardless
  // of stdout — the old mapping sent every exit but 1/2 to 0, so a watchdog exit 3
  // read ok. Any non-zero exit is at least degraded; >=2 (including 127/unknown) is
  // critical: a delegate outside its 0/1/2 contract cannot be trusted to be healthy.
  const exitSeverity = (exit) => (exit === 0 ? 0 : exit >= 2 ? 2 : 1);
  const STATUS = ["ok", "warn", "fail"];
  /** Exit-code passthrough (watchdog / verify-chain / run.mjs audit). */
  const pass = (r) => {
    if (!r.ok) return { status: "error", severity: 1, detail: r.detail };
    const s = exitSeverity(r.exit);
    return { status: STATUS[s], severity: s, detail: firstLine(r.out) || `exit ${r.exit}` };
  };
  /** Escalate a content-parsed verdict by the delegate's exit code (b1: agents /
   *  quality / pool trusted parsed stdout over r.exit entirely). Never downgrades,
   *  never touches error/skip verdicts. */
  const withExit = (r, c) => {
    if (!r.ok || c.status === "error" || c.status === "skip") return c;
    const s = Math.max(c.severity ?? 0, exitSeverity(r.exit));
    return s === (c.severity ?? 0) ? c : { ...c, status: STATUS[s], severity: s, detail: `${c.detail} (delegate exit ${r.exit})` };
  };

  add("watchdog", () => {
    const r = sh(spawn, process.execPath, [sc("scripts/watchdog.mjs")]);
    const c = pass(r);
    if (r.ok) { const j = jsonOf(r.out); if (j?.verdict) c.detail = `watchdog: ${j.verdict}`; }
    return c;
  });
  add("chain", () => pass(sh(spawn, process.execPath, [sc("evals/verify-chain.mjs")])));
  add("audit", () => {
    const r = sh(spawn, process.execPath, [sc("harness/run.mjs"), "audit", "--since", String(now - DAY)]);
    if (!r.ok) return { status: "error", severity: 1, detail: r.detail };
    const s = exitSeverity(r.exit); // wave-49 (b1): same laundering family as pass()
    const j = jsonOf(r.out);
    const bad = j?.checks?.filter((x) => x.status !== "pass").map((x) => `${x.name}:${x.status}`).join(",");
    return { status: ["ok", "warn", "fail"][s], severity: s, detail: bad || (j?.checks ? `all ${j.checks.length} audit check(s) pass` : firstLine(r.out) || `exit ${r.exit}`) };
  });
  add("agents", () => {
    if (!existsSync(agentsPath)) return { status: "skip", severity: null, detail: `no ledger at ${agentsPath}` };
    const r = sh(spawn, process.execPath, [sc("scripts/agent-sweep.mjs"), agentsPath]);
    if (!r.ok) return { status: "error", severity: 1, detail: r.detail };
    const j = jsonOf(r.out);
    if (!j || j.error) return { status: "error", severity: 1, detail: `agent-sweep unreadable: ${j?.error || firstLine(r.out)}` };
    const bad = [...(j.failedStalled || []), ...(j.landedIncomplete || [])];
    return withExit(r, bad.length
      ? { status: "warn", severity: 1, detail: `failedStalled/landedIncomplete: ${bad.map((b) => b.wave).join(",")} (re-dispatch owner-gated)` }
      : { status: "ok", severity: 0, detail: `${j.inFlight ?? 0} in flight, ${(j.deliverablesReady || []).length} ready` }); // wave-49 (b1)
  });
  add("quality", () => {
    const docs = mdFresh(docsDir, now - DAY);
    if (!docs.length) return { status: "skip", severity: null, detail: `no docs newer than ${new Date(now - DAY).toISOString()}` };
    const r = sh(spawn, process.execPath, [sc("scripts/quality/quality-check.mjs"), ...docs]);
    if (!r.ok) return { status: "error", severity: 1, detail: r.detail };
    const m = /LIKELY-SOUP=(\d+)\s+REVIEW=(\d+)\s+OK=(\d+)/.exec(r.out);
    if (!m) return { status: "error", severity: 1, detail: `no summary line (exit ${r.exit})` };
    const soup = Number(m[1]);
    return withExit(r, soup > 0 // wave-49 (b1): quality-check "always exits 0" by design — a non-zero exit is anomalous
      ? { status: "warn", severity: 1, detail: `LIKELY-SOUP=${soup} REVIEW=${m[2]} OK=${m[3]} of ${docs.length} doc(s) — spot-read` }
      : { status: "ok", severity: 0, detail: `LIKELY-SOUP=0 REVIEW=${m[2]} OK=${m[3]} of ${docs.length} doc(s)` });
  });
  add("pool", () => {
    const r = sh(spawn, process.execPath, [sc("bin/steroids-feeder.mjs"), "--status"]);
    if (!r.ok) return { status: "error", severity: 1, detail: r.detail };
    const j = jsonOf(r.out);
    if (!j || typeof j.poolSize !== "number") return { status: "error", severity: 1, detail: `feeder --status unparseable (exit ${r.exit})` };
    if (!j.next) return withExit(r, { status: "warn", severity: 1, detail: "POOL EXHAUSTED (refill owner-gated)" }); // wave-49 (b1)
    const remaining = Math.max(0, j.poolSize - (j.state?.nextIndex ?? 0));
    return withExit(r, remaining <= 2
      ? { status: "warn", severity: 1, detail: `pool ${remaining} left of ${j.poolSize} (refill owner-gated)` }
      : { status: "ok", severity: 0, detail: `pool ${remaining}/${j.poolSize} left, next ${j.next.id}${j.due ? " DUE" : ""}` });
  });

  const worst = checks.reduce((m, c) => Math.max(m, c.severity ?? 0), 0);
  const d = new Date(now);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  mkdirSync(stateDir, { recursive: true });
  const mine = `daily-verify-${date}.json`;
  // Prune BEFORE writing so the artifact can record it: keep the newest `keep`
  // dated artifacts INCLUDING the one about to be written. Only files matching
  // the dated pattern are touched; latest.json and daily-verify.log never are.
  // wave-49 (b2-2/b3 FIXED): (1) the year may be 5-6 digits — a far-future clock
  // writes `daily-verify-10000-01-01.json`, which the old \d{4} regex never
  // matched: a prune-invisible permanent orphan; (2) a future-dated or
  // calendar-invalid artifact is NOT legitimate history — it is excluded from the
  // keep window AND pruned, so it can never evict real history by outranking
  // real dates (the old name-sort kept `9999-01-01` as "newest" and deleted the
  // genuine 2023 artifacts). Keepers are chosen by parsed date, name tiebreak.
  const DATED = /^daily-verify-(\d{4,6})-(\d{2})-(\d{2})\.json$/;
  const dayOf = (f) => {
    const m = DATED.exec(f);
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    // calendar round-trip: `2023-02-30` rolls to Mar 2 — invalid, not history
    return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d.getTime() : NaN;
  };
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const entries = readdirSync(stateDir).filter((f) => DATED.test(f)).map((f) => ({ f, t: dayOf(f) }));
  const legit = entries
    .filter((e) => Number.isFinite(e.t) && e.t <= dayStart.getTime())
    .sort((a, b) => a.t - b.t || (a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
  const n = legit.some((e) => e.f === mine) ? keepN : keepN - 1;
  const keepNames = new Set(n > 0 ? legit.slice(-n).map((e) => e.f) : []);
  keepNames.add(mine);
  const pruned = entries.filter((e) => !keepNames.has(e.f)).map((e) => e.f).sort();
  for (const f of pruned) { try { unlinkSync(join(stateDir, f)); } catch { /* best-effort */ } }
  const report = {
    tool: "daily-verify", version: 1,
    generatedAt: new Date(now).toISOString(), date, repo, stateDir, keep: keepN, pruned,
    verdict: VERDICT[worst], exit: worst, checks,
    interventions: "none — report-only; owner-gated list in scripts/watchdog.mjs header",
  };
  writeFileSync(join(stateDir, mine), JSON.stringify(report, null, 1) + "\n");
  copyFileSync(join(stateDir, mine), join(stateDir, "latest.json")); // copy, not symlink: portable + survives pruning
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const opt = { stateDir: process.env.DAILY_VERIFY_STATE_DIR, repo: process.env.DAILY_VERIFY_REPO, keep: process.env.DAILY_VERIFY_KEEP };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--state-dir" && argv[i + 1]) opt.stateDir = argv[++i];
    else if (argv[i] === "--repo" && argv[i + 1]) opt.repo = argv[++i];
    else if (argv[i] === "--agents" && argv[i + 1]) opt.agentsPath = argv[++i];
    else if (argv[i] === "--keep" && argv[i + 1]) opt.keep = argv[++i];
    else { console.error("usage: daily-verify.mjs [--state-dir DIR] [--repo DIR] [--agents PATH] [--keep N]"); process.exit(2); }
  }
  const report = runBattery(opt);
  console.log(JSON.stringify(report, null, 1));
  process.exit(report.exit);
}
