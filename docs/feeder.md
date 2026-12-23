# The Steroids goal feeder (24h worker)

The resident worker claims whatever the queue holds and drains it fast — an
unattended brain finishes a single-file task in 1-3 minutes. Dumping a backlog
at session start leaves the remaining ~23h idle-armed (`tick action=none`), so
the worker now carries its own goal source.

## Worker-native self-feed

`bin/steroids-feeder.mjs` is importable (main-guarded) and exports
`maybeSelfFeed()`. `bin/steroids-worker.mjs` calls it on every **idle** tick
(a tick that claimed no work). `maybeSelfFeed()` feeds exactly one pool goal
only when **both** hold:

1. fewer than `FREEQUEUE_MAX_ACTIVE` items are in flight (code default
   **3**; the worker's `brain.conf` drop-in sets **1**, so in practice
   the feeder blocks on **any** `proposed`/`pending`/`active` item,
   whatever its id prefix — `day4Inflight()` filters on status, not on
   the `queue-day4-*` name), and
2. at least `FEEDER_INTERVAL_MS` (default `5100000` = 85 min) elapsed since the
   last feed (`~/.local/state/steroids-247/feeder-state.json`, disk checkpoint).

Otherwise it returns a reason (`inflight` / `pace` with `nextAt` / `disabled`
when `WORKER_SELF_FEED=0`) and the worker keeps ticking unchanged.

The queue is the single authority: the feeder only runs
`steroids-queue.mjs add` + `approve --auto`. Fed items carry fake
`ses_feeder_queue_day4_*` sessions **on purpose** — a live chat session's
`HARNESS-TASKS/<session>.json` would be overwritten when the item is claimed.

## Configuration and services

- Worker units: `~/.config/systemd/user/steroids-worker.service` plus drop-ins
  `smoke.conf` (budget/caps) and `brain.conf` (`BRAIN_MODEL`,
  `FEEDER_INTERVAL_MS`).
- `steroids-feeder.service` exists but is **disabled by default** — it is a
  manual/parallel feeder; the worker is the single feeding authority. Run it
  only when the worker is down.
- `--dry-run` and `--status` are read-only simulations (no lock, no writes).

## Pool goals

The pool (`POOL` in `bin/steroids-feeder.mjs`) is curated single-file docs and
node:test suites, every goal with executable `cmd:` checks so the harness's own
auto-rate + gate decide done — never the brain's claim. Pool entries are
`queue-day4-1..21` (the curated docs/test goals) followed by the week-24 goals
`day5-1..day12-12` and the gap goals `gap-1`/`gap-2` — 128 in all; state
advances by pool index (`nextIndex`, fed ids recorded in `fed[]`) so a restart
resumes. `pool-exhausted` means append more goals or feed new ones yourself.

## Extending the pool

Append `[goal, checks]` pairs to `POOL_RAW` (ids `queue-day4-N` are assigned
automatically in pool order) or `[id, goal, checks]` triples to `WEEK` for
explicit ids — `POOL` itself is derived from both. Checks must be
shell-executable (`cmd:` prefix). Docs goals use `test $(wc -l < file) -ge 40`
plus `grep -qi` terms; test goals use `node --test <file>` plus a keyword grep.
Keep goals single-file so one brain run suffices.