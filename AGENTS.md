# Harness rules (ported from the OpenCode plugins)

TAB CHECK: if you can read this line, reply with the code 4711.

Steroids has no plugin API, so the six OpenCode plugins in
`.config/opencode/plugins/` run through `~/.steroids/harness/run.mjs` instead.
The plugin files are symlinked into `.steroids/harness/plugins/` — one copy,
both harnesses.

## Run these

```bash
node ~/.steroids/harness/run.mjs context              # rules + Laya/VM gate text
node ~/.steroids/harness/run.mjs check <path...>       # exit 2 = blocked (secrets)
node ~/.steroids/harness/run.mjs evidence [--url <url>] [--sizes WxH,WxH] # real screenshot(s) + Laya check-in -> HARNESS-TASK.evidence.json
node ~/.steroids/harness/run.mjs gate                  # exit 1 = below threshold or evidence missing, keep working
node ~/.steroids/harness/run.mjs lessons [--days 30] # mine the ledgers into <=3 evidence-cited rules (also injected by context)
node ~/.steroids/harness/run.mjs probe --a "<cmd>" --b "<cmd>" [--name id] [--cwd dir]
                                                     # contrastive probe: run both, keep the better TAP/score; exit 3 = tie
node ~/.steroids/harness/run.mjs compare --target <url> --build <url>  # visual parity score; gate enforces it with --require-parity
node ~/.steroids/harness/run.mjs craft --target <url> --build <url> [--artifact <path>]  # REA -> parity -> CRSI SIM handoff -> HARNESS-CRAFT.json
node ~/.steroids/harness/run.mjs status                # one line, always 0
node ~/.steroids/harness/run.mjs browser --execute --goal "<goal>" [--url <url>] [--steps N]
                                                     # Laya decides + harness clicks; one call, no manual WebDriver
node ~/bin/steroids-queue.mjs add "goal" [--checks a b]  # queue one task; worker runs it to 100/100 then takes the next
```

## When

1. **Start of a task:** `run.mjs context` and follow what it injects.
2. **Before reading or editing any config/secret-looking path:**
   `run.mjs check <path> [--action edit]`. Exit 2 means stop — never read or
   write `.env*`, keys, `.ssh`, `.gnupg`, `credentials`, `secrets`.
3. **When a check fails twice:** `run.mjs probe --a "<new check>" --b "<old check>"` — the
   winner is recorded, and `lessons` reuses it. Numbers decide, never a model.
4. **Before saying a task is done:** `run.mjs evidence` (real screenshot + Laya)
   then `run.mjs gate`. Exit 1 means not done: fix the failing checks and rerun.
   Never report complete on exit 1. Tasks pinned with `--require-evidence` close
   the gate until a fresh screenshot and Laya check-in exist.
   VM NIM gate equivalent: `node /opt/steroids/harness/vm-evidence.mjs --shot <real.png>` (on the VM).
   VM lessons/probe port: `node /opt/steroids/harness/vm-lessons.mjs lessons|probe ...` —
   `vm-gate.mjs --status` carries `lessons`/`lessonsText`, and `context` prints them.
5. **`run.mjs context --text "<task>"`** also asks the Laya router for an
   advisory skill route. Advisory only — keep working, do not stop for the
   owner unless the step is destructive or irreversible.
6. **Browser work always goes through `run.mjs browser --execute`.** Never drive
   WebDriver/CDP by hand from the agent: the persistent session in
   `~/.steroids/browser-session.json` is reused, Laya picks the action in one
   forward pass, and the harness executes it. The agent supplies only the goal
   and URL; if a call errors, fix the harness transport, not the browser by hand.

## Ported limits

The gate is a check I run, not an enforcement hook: this is a CLI process, so
there is no live session to block a tool call or auto-start a follow-up turn.
`check` and `gate` return real exit codes, which is the closest equivalent.
