/**
 * Rich-сообщения Telegram (Bot API: sendRichMessage, rich_message.markdown).
 *
 * Rich Markdown — это Markdown как на GitHub: таблицы, заголовки, списки,
 * чекбоксы, цитаты, блоки кода, сворачиваемые <details>, формулы, сноски.
 * Модель пишет такой Markdown сама, поэтому её ответ уходит как есть, без
 * переделки под старый parse_mode 'Markdown'.
 *
 * Если Telegram отказал (ошибка разбора, превышен предел, метод недоступен),
 * вызывающий код отправляет текст старым путём — см. sender.ts и handlers.ts.
 */

import { GrammyError, HttpError, type Api, type RawApi } from 'grammy';
import { logger } from '../logger.js';

/** Предел Telegram — 32768 символов; берём с запасом. */
const RICH_MAX_CHARS = 30_000;
/**
 * Предел Telegram — 500 блоков (абзацы, пункты списков, строки таблиц).
 * Считаем непустые строки: так выходит не меньше числа блоков.
 */
const RICH_MAX_LINES = 400;

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 1000;

/** Метод не поддерживается сервером Bot API — больше не пытаемся до перезапуска. */
let richUnsupported = false;

const FENCE_RE = /^\s{0,3}(```|~~~)/;

/** Привести текст модели к виду, который безопасно отдать в rich_message.markdown. */
export function prepareRichMarkdown(text: string): string {
    let result = text.replace(/\r\n/g, '\n').trim();
    // Незакрытый блок кода съел бы весь остаток сообщения — закрываем.
    const fences = result.split('\n').filter((l) => FENCE_RE.test(l)).length;
    if (fences % 2 !== 0) result += '\n```';
    return result;
}

const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** Начинается ли абзац с шапки Markdown-таблицы (строка ячеек + |---|). */
function isTableStart(lines: string[]): boolean {
    return lines.length >= 2 && TABLE_ROW_RE.test(lines[0]) && TABLE_SEPARATOR_RE.test(lines[1]);
}

/**
 * Есть ли в тексте структура, которую нельзя рвать на несколько сообщений:
 * таблица, заголовок, блок кода, сворачиваемый блок, формула, сноска.
 */
export function hasRichStructure(text: string): boolean {
    const lines = text.split('\n');
    return (
        lines.some((_, i) => isTableStart(lines.slice(i, i + 2)))
        || /^#{1,6}\s+\S/m.test(text)
        || /^\s{0,3}(```|~~~)/m.test(text)
        || /<details[\s>]/i.test(text)
        || /^\s*\$\$/m.test(text)
        || /^\[\^[^\]]+\]:/m.test(text)
    );
}

/**
 * Разбить длинный текст на части в пределах rich-сообщения. Режем только по
 * пустым строкам вне блоков кода, чтобы не разорвать таблицу или код.
 */
export function splitRichMarkdown(text: string): string[] {
    const lines = text.split('\n');
    const nonEmpty = lines.filter((l) => l.trim()).length;
    if (text.length <= RICH_MAX_CHARS && nonEmpty <= RICH_MAX_LINES) return [text];

    // Абзацы: границы — пустые строки вне блоков кода.
    const paras: string[] = [];
    let current: string[] = [];
    let inFence = false;
    for (const line of lines) {
        if (FENCE_RE.test(line)) inFence = !inFence;
        if (!inFence && line.trim() === '') {
            if (current.length) paras.push(current.join('\n'));
            current = [];
        } else {
            current.push(line);
        }
    }
    if (current.length) paras.push(current.join('\n'));

    const chunks: string[] = [];
    let buf = '';
    let bufLines = 0;
    const flush = () => {
        if (buf) chunks.push(buf);
        buf = '';
        bufLines = 0;
    };
    for (const para of paras) {
        const paraLines = para.split('\n').filter((l) => l.trim()).length;
        if (para.length > RICH_MAX_CHARS || paraLines > RICH_MAX_LINES) {
            // Один огромный абзац — режем по строкам. У таблицы шапка
            // повторяется в каждой части, иначе продолжение не будет таблицей.
            const rows = para.split('\n');
            const header = isTableStart(rows) ? `${rows[0]}\n${rows[1]}` : '';
            if (buf) buf += '\n';
            rows.forEach((line, i) => {
                if (buf && (buf.length + 1 + line.length > RICH_MAX_CHARS || bufLines + 1 > RICH_MAX_LINES)) {
                    flush();
                    if (header && i > 1) {
                        buf = header;
                        bufLines = 2;
                    }
                }
                buf = buf ? `${buf}\n${line}` : line.slice(0, RICH_MAX_CHARS);
                bufLines++;
            });
            continue;
        }
        if (buf && (buf.length + 2 + para.length > RICH_MAX_CHARS || bufLines + paraLines > RICH_MAX_LINES)) {
            flush();
        }
        buf = buf ? `${buf}\n\n${para}` : para;
        bufLines += paraLines;
    }
    flush();
    return chunks.map(prepareRichMarkdown);
}

type RichOther = Omit<Parameters<RawApi['sendRichMessage']>[0], 'chat_id' | 'rich_message'>;

/**
 * Отправить текст как rich-сообщение (один кусок, без разбиения).
 * Возвращает false, если rich-отправка недоступна или Telegram отказал, —
 * тогда вызывающий шлёт текст старым путём. Сетевые сбои и 429 повторяем здесь
 * же, чтобы ответ не терял оформление из-за одного сбоя.
 */
export async function trySendRich(
    api: Api,
    chatId: string | number,
    markdown: string,
    other?: RichOther,
): Promise<boolean> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !richUnsupported; attempt++) {
        try {
            await api.sendRichMessage(chatId, { markdown }, other);
            logger.debug('telegram', 'chunk_sent', { chatId: String(chatId), length: markdown.length, mode: 'rich' });
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // 404 — сервер Bot API не знает метода (старый локальный сервер).
            // Дальше не пытаемся, чтобы не тратить запрос на каждое сообщение.
            if (err instanceof GrammyError && err.error_code === 404) {
                richUnsupported = true;
                logger.warn('telegram', 'rich_unsupported', { error: message });
                return false;
            }
            const transient = err instanceof HttpError
                || (err instanceof GrammyError && (err.error_code === 429 || err.error_code >= 500));
            if (transient && attempt < MAX_ATTEMPTS) {
                const retryAfter = err instanceof GrammyError ? err.parameters.retry_after : undefined;
                const delay = retryAfter ? retryAfter * 1000 : BASE_DELAY_MS * 2 ** (attempt - 1);
                logger.warn('telegram', 'rich_send_retry', { chatId: String(chatId), attempt, delay, error: message });
                await new Promise((r) => setTimeout(r, delay));
                continue;
            }
            logger.warn('telegram', 'rich_send_failed', { chatId: String(chatId), length: markdown.length, error: message });
            return false;
        }
    }
    return false;
}
