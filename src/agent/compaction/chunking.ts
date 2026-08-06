// ---------------------------------------------------------------------------
// Chunking — splits message arrays by token share, preserving tool pairing.
// Ported from OpenClaw's compaction.ts (splitMessagesByTokenShare,
// chunkMessagesByMaxTokens, computeAdaptiveChunkRatio).
// ---------------------------------------------------------------------------

import type { ChatMessage, ContentBlock } from '../../llm/client.js';
import { estimateMessageTokens, estimateMessagesTokens } from './token-estimation.js';
import { extractToolCallIds } from './transcript-repair.js';
import type { CompactionConfig } from './types.js';

/**
 * Split messages into `parts` chunks, distributed proportionally by token
 * count. Critically, keeps tool_use + tool_result message pairs together
 * in the same chunk, even if that means one chunk is slightly larger.
 *
 * Matches OpenClaw's splitMessagesByTokenShare() algorithm.
 */
export function splitMessagesByTokenShare(
    messages: ChatMessage[],
    parts: number,
): ChatMessage[][] {
    if (parts <= 1 || messages.length === 0) return [messages];

    const totalTokens = estimateMessagesTokens(messages);
    const targetPerPart = Math.ceil(totalTokens / parts);

    const chunks: ChatMessage[][] = [];
    let currentChunk: ChatMessage[] = [];
    let currentTokens = 0;
    // Track pending tool_use IDs: if an assistant message has tool_use blocks,
    // the next user message(s) with tool_result must stay in the same chunk.
    let pendingToolCallIds = new Set<string>();

    for (const msg of messages) {
        const msgTokens = estimateMessageTokens(msg);

        // Check if this message is a tool_result that belongs to a pending tool_use
        const isToolResultForPending =
            msg.role === 'user' &&
            typeof msg.content !== 'string' &&
            (msg.content as ContentBlock[]).some(
                (b) => b.type === 'tool_result' && b.tool_use_id && pendingToolCallIds.has(b.tool_use_id),
            );

        // Should we start a new chunk?
        const shouldSplit =
            currentTokens + msgTokens > targetPerPart &&
            currentChunk.length > 0 &&
            !isToolResultForPending &&
            pendingToolCallIds.size === 0;

        if (shouldSplit) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentTokens = 0;
            pendingToolCallIds = new Set();
        }

        currentChunk.push(msg);
        currentTokens += msgTokens;

        // Track tool_use from assistant messages
        if (msg.role === 'assistant') {
            const ids = extractToolCallIds(msg);
            for (const id of ids) {
                pendingToolCallIds.add(id);
            }
        }

        // Clear resolved tool_result IDs
        if (msg.role === 'user' && typeof msg.content !== 'string') {
            for (const block of msg.content as ContentBlock[]) {
                if (block.type === 'tool_result' && block.tool_use_id) {
                    pendingToolCallIds.delete(block.tool_use_id);
                }
            }
        }
    }

    if (currentChunk.length > 0) {
        chunks.push(currentChunk);
    }

    return chunks;
}

/**
 * Split messages into chunks where each chunk is at most `maxTokens` tokens.
 * Applies safety margin to compensate for token estimation undercount.
 * Oversized messages (>50% of maxTokens) get their own chunk.
 *
 * Matches OpenClaw's chunkMessagesByMaxTokens().
 */
export function chunkMessagesByMaxTokens(
    messages: ChatMessage[],
    maxTokens: number,
    safetyMargin: number,
): ChatMessage[][] {
    const effectiveMax = Math.floor(maxTokens / safetyMargin);
    const oversizeThreshold = effectiveMax * 0.5;

    const chunks: ChatMessage[][] = [];
    let currentChunk: ChatMessage[] = [];
    let currentTokens = 0;

    for (const msg of messages) {
        const msgTokens = estimateMessageTokens(msg);

        // Oversized message — isolate into its own chunk
        if (msgTokens > oversizeThreshold && currentChunk.length > 0) {
            chunks.push(currentChunk);
            chunks.push([msg]);
            currentChunk = [];
            currentTokens = 0;
            continue;
        }

        if (currentTokens + msgTokens > effectiveMax && currentChunk.length > 0) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentTokens = 0;
        }

        currentChunk.push(msg);
        currentTokens += msgTokens;
    }

    if (currentChunk.length > 0) {
        chunks.push(currentChunk);
    }

    return chunks;
}

/**
 * Compute adaptive chunk ratio based on message density.
 * When messages are large relative to the context window, reduce the
 * chunk ratio to create more/smaller chunks.
 *
 * Matches OpenClaw's computeAdaptiveChunkRatio().
 */
export function computeAdaptiveChunkRatio(
    messages: ChatMessage[],
    contextWindowTokens: number,
    config: CompactionConfig,
): number {
    const totalTokens = estimateMessagesTokens(messages);
    const ratio = totalTokens / contextWindowTokens;

    // If conversation fills >80% of context, reduce chunk ratio
    if (ratio > 0.8) {
        return Math.max(config.minChunkRatio, config.baseChunkRatio * 0.5);
    }
    if (ratio > 0.6) {
        return Math.max(config.minChunkRatio, config.baseChunkRatio * 0.75);
    }
    return config.baseChunkRatio;
}
