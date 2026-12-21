# Skills shortlist

Status: A16. These are in-repo skills adapted for the Steroids harness. They
are concept adaptations, not copies: each body was written against this repo's
commands, evidence rules, and file layout. Source repositories were read only
to choose the concepts.

See [skills-authoring.md](skills-authoring.md) for the format and the
import/export API.

## Adopted skills

| Skill | Concept kept | Source | License |
|---|---|---|---|
| `eval-harness` | Capability and regression evals, pass@k vs pass^k reliability | `~/skills-library/ECC/skills/eval-harness/SKILL.md` | MIT |
| `agent-eval` | Pinned tasks, isolated runs, pass rate + cost + time + consistency | `~/skills-library/ECC/skills/agent-eval/SKILL.md` | MIT |
| `unified-memory` | Durable recall before writing, one-fact notes, explicit handoffs | `~/skills-library/ECC/skills/unified-memory/SKILL.md` | MIT |
| `verification-loop` | Ordered build/lint/test/contract/diff phases before a done claim | `~/skills-library/ECC/skills/verification-loop/SKILL.md`; `~/skills-library/superpowers/skills/verification-before-completion/SKILL.md` | MIT |
| `skill-scout` | Search local roots first, vet licenses, attribute before adapting | `~/skills-library/ECC/skills/skill-scout/SKILL.md`; `~/skills-library/superpowers/skills/writing-skills/SKILL.md` | MIT |

## Source attribution

- **ECC** — MIT, Copyright (c) 2026 Affaan Mustafa. Checkout:
  `~/skills-library/ECC`; license: `~/skills-library/ECC/LICENSE`.
- **Superpowers** — MIT, Copyright (c) 2025 Jesse Vincent. Checkout:
  `~/skills-library/superpowers`; license: `~/skills-library/superpowers/LICENSE`.
- The ECC `skill-scout` skill marks `metadata.origin: community` and says it
  was salvaged from a stale community PR. Only the "search before creating"
  idea was reused, rewritten for our roots and shortlist.
- No source text is vendored. If a future adaptation does copy text, keep the
  upstream copyright notice in this file and in the skill body.

## What changed for Steroids

- Commands point at `node harness/run.mjs` and `node --test evals/*.test.mjs`,
  not at another harness's CLI.
- Verification requires `node harness/run.mjs done verify` and treats
  `DONE_UNVERIFIABLE` as needing a human.
- Evals use temp-directory fixtures and the repo's zero-dependency rule
  instead of installing comparison tooling.
- Memory guidance points at the repo's memory notes and ledger instead of an
  external vault.
- Skill authoring points at `docs/skills-shortlist.md`, the 4000-character
  body cap, and the discovery test that must keep passing.

## Selection rules

1. Local first: search `.steroids/skills`, `.agents/skills`, and the global
   roots before looking at an outside library.
2. License before reuse: MIT/Apache-2.0 with attribution is acceptable;
   unlicensed or unclear sources are not.
3. Adapt the judgment, not the prose. A skill that needs network installs or
   unknown scripts is rejected.
4. One concept per skill. If an existing skill covers most of the need,
   extend it instead of adding a near-duplicate.

## Deferred

- A standalone `skill-authoring` skill: the guidance already lives in
  [skills-authoring.md](skills-authoring.md), and a second copy would drift.
- Importing external skill bodies automatically: the importer accepts the
  `steroids-skill-v1` bundle, not arbitrary marketplace formats.
