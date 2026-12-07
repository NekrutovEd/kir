import { Bot } from 'grammy';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import { retryTransientFileCalls } from './retry.js';
import {
    handleMessage,
    handleHelp,
    handleStatus,
    handleTasks,
    handleExport,
    handleDelete,
    handleConfig,
    handleApprovals,
    handleSessions,
    handleSession,
    handleSessionDelete,
    handleEvolution,
    handleDocument,
    handlePhoto,
    handleVoice,
    handleUnsupportedMedia,
} from './handlers.js';
import { initApprovalAction } from './approval.js';
import { handleModel, handleEffort, initSettingsActions } from './settings.js';
import { decodeCallbackData, resolveAction } from './interactive.js';
import type { ActionContext } from './interactive.js';
import type { InlineKeyboard } from 'grammy';

// ── Bot creation ───────────────────────────────────────────────────────────

/**
 * Create and configure the grammY Bot instance.
 *
 * - Security middleware: only allows messages from config.telegram.allowedUserId
 * - Error handler: catches ALL errors, logs them, sends a Russian error message
 * - Registers command and text message handlers
 */
export function createBot(config: Config): Bot {
    const bot = new Bot(config.telegram.botToken);
    // Telegram иногда отвечает 504 на файлы — пережидаем, а не теряем файл.
    bot.api.config.use(retryTransientFileCalls());
    const allowedUserId = Number(config.telegram.allowedUserId);

    // ── Security middleware ────────────────────────────────────────────
    // Silently ignore messages from unauthorized users, log the attempt.
    bot.use(async (ctx, next) => {
        const userId = ctx.from?.id;
        if (userId !== allowedUserId) {
            logger.warn('telegram', 'unauthorized_access', {
                userId: String(userId ?? 'unknown'),
                username: ctx.from?.username ?? 'unknown',
                allowedUserId: String(allowedUserId),
            });
            return; // silently drop
        }
        await next();
    });

    // ── Error handler middleware ───────────────────────────────────────
    // Wraps every handler — catches errors, logs them, sends a user-friendly
    // Russian message.  NEVER crashes the bot.
    bot.use(async (ctx, next) => {
        try {
            await next();
        } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            const stack = err instanceof Error ? err.stack : undefined;

            logger.error('telegram', 'handler_error', {
                error: errorMsg,
                stack,
                updateType: ctx.update ? Object.keys(ctx.update).join(',') : 'unknown',
            });

            // Best-effort error reply — don't throw if this also fails
            try {
                await ctx.reply(
                    'Произошла внутренняя ошибка. Попробуй ещё раз или напиши позже.',
                );
            } catch (replyErr) {
                logger.error('telegram', 'error_reply_failed', {
                    error: replyErr instanceof Error ? replyErr.message : String(replyErr),
                });
            }
        }
    });

    // ── Unified callback query handler (action-based) ──────────────
    // Routes all inline button clicks through the interactive action registry.
    // Must be registered BEFORE command/message handlers.
    bot.on('callback_query:data', async (ctx) => {
        const raw = ctx.callbackQuery.data;

        logger.info('telegram', 'callback_query_received', { raw, fromId: ctx.from.id });

        const callback = decodeCallbackData(raw);

        if (!callback) {
            logger.warn('telegram', 'callback_decode_failed', { raw });
            return;
        }

        logger.info('telegram', 'callback_decoded', { action: callback.a, value: callback.v });

        const userId = String(ctx.from.id);
        const actionCtx: ActionContext = {
            editMessage: async (text: string, keyboard?: unknown) => {
                try {
                    await ctx.editMessageText(
                        text,
                        keyboard ? { reply_markup: keyboard as InlineKeyboard } : undefined,
                    );
                } catch (err) {
                    logger.warn('telegram', 'edit_message_failed', { error: String(err) });
                }
            },
            answerQuery: async (text?: string) => {
                try { await ctx.answerCallbackQuery({ text }); } catch (err) {
                    logger.warn('telegram', 'answer_query_failed', { error: String(err) });
                }
            },
            chatId: ctx.chat?.id,
        };

        const handled = await resolveAction(callback.a, userId, callback.v, actionCtx);
        if (!handled) {
            await ctx.answerCallbackQuery({ text: 'Действие не найдено.' });
        }
    });

    // ── Register approval action handler ──────────────────────────
    initApprovalAction(bot);

    // ── Register /model and /effort button handlers ───────────────
    initSettingsActions();

    // ── Command handlers ──────────────────────────────────────────────
    bot.command('help', handleHelp);
    bot.command('start', handleHelp); // /start shows help too
    bot.command('status', handleStatus);
    bot.command('tasks', handleTasks);
    bot.command('export', handleExport);
    bot.command('delete', handleDelete);
    bot.command('config', handleConfig);
    bot.command('approvals', handleApprovals);
    bot.command('sessions', handleSessions);
    bot.command('session', handleSession);
    bot.command('session_delete', handleSessionDelete);
    bot.command('approvals', handleApprovals);
    bot.command('evolution', handleEvolution);
    bot.command('model', handleModel);
    bot.command('effort', handleEffort);

    // ── Text message handler ──────────────────────────────────────────
    bot.on('message:text', (ctx) => handleMessage(ctx, config.telegram.botToken));

    // ── File / media handlers ─────────────────────────────────────────
    bot.on('message:document', (ctx) => handleDocument(ctx, config.telegram.botToken));
    bot.on('message:photo', (ctx) => handlePhoto(ctx, config.telegram.botToken));
    bot.on('message:voice', (ctx) => handleVoice(ctx, config.telegram.botToken));
    // Видео и музыку модель на вход не принимает, голос уже разбирается через STT.
    bot.on(
        ['message:audio', 'message:video', 'message:video_note'],
        handleUnsupportedMedia,
    );

    // ── Top-level error boundary ──────────────────────────────────────
    // This catches errors that escape the middleware chain (e.g. in grammY internals).
    bot.catch((err) => {
        logger.error('telegram', 'bot_catch', {
            error: err.message ?? String(err),
            stack: err.stack,
        });
    });

    logger.info('telegram', 'bot_created', {
        allowedUserId: String(allowedUserId),
    });

    return bot;
}

// ── Bot lifecycle ──────────────────────────────────────────────────────────

/**
 * Start the bot in long-polling mode.
 * Registers graceful shutdown handlers for SIGINT and SIGTERM.
 */
export async function startBot(bot: Bot): Promise<void> {
    let stopped = false;

    const stop = () => {
        if (stopped) return;
        stopped = true;
        logger.info('telegram', 'bot_stopping');
        bot.stop();
    };

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    logger.info('telegram', 'bot_starting', { mode: 'long-polling' });

    await bot.start({
        onStart: () => {
            logger.info('telegram', 'bot_started', { mode: 'long-polling' });
        },
    });
}
