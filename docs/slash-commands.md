# Authoring project slash commands

A project slash command is a reusable prompt stored as a Markdown file in
your repo. Each command lives at `.steroids/commands/<name>.md`, where
`<name>` is the slash name the user types. Slash commands give a project a
small, shared vocabulary of repeatable instructions without hard-coding
them in a chat, a script, or a skill.

## File layout

```
.steroids/commands/<name>.md
```

- `<name>` is a short, lowercase slug: letters, digits, and hyphens only
  (for example `review`, `release-notes`, `deploy-staging`).
- One file is one command. There is no index to update — dropping the file
  into `.steroids/commands/` is what registers it.
- Keep the file project-local. Do not put project commands in a user's
  home directory, or teammates will not get them from a clone.

## Frontmatter

Every command file opens with a YAML frontmatter block delimited by `---`:

```md
---
name: review
description: Review the named file for correctness bugs.
argument-hint: "[file-path] [optional focus]"
---
```

- `name` — required. The slug after the slash. It must match the file name:
  `.steroids/commands/review.md` declares `name: review`.
- `description` — required. One line shown when commands are listed, so a
  user can choose without opening the file.
- `argument-hint` — optional. A short hint such as `[file-path]` shown
  after the command name to suggest what arguments to pass.

Everything after the closing `---` is the command body: the prompt that is
sent when the command runs.

## How to invoke

Type a slash followed by the command name in the chat or prompt line:

```
/review src/harness/run.mjs focus on exit codes
```

To invoke a command with no arguments, type just the slash name:

```
/release-notes
```

The harness then loads `.steroids/commands/<name>.md`, substitutes any
argument placeholders in the body (see below), and sends the resulting
text as the prompt for that turn. Listing `/help` or the command palette,
where available, shows the `name` and `description` from each file's
frontmatter so users can discover what exists.

## Arguments and placeholders

Text typed after `/name` is the command's arguments. Three placeholders
may be used in the body:

- `$ARGUMENTS` — all arguments, exactly as typed, as one string. This is
  the common case for free-form instructions.
- `$1`, `$2`, `$3`, ... — positional arguments, split on whitespace. Use
  these when order matters, such as a file followed by a mode.
- If a positional placeholder has no matching argument, it expands to an
  empty string — do not rely on it being filled unless the
  `argument-hint` says so.

Write the body so it still reads sensibly when an argument is empty. For
example, "Review $ARGUMENTS" works with no arguments, whereas
"Review $1 using $2" is confusing if `$2` is missing. Prefer
`argument-hint` to tell the user what to pass, and keep required
positional arguments to a minimum.

## Example command file

`.steroids/commands/review.md`:

```md
---
name: review
description: Review the named file for correctness bugs before it lands.
argument-hint: "[file-path] [optional focus]"
---

Review $ARGUMENTS.

Open the named file (or, if none was given, the most recently changed
file), read it end to end, and report correctness bugs — not style.
Cite file:line for each finding, prefix each with a one-line scenario,
and end with a verdict line (`CONFIRMED` or `PLAUSIBLE`).

Do not rewrite code unless asked. Your output is a review, not a patch.
```

Invoke it with `/review path/to/file` or with a focus:
`/review path/to/file focus on error handling`. The words after
`/review` become `$ARGUMENTS` in the body.

## Unknown commands

If you invoke `/name` and no `.steroids/commands/<name>.md` file exists,
the command is unknown: nothing runs, no file is loaded, and the harness
reports an `Unknown command: /name` error instead of guessing at a
similar name. The error is meant to be read as "check the spelling and
check for a file under `.steroids/commands/`" — a typo and a missing
command look exactly the same, so fix the name or add the file.

Common causes of an unknown-command error:

- The file is missing from `.steroids/commands/`, or is in the wrong
  directory.
- The file name and the frontmatter `name` disagree; the file name is
  what `/name` resolves against, so keep them identical.
- The name contains uppercase letters, spaces, or characters other than
  letters, digits, and hyphens.

There is no fallback command for an unknown slash name. If a name should
exist, add the `.md` file described above; do not add a silently-empty
placeholder file that would swallow typos.
