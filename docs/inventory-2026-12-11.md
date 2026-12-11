# Harness inventory — 2026-12-11 (today's deployed update)

One canonical version, deployed everywhere, rated by executed checks.

## Canonical version (same everywhere)

| Surface | Value | How verified |
|---|---|---|
| Repo | `~/Projects/steroids-ai-harness` @ `6317914` (docs-only commits may follow) | `git log`, ahead/behind vs origin = 0/0, clean tree |
| Package | `steroids-ai-harness@0.1.3` | `package.json` |
| `~/.steroids/harness` | symlink → repo `harness/` | `readlink -f`; `run.mjs` md5 identical via both paths |
| `~/bin/steroids-queue.mjs`, `~/.local/bin/sim`, `~/clm-rate.mjs` | symlinks → repo | `ls -l` |
| Node / Python | v26.13.1 / system 3.14.10, laya venv python3.11 | `doctor` pass |

Today's update (2026-12-11 commits, already pushed): Vega default System-1
on `:8766` (`30b0022`), advisor timeout 3s→15s (`f049ff6`), CLM-8B judge
with labelled Vega fallback (`83ac609`), agent-visibility room + cursor
tour (`6317914`, `scripts/agent-visibility/`), and the all-docs rebuild
(space/compute tiers now canonical in `README.md` § What it takes).
Nothing newer on origin at audit time; this inventory is the deployed
record of that state.

## Total space needed to run (measured `du`)

| Tier | What runs | Disk |
|---|---|---|
| 1 | Harness alone (gate, doctor, queue, evidence, check) | ~72 MB (code ~4 MB + node_modules 68 MB) |
| 2 | + Laya/Vega router (`~/laya`: models 2.4 GB, venv 1.4 GB, code ~0.4 GB) | ~4.3 GB total |
| 3 | + CLM judge (`~/clm`: Qwen3-8B Q8_0 GGUF 8.2 GB, CLM heads 73 MB, bf16 dir 306 MB) | ~12.8 GB total |
| 4 | + steroids web app (4.6 GB) + ui-libs clones (430 MB), for context | ~17.8 GB total on this machine |

Host disk: 475 GB, 443 GB free. `~/.steroids` state itself is 28 KB
(symlink, never double-counted).

## Compute needed (measured, this machine)

| Need | Reality |
|---|---|
| CPU | 4 threads (Intel i7-7600U, 2C/4T @ 2.8 GHz) — sufficient |
| RAM | 30 GiB total, 14 GiB available measured under full load (2026-12-11 re-check); Vega server RSS ~4.9 GiB (5,116,548 KiB); budget ~12 GB if CLM runs in-process — 16 GB min comfortable, 32 GB recommended |
| GPU | **None required, none present** (no `nvidia-smi`; Intel iGPU only). All local inference is CPU: torch `2.15.0+cpu`, llama.cpp CPU GGUF |
| The agent LLM itself | Cloud API (OpenCode) — 0 local GPU, 0 local tokens from Laya |

Optional GPU note: the Q8_0 GGUF weights are 8.7 GB, so a GPU swap-in
would want ≥9 GB VRAM as-is, or ~5 GB with a Q4 quant (not installed).

## Under the hood

1. Agent prompt → `run.mjs context` packs rules, lessons, gate state.
2. Laya/Vega on `127.0.0.1:8766` classifies advisory-only (0 tokens); the
   score gate decides, never the classifier.
3. Agent edits → `check` denylist blocks secret paths (exit 2).
4. `probe`/`compare` decide by numbers (exit codes, pixel diff ≥95).
5. `evidence` Pillow-verifies a real screenshot + sha256.
6. `gate` reads a ≤15 min cache and fails closed; queue pin is human-TTY only.
7. SIM ledger: prediction before the attempt (`propose`), outcome after
   (`record`); lessons are mined from past gate failures, not vibes.

## Ratings (2026-12-11, evidence in parentheses)

| Component | /10 | Why |
|---|---|---|
| Core gate/doctor/check | 9 | doctor degraded-ready exit 0 (only VM_HOST warn); `npm run ci` exit 0 |
| CLI `run.mjs` (48 files in `harness/`) | 9 | help/context/doctor/lessons all respond; fails closed |
| Queue | 7 | propose/list work; approve is human-TTY by design, so gate stays LOCAL_UNKNOWN until owner pins |
| Laya/Vega router | 8 | health ok on CPU, but RSS ~4.9 GiB is heavy for a classifier |
| CLM-8B judge | 8 | live drift 0.9999 / 0.9909 proven; ~17–19 s per rank on CPU |
| SIM memory | 8 | propose/record live (this audit = A49); backlog of open problems, 3 stale attempts |
| REA craft | 6 | present, not a gate; not exercised in this audit |
| VM gate | 2 | VM_HOST unset → disabled local-first by design; past loop died on auth |
| Evidence screenshots | 5 | `--shot` Pillow path works; bare `evidence` needs macOS screencapture (ENOENT on Linux) |
| Browser agent / compare | — | not rated today (not exercised); parity threshold is ≥95 when used |

## Queue state (2026-12-11, unattended run)

Owner-authorized unattended mode ("do everything without me now"): the TTY
speed bump is bypassed via its built-in `FREEQUEUE_ALLOW_NONTTY=1` hatch,
recorded here and in the ledger. Checks still decide — approvals pin real
`cmd:` checks, the rater executes them, the gate reads the score.

Done (14 measured 2026-12-11, gate-verified where rated): queue-1, queue-2,
queue-5, queue-6, queue-13 (this inventory), queue-14, queue-15, queue-20,
queue-21, queue-22, queue-23, queue-24, queue-25, queue-27. queue-3 stalled
on a defective pin (relative checks execute in `$HOME`, never the repo) and
was replaced by queue-14 with absolute checks; queue-7 has the same defect
and was replaced by queue-15. Stalled: queue-3, queue-16, queue-19.
Still proposed (10) — real future work, not yet done: queue-4 (external VM
hunt, separate silent loop, never paid), queue-7…12, queue-17, queue-18,
queue-26 (radix upgrade).

## Open items the loop cannot close alone

1. VM: set VM_HOST (or accept permanent local-first mode).
2. Linux evidence: a screencapture-equivalent would remove the `--shot` step.
3. External auth (e.g. OCI session login) — always owner-only, by necessity.
