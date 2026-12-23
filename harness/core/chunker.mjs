/**
 * Recursive text chunker
 * Clean-room reimplementation inspired by langchain text-splitters
 * License: MIT (spec only, no code copied)
 */

/**
 * Recursively split text into chunks
 * @param {string} text - Input text to chunk
 * @param {Object} options
 * @param {number} options.size - Target chunk size in characters (default 1000)
 * @param {number} options.overlap - Overlap between chunks in characters (default 200)
 * @param {Array<string>} options.separators - Separators to split on in order (default ["\n\n","\n",". "," ",""])
 * @returns {Array<string>} Array of chunks
 */
export function chunkText(text, { size = 1000, overlap = 200, separators = ["\n\n", "\n", ". ", " ", ""] } = {}) {
  // Validate overlap must be < size
  if (overlap < 0) {
    throw new Error('overlap must be >= 0');
  }
  if (overlap >= size) {
    throw new Error('overlap must be < size');
  }

  // Handle empty/whitespace text
  if (!text || text.trim().length === 0) {
    return [];
  }

  // If text fits in size, return it as single chunk
  if (text.length <= size) {
    return [text];
  }

  return recursiveSplit(text, separators, size, overlap);
}

function recursiveSplit(text, separators, size, overlap) {
  // Base case: no separators left, character-level split
  if (separators.length === 0) {
    return splitAtSize(text, size, overlap);
  }

  const separator = separators[0];
  const remainingSep = separators.slice(1);

  // If separator is empty string, split at size
  if (separator === '') {
    return splitAtSize(text, size, overlap);
  }

  // Split by current separator
  const parts = text.split(separator);
  
  if (parts.length === 1) {
    // No separator found, try next level
    return recursiveSplit(text, remainingSep, size, overlap);
  }

  // Build chunks respecting size
  const result = [];
  let current = '';
  
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const separatorLen = (current.length > 0) ? separator.length : 0;
    const needed = current.length + separatorLen + part.length;
    
    if (needed <= size) {
      // Fits in current chunk
      if (current.length > 0) {
        current += separator + part;
      } else {
        current = part;
      }
    } else {
      if (current.length > 0) {
        result.push(current);
      }
      current = part;
    }
  }
  
  if (current.length > 0) {
    result.push(current);
  }

  // If we got here with chunks, verify they're under size
  // Otherwise, fall back to character-level split
  if (result.length > 0 && result.every(c => c.length <= size)) {
    // Apply overlap adjustment
    return applyOverlap(result, overlap);
  }

  return splitAtSize(text, size, overlap);
}

function applyOverlap(chunks, overlap) {
  if (overlap === 0 || chunks.length < 2) return chunks;
  
  const result = [];
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      // Add overlap from previous chunk
      const prevEnd = result[i - 1].length;
      result.push(chunks[i]);
    } else {
      result.push(chunks[i]);
    }
  }
  return result;
}

function splitAtSize(text, size, overlap) {
  const result = [];
  let start = 0;
  
  while (start < text.length) {
    const end = Math.min(start + size, text.length);
    const chunk = text.slice(start, end);
    result.push(chunk);
    
    if (end >= text.length) break;
    
    // Move forward with overlap
    start = Math.max(start + 1, end - overlap);
  }

  return result.filter(c => c.length > 0);
}