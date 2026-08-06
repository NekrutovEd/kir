// ---------------------------------------------------------------------------
// Telegram file intake — download user-sent documents into workspace/inbox
// so the agent can read them via the `file` MCP tool.
// ---------------------------------------------------------------------------

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';

const WORKSPACE_DIR = process.env.WORKSPACE_PATH || './workspace';
const INBOX_SUBDIR = 'inbox';

/** Bot API getFile refuses files larger than 20 MB. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Text files up to this size are inlined into the agent message. */
export const MAX_INLINE_CHARS = 16 * 1024;

// Extensions we trust without sniffing bytes.
const TEXT_EXTENSIONS = new Set([
    '.txt', '.md', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
    '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx',
    '.jsx', '.py', '.sh', '.sql', '.ini', '.toml', '.conf', '.log', '.env', '.tex',
]);

const BINARY_EXTENSIONS = new Set([
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.zip', '.rar', '.7z', '.gz', '.tar',
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.heic',
    '.mp3', '.mp4', '.avi', '.mov', '.mkv', '.ogg', '.wav', '.flac',
    '.exe', '.dll', '.so', '.bin', '.sqlite', '.db',
    '.woff', '.woff2', '.ttf', '.eot',
]);

export interface SavedIncomingFile {
    /** Path relative to workspace/, e.g. "inbox/2026-07-20-14-05-33_report.csv". */
    relPath: string;
    sizeBytes: number;
    isText: boolean;
    /** Decoded UTF-8 content, present only when isText. */
    text?: string;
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
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Telegram file download failed: HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
}

function looksLikeText(fileName: string, data: Buffer): boolean {
    const ext = extname(fileName).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) return true;
    if (BINARY_EXTENSIONS.has(ext)) return false;
    // Unknown extension — sniff: NUL byte in the first 8 KB means binary.
    return !data.subarray(0, 8192).includes(0);
}

/** Save a downloaded file into workspace/inbox and classify it as text/binary. */
export function saveIncomingFile(originalName: string, data: Buffer): SavedIncomingFile {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const fileName = `${stamp}_${sanitizeFileName(originalName)}`;
    const relPath = `${INBOX_SUBDIR}/${fileName}`;

    const inboxDir = resolve(join(WORKSPACE_DIR, INBOX_SUBDIR));
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(join(inboxDir, fileName), data);

    const isText = looksLikeText(originalName, data);
    return {
        relPath,
        sizeBytes: data.length,
        isText,
        text: isText ? data.toString('utf-8') : undefined,
    };
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

/**
 * Build the message passed to the agent for an incoming file:
 * the user's caption first (their actual words), then a bracketed note with
 * the saved path and either the inlined content, a read-it-yourself pointer,
 * or a binary-format notice.
 */
export function buildIncomingFileNote(
    saved: SavedIncomingFile,
    mimeType: string | undefined,
    caption: string | undefined,
): string {
    const meta = [formatSize(saved.sizeBytes), mimeType].filter(Boolean).join(', ');
    const lines: string[] = [];

    if (caption && caption.trim().length > 0) {
        lines.push(caption.trim(), '');
    }

    lines.push(`[Пользователь прислал файл: ${saved.relPath} (${meta}) — сохранён в workspace]`);

    if (saved.isText && saved.text !== undefined && saved.text.length <= MAX_INLINE_CHARS) {
        lines.push('', 'Содержимое файла:', '"""', saved.text, '"""');
    } else if (saved.isText) {
        lines.push(
            '',
            `Файл текстовый, но большой (${formatSize(saved.sizeBytes)}) — прочитай его инструментом file (action "read", path "${saved.relPath}").`,
        );
    } else {
        lines.push(
            '',
            'Формат бинарный — извлечь текст пока нельзя. Сообщи пользователю, что файл сохранён '
            + `в workspace (${saved.relPath}), но читать такие форматы ты пока не умеешь; `
            + 'текстовые файлы (txt, md, csv, json, код) читаешь без проблем.',
        );
    }

    return lines.join('\n');
}
