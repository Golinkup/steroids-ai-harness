# Clone policy

Status: active from 2026-12-21 (action A18). This supersedes the clone/adapt
stance in [SCOUT-2026-12-19.md](SCOUT-2026-12-19.md) section 1c wherever the two
disagree.

## Stop cloning. Start wiring.

The local inventory is deep enough to build on: roughly 58 existing repos and
libraries already cover the agent frameworks, harnesses and reference
implementations this project compares against (see sections 1a and 1b of
[SCOUT-2026-12-19.md](SCOUT-2026-12-19.md)). New downloads are no longer the
default response to a gap. The default response is to wire an existing local
source or implement the small clean-room piece directly in this repo.

## When a clone is allowed

A clone is allowed only when **all** of these hold:

1. A specific wiring task names a repository that is not already present
   locally (check `~/Projects/scout/` and the inventory in
   [SCOUT-2026-12-19.md](SCOUT-2026-12-19.md) first).
2. The task records the repository URL, its license, and the concrete wiring
   change that needs it.
3. The clone is for reading/reference or for an adapter that joins the
   repository from outside this repo — never for copying code in wholesale.

Exploratory cloning, bulk downloads and "clone it just in case" are stopped.
One named repository per named task.

## Where clones live

- External clones live **only** under `~/Projects/scout/<repo>`.
- Never clone inside this repository tree — not under `docs/`, `harness/`,
  `evals/`, `scripts/`, `completions/` or a new `vendor/` directory.
- Clones are not vendored and are not shipped with this repo. Existing
  `~/Work/third_party/vegaml` references stay where they are; no new
  third-party trees are added inside the checkout.

## Licenses and attribution

- **AGPL** code (for example `basic-memory`) is **join-only**: connect to it
  over MCP or run it as a separate service. Never copy, paste or vendor AGPL
  code into this repository.
- **No-license** repositories (`anthropics/claude-code`, `anthropics/skills`)
  and **NOASSERTION** repositories (`mastra`) are reference-only. Do not copy
  code from them.
- **Permissively licensed** code (MIT, Apache-2.0, BSD and similar) may inform
  a small clean-room adaptation or an attributed port. Every adapted block
  carries a short attribution comment naming the upstream project, module and
  license, matching the existing pattern in the repo:

  ```
  // Adapted from vegaml.router.unsettled (Apache-2.0, NandhaKishorM/vegaml)
  ```

- Large vendored copies are out of scope. Adding one would require an explicit
  policy change, the upstream license text and an update to the dependency
  guard; that change is not proposed here.

## Zero-dependency guard unchanged

- `evals/deps.test.mjs` still enforces zero runtime dependencies. Runtime code
  uses Node builtins only; no new dependencies are added by this policy.
- Clones are references or external services, never dependencies of the
  harness.
- The command denylist and sandbox rules in [denylist.md](denylist.md) remain
  in force.

## Review checklist

A change that touches external code is rejected if it:

- adds a clone or vendored tree inside the repository;
- adds a dependency or bare import to `harness/` (the deps guard fails);
- copies AGPL, no-license or NOASSERTION code instead of joining or
  referencing it;
- omits the attribution comment for an adapted permissive-licensed block.

When in doubt, wire what is already here or write the small piece in this
repository.
