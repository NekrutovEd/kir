// ---------------------------------------------------------------------------
// What the model itself can take as input — the table this whole feature hangs on.
//
// Первый уровень: форматы, которые модель принимает как есть (картинки, PDF).
// Второй уровень — extractors.ts: то, из чего мы умеем достать текст.
// Третий — вежливый отказ.
//
// Научить агента новому формату = строка в NATIVE_FORMATS (если модель его
// принимает) либо регистрация извлекателя в extractors.ts (если нет).
// ---------------------------------------------------------------------------

import { extname } from 'node:path';

/** Как формат выглядит в сообщении к модели. */
export type NativeKind = 'image' | 'document';

export interface NativeFormat {
    kind: NativeKind;
    /** MIME-типы, которые модель принимает без преобразования. */
    mediaTypes: readonly string[];
    /** Предел на файл. Больше — не отправляем, объясняем человеку почему. */
    maxBytes: number;
    /** Как называть формат в разговоре с человеком. */
    human: string;
    /** Что предложить, если файл не влез. */
    tooBigAdvice: string;
}

const MB = 1024 * 1024;

export const NATIVE_FORMATS: readonly NativeFormat[] = [
    {
        kind: 'image',
        mediaTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
        maxBytes: 5 * MB,
        human: 'картинка',
        // Телеграм сам сжимает то, что отправлено «фото», а не «файлом».
        tooBigAdvice: 'попроси прислать это же не файлом, а фотографией — тогда Telegram сожмёт её сам',
    },
    {
        kind: 'document',
        mediaTypes: ['application/pdf'],
        maxBytes: 20 * MB,
        human: 'PDF',
        tooBigAdvice: 'попроси прислать документ по частям или только нужные страницы',
    },
];

// ── Лимиты на один ход ─────────────────────────────────────────────────────

/** Больше вложений за раз модели не отдаём — остальные останутся в inbox. */
export const MAX_ATTACHMENTS_PER_TURN = 10;
/** Суммарный вес вложений одного хода. */
export const MAX_TURN_BYTES = 15 * MB;
/** Текстовый файл длиннее — не вклеиваем целиком, а зовём прочитать инструментом. */
export const MAX_INLINE_CHARS = 16 * 1024;

// ── Политика PDF ───────────────────────────────────────────────────────────
//
// Страница, отправленная картинкой, стоит примерно полторы-две тысячи токенов,
// поэтому целиком отдаём только то, где вёрстка важна и объём невелик:
// короткий документ (таблицы, печати, подписи) и скан, у которого текста нет
// вовсе. Всё, что длиннее, уходит извлечённым текстом — он дешевле и агент
// дочитает остальное инструментом file.

/** Текстовый PDF не длиннее — отдаём модели целиком, чтобы она видела вёрстку. */
export const PDF_NATIVE_MAX_PAGES = 5;
/** Скан не длиннее — отдаём целиком: иначе его не прочитать никак. */
export const PDF_SCAN_MAX_PAGES = 20;

// ── Определение формата ────────────────────────────────────────────────────

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
};

/** Расширения, содержимое которых считаем текстом без разбора байт. */
const TEXT_EXTENSIONS = new Set([
    '.txt', '.md', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
    '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx',
    '.jsx', '.py', '.sh', '.sql', '.ini', '.toml', '.conf', '.log', '.env', '.tex',
]);

/** Расширения, которые точно не текст — сниффить байты незачем. */
const BINARY_EXTENSIONS = new Set([
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.zip', '.rar', '.7z', '.gz', '.tar',
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.heic',
    '.mp3', '.mp4', '.avi', '.mov', '.mkv', '.ogg', '.wav', '.flac',
    '.exe', '.dll', '.so', '.bin', '.sqlite', '.db',
    '.woff', '.woff2', '.ttf', '.eot',
]);

/** MIME-тип по имени файла — для случаев, когда отправитель его не сообщил. */
export function guessMediaType(fileName: string): string {
    const ext = extname(fileName).toLowerCase();
    if (EXTENSION_MEDIA_TYPES[ext]) return EXTENSION_MEDIA_TYPES[ext];
    if (TEXT_EXTENSIONS.has(ext)) return 'text/plain';
    return 'application/octet-stream';
}

/**
 * Настоящий тип файла по первым байтам.
 *
 * Расширение и MIME от отправителя врут регулярно: скриншот сохраняют как
 * .jpg, мессенджер ставит octet-stream. Модель же сверяет media_type с
 * содержимым и на расхождении отказывается смотреть, поэтому доверяем байтам.
 */
export function sniffMediaType(data: Buffer): string | undefined {
    if (data.length < 12) return undefined;
    if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
    if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
    if (data.subarray(0, 4).toString('latin1') === 'RIFF'
        && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return undefined;
}

/** Формат, который модель примет как есть, — или undefined. */
export function nativeFormatFor(mediaType: string): NativeFormat | undefined {
    const type = mediaType.split(';')[0].trim().toLowerCase();
    return NATIVE_FORMATS.find((f) => f.mediaTypes.includes(type));
}

/**
 * Текстовый ли файл. Расширение важнее MIME-типа: Telegram присылает
 * application/octet-stream на что угодно, включая обычный .md.
 */
export function isTextFile(fileName: string, mediaType: string, data: Buffer): boolean {
    const ext = extname(fileName).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) return true;
    if (BINARY_EXTENSIONS.has(ext)) return false;
    if (mediaType.startsWith('text/')) return true;
    if (nativeFormatFor(mediaType)) return false;
    // Расширение незнакомое — смотрим байты: NUL в первых 8 КБ значит бинарь.
    return !data.subarray(0, 8192).includes(0);
}
