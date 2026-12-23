# Join Basic Memory over MCP

Basic Memory is a local-first Markdown knowledge tool licensed **AGPL-3.0-or-later**.
Steroids is MIT. Rather than copying, vendoring, or importing its Python code, the
harness **joins Basic Memory over the Model Context Protocol (MCP) stdio transport**
and uses its tools, resources and prompts as an external server. No Basic Memory
source file is copied into this repository.

The same join works for any stdio MCP server; the helper defaults target Basic
Memory's `basic-memory mcp` command.

## What ships

| File | Role |
|------|------|
| `harness/core/mcp-client.mjs` | Resolve the command, build a stdio config, register/connect, and send MCP requests |
| `harness/mcp-server.mjs` | Exposes the `basic_memory` tool to MCP clients |
| `harness/evidence.mjs` | `snapshotMcpServer` / `verifyMcpSnapshot` capture and verify resource/prompt evidence |
| `harness/core/server-registry.mjs` | Stdio JSON-RPC client: request ids, timeouts, `cwd`, `env` merge, initialize/discovery |

## Command resolution

`basicMemoryConfig(opts)` picks the first available launcher (no spawn, no network):

1. `opts.command` — explicit executable.
2. `STEROIDS_BASIC_MEMORY_COMMAND` or `BASIC_MEMORY_COMMAND` — env override.
3. `basic-memory` or `bm` on `PATH`.
4. A local checkout virtualenv: `<project>/.venv/bin/basic-memory` (also `bm`),
   where `<project>` comes from `opts.projectDir`, `STEROIDS_BASIC_MEMORY_PROJECT_DIR`,
   `BASIC_MEMORY_PROJECT_DIR`, `~/Projects/basic-memory`, or `~/basic-memory`.
5. `uv run --offline --project <project> basic-memory` when `uv` is on `PATH`
   and a local project with `pyproject.toml` exists. `--offline` prevents a
   network sync; if the environment is not already synced, the join fails.

If none resolve, `basicMemoryConfig` throws an error with
`code: "BASIC_MEMORY_UNAVAILABLE"`, `registerBasicMemory` returns
`{ ok: false, available: false, reason, searched }`, and `basicMemoryStatus`
reports `{ available: false, reason }`. The harness never fabricates a result.

## Config shape and env override

```js
import { basicMemoryConfig, registerBasicMemory } from "./harness/core/mcp-client.mjs";
import { ServerRegistry } from "./harness/core/server-registry.mjs";

const cfg = basicMemoryConfig({
  // all optional:
  command: "/path/to/basic-memory", // default: lookup above
  args: ["mcp"],                    // full argv after command (default ["mcp"])
  env: { BASIC_MEMORY_AUTO_UPDATE: "false" },
  cwd: "/some/project",
  project: "main",                  // adds --project main
  strictProject: true,              // adds --strict-project (requires project)
  timeoutMs: 60000,                 // per-request timeout (default 60000)
});

const registry = new ServerRegistry();
const joined = registerBasicMemory(registry, { env: { MY_FLAG: "1" } });
if (!joined.ok) console.error(joined.reason);
else await registry.connect(joined.name);
```

- `transport` is `stdio` only for the join.
- `config.env` is merged **over** `process.env` by `ServerRegistry.createStdioClient`,
  so callers can override inherited values. `BASIC_MEMORY_AUTO_UPDATE` defaults to
  `false` to keep Basic Memory's background updater off the network; an explicit
  value in `env` wins.
- `config.cwd` is passed to `spawn`.
- The `initialize` handshake sends spec-shaped client capabilities (objects, not
  booleans) and the server's `serverInfo`, protocol version and declared
  capabilities are stored on the connection (`server.serverInfo`,
  `server.protocolVersion`, `server.capabilities`).

## MCP tool: `basic_memory`

`harness/mcp-server.mjs` exposes one join tool. It spawns the server for the
call and disconnects in `finally`, so every action is isolated.

| Action | Input | Result |
|--------|-------|--------|
| `status` | optional resolution opts | availability, resolved command/args/source; `ok:false` when unavailable |
| `capabilities` | — | `server` info, `tools`/`resources`/`resourceTemplates`/`prompts` names, counts |
| `tools` | `maxItems?` | tool names + descriptions from `tools/list` |
| `resources` | `maxItems?` | resource metadata + templates |
| `prompts` | `maxItems?` | prompt names, descriptions, argument schemas |
| `call` | `tool`, `arguments` | `tools/call` result (JSON, bounded to 64 KiB); `ok:false` on `isError` |
| `read` | `uri` | `resources/read` contents (JSON, bounded to 64 KiB) |
| `snapshot` | `outFile` or `evidenceDir`, `maxItems?`, `maxResourceBytes?` | writes evidence snapshot and returns file, manifest sha256, counts |

Common optional fields: `command`, `args`, `env`, `project`, `strictProject`,
`projectDir`, `cwd`, `timeoutMs`. Errors return `{ ok: false, text: reason }`
(which the MCP server maps to `isError: true`).

## Evidence snapshots (A11)

`snapshotMcpServer(source, opts)` in `harness/evidence.mjs` accepts a
`ServerRegistry`, a connection (`server.client`), or a raw client with `send`.
It queries, in order:

1. `resources/list` (paginated by `cursor`, capped by `maxItems`, default 500)
2. `resources/templates/list`
3. `prompts/list`
4. `resources/read` for every resource URI (unless `readResources: false`)

and writes one JSON file atomically (temp file + rename) only after the list
queries succeed:

```json
{
  "schema": "steroids.mcp-snapshot.v1",
  "ts": "2026-12-21T12:00:00.000Z",
  "server": {
    "name": "basic-memory",
    "transport": "stdio",
    "command": "…",
    "args": ["mcp"],
    "serverInfo": { "name": "Basic Memory", "version": "1.1.0" }
  },
  "capabilities": { "resources": true, "resourceTemplates": true, "prompts": true },
  "limits": { "maxItems": 500, "maxResourceBytes": 4096, "readResources": true },
  "truncated": { "resources": false, "resourceTemplates": false, "prompts": false },
  "complete": true,
  "resources": [
    {
      "uri": "memory://…",
      "name": "…",
      "description": "…",
      "mimeType": "text/markdown",
      "bytes": 123,
      "sha256": "<metadata sha256>",
      "read": {
        "ok": true,
        "bytes": 456,
        "sha256": "<sha256 of canonical JSON contents>",
        "contentCount": 1,
        "text": "…bounded to maxResourceBytes…",
        "truncated": false
      }
    }
  ],
  "resourceTemplates": [{ "uriTemplate": "memory://…/{path}", "bytes": 80, "sha256": "…" }],
  "prompts": [
    {
      "name": "…",
      "description": "…",
      "arguments": [{ "name": "query", "description": "…", "required": true }],
      "bytes": 90,
      "sha256": "…"
    }
  ],
  "manifest": {
    "resources": [{ "uri": "memory://…", "bytes": 123, "sha256": "…", "readBytes": 456, "readSha256": "…" }],
    "resourceTemplates": [{ "uriTemplate": "memory://…/{path}", "bytes": 80, "sha256": "…" }],
    "prompts": [{ "name": "…", "bytes": 90, "sha256": "…" }],
    "sha256": "<sha256 of canonical manifest without this field>"
  }
}
```

- **Deterministic**: items are sorted by URI / template / name; hashes use
  canonical JSON (sorted keys); pass a fixed `now` to make files byte-identical
  across runs.
- **Bounded**: `maxResourceBytes` (default 4096) truncates `read.text` and sets
  `read.truncated`; `read.sha256` and `read.bytes` always cover the full
  canonical contents array, not the snippet. `maxItems` caps each list.
- **No secret leakage**: only `command`/`args`/server info are recorded; child
  `env` is never written.
- **Fail closed**: unreachable server, failed handshake, missing
  `serverName`, unregistered name, or any list error returns
  `{ ok: false, reason }`. No file or directory is created. Per-resource read
  errors are recorded honestly in `read.error` (and `complete` becomes false)
  without inventing content.
- `verifyMcpSnapshot(snapshot)` checks schema, sort order, per-item metadata
  hashes and the manifest digest. `readMcpSnapshot(file)` returns `null` for a
  missing or malformed file.
- `ts` is `now` normalised to ISO; default is the capture time.

Example:

```js
import { snapshotMcpServer, verifyMcpSnapshot, readMcpSnapshot } from "./harness/evidence.mjs";

const res = await snapshotMcpServer(registry, {
  serverName: "basic-memory",
  outFile: "/tmp/basic-memory-snapshot.json",
  now: new Date(),
});
if (!res.ok) throw new Error(res.reason);
const check = verifyMcpSnapshot(readMcpSnapshot(res.file));
if (!check.ok) throw new Error(check.reason);
```

## Limitations and honest claims

- Basic Memory is **not bundled**. Joining requires a local Python 3.12+ install
  or synced checkout; the harness never installs it from the network.
- Only the **stdio** transport is joined. Basic Memory's streamable-HTTP/SSE
  transports are not wired here (and its HTTP mode has no inbound auth).
- A snapshot is a read-only observation of one moment. It hashes metadata and
  resource reads and stores bounded text; it does **not** store binary blobs
  (only `blobBytes`), does not call `prompts/get` (prompt bodies may require
  arguments), and cannot prove the external server's database is unchanged
  afterward.
- `resources/read` may be refused per URI by the server; those failures are
  recorded per item and never replaced with placeholder content.
- The join does not copy, relink, or relicense Basic Memory code. It uses the
  public MCP wire protocol; Basic Memory remains under AGPL-3.0-or-later and the
  harness remains MIT.

## Live check (manual, not part of the test suite)

On a machine with the local checkout already synced (offline):

```bash
node --input-type=module -e '
import { ServerRegistry } from "./harness/core/server-registry.mjs";
import { basicMemoryStatus, registerBasicMemory } from "./harness/core/mcp-client.mjs";
import { snapshotMcpServer, verifyMcpSnapshot, readMcpSnapshot } from "./harness/evidence.mjs";
console.log(basicMemoryStatus());
const reg = new ServerRegistry();
const joined = registerBasicMemory(reg);
if (!joined.ok) throw new Error(joined.reason);
await reg.connect("basic-memory");
const snap = await snapshotMcpServer(reg, { serverName: "basic-memory", outFile: "/tmp/bm-snapshot.json" });
if (!snap.ok) throw new Error(snap.reason);
console.log(snap.file, verifyMcpSnapshot(readMcpSnapshot(snap.file)).ok);
await reg.shutdown();
'
```

The automated tests (`evals/mcp-join.test.mjs`, `evals/mcp-snapshots.test.mjs`)
use an inline hermetic fake stdio server and never require Python or network.

## Proposed `run.mjs` wiring (director)

`harness/run.mjs` is not edited by the MCP join work. To expose the join on the
CLI, add a `case "mcp:join":` dispatch importing:

- `harness/core/mcp-client.mjs`: `basicMemoryStatus`, `basicMemoryConfig`,
  `connectBasicMemory`, `callMcpTool`, `readMcpResource`, `listMcpItems`
- `harness/evidence.mjs`: `snapshotMcpServer`, `verifyMcpSnapshot`

Suggested subcommands: `status`, `capabilities` (connect, print tool/resource/
prompt names, disconnect), `snapshot --server basic-memory [--out file]`.
Also consider adding the snapshot directory (default
`~/.steroids/evidence/mcp`) to `evidence pack` if captured snapshots should be
included in the pack manifest.

## OpenCode MCP wiring (key-free reference servers)

Local OpenCode servers (`~/.config/opencode/opencode.json`) pass child
environment variables under `environment`, not `env` (as the existing `browse`
entry does). The `basic-memory` entry was fixed to use `environment` while
keeping `BASIC_MEMORY_AUTO_UPDATE=false`.

Three key-free reference servers were probed live over stdio and added only
after each probe exited 0 with tools listed:

```bash
node harness/run.mjs mcp:join capabilities --command npx --args '["-y","@modelcontextprotocol/server-sequential-thinking"]'
node harness/run.mjs mcp:join capabilities --command npx --args '["-y","@modelcontextprotocol/server-memory"]'
node harness/run.mjs mcp:join capabilities --command npx --args '["-y","@modelcontextprotocol/server-filesystem","/home/twigrapper"]'
```

- `sequential-thinking`: `sequential-thinking-server` 2.2.2 — 1 tool (`sequentialthinking`).
- `memory`: `memory-server` 2.2.4 — 9 tools, 1 resource (`memory://knowledge-graph`).
- `filesystem`: `secure-filesystem-server` 2.5.0 — 18 tools, 1 resource template (`file://{+path}`), rooted at `/home/twigrapper`.

## Verify

```bash
node --test evals/mcp-server.test.mjs evals/mcp-join.test.mjs evals/mcp-snapshots.test.mjs evals/mcp-core.test.mjs
npx oxlint --deny-warnings harness/mcp-server.mjs harness/evidence.mjs harness/core/server-registry.mjs harness/core/mcp-client.mjs evals/mcp-server.test.mjs evals/mcp-join.test.mjs evals/mcp-snapshots.test.mjs
```
