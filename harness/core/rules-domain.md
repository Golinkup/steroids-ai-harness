# DOMAIN RULES (editable surface)

Harness² splits the harness into invariant and domain components. `rules-core.mjs`
is the invariant half and is not edited per repo. This file is the domain half:
facts about *this* machine and repo that the invariant rules cannot know.

Rules for editing this file, inherited from the paper: a line belongs here only
if something measured backs it. No aspirations, no restated invariants. Cap it
at ~10 lines — it is injected on every `run.mjs context` call.

- APP: this repo (`steroids-ai-harness`, wherever cloned; Node ESM, stdlib only, no build step). Run from the repo root: `node harness/run.mjs <command>`.
- GATE: `node vm-gate-status.mjs` writes a fresh cache at `~/vm-loop-status.json`; older than 15 min counts as closed, never as a pass.
- EVIDENCE: `node harness/run.mjs evidence --shot <real.png>` (Pillow verifies a real image). Bare `evidence` uses macOS `screencapture`, which needs Screen Recording permission.
- PARITY: `node harness/run.mjs compare --target <url-or-file> --build <url-or-file> --sizes 1440x900`; worst width must clear 95 by default.
- LAYA: local advisory router at `127.0.0.1:8766` (real `laya-serve`, Jev-compatible `/v1/systemone`, running the open-source Laya decision model from `~/laya`). It generates no tokens; its vote is advisory; the score decides.
- REA: `~/.local/bin/rea` (rea-agents 6.5.0) is used only by `run.mjs craft`; missing REA is a limitation, not a gate.
- SIM: `~/.local/bin/sim` (this repo's `sim-ledger.mjs`) records CRSI-style predictions before outcomes.
- CHECKS: `node harness/run.mjs check <path>` exits 2 on secret/credential paths; `node harness/run.mjs probe --a "<cmd>" --b "<cmd>"` decides by numbers.
- VENDOR: before overriding a package surface, grep its dist for every baked value (e.g. border-beam bakes both `border-radius` AND `clip-path: inset(0 round Npx)`) — override all of them or use the package's own option.
