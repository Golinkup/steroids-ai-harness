# Installation

## Quick start (any machine)

Prerequisites: Node ≥ 22. No other runtime dependencies — `npm install`
is only needed for the test/lint dev tooling, never to run the harness.

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node examples/early-exit/demo.mjs     # 30-second proof: expect PASS scene summary, exit 0
node harness/run.mjs doctor           # exit 0 only when this machine is ready
```

Then put a contract on your project — from the clone, or globally after
[Global install](#global-install-any-machine):

```bash
cd your-project
node /path/to/steroids-ai-harness/harness/run.mjs done init --goal "checkout works" --lock
node /path/to/steroids-ai-harness/harness/run.mjs done install   # agent Stop hook
node /path/to/steroids-ai-harness/harness/run.mjs done verify    # DONE_PASS only when checks pass
```

No contract in a project = the hook does nothing there. Optional pieces
have their own documented homes: real Laya upstream and the local
stand-in gateway below, the VM gate via `VM_HOST` (see
[docs/learn.md](docs/learn.md) → Gate), and web checks via a one-time
Playwright install (see [docs/guides.md](docs/guides.md)).

## Machine notes (historical local setups)

Everything below is a dated record of specific local installs (macOS
arm64, 4 Dec 2026; Linux x86_64 rebuild, 10 Dec 2026), kept because it
documents real reconstruction steps — not as universal instructions.
In Dec 2026 the author's snapshot initially imported modules from their
`$HOME` that were not yet committed; those were reconstructed locally
and linked here. The published repo no longer needs that: CI clones it
fresh on Ubuntu and runs the full suite (see
`.github/workflows/harness.yml`).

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
| `laya-rate.mjs` | deterministic TAP rater (mechanism — rating AUTHORITY is the executed checks + gate; decisions route via `vega`); writes ledger, updates task score, exits 2 below gate |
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
- Hardcoded absolute user-home paths in plugins and state files now use `process.env.HOME` or a repo-relative URL.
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
node ~/bin/steroids-queue.mjs repin <id> --goal "new goal" --checks "cmd: true"   # HUMAN re-pin: replaces goal/checks, recomputes the fingerprint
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
  one, `done lock` freezes it, `done install` wires in the
  agent Stop hook, `done loop` drives agents that have no hook system.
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

The launcher pins `LAYA_PRELOAD=1`. Since 2026-12-11 it defaults to the
**Vega** engine (`LAYA_VEGA_DEFAULT=1`, `LAYA_MODELS=vega`): all text routes
to vegaml's engine inside the laya package instead of the classic encoder
checkpoints. Set `LAYA_VEGA_DEFAULT=0` for the old behaviour
(`LAYA_MODELS=english`, `LAYA_DEFAULT_MODEL=english`, local checkpoint in
`~/laya/models`); harness clients still request `model: "vega"` per call and
reject route-less classic decision answers (deterministic fallback covers them).
Startup waits in `laya-core.mjs` and both `laya-advisor.js` copies were raised
to 60 seconds so the model has time to load.

### System-1 stack: Vega (Before/During) + CLM-8B (After)

```bash
./setup-system1.sh          # Vega weights + CLM heads + Qwen3-8B encoder + pip pkgs (idempotent, resumable)
./scripts/system1-up.sh     # restart :8766 on Vega + /v1/systemone smoke test
node clm-rate.mjs --state "..." --candidate "..." --candidate "..."   # CLM trajectory ranking (advisory)
```

- CLM heads (`Contrastive-LM/CLM-v0.1-8B`, Apache-2.0) land in `~/clm/`.
  The heads are encoder-locked to 4096-dim Qwen3-8B embeddings
  (state_head input is 1536×4096), so the encoder is `Qwen3-8B-Q8_0.gguf`
  (8.7GB quantized, `~/clm/qwen3-8b-gguf/`) served by llama.cpp on CPU —
  chosen over the 16GB bf16 download by Laya vote; quantization drift must
  be sanity-checked on known rankings before trusting it. Env overrides:
  `CLM_CKPT`, `CLM_ENCODER_GGUF`, `CLM_ENCODER_DIR` (bf16 fallback),
  `CLM_PYTHON` (defaults to the laya venv).
- No GPU? `clm-trajectory.py` embeds on CPU (GGUF/llama.cpp preferred, bf16
  transformers fallback, same last-token pooling) — slower, same vectors.
  Without the encoder it exits 3 *unverifiable*, never a fake ranking. The
  done-contract stays the stop/continue ground truth either way.
- Space/compute for this stack: Tier 3 (Vega + CLM) totals ~12.8 GB disk
  and ~12 GB RAM budget; GPU none required. Canonical tiers live in
  [`README.md`](README.md#what-it-takes-space-and-compute) — measure yours
  with `du -sh` on the model dirs before running setup.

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
npm run laya    # binds 127.0.0.1:8767 by default (LAYA_GATEWAY_PORT)
```

- Separate port, no shadowing: the stand-in defaults to **8767** (`LAYA_GATEWAY_PORT`)
  so it never shadows the real Vega/Laya server on `:8766`. Only set
  `LAYA_GATEWAY_PORT=8766` if you intend to replace the real server; if that
  port is already owned by `laya-server.mjs`, the gateway cannot bind and exits
  quietly — the real server stays in charge.
- Point clients at it explicitly: `askLaya` / `askChoice` probe `LOCAL_JEV_PORT`
  (default `8766`), so run them with `LOCAL_JEV_PORT=8767` when using the
  stand-in. For real image captions instead of the Pillow structural fallback,
  point vision-core at it: `export LAYA_VISION_URL=http://127.0.0.1:8767/v1/chat/completions`.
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
- The queue's `approve`/`ack`/`repin` deliberately require an interactive TTY.
- `HARNESS_LOCAL_GATE=1` is opt-in and fail-closed: it only ever *ignores* an unreachable
  VM status cache and decides on the local task/pin/executed-checks/evidence verdict. It
  never fabricates a VM pass, and it stays closed with no valid approved pin.

## Rebuild on this machine (Omarchy/Linux x86_64, 10 Dec 2026)

Rebuilt end-to-end from the Z.ai session "Clone steroids-Ai-harness"
(`https://chat.z.ai/s/dd59e3e6-b6c5-4755-883b-4a51bee5cfc3`; clone kept at
`~/Projects/steroids-zai-chat-clone/`) onto upstream `ff5e7d2`. The v0.1.0 patch/zip
uploads in that chat are owner-only (401 to guests), so the work was rebuilt by
replaying the session's tool calls (done-layer Reads seeded the patch files) and
re-running the queue live. Verified on this machine:

- `node --test "evals/*.test.mjs"` — 159 tests: 155 pass, 4 skipped (z-ai-SDK-only
  gateway tests skip, never fake), 0 fail. `npm run lint` — 0 warnings, 0 errors.
- `node examples/early-exit/demo.mjs` — PASS, all four scenes (incl. the http-check
  Scene 4). `node examples/targets/demo.mjs` — `TARGETS-OK` (node-app + python-app).
- Live queue loop: claim-only agent → verifier FAIL → parked → `--requeue` → working
  agent → verifier PASS → shipped `harness/done/explain.mjs` → runner commit → board
  `QUEUE EMPTY`. Tasks 01/03/04/05/99 archived via `--verify-only` with real verdicts;
  02 archived by hand with a logged human-override (its evolved document no longer
  matches the original task contract — see `scripts/queue/log.jsonl`).

Toolchain on this host (nothing installed system-wide):

- Node 26 (system) + npm 11.21.3 unpacked to `~/.local/lib/npm` (`~/.local/bin/npm`,
  `npx` symlinks) — the distro node package ships no npm. `npm install` in the repo
  (lockfile intentionally not committed), Playwright via `npm i --no-save playwright`
  + `npx playwright install chromium` (headless shell in `~/.cache/ms-playwright`).
- Python: system 3.14 for harness helpers; Pillow 13 via
  `uv pip install --target ~/.local/lib/python3.14/site-packages Pillow`, exposed via
  `PYTHONPATH` in `~/.bashrc` and `~/.config/uwsm/env.d/steroids-pythonpath.conf`.
- Laya: `uv python install 3.11` + `uv venv --python 3.11 ~/laya/.venv`, then
  `./setup-laya-upstream.sh` (uv venvs have no pip — install it first with
  `uv pip install --python .venv/bin/python pip`). Gotcha found on this host: the
  server's preload re-downloads 842 MB from the Hub into an empty HF cache instead
  of using the weights `setup_laya.sh` already placed in `~/laya/models/` —
  `laya-server.mjs` now re-points `english` at the local directory via
  `LAYA_EXTRA_MODELS` when it exists. Verified end-to-end: `/health` →
  `{"status":"ok","loaded":["english"],"device":"cpu"}`,
  `run.mjs context --text "book a flight to Berlin"` → real LAYA ADVISORY +
  SKILL ROUTE scores, `doctor` → `laya: pass`. (The typed-decisions checkpoint
  is fetched separately by `verify/checkpoints.py --fetch`; the harness pins
  English only and does not need it.)
- REA engines: CLI `rea-agents@6.5.0` (`npm i -g --prefix ~/.local`), Temurin JDK
  21.0.13.1 + Ghidra 12.1.4 under `~/.local/lib/rea/` (the Adoptium binary API
  returned a 404 stub — use the `adoptium/temurin21-binaries` GitHub release asset),
  `JAVA_HOME`/`GHIDRA_INSTALL_DIR` in `~/.config/uwsm/env.d/rea.conf` + `~/.bashrc`.
  Hopper is macOS-only and IDA needs a license: both stay unavailable by design.
  Verified: `rea doctor` reports ghidra (incl. native decompiler — the shipped
  `decompile` binary needs `chmod +x`) and jadx healthy; the JADX bridge jar is
  REA's pinned `jadx-headless-mcp-0.8.0-all.jar` from
  `1013503897/jadx-headless-mcp` releases (`REA_JADX_MCP_JAR`).

Local links created (same layout as the macOS notes above, Linux paths):

```
~/.steroids/harness                  -> <repo>/harness
~/bin/steroids-queue.mjs             -> <repo>/bin/steroids-queue.mjs
~/.local/bin/sim                     -> <repo>/sim-ledger.mjs
~/.local/bin/rea                     -> ../lib/node_modules/rea-agents (npm global)
~/.local/bin/steroids                -> wrapper: node ~/Projects/steroids-ai-harness/harness/run.mjs
~/.local/share/laya/server-v2.mjs    -> <repo>/laya-server.mjs
~/{laya-rate,harness-shot,visual-compare,vm-gate-status,memory-recall}.mjs -> <repo>/...
~/.config/opencode/agents/steroids.md -> <repo>/agents/steroids.md
```

OpenCode on this machine is V2: the MCP server is registered with
`opencode mcp add steroids --global -- node ~/Projects/steroids-ai-harness/steroids-mcp.mjs`
(shape: `mcp.servers.steroids`, type `local`). Pushing this repo over HTTPS needs
the `workflow` scope (`gh auth refresh -h github.com -s workflow`) because CI
workflow files are part of the history.
