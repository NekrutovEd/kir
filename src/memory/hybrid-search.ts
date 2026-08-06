// ---------------------------------------------------------------------------
// Hybrid search: FTS5 BM25 + LLM relevance scoring
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';
import type { MemorySearchConfig, ScoredChunk } from './types.js';
import { applyTemporalDecay } from './temporal-decay.js';
import { mmrRerank } from './mmr.js';
import { chat } from '../llm/client.js';
import { logger } from '../logger.js';

/**
 * Perform hybrid search combining FTS5 BM25 with optional LLM relevance scoring.
 *
 * Steps:
 *  1. FTS5 search to get candidates (candidateMultiplier * maxResults)
 *  2. Normalize BM25 ranks to [0,1]
 *  3. Optionally score candidates with LLM for relevance (0-1)
 *  4. Combine scores: combined = vectorWeight * llmScore + textWeight * bm25Score
 *  5. Apply temporal decay
 *  6. Apply MMR reranking if enabled
 *  7. Filter by minScore
 *  8. Return top maxResults
 */
export async function hybridSearch(
    query: string,
    config: MemorySearchConfig,
    stmtSearch: Database.Statement,
): Promise<ScoredChunk[]> {
    const candidateCount = config.hybrid.candidateMultiplier * config.query.maxResults;

    // Step 1: FTS5 search
    const rows = stmtSearch.all(query, candidateCount) as Array<{
        source_file: string;
        chunk_text: string;
        chunk_index: string;
        rank: number;
    }>;

    if (rows.length === 0) return [];

    // Step 2: Normalize BM25 ranks to [0,1]
    // FTS5 rank is negative (lower = better), so: bm25Score = 1 / (1 + |rank|)
    const candidates: ScoredChunk[] = rows.map(row => ({
        sourceFile: row.source_file,
        chunkText: row.chunk_text,
        chunkIndex: parseInt(row.chunk_index, 10) || 0,
        ftsScore: 1 / (1 + Math.abs(row.rank)),
        relevanceScore: 0,
        combinedScore: 0,
        temporalFactor: 1,
    }));

    // Step 3: LLM relevance scoring (optional)
    if (config.hybrid.enabled && candidates.length >= 2) {
        const llmScores = await llmBatchRelevanceScore(query, candidates);
        for (let i = 0; i < candidates.length; i++) {
            candidates[i].relevanceScore = llmScores[i] ?? 0;
        }
    }

    // Step 4: Combine scores
    for (const chunk of candidates) {
        if (config.hybrid.enabled) {
            chunk.combinedScore =
                config.hybrid.vectorWeight * chunk.relevanceScore +
                config.hybrid.textWeight * chunk.ftsScore;
        } else {
            // FTS5 only mode
            chunk.combinedScore = chunk.ftsScore;
        }
    }

    // Step 5: Apply temporal decay
    if (config.temporalDecay.enabled) {
        for (const chunk of candidates) {
            chunk.temporalFactor = applyTemporalDecay(chunk.sourceFile, config.temporalDecay.halfLifeDays);
            chunk.combinedScore *= chunk.temporalFactor;
        }
    }

    // Sort by combined score descending before MMR
    candidates.sort((a, b) => b.combinedScore - a.combinedScore);

    // Step 6: MMR reranking
    let results: ScoredChunk[];
    if (config.mmr.enabled) {
        results = mmrRerank(candidates, config.mmr.lambda, config.query.maxResults);
    } else {
        results = candidates.slice(0, config.query.maxResults);
    }

    // Step 7: Filter by minScore
    results = results.filter(c => c.combinedScore >= config.query.minScore);

    return results;
}

/**
 * Use the LLM to batch-score chunk relevance to a query.
 * Returns an array of scores (0-1) aligned with the input candidates.
 */
async function llmBatchRelevanceScore(
    query: string,
    candidates: ScoredChunk[],
): Promise<number[]> {
    const defaults = candidates.map(() => 0);

    try {
        const numberedChunks = candidates
            .map((c, i) => `[${i}] ${c.chunkText.slice(0, 300)}`)
            .join('\n\n');

        const prompt =
            `Score how relevant each numbered text chunk is to the query.\n\n` +
            `Query: ${query}\n\n` +
            `Chunks:\n${numberedChunks}\n\n` +
            `Return ONLY a comma-separated list of scores from 0.0 to 1.0, one per chunk, in order.\n` +
            `Example for 3 chunks: 0.8,0.3,0.95`;

        const response = await chat(
            [{ role: 'user', content: prompt }],
            undefined,
            'You are a relevance scoring assistant. Respond only with comma-separated decimal numbers.',
        );

        const responseText = response.content
            .filter(b => b.type === 'text')
            .map(b => b.text ?? '')
            .join('');

        const scores = responseText
            .match(/[\d.]+/g)
            ?.map(n => parseFloat(n))
            .filter(n => !isNaN(n))
            .map(n => Math.min(1, Math.max(0, n)));

        if (!scores || scores.length < candidates.length) {
            logger.warn('memory', 'llm_scoring_incomplete', {
                expected: candidates.length,
                got: scores?.length ?? 0,
            });
            // Pad with zeros if we got fewer scores than expected
            const padded = [...(scores ?? [])];
            while (padded.length < candidates.length) padded.push(0);
            return padded;
        }

        return scores.slice(0, candidates.length);
    } catch (err) {
        logger.error('memory', 'llm_scoring_error', { error: String(err) });
        return defaults;
    }
}
