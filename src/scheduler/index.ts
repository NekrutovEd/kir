import { getDb } from '../db/index.js';
import { logger } from '../logger.js';
import { executeTask } from './executor.js';
import { deliverResult } from './delivery.js';
import { randomUUID } from 'crypto';
import { appTimezone, dbNow, formatHuman, nextCronFire, parseDbTime, toDbTime, toUtcIso } from '../time.js';

// ── Types ────────────────────────────────────────────────────────────

export interface DeferredTask {
    id: string;
    user_id: string;
    created_at: string;
    fire_at: string;
    type: 'prompt' | 'skill' | 'api_call';
    payload: Record<string, unknown>;
    context: string | null;
    source: 'agent' | 'user' | 'task';
    parent_task_id: string | null;
    depth: number;
    status: 'scheduled' | 'running' | 'completed' | 'failed' | 'cancelled';
    result: string | null;
    attempt_count: number;
    last_attempt_at: string | null;
    deliver_to: 'user' | 'silent' | 'agent';
    recurrence_cron: string | null;
    recurrence_interval: number | null;
}

export interface CreateTaskParams {
    userId: string;
    /**
     * Момент запуска. Нормализуется к каноническому UTC ISO при записи, так что
     * вызывающий может передать любой разобранный формат — но передавать сюда
     * строку от модели нельзя: её сначала пропускает через parseUserDateTime
     * инструмент deferred_task, где голое время означает МЕСТНОЕ.
     */
    fireAt: string;
    type: 'prompt' | 'skill' | 'api_call';
    payload: {
        prompt?: string;
        skill_name?: string;
        skill_args?: Record<string, unknown>;
        api_url?: string;
        api_method?: string;
        api_headers?: Record<string, string>;
        api_body?: unknown;
    };
    context?: string;
    source?: 'agent' | 'user' | 'task';
    parentTaskId?: string;
    deliverTo?: 'user' | 'silent' | 'agent';
    recurrenceCron?: string;
    recurrenceInterval?: number;
}

// ── Constants ────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 30_000;
const MAX_TASKS = 10_000;
const MAX_DEPTH = 370;
const MAX_ATTEMPTS = 3;
const BATCH_LIMIT = 10;

// ── Scheduler state ──────────────────────────────────────────────────

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

// ── Helpers ──────────────────────────────────────────────────────────

function rowToTask(row: Record<string, unknown>): DeferredTask {
    return {
        ...row,
        payload: typeof row.payload === 'string' ? JSON.parse(row.payload as string) : row.payload,
    } as DeferredTask;
}

function computeNextFireAt(task: DeferredTask): string | null {
    if (task.recurrence_cron) {
        // Пояс задаётся явно. Раньше cron-parser брал TZ процесса, из-за чего
        // «0 4 * * *» значило 04:00 UTC в комментарии и 04:00 МСК на сервере.
        const next = nextCronFire(task.recurrence_cron, appTimezone());
        if (!next) {
            logger.error('scheduler', 'cron_parse_error', {
                taskId: task.id,
                cron: task.recurrence_cron,
            });
            return null;
        }
        return next;
    }

    if (task.recurrence_interval) {
        return toUtcIso(new Date(Date.now() + task.recurrence_interval * 1000));
    }

    return null;
}

async function createNextOccurrence(task: DeferredTask): Promise<void> {
    const nextFireAt = computeNextFireAt(task);
    if (!nextFireAt) return;

    // Check for existing scheduled task with same context to avoid duplicates
    if (task.context) {
        const db = getDb();
        const existing = db.get<{ id: string }>(
            `SELECT id FROM deferred_tasks WHERE context = ? AND status = 'scheduled' AND user_id = ?`,
            task.context, task.user_id,
        );
        if (existing) {
            logger.info('scheduler', 'recurrence_skipped_duplicate', { context: task.context });
            return;
        }
    }

    await createDeferredTask({
        userId: task.user_id,
        fireAt: nextFireAt,
        type: task.type,
        payload: task.payload as CreateTaskParams['payload'],
        context: task.context ?? undefined,
        source: task.source,
        parentTaskId: task.id,
        deliverTo: task.deliver_to,
        recurrenceCron: task.recurrence_cron ?? undefined,
        recurrenceInterval: task.recurrence_interval ?? undefined,
    });

    logger.info('scheduler', 'recurrence_created', {
        parentTaskId: task.id,
        nextFireAt,
        nextFireAtLocal: formatHuman(new Date(nextFireAt)),
        cron: task.recurrence_cron,
        tz: appTimezone(),
    });
}

// ── Poll loop ────────────────────────────────────────────────────────

async function pollAndExecute(): Promise<void> {
    if (running) return;
    running = true;

    try {
        const db = getDb();

        // Оба операнда — канонический формат базы (UTC «YYYY-MM-DD HH:MM:SS»),
        // поэтому сравнение строк и есть сравнение моментов. Старые записи
        // приведены к нему миграцией normalizeTimeColumns.
        const now = dbNow();
        const rows = db.all<Record<string, unknown>>(
            `SELECT * FROM deferred_tasks
             WHERE status = 'scheduled'
               AND fire_at <= ?
               AND attempt_count < ?
             ORDER BY fire_at ASC LIMIT ?`,
            now,
            MAX_ATTEMPTS,
            BATCH_LIMIT,
        );

        for (const row of rows) {
            const task = rowToTask(row);

            // Mark as running
            db.run(
                `UPDATE deferred_tasks
                 SET status = 'running', attempt_count = attempt_count + 1, last_attempt_at = ?
                 WHERE id = ?`,
                dbNow(),
                task.id,
            );
            task.status = 'running';
            task.attempt_count += 1;

            logger.info('scheduler', 'task_executing', {
                taskId: task.id,
                type: task.type,
                attempt: task.attempt_count,
            });

            try {
                const result = await executeTask(task);

                // Success
                db.run(
                    `UPDATE deferred_tasks SET status = 'completed', result = ? WHERE id = ?`,
                    JSON.stringify(result),
                    task.id,
                );

                logger.info('scheduler', 'task_completed', { taskId: task.id });

                // Deliver result (skip if already delivered by executor, e.g. via processMessage pipeline)
                if (!result.delivered) {
                    try {
                        await deliverResult(task, result);
                    } catch (deliveryErr) {
                        logger.error('scheduler', 'delivery_error', {
                            taskId: task.id,
                            error: String(deliveryErr),
                        });
                    }
                }

                // Handle recurrence
                if (task.recurrence_cron || task.recurrence_interval) {
                    await createNextOccurrence(task);
                }
            } catch (execErr) {
                const errorMsg = execErr instanceof Error ? execErr.message : String(execErr);

                if (task.attempt_count < MAX_ATTEMPTS) {
                    // Retry — set back to scheduled
                    db.run(
                        `UPDATE deferred_tasks SET status = 'scheduled' WHERE id = ?`,
                        task.id,
                    );
                    logger.warn('scheduler', 'task_retry', {
                        taskId: task.id,
                        attempt: task.attempt_count,
                        error: errorMsg,
                    });
                } else {
                    // Final failure
                    db.run(
                        `UPDATE deferred_tasks SET status = 'failed', result = ? WHERE id = ?`,
                        JSON.stringify({ success: false, text: '', error: errorMsg }),
                        task.id,
                    );
                    logger.error('scheduler', 'task_failed', {
                        taskId: task.id,
                        error: errorMsg,
                    });

                    // Notify user about failure via delivery
                    try {
                        await deliverResult(task, {
                            success: false,
                            text: `Задача "${task.context ?? task.id}" провалена после ${MAX_ATTEMPTS} попыток: ${errorMsg}`,
                            error: errorMsg,
                        });
                    } catch {
                        // best-effort notification
                    }
                }
            }
        }
    } catch (err) {
        logger.error('scheduler', 'poll_error', { error: String(err) });
    } finally {
        running = false;
    }
}

// ── Public API ───────────────────────────────────────────────────────

export function startScheduler(): void {
    if (timer) return;

    logger.info('scheduler', 'started', { intervalMs: POLL_INTERVAL_MS });

    // Run once immediately, then on interval
    pollAndExecute();
    timer = setInterval(pollAndExecute, POLL_INTERVAL_MS);
}

export function stopScheduler(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
        logger.info('scheduler', 'stopped');
    }
}

export async function createDeferredTask(params: CreateTaskParams): Promise<DeferredTask> {
    const db = getDb();

    // Validate total task count
    const countRow = db.get<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM deferred_tasks`);
    if (countRow && countRow.cnt >= MAX_TASKS) {
        throw new Error(`Task limit reached (${MAX_TASKS}). Cannot create more tasks.`);
    }

    // Calculate depth
    let depth = 0;
    if (params.parentTaskId) {
        const parent = db.get<{ depth: number }>(
            `SELECT depth FROM deferred_tasks WHERE id = ?`,
            params.parentTaskId,
        );
        if (parent) {
            depth = parent.depth + 1;
        }
        if (depth >= MAX_DEPTH) {
            throw new Error(`Maximum task depth (${MAX_DEPTH}) exceeded.`);
        }
    }

    const id = randomUUID();
    const now = dbNow();

    // Момент запуска приводим к формату базы здесь, в единственной точке
    // записи: дальше по коду fire_at сравнивается напрямую со строкой времени.
    const fireAtInstant = parseDbTime(params.fireAt);
    if (!fireAtInstant) {
        throw new Error(`Invalid fire_at: ${params.fireAt}`);
    }
    const fireAt = toDbTime(fireAtInstant);

    db.run(
        `INSERT INTO deferred_tasks
         (id, user_id, created_at, fire_at, type, payload, context, source,
          parent_task_id, depth, status, attempt_count, deliver_to,
          recurrence_cron, recurrence_interval)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, ?, ?, ?)`,
        id,
        params.userId,
        now,
        fireAt,
        params.type,
        JSON.stringify(params.payload),
        params.context ?? null,
        params.source ?? 'user',
        params.parentTaskId ?? null,
        depth,
        params.deliverTo ?? 'user',
        params.recurrenceCron ?? null,
        params.recurrenceInterval ?? null,
    );

    logger.info('scheduler', 'task_created', {
        taskId: id,
        type: params.type,
        fireAt: toUtcIso(fireAtInstant),
        fireAtLocal: formatHuman(fireAtInstant),
    });

    return {
        id,
        user_id: params.userId,
        created_at: now,
        fire_at: fireAt,
        type: params.type,
        payload: params.payload as Record<string, unknown>,
        context: params.context ?? null,
        source: params.source ?? 'user',
        parent_task_id: params.parentTaskId ?? null,
        depth,
        status: 'scheduled',
        result: null,
        attempt_count: 0,
        last_attempt_at: null,
        deliver_to: params.deliverTo ?? 'user',
        recurrence_cron: params.recurrenceCron ?? null,
        recurrence_interval: params.recurrenceInterval ?? null,
    };
}

export async function listDeferredTasks(
    userId: string,
    status?: string,
    limit = 50,
): Promise<DeferredTask[]> {
    const db = getDb();

    let sql = `SELECT * FROM deferred_tasks WHERE user_id = ?`;
    const params: unknown[] = [userId];

    if (status) {
        sql += ` AND status = ?`;
        params.push(status);
    }

    sql += ` ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = db.all<Record<string, unknown>>(sql, ...params);
    return rows.map(rowToTask);
}

export async function cancelDeferredTask(taskId: string): Promise<boolean> {
    const db = getDb();

    const result = db.run(
        `UPDATE deferred_tasks SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'`,
        taskId,
    );

    if (result.changes > 0) {
        logger.info('scheduler', 'task_cancelled', { taskId });
        return true;
    }

    return false;
}
