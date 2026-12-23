/**
 * Tokenizer Parser Tests - hermetic (no external dependencies)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Import the module under test
const tokenizer = await import('../harness/core/tokenizer.mjs');

/**
 * Create a synthetic tokenizer.json file in a temp location
 */
function createSyntheticTokenizer({ type = 'bpe', vocab = {}, merges = [], addedTokens = [], tempPath = null } = {}) {
  const tmpdir = tempPath || fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
  const filePath = path.join(tmpdir, 'tokenizer.json');
  
  const tokenizerObj = {};
  
  if (type === 'bpe') {
    tokenizerObj.model = { type: 'bpe', vocab: {}, merges: [] };
  } else if (type === 'wordpiece') {
    tokenizerObj.model = { type: 'wordpiece', vocab: {}, do_lower_case: true };
  }
  
  // Add vocab (can be object or null)
  if (vocab !== null && Object.keys(vocab).length > 0) {
    if (typeof vocab === 'object') {
      tokenizerObj.vocab = vocab;
    } else if (Array.isArray(vocab)) {
      tokenizerObj.vocab = vocab;
    }
  }
  
  // Add merges
  if (merges.length > 0) {
    tokenizerObj.merges = merges;
  }
  
  // Add added tokens
  if (addedTokens.length > 0) {
    tokenizerObj.added_tokens = addedTokens;
  }
  
  // Add normalizer/pre_tokenizer/decoder if type is bpe
  if (type === 'bpe') {
    tokenizerObj.normalizer = { type: 'BertNormalizer', lowercase: true };
    tokenizerObj.pre_tokenizer = { type: 'WhitespacePrepending' };
    tokenizerObj.decoder = { type: 'Sequence', decoders: [{ type: 'StripAccents' }, { type: 'Replace' }] };
  }
  
  fs.writeFileSync(filePath, JSON.stringify(tokenizerObj, null, 2));
  
  return { filePath, tmpdir, tokenizerObj };
}

describe('tokenizer.mjs', () => {
  describe('summarizeTokenizer', () => {
    it('should parse BPE tokenizer with object vocab', () => {
      const { filePath } = createSyntheticTokenizer({
        type: 'bpe',
        vocab: {
          '<pad>': 0,
          '<unk>': 1,
          'hello': 2,
          'world': 3
        },
        merges: ['h e', 'he llo'],
        addedTokens: [{ content: '<pad>', special: true, id: 0 }]
      });
      
      try {
        const summary = tokenizer.summarizeTokenizer(filePath);
        
        assert.equal(summary.modelType, 'bpe');
        assert.equal(summary.vocabSize, 4);
        assert.equal(summary.mergesCount, 2);
        assert.equal(summary.addedTokensCount, 1);
        assert.equal(summary.hasNormalizer, true);
        assert.equal(summary.hasPreTokenizer, true);
        assert.equal(summary.hasDecoder, true);
        assert.equal(summary.unkToken, undefined);
        assert.equal(summary.padToken, '<pad>');
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should parse tokenizer with array vocab', () => {
      const { filePath } = createSyntheticTokenizer({
        type: 'bpe',
        vocab: ['<pad>', '<unk>', 'a', 'b', 'c'],
        merges: []
      });
      
      try {
        const summary = tokenizer.summarizeTokenizer(filePath);
        
        assert.equal(summary.vocabSize, 5);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should parse tokenizer with string merges', () => {
      const { filePath } = createSyntheticTokenizer({
        type: 'bpe',
        vocab: { 'a': 0, 'b': 1 },
        merges: ['a b', 'ab c']
      });
      
      // Create a file with string merges
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const testFile = path.join(tmpdir, 'string_merges.json');
      
      const tokenizerObj = {
        model: { type: 'bpe' },
        vocab: { 'a': 0, 'b': 1, 'ab': 2 },
        merges: 'a b\nab c'
      };
      fs.writeFileSync(testFile, JSON.stringify(tokenizerObj));
      
      try {
        const summary = tokenizer.summarizeTokenizer(testFile);
        
        assert.equal(summary.mergesCount, 2);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should extract special tokens from added_tokens', () => {
      const { filePath } = createSyntheticTokenizer({
        vocab: { 'a': 0, '<unk>': 1, '<pad>': 2 },
        addedTokens: [
          { content: '<unk>', special: true, id: 1, lstrip: false, rstrip: false },
          { content: '<pad>', special: true, id: 2, lstrip: false, rstrip: false }
        ]
      });
      
      try {
        const summary = tokenizer.summarizeTokenizer(filePath);
        
        // unk_token is not set unless explicitly in top-level
        assert.equal(summary.padToken, '<pad>');
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should handle tokenizer without vocab', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'no_vocab.json');
      
      fs.writeFileSync(filePath, JSON.stringify({
        model: { type: 'bpe' },
        vocab: null,
        merges: []
      }));
      
      try {
        const summary = tokenizer.summarizeTokenizer(filePath);
        
        assert.equal(summary.vocabSize, 0);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should throw on malformed JSON', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'bad.json');
      
      fs.writeFileSync(filePath, '{invalid json}');
      
      try {
        assert.throws(() => {
          tokenizer.summarizeTokenizer(filePath);
        }, /Invalid JSON/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should handle WordPiece-like tokenizer', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'wordpiece.json');
      
      fs.writeFileSync(filePath, JSON.stringify({
        model: {
          type: 'wordpiece',
          vocab: { '[CLS]': 0, '[SEP]': 1, '[UNK]': 2 }
        },
        normalizer: { type: 'BertNormalizer' },
        pre_tokenizer: { type: 'Whitespace' }
      }));
      
      try {
        const summary = tokenizer.summarizeTokenizer(filePath);
        
        assert.equal(summary.modelType, 'wordpiece');
        assert.equal(summary.vocabSize, 3);
        assert.equal(summary.hasNormalizer, true);
        assert.equal(summary.hasPreTokenizer, true);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
  });
  
  describe('tokenizerVocabTokens', () => {
    it('should return first N vocab tokens from object vocab', () => {
      const { filePath } = createSyntheticTokenizer({
        vocab: {
          '<pad>': 0,
          '<unk>': 1,
          'a': 2,
          'b': 3,
          'c': 4,
          'd': 5,
          'e': 6
        }
      });
      
      try {
        const tokens = tokenizer.tokenizerVocabTokens(filePath, 3);
        
        assert.equal(tokens.length, 3);
        assert.deepEqual(tokens, [
          { id: 0, token: '<pad>' },
          { id: 1, token: '<unk>' },
          { id: 2, token: 'a' }
        ]);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should return first N vocab tokens from array vocab', () => {
      const { filePath } = createSyntheticTokenizer({
        vocab: ['<pad>', '<unk>', 'a', 'b', 'c']
      });
      
      try {
        const tokens = tokenizer.tokenizerVocabTokens(filePath, 2);
        
        assert.equal(tokens.length, 2);
        assert.deepEqual(tokens, [
          { id: 0, token: '<pad>' },
          { id: 1, token: '<unk>' }
        ]);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should return null for null vocab', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'null_vocab.json');
      
      fs.writeFileSync(filePath, JSON.stringify({
        vocab: null
      }));
      
      try {
        const tokens = tokenizer.tokenizerVocabTokens(filePath);
        
        assert.equal(tokens, null);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should return empty array for empty vocab object', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'empty_vocab.json');
      
      fs.writeFileSync(filePath, JSON.stringify({
        vocab: {}
      }));
      
      try {
        const tokens = tokenizer.tokenizerVocabTokens(filePath);
        
        assert.deepEqual(tokens, []);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should work with Buffer input', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenizer-test-'));
      const filePath = path.join(tmpdir, 'buffer.json');
      
      fs.writeFileSync(filePath, JSON.stringify({
        vocab: { 'a': 5, 'b': 3, 'c': 1 }
      }));
      
      try {
        const buffer = fs.readFileSync(filePath);
        const tokens = tokenizer.tokenizerVocabTokens(buffer, 2);
        
        assert.equal(tokens.length, 2);
        // Should sort by ID (c=1, b=3)
        assert.deepEqual(tokens[0], { id: 1, token: 'c' });
        assert.deepEqual(tokens[1], { id: 3, token: 'b' });
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
  });
  
  describe('summarizeTokenizer with object input', () => {
    it('should accept parsed JSON object directly', () => {
      const tokenizerObj = {
        model: { type: 'bpe', vocab: {}, merges: [] },
        vocab: { 'a': 0, 'b': 1 },
        normalizer: { type: 'NFD' },
        unk_token: '[UNK]'
      };
      
      const summary = tokenizer.summarizeTokenizer(tokenizerObj);
      
      assert.equal(summary.modelType, 'bpe');
      assert.equal(summary.vocabSize, 2);
      assert.equal(summary.hasNormalizer, true);
      assert.equal(summary.unkToken, '[UNK]');
    });
  });
});

console.log('✓ tokenizer.test.mjs loaded');