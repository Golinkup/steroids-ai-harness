// M5: `context --max-tokens` budget packing (rules-core.mjs).
// rules + lessons + gate blocks are packed whole into a token budget
// (tokens ~= ceil(chars/4), the same estimate retrieval.mjs uses); lessons may
// be packed line-by-line; anything that does not fit is reported in `dropped`
// instead of overflowing the budget. Deterministic, zero-dep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, packContext, packContextBudget } from '../harness/core/rules-core.mjs';

const blocks = () => ({
  rules: `R${'ule '.repeat(100)}`, // 500 chars -> 125 tokens
  lessons: [
    'HARNESS LESSONS (mined from your own ledgers):',
    '- GATE t9: LOCAL_FAIL "score 40/100" x3 last 2026-12-22 — STOP/BLOCKED',
    '- SUITE memory: failed in 2 check(s) across 5 rating runs — fix before done',
    '- TASK ship-it: 3 below-gate runs, best 30/100 — rerun the gate',
    '- ADVICE choice B: advised proceed in 3/3 check-ins that ended blocked',
  ].join('\n'),
  gate: `G${'ate '.repeat(120)}`, // 600 chars -> 150 tokens
});

test('M5: estimateTokens is ceil(chars/4); everything fits when the budget allows', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);

  const parts = blocks();
  const packed = packContextBudget(parts, estimateTokens(parts.rules) + estimateTokens(parts.lessons) + estimateTokens(parts.gate) + 8);
  assert.deepEqual(packed.dropped, []);
  assert.equal(packed.included.rules, true);
  assert.equal(packed.included.lessons, true);
  assert.equal(packed.included.gate, true);
  assert.ok(packed.usedTokens <= packed.maxTokens);
  // Canonical text order is preserved even though priority accepted them first.
  assert.ok(packed.text.indexOf(parts.rules) < packed.text.indexOf('HARNESS LESSONS'));
  assert.ok(packed.text.indexOf('HARNESS LESSONS') < packed.text.indexOf(parts.gate));
  assert.equal(packed.remainingTokens, packed.maxTokens - packed.usedTokens);
});

test('M5: a tight budget keeps rules, truncates lessons line-by-line, drops gate', () => {
  const parts = blocks();
  const rulesTokens = estimateTokens(parts.rules);
  // Budget: rules + the lessons header + two body lines, no room for gate.
  const budget = rulesTokens + estimateTokens('- GATE t9: LOCAL_FAIL "score 40/100" x3 last 2026-12-22 — STOP/BLOCKED') + 4;
  const packed = packContextBudget(parts, budget);

  assert.equal(packed.included.rules, true, 'rules are highest priority and always first');
  assert.equal(packed.included.gate, false);
  assert.ok(packed.dropped.includes('gate'));
  assert.ok(packed.usedTokens <= budget, `${packed.usedTokens} must not exceed ${budget}`);

  const lessonsSection = packed.sections.find((s) => s.name === 'lessons');
  assert.ok(lessonsSection, 'lessons section reported');
  if (packed.included.lessons) {
    assert.ok(lessonsSection.droppedLines > 0, 'lessons were truncated line-by-line');
    assert.match(packed.text, /HARNESS LESSONS/);
    assert.doesNotMatch(packed.text, /ADVICE choice B/, 'lowest lesson lines are cut first');
  } else {
    assert.ok(packed.dropped.includes('lessons'));
  }
});

test('M5: priority option decides what survives; packContext wrappers agree', () => {
  const parts = blocks();
  const tight = estimateTokens(parts.gate) + 4; // only room for the gate block
  const gateFirst = packContextBudget(parts, tight, { priority: ['gate', 'rules', 'lessons'] });
  assert.equal(gateFirst.included.gate, true);
  assert.equal(gateFirst.included.rules, false);
  assert.deepEqual(gateFirst.dropped, ['rules', 'lessons']);

  // Default priority (rules, lessons, gate) with default options: the three
  // wrapper shapes must produce identical packs.
  const roomy = estimateTokens(parts.rules) + estimateTokens(parts.lessons) + estimateTokens(parts.gate) + 8;
  const numeric = packContext(parts, roomy);
  const viaOptions = packContext(parts, { maxTokens: roomy });
  const viaParts = packContext({ ...parts, maxTokens: roomy });
  assert.equal(numeric.text, viaOptions.text);
  assert.equal(numeric.text, viaParts.text);
  assert.deepEqual(numeric.dropped, []);
  assert.equal(numeric.included.gate, true);
  // And the default-priority pack at the tight budget keeps rules first, gate last out.
  assert.equal(packContext(parts, tight).included.gate, false);

  // Array shape works too (name/text pairs), including { name, content }.
  const arr = packContext([
    { name: 'rules', text: 'rules body' },
    { name: 'gate', content: 'gate body' },
  ], 100);
  assert.deepEqual(arr.dropped, []);
  assert.match(arr.text, /rules body/);
  assert.match(arr.text, /gate body/);
});

test('M5: oversized blocks and zero budgets degrade honestly (never overflow, never throw)', () => {
  // One oversized block is dropped whole; the text stays empty and within budget.
  const huge = packContextBudget({ rules: 'x'.repeat(40_000) }, 100);
  assert.equal(huge.text, '');
  assert.equal(huge.usedTokens, 0);
  assert.deepEqual(huge.dropped, ['rules']);
  assert.equal(huge.included.rules, false);

  // Zero budget drops everything; unknown budget (Infinity) packs all.
  const zero = packContextBudget(blocks(), 0);
  assert.equal(zero.text, '');
  assert.deepEqual(zero.dropped, ['rules', 'lessons', 'gate']);
  const unbounded = packContextBudget(blocks());
  assert.equal(unbounded.maxTokens, null);
  assert.deepEqual(unbounded.dropped, []);
  assert.equal(unbounded.usedTokens, unbounded.totalTokens);

  // Empty input is a valid, empty pack.
  const empty = packContextBudget({}, 50);
  assert.equal(empty.text, '');
  assert.equal(empty.usedTokens, 0);
  assert.deepEqual(empty.dropped, []);

  // A custom separator is honoured between kept blocks.
  const sep = packContextBudget({ rules: 'aaa', gate: 'bbb' }, 100, { separator: '\n---\n' });
  assert.equal(sep.text, 'aaa\n---\nbbb');
});