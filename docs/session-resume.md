# Resuming a Steroids session across restarts

Operations guide for picking a Steroids session back up after the host
(OpenCode / Claude / shell), the machine, or the 24h worker restarts.
Four different things survive differently — do not conflate them:

1. The **host session / transcript** — conversation history in the host
   agent. A restart loses or compacts it; Steroids does not replay it.
2. The **graph checkpoint** — durable graph state on disk (`run.mjs resume`).
   This is the truth for plan, current step, memory, gate, and approvals.
3. The **pin / task file** — the task bound to a session ID (`run.mjs pin`).
   This is what the gate scores after you resume.
4. The **worker state** — `worker-state.json` for the resident 24h worker.
   It has its own resume and fresh-window rules (see below).

The CLI entrypoint is `run.mjs` at the repo root, which delegates to
`harness/run.mjs`:

```bash
node run.mjs sessions
node run.mjs resume --session <sessionID>
node run.mjs graph state --session <sessionID>
```

## 1. Find the session to resume

```bash
node run.mjs sessions                # newest first, 20 rows by default
node run.mjs sessions --limit 50
```

`sessions` reads the session IDs the harness has already logged
(`~/.opencode-observability.jsonl` and `~/.harness-completion.jsonl`,
`ses_…` IDs only) and prints, per ID, its last-seen age and the task
currently pinned to it. If it prints "no session IDs logged yet", there
is nothing to discover — pass `--session <id>` explicitly later (that
is also what the pin command requires).

## 2. Resume from a checkpoint

Every CLI call is a fresh process, so graph state is auto-resumed from
the latest checkpoint for the resolved session before it is read or
updated (except `graph init`, which starts a new one). Explicit resume
is a shorthand for the same thing:

```bash
# Latest checkpoint for a session (the normal restart path)
node run.mjs resume --session <sessionID>

# A specific plan step of that session
node run.mjs resume --session <sessionID> --step <n>

# A specific checkpoint UUID (from `graph checkpoint` output / the index)
node run.mjs resume --checkpoint <checkpointUUID>

# Equivalent graph subcommand forms
node run.mjs graph resume --session <sessionID> [--step <n>]
node run.mjs graph resume --checkpoint <checkpointUUID>
```

With no `--checkpoint` and no `--session`, resume prints usage and
exits 64. After resuming, always verify before continuing:

```bash
node run.mjs graph state --session <sessionID>
```

You should see the task description, `currentStep`, gate verdict, and
the memory-layer counts you expect. If it says "No checkpoint found
for session … Run 'graph init' first", that session never checkpointed
(or you have the wrong ID) — resume cannot invent state. If a
checkpoint ID is not a UUID this store generated, it is rejected
rather than joined into a filesystem path.

### Which session is picked by default

Resolution order for graph commands is: `--session` flag, then the
host-session environment (`HARNESS_SESSION`, `OPENCODE_SESSION_ID`,
`STEROIDS_SESSION_ID`, `CLAUDE_SESSION_ID`), then the
`current-session.json` pointer file written by `graph init` next to
the checkpoint database, then a freshly minted ID. The trap: inside a
host session, a bare command resumes *that host session*, not the
task you inited from a standalone shell. After a restart, pass
`--session <sessionID>` explicitly until `graph state` confirms you
are looking at the right task. The pointer file is only a convenience
— checkpoints are the truth; a stale or deleted pointer is harmless
when you pass `--session`.

## 3. Graph checkpoint state

Checkpoints live under `HARNESS_GRAPH_DIR`, defaulting to
`~/.local/state/steroids-graph/`:

- `checkpoints.db` — JSON index of checkpoints (id, session, task,
  step, description, createdAt), written atomically (tmp + rename).
- `checkpoints/<checkpointUUID>.json` — the full state file per checkpoint.
- `checkpoints.jsonl` — append-only streaming/debug log, one line per save.
- `current-session.json` — pointer written by `graph init` (see above).

A checkpoint saves the whole graph state: `task` (id, description,
plan, `currentStep`), `memory` (working / episodic / semantic /
procedural), `tools` (catalog + loaded), `verification` results,
`gate`, `approvals`, and `config`. Old checkpoints are migrated
in place on resume (`migrateState` then `validateState`), preserving
plan, approvals, memory, and session identity instead of resetting.

When checkpoints are written:

- `graph init`, `graph step`, `graph run`, and `graph plan` each save
  one automatically ("Initial state after init", "After step N", …).
- During a graph run, a node checkpoint is saved whenever
  `currentStep % checkpointInterval === 0` (default interval is 1).
- Manually, at any time: `node run.mjs graph checkpoint --description "…"`.

`getLatest` picks the highest step, breaking ties by newest
`createdAt`, and skips index entries whose state file has vanished —
so a crashed save mid-write falls back to the newest valid checkpoint
rather than failing outright. State file first, then index: the order
is deliberate, keep it that way if you touch the store.

## 4. Transcript limits — what does *not* come back

The host transcript is not checkpointed verbatim. What survives a
restart is only the state above: the working-memory
`contextWindow`, episodic events, semantic facts, and procedural
workflows stored inside the checkpoint. Practical limits to plan
around:

- Working memory declares `maxTokens: 8000` by default; retrieval
  defaults to a `4000`-token budget and `limit: 20` items. Treat
  these as the working set a resumed session can reason over, not
  as a full transcript replay.
- `run.mjs sessions` likewise lists only the 20 most recent sessions
  unless you pass `--limit`.
- Anything you need after a restart must be in the checkpoint, the
  pinned task's goal/checks, or the ledgers (`graph plan` steps,
  episodic events, task files) — not only in chat scrollback.

So after resuming, reconstruct context from `graph state`, the
pinned task file, and the ledger tails (`~/.harness-completion.jsonl`)
instead of expecting the pre-restart conversation to still be there.
If the host compacts its own transcript, the checkpoint is unaffected.

## 5. Pin a task after resume

Resuming restores graph state; pinning binds the task you will be
scored on to the (possibly new) session ID. Do both, in this order:

```bash
node run.mjs sessions                                   # find / confirm the ID
node run.mjs resume --session <sessionID>               # restore checkpoint
node run.mjs graph state --session <sessionID>          # verify task + step
node run.mjs pin --session <sessionID> --task <taskID> \
  --goal "<what done means>" --checks <check…>
```

`pin` writes `~/HARNESS-TASKS/<sessionID>.json` plus a
`<sessionID>.json.pin` sidecar (task fingerprint, policy, timestamps).
Notes:

- `--checks` consumes following bare words until the next `--flag`;
  put other flags before or after it carefully.
- If a `.pin` already exists for that session, pin refuses without
  `--force`. Re-pin with `--force` only when the task genuinely
  changed; a re-pin is a new contract, not a resume.
- A fresh pin scores `0/90` until the harness rates the checks
  (threshold 90) — pinning is not progress, verification is.
- Optional guards: `--require-evidence`, `--require-parity`,
  `--parity-threshold <n>` (see `run.mjs pin` usage, exit 64).
- `run.mjs sessions` shows the pinned task per session, so use it to
  confirm the pin stuck to the session you actually resumed.

## 6. Fresh-window worker behaviour (separate system)

The resident worker (`bin/steroids-worker.mjs`, see
`docs/24h-worker-runbook.md` and `docs/worker-triage.md`) does not use
graph checkpoints or pins for its own restart logic; it uses
`worker-state.json` (default `~/.local/state/steroids-247/`):

- Persisted *before* each work-loop spawn: `currentTaskId`, so even
  SIGKILL resumes the interrupted task instead of starting over.
- On start with an unfinished `currentTaskId`, `resumeCount`
  increments and the next tick reports `action: resumed`.
- If `deadlineAt` (`startedAt + WORKER_BUDGET_MS`, default 24h) is in
  the past, the worker starts a brand-new window: new deadline, cleared
  `currentTaskId` / `goalAttempts` / `lastFailures`. While running it
  renews in-process at the deadline (event `window-renewed`, resumeCount
  keeps counting); a process restart with an expired deadline emits
  `fresh-window` on load. Never edit `deadlineAt` by hand.
- Past deadline while running it logs `window-renewed` and keeps ticking
  (the unit is `Restart=on-failure`, so nothing hot-loops either way).

Interactive `run.mjs resume` does not touch worker state, and a
worker fresh-window does not create or clear graph checkpoints.
Clearing `WORKER_STATE_DIR` is the only way to force a fully fresh
worker start, and it throws away the resume position — don't do it
just to "restart cleanly".

## 7. Restart checklist / troubleshooting

```bash
node run.mjs sessions --limit 50        # 1. find the session ID
node run.mjs resume --session <id>      # 2. resume latest checkpoint
node run.mjs graph state --session <id> # 3. verify task, step, gate
node run.mjs pin --session <id> --task <taskID> --goal "…"  # 4. pin if needed
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `No checkpoint found for session …` | Session never ran `graph init`/step, or wrong ID | `sessions` for the real ID; `graph init` only if starting new |
| Resumed the wrong task | Host-session env won over the pointer file | Pass `--session <id>` explicitly, re-check `graph state` |
| `Checkpoint <id> not found` | Wrong/stale UUID, or ID not in UUID form | Take the ID from `graph checkpoint` output or the index |
| `sessions` list is empty | No `ses_…` IDs in the observability/completion logs yet | Pass `--session <id>` explicitly when pinning/resuming |
| Pin refused ("already exists") | Session already has an approved pin | Keep it, or `--force` only for a genuinely new task |
| Worker resumed nothing after restart | Fresh-window reset (expired deadline) cleared `currentTaskId` | Expected: new 24h window; claim the task again via the queue |
| Pre-restart chat context missing | Host transcript is not checkpointed | Rebuild from `graph state`, pin goal/checks, and ledger tails |

If resume still fails, say so plainly with the exact session ID,
checkpoint ID, and `graph state` output — those three lines are
enough to tell a missing checkpoint from a wrong-session default.
