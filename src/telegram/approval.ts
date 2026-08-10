// ---------------------------------------------------------------------------
// Telegram approval — registers as an action in the interactive system.
// Sends inline keyboard for dangerous/unknown tool confirmations.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type { Bot } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { logger } from '../logger.js';
import {
    resolveApproval,
    setSendApprovalCallback,
    setDeleteApprovalMessageCallback,
    type ApprovalRequest,
} from '../skills/approval-engine.js';
import type { ApprovalDecision } from '../skills/approval-classifier.js';
import { registerAction, encodeCallbackData } from './interactive.js';
import { describeAction } from '../skills/approval-describe.js';

const COMP = 'tg-approval';

// ---------------------------------------------------------------------------
// Approval message builder
// ---------------------------------------------------------------------------

/**
 * Собирает вопрос, на который можно ответить, ничего не зная о внутренностях.
 * Ни имени инструмента, ни класса, ни JSON: только что произойдёт, с чем
 * именно и чем обернётся отказ.
 */
function buildApprovalMessage(request: ApprovalRequest): string {
    const action = describeAction(request.toolName, request.toolInput ?? {});

    // Короткий отпечаток запроса. Агент умеет нарисовать похожий диалог через
    // interactive_prompt, но этого значения он не знает: оно выводится из id
    // запроса, который модели не показывают. Диалог без метки — подделка.
    const mark = createHash('sha256')
        .update(request.id ?? `${request.toolName}:${request.userId}`)
        .digest('hex')
        .slice(0, 6);

    const lines = [
        `❓ ${action.title}?`,
        '',
        ...action.details,
        '',
        action.consequence,
        '',
        'Разрешить?',
        `· проверочный код #${mark}`,
    ];

    return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
}

// ---------------------------------------------------------------------------
// Init: register action + wire send callback
// ---------------------------------------------------------------------------

/**
 * Initialize the approval system as an interactive action.
 * Registers the "approve" action handler and wires the send callback.
 *
 * MUST be called during bot setup, BEFORE bot.start().
 */
export function initApprovalAction(bot: Bot): void {
    // Short decision codes to keep callback_data under 64 bytes
    const DECISION_MAP: Record<string, ApprovalDecision> = {
        'y': 'allow-once',
        'a': 'allow-always',
        'n': 'deny',
    };

    // ── Register action handler ──────────────────────────────────
    registerAction('approve', async (_userId, value, ctx) => {
        // value format: "<id>:<shortCode>" e.g. "a1b2c3d4:y"
        const colonIdx = value.indexOf(':');
        if (colonIdx === -1) {
            logger.warn(COMP, 'bad_value_format', { value });
            return;
        }

        const id = value.substring(0, colonIdx);
        const shortCode = value.substring(colonIdx + 1);
        const decision = DECISION_MAP[shortCode];

        if (!decision) {
            logger.warn(COMP, 'unknown_decision_code', { shortCode, value });
            return;
        }

        logger.info(COMP, 'button_clicked', { id, shortCode, decision });
        resolveApproval(id, decision);

        const statusText = decision === 'deny'
            ? '✗ Отказано — агент ничего не менял.'
            : decision === 'allow-always'
                ? '✓ Разрешено. Такие действия больше не спрашиваю.'
                : '✓ Разрешено.';

        await ctx.editMessage?.(statusText);
        await ctx.answerQuery?.(statusText);

        logger.info(COMP, 'resolved', { id, decision });
    });

    // ── Wire send callback into approval engine ──────────────────
    setSendApprovalCallback(async (userId: string, request: ApprovalRequest): Promise<number | undefined> => {
        const message = buildApprovalMessage(request);

        // Short codes: y=allow-once, a=allow-always, n=deny
        // Подписи полными словами: «Да / Всегда / Нет» рядом с описанием
        // действия читаются как ответ на другой вопрос.
        const keyboard = new InlineKeyboard()
            .text('✓ Разрешить', encodeCallbackData('approve', `${request.id}:y`))
            .text('✗ Отказать', encodeCallbackData('approve', `${request.id}:n`))
            .row()
            .text('Разрешать такое всегда, не спрашивать', encodeCallbackData('approve', `${request.id}:a`));

        logger.info(COMP, 'sending_buttons', {
            userId,
            id: request.id,
            tool: request.toolName,
            callbackY: encodeCallbackData('approve', `${request.id}:y`),
            callbackA: encodeCallbackData('approve', `${request.id}:a`),
            callbackN: encodeCallbackData('approve', `${request.id}:n`),
        });

        try {
            const sent = await bot.api.sendMessage(Number(userId), message, {
                reply_markup: keyboard,
            });
            logger.info(COMP, 'buttons_delivered', { userId, id: request.id, messageId: sent.message_id });
            return sent.message_id;
        } catch (err) {
            logger.error(COMP, 'send_failed', { error: String(err) });
            throw err;
        }
    });

    // ── Wire delete callback for timeout cleanup ─────────────────
    setDeleteApprovalMessageCallback(async (userId: string, messageId: number) => {
        try {
            await bot.api.editMessageText(
                Number(userId), messageId,
                '⏰ Ответа не было пять минут — на всякий случай ничего не менял. '
                + 'Если действие нужно, попроси меня ещё раз.',
            );
            logger.info(COMP, 'timeout_message_updated', { userId, messageId });
        } catch (err) {
            logger.warn(COMP, 'timeout_message_update_failed', { userId, messageId, error: String(err) });
        }
    });

    logger.info(COMP, 'action_registered');
}

// ---------------------------------------------------------------------------
// Backward compatibility
// ---------------------------------------------------------------------------

/** @deprecated Use initApprovalAction instead */
export const setupApprovalHandler = initApprovalAction;
/** @deprecated Use initApprovalAction instead */
export const registerApprovalHandlers = initApprovalAction;
