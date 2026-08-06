// ---------------------------------------------------------------------------
// Context Compaction — multi-stage compaction with identifier preservation,
// tool pairing repair, and quality guards.
// Ported from OpenClaw's compaction architecture.
// ---------------------------------------------------------------------------

import type { ChatMessage } from '../../llm/client.js';
import { saveDailyNote } from '../../memory/index.js';
import { saveSessionSummary, getSessionSummary } from '../../sessions/index.js';
import { logger } from '../../logger.js';
import { estimateTokens, estimateMessagesTokens } from './token-estimation.js';
import { repairToolUseResultPairing } from './transcript-repair.js';
import {
    summarizeInStages,
    auditSummaryQuality,
    collectToolFailures,
    extractOpaqueIdentifiers,
    hasRequiredSections,
} from './summarization.js';
import type { CompactionConfig, CompactionResult } from './types.js';
import { DEFAULT_COMPACTION_CONFIG } from './types.js';

const COMP = 'compaction';

// Compaction triggers when EITHER threshold is exceeded.
const MAX_HISTORY_TOKENS = 10_000;
const MAX_HISTORY_MESSAGES = 40;

// Circuit breaker: stop retrying compaction after N consecutive failures per session.
const MAX_COMPACT_FAILURES = 3;
const compactFailures = new Map<string, number>();

// ---------------------------------------------------------------------------
// Exports for backward compatibility
// ---------------------------------------------------------------------------

export { estimateTokens } from './token-estimation.js';
export { DEFAULT_COMPACTION_CONFIG } from './types.js';
export type { CompactionConfig, CompactionResult } from './types.js';

// ---------------------------------------------------------------------------
// Turn preservation helpers
// ---------------------------------------------------------------------------

/**
 * Preserve the last N complete turn pairs (user + assistant).
 * Returns [messagesToCompact, messagesToKeep].
 */
function splitByRecentTurns(
    messages: ChatMessage[],
    turnsToPreserve: number,
): [ChatMessage[], ChatMessage[]] {
    if (messages.length === 0) return [[], []];

    // Walk backward counting complete user turns
    let userTurnsSeen = 0;
    let splitIdx = messages.length;

    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
            userTurnsSeen++;
            if (userTurnsSeen >= turnsToPreserve) {
                splitIdx = i;
                break;
            }
        }
    }

    // If we couldn't find enough turns, keep everything
    if (userTurnsSeen < turnsToPreserve) {
        return [[], messages];
    }

    return [messages.slice(0, splitIdx), messages.slice(splitIdx)];
}

// ---------------------------------------------------------------------------
// Main compaction entry point
// ---------------------------------------------------------------------------

/**
 * Compact conversation history with persistent summary storage.
 *
 * Algorithm:
 * 1. Check if compaction is needed (tokens > MAX_HISTORY_TOKENS)
 * 2. Preserve last N turn pairs (recentTurnsPreserve)
 * 3. Multi-stage summarization of older messages (split → summarize → merge)
 * 4. Repair tool_use/tool_result pairing in kept messages
 * 5. Quality audit with retry if missing required sections
 * 6. **Persist summary to session_summaries table** (keyed by session)
 * 7. Return [summaryMessage, ...keptMessages]
 *
 * @param userId     - User ID for logging
 * @param messages   - Conversation history (may start with a previous summary)
 * @param sessionKey - Session to persist the summary against
 * @param messageIds - Parallel array of DB message IDs (-1 for synthetic summary)
 * @param config     - Compaction configuration
 */
export async function compactHistory(
    userId: string,
    messages: ChatMessage[],
    sessionKey: string,
    messageIds: number[],
    config: CompactionConfig = DEFAULT_COMPACTION_CONFIG,
): Promise<ChatMessage[]> {
    const currentTokens = estimateMessagesTokens(messages);
    const messageCount = messages.length;

    // No compaction needed — both thresholds are within limits
    if (currentTokens <= MAX_HISTORY_TOKENS && messageCount <= MAX_HISTORY_MESSAGES) {
        return messages;
    }

    // Not enough messages to compact meaningfully
    if (messageCount <= config.recentTurnsPreserve * 2) {
        return messages;
    }

    // Circuit breaker: skip compaction if too many consecutive failures
    const failureCount = compactFailures.get(sessionKey) ?? 0;
    if (failureCount >= MAX_COMPACT_FAILURES) {
        logger.warn(COMP, 'circuit_breaker_tripped', {
            user_id: userId,
            session_key: sessionKey,
            consecutive_failures: failureCount,
        });
        return messages;
    }

    logger.info(COMP, 'compaction_start', {
        user_id: userId,
        session_key: sessionKey,
        total_messages: messageCount,
        estimated_tokens: currentTokens,
        trigger: currentTokens > MAX_HISTORY_TOKENS ? 'tokens' : 'messages',
        max_history_tokens: MAX_HISTORY_TOKENS,
        max_history_messages: MAX_HISTORY_MESSAGES,
    });

    // Split: preserve recent turns, compact the rest
    const [toCompact, toKeep] = splitByRecentTurns(messages, config.recentTurnsPreserve);

    if (toCompact.length === 0) {
        logger.info(COMP, 'nothing_to_compact', { user_id: userId });
        return messages;
    }

    const compactTokens = estimateMessagesTokens(toCompact);
    const keepTokens = estimateMessagesTokens(toKeep);

    logger.info(COMP, 'split', {
        user_id: userId,
        to_compact: toCompact.length,
        to_keep: toKeep.length,
        compact_tokens: compactTokens,
        keep_tokens: keepTokens,
    });

    // Summarize older messages
    let summary: string;
    try {
        summary = await summarizeInStages(toCompact, config);
    } catch (err) {
        const newFailures = (compactFailures.get(sessionKey) ?? 0) + 1;
        compactFailures.set(sessionKey, newFailures);
        logger.error(COMP, 'summarization_failed', {
            user_id: userId,
            error: String(err),
            consecutive_failures: newFailures,
        });
        // On failure, return original messages — better long context than broken
        return messages;
    }

    if (!summary || summary.trim().length === 0) {
        logger.warn(COMP, 'empty_summary', { user_id: userId });
        return messages;
    }

    // Quality audit — retry once if missing required sections
    const audit = auditSummaryQuality(summary, config);
    if (!audit.pass) {
        logger.warn(COMP, 'quality_audit_failed', {
            user_id: userId,
            reason: audit.reason,
        });

        // Retry with explicit structure reminder
        try {
            const retry = await summarizeInStages(toCompact, config);
            if (retry && hasRequiredSections(retry)) {
                summary = retry;
                logger.info(COMP, 'quality_retry_success', { user_id: userId });
            }
        } catch {
            // Use original summary even if imperfect
        }
    }

    // Truncate if over limit
    if (summary.length > config.maxSummaryChars) {
        summary = summary.slice(0, config.maxSummaryChars) + '\n\n[...summary truncated]';
    }

    // Append tool failures section if any
    const failures = collectToolFailures(toCompact, config.maxToolFailures, config.maxToolFailureChars);
    if (failures.length > 0) {
        const failuresSection = failures
            .map((f) => `- ${f.toolName}: ${f.errorSummary}`)
            .join('\n');
        summary += `\n\n## Tool failures\n${failuresSection}`;
    }

    // Append identified identifiers for strict mode
    if (config.identifierPolicy === 'strict') {
        const identifiers = extractOpaqueIdentifiers(toCompact);
        if (identifiers.length > 0) {
            // Only add unique ones not already in the summary
            const newIds = identifiers.filter((id) => !summary.includes(id));
            if (newIds.length > 0 && newIds.length <= 50) {
                summary += `\n\n## Preserved identifiers\n${newIds.map((id) => `- \`${id}\``).join('\n')}`;
            }
        }
    }

    // Repair tool pairing in kept messages
    const { messages: repairedKeep, droppedOrphanCount } =
        repairToolUseResultPairing(toKeep);

    if (droppedOrphanCount > 0) {
        logger.info(COMP, 'orphans_repaired', {
            user_id: userId,
            dropped: droppedOrphanCount,
        });
    }

    // ── Persist summary to DB ────────────────────────────────────────
    // Find the last real DB message ID in the compacted portion.
    const compactedIds = messageIds.slice(0, toCompact.length);
    const realIds = compactedIds.filter((id) => id > 0);

    if (realIds.length > 0) {
        const lastCompactedId = Math.max(...realIds);
        saveSessionSummary(sessionKey, summary, lastCompactedId);
    } else {
        // Edge case: only the old synthetic summary was re-compacted.
        // Keep the old lastMessageId, just update the summary text.
        const oldSummary = getSessionSummary(sessionKey);
        if (oldSummary) {
            saveSessionSummary(sessionKey, summary, oldSummary.lastMessageId);
        }
    }

    // Reset circuit breaker on successful compaction
    compactFailures.set(sessionKey, 0);

    // Also save to daily note as backup
    try {
        saveDailyNote(`## Compaction summary (${userId})\n\n${summary}`);
    } catch (err) {
        logger.warn(COMP, 'daily_note_save_error', { error: String(err) });
    }

    logger.info(COMP, 'compaction_complete', {
        user_id: userId,
        session_key: sessionKey,
        summary_length: summary.length,
        summary_tokens: estimateTokens(summary),
        dropped_messages: toCompact.length,
        dropped_tokens: compactTokens,
        kept_messages: repairedKeep.length,
    });

    // Build compacted history: summary as context + kept recent messages
    const summaryMessage: ChatMessage = {
        role: 'user',
        content: `[Краткое содержание предыдущего разговора]:\n\n${summary}`,
    };

    return [summaryMessage, ...repairedKeep];
}
