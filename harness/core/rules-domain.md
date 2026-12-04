# DOMAIN RULES (editable surface)

Harness² splits the harness into invariant and domain components. `rules-core.mjs`
is the invariant half and is not edited per repo. This file is the domain half:
facts about *this* machine and repo that the invariant rules cannot know.

Rules for editing this file, inherited from the paper: a line belongs here only
if something measured backs it. No aspirations, no restated invariants. Cap it
at ~10 lines — it is injected on every `run.mjs context` call.

- APP: `/home/TWIG/steroids` (pnpm workspace). UI in `packages/ui/src`, dev server `pnpm --filter @steroids/web dev --port 8099 --strictPort`.
- VERIFY UI: Playwright at 390x844 and 1440x900; measure rects before taking the screenshot.
- EVIDENCE: `run.mjs evidence --shot <playwright.png>` — the `--url` capture renders blank on this dev server.
- CHECKS: run from `steroids/` — `npx tsc -p packages/ui/tsconfig.json --noEmit`, `npx oxlint <changed files>`. From `/home/TWIG` both fail (no local node_modules).
- GATE: `run.mjs gate` reads the VM cache; older than 15 min counts as closed, never as a pass.
