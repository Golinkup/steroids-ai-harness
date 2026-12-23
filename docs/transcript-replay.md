# Transcript replay in Steroids — design note

Status: design note, not an implemented feature. This document defines
what *session replay* would mean in Steroids, what it could restore,
and — just as importantly — what it must not promise. It complements
`docs/session-resume.md`, which covers checkpoint resume as shipped.

## 1. Problem

A host agent session (OpenCode, Claude, shell) has a transcript: the
turn-by-turn record of prompts, tool calls, tool results, and edits.
When that session dies, is compacted, or is restarted on another
machine, the transcript is at best partial and at worst gone.
Steroids already survives that loss for *graph state* via checkpoints,
but an operator auditing a run asks a different question:

> "Show me what actually happened, in order, and prove it."

Replay is the answer to that audit question. It is not a time machine.

## 2. Definitions

- **Transcript** — the host session's ordered turn record. Owned by
  the host, not by Steroids; format and retention vary by host.
- **Ledger** — Steroids' own append-only records of what the harness
  did and decided: graph plan steps, episodic events, checkpoint
  index entries (`checkpoints.jsonl`), completion and observability
  logs (`~/.harness-completion.jsonl`, `~/.opencode-observability.jsonl`),
  worker state transitions, and gate verdicts. Append-only by design;
  corrections are new entries, never rewrites.
- **Evidence trail** — the subset of the ledger plus pinned task
  contracts and check outputs that a verifier can re-inspect after
  the fact. If it is not in the ledger or a checkpoint, it is not
  evidence; it is recollection.
- **Checkpoint** — a durable snapshot of full graph state (task,
  plan, `currentStep`, memory layers, gate, approvals, config) at a
  point in time. See `docs/session-resume.md` §3.
- **Replay** — deterministic re-reading of a transcript interleaved
  with the ledger to reconstruct an audit timeline. Replay *reads*;
  it does not re-execute.

## 3. Replay vs checkpoint resume — the key distinction

These are different mechanisms that answer different questions, and
conflating them is the main design risk:

| | Checkpoint resume | Replay |
|---|---|---|
| Question answered | "Where do I continue?" | "What happened, and can I prove it?" |
| Input | Latest (or named) checkpoint snapshot | Transcript + ledger, in order |
| Output | Live graph state, ready for the next step | A read-only audit timeline |
| Side effects | Resumes work; subsequent steps mutate state | None; replay must never mutate the workspace or graph |
| Restores host chat context | No (see session-resume §4) | Shows it if captured; cannot recreate what was never captured |
| Failure mode | Missing/stale checkpoint, wrong session ID | Gaps in the transcript or ledger; gaps must be reported, not filled |

Resume is forward-looking and mutating. Replay is backward-looking
and inert. A resumed session continues from a checkpoint; a replayed
session is inspected and then discarded. Any future `replay` command
should refuse to write graph state, pin tasks, or touch files.

## 4. The ledger as the replay backbone

Because host transcripts are not under Steroids' control, replay
cannot treat the transcript as its only source. The ledger is the
backbone; the transcript is annotation:

1. Order events by ledger sequence (checkpoint timestamps, episodic
   events, completion-log lines), not by transcript position alone.
2. Attach transcript turns to ledger events where both carry a
   session ID (`ses_…`) and timestamp; unattributed turns are shown
   as unattributed, not silently dropped.
3. Surface gaps explicitly: a checkpoint with no matching transcript
   segment, or a transcript turn with no ledger entry, is a finding.
4. Preserve the evidence trail verbatim — gate verdicts, check exit
   codes, and approval records are quoted, never paraphrased, in the
   replay output.

This ordering matters after compaction: the host may summarise or
truncate its own transcript, but the ledger entries the harness
wrote before compaction remain complete and in order.

## 5. What replay can restore

- The **audit timeline**: ordered steps, tool calls, gate results,
  approvals, and checkpoint IDs, reconstructed from the ledger.
- **Context for a human reviewer**: transcript excerpts aligned to
  ledger events, so "why did the agent do this?" is answerable.
- **Continuity of evidence**: which pinned task, checks, and verdicts
  applied at each point, even across host restarts.
- **A starting picture for resume**: pointing an operator at the
  correct checkpoint and session ID before they run `resume`.

That last item is replay's only operational role: orientation.
Resuming itself stays with `run.mjs resume --session <id>`.

## 6. What replay cannot restore

- **Host session state** — live context, scrollback, and any turn
  never written to disk are unrecoverable. Replay shows gaps; it
  does not invent turns to fill them.
- **Unexecuted intent** — reasoning that stayed in the model's
  context window and was never emitted or logged does not exist
  for replay purposes.
- **External side effects** — network calls, package installs,
  messages sent, and processes spawned are visible only insofar as
  they were logged. Replay cannot un-send, un-spend, or un-run them.
- **A runnable session** — replay output is not a checkpoint and
  must never be fed into resume as if it were one. The two formats
  answer different questions (see §3).

## 7. Undo limits for file edits

Replay tempts a stronger claim: "rewind the transcript, undo the
edits." That claim fails in this environment, for concrete reasons:

- File edits are recorded as tool calls, but the pre-edit content
  lives only where the tool captured it. An edit tool that does not
  snapshot before writing leaves replay with the *after* state and
  a diff description, not a reversible patch.
- **Undo is not replay.** Undo means applying inverse operations to
  the live workspace; replay means reading history. Undo needs
  before-images, conflict checks against edits made since, and a
  decision about files deleted or created in the meantime — none
  of which a read-only replay has.
- Concurrent modification breaks inversion: a later edit (human or
  agent) to the same lines makes the recorded inverse inapplicable,
  and forcing it would silently destroy newer work.
- Generated, binary, and out-of-repo files may have no recorded
  before-image at all, so their undo is impossible, not merely
  unimplemented.

Policy therefore: replay may *list* edits in order and show diffs
where the ledger captured them, but undo is a separate, explicit,
checkpoint-gated operation — never a replay side effect, and never
promised for edits without a captured before-image. Where undo is
supported in future, it should require a fresh checkpoint before
the first inverse edit, so the undo itself is resumable.

## 8. Non-goals and open questions

Non-goals for a first replay implementation:

- Re-executing tool calls or prompts from the transcript.
- Rebuilding a live host session from replay output.
- Guaranteeing completeness where the host transcript or ledger
  has retention limits (session lists page at 20 by default; see
  `docs/session-resume.md` §4).

Open questions before implementation:

- Which ledger sources are authoritative when two disagree (for
  example, completion log vs checkpoint index)?
- Should replay redact secrets that appear in transcripts but were
  never ledgered, and who owns that redaction?
- What retention bound keeps the evidence trail useful without
  turning every machine into an unbounded archive?

## 9. Summary

Checkpoint resume continues work from a durable snapshot; replay
audits work from the ledger and transcript together. Keep replay
read-only, gap-honest, and separate from undo: the moment replay
starts mutating files or graph state, it has stopped being evidence
and become another unverifiable actor. The ledger is the evidence
trail; the transcript is its annotation; undo, where it exists at
all, is a checkpointed operation of its own.
