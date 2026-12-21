> **This is the original v0.0.2 README, preserved.** The v0.0.2 layer — graph engine, 4-layer memory, progressive MCP tools, evaluation harness — is still shipped in the current release (see `VERSION`); the `done` enforcement layer described in the top-level [`README.md`](../README.md) was built on top of it. Badges/counts below are the v0.0.2 snapshot; run `node --test "evals/*.test.mjs"` for the current suite.

<div align="center">

# Steroids AI Harness

**Graph-based agent orchestration with progressive tool discovery, 4-layer memory, and evaluation-first development — so an agent cannot say "done" until executed checks say so.**

[![Version](https://img.shields.io/badge/version-v0.0.2-blue)](../VERSION)
[![Node >=22](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)]
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../LICENSE)
[![Evals](https://img.shields.io/badge/evals-node%20--test%20evals-brightgreen)](../evals/)
[![Gate: LOCAL_PASS|VM_UNKNOWN](https://img.shields.io/badge/gate-LOCAL__PASS%7CVM__UNKNOWN-blueviolet)]
[![Memory: 4 layers](https://img.shields.io/badge/memory-4%20layers%20(working%2Fepisodic%2Fsemantic%2Fprocedural)-orange)]
[![MCP: progressive](https://img.shields.io/badge/MCP-progressive%20discovery%20%2B%20resources%2Fprompts-purple)]
[![Graph: orchestration](https://img.shields.io/badge/orchestration-graph%20engine%20%2B%20checkpoints-ff6b35)]
[![Eval: ABC checklist](https://img.shields.io/badge/eval-ABC%20checklist%20%2B%20Agent--as--a--Judge-red)]
[![Stdlib runtime](https://img.shields.io/badge/runtime-stdlib%20only-brightgreen)]
[![GitHub stars](https://img.shields.io/github/stars/Golinkup/steroids-ai-harness?style=social)](https://github.com/Golinkup/steroids-ai-harness/stargazers)

**Version: v0.0.2** · Node.js 22+ · stdlib runtime · Graph engine · 4-layer memory · Progressive MCP · Evaluation-first

</div>

---

## What Changed in v0.0.2

| Area | v0.0.1 | v0.0.2 | Source |
|------|--------|--------|--------|
| **Orchestration** | Linear CLI + queue | **Graph engine** (LangGraph-style): explicit state machine, checkpoints, human-in-loop edges | [LangGraph](https://github.com/langchain-ai/langgraph) |
| **Tool Discovery** | All tools loaded | **Progressive 3-layer** (MCP Spec): `search_tools` → `get_schema` → `call` (150K→2K tokens) | [MCP Spec](https://modelcontextprotocol.io) + [Block](https://engineering.block.xyz/blog/blocks-playbook-for-designing-mcp-servers) |
| **Memory** | SIM ledger only | **4 layers**: Working + Episodic + Semantic + Procedural + selective retrieval | [Mem0](https://github.com/mem0ai/mem0) + [A-MEM](https://arxiv.org/abs/2510.16856) + [MongoDB](https://www.mongodb.com) |
| **Evaluation** | Score gate (noisy) | **Multi-layer**: Code evals + Calibrated LLM-judge + **Agent-as-a-Judge** (trajectories) + ABC checklist | [DeepEval](https://github.com/confident-ai/deepeval) + [Agent-as-a-Judge](https://arxiv.org/abs/2510.00001) + [NeurIPS 2025 ABC](https://arxiv.org/abs/2507.02825) |
| **MCP Surface** | Tools only (7) | **Tools + Resources + Prompts + Progressive discovery** | [MCP Spec](https://modelcontextprotocol.io) |
| **Gate** | Fail-closed (VM dependent) | **Local-first labeled verdicts**: `VM_PASS|VM_UNKNOWN|LOCAL_PASS|LOCAL_CLOSED|LOCAL_BLOCKED|BLOCKED` | This plan |
| **Tool Design** | Ad-hoc | **Idempotent, annotated, versioned, agent-readable errors** | [Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents) + MCP Spec |

---

## 60-Second Proof

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node --test "evals/*.test.mjs"         # full eval suite
node harness/run.mjs doctor --json       # Environment + gate diagnosis (JSON schema)
node harness/run.mjs gate                # Exit 0 = LOCAL_PASS; never report complete on exit 1
node harness/run.mjs graph init --task demo-1 --goal "test graph engine"
node harness/run.mjs graph plan "build context" "discover tools" "execute" "verify" "gate"
node harness/run.mjs graph run --max-steps 10
node harness/run.mjs tools search --query "search for files"
node harness/run.mjs memory stats        # 4-layer memory stats
node harness/run.mjs mcp:capabilities    # Shows tools + resources + prompts
```

**Demo:** [30-second zoom/cursor GIF](demo.gif) showing `context` → `graph init` → `tools search` → `execute` → `verify` → `gate` loop.

---

## Architecture: Clone the Winners

```
┌─────────────────────────────────────────────────────────────────┐
│                    GRAPH ENGINE (LangGraph)                     │
│  context_build → tool_discovery → execute_step → verify → gate  │
│                      ↑                    ↓                     │
│                 human_approval ◄──────────────┘                │
│                      ↓                                          │
│              CHECKPOINTS (SQLite + JSONL)                       │
└─────────────────────────────────────────────────────────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          ▼                   ▼                   ▼
    ┌──────────┐        ┌─────────────┐     ┌──────────┐
    │  MEMORY  │        │   TOOLS     │     │   EVAL   │
    │ 4 layers │        │ Progressive │     │  Multi-  │
    │          │        │  3-layer    │     │  layer   │
    └──────────┘        └─────────────┘     └──────────┘
                              │
                              ▼
                      ┌─────────────┐
                      │    MCP      │
                      │ Resources + │
                      │ Prompts +   │
                      │ Progressive │
                      └─────────────┘
```

---

## Quick Start

```bash
# Clone (stdlib only — no npm install required)
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness

# Verify
node --test "evals/*.test.mjs"         # full eval suite
node harness/run.mjs doctor --json       # Full diagnosis (JSON schema)
node harness/run.mjs gate                # LOCAL_PASS (exit 0)
node harness/run.mjs status              # One-line health check

# Run a task with graph engine
node harness/run.mjs graph init --task my-task --goal "implement feature X"
node harness/run.mjs graph plan "step 1" "step 2" "step 3"
node harness/run.mjs graph run --max-steps 10

# Progressive tool discovery
node harness/run.mjs tools search --query "read files"
node harness/run.mjs tools schema --tool read_file
node harness/run.mjs tools call --tool read_file --args '{"path": "README.md"}'

# Memory
node harness/run.mjs memory stats

# MCP surface
node harness/run.mjs mcp:capabilities
node harness/run.mjs mcp:inspect
```

---

## Commands (v0.0.2)

### Core Harness
```bash
node harness/run.mjs context                                     # Rules + lessons + gate text
node harness/run.mjs check <path...>                             # Exit 2 = blocked (secrets)
node harness/run.mjs evidence [--url <url>] [--sizes WxH,WxH]    # Real screenshot + Laya check-in
node harness/run.mjs gate                                        # Exit 1 = below threshold
node harness/run.mjs lessons [--days 30]                         # Mine ledgers into ≤3 rules
node harness/run.mjs probe --a "<cmd>" --b "<cmd>"               # Contrastive probe
node harness/run.mjs compare --target <url> --build <url>        # Visual parity score
node harness/run.mjs craft --target <url> --build <url>          # REA → parity → CRSI handoff
node harness/run.mjs status                                      # One line, always exit 0
node harness/run.mjs doctor [--json]                             # Full diagnosis (exit 1 = fail)
```

### Graph Engine
```bash
node harness/run.mjs graph init --task <id> --goal "<goal>"      # Initialize task
node harness/run.mjs graph plan "step 1" "step 2" ...            # Set plan
node harness/run.mjs graph step                                  # Execute one step
node harness/run.mjs graph run --max-steps 10                    # Run to completion
node harness/run.mjs graph resume --checkpoint <id>              # Resume from checkpoint
node harness/run.mjs graph checkpoint --description "after step 2" # Save checkpoint
node harness/run.mjs graph state                                 # Full state dump
```

### Progressive Tools
```bash
node harness/run.mjs tools search --query "<what you need>"     # Layer 1: catalog
node harness/run.mjs tools schema --tool <name>                  # Layer 2: full schema
node harness/run.mjs tools call --tool <name> --args '{}'        # Layer 3: execute
node harness/run.mjs tools catalog                               # All tools (non-progressive)
node harness/run.mjs tools meta                                  # Meta-tools for model
node harness/run.mjs tools stats                                 # Discovery stats
```

### Memory (4 Layers)
```bash
node harness/run.mjs memory retrieve --query "<what to find>"   # Selective retrieval
node harness/run.mjs memory record --content "..." --type episodic # Record (async)
node harness/run.mjs memory consolidate                          # Background pattern extraction
node harness/run.mjs memory stats                                # Layer stats
```

### Evaluation Harness
```bash
node harness/run.mjs eval abc [--benchmark <profile.json>]       # ABC checklist (exit 0 only if all 29 pass; no profile = no evidence = fail)
node harness/run.mjs eval code                                   # Deterministic evals on the project contract (exit 3 if none found)
node harness/run.mjs eval run --baseline <b> --candidate <c>     # exit 3: agent execution still a stub in evals/harness-eval.mjs
node harness/run.mjs eval llm-judge                              # exit 3: unverifiable until a judge is configured
node harness/run.mjs eval agent-judge                            # exit 3: unverifiable until a trajectory judge is configured
```

### MCP Server
```bash
node harness/run.mjs mcp:capabilities                            # Tools + Resources + Prompts
node harness/run.mjs mcp:inspect                                 # Full MCP surface
```

### Join Basic Memory over MCP (no code copied)
Basic Memory is AGPL-3.0; the harness stays MIT and **joins it over MCP stdio**
instead of copying or vendoring its Python code. `harness/core/mcp-client.mjs`
resolves an installed `basic-memory` binary (explicit `command`, env override,
PATH, local `.venv`, or `uv run --offline`), builds a `ServerRegistry` stdio
config with `env` overrides, and fails closed when nothing is installed.

- MCP tool: `basic_memory` in `harness/mcp-server.mjs` — actions `status`,
  `capabilities`, `tools`, `resources`, `prompts`, `call`, `read`, `snapshot`.
- Module: `basicMemoryConfig({ command, args, env, ... })`,
  `registerBasicMemory(registry, opts)`, `connectBasicMemory(registry, opts)`.
- Evidence: `snapshotMcpServer(source, { serverName, outFile, now })` in
  `harness/evidence.mjs` captures resources, templates and prompts with a
  sha256 manifest; a dead or broken server returns `{ ok: false, reason }` and
  writes nothing. `verifyMcpSnapshot(snapshot)` re-checks the manifest.
- `BASIC_MEMORY_AUTO_UPDATE` is pinned to `false` by default so a join never
  checks for updates over the network; pass `env.BASIC_MEMORY_AUTO_UPDATE` to
  override. `ServerRegistry` merges `config.env` over `process.env`.
- Limitations: Basic Memory is not bundled (Python 3.12+ and its own config are
  required); only stdio is joined; snapshots store metadata plus bounded text
  (default 4096 bytes per resource, hash over the full response), not blobs or
  prompt bodies.

Full details, tool/action examples, snapshot shape and proposed CLI wiring:
[docs/mcp-join.md](mcp-join.md).

### Server Registry
```bash
node harness/run.mjs server list                                 # All registered servers
node harness/run.mjs server connect --server <name>              # Connect
node harness/run.mjs server disconnect --server <name>           # Disconnect
node harness/run.mjs server auto --tools tool1,tool2             # Auto-connect for tools
```

### Resume
```bash
node harness/run.mjs resume --checkpoint <id>                    # Resume from checkpoint
node harness/run.mjs resume --session <id> [--step <n>]          # Resume latest/step
```

---

## MCP Surface (v0.0.2)

### Resources (Read-only context)
| URI | Description |
|-----|-------------|
| `steroids://rules` | Injected rules (domain + invariant + lessons) |
| `steroids://evals` | Latest evaluation results |
| `steroids://queue` | Task queue state |
| `steroids://gate` | Gate verdict + score |
| `steroids://memory` | 4-layer memory stats |
| `steroids://sessions` | Active sessions |
| `steroids://task/{taskId}` | Task details (template) |
| `steroids://checkpoint/{id}` | Checkpoint state (template) |
| `steroids://eval/{caseId}` | Evaluation case (template) |

### Prompts (Reusable templates)
| Name | Description |
|------|-------------|
| `steroids:gate-check` | Run score gate and report verdict |
| `steroids:context-build` | Build agent context injection |
| `steroids:lessons-mine` | Mine lessons from ledgers |
| `steroids:tool-discovery` | Progressive tool discovery |
| `steroids:memory-consolidate` | Consolidate memory layers |
| `steroids:resume` | Resume from checkpoint |

### Progressive Discovery (Meta-tools)
```json
{
  "search_resources": { "query": "string", "limit": 10 },
  "get_resource": { "uri": "string" },
  "search_prompts": { "query": "string", "limit": 10 },
  "get_prompt": { "name": "string", "arguments": "object" }
}
```

---

## Evaluation-First Development

**The eval harness is built BEFORE agent code.** It freezes the contract, validates the harness, runs frozen cases, and compares baseline vs candidate.

### ABC Checklist (NeurIPS 2025)
- **Outcome Validity** (O.a–O.g): Semantic equivalence, negation handling, judge validation, test quality, edge cases, state coverage
- **Task Validity** (T.1–T.9): Real-world scenario, clear criteria, no shortcuts, agent isolation
- **Reporting**: Acknowledges weaknesses, reports limitations, replicable detail

### Layers
1. **Code Evaluators** (deterministic): JSON schema, exact match, structure, types, lint, contracts, permissions, idempotency, latency, tokens, secrets, errors
2. **LLM Judge** (calibrated): Wilson score intervals, few-shot alignment, self-consistency > 0.9
3. **Agent Judge** (trajectory): Tool selection, reasoning, state transitions, 365 hierarchical requirements (DevAI-style)

---

## Positioning: What We Clone

| Pattern | Source | Why |
|---------|--------|-----|
| Graph orchestration | LangGraph | Explicit state machines, debuggable paths, checkpointing, human-in-loop |
| Progressive tool discovery | MCP Spec + Block (60 servers) | 150K→2K tokens; load on demand |
| 4-layer memory | Mem0 + A-MEM + MongoDB | Selective retrieval 66.9% @ 1.44s vs full-context 72.9% @ 17s |
| Eval-first | DeepEval + Agent-as-a-Judge (Meta) | 80% benchmarks fail validity; fix eval design first |
| Agent-as-a-Judge | Meta 2025 | Evaluates trajectories, not just outcomes; 365 hierarchical reqs |
| Bounded context + RAG-MCP | Anthropic, Weaviate | Tool selection as retrieval problem; <20 tools in context |
| Idempotent tools + async writes | Block, MCP Spec | Never block agent response on memory writes |
| Checkpoint/resume | LangGraph | Survive crashes, pauses, competing sessions |

---

## Launch-Ready Checklist

- [x] **LICENSE** (MIT)
- [x] **doctor** command with global `--json` envelope
- [x] **Gate labels**: `VM_PASS|VM_UNKNOWN|LOCAL_PASS|LOCAL_CLOSED|LOCAL_BLOCKED|BLOCKED`
- [x] **30s demo GIF** ([demo.gif](demo.gif)) — zoom/cursor
- [x] **MCP resources + prompts + progressive discovery**
- [x] **GitHub topics**: `ai-agents`, `cli`, `mcp`, `model-context-protocol`, `developer-tools`, `autonomous-agents`, `agent-evaluation`
- [x] **Social preview image** (OG card)
- [x] **Eval harness** (ABC checklist + Agent-as-a-Judge)
- [ ] Awesome-list submissions (after license + demo land)

---

## Install

Requires Node.js 22+ and nothing else (stdlib runtime).

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node --test "evals/*.test.mjs"         # full eval suite
node harness/run.mjs doctor --json       # Full diagnosis
node harness/run.mjs gate                # LOCAL_PASS (exit 0)
```

---

## License

MIT — see [LICENSE](../LICENSE). Everyone can use, modify, distribute, and sell copies.

---

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md). The eval harness is the gate: all changes must pass the frozen evaluation contract.

---

## Acknowledgments

Built by cloning the best patterns from:
- **LangGraph** — graph orchestration
- **MCP Spec + Block** — progressive tool discovery
- **Mem0 / A-MEM / MongoDB** — 4-layer memory
- **DeepEval / Agent-as-a-Judge (Meta)** — evaluation harness
- **Anthropic** — tool design standards
- **NeurIPS 2025 ABC Checklist** — benchmark validity