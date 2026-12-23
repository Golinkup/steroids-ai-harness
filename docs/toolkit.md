# Toolkit

Zero-dependency building blocks under `harness/core/` and `evals/text-metrics.mjs`.
Every module is importable from Node and reachable from the CLI as JSON:

```
node harness/run.mjs <command> <subcommand> ...
```

MCP clients see the same commands as tools through `harness/mcp-server.mjs`.

## rag

Retrieval primitives.

```
rag tokenize --text <t> | --file <p> [--no-stopwords]
rag bm25 --query <q> --docs '<json array of strings|{id,text}>' [--limit N]
rag rrf --rankings '<json>' [--k 61] [--weights '<json>']
rag chunk --text <t> | --file <p> [--size 1000] [--overlap 200]
rag rank --items '<json [{id,score}]>' [--score-key score]
rag maxsim --query '<json [[...]]>' --doc '<json [[...]]>'
rag embed status | embed --text <t> | --texts '<json array>' [--timeout ms]
```

| Module | Exports |
|---|---|
| `harness/core/bm25.mjs` | `tokenize`, `createBm25` |
| `harness/core/rrf.mjs` | `reciprocalRankFusion` |
| `harness/core/chunker.mjs` | `chunkText` |
| `harness/core/rankers.mjs` | `lostInTheMiddle`, `maxSim` |
| `harness/core/embedding-adapter.mjs` | `embeddingStatus`, `embed` |

`rag embed` is optional: it shells out to `STEROIDS_EMBED_CMD` (stdin JSON
`{texts, model}`, stdout `[...vectors]` or `{vectors}`). When unconfigured,
`status` and `embed` exit 3 with an honest reason.

## model

Local model-file inspection (clean-room parsers, no dependencies).

```
model gguf <file> [--full]
model safetensors <file> [--full]
model tokenizer <file> [--tokens N | --full]
```

| Module | Exports |
|---|---|
| `harness/core/gguf.mjs` | `readGgufHeader`, `ggufSummary` |
| `harness/core/safetensors.mjs` | `parseSafetensors`, `safetensorsSummary` |
| `harness/core/tokenizer.mjs` | `summarizeTokenizer`, `tokenizerVocabTokens` |

Default output is the compact summary; `--full` returns the parsed
header/tensors, and `--tokens N` lists the first N vocabulary entries.

## executors

Coding-agent CLI registry with honest availability checks.

```
executors list            # all executors with availability
executors names           # executor ids
executors check <name>    # exit 0 if available, 1 if not/REJECTED, 64 unknown
executors build <name> --prompt <text> | --prompt-file <p>
          [--model <m>] [--extra-args '<json array>']
```

Module: `harness/core/executors.mjs` (`listExecutors`, `checkExecutor`,
`buildInvocation`, `executorNames`, `isValidExecutor`). `claude` and `goose`
are deliberately marked `REJECTED` (license audit) and never build.

## tripwires

Safety policy checks for shell and edit actions.

```
tripwires list
tripwires check --command "<shell cmd>" [--phase pre|post] [--json]
tripwires check --action '<json>' [--phase pre|post] [--json]
```

Exit 0 when allowed, 1 when blocked. Module: `harness/core/tripwires.mjs`
(`checkTripwires`, `checkTripwiresPre`, `checkTripwiresPost`,
`formatTripwireResult`, `DEFAULT_TRIPWIRES`).

## protocol

OpenAI and Anthropic request builders plus SSE parsers.

```
protocol openai request --model <m> --messages '<json>'
         [--tools '<json>'] [--tool-choice v] [--stream]
         [--temperature N] [--max-tokens N] [--response-format '<json>']
protocol anthropic request --model <m> --messages '<json>'
         [--system <text>] [--tools '<json>'] [--tool-choice v]
         [--stream] [--temperature N] [--max-tokens N]
protocol <openai|anthropic> tool --tool '<json>'
protocol <openai|anthropic> sse --text <t> | --file <p>
protocol <openai|anthropic> collect --text <t> | --file <p>
protocol openai retry --headers '<json>' --attempt N [--base-ms 250] [--max-ms 30000]
```

| Module | Exports |
|---|---|
| `harness/core/openai-client.mjs` | `buildChatCompletionRequest`, `normalizeTool`, `parseSse`, `collectOpenAiStream`, `parseRetryDelayMs` |
| `harness/core/anthropic-messages.mjs` | `buildMessagesRequest`, `normalizeAnthropicTool`, `parseAnthropicSse`, `collectAnthropicStream` |

## eval metrics

Text-evaluation metrics from `evals/text-metrics.mjs`:

```
eval metrics pass-at-k --n N --c C --k K
eval metrics bootstrap-ci --values '[1,2,3]' [--iterations 1000] [--alpha 0.05] [--seed 42]
eval metrics normalize --text <t> | --file <p>
eval metrics exact-match | token-f1 | answer-correctness --pred <text> --ref <text>
eval metrics rubric --items '[{"criterion":"x","score":0.5,"weight":1}]'
eval metrics faithfulness --answer <text> --context <text> [--threshold 0.6]
```

All toolkit commands print JSON to stdout. Usage errors exit 64, input and
parse errors exit 1, and verdict commands (`executors check`, `tripwires
check`, `rag embed`) use their exit code as the answer.
