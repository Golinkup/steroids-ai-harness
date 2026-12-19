# Vega gating audit

Audited paths: `harness/browser-agent.mjs` `decide()` and `harness/core/orchestrator-core.mjs` `acceptVegaChoice` / `decideNextAction`. No code was edited.

## Question 1 — does `decide()` apply `reply.choice` gated on abstain/route/confidence, or unconditionally?

**VERDICT: GO — gated.**

`decide()` is at `harness/browser-agent.mjs:82`. It calls `ask()` (lines 86–95), then immediately gates the raw reply through the production gate at line 108:

```js
const gate = acceptVegaChoice(reply, { validChoices: new Set(Object.keys(criteria)), minConfidence });
```

If the gate fails (`!gate.ok`, line 110) `decide()` returns early with `action: 'error'`, `error: 'vega-gated:' + gate.why` (lines 110–122) — `reply.choice` is never applied. `reply.choice` is only consumed after the gate passes, at lines 124–138, where `chosen` (derived from `reply.choice`, line 97) drives the returned `action`/`element`/`label`.

What the gate enforces (via `acceptVegaChoice`, see Q2): `reply.choice` must be a valid choice, `reply.abstain` must not be true, `reply.unbound` must not be true, `reply.predictionSet` must be a singleton matching `reply.choice`, and when `reply.route` is present it must be `'auto'` with `confidence >= minConfidence` (default 0.5, set at `decide()`'s signature line 82). Classic/no-route answers are rejected with `'no-route-fields'` and fall through to the error return.

Evidence refs:
- `harness/browser-agent.mjs:82` — `decide()` signature, `minConfidence = 0.5` default
- `harness/browser-agent.mjs:108` — `acceptVegaChoice(...)` gate call
- `harness/browser-agent.mjs:110–122` — early `error` return when `!gate.ok` (choice not applied)
- `harness/browser-agent.mjs:124–138` — `reply.choice` applied only after gate passes

## Question 2 — does `acceptVegaChoice` reject route-less / confidence-low answers to deterministic fallback?

**VERDICT: GO — yes, and the caller falls back deterministically.**

`acceptVegaChoice` is at `harness/core/orchestrator-core.mjs:116`. Rejection paths:

- `raw.choice` not in `validChoices` → `{ ok: false, why: 'no-choice' }` (lines 120–121)
- `raw.abstain === true` → `{ ok: false, why: 'abstain' }` (line 122)
- `raw.unbound === true` → `{ ok: false, why: 'unbound' }` (line 123)
- `predictionSet` present but not a singleton equal to `choice` → `{ ok: false, why: 'prediction-set-not-singleton' }` (lines 124–127)
- `route` present but not `'auto'` → `{ ok: false, why: 'route-<route>' }` (lines 129–130)
- `route === 'auto'` but `confidence < minConfidence` → `{ ok: false, why: 'confidence' }` (line 131) — confidence-low rejected
- No `route` field at all (classic-encoder-shaped answer) → `{ ok: false, why: 'no-route-fields' }` (lines 134–137) — route-less rejected regardless of confidence

Only `route === 'auto'` + singleton prediction set + `!abstain` + `!unbound` + `confidence >= minConfidence` returns `{ ok: true, why: 'route-auto-singleton' }` (line 132).

The caller `decideNextAction` (`harness/core/orchestrator-core.mjs:160`) invokes `acceptVegaChoice` at line 193 and, on rejection, returns the deterministic fallback at line 203: `fallback(accepted.why, base)` → `deterministicAction(packet)` (line 141), which derives `continue-fix` / `change-strategy` / `escalate-human` from packet counters only (lines 141–146). A rejected Vega answer can never steer the loop.

Evidence refs:
- `harness/core/orchestrator-core.mjs:116` — `acceptVegaChoice` definition
- `harness/core/orchestrator-core.mjs:120–137` — all rejection branches (no-choice, abstain, unbound, prediction-set, route, confidence, no-route-fields)
- `harness/core/orchestrator-core.mjs:193` — `decideNextAction` calls `acceptVegaChoice(raw, opts)`
- `harness/core/orchestrator-core.mjs:203` — rejection → deterministic fallback
- `harness/core/orchestrator-core.mjs:141–146` — `deterministicAction`, packet-counters only, no Vega

## Question 3 — any other ungated Vega-steered path?

**VERDICT: GO — no ungated Vega-steered execution path found.**

Every production Vega steering flow funnels through `acceptVegaChoice`:

- `harness/browser-agent.mjs:108` — `decide()` gates via `acceptVegaChoice` (Q1).
- `harness/core/orchestrator-core.mjs:193` — `decideNextAction` gates via `acceptVegaChoice` (Q2).
- `harness/core/calibration-core.mjs:109` — calibration scores the same production `acceptVegaChoice` (read-only).
- `evals/engine-parity.mjs:243` — engine parity imports `acceptVegaChoice` read-only, identical predicate/thresholds.

Two adjacent modules touch Vega-shaped fields but are **advisory only**, not execution steering, and carry their own confidence/tie gate:

- `harness/plugins/laya-advisor.js:107–130` — calls Vega directly, uses `a.choice` for `picked` (line 116), but escalates/mutes on `tied || p[0][1] < 0.6` (lines 111–112); escalated picks are muted at context injection (lines 175, 192–193) and the main model still picks the next step. It does not call production `acceptVegaChoice`; it is a plugin-level advisory gate, not an execution steer.
- `harness/plugins/laya-reasoner.js:140–168` — separate `/v1/reason` model endpoint (not Vega), returns `choice`/`picked` for the reasoner UI only.

No call site reads `reply.choice` / `raw.choice` and applies it without first passing `acceptVegaChoice`. In `decide()` the `chosen` lookup at `harness/browser-agent.mjs:97` happens before the gate, but its result is only consumed at lines 124–138, after the `!gate.ok` early return at line 110.

## Summary

| Question | Verdict | Key refs |
|---|---|---|
| (1) `decide()` applies `reply.choice` gated | GO — gated | browser-agent.mjs:82,108,110–122,124–138 |
| (2) `acceptVegaChoice` rejects route-less / confidence-low → deterministic fallback | GO | orchestrator-core.mjs:116,120–137,193,203,141–146 |
| (3) any other ungated Vega-steered path | GO — none found | all steering flows through acceptVegaChoice; advisor/reasoner are advisory only |

The Vega gating path is closed: route-less, abstaining, unbound, non-singleton, non-`auto`-route, and confidence-low answers are all rejected and fall back to a deterministic, packet-driven action. `done` is never a Vega verdict anywhere in this path (orchestrator-core.mjs comment at lines 1–4; `decideNextAction` returns only continue-fix/change-strategy/escalate-human/cannot-judge).

## Vega-only enforcement (owner directive, 2026-12-19)

Question 3 flagged the advisor plugin and rating loop as advisory paths that could still call a classic/stand-in server or ship a reply without naming the engine. Those paths now enforce Vega-only, fail closed, and are covered by `evals/vega-only.test.mjs` (executes the real `laya-rate.mjs`, gateways, doctor probe, and both advisor plugin copies against hermetic local HTTP fixtures).

| Surface | Change | Refs |
|---|---|---|
| Decision requests | Every `/v1/systemone` decision/rating request sends `model: "vega"` explicitly — `laya-rate.mjs` `askVega`, advisor `ask()` in `harness/plugins/laya-advisor.js` (mirrored to `plugins/opencode/laya-advisor.js`) | `evals/vega-only.test.mjs` static + executed pins |
| Health gate | `/health` must return structured JSON with `loaded` containing a `vega` model (plain-text legacy `ok` accepted for stub servers); classic-only, missing-`loaded`, or stand-in (`standin:true` / service `laya-local-gateway`) answers fail closed with a `VEGA_GATE` error before any decision POST | `laya-rate.mjs` `healthState()`/`ensureServer()`, `harness/doctor.mjs` `probeLaya`, advisor plugin `ensureServer` |
| No silent fallback | `laya-rate.mjs` re-throws `e.code === VEGA_GATE` instead of swallowing it into the router-fallback row; exit code 1, no decision output | `laya-rate.mjs` `askLaya` |
| Stand-in gateway | `laya-local-gateway.mjs` exports `DEFAULT_PORT=8767`, `VEGA_PORT=8766`; refuses to bind `:8766`; `/v1/systemone` returns 400 `vega_required` unless `body.model === "vega"`; `/health` reports `vega:false` and stays on `:8767` | `laya-local-gateway.mjs`, `evals/laya-gateway.test.mjs` |
| Launcher | `laya-server.mjs` routes Vega by default and verifies `loaded` includes Vega before declaring ready | `laya-server.mjs` |
| Labels | User-facing advisory/rating labels say Vega (VEGA ADVISORY, VEGA SKILL ROUTE, `Vega <source>`); mechanics/file names/ledger keys unchanged | advisor plugins, `laya-rate.mjs` |
| Answer gating | Advisory/rating escalate on `abstain`, `unbound`, non-`auto` route, or conformal `prediction_set` wider than a singleton, alongside ties/low confidence; malformed responses missing `answers` are errors | `laya-rate.mjs`, advisor plugins |

### Adapted from cloned sources (kept outside this repo at `/home/twigrapper/Work/third_party/`)

- `vegaml` (Apache-2.0, NandhaKishorM/vegaml) — `router.unsettled` abstain/unbound/route/prediction-set treat-as-unsettled rule, adapted into `laya-rate.mjs` and the advisor plugin's escalate/bail-out checks.
- `jev-rs` (Apache-2.0/MIT) + `decision-cascade` (Apache-2.0) — "missing `answers` object in the response is an error" response-validation pattern, adapted into `laya-rate.mjs` `askVega` and advisor plugin `ask()`.

No dependencies were added; all three clones live outside the repo and the harness remains `node:` builtins only (`npm run test:deps`: 8/8 pass).

### Verification (2026-12-19, from `/home/twigrapper/Work/harness-best`)

- `node --test evals/vega-only.test.mjs evals/laya-gateway.test.mjs evals/doctor-regression.test.mjs evals/auto-rate-regression.test.mjs` — 31 tests: 27 pass, 0 fail, 4 skipped (real SDK not installed).
- `npm run test:deps` — 8 pass, 0 fail.
- Sanity: `node --test evals/wave10-rater-shot-gate.test.mjs evals/completion-loop-gate.test.mjs` — 13 pass, 0 fail.
- Live grill against Vega at `:8766`: `/health` reports `loaded:["vega"]`; all five questions pinned `model:"vega"`; raw record at `/home/twigrapper/Work/grill/1-vega-only.md`.
