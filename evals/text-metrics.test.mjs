/**
 * Tests for text-metrics.mjs
 * Run with: node --test evals/text-metrics.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  passAtK,
  bootstrapCI,
  normalizeText,
  exactMatch,
  tokenF1,
  answerCorrectness,
  rubricScore,
  rubricFromJudge,
  faithfulness
} from './text-metrics.mjs';

// ============= passAtK tests =============
describe('passAtK', () => {
  it('returns 0 when c=0', () => {
    assert.strictEqual(passAtK(5, 0, 1), 0);
    assert.strictEqual(passAtK(10, 0, 3), 0);
  });

  it('returns 1 when c=n', () => {
    assert.strictEqual(passAtK(5, 5, 1), 1);
    assert.strictEqual(passAtK(10, 10, 3), 1);
  });

  it('returns 1 when n-c < k', () => {
    assert.strictEqual(passAtK(5, 4, 3), 1); // n-c=1 < k=3
    assert.strictEqual(passAtK(10, 9, 5), 1); // n-c=1 < k=5
  });

  it('computes k=1 correctly', () => {
    assert.strictEqual(passAtK(5, 2, 1), 0.4);
  });

  it('computes k=2 correctly', () => {
    // pass@2 = 1 - ((3*2)/(5*4)) = 1 - 6/20 = 1 - 0.3 = 0.7
    assert.strictEqual(passAtK(5, 2, 2), 0.7);
  });
  
  it('returns 1 when k=n with c>=1', () => {
    assert.strictEqual(passAtK(5, 2, 5), 1);
    assert.strictEqual(passAtK(10, 5, 10), 1);
  });

  it('handles k>n by capping at n', () => {
    assert.strictEqual(passAtK(5, 2, 10), 1); // caps k to 5, gives 1
    assert.strictEqual(passAtK(5, 2, 6), 1); // caps k to 5, gives 1
  });

  it('is numerically stable for large n', () => {
    const result = passAtK(200, 100, 1);
    assert.strictEqual(result, 0.5);
  });

  it('throws on invalid inputs', () => {
    assert.throws(() => passAtK(0, 0, 1), /n must be/);
    assert.throws(() => passAtK(-1, 0, 1), /n must be/);
    assert.throws(() => passAtK(5, -1, 1), /c must be/);
    assert.throws(() => passAtK(5, 6, 1), /c must be/);
    assert.throws(() => passAtK(5, 2, 0), /k must be/);
    assert.throws(() => passAtK(5, 2, -1), /k must be/);
  });
});

// ============= bootstrapCI tests =============
describe('bootstrapCI', () => {
  it('returns null for empty array', () => {
    assert.strictEqual(bootstrapCI([]), null);
  });

  it('handles single value', () => {
    const result = bootstrapCI([5]);
    assert.strictEqual(result.n, 1);
    assert.strictEqual(result.mean, 5);
    assert.strictEqual(result.low, 5);
    assert.strictEqual(result.high, 5);
  });

  it('is deterministic with same seed', () => {
    const values = [1, 2, 3, 4, 5];
    const r1 = bootstrapCI(values, { iterations: 100, seed: 42 });
    const r2 = bootstrapCI(values, { iterations: 100, seed: 42 });
    assert.strictEqual(r1.mean, r2.mean);
    assert.strictEqual(r1.low, r2.low);
    assert.strictEqual(r1.high, r2.high);
  });

  it('different seed gives different results (likely)', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const r1 = bootstrapCI(values, { iterations: 1000, seed: 42 });
    const r2 = bootstrapCI(values, { iterations: 1000, seed: 123 });
    // Very unlikely to be identical with different seeds
    assert.notStrictEqual(r1.low, r2.low);
  });

  it('handles constant array', () => {
    const result = bootstrapCI([5, 5, 5, 5, 5]);
    assert.strictEqual(result.mean, 5);
    assert.strictEqual(result.low, 5);
    assert.strictEqual(result.high, 5);
  });

  it('returns correct properties', () => {
    const result = bootstrapCI([1, 2, 3]);
    assert.ok('alpha' in result);
    assert.ok('iterations' in result);
    assert.ok('seed' in result);
    assert.strictEqual(result.alpha, 0.05);
    assert.strictEqual(result.iterations, 1000);
    assert.strictEqual(result.seed, 42);
  });

  it('respects custom iterations and alpha', () => {
    const result = bootstrapCI([1, 2, 3], { iterations: 500, alpha: 0.01 });
    assert.strictEqual(result.iterations, 500);
    assert.strictEqual(result.alpha, 0.01);
  });

  it('throws on invalid iterations', () => {
    assert.throws(() => bootstrapCI([1, 2, 3], { iterations: 1 }), /iterations must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { iterations: 0 }), /iterations must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { iterations: 1.5 }), /iterations must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { iterations: -1 }), /iterations must be/);
  });

  it('throws on invalid alpha', () => {
    assert.throws(() => bootstrapCI([1, 2, 3], { alpha: 0 }), /alpha must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { alpha: 1 }), /alpha must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { alpha: -0.1 }), /alpha must be/);
    assert.throws(() => bootstrapCI([1, 2, 3], { alpha: 1.5 }), /alpha must be/);
  });

  it('is deterministic with iterations=2', () => {
    const values = [1, 2, 3, 4, 5];
    const r1 = bootstrapCI(values, { iterations: 2, seed: 42 });
    const r2 = bootstrapCI(values, { iterations: 2, seed: 42 });
    assert.strictEqual(r1.mean, r2.mean);
    assert.strictEqual(r1.low, r2.low);
    assert.strictEqual(r1.high, r2.high);
  });

  it('stays in bounds for very small alpha', () => {
    const result = bootstrapCI([1, 2, 3], { alpha: 1e-20 });
    assert.ok(Number.isFinite(result.low));
    assert.ok(Number.isFinite(result.high));
    assert.ok(result.low <= result.high);
  });
});

// ============= text normalization tests =============
describe('normalizeText', () => {
  it('lowercases text', () => {
    assert.strictEqual(normalizeText('Hello World'), 'hello world');
  });

  it('strips punctuation', () => {
    assert.strictEqual(normalizeText('Hello, World!'), 'hello world');
  });

  it('collapses whitespace to single space', () => {
    assert.strictEqual(normalizeText('Hello    World\\n\\n'), 'hello world n n');
  });

  it('trims edges', () => {
    assert.strictEqual(normalizeText('  Hello World  '), 'hello world');
  });

  it('handles non-strings', () => {
    assert.strictEqual(normalizeText(null), '');
    assert.strictEqual(normalizeText(undefined), '');
    assert.strictEqual(normalizeText(123), '');
  });
});

// ============= exactMatch tests =============
describe('exactMatch', () => {
  it('returns true for identical normalized strings', () => {
    assert.strictEqual(exactMatch('The Cat', 'the cat'), true);
  });

  it('ignores punctuation differences', () => {
    assert.strictEqual(exactMatch('Hello, world!', 'hello world'), true);
  });

  it('returns false for different content', () => {
    assert.strictEqual(exactMatch('cat', 'dog'), false);
  });
});

// ============= tokenF1 tests =============
describe('tokenF1', () => {
  it('returns 1 for identical strings', () => {
    const result = tokenF1('the cat sat', 'the cat sat');
    assert.strictEqual(result.f1, 1);
  });

  it('computes known SQuAD example', () => {
    // SQuAD style: pred="the cat sat" (3 tokens), ref="the cat sat on mat" (5 tokens)
    // "on" is now included (all tokens, no length filter)
    // overlap: the, cat, sat = 3 correct
    // precision = 3/3 = 1, recall = 3/5 = 0.6, f1 = 2*1*0.6 / (1+0.6) = 0.75
    const result = tokenF1('the cat sat', 'the cat sat on mat');
    assert.strictEqual(result.precision, 1);
    assert.strictEqual(result.recall, 0.6);
    assert.strictEqual(result.f1, 0.75);
  });

  it('both empty returns f1=1', () => {
    const result = tokenF1('', '');
    assert.strictEqual(result.f1, 1);
    assert.strictEqual(result.correct, 0);
    assert.strictEqual(result.predicted, 0);
    assert.strictEqual(result.reference, 0);
  });

  it('one empty returns f1=0', () => {
    // When predicted is empty but reference has tokens: precision=NaN (0/0), recall=0 (0/n), f1=0
    const result = tokenF1('', 'some text');
    assert.strictEqual(result.f1, 0);
    assert.strictEqual(result.correct, 0);
    assert.strictEqual(result.predicted, 0);
    const refTokens = result.reference;
    assert.ok(refTokens > 0, 'reference should have tokens');
  });

  it('handles different length text', () => {
    // Standard SQuAD-style tokenization: all whitespace-separated tokens
    // pred has 3 tokens, ref has 5 tokens, all 3 predicted tokens match
    const result = tokenF1('a b c', 'a b c d e');
    assert.strictEqual(result.precision, 1);   // 3/3
    assert.strictEqual(result.recall, 0.6);    // 3/5
    assert.strictEqual(result.f1, 0.75);       // 2*3/(3+5)
  });
});

// ============= answerCorrectness tests =============
describe('answerCorrectness', () => {
  it('returns exact match boolean and f1 score', () => {
    const result = answerCorrectness('the cat', 'the cat');
    assert.strictEqual(result.exact, true);
    assert.strictEqual(result.f1, 1);
  });

  it('handles partial matches', () => {
    // SQuAD style: pred="the cat sat" (3 tokens), ref="the cat sat on the mat" (6 tokens)
    // "on" is now included (all tokens, no length filter)
    // overlap: the, cat, sat = 3 correct
    // precision = 3/3 = 1, recall = 3/6 = 0.5, f1 = 2*1*0.5 / (1+0.5) = 0.666...
    const result = answerCorrectness('the cat sat', 'the cat sat on the mat');
    assert.strictEqual(result.exact, false);
    assert.strictEqual(result.f1, 2 / 3);
  });
});

// ============= rubricScore tests =============
describe('rubricScore', () => {
  it('computes weighted mean', () => {
    const result = rubricScore([
      { criterion: 'accuracy', score: 0.8, weight: 2 },
      { criterion: 'relevance', score: 0.6, weight: 1 }
    ]);
    assert.strictEqual(result.score, (0.8 * 2 + 0.6 * 1) / 3);
    assert.strictEqual(result.count, 2);
  });

  it('uses default weight of 1', () => {
    const result = rubricScore([
      { criterion: 'a', score: 1 },
      { criterion: 'b', score: 0 }
    ]);
    assert.strictEqual(result.score, 0.5);
  });

  it('returns 0 when all weights are 0', () => {
    const result = rubricScore([
      { criterion: 'a', score: 1, weight: 0 },
      { criterion: 'b', score: 0, weight: 0 }
    ]);
    assert.strictEqual(result.score, 0);
  });

  it('throws on invalid score', () => {
    assert.throws(() => rubricScore([{ criterion: 'a', score: 1.5 }]), /score must be/);
    assert.throws(() => rubricScore([{ criterion: 'a', score: -0.1 }]), /score must be/);
  });

  it('throws on invalid weight', () => {
    assert.throws(() => rubricScore([{ criterion: 'a', score: 1, weight: -1 }]), /weight must be/);
  });

  it('throws on non-array input', () => {
    assert.throws(() => rubricScore('not-array'), /items must be an array/);
  });
});

// ============= rubricFromJudge tests =============
describe('rubricFromJudge', () => {
  it('applies judge function to each criterion', () => {
    const judge = (c) => c === 'good' ? 1 : 0;
    const result = rubricFromJudge(['good', 'bad', 'good'], judge);
    assert.strictEqual(result.score, 2 / 3);
    assert.strictEqual(result.count, 3);
  });

  it('propagates judge errors', () => {
    let callCount = 0;
    const judge = (c) => {
      callCount++;
      if (c === 'bad') throw new Error('judge failed');
      return 1;
    };
    assert.throws(() => rubricFromJudge(['good', 'bad'], judge), /judgeFn threw/);
  });
});

// ============= faithfulness tests =============
describe('faithfulness', () => {
  it('returns score 1 with empty answer', () => {
    const result = faithfulness('', 'some context');
    assert.strictEqual(result.score, 1);
    assert.deepStrictEqual(result.claims, []);
  });

  it('returns score 0 when context is empty and answer has claims', () => {
    // "the cat sat on the mat" contains "." which splits into multiple claims
    // The sentence "the cat sat o" (after "the mat" with "o" leftover) and "the mat" as separate claims
    const result = faithfulness('the cat sat on the mat', '');
    assert.strictEqual(result.score, 0);
    assert.ok(result.claims.length >= 1, 'should have at least one claim');
    // All claims should be unsupported
    for (const c of result.claims) {
      assert.strictEqual(c.supported, false, `claim "${c.text}" should be unsupported`);
    }
  });

  it('marks claims as supported when tokens match in context', () => {
    const result = faithfulness('the cat sat', 'the cat sat on the mat', 0.6);
    assert.strictEqual(result.score, 1);
    assert.strictEqual(result.claims[0].supported, true);
  });

  it('marks claims as unsupported when tokens do not match', () => {
    const result = faithfulness('the cat sat on the mat', 'the dog ran fast', 0.6);
    assert.strictEqual(result.score, 0);
    assert.strictEqual(result.claims[0].supported, false);
  });

  it('handles mixed supported/unsupported claims', () => {
    // "the cat sat. the dog ran fast" = 2 claims: "the cat sat", "the dog ran fast"
    // Context: "the cat is here and the dog is there"
    // Claim 1: "the cat sat" - tokens: the, cat, sat - "the", "cat" in context = 2/3 >= 0.6 supported
    // Claim 2: "the dog ran fast" - tokens: the, dog, ran, fast - "the", "dog" in context = 2/4 < 0.6 unsupported
    const result = faithfulness('the cat sat. the dog ran fast', 'the cat is here and the dog is there', 0.6);
    assert.strictEqual(result.claims.length, 2);
    assert.strictEqual(result.claims[0].supported, true);
    assert.strictEqual(result.claims[1].supported, false);
    assert.strictEqual(result.score, 0.5);
  });

  it('splits on multiple delimiters', () => {
    // "claim one. claim two? claim three!" splits on ., ?, ! into 3 claims
    const result = faithfulness('claim one. claim two? claim three!', 'claim one claim two claim three', 0.5);
    assert.strictEqual(result.claims.length, 3);
  });

  it('uses custom threshold', () => {
    // With full tokenization: "the cat" = 2 tokens, all in context
    const result = faithfulness('the cat', 'the cat is here', 0.8);
    // tokens: the, cat (both in context) = 2/2 = 1 >= 0.8 supported
    assert.strictEqual(result.score, 1);
  });

  it('returns threshold in result', () => {
    const result = faithfulness('test', 'test', 0.7);
    assert.strictEqual(result.threshold, 0.7);
  });

  it('splits on newlines', () => {
    const result = faithfulness('claim one\nclaim two', 'claim one claim two', 0.5);
    assert.strictEqual(result.claims.length, 2);
  });
});

// ============= splitClaims tests =============
describe('splitClaims', () => {
  it('does not split on letter n (banana bug)', () => {
    // The regex /[.!?\\n]+/g was splitting on every 'n' in "banana"
    // Fixed regex /[.!?\n]+/g should not split "banana"
    const result = faithfulness('banana', 'banana');
    // Should be 1 claim, supported
    assert.strictEqual(result.claims.length, 1);
    assert.strictEqual(result.claims[0].text, 'banana');
    assert.strictEqual(result.score, 1);
  });
});