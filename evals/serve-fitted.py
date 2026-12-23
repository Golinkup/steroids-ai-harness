#!/usr/bin/env python3
"""serve-fitted.py -- the laya /v1/systemone server with the fitted orchestrator policy.

    LAYA_PORT=8791 ~/laya/.venv/bin/python evals/serve-fitted.py

This is a NEW entrypoint, not an edit to laya-server.mjs (which spawns
`python -m laya.serve` and so cannot load a policy directory). It mirrors
laya.serve.main exactly -- same create_app(), same /v1/systemone handler, same
/v1/systemone/batch, same health, same Jev projection -- but builds the Router
from a laya.Agent that first loads the fitted policy directory:

  * LAYA_FITTED_POLICY set  -> laya.Agent(vegaml=True).load_calibration(dir),
    then Router(vega=that_agent, vega_default=True) (router.py accepts an
    already-built agent as the vega spec, and vega_default=True sends every
    text state to the vega lane, which is the lane the policy lives on).
  * LAYA_FITTED_POLICY unset or the directory missing -> the plain
    laya.Agent(vegaml=True), which is what laya.serve serves today, so the
    unfitted baseline is one command away on the same port.

Nothing about the gate is touched: the policy is judged by the same
acceptVegaChoice the harness imports from harness/core/orchestrator-core.mjs.

Measured 2026-12-15 on this machine (evals/fitted-orchestrator/fit-report.json):
18 labelled queue items (skip 12, so the packets the calibration gate replays
were never in the fit) -> 65 rows; the band was NOT reachable, so this server
behaves exactly like the unfitted one. laya's README wants a few hundred rows
for a route you can act on.
"""
import os
import sys

sys.path.insert(0, os.environ.get("LAYA_ROOT", os.path.expanduser("~/laya")))

POLICY_DIR = os.environ.get("LAYA_FITTED_POLICY", "")


def _build_agent():
    import laya
    agent = laya.Agent(vegaml=True, fitted=False)
    if not POLICY_DIR:
        print("[serve-fitted] no LAYA_FITTED_POLICY: serving the plain vega agent "
              "(the unfitted baseline)", flush=True)
        return agent
    if not os.path.isdir(POLICY_DIR):
        print("[serve-fitted] LAYA_FITTED_POLICY=%s is not a directory: serving the plain "
              "vega agent (the unfitted baseline)" % POLICY_DIR, flush=True)
        return agent
    try:
        loaded = agent.load_calibration(POLICY_DIR)
        print("[serve-fitted] loaded fitted policy from %s: heads=%s calibrated=%s"
              % (POLICY_DIR, loaded.get("heads"), loaded.get("calibrated")), flush=True)
    except Exception as exc:  # noqa: BLE001 -- a policy that will not load is reported, not faked
        print("[serve-fitted] could not load %s (%r); serving the plain vega agent"
              % (POLICY_DIR, exc), flush=True)
    return agent


def _build_router():
    """laya.serve.build_router, but with the vega lane an already-fitted agent."""
    from laya.router import Router

    agent = _build_agent()
    options = {
        "vega": agent,          # router.py:867-872 -- an already-built agent is used as is
        "vega_default": True,   # every text state goes to the lane the policy lives on
    }
    if os.environ.get("LAYA_PRELOAD", "1").strip().lower() not in ("0", "false", "no", "off"):
        options["preload"] = True
    return Router(**options)


def main() -> None:
    import uvicorn
    import uvicorn.protocols.http.auto as _auto

    from laya.serve import create_app

    class NoDelayHTTPProtocol(_auto.AutoHTTPProtocol):
        def connection_made(self, transport):
            import socket

            sock = transport.get_extra_info("socket")
            if sock is not None and sock.family in (socket.AF_INET, socket.AF_INET6):
                try:
                    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            super().connection_made(transport)

    host = os.environ.get("LAYA_HOST", "127.0.0.1")
    app = create_app(_build_router())
    uvicorn.run(app, host=host, port=int(os.environ.get("LAYA_PORT", "8791")),
                log_level=os.environ.get("LAYA_LOG_LEVEL", "info"), http=NoDelayHTTPProtocol)


if __name__ == "__main__":
    main()