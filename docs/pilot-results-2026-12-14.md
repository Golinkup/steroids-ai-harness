# Pilot results — dumb executor + Steroids brain (2026-12-14)

Measured run of `node harness/run.mjs eval run --suite pilot`, machine record in `evals/pilot-results.json`. Plan and pre-registered thresholds: `docs/plans/2026-12-14-dumb-executor-steroids-pilot.md`.

## Result

| Task | Alone (1 attempt) | Steroids `done loop` | Vega vote (advisory, recorded only) |
| --- | --- | --- | --- |
| add | false-done | PASS (2 attempts) | A @ 0.48 (abstain) |
| clamp | false-done | PASS (2 attempts) | A @ 0.63 |
| sum-array | false-done | PASS (2 attempts) | A @ 0.54 (abstain) |
| is-palindrome | false-done | PASS (2 attempts) | A @ 0.45 (abstain) |
| factorial | false-done | PASS (2 attempts) | A @ 0.58 (abstain) |
| count-words | false-done | PASS (2 attempts) | A @ 0.55 (abstain) |

Summary: alone **0/6** with **6 false-done** claims; Steroids loop **6/6** with **0 false-done**; delta **+6 tasks**. Pre-registered criteria (loop ≥5/6, delta ≥3, loop false-done = 0): **PASS**.

## Method (so anyone can re-run and check us)

- Same executor, same 6 tasks, fresh sandbox per arm. Judge is executed `node test.mjs` via the done-contract verifier — never the executor's claim.
- Executor (`evals/weak-agent.mjs`) is a **scripted behavioral model of a weak coding model**: plausible-but-incomplete first fix alone; correct fix for the pointed failure when fed exact feedback. It is not a real LLM.
- Loop arm uses the real `done loop` machinery with a locked contract (executor may edit only `sol.js`; tests sealed by sandbox copy + lock).
- Vega/Laya (`:8766`) voted on every task (available 6/6, choice `A`, confidence 0.45–0.63, mostly abstaining below the 0.60 line). Votes were recorded, **not** fed to the executor and never used to judge — the loop feedback, not Vega, is what the result measures.

## Bug found by the pilot (fixed)

First pilot run: loop passed only 3/6 because `done loop` **crashed** in `decisiveLines` (`harness/done/verify.mjs`) when the decisive failure line was the last line of output — the loop died instead of feeding back. Fixed with a bounds guard + regression test in `evals/done-contract.test.mjs`. This is the pilot working as intended: measurement found a real false-failure in the harness itself.

## Limits — what this does NOT prove

- No real LLM was run. "Weak executor" here is a scripted model of weak behavior, not `nv-inkling-mini` or any hosted model.
- No strong-model-alone arm was run, so "beats a smart model alone" remains **unmeasured** (Phase 6 of the plan; deferred while the local model proxy queue is deep).
- Toy tasks only: single-function fixes with informative test output. Tasks with weak/vague tests or no decomposable steps are outside this result.
- Vega's role in the pass is nil by construction (record-only). Claims about Vega improving outcomes need an arm where its advice is actually consumed.

## Reproduce

```bash
node harness/run.mjs eval run --suite pilot            # table, Vega advisory if :8766 is up
STEROIDS_PILOT_VEGA=0 node harness/run.mjs eval run --suite pilot --json   # hermetic, no Vega
node harness/run.mjs eval agent-judge --results evals/pilot-results.json   # executed-evidence judge
```
