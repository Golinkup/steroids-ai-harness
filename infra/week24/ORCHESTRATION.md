# ORCHESTRATION — 24h non-stop agent wave on steroids-ai-harness

Owner directive: work the steroids AI harness 24h straight, non-stop, by fanning out
agents; the director session is the ORCHESTRATOR (brief → fan-out → fan-in → gate →
next wave). The steroids-worker systemd service is a SEPARATE unattended engine
(116-goal pool, ~85min pacing) — agents never touch it except escalation fixes.

## Rules (every wave, every tick)
1. Agents: model `nvidia/qwen/qwen4-35b-a3b` (owner), READ-ONLY on repo+services,
   write ONLY under /tmp/opencode/week24/. Max 4 per wave, disjoint scopes —
   EXCEPT the BEST initiative (owner word 2026-12-18 "maybe 8"): wave-11 runs 8.
   EVERY brief must carry a CURRENT-STATE digest (pool size, denylist state,
   guard/wall/compaction fixes, suite counts, worker deadline) and the standing
   instruction: the live tree is the truth — re-read current source before
   proposing; earlier wave docs may be stale; verify with the repo's own
   read-only tools (run.mjs status/gate verdict, node --test) where useful.
   Owner rule 2026-12-18: latest agents use the latest harness.
1c. Wave-5 collision lesson: shared propose/REVIEW.md got overwritten by a
   concurrent agent. Every agent writes REVIEW-<topic>.md (unique name);
   director reconciles. Observed fix: observability REVIEW moved to
   REVIEW-wave5-obs-log.md byte-for-byte.
1b. Owner rule 2026-12-18 "use vega not laya": decisions and verification run
   through the HARNESS gate path (vega-gated executed checks, gate/auto-rate
   verdicts, LOCAL_PASS/LOCAL_FAIL). The laya advisory layer (LAYA skill routes,
   askLaya — no production caller per A45 trace) is NOT authoritative for any
   stop/continue/fix decision; agents and director cite gate+probes, never
   laya advice. laya-rate.mjs stays the deterministic TAP rater (checks execute;
   a model cannot approve) — that is the rater, not the advisory, and stays.
2. Director fans in: re-verify every claim with own probes; integrate into PLAN.md
   head; append a status line here. No claim lands without a file:line or command
   output behind it.
3. Gates: worker evidence = verify-24h-alive.mjs 8/8 + auto-rate 100 + gate
   LOCAL_PASS. Agent waves: REGRESSION suite green OR failures classified+fixed.
4. Never: commit/push (owner commits), restart services except escalation fix,
   ask the owner questions (escalate only per §Escalation), fan out >4 agents.
5. Quality: run quality-check.mjs on every NEW worker-written doc each tick;
   LIKELY-SOUP → flag for human spot-read + re-feed that goal via queue repin.

## Wave status
- wave-1 (DONE, delivered): GOALS.md (111 goals), RESILIENCE.md, BRAIN.md, MONITOR.md.
  Outcome: 4-fix brain/worker package landed; 95 goals loaded into feeder pool.
- wave-2 (DONE, all 4 fanned in 02:0x SAST): REGRESSION (suite green?),
  EDIT-AUDIT (adversarial review of the 4 live edits), POOL-INTEGRITY (116-goal
  static validation), QUALITY (spot-read rubric + checker, calibrated baseline).
- wave-3 (DONE, all 3 fanned in + applied by 02:3x SAST):
  (a) worker-semantics.test.mjs + brain-semantics.test.mjs (pin decide()/cap/
  release/not-pending + brain success semantics + attempts-ordering regression);
  (b) denylist anchored-regex fix + both-direction tests + full-pool flip scan;
  (c) work-loop.mjs:428 240000 hardcode + loop-agent wall derivation from
  BRAIN_TIMEOUT_MS (invariant: wall >= 3*TIMEOUT + backoff margin).
  Director applies each on fan-in with backup + node --check + npm test + restart
  if worker code. EDIT-AUDIT NEEDS-FIX (cap spin) ALREADY APPLIED in-tick:
  cappedIds + decide() refusal + attempts-after-caps (backup .bak-20261218-020x,
  suite 320/0/3, worker reloaded idle).
- wave-2 leftover (QUEUED after wave-3 fan-in): docs link-hygiene pass on day4
  docs; re-rate + gate; ~/.claude/settings.json:35,189-193 dead muse-ember entry
  -> OWNER FLAG (owner's file, not edited by us).
- wave-4 (DONE, 3/3 fanned in by 02:5x SAST): growth hygiene (rotation proposal
  held for owner-enable), docs link-hygiene (applied: recursive suite + stale
  content fixes), post-week pipeline (day12 splice applied: pool 128; 16 optional
  held as reserve in propose/post-week-goals.json until pool <3 days left).
- wave-5 (RUNNING at 02:5x SAST): runbook dry-run, observability-jsonl,
  coverage-gap map, reserve re-verification.
- wave-6 (BUILD, dispatched 03:0x SAST, propose-only diffs director applies
  with backup + gate): ROADMAP D2 json-check runtime implementation (the day12
  test demands behavior that may not exist yet) + ROADMAP/FEATURES gap scan for
  the next 2 implementable code items with tests. Precedent: director-implemented
  loop-budget + evidence pack (PLAN 2026-12-16) with owner commits.
- wave-7+ (QUEUED): day5+ doc quality spot-checks as worker lands them (tick
  step); reserve-splice decision when pool <3 days (~2026-12-21); owner-enable
  items (ledger rotation timer, monitor timer, muse-ember settings entry);
  more BUILD waves from wave-6 fan-in results.

## Tick checklist (orchestrator, every 3h)
1. PLAN.md head + this file.
2. Worker: is-active, NRestarts, last tick age; MONITOR.md probes for
   pool-exhausted / capped / brainExit storms.
3. Fan in new week24/*.md (verify → PLAN → status line here).
4. quality-check.mjs on new worker docs since last tick.
5. Dispatch next wave per status above.
6. Escalation only: see below.

## Escalation (act, don't ask)
- EDIT-AUDIT/REGRESSION NEEDS-FIX or LOCAL_FAIL gate → fix in-tick with backup +
  syntax gate + (worker code only) restart; record in PLAN.
- Pool exhausted or capped storm → load optional buffer goals / repin per MONITOR.
- Brain supply down (brainExit storm + proxy /health bad) → pause wave dispatch,
  probe :4000 GET-only, record; do NOT swap brain model without owner word.

## Status log (append-only)
- 2026-12-18 01:55 SAST wave-2 dispatched (4 agents, qwen).
- 2026-12-18 02:0x SAST orchestrator automation created: aut_2866a8c33001qdEpTQR7ALDsiy,
  every 3h, prompt→ses_d79f12c67…, next due 04:50 SAST. Owner word was "orchestrate
  the agents / 24h straight non-stop fanning out agents" — tick = checklist above.
- 2026-12-18 03:4x SAST wave-11 BEST INITIATIVE (owner "make steroids the best
  ... end to end ... insane ... maybe 8 agents"): 8 agents dispatched to
  week24/best/; fan-ins landed: COMPARE-CLAUDE-CODE (top-5 port tricks; CC wins
  hook breadth/context economy, steroids wins verifiable completion), COMPARE-OSS
  (10-harness matrix; top-5 loop tricks; 8 anti-port honesty items), LETTA-DEEP
  (5 adopt patterns + 2 NEW steroids bugs: heartbeat-after-lock-theft
  worker.mjs:310-313; pid-reuse lock identity), FEATURE-AMBITION (ranked 10 +
  sequencing Trust→Self-heal→Throughput→Self-direction), END-TO-END-AUDIT (chain
  already unattended on happy path; M1-M8 manual steps; owner word stays for
  brain swap), PERF-SCALE (utilization 8.3% — PACING is the bottleneck; interval
  fix + K=3 lanes design + 2 queue bugs), PROOF-SUPERIORITY (baseline: false-done
  6/6 vs 0/6, 18.5h longest unattended, ~48k executed checks, 494/504 clean
  verdicts; benchmark design with pre-registered criteria). QUALITY-CEILING
  (#7) still running.
- 2026-12-18 03:4x SAST DIRECTOR ACTIONS FROM BEST FAN-INS: FEEDER_INTERVAL_MS
  5100000→1200000 (brain.conf; measured 4x yield; day4-10 self-fed immediately
  at restart 01:49:07Z); worker renewal now PRESERVES lastFailures (FEATURE-
  AMBITION #4 bug class; suite 387/0/4, restart clean); day12-8 goal-text id
  regex patched to accept gap- ids; reserve-fixed.json reordered day14-before-
  day13 (drop-first); wave-12 dispatched to implement PERF-SCALE §2(a) lanes +
  BUG-1 pickSession-inside-lock + BUG-2 fixed .tmp name + TTL 30→45min + 5
  acceptance tests (propose-only diff, director applies after gate).
- 2026-12-18 03:3x SAST wave-9 fan-in #2 (pool forecast) CLOSED: exhaustion
  2026-12-25T01:30:33Z (pool dry), reserve trigger nominal 2026-12-22T01:15Z,
  with-reserve last feed 23:10Z (~49min short of Dec-25 horizon → SPLICE
  REQUIRED); no permanent starvation in 4 traced scenarios; order KEEP; latent
  cross-process feed race harmless while feeder service dead; reserve doc pin
  strings corrected for the 128-pool (§4.3-4.4).
- 2026-12-18 03:3x SAST wave-9 fan-in #1 (orphan verdicts) APPLIED + closed:
  error-chain.mjs KEEP-DOCUMENT (ROADMAP B9 builds on it; keep day6-12/day8-4);
  vm-lessons.mjs RETIRE-FROM-PLAN → day6-9 + day8-13 DROPPED from WEEK
  (positionally safe: WEEK entries, index ≥21), pool 130→128, pin re-bumped ×3,
  GOALS.md §264/§560 marked DROPPED (regen-proof), backups .bak-20261218-033x.
  Suite 387/0/4; worker reloaded idle NRestarts=0. Files stay on disk (owner
  commit decision for any deletion; §5.1 lists paths + nothing-breaks).
- 2026-12-18 03:2x SAST wave-8 fan-in #2 (day4-9 stall) CLOSED + FIX APPLIED:
  verdict NEEDS-ACTION (timeout config) but item SELF-RESOLVED: at 01:23:59Z the
  executed checks passed score=100 (killed brain launch had left docs/denylist.md
  written; checks are the authority, brainExit is not) → hold cleared 01:27:40Z,
  queue status done. Root cause of the waste: model latency drifted above the
  200s BRAIN_TIMEOUT_MS default from ~23:30Z (9/9 launches SIGTERMed at exactly
  200s). FIX: brain.conf Environment=BRAIN_TIMEOUT_MS=420000 (derived wall
  max(660000, 3xBT+3000) = 1263000 = 21.1min < 30min worker/lease bounds),
  daemon-reload + restart in idle window, NRestarts=0, idle tick confirmed. No
  state edits needed (cappedIds empty, attempts 5 < 40, lastFailures kept for
  retry context). Correction: the "~2.5h stall" in the brief was a UTC/SAST
  mixup — real elapsed ~31min. Optional follow-ups queued: rater misclassifies
  docs goals as "capture screenshot evidence"; worker swallows brain stderr into
  tick JSON (diagnosability gap).
- 2026-12-18 03:2x SAST wave-8 fan-in #1 (concept-pins) APPLIED + closed: all 7
  green tests were self-contained copies (zero repo imports) — suite greenness
  said nothing. Fixes applied: predictions tautology → test.skip (identity
  assertion can never fail); artifacts local renderFailure renamed
  renderFailureWithArtifacts (stopped shadowing real verify.mjs one) +
  PINS-PLANNED header; permissions.test gained a REAL pin importing
  harness/denylist.mjs isProtectedPath/blockedCommandReason (kills drifted
  duplicate); PINS-PLANNED headers on done-badge/tool-allowlist/
  evidence-retention/session-resume (retired token scheme noted; real resume =
  checkpoint IDs). Orphan flag confirmed: vm-lessons.mjs + error-chain.mjs zero
  importers → wave-9 verdict agent. Suite 387/0/4 after (skip +1, real pin +1).
- 2026-12-18 03:1x SAST wave-7 fan-in (day4-doc deep spot-read) APPLIED + closed:
  114 claims → 103 VERIFIED / 9 MISMATCH / 2 UNVERIFIABLE. 10 doc sites applied
  with backups .bak-20261218-0316: gate-cache.md ×5 (VM-removal framing: run.mjs
  gate does NOT read cache; maybeRefresh() zero callers; re-rating = rateTask()
  at claim, gate only evaluates), fingerprint.md:60 (pin sidecar = queue pin()),
  brain-adapter.md:46-48 (killed = null status + .signal), feeder.md ×3 (any
  in-flight blocks feed; pool = 21 day4 + week + gap = 130; extension = POOL_RAW/
  WEEK). docs suite 4/4; all 4 docs' own pool-goal checks re-pass (172/159/109/55
  lines). lease-heartbeat.md 23/23 clean — no changes.
- 2026-12-18 03:1x SAST wave-6 fan-in #2 (roadmap build scan) APPLIED + closed:
  build6-full.diff on live tree — (1) readLedgerTail() bounded tail-read for the
  tick's stall loop (62ms×2/tick under queue lock → windowed; FREEQUEUE_LEDGER_
  TAIL_BYTES knob; 5 tests), (2) content-addressed vision cache keys sha256
  (ROADMAP LA7; stale-caption-as-fresh-evidence fixed; 4 tests). 9/9 new +
  compat 38/0 + npm test **387/0/3**; steroids-queue.service restarted (serve-
  restart-safe per audit). Scan honesty: ROADMAP stale on L2/S2/G4/M1 (shipped);
  resume.mjs orphan confirmed.
- 2026-12-18 03:0x SAST wave-5 fan-in #3 (coverage map) closed + gap splice:
  catalog EXHAUSTED honestly — 2 gap goals (queue-seal.md, runner-lock.md docs)
  spliced → pool **130**, pin bumped, test-name cosmetic fixed. 2 THIN excluded;
  2 dead-code deletion candidates (harness/core/resume.mjs, mcp/prompts.mjs —
  zero importers) LEFT for owner commit decision; 7 concept-pin tests flag →
  wave-8 analysis agent; vm-lessons/error-chain importer check → wave-8.
  Splice order when pool <3 days: gap → day14 → day13 (drop-first).
- 2026-12-18 03:1x SAST OWNER DIRECTIVE "use vega not laya / vega should rate
  the job / no stopping until target reached" EXECUTED:
  (1) VEGA WORKING (live probe): POST :8766 /v1/systemone model=vega → structured
  verdict (choice read, conf 0.78, conformal set, abstain false, route auto);
  laya-serve.service active; engine default since 2026-12-11 (README:114).
  (2) DOCS VEGA-FIED (9 sites): ROADMAP §3 title + LA10 (rating authority =
  executed checks + gate, vega-gated), CLINE-PLUGIN ×3 (Vega advisory/check-ins/
  server), README table row, INSTALL rater row (authority note), reference.md:273,
  skills-authoring.md:55. Real filenames (laya-rate.mjs, laya-serve, laya-core.mjs)
  kept accurate — they are mechanics; vega is the decision engine + authority.
  (3) NO-STOP ENFORCEMENT EVIDENCED: completion-loop-gate.test 7/7 (plugin blocks
  stop until gate passes), done-contract 43/43 (fail-closed), worker auto-rate
  closes only score>=90, denylist refuses gate/laya-rate self-rating checks.
  (4) D2 BUILD FAN-IN APPLIED: json-check runtime already existed (digest stale);
  agent's pivot = 5 fail-open gaps fixed via done-json-runtime.diff
  (verify.mjs +17/-3, contract.mjs +11/0; timeout_s NaN crash, path walk, vacuous
  pass, exists:"false") — 51/51 (8 new + 43), suite 378/0/3. Backups kept.
- 2026-12-18 03:0x SAST wave-5 fan-in #1 (observability jsonl) APPLIED + closed:
  writer-side 64MiB rename-cap patched into all 4 plugin files (observability.js
  + completion-loop.js twins), backups .bak-20261218-0258; VERIFIED LIVE: run.mjs
  status invocation rotated 223,060,797B → .1, new file 183B; hard ceiling 128MiB
  (one .1 gen). Running OpenCode server (PID 7748) keeps old code until OWNER
  restart — flagged, not done by us. npm test 370/0/3 after.
- 2026-12-18 03:0x SAST wave-5 fan-in #2 (reserve re-verification) received +
  closed: 16/16 PASS (0 denylist refusals ×48 checks ×2 forms, targets absent +
  non-colliding vs 128 pool + 158 queue items, CHECK-CONTRACT present, splice
  dry-run on temp copy 128→144 clean). reserve-fixed.json byte-identical to
  catalog (no EXCLUDEs). reserve-splice-procedure.md = zero-thought runbook for
  ~Dec 21 (pin bump 128→144 documented). REVIEW collision resolved via unique
  name (rule 1c). Worker observed self-feeding day4-9 during verification
  (nextIndex 8→9) — append-only splice immune.
- 2026-12-18 02:5x SAST wave-4 fan-in #3 (post-week pipeline) applied + closed:
  honest 28-goal catalog (12 new verified day12 goals — mcp/vm-cli/claude-hook/
  done-json/pool-integrity/denylist-adversarial tests + 6 uncovered-surface docs;
  16 optional carry-forward held as RESERVE, not spliced — splice-once rule).
  day12 spliced: pool 116→128 (~7.0 days unsupplied ≈ through ~2026-12-25);
  pins bumped; worker-self-feed 3/3; npm test 370/0/3; worker reloaded idle,
  day4-9 due ~8min. day14-7 L-effort flagged (feeds last; long task just delays
  next feed — interval paces feeds, not runs).
- 2026-12-18 02:4x SAST wave-4 fan-in #2 (docs link-hygiene) applied + closed:
  links CLEAN (0 broken of 75; 2 dir-target warns accepted); docs-test-extension
  applied (publishedDocs now recursive over docs/**+agents/**, evals/docs.test.mjs
  4/4); STALE CONTENT FIXED with backups (.bak-20261218-0238): runbook + cost-budget
  worker.env/EnvironmentFile claims → drop-in truth (smoke.conf/brain.conf);
  Restart=always → on-failure; deadline bullet rewritten to in-process
  window-renewed semantics (runbook, cost-budget, session-resume); npm test 370/0/3.
  Skipped optional note (deployed caps differ from source defaults table) — flag
  for owner. Housekeeping deferred to owner commit: delete/gitignore *.bak-* before
  git add docs/; new docs not yet indexed from guides.md/reference.md.
- 2026-12-18 02:4x SAST wave-4 fan-in #1 (ledger/journal growth) received, NOT
  applied by design: hybrid rotation (weekly user timer + size gate, 1 generation)
  units included verbatim in week24/propose/rotation-proposal.md — OWNER-ENABLE
  item (same semantics as MONITOR timer), deferred because current sizes (6.6M
  ledger @ ~62-83ms/read, 93.5M capped journal) do not threaten the week and
  rotation mid-run adds moving parts. Verified independently: readLedger 32,228
  rows OK; ~/.opencode-observability.jsonl = 213M (bigger than ledger) flagged as
  follow-up (unknown writer/reader — do not truncate blind). opencode.db prune
  NOT safe to automate (owner-run stop→vacuum→start window only).
- 2026-12-18 02:3x SAST wave-3 fan-in #3 (denylist fix) applied + closed:
  CIRCULAR_CHECK re-anchored to command position (7 alternatives + exec-wrapper
  tolerance + explicit / path boundaries); 2 new refusals the old regex missed
  (steroids gate, npm run gate); evals/denylist.test.mjs 8/8 (default module path
  fixed to ../harness/denylist.mjs post-copy); smoke: 3 laya-rate path mentions
  allowed, 4 invocations refused; day5-10+day9-8 RESTORED to pool with
  CHECK-CONTRACT (restore-trap-goals.mjs), pins 114→116; npm test 370/0/3;
  worker reloaded idle (pool 116, next day4-9 ~26min). Residuals (quoted/
  indirection shapes) pinned in tests, documented REVIEW.md §5.
- 2026-12-18 02:2x SAST wave-3 fan-in #2 (worker/brain semantics tests) applied +
  closed: worker-semantics.test.mjs (31, brace-extracts REAL decide()/freshState/
  release()/readStateFile from source — fails loudly on restructure) +
  brain-semantics.test.mjs into evals/ (+ evals/fakes/ stub CLIs). Regression
  validity proven vs .bak-20261218-0114 (14/30 worker + 1/5 brain fail on old code).
  KNOWN-GAP CLOSED with director decision: killed run (status null + signal) now
  FAILS even with flushed text — fail-closed per docs/brain-adapter.md; guard
  `clean = status===0 || (status===null && !signal && !error)` in brain.mjs;
  former known-gap test active as regression pin; the agent's line-113 "killed
  + complete SUCCEEDS" test RE-PINNED to fail-closed (its rationale contradicted
  the doc's own fail-closed property). Backups .bak-20261218-022x ×2. Suite 37/37
  semantics, npm test 362/0/3 exit0. No restart (brain spawned per task).
- 2026-12-18 02:16 SAST wave-3 fan-in #1 (wall/work-loop) applied + closed:
  scripts/loop-wall.mjs wallMs(env) = override || max(660000, 3*BRAIN_TIMEOUT_MS+3000);
  loop-agent.mjs + work-loop.mjs:428 both use it (240000 hardcode gone); docs +
  package.json test:queue updated; evals/wall-invariant.test.mjs 5/5; npm test
  325/0/3 exit0; wallMs verified 660000 default / 2703000 @BT=900000. No restart
  needed (loop-agent spawned per task; next feed ~00:55Z picks it up). REVIEW.md
  trace kept: BT=900000 -> wall grows, binding caps move to WORK_LOOP_TIMEOUT_MS
  30m then lease TTL 30m w/ heartbeat starvation (spawnSync blocks loop) — noted,
  not fixed (out of scope, would need async spawn).
- 2026-12-18 02:05 SAST wave-2 fan-in #4 EDIT-AUDIT verified + closed: verdicts
  1/2/5 SAFE-WITH-NOTE, 4 SAFE, 3 NEEDS-FIX (cap release ineffective: item stayed
  active → 15s adopt→heartbeat→cap spin kept lease fresh forever, stall→repin
  never fired; + goalAttempts++ before calls/cost checks). FIX APPLIED IN-TICK:
  cappedIds map + decide() refuses capped re-adoption + attempts increment moved
  after caps + freshState carries cappedIds (backup .bak-20261218-020x). Suite
  320/0/3 exit0; worker reloaded idle NRestarts=0. Notes queued: work-loop:428
  240000 hardcode, wall not derived from BRAIN_TIMEOUT_MS, brain timeout+partial-
  text hole, ~/.claude/settings.json muse-ember entry (owner flag). Zero test
  coverage of decide()/cap/release → wave-3 (a).
- 2026-12-18 02:0x SAST wave-2 fan-in #3 POOL-INTEGRITY verified + closed: trap real
  (director re-ran blockedCommandReason: laya-rate path mentions REJECTED as circular,
  real invocations rejected, unrelated paths allowed). Fixed in one pass w/ backups:
  dropped day5-10+day9-8 (denylist CIRCULAR_CHECK false-positive on filename token =
  guaranteed 40-burn); check contract (>=40 lines / keywords / 3 tests / node --test)
  now stated in ALL 93 remaining WEEK goals (was silent on 63). Pool 114. npm test
  320/0/3 exit0; worker reloaded idle-window, NRestarts=0, next still queue-day4-9.
  FOLLOW-UP (wave-3/4): denylist.cjs CIRCULAR_CHECK needs invocation-anchored regex +
  tests pinning both directions (path mention allowed, invocation refused) — enforcement
  deliberately NOT loosened today; goals dropped instead. Advisory left open: node --test
  checks execute brain-written code (mitigated by goal text, not enforced).
- 2026-12-18 02:0x SAST wave-2 fan-in #2 QUALITY verified + closed: quality-check.mjs
  baseline re-run by director matches claims (worker-triage 15 OK, gate-cache 13 OK,
  brain-adapter 8 OK + genuine /home=1 hit, feeder 6 OK; canaries 86/67 LIKELY-SOUP).
  Detector separates degenerate-vs-good (86/67 vs ≤15) but NOT worker-vs-human
  authorship (both 6-15) — stated honestly in QUALITY.md, not tuned away. Protocol:
  100% of LIKELY-SOUP/REVIEW daily + (day mod 10) sample; bad find → lessons ledger
  via recordGateFail + re-feed + pause doc feeding after 2+/day. Currently 0 flagged.
  Tick step 4 wires it: run on every new worker doc each 3h tick.
- 2026-12-18 01:57 SAST wave-2 fan-in #1 REGRESSION verified + closed: claims
  re-verified with own probes (test :30/:60 pinned 27; brain-adapter :80-81 stale gate).
  Director fixes applied with backups (.bak-20261218-0156): pool pins 27→116 ×2 +
  comment; brain-adapter success-gate text → post-edit semantics (retry-on-failure
  only). npm test 320 pass / 0 fail / 3 skip (pre-existing z-ai skips), exit 0;
  day4-7 pinned checks re-pass (101 lines + brain/envelope/429). Coverage gaps
  (660000 wall, release()/cleared paths, brain success semantics unpinned) →
  wave-3 test-authoring scope, disjoint files.