/**
 * Text Metrics - Clean-room implementation
 * Inspired by: lm-evaluation-harness (MIT), DeepEval (MIT), evaluate (Apache-2.0), GEval rubric approach
 * No dependencies beyond Node.js builtins.
 * 
 * @module text-metrics
 */

/**
 * Unbiased pass@k estimator for sampling without replacement.
 * Formula: pass@k = 1 - prod_{i=0}^{k-1} (n-c-i)/(n-i)
 * Returns 1 if n-c < k (all correct in top k), 0 if c=0.
 *
 * @param {number} n - Total number of items (integer >= 1)
 * @param {number} c - Number of correct items (integer, 0 <= c <= n)
 * @param {number} k - Sample size to evaluate (integer >= 1)
 * @returns {number} Pass@k probability estimate (0 to 1)
 */
export function passAtK(n, c, k) {
  // Validate inputs
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`passAtK: n must be an integer >= 1, got ${n}`);
  }
  if (!Number.isInteger(c) || c < 0 || c > n) {
    throw new Error(`passAtK: c must be an integer in [0, n], got c=${c}, n=${n}`);
  }
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`passAtK: k must be an integer >= 1, got ${k}`);
  }

  // If no correct items, pass@k = 0
  if (c === 0) return 0;
  
  // If all items are correct, pass@k = 1
  if (c === n) return 1;

  // Cap k at n (since we can't sample more than n items)
  const effectiveK = Math.min(k, n);

  // If fewer correct items than sample size, we're guaranteed at least one correct
  if (n - c < effectiveK) return 1;

  // Compute in multiplicative form for numerical stability
  let probMiss = 1;
  for (let i = 0; i < effectiveK; i++) {
    probMiss *= (n - c - i) / (n - i);
  }
  
  return 1 - probMiss;
}

/**
 * Mulberry32 PRNG - seeded, fast, good enough for bootstrap sampling.
 * @param {number} seed - Integer seed
 * @returns {function} - Function returning random [0, 1) values
 */
function mulberry32(seed) {
  let t = seed >>> 0;
  return function() {
    t += 0x6D2B79F5;
    let tt = t;
    tt = (tt ^ (tt >>> 15)) * (tt | 1);
    tt ^= (tt + (tt ^ (tt >>> 7))) * (tt | 1);
    return ((tt ^ (tt >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Reservoir sampling for bootstrap resampling with replacement.
 * @param {Array} values - Array to resample
 * @param {number} n - Size of resampled array
 * @param {function} rng - Random number generator [0,1)
 * @returns {Array} Resampled array
 */
function bootstrapResample(values, n, rng) {
  const result = new Array(n);
  for (let i = 0; i < n; i++) {
    const idx = Math.floor(rng() * n);
    result[i] = values[idx];
  }
  return result;
}

/**
 * Compute bootstrap confidence interval for the mean.
 * Uses seeded Mulberry32 PRNG for reproducibility.
 *
 * @param {Array<number>} values - Array of numeric values
 * @param {Object} options - Configuration options
 * @param {number} options.iterations - Number of bootstrap iterations (default 1000, must be >= 2)
 * @param {number} options.alpha - Significance level (default 0.05 for 95% CI, must be 0 < alpha < 1)
 * @param {number} options.seed - PRNG seed (default 42)
 * @returns {Object|null} CI object or null for empty array
 */
export function bootstrapCI(values, { iterations = 1000, alpha = 0.05, seed = 42 } = {}) {
  if (!Array.isArray(values)) {
    throw new Error(`bootstrapCI: values must be an array, got ${typeof values}`);
  }
  if (values.length === 0) {
    return null;
  }

  // Validate iterations: must be integer >= 2
  if (!Number.isInteger(iterations) || iterations < 2) {
    throw new Error(`bootstrapCI: iterations must be an integer >= 2, got ${iterations}`);
  }

  // Validate alpha: must be 0 < alpha < 1
  if (typeof alpha !== 'number' || alpha <= 0 || alpha >= 1) {
    throw new Error(`bootstrapCI: alpha must be a number in (0, 1), got ${alpha}`);
  }

  const n = values.length;
  const rng = mulberry32(seed);
  
  // Compute original mean
  const originalMean = values.reduce((a, v) => a + v, 0) / n;

  // Bootstrap resampling
  const means = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const sample = bootstrapResample(values, n, rng);
    means[i] = sample.reduce((a, v) => a + v, 0) / n;
  }

  // Sort means for percentile calculation
  means.sort((a, b) => a - b);

  // Calculate percentile bounds with linear interpolation
  const lowerIdx = (alpha / 2) * (iterations - 1);
  const upperIdx = (1 - alpha / 2) * (iterations - 1);
  
  const lowerFrac = lowerIdx - Math.floor(lowerIdx);
  const upperFrac = upperIdx - Math.floor(upperIdx);
  
  const low = means[Math.floor(lowerIdx)] * (1 - lowerFrac) + 
              means[Math.floor(lowerIdx) + 1] * lowerFrac;
  const high = means[Math.floor(upperIdx)] * (1 - upperFrac) + 
               means[Math.min(Math.floor(upperIdx) + 1, iterations - 1)] * upperFrac;

  return {
    n,
    mean: originalMean,
    low,
    high,
    alpha,
    iterations,
    seed
  };
}

/**
 * Normalize text: lowercase, strip punctuation, collapse whitespace, trim.
 *
 * @param {string} s - Input string
 * @returns {string} Normalized string
 */
export function normalizeText(s) {
  if (typeof s !== 'string') return '';
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // strip punctuation (keep letters, numbers, whitespace)
    .replace(/\s+/g, ' ')              // collapse whitespace
    .trim();
}

/**
 * Tokenize text into all normalized whitespace-separated tokens (SQuAD-style).
 * No length filtering - includes all tokens like "on", "a", etc.
 */
function tokenize(text) {
  const normalized = normalizeText(text);
  return normalized.split(' ').filter(t => t.length > 0);
}

/**
 * Exact match between prediction and reference (normalized).
 *
 * @param {string} pred - Predicted text
 * @param {string} ref - Reference text
 * @returns {boolean} True if normalized texts match exactly
 */
export function exactMatch(pred, ref) {
  return normalizeText(pred) === normalizeText(ref);
}

/**
 * SQuAD-style token F1 between prediction and reference.
 * Uses multiset (bag-of-words) overlap.
 * Empty both → F1 = 1. One empty → 0.
 *
 * @param {string} pred - Predicted text
 * @param {string} ref - Reference text
 * @returns {Object} {precision, recall, f1, correct, predicted, reference}
 */
export function tokenF1(pred, ref) {
  const predTokens = tokenize(pred);
  const refTokens = tokenize(ref);

  const predLen = predTokens.length;
  const refLen = refTokens.length;

  // Both empty → F1 = 1
  if (predLen === 0 && refLen === 0) {
    return { precision: 1, recall: 1, f1: 1, correct: 0, predicted: 0, reference: 0 };
  }

  // One empty → F1 = 0
  if (predLen === 0 || refLen === 0) {
    return {
      precision: predLen === 0 ? 1 : 0,
      recall: refLen === 0 ? 1 : 0,
      f1: 0,
      correct: 0,
      predicted: predLen,
      reference: refLen
    };
  }

  // Build multiset count maps
  const predCount = new Map();
  const refCount = new Map();
  
  for (const t of predTokens) {
    predCount.set(t, (predCount.get(t) || 0) + 1);
  }
  for (const t of refTokens) {
    refCount.set(t, (refCount.get(t) || 0) + 1);
  }

  // Compute intersection (correct matches)
  let correct = 0;
  for (const [t, count] of predCount) {
    const refCountT = refCount.get(t) || 0;
    correct += Math.min(count, refCountT);
  }

  const precision = correct / predLen;
  const recall = correct / refLen;
  const f1 = (2 * correct) / (predLen + refLen);

  return {
    precision,
    recall,
    f1,
    correct,
    predicted: predLen,
    reference: refLen
  };
}

/**
 * Answer correctness scoring.
 * Returns weighted score: F1 score with exact match boost.
 *
 * @param {string} pred - Predicted answer
 * @param {string} ref - Reference answer
 * @returns {Object} {exact, f1} - Exact match boolean, F1 score
 */
export function answerCorrectness(pred, ref) {
  return {
    exact: exactMatch(pred, ref),
    f1: tokenF1(pred, ref).f1
  };
}

/**
 * GEval-ish weighted aggregate rubric scoring.
 * Items = array of {criterion, score (0..1), weight? (default 1)}.
 * Returns weighted mean (0 if total weight = 0).
 *
 * @param {Array<Object>} items - Array of scoring items
 * @returns {Object} {score, criteria: [...], count}
 */
export function rubricScore(items) {
  if (!Array.isArray(items)) {
    throw new Error(`rubricScore: items must be an array`);
  }

  const processedCriteria = items.map((item, i) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`rubricScore: item ${i} must be an object`);
    }
    if (typeof item.criterion !== 'string') {
      throw new Error(`rubricScore: item ${i} must have a string 'criterion'`);
    }
    if (typeof item.score !== 'number' || !Number.isFinite(item.score) || item.score < 0 || item.score > 1) {
      throw new Error(`rubricScore: item ${i} score must be finite number in [0, 1], got ${item.score}`);
    }
    const weight = item.weight !== undefined ? item.weight : 1;
    if (typeof weight !== 'number' || weight < 0 || !Number.isFinite(weight)) {
      throw new Error(`rubricScore: item ${i} weight must be finite number >= 0, got ${weight}`);
    }
    
    return {
      criterion: item.criterion,
      score: item.score,
      weight,
      weighted: weight * item.score
    };
  });

  const totalWeight = processedCriteria.reduce((sum, c) => sum + c.weight, 0);
  const totalWeighted = processedCriteria.reduce((sum, c) => sum + c.weighted, 0);
  const score = totalWeight === 0 ? 0 : totalWeighted / totalWeight;

  return {
    score,
    criteria: processedCriteria,
    count: processedCriteria.length
  };
}

/**
 * Create rubric score from judge function.
 * judgeFn(criterion) returns number 0..1 (sync only).
 *
 * @param {Array<string>} criteria - Array of criterion names
 * @param {function} judgeFn - Function taking criterion, returning score 0..1
 * @returns {Object} Same as rubricScore result
 */
export function rubricFromJudge(criteria, judgeFn) {
  if (!Array.isArray(criteria)) {
    throw new Error(`rubricFromJudge: criteria must be an array`);
  }
  if (typeof judgeFn !== 'function') {
    throw new Error(`rubricFromJudge: judgeFn must be a function`);
  }

  const items = criteria.map(criterion => {
    try {
      const score = judgeFn(criterion);
      return { criterion, score };
    } catch (e) {
      throw new Error(`rubricFromJudge: judgeFn threw for criterion "${criterion}": ${e.message}`);
    }
  });

  return rubricScore(items);
}

/**
 * Faithfulness evaluator - lexical proxy for claim grounding.
 * NOT semantic: uses token overlap heuristics.
 * 
 * Split answer into sentences/claims (./!/?/newline delimiter),
 * tokenize claims (normalize, all tokens),
 * mark claim supported when >=60% of its tokens appear in context token set.
 *
 * @param {string} answer - Candidate answer/generation
 * @param {string} context - Grounding context
 * @param {number} threshold - Support threshold (default 0.6)
 * @returns {Object} {score, claims, threshold}
 */
export function faithfulness(answer, context, threshold = 0.6) {
  const answerStr = typeof answer === 'string' ? answer : '';
  const contextStr = typeof context === 'string' ? context : '';

  // Empty answer → no claims, score = 1
  if (answerStr.trim() === '') {
    return {
      score: 1,
      claims: [],
      threshold
    };
  }

  // Empty context → score = 0 for non-empty claims
  if (contextStr.trim() === '') {
    const claims = splitClaims(answerStr).map(text => {
      const tokens = tokenize(text);
      return { text, tokens, covered: 0, supported: false };
    });
    return {
      score: 0,
      claims,
      threshold
    };
  }

  // Build context token set
  const contextTokens = new Set(tokenize(contextStr));

  // Split answer into claims
  const claimTexts = splitClaims(answerStr);
  const claims = claimTexts.map(text => {
    const tokens = tokenize(text);
    if (tokens.length === 0) {
      return { text, tokens: [], covered: 0, supported: false };
    }
    
    // Count covered tokens
    let covered = 0;
    for (const t of tokens) {
      if (contextTokens.has(t)) covered++;
    }
    
    const supportRatio = covered / tokens.length;
    return {
      text,
      tokens,
      covered,
      supported: supportRatio >= threshold
    };
  });

  // Calculate score
  const supportedClaims = claims.filter(c => c.supported).length;
  const totalClaims = claims.length;
  
  // If no valid claims (all empty tokens), score = 1
  const validClaims = claims.filter(c => c.tokens.length > 0);
  if (validClaims.length === 0) {
    return {
      score: 1,
      claims,
      threshold
    };
  }

  // Use valid claims for score
  const validSupported = validClaims.filter(c => c.supported).length;
  const score = validSupported / validClaims.length;

  return {
    score,
    claims,
    threshold
  };
}

/**
 * Split text into claims using sentence-like delimiters (./!/?/newline).
 */
function splitClaims(text) {
  // Split on sentence-ending punctuation or newlines
  // Note: \n inside character class is literal backslash-n, use \n outside for actual newline
  const segments = text.split(/[.!?\n]+/g);
  return segments.map(s => s.trim()).filter(s => s.length > 0);
}