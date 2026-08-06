// ---------------------------------------------------------------------------
// Maximal Marginal Relevance (MMR) reranking
// ---------------------------------------------------------------------------

import type { ScoredChunk } from './types.js';

/**
 * Jaccard similarity between two texts based on word sets.
 * Words are split by whitespace, lowercased.
 */
function jaccardSimilarity(a: string, b: string): number {
    const setA = new Set(a.toLowerCase().split(/\s+/).filter(w => w.length > 0));
    const setB = new Set(b.toLowerCase().split(/\s+/).filter(w => w.length > 0));

    if (setA.size === 0 && setB.size === 0) return 1.0;
    if (setA.size === 0 || setB.size === 0) return 0.0;

    let intersection = 0;
    for (const word of setA) {
        if (setB.has(word)) intersection++;
    }

    const union = setA.size + setB.size - intersection;
    return union === 0 ? 0 : intersection / union;
}

/**
 * Rerank chunks using Maximal Marginal Relevance.
 *
 * MMR(chunk) = lambda * relevance(chunk) - (1-lambda) * max_similarity(chunk, selected)
 *
 * Iteratively selects the chunk with the highest MMR score to balance
 * relevance and diversity.
 */
export function mmrRerank(chunks: ScoredChunk[], lambda: number, limit: number): ScoredChunk[] {
    if (chunks.length === 0) return [];
    if (chunks.length <= limit) {
        // Still apply MMR ordering even if we have fewer chunks than limit
        limit = chunks.length;
    }

    const selected: ScoredChunk[] = [];
    const remaining = new Set<number>(chunks.map((_, i) => i));

    for (let step = 0; step < limit; step++) {
        let bestIdx = -1;
        let bestScore = -Infinity;

        for (const idx of remaining) {
            const chunk = chunks[idx];
            const relevance = chunk.combinedScore;

            // Max similarity to any already-selected chunk
            let maxSim = 0;
            for (const sel of selected) {
                const sim = jaccardSimilarity(chunk.chunkText, sel.chunkText);
                if (sim > maxSim) maxSim = sim;
            }

            const mmrScore = lambda * relevance - (1 - lambda) * maxSim;

            if (mmrScore > bestScore) {
                bestScore = mmrScore;
                bestIdx = idx;
            }
        }

        if (bestIdx === -1) break;

        selected.push(chunks[bestIdx]);
        remaining.delete(bestIdx);
    }

    return selected;
}
