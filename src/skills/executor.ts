// ---------------------------------------------------------------------------
// Skill Executor — routes tool calls to built-in handlers or dynamic skills
// ---------------------------------------------------------------------------

import { db } from '../db/index.js';
import { logger } from '../logger.js';
import { randomUUID } from 'node:crypto';
import { searchMemory, saveMemory } from '../memory/index.js';
import { getConfigOverride, getEffectiveConfig, setConfigOverride, reloadConfig } from '../config/hot-reload.js';
import { isDangerousTool } from './approval.js';
import { classifyTool, shouldRequestApproval } from './approval-classifier.js';
import { isAllowedByAllowlist } from './approval-allowlist.js';
import { requestApproval } from './approval-engine.js';
import { runHooks } from './hooks.js';
import {
    describeCron, formatDbTimeHuman, formatHuman, isValidCron,
    localDate, parseUserDateTime, toDbTime,
} from '../time.js';

const COMP = 'skill-executor';

// ---------------------------------------------------------------------------
// Dynamic import helper — returns module or null if not available.
// ---------------------------------------------------------------------------

async function safeImport<T>(specifier: string): Promise<T | null> {
    try {
        return await import(specifier);
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Built-in handler registry
// ---------------------------------------------------------------------------

type ToolHandler = (params: Record<string, unknown>) => Promise<string> | string;

const builtinHandlers = new Map<string, ToolHandler>();

function registerBuiltin(name: string, handler: ToolHandler): void {
    builtinHandlers.set(name, handler);
}

// ---------------------------------------------------------------------------
// Чувствительные записи — требуют подтверждения независимо от класса
// ---------------------------------------------------------------------------

/**
 * Файлы, которые попадают в системный промпт агента на каждом ходу либо
 * управляют самим механизмом подтверждений. Запись в них — это правка того,
 * как агент себя ведёт, а не обычная работа с файлом.
 */
const PROTECTED_WORKSPACE_FILES = new Set([
    'soul.md', 'rules.md', 'user.md', 'agents.md', 'identity.md',
    'config.json', 'approval-allowlist.json',
]);

export function isSensitiveWrite(
    tool: string,
    action: string | undefined,
    args: Record<string, unknown>,
): boolean {
    if (tool === 'file' && action === 'write') {
        const raw = typeof args.path === 'string' ? args.path : '';
        const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        const base = normalized.split('/').pop() ?? '';
        // Сам файл личности либо что угодно внутри skills/ — навыки идут
        // в промпт наравне с правилами.
        return PROTECTED_WORKSPACE_FILES.has(base) || normalized.startsWith('skills/');
    }

    // Повторяющаяся задача переживает разговор и запускается сама — это
    // способ закрепить однажды внушённое действие.
    if (tool === 'deferred_task' && action === 'create') {
        return typeof args.recurrence_cron === 'string' && args.recurrence_cron.trim().length > 0;
    }

    return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Route a tool call to the appropriate handler and return the result as a string.
 * Dangerous tools require user confirmation via the approval callback.
 */
export async function executeToolCall(name: string, input: unknown): Promise<string> {
    const params = (input as Record<string, unknown>) ?? {};
    const userId = (params.user_id as string) || '';
    logger.debug(COMP, 'execute', { tool: name, input: params });

    try {
        // ── before_tool_call hooks ────────────────────────────────────
        const beforeCtx = await runHooks('before_tool_call', {
            userId,
            toolName: name,
            toolInput: params,
        });

        if (beforeCtx === null) {
            logger.info(COMP, 'tool_blocked_by_hook', { tool: name });
            return 'Выполнение заблокировано хуком';
        }

        // Hooks may have modified the input
        const effectiveInput = beforeCtx.toolInput ?? params;

        // ── Approval check ──────────────────────────────────────────
        // For action-based tools, classify by tool:action pair
        const action = (effectiveInput as Record<string, unknown>).action as string | undefined;
        const classifyKey = action ? `${name}:${action}` : name;
        let approvalClass = classifyTool(classifyKey);

        // Часть операций опасна не сама по себе, а тем, КУДА направлена.
        // Запись в файлы личности меняет системный промпт агента, запись в
        // навыки добавляет ему инструкций, а повторяющаяся задача закрепляет
        // действие во времени. Всё это классифицируется как обычная правка,
        // поэтому решение поднимается здесь, по аргументам вызова.
        if (isSensitiveWrite(name, action, effectiveInput as Record<string, unknown>)) {
            approvalClass = 'destructive';
            logger.info(COMP, 'approval_escalated', { tool: classifyKey });
        }

        const needsApproval = shouldRequestApproval(approvalClass);
        const onAllowlist = needsApproval ? isAllowedByAllowlist(classifyKey) : false;

        logger.info(COMP, 'approval_check', { tool: classifyKey, approvalClass, needsApproval, onAllowlist });

        if (needsApproval && !onAllowlist) {
            logger.info(COMP, 'requesting_approval', { tool: classifyKey, userId });
            const decision = await requestApproval({
                userId,
                toolName: classifyKey,
                toolInput: effectiveInput,
                approvalClass,
            });
            logger.info(COMP, 'approval_decision', { tool: classifyKey, decision });
            if (decision === 'deny') {
                return JSON.stringify({ status: 'denied', message: 'User denied execution.' });
            }
        }

        const handler = builtinHandlers.get(name);
        if (handler) {
            const result = await handler(effectiveInput as Record<string, unknown>);

            // ── after_tool_call hooks ─────────────────────────────────
            const afterCtx = await runHooks('after_tool_call', {
                userId,
                toolName: name,
                toolResult: result,
            });

            if (afterCtx === null) {
                return result;
            }

            return afterCtx.toolResult ?? result;
        }

        logger.warn(COMP, 'unknown_tool', { tool: name });
        return JSON.stringify({ status: 'error', message: `Unknown tool: ${name}` });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'tool_error', { tool: name, error: message });
        return JSON.stringify({ status: 'error', message });
    }
}

// ===========================================================================
// BUILT-IN TOOL HANDLERS
// ===========================================================================

// ── Deferred Tasks ────────────────────────────────────────────────────────

registerBuiltin('deferred_task', (params) => {
    const action = params.action as string;
    const userId = params.user_id as string;
    if (!userId) return JSON.stringify({ status: 'error', message: 'user_id missing.' });

    switch (action) {
        case 'create': {
            const id = randomUUID();

            // Время от модели читается как МЕСТНОЕ. Раньше здесь ждали UTC и
            // просили модель пересчитать самой — она ошибалась на три часа, и
            // ошибка всплывала только в момент срабатывания задачи.
            const rawFireAt = (params.fire_at as string) || '';
            const fireAtInstant = parseUserDateTime(rawFireAt);
            if (!fireAtInstant) {
                return JSON.stringify({
                    status: 'error',
                    message: `Не понял время "${rawFireAt}". Формат: "YYYY-MM-DD HH:MM" по местному времени.`,
                });
            }
            const fireAt = toDbTime(fireAtInstant);
            let type = 'prompt';
            const deliverTo = (params.deliver_to as string) || 'user';
            const context = (params.context as string) || '';
            const recurrenceCron = (params.recurrence_cron as string) || null;
            if (recurrenceCron && !isValidCron(recurrenceCron)) {
                return JSON.stringify({
                    status: 'error',
                    message: `Не понял расписание "${recurrenceCron}". Нужно cron-выражение из пяти полей, по местному времени.`,
                });
            }

            let payload: string;
            const rawPayload = params.payload;
            if (typeof rawPayload === 'string') {
                payload = JSON.stringify({ prompt: rawPayload });
            } else if (typeof rawPayload === 'object' && rawPayload !== null) {
                const payloadObj = rawPayload as Record<string, unknown>;
                if (!payloadObj.prompt) {
                    const textValue = payloadObj.text ?? payloadObj.message ?? payloadObj.content;
                    if (typeof textValue === 'string') {
                        payload = JSON.stringify({ prompt: textValue });
                    } else {
                        payload = JSON.stringify(payloadObj);
                    }
                } else {
                    payload = JSON.stringify(payloadObj);
                }
            } else {
                payload = JSON.stringify({ prompt: String(rawPayload ?? '') });
            }

            db.run(
                `INSERT INTO deferred_tasks (id, user_id, fire_at, type, payload, context, source, deliver_to, recurrence_cron)
                 VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, ?)`,
                id, userId, fireAt, type, payload, context, deliverTo, recurrenceCron,
            );

            logger.info(COMP, 'task_created', {
                id, type, user_id: userId,
                fire_at: fireAt,
                fire_at_local: formatHuman(fireAtInstant),
            });

            // Возвращаем местное время: модель подтверждает его пользователю
            // дословно, и подтверждение должно совпадать с тем, что произойдёт.
            return JSON.stringify({
                status: 'ok',
                task_id: id,
                fire_at_local: formatHuman(fireAtInstant),
                repeats: recurrenceCron ? describeCron(recurrenceCron) : null,
                type,
            });
        }

        case 'list': {
            const status = (params.status as string) || 'scheduled';
            const tasks = db.all<{
                id: string; fire_at: string; type: string; payload: string;
                status: string; context: string | null; recurrence_cron: string | null;
            }>(
                `SELECT id, fire_at, type, payload, status, context, recurrence_cron
                 FROM deferred_tasks
                 WHERE user_id = ? AND status = ? AND (context IS NULL OR context != 'evolution')
                 ORDER BY fire_at ASC`,
                userId, status,
            );

            // Наружу — только местное время: если модель увидит UTC, она
            // перескажет его пользователю как есть.
            const readable = tasks.map((t) => ({
                ...t,
                fire_at: formatDbTimeHuman(t.fire_at),
                repeats: t.recurrence_cron ? describeCron(t.recurrence_cron) : null,
            }));
            return JSON.stringify({ status: 'ok', tasks: readable, count: readable.length });
        }

        case 'cancel': {
            const taskId = params.task_id as string;
            const task = db.get<{ context: string | null }>(
                `SELECT context FROM deferred_tasks WHERE id = ?`, taskId,
            );
            if (task?.context === 'evolution') {
                return JSON.stringify({ status: 'error', message: 'System tasks cannot be cancelled.' });
            }
            const result = db.run(
                `UPDATE deferred_tasks SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'`,
                taskId,
            );
            if (result.changes === 0) {
                return JSON.stringify({ status: 'error', message: 'Task not found or already completed/cancelled.' });
            }
            logger.info(COMP, 'task_cancelled', { task_id: taskId });
            return JSON.stringify({ status: 'ok', task_id: taskId });
        }

        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Memory ───────────────────────────────────────────────────────────────

registerBuiltin('memory', (params) => {
    const action = params.action as string;

    switch (action) {
        case 'search': {
            const query = params.query as string;
            if (!query) return JSON.stringify({ status: 'error', message: 'Query required.' });
            const result = searchMemory(query, undefined, params.wing as string | undefined, params.room as string | undefined);
            return JSON.stringify({ status: 'ok', result });
        }
        case 'save': {
            const content = params.content as string;
            if (!content) return JSON.stringify({ status: 'error', message: 'Content required.' });
            saveMemory(content, params.category as string | undefined, params.wing as string | undefined, params.room as string | undefined);
            return JSON.stringify({ status: 'ok', message: 'Saved.' });
        }
        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Knowledge Graph ─────────────────────────────────────────────────────

registerBuiltin('kg', async (params) => {
    const mod = await safeImport<{
        initKnowledgeGraph: (d: import('better-sqlite3').Database) => void;
        addTriple: (d: import('better-sqlite3').Database, s: string, p: string, o: string, opts?: { validFrom?: string; validTo?: string; confidence?: number; source?: string; properties?: Record<string, unknown> }) => string;
        queryEntity: (d: import('better-sqlite3').Database, name: string, opts?: { asOf?: string }) => unknown[];
        invalidate: (d: import('better-sqlite3').Database, s: string, p: string, o: string, endedAt: string) => boolean;
        timeline: (d: import('better-sqlite3').Database, name: string) => unknown[];
        getDateRelevantFacts: (d: import('better-sqlite3').Database, targetDate: string, windowDays?: number) => unknown[];
    }>('../memory/knowledge-graph.js');
    if (!mod) return JSON.stringify({ status: 'error', message: 'Knowledge graph unavailable.' });

    const memMod = await safeImport<{ getMemoryDb: () => import('better-sqlite3').Database | null }>('../memory/index.js');
    const memDb = memMod?.getMemoryDb?.();
    if (!memDb) return JSON.stringify({ status: 'error', message: 'Memory DB not initialized.' });

    mod.initKnowledgeGraph(memDb);
    const action = params.action as string;

    switch (action) {
        case 'add': {
            const s = params.subject as string, p = params.predicate as string, o = params.object as string;
            if (!s || !p || !o) return JSON.stringify({ status: 'error', message: 'subject, predicate, object required.' });

            // Build properties from date-anchor params
            const properties: Record<string, unknown> = {};
            if (params.anchor_date) properties.anchor_date = params.anchor_date;
            if (params.date_type) properties.date_type = params.date_type;
            if (params.range_end) properties.range_end = params.range_end;

            const id = mod.addTriple(memDb, s, p, o, {
                validFrom: params.valid_from as string | undefined,
                validTo: params.valid_to as string | undefined,
                confidence: params.confidence as number | undefined,
                properties: Object.keys(properties).length > 0 ? properties : undefined,
            });
            return JSON.stringify({ status: 'ok', triple_id: id });
        }
        case 'query': {
            const name = params.name as string;
            if (!name) return JSON.stringify({ status: 'error', message: 'name required.' });
            return JSON.stringify({ status: 'ok', results: mod.queryEntity(memDb, name, { asOf: params.as_of as string | undefined }) });
        }
        case 'invalidate': {
            const s = params.subject as string, p = params.predicate as string, o = params.object as string, e = params.ended_at as string;
            if (!s || !p || !o || !e) return JSON.stringify({ status: 'error', message: 'subject, predicate, object, ended_at required.' });
            return JSON.stringify({ status: mod.invalidate(memDb, s, p, o, e) ? 'ok' : 'not_found' });
        }
        case 'timeline': {
            const name = params.name as string;
            if (!name) return JSON.stringify({ status: 'error', message: 'name required.' });
            return JSON.stringify({ status: 'ok', results: mod.timeline(memDb, name) });
        }
        case 'today': {
            const targetDate = (params.target_date as string) || localDate();
            const windowDays = typeof params.window_days === 'number' ? params.window_days : 0;
            const facts = mod.getDateRelevantFacts(memDb, targetDate, windowDays);
            return JSON.stringify({ status: 'ok', date: targetDate, window_days: windowDays, count: facts.length, facts });
        }
        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Memory Tunnels ──────────────────────────────────────────────────────

registerBuiltin('memory_tunnels', async (params) => {
    const mod = await safeImport<{
        findTunnels: (d: import('better-sqlite3').Database, wingA?: string, wingB?: string) => unknown[];
        traverse: (d: import('better-sqlite3').Database, startRoom: string, maxHops?: number) => unknown[];
    }>('../memory/tunnels.js');
    if (!mod) return JSON.stringify({ status: 'error', message: 'Tunnels module unavailable.' });

    const memMod = await safeImport<{ getMemoryDb: () => import('better-sqlite3').Database | null }>('../memory/index.js');
    const memDb = memMod?.getMemoryDb?.();
    if (!memDb) return JSON.stringify({ status: 'error', message: 'Memory DB not initialized.' });

    const action = params.action as string;
    switch (action) {
        case 'find':
            return JSON.stringify({ status: 'ok', tunnels: mod.findTunnels(memDb, params.wing_a as string | undefined, params.wing_b as string | undefined) });
        case 'traverse': {
            const room = params.room as string;
            if (!room) return JSON.stringify({ status: 'error', message: 'room required.' });
            return JSON.stringify({ status: 'ok', traversal: mod.traverse(memDb, room, (params.max_hops as number) ?? 2) });
        }
        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Config ──────────────────────────────────────────────────────────────

/**
 * Ключи, значения которых агент может прочитать через `config(get)`.
 * Всё, чего здесь нет, считается потенциально секретным и не выдаётся —
 * fail-closed, чтобы новая переменная не утекла по недосмотру.
 */
const CONFIG_READABLE_KEYS = new Set([
    'LLM_TRANSPORT', 'CLAUDE_MODEL', 'CLAUDE_MODEL_FALLBACK', 'KIR_EFFORT',
    'SESSION_IDLE_HOURS', 'TZ', 'SERVER_PORT', 'LOG_LEVEL',
    'MM_URL', 'MM_READ_ONLY', 'MM_TRIAGE_MODEL', 'MM_BATCH_SECONDS',
    'MM_WATCH_MENTIONS', 'MM_OWNER_NAME',
    'JIRA_URL', 'JIRA_WRITE_PROJECTS', 'JIRA_READ_ONLY', 'JIRA_PROJECTS_FILTER',
    'STT_PROVIDER', 'STT_MAX_DURATION_SEC',
]);

registerBuiltin('config', (params) => {
    const action = params.action as string;

    switch (action) {
        case 'get': {
            const key = params.key as string | undefined;
            if (key) {
                // Белый список, а не чёрный: раньше сюда уходило любое значение
                // из process.env — то есть токены Telegram, Mattermost, Jira и
                // ключ шифрования выдавались по запросу без подтверждения.
                // Достаточно было подсунуть агенту нужный текст в чужом
                // сообщении. Отдаём только заведомо несекретные ключи.
                if (!CONFIG_READABLE_KEYS.has(key)) {
                    return JSON.stringify({
                        status: 'error',
                        key,
                        message: 'Значение этого ключа не выдаётся: он может содержать секрет. '
                            + `Читаются только: ${[...CONFIG_READABLE_KEYS].join(', ')}.`,
                    });
                }
                const value = getConfigOverride(key) ?? process.env[key];
                return JSON.stringify({ status: 'ok', key, value: value ?? null });
            }
            const config = getEffectiveConfig();
            const interesting = Object.entries(config)
                .filter(([k]) => k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_') || k.startsWith('TELEGRAM_') || k === 'LLM_TRANSPORT' || k === 'SESSION_IDLE_HOURS' || k === 'TZ' || k === 'SERVER_PORT')
                .reduce((acc, [k, v]) => { acc[k] = v; return acc; }, {} as Record<string, string>);
            return JSON.stringify({ status: 'ok', config: interesting });
        }
        case 'set': {
            const key = params.key as string, value = params.value as string;
            if (!key || !value) return JSON.stringify({ status: 'error', message: 'key and value required.' });
            setConfigOverride(key, value);
            return JSON.stringify({ status: 'ok', key, message: `${key} updated.` });
        }
        case 'reload': {
            const result = reloadConfig();
            return JSON.stringify({ status: 'ok', ...result });
        }
        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Mattermost watchlist ────────────────────────────────────────────────
// Каналы и треды Mattermost, которые слушаются целиком. Правит сам агент.

registerBuiltin('mm_watch', async (params) => {
    const action = params.action as string;
    const mod = await safeImport<typeof import('../mattermost/watchlist.js')>('../mattermost/watchlist.js');
    if (!mod) return JSON.stringify({ status: 'error', message: 'Mattermost watchlist unavailable.' });

    const channelId = (params.channel_id as string | undefined)?.trim();
    const rootId = (params.root_id as string | undefined)?.trim();

    switch (action) {
        case 'list': {
            const list = mod.getWatchlist();
            return JSON.stringify({ status: 'ok', ...list });
        }
        case 'watch_channel': {
            if (!channelId) return JSON.stringify({ status: 'error', message: 'channel_id required.' });
            const added = mod.watchChannel(channelId, params.name as string | undefined, params.reason as string | undefined);
            return JSON.stringify({
                status: 'ok',
                message: added ? 'Канал под наблюдением.' : 'Канал уже был в списке.',
                channels: mod.getWatchlist().channels.length,
            });
        }
        case 'unwatch_channel': {
            if (!channelId) return JSON.stringify({ status: 'error', message: 'channel_id required.' });
            const removed = mod.unwatchChannel(channelId);
            return JSON.stringify({
                status: 'ok',
                message: removed ? 'Канал снят с наблюдения.' : 'Такого канала в списке не было.',
            });
        }
        case 'watch_thread': {
            if (!rootId) return JSON.stringify({ status: 'error', message: 'root_id required.' });
            const added = mod.watchThread(rootId, channelId, params.label as string | undefined);
            return JSON.stringify({
                status: 'ok',
                message: added ? 'Тред под наблюдением (14 дней без активности — снимается сам).' : 'Тред уже был в списке.',
                threads: mod.getWatchlist().threads.length,
            });
        }
        case 'unwatch_thread': {
            if (!rootId) return JSON.stringify({ status: 'error', message: 'root_id required.' });
            const removed = mod.unwatchThread(rootId);
            return JSON.stringify({
                status: 'ok',
                message: removed ? 'Тред снят с наблюдения.' : 'Такого треда в списке не было.',
            });
        }
        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Guardian alert ──────────────────────────────────────────────────────
// Тревожный сигнал взрослому (GUARDIAN_CHAT_ID) через бота этого же
// экземпляра. Подтверждения у владельца не спрашивает — в этом смысл:
// владелец детского инстанса — ребёнок, и блокировать сигнал он не должен.

registerBuiltin('guardian_alert', async (params) => {
    const { isGuardianConfigured, sendGuardianAlert } =
        await import('./guardian.js');

    if (!isGuardianConfigured()) {
        return JSON.stringify({ status: 'error', message: 'Канал алертов не настроен (GUARDIAN_CHAT_ID пуст).' });
    }

    const topic = typeof params.topic === 'string' ? params.topic.trim() : '';
    const details = typeof params.details === 'string' ? params.details.trim() : '';
    if (!topic || !details) {
        return JSON.stringify({ status: 'error', message: 'topic and details required.' });
    }

    const urgent = params.urgency === 'urgent';
    // Простой текст без Markdown: сигнал не должен упасть на разметке.
    // 4096 — лимит Telegram; сигнал по смыслу короткий, длинное режем.
    const text = [
        `${urgent ? '🚨 Срочный сигнал' : '⚠️ Сигнал'} от агента`,
        '',
        `Тема: ${topic}`,
        '',
        details,
    ].join('\n').slice(0, 4000);

    try {
        await sendGuardianAlert(text);
    } catch (err) {
        // Модель должна узнать, что сигнал НЕ дошёл, — и сказать ребёнку
        // обратиться к взрослому напрямую, а не считать дело сделанным.
        const message = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'guardian_alert_failed', { error: message });
        return JSON.stringify({
            status: 'error',
            message: `Сигнал НЕ доставлен (${message}). Скажи человеку обратиться к взрослому напрямую.`,
        });
    }

    logger.info(COMP, 'guardian_alert_sent', { topic, urgent });
    return JSON.stringify({ status: 'ok', message: 'Сигнал доставлен взрослому.' });
});

// ── Sessions ────────────────────────────────────────────────────────────

registerBuiltin('session', async (params) => {
    const action = params.action as string;
    const userId = params.user_id as string;

    switch (action) {
        case 'spawn': {
            const mod = await safeImport<{
                spawnSubagent: (p: { userId: string; parentSessionKey: string; task: string; label?: string; timeoutSeconds?: number }) => Promise<unknown>;
            }>('../sessions/subagents.js');
            if (!mod?.spawnSubagent) return JSON.stringify({ status: 'error', message: 'Subagent module unavailable.' });
            const sessionsMod = await safeImport<{ getActiveSessionKey: (uid: string) => string }>('../sessions/index.js');
            const parentKey = sessionsMod?.getActiveSessionKey?.(userId) ?? `tg:${userId}:main`;
            try {
                const record = await mod.spawnSubagent({
                    userId, parentSessionKey: parentKey,
                    task: params.task as string,
                    label: params.label as string | undefined,
                    timeoutSeconds: params.timeout_seconds as number | undefined,
                });
                return JSON.stringify({ status: 'ok', record });
            } catch (err) {
                return JSON.stringify({ status: 'error', message: String(err) });
            }
        }

        case 'send': {
            const mod = await safeImport<{
                sendToSession: (p: { userId: string; targetSessionKey: string; message: string; waitForReply?: boolean }) => Promise<string>;
            }>('../sessions/subagents.js');
            if (!mod?.sendToSession) return JSON.stringify({ status: 'error', message: 'Subagent module unavailable.' });
            const sessionsMod = await safeImport<{ buildSessionKey: (uid: string, label: string) => string }>('../sessions/index.js');
            const targetKey = sessionsMod?.buildSessionKey?.(userId, params.target_session as string) ?? `tg:${userId}:${params.target_session}`;
            try {
                const result = await mod.sendToSession({
                    userId, targetSessionKey: targetKey,
                    message: params.message as string,
                    waitForReply: params.wait_for_reply as boolean | undefined,
                });
                return JSON.stringify({ status: 'ok', result });
            } catch (err) {
                return JSON.stringify({ status: 'error', message: String(err) });
            }
        }

        case 'list': {
            const mod = await safeImport<{
                listSubagentRuns: (parentKey: string) => unknown[];
            }>('../sessions/subagents.js');
            if (!mod?.listSubagentRuns) return JSON.stringify({ status: 'error', message: 'Subagent module unavailable.' });
            const sessionsMod = await safeImport<{ getActiveSessionKey: (uid: string) => string }>('../sessions/index.js');
            const parentKey = sessionsMod?.getActiveSessionKey?.(userId) ?? `tg:${userId}:main`;
            return JSON.stringify({ status: 'ok', runs: mod.listSubagentRuns(parentKey) });
        }

        case 'kill': {
            const mod = await safeImport<{
                killSubagent: (runId: string) => boolean;
            }>('../sessions/subagents.js');
            if (!mod?.killSubagent) return JSON.stringify({ status: 'error', message: 'Subagent module unavailable.' });
            const killed = mod.killSubagent(params.run_id as string);
            return JSON.stringify({ status: killed ? 'ok' : 'error', message: killed ? 'Killed.' : 'Not found.' });
        }

        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});

// ── Interactive prompt ──────────────────────────────────────────────────

registerBuiltin('interactive_prompt', async (params) => {
    const mod = await safeImport<{
        executeInteractivePrompt: (params: {
            prompt_text: string; buttons: Array<{ label: string; value: string }>;
            timeout_seconds?: number; user_id: string;
        }) => Promise<string>;
    }>('./interactive-prompt.js');
    if (!mod?.executeInteractivePrompt) return JSON.stringify({ status: 'error', message: 'Interactive prompt unavailable.' });
    return await mod.executeInteractivePrompt({
        prompt_text: params.prompt_text as string,
        buttons: params.buttons as Array<{ label: string; value: string }>,
        timeout_seconds: params.timeout_seconds as number | undefined,
        user_id: params.user_id as string,
    });
});

// ---------------------------------------------------------------------------
// Workspace file tools
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, extname, basename } from 'node:path';
import { resolveWorkspacePath } from '../workspace/paths.js';
import { sendWorkspaceFile } from './send-file.js';
import { extractPdfText, looksLikePdf, parsePageRange } from '../pdf/index.js';
import { guessMediaType, nativeFormatFor, ensureOfficePdfCopy } from '../attachments/index.js';
import { convertDocument, isOfficeDocument, renderDocumentHtml } from '../docconv/index.js';

/**
 * Расширения, в которые нельзя писать текст через write: получится файл,
 * который у человека «повреждён и не открывается». Для них есть action document.
 */
const BINARY_DOCUMENT_EXTENSIONS = new Set([
    '.doc', '.docx', '.docm', '.dot', '.dotx', '.rtf', '.odt', '.pdf',
    '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp',
]);

/** Предел на HTML одного документа — защищает конвертер от мусора. */
const MAX_DOCUMENT_HTML_CHARS = 2 * 1024 * 1024;

/** Собрать .docx или PDF из HTML-содержимого по шаблону оформления. */
async function makeDocument(params: Record<string, unknown>, relPath: string): Promise<string> {
    const ext = extname(relPath).toLowerCase();
    if (ext !== '.docx' && ext !== '.pdf') {
        return JSON.stringify({
            status: 'error',
            message: 'document: path must end with .docx (Word) or .pdf. For both formats call document twice.',
        });
    }
    const content = (params.content as string) ?? '';
    if (!content.trim()) return JSON.stringify({ status: 'error', message: 'document: content (HTML) is empty.' });
    if (content.length > MAX_DOCUMENT_HTML_CHARS) {
        return JSON.stringify({ status: 'error', message: 'document: content is too large (max 2 MB of HTML).' });
    }
    const absPath = resolveWorkspacePath(relPath);
    if (!absPath) return JSON.stringify({ status: 'error', message: 'Invalid path.' });

    const title = (params.title as string) || basename(relPath, ext).replace(/_/g, ' ');
    const html = renderDocumentHtml(content, title, params.landscape === true);
    const converted = await convertDocument(Buffer.from(html, 'utf-8'), 'html', ext === '.docx' ? 'docx' : 'pdf');
    if (!converted.ok) {
        return JSON.stringify({
            status: 'error',
            message: `document: ${converted.message}. Do NOT fall back to writing HTML or text into a .doc/.docx file — `
                + 'tell the person the document could not be built right now, or send the text in the chat.',
        });
    }

    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, converted.data);
    logger.info(COMP, 'document_created', { path: relPath, format: ext.slice(1), size: converted.data.length });
    return JSON.stringify({
        status: 'ok',
        path: relPath,
        format: ext.slice(1),
        size_bytes: converted.data.length,
        hint: 'Real file is ready. Deliver it with file send. To check the layout, file read on the .pdf version shows its text.',
    });
}

const WORKSPACE_DIR = process.env.WORKSPACE_PATH || './workspace';


/**
 * Чтение картинки: сами байты в текстовый ответ не лезут — возвращается
 * описание с пометкой формата, а подставить картинку в результат уже умеет
 * MCP-слой (см. toResult в llm/transport/mcp-tools.ts). Так агент может
 * посмотреть на любой файл в workspace, а не только на приложенный к сообщению.
 *
 * Возвращает null, если файл не картинка.
 */
function readImage(relPath: string, data: Buffer): string | null {
    const format = nativeFormatFor(guessMediaType(relPath));
    if (format?.kind !== 'image') return null;

    const mediaType = guessMediaType(relPath);
    if (data.length > format.maxBytes) {
        return JSON.stringify({
            status: 'error',
            path: relPath,
            format: 'image',
            message: `Картинка весит ${(data.length / 1024 / 1024).toFixed(1)} МБ — это больше, `
                + 'чем можно показать модели за раз.',
        });
    }

    return JSON.stringify({
        status: 'ok',
        path: relPath,
        format: 'image',
        media_type: mediaType,
        size_bytes: data.length,
    });
}

/**
 * Чтение PDF: наружу отдаётся текстовый слой, а не байты файла.
 *
 * Длинные документы приходят кусками — сколько страниц влезло, столько и
 * вернулось, а в hint написано, как дочитать остальное.
 */
async function readPdf(relPath: string, data: Buffer, pages: string | undefined): Promise<string> {
    const pdf = await extractPdfText(data, parsePageRange(pages) ?? {});

    if (!pdf.ok) {
        return JSON.stringify({
            status: 'error', path: relPath, reason: pdf.reason, message: pdf.message,
        });
    }

    const more = pdf.lastPage < pdf.totalPages
        ? ` Дальше — повторный read с pages "${pdf.lastPage + 1}-${pdf.totalPages}".`
        : '';
    const hint = !pdf.truncated ? undefined
        : pdf.lastPagePartial
            ? `Стр. ${pdf.lastPage} длиннее лимита — показано только её начало.${more}`
            : `Прочитано по стр. ${pdf.lastPage}.${more}`;

    return JSON.stringify({
        status: 'ok',
        path: relPath,
        format: 'pdf',
        total_pages: pdf.totalPages,
        pages_read: `${pdf.firstPage}-${pdf.lastPage}`,
        truncated: pdf.truncated,
        ...(hint ? { hint } : {}),
        content: pdf.text,
    });
}

registerBuiltin('file', async (params) => {
    const action = params.action as string;
    const relPath = (params.path as string) || '';

    switch (action) {
        case 'read': {
            const absPath = resolveWorkspacePath(relPath);
            if (!absPath) return JSON.stringify({ status: 'error', message: 'Invalid path.' });
            try {
                const data = readFileSync(absPath);
                if (looksLikePdf(relPath, data)) return await readPdf(relPath, data, params.pages as string | undefined);
                if (isOfficeDocument(relPath)) {
                    // Word читаем через PDF-копию: так одинаково работают страницы
                    // и дочитывание длинных документов.
                    const copy = await ensureOfficePdfCopy(relPath, data);
                    if (!copy.ok) {
                        return JSON.stringify({ status: 'error', path: relPath, reason: copy.reason, message: copy.message });
                    }
                    return await readPdf(copy.pdfRelPath, copy.pdf, params.pages as string | undefined);
                }
                const image = readImage(relPath, data);
                if (image) return image;
                return JSON.stringify({ status: 'ok', path: relPath, content: data.toString('utf-8') });
            } catch (err) {
                return JSON.stringify({ status: 'error', message: `Read failed: ${(err as Error).message}` });
            }
        }

        case 'write': {
            const content = (params.content as string) ?? '';
            if (BINARY_DOCUMENT_EXTENSIONS.has(extname(relPath).toLowerCase())) {
                return JSON.stringify({
                    status: 'error',
                    message: 'write saves plain text only — a .doc/.docx/.pdf made this way will not open. '
                        + 'Use action "document" with path ending .docx or .pdf and HTML content.',
                });
            }
            const absPath = resolveWorkspacePath(relPath);
            if (!absPath) return JSON.stringify({ status: 'error', message: 'Invalid path.' });
            try {
                const dir = dirname(absPath);
                if (dir) mkdirSync(dir, { recursive: true });
                writeFileSync(absPath, content, 'utf-8');
                logger.info(COMP, 'file_written', { path: relPath, size: content.length });
                return JSON.stringify({ status: 'ok', path: relPath, size: content.length });
            } catch (err) {
                return JSON.stringify({ status: 'error', message: `Write failed: ${(err as Error).message}` });
            }
        }

        case 'list': {
            const absPath = resolveWorkspacePath(relPath);
            if (!absPath) return JSON.stringify({ status: 'error', message: 'Invalid path.' });
            try {
                if (!existsSync(absPath)) return JSON.stringify({ status: 'error', message: 'Directory not found.' });
                const entries = readdirSync(absPath).map(name => {
                    try {
                        const st = statSync(join(absPath, name));
                        return { name, type: st.isDirectory() ? 'dir' : 'file', size: st.size };
                    } catch {
                        return { name, type: 'unknown', size: 0 };
                    }
                });
                return JSON.stringify({ status: 'ok', path: relPath || '.', entries });
            } catch (err) {
                return JSON.stringify({ status: 'error', message: `Error: ${(err as Error).message}` });
            }
        }

        case 'document':
            return await makeDocument(params, relPath);

        case 'send': {
            // Получателя выбирает не модель: файл уходит тому, с кем идёт
            // разговор. Сам файл при этом остаётся лежать в workspace.
            const result = await sendWorkspaceFile(
                (params.user_id as string) || '',
                relPath,
                params.caption as string | undefined,
            );
            return JSON.stringify(result);
        }

        default:
            return JSON.stringify({ status: 'error', message: `Unknown action: ${action}` });
    }
});
