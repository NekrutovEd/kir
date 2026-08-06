// ---------------------------------------------------------------------------
// Citation formatting for memory search results
// ---------------------------------------------------------------------------

import type { ScoredChunk } from './types.js';

/**
 * Format scored chunks with or without source citations.
 *
 * - mode 'on': each chunk is prefixed with `Source: relative/path#chunk_index`
 * - mode 'off': plain text only
 */
export function formatWithCitations(chunks: ScoredChunk[], mode: 'on' | 'off'): string {
    if (chunks.length === 0) return '';

    const formatted = chunks.map((chunk, i) => {
        const header = `### Result ${i + 1}`;

        if (mode === 'on') {
            const source = `Source: ${chunk.sourceFile}#${chunk.chunkIndex}`;
            return `${header}\n${source}\n\n${chunk.chunkText}`;
        }

        return `${header}\n\n${chunk.chunkText}`;
    });

    return formatted.join('\n\n---\n\n');
}
