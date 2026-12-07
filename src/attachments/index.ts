// ---------------------------------------------------------------------------
// Building a model turn out of text plus attached files.
//
// Одно место, где решается судьба каждого присланного файла:
//   • модель принимает формат как есть   → уходит блоком (картинка, PDF);
//   • не принимает, но текст достать можно → уходит текстом (extractors.ts);
//   • ни то, ни другое                    → человеческий отказ.
//
// Результат — одновременно блоки для CLI-транспорта и чисто текстовая версия
// для запасного API-пути и для записи в историю.
// ---------------------------------------------------------------------------

import type Anthropic from '@anthropic-ai/sdk';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { resolveWorkspacePath } from '../workspace/paths.js';
import { convertDocument, isOfficeDocument } from '../docconv/index.js';
import { logger } from '../logger.js';
import {
    MAX_ATTACHMENTS_PER_TURN, MAX_INLINE_CHARS, MAX_TURN_BYTES,
    PDF_NATIVE_MAX_PAGES, PDF_SCAN_MAX_PAGES,
    isTextFile, nativeFormatFor, sniffMediaType, type NativeFormat,
} from './capabilities.js';
import { extractorFor, isFailure } from './extractors.js';
import type { Attachment } from './types.js';

export type { Attachment } from './types.js';
export { guessMediaType, nativeFormatFor } from './capabilities.js';

const COMP = 'attachments';

export interface BuiltUserContent {
    /** Блоки для CLI-транспорта: сначала вложения, затем текст. */
    blocks: Anthropic.ContentBlockParam[];
    /** Тот же ход текстом — для запасного API-пути и для истории. */
    text: string;
    /** Короткие пометки для лога: что именно ушло модели. */
    summary: string[];
}

export interface BuildOptions {
    /**
     * Умеет ли получатель показывать модели вложения. У CLI-транспорта — да,
     * у запасного API-пути — нет, там всё сводится к тексту.
     */
    nativeSupported?: boolean;
}

export function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

/** Путь вложения всегда внутри workspace — сюда его кладёт приём файлов. */
export function readWorkspaceFile(relPath: string): Buffer {
    const abs = resolveWorkspacePath(relPath);
    if (!abs) throw new Error(`Attachment path escapes workspace: ${relPath}`);
    return readFileSync(abs);
}

function imageBlock(mediaType: string, data: Buffer): Anthropic.ContentBlockParam {
    return {
        type: 'image',
        source: {
            type: 'base64',
            media_type: mediaType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
            data: data.toString('base64'),
        },
    };
}

function documentBlock(mediaType: string, data: Buffer): Anthropic.ContentBlockParam {
    return {
        type: 'document',
        source: { type: 'base64', media_type: mediaType as 'application/pdf', data: data.toString('base64') },
    };
}

/** Шапка вложения: путь, вес, тип — одинаковая для всех веток. */
function header(att: Attachment): string {
    return `[Пользователь прислал файл: ${att.relPath} (${formatSize(att.sizeBytes)}, ${att.mediaType}) — сохранён в workspace]`;
}

interface Resolved {
    block?: Anthropic.ContentBlockParam;
    /** Что дописать в текстовую часть хода. */
    lines: string[];
    /** Одна строка для лога. */
    summary: string;
}

/** Файл уходит модели как есть. */
function asNative(att: Attachment, fmt: NativeFormat, data: Buffer, why: string): Resolved {
    return {
        block: fmt.kind === 'image' ? imageBlock(att.mediaType, data) : documentBlock(att.mediaType, data),
        lines: [`${header(att)}\n${why}`],
        summary: `${att.fileName}: ${fmt.kind}`,
    };
}

/** Файл уходит извлечённым текстом. */
function asText(att: Attachment, note: string, text: string): Resolved {
    const body = text.length <= MAX_INLINE_CHARS
        ? text
        : `${text.slice(0, MAX_INLINE_CHARS)}\n…[дальше не поместилось — дочитай инструментом file]`;
    return {
        lines: [`${header(att)}\n${note}`, '"""', body, '"""'],
        summary: `${att.fileName}: текст ${body.length} симв.`,
    };
}

/** Файл прочитать не вышло — объясняем агенту, что сказать человеку. */
function asRefusal(att: Attachment, reason: string, advice: string): Resolved {
    return {
        lines: [`${header(att)}\nПрочитать не получилось: ${reason}`, advice],
        summary: `${att.fileName}: отказ (${reason})`,
    };
}

async function resolveAttachment(incoming: Attachment, nativeSupported: boolean): Promise<Resolved> {
    let data: Buffer;
    try {
        data = readWorkspaceFile(incoming.relPath);
    } catch (err) {
        logger.warn(COMP, 'read_failed', { path: incoming.relPath, error: String(err) });
        return asRefusal(incoming, 'файл не удалось открыть в workspace',
            'Скажи человеку простыми словами, что файл потерялся, и попроси прислать ещё раз.');
    }

    // Байты важнее заявленного типа: модель сверяет media_type с содержимым,
    // а расширение и MIME от мессенджера врут регулярно.
    const att: Attachment = { ...incoming, mediaType: sniffMediaType(data) ?? incoming.mediaType };
    const native = nativeFormatFor(att.mediaType);
    const fitsNatively = !!native && nativeSupported && data.length <= native.maxBytes;

    // ── Картинка ───────────────────────────────────────────────────────────
    if (native?.kind === 'image') {
        if (fitsNatively) {
            return asNative(att, native, data, 'Картинка приложена к этому сообщению — посмотри сама.');
        }
        if (!nativeSupported) {
            return asRefusal(att, 'на этом пути картинки не передаются',
                'Скажи человеку, что сейчас не можешь посмотреть картинку, и попроси написать словами.');
        }
        return asRefusal(att, `картинка тяжелее ${formatSize(native.maxBytes)}`,
            `Объясни человеку, что файл слишком тяжёлый, и ${native.tooBigAdvice}.`);
    }

    // ── Word и родственные ─────────────────────────────────────────────────
    // Модель их не принимает, поэтому конвертер делает из них PDF, а дальше
    // это обычный PDF: короткий уйдёт целиком с вёрсткой, длинный — текстом.
    if (isOfficeDocument(att.fileName) || isOfficeDocument(att.relPath)) {
        return resolveOfficeDocument(att, data, nativeSupported);
    }

    // ── Текстовый файл ─────────────────────────────────────────────────────
    if (isTextFile(att.fileName, att.mediaType, data)) {
        return asText(att, 'Содержимое файла:', data.toString('utf-8'));
    }

    // ── Есть извлекатель (PDF и всё, что добавят потом) ────────────────────
    const extractor = extractorFor(att.mediaType);
    if (extractor) {
        const result = await extractor(data, att.relPath);

        if (isFailure(result)) {
            // Текста нет, но модель может посмотреть на страницы глазами —
            // ровно случай скана. Длинный скан не отправляем: он съест контекст.
            if (result.showNatively && fitsNatively && (result.pages ?? 1) <= PDF_SCAN_MAX_PAGES) {
                return asNative(att, native!, data,
                    `Текстового слоя внутри нет (${result.pages ?? '?'} стр.) — документ приложен к сообщению целиком, читай его сама.`);
            }
            if (result.showNatively && (result.pages ?? 1) > PDF_SCAN_MAX_PAGES) {
                return asRefusal(att, `это скан на ${result.pages} стр. — слишком много, чтобы разобрать за раз`,
                    'Попроси человека прислать только нужные страницы.');
            }
            return asRefusal(att, result.message, result.advice
                ?? 'Скажи человеку простыми словами, что файл прочитать не вышло.');
        }

        // Короткий документ отдаём как есть: в нём важна вёрстка — таблицы,
        // печати, подписи, — а объём невелик.
        if (fitsNatively && result.pages && result.pages <= PDF_NATIVE_MAX_PAGES) {
            return asNative(att, native!, data,
                `Документ (${result.pages} стр.) приложен к этому сообщению целиком — смотри его сама.`);
        }
        return asText(att, result.note ?? 'Текст из файла:', result.text);
    }

    // ── Формат нативный, но извлекателя нет ────────────────────────────────
    if (fitsNatively) return asNative(att, native!, data, 'Файл приложен к этому сообщению.');

    // ── Ни то, ни другое ───────────────────────────────────────────────────
    return asRefusal(att, 'такой формат прочитать нечем',
        'Скажи человеку обычными словами, что этот тип файла не открывается, '
        + 'и попроси прислать текстом, фотографией или PDF.');
}

/**
 * Путь PDF-копии офисного документа: рядом с оригиналом, с тем же именем.
 * По нему агент потом дочитывает длинный документ инструментом file.
 */
export function officePdfCopyPath(relPath: string): string {
    return `${relPath}.pdf`;
}

/**
 * Офисный документ → PDF-копия в workspace (один раз) → обычная дорога PDF.
 * Возвращает путь копии или объяснение, почему не вышло.
 */
export async function ensureOfficePdfCopy(relPath: string, data: Buffer):
    Promise<{ ok: true; pdfRelPath: string; pdf: Buffer } | { ok: false; reason: string; message: string }> {
    const pdfRelPath = officePdfCopyPath(relPath);
    const abs = resolveWorkspacePath(pdfRelPath);
    if (!abs) return { ok: false, reason: 'failed', message: 'неверный путь' };
    if (existsSync(abs)) return { ok: true, pdfRelPath, pdf: readFileSync(abs) };

    const converted = await convertDocument(data, extname(relPath), 'pdf');
    if (!converted.ok) return converted;
    writeFileSync(abs, converted.data);
    return { ok: true, pdfRelPath, pdf: converted.data };
}

async function resolveOfficeDocument(att: Attachment, data: Buffer, nativeSupported: boolean): Promise<Resolved> {
    const copy = await ensureOfficePdfCopy(att.relPath, data);
    if (!copy.ok) {
        const advice = copy.reason === 'unavailable'
            ? 'Скажи человеку, что сейчас не получается открыть документ Word, и попроси прислать его же через '
                + 'несколько минут или сохранить в PDF.'
            : copy.reason === 'too-big'
                ? 'Объясни, что документ слишком большой, и попроси прислать только нужную часть.'
                : 'Скажи человеку, что документ не открывается (возможно, повреждён или под паролем), '
                    + 'и попроси прислать его в PDF или фотографией.';
        return asRefusal(att, copy.message, advice);
    }

    const asPdf: Attachment = {
        fileName: `${att.fileName}.pdf`,
        mediaType: 'application/pdf',
        relPath: copy.pdfRelPath,
        sizeBytes: copy.pdf.length,
    };
    const resolved = await resolveAttachment(asPdf, nativeSupported);
    return {
        ...resolved,
        lines: [
            `[Пользователь прислал документ Word: ${att.relPath} (${formatSize(att.sizeBytes)}). `
            + `Для чтения он превращён в PDF: ${copy.pdfRelPath} — ниже уже он.]`,
            ...resolved.lines,
        ],
        summary: `${att.fileName}: word → ${resolved.summary}`,
    };
}

/**
 * Собрать ход: текст человека плюс всё, что он приложил.
 *
 * Порядок блоков не случаен — вложения идут перед текстом: так модель сначала
 * видит документ, а потом вопрос про него.
 */
export async function buildUserContent(
    text: string,
    attachments: readonly Attachment[],
    options: BuildOptions = {},
): Promise<BuiltUserContent> {
    const nativeSupported = options.nativeSupported ?? true;

    if (attachments.length === 0) {
        return { blocks: [{ type: 'text', text }], text, summary: [] };
    }

    // Лимиты хода: лишнее остаётся лежать в inbox, агент прочитает при желании.
    const accepted: Attachment[] = [];
    const skipped: Attachment[] = [];
    let bytes = 0;
    for (const att of attachments) {
        if (accepted.length >= MAX_ATTACHMENTS_PER_TURN || bytes + att.sizeBytes > MAX_TURN_BYTES) {
            skipped.push(att);
            continue;
        }
        accepted.push(att);
        bytes += att.sizeBytes;
    }

    const blocks: Anthropic.ContentBlockParam[] = [];
    const lines: string[] = [];
    const summary: string[] = [];

    for (const att of accepted) {
        const resolved = await resolveAttachment(att, nativeSupported);
        if (resolved.block) blocks.push(resolved.block);
        lines.push(...resolved.lines);
        summary.push(resolved.summary);
    }

    if (skipped.length > 0) {
        lines.push(
            `[За один раз столько файлов не разобрать — ${skipped.length} шт. остались лежать в workspace: `
            + `${skipped.map((a) => a.relPath).join(', ')}. Скажи об этом человеку.]`,
        );
        summary.push(`отложено: ${skipped.length}`);
    }

    const fullText = [text.trim(), ...lines].filter((s) => s.length > 0).join('\n\n');
    blocks.push({ type: 'text', text: fullText });

    logger.info(COMP, 'turn_built', {
        attachments: attachments.length,
        blocks: blocks.length - 1,
        skipped: skipped.length,
        bytes,
        summary,
    });

    return { blocks, text: fullText, summary };
}
