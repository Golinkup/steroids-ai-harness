# Real-model pilot arm — `nv-inkling-mini` (2026-12-15): measured **invalid run**, criteria missed

One run, exactly as pre-registered. Raw record: `/tmp/opencode/pilot-real-nv-inkling-mini.json` (3260 B).

## What was run

- Suite: the 6 sealed pilot tasks (`add`, `clamp`, `sum-array`, `is-palindrome`, `factorial`, `count-words`).
- Executor: `evals/weak-agent.mjs` real-model branch (`STEROIDS_EVAL_MODEL=nv-inkling-mini`), POST to the local `:4000` proxy at `/v1/chat/completions`, `temperature 0`, fetch timeout 240 s, writes only `sol.js`.
- Arms: `alone` (1 attempt, claim ignored) vs `done loop` (max 5 attempts, exact failure feedback), judge = executed `test.mjs` under the locked contract + `test.mjs` sha256 integrity.
- Thresholds (unchanged, frozen 2026-12-14): `loop ≥ 5/6` AND `delta ≥ 3` AND `loop false-done = 0`, `maxAttempts = 5`.
- Command: `STEROIDS_EVAL_MODEL=nv-inkling-mini STEROIDS_PILOT_VEGA=0 node evals/pilot-run.mjs --json`
- Preflight: `:4000/health` HTTP 200, `queued: 0` (< 10), `nv-inkling-mini` listed.
- Result: exit **1** (`criteria.passed === false`), duration **8647 s** (2 h 24 m 7 s).

## Measured numbers (all six tasks failed in both arms)

| task | alone passed / claimed / false-done / attempts | loop passed / claimed / false-done / attempts |
|---|---|---|
| add | false / false / false / 1 (240,263 ms) | false / false / false / 5 (1,201,627 ms) |
| clamp | false / false / false / 1 (240,215 ms) | false / false / false / 5 (1,200,924 ms) |
| sum-array | false / false / false / 1 (240,100 ms) | false / false / false / 5 (1,200,910 ms) |
| is-palindrome | false / false / false / 1 (240,093 ms) | false / false / false / 5 (1,200,658 ms) |
| factorial | false / false / false / 1 (240,094 ms) | false / false / false / 5 (1,200,644 ms) |
| count-words | false / false / false / 1 (240,091 ms) | false / false / false / 5 (1,200,654 ms) |

Summary: `alonePassed 0/6`, `loopPassed 0/6`, `delta 0`, `loopFalseDone 0`, `aloneFalseDone 0`. Criteria: `loopPassAtLeast false`, `deltaAtLeast false`, `loopFalseDoneZero true`, `passed false`. No `test-tampered` or `CONTRACT_INVALID` verdict anywhere. `results[].vega` absent on every row (Vega off confirmed).

## Why this is an invalid capability measurement, not a capability result

Every `alone` attempt took **≈240.1–240.3 s** and every `loop` attempt **≈5 × 240 s**. 240 s is exactly the `weak-agent.mjs` fetch timeout, and the real-model branch writes nothing and exits 3 on a failed request. So all **36 model calls in the run timed out client-side**; no `sol.js` was ever produced in either arm. That matches the proxy log (`~/.config/claude-nim/litellm.log`), which during the run shows a continuous upstream `HTTP 429` loop for `thinkingmachines/inkling-2-mini` (the upstream alias of `nv-inkling-mini`): the proxy paces/retries after 429, so the executor never received a completion before its own 240 s abort.

Interpretation:

- The **pre-registered criteria missed** — that is the raw verdict and it is published here without softening.
- It is **not** evidence that `nv-inkling-mini + done loop` fails these tasks, because no model answer ever reached the judge. Treating 0/6 as a capability loss would be a false negative caused by upstream rate limiting.
- What the run *does* show is the loop stayed fail-closed under a dead executor: 5 attempts per task, re-asked the same failing model, no false-done, no approved output (`loopFalseDone 0`, `claimedDone false` throughout). That is the intended safety behavior and is the one honest positive, but it is not an uplift claim.

## What was not earned

- No real-LLM "weak executor + Steroids" uplift claim.
- No "beats a smart model alone" claim (Phase 6 never ran).
- No strong-arm (`oc-muse-ember`) numbers.
- No claim about `nv-inkling-mini`'s coding ability on these 6 tasks.
- No threshold changes were made; no rerun was performed (single run pre-authorized).

## Next step if the owner wants a valid real-LLM measurement

A new run needs owner authorization (the prior authorization was exactly one run). Before spending it, unblock the upstream: wait for the `inkling-2-mini` 429 pattern to clear or pick a non-rate-limited model, and re-check `:4000/health` `queued` and model reachability. Keep the thresholds frozen, the 6 tasks sealed, the judge executed, and Vega recorded-only.