// loop-adapters.test.mjs — L7: the tiny preset map that makes
// `done loop --agent opencode` / `--agent "claude -p"` work with real CLIs.
// Pure string expansion: no binary is ever executed here.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_PRESETS, agentPresetNames, resolveAgentCommand, agentPresetName,
} from "../harness/done/loop-adapters.mjs";

const PROMPT_TAIL = '"$(cat {prompt_file})"';

test("the preset map exposes opencode and claude", () => {
  assert.deepEqual(agentPresetNames(), ["opencode", "claude"]);
  assert.equal(AGENT_PRESETS.opencode.binaryEnv, "STEROIDS_OPENCODE_BIN");
  assert.equal(AGENT_PRESETS.claude.binaryEnv, "STEROIDS_CLAUDE_BIN");
});

test("--agent opencode expands to a non-interactive run with the prompt file", () => {
  assert.equal(resolveAgentCommand("opencode", { env: {} }), `opencode run --auto ${PROMPT_TAIL}`);
  assert.equal(resolveAgentCommand("opencode run", { env: {} }), `opencode run --auto ${PROMPT_TAIL}`);
  assert.equal(
    resolveAgentCommand("opencode -m anthropic/claude", { env: {} }),
    `opencode run --auto -m anthropic/claude ${PROMPT_TAIL}`,
  );
});

test("--agent claude / claude -p / claude --print all expand to print mode", () => {
  const expected = `claude -p --permission-mode bypassPermissions ${PROMPT_TAIL}`;
  assert.equal(resolveAgentCommand("claude", { env: {} }), expected);
  assert.equal(resolveAgentCommand("claude -p", { env: {} }), expected);
  assert.equal(resolveAgentCommand("claude --print", { env: {} }), expected);
  // Extra flags are kept; -p is added exactly once.
  assert.equal(
    resolveAgentCommand("claude --model opus", { env: {} }),
    `claude --model opus -p --permission-mode bypassPermissions ${PROMPT_TAIL}`,
  );
  assert.equal(
    resolveAgentCommand("claude -p --verbose", { env: {} }),
    `claude -p --verbose --permission-mode bypassPermissions ${PROMPT_TAIL}`,
  );
});

test("binary override env vars win over the default binary", () => {
  assert.match(resolveAgentCommand("claude", { env: { STEROIDS_CLAUDE_BIN: "/opt/bin/claude-x" } }), /^\/opt\/bin\/claude-x /);
  assert.match(resolveAgentCommand("opencode", { env: { STEROIDS_OPENCODE_BIN: "/opt/bin/oc" } }), /^\/opt\/bin\/oc run --auto /);
});

test("raw commands pass through untouched", () => {
  assert.equal(resolveAgentCommand('cat {prompt_file} | mycli', { env: {} }), "cat {prompt_file} | mycli");
  assert.equal(resolveAgentCommand("node agent.mjs && echo done", { env: {} }), "node agent.mjs && echo done");
  assert.equal(resolveAgentCommand("mycli", { env: {} }), "mycli", "an unknown bare word is already a command");
  assert.equal(resolveAgentCommand("", { env: {} }), "");
});

test("agentPresetName names the preset a spec came from", () => {
  assert.equal(agentPresetName("opencode"), "opencode");
  assert.equal(agentPresetName("claude -p"), "claude");
  assert.equal(agentPresetName("claude --model opus"), "claude");
  assert.equal(agentPresetName("opencode -m x/y"), "opencode");
  assert.equal(agentPresetName("mycli {prompt_file}"), null);
  assert.equal(agentPresetName(""), null);
});