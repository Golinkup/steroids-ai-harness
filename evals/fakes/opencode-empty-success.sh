#!/bin/sh
# fakes/opencode-empty-success.sh — fake `opencode` CLI for brain.mjs.
# Exit 0 but NO part.type==="text" row -> extractText() returns "".
# The 2026-12-18 success gate requires parsed text, so exit 0 ALONE must not
# succeed: brain.mjs retries (3 attempts) then exits 1 with no out file.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
printf '%s\n' '{"part":{"type":"tool_use","tool":"write","callID":"c1"}}'
exit 0
