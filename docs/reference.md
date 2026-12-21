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
done verify [--json] [--only id] [--changed-since <ref>]
                                    exit 0 DONE_PASS | 1 DONE_FAIL |
                                    3 DONE_UNVERIFIABLE | 4 DONE_TAMPERED | 2 no contract
                                    --changed-since runs only checks whose declared
                                    inputs changed (partial; never overwrites latest.json)
done lock | unlock                  freeze / release the contract
done install [--dry-run] [--global] add the agent Stop hook
done hook [--cli claude|opencode|gemini|aider|codex] [--payload <json|file>]
                                    one stop decision for every CLI
done loop --agent "<cmd>" --prompt-file task.md [--max n]
done status | reset                 status: contract, lock, escalation state
```

Check types: `run` (command), `file`, `web` (real browser + screenshot),
`http`, `json`, `visual` (`type: "visual", current, baseline, threshold,
tolerance, update_baseline` — parity score against a baseline image) — schema
and options in the [README contract table](../README.md#the-contract).
A contract may also declare `tool_allowlist` (tool calls outside it are
recorded as violations) and per-check `retry`/`retry_delay_ms`. `--only <id>`
re-runs one check; per-check `artifacts` name files the agent must read after
a failure; retries with backoff and weak-check warnings are built in. Explain
the last block with `node harness/done/explain.mjs`.
Concept: [Blocking](learn.md#blocking).

## init-all

Walk a monorepo and write a contract per package plus one root contract of
contracts:

```
init-all [--preset node|nextjs|python-uv|rust] [--goal t] [--force]
```

Run from the monorepo root. Prints each package contract written and the
root contract's package references. Concept: [Blocking](learn.md#blocking).

## gate

Print the local session verdict. The gate is local-only since 2026-12-14:
no active task prints `LOCAL_UNKNOWN` and the gate stays closed, never a
pass. `gate` does not read the VM cache; `~/vm-loop-status.json` is
diagnostics for `doctor` and `gate-explain.mjs`. The optional VM refresh
(`node vm-gate-status.mjs`) is opt-in via `VM_HOST` and fails closed when
unreachable. Concept: [Gate](learn.md#gate).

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
silent pass. `evidence pack --json` emits a read-only manifest (path, bytes,
sha256) of all captured evidence records and their screenshots for re-verify.
Concept: [Evidence](learn.md#evidence).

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
operations. Durable cross-project store: `memory-recall.mjs --global`
reads `~/.steroids/memory.jsonl` (filter with `--project`/`--tags`),
`--record "<text>"` appends, and `--gold <fixture.json>` scores a
query → expected-memory gold set; see [memory-tools.md](memory-tools.md).
Concept: [Memory (SIM)](learn.md#memory-sim).

## probe

Score two commands under identical conditions; numbers decide:

```
probe --a "<cmd>" --b "<cmd>" [--name <id>] [--cwd <dir>] [--timeout <ms>]
```

## eval

```
eval abc [--benchmark <profile.json>] [--json]   # exit 0 only if every ABC check passes
eval code [--json] [--explain]                    # validate steroids.contract.json deterministically; --explain prints a per-check score breakdown
eval run --suite pilot [--json] [--no-vega]      # measured weak-executor pilot: alone vs done-loop, executed judge; exit 0 iff pre-registered criteria pass (docs/pilot-results-2026-12-14.md)
eval run --suite compare [--json]                # cross-harness comparison (bare vs steroids, scripted offline); prints the markdown leaderboard (or --json report); exit 0 on a completed run, non-zero on config error
eval agent-judge --results <pilot.json> [--json] # executed-evidence judge over pilot results (loop arms must all agree)
eval run                                         # exit 3: generic LLM-vs-LLM not configured — never a fake pass
eval llm-judge --rubric <file> --task <text> --output <text> [--json] [--explain]
                                                  # Vega-routed rubric judge; exit 0 on a validated verdict, 3 unverifiable
```

`eval llm-judge` routes all judging through the local Vega gateway
(`LOCAL_JEV_PORT`, default `8766`) and fails closed — missing flags, an
invalid rubric, an unreachable gateway or a withheld verdict all exit 3
with an honest "unverifiable" diagnostic, never a fake score. `eval run --suite compare`
runs the fixtures in `evals/compare-harnesses.mjs` (bare vs steroids, offline
by default, `COMPARE_LIVE=1` + `STEROIDS_EVAL_MODEL=<model>` for the live
arm) and prints the leaderboard as markdown by default.

`eval code` reads `steroids.contract.json` from the current directory
(no harness-repo fallback), exits 0/1 on parse+normalize results, and 3
when no contract exists. Concept: [Evaluation](learn.md#evaluation).

Pilot entrypoints differ on Vega: `harness/run.mjs eval run --suite pilot`
defaults Vega ON (disable with `--no-vega` or `STEROIDS_PILOT_VEGA=0`),
while direct `node evals/pilot-run.mjs [--json]` defaults Vega OFF
(`--vega` or `STEROIDS_PILOT_VEGA=1` enables). The scripted weak executor
is the default. `STEROIDS_EVAL_MODEL=<model>` opts into the real-model
branch (`evals/weak-agent.mjs` POSTs to `http://127.0.0.1:4000/v1/chat/completions`
with no API key read or sent — the local proxy injects auth): it preflights
`:4000/health` and aborts before any spawn if unreachable, non-OK, or
`queued >= 10`. Timeouts are 300 s alone / 5×300 s loop (scripted 30 s /
120 s), worst case 36 model calls (6 tasks × (1 alone + 5 loop)), stopping
at pass. Each arm is judged by executed `node test.mjs` under the locked
contract plus a sha256 integrity check that the sandbox `test.mjs` matches
the task fixture. The real-model arm has one measured run
(`nv-inkling-mini`, 2026-12-15): pre-registered criteria missed and every
call timed out client-side under upstream 429s, so it is an invalid
capability measurement, not a result about the loop —
[docs/pilot-results-2026-12-15-real-model-arm.md](pilot-results-2026-12-15-real-model-arm.md).

## sessions

List session IDs the harness has seen, last-seen age, and pinned task.
Use `--session <id>` explicitly when pinning if yours is not logged yet.

## replay

Read-only reconstruction of one task/session id's timeline from the
completion/done ledgers and evidence records:

```
replay <ledger-id> [--ledger <file>] [--done-ledger <file>] [--task-dir <dir>] [--json]
```

Never edits the ledgers it reads. Replaying host transcripts is a design
note, not this command — see [transcript-replay.md](transcript-replay.md).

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

## mcp:join

Join Basic Memory over MCP stdio (AGPL-3.0 server, protocol only — no Basic
Memory code is copied into this repo). Basic Memory is not bundled; the join
resolves a local executable or project checkout, exactly like the MCP tool
in [mcp-join.md](mcp-join.md). Every subcommand is fail-closed: on any error the
command prints a clear reason to stderr and exits 3 (never prints fake
content), and an unavailable join reports a clear `basic-memory unavailable`
reason.

```
mcp:join status                     # availability only, no spawn (exit 0 available / 3 otherwise)
mcp:join capabilities               # connect, print server info + tool/resource/prompt names
mcp:join tools                      # tools/list items as JSON
mcp:join resources                  # resources/list items as JSON
mcp:join prompts                    # prompts/list items as JSON
mcp:join templates                  # resources/templates/list items as JSON
mcp:join call --tool <name> [--args <json>]
mcp:join read --uri <uri>
mcp:join snapshot [--out <file>] [--json]
```

Exit 0 on a completed join, 3 on any unavailable/unreachable/failed step, 64
on usage errors.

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
`--help` prints this usage. Decisions fail closed on a Vega gate: the reply
must have `route: "auto"`, no abstain/unbound, a singleton prediction set
(when present), and confidence ≥ 0.5; a rejected gate prints
`{"action":"error","error":"vega-gated:<why>",...}`, other failures print an
`action: "error"` object, and the CLI exits 1; `--execute` throws on a failed
decision. The decision fetch times out after 15 s (server boot wait is up to 60 s).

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

Discover skills and record a real skill load (feeds the gate ledger
honestly; decision authority is `vega`-gated executed checks):

```
skill <name> [--session <id>]      load: record only if SKILL.md exists
skill list [--json] [--all]        project roots; --all adds global roots
skill show <name> [--json]         metadata + SKILL.md body
skill export <name> [--out <file>] [--json]   portable steroids-skill-v1 bundle (stdout JSON; --out writes it too)
skill import <bundle.json|plugin-dir> [--target <dir>] [--overwrite] [--dry-run] [--json]
```

`skill import` validates and re-renders the bundle before writing
`<target>/<slug>/SKILL.md` (default target `.steroids/skills`). Conflicts
print to stderr and exit 2; skipped items exit 1; a failed import exits 2.
`skill export` writes the bundle JSON (and `--out <file>`) and exits 2 for
unknown skills, path-like names and unsupported formats.

Roots: project `.steroids/skills` then `.agents/skills`; global (with
`--all`) `~/.steroids/skills`, `~/.agents/skills`,
`~/.config/opencode/skills`, `~/.claude/skills`. A project skill
overrides a global skill with the same slug. The harness MCP server
(`harness/mcp-server.mjs`) exposes the same discovery as
`skills_list` / `skill_show` / `skill_load` tools. Authoring guide:
[skills-authoring.md](skills-authoring.md).

## doctor

Environment + integration health, CI-safe (`--json` supported; exit 0
only when ready). Reports pass/warn/fail for node, core files, MCP
tools, gate, queue, Laya, and REA — a warn names the degraded piece
instead of failing the whole run silently.

## audit

Self-audit battery (chain + docs + pool + worker + ledger). Prints a JSON
report and exits with the report's exit code:

```
audit [--since <epoch-ms|ISO-date>]
```

## watch

Debounced verify-on-change dev loop — and a one-shot mode for scripts and CI.

```
watch                     # loop: re-verify after edits stop landing (.git, .steroids, node_modules, .harness, coverage ignored)
watch --once              # one-shot: exit 0 on DONE_PASS, 1 on DONE_FAIL, 4 tampered, 2 no/invalid contract
```

Flags:

| Flag | Meaning |
| --- | --- |
| `--once` | one run, then exit (CI-safe) |
| `--debounce <ms>` | quiet window before re-verifying (default 250) |
| `--interval <ms>` | alias for `--debounce` |
| `--max-runs <n>` | stop after n verification runs; exits with the last verdict code |
| `--json` | machine-readable one-line JSON result (`event: watch-result`) |
| `--plain` / `NO_COLOR` | disable ANSI colour |

Loop defaults can also be set with `STEROIDS_WATCH_DEBOUNCE_MS` and
`STEROIDS_WATCH_MAX_RUNS`. `--once` keeps the original human output (summary + verdict).
See [watch-mode.md](watch-mode.md).

## after

Advisory CLM After-gate (see [after-gate.md](after-gate.md)):

```
after --status                                        availability only (no model load), exit 0 available / 3 otherwise
after --state <text>|--state-file <path> --candidate <text>... [--backend auto|clm|vega] [--json]
after --after <verify.json> --state <text> --candidate <text>... [--backend ...]
```

Prints a JSON report (or availability with `--status`) and exits 0 on a ranking
or available backend, 3 otherwise. `--after <verify.json>` parses the executed
contract result (`{verdict:...}`) and echoes the contract verdict through the
advisory ranking — CLM is advisory only and never flips, weakens or overrides
the executed done-contract verdict, which stays the single source of truth.
Usage errors exit 64.

## steroids

Read-only bridge to the Steroids runtime. `steroids bridge` derives the
provider/model env map Steroids uses (`ANTHROPIC_*` / `OPENAI_*` plus
`BRAIN_MODEL` / `BRAIN_PROVIDER`) and emits a machine-checkable plan to
register `steroids-mcp.mjs` in `~/.steroids/cli/config.json`. Secrets are
redacted unless `--include-secrets` is passed; the plan is never applied and
nothing under `~/.steroids` is written. Exit 0 only when both directions are
ready and the MCP server is already registered; missing paths are reported as
`unavailable` with reasons.

```
steroids bridge [--json] [--include-secrets] [--root <path>]
```

See [steroids-bridge.md](steroids-bridge.md) for sources, fallbacks and the
exact env/entry shapes.
