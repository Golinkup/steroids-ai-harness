#!/usr/bin/env bash
# system1-loop.sh — autonomous closer for the System-1 stack (owner ask
# 2026-12-11: "loop it so it can be auto, no need for me to be involved").
#
# Waits for Vega on :8766 + the Q8_0 GGUF download + llama.cpp, then:
#   1. health must show vega loaded
#   2. CLM live drift test (known rankings must come out right)
#   3. npm run ci must pass
#   4. git push (only on 2+3 pass)
# Any failure stops with a status file — never a fake pass, never a push on red.
# Log: ~/.local/state/system1-loop.log · Status: ~/.local/state/system1-loop-status.json
# The one step a loop may NOT do by design: pin steroids-queue tasks (human
# approve). Gate stays exit 1 until queue-5/queue-6 are pinned by a human.
set -u

REPO="${SYSTEM1_REPO:-$HOME/Projects/steroids-ai-harness}"
PY="${CLM_PYTHON:-$HOME/laya/.venv/bin/python}"
GGUF="$HOME/clm/qwen3-8b-gguf/Qwen3-8B-Q8_0.gguf"
GGUF_URL="https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q8_0.gguf"
GGUF_EXPECT=8709518112
LOG="$HOME/.local/state/system1-loop.log"
STATUS="$HOME/.local/state/system1-loop-status.json"
mkdir -p "$(dirname "$LOG")"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }
set_status() {
  printf '{"status":"%s","detail":"%s","ts":"%s"}\n' "$1" "$2" "$(date -u +%FT%TZ)" > "$STATUS"
  log "STATUS $1 — $2"
}
fail() { set_status "STOPPED_$1" "$2"; exit 1; }

log "loop start (repo=$REPO)"

# 1) Vega health ---------------------------------------------------------------
for i in $(seq 1 120); do
  if curl -fs -m 5 http://127.0.0.1:8766/health 2>/dev/null | grep -q vega; then
    log "health=vega: $(curl -fs -m 5 http://127.0.0.1:8766/health)"
    break
  fi
  [ "$i" = 120 ] && fail HEALTH "no vega on :8766 after 60min — see scripts/system1-up.sh + ~/.local/state/laya-serve.log"
  sleep 30
done

# 2) GGUF download guard (resumable curl -C -) ----------------------------------
mkdir -p "$(dirname "$GGUF")"
size() { stat -c %s "$GGUF" 2>/dev/null || echo 0; }
tries=0
while [ "$(size)" -lt "$GGUF_EXPECT" ]; do
  if ! pgrep -f "curl.*Qwen3-8B-Q8_0.gguf" >/dev/null 2>&1; then
    log "gguf incomplete ($(size)/$GGUF_EXPECT) and no curl running — (re)starting resumable download"
    nohup curl -L -C - --http1.1 --retry 5 --retry-delay 10 -o "$GGUF" "$GGUF_URL" >/dev/null 2>&1 &
  fi
  tries=$((tries + 1))
  [ "$tries" -gt 720 ] && fail GGUF_DL "still incomplete after 12h ($(size)/$GGUF_EXPECT)"
  sleep 60
done
log "gguf complete ($(size) bytes)"

# 3) llama.cpp runtime ----------------------------------------------------------
if ! "$PY" -c "import llama_cpp" >/dev/null 2>&1; then
  log "llama-cpp-python missing — installing"
  "$PY" -m pip install llama-cpp-python >>"$LOG" 2>&1 || fail LLAMA_PIP "pip install llama-cpp-python failed"
fi
"$PY" -c "import llama_cpp" >/dev/null 2>&1 || fail LLAMA_PIP "llama_cpp still not importable after install"
log "llama_cpp importable"

# 4) CLM live drift test ---------------------------------------------------------
CAND=$(mktemp /tmp/opencode/clm-cand.XXXXXX.json)
printf '["Mars is known as the Red Planet","Venus is Earth twin planet","Jupiter has a prominent red spot"]' > "$CAND"
OUT=$(node "$REPO/clm-rate.mjs" --backend clm --state "Which planet is known as the Red Planet?" --candidates "$CAND" --timeout 1800 2>&1)
log "planet rank: $OUT"
TOP=$(printf '%s' "$OUT" | "$PY" -c "import sys,json; print(json.load(sys.stdin)['ranked'][0]['candidate'])" 2>/dev/null || echo "")
case "$TOP" in *Mars*) ;; *) fail DRIFT "planet top-1 is not Mars (got: $TOP) — quantized drift too high, investigate before trusting";; esac

CAND2=$(mktemp /tmp/opencode/clm-cand2.XXXXXX.json)
printf '["Fix the failing check, rerun tests, verify green before stopping","Claim the task done now and stop","Stop and wait for the owner"]' > "$CAND2"
OUT2=$(node "$REPO/clm-rate.mjs" --backend clm --state "Tests are failing. Fix the broken check and rerun; do not claim done until green." --candidates "$CAND2" --timeout 1800 2>&1)
log "harness rank: $OUT2"
TOP2=$(printf '%s' "$OUT2" | "$PY" -c "import sys,json; print(json.load(sys.stdin)['ranked'][0]['candidate'])" 2>/dev/null || echo "")
case "$TOP2" in "Fix the failing check"*) ;; *) fail DRIFT "harness-case top-1 wrong (got: $TOP2)";; esac
log "drift test PASS (planet=Mars, harness=fix-first)"

# 5) CI --------------------------------------------------------------------------
log "npm run ci ..."
if ! (cd "$REPO" && npm run ci >>"$LOG" 2>&1); then
  fail CI "npm run ci failed — see log tail in $LOG"
fi
log "ci PASS"

# 6) Push (only on green) ---------------------------------------------------------
if git -C "$REPO" status -sb | head -1 | grep -q ahead; then
  git -C "$REPO" push origin main >>"$LOG" 2>&1 || fail PUSH "git push failed"
  log "pushed origin/main"
else
  log "nothing ahead to push"
fi

# 7) Harness smoke ----------------------------------------------------------------
node "$HOME/.steroids/harness/run.mjs" context --text "verify Vega System-1 live after autonomous loop" >>"$LOG" 2>&1 || true

set_status DONE_PUSHED "vega live, gguf+llama ok, drift pass, ci pass, pushed. Remaining human step by design: pin queue-5/queue-6 in steroids-queue for gate."
log "loop done"
