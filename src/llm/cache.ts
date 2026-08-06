// ---------------------------------------------------------------------------
// Prompt caching — split system prompt into stable/dynamic parts for
// Anthropic cache_control support.
// ---------------------------------------------------------------------------

export const SYSTEM_PROMPT_CACHE_BOUNDARY = '\n<!-- KIR_CACHE_BOUNDARY -->\n';

export interface CachedSystemPrompt {
    stablePrefix: string;
    dynamicSuffix: string;
}

export function splitAtBoundary(systemPrompt: string): CachedSystemPrompt {
    const idx = systemPrompt.indexOf(SYSTEM_PROMPT_CACHE_BOUNDARY);
    if (idx === -1) {
        return { stablePrefix: systemPrompt, dynamicSuffix: '' };
    }
    return {
        stablePrefix: systemPrompt.substring(0, idx),
        dynamicSuffix: systemPrompt.substring(idx + SYSTEM_PROMPT_CACHE_BOUNDARY.length),
    };
}
