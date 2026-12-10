# Installation notes (macOS arm64, 4 Dec 2026)

The published repo is a **partial snapshot**: it imports several modules that
live on the original author's `$HOME` but were not committed. This install
reconstructs those modules locally and links the expected `$HOME` paths here.

## What was installed

**External tools**
- Node.js v24.22.0 (already on the machine)
- `rea-agents@6.5.0` (npm global) → `~/.local/bin/rea` — REA for `craft`
- Python 3.9 + Pillow 11.3.0 (`python3 -m pip install --user Pillow`) — image decoding/parity
- Python 3.11 via `uv` → `~/laya/.venv` — runs the real Laya decision model
- GitHub CLI v2.106.1 → `~/.opencode/bin/gh`
- REA analysis engines (see `rea doctor`):
  - Temurin JDK 21.0.13.1 → `~/.local/lib/rea/jdk-21.0.13.1+2/Contents/Home` (`JAVA_HOME`)
  - Ghidra 12.1.4 → `~/.local/lib/rea/ghidra_12.1.4_PUBLIC` (`GHIDRA_INSTALL_DIR`); native decompiler built for arm64 from bundled source
  - Hopper → `~/Applications/Hopper Disassembler.app` (`HOPPER_LAUNCHER_PATH`)
  - JADX headless MCP 0.7.1 JAR → `~/.local/lib/rea/jadx-headless-mcp-0.7.1-all.jar` (`REA_JADX_MCP_JAR`, SHA-256 verified)
  - IDA: **not installed** — needs a licensed IDA + upstream MCP; template at `~/.local/lib/rea/ida-mcp.example.json` (`REA_IDA_MCP_CONFIG`)

`JAVA_HOME`, `GHIDRA_INSTALL_DIR`, `REA_JADX_MCP_JAR` are exported in `~/.zshrc` and in the REA MCP `environment` block of `~/.config/opencode/opencode.json`.

`rea doctor` result: `healthy: true`, `environment_healthy: true`; ghidra/jadx/hopper available; IDA unavailable by design (no license/target).

**Reconstructed modules (new files in this repo)**
| File | Role |
|---|---|
| `evals/harness-score.mjs` | task state, fingerprints, TAP parse, ledger — shared core |
| `laya-rate.mjs` | deterministic rater; writes ledger, updates task score, exits 2 below gate |
| `laya-server.mjs` | launcher for the **real** Laya server at `127.0.0.1:8766` (`/health`, `/v1/systemone`) — Jev-compatible wire protocol, backed by the open-source Laya model in `~/laya`; same `LOCAL_JEV_PORT` variable |
| `sim-ledger.mjs` | CRSI-style SIM ledger CLI (`init/note/inbox/promote/propose/record/report/audit`) |
| `harness-shot.mjs` | real macOS screenshots (`screencapture`) + Pillow resize |
| `visual-compare.mjs` | pixel parity score (mean absolute RGB difference via Pillow) |
| `vm-gate-status.mjs` | refreshes `~/vm-loop-status.json` (15-minute fail-closed TTL) |
| `memory-recall.mjs` | offline recall from the harness's own JSONL ledgers |
| `harness/queue-once.mjs` | continuation queue helper used by the OpenCode plugins |
| `run.mjs` | stable installed entrypoint — `node ~/.steroids/harness/run.mjs ...` forwards to `harness/run.mjs` |
| `agents/steroids.md` | the **steroids** primary agent definition for OpenCode |

**Portability patches**
- All imports now resolve inside the repo (`../evals/...`, `../laya-rate.mjs`, etc.).
- Hardcoded `/home/TWIG/...` paths in plugins and state files now use `process.env.HOME` or a repo-relative URL.
- Domain rules updated for this machine (`harness/core/rules-domain.md`).

**Symlinks created**
```
~/.steroids/harness                  -> <repo>/harness
~/bin/steroids-queue.mjs             -> <repo>/bin/steroids-queue.mjs
~/.local/bin/sim                     -> <repo>/sim-ledger.mjs
~/.local/bin/rea                     -> npm global rea
~/.local/share/laya/server-v2.mjs    -> <repo>/laya-server.mjs
~/{laya-rate,harness-shot,visual-compare,vm-gate-status,memory-recall}.mjs -> <repo>/...
```

## Verified commands

```
node harness/run.mjs browser --goal "book a flight" --elements /tmp/elements.json  # Laya picks next action
node harness/run.mjs status                 # one-line state, always 0
node harness/run.mjs context                # rules + Laya + lessons + gate text
node harness/run.mjs check README.md        # ALLOW
node harness/run.mjs check .env             # BLOCKED, exit 2
node harness/run.mjs probe --a "<cmd>" --b "<cmd>"   # numbers decide, exit 3 on tie
node harness/run.mjs pin --session ses_x --task t1 --goal "..." --checks "cmd: true"
node laya-rate.mjs --task t1 --session ses_x --passed 1 --total 1 --json
node vm-gate-status.mjs
node harness/run.mjs gate --session ses_x   # exit 0 when open, 1 when closed
node harness/run.mjs gate --session ses_x   # HARNESS_LOCAL_GATE=1 -> decide on a local verdict when the VM cache is unreachable (default fail-closed; never fakes a VM pass)
node harness/run.mjs evidence --session ses_x --shot <real.png>
node harness/run.mjs compare --session ses_x --target a.png --build b.png --sizes 320x200
node harness/run.mjs craft --target a.png --build b.png --artifact app.js
node ~/bin/steroids-queue.mjs add "goal" --checks "cmd: true"
```

Smoke-tested end to end: gate closed/open transitions, evidence and parity
verdicts, craft with real REA analysis and SIM recording, Laya router responses,
plugin loading, and queue add/list. Test state was removed afterwards.

## Global install (any machine)

```bash
npm link        # creates global commands from package.json's bin entries
steroids done init --goal "checkout works" --check "npm test"
steroids done verify
```

- `steroids` and `steroids-harness` both point at `harness/run.mjs`; Node ≥ 22,
  zero runtime dependencies, so `npm link` is the whole install.
- No contract in a project = the Stop hook is a no-op there. `done init` writes
  one, `done lock` freezes it, `done install` wires it into Claude Code's
  Stop hook, `done loop` drives agents that have no hook system.
- If the shell presets `CLAUDE_PROJECT_DIR`, the CLI honours it over the cwd —
  unset it when working outside that project.

## Real Laya (not the keyword shim)

The harness talks to a Jev-compatible `/v1/systemone` endpoint on port 8766.
That endpoint is served by the upstream **Laya** project, which is a real
open-source decision model — not a text generator and not a keyword heuristic.

```
~/laya/                       git checkout of NandhaKishorM/laya (patched for this host)
~/laya/.venv/                 Python 3.11 + torch + transformers + laya[serve]
~/laya/.hf-cache/             downloaded English checkpoint (~1.6 GB)
~/.local/share/laya/server-v2.mjs -> <repo>/laya-server.mjs  (launcher)
~/.local/state/laya-serve.log      server log
```

Install / restart:

```bash
# if ~/laya/.venv is missing
export PATH="$HOME/.local/bin:$PATH"
uv python install 3.11
cd ~/laya && uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python -e '.[serve]'

# start (the harness also starts it on demand)
node ~/steroids-ai-harness/laya-server.mjs
curl -s http://127.0.0.1:8766/health
```

The launcher pins `LAYA_MODELS=english`, `LAYA_DEFAULT_MODEL=english` and
`LAYA_PRELOAD=1`, so it never tries to fetch the two checkpoints that are not
installed. Startup waits in `laya-core.mjs` and both `laya-advisor.js` copies
were raised to 60 seconds so the model has time to load.

One command installs the real thing on a fresh machine — it clones the upstream repo, runs
its per-OS `setup_laya.sh`, then waits for the model on 8766 (ROADMAP.md §R1):

```bash
./setup-laya-upstream.sh    # env: LAYA_DIR, LAYA_REPO_URL, LOCAL_JEV_PORT
```

### No `~/laya` on this machine? The local stand-in gateway

The wire contracts matter more than where the weights live. `laya-local-gateway.mjs`
serves the SAME two endpoints the harness already talks to, backed by the z-ai
SDK (GLM) instead of the upstream checkpoints — and says so in every response
(`routing.standin: true`, `model: "glm-standin …"`):

```bash
npm run laya    # binds 127.0.0.1:8766 — the real Laya port
```

- Port takeover, not a fight: if the real model is running (`laya-server.mjs`),
  the gateway cannot bind and exits quietly — the real model stays in charge.
- `askLaya` / `askChoice` find it automatically (they already probe 8766). For
  real image captions instead of the Pillow structural fallback, point
  vision-core at it: `export LAYA_VISION_URL=http://127.0.0.1:8766/v1/chat/completions`.
- The z-ai SDK is resolved dynamically and is OPTIONAL: without it the endpoints
  return a structured 503 and the harness falls back exactly as designed
  (Pillow captions, choice-B fallback). Zero new runtime dependencies.
- Confidence from the stand-in is the model's self-report, not calibrated
  logprobs (`confidence_source: "model-self-report"`). Laya stays advisory —
  the task score still comes only from executed checks, never from Laya.
- Tests: `npm run test:laya` — protocol tests always run; the real-model tests
  skip, never fake, when no SDK is present.

## Steroids agent in OpenCode

`agents/steroids.md` is symlinked to `~/.config/opencode/agents/steroids.md`.
OpenCode's agent picker then shows **steroids** as a primary agent, next to
Build and Plan. The agent runs `node ~/.steroids/harness/run.mjs context` at
task start, applies the check/evidence/gate rules, and uses the
`steroids_memory_*` MCP tools for predictions and outcomes.

## Steroids memory as MCP

`steroids-mcp.mjs` is a stdio MCP server over `sim-ledger.mjs`. It is
registered in `~/.config/opencode/opencode.json` under `mcp.steroids`, so
`opencode mcp list` shows `steroids connected` next to `rea`. OpenCode then
exposes `steroids_memory_report`, `steroids_memory_list`,
`steroids_memory_inbox`, `steroids_memory_note`, `steroids_memory_propose`,
`steroids_memory_record` and `steroids_memory_audit` as tools. The server is
part of the Steroids AI Harness; SIM is only the internal ledger it wraps.
No Python or npm dependency — it spawns the same Node CLI as the shell.

## Known limits (honest)

- Laya runs from the real open-source checkpoint (`~/laya`, English model), not
  a keyword shim. It is advisory by design; the task score comes from executed
  checks, never from Laya. Only the English checkpoint is installed; the
  multilingual / typed-decisions checkpoints are not needed for this harness.
- `screencapture` needs macOS **Screen Recording** permission for bare
  `evidence` / URL capture. Pass `--shot <png>` until permission is granted.
- REA native/Ghidra providers may need extra host tooling; JavaScript artifact
  analysis worked in the craft smoke test. `craft` treats REA gaps as warnings.
- The queue's `approve`/`ack` deliberately require an interactive TTY.
- `HARNESS_LOCAL_GATE=1` is opt-in and fail-closed: it only ever *ignores* an unreachable
  VM status cache and decides on the local task/pin/executed-checks/evidence verdict. It
  never fabricates a VM pass, and it stays closed with no valid approved pin.
