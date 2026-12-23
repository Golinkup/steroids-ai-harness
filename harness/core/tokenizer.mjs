/**
 * HuggingFace Tokenizer Parser - pure Node.js (zero-dep)
 * 
 * Clean-room parsing of the tokenizer.json format (Apache-2.0 license).
 * No code copied from tokenizers; implementation based on public spec.
 * 
 * @module tokenizer
 */

const fs = await import('fs');

/**
 * Safely read a tokenizer.json file or object.
 * 
 * @param {string|Object} input - File path or parsed JSON object
 * @returns {Object} Tokenizer representation
 * @throws {Error} On malformed JSON or invalid structure
 */
function readTokenizer(input) {
  let tokenizer;
  
  if (Buffer.isBuffer(input)) {
    const text = input.toString('utf8');
    try {
      tokenizer = JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON in tokenizer: ${e.message}`);
    }
  } else if (typeof input === 'string') {
    try {
      tokenizer = JSON.parse(fs.readFileSync(input, 'utf8'));
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new Error(`Invalid JSON in tokenizer file: ${e.message}`);
      }
      throw e;
    }
  } else if (typeof input === 'object') {
    tokenizer = input;
  } else {
    throw new Error('Tokenizer input must be a file path string, Buffer, or JSON object');
  }
  
  return tokenizer;
}

/**
 * Summarize a HuggingFace tokenizer.json.
 * 
 * @param {string|Object} input - File path or parsed JSON object
 * @returns {Object} Tokenizer summary with model type, vocab size, merges count, etc.
 * @throws {Error} On malformed JSON or invalid structure
 */
export function summarizeTokenizer(input) {
  const tokenizer = readTokenizer(input);
  
  // Detect model type from model field
  let modelType = null;
  let vocabSize = 0;
  let mergesCount = 0;
  let addedTokensCount = 0;
  let byteFallback = false;
  let unkToken;
  let padToken;
  
  if (tokenizer.model && tokenizer.model.type) {
    modelType = tokenizer.model.type;
  }
  
  // Vocab can be an object, array, or nested under model (WordPiece etc.)
  const vocab = tokenizer.vocab ?? tokenizer.model?.vocab;
  if (vocab) {
    if (typeof vocab === 'object' && !Array.isArray(vocab)) {
      vocabSize = Object.keys(vocab).length;
    } else if (Array.isArray(vocab)) {
      vocabSize = vocab.length;
    }
  }
  
  // Merges can be array or string
  if (tokenizer.merges) {
    if (Array.isArray(tokenizer.merges)) {
      mergesCount = tokenizer.merges.length;
    } else if (typeof tokenizer.merges === 'string') {
      // String format: "l\nm\n"
      mergesCount = tokenizer.merges.split('\n').filter(m => m.trim().length > 0).length;
    }
  }
  
  // Added tokens
  if (tokenizer.added_tokens) {
    if (Array.isArray(tokenizer.added_tokens)) {
      addedTokensCount = tokenizer.added_tokens.length;
    }
  }
  
  // Byte fallback
  if (tokenizer.model) {
    byteFallback = !!tokenizer.model.byte_fallback;
  }
  
  // Special tokens
  if (tokenizer.unk_token !== undefined) {
    unkToken = tokenizer.unk_token;
  }
  if (tokenizer.pad_token !== undefined) {
    padToken = tokenizer.pad_token;
  }
  else if (tokenizer.added_tokens) {
    for (const token of tokenizer.added_tokens) {
      const content = (token.content || '').toLowerCase();
      if (token.special && (content === '<pad>' || content === '[pad]')) {
        padToken = token.content;
      }
    }
  }
  
  return {
    modelType: modelType,
    vocabSize: vocabSize,
    mergesCount: mergesCount,
    addedTokensCount: addedTokensCount,
    hasNormalizer: !!tokenizer.normalizer,
    hasPreTokenizer: !!tokenizer.pre_tokenizer,
    hasDecoder: !!tokenizer.decoder,
    byteFallback: byteFallback,
    unkToken: unkToken,
    padToken: padToken
  };
}

/**
 * Get first N vocab tokens (simple inspection).
 * Returns null if vocab is complex or not a simple object/array.
 * 
 * @param {string|Object} input - File path or parsed JSON object
 * @param {number} [n=10] - Number of tokens to return
 * @returns {Array|null} Array of {id, token} objects or null if not applicable
 */
export function tokenizerVocabTokens(input, n = 10) {
  const tokenizer = readTokenizer(input);
  
  const vocab = tokenizer.vocab ?? tokenizer.model?.vocab;
  if (!vocab || typeof vocab !== 'object') {
    return null;
  }
  
  if (Array.isArray(vocab)) {
    // Array format: ["token1", "token2", ...]
    return vocab.slice(0, n).map((token, id) => ({ id, token }));
  }
  
  // Object format: { "token": id, ... }
  const entries = Object.entries(vocab);
  if (entries.length === 0) {
    return [];
  }
  
  // Sort by ID and take first n
  const sorted = entries
    .map(([token, id]) => ({ token, id: Number(id) }))
    .sort((a, b) => a.id - b.id)
    .slice(0, n);
  
  return sorted.map(item => ({ id: item.id, token: item.token }));
}