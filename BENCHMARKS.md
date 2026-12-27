# Benchmarks

Verify overhead for `done verify`, measured by
[`scripts/bench-verify.mjs`](scripts/bench-verify.mjs) — zero dependencies, hermetic
(local loopback HTTP only; no external network, Docker or npm publish).

- Measured: 2026-12-24T11:40:24.122Z
- Node: v26.13.1
- Platform: linux x64
- Iterations: 9 timed samples per row (one warm-up run first, median reported)
- Targets: command overhead < 50 ms · http overhead < 100 ms

Overhead is the median wall time for `verifyContract()` with one passing
check minus the median time to run the same action directly (spawn the same
shell command; fetch the same loopback URL). The temp project's verify
cache is warm, matching a re-run of `done verify`.

| Check type | Baseline (ms) | Verify (ms) | Overhead (ms) | Target | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| command | 39.42 | 37.73 | 0.00 | < 50 ms | PASS |
| http | 1.18 | 2.02 | 0.84 | < 100 ms | PASS |

Overall: **PASS**

Reproduce:

```bash
node scripts/bench-verify.mjs --iterations 9 --write BENCHMARKS.md
```
