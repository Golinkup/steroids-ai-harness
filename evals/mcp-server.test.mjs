// mcp-server.test.mjs — A02: harness/mcp-server.mjs speaks MCP over stdio.
// Imports the module (no side effects) and drives the exported
// tools/callTool/handleRequest surface, plus one real stdio round-trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tools, callTool, handleRequest } from "../harness/mcp-server.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, "harness", "mcp-server.mjs");

function project() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "steroids-mcp-server-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeSkill(base, relRoot, slug, { description = "", body = "" } = {}) {
  const dir = path.join(base, relRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: ${description}\n---\n${body}\n`,
  );
}

// --- tool catalog ----------------------------------------------------------

test("tools expose harness commands plus native skill tools", () => {
  const names = tools.map((t) => t.name);
  for (const expected of [
    "status",
    "context",
    "done",
    "gate",
    "skills_list",
    "skill_show",
    "skill_load",
    "basic_memory",
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  assert.equal(new Set(names).size, names.length, "tool names are unique");

  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description, `${t.name} has a description`);
  }
  // Command tools take an argv array; reading commands are annotated read-only.
  assert.deepEqual(byName.status.inputSchema.properties.args.type, "array");
  assert.equal(byName.status.annotations.readOnlyHint, true);
  assert.equal(byName.gate.annotations.readOnlyHint, true);
  assert.equal(byName.probe.annotations.readOnlyHint, false);
  assert.equal(byName.skills_list.annotations.readOnlyHint, true);
  assert.equal(byName.skill_load.annotations.readOnlyHint, false);
  assert.equal(byName.basic_memory.annotations.readOnlyHint, false);
});

// --- skill tools -----------------------------------------------------------

test("skills_list lists project skills, filters by query and respects limit", async () => {
  const root = project();
  const home = project();
  try {
    writeSkill(root, ".steroids/skills", "review-pr", {
      description: "Reviews a PR",
      body: "b1",
    });
    writeSkill(root, ".agents/skills", "deploy-worker", {
      description: "Deploys worker",
      body: "b2",
    });
    writeSkill(home, ".agents/skills", "global-helper", {
      description: "Global only",
      body: "b3",
    });

    const projectList = await callTool("skills_list", {}, { root, home });
    assert.equal(projectList.ok, true);
    const parsed = JSON.parse(projectList.text);
    assert.equal(parsed.scope, "project");
    assert.equal(parsed.total, 2);
    assert.deepEqual(
      parsed.skills.map((s) => s.slug),
      ["deploy-worker", "review-pr"],
    );
    assert.equal(parsed.skills[0].scope, "project");
    assert.ok(parsed.skills[0].path.endsWith("SKILL.md"));

    const all = JSON.parse(
      (await callTool("skills_list", { scope: "all" }, { root, home })).text,
    );
    assert.deepEqual(
      all.skills.map((s) => s.slug),
      ["deploy-worker", "global-helper", "review-pr"],
    );

    const filtered = JSON.parse(
      (
        await callTool(
          "skills_list",
          { scope: "all", query: "GLOBAL" },
          { root, home },
        )
      ).text,
    );
    assert.deepEqual(
      filtered.skills.map((s) => s.slug),
      ["global-helper"],
    );

    const limited = JSON.parse(
      (
        await callTool(
          "skills_list",
          { scope: "all", limit: 1 },
          { root, home },
        )
      ).text,
    );
    assert.equal(limited.total, 3);
    assert.equal(limited.skills.length, 1);
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

test("skill_show returns body or an honest failure", async () => {
  const root = project();
  const home = project();
  try {
    writeSkill(root, ".steroids/skills", "review-pr", {
      description: "Reviews a PR",
      body: "Read the diff.",
    });

    const found = await callTool(
      "skill_show",
      { name: "review-pr" },
      { root, home },
    );
    assert.equal(found.ok, true);
    const shown = JSON.parse(found.text);
    assert.equal(shown.name, "review-pr");
    assert.match(shown.body, /Read the diff\./);

    for (const bad of ["missing-skill", "../review-pr", ""]) {
      const failed = await callTool(
        "skill_show",
        { name: bad },
        { root, home },
      );
      assert.equal(
        failed.ok,
        false,
        `expected failure for ${JSON.stringify(bad)}`,
      );
      assert.match(failed.text, /no SKILL\.md/);
    }
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

test("skill_load records the trace and never loads a missing skill", async () => {
  const root = project();
  const home = project();
  try {
    writeSkill(root, ".agents/skills", "deploy-worker", {
      description: "Deploys",
      body: "deploy body",
    });
    const tracePath = path.join(home, "trace.jsonl");

    const loaded = await callTool(
      "skill_load",
      { name: "deploy-worker", session: "ses_mcp" },
      { root, home, tracePath },
    );
    assert.equal(loaded.ok, true);
    assert.match(JSON.parse(loaded.text).body, /deploy body/);
    const rows = fs
      .readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "deploy-worker");
    assert.equal(rows[0].session, "ses_mcp");

    const missing = await callTool(
      "skill_load",
      { name: "nope" },
      { root, home, tracePath },
    );
    assert.equal(missing.ok, false);
    assert.equal(
      fs.readFileSync(tracePath, "utf8").trim().split("\n").length,
      1,
    );
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

// --- harness command tools -------------------------------------------------

test("command tools run the real CLI and reject bad arguments", async () => {
  const cwd = project();
  try {
    const status = await callTool("status", {}, { cwd });
    assert.equal(status.ok, true, status.text);
    assert.ok(status.text.length > 0);

    const badArgs = await callTool("status", { args: "not-an-array" }, { cwd });
    assert.equal(badArgs.ok, false);
    assert.match(badArgs.text, /args must be an array of strings/);

    const badCwd = await callTool("status", { cwd: 42 }, { cwd });
    assert.equal(badCwd.ok, false);
    assert.match(badCwd.text, /cwd must be a string/);

    const unknown = await callTool("definitely-not-a-tool", {}, { cwd });
    assert.equal(unknown.ok, false);
    assert.match(unknown.text, /unknown tool/);

    const nullArgs = await callTool("status", null, { cwd });
    assert.equal(nullArgs.ok, false);
  } finally {
    cleanup(cwd);
  }
});

// --- JSON-RPC --------------------------------------------------------------

test("handleRequest implements initialize, ping, tools/list and tools/call", async () => {
  const root = project();
  const home = project();
  try {
    writeSkill(root, ".steroids/skills", "review-pr", {
      description: "Reviews",
      body: "body",
    });

    const init = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "steroids-ai-harness");
    assert.ok(init.result.capabilities.tools);

    // Default protocol version when the client omits it.
    const bare = await handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {},
    });
    assert.equal(bare.result.protocolVersion, "2025-06-18");

    const ping = await handleRequest({ jsonrpc: "2.0", id: 3, method: "ping" });
    assert.deepEqual(ping, { jsonrpc: "2.0", id: 3, result: {} });

    const list = await handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
    });
    assert.equal(list.result.tools.length, tools.length);

    const call = await handleRequest(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "skills_list", arguments: { scope: "all" } },
      },
      { root, home },
    );
    assert.equal(call.id, 5);
    assert.equal(call.result.isError, false);
    assert.equal(call.result.content[0].type, "text");
    assert.deepEqual(
      JSON.parse(call.result.content[0].text).skills.map((s) => s.slug),
      ["review-pr"],
    );

    const failedCall = await handleRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "skill_show", arguments: { name: "missing" } },
    });
    assert.equal(failedCall.result.isError, true);

    // Resource/prompt probes complete capability discovery.
    assert.deepEqual(
      (await handleRequest({ jsonrpc: "2.0", id: 7, method: "resources/list" }))
        .result,
      { resources: [] },
    );
    assert.deepEqual(
      (
        await handleRequest({
          jsonrpc: "2.0",
          id: 8,
          method: "resources/templates/list",
        })
      ).result,
      { resourceTemplates: [] },
    );
    assert.deepEqual(
      (await handleRequest({ jsonrpc: "2.0", id: 9, method: "prompts/list" }))
        .result,
      { prompts: [] },
    );

    const unknown = await handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "nope/nope",
    });
    assert.equal(unknown.error.code, -32601);

    // Notifications never get a reply; malformed messages are ignored.
    assert.equal(
      await handleRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      null,
    );
    assert.equal(await handleRequest(null), null);
    assert.equal(await handleRequest([]), null);
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

// --- stdio end-to-end ------------------------------------------------------

function runStdio(lines, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
    child.stdin.end();
  });
}

test("stdio server answers requests by id and survives a malformed line", async () => {
  const home = project();
  try {
    writeSkill(home, ".agents/skills", "global-skill", {
      description: "global",
      body: "g",
    });
    const env = { ...process.env, HOME: home };
    const { code, out } = await runStdio(
      [
        {
          jsonrpc: "2.0",
          id: "a",
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: "b",
          method: "tools/call",
          params: { name: "skills_list", arguments: { scope: "global" } },
        },
        { jsonrpc: "2.0", id: "c", method: "ping" },
      ],
      env,
    );
    assert.equal(code, 0);
    const responses = out
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      responses.map((r) => r.id),
      ["a", "b", "c"],
    );
    const skills = JSON.parse(responses[1].result.content[0].text);
    assert.deepEqual(
      skills.skills.map((s) => s.slug),
      ["global-skill"],
    );
    assert.equal(responses[2].result && typeof responses[2].result, "object");
  } finally {
    cleanup(home);
  }
});

test("stdio server reports a parse error for garbage and keeps serving", async () => {
  const home = project();
  try {
    const env = { ...process.env, HOME: home };
    const child = spawn(process.execPath, [SERVER], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (d) => chunks.push(d));
    child.stdin.write("this is not json\n");
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
    );
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    const responses = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(code, 0);
    assert.equal(responses[0].error.code, -32700);
    assert.equal(responses[0].id, null);
    assert.equal(responses[1].id, 1);
    assert.deepEqual(responses[1].result, {});
  } finally {
    cleanup(home);
  }
});
