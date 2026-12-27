<div align="center">

# Steroids AI Harness

**Your agent can't say "done" until independent checks say so.**

A thin enforcement layer for AI coding agents: you write the definition of done, the harness runs it itself — tests, build, a real browser with a screenshot — and the agent is **blocked from stopping** until it passes.

[![Claude Code](https://img.shields.io/badge/Claude_Code-Stop_hook-D97757)](docs/guides.md#enforce-done-with-the-stop-hook)
[![OpenCode](https://img.shields.io/badge/OpenCode-plugins-3b82f6)](INSTALL.md#steroids-agent-in-opencode)
[![Cline CLI](https://img.shields.io/badge/Cline_CLI-plugin-2f4b7c)](CLINE-PLUGIN.md)
[![Local-first](https://img.shields.io/badge/local--first-gate_runs_offline-16a34a)](#what-it-takes-space-and-compute)
[![CI](https://github.com/Golinkup/steroids-ai-harness/actions/workflows/harness.yml/badge.svg)](https://github.com/Golinkup/steroids-ai-harness/actions/workflows/harness.yml)
[![Version](https://img.shields.io/badge/version-v0.1.4-blue)](VERSION)
[![Node >=22](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)](package.json)
[![Zero dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

Built with Claude Code.

---

## The problem

You tell an agent *"fix the checkout page."* It edits some files, says **"Done! ✨"**, and stops — with a failing test, a blank page, or a build that never ran. Nothing outside the agent ever checks, so the agent grades its own homework.

Asking nicely ("keep going until the tests pass") doesn't hold. **Enforcement does.**

## What this does

1. **You write a contract** — `steroids.contract.json` — listing what must be true: commands that must exit 0, files that must exist, a web page that must really render, an API endpoint that must answer right (no browser needed), or a JSON path that must hold.
2. **The harness runs it, not the agent.** An agent's claim counts for nothing. An exit code, an HTTP status, and a screenshot the harness took itself (with its SHA-256) do.
3. **A Stop hook enforces it.** When the agent tries to finish and a check fails, it is sent back to work with the exact failure in front of it.

```
agent: "All done!"  ──►  Stop hook runs your contract  ──►  ✗ npm test (exit 1)  ──►  ⛔ blocked, failure fed back
                                                           ✓ everything passes   ──►  ✅ allowed to stop
```

## What it takes (space and compute)

Measured during development (`du`, `free`, `ps` on reference hardware;
full breakdown in [docs/inventory-2026-12-11.md](docs/inventory-2026-12-11.md)):

| Tier | What you get | Disk |
| --- | --- | ---: |
| 1 — Harness only | Gate, contracts, queue, evidence, lessons. No models, works offline. | ~72 MB (code ~4 MB + `node_modules` 68 MB); runtime state ~28 KB |
| 2 — + Vega System-1 | Before/During routing on `:8766` (advisory, 0 LLM tokens) | ~4.3 GB total (+4.2 GB: models 2.4 GB, Python venv 1.4 GB) |
| 3 — + CLM judge (best performance) | Tier 2 + After trajectory ranking | ~12.8 GB total (+8.5 GB: Q8_0 GGUF 8.2 GB, bf16 encoder 306 MB, CLM heads 73 MB) |
| 4 — Full dev machine (optional) | Tier 3 + Steroids app + UI-kit clones | ~17.8 GB total on the reference machine |

Compute for best performance:

- **CPU:** any modern 4-thread CPU. Measured on a 4-thread laptop CPU:
  Vega + CLM run entirely on CPU; CLM ranks in ~17–19 s per candidate there.
- **RAM:** 16 GB minimum comfortable, **32 GB recommended** with Vega + CLM
  + your coding agent resident — Vega server RSS ~5 GB,
  full-stack budget ~12 GB.
- **GPU:** none required. Optional only: ≥9 GB VRAM pins the Q8_0 encoder
  as-is (~5 GB with a Q4 quant, not shipped). The reference machine has no
  GPU at all.
- **Disk:** SSD recommended (model files load at server start). Keep
  ~13 GB free for Tier 3, ~100 MB for Tier 1.
- **Runtime:** Node ≥22 (measured v26.13.1). Python only enters at Tier 2+
  (a 3.11 venv for Laya/CLM).

Rule of thumb: Tier 1 is the product. Tiers 2–3 are speed-of-judgment
upgrades — gate/contract verdicts are identical with or without them; only
the advisory routing and ranking get sharper.

### What runs in the background (and what it costs at idle)

Measured during development (`ps` RSS, listening ports).
"Resident" = a daemon you will see in `ps`; "on-demand" = installed on
disk, zero RAM/CPU until invoked. Stopping any row never changes a gate
verdict — at most it removes an advisory signal.

| Runner | Resident? | Idle cost (measured) | Runs when |
| --- | --- | --- | --- |
| **Vega server** (engine `vega` on `laya.serve`, `:8766`) | Resident daemon (Tier 2+) | ~5 GB RSS, single process — the heavyweight | Every `context` pack: advisory route/skill vote, 0 LLM tokens. CPU inference (`device: cpu` in `/health`) |
| **CLM judge** (llama.cpp GGUF in-process) | On-demand only | 0 at idle (no llama process resident) | `node clm-rate.mjs` After-ranking; ~17–19 s CPU per candidate on the reference CPU. Missing encoder → exit 3, never a fake score |
| **REA engines** (`rea` 6.5.0, ~228 MB on disk) | On-demand CLI | 0 at idle (no `rea` process resident) | Only `run.mjs craft` characterize/improve/verify calls it. Missing REA limits `craft` — never the gate |
| **OpenCode host** (`opencode serve` + main sessions) | Resident (your agent host, not the harness) | serve ~624 MiB + ~330–400 MiB per main session | Always while agents work. Subagents run *inside* a main — they get no window of their own |
| **steroids-mcp** (memory tools) | Per OpenCode session | ~53 MiB | `pro steroids_memory_*` propose/record/report calls |
| **Loop timers** (agent-host automations) | Timers, not processes | 0 OS processes at idle | Fire a prompt into the main session on schedule (e.g. queue ticks). Bursts of work, then idle again |

Idle rule: **Vega is the only Tier-2/3 component that costs RAM while
doing nothing** (~5 GB RSS). Everything else model-shaped (CLM, REA) pays
only when invoked — which is why the full stack fits a 16 GB machine, and
why 32 GB is the comfortable recommendation once a coding agent is
resident too.

## Weak executor + Steroids brain: measured pilot (2026-12-14)

Steroids wraps the model with a plan before work, failure feedback during work, and a verified stop-gate after it; executed contract checks, not the model's own claim, decide "done." Measured on a 6-task pilot with a scripted weak executor (a behavioral model of a weak coding model, not a real LLM): **alone 0/6 with 6 false-done claims → inside the `done loop` 6/6 in 2 attempts each, 0 false-done** — pre-registered criteria passed, judge = executed `node test.mjs` checks plus a sha256 integrity check that the sandbox test matches the task fixture, Vega votes recorded but never used to judge. Full numbers, method, limits, and a bug the pilot caught in the harness itself: [docs/pilot-results-2026-12-14.md](docs/pilot-results-2026-12-14.md). Reproduce: `node harness/run.mjs eval run --suite pilot`.

**Opt-in real-model arm.** `STEROIDS_EVAL_MODEL=<model>` replaces the scripted executor with a real model via the local `:4000` proxy (`evals/weak-agent.mjs` POSTs to `/v1/chat/completions`; no API key is read or sent — the proxy injects auth). The scripted default is unchanged when unset. It preflights `:4000/health` and aborts before any spawn if unreachable, non-OK, or `queued >= 10`; timeouts are 300 s alone and 5×300 s loop (scripted: 30 s / 120 s), worst case 36 model calls (6 tasks × (1 alone + 5 loop)), stopping at pass. The judge is executed `node test.mjs` plus a sha256 integrity check against the task fixture. Entrypoints differ on Vega: `node harness/run.mjs eval run --suite pilot` defaults Vega ON (`--no-vega` or `STEROIDS_PILOT_VEGA=0` disables), while direct `node evals/pilot-run.mjs --json` is Vega-off by default (`--vega` or `STEROIDS_PILOT_VEGA=1` enables). The real-model arm was measured once on 2026-12-15 with `nv-inkling-mini` and the pre-registered criteria **missed** (alone 0/6, loop 0/6, false-done 0), but every model call hit the 240 s client timeout under a continuous upstream 429 pattern, so the run is an **invalid capability measurement**, not evidence about the loop — raw numbers and analysis: [docs/pilot-results-2026-12-15-real-model-arm.md](docs/pilot-results-2026-12-15-real-model-arm.md). No real-LLM uplift, and no "beats a smart model alone", is claimed.

```
BEFORE   Vega plans        — typed next-step + skill route from the local
                             System-1 server; the contract says what DONE means
DURING   Harness steers    — secret-path edits blocked (check exit 2), the same
                             failure 3× is STOP/BLOCKED (lessons), memory recalls
                             past failures before they repeat
AFTER    Contract verifies — done-contract checks run by the harness (tests,
                             HTTP, screenshot): the model's opinion counts for 0.
                             CLM-8B trajectory ranking is advisory on top —
                             `node clm-rate.mjs`, exit 3 unverifiable without
                             its encoder, never a fake score
```

- **Before** is the local Laya/Vega server (`laya-server.mjs`, port 8766, same `/v1/systemone` wire). It defaults to the **Vega** engine (`LAYA_VEGA_DEFAULT=1`: frozen reader + physics heads, conformal set + abstain + route) since 2026-12-11; set `LAYA_VEGA_DEFAULT=0` to start the classic encoder checkpoints instead. Harness clients still request `model: "vega"` per call, and browser/orchestrator decisions reject route-less classic answers (they never steer; deterministic fallback covers them).
- **During** is mostly deterministic — lessons mined from your own ledgers (the 3-strikes rule), `check` denylist, queue gate — with Vega's vote advisory only.
- **After** is numbers, not opinions: `steroids.contract.json` checks are the ground truth. CLM (`Contrastive-LM/CLM-v0.1-8B` heads + a Qwen3-8B pooling encoder, `clm-trajectory.py`) can rank candidate trajectories against the state as a second opinion; it never overrides a failing contract check.

System score ≠ model capability: Laya/Vega planning/routing/ranking is advisory only and never overrides a failing check. The pilot backs uplift for a *scripted* weak executor inside the loop. The opt-in real-model arm (`STEROIDS_EVAL_MODEL`) was measured once on 2026-12-15 and its run was invalid as a capability measurement (every model call hit the 240 s client timeout under upstream 429) — raw numbers in [docs/pilot-results-2026-12-15-real-model-arm.md](docs/pilot-results-2026-12-15-real-model-arm.md). No real-LLM uplift is claimed, let alone "the smartest harness" or "beats a smart model alone".

## 30-second proof (no API key, no network)

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node examples/early-exit/demo.mjs
```

It plays an agent through the four things agents really do when they want to be finished, against the **real** hook:

```
Scene 1 — the agent says "All done! ✨" with the bug still in place
   ⛔ STOP BLOCKED — the agent is sent back to work with this:
   │ STEROIDS: you are NOT done. Independent verification failed (attempt 1 of 5).
   │   ✗ npm-test — npm test
   │     AssertionError [ERR_ASSERTION]: add(2, 3) should be 5

Scene 2 — the agent "fixes" it by weakening the contract
   ⛔ STOP BLOCKED — steroids.contract.json was changed after the human locked it.

Scene 3 — contract restored, bug actually fixed
   ✅ stop allowed — steroids: DONE_PASS — 1 check(s) verified independently

Scene 4 — the tests pass but the API endpoint lies (the http check, no browser)
   ⛔ VERIFY FAILED — npm test is green, but the endpoint still says ok:false
   ✅ verify passes with executed evidence — api HTTP 200, 22 bytes
```

## Use it with any agent (2 minutes)

```bash
cd your-project
node /path/to/steroids-ai-harness/harness/run.mjs done init --goal "checkout works" --lock
#   auto-detects `npm test`, `npm run build`, pytest, cargo, go… (or pass --check "cmd" yourself)
node /path/to/steroids-ai-harness/harness/run.mjs done install    # installs the agent Stop hook
```

That's it. From now on the agent cannot finish a turn while the contract fails. No contract in a folder = the hook does nothing there.

Want the page itself checked? Add a web check — the harness starts your server, opens a real browser, asserts, and screenshots:

```bash
node …/run.mjs done init --goal "checkout works" \
  --check "npm test" \
  --web http://localhost:3000 --start "npm start" --text "Order summary" --lock
npm i -D playwright && npx playwright install chromium     # one-time, only for web checks
```

## The contract

```json
{
  "goal": "checkout page works",
  "checks": [
    { "id": "tests", "run": "npm test" },
    { "id": "build", "run": "npm run build", "expect": { "stdout_contains": "built" } },
    { "id": "page",  "type": "web", "url": "http://localhost:3000", "start": "npm start",
      "assert": { "status": 200, "text_contains": "Order summary", "selector": "#pay", "no_console_errors": true } },
    { "id": "report", "type": "file", "path": "dist/report.html", "min_bytes": 200 },
    { "id": "api",   "type": "http", "url": "http://localhost:3000/api/health",
      "assert": { "status": 200, "body_contains": "\"ok\"", "header_equals": { "content-type": "application/json" } } },
    { "id": "report-data", "type": "json", "run": "node scripts/emit-report.js",
      "expect": { "path": "summary.passed", "gte": 21 } }
  ],
  "limits": { "max_blocks": 8, "timeout_s": 300 }
}
```

| Check | What it proves | Key options |
|---|---|---|
| `run` (command) | exits as expected | `expect.exit`, `stdout_contains`, `stdout_not_contains`, `cwd`, `timeout_s` |
| `file` | file exists and is plausible | `min_bytes`, `contains` |
| `web` | a **real browser** loads it, it isn't blank, it says what it should; screenshot saved to `.steroids/evidence/` | `start`, `ready_url`, `assert.{status,text_contains,text_not_contains,selector,wait_for,no_console_errors}` |
| `http` | an HTTP endpoint answers as expected — no browser needed | `start`, `assert.{status,body_contains,body_not_contains,header_equals}` |
| `json` | dot-path assertions on a command's JSON output | `run`, `expect.{path,equals,exists,contains,gt,gte,lt,lte}` |
| `visual` | rendered frame matches a baseline within a parity threshold; `update_baseline` re-saves | `current`, `baseline`, `threshold`, `tolerance`, `update_baseline` |

### Verdicts and exit codes

`done verify` prints one token and exits accordingly — usable in scripts, git hooks and CI:

| Verdict | Exit | Meaning |
|---|---|---|
| `DONE_PASS` | 0 | every check passed — the only passing verdict |
| `DONE_FAIL` | 1 | at least one check failed; the failure (exit code + output tail) is fed back to the agent |
| *(no contract)* | 2 | there is nothing to verify (`done init` creates one) |
| `DONE_UNVERIFIABLE` | 3 | a check could not run (for example, no browser installed) — never a pass, never silent |
| `DONE_TAMPERED` | 4 | the contract changed after `done lock` — the locked original wins |

Fresh project? Start from a **preset** instead of hand-writing checks:

```bash
node …/run.mjs done init --preset nextjs    # also: node | python-uv | rust
```

A preset inspects the real project — which npm scripts exist, `next.config.*`, `uv.lock`,
`Cargo.toml` — and writes only the checks that can actually run: lint/tests/build, plus a
real web check for Next.js. An inapplicable preset is an error, never an empty contract.

Want copy-paste contracts instead? Eight reviewed recipes live in [`examples/recipes/`](examples/recipes/) — CI, webapp, API, Python, monorepo, Docker, Go, Svelte.

## How the blocking works

- **Bounded:** after `limits.max_blocks` failed attempts (default 8) the hook stops blocking, writes `.steroids/ESCALATED.md`, and tells the human the work is **not verified** — a stuck agent is escalated, never trapped in a loop.
- **No-repeat:** the 3rd identical failure tells the agent to change approach instead of retrying the same fix.
- **Tamper-proof:** `done lock` freezes the contract. Editing it afterwards is detected (`DONE_TAMPERED`), and the locked retry limit wins — a weakened contract cannot shorten its own leash. A locked project also fails closed if the contract file is deleted or corrupted.
- **Honest unknown:** a check that cannot run reports `DONE_UNVERIFIABLE`. It never blocks and it never reads as a pass.
- **Evidence:** web checks save a screenshot under `.steroids/evidence/` with its SHA-256, so "the page works" is something the harness captured itself.

## Agents without hooks: `done loop`

The Stop hook installed by `done install` enforces done for any agent with hooks. Any other agent — or a plain shell script — can use the same contract through the loop:

```bash
node …/run.mjs done loop --agent "<cmd>" --prompt-file task.md [--max 5]
```

The loop runs the agent, **ignores its claim of done**, runs the contract itself, and feeds the exact failure back for the next attempt. Only `DONE_PASS` ends it.

## Queueing many tasks: the work loop

`scripts/work-loop.mjs` drains a queue of contract tasks back-to-back — and finishing a task queues the next one automatically. The rule that makes it honest:

> **Queue item is only removed by Verifier PASS, never by Agent DONE.**

An agent that claims done without doing the work is failed by the verifier and sent back; after `WORK_LOOP_ATTEMPTS` real failures the task is parked for human review instead of disappearing. See [`LOOPING.md`](LOOPING.md) and [`docs/queue-law.md`](docs/queue-law.md). The waiting board (`node scripts/work-loop.mjs --status`) always shows what is queued when a run stops.

## The full harness (v0.0.2 layer — still shipped)

The `done` enforcement above sits on a full agent harness that shipped as **v0.0.2** and is still in this repo, code and docs. Nothing here was removed — it lives in [`docs/ADVANCED.md`](docs/ADVANCED.md) (the original v0.0.2 README, preserved) and [`INSTALL.md`](INSTALL.md):

| Layer | What | Built from |
|---|---|---|
| **Graph engine** | LangGraph-style state machine: checkpoints (SQLite+JSONL), human-in-loop, resume | [LangGraph](https://github.com/langchain-ai/langgraph) |
| **4-layer memory** | Working + episodic + semantic + procedural, selective ranked retrieval, consolidation (`harness/core/memory.mjs`, `retrieval.mjs`, `consolidation.mjs`) | [Mem0](https://github.com/mem0ai/mem0) + [A-MEM](https://arxiv.org/abs/2510.16856) + [MongoDB](https://www.mongodb.com) patterns |
| **Progressive tools** | 3-layer discovery against token bloat: `search` → `schema` → `call`; MCP tools + resources + prompts | [MCP Spec](https://modelcontextprotocol.io) + [Block](https://engineering.block.xyz/blog/blocks-playbook-for-designing-mcp-servers) |
| **Evaluation-first** | Code evals + calibrated LLM judge + Agent-as-a-Judge (trajectories) + ABC checklist — evals frozen before agent code | [DeepEval](https://github.com/confident-ai/deepeval) + [Agent-as-a-Judge](https://arxiv.org/abs/2510.00001) + [NeurIPS 2025 ABC](https://arxiv.org/abs/2507.02825) |
| **Tool design** | Idempotent, annotated, versioned tools; async memory writes never block the agent | [Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents) + MCP Spec |
| **Gate** | Local-first labeled verdicts: `LOCAL_PASS` / `VM_UNKNOWN` / `BLOCKED`… | This repo |

```bash
node harness/run.mjs graph init --task demo-1 --goal "test graph engine"
node harness/run.mjs graph plan "build context" "discover tools" "execute" "verify" "gate"
node harness/run.mjs graph run --max-steps 10
node harness/run.mjs memory stats        # 4-layer memory stats (needs a graph task)
node harness/run.mjs memory record --content "…" --type episodic
node harness/run.mjs memory retrieve --query "…"
node harness/run.mjs memory consolidate
node harness/run.mjs tools search --query "memory"   # → schema → call, on demand
node harness/run.mjs tools catalog                    # every built-in tool
node harness/run.mjs eval abc                        # deterministic ABC checklist (exit 0 only if all pass)
node harness/run.mjs eval code                       # validate steroids.contract.json (exit 3 if none exists)
node harness/run.mjs eval run --suite pilot        # measured weak-executor pilot (exit 0 iff pre-registered criteria pass)
node harness/run.mjs eval agent-judge --results evals/pilot-results.json  # executed-evidence judge over pilot results
# bare eval run (generic LLM-vs-LLM) and eval llm-judge stay exit 3 unverifiable — never a fake pass
node harness/run.mjs mcp:capabilities                 # tools + resources + prompts
node harness/run.mjs server list
node harness/run.mjs resume --session <id>
```

`done explain` prints why the last block happened from the verdict ledger:

```bash
node harness/done/explain.mjs            # last verdict, failing checks, repeats
node examples/early-exit/demo.mjs        # 30-second proof, no API key or network
node examples/targets/demo.mjs           # verify both example target apps
```

## New in v0.1.4

Highlights — full detail, tests and limits in [`docs/RELEASE-v0.1.4.md`](docs/RELEASE-v0.1.4.md):

- **Done contracts:** contract schema 2 with in-memory migration, `done verify --changed-since <ref>` (partial; never overwrites `latest.json`), per-check `artifacts`, hook adapters for Claude Code / OpenCode / Codex / Gemini CLI / Aider, per-contract tool allowlist, `init-all` for monorepos, and `done loop` wall/cost budget guards.
- **Evidence:** visual-diff check type (`type: "visual"`), element-tree snapshots on browser failures, read-only `evidence pack --json` sha256 manifest.
- **Comparison:** evidence-based 10-axis matrix vs 12 harnesses, with claims tied to shipped code/tests and rival cells marked verified or `?` — [`docs/COMPARISON-2026-12-19.md`](docs/COMPARISON-2026-12-19.md) · [`COMPETITORS.md`](COMPETITORS.md) · executable pins in `evals/superiority.test.mjs`. "Same model performs better" remains an explicitly unproven hypothesis with an A/B protocol.
- **Memory:** durable file-backed memory and cross-project `memory.jsonl` (`--global`, `--record`), budget-aware retrieval, near-duplicate consolidation, lesson strength/expiry — see [`docs/memory-tools.md`](docs/memory-tools.md).
- **Decisions:** Vega-only gating — every decision request names `model: "vega"`, health must report `vega` loaded, classic/stand-in answers are rejected ([`docs/vega-gating-audit.md`](docs/vega-gating-audit.md)); per-choice probabilities for all options; real-vs-stand-in agreement in `doctor --json`.
- **Ops/CLI:** `replay <id>` (read-only timeline), `audit` battery, `watch --once`, `steroids bridge` (read-only provider env + MCP connect plan — [`docs/steroids-bridge.md`](docs/steroids-bridge.md)), score-regression fixtures, rubric versioning, denylist indirection tests, red-team corpora, benchmark harness + measured table, `docs-coverage` test. Source inventory + action list for the wave: [`docs/SCOUT-2026-12-19.md`](docs/SCOUT-2026-12-19.md), [`docs/scout-actions.json`](docs/scout-actions.json); evidence-based comparison matrix: [`docs/COMPARISON-2026-12-19.md`](docs/COMPARISON-2026-12-19.md).

Not claimed: "the smartest harness" or a same-model win over other harnesses. The published pilot covers a *scripted* weak executor, and the one real-model arm run was invalid as a capability measurement — see above.

```bash
node harness/run.mjs init-all --preset node    # monorepo: per-package + root contracts
node harness/run.mjs done verify --changed-since HEAD
node harness/run.mjs replay <ledger-id>        # read-only timeline
node harness/run.mjs audit                     # self-audit battery
node harness/run.mjs watch --once              # one-shot verify for scripts/CI
node harness/run.mjs evidence pack --json      # sha256 manifest of captured evidence
```

## Scout wiring wave (2026-12-21)

Seven workstreams landed on top of v0.1.4 — CLM After-gate, skill
import/export, memory upgrades (importance scoring, Letta-style blocks,
temporal graph edges), a same-LLM cross-harness compare runner, a
basic-memory MCP join, a Vega-routed LLM judge with score explain, and
CLI/CI polish. Per-item status with test counts:
[`docs/scout-status-2026-12-21.md`](docs/scout-status-2026-12-21.md).

| New command | What it does | Doc |
| --- | --- | --- |
| `run.mjs after --status` / `after --after <verify.json>` | Advisory CLM trajectory ranking attached to an executed contract result — echoes the verdict, never flips it | [`docs/after-gate.md`](docs/after-gate.md) |
| `run.mjs mcp:join status` (+ `capabilities`, `tools`, `resources`, `prompts`, `call`, `read`, `snapshot`) | Join Basic Memory over MCP stdio — AGPL join-only, no Basic Memory code copied | [`docs/mcp-join.md`](docs/mcp-join.md) |
| `run.mjs skill export <name>` / `skill import <bundle>` | Portable skill bundles between `.steroids/skills`, `.agents/skills` and plugin dirs | [`docs/skills-authoring.md`](docs/skills-authoring.md) · [`docs/skills-shortlist.md`](docs/skills-shortlist.md) |
| `run.mjs eval run --suite compare` | Same-LLM cross-harness comparison (bare vs steroids, shared fixtures, markdown leaderboard) | [`docs/compare-harnesses.md`](docs/compare-harnesses.md) |
| `run.mjs eval llm-judge` · `eval code --explain` | Vega-routed rubric judge (fail-closed exit 3) + score explanation | [`docs/llm-judge.md`](docs/llm-judge.md) |
| `run.mjs watch` | Debounced re-verify loop (`--once`/`--debounce`/`--max-runs`/`--json`), `NO_COLOR`/`--plain` | [`docs/watch-mode.md`](docs/watch-mode.md) |

Authority is unchanged: **executed contract checks decide done.** CLM
ranking and Vega judging are advisory — neither approves, overrides, nor
flips a contract verdict. The live basic-memory join was verified on the dev
machine (`mcp:join status`/`capabilities`: 19 tools, 84 resources, 4 prompts
listed, exit 0); the join's other subcommands are covered by hermetic tests.
CI/Docker files (`.github/workflows/harness.yml` Node [22,24] matrix +
locked `done verify` job + Docker runtime job, `Dockerfile`) are added
locally but not pushed — the CI green claim is not yet real.

## Documentation map

| Need | Where |
| --- | --- |
| Learn the concepts, in order | [`docs/learn.md`](docs/learn.md) |
| Do a specific task | [`docs/guides.md`](docs/guides.md) |
| Look up an exact command/flag | [`docs/reference.md`](docs/reference.md) |
| Install on any machine | [`INSTALL.md`](INSTALL.md) |
| Loop + queue operation | [`LOOPING.md`](LOOPING.md) · [`docs/queue-law.md`](docs/queue-law.md) · [`docs/loop-runbook.md`](docs/loop-runbook.md) |
| Why each design choice (v0.0.2 layer) | [`docs/ADVANCED.md`](docs/ADVANCED.md) · [`COMPETITORS.md`](COMPETITORS.md) |
| Release history / contributing | [`CHANGELOG.md`](CHANGELOG.md) · [`docs/RELEASE-v0.1.4.md`](docs/RELEASE-v0.1.4.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) |
| Durable memory tools (cross-project, budget-aware) | [`docs/memory-tools.md`](docs/memory-tools.md) |
| Vega-only gating audit + verdict shape | [`docs/vega-gating-audit.md`](docs/vega-gating-audit.md) |
| Steroids bridge (same LLM, both directions) | [`docs/steroids-bridge.md`](docs/steroids-bridge.md) |
| Scout inventory + machine-readable actions | [`docs/SCOUT-2026-12-19.md`](docs/SCOUT-2026-12-19.md) · [`docs/scout-actions.json`](docs/scout-actions.json) |
| Scout wave status (A01–A18, 2026-12-21) | [`docs/scout-status-2026-12-21.md`](docs/scout-status-2026-12-21.md) |
| Evidence-based comparison matrix + pins | [`docs/COMPARISON-2026-12-19.md`](docs/COMPARISON-2026-12-19.md) · [`COMPETITORS.md`](COMPETITORS.md) |
| Same-LLM cross-harness compare runner | [`docs/compare-harnesses.md`](docs/compare-harnesses.md) |
| Watch mode (debounced loop + `--once`) | [`docs/watch-mode.md`](docs/watch-mode.md) |
| After-gate: advisory CLM trajectory ranking | [`docs/after-gate.md`](docs/after-gate.md) |
| Basic Memory MCP join + evidence snapshots | [`docs/mcp-join.md`](docs/mcp-join.md) |
| Vega-routed LLM judge + score explain | [`docs/llm-judge.md`](docs/llm-judge.md) |
| Skill shortlist + authoring/import/export | [`docs/skills-shortlist.md`](docs/skills-shortlist.md) · [`docs/skills-authoring.md`](docs/skills-authoring.md) |
| Clone policy (stop cloning, start wiring) | [`docs/clone-policy.md`](docs/clone-policy.md) |
| What it takes (space/compute) + deployed inventory | [`docs/inventory-2026-12-11.md`](docs/inventory-2026-12-11.md) |
| See agents work live (room + cursor tour) | [`scripts/agent-visibility/room.html`](scripts/agent-visibility/room.html) · [`scripts/agent-visibility/cursor-tour.mjs`](scripts/agent-visibility/cursor-tour.mjs) |

Every relative link in these documents is checked by
`evals/docs.test.mjs` in `npm test` and CI — docs cannot silently rot.

## Honest limits

- The Stop hook follows the standard agent Stop-hook protocol (stdin/stdout JSON, block/allow decisions) — tested at the protocol level, not inside a live agent session.
- The lock stops lazy shortcuts. The block counter is floored by the append-only verdict ledger, so deleting or forging the hook state file no longer resets it (`done reset` is the legitimate way to clear counters) — but an agent with full shell access can still delete `.steroids/` wholesale or the lock file itself. That remaining boundary is documented in the tests.
- `DONE_PASS` only proves your checks passed. Weak checks mean a weak guarantee; write checks that execute evidence, not vibes. Trivially-true commands (`true`, bare `echo`) now pass with a visible **weak-check warning** instead of failing silently — strengthen them.
- A fresh install is local-first: `gate`/`status` print a **local** verdict only (the VM verdict was removed 2026-12-14; `gate` does not read the VM cache). The cache (`~/vm-loop-status.json`) is diagnostics for `doctor` and `gate-explain.mjs`; the optional VM refresh (`vm-gate-status.mjs`) is opt-in via `VM_HOST` and fails closed when unreachable (see `INSTALL.md`).

## License

MIT — see [LICENSE](LICENSE).
