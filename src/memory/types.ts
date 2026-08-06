// ---------------------------------------------------------------------------
// Memory subsystem types and configuration
// ---------------------------------------------------------------------------

export interface MemorySearchConfig {
    chunking: { tokens: number; overlap: number };
    query: {
        maxResults: number;
        minScore: number;
    };
    hybrid: {
        enabled: boolean;
        vectorWeight: number;   // LLM relevance scoring weight
        textWeight: number;     // FTS5 BM25 weight
        candidateMultiplier: number;
    };
    mmr: {
        enabled: boolean;
        lambda: number;
    };
    temporalDecay: {
        enabled: boolean;
        halfLifeDays: number;
    };
    citations: 'on' | 'off';
}

export interface ScoredChunk {
    sourceFile: string;
    chunkText: string;
    chunkIndex: number;
    ftsScore: number;
    relevanceScore: number;  // from LLM or default 0
    combinedScore: number;
    temporalFactor: number;
}

export const DEFAULT_MEMORY_CONFIG: MemorySearchConfig = {
    chunking: { tokens: 400, overlap: 80 },
    query: {
        maxResults: 6,
        minScore: 0.35,
    },
    hybrid: {
        enabled: true,
        vectorWeight: 0.7,
        textWeight: 0.3,
        candidateMultiplier: 4,
    },
    mmr: {
        enabled: true,
        lambda: 0.7,
    },
    temporalDecay: {
        enabled: true,
        halfLifeDays: 30,
    },
    citations: 'on',
};
