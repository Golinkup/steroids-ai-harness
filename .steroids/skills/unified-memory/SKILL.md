---
name: unified-memory
description: Save and recall durable, inspectable context across Steroids sessions and agents using the repo's memory notes and ledger, not chat history.
---
# Unified memory

Use before starting a multi-session task and after a decision future sessions
must know.

## Recall first

- Run the repo's memory recall command before asking the user to repeat
  context.
- Read the returned notes and their source paths. Treat an empty recall as
  "not found", not "nothing exists".
- Prefer repo-local notes over global ones when both answer the question.

## Write durable notes

- Save decisions, constraints, and handoffs — not transcripts, secrets, or
  guesses.
- One note is one fact or decision. Include the date, scope, and the evidence
  path or command that supports it.
- Label hypotheses and open questions as such; never record them as settled
  facts.
- Tell the user in one line what you saved and where.

## Handoff shape

```
Task:
State:
Decisions:
Next step:
Evidence:
```

A later agent should resume from the note without re-reading the whole
conversation. Update or supersede a note instead of duplicating it; stale
notes are worse than none.

## Don't

- Don't use memory as a task tracker or a secret store.
- Don't write a "fact" you have not verified in this session.
- Don't copy a whole transcript into a note. Link to the artifact instead.
