// ---------------------------------------------------------------------------
// Cache Warmer — sends minimal ping requests to keep prompt cache alive.
//
// After each real message, schedules up to MAX_PINGS pings at PING_INTERVAL_MS
// intervals. Any real message resets the timer. Pings reuse the last
// system prompt + tools so the Anthropic cache prefix stays warm.
// ---------------------------------------------------------------------------

import { chat } from './client.js';
import type { ChatParams, Tool } from './providers/types.js';
import { logger } from '../logger.js';

const COMP = 'cache-warmer';
const PING_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
const MAX_PINGS = 5;

// State per user (single-user system, but keyed for safety)
const state = new Map<string, {
    timer: ReturnType<typeof setTimeout> | null;
    pingsRemaining: number;
    systemPrompt: string;
    tools: Tool[];
}>();

/**
 * Called after every real LLM request. Resets the ping countdown.
 */
export function touchCacheWarmer(userId: string, systemPrompt: string, tools: Tool[]): void {
    const existing = state.get(userId);

    // Clear any pending timer
    if (existing?.timer) {
        clearTimeout(existing.timer);
    }

    // (Re)start countdown
    const entry = {
        timer: null as ReturnType<typeof setTimeout> | null,
        pingsRemaining: MAX_PINGS,
        systemPrompt,
        tools,
    };

    entry.timer = setTimeout(() => doPing(userId), PING_INTERVAL_MS);
    state.set(userId, entry);
}

/**
 * Stop the warmer entirely (e.g. on shutdown).
 */
export function stopCacheWarmer(): void {
    for (const [, entry] of state) {
        if (entry.timer) clearTimeout(entry.timer);
    }
    state.clear();
}

// ---------------------------------------------------------------------------
// Internal ping logic
// ---------------------------------------------------------------------------

async function doPing(userId: string): Promise<void> {
    const entry = state.get(userId);
    if (!entry || entry.pingsRemaining <= 0) {
        // Done — clean up
        if (entry) state.delete(userId);
        return;
    }

    entry.pingsRemaining--;

    try {
        // Minimal request that matches the cached prefix.
        // max_tokens: 1 keeps output cost near zero.
        const params: ChatParams = {
            messages: [{ role: 'user', content: '.' }],
            tools: entry.tools,
            systemPrompt: entry.systemPrompt,
            maxTokens: 1,
        };

        await chat(params);

        logger.debug(COMP, 'ping_sent', {
            userId,
            remaining: entry.pingsRemaining,
        });
    } catch (err) {
        logger.warn(COMP, 'ping_failed', {
            userId,
            error: (err as Error).message,
        });
    }

    // Schedule next ping if any remain
    if (entry.pingsRemaining > 0) {
        entry.timer = setTimeout(() => doPing(userId), PING_INTERVAL_MS);
    } else {
        entry.timer = null;
        state.delete(userId);
        logger.debug(COMP, 'warmup_complete', { userId });
    }
}
