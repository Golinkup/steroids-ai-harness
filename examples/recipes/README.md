# Contract recipes

Eight ready-made `steroids.contract.json` bodies, drafted by an LLM agent through
`steroids done loop` (attempt 1: `DONE_PASS`, verified by shape + parse checks), then
reviewed by a human — the api recipe gained its `start` command, everything else is as
the agent wrote it. The docker, go and svelte recipes were queued as task
`01-recipes-extension` in `scripts/queue/`.

## How to use

```bash
cp examples/recipes/ci.json steroids.contract.json   # pick the closest one
steroids done lock && steroids done install
```

Then edit to taste:

- **Delete checks your project does not have.** A recipe is a starting point, not a
  oracle — if there is no `npm run build`, that check fails forever. The `python`
  recipe assumes `python3` with `pytest`; drop or adjust those checks if not.
- **Keep the whys.** When a check blocks you, the `why` tells you (and the agent) what
  was actually promised.
- Prefer a **preset** (`steroids done init --preset node|nextjs|python-uv|rust`) when you
  want checks auto-matched to what the project really has; recipes are for when you want
  to hand-pick.
