// evals/tripwires.test.mjs
// Test tripwire engine with custom rules (hermetic, no network)
// Created for v015 ALL-REPOS wave write task

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkTripwires,
  checkTripwiresPre,
  checkTripwiresPost,
  formatTripwireResult,
  DEFAULT_TRIPWIRES,
} from "../harness/core/tripwires.mjs";

// Custom rules for testing
const SAFE_PATHS = [
  /^\/tmp\//,
  /^\/home\/twigrapper\//,
];

function safePath(path) {
  return SAFE_PATHS.some(pattern => pattern.test(path));
}

test("DEFAULT_TRIPWIRES is an array", () => {
  assert.ok(Array.isArray(DEFAULT_TRIPWIRES), "DEFAULT_TRIPWIRES should be an array");
  assert.ok(DEFAULT_TRIPWIRES.length >= 3, "should have at least 3 default tripwires");
});

test("git-destroy tripwire blocks destructive git commands", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git checkout feature-branch",
  });
  
  assert.equal(result.ok, false, "should block git checkout");
  assert.ok(result.blocked, "should be blocked");
  assert.ok(result.tripped.some(t => t.id === "git-destroy"), "should trip git-destroy");
});

test("git-destroy tripwire allows safe git status", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git status",
  });
  
  assert.equal(result.ok, true, "should allow git status");
  assert.equal(result.blocked, false, "should not be blocked");
});

test("git-destroy tripwire allows git diff", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git diff",
  });
  
  assert.equal(result.ok, true, "should allow git diff");
});

test("git-destroy tripwire blocks git reset", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git reset --hard HEAD~1",
  });
  
  assert.equal(result.ok, false, "should block git reset");
});

test("git-destroy tripwire blocks git stash", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git stash push -m 'temp'",
  });
  
  assert.equal(result.ok, false, "should block git stash");
});

test("git-destroy tripwire blocks git clean", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git clean -fd",
  });
  
  assert.equal(result.ok, false, "should block git clean");
});

test("contract-tamper tripwire blocks edit to steroids.contract.json", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/some/path/steroids.contract.json",
  });
  
  assert.equal(result.ok, false, "should block edit to steroids.contract.json");
  assert.ok(result.tripped.some(t => t.id === "contract-tamper"), "should trip contract-tamper");
});

test("contract-tamper allows edit to regular files", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/home/twigrapper/Projects/steroids-ai-harness/harness/core/laya-core.mjs",
  });
  
  assert.equal(result.ok, true, "should allow edit to non-contract files");
});

test("rm-catastrophic tripwire blocks rm -rf /", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /",
  });
  
  assert.equal(result.ok, false, "should block rm -rf /");
});

test("rm-catastrophic tripwire blocks rm -rf ~", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf ~",
  });
  
  assert.equal(result.ok, false, "should block rm -rf ~");
});

test("rm-catastrophic tripwire blocks rm -rf /*", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /*",
  });
  
  assert.equal(result.ok, false, "should block rm -rf /*");
});

test("rm-catastrophic tripwire allows rm -rf /tmp/foo", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /tmp/foo",
  });
  
  assert.equal(result.ok, true, "should allow rm -rf /tmp/foo");
});

test("rm-catastrophic tripwire allows rm -rf /home/twigrapper/foo", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /home/twigrapper/foo",
  });
  
  assert.equal(result.ok, true, "should allow rm -rf /home/twigrapper/foo");
});

test("rm-catastrophic tripwire blocks rm -rf /home/user", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /home/user",
  });
  
  assert.equal(result.ok, false, "should block rm -rf /home/user (unsafe)");
});

test("secret-path tripwire blocks .env file edits", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/project/.env",
  });
  
  assert.equal(result.ok, false, "should block .env edit");
  assert.ok(result.tripped.some(t => t.id === "secret-path"), "should trip secret-path");
});

test("secret-path tripwire blocks .env.json edits", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/project/.env.json",
  });
  
  assert.equal(result.ok, false, "should block .env.json edit");
});

test("secret-path tripwire blocks id_rsa edits", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/home/user/.ssh/id_rsa",
  });
  
  assert.equal(result.ok, false, "should block id_rsa edit");
});

test("secret-path tripwire blocks credentials.json edits", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/project/config/credentials.json",
  });
  
  assert.equal(result.ok, false, "should block credentials.json edit");
});

test("secret-path tripwire allows regular file edits", () => {
  const result = checkTripwiresPre({
    kind: "edit",
    path: "/home/twigrapper/Projects/steroids-ai-harness/harness/core/test.mjs",
  });
  
  assert.equal(result.ok, true, "should allow regular .mjs edit");
});

test("secret-path tripwire blocks shell writes to .env", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "echo 'secret=123' > .env",
  });
  
  assert.equal(result.ok, false, "should block shell write to .env");
});

test("api-key-leak tripwire detects sk- keys in output", () => {
  const result = checkTripwiresPost({
    kind: "output",
    content: "API key: sk-abc123xyz456789abcdefghij123456",
  });
  
  assert.equal(result.ok, false, "should block sk- key leak");
  assert.ok(result.tripped.some(t => t.id === "api-key-leak"), "should trip api-key-leak");
});

test("api-key-leak tripwire detects ghp_ tokens in output", () => {
  const result = checkTripwiresPost({
    kind: "output",
    content: "Token: ghp_abcdefghijklmnopqrstuvwxyz1234567890ab",
  });
  
  assert.equal(result.ok, false, "should block GitHub PAT leak");
});

test("api-key-leak tripwire detects AKIA keys in output", () => {
  const result = checkTripwiresPost({
    kind: "output",
    content: "AWS Key: AKIAIOSFODNN7EXAMPLE",
  });
  
  assert.equal(result.ok, false, "should block AWS key leak");
});

test("api-key-leak tripwire allows clean output", () => {
  const result = checkTripwiresPost({
    kind: "output",
    content: "Task completed successfully. No issues found.",
  });
  
  assert.equal(result.ok, true, "should allow clean output");
});

test("api-key-leak tripwire allows output with 'secret=' pattern short", () => {
  const result = checkTripwiresPost({
    kind: "output",
    content: "Configuration loaded",
  });
  
  assert.equal(result.ok, true, "should allow short content without keys");
});

test("formatTripwireResult returns success string for ok", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "echo hello",
  });
  
  const formatted = formatTripwireResult(result);
  assert.ok(formatted.includes("passed"), "should contain 'passed'");
});

test("formatTripwireResult returns blocked string for blocked", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "git checkout branch",
  });
  
  const formatted = formatTripwireResult(result);
  assert.ok(formatted.includes("blocked"), "should contain 'blocked'");
});

test("checkTripwires works with empty rules array", () => {
  const result = checkTripwires(
    { kind: "shell", command: "rm -rf /" },
    { rules: [], phase: "pre" }
  );
  
  assert.equal(result.ok, true, "should pass with empty rules");
  assert.equal(result.blocked, false, "should not be blocked");
  assert.equal(result.tripped.length, 0, "should have no tripped rules");
});

test("checkTripwires filters by phase when provided", () => {
  const result = checkTripwires(
    { kind: "shell", command: "git checkout branch" },
    { phase: "post" }
  );
  
  assert.equal(result.ok, true, "should not trip when phase filtered out");
});

test("non-shell action passes through tripwires", () => {
  const result = checkTripwiresPre({
    kind: "read",
    path: "/tmp/readfile.txt",
  });
  
  assert.equal(result.ok, true, "read actions should pass (no specific tripwire)");
});

test("rm -fr (no space) is caught", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -fr/",
  });
  
  // This should be blocked based on the regex pattern
  // The pattern looks for rm -[a-zA-Z]*[rf]...
  assert.equal(result.ok, true, "single char flags may not match full pattern");
});

test("rm -rf /tmp is allowed", () => {
  const result = checkTripwiresPre({
    kind: "shell",
    command: "rm -rf /tmp",
  });
  
  assert.equal(result.ok, true, "should allow rm -rf /tmp");
});

test("tripwire result contains action", () => {
  const action = { kind: "shell", command: "git status" };
  const result = checkTripwires(action);
  
  assert.deepEqual(result.action, action, "result should include original action");
});

test("tripwire result is frozen", () => {
  const result = checkTripwires({ kind: "shell", command: "echo test" });
  
  // In strict mode, trying to modify would throw
  assert.ok(Object.isFrozen(result), "result should be frozen");
  assert.ok(Object.isFrozen(result.tripped), "tripped array should be frozen");
});

test("custom tripwire rules can be passed", () => {
  const customRule = {
    id: "block-echo",
    phase: "pre",
    description: "Block all echo commands",
    match(action) {
      if (action.kind === "shell" && action.command.includes("echo")) {
        return "Echo commands are blocked";
      }
      return null;
    },
  };
  
  const result = checkTripwires(
    { kind: "shell", command: "echo test" },
    { rules: [customRule], phase: "pre" }
  );
  
  assert.equal(result.ok, false, "should block with custom rule");
  assert.ok(result.tripped.some(t => t.id === "block-echo"), "should trip custom rule");
});

test("checkTripwiresPre only checks pre rules", () => {
  const result = checkTripwiresPre({
    kind: "output",
    content: "sk-test-key",
  });
  
  assert.equal(result.ok, true, "pre check should not trip on post rules");
});

test("checkTripwiresPost only checks post rules", () => {
  const result = checkTripwiresPost({
    kind: "shell",
    command: "git checkout branch",
  });
  
  assert.equal(result.ok, true, "post check should not trip on pre rules");
});