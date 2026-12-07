// ---------------------------------------------------------------------------
// Офисные документы через отдельный контейнер docconv (LibreOffice).
//
// Сам LibreOffice в образ агентов не входит: он живёт в контейнере kir-docconv
// во внутренней сети Docker без выхода наружу (см. docconv/ и compose.yaml).
// Отсюда к нему ходят все агенты KIR по простому HTTP:
//
//   POST {DOCCONV_URL}/convert?to=pdf|docx|txt&name=input.<ext>   тело — байты
//
// Что умеем:
//   • прочитать Word (.doc, .docx, .rtf, .odt) — превратить в PDF, дальше он
//     идёт обычной дорогой PDF и модель видит документ вместе с вёрсткой;
//   • собрать настоящий .docx или PDF из HTML, оформленного по шаблону ниже.
//
// Имя исходного файла в конвертер не уходит — только расширение.
// ---------------------------------------------------------------------------

import { extname } from 'node:path';
import { logger } from '../logger.js';

const COMP = 'docconv';

function baseUrl(): string {
    return (process.env.DOCCONV_URL || 'http://docconv:8080').replace(/\/+$/, '');
}

/** Сколько ждать конвертер. Сам он режет преобразование на 90 с, плюс очередь. */
const REQUEST_TIMEOUT_MS = 150_000;

/** Больше конвертер не примет. */
export const DOCCONV_MAX_BYTES = 25 * 1024 * 1024;

/** Форматы Word и родственные, которые читаем через конвертер. */
const OFFICE_EXTENSIONS = new Set(['.doc', '.docx', '.docm', '.dot', '.dotx', '.rtf', '.odt']);

export function isOfficeDocument(fileName: string): boolean {
    return OFFICE_EXTENSIONS.has(extname(fileName).toLowerCase());
}

export type DocTarget = 'pdf' | 'docx';

export type ConvertResult =
    | { ok: true; data: Buffer }
    | { ok: false; reason: 'unavailable' | 'failed' | 'too-big'; message: string };

/**
 * Отдать файл конвертеру и получить результат.
 * @param ext расширение исходника без точки: docx, doc, rtf, odt, html…
 */
export async function convertDocument(data: Buffer, ext: string, to: DocTarget): Promise<ConvertResult> {
    const src = ext.replace(/^\./, '').toLowerCase();
    if (data.length > DOCCONV_MAX_BYTES) {
        return { ok: false, reason: 'too-big', message: 'файл больше 25 МБ' };
    }

    const url = `${baseUrl()}/convert?to=${to}&name=input.${encodeURIComponent(src)}`;
    const started = Date.now();
    let res: Response;
    try {
        res = await fetch(url, {
            method: 'POST',
            body: new Uint8Array(data),
            headers: { 'Content-Type': 'application/octet-stream' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (err) {
        logger.error(COMP, 'unavailable', { src, to, error: err instanceof Error ? err.message : String(err) });
        return { ok: false, reason: 'unavailable', message: 'сервис преобразования документов сейчас недоступен' };
    }

    if (!res.ok) {
        let detail = '';
        try { detail = ((await res.json()) as { error?: string }).error ?? ''; } catch { /* тело не JSON */ }
        logger.error(COMP, 'convert_failed', { src, to, status: res.status, detail: detail.slice(0, 300) });
        if (res.status === 413) return { ok: false, reason: 'too-big', message: 'файл больше 25 МБ' };
        if (res.status === 503 || res.status === 504) {
            return { ok: false, reason: 'unavailable', message: 'сервис преобразования документов перегружен' };
        }
        return { ok: false, reason: 'failed', message: 'документ не удалось открыть — возможно, он повреждён' };
    }

    const out = Buffer.from(await res.arrayBuffer());
    logger.info(COMP, 'converted', { src, to, bytesIn: data.length, bytesOut: out.length, ms: Date.now() - started });
    return { ok: true, data: out };
}

// ── Оформление создаваемых документов ──────────────────────────────────────
//
// Агент пишет только содержимое (HTML внутри <body>), оформление — здесь.
// Шаблон подобран под то, как LibreOffice читает HTML:
//   • стиль класса добавляет свойства, но не перебивает свойства тега — поэтому
//     у <p> нет ни отступа, ни выравнивания, всё задают классы;
//   • рамки и ширину таблиц он берёт из атрибутов, а не из CSS;
//   • разрыв страницы — только из атрибута style, поэтому класс pagebreak
//     подменяется ниже.

/** Подсказка для модели: какой разметкой пользоваться. Попадает в описание инструмента. */
export const DOCUMENT_MARKUP_HELP =
    'content — HTML body only (no <html>/<head>/<style>); page, fonts and margins come from a template '
    + '(A4, Times New Roman 14, поля 3/1.5/2/2 см). Use: '
    + '<p class="text"> body paragraph (justified, first-line indent); '
    + '<p class="right"> block on the right half (шапка «кому/от кого»; lines split with <br>); '
    + '<p class="center">; <p> plain left; <p>&nbsp;</p> empty line; '
    + '<h1>/<h2> centered bold headings; <b> <i> <u> <br>; <ol>/<ul><li>; '
    + 'tables: <table border="1" cellspacing="0" cellpadding="4" width="100%"> with <th>/<td>, '
    + '<td align="right"> for numbers; signature/date line: <table border="0" width="100%"><tr>'
    + '<td>«___» ______ 2026 г.</td><td align="right">________ / И. О. Фамилия</td></tr></table>; '
    + 'page break: <p class="pagebreak"></p>.';

const TEMPLATE_CSS = (landscape: boolean) => `
@page { size: ${landscape ? '29.7cm 21cm' : '21cm 29.7cm'}; margin: 2cm 1.5cm 2cm 3cm; }
body, p, td, th, li, h1, h2, h3 { font-family: "Times New Roman"; font-size: 14pt; }
p { margin-top: 0; margin-bottom: 0; }
p.text { text-align: justify; text-indent: 1.25cm; }
p.right { margin-left: ${landscape ? '15cm' : '9cm'}; }
p.center { text-align: center; }
h1 { font-size: 14pt; text-align: center; margin-top: 12pt; margin-bottom: 0; }
h2 { font-size: 14pt; text-align: center; margin-top: 10pt; margin-bottom: 0; }
h3 { font-size: 14pt; margin-top: 8pt; margin-bottom: 0; }
td, th { font-size: 12pt; }
`;

function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Обернуть содержимое от агента в шаблон.
 *
 * Если агент всё же прислал целую страницу — берём только <body>. Теги, которые
 * тянут внешнее или меняют оформление в обход шаблона, выкидываем.
 */
export function renderDocumentHtml(content: string, title: string, landscape = false): string {
    let body = content;
    const m = body.match(/<body[^>]*>([\s\S]*?)(<\/body>|$)/i);
    if (m) body = m[1];
    body = body
        .replace(/<(script|style|head|title|iframe|object|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<\/?(html|head|body|meta|link|base|embed|script|style|iframe|object)\b[^>]*>/gi, '')
        // Разрыв страницы LibreOffice понимает только из атрибута style.
        .replace(/<p\s+class=["']pagebreak["'][^>]*>/gi, '<p style="page-break-before: always">');

    return '<!DOCTYPE html>\n<html lang="ru"><head><meta charset="utf-8">'
        + `<title>${escapeHtml(title)}</title><style>${TEMPLATE_CSS(landscape)}</style></head>\n`
        + `<body>\n${body}\n</body></html>\n`;
}
