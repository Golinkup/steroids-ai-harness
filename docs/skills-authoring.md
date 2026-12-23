# Authoring skills

A skill is a reusable, markdown-coded instruction pack the agent loads before a
task. Each skill lives in its own folder, with the single required file
`SKILL.md`. The `.steroids/skills/<name>/` layout below is the pinned discovery
spec ([evals/skill-discovery.test.mjs](../evals/skill-discovery.test.mjs),
PINS-PLANNED); the `run.mjs skill` recorder checks the agent's skill roots
instead (`~/.agents/skills`, `~/.config/opencode/skills`, `~/.claude/skills`).

## Folder layout

```
.steroids/skills/<name>/
    SKILL.md    # required — frontmatter + instructions body
    README.md   # optional notes for humans
```

## SKILL.md frontmatter

`SKILL.md` opens with a YAML frontmatter block delimited by `---`:

```md
---
name: review-pr
description: Review a pull request for correctness bugs before it lands.
allowed-tools: Bash(git diff:*)
---
```

- `name` — slug that matches the folder name (`<name>`).
- `description` — one-line summary shown when skills are listed.
- `allowed-tools` — optional allowlist of tools the skill may invoke.

Everything after the closing `---` is the skill's instruction body.

## 4000-char body cap

The `SKILL.md` body (everything after the frontmatter) is capped at **4000
characters**. Keep each skill to one concept and link out to longer docs
instead of pasting them in. Count the body with:

```bash
awk '/^---$/{c++} c==1{next} {n+=length($0)+1} END{print n}' \
  .steroids/skills/<name>/SKILL.md
```

If a skill approaches the cap, split it into two skills rather than trimming
the body below usefulness.

## How to invoke

From the repo root:

```bash
node harness/run.mjs skill <name>
```

The harness records the load so the gate ledger can attribute decisions to the skill (decision authority: `vega`-gated executed checks).
`<name>` is resolved under the agent's skill roots (`~/.agents/skills`,
`~/.config/opencode/skills`, `~/.claude/skills`), not under `.steroids/skills`.
Only skills whose `SKILL.md` exists on disk count — a made-up name is a typo,
not evidence.

## How it feeds context

When a skill is loaded, its `SKILL.md` body is injected into the agent's
context window for the duration of that task, alongside the domain rules and
any pinned task. The skill's name is appended to the skill trace
(`.steroids/harness/skill-trace.jsonl`), so context attribution is auditable:
which skill was active, when, and in which session.

## Example SKILL.md

```md
---
name: review-pr
description: Review a pull request for correctness bugs before it lands.
---
# Review PR

You review pull requests. Open the diff, read each changed file end to end,
and report correctness bugs — not style. Cite file:line for each finding,
prefix each with a one-line scenario, and end with a verdict line
(`CONFIRMED` or `PLAUSIBLE`).

Do not rewrite code unless the user asks. Your output is a review, not a
patch.
```

Load it with `node harness/run.mjs skill review-pr` before asking the agent to
review a diff.