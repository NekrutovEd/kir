// ---------------------------------------------------------------------------
// Interactive Messages — universal action-based callback system.
// Replaces ad-hoc approval callbacks with a general-purpose framework.
// Ported from OpenClaw's InteractiveReply architecture.
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';

const COMP = 'interactive';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ButtonDef {
    label: string;
    value: string;
    style?: 'primary' | 'success' | 'danger';
}

export interface InteractiveBlock {
    type: 'text' | 'buttons';
    text?: string;
    buttons?: ButtonDef[];
}

export interface InteractivePayload {
    blocks: InteractiveBlock[];
}

/** Callback data format for Telegram (compact JSON, max 64 bytes). */
export interface CallbackData {
    /** Action name (e.g. "approve", "prompt", "undo"). */
    a: string;
    /** Value payload. */
    v: string;
}

export type ActionHandler = (
    userId: string,
    value: string,
    ctx: ActionContext,
) => Promise<void>;

export interface ActionContext {
    /**
     * Edit the original message text. Optionally replaces the inline keyboard —
     * used by /model and /effort so the buttons stay usable after a switch.
     */
    editMessage?: (text: string, keyboard?: unknown) => Promise<void>;
    /** Answer the callback query with a toast. */
    answerQuery?: (text?: string) => Promise<void>;
    /** The original message chat ID. */
    chatId?: number;
}

// ---------------------------------------------------------------------------
// Callback data store (for payloads exceeding 64 bytes)
// ---------------------------------------------------------------------------

const callbackStore = new Map<string, CallbackData>();
let storeCounter = 0;

/**
 * Encode callback data. If the JSON fits in 64 bytes, return directly.
 * Otherwise, store in memory and return a short reference.
 */
export function encodeCallbackData(action: string, value: string): string {
    const direct = JSON.stringify({ a: action, v: value });
    if (direct.length <= 64) {
        return direct;
    }

    // Store and return short reference
    const ref = `r${(++storeCounter).toString(36)}`;
    callbackStore.set(ref, { a: action, v: value });

    // Clean old entries (keep last 1000)
    if (callbackStore.size > 1000) {
        const keys = Array.from(callbackStore.keys());
        for (let i = 0; i < keys.length - 500; i++) {
            callbackStore.delete(keys[i]);
        }
    }

    return JSON.stringify({ a: action, r: ref });
}

/**
 * Decode callback data from Telegram callback_query.
 */
export function decodeCallbackData(raw: string): CallbackData | null {
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.a !== 'string') return null;

        // Check for stored reference
        if (parsed.r && typeof parsed.r === 'string') {
            const stored = callbackStore.get(parsed.r);
            if (stored) {
                callbackStore.delete(parsed.r); // one-time use
                return stored;
            }
            return null; // expired reference
        }

        if (typeof parsed.v !== 'string') return null;
        return { a: parsed.a, v: parsed.v };
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Action Registry
// ---------------------------------------------------------------------------

const actionRegistry = new Map<string, ActionHandler>();

/**
 * Register a handler for an action type.
 * All callback_query events with matching action will be routed here.
 */
export function registerAction(action: string, handler: ActionHandler): void {
    actionRegistry.set(action, handler);
    logger.info(COMP, 'action_registered', { action });
}

/**
 * Route a callback to the appropriate action handler.
 * Returns true if handled, false if no handler found.
 */
export async function resolveAction(
    action: string,
    userId: string,
    value: string,
    ctx: ActionContext,
): Promise<boolean> {
    const handler = actionRegistry.get(action);
    if (!handler) {
        logger.warn(COMP, 'no_handler', { action });
        return false;
    }

    try {
        await handler(userId, value, ctx);
        return true;
    } catch (err) {
        logger.error(COMP, 'handler_error', {
            action,
            error: String(err),
        });
        return false;
    }
}

/**
 * Check if an action is registered.
 */
export function hasAction(action: string): boolean {
    return actionRegistry.has(action);
}
