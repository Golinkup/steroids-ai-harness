# Doc quality spot-read protocol (week 24)

Companion tool: `quality-check.mjs` (same dir). The brain's doc goals are verified only by
`wc -l >= 40` + keyword greps (`bin/steroids-feeder.mjs` POOL), so keyword soup or a
heading-only stub passes them (GOALS.md risk #1). This protocol makes the spot-read cheap.

## Run

    cd ~/Projects/steroids-ai-harness
    node /tmp/opencode/week24/quality-check.mjs docs/<day5-docs>.md

Report only — always exits 0. Files worst-first, one verdict line each: LIKELY-SOUP (>= 45) /
REVIEW (18-44) / OK (< 18), then a metrics line (rep4, uniq, kwLines, short, emptyH, dupSent,
/home, todo, w/head, fences — all shown in the baseline below).

## What to read (the 10%)

1. **Every day:** run the checker on all docs the worker wrote that day. Read 100% of
   LIKELY-SOUP and REVIEW files (expect ~0 on good days).
2. **Random sample:** plus ~10% of day5+ docs, picked deterministically so the worker can't dodge
   it: file #`(day mod 10)` of the day (day 247 -> 7th). Detector catches loud failures only.

## The 60-second check per file

1. Skim headings: does the doc explain the module's **real behavior** — what the code does,
   not a rephrasing of the goal's keywords?
2. Open the source it documents; verify 2-3 concrete claims (a constant, a function name, a
   flag default). Wrong-vs-source = bad find.
3. Is there >= 1 sentence only someone who read the code could write? All goal-reworded = bad.

## On a bad find

1. Don't edit the doc. Log it via `recordGateFail` in `harness/lessons.mjs` (ledger
   `~/.steroids/harness/state/gate-fails.jsonl`): file, score, kind (soup/stub/wrong).
2. Re-feed the goal with a stricter check: grep a term only real prose contains (an actual
   function name from the source), or swap the wc/grep goal for a test-backed one.
3. 2+ bad finds in one day: stop feeding doc goals (`WORKER_SELF_FEED=0`) until logged.

## Baseline — 2026-12-18, verbatim output (worst-first)

Canaries in `samples/` both pass `wc -l >= 40` + keyword greps — what a lazy brain run could
ship. Authorship: worker = brain-adapter, gate-cache, fingerprint, lease-heartbeat, feeder;
human = reference, worker-triage.

    QUALITY REPORT — 9 file(s), worst-first (report only, exit 0)
    
     86  LIKELY-SOUP  /tmp/opencode/week24/samples/synthetic-soup.md
          rep4=0.68 uniq=0.07 kwLines=30/50 short=0.56 bulletOnly=no emptyH=0/6 dupSent=0.22 /home=0 todo=0 w/head=45 head/100w=2.2 fences=ok lines=77 words=269
     67  LIKELY-SOUP  /tmp/opencode/week24/samples/synthetic-stub.md
          rep4=0.00 uniq=0.71 kwLines=14/15 short=0.93 bulletOnly=YES emptyH=12/19 dupSent=0.00 /home=0 todo=0 w/head=3 head/100w=33.9 fences=ok lines=58 words=56
     15  OK           docs/worker-triage.md
          rep4=0.02 uniq=0.34 kwLines=1/103 short=0.07 bulletOnly=no emptyH=0/12 dupSent=0.00 /home=0 todo=0 w/head=95 head/100w=1.1 fences=ok lines=203 words=1136
     13  OK           docs/gate-cache.md
          rep4=0.01 uniq=0.35 kwLines=1/91 short=0.03 bulletOnly=no emptyH=0/8 dupSent=0.00 /home=0 todo=0 w/head=114 head/100w=0.9 fences=ok lines=157 words=915
     11  OK           docs/fingerprint.md
          rep4=0.01 uniq=0.36 kwLines=1/98 short=0.01 bulletOnly=no emptyH=0/8 dupSent=0.00 /home=0 todo=0 w/head=132 head/100w=0.8 fences=ok lines=157 words=1057
      8  OK           docs/brain-adapter.md
          rep4=0.00 uniq=0.48 kwLines=1/53 short=0.04 bulletOnly=no emptyH=0/8 dupSent=0.00 /home=1 todo=0 w/head=76 head/100w=1.3 fences=ok lines=99 words=607
      8  OK           docs/lease-heartbeat.md
          rep4=0.01 uniq=0.40 kwLines=1/74 short=0.00 bulletOnly=no emptyH=0/7 dupSent=0.00 /home=0 todo=0 w/head=108 head/100w=0.9 fences=ok lines=103 words=755
      8  OK           docs/reference.md
          rep4=0.01 uniq=0.45 kwLines=4/102 short=0.01 bulletOnly=no emptyH=0/24 dupSent=0.04 /home=0 todo=0 w/head=44 head/100w=2.3 fences=ok lines=285 words=1058
      6  OK           docs/feeder.md
          rep4=0.01 uniq=0.54 kwLines=3/33 short=0.00 bulletOnly=no emptyH=0/5 dupSent=0.00 /home=0 todo=0 w/head=76 head/100w=1.3 fences=ok lines=50 words=378
    
    summary: LIKELY-SOUP=2 REVIEW=0 OK=7

## Honest calibration

- The detector **catches degenerate text**: soup (86) and a 58-line stub that passes the
  pool's wc check (67) sit far above REVIEW; thresholds 45/18 keep wide margins.
  (brain-adapter's `/home=1` is a genuine hit — a real path in its env-var table.)
- **It does not separate worker docs from human docs** — both live at 6-15, overlapping bands.
  Not tunable away: the five existing worker docs are genuinely good prose, so there is no
  signal to find. The cmd-check risk is about what the brain *could* emit on a bad day5 run,
  not what these files contain. Read scores as "is this text degenerate", never "who wrote it".
- Residual risk: plausible-but-wrong prose scores OK — that is what the random 10% sample is for.
  The REVIEW line (18) sits just above the real-corpus max (15, from legit repeated table rows), so
  expect occasional cheap REVIEW skims on good docs; a false-OK on subtle soup is possible.
