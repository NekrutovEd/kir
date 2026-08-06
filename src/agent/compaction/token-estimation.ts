// ---------------------------------------------------------------------------
// Token Estimation — chars/4 heuristic matching OpenClaw's estimateTokens()
// ---------------------------------------------------------------------------

import type { ChatMessage, ContentBlock } from '../../llm/client.js';

const CHARS_PER_TOKEN = 4;

/**
 * Estimate token count from a string. Uses the same chars/4 heuristic
 * as OpenClaw's pi-coding-agent estimateTokens().
 */
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimate tokens for a single message, handling both string content
 * and ContentBlock[] (tool_use, tool_result, text blocks).
 */
export function estimateMessageTokens(msg: ChatMessage): number {
    if (typeof msg.content === 'string') {
        return estimateTokens(msg.content);
    }

    let total = 0;
    for (const block of msg.content as ContentBlock[]) {
        if (block.type === 'text' && block.text) {
            total += estimateTokens(block.text);
        } else if (block.type === 'tool_use') {
            // Tool name + serialized input
            total += estimateTokens(block.name ?? '');
            total += estimateTokens(
                typeof block.input === 'string'
                    ? block.input
                    : JSON.stringify(block.input ?? {}),
            );
        } else if (block.type === 'tool_result') {
            if (typeof block.content === 'string') {
                total += estimateTokens(block.content);
            }
        }
    }
    return total;
}

/**
 * Estimate total tokens across all messages.
 */
export function estimateMessagesTokens(messages: ChatMessage[]): number {
    let total = 0;
    for (const msg of messages) {
        total += estimateMessageTokens(msg);
    }
    return total;
}
