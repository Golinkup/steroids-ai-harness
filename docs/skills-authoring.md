# Authoring skills

A skill is a reusable, markdown-coded instruction pack the agent loads before a
task. Each skill lives in its own folder under `.steroids/skills/<name>/`, with
the single required file `SKILL.md`.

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

## Where skills are discovered

Project roots, highest precedence first:

1. `.steroids/skills/`
2. `.agents/skills/`

Global roots (only with `--all` / `--global`, or when no project skill
matches a load):

1. `~/.steroids/skills/`
2. `~/.agents/skills/`
3. `~/.config/opencode/skills/`
4. `~/.claude/skills/`

A project skill overrides a global skill with the same slug.

## How to invoke

From the repo root:

```bash
node harness/run.mjs skill list            # project skills
node harness/run.mjs skill list --all      # + global roots
node harness/run.mjs skill show <name>     # metadata + body
node harness/run.mjs skill <name>          # load (records the trace)
```

The harness records the load so the gate ledger can attribute decisions to the skill (decision authority: `vega`-gated executed checks).
Only skills whose `SKILL.md` exists on disk count — a made-up name is a typo,
not evidence. The same discovery is exposed over MCP by
`harness/mcp-server.mjs` as `skills_list`, `skill_show` and `skill_load`.

## Import and export

`harness/core/skills.mjs` exposes a portable bundle format so a skill can move
between `.steroids/skills`, `.agents/skills`, and a plugin directory without
hand-copying frontmatter:

```json
{
  "format": "steroids-skill-v1",
  "skill": {
    "slug": "review-pr",
    "name": "review-pr",
    "description": "Review a pull request for correctness bugs before it lands.",
    "frontmatter": {
      "name": "review-pr",
      "description": "Review a pull request for correctness bugs before it lands."
    },
    "body": "..."
  }
}
```

- `exportSkill(name, { root, home, out })` resolves project roots before
  global roots and returns the bundle; `out` also writes it as JSON.
- `importSkills(bundleOrPath, { root, target, overwrite, dryRun })` accepts a
  bundle object, a bundle JSON file, or a plugin directory containing
  `skills/<slug>/SKILL.md`. It re-renders and re-parses the frontmatter, then
  writes `<root>/<target>/<slug>/SKILL.md` (default target
  `.steroids/skills`). Existing files are conflicts unless `overwrite`;
  `dryRun` writes nothing.
- Both are fail-closed: unknown skills, unsafe slugs such as `../x`, invalid
  bundles, symlinked destinations, and targets outside the project root are
  errors.

The `run.mjs skill` CLI does not expose these helpers yet; call the module
directly until the CLI wiring lands. A typical roundtrip:

```js
import { exportSkill, importSkills } from "./harness/core/skills.mjs";
const bundle = exportSkill("review-pr", { root: process.cwd() });
importSkills(bundle, { root: "/tmp/other-project", target: ".steroids/skills" });
```

## Shortlist

The harness ships five adapted skills under `.steroids/skills/`:

- `eval-harness` — capability and regression evals, pass@k vs pass^k.
- `agent-eval` — pinned-task comparison with pass rate, cost, and time.
- `unified-memory` — durable recall and handoffs across sessions.
- `verification-loop` — the full verification sequence before a done claim.
- `skill-scout` — search and vet sources before writing a new skill.

Provenance, licenses, and what changed are in
[skills-shortlist.md](skills-shortlist.md). `discoverSkills()` from the repo
root must keep finding all five; `evals/skill-import-export.test.mjs` guards
that.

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