// ---------------------------------------------------------------------------
// Первичная сортировка событий Mattermost дешёвой моделью (по умолчанию haiku).
//
// Смысл: наблюдение за целыми каналами даёт много шума, и гонять на каждую
// пачку дорогую модель незачем. Haiku без инструментов и без истории решает
// один вопрос — «это стоит разбора?». Если да, ход повторяет основная модель
// (opus) в живой сессии, со всем контекстом и инструментами.
//
// Правило безопасности: любая неопределённость (ошибка, непонятный ответ,
// выключенная сортировка) трактуется как «разбирать» — потерять важное
// сообщение хуже, чем лишний раз позвать дорогую модель.
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';
import { runCliTurn } from '../llm/transport/cli.js';

const COMP = 'mm-triage';

// Имя и логин владельца подставляются из env: промпт не знает, кого обслуживает,
// пока это не задано конфигурацией конкретного экземпляра.
const ownerName = process.env.MM_OWNER_NAME || 'владельца';
const ownerLogin = process.env.MM_USERNAME || '';

const TRIAGE_SYSTEM_PROMPT = [
    `Ты — фильтр входящих событий рабочего мессенджера для ${ownerName}`,
    ownerLogin ? `(логин ${ownerLogin}).` : '',
    '',
    'Тебе дают пачку сообщений. Реши ровно одно: стоит ли будить основного агента,',
    'чтобы тот разобрался и, возможно, написал владельцу.',
    '',
    'Отвечай РОВНО одним словом в первой строке:',
    'REPORT — если есть что-то, требующее внимания владельца;',
    'SKIP — если это шум.',
    'Второй строкой — короткая причина (до 10 слов).',
    '',
    'Критерии:',
    '- [УПОМИНАНИЕ] и [ЛИЧНОЕ] — почти всегда REPORT. SKIP только для явной',
    '  ерунды: «спасибо», «ок», смайлик, поздравление без просьбы.',
    '- Каналы и треды под наблюдением — REPORT, если есть вопрос к владельцу,',
    '  просьба, решение, срок, риск, изменение планов или что-то, что он просил',
    '  отслеживать. Болтовня, флуд, обсуждение без его участия — SKIP.',
    '- Сомневаешься — REPORT.',
].join('\n');

export interface TriageVerdict {
    report: boolean;
    reason: string;
    /** Сортировка не запускалась (выключена или упала) — событие идёт дальше. */
    bypassed: boolean;
}

function triageEnabled(): boolean {
    return process.env.MM_TRIAGE !== '0';
}

function triageModel(): string {
    return process.env.MM_TRIAGE_MODEL || 'haiku';
}

export async function triageEvent(userId: string, eventText: string): Promise<TriageVerdict> {
    if (!triageEnabled()) {
        return { report: true, reason: 'сортировка выключена', bypassed: true };
    }

    const model = triageModel();
    try {
        const result = await runCliTurn({
            userId,
            systemPrompt: TRIAGE_SYSTEM_PROMPT,
            userText: eventText,
            model,
            maxTurns: 1,
            mcpToolNames: [],   // без инструментов — только чтение текста
            webSearch: false,
            externalMcp: false, // и без Mattermost MCP
        });

        const text = (result.text || '').trim();
        const head = text.slice(0, 200).toUpperCase();
        const reason = text.split('\n').slice(1).join(' ').trim().slice(0, 200);

        // SKIP засчитываем только при явном ответе; всё остальное — наверх.
        const isSkip = /\bSKIP\b/.test(head) && !/\bREPORT\b/.test(head);
        const verdict: TriageVerdict = {
            report: !isSkip,
            reason: reason || (isSkip ? 'шум' : 'требует внимания'),
            bypassed: false,
        };

        logger.info(COMP, 'verdict', {
            model,
            report: verdict.report,
            reason: verdict.reason,
            input_tokens: result.usage?.input_tokens,
            output_tokens: result.usage?.output_tokens,
        });
        return verdict;
    } catch (err) {
        logger.warn(COMP, 'failed_escalating', { model, error: String(err) });
        return { report: true, reason: 'сортировка недоступна', bypassed: true };
    }
}
