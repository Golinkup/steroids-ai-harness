# Task: write the queue law document

Create a file named `queue-law.md` in this directory (the runner ships it into the repo as docs/queue-law.md).

Content — a concise markdown document with:
- H1: `The Queue Law`
- The rule stated verbatim as a blockquote: `Queue item is only removed by Verifier PASS, never by Agent DONE.`
- A section "The four states" with one line each for todo, in_progress, done, parked
- A section "The three laws" listing: agent_done is a no-op in every state; only verifier_pass reaches done; done is terminal
- A section "Resuming" with the two commands: `node scripts/work-loop.mjs` (resume) and `node scripts/work-loop.mjs --status` (check only)

Reply ONLY with JSON of the form {"files": {"queue-law.md": "<full content>"}} — nothing else, no markdown fences.
