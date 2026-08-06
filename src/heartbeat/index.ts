// ---------------------------------------------------------------------------
// Heartbeat — LLM-free failure watchdog.
//
// Every 30 minutes: look for deferred tasks that FAILED since the last check
// and notify the user with a ready-made message (no LLM call). Respects quiet
// hours: nothing is sent before 12:00 local time — failures accumulate and are
// delivered once quiet hours end.
// ---------------------------------------------------------------------------

import { db } from '../db/index.js';
import { logger } from '../logger.js';

const COMP = 'heartbeat';
const INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const QUIET_UNTIL_HOUR = 12; // don't notify before 12:00 local

let sendCallback: ((userId: string, text: string) => Promise<void>) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export function setHeartbeatSendCallback(fn: (userId: string, text: string) => Promise<void>): void {
    sendCallback = fn;
}

// ── State (single-row cursor) ────────────────────────────────────────────

function ensureTable(): void {
    // Легаси-таблица heartbeat_state (до V3) имела другую схему без
    // last_checked_at; её состояние бесполезно — пересоздаём начисто.
    const cols = db.all<{ name: string }>(`PRAGMA table_info(heartbeat_state)`);
    if (cols.length > 0 && !cols.some((c) => c.name === 'last_checked_at')) {
        db.run(`DROP TABLE heartbeat_state`);
    }
    db.run(`
        CREATE TABLE IF NOT EXISTS heartbeat_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_checked_at TEXT NOT NULL
        )
    `);
}

function getCursor(): string | null {
    const row = db.get<{ last_checked_at: string }>(
        'SELECT last_checked_at FROM heartbeat_state WHERE id = 1',
    );
    return row?.last_checked_at ?? null;
}

function setCursor(at: string): void {
    db.run(
        `INSERT INTO heartbeat_state (id, last_checked_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_checked_at = excluded.last_checked_at`,
        at,
    );
}

// ── Helpers ──────────────────────────────────────────────────────────────

/** Current hour (0-23) in the configured timezone. */
function localHour(): number {
    const tz = process.env.TZ || 'Europe/Moscow';
    const hh = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz, hour: '2-digit', hour12: false,
    }).format(new Date());
    return parseInt(hh, 10);
}

interface FailedTask {
    id: string;
    user_id: string;
    context: string | null;
    result: string | null;
    last_attempt_at: string | null;
}

function loadFailedSince(sinceIso: string): FailedTask[] {
    const sinceNormalized = sinceIso.replace('T', ' ').replace('Z', '').replace(/\.\d+$/, '');
    return db.all<FailedTask>(
        `SELECT id, user_id, context, result, last_attempt_at
         FROM deferred_tasks
         WHERE status = 'failed' AND last_attempt_at > ?
         ORDER BY last_attempt_at ASC`,
        sinceNormalized,
    );
}

/** Build the user-facing message for a failed task (no LLM). */
function formatFailure(task: FailedTask): string {
    let detail = '';
    if (task.result) {
        try {
            const parsed = JSON.parse(task.result) as { error?: string; text?: string };
            detail = parsed.error || parsed.text || '';
        } catch {
            detail = task.result;
        }
    }
    detail = detail.replace(/\s+/g, ' ').trim().slice(0, 300);
    const label = task.context || task.id;
    return `⚠ Задача упала: ${label}${detail ? `: ${detail}` : ''}`;
}

// ── Tick ─────────────────────────────────────────────────────────────────

async function tick(): Promise<void> {
    try {
        ensureTable();
        const nowIso = new Date().toISOString();

        // First run: initialize the cursor to now (don't alert on historical failures).
        const cursor = getCursor();
        if (!cursor) {
            setCursor(nowIso);
            return;
        }

        const failed = loadFailedSince(cursor);
        if (failed.length === 0) {
            setCursor(nowIso); // nothing pending — safe to advance
            return;
        }

        // Quiet hours: hold failures (don't advance the cursor) until 12:00 local.
        if (localHour() < QUIET_UNTIL_HOUR) {
            logger.info(COMP, 'quiet_hold', { pending: failed.length });
            return;
        }

        if (!sendCallback) {
            logger.warn(COMP, 'no_send_callback', { pending: failed.length });
            return;
        }

        for (const task of failed) {
            try {
                await sendCallback(task.user_id, formatFailure(task));
                logger.info(COMP, 'failure_notified', { taskId: task.id, context: task.context });
            } catch (err) {
                logger.error(COMP, 'notify_error', { taskId: task.id, error: String(err) });
            }
        }

        setCursor(nowIso);
    } catch (err) {
        logger.error(COMP, 'tick_error', { error: String(err) });
    }
}

// ── Lifecycle ────────────────────────────────────────────────────────────

export function startHeartbeat(): void {
    if (timer) return;
    ensureTable();
    void tick(); // initialize cursor immediately
    timer = setInterval(() => void tick(), INTERVAL_MS);
    logger.info(COMP, 'started', { intervalMs: INTERVAL_MS });
}

export function stopHeartbeat(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
        logger.info(COMP, 'stopped');
    }
}
