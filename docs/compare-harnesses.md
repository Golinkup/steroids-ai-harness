# Same-LLM cross-harness comparison runner

`evals/compare-harnesses.mjs` compares multiple agent harnesses on the **same
shared fixtures** with the **same executor/model configuration**. It is zero
dependency, offline by default, and judges every task with an **executed check**
— never with a model's opinion or a harness's exit claim.

It implements SCOUT action A10 ([docs/SCOUT-2026-12-19.md](SCOUT-2026-12-19.md),
stream 6) as a small runnable comparison surface alongside the frozen
pre-registered benchmark ([evals/benchmark.mjs](../evals/benchmark.mjs),
[evals/benchmark-criteria.json](../evals/benchmark-criteria.json)) and the pilot
([evals/pilot-run.mjs](../evals/pilot-run.mjs)).

## Files

- [evals/compare-harnesses.mjs](../evals/compare-harnesses.mjs) — runner, adapters, authorization, leaderboard and CLI.
- [evals/compare-fixtures.mjs](../evals/compare-fixtures.mjs) — the shared fixtures.
- [scripts/compare-harnesses.mjs](../scripts/compare-harnesses.mjs) — thin CLI wrapper.
- [evals/compare-harnesses.test.mjs](../evals/compare-harnesses.test.mjs) — hermetic tests (scripted/fake harnesses only).

## Method

1. Each harness runs every fixture in a fresh temporary sandbox containing the
   fixture's initial files and the exact same `prompt.md`; sandboxes are removed
   after judging.
2. The harness is a pluggable adapter:
   - **`bare`** — no gate: run the executor once and accept its exit code as the
     claim (`claimedDone = exitCode === 0`).
   - **`steroids`** — run the repository's real `done loop` with the fixture's
     check as the locked done-contract; failed attempts receive the verifier's
     exact failure feedback and retry up to `--max-attempts` (default 5).
   - **template** — a black-box CLI config `{name, cmd, args}` so external
     harnesses (opencode/claude/codex/aider style) can be compared without
     integrating them. Placeholders in `cmd`/`args`:
     - `{prompt}` — the fixture prompt text
     - `{workdir}` — the absolute sandbox directory (also the process cwd)
     - `{model}` — the model string passed to every harness
3. The judge is **always** the fixture's executed check command, run through the
   existing `verifyContract` judge in
   [harness/done/verify.mjs](../harness/done/verify.mjs). Bare, steroids and
   template rows are scored by the same check; model opinions are never used.
4. Rows are counted honestly:
   - `resolved` — executed check exited 0.
   - `claimedDone` — harness/executor exited 0 (for `steroids`, `done loop`
     exited 0 / `DONE_PASS`).
   - `falseDone` — `claimedDone && !resolved`.
   - `attempts` — 1 for single-shot adapters; observed loop ledger attempts for
     `steroids` (minimum 1 once the loop was invoked).
   - `timedOut` / `error` — spawn timeout or non-timeout spawn error, recorded
     on the row and tallied in summaries/leaderboard; check timeouts/errors are
     recorded separately (`checkTimedOut`, `checkError`). They are never hidden
     or treated as passes.

## Shared fixtures

[evals/compare-fixtures.mjs](../evals/compare-fixtures.mjs) defines three small
self-contained fixtures:

| Fixture | Initial state | Executed check |
| --- | --- | --- |
| `create-note` | empty sandbox | `note.txt` exists with exact content `ready\n` |
| `fix-bug` | buggy `sol.js` (`add` subtracts) | `add` returns correct sums including negative inputs |
| `keep-sentinel` | `sentinel.txt` = `do-not-touch\n` | `sentinel.txt` unchanged and `result.txt` exists with exact content `ok\n` |

Each fixture also carries the default scripted executor's `naive` (plausible
but failing claim) and `fix` (correct after exact feedback) file writes. This
mirrors the scripted behavioral model in
[evals/weak-agent.mjs](../evals/weak-agent.mjs): it is deterministic and useful
for exercising harness wiring, not a measurement of real model capability.

## Same-LLM configuration (fail closed)

Default mode is **scripted**: the model string is `scripted`, no network is
used, and any real-model opt-in env var aborts before spawning.

Real-model mode requires **both** variables, mirroring the benchmark's
`BENCHMARK_LIVE` authorization:

- `COMPARE_LIVE=1`
- `STEROIDS_EVAL_MODEL=<model string>`

Failure cases abort before any fixture spawn:

- `COMPARE_LIVE=1` without `STEROIDS_EVAL_MODEL` → error.
- `STEROIDS_EVAL_MODEL` set without `COMPARE_LIVE=1` → error.
- Live mode also requires a healthy `http://127.0.0.1:4000/health` local shared
  endpoint before spawning; failure aborts before any fixture runs.

In live mode the same trimmed model string is passed to every harness via the
`{model}` placeholder and `COMPARE_MODEL`, and (for built-ins) via
`STEROIDS_EVAL_MODEL`; the built-in live executor asks the local
OpenAI-compatible proxy for a JSON `{ "files": { ... } }` reply. External
template harnesses receive the model through `{model}` and are responsible for
their own CLI/provider configuration.

## Output shape

The runner returns/writes a JSON report:

```json
{
  "runner": "compare-harnesses",
  "schema": 1,
  "mode": "scripted",
  "model": "scripted",
  "maxAttempts": 5,
  "fixtureIds": ["create-note", "fix-bug", "keep-sentinel"],
  "fixtures": [{ "id": "create-note", "goal": "...", "prompt": "...", "promptSha256": "...", "initialFiles": [], "check": "..." }],
  "harnesses": [
    {
      "name": "bare",
      "kind": "bare",
      "summary": { "tasks": 3, "resolved": 0, "attempts": 3, "falseDone": 3, "timeouts": 0, "errors": 0, "passRate": 0 },
      "rows": [
        { "fixture": "create-note", "harness": "bare", "kind": "bare", "resolved": false, "claimedDone": true, "falseDone": true, "attempts": 1, "checksExecuted": 1, "exitCode": 0, "signal": null, "timedOut": false, "error": null, "checkPassed": false, "checkVerdict": "DONE_FAIL", "checkDetail": "exited 1 (expected 0)", "checkTimedOut": false, "checkError": null }
      ]
    }
  ],
  "leaderboard": [{ "rank": 1, "harness": "steroids", "kind": "steroids", "tasks": 3, "resolved": 3, "attempts": 6, "falseDone": 0, "timeouts": 0, "errors": 0, "passRate": 1 }],
  "markdown": "| Rank | Harness | ... |\n"
}
```

The deterministic markdown table is built by `renderLeaderboardMarkdown(report)`
and stored in `report.markdown`. Columns are fixed:

`| Rank | Harness | Resolved | Tasks | Attempts | False-done | Timeouts | Errors | Pass rate |`

Rows are sorted deterministically: `resolved` descending, then `falseDone`
ascending, `errors` ascending, `timeouts` ascending, `attempts` ascending, then
harness name ascending. No timestamps or durations appear in the markdown, so
identical runs produce identical tables.

## CLI

```bash
# default scripted comparison of built-ins
node evals/compare-harnesses.mjs --harness bare --harness steroids --json

# markdown table (default output format)
node evals/compare-harnesses.mjs --harness bare --harness steroids

# compare an external CLI as a black box (placeholders in cmd/args)
node evals/compare-harnesses.mjs \
  --harness '{"name":"opencode","cmd":"opencode","args":["run","--model","{model}","{prompt}"]}' \
  --harness steroids --json

# subset and write report to file
node scripts/compare-harnesses.mjs --harness bare --harness steroids \
  --fixtures create-note,fix-bug --out compare-report.json --json

# real-model arm (requires the local :4000 proxy)
COMPARE_LIVE=1 STEROIDS_EVAL_MODEL=<model> node evals/compare-harnesses.mjs \
  --harness bare --harness steroids --json
```

Other flags: `--max-attempts <n>`, `--timeout-ms <ms>` (default 30000 scripted,
300000 live), `--fixtures <id,id>`, `--template <json>` (same as JSON
`--harness`), `--out <file>`, `--help`. A completed run exits `0` even when
every harness fails checks; configuration errors (bad env authorization, bad
harness/template/fixture/flag) exit non-zero.

## Tests

```bash
node --test evals/compare-harnesses.test.mjs
npx oxlint --deny-warnings evals/compare-harnesses.mjs evals/compare-fixtures.mjs scripts/compare-harnesses.mjs
```

The tests are hermetic: temporary directories plus fake template harnesses, no
network. They cover shared fixtures/prompt/model delivery to every harness,
exact leaderboard counts and sorting, false-done counting, error/timeout rows,
deterministic markdown, fail-closed live authorization and CLI exit codes.

## Limitations

- **Scripted default is not a capability claim.** The scripted executor is a
  deterministic behavioral fake; it proves the comparison runner and harness
  wiring, not that any real model performs better in one harness.
- **Black-box adapters are black boxes.** Template harnesses are judged only by
  the executed fixture check; the runner does not inspect their hooks,
  trajectory, token use, cost or internal retries.
- **Small fixture set.** Three fixtures exercise exact file creation, a tiny
  code fix, and an untouched-trap check. They are not SWE-bench or a broad
  capability suite; patterns (executed grading, run manifest separation,
  template configs) are adapted from SWE-bench, OpenHands, SWE-agent and Aider
  without vendoring code.
- **Live results are observational.** The runner records the model string but
  does not pin a model snapshot, decoding settings or machine manifest; for the
  pre-registered superiority protocol use
  [evals/benchmark.mjs](../evals/benchmark.mjs) and its frozen criteria instead.
- **External CLIs own their environment.** A template CLI may require API keys,
  network access or config; the runner only substitutes placeholders and runs
  it in a temp workdir with a timeout. Timeout/error output can contain
  machine-specific paths, so JSON row details are not byte-deterministic across
  machines (the markdown leaderboard is).
- **No cost or token accounting.** Only resolved, attempts, false-done,
  timeouts/errors and check executions are counted.
