# Quality ceiling — check upgrades for the unattended brain (agent 7/8, BEST)

2026-12-18. READ-ONLY session: repo/services untouched; everything written under
`/tmp/opencode/week24/best/`. Machine-readable templates: `quality-upgrade-checks.json`.
Reference implementations built + calibrated here: `scripts/structural-check.mjs`,
`scripts/check-doc-links.mjs`, `scripts/mutation-pin.mjs`, `samples/*` (5 canaries).

Goal: raise the doc/test quality ceiling WITHOUT breaking unattended execution.
Every gating check below is deterministic, local, <3s, passes `blockedCommandReason`
(verified against live `harness/denylist.mjs`), and needs no LLM/network/service control.

## Calibration corpus (all numbers from my runs, 2026-12-18)

Real docs (16: 11 worker/human spot-read set + guides/ADVANCED/sandbox-policy/done-badge/
cost-budget): quality-check scores **5–17** (max: queue-law.md 17). Structural:
words-per-heading **36–132**, empty-heading frac **0.0** everywhere.
Worker tests (10 on disk): negative-marker grep hits **1–18** (all ≥1).
Canaries (all pass legacy `wc -l ≥40` + keyword greps — the exact lazy-brain shape):

| sample | quality score | structural | mutation-pin |
| --- | --- | --- | --- |
| samples/synthetic-soup.md (old) | **86** | — | — |
| samples/synthetic-stub.md (old) | **67** | FAIL (emptyH 12/19) | — |
| best/samples/stub-headings.md (new) | 25 | **FAIL** (wph 11) | — |
| best/samples/soup-plausible.md (new) | 24 | pass | — |
| best/samples/soup-table.md (new) | 21 | pass | — |
| best/samples/padded-good.md (control) | 4 | pass | — |
| best/samples/trivial-test.test.mjs | — | — | PINNED (has `=== true`) |
| best/samples/vacuous-test.test.mjs | — | — | **VACUOUS** (exit 1) |

## (a) Quality gate — quality-check.mjs as an extra cmd check

`quality-check.mjs` currently always exits 0 (report). Patch the vendored copy
(`scripts/quality-check.mjs`, v2): parse `--gate N`; after scoring, `exit score >= N ? 1 : 0`;
read/analyze error → `exit 2`. Report mode unchanged (still exit 0 for humans).

Check: `cmd: node {REPO}/scripts/quality-check.mjs --gate 30 {REPO}/{file}`

**Threshold 30, calibrated:** real-corpus max 17 → 13-pt margin (no false FAIL on any
existing doc); quietest canary 67 → caught with 37-pt margin. Deliberately NOT 20:
subtle soup (21–25) would need T≤20, leaving only 3-pt over queue-law's 17 — false-fail
on table-heavy legit docs is the worse error. Honest residual: subtle prose-mill soup
(21–25) passes T=30; it is covered by (b) for the stub shapes, by the human 10% sample
(QUALITY.md), and by (d). A false FAIL costs one done-loop retry round — flow survives.

## (b) Structural checks (per doc goal)

1. `cmd: node {REPO}/scripts/structural-check.mjs {REPO}/{file}`
   Fails: unbalanced code fences; empty-heading frac > 0.3; (≥3 headings) wph < 20.
   Calibrated: all 16 real docs pass (min wph 36 = ADVANCED.md; threshold has 1.8× margin);
   stub-headings (wph 11), synthetic-stub (emptyH 0.63), unbalanced-fence sample all FAIL.
2. `cmd: node {REPO}/scripts/check-doc-links.mjs {REPO}/{file}`
   Per-goal relative-link + anchor resolution (same slug rules as evals/docs.test.mjs;
   suite-wide backstop stays docs.test.mjs). Verified: reference.md/gate-cache.md pass;
   bad-links.md (missing file + missing anchor) FAILs exit 1.
3. `cmd: ! grep -q /home/ {REPO}/{file}` — already in WEEK catalog; ADD to the core
   `docChecks` builder (POOL_RAW lacks it). Pre-empts the most common docs.test.mjs failure.

FP risk: an index-style doc (one line per heading) could dip under wph 20 — none in the
16-doc corpus does (min 36); a false FAIL here is a cheap retry, and the fix (add body
lines) improves the doc anyway.

## (c) Test goals — mutation-style pin (two complementary tiers)

Pool tests are inline (logic lives in the test file), so "behavior removed" = the
function under test mutated. Two checks, together they catch both vacuous shapes:

1. **T1 negative-marker gate (grep, ~0s):**
   `cmd: grep -qE 'assert\.(notEqual|throws|rejects)\(|!==|\bfalse\b|\bnull\b' {REPO}/{file}`
   Calibrated: all 10 worker tests 1–18 hits; trivial-test canary (assert.ok(true)-style)
   0 hits → FAILs while passing all 3 legacy checks. Enforces what the goal text already
   demands ("fails closed", "rejected", "mismatch"). FP risk: 12/57 human suite tests have
   0 hits (pure-equality styles) — but every pool test goal's contract names a failure
   case; a purely-positive future goal opts out of T1 at generation time.
2. **T2 mutation-pin (deterministic, ~2s):**
   `cmd: node {REPO}/scripts/mutation-pin.mjs {REPO}/{file}`
   Copies the test to tmpdir, applies 6 operator-flip mutants (=== ↔ !==, >= → >, <= → <,
   > → >=, < → <=; arrows protected, parse errors excluded from kills), runs `node --test`
   per mutant, requires ≥1 KILL. Calibrated: gate-cache PINNED (3 kills), lease-ttl PINNED
   (3), task-fingerprint PINNED (1), vacuous-test VACUOUS exit 1. Catches what T1 misses
   (trivial-test passes T1's shape via one `=== true`; vacuous-test passes T2's gate only
   if it has ≥1 sensitive operator — a file with zero flippable operators is honestly
   VACUOUS: nothing to mutate, nothing verified). Worst case 6×30s timeouts = 3min,
   inside the 85-min window; typical 2s. Gate every test goal (or sample 1-in-3 if the
   done-loop budget complains).

## (d) Vega-gated semantic spot-judge — OPTIONAL, post-goal, NEVER gates done

Design: `scripts/semantic-judge.mjs {doc.md} {source.mjs}` run by human/cron AFTER
DONE_PASS (e.g. the QUALITY.md daily pass). Call path reuses the existing engine:
`POST http://127.0.0.1:${LOCAL_JEV_PORT:-8766}/v1/systemone` with the Jev wire contract
(`instructions` + criteria A/B/C/D — exact shape of `harness/core/laya-core.mjs askLaya()`
and `laya-rate.mjs askLayaLive()`; the real server 400s without `instructions`).
Prompt pairs doc text + source excerpt; criteria: A=claims match source, B=some claims
unsupported, C=contradicts source, D=pure keyword rewording. 20s timeout; server down →
append `{verdict:"skipped",reason:"vega-unreachable"}` and exit 0 (fail-open).
Output: append `{ts,doc,source,verdict,confidence}` to
`~/.steroids/harness/state/semantic-flags.jsonl` — a human-review queue, nothing else.

**Why it must never be a cmd check (three independent reasons):**
1. The pool's own rule (GOALS.md): "No check runs run.mjs gate, laya-rate, any LLM call,
   network, or service control." :8766 is network + LLM inference + service control
   (ensure() can spawn laya-server.mjs and wait up to 60s for cold model load). And
   `harness/denylist.mjs` already blocks laya-rate checks as *circular* ("resolves the
   task being rated") — a vega judge rating the task's own output inside its own contract
   is the identical circularity with a different endpoint. The day12-8 pool-integrity
   audit would have to grow a new exemption class to allow it.
2. Determinism: done checks must be reproducible; gate-cache binds verdicts to
   sha256(goal+checks) with a 15-min TTL. A live-model check flips verdicts run-to-run →
   cache meaningless, retry loop can oscillate, unattended flow stalls.
3. Authority: Vega is advisory CPU inference on a small local model (route/abstain/
   confidence — README: "advisory, 0 LLM tokens"). Its confidence is not ground truth;
   gating done on it lets a noisy model block a correct doc — the exact stall the owner
   fears. Flags-for-human keeps the flow alive and routes disagreement to the 10% sample.

## Migration plan — the 128-goal pool

Pool = 128: 20 surviving POOL_RAW (queue-day4-N; feeder nextIndex=9 → 8 fed) + 95 WEEK
(day5-1..day11-11) + 13 post-week (day12-*). **Checks are read from POOL at feed time**
(`feedOne` → `POOL[state.nextIndex]`; queue items snapshot checks+goal+fingerprint at
feed/approve). Therefore: **regenerate checks via the splice machinery — no per-goal
repin for any unfed goal.** Steps:

1. Prereq (one-time repo writes, splice wave, not this session): vendor 4 scripts into
   `scripts/` (quality-check.mjs v2 with the 7-line `--gate` patch above;
   structural-check.mjs; check-doc-links.mjs; mutation-pin.mjs — reference copies in
   `best/scripts/`). Update GOALS.md "Check format" section.
2. Update the source-of-truth builders in `gen-goals.mjs` (`docChecks` += checks b1-b3;
   `testChecks` += T1+T2) and the day12 JSON under `propose/`; re-run the splice pattern
   from `load-week.mjs` (backup + anchor-replace + double-load marker refusal). Ids stay
   stable; every unfed goal picks up v2 checks automatically at its feed time.
3. **Never repin fed/approved items** (8 day4 + any done day5+): fingerprint =
   sha256(goal+checks+workdir+policy); post-approval edits are tamper-detected by design,
   `repin` is human-only. They stay on v1 checks — covered by the wave-7 spot-read protocol.
4. Dry-run regression before splice: run the 6 new checks against the 16 real docs +
   10 worker tests (done in this session — all pass; canaries fail as designed).
5. Cost: +3 checks/doc goal (<1s each), +2/test goal (~2s). Feeder 85-min pacing unaffected.
   Rollback: checks live in the pool arrays only — revert the splice, no state migration.

## Artifacts in best/

- `QUALITY-CEILING.md` (this file) · `quality-upgrade-checks.json` (templates + calibration)
- `scripts/structural-check.mjs`, `scripts/check-doc-links.mjs`, `scripts/mutation-pin.mjs`
  (proposed vendored files, calibrated) · `samples/` (soup-plausible, soup-table,
  stub-headings, padded-good, trivial-test, vacuous-test, bad-fence, bad-links canaries)
