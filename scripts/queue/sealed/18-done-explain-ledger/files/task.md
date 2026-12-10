# Task: write `done explain` — print why the last block happened

The harness records every verdict in a ledger (`JSONL`: one JSON object per line — see the repo's `.steroids/ledger.jsonl`); verify entries look like `{"ts":"2026-12-09T13:00:08.431Z","kind":"verify","verdict":"DONE_FAIL","failing":["npm-run-ci"]}`. When the Stop hook blocks an agent, the agent today has to read that ledger by hand to learn why. ROADMAP item D11 asks for the tool that answers it in one command.

Create a file named `explain.mjs` in this directory (the runner ships it to `harness/done/explain.mjs`). It is a dependency-free ESM Node script (Node >= 18, `import fs from "node:fs"` only — no packages, no other imports).

Usage: `node explain.mjs [ledger-path]` — the path argument is optional and defaults to `.steroids/ledger.jsonl`. Only entries with `kind` equal to `verify` count; entries of any other kind (for example `install`) and malformed lines are ignored. It prints exactly five lines:

1. `EXPLAIN last: <verdict>` — the verdict of the newest verify entry.
2. `EXPLAIN failing: <ids or none>` — the `failing` check ids of the newest `DONE_FAIL` entry, comma-space separated in ledger order — the newest failure explains the last block even when the newest verdict is a pass. `none` when the ledger has no failure.
3. `EXPLAIN recent: <verdicts or none>` — the last 5 verify verdicts, oldest first, comma-space separated (fewer than 5 entries: all of them).
4. `EXPLAIN first: <ts or none>` — the full `ts` of the earliest `DONE_FAIL` entry, or `none`.
5. `EXPLAIN repeats: <id=count ... or none>` — for every check id that appears in the `failing` list of 2 or more `DONE_FAIL` entries, `id=count`, comma-space separated in first-seen order.

Robustness: a ledger path that cannot be read, or a ledger with zero verify entries, exits with code 1 and a single message on stderr that names the path. Do not print the five EXPLAIN lines in those cases.

A fixture ledger `fixture-ledger.jsonl` is in this directory — do not modify it; the verifier runs `node explain.mjs fixture-ledger.jsonl` against it and checks the exact facts, plus the missing-file behavior. Output only what the five lines need: no banners, no usage text on success.

Reply ONLY with JSON of the form {"files": {"explain.mjs": "<full content>"}} — nothing else, no markdown fences around your reply.
