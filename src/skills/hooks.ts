// ---------------------------------------------------------------------------
// Skill Hooks — intercept tool calls and messages at key points
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';

const COMP = 'skill-hooks';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HookPhase = 'before_tool_call' | 'after_tool_call' | 'on_message' | 'on_agent_reply';

export interface HookContext {
    userId: string;
    toolName?: string;
    toolInput?: Record<string, unknown>;
    toolResult?: string;
    messageText?: string;
    agentReply?: string;
}

export type HookHandler = (ctx: HookContext) => Promise<HookContext | null>;

// ---------------------------------------------------------------------------
// Storage — Map<phase, Map<name, handler>>
// ---------------------------------------------------------------------------

const hooks = new Map<HookPhase, Map<string, HookHandler>>();

function ensurePhase(phase: HookPhase): Map<string, HookHandler> {
    let phaseMap = hooks.get(phase);
    if (!phaseMap) {
        phaseMap = new Map();
        hooks.set(phase, phaseMap);
    }
    return phaseMap;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Register a hook handler for a given phase.
 */
export function registerHook(phase: HookPhase, name: string, handler: HookHandler): void {
    const phaseMap = ensurePhase(phase);
    phaseMap.set(name, handler);
    logger.info(COMP, 'hook_registered', { phase, name });
}

/**
 * Remove a previously registered hook.
 */
export function removeHook(phase: HookPhase, name: string): void {
    const phaseMap = hooks.get(phase);
    if (phaseMap) {
        phaseMap.delete(name);
        logger.info(COMP, 'hook_removed', { phase, name });
    }
}

/**
 * List all registered hooks, optionally filtered by phase.
 */
export function listHooks(phase?: HookPhase): Array<{ phase: HookPhase; name: string }> {
    const result: Array<{ phase: HookPhase; name: string }> = [];

    if (phase) {
        const phaseMap = hooks.get(phase);
        if (phaseMap) {
            for (const name of phaseMap.keys()) {
                result.push({ phase, name });
            }
        }
    } else {
        for (const [p, phaseMap] of hooks) {
            for (const name of phaseMap.keys()) {
                result.push({ phase: p, name });
            }
        }
    }

    return result;
}

/**
 * Run all hooks for a phase in registration order.
 * Returns the final context after all hooks ran, or null if any hook blocked.
 */
export async function runHooks(phase: HookPhase, ctx: HookContext): Promise<HookContext | null> {
    const phaseMap = hooks.get(phase);
    if (!phaseMap || phaseMap.size === 0) {
        return ctx;
    }

    let current: HookContext = { ...ctx };

    for (const [name, handler] of phaseMap) {
        logger.debug(COMP, 'hook_executing', { phase, name });

        try {
            const result = await handler(current);

            if (result === null) {
                logger.info(COMP, 'hook_blocked', { phase, name });
                return null;
            }

            current = result;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.error(COMP, 'hook_error', { phase, name, error: message });
            // Continue with the current context on error
        }
    }

    return current;
}

/**
 * Clear all hooks. Useful for testing.
 */
export function clearHooks(): void {
    hooks.clear();
}
