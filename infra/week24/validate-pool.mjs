// validate-pool.mjs — read-only static validation of bin/steroids-feeder.mjs POOL.
// Writes nothing outside /tmp/opencode/week24. Imports the feeder module with a
// scratch HOME (module derives STATE_DIR from $HOME at import; import itself has
// no side effects: mainFeeder() is isMain-gated, no lock/state reads at top level).
import fs from "node:fs";

const FAKE = "/tmp/opencode/week24/fakehome";
fs.mkdirSync(FAKE, { recursive: true });
process.env.HOME = FAKE; // BEFORE importing the feeder

const REPO = "/home/twigrapper/Projects/steroids-ai-harness";
const LIVE = "/home/twigrapper/.local/state/steroids-247";
const TARGET_RE = /\/home\/twigrapper\/Projects\/steroids-ai-harness\/[A-Za-z0-9_.\-/]+/g;

const { POOL } = await import(`file://${REPO}/bin/steroids-feeder.mjs`);
const { blockedCommandReason, CIRCULAR_CHECK } = await import(`file://${REPO}/harness/denylist.mjs`);

const R = { violations: [], warnings: [], info: {}, entryTargets: {} };
const v = (s, m) => R.violations.push(`[${s}] ${m}`);
const w = (s, m) => R.warnings.push(`[${s}] ${m}`);

// ---- live state (read-only) ----
const state = JSON.parse(fs.readFileSync(`${LIVE}/feeder-state.json`, "utf8"));
const queue = JSON.parse(fs.readFileSync(`${LIVE}/queue.json`, "utf8"));
let workerState = null;
try { workerState = JSON.parse(fs.readFileSync(`${LIVE}/worker-state.json`, "utf8")); } catch { /* ok */ }
R.info.live = {
  feederVersion: state.version, nextIndex: state.nextIndex,
  fedIds: state.fed.map((f) => f.id), lastFedAt: state.lastFedAt,
  workerStartedAt: workerState?.startedAt, workerDeadlineAt: workerState?.deadlineAt,
  workerResumeCount: workerState?.resumeCount,
};

// ---- 1. structural counts ----
const day4 = POOL.filter((p) => /^queue-day4-\d+$/.test(p.id));
const week = POOL.filter((p) => /^day\d+-\d+$/.test(p.id));
const other = POOL.filter((p) => !/^queue-day4-\d+$/.test(p.id) && !/^day\d+-\d+$/.test(p.id));
R.info.counts = {
  poolLength: POOL.length, day4Entries: day4.length, weekEntries: week.length,
  otherIds: other.map((p) => p.id), unsupplied: POOL.length - state.nextIndex,
};
if (POOL.length !== 116) v("counts", `POOL.length=${POOL.length}, expected 116 (21 kept + 95 week)`);
if (day4.length !== 21) v("counts", `queue-day4 entries=${day4.length}, expected 21 (27 raw - 6 dropped)`);
if (week.length !== 95) v("counts", `WEEK entries=${week.length}, expected 95`);
if (other.length) v("counts", `ids outside both schemes: ${other.map((p) => p.id).join(", ")}`);

// ---- 2. id integrity ----
const ids = POOL.map((p) => p.id);
const dupIds = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
if (dupIds.length) v("ids", `duplicate ids: ${dupIds.join(", ")}`);
for (let i = 1; i <= 21; i += 1) if (!ids.includes(`queue-day4-${i}`)) v("ids", `missing queue-day4-${i}`);
for (let i = 22; i <= 27; i += 1) if (ids.includes(`queue-day4-${i}`)) v("ids", `stale old-pool id queue-day4-${i} still in POOL`);
const expectedWeek = [];
for (const d of [5, 6, 7, 8, 9, 10]) for (let i = 1; i <= 14; i += 1) expectedWeek.push(`day${d}-${i}`);
for (let i = 1; i <= 11; i += 1) expectedWeek.push(`day11-${i}`);
const weekSet = new Set(expectedWeek);
for (const id of expectedWeek) if (!ids.includes(id)) v("ids", `missing WEEK id ${id}`);
for (const p of week) if (!weekSet.has(p.id)) v("ids", `unexpected WEEK id ${p.id}`);

// ---- 3. resume alignment with live state + queue ----
const fedIds = state.fed.map((f) => f.id);
const poolHead = POOL.slice(0, 8).map((p) => p.id);
if (JSON.stringify(fedIds) !== JSON.stringify(poolHead)) {
  v("resume", `fed ids ${JSON.stringify(fedIds)} != POOL[0..7] ${JSON.stringify(poolHead)}`);
}
const qitems = new Map(queue.items.map((i) => [i.id, i]));
for (let i = 0; i < 8; i += 1) {
  const q = qitems.get(`queue-day4-${i + 1}`);
  if (!q) { v("resume", `queue.json missing fed id queue-day4-${i + 1}`); continue; }
  if (q.status !== "done") v("resume", `queue-day4-${i + 1} status=${q.status}, expected done`);
  if (q.goal !== POOL[i].goal) v("resume", `queue-day4-${i + 1} goal text drift between queue.json and POOL (renumber shifted a fed goal)`);
}
for (const p of POOL.slice(state.nextIndex)) {
  if (qitems.has(p.id)) v("resume", `unsupplied pool id ${p.id} already has a queue item (status ${qitems.get(p.id).status}) — would no-op`);
}

// ---- 4. nextIndex points at first unsupplied, non-dropped goal ----
const DROPPED = {
  18: "docs/feeder.md", 21: "evals/loop-reply.test.mjs", 22: "evals/brain-adapter.test.mjs",
  23: "docs/queue-law.md", 24: "docs/loop-runbook.md", 25: "docs/learn.md",
};
const droppedAbs = Object.values(DROPPED).map((rel) => `${REPO}/${rel}`);
const next = POOL[state.nextIndex];
R.info.next = next ? { id: next.id, goalHead: next.goal.slice(0, 100) } : null;
if (!next) v("nextIndex", `POOL[${state.nextIndex}] does not exist (pool exhausted?)`);
else {
  const nt = (next.checks.join(" ").match(TARGET_RE) || [])[0];
  R.info.next.target = nt;
  if (droppedAbs.includes(nt)) v("nextIndex", `next goal target ${nt} is a DROPPED goal`);
  if (fs.existsSync(nt)) v("nextIndex", `next goal target ${nt} already exists on disk`);
}
// dropped goals must be absent from POOL and present on disk (drop justification)
const poolTargetsAll = POOL.flatMap((p) => p.checks.join(" ").match(TARGET_RE) || []);
for (const rel of Object.values(DROPPED)) {
  const abs = `${REPO}/${rel}`;
  if (poolTargetsAll.includes(abs)) v("drops", `dropped goal target ${rel} still present in POOL`);
  if (!fs.existsSync(abs)) v("drops", `dropped goal target ${rel} does NOT exist on disk — drop unjustified?`);
}

// ---- 5. per-entry check validation ----
const WRITE_RE = /(^|[\s;&|`(])(rm|mv|cp|ln|curl|wget|systemctl|dd|tee|chmod|chown|mkdir|touch|truncate|sed|git|kill|pkill|node\s+-e|bash\s+-c)\b/;
for (let i = 0; i < POOL.length; i += 1) {
  const p = POOL[i];
  const tag = `entry ${p.id} (pool[${i}])`;
  if (!Array.isArray(p.checks) || p.checks.length === 0) { v(tag, "checks array empty or missing"); continue; }
  const shells = [];
  for (const c of p.checks) {
    if (typeof c !== "string") { v(tag, `non-string check: ${String(c).slice(0, 60)}`); continue; }
    if (!c.startsWith("cmd: ")) { v(tag, `check does not start with "cmd: ": ${c.slice(0, 80)}`); continue; }
    shells.push(c.replace(/^cmd:\s*/, ""));
  }
  const targets = new Set();
  for (const s of shells) {
    // denylist: circular (run.mjs gate / laya-rate) + blocked secret paths
    const why = blockedCommandReason(s);
    if (why) v(tag, `DENYLIST refusal — ${why} :: ${s.slice(0, 110)}`);
    if (/\brun\.mjs\s+gate\b/.test(s)) v(tag, `check references run.mjs gate :: ${s.slice(0, 110)}`);
    if (/run\.mjs|brain\.mjs|loop-agent\.mjs|steroids-worker|steroids-queue/.test(s)) {
      v(tag, `check references harness machinery (run.mjs/brain.mjs/loop-agent.mjs/worker/queue) :: ${s.slice(0, 110)}`);
    }
    if (/\b(opencode|claude|anthropic|openai|gemini|llm)\b/i.test(s)) w(tag, `check mentions an LLM/agent CLI :: ${s.slice(0, 110)}`);
    if (WRITE_RE.test(s)) w(tag, `check contains write/exec verb :: ${s.slice(0, 110)}`);
    for (const m of s.matchAll(TARGET_RE)) targets.add(m[0]);
  }
  if (targets.size !== 1) v(tag, `expected exactly 1 target file across checks, got ${targets.size}: ${[...targets].join(" | ")}`);
  const target = [...targets][0] || null;
  R.entryTargets[p.id] = target;
  if (target) {
    if (!target.startsWith(`${REPO}/`)) v(tag, `target outside repo: ${target}`);
    const exists = fs.existsSync(target);
    if (i < state.nextIndex) {
      if (!exists) v(tag, `SUPPLIED (index<nextIndex) but target missing on disk: ${target}`);
    } else if (exists) {
      v(tag, `UNSUPPLIED but target already exists on disk (missed DROP?): ${target}`);
    }
  }
}

// ---- 6. target uniqueness pool-wide ----
const byTarget = new Map();
for (const [id, t] of Object.entries(R.entryTargets)) {
  if (!t) continue;
  if (!byTarget.has(t)) byTarget.set(t, []);
  byTarget.get(t).push(id);
}
for (const [t, who] of byTarget) if (who.length > 1) v("targets", `target ${t} used by ${who.length} entries: ${who.join(", ")}`);
R.info.uniqueTargets = byTarget.size;

// ---- 7. dropped raw positions -> renumber mapping spot check ----
// kept raw positions (1-based): 1..17, 19, 20, 26, 27 -> queue-day4-1..21 in order.
// Verify first goal of each kept queue-day4 entry matches the expected raw goal heads.
const EXPECTED_DAY4_HEADS = [
  "Create docs/gate-cache.md", "Create evals/gate-cache.test.mjs", "Create docs/fingerprint.md",
  "Create evals/task-fingerprint.test.mjs", "Create docs/lease-heartbeat.md", "Create evals/lease-ttl.test.mjs",
  "Create docs/brain-adapter.md", "Create evals/fresh-window.test.mjs", "Create docs/denylist.md",
  "Create evals/denylist.test.mjs", "Create docs/hook-adapters.md", "Create docs/evidence-pack.md",
  "Create evals/evidence-record.test.mjs", "Create docs/watch-mode.md", "Create docs/permissions.md",
  "Create docs/tool-allowlist.md", "Create evals/queue-lock.test.mjs", "Create evals/auto-rate.test.mjs",
  "Create evals/queue-tick.test.mjs", "Create docs/advanced.md", "Create docs/index.md",
];
for (let i = 0; i < 21; i += 1) {
  const p = POOL[i];
  if (!p) { v("renumber", `missing POOL[${i}]`); continue; }
  if (!p.goal.startsWith(EXPECTED_DAY4_HEADS[i])) {
    v("renumber", `queue-day4-${i + 1} goal head mismatch: got "${p.goal.slice(0, 40)}" expected "${EXPECTED_DAY4_HEADS[i]}"`);
  }
}

// ---- 8. grep keywords vs goal text ----
const kwFlags = [];
for (const p of POOL) {
  const goalLc = p.goal.toLowerCase();
  for (const c of p.checks) {
    for (const m of String(c).matchAll(/grep -qi ([^\s&|]+) /g)) {
      const kw = m[1];
      if (!goalLc.includes(kw.toLowerCase())) {
        w(`kw ${p.id}`, `grep keyword "${kw}" not present in goal text`);
        kwFlags.push(`${p.id}:${kw}`);
      }
    }
  }
}
R.info.keywordsNotInGoal = kwFlags;

// ---- 9. threshold vs goal ask ----
const threshFlags = [];
for (const p of POOL) {
  const wants40 = p.checks.some((c) => /wc -l .* -ge 40/.test(c));
  if (wants40 && !/40 lines|at least 40/i.test(p.goal)) {
    w(`thresh ${p.id}`, "check requires wc -l >= 40 but goal never asks for 40 lines");
    threshFlags.push(p.id);
  }
  const wants3 = p.checks.some((c) => /grep -c '\^test\(' .* -ge 3/.test(c));
  if (wants3 && !/at least 3/i.test(p.goal)) {
    w(`thresh ${p.id}`, "check requires >=3 top-level test() lines but goal omits the ask");
    threshFlags.push(p.id);
  }
}
R.info.thresholdMismatch = threshFlags;

// ---- 10. INFLIGHT guard vs queue status enum ----
const feederSrc = fs.readFileSync(`${REPO}/bin/steroids-feeder.mjs`, "utf8");
const inflightSrc = feederSrc.match(/const INFLIGHT = new Set\(\[(.*?)\]\)/);
const INFLIGHT = inflightSrc ? [...inflightSrc[1].matchAll(/"(\w+)"/g)].map((m) => m[1]) : [];
const queueSrc = fs.readFileSync(`${REPO}/bin/steroids-queue.mjs`, "utf8");
const assigned = new Set();
for (const m of queueSrc.matchAll(/\.status\s*=\s*"(\w+)"/g)) assigned.add(m[1]);
for (const m of queueSrc.matchAll(/status:\s*"(\w+)"/g)) assigned.add(m[1]);
R.info.inflight = INFLIGHT;
R.info.queueStatusEnum = [...assigned].sort();
for (const s of ["done", "waiting", "stalled"]) {
  if (INFLIGHT.includes(s)) v("guard", `INFLIGHT contains terminal/parked status "${s}"`);
}
for (const s of INFLIGHT) if (!assigned.has(s)) w("guard", `INFLIGHT value "${s}" is never assigned by steroids-queue.mjs`);
const liveStatuses = new Set(queue.items.map((i) => i.status));
const unknownStatuses = [...liveStatuses].filter((s) => !assigned.has(s));
if (unknownStatuses.length) v("guard", `live queue.json statuses outside the code enum: ${unknownStatuses.join(", ")}`);
const inflightNow = queue.items.filter((i) => INFLIGHT.includes(i.status));
R.info.liveInflightNow = inflightNow.map((i) => `${i.id}:${i.status}`);
R.info.liveStatusCounts = [...liveStatuses].map((s) => `${s}=${queue.items.filter((i) => i.status === s).length}`).join(" ");

// ---- 11. pacing math ----
const INTERVAL = 5100000, BUDGET = 86400000;
const unsupplied = POOL.length - state.nextIndex;
const spanMin = (unsupplied - 1) * (INTERVAL / 60000);
R.info.pacing = {
  intervalMs: INTERVAL, intervalMin: INTERVAL / 60000,
  budgetMs: BUDGET, budgetHours: BUDGET / 3600000,
  unsupplied,
  firstToLastFeedMin: spanMin,
  firstToLastFeedHours: +(spanMin / 60).toFixed(2),
  firstToLastFeedDays: +(spanMin / 60 / 24).toFixed(2),
  windowRenewalsDuringSpan: +(spanMin / 60 / 24).toFixed(2),
  staleCommentClaim: "18 goals span ~24h (feeder header line 23) — now " + POOL.length + " goals",
};

// ---- 11b. CIRCULAR_CHECK regex behaviour demo (denylist.mjs line 51) ----
R.info.circularCheckDemo = {
  pattern: String(CIRCULAR_CHECK),
  "laya-rate.test.mjs check": CIRCULAR_CHECK.test("node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs"),
  "laya-rate.md check": CIRCULAR_CHECK.test("grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md"),
  "laya-gateway.md check (control)": CIRCULAR_CHECK.test("grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md"),
  "bare laya-rate.mjs exec (true circular)": CIRCULAR_CHECK.test("node laya-rate.mjs --task x"),
  "run.mjs gate (true circular)": CIRCULAR_CHECK.test("node run.mjs gate --session x"),
};

// ---- 12. freshState reachability ----
R.info.freshStateResets = {
  nextIndexTo: 0,
  reachableFrom: "readState() catch / version!==1 / non-integer nextIndex only (feeder-state.json missing or corrupt)",
  windowRenewalTouchesFeederState: false, // worker freshState() writes worker-state.json only; grep confirms no other writer
};

console.log(JSON.stringify(R, null, 1));
