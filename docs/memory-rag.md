# Memory & RAG Toolkit

## What's Available (Zero-Dep)

- **BM25** (`harness/core/bm25.mjs`): Full-text ranking with k1=1.2, b=0.75, query and document scoring
- **RRF** (`harness/core/rrf.mjs`): Reciprocal Rank Fusion (k=61) for multi-list merging
- **Chunker** (`harness/core/chunker.mjs`): Recursive text splitter with configurable size/overlap
- **Rankers** (`harness/core/rankers.mjs`): `lostInTheMiddle` re-ranking, `maxSim` ColBERT-style similarity
- **Embedding Adapter** (`harness/core/embedding-adapter.mjs`): Optional subprocess embedder with honest `unavailable` status

## Current Limits

- No local vector DB/server (chroma/qdrant/weaviate require Python/Rust environments)
- No bundled embedding model (sentence-transformers/fastembed not cached; this box has no local model)
- Embedding adapter returns `available: false` unless `STEROIDS_EMBED_CMD` is configured

## Attribution

Algorithms reimplemented clean-room from:
- BM25: qdrant, chroma specifications (Apache-2.0)
- RRF: haystack `haystack/utils/misc.py` (Apache-2.0)
- Chunker: langchain text-splitters pattern (MIT)
- Rankers: haystack `components/rankers` (Apache-2.0)