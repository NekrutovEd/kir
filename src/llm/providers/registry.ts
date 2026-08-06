// ---------------------------------------------------------------------------
// Provider Registry — register, retrieve, and list LLM providers
// ---------------------------------------------------------------------------

import type { LLMProvider } from './types.js';

const providers = new Map<string, LLMProvider>();
let primaryName: string | null = null;

/**
 * Register a provider. The first provider registered becomes the primary.
 */
export function registerProvider(provider: LLMProvider): void {
    providers.set(provider.name, provider);
    if (primaryName === null) {
        primaryName = provider.name;
    }
}

/**
 * Get a provider by name.
 * Throws if not found.
 */
export function getProvider(name: string): LLMProvider {
    const provider = providers.get(name);
    if (!provider) {
        throw new Error(`LLM provider "${name}" not found. Registered: ${listProviders().join(', ')}`);
    }
    return provider;
}

/**
 * Get the primary (first-registered) provider.
 * Throws if no providers are registered.
 */
export function getPrimaryProvider(): LLMProvider {
    if (primaryName === null) {
        throw new Error('No LLM providers registered.');
    }
    return getProvider(primaryName);
}

/**
 * List all registered provider names in registration order.
 */
export function listProviders(): string[] {
    return Array.from(providers.keys());
}

/**
 * Get all registered providers in order (primary first, then fallbacks).
 */
export function getAllProviders(): LLMProvider[] {
    return Array.from(providers.values());
}

/**
 * Clear all providers (useful for reinitialisation).
 */
export function clearProviders(): void {
    providers.clear();
    primaryName = null;
}
