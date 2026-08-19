// ---------------------------------------------------------------------------
// Text extractors — второй уровень работы с форматами.
//
// Сюда попадает всё, что модель не принимает как есть, но из чего текст достать
// можно. Добавить формат (docx, xlsx, epub) = зарегистрировать функцию здесь;
// сборка хода подхватит её сама, менять index.ts не нужно.
//
// PDF зарегистрирован, хотя модель принимает его и нативно: короткий документ
// уходит целиком, а длинный — вот этим текстом (см. политику в capabilities.ts).
// ---------------------------------------------------------------------------

import { extractPdfText } from '../pdf/index.js';

export interface Extraction {
    /** Извлечённый текст — то, что увидит модель. */
    text: string;
    /** Что дописать агенту: сколько страниц, чем дочитать остальное. */
    note?: string;
    /** Страниц в документе, если формат постраничный, — по нему решают, слать ли файл целиком. */
    pages?: number;
}

export interface ExtractionFailure {
    /** Готовое объяснение по-русски, без имён библиотек. */
    message: string;
    /** Что посоветовать агенту сказать человеку. */
    advice?: string;
    /**
     * Текста в файле нет, но модель способна посмотреть на него глазами —
     * тогда есть смысл отдать файл как есть, а не отказывать (случай скана).
     */
    showNatively?: boolean;
    pages?: number;
}

export type Extractor = (data: Buffer, relPath: string) => Promise<Extraction | ExtractionFailure>;

export function isFailure(result: Extraction | ExtractionFailure): result is ExtractionFailure {
    return 'message' in result;
}

const registry = new Map<string, Extractor>();

export function registerExtractor(mediaType: string, fn: Extractor): void {
    registry.set(mediaType.toLowerCase(), fn);
}

export function extractorFor(mediaType: string): Extractor | undefined {
    return registry.get(mediaType.split(';')[0].trim().toLowerCase());
}

// ── PDF ────────────────────────────────────────────────────────────────────

registerExtractor('application/pdf', async (data, relPath) => {
    const pdf = await extractPdfText(data);

    if (!pdf.ok) {
        return {
            message: pdf.message,
            // Скан читается только глазами — пусть решает вызывающая сторона,
            // влезает ли он по числу страниц.
            showNatively: pdf.reason === 'no-text',
            pages: pdf.totalPages,
            advice: pdf.reason === 'password'
                ? 'Попроси прислать документ без пароля.'
                : 'Предложи прислать файл иначе — текстом или другим файлом.',
        };
    }

    const note = pdf.truncated
        ? `PDF на ${pdf.totalPages} стр., ниже текст по стр. ${pdf.firstPage}–${pdf.lastPage}. `
            + `Остальное дочитай инструментом file (action "read", path "${relPath}", pages "${pdf.lastPage + 1}-${pdf.totalPages}").`
        : `Текст из PDF (${pdf.totalPages} стр.):`;

    return { text: pdf.text, note, pages: pdf.totalPages };
});
