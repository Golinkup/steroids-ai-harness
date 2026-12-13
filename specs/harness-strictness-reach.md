# Spec: harness strictness + reach (queue-51, A198/A199/A201)

Spec phase of the ai-loop run. Source: `~/PLAN.md` top entry "Model-instruction
burden / harness strictness leaks" (queue-51). Do not build beyond this spec.

## Objective

Make the capabilities that already exist (Vega/CLM/Laya/SIM/gate/context)
actually reach every agent path and enforce per task, so the owner is no
longer the sensor ("that light is misaligned") and instructor ("the package
also bakes clip-path") for the model.

## Requirements

- R1 Per-task contract from queue: `run.mjs done init --from-queue <id>`
  reads the queue item, converts its runnable `cmd:` checks into contract
  checks (`{id: slug, run}`), sets goal = item goal, refuses overwrite
  without `--force` (existing guard), skips prose checks with a printed
  note, exits 2 with no runnable checks. Writes via existing
  `writeContract`. No change to queue approve flow.
- R2 Claude Code reach: SessionStart + UserPromptSubmit hooks in
  `~/.claude/settings.json` call a wrapper
  (`harness/done/claude-context.mjs`) that runs the same context core as
  `run.mjs context`, caps output, and emits it in the confirmed Claude
  hook format (`{"hookSpecificOutput":{"hookEventName":...,
  "additionalContext":...}}`, Claude Code 2.1.346, verified by swarm
  recon against official hooks docs + locally installed plugin hooks).
  Wrapper is fail-open (any error → exit 0, no output),
  never blocks a prompt, sets a bounded timeout. Existing Stop hook
  untouched. `done install` also installs both hooks (idempotent).
  Settings edit only after `run.mjs check` ALLOW (done: ALLOW)
  and backup taken.
  Measurement amendment (build iteration 1): full `run.mjs context`
  = 7.3s / 10,354 chars — over Claude's 10,000-char additionalContext
  cap. So SessionStart = full context capped at 9,000; UserPromptSubmit
  = fast local short form (rules-domain only, no subprocess) so no
  prompt waits ~7s. Full context still arrives every session start.
- R3 Diagnosis, not blame: failure text states what failed, the decisive
  line(s), likely cause + next step, and what changed since last attempt
  (already built in the uncommitted verify.mjs WT change — verify + test
  it, do not rewrite). Remaining blame line in
  `harness/plugins/completion-loop.js` gateText becomes diagnosis
  phrasing; the `>= 90` completion rule line stays.
- R4 Vendor-internals probe rule: one line in
  `harness/core/rules-domain.md` — before overriding a package surface,
  grep its dist/source for baked values (radius, clip-path, transform,
  defaults) and override all of them or the package option.
- R5 NOT_VERIFIED surfacing: DONE_UNVERIFIABLE and ESCALATED hook
  messages carry the literal token `NOT_VERIFIED` (in addition to today's
  "NOT a pass" / "NOT verified" wording) so no report/UI can render them
  as green DONE_PASS.
- R6 Tests: done-contract tests cover decisiveLines/likelyCause/
  renderFailure (since-last-attempt, repeats≥3), the --from-queue
  conversion (unit level or CLI in temp dir), and updated gateText
  phrasing if asserted anywhere.

## Edge cases

- R1: queue id not found; item with only prose checks; slug collisions
  (existing add() dedup); contract already exists.
- R2: hook stdin malformed/empty; context core throws or Vega down
  (fail-open, empty output); output cap so a prompt is never flooded;
  Claude format unconfirmed → use plain-stdout context only if that is
  the documented SessionStart behaviour, else abort R2 and report.
- R3: failure with no recognizable signal line → tail fallback (exists);
  repeats<3 must not nag (existing behaviour, keep).
- Parallel WT: verify.mjs already carries an uncommitted diagnosis
  implementation from another session. Build on it; do not revert,
  do not commit it in this loop (owner/main commits batches).

## Definition of done (checkable)

1. `node harness/run.mjs done init --from-queue queue-51 --dry-run`? No —
   actual: in a temp project dir, `--from-queue` writes a contract whose
   checks equal queue-51's 4 cmd: checks and goal contains
   "Model-instruction burden"; second run refuses without --force.
2. Simulated Claude hook invocation (echo stdin JSON | node
   harness/done/claude-context.mjs) exits 0 and prints capped context
   containing "VM GATE" or "CONTEXT HYGIENE" in the confirmed format;
   garbage stdin also exits 0.
3. `grep -rn "you are NOT done" harness/` = 0; gateText no longer contains
   "Do not claim completion"; renderFailure output for a fixture report
   contains a decisive line + likely-cause/next-step (test asserts).
4. rules-domain.md contains the baked-values probe line (grep
   "clip-path" in that file).
5. `grep -n NOT_VERIFIED harness/done/hook.mjs` shows unverifiable +
   escalate paths; DONE_PASS path unchanged.
6. `npm run ci` in repo root passes (lint + test:all), or failures are
   enumerated as pre-existing baseline with names.

## Iteration budget + verification

- Max 3 build-review iterations. Stop and report if budget exhausted.
- Verify commands: `node --test evals/done-contract.test.mjs`,
  `npm run ci`, hook simulation above, PLAN.md/gate via
  `node ~/.steroids/harness/run.mjs evidence --shot <existing.png>` +
  `gate` (honest exit code reported, LOCAL_UNKNOWN ≠ pass).

## Approval gates

- Editing `~/.claude/settings.json`: allowed (check ALLOW + backup),
  reversible. No other config/secret paths.
- No commit/push/deploy in this loop. No production actions.
- Human decisions needed: none to start; R2 aborted if hook format
  cannot be confirmed from local/docs evidence.
