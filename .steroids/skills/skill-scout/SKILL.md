---
name: skill-scout
description: Search local skill roots and the repo's shortlist before writing a new skill, then adapt only vetted sources with attribution.
---
# Skill scout

Run this before creating a skill or copying one from another harness.

## 1. Search locally

- `node harness/run.mjs skill list --all --json` lists project and global
  roots.
- Search names and descriptions with `grep -Ril "<keyword>"
  .steroids/skills .agents/skills ~/.agents/skills`.
- Read `docs/skills-shortlist.md` for concepts already adapted into this repo.

## 2. Vet any outside source

- Check the source's LICENSE and attribution requirements before reuse.
  MIT or Apache-2.0 with notice is usable; unlicensed is not.
- Prefer adapting the idea in our own words over copying a body. Never import
  a skill that runs unknown scripts or needs network installs.
- Record the source repo, path, license, and what changed in
  `docs/skills-shortlist.md`.

## 3. Write the skill

- One concept per skill, `name` plus `description` frontmatter, body under
  4000 characters.
- Make the description say when to load it, not just what it is.
- Include the exact commands and stop conditions an agent needs. Link to long
  docs instead of pasting them.
- Add or extend a test that discovery finds the skill and parses it.

## 4. Verify

- `node harness/run.mjs skill show <slug>` prints the body.
- `node --test evals/skill-discovery.test.mjs` proves discovery still works.
- If the skill changes behavior, run an eval before and after (see
  `eval-harness`).

## Stop

If an existing skill covers most of the need, extend it instead of adding
another. Two overlapping skills make the agent choose, and it will choose
wrong.
