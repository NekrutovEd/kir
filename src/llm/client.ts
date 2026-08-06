// ---------------------------------------------------------------------------
// LLM Client — main interface for the rest of the codebase
// ---------------------------------------------------------------------------
//
// Backward-compatible exports:
//   - initLLM(apiKey, model)   — original two-arg signature still works
//   - initLLM(configs)         — new multi-provider signature
//   - chat(messages, tools?, systemPrompt?)  — original positional-arg signature
//   - ChatMessage, ContentBlock, Tool types
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';
import { createAnthropicProvider } from './providers/anthropic.js';
import {
    registerProvider,
    getAllProviders,
    getPrimaryProvider,
    clearProviders,
    listProviders,
} from './providers/registry.js';
import type {
    ChatParams,
    ChatResponse,
    ProviderConfig,
} from './providers/types.js';

// Re-export types so existing imports keep working:
//   import { chat, type ChatMessage, type ContentBlock } from '../llm/client.js';
export type { ChatMessage, ContentBlock, Tool, ChatResponse, ChatParams, ProviderConfig } from './providers/types.js';

// Also re-export the old LLMResponse alias for any code that may reference it
export type { ChatResponse as LLMResponse } from './providers/types.js';

// ---------------------------------------------------------------------------
// Cumulative token tracking
// ---------------------------------------------------------------------------

let totalInputTokens = 0;
let totalOutputTokens = 0;

export function getTokenUsage(): { total_input: number; total_output: number } {
    return { total_input: totalInputTokens, total_output: totalOutputTokens };
}

/**
 * Return the context window size (in tokens) of the primary LLM provider.
 * Falls back to 200K if no provider is registered yet.
 */
export function getContextWindow(): number {
    try {
        return getPrimaryProvider().contextWindow;
    } catch {
        return 200_000;
    }
}

// ---------------------------------------------------------------------------
// Initialisation
// ---------------------------------------------------------------------------

let initialised = false;

/**
 * Initialise the LLM subsystem.
 *
 * Overload 1 (backward-compatible): `initLLM(apiKey: string, model: string)`
 * Overload 2 (new multi-provider):  `initLLM(configs: ProviderConfig[])`
 */
export function initLLM(apiKeyOrConfigs: string | ProviderConfig[], model?: string): void {
    // Reset state on re-init
    clearProviders();
    totalInputTokens = 0;
    totalOutputTokens = 0;

    if (typeof apiKeyOrConfigs === 'string') {
        // Backward-compatible: initLLM(apiKey, model)
        const apiKey = apiKeyOrConfigs;
        const modelId = model ?? 'claude-sonnet-4-20250514';
        const provider = createAnthropicProvider({
            name: 'anthropic',
            apiKey,
            model: modelId,
            maxRetries: 3,
            timeoutMs: 60_000,
        });
        registerProvider(provider);
        logger.info('llm', 'init', { model: modelId, providers: ['anthropic'] });
    } else {
        // New multi-provider init
        const configs = apiKeyOrConfigs;
        if (configs.length === 0) {
            throw new Error('initLLM: at least one provider config is required.');
        }
        for (const cfg of configs) {
            // Currently only anthropic is supported; extend here for others
            const provider = createAnthropicProvider(cfg);
            registerProvider(provider);
        }
        logger.info('llm', 'init', {
            providers: listProviders(),
            primary: configs[0].name,
        });
    }

    initialised = true;
}

// ---------------------------------------------------------------------------
// Ready check
// ---------------------------------------------------------------------------

export function isReady(): boolean {
    if (!initialised) return false;
    return getAllProviders().some((p) => p.isAvailable());
}

// ---------------------------------------------------------------------------
// Main chat function
// ---------------------------------------------------------------------------

/**
 * Send a chat request.
 *
 * Signature is backward-compatible with the old positional-arg form:
 *   `chat(messages, tools?, systemPrompt?)`
 *
 * Also accepts the new params-object form:
 *   `chat(params: ChatParams)`
 *
 * Tries the primary provider first, then falls back through remaining providers.
 */
export async function chat(
    messagesOrParams: ChatParams | import('./providers/types.js').ChatMessage[],
    tools?: import('./providers/types.js').Tool[],
    systemPrompt?: string,
): Promise<ChatResponse> {
    if (!initialised) {
        throw new Error('LLM client not initialised. Call initLLM() first.');
    }

    // Normalise to ChatParams
    let params: ChatParams;
    if (Array.isArray(messagesOrParams)) {
        // Backward-compatible positional args
        params = {
            messages: messagesOrParams,
            tools: tools ?? undefined,
            systemPrompt: systemPrompt ?? undefined,
        };
    } else {
        params = messagesOrParams;
    }

    const providers = getAllProviders();
    const errors: string[] = [];

    for (const provider of providers) {
        if (!provider.isAvailable()) {
            logger.warn('llm', 'provider_unavailable', { provider: provider.name });
            continue;
        }

        try {
            const response = await provider.chat(params);

            // Track cumulative tokens
            totalInputTokens += response.usage.input_tokens;
            totalOutputTokens += response.usage.output_tokens;

            logger.info('llm', 'chat_success', {
                provider: response.provider,
                model: response.model,
                cumulative_input: totalInputTokens,
                cumulative_output: totalOutputTokens,
            });

            return response;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`${provider.name}: ${msg}`);
            logger.error('llm', 'provider_failed', {
                provider: provider.name,
                error: msg,
            });
            // Continue to next provider (fallback)
        }
    }

    // All providers failed — return a graceful error response (matches old behavior)
    const allErrors = errors.join('; ');
    logger.error('llm', 'all_providers_failed', { errors: allErrors });

    return {
        content: [{ type: 'text', text: `Ошибка при обращении к LLM: ${allErrors}` }],
        usage: { input_tokens: 0, output_tokens: 0 },
        stop_reason: 'error',
        model: 'none',
        provider: 'none',
    };
}
