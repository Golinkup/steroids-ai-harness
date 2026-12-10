# Contributing

Thanks for helping. The one rule: **a change is done when `npm test` passes and you can show it.**

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
npm test                              # all suites, zero dependencies needed
node examples/early-exit/demo.mjs     # end-to-end smoke test (exit 0 = good)
```

## Ground rules

- **No new runtime dependencies in `harness/done/`.** It must keep working from a bare `git clone`.
- **Every behaviour gets a test** in `evals/`. For safety rails (blocking, escalation, tamper detection),
  also check the test can fail: break the code on purpose and confirm the test goes red.
- **Never fake a pass.** If something cannot be verified, the verdict is `DONE_UNVERIFIABLE`, not `DONE_PASS`.
- **Keep claims checkable.** No statistic or citation goes in the docs without a source you actually opened.
- Node 22+, ES modules, `node:test`.

## Documentation

Docs are checked like code. `evals/docs.test.mjs` (part of `npm test`)
fails on any broken relative link in a published doc, any stale absolute
home path, and any top-level command missing from
[`docs/reference.md`](docs/reference.md). When you add or rename a
command: add its reference entry (heading = command name), update
[docs/learn.md](docs/learn.md) if it is a new concept, and grep every
doc for the old name. Concepts live in Learn, tasks in
[`docs/guides.md`](docs/guides.md), flags in Reference — one home per
fact, links everywhere else. Numbers and dates in docs need a source you
opened, dated and commit-pinned when they can move.

## Good first issues

- ~~More check types (`http` without a browser, `json` path assertions)~~ — **done in v0.1.2**
  (`verify.mjs runHttp` / `runJson`, tested in `evals/done-contract.test.mjs`).
- ~~A `done` hook adapter for another agent that supports stop/finish hooks~~ — **partially**:
  the decision layer (`hook.mjs decideStop`) is CLI-agnostic and `done loop` enforces
  contracts for ANY agent with no hook system (proven with a real LLM agent); adapters that
  speak OpenCode/Gemini/Aider/Codex event formats remain open (ROADMAP D10).
- Windows path handling in `done install`.
- Pick a preset or a check-type idea from `ROADMAP.md` — most items there are starter-sized.
