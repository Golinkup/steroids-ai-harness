#!/usr/bin/env python3
"""Serve laya's /v1/systemone with a FITTED orchestrator policy on the vega lane.

    LAYA_PORT=8792 python evals/serve-fitted-policy.py [--policy DIR] [--port N]

Builds the same app `python -m laya.serve` builds (`laya.serve.create_app`), with one
difference: the Router's vega lane is an already-built `laya.Agent(vegaml=True)` that
has had `agent.load_calibration(DIR)` applied, and `vega_default=True` so all text
goes to it. When DIR is absent or has no heads.npz the agent is served unfitted, which
is exactly the plain vega behaviour, so this entrypoint is a drop-in either way.

Why a new entrypoint rather than an edit to laya-server.mjs: that launcher spawns
`python -m laya.serve`, whose `build_router()` constructs its own VegaAgent from the
`vega` spec; there is no env var that installs a fitted policy into it. This module
is the seam. laya-server.mjs itself is untouched.

Nothing here changes a gate: the production `acceptVegaChoice` judges the answers
this server returns, unchanged, read-only from orchestrator-core.mjs.
"""
import argparse
import json
import os
import sys


def build_agent(policy_dir, fitted_shipped=False):
    """The vega agent, with `policy_dir` installed when it holds a policy."""
    import laya

    agent = laya.Agent(vegaml=True, fitted=fitted_shipped)
    if policy_dir and os.path.isfile(os.path.join(policy_dir, "heads.npz")):
        out = agent.load_calibration(policy_dir)
        print("[fitted-policy] loaded %s: heads=%s calibrated=%s"
              % (policy_dir, out.get("heads"), out.get("calibrated")), flush=True)
    else:
        print("[fitted-policy] no policy at %r: serving the plain vega agent" % (policy_dir,),
              flush=True)
    return agent


def build_router(agent):
    from laya.router import Router

    # `vega=` accepts an already-built agent (router.py:867-872); `vega_default=True`
    # sends every text request to that lane, so the encoders never load.
    return Router(vega=agent, vega_default=True)


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--policy", default=os.path.join(here, "fitted-orchestrator"),
                    help="policy directory written by save_calibration (heads.npz + calibration.json)")
    ap.add_argument("--port", type=int, default=int(os.environ.get("LAYA_PORT", "8792")))
    ap.add_argument("--host", default=os.environ.get("LAYA_HOST", "127.0.0.1"))
    ap.add_argument("--preload", action="store_true", default=True)
    args = ap.parse_args(argv)

    import uvicorn
    from uvicorn.protocols.http.auto import AutoHTTPProtocol

    import laya.serve as serve

    agent = build_agent(args.policy)
    router = build_router(agent)
    app = serve.create_app(router)
    print("[fitted-policy] serving /v1/systemone on http://%s:%d" % (args.host, args.port), flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info",
                http=AutoHTTPProtocol)
    return 0


if __name__ == "__main__":
    sys.exit(main())