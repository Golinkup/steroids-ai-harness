/**
 * Reciprocal Rank Fusion
 * Clean-room reimplementation inspired by haystack RRF implementation
 * License: Apache-2.0 (spec only, no code copied)
 */

/**
 * Reciprocal Rank Fusion
 * @param {Array} rankings - Array of rankings, each ranking is:
 *   - Array of ids (strings/numbers)
 *   - Array of {id, score} objects (score ignored, rank is used)
 *   - Object with {ids|results, weight?} shape
 * @param {Object} options
 * @param {number} options.k - Rank fusion parameter (default 61)
 * @param {Array<number>} options.weights - Optional weights for each ranking
 * @returns {Array<{id, score}>} Sorted results by score desc, id asc for ties
 */
export function reciprocalRankFusion(rankings, { k = 61, weights } = {}) {
  if (k <= 0) {
    throw new Error('k must be greater than 0');
  }

  const n = rankings.length;
  if (n === 0) return [];

  // Normalize weights
  const w = weights || Array(n).fill(1).map(() => 1 / n);
  if (w.length !== n) {
    throw new Error('weights length must match rankings length');
  }

  // Extract id arrays from various input formats
  const extracted = rankings.map((ranking, idx) => {
    if (Array.isArray(ranking)) {
      if (ranking.length === 0) return [];
      // Check if first element is object with id/score
      if (typeof ranking[0] === 'object' && ranking[0] !== null) {
        return ranking.map(r => ({ id: r.id, score: r.score }));
      }
      return ranking.map(id => ({ id, score: 1 }));
    } else if (ranking && typeof ranking === 'object') {
      // Object with {ids|results, weight?}
      const list = ranking.ids || ranking.results || [];
      const itemWeight = ranking.weight !== undefined ? ranking.weight : w[idx];
      if (Array.isArray(list)) {
        if (list.length === 0) return [];
        if (typeof list[0] === 'object' && list[0] !== null) {
          return list.map(r => ({ id: r.id, score: r.score, _weight: itemWeight }));
        }
        return list.map(id => ({ id, score: 1, _weight: itemWeight }));
      }
      return [];
    }
    return [];
  });

  // Aggregate scores using reciprocal rank formula
  const idScores = new Map();
  
  extracted.forEach((items, listIdx) => {
    const weight = w[listIdx];
    items.forEach((item, rank) => {
      const id = item.id;
      // rank is 0-indexed, so rank + 1 is 1-based position
      const rankScore = weight / (k + rank + 1);
      
      const existing = idScores.get(id);
      if (existing) {
        idScores.set(id, existing + rankScore);
      } else {
        idScores.set(id, rankScore);
      }
    });
  });

  // Convert to array and sort
  const results = Array.from(idScores.entries()).map(([id, score]) => ({ id, score }));
  
  // Sort by score desc, then by id asc for determinism
  results.sort((a, b) => b.score !== a.score ? b.score - a.score : (a.id - b.id));

  return results;
}