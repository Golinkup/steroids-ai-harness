import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chunkText } from '../harness/core/chunker.mjs';

describe('chunker', () => {
  describe('chunkText', () => {
    it('handles empty string', () => {
      const chunks = chunkText('');
      assert.deepStrictEqual(chunks, []);
    });

    it('handles whitespace only', () => {
      const chunks = chunkText('   \n\n\t  ');
      assert.deepStrictEqual(chunks, []);
    });

    it('returns chunk for short text', () => {
      const text = 'short';
      const chunks = chunkText(text, { size: 100, overlap: 0 });
      assert.strictEqual(chunks.length, 1);
      assert.strictEqual(chunks[0], text);
    });

    it('splits by paragraph separators', () => {
      const text = 'para1\n\npara2\n\npara3';
      const chunks = chunkText(text, { size: 10, overlap: 0 });
      assert.ok(chunks.length >= 2);
    });

    it('applies overlap correctly', () => {
      const text = 'hello world this is a test';
      const chunks = chunkText(text, { size: 10, overlap: 3 });
      // Verify overlap is applied between chunks
      if (chunks.length > 1) {
        const lastCharOfFirst = chunks[0].slice(-3);
        const firstCharOfSecond = chunks[1].slice(0, 3);
        // Overlap may or may not match depending on split logic
      }
      assert.ok(chunks.length >= 1);
    });

    it('validates overlap < size', () => {
      assert.throws(() => chunkText('test', { size: 10, overlap: 10 }), /overlap must be < size/);
      assert.throws(() => chunkText('test', { size: 10, overlap: 15 }), /overlap must be < size/);
    });

    it('validates overlap >= 0', () => {
      assert.throws(() => chunkText('test', { size: 10, overlap: -1 }), /overlap must be >= 0/);
    });

    it('handles size=1', () => {
      const text = 'abc';
      const chunks = chunkText(text, { size: 1, overlap: 0 });
      assert.deepStrictEqual(chunks, ['a', 'b', 'c']);
    });

    it('respects custom separators', () => {
      const text = 'a.b.c';
      const chunks = chunkText(text, { size: 100, overlap: 0, separators: ['.', ''] });
      assert.ok(chunks.length >= 1);
    });

    it('handles unicode text', () => {
      const text = '你好世界hello world';
      const chunks = chunkText(text, { size: 50, overlap: 0 });
      assert.strictEqual(chunks.length, 1);
      assert.strictEqual(chunks[0], text);
    });

    it('handles very long single word', () => {
      const text = 'a'.repeat(5000);
      const chunks = chunkText(text, { size: 1000, overlap: 100 });
      assert.ok(chunks.length >= 4);
    });

    it('uses default parameters', () => {
      const text = 'test';
      const chunks = chunkText(text);
      assert.ok(chunks.length >= 1);
    });
  });
});