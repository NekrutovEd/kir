// ---------------------------------------------------------------------------
// Anthropic LLM Provider — retry logic, rate-limit handling, token tracking
// ---------------------------------------------------------------------------

import Anthropic from '@anthropic-ai/sdk';
import { writeFileSync } from 'node:fs';
import { logger } from '../../logger.js';
import { splitAtBoundary, SYSTEM_PROMPT_CACHE_BOUNDARY } from '../cache.js';
import type {
    LLMProvider,
    ChatParams,
    ChatResponse,
    ContentBlock,
    ProviderConfig,
} from './types.js';

// ---------------------------------------------------------------------------
// Context window lookup
// ---------------------------------------------------------------------------

/** Known context window sizes for Anthropic models (tokens). */
const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
    'claude-opus-4':       200_000,
    'claude-sonnet-4':     200_000,
    'claude-haiku-4':      200_000,
    'claude-3-5-sonnet':   200_000,
    'claude-3-5-haiku':    200_000,
    'claude-3-opus':       200_000,
    'claude-3-sonnet':     200_000,
    'claude-3-haiku':      200_000,
};

const DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * Infer context window from model ID.
 * Matches by prefix so versioned IDs like "claude-sonnet-4-20250514" still work.
 */
function inferContextWindow(model: string): number {
    for (const [prefix, tokens] of Object.entries(MODEL_CONTEXT_WINDOWS)) {
        if (model.startsWith(prefix)) return tokens;
    }
    return DEFAULT_CONTEXT_WINDOW;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Classify an error into a retry strategy. */
function classifyError(err: unknown): { retryable: boolean; kind: string; status?: number } {
    if (err instanceof Anthropic.APIError) {
        const status = err.status;
        if (status === 429) return { retryable: true, kind: 'rate_limit', status };
        if (status === 500 || status === 503) return { retryable: true, kind: 'server_error', status };
        if (status === 400) return { retryable: false, kind: 'bad_request', status };
        if (status === 403) return { retryable: false, kind: 'forbidden', status };
        // Other API errors — don't retry by default
        return { retryable: false, kind: 'api_error', status };
    }

    // Network / timeout errors
    if (err instanceof Error) {
        const msg = err.message.toLowerCase();
        if (
            msg.includes('timeout') ||
            msg.includes('econnreset') ||
            msg.includes('econnrefused') ||
            msg.includes('socket hang up') ||
            msg.includes('fetch failed') ||
            msg.includes('network')
        ) {
            return { retryable: true, kind: 'network' };
        }
    }

    return { retryable: false, kind: 'unknown' };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAnthropicProvider(config: ProviderConfig): LLMProvider {
    const client = new Anthropic({ apiKey: config.apiKey });
    const model = config.model;
    const maxRetries = config.maxRetries ?? 3;
    const timeoutMs = config.timeoutMs ?? 60_000;
    const contextWindow = config.contextWindow ?? inferContextWindow(model);

    let available = true;

    async function chatWithRetry(params: ChatParams): Promise<ChatResponse> {
        // -----------------------------------------------------------------
        // Build messages with cache_control breakpoints:
        //  1. First message (summary or oldest) — stable across turns
        //  2. Second-to-last user message — caches all history except new msg
        // This creates two cache prefixes that maximize reuse.
        // -----------------------------------------------------------------
        const msgs = params.messages.map((m) => ({ ...m }));

        // Mark first user message (summary or oldest message) for caching
        if (msgs.length >= 2 && msgs[0].role === 'user' && typeof msgs[0].content === 'string') {
            msgs[0] = {
                ...msgs[0],
                content: [{
                    type: 'text' as const,
                    text: msgs[0].content as string,
                    cache_control: { type: 'ephemeral' },
                }] as any,
            };
        }

        // Mark second-to-last user message — caches all prior history.
        // The last user message is the new input and shouldn't be cached
        // (it changes every turn).
        let userMsgCount = 0;
        for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === 'user') {
                userMsgCount++;
                if (userMsgCount === 2 && typeof msgs[i].content === 'string') {
                    msgs[i] = {
                        ...msgs[i],
                        content: [{
                            type: 'text' as const,
                            text: msgs[i].content as string,
                            cache_control: { type: 'ephemeral' },
                        }] as any,
                    };
                    break;
                }
            }
        }

        const anthropicParams: Anthropic.MessageCreateParamsNonStreaming = {
            model,
            max_tokens: params.maxTokens ?? 4096,
            messages: msgs as Anthropic.MessageParam[],
        };

        // -----------------------------------------------------------------
        // System prompt — split at cache boundary if present
        // -----------------------------------------------------------------
        const systemPrompt = params.systemPrompt ?? '';
        if (systemPrompt && systemPrompt.includes(SYSTEM_PROMPT_CACHE_BOUNDARY)) {
            const { stablePrefix, dynamicSuffix } = splitAtBoundary(systemPrompt);
            const systemBlocks: any[] = [];
            if (stablePrefix) {
                systemBlocks.push({
                    type: 'text',
                    text: stablePrefix,
                    cache_control: { type: 'ephemeral' },
                });
            }
            if (dynamicSuffix) {
                systemBlocks.push({
                    type: 'text',
                    text: dynamicSuffix,
                });
            }
            (anthropicParams as any).system = systemBlocks;
        } else if (systemPrompt) {
            anthropicParams.system = systemPrompt;
        }

        if (params.tools && params.tools.length > 0) {
            const toolsCopy = [
                // Server-side web search tool
                {
                    type: 'web_search_20250305',
                    name: 'web_search',
                    max_uses: 5,
                } as unknown as Anthropic.Tool,
                // User-defined tools — shallow-copy each to strip any stale cache_control
                ...(params.tools as Anthropic.Tool[]).map((t) => {
                    const { cache_control: _, ...clean } = t as any;
                    return clean as Anthropic.Tool;
                }),
            ];

            // Cache all tool definitions — they never change between requests.
            // Marking the last tool caches the entire tools prefix.
            // IMPORTANT: spread to avoid mutating the original tool object
            // (which would accumulate cache_control across calls).
            if (toolsCopy.length > 0) {
                const lastIdx = toolsCopy.length - 1;
                toolsCopy[lastIdx] = { ...toolsCopy[lastIdx], cache_control: { type: 'ephemeral' } } as any;
            }

            anthropicParams.tools = toolsCopy;
        }

        if (params.temperature !== undefined) {
            anthropicParams.temperature = params.temperature;
        }

        // -----------------------------------------------------------------
        // Dump full request to file for debugging
        // -----------------------------------------------------------------
        try {
            const dump = JSON.stringify(anthropicParams, null, 2);
            const dumpPath = process.env.WORKSPACE_PATH
                ? `${process.env.WORKSPACE_PATH}/last_request.json`
                : './workspace/last_request.json';
            writeFileSync(dumpPath, dump, 'utf-8');
        } catch { /* best-effort */ }

        // Backoff schedule for rate-limit retries: 1s, 2s, 4s, 8s (capped at maxRetries)
        const BACKOFF_BASE_MS = 1000;

        let lastError: unknown;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);

                let response: Anthropic.Message;
                try {
                    response = await client.messages.create(anthropicParams, {
                        signal: controller.signal,
                    });
                } finally {
                    clearTimeout(timer);
                }

                // Log token usage
                logger.info('llm', 'response', {
                    provider: config.name,
                    model,
                    input_tokens: response.usage.input_tokens,
                    output_tokens: response.usage.output_tokens,
                    stop_reason: response.stop_reason ?? 'end_turn',
                    attempt,
                });

                return {
                    content: response.content as ContentBlock[],
                    usage: {
                        input_tokens: response.usage.input_tokens,
                        output_tokens: response.usage.output_tokens,
                    },
                    stop_reason: response.stop_reason ?? 'end_turn',
                    model,
                    provider: config.name,
                };
            } catch (err) {
                lastError = err;
                const classified = classifyError(err);

                const errMsg = err instanceof Error ? err.message : String(err);
                logger.warn('llm', 'request_error', {
                    provider: config.name,
                    model,
                    attempt,
                    kind: classified.kind,
                    status: classified.status,
                    retryable: classified.retryable,
                    error: errMsg,
                });

                // Non-retryable errors — bail immediately
                if (!classified.retryable) {
                    break;
                }

                // Network timeout — allow exactly one retry (attempt 0 fails, attempt 1 retries)
                if (classified.kind === 'network' && attempt >= 1) {
                    break;
                }

                // Rate-limit & server errors — exponential backoff
                if (attempt < maxRetries) {
                    const delayMs = BACKOFF_BASE_MS * Math.pow(2, attempt);
                    logger.info('llm', 'retry_backoff', {
                        provider: config.name,
                        attempt,
                        delayMs,
                        kind: classified.kind,
                    });
                    await sleep(delayMs);
                }
            }
        }

        // All retries exhausted — throw so the caller can try a fallback provider
        const finalMsg = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(`Anthropic provider "${config.name}" failed after retries: ${finalMsg}`);
    }

    return {
        name: config.name,
        chat: chatWithRetry,
        isAvailable: () => available,
        contextWindow,
    };
}
