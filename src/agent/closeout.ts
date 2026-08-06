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

const COMP = 'closeout';

// The closeout gets only the kg tool — daily note is written by code below.
const CLOSEOUT_TOOLS = TOOLS.filter((t) => t.name === 'kg');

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

function loadMessagesSince(userId: string, sinceIso: string): { role: string; content: string; created_at: string }[] {
    const sinceNormalized = sinceIso.replace('T', ' ').replace('Z', '').replace(/\.\d+$/, '');
    return db.all<{ role: string; content: string; created_at: string }>(
        `SELECT role, content, created_at FROM messages
         WHERE user_id = ? AND created_at > ?
         ORDER BY created_at ASC`,
        userId,
        sinceNormalized,
    );
}

function formatConversation(messages: { role: string; content: string; created_at: string }[]): string {
    return messages
        .map((m) => {
            const time = m.created_at.substring(11, 16); // HH:MM
            const who = m.role === 'user' ? 'Пользователь' : 'Ассистент';
            const text = m.content.length > 600 ? m.content.substring(0, 600) + '…' : m.content;
            return `[${time}] ${who}: ${text}`;
        })
        .join('\n\n');
}

/** Calendar date (YYYY-MM-DD) of a DB timestamp in the given timezone. */
function noteDate(dbTime: string, tz: string): string {
    const d = dbTime.includes('T')
        ? new Date(dbTime.endsWith('Z') || dbTime.includes('+') ? dbTime : dbTime + 'Z')
        : new Date(dbTime.replace(' ', 'T') + 'Z');
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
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
            fireAt: new Date().toISOString(),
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
    const tz = process.env.TZ || 'Europe/Moscow';

    // Closed period = messages since the last closeout (fallback: last 48h).
    const sinceIso = loadCursor(userId) ?? new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();

    const messages = loadMessagesSince(userId, sinceIso);
    if (messages.length === 0) {
        logger.info(COMP, 'skip_no_messages', { userId, since: sinceIso });
        saveCursor(userId, now.toISOString());
        return null;
    }

    const conversation = formatConversation(messages);
    const systemPrompt = buildCloseoutPrompt(conversation);
    const dateStr = noteDate(messages[messages.length - 1].created_at, tz);

    logger.info(COMP, 'run_start', { userId, since: sinceIso, messageCount: messages.length, date: dateStr });

    const { processSystemEvent } = await import('./index.js');

    let summary: string;
    try {
        summary = await processSystemEvent({
            userId,
            prompt: 'Заверши сессию: сохрани резюме и факты закрытого периода.',
            context: 'closeout',
            tools: CLOSEOUT_TOOLS as Tool[],
            systemPrompt,
        });
    } catch (err) {
        logger.error(COMP, 'execution_error', { userId, error: String(err) });
        saveCursor(userId, now.toISOString());
        return null;
    }

    saveCursor(userId, now.toISOString());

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
