// ---------------------------------------------------------------------------
// Transcript Repair — maintains tool_use / tool_result pairing integrity.
// Ported from OpenClaw's session-transcript-repair.ts
// ---------------------------------------------------------------------------

import type { ChatMessage, ContentBlock } from '../../llm/client.js';

/**
 * Extract tool_use IDs from an assistant message's content blocks.
 */
export function extractToolCallIds(msg: ChatMessage): string[] {
    if (typeof msg.content === 'string' || msg.role !== 'assistant') return [];
    const ids: string[] = [];
    for (const block of msg.content as ContentBlock[]) {
        if (block.type === 'tool_use' && block.id) {
            ids.push(block.id);
        }
    }
    return ids;
}

/**
 * Extract tool_result IDs from a user message (the tool_use_id references).
 */
export function extractToolResultIds(msg: ChatMessage): string[] {
    if (typeof msg.content === 'string' || msg.role !== 'user') return [];
    const ids: string[] = [];
    for (const block of msg.content as ContentBlock[]) {
        if (block.type === 'tool_result' && block.tool_use_id) {
            ids.push(block.tool_use_id);
        }
    }
    return ids;
}

/**
 * Repair orphaned tool_result blocks after messages have been dropped.
 *
 * When compaction drops older messages, some tool_result blocks in kept
 * messages may reference tool_use IDs that no longer exist. This function
 * removes those orphaned blocks to prevent API errors.
 *
 * Matches OpenClaw's repairToolUseResultPairing() logic.
 */
export function repairToolUseResultPairing(messages: ChatMessage[]): {
    messages: ChatMessage[];
    droppedOrphanCount: number;
} {
    // Collect all tool_use IDs from assistant messages
    const knownToolUseIds = new Set<string>();
    for (const msg of messages) {
        if (msg.role === 'assistant') {
            for (const id of extractToolCallIds(msg)) {
                knownToolUseIds.add(id);
            }
        }
    }

    let droppedOrphanCount = 0;
    const repaired: ChatMessage[] = [];

    for (const msg of messages) {
        if (msg.role !== 'user' || typeof msg.content === 'string') {
            repaired.push(msg);
            continue;
        }

        const blocks = msg.content as ContentBlock[];
        const hasToolResults = blocks.some((b) => b.type === 'tool_result');

        if (!hasToolResults) {
            repaired.push(msg);
            continue;
        }

        // Filter out orphaned tool_result blocks
        const filtered = blocks.filter((block) => {
            if (block.type !== 'tool_result') return true;
            if (!block.tool_use_id) return false;
            if (knownToolUseIds.has(block.tool_use_id)) return true;
            droppedOrphanCount++;
            return false;
        });

        if (filtered.length === 0) {
            // Entire message was orphaned tool results — drop it
            continue;
        }

        repaired.push({ ...msg, content: filtered });
    }

    return { messages: repaired, droppedOrphanCount };
}

/**
 * Strip verbose `.details` payloads from tool_result blocks before
 * feeding into the summarization LLM. Prevents injection attacks and
 * reduces token waste.
 *
 * Matches OpenClaw's stripToolResultDetails().
 */
export function stripToolResultDetails(messages: ChatMessage[]): ChatMessage[] {
    return messages.map((msg) => {
        if (msg.role !== 'user' || typeof msg.content === 'string') return msg;

        const blocks = msg.content as ContentBlock[];
        const hasToolResults = blocks.some((b) => b.type === 'tool_result');
        if (!hasToolResults) return msg;

        const stripped = blocks.map((block) => {
            if (block.type !== 'tool_result') return block;
            // Truncate long tool result content to reduce tokens for summarization
            if (typeof block.content === 'string' && block.content.length > 2000) {
                return {
                    ...block,
                    content: block.content.slice(0, 2000) + '...[truncated]',
                };
            }
            return block;
        });

        return { ...msg, content: stripped };
    });
}
