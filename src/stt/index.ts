// ---------------------------------------------------------------------------
// Speech-to-text — transcribe Telegram voice messages before they reach the
// agent. Groq (whisper-large-v3-turbo) is the only provider for now.
//
// Internal daily limits (request count + audio seconds) are enforced against
// the main SQLite DB so counters survive container restarts. Defaults are kept
// far below Groq's free tier so the bot can never exhaust it on its own.
// ---------------------------------------------------------------------------

import { getDb } from '../db/index.js';
import { logger } from '../logger.js';
import type { SttConfig } from '../config.js';
import { localDate, localTime } from '../time.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODEL = 'whisper-large-v3-turbo';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 2;

let cfg: SttConfig | null = null;

export function initStt(config: SttConfig): void {
    cfg = config;
    if (config.provider === 'none' || !config.groqApiKey) {
        logger.info('stt', 'stt_disabled', { provider: config.provider });
        return;
    }
    logger.info('stt', 'stt_initialized', {
        provider: config.provider,
        model: GROQ_MODEL,
        dailyRequestLimit: config.dailyRequestLimit,
        dailySecondsLimit: config.dailySecondsLimit,
        maxDurationSec: config.maxDurationSec,
    });
}

export function isSttEnabled(): boolean {
    return cfg !== null && cfg.provider === 'groq' && !!cfg.groqApiKey;
}

export function getMaxDurationSec(): number {
    return cfg?.maxDurationSec ?? 600;
}

// ── Daily usage limits ─────────────────────────────────────────────────────

interface UsageRow {
    requests: number;
    seconds: number;
}

/**
 * Время ближайшего сброса лимитов — по местным часам.
 * Само окно суток остаётся в UTC (см. ниже), но человеку в сообщении о UTC
 * знать незачем: «сбросится в полночь UTC» — это не ответ на вопрос «когда».
 */
function nextResetLocal(): string {
    const now = new Date();
    const reset = new Date(Date.UTC(
        now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0,
    ));
    return localDate(reset) === localDate(now)
        ? localTime(reset)
        : `${localTime(reset)} завтра`;
}

/**
 * Atomically check today's usage against the configured caps and, if allowed,
 * reserve this request. Day boundary is UTC — Groq's own daily windows don't
 * align with any fixed timezone anyway, and the caps have a large safety margin.
 */
function tryReserveUsage(durationSec: number): { ok: true } | { ok: false; message: string } {
    if (!cfg) return { ok: false, message: 'STT не инициализирован' };

    const db = getDb();
    const day = new Date().toISOString().slice(0, 10);
    const row = db.get<UsageRow>('SELECT requests, seconds FROM stt_usage WHERE day = ?', day);
    const requests = row?.requests ?? 0;
    const seconds = row?.seconds ?? 0;

    if (requests + 1 > cfg.dailyRequestLimit) {
        return {
            ok: false,
            message: `дневной лимит распознаваний исчерпан (${cfg.dailyRequestLimit} шт.), сбросится в ${nextResetLocal()}`,
        };
    }
    if (seconds + durationSec > cfg.dailySecondsLimit) {
        return {
            ok: false,
            message: `дневной лимит аудио исчерпан (${Math.floor(cfg.dailySecondsLimit / 60)} мин), сбросится в ${nextResetLocal()}`,
        };
    }

    db.run(
        `INSERT INTO stt_usage (day, requests, seconds) VALUES (?, 1, ?)
         ON CONFLICT(day) DO UPDATE SET requests = requests + 1, seconds = seconds + excluded.seconds`,
        day,
        durationSec,
    );
    return { ok: true };
}

// ── Groq transcription ─────────────────────────────────────────────────────

function isRetryable(status: number): boolean {
    return status === 429 || status >= 500;
}

async function transcribeWithGroq(audio: Buffer, fileName: string, apiKey: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/ogg' }), fileName);
    form.append('model', GROQ_MODEL);
    form.append('response_format', 'json');

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const res = await fetch(GROQ_URL, {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}` },
                body: form,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });

            if (!res.ok) {
                const body = await res.text().catch(() => '');
                const error = new Error(`Groq HTTP ${res.status}: ${body.slice(0, 300)}`);
                if (isRetryable(res.status) && attempt < MAX_ATTEMPTS) {
                    lastError = error;
                    logger.warn('stt', 'groq_retry', { attempt, status: res.status });
                    await new Promise((r) => setTimeout(r, 1000 * attempt));
                    continue;
                }
                throw error;
            }

            const data = (await res.json()) as { text?: string };
            return (data.text ?? '').trim();
        } catch (err) {
            lastError = err instanceof Error ? err : new Error(String(err));
            // Network / timeout errors are retryable; HTTP errors already handled above
            if (attempt < MAX_ATTEMPTS && !lastError.message.startsWith('Groq HTTP')) {
                logger.warn('stt', 'groq_network_retry', { attempt, error: lastError.message });
                await new Promise((r) => setTimeout(r, 1000 * attempt));
                continue;
            }
            throw lastError;
        }
    }

    throw lastError ?? new Error('Groq transcription failed');
}

// ── Public API ─────────────────────────────────────────────────────────────

export type TranscribeResult =
    | { ok: true; text: string }
    | { ok: false; reason: 'disabled' | 'limit' | 'error'; message: string };

/**
 * Transcribe a voice message. Checks the daily caps first (and reserves the
 * request), then calls Groq. Never throws — errors come back as a result.
 */
export async function transcribeVoice(
    audio: Buffer,
    fileName: string,
    durationSec: number,
): Promise<TranscribeResult> {
    if (!isSttEnabled() || !cfg?.groqApiKey) {
        return { ok: false, reason: 'disabled', message: 'распознавание голосовых не настроено' };
    }

    const reserved = tryReserveUsage(durationSec);
    if (!reserved.ok) {
        logger.warn('stt', 'daily_limit_reached', { durationSec, message: reserved.message });
        return { ok: false, reason: 'limit', message: reserved.message };
    }

    try {
        const text = await transcribeWithGroq(audio, fileName, cfg.groqApiKey);
        if (!text) {
            return { ok: false, reason: 'error', message: 'распознавание вернуло пустой текст' };
        }
        logger.info('stt', 'transcribed', { durationSec, chars: text.length });
        return { ok: true, text };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error('stt', 'transcribe_failed', { durationSec, error: message });
        return { ok: false, reason: 'error', message };
    }
}
