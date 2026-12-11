# Resource tiers — what to install for best performance

Steroids AI Harness sizes, measured with `du` / `ps` / `free` on reference
hardware during development. Your numbers vary by quant choice and venv —
measure before you install (`du -sh` on the model dirs). The short version
lives in [`README.md`](../README.md#what-it-takes-space-and-compute); this
page is the detail home.

## Canonical version

| Surface | Value |
| --- | --- |
| Package | `steroids-ai-harness@0.1.3` (see `VERSION` / `package.json`) |
| Runtime | Node ≥22, standard library only, no build step |
| Python | Only for Tier 2+ (Laya/CLM venvs) |

## Total space needed to run (measured `du`)

| Tier | What runs | Disk |
| --- | --- | ---: |
| 1 | Harness alone (gate, doctor, queue, evidence, check) | ~72 MB (code ~4 MB + node_modules 68 MB) |
| 2 | + Laya/Vega router (models ~2.4 GB, venv ~1.4 GB) | ~4.3 GB total |
| 3 | + CLM judge (Qwen3-8B Q8_0 GGUF ~8.2 GB, bf16 encoder ~306 MB, CLM heads ~73 MB) | ~12.8 GB total |
| 4 | + your own app / UI-kit clones, for context | ~17.8 GB total on the reference setup |

Runtime state (ledger, queue files, caches) is tiny — kilobytes to a few
MB of logs. Model weights dominate Tier 2–3; everything else is negligible.

## Compute needed

| Need | Guidance |
| --- | --- |
| CPU | Any modern 4-thread CPU. Reference measurements ran on a 4-thread laptop CPU; CLM ranks in ~17–19 s per candidate there |
| RAM | Vega server RSS ~5 GB; full-stack budget ~12 GB with CLM in-process. 16 GB minimum comfortable, 32 GB recommended with a coding agent resident |
| GPU | **None required.** All local inference is CPU (torch CPU, llama.cpp CPU GGUF). Optional: ≥9 GB VRAM pins the Q8_0 encoder as-is, or ~5 GB with a Q4 quant (not shipped) |
| The agent LLM itself | Cloud API — 0 local GPU, 0 local tokens from Laya |

## Background runners (resident vs on-demand)

| Runner | Resident? | Idle cost | Wakes when |
| --- | --- | ---: | --- |
| Vega/Laya server (`:8766`) | Resident daemon (Tier 2+) | ~5 GB RSS, 1 process | Every `context` pack (advisory routing, 0 tokens) |
| CLM judge (llama.cpp GGUF, in-process) | On-demand | 0 at idle | `clm-rate.mjs` ranking; missing encoder → exit 3, never a fake score |
| REA engines (`rea` CLI) | On-demand | 0 at idle | `run.mjs craft` only; missing REA limits `craft`, never the gate |
| steroids-mcp (memory tools) | Per agent session | ~50 MiB | Memory propose/record/report calls |
| Loop timers (agent-host automations) | Timers, not processes | 0 OS processes | Fire prompts into the main session on a schedule (e.g. queue ticks) |

Stopping any runner degrades advice, never a verdict: gate and contract
checks are deterministic and run with or without every row above.

## Under the hood

1. Agent prompt → `run.mjs context` packs rules, lessons, gate state.
2. Laya/Vega on `127.0.0.1:8766` classifies advisory-only (0 tokens); the
   score gate decides, never the classifier.
3. Agent edits → `check` denylist blocks secret paths (exit 2).
4. `probe`/`compare` decide by numbers (exit codes, pixel diff ≥95).
5. `evidence` Pillow-verifies a real screenshot + sha256.
6. `gate` reads a ≤15 min cache and fails closed; queue tasks pin real
   checks (see [`queue-law.md`](queue-law.md)).
7. SIM ledger: prediction before the attempt (`propose`), outcome after
   (`record`); lessons are mined from past gate failures, not vibes.

## Limits

- The VM gate is opt-in via `VM_HOST`; unset means local-first mode with
  the VM gate disabled by design (see `INSTALL.md`).
- Linux evidence: bare `evidence` uses macOS `screencapture`;
  `evidence --shot <real.png>` works anywhere Pillow can decode the image.
- External credentials (cloud hosts, model APIs) are always
  operator-provided; the harness never invents or stores them in docs.
