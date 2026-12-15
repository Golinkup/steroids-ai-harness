# Learn Steroids AI Harness

Concepts in the order they make sense to learn. Each concept lives here —
Guides link to it, and [Reference](reference.md) entries link back.
Start with [Quick start](../README.md#30-second-proof-no-api-key-no-network)
for the shortest path to working code.

## Contract

The problem: an agent edits files, says "done", and stops — with a failing
test, a blank page, or a build that never ran. Nothing outside the agent
checked, so the agent graded its own homework.

A **contract** is your definition of done, written down in
`steroids.contract.json`: checks that must pass — commands that exit 0,
files that exist with plausible contents, a web page that really renders
in a browser, an HTTP endpoint that answers right, or a JSON path that
must hold. The harness runs the contract itself; an agent's claim counts
for nothing. Presets (`--preset node|nextjs|python-uv|rust`) detect what
can actually run in your project, and eight copy-paste recipes live in
[`examples/recipes/`](../examples/recipes).

→ [done](reference.md#done) · [Put a contract on a project](guides.md#enforce-done-with-the-stop-hook)

## Verdicts

`done verify` prints exactly one verdict token and exits accordingly, so
scripts, git hooks, and CI can consume it: `DONE_PASS` (0) is the only
passing verdict; `DONE_FAIL` (1) feeds the failure back to the agent;
exit 2 means no contract exists; `DONE_UNVERIFIABLE` (3) means a check
could not run — never a pass, never silent; `DONE_TAMPERED` (4) means the
contract changed after locking. An honest unknown is a feature: a check
that cannot run must not read as a pass.

→ [done](reference.md#done)

## Blocking

A verdict only matters if something enforces it. A Stop
hook runs the contract when the agent tries to finish: fail, and the
agent is sent back to work with the exact failure. Blocking is bounded —
after `limits.max_blocks` failed attempts (default 8) the hook escalates
to a human (`.steroids/ESCALATED.md`) instead of trapping the agent in a
loop, and the 3rd identical failure tells the agent to change approach
rather than retry. `done lock` freezes the contract: editing it after
locking is detected (`DONE_TAMPERED`), and the locked retry limit wins —
a weakened contract cannot shorten its own leash. The block counter is
floored by an append-only verdict ledger, so deleting hook state no
longer resets it; `done reset` is the legitimate way to clear counters.

→ [done](reference.md#done) · [Diagnose why you were blocked](guides.md#diagnose-why-you-were-blocked)

## Evidence

A pass without executed evidence is weak. Web checks save a screenshot to
`.steroids/evidence/` with its SHA-256 — proof the harness captured
itself, not a file the agent produced. Trivially-true commands (`true`,
bare `echo` with no output expectation) pass with a visible weak-check
warning instead of failing silently: strengthen them. `DONE_PASS` only
proves your checks passed; weak checks mean a weak guarantee.

→ [evidence](reference.md#evidence) · [Check a web page or API](guides.md#check-a-web-page-or-api-without-a-hook)

## Gate

The gate is the session-level verdict behind one-off contracts: a pinned
task (goal + checks pinned by a human) is scored against its threshold
plus captured evidence. Verdicts are labelled, never vibes — a stale or
unreachable VM cache is `VM_UNKNOWN`, not a pass and not a local fail,
and a cache older than 15 minutes counts as closed, never as a pass. A
fresh install is local-first: the VM gate is opt-in via `VM_HOST` and
fails closed when unreachable. When the same failure repeats 3+ times the
lesson ledger renders it `BLOCKED` — change approach or ask the human.

→ [gate](reference.md#gate) · [status](reference.md#status) · [lessons](reference.md#lessons) · [pin](reference.md#pin)

## Queue

One task at a time, rated to done, then the next. The work loop
(`scripts/work-loop.mjs`) drains a queue of contract tasks back-to-back;
finishing a task queues the next automatically. The rule that makes it
honest: a queue item is removed only by verifier PASS, never by agent
DONE — after `WORK_LOOP_ATTEMPTS` real failures the task is parked for
human review instead of disappearing. The full law is
[queue-law.md](queue-law.md); the operational steps are the
[loop runbook](loop-runbook.md).

→ [Queue many tasks](guides.md#queue-many-tasks)

## Memory (SIM)

Harness memory has two halves. The 4-layer memory (working, episodic,
semantic, procedural) records what happened — `memory record`,
`memory retrieve`, `memory consolidate` — across projects. SIM memory is
the prediction ledger: commit a prediction *before* an attempt, record
the observed outcome after, and mine misses into lessons the next
context injects. That loop is why this harness's failures stay visible
instead of being re-repeated blind. Start any session with
`context`, which packs rules, lessons, and gate state into one
prompt-ready block.

→ [memory](reference.md#memory) · [context](reference.md#context) · [Record memory and mine lessons](guides.md#record-memory-and-mine-lessons)

## Graph and sessions

Multi-step work needs resumable state, not chat scrollback. The graph
engine plans steps, checkpoints them (SQLite + JSONL), and resumes after
interruption; `sessions` lists what the harness has seen and `resume`
restarts a run from its checkpoint or session. A pinned session task is
what the [gate](#gate) scores.

→ [graph](reference.md#graph) · [sessions](reference.md#sessions) · [resume](reference.md#resume) · [Plan work with graph checkpoints](guides.md#plan-work-with-graph-checkpoints)

## Tools and MCP

Tool lists bloat context. Discovery is progressive, in three layers:
`tools search` (names only) → `tools schema` (one tool's contract) →
`tools call` (schema-validated). `tools catalog` prints every built-in
tool (`--markdown` for a table). The MCP surface exposes the same memory
and harness state to MCP clients: `mcp:capabilities` states what the
server supports, `mcp:inspect` identifies it, and `server` manages the
registry of connected tool/MCP servers.

→ [tools](reference.md#tools) · [mcp:capabilities](reference.md#mcpcapabilities) · [server](reference.md#server) · [Find and call a tool progressively](guides.md#find-and-call-a-tool-progressively)

## Evaluation

Claims about sessions are scored against executed evidence, not
self-report: `probe` runs two commands under identical conditions and
decides by numbers; `compare` does the same for two builds;
`eval abc|code` runs deterministic checks (exit 0 only if every ABC
check passes); `eval run --suite pilot` runs the measured scripted
weak-executor pilot; the real-model arm is opt-in via `STEROIDS_EVAL_MODEL`
and has one measured invalid run (upstream 429s — see
[pilot-results-2026-12-15-real-model-arm.md](pilot-results-2026-12-15-real-model-arm.md));
`llm-judge` and `agent-judge` without
`--results` report unverifiable (exit 3) rather than faking a pass when
they cannot judge. `craft` characterizes a visual target, improves
against it, and verifies — REA engines only, never a gate. `doctor` is
the CI-safe environment health check.

→ [probe](reference.md#probe) · [compare](reference.md#compare) · [eval](reference.md#eval) · [craft](reference.md#craft) · [doctor](reference.md#doctor)

## Limits

The lock stops lazy shortcuts, not a determined agent: with full shell
access an agent can still delete `.steroids/` wholesale or the lock file
itself. That boundary is documented in the tests, not hidden. The Stop
hook is tested at the protocol level (stdin/stdout JSON block/allow
decisions), not inside a live agent session. Read
[Honest limits](../README.md#honest-limits) before relying on any of
this in production.
