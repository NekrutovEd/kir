// ---------------------------------------------------------------------------
// PDF text extraction — pull the text layer out of a PDF so the agent can read
// it like any other document. Runs in-process on unpdf (bundled PDF.js), no
// system binaries and no network.
//
// Два входа: файл, пришедший в Telegram (см. telegram/files.ts — текст сразу
// подкладывается в сообщение агенту), и инструмент `file` с action "read"
// (см. skills/executor.ts — агент читает PDF из workspace сам).
//
// Сканы (фотография страницы внутри PDF) текстового слоя не имеют — распознать
// их нечем, поэтому такой файл честно помечается как нечитаемый, а не отдаётся
// агенту пустой строкой.
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';

const COMP = 'pdf';

/** Дальше этой страницы за один вызов не читаем — защита от книг на 500 страниц. */
const MAX_PAGES_PER_READ = 100;
/** Верхний предел на объём текста за вызов (примерно 15 тысяч токенов). */
const MAX_CHARS_PER_READ = 60_000;
/** Общий бюджет времени на разбор одного файла. */
const EXTRACT_TIMEOUT_MS = 60_000;

export interface PdfTextOk {
    ok: true;
    text: string;
    /** Сколько страниц в документе всего. */
    totalPages: number;
    /** Первая и последняя страницы, попавшие в text (1-based, включительно). */
    firstPage: number;
    lastPage: number;
    /** Текст оборван лимитом — за ним есть ещё страницы. */
    truncated: boolean;
    /** Последняя страница попала в текст не целиком (одна страница длиннее лимита). */
    lastPagePartial: boolean;
}

export type PdfFailReason = 'no-text' | 'password' | 'corrupt' | 'timeout' | 'error';

export interface PdfTextFail {
    ok: false;
    reason: PdfFailReason;
    /** Готовое объяснение для агента — по-русски, без имён библиотек. */
    message: string;
    totalPages?: number;
}

export type PdfText = PdfTextOk | PdfTextFail;

/** Документ PDF.js — тип берём у самой библиотеки, чтобы не описывать руками. */
type PdfDocument = Awaited<ReturnType<typeof import('unpdf').getDocumentProxy>>;

export interface ExtractOptions {
    /** С какой страницы начинать (1-based). По умолчанию с первой. */
    firstPage?: number;
    /** Сколько страниц максимум прочитать за вызов. */
    maxPages?: number;
    /** Сколько символов максимум вернуть. */
    maxChars?: number;
}

/** Похоже ли содержимое на PDF: по расширению или по сигнатуре `%PDF-`. */
export function looksLikePdf(fileName: string, data?: Buffer): boolean {
    if (fileName.toLowerCase().endsWith('.pdf')) return true;
    if (!data) return false;
    return data.subarray(0, 1024).includes('%PDF-');
}

/**
 * Диапазон страниц из строки вида "3" или "2-7". Возвращает null, если строку
 * разобрать не удалось — вызывающая сторона тогда читает с начала.
 */
export function parsePageRange(spec: string | undefined): { firstPage: number; maxPages: number } | null {
    if (!spec) return null;
    const m = /^\s*(\d+)\s*(?:[-–—]\s*(\d+)\s*)?$/.exec(spec);
    if (!m) return null;
    const from = Math.max(1, parseInt(m[1], 10));
    const to = m[2] ? Math.max(from, parseInt(m[2], 10)) : from;
    return { firstPage: from, maxPages: to - from + 1 };
}

/**
 * Схлопывает пробелы, не ломая строки: переносы, расставленные PDF.js по
 * hasEOL, остаются, но подряд идущих пустых строк — не больше одной.
 * Управляющие символы выкидываем: битые шрифты подсовывают вместо дефисов
 * и кавычек NUL, а он потом ломает и лог, и JSON.
 */
function normalize(text: string): string {
    return text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ ?\n ?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Значимых (непробельных) символов — по ним отличаем скан от текста. */
function meaningfulChars(text: string): number {
    return text.replace(/\s/g, '').length;
}

function failFromError(err: unknown): PdfTextFail {
    const name = (err as { name?: string })?.name ?? '';
    const message = err instanceof Error ? err.message : String(err);

    if (name === 'PasswordException') {
        return {
            ok: false,
            reason: 'password',
            message: 'PDF закрыт паролем — без пароля текст не достать.',
        };
    }
    if (name === 'InvalidPDFException') {
        return {
            ok: false,
            reason: 'corrupt',
            message: 'Файл повреждён или это не PDF — открыть не получилось.',
        };
    }
    return {
        ok: false,
        reason: 'error',
        message: `Не удалось разобрать PDF: ${message}`,
    };
}

/**
 * Достаёт текстовый слой PDF.
 *
 * Успех — это именно текст: если слоя нет (документ отсканирован или собран из
 * картинок), возвращается ok: false с reason "no-text", чтобы агент не решил,
 * будто документ пустой.
 */
export async function extractPdfText(data: Buffer, options: ExtractOptions = {}): Promise<PdfText> {
    const firstPage = Math.max(1, options.firstPage ?? 1);
    const maxPages = Math.max(1, Math.min(options.maxPages ?? MAX_PAGES_PER_READ, MAX_PAGES_PER_READ));
    const maxChars = Math.max(1000, Math.min(options.maxChars ?? MAX_CHARS_PER_READ, MAX_CHARS_PER_READ));
    const deadline = Date.now() + EXTRACT_TIMEOUT_MS;

    // Копия, а не вид на тот же буфер: PDF.js забирает данные себе, а
    // сохранённый файл и лог размера должны пережить разбор.
    const bytes = new Uint8Array(data);

    // Импорт ленивый: PDF.js весит несколько мегабайт, а PDF приходят редко —
    // держать его в памяти всех инстансов с первой секунды незачем.
    let doc: PdfDocument | undefined;
    try {
        const { getDocumentProxy } = await import('unpdf');
        doc = await getDocumentProxy(bytes, {
            // Предупреждения PDF.js идут в console мимо нашего логгера и
            // засоряют вывод контейнера на каждом кривом шрифте.
            verbosity: 0,
        });
    } catch (err) {
        const fail = failFromError(err);
        logger.warn(COMP, 'open_failed', { reason: fail.reason, error: fail.message });
        return fail;
    }

    const totalPages = doc.numPages;
    if (firstPage > totalPages) {
        await doc.loadingTask.destroy().catch(() => {});
        return {
            ok: false,
            reason: 'error',
            message: `В документе всего ${totalPages} стр., страницы ${firstPage} в нём нет.`,
            totalPages,
        };
    }

    const lastWanted = Math.min(totalPages, firstPage + maxPages - 1);
    const parts: string[] = [];
    let chars = 0;
    let lastPage = firstPage - 1;
    let truncated = false;
    let lastPagePartial = false;
    let timedOut = false;

    try {
        for (let n = firstPage; n <= lastWanted; n++) {
            if (Date.now() > deadline) {
                timedOut = true;
                truncated = true;
                break;
            }

            const page = await doc.getPage(n);
            const content = await page.getTextContent();
            const pageText = normalize(content.items
                .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
                .join(''));

            lastPage = n;
            if (!pageText) continue;

            // Разметка страниц нужна, чтобы агент мог сослаться на страницу
            // («во второй строке таблицы на стр. 3»), а не на документ целиком.
            const chunk = totalPages > 1 ? `[стр. ${n}]\n${pageText}` : pageText;
            if (chars + chunk.length > maxChars) {
                // Режем по границе страниц, чтобы следующий вызов начался
                // ровно с первой непрочитанной. Исключение — одна страница
                // длиннее всего лимита: её отдаём обрезанной, иначе вызов
                // вернёт пустоту и читать документ будет нечем.
                if (parts.length === 0) {
                    parts.push(chunk.slice(0, maxChars));
                    lastPagePartial = true;
                    chars = maxChars;
                } else {
                    lastPage = n - 1;
                }
                truncated = true;
                break;
            }
            parts.push(chunk);
            chars += chunk.length;
        }
    } catch (err) {
        const fail = failFromError(err);
        logger.warn(COMP, 'read_failed', { reason: fail.reason, error: fail.message, totalPages });
        return { ...fail, totalPages };
    } finally {
        await doc.loadingTask.destroy().catch(() => {});
    }

    if (lastPage < lastWanted) truncated = true;

    const text = parts.join('\n\n');
    const pagesRead = Math.max(0, lastPage - firstPage + 1);

    // Пустой (или почти пустой) текст при живых страницах — это скан.
    // Порог берём с запасом: у презентаций и титульных листов на страницу
    // приходится по несколько символов, и такой файл всё-таки читаемый.
    if (meaningfulChars(text) < Math.max(60, pagesRead * 8)) {
        if (timedOut) {
            logger.warn(COMP, 'timeout', { totalPages, pagesRead });
            return {
                ok: false,
                reason: 'timeout',
                message: 'PDF слишком тяжёлый — разбор не уложился в минуту.',
                totalPages,
            };
        }
        // Читали кусок документа — так и говорим: текста нет на этих страницах,
        // а не во всём файле.
        const scope = firstPage === 1 && lastPage >= totalPages
            ? `(${totalPages} стр.)`
            : `на стр. ${firstPage}–${lastPage} из ${totalPages}`;
        logger.info(COMP, 'no_text_layer', { totalPages, firstPage, lastPage });
        return {
            ok: false,
            reason: 'no-text',
            message: `В PDF нет текстового слоя ${scope} — похоже, это скан или фотографии страниц.`,
            totalPages,
        };
    }

    logger.info(COMP, 'extracted', {
        totalPages, firstPage, lastPage, chars: text.length, truncated,
    });

    return { ok: true, text, totalPages, firstPage, lastPage, truncated, lastPagePartial };
}
