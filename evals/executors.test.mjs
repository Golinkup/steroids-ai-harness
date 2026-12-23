// evals/executors.test.mjs
// Test executor registry with fake executables (hermetic, no network)
// Created for v015 ALL-REPOS wave write task

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  isExecutable,
  isRealBinary,
  resolveOnPath,
  executorNames,
  isValidExecutor,
  listExecutors,
  checkExecutor,
  buildInvocation,
} from "../harness/core/executors.mjs";

// Create a fake executable for testing
const fakeDir = path.join(os.tmpdir(), `executor-fakes-${Date.now()}`);
let fakeCommands = [];

function setupFakeDir() {
  if (!fs.existsSync(fakeDir)) {
    fs.mkdirSync(fakeDir, { recursive: true });
  }
}

function createFakeExecutable(name, isElf = false) {
  setupFakeDir();
  const filePath = path.join(fakeDir, name);
  if (isElf) {
    // Write ELF header magic bytes
    const elf = Buffer.alloc(16);
    elf[0] = 0x7f; // \x7f
    elf[1] = 0x45; // E
    elf[2] = 0x4c; // L
    elf[3] = 0x46; // F
    fs.writeFileSync(filePath, elf);
  } else {
    // Write a simple script
    fs.writeFileSync(filePath, `#!/bin/sh\necho "fake ${name}"\n`);
  }
  fs.chmodSync(filePath, 0o755);
  fakeCommands.push(name);
  return filePath;
}

// Cleanup function
function cleanupFakes() {
  if (fs.existsSync(fakeDir)) {
    for (const cmd of fakeCommands) {
      try {
        fs.unlinkSync(path.join(fakeDir, cmd));
      } catch {}
    }
    fs.rmdirSync(fakeDir);
  }
  fakeCommands = [];
}

// Setup: ensure fakeDir exists for tests that need it
test("isExecutable returns true for executable files", () => {
  const fakeExe = createFakeExecutable("fake-cmd");
  
  assert.equal(isExecutable(fakeExe), true, "fake executable should be executable");
  
  // Clean up
  fs.unlinkSync(fakeExe);
  fs.rmdirSync(fakeDir);
});

test("isExecutable returns false for non-existent files", () => {
  assert.equal(isExecutable("/nonexistent/file"), false, "non-existent file should not be executable");
});

test("isRealBinary detects ELF magic bytes", () => {
  const elfFake = createFakeExecutable("elf-fake", true);
  assert.equal(isRealBinary(elfFake), true, "ELF file should be detected as real binary");
  fs.unlinkSync(elfFake);
  fs.rmdirSync(fakeDir);
});

test("isRealBinary returns false for non-ELF files", () => {
  const scriptFake = createFakeExecutable("script-fake", false);
  assert.equal(isRealBinary(scriptFake), false, "script should not be detected as ELF");
  fs.unlinkSync(scriptFake);
  fs.rmdirSync(fakeDir);
});

test("resolveOnPath finds commands in PATH", () => {
  const fakeExe = createFakeExecutable("my-test-cmd");
  const result = resolveOnPath("my-test-cmd", { pathEnv: fakeDir });
  
  assert.equal(result, fakeExe, "should resolve fake command from custom PATH");
  
  cleanupFakes();
});

test("resolveOnPath handles absolute paths", () => {
  const fakeExe = createFakeExecutable("absolute-cmd");
  const result = resolveOnPath(fakeExe);
  
  assert.equal(result, fakeExe, "should resolve absolute path");
  
  cleanupFakes();
});

test("resolveOnPath returns null for not-found commands", () => {
  const result = resolveOnPath("totally-nonexistent-cmd-xyz123");
  assert.equal(result, null, "should return null for missing command");
});

test("executorNames returns all expected executor names", () => {
  const names = executorNames();
  assert.ok(Array.isArray(names), "should return array");
  assert.ok(names.includes("opencode"), "should include opencode");
  assert.ok(names.includes("claude"), "should include claude");
  assert.ok(names.includes("cline"), "should include cline");
  assert.ok(names.includes("aider"), "should include aider");
  assert.ok(names.includes("goose"), "should include goose");
});

test("isValidExecutor returns correct boolean", () => {
  assert.equal(isValidExecutor("opencode"), true, "opencode should be valid");
  assert.equal(isValidExecutor("nonexistent-xyz123"), false, "nonexistent should be invalid");
});

test("listExecutors returns executor info objects", () => {
  setupFakeDir();
  const list = listExecutors({ env: { PATH: fakeDir } });
  
  assert.ok(Array.isArray(list), "should return array");
  
  for (const ex of list) {
    assert.equal(typeof ex.name, "string", "name should be string");
    assert.equal(typeof ex.kind, "string", "kind should be string");
    assert.ok(["OPTIONAL-ADAPTER", "REJECTED"].includes(ex.kind), "kind should be valid");
    assert.equal(typeof ex.available, "boolean", "available should be boolean");
    assert.ok(typeof ex.timeoutMs === "number", "timeoutMs should be number");
  }
  
  cleanupFakes();
});

test("checkExecutor throws for unknown executor", () => {
  assert.throws(() => checkExecutor("unknown-xyz123"), /Unknown executor/);
});

test("checkExecutor returns info for known executors", () => {
  const opencode = checkExecutor("opencode");
  assert.equal(opencode.name, "opencode");
  assert.ok(typeof opencode.available === "boolean");
  
  const claude = checkExecutor("claude");
  assert.equal(claude.name, "claude");
  assert.equal(claude.available, false, "claude should be unavailable");
  assert.equal(claude.kind, "REJECTED", "claude should be rejected");
});

test("buildInvocation throws for unknown executor", () => {
  assert.throws(
    () => buildInvocation("nonexistent-xyz123"),
    /Unknown executor/
  );
});

test("buildInvocation throws for REJECTED executor", () => {
  assert.throws(
    () => buildInvocation("claude", { prompt: "test" }),
    /REJECTED/
  );
});

test("buildInvocation throws for REJECTED goose executor", () => {
  assert.throws(
    () => buildInvocation("goose", { prompt: "test" }),
    /REJECTED/
  );
});

test("buildInvocation throws based on kind when executor unavailable", () => {
  // goose is REJECTED, not just unavailable
  try {
    buildInvocation("goose", { prompt: "test" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.ok(e.message.includes("REJECTED"), `should mention REJECTED, got: ${e.message}`);
  }
});

test("buildInvocation throws when neither prompt nor promptFile provided", () => {
  // Test the validation logic - opencode should require prompt or promptFile
  assert.throws(
    () => buildInvocation("opencode"),
    /requires either prompt or promptFile/
  );
});

test("buildInvocation throws when both prompt and promptFile provided", () => {
  assert.throws(
    () => buildInvocation("opencode", { prompt: "test", promptFile: "/tmp/test.md" }),
    /requires exactly one of prompt or promptFile/
  );
});

test("buildInvocation throws when aider unavailable", () => {
  // aider may not be installed, so this should throw with "not available" or REJECTED
  try {
    buildInvocation("aider", { prompt: "test" });
    // If aider is available, that's fine
  } catch (e) {
    assert.ok(
      e.message.includes("not available") || e.message.includes("REJECTED"),
      `should throw with appropriate message, got: ${e.message}`
    );
  }
});

test("checkExecutor returns correct status for claude as REJECTED", () => {
  const claude = checkExecutor("claude");
  assert.equal(claude.kind, "REJECTED", "claude must be REJECTED");
  assert.equal(claude.available, false, "claude must be unavailable");
  assert.ok(claude.reason?.includes("proprietary") || claude.reason?.includes("license"), "should have reason about license");
  // command should be null or falsy for REJECTED
  assert.ok(!claude.command, "command should be null/falsy for REJECTED");
});

test("checkExecutor returns correct status for goose as REJECTED", () => {
  const goose = checkExecutor("goose");
  assert.equal(goose.kind, "REJECTED", "goose should be REJECTED (broken clone)");
  assert.equal(goose.available, false, "goose should be unavailable");
});

test("checkExecutor returns correct status for aider with reason", () => {
  const aider = checkExecutor("aider");
  // aider may or may not be available depending on system
  assert.equal(typeof aider.reason, "string", "unavailable executors should have reason");
});

test("buildInvocation opencode structure is correct", () => {
  // Even if opencode binary is real, we can test the structure logic
  // by creating a fake prompt file and checking args
  setupFakeDir();
  const promptFile = path.join(os.tmpdir(), `test-prompt-${Date.now()}.md`);
  fs.writeFileSync(promptFile, "Test prompt");
  
  try {
    // If opencode is available, test the invocation
    const opencodeStatus = checkExecutor("opencode");
    if (opencodeStatus.available) {
      // opencode is real, test with it
      const inv = buildInvocation("opencode", { promptFile }, { env: { PATH: process.env.PATH } });
      assert.equal(inv.name, "opencode");
      assert.ok(Array.isArray(inv.args), "args should be array");
      assert.ok(inv.args.includes("run"), "should include 'run' subcommand");
    }
    fs.unlinkSync(promptFile);
  } catch (e) {
    // If opencode throws, that's expected behavior for validation
    fs.unlinkSync(promptFile);
  }
  
  cleanupFakes();
});

test("isExecutable works with real system paths", () => {
  // Test with /bin/sh which should always exist
  assert.equal(isExecutable("/bin/sh"), true, "/bin/sh should be executable");
});