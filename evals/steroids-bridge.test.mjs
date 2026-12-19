// Hermetic tests for the Steroids bridge. Every case builds its own temp
// STEROIDS_ROOT and HOME, so nothing here reads or writes the real
// ~/.steroids or ~/Projects/steroids.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  bridgeStatus,
  buildConnectPlan,
  deriveProviderEnv,
  formatHuman,
  probeSteroids,
  redactEnv,
  resolveSteroidsRoot,
  steroidsPaths,
} from "../harness/core/steroids-bridge.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUN = path.join(ROOT, "harness", "run.mjs");
const SERVER = path.join(ROOT, "steroids-mcp.mjs");
const SECRET = "sk-test-secret-123";

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const BUILTIN = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      templateRules: [
        {
          templateId: "steroids-api",
          config: {
            access: { type: "zhipu-coding-plan-api-key" },
            api: { type: "anthropic-messages", baseUrl: "https://steroids.example/api/anthropic" },
            builtinModelIds: ["GLM-5.3"],
          },
        },
      ],
      providerRules: [],
    },
  },
};

const PERSONAL_ANTHROPIC = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "personal-anthropic",
          providerName: "My Anthropic",
          enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "api-key", apiKey: SECRET },
            api: { type: "anthropic-messages", baseUrl: "https://api.example/v1" },
            personalModelIds: ["claude-x"],
          },
        },
      ],
    },
    defaultModelSelection: { providerId: "personal-anthropic", modelId: "claude-x" },
  },
};

const PERSONAL_OPENAI = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "personal-openai",
          enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "api-key", apiKey: SECRET },
            api: { type: "openai-chat-completions", baseUrl: "https://openai.example/v1" },
            personalModelIds: ["gpt-x"],
          },
        },
      ],
    },
    defaultModelSelection: { providerId: "personal-openai", modelId: "gpt-x" },
  },
};

const PERSONAL_TEMPLATE = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "templated",
          templateId: "steroids-api",
          enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "zhipu-coding-plan-api-key", apiKey: SECRET },
            personalModelIds: ["GLM-5.3"],
          },
        },
      ],
    },
    defaultModelSelection: { providerId: "templated", modelId: "GLM-5.3" },
  },
};

const LEGACY = {
  model: "legacy-provider/legacy-model",
  provider: {
    "legacy-provider": {
      kind: "openai-compatible",
      options: { baseURL: "https://legacy.example/v1", apiKey: SECRET },
      models: { "legacy-model": { id: "legacy-model" } },
    },
  },
};

function fixture({ personal, legacy, registered, featuresMcp } = {}) {
  const home = tmp("steroids-home-");
  const root = tmp("steroids-root-");
  writeJson(path.join(root, "config", "provider", "steroids-builtin.json"), BUILTIN);
  if (personal) writeJson(path.join(home, ".steroids", "v2", "provider_config.json"), personal);
  if (legacy) writeJson(path.join(home, ".steroids", "cli", "config.json"), legacy);
  if (registered) {
    const file = path.join(home, ".steroids", "cli", "config.json");
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    existing.mcp = { servers: { harness: registered } };
    if (featuresMcp !== undefined) existing.features = { mcp: featuresMcp };
    writeJson(file, existing);
  }
  return { home, root, env: { HOME: home } };
}

test("resolveSteroidsRoot: flag > STEROIDS_ROOT > default", () => {
  assert.equal(resolveSteroidsRoot({ root: "/tmp/x", env: { STEROIDS_ROOT: "/tmp/y" }, home: "/h" }).source, "flag");
  assert.equal(resolveSteroidsRoot({ env: { STEROIDS_ROOT: "/tmp/y" }, home: "/h" }).root, "/tmp/y");
  assert.equal(resolveSteroidsRoot({ env: {}, home: "/h" }).root, "/h/Projects/steroids");
});

test("steroidsPaths: personal config override is honored", () => {
  const paths = steroidsPaths({ env: { HOME: "/h", STEREOIDS_PERSONAL_PROVIDER_CONFIG_FILE: "~/custom.json" }, home: "/h" });
  assert.equal(paths.personalProviderConfig, "/h/custom.json");
  assert.equal(paths.userConfig, "/h/.steroids/cli/config.json");
});

test("probeSteroids: present checkout is ok, missing checkout is not", () => {
  const { root, env } = fixture();
  const present = probeSteroids({ root, env });
  assert.equal(present.ok, true);
  assert.equal(present.checks.find((c) => c.id === "root").ok, true);
  assert.equal(present.checks.find((c) => c.id === "personal-provider-config").ok, false);

  const missing = probeSteroids({ root: path.join(root, "nope"), env });
  assert.equal(missing.ok, false);
  assert.ok(missing.reasons.some((line) => line.includes("builtin-provider-config")));
});

test("deriveProviderEnv: personal anthropic config maps to ANTHROPIC_*", () => {
  const { root, env } = fixture({ personal: PERSONAL_ANTHROPIC });
  const result = deriveProviderEnv({ root, env });
  assert.equal(result.ok, true);
  assert.equal(result.source, "personal-provider-config");
  assert.equal(result.env.ANTHROPIC_BASE_URL, "https://api.example/v1");
  assert.equal(result.env.ANTHROPIC_AUTH_TOKEN, SECRET);
  assert.equal(result.env.ANTHROPIC_MODEL, "claude-x");
  assert.equal(result.env.BRAIN_PROVIDER, "claude");
  assert.equal(result.env.BRAIN_MODEL, "claude-x");
});

test("deriveProviderEnv: personal openai config maps to OPENAI_*", () => {
  const { root, env } = fixture({ personal: PERSONAL_OPENAI });
  const result = deriveProviderEnv({ root, env });
  assert.equal(result.ok, true);
  assert.equal(result.env.OPENAI_BASE_URL, "https://openai.example/v1");
  assert.equal(result.env.OPENAI_API_KEY, SECRET);
  assert.equal(result.env.OPENAI_MODEL, "gpt-x");
  assert.equal(result.env.BRAIN_PROVIDER, "opencode");
  assert.equal(result.env.BRAIN_MODEL, "personal-openai/gpt-x");
});

test("deriveProviderEnv: template inheritance supplies api when the rule omits it", () => {
  const { root, env } = fixture({ personal: PERSONAL_TEMPLATE });
  const result = deriveProviderEnv({ root, env });
  assert.equal(result.ok, true);
  assert.equal(result.providerId, "templated");
  assert.equal(result.env.ANTHROPIC_BASE_URL, "https://steroids.example/api/anthropic");
  assert.equal(result.env.ANTHROPIC_AUTH_TOKEN, SECRET);
});

test("deriveProviderEnv: legacy CLI provider/model fallback", () => {
  const { root, env } = fixture({ legacy: LEGACY });
  const result = deriveProviderEnv({ root, env });
  assert.equal(result.ok, true);
  assert.equal(result.source, "legacy-cli-config");
  assert.equal(result.env.OPENAI_BASE_URL, "https://legacy.example/v1");
  assert.equal(result.env.OPENAI_MODEL, "legacy-model");
  assert.equal(result.env.BRAIN_MODEL, "legacy-provider/legacy-model");
});

test("deriveProviderEnv: opencode settings fallback", () => {
  const home = tmp("steroids-home-");
  const root = tmp("steroids-root-");
  writeJson(path.join(root, "config", "provider", "steroids-builtin.json"), BUILTIN);
  writeJson(path.join(home, ".config", "opencode", "opencode.json"), {
    providers: {
      nvidia: { settings: { baseURL: "http://127.0.0.1:4000/v1", apiKey: SECRET } },
    },
    agents: { compaction: { model: "nvidia/qwen/qwen4-35b-a3b" } },
  });
  const result = deriveProviderEnv({ root, env: { HOME: home } });
  assert.equal(result.ok, true);
  assert.equal(result.source, "opencode-config");
  assert.equal(result.env.OPENAI_BASE_URL, "http://127.0.0.1:4000/v1");
  assert.equal(result.env.OPENAI_MODEL, "qwen/qwen4-35b-a3b");
});

test("deriveProviderEnv: absent everything is unavailable with reasons", () => {
  const home = tmp("steroids-home-");
  const root = tmp("steroids-root-");
  const result = deriveProviderEnv({ root, env: { HOME: home } });
  assert.equal(result.ok, false);
  assert.deepEqual(result.env, {});
  assert.equal(result.attempts.length, 5);
  assert.ok(result.reasons.some((line) => line.includes("personal-provider-config")));
});

test("redactEnv masks credentials only", () => {
  assert.deepEqual(redactEnv({ OPENAI_API_KEY: SECRET, ANTHROPIC_AUTH_TOKEN: SECRET, BRAIN_MODEL: "x" }), {
    OPENAI_API_KEY: "***",
    ANTHROPIC_AUTH_TOKEN: "***",
    BRAIN_MODEL: "x",
  });
});

test("bridgeStatus redacts by default and includes secrets only on request", () => {
  const { root, env } = fixture({ personal: PERSONAL_ANTHROPIC });
  const safe = bridgeStatus({ root, env });
  assert.equal(JSON.stringify(safe).includes(SECRET), false);
  assert.equal(safe.provider.env.ANTHROPIC_AUTH_TOKEN, "***");
  assert.equal(safe.provider.secretsIncluded, false);

  const full = bridgeStatus({ root, env, includeSecrets: true });
  assert.equal(full.provider.env.ANTHROPIC_AUTH_TOKEN, SECRET);
  assert.equal(full.provider.secretsIncluded, true);
});

test("buildConnectPlan: missing entry is a plan, never a write", () => {
  const { root, env } = fixture({ legacy: LEGACY });
  const target = path.join(env.HOME, ".steroids", "cli", "config.json");
  const before = fs.readFileSync(target, "utf8");
  const plan = buildConnectPlan({ root, env, serverPath: SERVER });
  assert.equal(plan.mutates, false);
  assert.equal(plan.status, "missing");
  assert.equal(plan.entry.type, "stdio");
  assert.equal(plan.entry.command, process.execPath);
  assert.equal(plan.entry.args[0], SERVER);
  assert.equal(plan.entry.enabled, true);
  assert.equal(plan.patch.mcp.servers.harness.args[0], SERVER);
  assert.equal(fs.readFileSync(target, "utf8"), before, "Steroids config must be untouched");
});

test("buildConnectPlan: matching entry is registered; a different one conflicts", () => {
  const matching = { type: "stdio", command: process.execPath, args: [SERVER], enabled: true, timeoutMs: 30000 };
  const good = fixture({ personal: PERSONAL_ANTHROPIC, registered: matching });
  const goodPlan = buildConnectPlan({ root: good.root, env: good.env, serverPath: SERVER });
  assert.equal(goodPlan.status, "registered");
  assert.equal(goodPlan.registered, true);
  assert.equal(goodPlan.ok, true);

  const bad = fixture({ personal: PERSONAL_ANTHROPIC, registered: { type: "stdio", command: "/bin/other", args: ["x"] } });
  const badPlan = buildConnectPlan({ root: bad.root, env: bad.env, serverPath: SERVER });
  assert.equal(badPlan.status, "conflict");
  assert.equal(badPlan.ok, false);
});

test("buildConnectPlan: features.mcp false is a warning, not a silent pass", () => {
  const matching = { type: "stdio", command: process.execPath, args: [SERVER], enabled: true, timeoutMs: 30000 };
  const { root, env } = fixture({ personal: PERSONAL_ANTHROPIC, registered: matching, featuresMcp: false });
  const plan = buildConnectPlan({ root, env, serverPath: SERVER });
  assert.equal(plan.featuresMcp, false);
  assert.ok(plan.warnings.some((line) => line.includes("features.mcp")));
});

test("bridgeStatus: registered fixture is ok and formatHuman stays redacted", () => {
  const matching = { type: "stdio", command: process.execPath, args: [SERVER], enabled: true, timeoutMs: 30000 };
  const { root, env } = fixture({ personal: PERSONAL_ANTHROPIC, registered: matching });
  const report = bridgeStatus({ root, env });
  assert.equal(report.ok, true);
  assert.equal(report.connect.registered, true);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  const human = formatHuman(report);
  assert.equal(human.includes(SECRET), false);
  assert.match(human, /status: connected/);
  assert.match(human, /connect: registered/);
});

test("CLI: steroids bridge --json reports absent config honestly (exit 1)", () => {
  const home = tmp("steroids-cli-home-");
  const root = tmp("steroids-cli-root-");
  const env = { HOME: home, STEROIDS_ROOT: root, PATH: process.env.PATH };
  const run = spawnSync(process.execPath, [RUN, "steroids", "bridge", "--json"], { encoding: "utf8", env, timeout: 60000 });
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.schema, "steroids-bridge/v1");
  assert.equal(report.ok, false);
  assert.equal(report.probe.ok, false);
  assert.equal(report.provider.ok, false);
  assert.ok(report.reasons.length > 0);
});

test("CLI: steroids bridge exits 0 only when both directions are ready", () => {
  const matching = { type: "stdio", command: process.execPath, args: [SERVER], enabled: true, timeoutMs: 30000 };
  const { root, env } = fixture({ personal: PERSONAL_ANTHROPIC, registered: matching });
  const run = spawnSync(process.execPath, [RUN, "steroids", "bridge", "--json"], {
    encoding: "utf8",
    env: { ...env, STEROIDS_ROOT: root, PATH: process.env.PATH },
    timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.connect.registered, true);
  assert.equal(run.stdout.includes(SECRET), false, "default CLI output must not leak secrets");
});

test("CLI: steroids without bridge subcommand exits 64", () => {
  const run = spawnSync(process.execPath, [RUN, "steroids"], { encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 64);
  assert.match(run.stderr, /steroids bridge/);
});
