// ---------------------------------------------------------------------------
// Telegram file intake — download what the user sent into workspace/inbox.
//
// Здесь только доставка: скачать, положить в inbox под безопасным именем и
// описать файл вложением. Что с ним делать дальше — картинку показать модели,
// PDF разобрать, из незнакомого формата достать текст — решает src/attachments.
// ---------------------------------------------------------------------------

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { guessMediaType, type Attachment } from '../attachments/index.js';
import { fetchWithRetry } from './retry.js';

const WORKSPACE_DIR = process.env.WORKSPACE_PATH || './workspace';
const INBOX_SUBDIR = 'inbox';

/** Bot API getFile refuses files larger than 20 MB. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export interface SavedIncomingFile {
    /** Path relative to workspace/, e.g. "inbox/2026-07-20-14-05-33_report.csv". */
    relPath: string;
    sizeBytes: number;
}

/** Strip path separators / control chars, collapse whitespace, cap the length. */
export function sanitizeFileName(name: string): string {
    const cleaned = [...name].filter((ch) => ch.charCodeAt(0) >= 32).join('')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/^\.+/, '_');
    if (cleaned.length <= 80) return cleaned || 'file.bin';
    const ext = extname(cleaned);
    return cleaned.slice(0, 80 - ext.length) + ext;
}

/** Download a file from Telegram's file API. */
export async function downloadTelegramFile(botToken: string, filePath: string): Promise<Buffer> {
    const url = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
    // Ссылка содержит токен бота — в журнал попадает только текст ошибки.
    const res = await fetchWithRetry(url);
    if (!res.ok) {
        throw new Error(`Telegram file download failed: HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
}

/** Save a downloaded file into workspace/inbox under a timestamped name. */
export function saveIncomingFile(originalName: string, data: Buffer): SavedIncomingFile {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const fileName = `${stamp}_${sanitizeFileName(originalName)}`;
    const relPath = `${INBOX_SUBDIR}/${fileName}`;

    const inboxDir = resolve(join(WORKSPACE_DIR, INBOX_SUBDIR));
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(join(inboxDir, fileName), data);

    return { relPath, sizeBytes: data.length };
}

/**
 * Описать сохранённый файл вложением.
 *
 * MIME-тип от Telegram уточняем по расширению: на обычный .md или .csv оттуда
 * приходит application/octet-stream, а по нему формат не выбрать.
 */
export function toAttachment(
    saved: SavedIncomingFile,
    originalName: string,
    mimeType: string | undefined,
): Attachment {
    const guessed = guessMediaType(originalName);
    const mediaType = !mimeType || mimeType === 'application/octet-stream' ? guessed : mimeType;
    return {
        fileName: originalName,
        mediaType,
        relPath: saved.relPath,
        sizeBytes: saved.sizeBytes,
    };
}
