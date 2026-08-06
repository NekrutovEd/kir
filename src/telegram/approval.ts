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

const COMP = 'tg-approval';

// ---------------------------------------------------------------------------
// Russian labels for tool descriptions
// ---------------------------------------------------------------------------

const TOOL_LABELS: Record<string, string> = {
    'calendar:delete': 'Удаление события из календаря',
    'tasks:delete': 'Удаление задачи',
    'deferred_task:cancel': 'Отмена отложенной задачи',
    'session:kill': 'Остановка суб-агента',
};

// ---------------------------------------------------------------------------
// Approval message builder
// ---------------------------------------------------------------------------

function buildApprovalMessage(request: ApprovalRequest): string {
    const label = TOOL_LABELS[request.toolName] ?? `Выполнение инструмента «${request.toolName}»`;
    const paramsPreview = JSON.stringify(request.toolInput).slice(0, 200);

    // Короткий отпечаток запроса. Агент умеет нарисовать похожий диалог через
    // interactive_prompt, но этого значения он не знает: оно выводится из id
    // запроса, который модели не показывают. Диалог без метки — подделка.
    const mark = createHash('sha256')
        .update(request.id ?? `${request.toolName}:${request.userId}`)
        .digest('hex')
        .slice(0, 6);

    return [
        `⚠️ Требуется подтверждение · #${mark}`,
        ``,
        `Действие: ${label}`,
        `Класс: ${request.approvalClass}`,
        `Параметры: ${paramsPreview}`,
    ].join('\n');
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
            ? '✗ Отклонено.'
            : decision === 'allow-always'
                ? '✓ Подтверждено (всегда).'
                : '✓ Подтверждено.';

        await ctx.editMessage?.(statusText);
        await ctx.answerQuery?.(statusText);

        logger.info(COMP, 'resolved', { id, decision });
    });

    // ── Wire send callback into approval engine ──────────────────
    setSendApprovalCallback(async (userId: string, request: ApprovalRequest): Promise<number | undefined> => {
        const message = buildApprovalMessage(request);

        // Short codes: y=allow-once, a=allow-always, n=deny
        const keyboard = new InlineKeyboard()
            .text('Да ✓', encodeCallbackData('approve', `${request.id}:y`))
            .text('Всегда ✓', encodeCallbackData('approve', `${request.id}:a`))
            .text('Нет ✗', encodeCallbackData('approve', `${request.id}:n`));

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
            await bot.api.editMessageText(Number(userId), messageId, '⏰ Подтверждение истекло.');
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
