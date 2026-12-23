#!/bin/sh
# fakes/opencode-toolerror.sh — fake `opencode` CLI for brain.mjs.
# A FAILED run (exit 1) WITHOUT any RATE word -> brain.mjs must NOT retry
# (immediate break out of the attempt loop), then fail closed.
echo 'called' >> "${STUB_CALLS_FILE:-/dev/null}"
echo 'tool error: ESYNTAX unexpected token' >&2
exit 1
