# Steroids bridge: same LLM, both directions

`steroids bridge` connects the harness engine to the Steroids runtime without
writing into it. It answers two questions, each with its own status:

1. **provider** — which LLM does Steroids actually use, and what env map does a
   harness brain need to use that same provider/model?
2. **connect** — is `steroids-mcp.mjs` registered in the Steroids user config,
   and if not, what exact entry would register it?

Run it:

```bash
node harness/run.mjs steroids bridge            # human report, secrets redacted
node harness/run.mjs steroids bridge --json     # machine report, secrets redacted
node harness/run.mjs steroids bridge --include-secrets --json
node harness/run.mjs steroids bridge --root ~/Projects/steroids
```

Exit code is `0` only when both directions are ready *and* the MCP server is
registered. A missing checkout or config is reported as `unavailable` with
reasons — never as a fake success. The command performs no network calls and
starts no subprocesses.

## Provider direction (Steroids → harness)

The bridge reads the first usable source, in this order:

| Source | Path | Shape |
| --- | --- | --- |
| personal provider config | `~/.steroids/v2/provider_config.json` (override: `STEREOIDS_PERSONAL_PROVIDER_CONFIG_FILE`) | `config.providerConfigRules.providerRules[]` + `defaultModelSelection` |
| legacy CLI config | `~/.steroids/cli/config.json` | `provider` map + `model` selection |
| OpenCode config | `~/.config/opencode/opencode.json` | `providers.<id>.settings.{baseURL,apiKey}` |
| Claude settings | `~/.claude/settings.json` | `env.ANTHROPIC_*` + `model` |
| process env | `ANTHROPIC_*` / `OPENAI_*` | already exported values |

A personal provider rule may inherit `api` from a builtin template
(`<root>/config/provider/steroids-builtin.json`), so a rule with
`templateId` and no `api` still resolves. The selected provider/model comes
from `defaultModelSelection`; without it the first enabled provider with an
API base URL wins.

The derived map uses the same env names the existing brain adapter already
consumes (see [brain-adapter.md](brain-adapter.md)):

- `anthropic-messages` → `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
  `ANTHROPIC_MODEL`, `BRAIN_PROVIDER=claude`, `BRAIN_MODEL=<model>`
- `openai-chat-completions` / `openai-responses` → `OPENAI_BASE_URL`,
  `OPENAI_API_KEY`, `OPENAI_MODEL`, `BRAIN_PROVIDER=opencode`,
  `BRAIN_MODEL=<provider>/<model>`

The report names the winning `source` and lists every rejected source with a
reason, so a fallback is visible instead of silent. Custom provider headers and
missing API keys are reported as warnings, not invented values. For an OpenAI
style provider, `BRAIN_MODEL` resolves only if OpenCode also knows that
provider id; the warning says so.

## Connect direction (harness → Steroids)

`connect` reads `~/.steroids/cli/config.json` and emits a plan for one stdio
entry:

```json
{
  "mcp": {
    "servers": {
      "harness": {
        "type": "stdio",
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/steroids-mcp.mjs"],
        "enabled": true,
        "timeoutMs": 30000
      }
    }
  }
}
```

`status` is `registered` (already present with the same command/args),
`missing` (no entry yet), `conflict` (same name, different command/args), or
`unavailable` (server or config not usable). `features.mcp: false` is surfaced
as a warning because Steroids defaults MCP on.

**The plan is never applied.** `mutates` is always `false`; the bridge does not
create, edit, move, or delete anything under `~/.steroids`. Merging the patch
is a deliberate human/agent step.

## Redaction and honest absence

Credential-looking keys (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`) are
masked as `***` in human output and in `--json` unless `--include-secrets` is
passed. The credentials file itself is only checked for existence; its
contents are never read.

When the checkout or builtin config is absent, `probe.ok` is `false`, the
report lists the exact missing paths, and the command exits non-zero. A
personal provider config is optional: a host that only uses OpenCode or Claude
still gets a usable provider map with `source` naming the fallback.

## Tests

`evals/steroids-bridge.test.mjs` is hermetic: every case builds a temporary
`STEROIDS_ROOT` and `HOME`, covers personal/legacy/template/OpenCode fallbacks,
redaction, absence, plan-only behavior, and the CLI exit codes. See the
[reference entry](reference.md#steroids) for the command summary.
