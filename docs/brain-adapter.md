# Brain adapter: `scripts/brain.mjs`

`scripts/brain.mjs` is the **brain** behind the 24h worker. It is a thin
adapter that turns a one-shot OpenCode (or legacy Claude) CLI invocation into
the chat **envelope** that `scripts/loop-agent.mjs` consumes. Without it the
loop agent has nowhere to send its prompts; this script is what gives the
worker a real model brain without depending on a Letta cloud key or the
exhausted z-ai default.

## Invocation contract

```
node scripts/brain.mjs chat -p <prompt-or-file> -t -o <out>
```

- `-p` is the prompt. `loop-agent` passes prompt **text**; older callers may
  pass a file path, so the adapter reads it as a file when the path exists
  and falls back to literal text otherwise.
- `-o` is the output file. The contract is strict: on success it contains
  exactly one JSON object, written atomically at the end of the run:

```json
{"choices":[{"message":{"content":"<model text>"}}]}
```

- Missing `-p`/`-o` (or empty values) exits `2` with a usage line on stderr
  before any CLI is spawned.

## Provider and model: env only, never argv

No secrets and no model choices appear in argv or logs. Everything comes
from environment variables, so the contract shows up in process listings
without leaking anything:

| Env var | Default | Meaning |
| --- | --- | --- |
| `BRAIN_MODEL` | `nvidia/stepfun-ai/step-5-preview` | Model id passed to `opencode run -m`. The 2026-12-17 default switched off `muse-ember-1.1-free`, which exhausted the free-tier quota. |
| `BRAIN_PROVIDER` | `opencode` | `opencode` or `claude`. |
| `BRAIN_OPENCODE_BIN` | `/usr/bin/opencode` | Absolute path; `spawnSync` does not inherit an interactive PATH. |
| `BRAIN_CLAUDE_BIN` | `/home/twigrapper/.local/bin/claude` | Absolute path for the legacy provider (binary removed 2026-12-17). |
| `BRAIN_TIMEOUT_MS` | `200000` | Per-attempt `spawnSync` timeout (200s). |

## Timeouts

Each CLI attempt runs under `spawnSync` with `timeout: TIMEOUT` (default
200000 ms) and `maxBuffer: 8 MiB`. A killed or timed-out attempt shows up
as a `null` status with `.signal` set — even when it flushed text — and
therefore fails closed. The timeout is per attempt, not per prompt overall:
with up to three attempts the worst-case wall time is roughly three
timeouts plus backoff.

The walls around the brain are derived from that budget, not hardcoded:
`scripts/loop-wall.mjs` computes `max(660000, 3 x BRAIN_TIMEOUT_MS + 3000)`
for both `loop-agent.mjs` (its brain spawn) and `work-loop.mjs` (its agent
spawn), and `LOOP_AGENT_TIMEOUT_MS` overrides both. Raising
`BRAIN_TIMEOUT_MS` grows the walls with it; the resident worker keeps its own
cap, `WORK_LOOP_TIMEOUT_MS` (default 30 min, `bin/steroids-worker.mjs`).

## Extracting text

- **opencode** (`opencode run --archived --format json -m <MODEL>`) emits
  JSONL. The adapter parses each line and keeps the **last**
  `part.type === "text"` payload; non-JSON lines are ignored.
- **claude** (`claude -p --output-format json ...`) emits JSONL and the
  adapter takes the last row's `result` string, falling back to raw
  stdout+stderr.

## 429 / rate-limit handling

The adapter treats these signals as retryable rate limiting on FAILED
attempts, matched case-insensitively against stdout+stderr. A clean exit
with non-empty text succeeds regardless of these words appearing in the
model's own output (goals may legitimately require them, e.g. this doc's
checks grep for 429) — see Fail-closed behavior below:

```
429 | rate.?limit | quota | too many requests | exceeded | capacity | overloaded
```

Loop: up to **3 attempts**, up to 400 chars of error kept (the printed
diagnostic trims it to 300). Backoff is bounded and synchronous —
`1000 * 2 ** attempt` ms via `Atomics.wait` on a `SharedArrayBuffer`, i.e.
1s then 2s, with no wall-clock timers. A **non-rate** non-zero exit breaks
the loop immediately — retrying a genuine tool error is wasted goal budget.

## Fail-closed behavior

The defining property: **a failed brain never produces output.**

1. Before any run, a stale output file is unlinked.
2. If no attempt yields zero status *and* non-empty text, the final act is
   another `unlinkSync` so no stale success file
   survives, a one-line stderr diagnostic (`brain: failed after retries
   (<provider>): <trimmed error>`), and `exit(1)`.

`loop-agent` therefore sees "file absent + non-zero exit" and can treat the
attempt as no-brain rather than parsing a half-written envelope. There is no
partial write path: the output file only ever exists in full.

## Quick check

```bash
BRAIN_TIMEOUT_MS=5000 node scripts/brain.mjs chat -p "say ok" -t -o /tmp/brain-out.json
echo "exit=$?"
test -f /tmp/brain-out.json && cat /tmp/brain-out.json
```

Expect exit `0` and a single JSON line with the `choices` envelope. Any other
outcome — empty text, 429, timeout — prints the fail-closed stderr line,
removes `/tmp/brain-out.json`, and exits `1`.