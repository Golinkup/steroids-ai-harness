# Steroids Harness Shared Core for OpenCode + Steroids + Cline

## Layout
```
.steroids/harness/core/
  laya-core.mjs      # Laya router client, memory recall, skill route
  rules-core.mjs     # Track-keeping rules (one task, reuse, no error stacking)
  rules-domain.md    # The editable domain half (repo facts); injected by run.mjs context
  gate-core.mjs      # activeState, gateText, describeGate (session-scoped)
  error-chain.mjs    # Per-session error tracking to block error stacking

.cline/hooks/
  PreToolUse.mjs
  PostToolUse.mjs
  TaskStart.mjs
  TaskComplete.mjs
  UserPromptSubmit.mjs

.cline/rules/harness.md   # Cline global rules

.steroids/harness/cline-watcher.mjs   # Resumes below-gate Cline sessions
```

## How it works
- PreToolUse: blocks secret edits, blocks second edit to a file that just errored, asks Laya for advisory (local router 8766), injects rules + gate text + Laya advisory + memory recall every time.
- PostToolUse: records success/failure per session, asks Laya 'after' classification, injects next-step context every time.
- Gate is session-scoped via HARNESS-TASKS/<sessionId>.json and LEDGER_FILE. Same scoring as OpenCode/Steroids.
- Watcher polls Cline sessions; if a non-interactive session ends with a below-gate task, it resumes `cline --id <sid> "CONTINUATION..."` every time.

## Install
Hooks are in `~/.cline/hooks` (default CLI hooks-dir). Rules are in `~/.cline/rules/harness.md`. Restart Cline to pick up new hooks (no restart needed for file hooks — they are loaded per-run).

## Watcher Service
User systemd service for auto-resume below-gate loops:
```bash
systemctl --user daemon-reload
systemctl --user enable --now cline-watcher.service
systemctl --user status cline-watcher.service
```
Service file: `~/.config/systemd/user/cline-watcher.service`
Watcher script: `~/.steroids/harness/cline-watcher.mjs`

## Image-aware Laya & Vision
Shared vision core provides provider chain `ollama/moondream → dsweb/deepseek-vision → Pillow structural fallback`.
- Core: `vision-core.mjs` with `captionImage`, `findImages`, `captionImagesIn`.
- Hook integration: `PostToolUse.mjs` captions images from tool I/O; `PreToolUse.mjs` can enrich prompts with image notes.
- Test image: `/tmp/laya-vision-test.png` (used for quick sanity checks).
- Verify ollama model ready:
  ```bash
  curl http://127.0.0.1:11434/api/tags
  ```
Expected: `moondream:latest` listed with capabilities `completion` and `vision`.

## Tests
- `node --test evals/session-scope.test.mjs` 6/6
- `node --test evals/agent-harness.test.mjs` 22/22
- `node ~/.steroids/harness/run.mjs gate` exits 0 when gate open.
