# Steroids done-hook adapters

Claude Code was the first agent with a Stop hook, so that is where the done
contract was wired first — but nothing about the decision belongs to Claude.
This doc is the adapter map: one decision function, one structured JSON
answer, and the install plan for each agent that can call a command when a
session finishes.

The contract itself is documented in [Learn](learn.md#contract) and the CLI
surface in [Reference](reference.md#done). What follows is only the glue that
lets a *different* CLI ask the same question at the same moment: "may this
agent stop now, and what exactly should it be told if not?"

## The one decision, computed once

Every adapter funnels into `decideStop` in
[harness/done/hook.mjs](../harness/done/hook.mjs). It takes a root, the
finish-event payload, and the verify command, and it returns a plain object:
`{ action: "allow" | "block", verdict, reason?, message? }`. It reads no
environment variable naming a CLI, and it never asks which agent is running.
The payload only supplies a session id and a working directory so the block
counter and the ledger can be attributed to the right session.

That property is what makes the adapter layer thin. An adapter has exactly
three jobs: catch the finish event, call `done hook`, print what comes back.
It is also what the protocol test
[evals/hook-adapters.test.mjs](../evals/hook-adapters.test.mjs) pins down — a
finish-event payload from one session and the very same payload from another
produce byte-identical output, because the session id is state, not policy.

## The stop decision, by verdict

The verdict decides the action; the action decides the JSON. Nothing else in
the payload is allowed to change the outcome.

| Verdict | Action | Why |
|---|---|---|
| no contract in that folder | allow | nothing to enforce — the hook is a no-op |
| `DONE_PASS` | allow | every check passed under independent execution |
| `DONE_FAIL` | block | the failure (exit code, output tail) is fed back to work on |
| `DONE_UNVERIFIABLE` | allow | a check could not run; never a pass, never silent |
| `DONE_TAMPERED` | block | the contract changed after the human locked it |
| `ESCALATED` | allow | the retry limit was hit; a human is now told, not the agent |
| `CONTRACT_INVALID` | allow | an unenforceable contract is reported, never assumed to pass |

Two rules hold for every adapter. A failing contract blocks with the reason
attached, so the agent restarts with the exact failing check in front of it.
A contract that cannot be checked never blocks and never reads as a pass —
`DONE_UNVERIFIABLE` hands the judgement to a human instead of guessing.

## Structured JSON output

The adapter answer is one line of JSON on stdout, produced by
`toHookOutput`. There is no prose, no exit-code convention to remember, and
no per-agent dialect: blocking and allowing are distinguished by which key
is present, never by a status string.

```json
{"decision":"block","reason":"steroids: NOT done — tests failed (exit 1)\n  npm test\n  > steroids-test\n  1 failing\nSee .steroids/evidence/latest.json"}
{"systemMessage":"steroids: DONE_PASS — 3 check(s) verified independently"}
{}
```

The three shapes above are the whole protocol. `decision:"block"` carries the
mandatory `reason` the agent will be shown. An allow with something to report
carries `systemMessage`. A quiet allow emits `{}` and the CLI keeps whatever
it was going to do. A block never carries a `systemMessage` and an allow
never carries a `decision`, so a mis-wired adapter cannot accidentally
sentence an agent to silence.

`done hook` is the reference adapter and it does nothing more exotic than
this: read the hook JSON on stdin, decide, write one line, exit 0. An adapter
that crashes is a failure the harness treats as an allow with a loud message,
because a hook that traps an agent with a stack trace is worse than a hook
that lets it stop.

## Install plan: Claude Code

Already wired for you. From your project:

```bash
node /path/to/steroids-ai-harness/harness/run.mjs done init --goal "login works" --lock
node /path/to/steroids-ai-harness/harness/run.mjs done install
```

`done install` merges three entries into `.claude/settings.json` — the `Stop`
hook (`node … run.mjs done hook`, timeout 900s) plus the fail-open
`SessionStart` and `UserPromptSubmit` context hooks from
`done/claude-context.mjs`, so the same context OpenCode gets is injected
during the work rather than only at punishment time. Existing settings are
backed up as `settings.json.bak-<date>` before the write, an invalid JSON
file is refused rather than clobbered, and `--dry-run` prints the merged
result without touching disk. `--global` targets `$HOME/.claude/settings.json`
instead, which suits queue runners whose work dirs rotate. Because a folder
with no `steroids.contract.json` is a no-op, one install covers every project
on the machine. See the walkthrough in
[Guides](guides.md#enforce-done-with-the-stop-hook).

## Install plan: OpenCode

OpenCode gets enforcement through the plugins in
[plugins/opencode](../plugins/opencode), not through a settings file:
`enforcement.js` denies edits and reads of protected paths through
`ctx.permission.hook`, and `completion-loop.js` starts a new turn whenever a
session goes quiet while the active task is still below its gate. Those
plugins call the same CLI under the hood, so the contract, the ledger and the
evidence are the shared layer rather than a Claude-only artefact.

For the plain done contract, the smallest adapter is a stop-event wrapper
that pipes the event payload into `done hook` and prints the line it returns —
the decision needs no translation. If your OpenCode build has no usable stop
event, skip the adapter entirely and run the contract as a supervisor with
`done loop`, described below.

## Install plan: Cline

Cline's hooks are files under `.cline/hooks/`, named per event
(`PreToolUse`, `PostToolUse`, `TaskStart`, `TaskComplete`,
`UserPromptSubmit`), and Cline restarts to pick new hooks up. The finish event
is `TaskComplete`, so the adapter is a `TaskComplete.mjs` that calls
`done hook` and writes the decision where Cline will surface it. One wrinkle
worth knowing before you write it: Cline's emitted payload shape has moved
between versions, which is why
[harness/core/payload-shape.mjs](../harness/core/payload-shape.mjs) exists as
the single set of pickers — a tool name or session id read from the wrong
field silently becomes `unknown` and mis-attributes the block counter.

Cline also has an out-of-process option that needs no hook file at all:
`harness/cline-watcher.mjs` polls sessions and resumes `cline --id` when a
non-interactive session ends below gate. [CLINE-PLUGIN.md](../CLINE-PLUGIN.md)
records how the OpenCode surface maps onto Cline's extension model.

## Agents with no hook system at all

Some CLIs expose no finish event, and that is fine — the same contract is
enforced from outside the agent instead of inside it:

```bash
node /path/to/steroids-ai-harness/harness/run.mjs done loop \
  --agent "your-agent --prompt {prompt_file}" --prompt-file task.md --max 5
```

The loop runs the agent, ignores its claim of done, runs the contract
itself, and feeds the exact failure back for the next attempt. Only
`DONE_PASS` ends it, and it refuses to start at all when the contract is
tampered. The trade is honest: you lose the mid-turn block, but you keep the
verdict, the ledger and the escalation.

## Writing your own adapter

Copy the shape below into whatever extension point your CLI offers — a stop
hook, a plugin teardown, a completion callback. It is the entire contract:

```js
const payload = JSON.parse(readStdin());          // finish-event JSON
const decision = await decideStop({ root, input: payload, verifyCmd });
process.stdout.write(`${JSON.stringify(toHookOutput(decision))}\n`);
```

Three invariants to keep if you re-implement rather than import. Read the
session identifier from the payload and pass it through, or every session
shares one block counter. Print the JSON you were given, unmodified, so the
`decision`/`systemMessage` distinction survives the round trip. And never
catch an error into a "pass": an adapter that swallows a crash turns a broken
hook into a silent green light.

## Tampered contracts block, everywhere

Locking is the same decision for every adapter, and it is deliberately the
strictest one. `done lock` writes a fingerprint of the human-approved contract
plus its retry limit into a lock file kept *outside* the project
(`~/.steroids/locks`), so an agent editing the repo cannot quietly re-bless a
weaker version. From then on, `lockStatus` compares the fingerprint, and any
difference returns `DONE_TAMPERED`, which blocks even when the checks would
have passed — a tampered contract never gets to pick its own escape hatch.

The failure mode that matters is deletion rather than editing: an agent that
removes or corrupts `steroids.contract.json` in a locked project must not
disable enforcement by making the contract unreadable, so a locked project
with a missing or unparseable contract fails closed and blocks. The retry
limit is read from the lock file, not from the contract, so a weakened
contract cannot shorten its own leash. If a human really did change it, the
way out is `done unlock` and a fresh `done lock` — never quieting the hook.

## Bounded and honest by default

Every adapter inherits the same safety rails, which exist because a hook that
can trap an agent forever is worse than no hook at all. The block counter is
the maximum of the per-session state file and the append-only ledger, so
deleting `.steroids/state` does not reset the count — `done reset` is the
legitimate way. After `limits.max_blocks` failed attempts the hook stops
blocking, allows the stop, and writes `.steroids/ESCALATED.md` naming the
last verification and the smallest human step; that escalation is a report to
a person, not a verdict on the work. The third identical failure signature
tells the agent to change approach instead of retrying the same fix, and
`ESCALATED` sessions are allowed to leave rather than nagged again. Only
[DONE_PASS](../README.md#verdicts-and-exit-codes) means done.