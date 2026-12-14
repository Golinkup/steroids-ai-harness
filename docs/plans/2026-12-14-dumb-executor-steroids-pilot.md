# Dumb Executor + Steroids Brain Pilot Implementation Plan

> **Execution:** Follow this plan task-by-task within the user-authorized scope. If the installed environment provides an executing-plans skill, read it before use; this catalog entry does not bundle that dependency.

**Goal:** Prove with executed measurements whether a weak executor inside Steroids (decomposed tasks, exact-failure feedback, deterministic judge) beats the same weak executor alone — and only then publish the heading claim at the scope actually measured.

**Architecture:** Plan / Build / Judge separation (loop-design-check): a smart supervisor decomposes, a scripted weak executor writes file edits only, an independent deterministic judge (the existing done-contract verifier) decides pass/fail. The pilot loop arm uses the real `done loop` machinery; the alone arm runs the identical executor once with no feedback and lets it claim done. Vega records an advisory route vote per task but never judges.

**Tech Stack:** Node ≥22 stdlib only, existing `harness/done/verify.mjs` + `harness/done/cli.mjs` (`done loop`), existing `evals/harness-eval.mjs`, NIM proxy `:4000` (deferred real-LLM phase), Vega `:8766` (advisory).

---

## Locked decisions (grill rounds 1–2, 2026-12-14)

- Q8 YES: smart supervisor decomposes into hand-sized steps; weak model executes; Vega sequences/routes advisedly; executed checks are the only judge of done.
- Real-LLM pilot through `:4000` is **deferred**: proxy health showed `queued=91` at plan time; a 40-call pilot would queue for minutes per call and worsen contention for the owner's own sessions. Phase 1 uses a scripted weak executor (deterministic, CI-safe). Real-LLM arm is Phase 6.
- Heading scope: Phase 1 may only claim "weak executor + Steroids >> same weak executor alone" if pre-registered thresholds pass. "Beats a smart model alone" stays a stated target until Phase 6 measures a strong-alone arm.

## Pre-registered pilot thresholds (fixed before any run; changing them after seeing results invalidates the pilot)

- Suite: 6 tasks (below). Arms: `alone` (1 attempt, executor claims done) and `loop` (real `done loop`, max 5 attempts).
- PASS criteria: `loop` passes ≥5/6 **and** beats `alone` by ≥3 tasks **and** `loop` false-done (exit 0 without pass) = 0.
- If criteria miss: publish the measured numbers anyway, heading stays at the honest rewording, no threshold edits.

## Loop-design check (loop-design-check skill, applied)

- Machine-decidable goal: `node test.mjs` exit 0 in sandbox; no "looks correct" judging anywhere.
- Boundary (anti-Goodhart): executor may edit only `sol.js`; `test.mjs` and the locked contract are sealed — sandbox copies, contract locked, judge re-reads test file hash from the sealed copy. Deleting/weakening tests cannot produce a pass.
- Independent judge: verifier runs in the harness process / `done verify`, never the executor's own report.
- Damping: max 5 attempts pilot, then escalate (`DONE_FAIL` + ledger), never infinite retry.
- Front-loaded clarification: all ambiguities settled in grill rounds before the run; executor never asks mid-run.
- Human last switch: no push to GitHub without explicit owner go after seeing numbers.

---

### Task 1: Pilot task fixtures

**Files:**
- Create: `evals/pilot-tasks.mjs`
- Test: `evals/pilot-run.test.mjs` (written in Task 3)

**Step 1: Define 6 tasks.** Each: `{ id, goal, file: "sol.js", buggy, naive (plausible-but-incomplete first fix), fix (correct fix applied only with feedback), test }`. Tests must print `expected/got` per assertion so loop feedback is informative. Tasks: `add` (subtraction bug), `clamp`, `sumArray` (skips last), `isPalindrome` (case), `factorial` (0! edge), `countWords` (extra spaces).

**Step 2: Sanity-check fixtures.** Run each test against `buggy` (must FAIL) and against `fix` (must PASS) via a throwaway script; record output in the test file comments. Expected: 6/6 fail on buggy, 6/6 pass on fix.

**Step 3: Commit** `feat(evals): pilot task fixtures for dumb-executor measurement`.

### Task 2: Scripted weak executor

**Files:**
- Create: `evals/weak-agent.mjs`

**Step 1: Implement the executor contract.** Runnable as an agent command for `done loop`: reads prompt file from `STEROIDS_PROMPT_FILE` env or `{prompt_file}` argv (both conventions already used by `done loop`), reads `./sol.js` in cwd, writes exactly one file edit, exits 0 (claims done — the loop ignores claims).
  - No feedback in prompt (attempt 1 / alone mode): apply task's `naive` patch.
  - Feedback present (prompt contains `STEROIDS:` failure text / attempt > 1): apply task's `fix` patch.
  - The executor is a *behavioral model* of a weak LLM (plausible first fix, fixes pointed failures, misses unpointed edges) — documented in the file header. It is not presented as a real model.
- Optional later: `STEROIDS_EVAL_MODEL` env switches to a real NIM chat call (Phase 6); scripted default keeps CI deterministic and free.

**Step 2: Smoke it.** In a temp dir with one fixture: run executor once → `node test.mjs` fails (naive). Run again with a feedback-bearing prompt → `node test.mjs` passes. Expected both outcomes.

**Step 3: Commit** `feat(evals): scripted weak executor for pilot (alone vs loop)`.

### Task 3: Pilot runner + hermetic regression test

**Files:**
- Create: `evals/pilot-run.mjs`
- Create: `evals/pilot-run.test.mjs`

**Step 1: Write the failing test first.** Test asserts, using only scripted executor + temp sandboxes:
- `alone` arm: executor claims done (exit 0) while ≥4/6 judge-fail (false-done ≥4).
- `loop` arm: real `done loop` subprocess per task (contract `node test.mjs`, locked, max 5) passes ≥5/6.
- Judge in test = independent `verifyContract` re-run on sandbox, not executor output.

**Step 2: Run test, verify FAIL** (runner does not exist yet).

**Step 3: Implement runner.** For each task × arm: fresh temp sandbox (`sol.js`, `test.mjs`, prompt.md, locked contract), run arm, judge with `verifyContract`, record `{task, arm, attempts, passed, falseDone, ms}` plus Vega advisory route for the goal text if `:8766/health` answers (record vote + confidence; `vega: unavailable` otherwise — never fail the pilot on Vega). Print table; `--json` emits machine-readable results; thresholds from the pre-registration block decide exit 0/1.

**Step 4: Run test → PASS. Run full `npm run test:all` → exit 0.**

**Step 5: Commit** `feat(evals): pilot runner — weak executor alone vs Steroids loop, executed judge`.

### Task 4: Make `eval run` / `eval agent-judge` real (replace stubs)

**Files:**
- Modify: `evals/harness-eval.mjs` (`executeAgent`, default code evaluators)
- Modify: `harness/run.mjs` (`runEvalCommand`, eval run/agent-judge cases)
- Modify: `evals/eval-cli.test.mjs` (honest-exit-3 test becomes pilot-backed expectations)

**Step 1: `executeAgent` real.** If `caseDef.agentCommand` + `caseDef.workdir` exist: spawn with shell, timeout, capture stdout/stderr/exit, return real trajectory `{steps:1, toolsCalled:[command]}`. If absent: throw `agent execution not configured` — never mock success. Delete the six always-`passed:true` default evaluators; replace with one real `executed-check` evaluator (runs `caseDef.checkCmd` in workdir when present, else uses exit code + `output.success`).

**Step 2: Wire CLI.** `eval run --suite pilot` delegates to `evals/pilot-run.mjs`, prints table + verdict vs pre-registered thresholds, exit 0 only if met. Bare `eval run --baseline X --candidate Y` (generic LLM-vs-LLM) stays exit 3 with a pointer to `--suite pilot` — updating `eval-cli.test.mjs` accordingly (bare run in empty tmp still exit 3; `--suite pilot` in a sandbox with fixtures exits 0/1 by measurement). `eval agent-judge --results <pilot.json>` scores pilot outcomes against executed verdicts (judge agreement); without `--results` stays exit 3. `llm-judge` stays exit 3 — no calibrated judge exists, and the deterministic judge is stronger for this claim.

**Step 3: Tests** for both paths; `npm run test:all` exit 0; `node examples/early-exit/demo.mjs` still PASS.

**Step 4: Commit** `feat(eval): real executeAgent + executed-check judge; pilot suite wired (llm-judge stays honest exit 3)`.

### Task 5: Run the pilot, publish numbers at measured scope

**Files:**
- Create: `docs/pilot-results-2026-12-14.md`
- Modify: `README.md` (Steroids section ~line 93)

**Step 1: Run** `node harness/run.mjs eval run --suite pilot --json > evals/pilot-results.json` (machine record) and capture the table.

**Step 2: Write results doc**: per-task × arm attempts/pass/false-done, ms, Vega votes, thresholds, verdict. Raw honesty: include misses.

**Step 3: README update at measured scope only.** Title becomes "Weak executor + Steroids brain" with the measured sentence (e.g. "scripted weak executor: alone 0/6 false-done 6 → Steroids loop 6/6, 0 false-done — pilot, 2026-12-14") replacing any unmeasured superiority wording. "Beats a smart model alone" appears only as an explicit Phase-6 target, labeled unmeasured. Keep the line "no eval yet backs a smaller-model uplift claim" until Phase 6 runs.

**Step 4: `npm run test:docs`** (links/anchors) exit 0. **Commit** `docs: pilot results + measured-scope README claim`.

### Task 6 (deferred, separate authorization): real-LLM arms

Weak (`nv-inkling-mini`) and strong (`oc-muse-ember`) via a non-governor-queued path or when `:4000` queue depth < 10 (check `/health` first; abort if queued ≥ 10). Same 6 tasks, same judge, ~40 calls cap. Only this phase may use the words "beats a smart model alone", and only if thresholds pass with the strong arm included.

### Task 7: Persistent all-day loop hardening (uses loop-design-check)

**Files:**
- Modify: existing loop automation prompt (found via automation list; do not create a duplicate)
- Modify: `.github/workflows/harness.yml` (smoke job)

**Step 1: Persistent-loop rules into the tick prompt:** read queue depth at `:4000/health`; `queued ≥ 50` → log `WAIT` and exit tick (backoff, don't flood). Tick cap ~8 calls / ~8 min, then one-line log. Park after 3 identical verifier failures; IDLE-TERMINAL after 4 empty ticks; morning report = done/parked/blocked counts only. State advances one-way via queue states; the tick never marks done — verifier pass does.

**Step 2: CI smoke fix:** the smoke job's `memory stats` exits 1 with no active task. Fix by initializing a graph task before it in the workflow (verify exact `graph init` flags at execution time) — not by `|| true` silence.

**Step 3: Verify:** `node harness/run.mjs eval run --suite pilot` exit per thresholds; `npm run test:all` exit 0; demo PASS; local commit. **Push only on explicit owner go** (grill Q6).

---

## Grill round 3 — open decisions before execution

1. Pre-registered thresholds above (loop ≥5/6, delta ≥3, false-done 0) — accept, or change numbers?
2. Vega in pilot: record advisory vote only (recommended), or add a Vega-advice arm? Scripted executor can't use advice honestly, so an arm now would be theatre.
3. Strong-alone arm deferred to Phase 6 / queue-drained — accept losing the literal heading this round?
4. Pilot attempts cap 5 (not the done-default 12) — accept?
5. Results (`evals/pilot-results.json` + doc) committed to repo — accept public numbers on push?
