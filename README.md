# Steroids AI Harness

The agent harness that drives the Steroids builds. It is a **deterministic completion
gate plus a 0‑token router**:

- A **score** decides *whether* work may stop. An agent may not claim "done" while its
  active task scores below the threshold (default **90/100**).
- **Laya** (a local keyword router) decides *how* to continue. A Laya "stop" vote below
  the threshold is always overridden by the objective score — the score decides
  *whether*, Laya decides *how*.

No human approval gate, no LLM judge, no network calls for routing.

## Layout

```
harness/                       steroids harness CLI (node .mjs, stdlib only)
├── run.mjs                    main entrypoint: context / check / evidence / gate / lessons / probe / compare / craft / status
├── gate-cache.mjs             score cache for the gate
├── evidence.mjs               screenshot + evidence writer
├── lessons.mjs                mines the ledgers into <=3 evidence-cited rules
├── probe.mjs                  contrastive probe: run A vs B, keep the better one
├── vm-lessons.mjs             VM (Oracle) port of lessons
├── auto-rate.mjs              auto rating of sessions
├── ctx-shim.mjs               context shim
├── denylist.mjs               secret/path denylist
├── cline-watcher.mjs          Cline session watcher
├── core/
│   ├── rules-core.mjs         rule loading + injection text
│   ├── laya-core.mjs          the router
│   ├── gate-core.mjs          gate maths
│   ├── error-chain.mjs        "never stack an error on top of an error" debugger
│   ├── payload-shape.mjs      validates hook payloads
│   ├── vision-core.mjs        vision helpers
│   ├── rules-domain.md        the domain rules text
│   └── README.md
└── plugins/                   symlinked copies of the OpenCode plugins (real files here)

plugins/opencode/              canonical source of the six OpenCode plugins
├── completion-loop.js         context gate + ctx.session.wait() re-prompt loop
├── enforcement.js             escalation / rule enforcement
├── laya-advisor.js            Laya advisory before/after each tool call
├── laya-reasoner.js           Laya reasoning helpers
├── context-hygiene.js         small-set-of-high-signal-facts injection
└── observability.js           decision/observation ledgers

bin/steroids-queue.mjs         task worker: one goal -> 100/100 -> next goal
AGENTS.md                      the harness rules, as injected into every agent turn
```

Runtime state (`harness/state/`, `harness/hook-debug/`, `harness/vision-cache/`,
`*.log`) is deliberately **not** committed — it is generated on the host.

## Install

Requires Node.js 18+ and nothing else (stdlib only — no `npm install`).

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
```

To use as the steroids harness on a host, point `run.mjs` at `harness/` and symlink
`plugins/opencode/*.js` into `~/.steroids/harness/plugins/` (one copy, both harnesses).

### Host layout

This is a snapshot of a set of tools that run **from the host home directory**, so the
in-code paths assume the host layout, not the repo layout:

```
~/.steroids/harness/          <- harness/  in this repo
~/.steroids/harness/plugins/  <- harness/plugins/  (symlinks to ~/.config/opencode/plugins/)
~/bin/steroids-queue.mjs      <- bin/steroids-queue.mjs
~/.local/state/steroids-247/  <- queue worker state
```

Running `node harness/run.mjs ...` straight from the clone therefore resolves its state
to `~/.steroids/harness/...`, which will not exist until you install it there. To try the
CLI out of the clone without installing, point `HOME` at a scratch directory:

```bash
HOME=/tmp/steroids-smoke node harness/run.mjs context
```

### Known gaps (snapshot, not the installed harness)

- `harness/plugins/*.js` import `auto-rate.mjs` / `denylist.mjs` by **absolute**
  path (`~/.steroids/harness/…`), so those two plugins only load once the harness is
  installed there. The absolute home is baked in upstream too. `run.mjs` itself and
  `status` work fine from a plain clone.
- `bin/steroids-queue.mjs` imports `../../evals/harness-score.mjs` from the `steroids`
  repo's `harness/evals/` directory, which is **not** part of this snapshot — the eval
  suites stay with the app repo. Copy `evals/` in to run the worker standalone.

## Commands

```bash
node harness/run.mjs context                                     # rules + Laya/gate text
node harness/run.mjs check <path...>                             # exit 2 = blocked (secrets)
node harness/run.mjs evidence [--url <url>] [--sizes WxH,WxH]     # real screenshot + Laya check-in
node harness/run.mjs gate                                        # exit 1 = below threshold, keep working
node harness/run.mjs lessons [--days 30]                         # mine ledgers into <=3 rules
node harness/run.mjs probe --a "<cmd>" --b "<cmd>"                # contrastive probe, numbers decide
node harness/run.mjs compare --target <url> --build <url>        # visual parity score
node harness/run.mjs craft --target <url> --build <url>          # REA -> parity -> CRSI handoff
node harness/run.mjs status                                      # one line, always 0

~/bin/steroids-queue.mjs add "goal" [--checks a b]               # queue one task; worker runs it to 100/100
```

## How the gate works

1. Every hook payload is validated (`payload-shape.mjs`) and, if it looks like a secret
   or a blocked path, rejected (`denylist.mjs`) — exit code 2.
2. Laya classifies the situation and picks the next action (`laya-core.mjs`); its vote is
   advisory, the score is not.
3. The score comes from real evidence: screenshots, test results, diffs, ledger rows.
4. `gate` returns exit 1 while below threshold. The agent keeps working and re-runs until
   it passes, or until it is hard-blocked.

Two checks that disagree are settled with `probe` (run both, keep the better number) —
never by a model opinion.