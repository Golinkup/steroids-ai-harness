# BENCHMARKS

Recorded performance facts about the harness. Every number below was produced
by a checked-in script — re-run it rather than trusting the table blindly.

## Done-verifier overhead per check type (ROADMAP P6)

Measured 2026-12-18 on node v26.13.1 (linux), 5 iterations per type, median.

| type    | run ms (median) | direct baseline ms | verifier overhead ms | target ms | within target |
|---------|-----------------|--------------------|----------------------|-----------|---------------|
| command | 286             | 293.1              | -7.1 (noise)         | 50        | yes           |
| http    | 22              | 7.5                | 14.5                 | 100       | yes           |
| json    | 341             | 324.1              | 16.9                 | 50        | yes           |

All three check types cleared their ROADMAP P6 targets (command < 50ms
overhead, http < 100ms).

### Method

[scripts/bench-verify.mjs](scripts/bench-verify.mjs) runs a fixed fixture set
through the real verifier ([harness/done/verify.mjs](harness/done/verify.mjs)
`verifyContract`, imported — never modified) and measures:

- **command / json** — verifier time minus a direct `spawnSync` of the same
  command under the same options and env (the bench reuses the verifier's
  exported `checkEnv`). The two fixtures pay identical node startup, so the
  command-vs-json delta is the verifier's json work (parse + path assertion).
- **http** — verifier time minus a direct `fetch` of the same URL. The fixture
  server is started by the bench on an ephemeral 127.0.0.1 port, so no check
  pays server startup; the overhead is waitReady + fetch + assertions.

One warmup iteration is discarded; the rest are reported as medians. Absolute
run times are dominated by node process startup and are machine-dependent —
the overhead column is the verifier's own cost, and that is what the targets
are about. Small negative overheads are measurement noise (the verifier times
with `Date.now()`, the baseline with `performance.now()`); the test suite
allows down to -50ms and flags anything beyond.

### Reproduce

```bash
node scripts/bench-verify.mjs            # human-readable table
node scripts/bench-verify.mjs --json     # structured table
node scripts/bench-verify.mjs --iters=9  # more iterations
node --test evals/bench-verify.test.mjs  # acceptance: shape, ordering, generous bounds, zero deps
```

[evals/bench-verify.test.mjs](evals/bench-verify.test.mjs) asserts the table's
structure, row ordering and a generous overhead upper bound — never flaky
absolute times.