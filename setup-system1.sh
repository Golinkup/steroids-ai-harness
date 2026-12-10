#!/usr/bin/env bash
# setup-system1.sh — download everything the Before/During/After System-1
# stack needs, idempotently:
#   1. Vega reader+engine (inside the laya package: laya.Agent(vegaml=True))
#   2. CLM-8B verifier heads (Contrastive-LM/CLM-v0.1-8B, 75MB) -> ~/clm/
#   3. Qwen3-8B pooling encoder for CLM -> ~/clm/qwen3-8b (16GB, resumable)
#   4. hf-transfer + contrastive-lm into the laya venv
# Prereq: ~/laya cloned + venv ready (./setup-laya-upstream.sh).
# Env: LAYA_ROOT (default ~/laya), CLM_DIR (default ~/clm).
# After this: ./scripts/system1-up.sh switches :8766 to Vega and smoke-tests it.
set -euo pipefail

LAYA_ROOT="${LAYA_ROOT:-$HOME/laya}"
CLM_DIR="${CLM_DIR:-$HOME/clm}"
PY="${LAYA_PYTHON:-$LAYA_ROOT/.venv/bin/python}"
export HF_XET_HIGH_PERFORMANCE=1
unset HF_HUB_DISABLE_XET

[ -x "$PY" ] || { echo "missing python venv at $PY — run ./setup-laya-upstream.sh first" >&2; exit 1; }
mkdir -p "$CLM_DIR"

echo "[system1] pip: hf-transfer + contrastive-lm into $PY"
# --no-deps on purpose: contrastive-lm's full deps pull vllm + a second torch
# (multi-GB GPU stack). Engine.rank needs only numpy/requests/torch, all of
# which the laya venv already has; requests is the one small addition.
"$PY" -m pip install -q --no-deps hf-transfer contrastive-lm
"$PY" -m pip install -q requests

echo "[system1] downloading Vega reader+engine (first load fetches ~1.8GB)"
HF_HOME="${HF_HOME:-$HOME/.cache/huggingface}" "$PY" -c "import laya; a=laya.Agent(vegaml=True); print('[system1] vega loaded:', type(a).__name__)"

echo "[system1] CLM heads -> $CLM_DIR/CLM_v0.1-8B.pt"
if [ ! -f "$CLM_DIR/CLM_v0.1-8B.pt" ]; then
  curl -L --retry 3 -o "$CLM_DIR/CLM_v0.1-8B.pt" \
    https://huggingface.co/Contrastive-LM/CLM-v0.1-8B/resolve/main/CLM_v0.1-8B.pt
fi
"$PY" -c "
import torch
ck = torch.load('$CLM_DIR/CLM_v0.1-8B.pt', map_location='cpu', weights_only=True)
assert {'state_head','action_head','logit_scale','cfg'} <= set(ck), ck.keys()
print('[system1] CLM checkpoint OK:', sorted(ck.keys()))
"

echo "[system1] Qwen3-8B encoder (quantized GGUF Q8_0, 8.7GB, curl-resumable) -> $CLM_DIR/qwen3-8b-gguf/"
# Laya-picked path (2026-12-11): released CLM heads are encoder-locked to
# 4096-dim Qwen3-8B embeddings; the bf16 encoder is 16GB. Q8_0 GGUF via
# llama.cpp gives the same 4096-dim vectors with small drift (measure before
# trusting). Q5_K_M (5.85GB) is the smaller/faster alternative in the same repo.
mkdir -p "$CLM_DIR/qwen3-8b-gguf"
curl -L -C - --retry 3 -o "$CLM_DIR/qwen3-8b-gguf/Qwen3-8B-Q8_0.gguf" \
  https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q8_0.gguf
"$PY" -m pip install -q llama-cpp-python
echo "[system1] GGUF encoder present (llama.cpp runtime installed)"

echo "[system1] done. Switch the server with: ./scripts/system1-up.sh"
