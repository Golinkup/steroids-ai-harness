# MONITOR — "it ran all week, disconnected or not"

Smallest confirmation path for the 24h worker. Everything below uses existing
files/commands; nothing new is installed, no daemons added.

Facts verified 2026-12-18 (read-only): service `steroids-worker` active,
NRestarts=0, parent=systemd --user, ledger `~/.harness-completion.jsonl`
(32k rows; sources: worker-heartbeat / auto-rate / suite-file), state dir
`~/.local/state/steroids-247/` (worker-state.json, feeder-state.json,
queue.json), pool = 27 goals (`queue-day4-1..27`), feed interval 85 min.

---

## 1. Daily one-command health check

Tested script: `/tmp/opencode/week24/steroids-health.sh` (copy it to a durable
dir, e.g. `~/Projects/steroids-ai-harness/infra/unattended/steroids-health.sh`,
then `bash` it any time). Read-only: reads worker-state.json, the ledger, and
`bin/steroids-feeder.mjs --status`; writes nothing, spawns nothing.

Real output from today:

```
worker:       active NRestarts=0
deadline:     7.7h left (2026-12-18T06:47:11.197Z)
last tick:    5s ago | task: queue-day4-7 | attempts: {"queue-day4-2":14,...,"queue-day4-7":4}
last score:   auto-ses_d79f... score=100 | goals done in 24h: 29
next feed:    queue-day4-8 nextAt=2026-12-17T23:30:14.388Z
```

Interpretation: `active` + `NRestarts=0` + tick age < ~60s + deadline in the
future + a score row within 24h = it ran, with or without a chat tab (linger +
systemd parent make disconnects irrelevant; `verify-24h-alive.mjs` proves the
parent). `nextAt` in the past with `DUE-NOW` = feeder pacing overdue, check §4.

Core of the script (single `node -e`, no deps):

```js
const {execSync}=require("child_process"),fs=require("fs");
const H=process.env.HOME,D=H+"/.local/state/steroids-247";
const sh=c=>execSync(c,{encoding:"utf8"}).trim();
const w=JSON.parse(fs.readFileSync(D+"/worker-state.json","utf8"));
const led=fs.readFileSync(H+"/.harness-completion.jsonl","utf8").split("\n")
  .filter(Boolean).map(s=>{try{return JSON.parse(s)}catch{return null}}).filter(Boolean);
const ar=led.filter(r=>r.source==="auto-rate").pop()||{};
const done=new Set(led.filter(r=>r.source==="auto-rate"&&r.complete===true
  &&Date.now()-Date.parse(r.ts)<864e5).map(r=>r.taskId)).size;
const j=JSON.parse(sh("node "+H+"/Projects/steroids-ai-harness/bin/steroids-feeder.mjs --status"));
console.log("worker:",sh("systemctl --user is-active steroids-worker"),
  "NRestarts="+sh("systemctl --user show steroids-worker -p NRestarts --value"));
console.log("deadline:",((Date.parse(w.deadlineAt)-Date.now())/36e5).toFixed(1)+"h left",
  "| lastTick:",Math.round((Date.now()-Date.parse(w.lastTick))/1000)+"s ago",
  "| task:",w.currentTaskId||"-");
console.log("last score:",ar.taskId,"score="+ar.score,"| goals done 24h:",done);
console.log("next feed:",j.next?j.next.id+(j.due?" DUE-NOW":" nextAt="+
  new Date(Date.parse(j.state.lastFedAt)+j.intervalMs).toISOString())
  :"POOL EXHAUSTED ("+j.state.nextIndex+"/"+j.poolSize+")");
```

## 2. Proposed daily verify timer — NOT installed, owner enables

Prerequisite (owner action, see §3): move `/tmp/opencode/verify-24h-alive.mjs`
to a durable path first, e.g.
`~/Projects/steroids-ai-harness/infra/unattended/verify-24h-alive.mjs`
(`/tmp` is wiped on reboot; a timer pointing there dies silently after one
reboot).

`~/.config/systemd/user/steroids-verify.service`:

```ini
[Unit]
Description=Daily 24h-steroids-worker liveness verification (8 TAP checks)

[Service]
Type=oneshot
ExecStart=/usr/bin/node %h/Projects/steroids-ai-harness/infra/unattended/verify-24h-alive.mjs
StandardOutput=append:%h/.local/state/steroids-247/verify-24h.log
StandardError=append:%h/.local/state/steroids-247/verify-24h.log
```

`~/.config/systemd/user/steroids-verify.timer`:

```ini
[Unit]
Description=Run steroids-verify.service daily at 07:00

[Timer]
OnCalendar=*-*-* 07:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

Owner enables with:

```bash
systemctl --user daemon-reload
systemctl --user enable --now steroids-verify.timer
```

Notes: `Persistent=true` runs a missed check at next boot (reboot-proof).
`append:` is supported on this systemd (v262), so results accumulate in
`~/.local/state/steroids-247/verify-24h.log` — one `tail` shows the week.
Caveat: the `reboot-self-recovery` check requires a post-boot score-100 ledger
row; on a day with zero completed work it fails honestly — that is a signal,
not noise. Do not "fix" it by loosening the check.

## 3. Where evidence lands / /tmp durability

- Harness screenshots are ALREADY durable: `harness-shot.mjs` and
  `visual-compare.mjs` write every capture under `$HOME/HARNESS-SHOTS/` and the
  evidence records (`*.evidence.json` + sha256) live beside the task files in
  `~/HARNESS-TASKS/`. The ledger `~/.harness-completion.jsonl` is durable.
  Nothing in the worker's own evidence chain needs moving.
- `/tmp/opencode/` is scratch and is wiped on reboot. Currently there:
  `verify-24h-alive.mjs`, `check-reboot-recovery.mjs` (the verifiers themselves
  — must survive a week), `24h-week-evidence.png` + `evidence-page.html`
  (owner-facing copies, fine to lose), `chrome-headed/` profile, `watchdog-*.log`.
- Recommendation (written only, no moves made): copy the two verifier scripts
  into `infra/unattended/` (already exists in the repo) and point the §2 timer
  at that copy. Keep producing owner-facing screenshots in `/tmp/opencode/` as
  a convenience copy; treat `~/HARNESS-SHOTS/` + the ledger as the canonical,
  week-surviving evidence.
- Minor observation: `~/.config/systemd/user/steroids-worker.service.d/brain.conf`
  line 5 logs `Missing '=', ignoring line` at every start — harmless but worth
  a one-line fix by the owner.

## 4. Distinguishing idle / stuck / brain-quota from the journal

Actual event names in `bin/steroids-worker.mjs`: one `{"event":"tick",...}` line
per poll with `tick` ∈ `done|claimed|busy|working|not-pending`, `action` ∈
`none|adopted|resumed|claimed|cleared`, optional `brainExit`, `score`, `capped`
(`goal-attempts|calls|cost`), `selfFed`, `selfFeed:{reason:feed-error|pool-exhausted}`;
plus `{"event":"window-renewed"}` (in-process 24h window reset) and
`{"event":"fresh-window"}` (startup after expired deadline). Brain/quota error
TEXT is captured by spawnSync and never reaches the journal — only `brainExit`
does — so quota needs the direct probe in (d).

(a) What is it doing right now — idle vs working mix:

```bash
journalctl --user -u steroids-worker -n 40 --no-pager | grep -oE '"tick":"[^"]+","action":"[^"]+"' | sort | uniq -c
```

All `not-pending`/`none` → idle path (go to b). `working`/`resumed`/`adopted`
with rising `calls` in worker-state.json → working.

(b) Idle because pool exhausted (healthy) vs pacing overdue (check feeder):

```bash
journalctl --user -u steroids-worker --since today --no-pager | grep -E 'pool-exhausted|"selfFed"' | tail -5
node ~/Projects/steroids-ai-harness/bin/steroids-feeder.mjs --status
```

`"selfFeed":{"reason":"pool-exhausted"}` or feeder status `nextIndex==poolSize`
(27/27) with empty `next` = pool empty by design, worker idling is correct.
`due:false` with a future `nextAt` = normal 85-min pacing. `due:true` sitting
for hours = feeder not being invoked by ticks (then check (c)).

(c) Stuck — attempt caps or repeated tick errors:

```bash
journalctl --user -u steroids-worker --since today --no-pager | grep -E '"capped"|tick error' | tail -5
```

`"capped":"goal-attempts"` = that task burned all 5 attempts (MAX_GOAL_ATTEMPTS)
and is being held; cross-check `goalAttempts` in worker-state.json (e.g.
`queue-day4-2: 14` means it kept being retried across windows). `tick error:`
lines = queue/brain plumbing failure, not pool idleness.

(d) Brain quota failure (brainExit non-zero; quota text is NOT in the journal):

```bash
journalctl --user -u steroids-worker --since today --no-pager | grep -oE '"brainExit":[^,}]*' | sort | uniq -c
```

Any non-zero count → probe the brain directly (one model call, fail-closed):

```bash
node ~/Projects/steroids-ai-harness/scripts/brain.mjs chat -p "Reply OK" -t -o /tmp/brain-probe.json; echo exit=$?
```

`exit=0` + `/tmp/brain-probe.json` written = brain healthy (failure was
task-specific). Non-zero exit prints `brain: failed after retries (...)` with
the raw error — `429|quota|exceeded|overloaded` in it = quota/rate-limit wall
(the 2026-12-15 muse-ember failure mode; current pinned model is
`nvidia/stepfun-ai/step-5-preview` via NIM :4000, which does not have that wall).

(e) Budget-window lifecycle over the week (proof it kept renewing, not just ran once):

```bash
journalctl --user -u steroids-worker --since "-7 days" --no-pager | grep -E 'window-renewed|fresh-window' | tail
```

Each `window-renewed` = a 24h deadline expired and a fresh one started in-process
(the fix that keeps `Restart=on-failure` from going permanently dead).

---

Bottom line for the owner, no chat tab needed: run §1 daily (or enable the §2
timer and `tail ~/.local/state/steroids-247/verify-24h.log`), and on any red
flag use §4(a)→(e) to tell idle-exhausted from stuck from quota.