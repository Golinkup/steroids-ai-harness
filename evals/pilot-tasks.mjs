// pilot-tasks.mjs — fixtures for the dumb-executor pilot (see
// docs/plans/2026-12-14-dumb-executor-steroids-pilot.md).
//
// Each task: buggy (fails test) -> naive (weak executor's plausible first
// fix; still fails an edge assertion) -> fix (correct; applied only when
// the executor is fed the exact failure, i.e. inside `done loop`).
// Tests print expected/got per assertion so loop feedback is informative.

const t = (body) => body.trim() + "\n";

export const PILOT_TASKS = [
  {
    id: "add",
    goal: "add(a, b) returns the sum",
    buggy: t(`export function add(a, b) { return a - b; }`),
    naive: t(`export function add(a, b) { return Math.abs(a) + Math.abs(b); }`),
    fix: t(`export function add(a, b) { return a + b; }`),
    test: t(`
      import { add } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("add(2,3)", add(2, 3), 5);
      eq("add(-1,1)", add(-1, 1), 0);
      eq("add(-2,-3)", add(-2, -3), -5);
      if (bad) process.exit(1);
      console.log("PASS add");
    `),
  },
  {
    id: "clamp",
    goal: "clamp(x, lo, hi) bounds x to [lo, hi]",
    buggy: t(`export function clamp(x, lo, hi) { return x; }`),
    naive: t(`export function clamp(x, lo, hi) { return Math.min(x, hi); }`),
    fix: t(`export function clamp(x, lo, hi) { return Math.max(lo, Math.min(x, hi)); }`),
    test: t(`
      import { clamp } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("inside", clamp(5, 0, 10), 5);
      eq("above", clamp(15, 0, 10), 10);
      eq("below", clamp(-3, 0, 10), 0);
      if (bad) process.exit(1);
      console.log("PASS clamp");
    `),
  },
  {
    id: "sum-array",
    goal: "sumArray(arr) sums every element (empty -> 0)",
    buggy: t(`
      export function sumArray(arr) {
        let s = 0;
        for (let i = 0; i < arr.length - 1; i++) s += arr[i];
        return s;
      }
    `),
    naive: t(`
      export function sumArray(arr) {
        let s = 0;
        for (let i = 0; i <= arr.length; i++) s += arr[i];
        return s;
      }
    `),
    fix: t(`
      export function sumArray(arr) {
        let s = 0;
        for (let i = 0; i < arr.length; i++) s += arr[i];
        return s;
      }
    `),
    test: t(`
      import { sumArray } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("[1,2,3]", sumArray([1, 2, 3]), 6);
      eq("[]", sumArray([]), 0);
      eq("[-1,1]", sumArray([-1, 1]), 0);
      if (bad) process.exit(1);
      console.log("PASS sumArray");
    `),
  },
  {
    id: "is-palindrome",
    goal: "isPalindrome(s) ignores case, spaces and punctuation",
    buggy: t(`
      export function isPalindrome(s) {
        return s === s.split("").reverse().join("");
      }
    `),
    naive: t(`
      export function isPalindrome(s) {
        const t = s.toLowerCase();
        return t === t.split("").reverse().join("");
      }
    `),
    fix: t(`
      export function isPalindrome(s) {
        const t = s.toLowerCase().replace(/[^a-z0-9]/g, "");
        return t === t.split("").reverse().join("");
      }
    `),
    test: t(`
      import { isPalindrome } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("Racecar", isPalindrome("Racecar"), true);
      eq("hello", isPalindrome("hello"), false);
      eq("phrase", isPalindrome("A man a plan a canal Panama"), true);
      if (bad) process.exit(1);
      console.log("PASS isPalindrome");
    `),
  },
  {
    id: "factorial",
    goal: "factorial(n) returns n! (0! = 1)",
    buggy: t(`
      export function factorial(n) {
        let r = 1;
        for (let i = 1; i < n; i++) r *= i;
        return r;
      }
    `),
    naive: t(`
      export function factorial(n) {
        if (n <= 0) return 0;
        let r = 1;
        for (let i = 1; i <= n; i++) r *= i;
        return r;
      }
    `),
    fix: t(`
      export function factorial(n) {
        if (n <= 1) return 1;
        let r = 1;
        for (let i = 2; i <= n; i++) r *= i;
        return r;
      }
    `),
    test: t(`
      import { factorial } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("5!", factorial(5), 120);
      eq("0!", factorial(0), 1);
      eq("1!", factorial(1), 1);
      if (bad) process.exit(1);
      console.log("PASS factorial");
    `),
  },
  {
    id: "count-words",
    goal: "countWords(s) counts whitespace-separated words (empty -> 0)",
    buggy: t(`
      export function countWords(s) {
        return s.split(" ").length;
      }
    `),
    naive: t(`
      export function countWords(s) {
        return s.trim().split(" ").length;
      }
    `),
    fix: t(`
      export function countWords(s) {
        const t = s.trim();
        return t === "" ? 0 : t.split(/\\s+/).length;
      }
    `),
    test: t(`
      import { countWords } from "./sol.js";
      let bad = 0;
      const eq = (name, got, want) => { if (got !== want) { console.log(\`FAIL \${name}: expected \${want} got \${got}\`); bad++; } };
      eq("two", countWords("hello world"), 2);
      eq("multi-space", countWords("a  b   c"), 3);
      eq("empty", countWords(""), 0);
      if (bad) process.exit(1);
      console.log("PASS countWords");
    `),
  },
];

export const pilotTask = (id) => PILOT_TASKS.find((x) => x.id === id);
