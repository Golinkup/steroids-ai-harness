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
