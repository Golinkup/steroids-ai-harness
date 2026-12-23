#!/usr/bin/env python3
"""Fit a Vega policy (head + temperature + conformal threshold + review band) for the
orchestrator's own question, from labelled packets built by build-orchestrator-rows.mjs.

    /home/twigrapper/laya/.venv/bin/python evals/fit-orchestrator-policy.py \
        --rows evals/fitted-orchestrator/rows.jsonl \
        --holdout-items queue-1,queue-2,...,queue-12 \
        --out evals/fitted-orchestrator

Measurement only: reads the rows, writes a policy directory, approves nothing, and never
touches queue/task/done state. The rows carry `item`, so a set of items can be held out
entirely and those packets stay unseen by both the heads and the calibration; they are
written to gate-rows.jsonl for gate-fitted-policy.mjs.

What fit() does (laya/vega.py:949): heads on the fit rows, then a temperature, a conformal
threshold and the review band on the quarter it held out (CALIBRATION_SHARE = 0.25). The
band is only reachable when the head's answers on those holdout rows can certify
target_precision (0.95) with a 95% Wilson bound and at least 10 automatic answers.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# laya's own README (tests/README.md:211-248) on this exact situation, quoted so the note
# in the policy directory is the upstream text and not a paraphrase.
README_NOTE = (
    "laya's own README (tests/README.md:211-248): \"Routing is where 10 calibration rows are "
    "too few: at alpha 0.1 the conformal quantile on 10 rows is the largest score, so the sets "
    "are wide, and no review line can certify 0.95 precision with a 95% bound on fewer than "
    "about 50 rows; the output says so in route_reason instead of pretending. The floor of 35 "
    "rows gets you a served head; a route you can act on wants a few hundred rows, and "
    "report[\\\"calibration\\\"][\\\"band\\\"] tells you when you are there.\""
)


def log(msg: str) -> None:
    print(msg, flush=True)


def read_rows(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--rows", default=os.path.join(HERE, "fitted-orchestrator", "rows.jsonl"))
    ap.add_argument("--out", default=os.path.join(HERE, "fitted-orchestrator"))
    ap.add_argument("--holdout-items", default="",
                    help="comma-separated queue ids held out of the fit entirely (the gate packets)")
    ap.add_argument("--target-precision", type=float, default=0.95)
    ap.add_argument("--folds", type=int, default=5)
    args = ap.parse_args()

    rows = read_rows(args.rows)
    held = {x.strip() for x in args.holdout_items.split(",") if x.strip()}
    gate_rows = [r for r in rows if r.get("item") in held]
    fit_rows = [r for r in rows if r.get("item") not in held]
    by_label, by_scenario = {}, {}
    for r in fit_rows:
        by_label[r["gold"]["orchestrator_next"]] = by_label.get(r["gold"]["orchestrator_next"], 0) + 1
        by_scenario[r["scenario"]] = by_scenario.get(r["scenario"], 0) + 1
    log("[fit] %d labelled rows read from %s" % (len(rows), args.rows))
    log("[fit] fit rows %d (%s); held out entirely for the gate %d rows / %d items"
        % (len(fit_rows), json.dumps(by_label, sort_keys=True), len(gate_rows), len(held)))
    if not fit_rows:
        log("[fit] nothing to fit on")
        return 2

    os.makedirs(args.out, exist_ok=True)
    gate_path = os.path.join(args.out, "gate-rows.jsonl")
    with open(gate_path, "w", encoding="utf-8") as f:
        for r in gate_rows:
            f.write(json.dumps({"state": r["state"], "questions": r["questions"],
                                "gold": r["gold"], "packet": r.get("packet"),
                                "item": r.get("item"), "scenario": r.get("scenario")}) + "\n")
    log("[fit] gate packets written to %s (%d rows, items the fit never saw)"
        % (gate_path, len(gate_rows)))

    try:
        import laya

        t0 = time.time()
        agent = laya.Agent(vegaml=True, fitted=False)
        log("[fit] agent loaded in %.1fs; engine sha %s"
            % (time.time() - t0, agent.vega.engine.base_sha256()[:16]))
        questions = fit_rows[0]["questions"]
        log("[fit] question: %s" % json.dumps(questions, sort_keys=True))
        log("[fit] min_rows for this question (folds=5, calibrate=True): %d"
            % laya.VegaAgent.min_rows(questions, args.folds, True))
        t0 = time.time()
        report = agent.fit(fit_rows, questions=questions,
                           target_precision=args.target_precision, folds=args.folds)
        log("[fit] fit() took %.1fs" % (time.time() - t0))
    except Exception:
        log("[fit] fit() raised:")
        traceback.print_exc()
        return 1

    band_q = {}
    if agent.calibration is not None and agent.calibration.band is not None:
        band_q = agent.calibration.band.questions
    band_report = {}
    if agent.calibration is not None:
        band_report = {q: r.get("band") for q, r in agent.calibration.report.items()
                       if isinstance(r, dict) and r.get("band")}
    detail = {
        "fit_report": report,
        "band_questions_verbatim": band_q,
        "calibration_report_band_verbatim": band_report,
        "calibration_questions": {q: {k: v for k, v in c.items() if k != "labels"}
                                  for q, c in agent.calibration.questions.items()}
        if agent.calibration is not None else None,
        "thresholds": agent.thresholds(),
        "rows": {"read": len(rows), "fit": len(fit_rows), "holdout_gate": len(gate_rows),
                 "holdout_items": sorted(held), "fit_by_label": by_label,
                 "fit_by_scenario": by_scenario},
    }
    with open(os.path.join(args.out, "fit-report.json"), "w", encoding="utf-8") as f:
        json.dump(detail, f, indent=2, sort_keys=True)
    log("[fit] ---- fit report (verbatim) ----")
    log(json.dumps(report, indent=2, sort_keys=True))
    log("[fit] ---- band, verbatim ----")
    log(json.dumps(band_q, indent=2, sort_keys=True))
    log("[fit] ---- calibration report band (verbatim: precision, Wilson bound, held-out) ----")
    log(json.dumps(band_report, indent=2, sort_keys=True))

    saved = agent.save_calibration(args.out)
    log("[fit] saved policy to %s: heads=%s calibrated=%s"
        % (saved["path"], saved["heads"], saved["calibrated"]))

    reachable = {q: v.get("reachable") for q, v in band_q.items()}
    note = [
        "# Fitted orchestrator policy (measured %s)" % time.strftime("%Y-%m-%dT%H:%M:%S"),
        "",
        "Rows used: %d labelled orchestrator packets, built by `evals/build-orchestrator-rows.mjs`"
        % len(rows),
        "from the done/stalled items of `~/.local/state/steroids-247/queue.json`, labelled by",
        "`deterministicAction` and mapped to the choice letter production would have needed.",
        "The packets are the production `scenarioPackets`/`buildEvidencePacket`/`packetText`",
        "output; the question is the production `NEXT_ACTIONS` criteria with the exact",
        "instructions `decideNextAction` sends. Nothing is re-implemented or synthesised.",
        "",
        "- fit rows: %d (labels %s)" % (len(fit_rows), json.dumps(by_label, sort_keys=True)),
        "- fit rows by scenario: %s" % json.dumps(by_scenario, sort_keys=True),
        "- held out entirely (never seen by heads or calibration) for the gate: %d rows over %d items"
        % (len(gate_rows), len(held)),
        "- n_fit / n_calibrate reported by laya: %s / %s"
        % (report.get("n_fit"), report.get("n_calibrate")),
        "- heads served by mode=auto: %s" % (report.get("serving") or "none"),
        "- band reachable per question: %s" % json.dumps(reachable),
        "- band thresholds (report[\"calibration\"][\"band\"]): %s"
        % json.dumps(report.get("calibration", {}).get("band")),
        "- conformal qhat per question: %s"
        % json.dumps({q: v.get("qhat") for q, v in
                      (report.get("calibration", {}).get("questions") or {}).items()}),
        "",
        "## What laya's own README says about needing more rows",
        "",
        README_NOTE,
        "",
        "## How to re-run",
        "",
        "    node evals/build-orchestrator-rows.mjs",
        "    /home/twigrapper/laya/.venv/bin/python evals/fit-orchestrator-policy.py \\",
        "        --rows evals/fitted-orchestrator/rows.jsonl --holdout-items <items>",
        "    LOCAL_JEV_PORT=8792 node laya-server-fitted.mjs",
        "    node evals/gate-fitted-policy.mjs --base http://127.0.0.1:8766 --fitted http://127.0.0.1:8792",
        "",
    ]
    with open(os.path.join(args.out, "NOTES.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(note))
    return 0


if __name__ == "__main__":
    sys.exit(main())