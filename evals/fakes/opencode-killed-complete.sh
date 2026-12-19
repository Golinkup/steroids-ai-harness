#!/bin/sh
# fakes/opencode-killed-complete.sh — fake `opencode` CLI for brain.mjs.
# Emits ONE COMPLETE text row, then hangs (exec sleep). With a small
# BRAIN_TIMEOUT_MS, spawnSync kills the run: status null + signal SIGTERM.
# The gate `(status===0 || status===null) && text` must ACCEPT this (a killed
# run whose full answer was already flushed): exit 0 + envelope written.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
printf '%s\n' '{"part":{"type":"text","text":"complete answer flushed before the hang"}}'
exec sleep 30
