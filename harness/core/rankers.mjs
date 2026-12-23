/**
 * Ranking utilities for hybrid retrieval
 * Clean-room reimplementation inspired by haystack rankers
 * License: Apache-2.0 (spec only, no code copied)
 */

/**
 * Lost in the Middle re-ranking
 * Reorders items so highest-scored items are at the ends, lowest in the middle
 * @param {Array} items - Array of items with score property
 * @param {Object} options
 * @param {string} options.scoreKey - Key to use for score (default "score")
 * @returns {Array} New array re-ordered
 */
export function lostInTheMiddle(items, { scoreKey = "score" } = {}) {
  if (!items || items.length === 0) return [];
  
  // Create indexed copy for stable sorting by original index
  const indexed = items.map((item, idx) => ({
    item,
    score: item[scoreKey],
    originalIndex: idx
  }));
  
  // Sort by score descending, then by original index ascending for stability
  indexed.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.originalIndex - b.originalIndex;
  });
  
  // Re-order: highest at ends, lowest in middle
  // Pattern: first get highest (left), then lowest from right, alternating
  // For [10, 9, 5, 3, 1]: result = [10, 1, 9, 3, 5]
  const result = [];
  let left = 0;
  let right = indexed.length - 1;
  
  while (left <= right) {
    if (left === right) {
      result.push(indexed[left].item);
      break;
    }
    result.push(indexed[left].item);  // highest from left
    result.push(indexed[right].item); // lowest from right
    left++;
    right--;
  }
  
  return result;
}

/**
 * Max similarity ranker (ColBERT-style)
 * For each query vector, take max cosine similarity to any doc vector, then average
 * @param {Array<Array<number>>} queryVectors - Query embedding vectors
 * @param {Array<Array<number>>} docVectors - Document embedding vectors
 * @returns {number} Average max similarity
 */
export function maxSim(queryVectors, docVectors) {
  // Validate inputs
  if (!queryVectors || queryVectors.length === 0) {
    throw new Error('queryVectors must be non-empty');
  }
  if (!docVectors || docVectors.length === 0) {
    throw new Error('docVectors must be non-empty');
  }
  
  const qDim = queryVectors[0].length;
  const dDim = docVectors[0].length;
  
  if (qDim !== dDim) {
    throw new Error(`Dimension mismatch: query=${qDim}, doc=${dDim}`);
  }
  
  // Check for zero vectors
  const isZeroVector = v => v.every(x => x === 0);
  
  // Compute cosine similarity
  const cosineSim = (a, b) => {
    const dot = a.reduce((s, x, i) => s + x * b[i], 0);
    const normA = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
    const normB = Math.sqrt(b.reduce((s, x) => s + x * x, 0));
    
    if (normA === 0 || normB === 0) return 0;
    const sim = dot / (normA * normB);
    // Round to handle floating point precision issues
    return Math.abs(sim - 1) < 1e-10 ? 1 : sim;
  };
  
  let totalSim = 0;
  let validQueries = 0;
  
  for (const qv of queryVectors) {
    if (isZeroVector(qv)) {
      // Zero query vector contributes 0
      continue;
    }
    
    let maxSimVal = -Infinity;
    for (const dv of docVectors) {
      if (isZeroVector(dv)) continue;
      const sim = cosineSim(qv, dv);
      if (sim > maxSimVal) maxSimVal = sim;
    }
    
    if (maxSimVal > -Infinity) {
      totalSim += maxSimVal;
      validQueries++;
    }
  }
  
  return validQueries > 0 ? totalSim / validQueries : 0;
}