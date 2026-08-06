// ---------------------------------------------------------------------------
// Compaction Types — ported from OpenClaw's compaction architecture
// ---------------------------------------------------------------------------

import type { ChatMessage } from '../../llm/client.js';

/** Controls how opaque identifiers are preserved during summarization. */
export type IdentifierPolicy = 'strict' | 'off' | 'custom';

/** Full compaction configuration. */
export interface CompactionConfig {
    /** Base ratio of tokens per chunk when splitting (0.4 = 40%). */
    baseChunkRatio: number;
    /** Minimum chunk ratio floor (0.15 = 15%). */
    minChunkRatio: number;
    /** Safety margin multiplier for token estimation undercount (1.2 = 20%). */
    safetyMargin: number;
    /** Maximum characters in a compaction summary. */
    maxSummaryChars: number;
    /** Maximum number of tool failure entries in summary. */
    maxToolFailures: number;
    /** Maximum characters per tool failure entry. */
    maxToolFailureChars: number;
    /** Identifier preservation policy. */
    identifierPolicy: IdentifierPolicy;
    /** Custom identifier instructions (used when policy = 'custom'). */
    identifierInstructions?: string;
    /** Custom compaction instructions appended to the prompt. */
    customInstructions?: string;
    /** Number of parts for multi-stage summarization. */
    defaultParts: number;
    /** Minimum messages before enabling multi-part splitting. */
    minMessagesForSplit: number;
    /** Number of recent user+assistant turn pairs to preserve. */
    recentTurnsPreserve: number;
    /** Overhead tokens reserved for summarization prompt. */
    overheadTokens: number;
}

/** Default compaction config. */
export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
    baseChunkRatio: 0.4,
    minChunkRatio: 0.15,
    safetyMargin: 1.2,
    maxSummaryChars: 8_000,
    maxToolFailures: 8,
    maxToolFailureChars: 240,
    identifierPolicy: 'strict',
    defaultParts: 2,
    minMessagesForSplit: 4,
    recentTurnsPreserve: 10,
    overheadTokens: 4096,
};

/** Result of a compaction operation. */
export interface CompactionResult {
    /** Messages to use (summary + kept recent). */
    messages: ChatMessage[];
    /** The generated summary text (if compaction happened). */
    summary?: string;
    /** Number of messages dropped during compaction. */
    droppedMessages: number;
    /** Estimated tokens dropped. */
    droppedTokens: number;
}

/** A tool failure extracted from conversation history. */
export interface ToolFailure {
    toolName: string;
    errorSummary: string;
}
