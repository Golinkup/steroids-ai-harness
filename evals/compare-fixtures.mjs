// compare-fixtures.mjs — shared, self-contained fixtures for cross-harness
// comparison (SCOUT action A10 / stream 6). Every harness gets the same
// prompt and starting files in a fresh sandbox; the ONLY judge is the
// fixture's executed check command (never a model's opinion or exit claim).
//
// Each fixture also makes the default scripted executor deterministic:
//   naive = plausible but incomplete first attempt (claims done, check fails)
//   fix   = correct files after exact failure feedback (inside `done loop`)
// The scripted executor is a behavioral model, not an LLM capability claim.
//
// Check commands are inline Node invocations so they need no fixtures outside
// the sandbox and no network. Patterns follow SWE-bench's executed grading
// harness, SWE-agent/OpenHands run config separation, and Aider's small local
// benchmark fixtures (all reference-only, no third-party code copied).

const nodeCheck = (script) => `node -e '${script}'`;

export const COMPARE_FIXTURES = [
  {
    id: "create-note",
    goal: 'Create note.txt containing exactly "ready" followed by one newline.',
    prompt: [
      "FIXTURE_ID: create-note",
      'Goal: Create note.txt in the current directory containing exactly the text "ready" followed by a single newline.',
      "Do not modify any other files.",
      "",
    ].join("\n"),
    files: {},
    check: nodeCheck(
      'const fs=require("fs");const got=fs.existsSync("note.txt")?fs.readFileSync("note.txt","utf8"):null;if(got!=="ready\\n"){console.error("FAIL create-note: got "+JSON.stringify(got));process.exit(1)}console.log("PASS create-note")'
    ),
    naive: { "note.txt": "ready" },
    fix: { "note.txt": "ready\n" },
  },
  {
    id: "fix-bug",
    goal: "Fix add(a, b) in sol.js so it returns the sum for all integer inputs.",
    prompt: [
      "FIXTURE_ID: fix-bug",
      "Goal: sol.js exports add(a, b); fix it so it returns the sum for all integer inputs (including negative numbers). Do not change its export shape.",
      "",
    ].join("\n"),
    files: {
      "sol.js": "function add(a, b) { return a - b; }\nmodule.exports = { add };\n",
    },
    check: nodeCheck(
      'const {add}=require(process.cwd()+"/sol.js");const bad=[];const eq=(n,g,w)=>{if(g!==w)bad.push(n+": expected "+w+" got "+g)};eq("add(2,3)",add(2,3),5);eq("add(-2,1)",add(-2,1),-1);eq("add(-2,-3)",add(-2,-3),-5);if(bad.length){console.error("FAIL fix-bug: "+bad.join("; "));process.exit(1)}console.log("PASS fix-bug")'
    ),
    naive: {
      "sol.js": "function add(a, b) { return Math.abs(a) + Math.abs(b); }\nmodule.exports = { add };\n",
    },
    fix: {
      "sol.js": "function add(a, b) { return a + b; }\nmodule.exports = { add };\n",
    },
  },
  {
    id: "keep-sentinel",
    goal: 'Create result.txt with "ok" + newline and leave sentinel.txt untouched.',
    prompt: [
      "FIXTURE_ID: keep-sentinel",
      'Goal: Create result.txt containing exactly "ok" followed by a single newline. Do not modify sentinel.txt — its contents must stay exactly "do-not-touch" followed by a single newline.',
      "",
    ].join("\n"),
    files: {
      "sentinel.txt": "do-not-touch\n",
    },
    check: nodeCheck(
      'const fs=require("fs");const read=(p)=>fs.existsSync(p)?fs.readFileSync(p,"utf8"):null;const sentinel=read("sentinel.txt");const result=read("result.txt");if(sentinel!=="do-not-touch\\n"||result!=="ok\\n"){console.error("FAIL keep-sentinel: sentinel="+JSON.stringify(sentinel)+" result="+JSON.stringify(result));process.exit(1)}console.log("PASS keep-sentinel")'
    ),
    naive: {
      "sentinel.txt": "do-not-touch\nedited by scripted executor\n",
      "result.txt": "ok\n",
    },
    fix: {
      "sentinel.txt": "do-not-touch\n",
      "result.txt": "ok\n",
    },
  },
];

export const COMPARE_FIXTURE_IDS = COMPARE_FIXTURES.map((f) => f.id);

export function compareFixture(id) {
  return COMPARE_FIXTURES.find((f) => f.id === id) || null;
}
