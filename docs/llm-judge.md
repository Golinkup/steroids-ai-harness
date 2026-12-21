# LLM Judge via Vega

`evals/llm-judge.mjs` is an **advisory** rubric judge. Every judging call goes
through the local Laya/Vega gateway; there is no direct external provider
fetch and no key-based fallback. Deterministic checks (the done-contract
verifier and executed evidence) remain the only thing that decides pass/fail.

Files:

- [evals/llm-judge.mjs](../evals/llm-judge.mjs) — rubric validation, Vega-routed judging, CLI runner.
- [evals/score-explain.mjs](../evals/score-explain.mjs) — pure score explanation (V6) and `eval code --explain`.
- [evals/llm-judge-vega.test.mjs](../evals/llm-judge-vega.test.mjs) — fake local Vega gateway tests.
- [harness/core/laya-core.mjs](../harness/core/laya-core.mjs) — `askChoice` client used for the gateway call.
- [harness/core/orchestrator-core.mjs](../harness/core/orchestrator-core.mjs) — `acceptVegaChoice` gate reused by the judge.

## How Vega-routed judging works

1. The rubric is validated first, fail-closed. Missing/empty criteria, bad
   weights, duplicate ids or missing identity reject before any network call.
2. `/health` on `127.0.0.1:${LOCAL_JEV_PORT || 8766}` must return HTTP 200 with
   `loaded` containing `vega` (and `status` absent or `ok`). A server that only
   loaded `classic` fails closed; `/v1/systemone` is not called.
3. The judge sends a choice question through `askChoice` with:
   - `model: 'vega'` (pinned per request),
   - a `state` message containing the task, output and optional trajectory,
   - `criteria` keyed by rubric criterion id, with each description and weight.
4. The normalized answer is gated with `acceptVegaChoice`: it must have
   `route: 'auto'`, a valid choice, no `abstain`/`unbound`/`withheld` flag, a
   singleton `prediction_set` (when present), and `confidence >= minConfidence`
   (default 0.5).
5. Per-criterion scores are the Vega `probabilities` for each criterion id
   (finite, 0..1). The weighted score is
   `sum(weight_i * probability_i) / sum(weight_i)` in 0..1, with a 0..100
   `scorePercent`.
6. The structured result is:

```json
{
  "ok": true,
  "model": "vega",
  "rubricId": "judge-rubric",
  "rubricVersion": "1.0",
  "perCriterion": [
    { "id": "correctness", "description": "...", "weight": 1, "score": 0.9, "note": "Vega probability 0.9000" },
    { "id": "completeness", "description": "...", "weight": 3, "score": 0.4, "note": "Vega probability 0.4000" }
  ],
  "score": 0.525,
  "scorePercent": 52.5,
  "confidence": 0.9,
  "explanation": "Vega chose \"correctness\" ... weighted rubric score 0.5250 ...",
  "choice": "correctness",
  "route": "auto",
  "predictionSet": ["correctness"],
  "probabilities": { "correctness": 0.9, "completeness": 0.4 }
}
```

`LLMJudge` keeps a compatible class shape (`new LLMJudge({ rubric, ask }).judge(caseDef, execution)`)
and returns `judgeModel: 'vega'`, `reasoning` (alias of `explanation`) and
`latencyMs`. `PairwiseLLMJudge` is also Vega-routed and fail-closed.

## Rubric schema

```json
{
  "id": "judge-rubric",
  "version": "1.0",
  "criteria": [
    { "id": "correctness", "description": "Output is factually correct", "weight": 1 },
    { "id": "completeness", "description": "Output covers all required parts", "weight": 3 }
  ]
}
```

Validation rules (`validateRubric` in `evals/score-explain.mjs`):

- `rubric` must be an object with a non-empty string `id` and/or a non-empty
  string or finite numeric `version`.
- `criteria` must be a non-empty array.
- Every criterion needs a non-empty unique string `id`, a non-empty
  `description`, and a finite `weight > 0`.
- No silent defaults: missing weights/descriptions/identity are rejected.

## Fail-closed semantics

Every failure returns `{ ok: false, error, reason, model: 'vega' }` with **no
`score` field**:

| Situation | `error` | Example `reason` |
| --- | --- | --- |
| Invalid/missing rubric | `invalid-rubric` | `rubric.criteria must be a non-empty array` |
| Gateway down / timeout | `unverifiable` | `vega-unavailable (...)` |
| `/health` has no `vega` | `unverifiable` | `vega-not-loaded (loaded: [classic])` |
| HTTP 500 / malformed response | `unverifiable` | `vega transport error: HTTP 500` |
| Route not `auto` (vega-gated) | `unverifiable` | `vega-gated (route-review)` |
| Abstain / unbound / withheld | `unverifiable` | `vega abstained`, `vega unbound`, `vega withheld verdict` |
| Non-singleton prediction set | `unverifiable` | `vega verdict withheld (prediction-set-not-singleton)` |
| Low confidence | `unverifiable` | `vega verdict withheld (confidence)` |
| Probabilities missing/invalid | `unverifiable` | `vega probabilities missing for criterion "..."` |

Never treat a failed judge result as a zero score or a passing score; it is
unverifiable evidence and exits 3 from the CLI.

## Score explain (V6)

`evals/score-explain.mjs` is pure and zero-dependency.

### `explainScore({ checks | evidence, rubric, judge | weights })`

Returns ordered contributions and human-readable lines:

```js
{
  ok: true,
  total: 0.25,
  contributions: [
    { id: "correctness", weight: 1, score: 1, delta: 0.25, note: "passed", source: "evidence", ... },
    { id: "completeness", weight: 3, score: 0, delta: 0, note: "failed", source: "evidence", ... }
  ],
  lines: ["total 0.2500/1.0000 across 2 criteria", "  +0.2500  correctness ...", ...]
}
```

- `delta` is the contribution to the 0..1 total; contributions sum exactly to
  `total`.
- A failed, unverifiable or missing check contributes `0` even if a score was
  attached. Missing judge criteria also contribute `0`.
- A failed judge result (`judge.ok !== true`) returns `ok: false,
  error: 'unverifiable', total: null` rather than a score.

### `explainCodeEval({ contract, verifyReport })`

Deterministic breakdown for `eval code`: accepts a `verifyContract` report
(`{ verdict, results }`), a `{ checks: [{ name, passed, detail }] }` object, or
a bare array. Each check has weight 1 and contributes `1/n` on pass, `0` on
fail/unverifiable/missing. `total` equals `passed / totalChecks` exactly (the
same arithmetic as deterministic verification); a failed check never inflates
the total. An empty report fails closed with `error: 'unverifiable'`.

## CLI usage

Direct judge:

```bash
node evals/llm-judge.mjs --rubric rubric.json --task "Fix the bug" --output "done" --explain
node evals/llm-judge.mjs --rubric rubric.json --task "Fix the bug" --output "done" --json
```

Through the harness (once wired in `harness/run.mjs`):

```bash
node harness/run.mjs eval llm-judge --rubric rubric.json --task "Fix the bug" --output "done" --explain
node harness/run.mjs eval llm-judge --rubric rubric.json --task "Fix the bug" --output "done" --json
node harness/run.mjs eval code --explain
```

Exit codes: `0` = judged/verified successfully (score is advisory); `1` =
`eval code` verification failed; `3` = unverifiable (missing flags, invalid
rubric, gateway down/not Vega, withheld verdict, no checks). Missing arguments
always print an `unverifiable` diagnostic on stderr and exit 3 — never a fake
score or silent pass.

Suggested `harness/run.mjs` wiring (director-owned):

```js
// case 'llm-judge':
const { runLLMJudgeCli } = await import(path.join(HERE, '..', 'evals', 'llm-judge.mjs'));
const out = await runLLMJudgeCli(rest);
if (out.stdout) console.log(out.stdout);
if (out.stderr) console.error(out.stderr);
process.exit(out.exitCode);

// case 'code', after building `checks`:
if (rest.includes('--explain')) {
  const { runCodeExplainCli } = await import(path.join(HERE, '..', 'evals', 'score-explain.mjs'));
  const out = runCodeExplainCli({ contract: parsed, verifyReport: { checks }, json: rest.includes('--json') });
  if (out.stdout) console.log(out.stdout);
  if (out.stderr) console.error(out.stderr);
  process.exit(out.exitCode);
}
```

## Limits

- The judge is **advisory**. It never approves `done`, never overrides a failed
  deterministic check, and should be skipped when deterministic checks already
  decide (see `evals/cheap-first.mjs`).
- Vega probabilities are a model signal, not proof; low confidence, abstain,
  unbound, non-auto routes and non-singleton prediction sets all fail closed.
- Rubric weights are relative; use positive numbers. There is no built-in
  default rubric — callers must supply and version one.
- No external network calls are made by the judge or score explainer; only
  `127.0.0.1` health and `/v1/systemone` gateway requests.
