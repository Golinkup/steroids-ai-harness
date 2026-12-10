# Task: write the loop runbook

Create a file named `loop-runbook.md` in this directory (the runner ships it into the repo as docs/loop-runbook.md).

Content — a practical markdown runbook with:
- H1: `Loop Runbook`
- Section "Add a task": create scripts/queue/<NN-id>/ containing task.md, steroids.contract.json, optional ship.json (never overwrite existing repo files unless the entry is [src, dst, true])
- Section "Run the chain": `node scripts/work-loop.mjs` — tasks are consumed back-to-back; the agent's claim is ignored; only the contract verifier decides
- Section "Check the board": `node scripts/work-loop.mjs --status` prints the waiting board without running
- Section "When the verifier fails": task returns to todo with the error in error.log; after 3 verifier failures it is parked in failed/ for human review
- Section "Audit trail": STATUS.md (waiting board), log.jsonl (every verdict), status.json per task (state on disk)
- End with the law as a blockquote: `Queue item is only removed by Verifier PASS, never by Agent DONE.`

Reply ONLY with JSON of the form {"files": {"loop-runbook.md": "<full content>"}} — nothing else, no markdown fences.
