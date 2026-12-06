<div align="center">

# Steroids AI Harness

**A deterministic completion gate + 0-token Laya router + SIM memory for coding agents — so an agent cannot say “done” until executed checks say so.**

[![Version](https://img.shields.io/badge/version-v0.0.1-blue)](VERSION)
![Node >=18](https://img.shields.io/badge/Node-%3E%3D18-339933?logo=node.js&logoColor=white)
![Stdlib only](https://img.shields.io/badge/runtime-stdlib%20only-brightgreen)
[![GitHub stars](https://img.shields.io/github/stars/Golinkup/steroids-ai-harness?style=social)](https://github.com/Golinkup/steroids-ai-harness/stargazers)

**Version: v0.0.1** · Node.js 18+ · no `npm install` · CLI first, MCP for memory

</div>

The agent harness that drives the Steroids builds. It is a **deterministic completion
gate plus a 0‑token router**:

- A **score** decides *whether* work may stop. An agent may not claim "done" while its
  active task scores below the threshold (default **90/100**).
- **Laya** — a local, open-source **SystemOne decision model** served by `laya-serve` on the Jev-compatible `/v1/systemone` endpoint — decides *how* to continue: one typed choice with calibrated probabilities in a single forward pass, **zero generated tokens**. A Laya "stop" vote below the threshold is always overridden by the objective score — the score decides *whether*, Laya decides *how*.

No human approval gate, no LLM judge, no network calls for routing.

**Local completion verdict (optional, fail-closed by default).** The gate trusts the
VM status cache and fails closed when that cache cannot be refreshed (e.g. the gate VM
is unreachable / its host key is unverified). Set `HARNESS_LOCAL_GATE=1` to decide on a
purely local verdict instead — ignoring the VM cache, never faking a VM pass: an active,
queue-*approved* task whose pin sidecar still matches, whose *executed* checks score at or
above the task threshold, with no unacknowledged prose and, when the task declares them, a
machine-verified real screenshot and visual parity. Anything missing, edited after approval,
or below threshold keeps the gate closed. Unset (default) keeps the strict VM path.
Verified live: an active task pinned at threshold 100 ran its real check (the rater scored
100 from executed TAP) and the gate opened at **100/100**.

## 60-second proof

```bash
git clone https://github.com/Golinkup/steroids-ai-harness.git
cd steroids-ai-harness
node --test evals/*.test.mjs        # executed regression suites
node harness/run.mjs status         # gate + SIM line, always exits 0
node harness/run.mjs lessons        # mine ledgers into <=3 evidence-cited rules
node harness/run.mjs gate           # exit 1 = keep working; never report complete on exit 1
```

Demo: a copy-paste browser decision example is under **Browser decision head** below. A captioned zoom/cursor video is a launch asset to add after the text proof is tidy — it is not faked with a placeholder player.

> Gate honesty: strict mode trusts the VM status cache and fails closed when it is stale/unreachable. `HARNESS_LOCAL_GATE=1` uses the local fail-closed verdict instead (active approved task + pin + executed checks at/above threshold + evidence/parity when declared). It never invents a VM pass.

## Positioning

v0.0.1 is a **way of working**, not just a competitor to one product. The
comparison set includes **Google's Harness2**, hosted System-One judges, and the
usual LLM-as-judge agent loops. No claim is made that one Laya decision is
magically smarter than theirs. What changes is the loop:

- a real Laya decision model picks the next action in one forward pass;
- an objective score gate decides when work may stop;
- **SIM memory** records every prediction before its outcome, keyed by problem.

That last part is the point: where a plain harness runs a task and forgets it,
this one **makes memory**. The **SIM ledger** (`sim-ledger.mjs`, CRSI —
arXiv:2611.18856) holds decisions, evidence, lessons and retries, so the next
run starts from what the last one learned. No retraining, no external memory
service — that is how it gets smarter over time.

```bash
sim report                 # open problems, stale attempts, pending notes
node harness/run.mjs status  # current gate + SIM line
```

The install also adds a **`steroids` primary agent** to OpenCode's agent picker,
next to Build and Plan. It runs the harness at task start and uses the memory
tools below.

The harness also exposes its memory as an **MCP server** named `steroids`, so
the harness and its memory are visible inside OpenCode alongside other MCP
servers (`opencode mcp list`). Tools: `steroids_memory_report`,
`steroids_memory_list`, `steroids_memory_inbox`, `steroids_memory_note`,
`steroids_memory_propose`, `steroids_memory_record`, `steroids_memory_audit`.
SIM remains the name of the internal ledger (`sim-ledger.mjs`), not the harness.

Register it in `~/.config/opencode/opencode.json`:

```jsonc
{
  "mcp": {
    "steroids": {
      "type": "local",
      "command": ["<node>", "/path/to/steroids-ai-harness/steroids-mcp.mjs"],
      "enabled": true,
    },
  },
}
```

## Comparison set (verified 4 Dec 2026)

**No head-to-head benchmark of this harness against the projects below has been run here.** These are primary-source facts, not a ranking, and no claim is made that this harness is "better":

| Project | What it actually does | Primary source |
|---|---|---|
| Harness² (`google-research/harness2`) | Recursive agent harnessing with **frozen model weights**: task-level Propose–Probe–Compose plus a persistent improvement harness. Reports gains up to 11.5 pts on WorkBuddy-Bench, 4.5 on JobBench and 11.8 pp LAB partial-pass. Apache-2.0, Python 3.12 + `uv`. | [README](https://github.com/google-research/harness2) · [BENCHMARKS.md](https://github.com/google-research/harness2/blob/main/docs/BENCHMARKS.md) |
| System-One decision models (TypeSafe **Jev**, open **Laya** via `laya-serve`/Ollama) | Typed choices with calibrated probabilities in one forward pass, **zero generated tokens**; Jev and Laya share the `/v1/systemone` wire format. | [Laya on Ollama](https://ollama.com/library/laya:latest) · [TypeSafe on Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev) |
| SIM / CRSI (arXiv:2611.18856) | Self-Improvement Memory groups harness edits by recurring problem with rationale, predicted **and** observed outcomes and evaluation context. Reports +2.36 points on average over harness-only continuation across ten coding runs (`p=0.003`). | [arXiv:2611.18856](https://arxiv.org/abs/2611.18856) |

This harness **runs an open SystemOne decision model (Laya) locally** over the Jev-compatible `/v1/systemone` wire format, and adds a local CRSI-style SIM ledger and a deterministic score gate. It does **not** ship Harness²'s benchmark suite, use a hosted judge, or reproduce their reported gains.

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
evals/                         harness-score.mjs (scoring core) + regression suites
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

Verify the clone (still no `npm install` — stdlib only):

```bash
node --test evals/*.test.mjs   # 30 tests, 30 pass — glob form; `evals/` alone is broken
```

### Host layout

This is a snapshot of a set of tools that normally run **from the host home directory**.
The repo adds `evals/harness-score.mjs` so both entry points run from a plain clone;
on a host the same files live at:

```
~/.steroids/harness/          <- harness/        in this repo
~/.steroids/harness/plugins/  <- harness/plugins/ (symlinks to ~/.config/opencode/plugins/)
~/evals/harness-score.mjs     <- evals/          in this repo
~/bin/steroids-queue.mjs      <- bin/            in this repo
~/.local/state/steroids-247/  <- queue worker state
```

`run.mjs` prefers `~/.steroids/harness/...` for its own state, so run it against a
scratch `HOME` while the real harness is still installed elsewhere:

```bash
mkdir -p /tmp/steroids-smoke
HOME=/tmp/steroids-smoke node harness/run.mjs context
HOME=/tmp/steroids-smoke node bin/steroids-queue.mjs list
```

Both were verified to run clean from a fresh clone this way.

### Known gaps (snapshot, not the installed harness)

- `harness/plugins/*.js` import `auto-rate.mjs` / `denylist.mjs` by **relative** sibling
  path (`../auto-rate.mjs`, `../denylist.mjs`), so they load from a plain clone as
  long as those siblings are present. On a host the same files live under
  `~/.steroids/harness/`. Older snapshots used an absolute `$HOME` path, which is
  why some historical notes still mention that failure mode.
- Older notes said the eval suites stayed in the `steroids` repo because they imported
  siblings that lived beside them there. That is no longer true: the three suites in
  `evals/` (`auto-rate-regression`, `evidence-regression`, `scoring-regression`) are
  self-contained — they import only `./harness-score.mjs` and `../harness/*.mjs`
  siblings that are in this repo — so they run from a plain clone:
  `node --test evals/*.test.mjs` → 30 tests, 30 pass, 0 fail (Node v24.22.0).
  Use the glob form; the directory form `node --test evals/` fails with
  `MODULE_NOT_FOUND` on Node ≥ 20 (Node treats the directory as a test-file entry).
- There are two copies of `evals/harness-score.mjs` on the authoring host; this one is
  the live copy that `run.mjs` imports (the older copy in `steroids/harness/evals/` is
  missing `taskFileFor`, `taskPolicy` and `proofOf`).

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
node harness/run.mjs browser --goal <text> --elements <file.json> # Laya picks the next browser action
node harness/run.mjs status                                      # one line, always 0
node harness/run.mjs doctor [--json]                             # node/files/MCP/gate/queue/Laya/REA diagnosis; exit 1 = fail or gate closed

node bin/steroids-queue.mjs add "goal" --checks "cmd: <shell>"   # queue one task; a human approves/pins it before it can pass
```

## Browser decision head

Picking the next browser action is a decision, not a generation task. `browser`
hands the goal, page text, action history and the page's element table to the
real Laya server as one typed `choice` question, and gets back a single action
with calibrated probabilities in one forward pass (`output_tokens: 0`).

```bash
cat > /tmp/elements.json <<'JSON'
[{"label":"From","role":"textbox","value":""},
 {"label":"To","role":"textbox","value":""},
 {"label":"Search flights","role":"button","value":""}]
JSON

node harness/run.mjs browser --goal 'book a flight to Nairobi' \
  --elements /tmp/elements.json --page 'Flight search form'
# {"action":"click","element":3,"label":"Search flights","confidence":0.58,...}
```

By default the command **decides only** — it never clicks. The caller owns the
browser and executes the returned action. This keeps the harness free of browser
dependencies and works with the English checkpoint alone. The full option list
(label, role, current value) goes into the choices, not into the state — that is
the input format that makes a decision head work.

To let the harness execute too, attach a W3C WebDriver session and add
`--execute`. This needs a running WebDriver endpoint (`safaridriver` listening
on `127.0.0.1:4444`, or any W3C endpoint via `WEBDRIVER_URL`); the command
reuses a persistent session from `~/.steroids/browser-session.json`, so once a
session is up an agent runs one command with no manual WebDriver setup:

```bash
node harness/run.mjs browser --execute --goal 'click the Search button' \
  --url http://127.0.0.1:8899/page --steps 1   # add --session <id> to pin one
```

The executor uses Node `fetch` only (no Python/Playwright dependency): it reads
the page's element table, asks Laya for one action, then clicks or types it and
repeats until DONE or `--steps`, poll-waiting for SPA hydration and re-reading
once on a DOM-race before each click.

Verified against the live Laya server: the **decision head** is end-to-end — a
synthetic element table returned `{action:"click", element:1 "Search flights",
confidence:0.44, model:"laya-rl-agent"}` in a single forward pass. The physical
`--execute` click additionally needs a live WebDriver session, which is not
running by default, so it is not exercised here.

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

## Launch-ready checklist

- [ ] Add `LICENSE` (owner chooses terms; none is committed yet)
- [x] `doctor` command (`node harness/run.mjs doctor [--json]`) — environment + gate diagnosis; global `--json` for `status` / `gate` still pending
- [ ] Captioned demo video/GIF (zoom + cursor) linked from the demo section above
- [ ] MCP read-only resources (`steroids://plan`, `steroids://lessons`, `steroids://gate`, `steroids://status`) after `doctor`
- [ ] Expand GitHub topics + upload a social preview image
- [ ] Awesome-list submissions after license + demo land