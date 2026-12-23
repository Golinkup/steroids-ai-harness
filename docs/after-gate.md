# The After-Gate (CLM trajectory verifier)

The Steroids loop has three optional model checkpoints around the deterministic
done-contract:

| Phase | Purpose | Component |
|---|---|---|
| **Before** | Route the task to a plan/context | Vega (local Laya router, advisory) |
| **During** | Route each step / choose next action | Vega (local Laya router, advisory) |
| **After** | Rank candidate trajectories against the state | CLM-8B (`clm-rate.mjs` + `clm-trajectory.py`, advisory) |

**Advisory-only rule.** The executed done-contract is the single source of
truth for "done". CLM ranks free-form trajectory descriptions; it never
approves, flips, or overrides a contract verdict. `afterGate()` always returns
`advisory: true` and echoes the contract verdict unchanged: if the contract
says `DONE_FAIL`, the result stays `DONE_FAIL` no matter what CLM ranks first.
If the CLM files are missing or a backend fails, the result is honestly
`unverifiable` — never a fabricated ranking.

## How "done" is confirmed without CLM (or any extra model)

```bash
node harness/run.mjs done verify
```

That command executes the checks declared in `steroids.contract.json` and
prints the verdict:

- `DONE_PASS` — every executed check passed (exit 0). The only pass.
- `DONE_FAIL` — at least one executed check failed (or was tampered/blocked).
- `DONE_UNVERIFIABLE` — a check could not run (for example no browser); not a pass.

CLM is never the gate. `steroids done verify` works with no CLM files, no
venv, no Vega server, and no network. See [done-badge.md](done-badge.md) for
the executed-evidence and manifest rules.

## Local CLM model files

The CLM After-gate expects these paths (overridable with the env vars shown):

| Piece | Default path | Env override | Expected |
|---|---|---|---|
| Python venv | `~/laya/.venv/bin/python` | `CLM_PYTHON` | interpreter with `clm`, `llama_cpp`, `numpy` |
| CLM heads | `~/clm/CLM_v0.1-8B.pt` | `CLM_CKPT` | present (75,557,149 bytes) |
| GGUF encoder (preferred) | `~/clm/qwen3-8b-gguf/Qwen3-8B-Q8_0.gguf` | `CLM_ENCODER_GGUF` | present and at least 8,709,518,112 bytes |
| bf16 encoder dir (fallback) | `~/clm/qwen3-8b` | `CLM_ENCODER_DIR` | directory exists |

A partial or truncated GGUF (smaller than 8,709,518,112 bytes) counts as
missing, never as available. The GGUF path is preferred; the bf16 directory
satisfies the encoder requirement when the GGUF is absent.

## Commands and modes

`clm-rate.mjs` wraps `clm-trajectory.py` (the real CLM heads + Qwen3-8B
encoder). Existing invocation:

```bash
node clm-rate.mjs \
  --state "Which planet is known as the Red Planet?" \
  --candidate "Mars is known as the Red Planet" \
  --candidate "Venus is Earth's twin planet"
```

Modes and flags:

- `--status` — print JSON availability
  (`available`, `backend`, `reason`, `gguf`, `ckpt`, `python`) using pure
  file/venv checks. Does **not** load the model. Exit `0` if available,
  `3` if not.
- `--backend clm|vega|auto` — `clm` forces the CLM verifier; `vega` forces
  the local Laya router on `LOCAL_JEV_PORT` (default 8766); `auto` (default)
  uses CLM when its encoder is present, else falls back to Vega.
- `--fake-embedder` — wiring tests only; uses a deterministic bag-of-words
  embedder and ranks through the real CLM heads. Its rankings mean nothing.
- `--after <verify.json>` — attach an advisory ranking to an executed
  contract verdict file (for example output of
  `node harness/run.mjs done verify --json`). Prints JSON with
  `advisory: true`, the untouched `contractVerdict`, and either `ranking` or
  `unverifiable`. Exit `0` when a ranking was produced, `3` when
  unverifiable. A `DONE_FAIL` contract stays `DONE_FAIL`.
- `--state` / `--state-file`, `--candidate` / `--candidates`, `--ckpt`,
  `--encoder-dir`, `--encoder-gguf`, `--timeout` — unchanged inputs.

Exit codes (both `clm-rate.mjs` and the ranking helpers):

- `0` — ranked.
- `3` — unverifiable (missing files/package, backend unreachable, invalid
  input, or timeout). Never a fake ranking.

## Module API and doctor

`harness/core/after-gate.mjs` exports:

- `clmAvailability({ env, home })` — pure availability object
  `{ available, backend, reason, gguf, ckpt, python }` (plus encoder fields).
- `rankTrajectories({ state, candidates, backend, env, timeoutMs, fakeEmbedder })`
  — invokes `clm-rate.mjs` and returns `{ model, embedder, ranked }` or
  `{ error: "unverifiable", reason }`.
- `afterGate({ state, candidates, contractResult, ... })` — returns
  `{ advisory: true, contractVerdict, ranking | unverifiable, note }` and
  never mutates or overrides `contractResult.verdict`.

`node harness/run.mjs doctor --json` includes a `clm` field with the
availability result and a `clm` check line in the text report. Doctor only
checks file/venv presence; it never loads the model.

Tests live in `evals/clm-trajectory.test.mjs` and
`evals/clm-after.test.mjs`; the live real-model test skips cleanly when the
venv, checkpoint, or GGUF encoder is absent.
