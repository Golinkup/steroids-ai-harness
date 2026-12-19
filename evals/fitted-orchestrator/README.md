# Fitted orchestrator policy (Vega head + temperature + conformal threshold + review band)

Fitted on this machine, 2026-12-15, by `evals/fit-orchestrator-policy.py` from the rows
`evals/build-orchestrator-rows.mjs` wrote to `evals/orchestrator-rows.jsonl`.

## What was used

- **54 labelled rows** from **18 queue items** (`queue-13` … `queue-30`, status
  `done`/`stalled` in `~/.local/state/steroids-247/queue.json`).
- The row builder uses the calibration replay's own packet construction
  (`scenarioPackets` + `packetText` from `harness/core/calibration-core.mjs` and
  `harness/core/orchestrator-core.mjs`, read-only imports) and labels every row with
  `deterministicAction(packet)`, inverted through `ACTION_OF_CHOICE` into the question's
  option ids (`A`/`B`/`C`/`D`). Labels: A 18, B 18, C 18. No `D` (cannot-judge) rows
  exist, because the deterministic counter rules never emit `cannot-judge`.
- `--skip 12`: the first 12 queue items — the same 12 the calibration gate replays — are
  excluded, so **the gate packets were never in the fit**.
- `fit()` held out **14 rows** to calibrate on (`CALIBRATION_SHARE = 0.25`,
  `n_rows 54, n_fit 40, n_calibrate 14`) and fitted the head on the other 40.

## Fit result, verbatim

```
heads: orchestrator_next  fitted=True examples=40 cv_accuracy=1.0 engine_accuracy=0.125
       chance=0.25 at_or_below_chance=False used_by_auto=True
n_rows=54 n_fit=40 n_calibrate=14 serving=['orchestrator_next']
calibration: orchestrator_next temperature=0.05 qhat=0.0 ece_before=0.0342 ece_after=0.0 examples=14
target_precision=0.95 alpha=0.1 band={'orchestrator_next': None}
band_unreachable=['orchestrator_next']
thresholds(): band orchestrator_next = {threshold: 1.000001, source: fitted, examples: 14,
               reachable: false, target_precision: 0.95, confidence: 0.95}
```

**The band is NOT reachable.** `vegaml.band.fit_threshold` could place no confidence
line that holds precision 0.95 at a 95% one-sided Wilson bound on 14 calibration rows, so
it reported `reachable: false` and put the threshold above every observed confidence
(`1.000001`), which is laya refusing to quietly downgrade the target. `vega.py`'s
`_route` sees `reachable is False` and lets the conformal rule decide instead, with
`route_reason` naming what the band could not do.

Conformal threshold `qhat = 0.0` means the calibrated prediction set is every option
whose rescaled probability reaches 1.0; abstain requires an empty set, and on 4 options
that would need `qhat < 0.75`. `abstention_reachable` in the calibration reference
records this. Temperature 0.05 is the clamp floor of `_fit_temperature` — the head is
sharper than the calibration rows' NLL wants to make it.

## What laya's own README says about row count

From `~/laya/README.md` (the ablation table under "fit + calibrate"):

> "Routing is where 10 calibration rows are too few: at alpha 0.1 the conformal quantile
> on 10 rows is the largest score, so the sets are wide, and no review line can certify
> 0.95 precision with a 95% bound on fewer than about 50 rows; the output says so in
> `route_reason` instead of pretending. **The floor of 35 rows gets you a served head; a
> route you can act on wants a few hundred rows, and `report["calibration"]["band"]`
> tells you when you are there.**"

This directory is the second case: the head is served (`used_by_auto: True`, cv 1.0
against engine 0.125) and no act-on-able route was certified.

## Serving it

    LAYA_PORT=8791 LAYA_FITTED_POLICY=<this dir> ~/laya/.venv/bin/python evals/serve-fitted.py

`evals/serve-fitted.py` is a **new entrypoint** (it cannot be an edit to
`laya-server.mjs`, which spawns `python -m laya.serve` and so cannot load a policy
directory). It builds `laya.Agent(vegaml=True).load_calibration(...)` and
`Router(vega=that_agent, vega_default=True)`, then calls laya's own `create_app`. With
`LAYA_FITTED_POLICY` unset or the directory missing it serves the plain vega agent, which
is the unfitted baseline.

Judged by the same production gate the harness uses (`acceptVegaChoice`, imported
read-only from `harness/core/orchestrator-core.mjs`) by
`evals/gate-fitted-policy.mjs`; results in `evals/fitted-policy-gate-results.json`.