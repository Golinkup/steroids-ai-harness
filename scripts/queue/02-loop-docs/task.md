# Task: write LOOPING.md — how looping and queueing work in this harness

Create this file (relative to the project root):

- LOOPING.md

Audience: a developer using the steroids harness. It documents the two-layer
loop system in plain prose (no marketing fluff):

1. `steroids done loop` — the per-task loop. Explain: a contract
   (steroids.contract.json) defines what "done" means as executable checks; the
   loop runs an agent attempt, then the harness independently verifies it; the
   agent never marks its own work done; DONE_PASS ends the loop. Show a
   copy-paste example: `node harness/run.mjs done loop --agent "node scripts/loop-agent.mjs" --prompt-file task.md --max 3`.
2. The chained queue runner (`scripts/work-loop.mjs`) — explain: tasks live in
   `scripts/queue/<NN-id>/`, each with task.md (the prompt), steroids.contract.json
   (independent verification) and ship.json (task-dir file → repo path pairs);
   the runner consumes tasks BACK-TO-BACK — the moment one verdict lands the next
   task starts, no schedule, no waiting; PASS ships into the repo, commits, and
   moves the task dir to done/; FAIL quarantines it in failed/ and the chain
   continues; a JSONL log lands in scripts/queue/log.jsonl. Show the commands:
   add a task dir, run `node scripts/work-loop.mjs`, inspect the log.
3. Why two layers: the per-task loop answers "is THIS task done"; the queue
   runner answers "what happens after done". Keep honest: the queue runner runs
   while its process lives; it does not schedule itself between sessions.

Requirements:
- 400+ words of real prose (not bullet-only), 3+ headings, fenced code blocks for commands.
- No TODO, no placeholder brackets, no lorem ipsum.
- Reply ONLY with JSON of the form {"files": {"LOOPING.md": "<full content>"}} — nothing else, no markdown.
