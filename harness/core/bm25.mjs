/**
 * BM25 full-text ranking
 * Clean-room reimplementation inspired by qdrant/chroma BM25 spec
 * License: Apache-2.0 (spec only, no code copied)
 */

// English stopword set (common words)
const EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'were', 'been',
  'be', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'should',
  'could', 'ought', 'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me',
  'him', 'her', 'us', 'them', 'my', 'your', 'his', 'its', 'our', 'their',
  'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'when',
  'where', 'why', 'how', 'all', 'each', 'every', 'both', 'few', 'more',
  'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same',
  'so', 'than', 'too', 'very', 'can', 'just', 'should', 'now', 'also', 'been',
  'being', 'about', 'into', 'through', 'during', 'before', 'after', 'above',
  'below', 'between', 'under', 'again', 'further', 'once', 'here', 'there'
]);

// Tokenize: lowercase, unicode letter/number tokens
export function tokenize(text, { stopwords } = {}) {
  const stopSet = stopwords === undefined ? EN_STOPWORDS : (stopwords ? new Set(stopwords) : new Set());
  const tokens = [];
  const normalized = text.toLowerCase();
  let current = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const code = ch.charCodeAt(0);
    // Unicode letter or number - include ASCII digits 0-9
    const isLetter = (code >= 0x41 && code <= 0x5A) || // A-Z
        (code >= 0x61 && code <= 0x7A) || // a-z
        (code >= 0xC0 && code <= 0xFF) || // Latin-1 Extended
        (code >= 0x0100 && code <= 0x1FFF) || // Latin Extended-A/B, Greek
        (code >= 0x4E00 && code <= 0x9FFF) || // CJK
        (code >= 0xAC00 && code <= 0xD7AF) || // Hangul
        (code >= 0x0600 && code <= 0x06FF) || // Arabic
        (code >= 0x0780 && code <= 0x07BF) || // Syloti Nagri
        (code >= 0x0900 && code <= 0x0CFF) || // Indic
        (code >= 0x1200 && code <= 0x137F) || // Ethiopic
        (code >= 0x1D00 && code <= 0x1D7F) || // Phonetic Extensions
        (code >= 0x1E00 && code <= 0x1EFF) || // Latin Extended Additional
        (code >= 0x2000 && code <= 0x206F) || // General Punctuation
        (code >= 0x2100 && code <= 0x214F) || // Letterlike Symbols
        (code >= 0x2190 && code <= 0x21FF) || // Arrows
        (code >= 0x24B0 && code <= 0x24FF) || // Enclosed Alphanumerics
        (code >= 0x2C00 && code <= 0x2FEF) || // Geographical and Symbol
        (code >= 0xA000 && code <= 0xF4DF); // CJK Unified Ideads, etc
    const isNumber = code >= 0x30 && code <= 0x39; // 0-9
    
    if (isLetter || isNumber) {
      current += ch;
    } else if (current) {
      if (!stopSet.has(current)) {
        tokens.push(current);
      }
      current = '';
    }
  }
  if (current && !stopSet.has(current)) {
    tokens.push(current);
  }
  return tokens;
}

// Create BM25 index from documents
export function createBm25(docs, { k1 = 1.2, b = 0.75, stopwords } = {}) {
  const N = docs.length;
  if (N === 0) {
    return {
      stats() { return { N: 0, avgdl: 0, dfMap: {}, idfMap: {} }; },
      score() { return 0; },
      search() { return []; }
    };
  }

  const docTexts = docs.map(d => typeof d === 'string' ? d : d.text);
  const docIds = docs.map(d => typeof d === 'string' ? undefined : d.id);
  
  const tokenizedDocs = docTexts.map(t => tokenize(t, { stopwords }));
  const dl = tokenizedDocs.map(tokens => tokens.length);
  const avgdl = dl.reduce((a, v) => a + v, 0) / N;

  // Compute document frequency
  const dfMap = new Map();
  const idMap = new Map(); // term -> doc indices containing it
  for (let i = 0; i < N; i++) {
    const seen = new Set();
    for (const token of tokenizedDocs[i]) {
      if (!seen.has(token)) {
        seen.add(token);
        const count = dfMap.get(token) || { df: 0, docs: [] };
        count.df += 1;
        count.docs.push(i);
        dfMap.set(token, count);
      }
    }
  }

  const idfMap = new Map();
  for (const [term, { df }] of dfMap) {
    // Stable positive idf
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    idfMap.set(term, idf);
  }

  // Build term frequencies per doc
  const tfMaps = tokenizedDocs.map(tokens => {
    const tf = new Map();
    for (const t of tokens) {
      tf.set(t, (tf.get(t) || 0) + 1);
    }
    return tf;
  });

  // Closure for computeScore
  const computeScore = (tokens, idx) => {
    if (dl[idx] === 0) return 0;
    
    let score = 0;
    const tf = tfMaps[idx];
    
    for (const token of tokens) {
      const idf = idfMap.get(token);
      if (idf === undefined) continue;
      
      const f = tf.get(token) || 0;
      const norm = dl[idx] / avgdl;
      
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * norm)));
    }
    return score;
  };

  return {
    stats() {
      return {
        N,
        avgdl,
        dfMap: Object.fromEntries([...dfMap.entries()].map(([k, v]) => [k, v.df])),
        idfMap: Object.fromEntries(idfMap)
      };
    },

    score(queryText, docIndexOrId) {
      const tokens = tokenize(queryText, { stopwords });
      // Return 0 if query has no tokens after stopword filtering
      if (tokens.length === 0) return 0;
      
      if (typeof docIndexOrId === 'number') {
        const idx = docIndexOrId;
        if (idx < 0 || idx >= N) return 0;
        return computeScore(tokens, idx);
      } else {
        // docIndexOrId is an id
        const idx = docIds.indexOf(docIndexOrId);
        if (idx === -1) return 0;
        return computeScore(tokens, idx);
      }
    },

    search(queryText, { limit = 10 } = {}) {
      const tokens = tokenize(queryText, { stopwords });
      // Return empty array for query with no tokens (all stopwords) or no tokens in corpus
      if (tokens.length === 0 || !tokens.some(t => idfMap.has(t))) {
        return [];
      }
      
      const results = [];
      for (let i = 0; i < N; i++) {
        const score = computeScore(tokens, i);
        const id = docIds[i];
        results.push({ id: id !== undefined ? id : i, score });
      }
      
      // Sort by score desc, then by id asc for determinism
      results.sort((a, b) => b.score !== a.score ? b.score - a.score : (a.id - b.id));
      return results.slice(0, limit);
    }
  };
}