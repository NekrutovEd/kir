// ---------------------------------------------------------------------------
// Session closeout — background summarization of a rotated CLI session.
//
// When a CLI session rotates (idle > SESSION_IDLE_HOURS or a calendar day
// change), continuity must survive in files rather than in the session
// (principle: "текст важнее памяти сессии"). A silent deferred task fires this:
// it summarizes the closed period's messages into a daily note
// (workspace/memory/YYYY-MM-DD.md via saveDailyNote) and lets the model persist
// important facts into the KG.
// ---------------------------------------------------------------------------

import { logger } from '../logger.js';
import { db } from '../db/index.js';
import { TOOLS } from '../llm/tools.js';
import { saveDailyNote } from '../memory/index.js';
import { createDeferredTask, listDeferredTasks } from '../scheduler/index.js';
import type { Tool } from '../llm/client.js';
import { appTimezone, localDate, localTime, parseDbTime, toDbTime, toUtcIso } from '../time.js';

const COMP = 'closeout';

// The closeout gets only the kg tool — daily note is written by code below.
const CLOSEOUT_TOOLS = TOOLS.filter((t) => t.name === 'kg');

// Сбой не сдвигает курсор, и период подхватит следующее закрытие сессии; окно
// при этом не растёт дальше трёх суток.
const MAX_BACKLOG_MS = 3 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// State (DB-backed cursor, mirrors evolution_state)
// ---------------------------------------------------------------------------

function ensureTable(): void {
    db.run(`
        CREATE TABLE IF NOT EXISTS closeout_state (
            user_id TEXT PRIMARY KEY,
            last_closeout_at TEXT
        )
    `);
}

function loadCursor(userId: string): string | null {
    ensureTable();
    const row = db.get<{ last_closeout_at: string | null }>(
        'SELECT last_closeout_at FROM closeout_state WHERE user_id = ?',
        userId,
    );
    return row?.last_closeout_at ?? null;
}

function saveCursor(userId: string, at: string): void {
    ensureTable();
    db.run(
        `INSERT OR REPLACE INTO closeout_state (user_id, last_closeout_at) VALUES (?, ?)`,
        userId,
        at,
    );
}

// ---------------------------------------------------------------------------
// Message loading
// ---------------------------------------------------------------------------

function loadMessagesSince(userId: string, since: string): { role: string; content: string; created_at: string }[] {
    return db.all<{ role: string; content: string; created_at: string }>(
        `SELECT role, content, created_at FROM messages
         WHERE user_id = ? AND created_at > ?
         ORDER BY created_at ASC`,
        userId,
        since,
    );
}

function formatConversation(messages: { role: string; content: string; created_at: string }[]): string {
    return messages
        .map((m) => {
            // Местное время: в базе отметки в UTC, и без пересчёта резюме
            // периода уезжало на три часа.
            const at = parseDbTime(m.created_at);
            const time = at ? localTime(at) : '??:??';
            const who = m.role === 'user' ? 'Пользователь' : 'Ассистент';
            const text = m.content.length > 600 ? m.content.substring(0, 600) + '…' : m.content;
            return `[${time}] ${who}: ${text}`;
        })
        .join('\n\n');
}

/** Calendar date (YYYY-MM-DD) of a DB timestamp in the given timezone. */
function noteDate(dbTime: string, tz: string): string {
    const d = parseDbTime(dbTime);
    return d ? localDate(d, tz) : localDate(new Date(), tz);
}

// ---------------------------------------------------------------------------
// Closeout prompt
// ---------------------------------------------------------------------------

function buildCloseoutPrompt(conversation: string): string {
    return `# Закрытие сессии (closeout)

Ты — фоновая система непрерывности агента KIR. Сессия завершилась (пауза или смена дня). Твоя задача — сохранить важное из закрытого периода в файлы памяти, чтобы контекст не потерялся.

## Переписка закрытого периода

${conversation}

## Твоя задача

1. Составь краткое, но содержательное резюме периода: чем занимались, что решили, что осталось открытым, настроение/контекст. Пиши на русском, от третьего лица, компактно (это дневниковая заметка).
2. Новые устойчивые факты (проекты, события, договорённости, предпочтения) сохрани в граф знаний через kg(action:"add") — subject + predicate + object.

ВАЖНО:
- В ОТВЕТ верни ТОЛЬКО текст резюме для дневника (без преамбул вроде «Вот резюме»). Резюме будет сохранено в daily note автоматически.
- Факты сохраняй через kg, не дублируй их в тексте резюме.
- Не пиши пользователю. Работай молча.
- Если период пустой или незначимый — верни "CLOSEOUT_OK".`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Schedule a silent closeout task for the just-closed session period.
 * Non-blocking: the scheduler runs it shortly after (fire_at = now). If a
 * closeout is already scheduled, this is a no-op (the cursor makes it idempotent).
 */
export async function scheduleCloseout(userId: string): Promise<void> {
    try {
        const scheduled = await listDeferredTasks(userId, 'scheduled');
        if (scheduled.some((t) => t.context === 'closeout')) {
            logger.info(COMP, 'already_scheduled', { userId });
            return;
        }
        await createDeferredTask({
            userId,
            fireAt: toUtcIso(new Date()),
            type: 'prompt',
            payload: { prompt: '__closeout__' },
            context: 'closeout',
            source: 'agent',
            deliverTo: 'silent',
        });
        logger.info(COMP, 'scheduled', { userId });
    } catch (err) {
        logger.error(COMP, 'schedule_error', { userId, error: String(err) });
    }
}

/**
 * Run closeout for a user: summarize messages since the last closeout into a
 * daily note and let the model persist facts to the KG. Always silent.
 */
export async function runCloseout(userId: string): Promise<string | null> {
    const now = new Date();
    const tz = appTimezone();

    // Closed period = messages since the last closeout (fallback: last 48h).
    const cursor = parseDbTime(loadCursor(userId));
    let since = cursor ?? new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const floor = new Date(now.getTime() - MAX_BACKLOG_MS);
    if (since < floor) {
        logger.warn(COMP, 'backlog_capped', { userId, since: toUtcIso(since), floor: toUtcIso(floor) });
        since = floor;
    }
    const sinceDb = toDbTime(since);

    const messages = loadMessagesSince(userId, sinceDb);
    if (messages.length === 0) {
        logger.info(COMP, 'skip_no_messages', { userId, since: toUtcIso(since) });
        saveCursor(userId, toDbTime(now));
        return null;
    }

    const conversation = formatConversation(messages);
    const systemPrompt = buildCloseoutPrompt(conversation);
    const dateStr = noteDate(messages[messages.length - 1].created_at, tz);

    logger.info(COMP, 'run_start', { userId, since: toUtcIso(since), messageCount: messages.length, date: dateStr });

    const { processSystemEvent } = await import('./index.js');

    // Сбой — не резюме: раньше текст ошибки уходил в заметку дня как итог
    // периода, а курсор сдвигался, и период больше не разбирался.
    let summary: string;
    try {
        summary = await processSystemEvent({
            userId,
            prompt: 'Заверши сессию: сохрани резюме и факты закрытого периода.',
            context: 'closeout',
            tools: CLOSEOUT_TOOLS as Tool[],
            systemPrompt,
            throwOnError: true,
        });
    } catch (err) {
        logger.error(COMP, 'failed_will_retry', {
            userId,
            since: toUtcIso(since),
            messageCount: messages.length,
            error: String(err),
        });
        return null;
    }

    saveCursor(userId, toDbTime(now));

    const trimmed = summary.trim();
    const isNoop = trimmed.includes('CLOSEOUT_OK') && trimmed.length < 50;
    if (!isNoop && trimmed.length > 0) {
        try {
            saveDailyNote(trimmed, dateStr);
            logger.info(COMP, 'completed', { userId, date: dateStr, summaryLength: trimmed.length });
        } catch (err) {
            logger.error(COMP, 'daily_note_error', { userId, error: String(err) });
        }
    } else {
        logger.info(COMP, 'noop', { userId });
    }

    // Always silent — never deliver to the user.
    return null;
}
