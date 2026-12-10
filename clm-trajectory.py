#!/usr/bin/env python3
"""clm-trajectory.py — CLM-8B trajectory ranker for the Steroids AFTER gate.

Scores free-form candidate trajectories against a task state with the real
CLM-v0.1-8B heads (`Contrastive-LM/CLM-v0.1-8B`, Apache-2.0). The heads are
encoder-locked: they need Qwen3-8B last-token-pooled embeddings. Upstream
serves those from a vLLM pooling server on a GPU; this machine has no GPU,
so the embedder here is the same job in-process with transformers on CPU
(slower, same vectors). Results are advisory: the deterministic done-contract
stays the ground truth for stop/continue — CLM only ranks which trajectory
description best matches the state.

Usage:
  python clm-trajectory.py --state "fix the failing tests" \
      --candidates candidates.json          # JSON list of strings
  python clm-trajectory.py --state "..." --candidate "A" --candidate "B"
  python clm-trajectory.py --fake-embedder ...   # wiring test only, NOT CLM

Env: CLM_CKPT (default ~/clm/CLM_v0.1-8B.pt), CLM_ENCODER_DIR
(default ~/clm/qwen3-8b), CLM_PYTHON is for the node wrapper.

Exit codes: 0 ranked · 3 unverifiable (missing package/checkpoint/encoder —
never a fake ranking, same contract as the eval stubs).
"""
import argparse
import hashlib
import json
import os
import sys
import time

HIDDEN = 4096  # Qwen3-8B hidden size; CLM heads expect this width.


def unverifiable(reason):
    print(json.dumps({"error": "unverifiable", "reason": reason}))
    sys.exit(3)


class CpuEmbedder:
    """Qwen3-8B last-token pooling on CPU (bf16), CLM's encoder contract."""

    def __init__(self, model_dir, max_tokens=2048):
        import torch
        from transformers import AutoModel, AutoTokenizer

        self.max_tokens = max_tokens
        self.tok = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        self.model = AutoModel.from_pretrained(
            model_dir, local_files_only=True, dtype=torch.bfloat16
        ).eval()
        self.torch = torch

    def embed(self, texts):
        import numpy as np

        torch = self.torch
        enc = self.tok(
            list(texts), return_tensors="pt", padding=True,
            truncation=True, max_length=self.max_tokens,
        )
        with torch.no_grad():
            out = self.model(**enc).last_hidden_state
        lens = enc["attention_mask"].sum(dim=1)  # last non-pad token per row
        idx = (lens - 1).view(-1, 1, 1).expand(-1, 1, out.size(-1))
        vecs = out.gather(1, idx).squeeze(1).float().numpy()
        vecs = vecs / (np.linalg.norm(vecs, axis=1, keepdims=True) + 1e-12)
        return vecs.astype("float32"), int(enc["input_ids"].numel())


class GgufEmbedder:
    """Qwen3-8B GGUF (quantized) last-token pooling via llama.cpp.

    The Laya-picked path (2026-12-11): released CLM heads are encoder-locked
    to 4096-dim Qwen3-8B embeddings, but the full bf16 encoder is 16GB. A
    Q8_0 GGUF (~8.7GB) produces the same 4096-dim vectors with small
    quantization drift — rankings must be sanity-checked on known cases
    before trusting (see evals/clm-trajectory.test.mjs fake-path limits).
    """

    def __init__(self, gguf_path, max_tokens=2048):
        import llama_cpp

        self.max_tokens = max_tokens
        pooling = None
        for enum_name in ("LLAMA_POOLING_TYPE_LAST", "llama_pooling_type"):
            obj = getattr(llama_cpp, enum_name, None)
            if obj is not None:
                pooling = getattr(obj, "LAST", obj)
                break
        kwargs = dict(
            model_path=gguf_path, embedding=True, n_ctx=max_tokens,
            n_threads=max(1, (os.cpu_count() or 4) - 1), verbose=False,
        )
        if pooling is not None:
            kwargs["pooling_type"] = pooling
        self.model = llama_cpp.Llama(**kwargs)
        self.name = f"Qwen3-8B GGUF last-token pooling via llama.cpp ({gguf_path})"

    def embed(self, texts):
        import numpy as np

        vecs = []
        tokens = 0
        for text in texts:
            text = str(text)[: self.max_tokens * 4]
            tokens += max(1, len(text) // 4)
            v = np.asarray(self.model.embed(text), dtype="float32")
            n = np.linalg.norm(v)
            vecs.append(v / n if n > 0 else v)
        return np.stack(vecs), tokens


class FakeEmbedder:
    """Deterministic bag-of-words embedder. Wiring tests ONLY — its rankings
    mean nothing; it exists so the Engine/head plumbing can be tested offline
    without a 16GB encoder download."""

    def __init__(self):
        self.name = "fake-bow (wiring test only, NOT Qwen3-8B)"

    def embed(self, texts):
        import numpy as np

        vecs = np.zeros((len(texts), HIDDEN), dtype="float32")
        tokens = 0
        for i, text in enumerate(texts):
            for tok in str(text).lower().split():
                tokens += 1
                h = int.from_bytes(hashlib.sha256(tok.encode()).digest()[:4], "little")
                vecs[i, h % HIDDEN] += 1.0
            n = np.linalg.norm(vecs[i])
            if n > 0:
                vecs[i] /= n
        return vecs, tokens


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--state", default="")
    ap.add_argument("--state-file")
    ap.add_argument("--candidates", help="JSON file: list of candidate strings")
    ap.add_argument("--candidate", action="append", default=[])
    ap.add_argument("--ckpt", default=os.environ.get("CLM_CKPT", os.path.expanduser("~/clm/CLM_v0.1-8B.pt")))
    ap.add_argument("--encoder-dir", default=os.environ.get("CLM_ENCODER_DIR", os.path.expanduser("~/clm/qwen3-8b")))
    ap.add_argument("--encoder-gguf", default=os.environ.get("CLM_ENCODER_GGUF", os.path.expanduser("~/clm/qwen3-8b-gguf/Qwen3-8B-Q8_0.gguf")),
                    help="quantized GGUF encoder file (preferred when present)")
    ap.add_argument("--max-tokens", type=int, default=2048)
    ap.add_argument("--fake-embedder", action="store_true", help="wiring test only")
    args = ap.parse_args()

    state = args.state
    if args.state_file:
        with open(args.state_file, encoding="utf8") as f:
            state = f.read()
    candidates = list(args.candidate)
    if args.candidates:
        with open(args.candidates, encoding="utf8") as f:
            candidates += list(json.load(f))
    if not state.strip() or len(candidates) < 1:
        unverifiable("need a non-empty --state and at least one --candidate")

    try:
        from clm import Engine
    except ImportError as e:
        unverifiable(f"contrastive-lm not installed in this python ({e}); pip install contrastive-lm")

    if not os.path.exists(args.ckpt):
        unverifiable(f"CLM checkpoint missing at {args.ckpt}; download Contrastive-LM/CLM-v0.1-8B")

    t0 = time.time()
    if args.fake_embedder:
        embedder = FakeEmbedder()
        embedder_name = embedder.name
    elif os.path.isfile(args.encoder_gguf):
        try:
            embedder = GgufEmbedder(args.encoder_gguf, args.max_tokens)
        except ImportError as e:
            unverifiable(f"llama-cpp-python not installed ({e}); pip install llama-cpp-python")
        except Exception as e:
            unverifiable(f"GGUF encoder failed to load from {args.encoder_gguf}: {e}")
        embedder_name = embedder.name
    else:
        if not os.path.isdir(args.encoder_dir):
            unverifiable(f"Qwen3-8B encoder missing: no GGUF at {args.encoder_gguf} and no bf16 dir at {args.encoder_dir}; run ./setup-system1.sh")
        try:
            embedder = CpuEmbedder(args.encoder_dir, args.max_tokens)
        except Exception as e:  # missing weights surface here, not as a fake rank
            unverifiable(f"encoder failed to load from {args.encoder_dir}: {e}")
        embedder_name = f"Qwen3-8B last-token pooling, CPU bf16 ({args.encoder_dir})"

    try:
        engine = Engine(embedder=embedder, checkpoint=args.ckpt, device="cpu", action_cache=0)
        ranked = engine.rank(state, candidates)
    except Exception as e:
        unverifiable(f"CLM ranking failed: {e}")

    print(json.dumps({
        "model": "Contrastive-LM/CLM-v0.1-8B",
        "embedder": embedder_name,
        "ranked": ranked,
        "elapsed_s": round(time.time() - t0, 2),
    }))


if __name__ == "__main__":
    main()
