#!/usr/bin/env bash
# setup-laya-upstream.sh — clone & connect the REAL Laya decision model.
#
# The stand-in gateway (laya-local-gateway.mjs) keeps the wire contracts alive on
# machines without the weights. This script installs the real thing:
#   1. clone NandhaKishorM/laya -> ~/laya (env: LAYA_DIR, LAYA_REPO_URL)
#   2. run the upstream per-OS setup_laya.sh (venv + checkpoints — big download)
#   3. health-check 127.0.0.1:8766; if down, start laya-server.mjs and wait up to
#      ~2 min for the model to load
# From then on askLaya/askChoice/laya-rate hit the real model with zero config:
# laya-core already probes 8766, and the stand-in gateway exits when this port is
# taken. Nothing here is a fork — the upstream repo owns its own setup.
set -euo pipefail

LAYA_DIR="${LAYA_DIR:-$HOME/laya}"
REPO_URL="${LAYA_REPO_URL:-https://github.com/NandhaKishorM/laya}"
PORT="${LOCAL_JEV_PORT:-8766}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -d "$LAYA_DIR/.git" ]; then
  echo "[laya] cloning $REPO_URL -> $LAYA_DIR"
  git clone --depth 1 "$REPO_URL" "$LAYA_DIR"
else
  echo "[laya] $LAYA_DIR already cloned — pulling latest"
  git -C "$LAYA_DIR" pull --ff-only || echo "[laya] pull skipped (offline or diverged)"
fi

echo "[laya] running upstream setup_laya.sh (creates .venv, downloads checkpoints — needs disk space and patience)"
"$LAYA_DIR/setup_laya.sh"

if curl -s --max-time 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "[laya] real Laya is already serving on 127.0.0.1:$PORT"
else
  echo "[laya] starting laya-server.mjs — the real model loads weights on first start (up to ~60s)"
  node "$HERE/laya-server.mjs" || true
  up=0
  for i in $(seq 1 120); do
    curl -s --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && { up=1; break; }
    sleep 1
  done
  [ "$up" = 1 ] || { echo "[laya] server did not come up — check ~/.local/state/laya-serve.log" >&2; exit 1; }
fi

echo "[laya] connected. askLaya / askChoice / laya-rate now use the real model;"
echo "[laya] the stand-in gateway yields automatically (it cannot bind a taken port)."
curl -s "http://127.0.0.1:$PORT/health" && echo
