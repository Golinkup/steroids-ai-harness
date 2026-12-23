#!/bin/sh
# fakes/opencode-429-success.sh — fake `opencode` CLI for brain.mjs (BRAIN_OPENCODE_BIN).
# A SUCCESSFUL run (exit 0) whose model TEXT contains RATE words (429/quota/exceeded).
# Old brain.mjs gate `... && !RATE.test(combined)` could never succeed this run;
# the 2026-12-18 gate `(status===0||null) && text` must accept it.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
printf '%s\n' '{"part":{"type":"step-start"}}'
printf '%s\n' '{"part":{"type":"text","text":"Done: wrote the file. (The API log showed 429 quota exceeded once, but the work completed.)"}}'
exit 0
