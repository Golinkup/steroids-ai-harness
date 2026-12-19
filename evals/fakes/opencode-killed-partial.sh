#!/bin/sh
# fakes/opencode-killed-partial.sh — fake `opencode` CLI for brain.mjs.
# KNOWN-GAP demo: emits ONE COMPLETE text row, then a TRUNCATED (never
# completed) row, then hangs. With a small BRAIN_TIMEOUT_MS, brain.mjs kills
# the run (status null), parses the last COMPLETE row, and — under current
# code — exits 0 delivering the PARTIAL answer as a success envelope.
# See the commented known-gap test in brain-semantics.test.mjs + REVIEW.md.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
printf '%s\n' '{"part":{"type":"text","text":"PARTIAL ANSWER: step 1 of 9 done"}}'
printf '{"part":{"type":"text","text":"step 2 would be here but the run was kil'
exec sleep 30
