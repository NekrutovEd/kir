import { type Bot, InlineKeyboard, InputFile } from 'grammy';
import { logger } from '../logger.js';
import { formatForTelegram, stripMarkdown } from './format.js';
import { prepareRichMarkdown, splitRichMarkdown, trySendRich } from './rich.js';
import type { InteractivePayload } from './interactive.js';
import { encodeCallbackData } from './interactive.js';

const TELEGRAM_MAX_LENGTH = 4096;
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

// ── Message splitting ──────────────────────────────────────────────────────

/**
 * Split a long message into chunks that fit Telegram's 4096-char limit.
 * Prefers splitting at newline boundaries, then spaces, then hard cuts.
 */
function splitMessage(text: string, maxLen: number = TELEGRAM_MAX_LENGTH): string[] {
    if (text.length <= maxLen) return [text];

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > 0) {
        if (remaining.length <= maxLen) {
            chunks.push(remaining);
            break;
        }

        // Try to split at a newline near the limit
        let splitIdx = remaining.lastIndexOf('\n', maxLen);
        if (splitIdx < maxLen * 0.5) {
            // No good newline break — split at a space
            splitIdx = remaining.lastIndexOf(' ', maxLen);
        }
        if (splitIdx < maxLen * 0.3) {
            // No good break point at all — hard cut
            splitIdx = maxLen;
        }

        chunks.push(remaining.slice(0, splitIdx));
        remaining = remaining.slice(splitIdx).trimStart();
    }

    return chunks;
}

// ── Network retry helper ───────────────────────────────────────────────────

function isNetworkError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
        msg.includes('econnreset') ||
        msg.includes('etimedout') ||
        msg.includes('enotfound') ||
        msg.includes('network') ||
        msg.includes('socket hang up') ||
        msg.includes('429') ||
        msg.includes('too many requests') ||
        msg.includes('502') ||
        msg.includes('503') ||
        msg.includes('504')
    );
}

function isMarkdownError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
        msg.includes("can't parse entities") ||
        msg.includes('bad request') && msg.includes('parse') ||
        msg.includes('unsupported start tag')
    );
}

async function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Send a single chunk ────────────────────────────────────────────────────

async function sendChunk(
    bot: Bot,
    chatId: string | number,
    text: string,
): Promise<void> {
    // Attempt 1: formatted Markdown
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const formatted = formatForTelegram(text);
            await bot.api.sendMessage(chatId, formatted, { parse_mode: 'Markdown' });
            logger.debug('telegram', 'chunk_sent', {
                chatId: String(chatId),
                length: formatted.length,
                mode: 'Markdown',
            });
            return;
        } catch (err) {
            // If it's a Markdown parse error, fall through to plain text
            if (isMarkdownError(err)) {
                logger.warn('telegram', 'markdown_parse_failed', {
                    chatId: String(chatId),
                    error: err instanceof Error ? err.message : String(err),
                });
                break; // exit retry loop, try plain text
            }

            // Network error — retry with backoff
            if (isNetworkError(err) && attempt < MAX_RETRIES) {
                const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
                logger.warn('telegram', 'send_retry', {
                    chatId: String(chatId),
                    attempt,
                    delay,
                    error: err instanceof Error ? err.message : String(err),
                });
                await sleep(delay);
                continue;
            }

            // Non-recoverable error on last attempt with Markdown — try plain text
            if (attempt === MAX_RETRIES) {
                logger.error('telegram', 'markdown_send_exhausted', {
                    chatId: String(chatId),
                    error: err instanceof Error ? err.message : String(err),
                });
                break;
            }
        }
    }

    // Attempt 2: plain text fallback (strip all Markdown)
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const plain = stripMarkdown(text);
            await bot.api.sendMessage(chatId, plain);
            logger.debug('telegram', 'chunk_sent', {
                chatId: String(chatId),
                length: plain.length,
                mode: 'plain',
            });
            return;
        } catch (err) {
            if (isNetworkError(err) && attempt < MAX_RETRIES) {
                const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
                logger.warn('telegram', 'plain_send_retry', {
                    chatId: String(chatId),
                    attempt,
                    delay,
                    error: err instanceof Error ? err.message : String(err),
                });
                await sleep(delay);
                continue;
            }

            // Final failure
            logger.error('telegram', 'send_failed', {
                chatId: String(chatId),
                attempt,
                error: err instanceof Error ? err.message : String(err),
            });

            if (attempt === MAX_RETRIES) {
                // We truly cannot deliver this message
                throw err;
            }
        }
    }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Send a (potentially long) text message to a Telegram chat.
 *
 * - Sends as a rich message first (GitHub-style Markdown: tables, headings,
 *   lists, quotes, details…), split only past the rich-message limits
 * - If Telegram rejects the rich message: splits at 4096 chars and tries
 *   legacy Markdown, then plain text
 * - Retries network errors with exponential backoff (3 attempts)
 * - Logs all sends and errors
 */
export async function sendMessage(
    bot: Bot,
    chatId: string | number,
    text: string,
): Promise<void> {
    if (!text || text.trim().length === 0) {
        logger.warn('telegram', 'send_empty_message', { chatId: String(chatId) });
        return;
    }

    const richParts = splitRichMarkdown(prepareRichMarkdown(text));
    logger.info('telegram', 'send_message', {
        chatId: String(chatId),
        totalLength: text.length,
        chunks: richParts.length,
    });

    for (const part of richParts) {
        if (await trySendRich(bot.api, chatId, part)) continue;
        await sendLegacy(bot, chatId, part);
    }
}

/** Старый путь: куски по 4096 символов, legacy Markdown, затем простой текст. */
async function sendLegacy(bot: Bot, chatId: string | number, text: string): Promise<void> {
    for (const chunk of splitMessage(text)) {
        try {
            await sendChunk(bot, chatId, chunk);
        } catch (err) {
            logger.error('telegram', 'send_message_failed', {
                chatId: String(chatId),
                chunkLength: chunk.length,
                error: err instanceof Error ? err.message : String(err),
            });
            // Don't rethrow — we log the error but don't crash the caller.
            // Remaining chunks are still attempted.
        }
    }
}

/**
 * Send a file from disk as a Telegram document.
 *
 * Ошибку не глотаем, в отличие от sendMessage: агент должен узнать, что файл
 * не дошёл, — иначе он скажет человеку «отправил», а в чате пусто.
 */
export async function sendDocument(
    bot: Bot,
    chatId: string | number,
    absPath: string,
    fileName: string,
    caption?: string,
): Promise<void> {
    logger.info('telegram', 'send_document', { chatId: String(chatId), fileName });
    await bot.api.sendDocument(chatId, new InputFile(absPath, fileName), caption ? { caption } : undefined);
}

/**
 * Send an interactive message with inline buttons.
 * Builds InlineKeyboard from the InteractivePayload blocks.
 */
export async function sendInteractiveMessage(
    bot: Bot,
    chatId: string | number,
    text: string,
    payload?: InteractivePayload,
): Promise<void> {
    if (!payload || payload.blocks.length === 0) {
        return sendMessage(bot, chatId, text);
    }

    // Extract text from blocks (use provided text as fallback)
    let displayText = text;
    for (const block of payload.blocks) {
        if (block.type === 'text' && block.text) {
            displayText = block.text;
        }
    }

    // Build keyboard from button blocks
    let keyboard: InlineKeyboard | undefined;
    for (const block of payload.blocks) {
        if (block.type === 'buttons' && block.buttons) {
            keyboard = new InlineKeyboard();
            for (const btn of block.buttons) {
                // btn.value is already the action-encoded callback data for prompt-type
                // For generic use, encode as a "button" action
                const callbackData = btn.value.startsWith('{')
                    ? btn.value // Already encoded JSON
                    : encodeCallbackData('button', btn.value);

                // Add style prefix for visual distinction
                const stylePrefix = btn.style === 'danger' ? '✗ '
                    : btn.style === 'success' ? '✓ '
                    : '';

                keyboard.text(`${stylePrefix}${btn.label}`, callbackData);
            }
        }
    }

    const rich = prepareRichMarkdown(displayText);
    if (rich.length > 0 && await trySendRich(bot.api, chatId, rich, keyboard ? { reply_markup: keyboard } : undefined)) {
        return;
    }

    try {
        const formatted = formatForTelegram(displayText);
        await bot.api.sendMessage(chatId, formatted, {
            parse_mode: 'Markdown',
            ...(keyboard ? { reply_markup: keyboard } : {}),
        });
    } catch {
        // Fallback to plain text
        try {
            const plain = stripMarkdown(displayText);
            await bot.api.sendMessage(chatId, plain, {
                ...(keyboard ? { reply_markup: keyboard } : {}),
            });
        } catch (err) {
            logger.error('telegram', 'interactive_send_failed', {
                chatId: String(chatId),
                error: String(err),
            });
        }
    }
}

/**
 * Exposed for use in handlers that already have the chunk.
 */
export { splitMessage };
