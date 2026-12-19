# Guides

One task per guide, titled the way you would search for it. Concepts are
explained in [Learn](learn.md); exact flags are in [Reference](reference.md).

## Prove it works in 30 seconds

No API key, no network, Node ≥ 22:

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node examples/early-exit/demo.mjs
```

Expected: four scenes — a false "done" blocked, a weakened contract
blocked as tampered, a real fix allowed, and an API that lies caught by
the `http` check — ending with `PASS — the harness behaved correctly in
all four scenes.` and exit 0. This same demo runs in CI on every push.

## Enforce done with the Stop hook

Prerequisite: Node ≥ 22 and a clone of this repo (zero runtime
dependencies; `npm link` is the whole install — see
[INSTALL.md](../INSTALL.md)).

```bash
cd your-project
node /path/to/steroids-ai-harness/harness/run.mjs done init \
  --goal "checkout works" --preset nextjs --lock
#   preset auto-detects checks that can really run (or pass --check "cmd" yourself):
#   nextjs | node | python-uv | rust
node /path/to/steroids-ai-harness/harness/run.mjs done install
#   installs the agent Stop hook
node /path/to/steroids-ai-harness/harness/run.mjs done verify
#   prints DONE_PASS (exit 0) only when every check passes
```

From now on the agent cannot finish a turn while the contract fails.
No contract in a folder = the hook does nothing there. Failure path:
`DONE_FAIL` exit 1 prints the failing check and its output tail;
`DONE_UNVERIFIABLE` exit 3 means a check could not run (for example, no
browser) and a human must verify; `DONE_TAMPERED` exit 4 means the
contract changed after locking — restore it
(`git checkout -- steroids.contract.json`) or re-lock only if *you*
changed it. See [Blocking](learn.md#blocking).

## Check a web page or API without a hook

Web and HTTP checks start your server, assert, and capture evidence —
no Stop hook needed:

```bash
node …/run.mjs done init --goal "checkout works" \
  --check "npm test" \
  --web http://localhost:3000 --start "npm start" --text "Order summary" --lock
npm i -D playwright && npx playwright install chromium   # one-time, web checks only
node …/run.mjs done verify
```

Expected: `DONE_PASS` with a screenshot under `.steroids/evidence/`
(SHA-256 recorded). Without a browser the web check reports
`DONE_UNVERIFIABLE`, never a pass. For APIs without a browser, use an
`http` check (`assert.status`, `body_contains`, `header_equals`) or a
`json` check (dot-path assertions on a command's JSON output) — the full
contract schema is in the [README](../README.md#the-contract). Eight
reviewed copy-paste contracts live in
[`examples/recipes/`](../examples/recipes): CI, webapp, API, Python,
monorepo, Docker, Go, Svelte.

## Use an agent without a Stop hook

Any agent — or a plain shell script — can be driven by the same contract:

```bash
node …/run.mjs done loop --agent "<cmd>" --prompt-file task.md [--max 5]
```

The loop runs the agent, ignores its claim of done, runs the contract
itself, and feeds the exact failure back for the next attempt. Only
`DONE_PASS` ends it. See [LOOPING.md](../LOOPING.md) layer 1.

## Queue many tasks

```bash
node scripts/work-loop.mjs --status   # the waiting board: what is queued
```

An item leaves the queue only on verifier PASS; real failures park the
task for human review after `WORK_LOOP_ATTEMPTS`. Read the
[queue law](queue-law.md) for the four states and three laws, then the
[loop runbook](loop-runbook.md) to add tasks, run the chain, and review
parked work.

## Pin a session task and read the gate

```bash
node harness/run.mjs pin --session <sessionID> --task <taskId> \
  --goal "..." [--checks a b c] [--require-evidence] [--require-parity]
node harness/run.mjs gate     # local verdict only; closed unless an active task passes
node harness/run.mjs lessons  # what past sessions learned the hard way
```

The gate is local-only (since 2026-12-14): no active task is `LOCAL_UNKNOWN`
and closed, never a pass. The VM cache (`~/vm-loop-status.json`) is
diagnostics for `doctor` and `gate-explain.mjs` only — `gate` does not read
it. Repeated identical failures
render `BLOCKED` in lessons — change approach or ask the human; do not
retry identically. See [Gate](learn.md#gate).

## Diagnose why you were blocked

```bash
node harness/done/explain.mjs   # last verdict, failing checks, repeats
node …/run.mjs done status      # contract, lock, escalation state (ESCALATED.md)
```

ESCALATED means the block budget (`limits.max_blocks`, default 8) ran
out: the work is *not verified* and needs a human. `done reset` is the
legitimate way to clear counters after a human looks. See
[Blocking](learn.md#blocking) and [Honest limits](../README.md#honest-limits).

## Record memory and mine lessons

```bash
node harness/run.mjs memory record --content "deploy needs migrate first" --type episodic
node harness/run.mjs memory record --stdin --type episodic   # content piped on stdin
node harness/run.mjs memory retrieve --query "deploy"
node harness/run.mjs memory consolidate
node harness/run.mjs memory stats
node harness/run.mjs context    # rules + lessons + gate state, prompt-ready
```

Predict before an attempt, record the outcome after: that is what turns
recurring failures into lessons instead of surprises. See
[Memory (SIM)](learn.md#memory-sim).

## Plan work with graph checkpoints

```bash
node harness/run.mjs graph init --task demo-1 --goal "test graph engine"
node harness/run.mjs graph plan "build context" "discover tools" "execute" "verify" "gate"
node harness/run.mjs graph run --max-steps 10
node harness/run.mjs resume --session <id>   # or --checkpoint <id>
node harness/run.mjs sessions                # what the harness has seen
```

See [Graph and sessions](learn.md#graph-and-sessions).

## Find and call a tool progressively

```bash
node harness/run.mjs tools search --query "memory"        # names first
node harness/run.mjs tools schema --tool <name>           # then one contract
node harness/run.mjs tools call --tool <name> --args '{}' # then call, validated
node harness/run.mjs tools catalog                   # every built-in tool
node harness/run.mjs tools catalog --markdown        # same, as a table
node harness/run.mjs mcp:capabilities                # what the MCP server supports
node harness/run.mjs server list                     # connected servers
```

See [Tools and MCP](learn.md#tools-and-mcp).

## Compare two builds or probe two commands

```bash
node harness/run.mjs probe --a "<cmd>" --b "<cmd>" [--name <id>] [--cwd <dir>]
node harness/run.mjs compare --target <url> --build <url> [--sizes WxH,WxH]
```

Identical conditions, decided by numbers — exit codes and output, not
claims. See [Evaluation](learn.md#evaluation).

## Improve a page against a target

```bash
node harness/run.mjs craft --target <url> --build <url> \
  [--sizes WxH,WxH] [--problem …] [--why …] [--predicted …]
```

`craft` characterizes → improves → verifies in one command, using REA
engines when present. Missing REA is a limitation, not a gate failure.
See [craft](reference.md#craft).

## Check harness health before debugging

```bash
node harness/run.mjs doctor   # CI-safe: exit 0 only when ready
node harness/run.mjs status   # gate + SIM summary in one line
```

`doctor` separates pass/warn/fail per subsystem (node, core files, MCP
tools, gate, queue, Laya, REA) so a degraded piece is named instead of
surprising you mid-task.

## Check space and compute requirements

```bash
du -sh . ~/laya ~/clm 2>/dev/null   # your tiers vs the measured ones
free -h                              # Vega+CLM budget ~12 GB; 16 GB min, 32 GB recommended
```

Canonical numbers (72 MB core → ~12.8 GB full stack, CPU-only, GPU
optional) live in [What it takes](../README.md#what-it-takes-space-and-compute);
the measured breakdown is the
[inventory](inventory-2026-12-11.md#total-space-needed-to-run-measured-du).
