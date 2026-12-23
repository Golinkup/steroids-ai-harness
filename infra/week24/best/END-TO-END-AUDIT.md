# END-TO-END AUDIT — steroids unattended loop: every remaining human step
Agent 5/8, BEST initiative. 2026-12-18 ~03:50 SAST. READ-ONLY probe: source +
live journal/state/ledger + today's incident evidence. No repo changes made.

Sources: bin/steroids-{worker,queue,feeder}.mjs, scripts/{brain,loop-agent}.mjs,
harness/{auto-rate,run,plugins/*,done/*,core/gate-core}.mjs,
docs/24h-worker-runbook.md, docs/worker-triage.md,
~/.local/state/steroids-247/{worker-state,feeder-state,queue}.json,
~/.harness-completion.jsonl, journalctl (worker+queue, since Dec 17),
systemd drop-ins, /tmp/opencode/{wk-worker-journal.txt,auto-queue-day4-*.tap},
week24/propose/day4-9-stall-REVIEW.md.

## 1. The chain (text diagram)

```
OWNER words goal ──> pool (feeder POOL_RAW day4-x + WEEK day5..day11, 128 goals)
      │  maybeSelfFeed(): idle tick, no item in flight (INFLIGHT=proposed/pending/active),
      │  FEEDER_INTERVAL_MS=85min pace, 1 feed at a time            [AUTO]
      ▼
steroids-queue.mjs add ──> status "proposed"                        [AUTO, agents can add]
      │  tick/serve AUTO_APPROVE (owner directive 2026-12-13, opt-out =0)
      ▼
approveItem: pin sha256(goal+checks+workdir+policy) ──> "pending"   [AUTO]
      │  serve tick 15s: FIFO, single active slot, claim TTL 30min
      ▼
pin(): task file + .pin sidecar + steroids.contract.json init + laya-rate 0
      ▼
steroids-worker.mjs: adopt/claim -> persist checkpoint -> heartbeat ledger row
      ▼
loop-agent.mjs (prompt = goal + checks + lastFailures) -> LOOP_AGENT_BRAIN
      = scripts/brain.mjs: opencode run -m $BRAIN_MODEL, 3x backoff on 429,
        fail-closed (no out file on error)                           [AUTO]
      ▼
auto-rate.mjs rateTask: executes "cmd:" checks -> TAP -> ledger rows
      ▼
run.mjs gate --require-task: fail-closed (score>=100 AND complete AND
gate agrees; evidence/parity/fingerprint binding)                    [AUTO]
      ▼
queue tick marks done -> ledger -> next idle tick -> self-feed -> LOOP
```

Recovery paths today:
- **Reboot**: linger + enabled units -> both services up 00:05:13 after 00:05
  boot, worker resumed from checkpoint (resumeCount 3). PROVEN AUTOMATIC today.
- **Crash/SIGKILL**: state written before every spawn; worker.lock O_EXCL +
  stale-pid takeover. AUTOMATIC (docs verified, code at worker.mjs:74-100).
- **Stall**: no heartbeat row within 30min -> status "stalled" -> auto-repin
  (same inputs, fresh claim) up to MAX_AUTO_REPINS=3 -> then PARKED (human).
- **Cap**: goalAttempts>=MAX_GOAL_ATTEMPTS -> release() (hold dropped, item
  returned to queue) + cappedIds set; cleared at window renewal (24h) OR by
  hand today. PARTIAL — see M1.
- **Quota/latency**: brain retries 3x with bounded backoff, fails closed;
  attempts burn until cap; recovery = wait or human model/timeout swap. M1/M2.

## 2. What actually happened today (live evidence)

- 00:05 reboot; worker+queue auto-started 00:05:13; resumeCount 3; zero manual
  recovery steps. Chain survived reboot unaided.
- day4-7 done 100/100 @00:18, day4-8 @01:36, day4-9 @03:27 (queue journal +
  /tmp/opencode/auto-queue-day4-{7,8,9}.tap). Self-feed paced them: 00:55 UTC
  selfFed day4-9; each completed via worker->brain->auto-rate->gate with no TTY.
- BUT day4-9 needed 9 brain launches SIGTERMed at exactly 200s (model latency
  drift ~23:30Z) -> human diagnosed and edited brain.conf
  (BRAIN_TIMEOUT_MS=420000, "wave-8") -> restart.
- 8 worker restarts 01:15-03:33 (journal Stopped->Started pairs) tracking human
  edits: .bak files at 0114/0200/0203/0220/0246/0258/0308/0314/0331 across
  worker/queue/feeder/brain/plugins/contract/verify; queue service restarted
  03:14 (queue.mjs.bak-0314).
- Cap-release was manual: day4-9-stall-REVIEW.md prescribes stopping the worker,
  hand-editing worker-state.json (remove cappedIds/goalAttempts), restarting.
  smoke.conf carries WORKER_MAX_GOAL_ATTEMPTS=40 (raised from default 5;
  day4-2 shows 14 attempts) — cap policy itself is hand-tuned.
- Now: worker idle by design (next feed due ~04:20 SAST, day4-10; 85-min pace,
  128-goal pool ≈ 7.5 days). Queue: 156 done, 3 parked:
  - queue-37 "waiting": 10 prose checks, 0 runnable -> needs human repin/ack.
  - queue-53 "waiting": autoRepins 1, claim died without ledger row.
  - queue-110 "stalled": autoRepins 3 (cap exhausted), checks point at
    /tmp/opencode/verify-fanout4.mjs (ephemeral path, can never pass again)
    -> parked forever without a human.
- Manual verification runs: auto-queue-day4-*.tap + rate-ses79.mjs in
  /tmp/opencode — a human/agent re-ran auto-rate out-of-band to trust the
  loop's "done" (the in-tick gate already did this; taps are audit copies).

## 3. Manual-step table (ranked by autonomy removed)

| # | Step | Trigger | Why human today | Smallest automation (fail-closed kept) | Risk | Acceptance check |
|---|------|---------|-----------------|----------------------------------------|------|------------------|
| M1 | Cap-release / cap retune | attempts>=MAX; brain timeout drift; quota wall | Caps are the safety brake; recovery = stop worker, hand-edit worker-state.json (cappedIds/goalAttempts) or drop-in, daemon-reload, restart. 8 restarts + 1 state surgery today | Policy-gated auto-release: worker emits `cap-hit` ledger row (cause class + lastFailures); a systemd-timer policy script releases the cap ONLY if cause is infra-class (timeout/429/quota regex, same RATE regex as brain.mjs), attempts < hard ceiling (e.g. 3 windows), calls/cost under caps; writes `cap-release-audited` row; else parks + notifies. Plus PathModified unit on `*.service.d/` -> daemon-reload (no auto-restart for code edits) | Retry-burn (muse-ember 40-burn/day class) — bounded by ceiling + existing MAX_CALLS/MAX_COST + audit row | Inject synthetic timeout-failing task: worker auto-releases within 1 window, attempts <= ceiling, then parks; `journalctl \| grep cap-release-audited` shows cause+counts; content-failure task is NOT released |
| M2 | Waiting-human ack / repin | 0 runnable checks ("wish"), prose-only completion, auto-repin cap exhausted (queue-37/53/110) | `ack` = human confirms prose was done; `repin` rewrites the pinned contract — fingerprint pins what is tested, so only a person may change it; completion-loop only writes a journal line nobody reads | (a) Push notification on `waiting-human` ledger event (desktop-notify/timer summarizing `list`) incl. the exact `repin` command; (b) goal-factory proposes `cmd:`-check variants of parked goals as NEW `proposed` items (week24/gen-goals.mjs pattern) with provenance field — owner approves via existing auto-approve path; never auto-repin in place | Self-grading own homework if variants bypass approval; fix = variants are proposed, dedupe + owner veto via STEROIDS_QUEUE_AUTO_APPROVE=0 | Park a prose task -> notification within 1 tick; proposed variant appears in `list` with provenance; after owner approval it drains to done with zero TTY |
| M3 | Goal-pool authoring / refill | maybeSelfFeed `pool-exhausted` (128 goals ≈ 7.5 days at 85-min pace) | Goal quality/direction is owner words (today's 95 week-24 goals arrived by owner word + gen-goals.mjs) | Nightly goal-factory: mine open SIM problems, lastFailures classes, repo TODOs -> candidate goals queued as `proposed` with provenance + dedupe (goalSimilar already exists); pace unchanged so flood is impossible | Garbage goals consume the 85-min slot; mitigated by provenance review + veto env | Force pool-exhausted in a sandbox state dir: >=1 proposed item with provenance appears next cycle; nothing reaches `pending` without approval path |
| M4 | Feed pacing (utilization) | 85-min interval vs ~30-40-min actual task completion -> worker idles hours (seen all night: tick idle x100s) | FEEDER_INTERVAL_MS is a hand-set constant; no feedback from observed durations | Adaptive pace = clamp(observed p50 task duration, floor 15min, ceiling 85min), written by worker after each done; one env var to pin it back | Faster feed -> more calls/cost per day; bounded by MAX_CALLS/MAX_COST + one-in-flight rule | Synthetic fast task: next feed due within p50 of completion, not 85min; slow-task day: interval stays 85min |
| M5 | Brain model/provider swap | Quota wall (muse-ember Dec 15), latency drift (Dec 18 wave-8) | SEE §4 — stays human. Friction today: diagnose (9/9 SIGTERMs), edit brain.conf, restart | Remove diagnosis lag, not the decision: `brain-doctor` timer probes each configured model (1 tiny call, measures latency/quota), writes `brain-health` ledger row + notification with recommendation; human swaps with owner word | Silent quality/cost regression if automated — so it only ever PROPOSES | Kill NIM proxy in sandbox: doctor row `degraded` + recommendation within 1 cycle; model unchanged until owner word |
| M6 | Out-of-band verification | Distrust of loop "done" (today: 3 manual tap runs) | Human wanted independent proof; in-tick gate (queue.mjs:396) already re-checks at completion | Weekly evidence-pack builder (manifest + sha256 of ledger rows + re-run of `run.mjs gate --require-task` for done items) -> auditable artifact, no manual taps | Stale verdicts if re-run outside 15-min gate TTL; fix = builder re-rates, never replays cached verdict | For each done item this week, `gate --require-task` reproduces pass from the builder; artifact contains manifest+hashes |
| M7 | Quota/429 wait | Brain rate cap; worker burns attempts until cap | Wait-or-swap is a judgment call; brain already backs off + fails closed | Fold into M5 (doctor proposes swap; M1 auto-releases cap once infra-cause clears) | Same as M1/M5 | After simulated quota window clears, released task re-claims without TTY |
| M8 | Stale worker.lock removal | Holder wedged but pid alive/silent edge cases | Documented fallback ("remove worker.lock manually"); self-recovers in normal cases | Leave as-is (rare); add lock-age alert to M5 doctor if observed >1 week | Premature takeover -> two workers; lock design already prevents | No occurrence in 30d journal; if it occurs, alert precedes manual step |

Already automatic (verified, no action): reboot recovery, crash resume, stall
detection + auto-repin x3, lease TTL, self-feed approval/pin/claim, brain
retry/backoff, auto-rate, gate, ledger, window renewal, queue serve drain.

## 4. The ONE thing that must stay human

**Owner word for brain-model/provider swap (and first-time service enable).**
Reason: the model IS the quality/cost/availability decision the whole gate
trusts — the gate proves checks pass, never that the brain is the right brain.
Today's two incidents (free-tier quota wall Dec 15; latency drift Dec 18) were
both resolved by a human choosing a different model/timeout after weighing
cost, quality and quota. An automatic swap has no objective ground truth for
"good enough" and would silently degrade or overspend — the exact failure the
fail-closed design exists to prevent. M5 removes the diagnosis lag (probe +
recommendation in minutes instead of hours) but the swap stays one owner word.
Service enable is the same category: `enable --now` is a trust decision; after
boot, linger makes re-enable automatic (proven at 00:05 today), so only the
first enable and rollback (`disable --now`) remain deliberate human acts.

## 5. Bottom line

The happy path is fully unattended and proven today (reboot -> 3 goals done
100/100 -> gate -> ledger, zero TTY). The remaining human surface is almost
entirely at the edges: caps/retune (M1, highest value — 8 restarts + 1 state
surgery today), parked tasks (M2 — 3 items permanently parked now), pool
refill (M3), and the model decision itself (§4, stays human by design).
M1+M2+M3 remove ~90% of observed manual actions without touching the
fingerprint-pin, auto-approve, or gate contracts.
