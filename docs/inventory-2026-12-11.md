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
| CPU | 4 threads (Intel i7-7600U, 2C/4T @ 2.8 GHz) — sufficient; load avg ~3.4 under full agent load 2026-12-11 10:58 |
| RAM | 30 GiB total, 14 GiB available measured under full load (2026-12-11 re-check); Vega server RSS ~4.9 GiB; budget ~12 GB if CLM runs in-process — 16 GB min comfortable, 32 GB recommended |
| GPU | **None required, none present** (no `nvidia-smi`; Intel iGPU only). All local inference is CPU: torch `2.15.0+cpu`, llama.cpp CPU GGUF |
| The agent LLM itself | Cloud API (OpenCode) — 0 local GPU, 0 local tokens from Laya |

Optional GPU note: the Q8_0 GGUF weights are 8.7 GB, so a GPU swap-in
would want ≥9 GB VRAM as-is, or ~5 GB with a Q4 quant (not installed).

## Background runners (measured 2026-12-11 10:58 SAST, `ps` RSS + ports)

Rewritten from live process evidence. Canonical tiers live in
`README.md` § What it takes; this roster is the measured snapshot.

| Runner | Resident? | Idle cost | Wakes when |
|---|---|---:|---|
| Vega/Laya `laya.serve` `:8766` (health `ok`, `loaded:["vega"]`, `device:"cpu"`) | Resident daemon | 4,997 MiB RSS, 1 proc | Every `context` pack (advisory, 0 tokens) |
| CLM / llama.cpp GGUF | On-demand, in-process | 0 (no llama proc resident) | `clm-rate.mjs`; ~17–19 s per rank on this CPU |
| REA `rea@6.5.0` (~228 MB disk, `~/.local/bin/rea` symlink) | On-demand CLI | 0 (no `rea` proc resident) | `run.mjs craft` only; missing REA limits craft, never gate |
| OpenCode `serve` + mains | Resident (agent host) | serve 624 MiB; mains 330 + 403 MiB (one main's tree measured 1,104 MiB incl. children) | While agents work; subagents live inside mains |
| `steroids-mcp` | Per session | 53 MiB | Memory-tool calls |
| Visibility stack: preview `:4173`, room `:4175`, clones `:4176` | Resident demo | 21 + 24 + 23 MiB | Owner watching agents (optional, killable) |
| `live-poller.mjs` | Resident (×2 instances seen) | 71 MiB ×2 = 142 MiB | Writes `live-state.json` every few sec; duplicate is harmless but wasteful — kill one |
| `cursor-tour.mjs` | Resident demo | 78 MiB | Sweeps headed-Chrome tabs with agent labels |
| Headed Chrome `:9335` tree (pid 6330) | Resident demo | 14 procs, 2,020 MiB RSS | Visible agent screens; default-profile Chrome (separate tree, 1,900 MiB) is the owner's own browser, not harness compute |
| Loop automations 5m/15m/1h + VM one-shot | Timers in OpenCode, not processes | 0 OS procs | Fire prompts into mains (next: 5m ~11:04 pattern, 15m 11:10, hourly 11:30 at audit time) |
| VM hunt `launch-steroids-ai.sh` bash | Resident opt-in | 4 MiB | External VM gate; `VM_HOST` unset → local-first, disabled by design |
| NIM proxy `:4000` | Optional local | 24 MiB, HTTP 200 on `/` | Claude Code → NVIDIA NIM only; harness never needs it |

Idle-cost bottom line: Vega (~4.9 GiB) is the only model component that
holds RAM at idle. CLM and REA are pay-per-call. The visibility stack
(~2.4 GiB with headed Chrome) is this machine's demo theatre — budgeted
here honestly, required by nothing.

## Under the hood

1. Agent prompt → `run.mjs context` packs rules, lessons, gate state.
2. Laya/Vega on `127.0.0.1:8766` classifies advisory-only (0 tokens); the
   score gate decides, never the classifier.
3. Agent edits → `check` denylist blocks secret paths (exit 2).
4. `probe`/`compare` decide by numbers (exit codes, pixel diff ≥95).
5. `evidence` Pillow-verifies a real screenshot + sha256.
6. `gate` reads a ≤15 min cache and fails closed; queue pin is human-TTY
   by default — under standing owner authorization the built-in
   `FREEQUEUE_ALLOW_NONTTY=1` hatch pins instead (see Queue state below).
   Background runners (§ above) are advisory/on-demand: none of them can
   flip a verdict, and killing any of them degrades advice, never truth.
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
