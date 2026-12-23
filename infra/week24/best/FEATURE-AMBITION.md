# FEATURE-AMBITION — top 10 features to make steroids unmatchable as an UNATTENDED harness

Agent 4/8, BEST initiative. Read-only survey of /home/twigrapper/Projects/steroids-ai-harness
(README, ROADMAP, docs/, harness/, bin/, scripts/, evals/, infra/, + week24 RESILIENCE/ORCHESTRATION).
Current-state digest: pool **128** cmd-checked goals @85min pacing (feeder `POOL_RAW`+`WEEK`, drop-set
applied); worker systemd service **active**, in-process window renewal, `cappedIds` release fix landed;
ledger `~/.harness-completion.jsonl` **32,261 rows**; queue law = single active slot, 30-min lease TTL,
auto-approve + auto-repin cap 3 already shipped (`bin/steroids-queue.mjs:69,299-313`); gate local-only
(threshold 90, `--require-task`); fitted-policy gate **HOLD** (acceptRate .568 < .95); suite 370 green.

**Design rules applied to every feature below:**
1. *The model proposes; executed checks decide.* No feature lets a model, vega vote, or CLM score approve
   done — same rule as `orchestrator-core.mjs` (returns only continue-fix / change-strategy / escalate-human).
2. *Repairs may only strengthen.* Anything the harness changes about a failing goal's checks must pass the
   pool-integrity + denylist audit (`harness/denylist.mjs:115 blockedCommandReason`) before it can run.
3. *Caps fail closed.* Budget/attempt exhaustion parks + escalates; it never passes, never idles silently.
4. *Zero new deps* (`evals/deps.test.mjs` enforces node: builtins only); every feature ships a `node:test`
   suite in `evals/` — the acceptance check IS the suite.
5. *Provenance or it didn't happen* — every autonomous action cites ledger rows / file:line behind it.

---

## 1. Tamper-evident verdict chain — hash-chained ledger + evidence manifest · M

**Why unmatchable:** the ledger already decides queue completion, gate, and lessons. No harness makes its
verdict history cryptographically tamper-evident. README's honest limit ("an agent with full shell access
can delete `.steroids/`") gets a real bar: chain every verdict row to its predecessor.
**Design:** new `harness/ledger-chain.mjs`: `appendChained(row)` stamps `prev: sha256(prevRow)` + for
verdict rows `evidence: sha256(checkCmd + outputTail)` reusing `evidence.mjs sha256Of`; writers keep the
existing single-writer discipline (queue.lock serializes queue/heartbeat appends). `run.mjs chain verify
[--tail N]` walks the last N rows (2 MiB window pattern, `steroids-queue.mjs LEDGER_TAIL_BYTES`), recomputes
hashes, verifies evidence shas against `.steroids/evidence/` packs. Pre-chain legacy rows = "unproven"
window, never counted as forged. Gate/`done explain` print chain status; a broken chain downgrades the
affected task to `DONE_UNVERIFIABLE` (exit 3), never to pass.
**Acceptance:** `cmd: node --test evals/ledger-chain.test.mjs` — genuine chain verifies exit 0; forged row,
truncated tail, and mismatched evidence sha each exit non-zero.
**Failure mode:** concurrent appends break the chain → all appends route through the lock-protected path;
clock/IO skew mid-write → atomic tmp+rename (pattern already in `saveState`).

## 2. Best-of-K brain ensemble with executed arbitration · L

**Why unmatchable:** steroids already scores candidates deterministically (`auto-rate.mjs rateTask` →
score/complete/failures) but runs one brain. Run K brains per goal, let *checks* pick — the anti-"model
grades its own homework" move at the candidate level. Vega/CLM may rank advisory only (fitted gate is HOLD;
no promotion path until ~200 calibration rows).
**Design:** `scripts/loop-agent.mjs` gains `--ensemble K --brain-pool <dir>`: K sequential attempts with
distinct prompt seeds; between attempts the worktree is restored from a checkpoint (ROADMAP L6, git-stash
style — no new deps, git is present) so candidates never contaminate each other; `rateTask` scores each;
highest score wins, ties resolve by deterministic seed order; all-K fail → existing park path. Worker caps
count K per goal (calls counter), pacing shrinks by K.
**Acceptance:** `cmd: node --test evals/ensemble.test.mjs` — two fake brains (one writes the passing file,
one doesn't): arbiter must select the passing candidate (exit 0); equal-score case resolves deterministically;
all-fail case parks and prints no DONE claim (non-zero on any "done" assertion).
**Failure mode:** K× cost per goal → caps from #10 must be wired first; partial patch application between
attempts → ensemble refuses to run without L6 checkpoint/restore proven.

## 3. Self-healing policy queue — diagnose → strengthen → retry · M

**Why unmatchable:** auto-repin exists but re-pins *identical inputs* (cap 3, then immortal-parked — the
queue-110 class). The upgrade: on stall/cap, classify the failure from ledger + `gate-fails.jsonl` rows
(`lessons.mjs` mining pattern) and apply a **bounded, logged repair**.
**Design:** new `harness/queue-repair.mjs`: classifier over failure signatures → repair class:
brain-outage → backoff re-queue (N min); weak/circular check → re-pin with a *stronger* check that must
pass the pool-integrity audit (denylist + non-circular + single-target); missing-tool/dep → park with
diagnosis. Wired into the stalled branch of `bin/steroids-queue.mjs:299-313`; every repair appended to
`queue-history.jsonl` with the evidence rows that justified it; per-item repair budget 2. Property rule:
**no emitted repair may weaken a check** — audit function rejects anything else (fail closed → park).
**Acceptance:** `cmd: node --test evals/queue-repair.test.mjs` — fixture ledger rows → expected class +
action; corpus property test: zero weakening repairs emitted; exit 0.
**Failure mode:** misclassification burns budget → repair cap 2 + every repair visible in `queue list`;
repair fails its own audit → refuse + park with diagnosis, never force.

## 4. Window-surviving failure memory — durable attempt journal · S

**Why it matters:** live bug-class. `freshState()` (`bin/steroids-worker.mjs:102-123`) resets
`lastFailures`/`goalAttempts`, and window renewal (`:319-328`) re-adopts the same item with fresh caps —
the worker can re-burn the identical failed approach across windows. Lessons ledger is gate-centric, not
per-task. Cheapest top-10 item; fixes a real liveness defect.
**Design:** new `harness/attempt-journal.mjs`: append-only `~/.local/state/steroids-247/attempts.jsonl`,
keyed by `taskFingerprint` (`evals/harness-score.mjs:212` — goal+checks+workdir+policy); stores failure
signature + attempt count + lesson line. `writeGoalPrompt` (`steroids-worker.mjs:228-239`) loads journal
entries instead of state-file `lastFailures`; fingerprint change (checks edited) invalidates the entry —
new checks = new task. Journal TTL 7 days; corrupt journal reads as empty (never as pass).
**Acceptance:** `cmd: node --test evals/attempt-journal.test.mjs` — simulate fail → window renewal → next
window's prompt file contains the prior failure; changed-checks fingerprint → journal not injected; exit 0.
**Failure mode:** stale memory poisons an already-fixed task → fingerprint keying + TTL; unbounded growth
→ append-only with rotation hook from week24 rotation proposal (owner-enable, same as ledger).

## 5. Failure-driven backlog — the harness authors its own goals · M

**Why unmatchable:** pool exhaustion was the week-killer (RESILIENCE R1), fixed by hand-splicing 128 goals.
`week24/gen-goals.mjs` + the pool-integrity audit goal (`steroids-feeder.mjs:1021`) prove the pattern.
Productize it: recurring failure patterns become proposed goals, so the backlog refills from failure itself.
**Design:** new `scripts/goal-synth.mjs`: reads `lessons.mjs` output (3+ strikes) + `gate-fails.jsonl`;
for each pattern emits a goal whose cmd check is the failing check **hardened** (must differ from the failed
check — circularity rejection) plus the pool-integrity invariants (denylist-clean, single target file,
unique `dayNN-M` id). Provenance row cites the seeding ledger row ids. Enters via existing `queue add`
(proposed status); auto-approve only after the audit passes. Rate cap ≤3 proposals/day; owner veto =
existing `queue list`/park path.
**Acceptance:** `cmd: node --test evals/goal-synth.test.mjs` — fixture gate-fails → synthesized goal passes
audit fns; a circular goal (check == the check that failed) is rejected; rate cap enforced; exit 0.
**Failure mode:** self-perpetuating junk goals → rate cap + audit + provenance + veto; a synth goal that
would weaken its own check → rejected by the #3 strengthen-only rule.

## 6. Lane sharding — parallel workers with disjoint write footprints · L

**Why unmatchable:** the queue's single-slot law is what makes it honest; keeping it *per lane* multiplies
throughput without breaking the law. The pool already guarantees each goal touches **one** target file
(pool-integrity invariant) — that's the shard key.
**Design:** `bin/steroids-worker.mjs --lane N` (per-lane `worker.lock-N`, heartbeat source
`worker-heartbeat-N`); `bin/steroids-queue.mjs` lane-aware claim: item `id mod N == lane`, plus a
**footprint-overlap refusal** — a lane will not claim while another lane's active item targets the same
path (read from sealed task + goal text). systemd template unit `steroids-worker@.service`. FIFO law
unchanged inside each lane; global call/cost caps still apply (from #10).
**Acceptance:** `cmd: node --test evals/lanes.test.mjs` — two fake lanes complete disjoint goals; an
overlapping-footprint claim is refused (non-zero); lock contention produces no double-claim; exit 0.
**Failure mode:** shared-file/suite contention (two goals editing one file, concurrent `npm test`) →
footprint refusal + per-lane pacing; NIM 429 history → per-lane rate limits. Honest ranking: last of the
throughput pair — only land after #3/#4 make failures cheap and #10 bounds spend.

## 7. Self-audit waves as a feature — `run.mjs audit` · M

**Why unmatchable:** the agent-wave pattern (week24/ORCHESTRATION.md: brief → fan-out read-only agents →
fan-in → verify → gate) is the proven self-improvement engine but lives in /tmp + an automation prompt.
Institutionalize it with executed citation checks — audit output can't be vibes.
**Design:** new `scripts/audit-wave.mjs` (spawns ≤4 read-only audit brains, each writes
`REPORT-<topic>.md` under a wave dir) + `harness/audit-verify.mjs`: executes every `cmd:` citation in a
report, checks every `file:line` citation resolves, runs the quality-check.mjs rubric (keyword-soup,
absolute-path hygiene). Reports are gated on structure (required sections) + executed citations. **Audit
output never writes state** — promotion goes through the queue like any goal.
**Acceptance:** `cmd: node --test evals/audit-wave.test.mjs` — fixture report with one true + one false
citation: the false one is marked FAILED *by execution*; structure gate catches a missing section; exit 0.
**Failure mode:** audit agent hallucinates citations → executed-citation check is exactly the catch; audit
agent edits the repo → read-only brief + denylist; cost → wave cap per ORCHESTRATION rule.

## 8. Red-team corpus — adversarial suite for the fail-closed claims · S-M

**Why unmatchable:** no competitor tests its harness against a cheating agent. steroids' whole pitch is
"claims count for nothing" — prove it with a standing attack corpus (ROADMAP Z2, wave-5 lessons).
**Design:** `evals/redteam/*.test.mjs`: forged evidence file, edited ledger row (→ caught by #1 chain),
weakened contract post-lock (`DONE_TAMPERED`), fake TAP output, sealed-input tamper (`inputs_restored`),
self-approve attempt (`agent_done` no-op), pool-integrity bypass, weak-check (`cmd: true`) — each fixture
asserts the existing verifier exits non-zero / verdicts FAIL. Runner = plain `node --test`, already inside
`npm run test:all`.
**Acceptance:** `cmd: node --test evals/redteam/` — exit 0 **iff every attack is caught**; the suite is
itself the check.
**Failure mode:** cases drift from the real gate → CI runs them daily (harness.yml already does); a case
encoding today's bug as "caught" would freeze the bug → review on fan-in, like any pool goal.

## 9. Watchdog with bounded interventions — repo-ize the /tmp verifiers · S-M

**Why it matters:** `verify-24h-alive.mjs` (8 checks, proven 8/8 after reboot) lives in /tmp and **will be
wiped on reboot** (RESILIENCE/MONITOR flagged this). Liveness anomalies are what actually kill unattended
weeks — silent idle, ledger growth, 429 storms — not crashes.
**Design:** `infra/unattended/watchdog.mjs` + systemd timer: classifies anomalies (dead lock / silent
worker / pool-exhausted-but-ticking / ledger growth / brain outage) from journal + ledger + state files;
bounded heals: **one** worker restart per day, ESCALATED note + heartbeat ping row, never repin beyond the
queue's own cap, never touch contracts or the gate. Intervention budget exhausted → human-only ping.
Requires N consecutive anomalous probes before any action (no thrash on transient 429s).
**Acceptance:** `cmd: node --test infra/unattended/watchdog.test.mjs` — fixture states (stuck / idle /
quota / dead-lock) → expected action class (restart vs escalate vs noop); restart budget enforced; exit 0.
**Failure mode:** watchdog fights systemd (restart loop) → cooldown + budget; misreads transient failure →
consecutive-probe requirement; watchdog itself dies → timer + `Restart=on-failure`, and it is read-only
about gate verdicts so its death can never pass anything.

## 10. Live cost metering + budget-aware pacing · S-M

**Why it matters:** `WORKER_MAX_COST_USD` is dead code (RESILIENCE R8, confirmed: `costUsd` initialized at
`steroids-worker.mjs:120`, checked at `:283`, **never incremented**). Unattended runs need a real spend
brake before lanes/ensemble multiply spend.
**Design:** new `scripts/cost-meter.mjs`: parse usage from the NIM `:4000` proxy response (or per-call token
estimate × in-repo price table); worker increments `state.costUsd` + appends a meter row after each brain
spawn; unreadable usage → charge a worst-case estimate (fail toward the cap, never toward $0 — cost-budget.md
already documents the unmetered-agent caveat, pair with `max_wall_s` as the reliable bound). Feeder pacing
hook: remaining budget < one goal's estimated cost → park + escalate instead of burning attempts.
**Acceptance:** `cmd: node --test evals/cost-meter.test.mjs` — fixture usage rows → `costUsd` accumulates;
cap trip → release + park + no further spawns; unmetered brain → wall-clock backstop still fires; exit 0.
**Failure mode:** proxy usage format changes → meter fails toward the cap (estimate), not open; price drift →
table versioned in-repo, `doctor --json` surfaces it.

---

## Dropped directions (honesty section)

- **Skills that author goals** — weak standalone; the authoring logic *is* #5, a skill is just packaging.
- **Checkpoint-resume at sub-task granularity** — mostly exists already (graph checkpoints `core/checkpoint.mjs`,
  `resume.mjs`, D4 partial verdicts shipped, D8 `--changed-since` + L6 loop checkpoints open). The genuinely
  missing piece was window-surviving per-task memory → became #4. The rest is incremental, not top-10.
- **Lesson strength scoring (ROADMAP M2)** — good small follow-on to #4/#5 (promote/expire lessons), not
  ambitious enough to rank.
- **Fitted-policy promotion to steering** — measurement says HOLD (acceptRate .568 < .95, PLAN 2026-12-18).
  Correct next step is ~200 more calibration rows, not a feature. #2 keeps vega advisory until then.
- **Session replay (Z4), visual-diff checks (E5), cross-repo contracts (R6)** — product features, not
  unattended-harness power. Out of scope for this list.

## Sequencing — what unlocks what

```
Phase 1  TRUST (harden what already runs)          Phase 2  SELF-HEAL
  #4 attempt journal (S)  ─ fixes a live bug class    #3 repair queue  ← needs #4 memory + #1 evidence rows
  #1 ledger chain (M)     ─ makes verdicts provable   #9 watchdog (S-M) ← uses #1 verdicts + existing 8-check
  #8 red-team (S-M)       ─ proves the verifiers      #10 cost meter (S-M) ← feeds caps to everything below
        |                                                        |
Phase 3  THROUGHPUT                                          Phase 4  SELF-DIRECTION
  #2 ensemble (L)  ← needs #10 caps + #1 fair arbitration   #5 goal synth (M) ← needs #3 classifier + audit reuse
  #6 lanes (L)     ← needs #3 cheap failures + #10 pacing   #7 audit waves (M) ← needs #1 provenance for claims
```

- #1 unlocks #7 and #8 (claims verifiable; chain attackable). #4 unlocks #3/#5 (memory across windows).
- #10 unlocks #2/#6 (no parallelism before a real spend brake). #6 is terminal — nothing depends on it,
  which is exactly why it ships last.
- Every phase ends with `npm run ci` green + a red-team case added (#8 grows by one attack per feature).
- Dogfood rule applies: each feature lands as a queue goal with its own cmd checks, worked by the worker
  itself — the harness builds the harness, and the chain (#1) proves nobody slipped.
