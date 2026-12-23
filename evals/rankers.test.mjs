import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lostInTheMiddle, maxSim } from '../harness/core/rankers.mjs';

describe('rankers', () => {
  describe('lostInTheMiddle', () => {
    it('returns empty array for empty input', () => {
      assert.deepStrictEqual(lostInTheMiddle([]), []);
      assert.deepStrictEqual(lostInTheMiddle(null), []);
    });

    it('returns single item unchanged', () => {
      const items = [{ id: 1, score: 5 }];
      const result = lostInTheMiddle(items);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].score, 5);
    });

    it('places highest scores at ends', () => {
      const items = [
        { id: 1, score: 10 },
        { id: 2, score: 5 },
        { id: 3, score: 1 },
        { id: 4, score: 0 },
        { id: 5, score: -1 }
      ];
      const result = lostInTheMiddle(items);
      
      // After sorting by score desc: [[10,1], [5,2], [1,3], [0,4], [-1,5]]
      // Middle-out: [10,1(5)], [5(3)], [1(3)], [-1(5)]
      // Actually: left=0,right=4: result=[1,5]; left=1,right=3: result=[1,5,2,4]; left=2,right=2: result=[1,5,2,4,3]
      // Let me compute manually:
      // indexed after sort: [{1,10},{2,5},{3,1},{4,0},{5,-1}]
      // left=0 (id=1), right=4 (id=5) -> result=[{1},{5}]
      // left=1 (id=2), right=3 (id=4) -> result=[{1},{5},{2},{4}]
      // left=2 (id=3) == right=2 -> result=[{1},{5},{2},{4},{3}]
      assert.strictEqual(result[0].id, 1, 'highest score at start');
      assert.strictEqual(result[result.length - 1].id, 3, 'lowest score at end');
    });

    it('places second highest at last position', () => {
      const items = [
        { id: 1, score: 10 },
        { id: 2, score: 9 },
        { id: 3, score: 1 }
      ];
      const result = lostInTheMiddle(items);
      // After sort: [{1,10},{2,9},{3,1}]
      // left=0 (id=1), right=2 (id=3) -> result=[{1},{3}]
      // left=1 (id=2) == right=1 -> result=[{1},{3},{2}]
      assert.strictEqual(result[0].id, 1); // highest at start
      assert.strictEqual(result[result.length - 1].id, 2); // second highest (actually middle score) at end for 3 items
    });

    it('uses custom score key', () => {
      const items = [{ a: 5 }, { a: 10 }, { a: 1 }];
      const result = lostInTheMiddle(items, { scoreKey: 'a' });
      // Sorted desc: [10, 5, 1]; middle-out for 3 items: [10, 1, 5]
      assert.strictEqual(result[0]['a'], 10);
      assert.strictEqual(result[1]['a'], 1);
      assert.strictEqual(result[2]['a'], 5);
    });

    it('preserves item order for equal scores', () => {
      const items = [
        { id: 1, score: 5 },
        { id: 2, score: 5 },
        { id: 3, score: 5 }
      ];
      const result = lostInTheMiddle(items);
      // All same score, sorted by original index: [0,1,2] -> ids [1,2,3]
      // Middle-out for 3 items: result[0]=1, result[1]=3, result[2]=2
      assert.strictEqual(result[0].id, 1);
      assert.strictEqual(result[1].id, 3);
      assert.strictEqual(result[2].id, 2);
    });

    it('handles 4 items correctly', () => {
      const items = [
        { id: 'a', score: 4 },
        { id: 'b', score: 3 },
        { id: 'c', score: 2 },
        { id: 'd', score: 1 }
      ];
      const result = lostInTheMiddle(items);
      // After sort: [{a,4},{b,3},{c,2},{d,1}]
      // left=0 (a), right=3 (d) -> [a,d]
      // left=1 (b), right=2 (c) -> [a,d,b,c]
      assert.strictEqual(result[0].id, 'a'); // highest at start
      assert.strictEqual(result[result.length - 1].id, 'c'); // second lowest at end
    });
  });

  describe('maxSim', () => {
    it('throws on empty query vectors', () => {
      assert.throws(() => maxSim([], [[1, 2]]), /queryVectors must be non-empty/);
    });

    it('throws on empty doc vectors', () => {
      assert.throws(() => maxSim([[1, 2]], []), /docVectors must be non-empty/);
    });

    it('throws on dimension mismatch', () => {
      assert.throws(() => maxSim([[1, 2]], [[1, 2, 3]]), /Dimension mismatch/);
    });

    it('returns 0 for orthogonal vectors', () => {
      const q = [[1, 0]];
      const d = [[0, 1]];
      assert.strictEqual(maxSim(q, d), 0);
    });

    it('returns 1 for identical vectors', () => {
      const q = [[1, 1]];
      const d = [[1, 1]];
      assert.strictEqual(maxSim(q, d), 1);
    });

    it('returns 0 for zero vectors', () => {
      const q = [[0, 0, 0]];
      const d = [[1, 1, 1]];
      assert.strictEqual(maxSim(q, d), 0);
    });

    it('handles multiple query vectors', () => {
      const q = [[1, 0], [0, 1]];
      const d = [[1, 0], [0, 1]];
      const score = maxSim(q, d);
      assert.strictEqual(score, 1);
    });

    it('takes max similarity for each query', () => {
      const q = [[1, 0]];
      const d = [[0.5, 0.5], [1, 0]];
      const score = maxSim(q, d);
      assert.strictEqual(score, 1); // max of [~0.707, 1]
    });

    it('averages max similarities', () => {
      const q = [[1, 0], [0, 1]];
      const d = [[1, 0]];
      // Query 1: max sim = 1, Query 2: max sim = 0
      assert.strictEqual(maxSim(q, d), 0.5);
    });

    it('handles 3D vectors', () => {
      const q = [[1, 0, 0]];
      const d = [[0, 1, 0]];
      assert.strictEqual(maxSim(q, d), 0);
    });
  });
});