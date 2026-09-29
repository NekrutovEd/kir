// ---------------------------------------------------------------------------
// Evolution System — daily self-reflection and workspace evolution.
//
// Runs once per day. Silent (no message to user).
// Loads the day's conversation history (final messages only),
// asks the LLM to analyse, self-review, and evolve workspace files.
// ---------------------------------------------------------------------------

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../logger.js';
import { db } from '../db/index.js';
import { createDeferredTask, listDeferredTasks } from '../scheduler/index.js';
import { TOOLS } from '../llm/tools.js';
import { saveMemory, getDailyNote } from '../memory/index.js';
import { snapshot, restoreFileFromHead } from '../workspace/git-safety.js';
import {
    appTimezone, describeCron, localDate, localTime,
    nextCronFire, parseDbTime, toDbTime, toUtcIso,
} from '../time.js';
import type { EvolutionState } from './types.js';

/** Next fire time (canonical UTC ISO) for a cron expression in the app timezone. */
function nextFire(cron: string): string {
    // Фолбэк на сутки вперёд: без расписания задача просто не появится, а
    // молча пропавшая эволюция обнаруживается через недели.
    return nextCronFire(cron) ?? toUtcIso(new Date(Date.now() + 24 * 60 * 60 * 1000));
}

// Evolution gets only file + kg tools (no sessions, deferred_task, etc.).
const EVOLUTION_TOOLS = TOOLS.filter(
    (t) => t.name === 'file' || t.name === 'kg',
);

const COMP = 'evolution';

// Оба расписания читаются по местному времени инстанса (TZ), как и любой
// другой крон в системе: 04:00 — это 04:00 у пользователя.
const EVOLUTION_CRON = '0 4 * * *';       // ежедневно в 04:00 местного времени
const WEEKLY_DIGEST_CRON = '0 12 * * 0';  // воскресенье, 12:00 местного времени

// Protected SOUL core — content between these markers must survive evolution.
const CORE_START = '<!-- CORE:START -->';
const CORE_END = '<!-- CORE:END -->';

// Сбой не сдвигает курсор, и следующая ночь разбирает пропущенное. Но после
// нескольких сбоев подряд окно не должно расти без предела: промпт разбора
// ограничен, и старше трёх суток переписка всё равно уже ушла в заметки дня.
const MAX_BACKLOG_MS = 3 * 24 * 60 * 60 * 1000;

// Soft size limits for personality files (chars). Over → prompt asks to distill.
const FILE_LIMITS: Record<string, number> = {
    'SOUL.md': 4000,
    'RULES.md': 6000,
    'USER.md': 3000,
};

/** Extract the protected core block from SOUL.md content, or null if absent. */
function extractCore(soul: string): string | null {
    const start = soul.indexOf(CORE_START);
    const end = soul.indexOf(CORE_END);
    if (start === -1 || end === -1 || end < start) return null;
    return soul.slice(start + CORE_START.length, end).trim();
}

function readSoul(workspaceDir: string): string {
    const p = join(workspaceDir, 'SOUL.md');
    try {
        return existsSync(p) ? readFileSync(p, 'utf-8') : '';
    } catch {
        return '';
    }
}

/** Calendar date (YYYY-MM-DD) of a DB timestamp in the configured timezone. */
function dayOf(dbTime: string): string {
    const d = parseDbTime(dbTime);
    return d ? localDate(d) : localDate();
}

// ---------------------------------------------------------------------------
// State management (DB-backed)
// ---------------------------------------------------------------------------

function ensureTable(): void {
    db.run(`
        CREATE TABLE IF NOT EXISTS evolution_state (
            user_id TEXT PRIMARY KEY,
            last_run_at TEXT
        )
    `);
}

function loadState(userId: string): EvolutionState {
    ensureTable();
    const row = db.get<{ last_run_at: string | null }>(
        'SELECT last_run_at FROM evolution_state WHERE user_id = ?',
        userId,
    );
    return { lastRunAt: row?.last_run_at ?? null };
}

function saveState(userId: string, state: EvolutionState): void {
    ensureTable();
    db.run(
        `INSERT OR REPLACE INTO evolution_state (user_id, last_run_at) VALUES (?, ?)`,
        userId,
        state.lastRunAt,
    );
}

// ---------------------------------------------------------------------------
// Load day's conversation (final messages only)
// ---------------------------------------------------------------------------

function loadDayMessages(userId: string, since: string): { role: string; content: string; created_at: string }[] {
    return db.all<{ role: string; content: string; created_at: string }>(
        `SELECT role, content, created_at FROM messages
         WHERE user_id = ? AND created_at > ?
         ORDER BY created_at ASC`,
        userId,
        since,
    );
}

function formatConversation(messages: { role: string; content: string; created_at: string }[]): string {
    if (messages.length === 0) return '(Сегодня не было сообщений)';

    return messages
        .map((m) => {
            // Время в разборе — местное. В базе оно лежит в UTC, и раньше сюда
            // подставлялись голые символы 11..16, то есть разбор дня показывал
            // модели время на три часа назад.
            const at = parseDbTime(m.created_at);
            const time = at ? localTime(at) : '??:??';
            const who = m.role === 'user' ? 'Пользователь' : 'Ассистент';
            // Truncate very long messages to save tokens
            const text = m.content.length > 2000
                ? m.content.substring(0, 2000) + '…'
                : m.content;
            return `[${time}] ${who}: ${text}`;
        })
        .join('\n\n');
}

// ---------------------------------------------------------------------------
// Build evolution prompt (minimal — no tools, no bootstrap bloat)
// ---------------------------------------------------------------------------

function buildEvolutionPrompt(conversation: string, workspaceDir: string, dailyNote: string): string {
    // Read current workspace files for context; track true sizes for limit checks.
    const files = ['SOUL.md', 'RULES.md', 'USER.md'];
    const fileContents: string[] = [];
    const sizeWarnings: string[] = [];

    for (const file of files) {
        const filePath = join(workspaceDir, file);
        if (existsSync(filePath)) {
            try {
                const full = readFileSync(filePath, 'utf-8');
                if (full.trim()) {
                    fileContents.push(`### ${file}\n${full.slice(0, 6000)}`);
                }
                const limit = FILE_LIMITS[file];
                if (limit && full.length > limit) {
                    sizeWarnings.push(
                        `- ${file} превысил лимит (${full.length} > ${limit} символов). ` +
                        `Дистиллируй его: сохрани смысл, убери воду и повторы. НЕ добавляй новое, пока не сжал до лимита.`,
                    );
                }
            } catch { /* skip */ }
        }
    }

    // Read evolution instructions from workspace/EVOLUTION.md if present
    const evolPath = join(workspaceDir, 'EVOLUTION.md');
    let evolInstructions = '';
    if (existsSync(evolPath)) {
        try {
            evolInstructions = readFileSync(evolPath, 'utf-8').slice(0, 4000).trim();
        } catch { /* skip */ }
    }

    const dailyBlock = dailyNote.trim()
        ? `## Заметка дня (workspace/memory)\n\n${dailyNote.slice(0, 4000)}\n\n`
        : '';
    const sizeBlock = sizeWarnings.length > 0
        ? `## Лимиты размера — требуется дистилляция\n\n${sizeWarnings.join('\n')}\n\n`
        : '';

    return `# Ежедневная эволюция агента

Ты — система самоэволюции агента KIR. Твоя задача — проанализировать переписку за прошедший день и улучшить workspace-файлы агента.

## Текущие workspace-файлы

${fileContents.join('\n\n')}

${evolInstructions ? `## Инструкции из дневника эволюции\n\n${evolInstructions}\n\n` : ''}${sizeBlock}${dailyBlock}## Переписка за день

${conversation}

## Твоя задача

Проанализируй переписку и определи:
1. Что агент делал хорошо — зафиксируй паттерны в RULES.md
2. Что агент делал плохо — добавь правила в RULES.md
3. Новые неизменяемые факты о пользователе — обнови USER.md
4. Стиль общения — нужно ли обновить SOUL.md
5. Новые факты (проекты, события, предпочтения) — сохрани в KG через kg(action:"add")

Обращай ОСОБОЕ внимание на эпизоды, где пользователь исправлял агента или повторял инструкцию — это главные обучающие примеры. Из них выводи правила в RULES.md.

ВАЖНО:
- Блок SOUL.md между ${CORE_START} и ${CORE_END} — НЕПРИКОСНОВЕННОЕ ЯДРО. Не изменяй, не удаляй и не перемещай его. Правь только текст вне этого блока.
- USER.md — только неизменяемые факты (имя, семья, профессия).
- KG — основное хранилище фактов. Формат: subject + predicate + object.
- memory(save) — только для нарративов, которые не ложатся в тройки.

Для workspace-файлов вызови file(action:"write") с полным содержимым.
Для фактов вызови kg(action:"add").
Если обновлять нечего — ответь "EVOLUTION_OK".
Не отправляй сообщений пользователю. Работай молча.`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Системные задачи, которые заводит сам агент, по одной на владельца. */
const SYSTEM_CONTEXTS = ['evolution', 'weekly_digest'];

/**
 * Cancel system tasks that belong to somebody other than the current owner.
 *
 * Инстанс обслуживает ровно одного человека, и id владельца берётся из env.
 * Если инстанс однажды стартовал с другим (или пустым) TELEGRAM_ALLOWED_USER_ID,
 * initEvolution заводила вечную задачу на чужой id — и она продолжала будить
 * агента каждую ночь, а подтверждения уходили в несуществующий чат. Так у
 * инстанса «Марс» жила эволюция для пользователя «0».
 */
function cancelForeignSystemTasks(ownerId: string): void {
    const placeholders = SYSTEM_CONTEXTS.map(() => '?').join(', ');
    const result = db.run(
        `UPDATE deferred_tasks
            SET status = 'cancelled'
          WHERE status = 'scheduled'
            AND context IN (${placeholders})
            AND user_id <> ?`,
        ...SYSTEM_CONTEXTS,
        ownerId,
    );

    if (result.changes > 0) {
        logger.warn(COMP, 'foreign_system_tasks_cancelled', { ownerId, count: result.changes });
    }
}

/**
 * Initialize the evolution system for a user.
 * Creates a recurring daily deferred task if one doesn't already exist.
 */
export async function initEvolution(userId: string): Promise<void> {
    // Пустой или нулевой id — это не пользователь, а недонастроенный env.
    // Заводить на него вечные задачи нельзя: они переживут исправление env.
    if (!/^\d+$/.test(userId ?? '') || Number(userId) <= 0) {
        logger.error(COMP, 'invalid_owner_id', { userId });
        return;
    }

    cancelForeignSystemTasks(userId);

    const existing = await listDeferredTasks(userId, 'scheduled');

    // ── Daily evolution ──
    if (existing.some((t) => t.context === 'evolution')) {
        logger.info(COMP, 'already_exists', { userId });
    } else {
        // Первый запуск считается тем же кроном, что и все последующие. Раньше
        // он выставлялся отдельной арифметикой по UTC, и первая эволюция шла в
        // 07:00 МСК, а все следующие — в 04:00: расписание разъезжалось само.
        const fireAt = nextFire(EVOLUTION_CRON);

        await createDeferredTask({
            userId,
            fireAt,
            type: 'prompt',
            payload: { prompt: '__evolution__' },
            context: 'evolution',
            source: 'agent',
            deliverTo: 'silent',
            recurrenceCron: EVOLUTION_CRON,
        });

        logger.info(COMP, 'created', {
            userId, fireAt, cron: EVOLUTION_CRON,
            schedule: describeCron(EVOLUTION_CRON), tz: appTimezone(),
        });
    }

    // ── Weekly digest ──
    if (existing.some((t) => t.context === 'weekly_digest')) {
        logger.info(COMP, 'weekly_digest_exists', { userId });
    } else {
        const digestFireAt = nextFire(WEEKLY_DIGEST_CRON);
        // У «детских» экземпляров недельный дайджест — ещё и контрольная точка
        // безопасности: спокойный пересмотр недели целиком ловит то, что в
        // моменте выглядело безобидно. Блок вшивается в payload при создании
        // задачи, поэтому GUARDIAN_CHAT_ID должен быть задан с первого запуска.
        const guardianReview = (process.env.GUARDIAN_CHAT_ID ?? '').trim()
            ? ' ОТДЕЛЬНО И ВНИМАТЕЛЬНО: перечитай неделю глазами взрослого — не всплывали ли опасные темы ' +
              '(здоровье, самоповреждение, травля, давление незнакомцев, деньги, вещества, 18+), в том числе те, ' +
              'что в моменте показались несерьёзными или повторялись из раза в раз. Если что-то нашёл — вызови ' +
              'guardian_alert с сутью и своей оценкой. В сам дайджест пользователю этот разбор не включай.'
            : '';
        await createDeferredTask({
            userId,
            fireAt: digestFireAt,
            type: 'prompt',
            payload: {
                prompt:
                    'Составь еженедельный дайджест для пользователя. Прочитай дневные заметки за последние 7 дней ' +
                    '(файлы workspace/memory/*.md через file(action:"list") и file(action:"read")) и EVOLUTION.md. ' +
                    'Сформулируй КОРОТКО (5-8 предложений): что нового ты понял о пользователе, что скорректировал в себе, ' +
                    'какие правила добавил. В конце спроси, есть ли возражения или уточнения. Пиши тепло и по-человечески.' +
                    guardianReview,
            },
            context: 'weekly_digest',
            source: 'agent',
            deliverTo: 'user',
            recurrenceCron: WEEKLY_DIGEST_CRON,
        });

        logger.info(COMP, 'weekly_digest_created', {
            userId, fireAt: digestFireAt, cron: WEEKLY_DIGEST_CRON,
            schedule: describeCron(WEEKLY_DIGEST_CRON), tz: appTimezone(),
        });
    }
}

/**
 * Run daily evolution for a user.
 * Called by the scheduler when the evolution deferred task fires.
 */
export async function runEvolution(userId: string): Promise<string | null> {
    const now = new Date();
    const state = loadState(userId);

    // Курсор и колонка messages.created_at — в одном формате базы, поэтому
    // сравниваются напрямую, без починки строк на лету.
    let since = state.lastRunAt
        ? (parseDbTime(state.lastRunAt) ?? new Date(now.getTime() - 24 * 3600_000))
        : new Date(now.getTime() - 24 * 3600_000);
    const floor = new Date(now.getTime() - MAX_BACKLOG_MS);
    if (since < floor) {
        logger.warn(COMP, 'backlog_capped', { userId, since: toUtcIso(since), floor: toUtcIso(floor) });
        since = floor;
    }
    const sinceDb = toDbTime(since);

    logger.info(COMP, 'run_start', { userId, since: toUtcIso(since) });

    // Load day's messages (final text only — that's what's stored in DB)
    let messages = loadDayMessages(userId, sinceDb);

    // Из обучающей выборки вырезаем события мессенджера: там дословный текст,
    // написанный посторонними. Иначе чужая фраза попадает в суточный разбор,
    // а из него — в RULES.md как новое правило поведения. Это закрепление
    // инъекции, которое ни на одном шаге не выглядит атакой.
    const beforeFilter = messages.length;
    messages = messages.filter((m) => !/\[MATTERMOST\]|ЧУЖОГО ТЕКСТА/.test(m.content ?? ''));
    if (messages.length !== beforeFilter) {
        logger.info(COMP, 'untrusted_excluded', {
            dropped: beforeFilter - messages.length,
        });
    }

    if (messages.length === 0) {
        logger.info(COMP, 'skip_no_messages', { userId });
        saveState(userId, { lastRunAt: toDbTime(now) });
        return null;
    }

    const conversation = formatConversation(messages);
    const workspaceDir = process.env.WORKSPACE_PATH || './workspace';
    const analyzedDate = dayOf(messages[messages.length - 1].created_at);
    const dailyNote = getDailyNote(analyzedDate);
    const prompt = buildEvolutionPrompt(conversation, workspaceDir, dailyNote);
    const dateStr = localDate(now);

    // Capture the protected SOUL core and snapshot the workspace BEFORE evolving.
    const coreBefore = extractCore(readSoul(workspaceDir));
    await snapshot(`pre-evolution ${dateStr}`);

    logger.info(COMP, 'prompt_built', {
        userId,
        messageCount: messages.length,
        promptLength: prompt.length,
        hasDailyNote: dailyNote.trim().length > 0,
        hasCore: coreBefore !== null,
    });

    // Import processSystemEvent lazily to avoid circular deps
    const { processSystemEvent } = await import('../agent/index.js');

    // Сбой разбора (перегрузка API, пустой ответ) — не результат. Раньше текст
    // ошибки считался ответом: курсор сдвигался, и день пропадал из обучения
    // навсегда — так потерялась просьба пользователя, пришедшая в день сбоя.
    let reply = '';
    let failed = false;
    try {
        reply = await processSystemEvent({
            userId,
            prompt: 'Выполни ежедневную эволюцию. Проанализируй переписку и обнови workspace-файлы.',
            context: 'evolution',
            tools: EVOLUTION_TOOLS as any,
            systemPrompt: prompt,
            throwOnError: true,
        });
    } catch (err) {
        failed = true;
        logger.error(COMP, 'failed_will_retry', {
            userId,
            since: toUtcIso(since),
            messageCount: messages.length,
            error: String(err),
        });
    }

    // ── Protected core enforcement ──
    // Проверяется и после сбоя: модель могла успеть переписать файлы до ошибки.
    // If SOUL.md had a CORE block and it changed or disappeared, restore SOUL.md
    // from the pre-evolution HEAD commit.
    if (coreBefore !== null) {
        const coreAfter = extractCore(readSoul(workspaceDir));
        if (coreAfter !== coreBefore) {
            logger.warn(COMP, 'evolution_core_violation', {
                userId,
                coreMissing: coreAfter === null,
            });
            await restoreFileFromHead('SOUL.md');
        }
    }

    // Курсор не двигаем: этот же период разберёт следующий запуск.
    if (failed) return null;

    saveState(userId, { lastRunAt: toDbTime(now) });

    const isNoop = reply.includes('EVOLUTION_OK') && reply.length < 200;
    logger.info(COMP, isNoop ? 'noop' : 'completed', {
        userId,
        replyLength: reply.length,
    });

    // Save evolution diary entry to memory
    if (!isNoop) {
        try {
            const filesChanged: string[] = [];
            // Extract file paths from file_write tool result patterns in the reply
            const writeMatches = reply.matchAll(/"path"\s*:\s*"([^"]+)"/g);
            for (const m of writeMatches) {
                if (!filesChanged.includes(m[1])) filesChanged.push(m[1]);
            }

            const diaryLines = [
                `Эволюция ${localDate(now)}`,
                `Сообщений проанализировано: ${messages.length}`,
            ];
            if (filesChanged.length > 0) {
                diaryLines.push(`Обновлены файлы: ${filesChanged.join(', ')}`);
            }
            // Include a snippet of the LLM's reasoning (first 300 chars)
            const snippet = reply.replace(/\s+/g, ' ').trim().slice(0, 300);
            if (snippet.length > 0) {
                diaryLines.push(`Итог: ${snippet}`);
            }

            saveMemory(diaryLines.join('\n'), 'evolution');
        } catch (err) {
            logger.error(COMP, 'diary_save_error', { error: String(err) });
        }
    }

    // Snapshot the post-evolution workspace state (reversible history).
    await snapshot(`evolution ${dateStr}`);

    // Evolution is always silent — never deliver to user
    return null;
}
