// ---------------------------------------------------------------------------
// Summarization — multi-stage summarization with quality guards.
// Ported from OpenClaw's compaction-instructions.ts, compaction-safeguard.ts,
// and compaction-safeguard-quality.ts.
// ---------------------------------------------------------------------------

import type { ChatMessage, ContentBlock } from '../../llm/client.js';
import { chat } from '../../llm/client.js';
import { logger } from '../../logger.js';
import { estimateMessagesTokens } from './token-estimation.js';
import { splitMessagesByTokenShare } from './chunking.js';
import { stripToolResultDetails } from './transcript-repair.js';
import type { CompactionConfig, ToolFailure } from './types.js';

const COMP = 'compaction-summary';

// ---------------------------------------------------------------------------
// Required summary sections — quality gate
// ---------------------------------------------------------------------------

export const REQUIRED_SUMMARY_SECTIONS = [
    '## Decisions',
    '## Open TODOs',
    '## Constraints/Rules',
    '## Pending user asks',
    '## Exact identifiers',
] as const;

// ---------------------------------------------------------------------------
// Instruction templates (ported from OpenClaw)
// ---------------------------------------------------------------------------

const IDENTIFIER_PRESERVATION_STRICT =
    'Preserve all opaque identifiers exactly as written (no shortening or reconstruction), ' +
    'including UUIDs, hashes, IDs, tokens, API keys, hostnames, IPs, ports, URLs, and file names.';

const MERGE_SUMMARIES_INSTRUCTIONS =
    'PRIORITIZE recent information over old:\n' +
    '- Recent topics and discussions should get MORE detail than old ones.\n' +
    '- Old topics: keep only final outcomes/decisions, drop intermediate discussion.\n' +
    '- Recent topics: preserve context, reasoning, and details.\n' +
    '\nMUST PRESERVE:\n' +
    '- Active tasks and their current status (in-progress, blocked, pending)\n' +
    '- The last thing the user requested and what was being done about it\n' +
    '- Decisions made and their rationale\n' +
    '- TODOs, open questions, and constraints\n' +
    '- Any commitments or follow-ups promised\n' +
    '\nCAN DROP:\n' +
    '- Old greetings, small talk, and casual exchanges\n' +
    '- Intermediate failed attempts (keep only the final outcome)\n' +
    '- Repeated similar requests (keep only the latest)';

const STRUCTURE_INSTRUCTIONS =
    'Structure your summary with these REQUIRED sections (include all even if empty):\n' +
    REQUIRED_SUMMARY_SECTIONS.map((s) => `${s}`).join('\n') +
    '\n\nEach section should contain bullet points. If nothing applies, write "- (none)".';

// ---------------------------------------------------------------------------
// Identifier extraction (regex-based)
// ---------------------------------------------------------------------------

const IDENTIFIER_PATTERNS = [
    // UUIDs
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    // Hex hashes (SHA-like, 16+ chars)
    /\b[0-9a-f]{16,64}\b/gi,
    // URLs
    /https?:\/\/[^\s)>"']+/gi,
    // File paths (Unix and Windows)
    /(?:\/[\w.-]+){2,}/g,
    /(?:[A-Z]:\\[\w.-]+(?:\\[\w.-]+)+)/gi,
    // API keys / tokens (long alphanumeric strings with dashes or underscores)
    /\b[A-Za-z0-9_-]{32,}\b/g,
];

/**
 * Extract opaque identifiers from conversation messages.
 */
export function extractOpaqueIdentifiers(messages: ChatMessage[]): string[] {
    const identifiers = new Set<string>();

    for (const msg of messages) {
        const text = messageToText(msg);
        for (const pattern of IDENTIFIER_PATTERNS) {
            // Reset lastIndex for global regexes
            pattern.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(text)) !== null) {
                identifiers.add(match[0]);
            }
        }
    }

    return Array.from(identifiers);
}

// ---------------------------------------------------------------------------
// Tool failure collection
// ---------------------------------------------------------------------------

/**
 * Collect tool failures from conversation (tool_result blocks with error status).
 */
export function collectToolFailures(
    messages: ChatMessage[],
    maxFailures: number,
    maxChars: number,
): ToolFailure[] {
    const failures: ToolFailure[] = [];

    for (const msg of messages) {
        if (msg.role !== 'user' || typeof msg.content === 'string') continue;
        for (const block of msg.content as ContentBlock[]) {
            if (block.type !== 'tool_result') continue;
            const content =
                typeof block.content === 'string'
                    ? block.content
                    : '';
            // Detect errors: look for "error" in the result content
            if (
                content.toLowerCase().includes('"status":"error"') ||
                content.toLowerCase().includes('"status": "error"')
            ) {
                const summary = content.length > maxChars
                    ? content.slice(0, maxChars) + '...'
                    : content;
                failures.push({
                    toolName: block.tool_use_id ?? 'unknown',
                    errorSummary: summary,
                });
                if (failures.length >= maxFailures) return failures;
            }
        }
    }

    return failures;
}

// ---------------------------------------------------------------------------
// Quality audit
// ---------------------------------------------------------------------------

/**
 * Check that a summary contains all required sections.
 */
export function hasRequiredSections(summary: string): boolean {
    return REQUIRED_SUMMARY_SECTIONS.every((section) =>
        summary.includes(section),
    );
}

/**
 * Audit summary quality: checks required sections and truncation limit.
 */
export function auditSummaryQuality(
    summary: string,
    config: CompactionConfig,
): { pass: boolean; reason?: string } {
    if (!hasRequiredSections(summary)) {
        const missing = REQUIRED_SUMMARY_SECTIONS.filter(
            (s) => !summary.includes(s),
        );
        return { pass: false, reason: `Missing sections: ${missing.join(', ')}` };
    }

    if (summary.length > config.maxSummaryChars) {
        return { pass: false, reason: `Summary too long: ${summary.length} > ${config.maxSummaryChars}` };
    }

    return { pass: true };
}

// ---------------------------------------------------------------------------
// Message → text helpers
// ---------------------------------------------------------------------------

function messageToText(msg: ChatMessage): string {
    if (typeof msg.content === 'string') return msg.content;
    const parts: string[] = [];
    for (const block of msg.content as ContentBlock[]) {
        if (block.type === 'text' && block.text) {
            parts.push(block.text);
        } else if (block.type === 'tool_use') {
            parts.push(`[tool_use: ${block.name}]`);
            if (block.input) {
                parts.push(
                    typeof block.input === 'string'
                        ? block.input
                        : JSON.stringify(block.input),
                );
            }
        } else if (block.type === 'tool_result') {
            if (typeof block.content === 'string') {
                parts.push(block.content);
            }
        }
    }
    return parts.join('\n');
}

function messagesToConversationText(messages: ChatMessage[]): string {
    return messages
        .map((msg) => {
            const role = msg.role === 'user' ? 'User' : 'Assistant';
            return `${role}: ${messageToText(msg)}`;
        })
        .join('\n\n');
}

// ---------------------------------------------------------------------------
// Build compaction prompt
// ---------------------------------------------------------------------------

function buildCompactionPrompt(config: CompactionConfig, isPartialMerge: boolean): string {
    const parts: string[] = [];

    parts.push(
        'You are summarizing a conversation transcript. Your goal is to produce a concise, structured summary.',
    );

    // Identifier policy
    if (config.identifierPolicy === 'strict') {
        parts.push('', IDENTIFIER_PRESERVATION_STRICT);
    } else if (config.identifierPolicy === 'custom' && config.identifierInstructions) {
        parts.push('', config.identifierInstructions);
    }

    // Structure
    parts.push('', STRUCTURE_INSTRUCTIONS);

    // Merge mode
    if (isPartialMerge) {
        parts.push('', 'You are merging partial summaries into a single unified summary.', '', MERGE_SUMMARIES_INSTRUCTIONS);
    }

    if (config.customInstructions) {
        parts.push('', config.customInstructions);
    }

    parts.push('', 'Output the summary in Russian. Be concise but preserve all critical information.');

    return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Single chunk summarization
// ---------------------------------------------------------------------------

async function summarizeChunk(
    messages: ChatMessage[],
    config: CompactionConfig,
    previousSummary?: string,
): Promise<string> {
    const safe = stripToolResultDetails(messages);
    const text = messagesToConversationText(safe);

    let prompt = buildCompactionPrompt(config, false);
    if (previousSummary) {
        prompt += `\n\nPrevious summary to incorporate:\n${previousSummary}`;
    }

    const response = await chat(
        [{ role: 'user', content: `${prompt}\n\n---\n\nTranscript:\n${text}` }],
    );

    const resultText = response.content
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text!)
        .join('\n')
        .trim();

    return resultText;
}

// ---------------------------------------------------------------------------
// Multi-stage summarization (ported from OpenClaw's summarizeInStages)
// ---------------------------------------------------------------------------

/**
 * Summarize messages using multi-stage approach:
 * 1. Split into `parts` chunks
 * 2. Summarize each chunk independently (chaining previous summary)
 * 3. If multiple parts, merge partial summaries via final LLM call
 *
 * Falls back to single-pass summarization if total tokens fit in one chunk.
 */
export async function summarizeInStages(
    messages: ChatMessage[],
    config: CompactionConfig,
): Promise<string> {
    const totalTokens = estimateMessagesTokens(messages);

    // If small enough, single-pass summarization
    if (messages.length < config.minMessagesForSplit || config.defaultParts <= 1) {
        return summarizeChunk(messages, config);
    }

    // Split into parts
    const parts = splitMessagesByTokenShare(messages, config.defaultParts);

    if (parts.length <= 1) {
        return summarizeChunk(messages, config);
    }

    logger.info(COMP, 'multi_stage_start', {
        parts: parts.length,
        totalTokens,
        messagesPerPart: parts.map((p) => p.length),
    });

    // Summarize each part, chaining the previous summary as context
    const partialSummaries: string[] = [];
    let previousSummary: string | undefined;

    for (let i = 0; i < parts.length; i++) {
        try {
            const summary = await summarizeChunk(parts[i], config, previousSummary);
            partialSummaries.push(summary);
            previousSummary = summary;
            logger.debug(COMP, 'part_summarized', { part: i, length: summary.length });
        } catch (err) {
            logger.error(COMP, 'part_summary_error', {
                part: i,
                error: String(err),
            });
            // On failure, try to continue with what we have
        }
    }

    if (partialSummaries.length === 0) {
        // All parts failed — fall back to single-pass
        logger.warn(COMP, 'all_parts_failed_fallback');
        return summarizeChunk(messages, config);
    }

    if (partialSummaries.length === 1) {
        return partialSummaries[0];
    }

    // Merge partial summaries
    const mergePrompt = buildCompactionPrompt(config, true);
    const numberedSummaries = partialSummaries
        .map((s, i) => `### Part ${i + 1}\n\n${s}`)
        .join('\n\n---\n\n');

    try {
        const mergeResponse = await chat([
            {
                role: 'user',
                content: `${mergePrompt}\n\n---\n\nPartial summaries to merge:\n\n${numberedSummaries}`,
            },
        ]);

        const merged = mergeResponse.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text!)
            .join('\n')
            .trim();

        logger.info(COMP, 'merge_complete', { length: merged.length });
        return merged;
    } catch (err) {
        logger.error(COMP, 'merge_error', { error: String(err) });
        // Return the last partial summary as fallback
        return partialSummaries[partialSummaries.length - 1];
    }
}
