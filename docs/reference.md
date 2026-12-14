# Reference

One entry per public command. Headings are the command names, so anchors
are stable: `[tools](reference.md#tools)`. Concepts live in
[Learn](learn.md); tasks in [Guides](guides.md). Run
`node harness/run.mjs --help` for the grouped overview. Everything runs
from the repo root as `node harness/run.mjs <command>`.

## done

Contracts: an agent cannot say done until independent checks pass.

```
done init [--goal t] [--check cmd]... [--preset node|nextjs|python-uv|rust]
          [--web url [--start cmd] [--text s]] [--file p] [--lock]
done verify [--json] [--only id]    exit 0 DONE_PASS | 1 DONE_FAIL |
                                    3 DONE_UNVERIFIABLE | 4 DONE_TAMPERED | 2 no contract
done lock | unlock                  freeze / release the contract
done install [--dry-run]            add the Stop hook to .claude/settings.json
done loop --agent "<cmd>" --prompt-file task.md [--max n]
done status | reset                 status: contract, lock, escalation state
```

Check types: `run` (command), `file`, `web` (real browser + screenshot),
`http`, `json` — schema and options in the [README contract
table](../README.md#the-contract). `--only <id>` re-runs one check;
retries with backoff and weak-check warnings are built in. Explain the
last block with `node harness/done/explain.mjs`. Concept:
[Blocking](learn.md#blocking).

## gate

Print the VM gate status and the local session verdict. A stale cache
(older than 15 min) is closed, never a pass; an unreachable VM is
`VM_UNKNOWN`. Fresh installs are local-first: the VM gate is opt-in via
`VM_HOST` (`node vm-gate-status.mjs` refreshes the cache) and fails
closed when unreachable. Concept: [Gate](learn.md#gate).

## status

One-line summary: gate verdict, local verdict, active task, and open SIM
problems. Same underlying case as `gate`; use it when a single line is
enough (task bars, scripts).

## evidence

Capture or verify evidence the harness itself produced, and write the
task-bound evidence record the gate checks:

```
evidence [--shot <real.png>] [--url <url>] [--label <name>]
         [--sizes WxH,WxH] [--session <id>] [--task <id>]
```

`--shot` verifies a provided real screenshot (must exist, ≥100 bytes);
without it, the harness captures one itself (screen capture needs the
platform's screen-recording permission — bare `evidence` uses macOS
`screencapture` where available). Invalid evidence exits 1, never a
silent pass. Concept: [Evidence](learn.md#evidence).

## check

Evidence the proposed action against captured runs — exits 2 on
secret/credential paths, which are blocked automatically:

```
check <path...> [--action read|edit|write]
```

Run this before editing config or secret-looking paths.

## lessons

Mine every ledger (gate fails, probes, completions) into counts, not
vibes: repeated identical failures render as `BLOCKED` with a
change-approach instruction. Full history: `lessons --json`.

## context

Pack rules, recent SIM failures, gate state, and harness lessons into
one prompt-ready block for a session:

```
context [--text "<the task>"]
```

This is the block agent instructions point at first. Concept:
[Memory (SIM)](learn.md#memory-sim).

## memory

4-layer memory across projects: working / episodic / semantic /
procedural.

```
memory record --content "..." --type <episodic|semantic|procedural|working>
memory record --stdin --type <type>        # content piped on stdin
memory retrieve --query "<what to find>"
memory consolidate
memory stats
```

Requires a graph task in the session (`graph init` first) for some
operations. Concept: [Memory (SIM)](learn.md#memory-sim).

## probe

Score two commands under identical conditions; numbers decide:

```
probe --a "<cmd>" --b "<cmd>" [--name <id>] [--cwd <dir>] [--timeout <ms>]
```

## eval

```
eval abc [--benchmark <profile.json>] [--json]   # exit 0 only if every ABC check passes
eval code                                        # validate steroids.contract.json deterministically
eval run --suite pilot [--json] [--no-vega]      # measured weak-executor pilot: alone vs done-loop, executed judge; exit 0 iff pre-registered criteria pass (docs/pilot-results-2026-12-14.md)
eval agent-judge --results <pilot.json>          # executed-evidence judge over pilot results (loop arms must all agree)
eval run                                         # exit 3: generic LLM-vs-LLM not configured — never a fake pass
eval llm-judge                                   # exit 3: unverifiable until a calibrated judge is configured
```

`eval code` exits 0/1 on parse+normalize results, 3 when no contract
exists. Concept: [Evaluation](learn.md#evaluation).

## sessions

List session IDs the harness has seen, last-seen age, and pinned task.
Use `--session <id>` explicitly when pinning if yours is not logged yet.

## pin

Pin a session task (goal + checks) so the gate can score it. Pinning is
the human control: checks are frozen by fingerprint when a human pins,
and the worker-written task file alone is not trusted.

```
pin --session <sessionID> --task <taskId> --goal "..."
    [--checks a b c] [--require-evidence] [--require-parity] [--parity-threshold 95]
```

Concept: [Gate](learn.md#gate).

## graph

Plan → step → checkpoint orchestration (resumable, human-in-loop):

```
graph <init|step|run|resume|checkpoint|state|plan>
graph init --task <id> --goal "..."
graph plan "step one" "step two" …
graph run --max-steps <n>
```

State persists as checkpoints (SQLite + JSONL); `graph state` /
`checkpoint` inspect a run. Concept:
[Graph and sessions](learn.md#graph-and-sessions).

## resume

```
resume --checkpoint <id> | --session <id> [--step <n>]
```

Resumes a graph run from a checkpoint (latest for the session unless
`--step` names one). Exits 64 with usage when neither flag is given.

## server

Registry of tool/MCP servers:

```
server <list|connect|disconnect|auto>
server connect --server <name>
server disconnect --server <name>
```

`list` prints name, status, and tool/resource/prompt counts as JSON.

## mcp:capabilities

Print the MCP server's capabilities as JSON (tools/resources/prompts
support flags). No arguments.

## mcp:inspect

Identify the MCP server: name, version, protocol version, and
capabilities, as JSON. No arguments.

## tools

Progressive discovery — search → schema → call — against token bloat:

```
tools search --query "<what you need>" [--limit <n>]
tools schema --tool <name>
tools call --tool <name> --args '{"key": "value"}'
tools catalog [--markdown]
tools meta | stats | progressive
```

Usage errors exit 64. Concept: [Tools and MCP](learn.md#tools-and-mcp).

## browser

Autonomous browser goals + evidence. Needs a driver for execution:

```
browser --goal "..." [--page <name>] [--elements <file.json>]
        [--history <file.json>] [--stdin]
browser --execute --goal "..." --url <url> --text <text>
        [--session <id>] [--steps <n>]
```

Without `--execute` it decides the next action from goal/page/elements
JSON and prints a decision; `--stdin` reads that JSON from stdin.
`--help` prints this usage.

## craft

Characterize → improve → verify a visual target in one command, using
REA engines (`~/.local/bin/rea`) when present. Missing REA is a
limitation, not a gate:

```
craft --target <url> --build <url> [--artifact <path>] [--craft]
      [--sizes WxH,WxH] [--label name] [--problem text]
      [--why text] [--predicted text] [--session <id>]
```

## compare

Two runs, identical conditions — what actually changed:

```
compare --target <url> --build <url> [--sizes WxH,WxH]
        [--label name] [--session <id>]
```

## skill

Record a skill load (feeds `laya-rate` honestly):

```
skill <name> [--session <id>]
```

## doctor

Environment + integration health, CI-safe (`--json` supported; exit 0
only when ready). Reports pass/warn/fail for node, core files, MCP
tools, gate, queue, Laya, and REA — a warn names the degraded piece
instead of failing the whole run silently.
