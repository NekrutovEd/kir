// ---------------------------------------------------------------------------
// Outgoing files — агент отдаёт человеку то, что сам сделал.
//
// Файл, созданный инструментом `file` (записка, таблица, выжимка), до сих пор
// оставался лежать в workspace: агент мог только назвать путь и попросить
// забрать файл с сервера руками. Здесь он уходит человеку в чат.
//
// Отправка идёт строго тому, с кем агент разговаривает: получателя выбирает не
// модель, а привязка инструмента к userId хода. Своего канала наружу этот
// инструмент не открывает.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { logger } from '../logger.js';
import { resolveWorkspacePath } from '../workspace/paths.js';

const COMP = 'send-file';

/** Telegram не принимает от ботов документы тяжелее 50 МБ. */
const MAX_SEND_BYTES = 50 * 1024 * 1024;
/** Подпись к файлу в Telegram — до 1024 символов. */
const MAX_CAPTION_CHARS = 1024;

export type SendFileCallback = (
    userId: string,
    absPath: string,
    fileName: string,
    caption?: string,
) => Promise<void>;

let sendFile: SendFileCallback | null = null;

/** Вызывается на старте: связывает отправку с ботом (см. src/index.ts). */
export function setSendFileCallback(fn: SendFileCallback): void {
    sendFile = fn;
    logger.info(COMP, 'send_file_callback_set');
}

export interface SendResult {
    status: 'ok' | 'error';
    message: string;
    path?: string;
    size_bytes?: number;
}

/**
 * Отправить файл из workspace человеку, с которым идёт разговор.
 *
 * Ошибки объясняются по-человечески: этот текст агент пересказывает вслух,
 * а на том конце — не программист.
 */
export async function sendWorkspaceFile(
    userId: string,
    relPath: string,
    caption?: string,
): Promise<SendResult> {
    if (!sendFile) {
        return { status: 'error', message: 'Отправка файлов сейчас недоступна — канал связи не поднят.' };
    }
    if (!userId) {
        return { status: 'error', message: 'Некому отправлять: неизвестно, с кем идёт разговор.' };
    }
    if (!relPath) {
        return { status: 'error', message: 'Не указан путь файла.' };
    }

    const absPath = resolveWorkspacePath(relPath);
    if (!absPath) {
        return { status: 'error', message: 'Недопустимый путь: отправлять можно только файлы из workspace.' };
    }
    if (!existsSync(absPath)) {
        return { status: 'error', message: `Файла ${relPath} нет — проверь путь (посмотри список действием "list").` };
    }

    const stat = statSync(absPath);
    if (stat.isDirectory()) {
        return { status: 'error', message: `${relPath} — это папка, а не файл. Отправлять можно по одному файлу.` };
    }
    if (stat.size === 0) {
        return { status: 'error', message: `Файл ${relPath} пустой — сначала запиши в него содержимое.` };
    }
    if (stat.size > MAX_SEND_BYTES) {
        return {
            status: 'error',
            message: `Файл ${relPath} весит ${(stat.size / 1024 / 1024).toFixed(1)} МБ — Telegram не даёт ботам `
                + 'отправлять больше 50 МБ. Раздели его на части.',
        };
    }

    const fileName = basename(absPath);
    const trimmedCaption = caption?.trim()
        ? caption.trim().slice(0, MAX_CAPTION_CHARS)
        : undefined;

    try {
        await sendFile(userId, absPath, fileName, trimmedCaption);
        logger.info(COMP, 'file_sent', { userId, path: relPath, sizeBytes: stat.size });
        return {
            status: 'ok',
            path: relPath,
            size_bytes: stat.size,
            message: `Файл ${fileName} отправлен. Человек уже видит его в чате — не пересказывай содержимое целиком.`,
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'send_failed', { userId, path: relPath, error: message });
        return { status: 'error', message: `Отправить не получилось: ${message}` };
    }
}
