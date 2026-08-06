// ---------------------------------------------------------------------------
// Interactive Prompt — tool that sends buttons to user, waits for click.
// Allows the LLM agent to ask the user to choose from options.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';
import { registerAction, encodeCallbackData } from '../telegram/interactive.js';
import type { InteractivePayload, ButtonDef } from '../telegram/interactive.js';

const COMP = 'interactive-prompt';
const DEFAULT_TIMEOUT_MS = 120_000; // 2 minutes

// ---------------------------------------------------------------------------
// Pending prompts (waiting for user click)
// ---------------------------------------------------------------------------

interface PendingPrompt {
    resolve: (value: string) => void;
    expiresAt: number;
}

const pendingPrompts = new Map<string, PendingPrompt>();

// Cleanup expired prompts periodically
setInterval(() => {
    const now = Date.now();
    for (const [id, pending] of pendingPrompts) {
        if (now >= pending.expiresAt) {
            pending.resolve('__timeout__');
            pendingPrompts.delete(id);
        }
    }
}, 10_000);

// ---------------------------------------------------------------------------
// Action handler registration
// ---------------------------------------------------------------------------

let initialized = false;

export function initInteractivePrompt(): void {
    if (initialized) return;
    initialized = true;

    registerAction('prompt', async (_userId, value, ctx) => {
        // value format: "<promptId>:<selectedValue>"
        const colonIdx = value.indexOf(':');
        if (colonIdx === -1) return;

        const promptId = value.substring(0, colonIdx);
        const selectedValue = value.substring(colonIdx + 1);

        const pending = pendingPrompts.get(promptId);
        if (!pending) {
            await ctx.answerQuery?.('Промпт истёк.');
            return;
        }

        pendingPrompts.delete(promptId);
        pending.resolve(selectedValue);

        await ctx.editMessage?.(`✓ Выбрано: ${selectedValue}`);
        await ctx.answerQuery?.('Принято');

        logger.info(COMP, 'resolved', { promptId, selectedValue });
    });

    logger.info(COMP, 'initialized');
}

// ---------------------------------------------------------------------------
// Send callback (injected from outside to avoid circular deps)
// ---------------------------------------------------------------------------

type SendInteractiveCallback = (
    userId: string,
    text: string,
    payload: InteractivePayload,
) => Promise<void>;

let sendCallback: SendInteractiveCallback | null = null;

export function setSendInteractiveCallback(fn: SendInteractiveCallback): void {
    sendCallback = fn;
}

// ---------------------------------------------------------------------------
// Tool handler
// ---------------------------------------------------------------------------

/**
 * Execute the interactive_prompt tool.
 * Sends buttons to user, waits for click, returns selected value.
 */
export async function executeInteractivePrompt(params: {
    prompt_text: string;
    buttons: Array<{ label: string; value: string }>;
    timeout_seconds?: number;
    user_id: string;
}): Promise<string> {
    if (!sendCallback) {
        return JSON.stringify({ status: 'error', message: 'Interactive send callback not configured.' });
    }

    if (!params.buttons || params.buttons.length === 0) {
        return JSON.stringify({ status: 'error', message: 'Необходимо указать хотя бы одну кнопку.' });
    }

    const promptId = randomUUID().slice(0, 8);
    const timeoutMs = (params.timeout_seconds ?? 120) * 1000;

    // Build interactive payload
    const buttons: ButtonDef[] = params.buttons.map((b) => ({
        label: b.label,
        value: encodeCallbackData('prompt', `${promptId}:${b.value}`),
        // Note: value here is the raw callback_data string, not ButtonDef.value
    }));

    // For the interactive payload, we need the actual button values
    // but callback_data is what gets sent to Telegram
    const payload: InteractivePayload = {
        blocks: [
            { type: 'text', text: params.prompt_text },
            {
                type: 'buttons',
                buttons: params.buttons.map((b) => ({
                    label: b.label,
                    value: `${promptId}:${b.value}`,
                })),
            },
        ],
    };

    // Create pending promise
    const resultPromise = new Promise<string>((resolve) => {
        pendingPrompts.set(promptId, {
            resolve,
            expiresAt: Date.now() + timeoutMs,
        });
    });

    // Send to user
    try {
        await sendCallback(params.user_id, params.prompt_text, payload);
    } catch (err) {
        pendingPrompts.delete(promptId);
        return JSON.stringify({ status: 'error', message: `Не удалось отправить: ${String(err)}` });
    }

    logger.info(COMP, 'sent', {
        promptId,
        userId: params.user_id,
        buttons: params.buttons.length,
        timeoutMs,
    });

    // Wait for user response
    const selected = await resultPromise;

    if (selected === '__timeout__') {
        return JSON.stringify({ status: 'timeout', message: 'Пользователь не ответил вовремя.' });
    }

    return JSON.stringify({ status: 'ok', selected });
}
