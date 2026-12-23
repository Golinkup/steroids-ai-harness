import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { reciprocalRankFusion } from '../harness/core/rrf.mjs';

describe('rrf', () => {
  describe('reciprocalRankFusion', () => {
    it('fuses simple id lists', () => {
      const rankings = [['a', 'b', 'c'], ['c', 'b', 'a']];
      const results = reciprocalRankFusion(rankings);
      
      // c: rank 3 in first (pos 2), rank 1 in second (pos 0)
      // a: rank 1 in first (pos 0), rank 3 in second (pos 2)
      // With k=61, weights=0.5 each:
      // c: 0.5/(62) + 0.5/(62) = 0.5/31 ≈ 0.0161
      // a: 0.5/(62) + 0.5/(62) = same
      // b: 0.5/(63) + 0.5/(62) ≈ same but slightly different
      // Actually let me compute: a = 0.5/62 + 0.5/63 ≈ 0.0160, c = 0.5/63 + 0.5/62 ≈ 0.0160
      // They should be equal or very close, so tie-break by id gives 'a' before 'c'
      assert.ok(results.length >= 2);
      // 'a' should come before 'c' or 'b' due to tie-break
      const aIdx = results.findIndex(r => r.id === 'a');
      const cIdx = results.findIndex(r => r.id === 'c');
      assert.ok(aIdx < cIdx, 'a should come before c due to tie-break');
    });

    it('validates k > 0', () => {
      assert.throws(() => reciprocalRankFusion([['a']], { k: 0 }), /k must be greater than 0/);
      assert.throws(() => reciprocalRankFusion([['a']], { k: -1 }), /k must be greater than 0/);
    });

    it('handles object with results', () => {
      const rankings = [
        { results: [{ id: 'x' }, { id: 'y' }] },
        { results: [{ id: 'z' }, { id: 'x' }], weight: 0.5 }
      ];
      const results = reciprocalRankFusion(rankings);
      assert.ok(results.length >= 2);
    });

    it('handles {ids|results, weight?} shape', () => {
      const rankings = [
        { ids: ['a', 'b'], weight: 1 },
        { ids: ['b', 'c'], weight: 2 }
      ];
      const results = reciprocalRankFusion(rankings);
      // a: 1/(62) = 0.0161
      // b: 1/(62) + 2/(63) = 0.0505
      // c: 2/(62) = 0.0323
      // b should be highest
      assert.strictEqual(results[0].id, 'b');
    });

    it('dedupes ids across lists', () => {
      const rankings = [['a', 'b'], ['b', 'a']];
      const results = reciprocalRankFusion(rankings);
      
      const ids = results.map(r => r.id);
      const uniqueIds = [...new Set(ids)];
      assert.deepStrictEqual(ids, uniqueIds);
    });

    it('sorts by score desc, id asc for ties', () => {
      const rankings = [['a', 'b'], ['b', 'a']];
      const results = reciprocalRankFusion(rankings, { k: 61 });
      
      // Both should have same score, so sorted by id
      // With k=61, weights=0.5 each:
      // a: 0.5/(62) + 0.5/(62) 
      // b: 0.5/(62) + 0.5/(62) 
      // Same score, so a < b alphabetically
      assert.strictEqual(results[0].id, 'a');
      assert.strictEqual(results[1].id, 'b');
    });

    it('handles empty rankings', () => {
      const results = reciprocalRankFusion([]);
      assert.deepStrictEqual(results, []);
    });

    it('handles empty sub-lists', () => {
      const rankings = [['a', 'b'], []];
      const results = reciprocalRankFusion(rankings);
      assert.strictEqual(results.length, 2);
    });

    it('uses default k=61', () => {
      const k = 61;
      const rankings = [['a']];
      const results = reciprocalRankFusion(rankings);
      // Single item 'a' at rank 1: 1/(k + 1) = 1/62
      const expectedScore = 1 / (k + 1);
      assert.ok(Math.abs(results[0].score - expectedScore) < 1e-10, `score ${results[0].score} should equal ${expectedScore}`);
    });

    it('handles custom weights', () => {
      const rankings = [['a', 'b'], ['a', 'c']];
      const results = reciprocalRankFusion(rankings, { weights: [2, 3] });
      // a should be highest because it appears in both lists
      assert.strictEqual(results[0].id, 'a');
    });
  });
});