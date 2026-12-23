#!/bin/sh
# fakes/opencode-429-fail.sh — fake `opencode` CLI for brain.mjs.
# A FAILED run (exit 1) whose stderr matches the RATE regex. brain.mjs must
# RETRY this (3 attempts total, bounded backoff), then fail closed (exit 1,
# no out file). RATE still drives retry on FAILED runs.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
echo 'Error: 429 too many requests' >&2
exit 1
