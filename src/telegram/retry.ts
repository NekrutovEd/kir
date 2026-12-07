// ---------------------------------------------------------------------------
// Повтор вызовов Telegram при его собственных сбоях (5xx).
//
// 2026-11-06 Telegram четверть часа отвечал 504 на getFile и sendDocument:
// фотографии человека до агента не доходили, готовый файл не уходил. Ошибка
// была на стороне Telegram и проходила сама — значит, её стоит переждать.
//
// Повторяем только то, что про файлы, и только ответы 5xx. Отправку повторяем
// один раз: если Telegram на деле файл принял, человек получит его дважды —
// это лучше, чем не получить вовсе. Сообщения и getUpdates не трогаем.
// ---------------------------------------------------------------------------

import type { Transformer } from 'grammy';
import { logger } from '../logger.js';

const COMP = 'telegram';

/** Сколько всего попыток на метод, включая первую. */
const ATTEMPTS: Record<string, number> = {
    getFile: 3,
    sendDocument: 2,
    sendPhoto: 2,
    sendVoice: 2,
    sendAudio: 2,
};

const DELAYS_MS = [3_000, 8_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function retryTransientFileCalls(): Transformer {
    return async (prev, method, payload, signal) => {
        const attempts = ATTEMPTS[method] ?? 1;
        let res = await prev(method, payload, signal);
        for (let i = 1; i < attempts && !res.ok && res.error_code >= 500; i++) {
            const delay = DELAYS_MS[Math.min(i - 1, DELAYS_MS.length - 1)];
            logger.warn(COMP, 'api_retry', { method, attempt: i + 1, error_code: res.error_code, delayMs: delay });
            await sleep(delay);
            res = await prev(method, payload, signal);
        }
        return res;
    };
}

/** То же для скачивания файла по ссылке Telegram (это не метод API, а простой GET). */
export async function fetchWithRetry(url: string, attempts = 3): Promise<Response> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
        if (i > 0) await sleep(DELAYS_MS[Math.min(i - 1, DELAYS_MS.length - 1)]);
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
            if (res.status < 500) return res;
            lastErr = new Error(`HTTP ${res.status}`);
        } catch (err) {
            lastErr = err;
        }
        logger.warn(COMP, 'download_retry', {
            attempt: i + 1,
            error: lastErr instanceof Error ? lastErr.message : String(lastErr),
        });
    }
    throw new Error(`Telegram file download failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}
