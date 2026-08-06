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
import cronParser from 'cron-parser';
import type { EvolutionState } from './types.js';

const { parseExpression } = cronParser;

/** Next fire time (ISO) for a cron expression, in the process timezone. */
function nextCronFire(cron: string): string {
    try {
        return parseExpression(cron, { currentDate: new Date() }).next().toISOString();
    } catch {
        // Fallback: 24h from now.
        return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    }
}

// Evolution gets only file + kg tools (no sessions, deferred_task, etc.).
const EVOLUTION_TOOLS = TOOLS.filter(
    (t) => t.name === 'file' || t.name === 'kg',
);

const COMP = 'evolution';

// Cron: every day at 04:00 UTC (07:00 Moscow)
const EVOLUTION_CRON = '0 4 * * *';
// Weekly digest: Sunday 12:00 in the local (Moscow) timezone.
const WEEKLY_DIGEST_CRON = '0 12 * * 0';

// Protected SOUL core — content between these markers must survive evolution.
const CORE_START = '<!-- CORE:START -->';
const CORE_END = '<!-- CORE:END -->';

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
function mskDate(dbTime: string): string {
    const d = dbTime.includes('T')
        ? new Date(dbTime.endsWith('Z') || dbTime.includes('+') ? dbTime : dbTime + 'Z')
        : new Date(dbTime.replace(' ', 'T') + 'Z');
    const tz = process.env.TZ || 'Europe/Moscow';
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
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

function loadDayMessages(userId: string, sinceIso: string): { role: string; content: string; created_at: string }[] {
    // Normalize ISO format (with T) to SQLite format (with space) for correct comparison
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
    if (messages.length === 0) return '(Сегодня не было сообщений)';

    return messages
        .map((m) => {
            const time = m.created_at.substring(11, 16); // HH:MM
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

/**
 * Initialize the evolution system for a user.
 * Creates a recurring daily deferred task if one doesn't already exist.
 */
export async function initEvolution(userId: string): Promise<void> {
    const existing = await listDeferredTasks(userId, 'scheduled');

    // ── Daily evolution ──
    if (existing.some((t) => t.context === 'evolution')) {
        logger.info(COMP, 'already_exists', { userId });
    } else {
        // Schedule first run at next 04:00 UTC
        const now = new Date();
        const fireAt = new Date(now);
        fireAt.setUTCHours(4, 0, 0, 0);
        if (fireAt.getTime() <= now.getTime()) {
            fireAt.setUTCDate(fireAt.getUTCDate() + 1);
        }

        await createDeferredTask({
            userId,
            fireAt: fireAt.toISOString(),
            type: 'prompt',
            payload: { prompt: '__evolution__' },
            context: 'evolution',
            source: 'agent',
            deliverTo: 'silent',
            recurrenceCron: EVOLUTION_CRON,
        });

        logger.info(COMP, 'created', { userId, fireAt: fireAt.toISOString(), cron: EVOLUTION_CRON });
    }

    // ── Weekly digest (Sunday 12:00 MSK) ──
    if (existing.some((t) => t.context === 'weekly_digest')) {
        logger.info(COMP, 'weekly_digest_exists', { userId });
    } else {
        const digestFireAt = nextCronFire(WEEKLY_DIGEST_CRON);
        await createDeferredTask({
            userId,
            fireAt: digestFireAt,
            type: 'prompt',
            payload: {
                prompt:
                    'Составь еженедельный дайджест для пользователя. Прочитай дневные заметки за последние 7 дней ' +
                    '(файлы workspace/memory/*.md через file(action:"list") и file(action:"read")) и EVOLUTION.md. ' +
                    'Сформулируй КОРОТКО (5-8 предложений): что нового ты понял о пользователе, что скорректировал в себе, ' +
                    'какие правила добавил. В конце спроси, есть ли возражения или уточнения. Пиши тепло и по-человечески.',
            },
            context: 'weekly_digest',
            source: 'agent',
            deliverTo: 'user',
            recurrenceCron: WEEKLY_DIGEST_CRON,
        });

        logger.info(COMP, 'weekly_digest_created', { userId, fireAt: digestFireAt, cron: WEEKLY_DIGEST_CRON });
    }
}

/**
 * Run daily evolution for a user.
 * Called by the scheduler when the evolution deferred task fires.
 */
export async function runEvolution(userId: string): Promise<string | null> {
    const now = new Date();
    const state = loadState(userId);

    // Determine "since" — last run or 24h ago
    const sinceIso = state.lastRunAt ?? new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

    logger.info(COMP, 'run_start', { userId, since: sinceIso });

    // Load day's messages (final text only — that's what's stored in DB)
    let messages = loadDayMessages(userId, sinceIso);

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
        saveState(userId, { lastRunAt: now.toISOString() });
        return null;
    }

    const conversation = formatConversation(messages);
    const workspaceDir = process.env.WORKSPACE_PATH || './workspace';
    const analyzedDate = mskDate(messages[messages.length - 1].created_at);
    const dailyNote = getDailyNote(analyzedDate);
    const prompt = buildEvolutionPrompt(conversation, workspaceDir, dailyNote);
    const dateStr = now.toISOString().slice(0, 10);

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

    let reply: string;
    try {
        reply = await processSystemEvent({
            userId,
            prompt: 'Выполни ежедневную эволюцию. Проанализируй переписку и обнови workspace-файлы.',
            context: 'evolution',
            tools: EVOLUTION_TOOLS as any,
            systemPrompt: prompt,
        });
    } catch (err) {
        logger.error(COMP, 'execution_error', { userId, error: String(err) });
        saveState(userId, { lastRunAt: now.toISOString() });
        return null;
    }

    // Update state
    saveState(userId, { lastRunAt: now.toISOString() });

    // ── Protected core enforcement ──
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
                `Эволюция ${now.toISOString().slice(0, 10)}`,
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
