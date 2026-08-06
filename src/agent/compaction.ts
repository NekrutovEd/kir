// ---------------------------------------------------------------------------
// Context Compaction — summarizes old messages to stay within token limits
// ---------------------------------------------------------------------------

import { chat } from '../llm/client.js';
import type { ChatMessage } from '../llm/client.js';
import { saveDailyNote } from '../memory/index.js';
import { logger } from '../logger.js';

const COMP = 'compaction';
const DEFAULT_MAX_TOKENS = 6000;
const CHARS_PER_TOKEN = 4;
const KEEP_RECENT = 6;

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/**
 * Rough token estimate: ~4 characters per token.
 */
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimate total tokens across all messages.
 */
function estimateMessagesTokens(messages: ChatMessage[]): number {
    let total = 0;
    for (const msg of messages) {
        if (typeof msg.content === 'string') {
            total += estimateTokens(msg.content);
        } else {
            // ContentBlock[] — concatenate text blocks
            for (const block of msg.content) {
                if (block.type === 'text' && block.text) {
                    total += estimateTokens(block.text);
                } else if (block.type === 'tool_result' && typeof block.content === 'string') {
                    total += estimateTokens(block.content);
                }
            }
        }
    }
    return total;
}

// ---------------------------------------------------------------------------
// Compaction check
// ---------------------------------------------------------------------------

/**
 * Returns true if the message history exceeds the token budget.
 */
export function shouldCompact(messages: ChatMessage[], maxTokens: number = DEFAULT_MAX_TOKENS): boolean {
    return estimateMessagesTokens(messages) > maxTokens;
}

// ---------------------------------------------------------------------------
// Main compaction function
// ---------------------------------------------------------------------------

/**
 * Compact conversation history if it exceeds the token budget.
 *
 * Strategy:
 *  1. If total tokens < maxTokens, return messages unchanged.
 *  2. Otherwise, take all messages except the last KEEP_RECENT.
 *  3. Summarize them via LLM.
 *  4. Save the summary to today's daily note.
 *  5. Return [summary message] + last KEEP_RECENT messages.
 */
export async function compactHistory(
    userId: string,
    messages: ChatMessage[],
    maxTokens: number = DEFAULT_MAX_TOKENS,
): Promise<ChatMessage[]> {
    if (!shouldCompact(messages, maxTokens)) {
        return messages;
    }

    // Not enough messages to compact — keep all
    if (messages.length <= KEEP_RECENT) {
        return messages;
    }

    const toCompact = messages.slice(0, messages.length - KEEP_RECENT);
    const toKeep = messages.slice(messages.length - KEEP_RECENT);

    logger.info(COMP, 'compacting', {
        user_id: userId,
        total_messages: messages.length,
        compacting: toCompact.length,
        keeping: toKeep.length,
        estimated_tokens: estimateMessagesTokens(messages),
    });

    // Build a text representation of the messages to summarize
    const conversationText = toCompact
        .map((msg) => {
            const role = msg.role === 'user' ? 'Пользователь' : 'Ассистент';
            let text: string;
            if (typeof msg.content === 'string') {
                text = msg.content;
            } else {
                text = msg.content
                    .filter((b) => b.type === 'text' && b.text)
                    .map((b) => b.text!)
                    .join('\n');
            }
            return `${role}: ${text}`;
        })
        .join('\n\n');

    // Call LLM to summarize
    const compactionPrompt =
        'Summarize this conversation concisely. Keep: key facts, user preferences, decisions made, pending actions. Output in Russian.';

    const summaryMessages: ChatMessage[] = [
        {
            role: 'user',
            content: `${compactionPrompt}\n\n---\n\n${conversationText}`,
        },
    ];

    let summary: string;
    try {
        const response = await chat(summaryMessages);
        const textBlocks = response.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text!);
        summary = textBlocks.join('\n').trim();

        if (!summary) {
            logger.warn(COMP, 'empty_summary', { user_id: userId });
            return messages;
        }
    } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'summary_llm_error', { user_id: userId, error: errMsg });
        // On failure, return original messages — better to have long context than broken
        return messages;
    }

    // Save summary to daily note for persistence
    try {
        saveDailyNote(`## Компакция разговора (${userId})\n\n${summary}`);
    } catch (err) {
        logger.warn(COMP, 'daily_note_save_error', { error: String(err) });
        // Non-critical — continue even if save fails
    }

    logger.info(COMP, 'compacted', {
        user_id: userId,
        summary_length: summary.length,
        summary_tokens: estimateTokens(summary),
    });

    // Build compacted history: summary as first message + recent messages
    const summaryMessage: ChatMessage = {
        role: 'user',
        content: `Краткое содержание предыдущего разговора: ${summary}`,
    };

    return [summaryMessage, ...toKeep];
}
