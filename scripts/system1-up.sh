#!/usr/bin/env bash
# system1-up.sh — restart the local System-1 server on Vega and smoke-test it.
# Before: laya-server.mjs now defaults LAYA_VEGA_DEFAULT=1 (all text -> Vega).
# Rollback: LAYA_VEGA_DEFAULT=0 ./scripts/system1-up.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${LOCAL_JEV_PORT:-8766}"

pkill -f "laya[.]serve" 2>/dev/null || true
sleep 1

echo "[system1-up] starting laya-server.mjs (LAYA_VEGA_DEFAULT=${LAYA_VEGA_DEFAULT:-1}) on :$PORT"
node "$ROOT/laya-server.mjs" || true

echo "[system1-up] waiting for /health (Vega first load can take minutes)..."
for i in $(seq 1 180); do
  if curl -fs -m 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "[system1-up] health:"
    curl -fs -m 5 "http://127.0.0.1:$PORT/health"
    echo
    break
  fi
  sleep 2
  [ "$i" = 180 ] && { echo "[system1-up] server did not come up — tail ~/.local/state/laya-serve.log" >&2; exit 1; }
done

echo "[system1-up] smoke test /v1/systemone:"
curl -fs -m 120 -X POST "http://127.0.0.1:$PORT/v1/systemone" \
  -H 'content-type: application/json' \
  -d '{"state":{"new_message":{"text":"We were billed twice for March. Refund it today or we cancel."}},"questions":{"department":{"type":"choice","instructions":"Which department should handle this?","criteria":{"billing":"invoices, refunds","technical":"bugs, outages"}}}}'
echo
echo "[system1-up] done — harness context/gate now ride on Vega."
