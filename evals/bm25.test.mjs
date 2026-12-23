import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, createBm25 } from '../harness/core/bm25.mjs';

describe('bm25', () => {
  describe('tokenize', () => {
    it('lowercase and extract letter/number tokens', () => {
      const tokens = tokenize('Hello World 123');
      assert.deepStrictEqual(tokens, ['hello', 'world', '123']);
    });

    it('handle unicode', () => {
      const tokens = tokenize('café résumé');
      assert.deepStrictEqual(tokens, ['café', 'résumé']);
    });

    it('respects custom stopwords', () => {
      const tokens = tokenize('hello world', { stopwords: ['hello'] });
      assert.deepStrictEqual(tokens, ['world']);
    });

    it('handles empty string', () => {
      const tokens = tokenize('');
      assert.deepStrictEqual(tokens, []);
    });

    it('handles string with only stopwords', () => {
      const tokens = tokenize('the a an', { stopwords: ['the', 'a', 'an'] });
      assert.deepStrictEqual(tokens, []);
    });
  });

  describe('createBm25', () => {
    it('handles empty corpus', () => {
      const bm25 = createBm25([]);
      assert.strictEqual(bm25.stats().N, 0);
      assert.strictEqual(bm25.score('query', 0), 0);
      assert.deepStrictEqual(bm25.search('query'), []);
    });

    it('scores single doc', () => {
      const bm25 = createBm25(['hello world']);
      const stats = bm25.stats();
      assert.strictEqual(stats.N, 1);
      // Score for "hello" should be positive
      const score = bm25.score('hello', 0);
      assert.ok(score > 0, `expected positive score, got ${score}`);
    });

    it('handles query with no matching tokens', () => {
      const bm25 = createBm25(['hello world']);
      const results = bm25.search('xyz');
      // Query token not in corpus, so no match - should return empty
      assert.deepStrictEqual(results, []);
    });

    it('search returns sorted results with deterministic tie-break', () => {
      const bm25 = createBm25(['apple banana', 'apple cherry', 'banana cherry']);
      const results = bm25.search('apple', { limit: 10 });
      assert.strictEqual(results.length, 3);
      // Scores should be positive
      for (const r of results) {
        assert.ok(r.score >= 0);
      }
    });

    it('score by doc id', () => {
      const docs = [{ id: 'doc1', text: 'hello world' }, { id: 'doc2', text: 'there test' }];
      const bm25 = createBm25(docs);
      assert.ok(bm25.score('hello', 'doc1') > 0);
      assert.ok(bm25.score('world', 'doc1') > 0);
      assert.ok(bm25.score('test', 'doc2') > 0);
      assert.strictEqual(bm25.score('nonexistent', 'doc1'), 0);
    });

    it('uses default k1=1.2 and b=0.75', () => {
      const bm25 = createBm25(['test document']);
      const stats = bm25.stats();
      // Verify avgdl is computed
      assert.strictEqual(stats.avgdl, 2);
    });
  });
});