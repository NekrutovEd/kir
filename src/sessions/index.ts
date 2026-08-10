// ---------------------------------------------------------------------------
// Session Store — isolates conversation histories into named sessions.
// Ported from OpenClaw's session management architecture.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { db } from '../db/index.js';
import { logger } from '../logger.js';
import { dbNow, toDbTime } from '../time.js';
import { normalizeTimeColumns } from '../db/schema.js';

const COMP = 'sessions';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Session {
    sessionKey: string;
    sessionId: string;
    userId: string;
    label: string;
    parentSessionKey?: string;
    model?: string;
    createdAt: string;
    lastTouchedAt: string;
    metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Schema (called during init)
// ---------------------------------------------------------------------------

function ensureSchema(): void {
    db.run(`
        CREATE TABLE IF NOT EXISTS sessions (
            session_key TEXT PRIMARY KEY,
            session_id TEXT NOT NULL UNIQUE,
            user_id TEXT NOT NULL,
            label TEXT NOT NULL,
            parent_session_key TEXT,
            model TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            last_touched_at TEXT NOT NULL DEFAULT (datetime('now')),
            metadata TEXT
        )
    `);
    db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`);

    // Session summaries — persistent compaction storage
    db.run(`
        CREATE TABLE IF NOT EXISTS session_summaries (
            session_key TEXT PRIMARY KEY,
            summary TEXT NOT NULL,
            last_message_id INTEGER NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
    `);

    // Add session_key column to messages if not exists
    const columns = db.all<{ name: string }>(
        `PRAGMA table_info(messages)`,
    );
    const hasSessionKey = columns.some((c) => c.name === 'session_key');
    if (!hasSessionKey) {
        db.run(`ALTER TABLE messages ADD COLUMN session_key TEXT`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_key, created_at DESC)`);
        logger.info(COMP, 'messages_session_key_added');
    }

    // Add cli_session_id column to sessions if not exists (CLI transport resume).
    const sessionCols = db.all<{ name: string }>(
        `PRAGMA table_info(sessions)`,
    );
    const hasCliSessionId = sessionCols.some((c) => c.name === 'cli_session_id');
    if (!hasCliSessionId) {
        db.run(`ALTER TABLE sessions ADD COLUMN cli_session_id TEXT`);
        logger.info(COMP, 'sessions_cli_session_id_added');
    }

    // Таблицы сессий создаются здесь, а не в общей схеме, поэтому и приводить
    // их отметки времени к единому формату надо здесь же — иначе на старых
    // базах в колонках остаётся смесь ISO и формата SQLite.
    const normalized = normalizeTimeColumns(db.raw, [
        ['sessions', 'created_at'],
        ['sessions', 'last_touched_at'],
        ['session_summaries', 'created_at'],
        ['session_summaries', 'updated_at'],
    ]);
    if (normalized > 0) {
        logger.info(COMP, 'timestamps_normalized', { rows: normalized });
    }
}

let schemaReady = false;

function ensureReady(): void {
    if (!schemaReady) {
        ensureSchema();
        schemaReady = true;
    }
}

// ---------------------------------------------------------------------------
// In-memory active session tracking
// ---------------------------------------------------------------------------

/** Maps userId → currently active sessionKey. */
const activeSessionMap = new Map<string, string>();

// ---------------------------------------------------------------------------
// Session key helpers
// ---------------------------------------------------------------------------

/**
 * Build a session key from userId and label.
 * Format: `tg:<userId>:<label>`
 */
export function buildSessionKey(userId: string, label: string): string {
    return `tg:${userId}:${label}`;
}

/**
 * Extract userId from a session key.
 */
export function extractUserId(sessionKey: string): string | null {
    const parts = sessionKey.split(':');
    if (parts.length >= 2) return parts[1];
    return null;
}

// ---------------------------------------------------------------------------
// CRUD operations
// ---------------------------------------------------------------------------

/**
 * Get or create a session for a user. Default label = "main".
 */
export function getOrCreateSession(userId: string, label: string = 'main'): Session {
    ensureReady();
    const sessionKey = buildSessionKey(userId, label);

    const existing = db.get<{
        session_key: string;
        session_id: string;
        user_id: string;
        label: string;
        parent_session_key: string | null;
        model: string | null;
        created_at: string;
        last_touched_at: string;
        metadata: string | null;
    }>('SELECT * FROM sessions WHERE session_key = ?', sessionKey);

    if (existing) {
        return rowToSession(existing);
    }

    // Create new session
    const sessionId = randomUUID();
    // Тот же формат, что и у DEFAULT (datetime('now')) в схеме: колонка должна
    // остаться однородной, иначе сравнение и сортировка по ней врут.
    const now = dbNow();

    db.run(
        `INSERT INTO sessions (session_key, session_id, user_id, label, created_at, last_touched_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        sessionKey, sessionId, userId, label, now, now,
    );

    logger.info(COMP, 'created', { sessionKey, sessionId, label });

    return {
        sessionKey,
        sessionId,
        userId,
        label,
        createdAt: now,
        lastTouchedAt: now,
    };
}

/**
 * Get a session by key, or undefined if not found.
 */
export function getSession(sessionKey: string): Session | undefined {
    ensureReady();
    const row = db.get<Record<string, unknown>>(
        'SELECT * FROM sessions WHERE session_key = ?', sessionKey,
    );
    return row ? rowToSession(row as any) : undefined;
}

/**
 * List all sessions for a user, sorted by last_touched_at descending.
 */
export function listSessions(userId: string): Session[] {
    ensureReady();
    const rows = db.all<Record<string, unknown>>(
        'SELECT * FROM sessions WHERE user_id = ? ORDER BY last_touched_at DESC',
        userId,
    );
    return rows.map((r) => rowToSession(r as any));
}

/**
 * Switch to a session (creates if not exists). Updates the active session map.
 */
export function switchSession(userId: string, label: string): Session {
    const session = getOrCreateSession(userId, label);
    activeSessionMap.set(userId, session.sessionKey);
    logger.info(COMP, 'switched', { userId, sessionKey: session.sessionKey });
    return session;
}

/**
 * Get the currently active session key for a user. Defaults to "main".
 */
export function getActiveSessionKey(userId: string): string {
    const active = activeSessionMap.get(userId);
    if (active) return active;
    // Default: main session
    const mainKey = buildSessionKey(userId, 'main');
    activeSessionMap.set(userId, mainKey);
    return mainKey;
}

/**
 * Touch a session (update last_touched_at).
 */
export function touchSession(sessionKey: string): void {
    ensureReady();
    db.run(
        `UPDATE sessions SET last_touched_at = ? WHERE session_key = ?`,
        dbNow(),
        sessionKey,
    );
}

// ---------------------------------------------------------------------------
// CLI session id (Claude Agent SDK resume) — one per KIR session.
// ---------------------------------------------------------------------------

/**
 * Get the CLI (Claude Agent SDK) session id to resume for this session, if any.
 */
export function getCliSessionId(sessionKey: string): string | null {
    ensureReady();
    const row = db.get<{ cli_session_id: string | null }>(
        `SELECT cli_session_id FROM sessions WHERE session_key = ?`,
        sessionKey,
    );
    return row?.cli_session_id ?? null;
}

/**
 * Persist the CLI session id returned by the SDK for later resume.
 */
export function setCliSessionId(sessionKey: string, cliSessionId: string | null): void {
    ensureReady();
    db.run(
        `UPDATE sessions SET cli_session_id = ? WHERE session_key = ?`,
        cliSessionId,
        sessionKey,
    );
}

/**
 * Return the session's last_touched_at timestamp (ISO/SQLite datetime), or null.
 */
export function getLastTouchedAt(sessionKey: string): string | null {
    ensureReady();
    const row = db.get<{ last_touched_at: string | null }>(
        `SELECT last_touched_at FROM sessions WHERE session_key = ?`,
        sessionKey,
    );
    return row?.last_touched_at ?? null;
}

/**
 * Delete a session and its messages. Cannot delete "main".
 */
export function deleteSession(sessionKey: string): boolean {
    ensureReady();
    const session = getSession(sessionKey);
    if (!session) return false;
    if (session.label === 'main') return false; // Cannot delete main

    db.run('DELETE FROM messages WHERE session_key = ?', sessionKey);
    db.run('DELETE FROM sessions WHERE session_key = ?', sessionKey);

    // If this was the active session, switch back to main
    if (activeSessionMap.get(session.userId) === sessionKey) {
        activeSessionMap.set(session.userId, buildSessionKey(session.userId, 'main'));
    }

    logger.info(COMP, 'deleted', { sessionKey });
    return true;
}

/**
 * Prune sessions that have been idle longer than maxIdleMs.
 * Does NOT prune "main" sessions.
 * Returns count of pruned sessions.
 */
export function pruneIdleSessions(maxIdleMs: number = 24 * 60 * 60 * 1000): number {
    ensureReady();
    const cutoff = toDbTime(new Date(Date.now() - maxIdleMs));

    // Get sessions to prune (not "main")
    const toPrune = db.all<{ session_key: string }>(
        `SELECT session_key FROM sessions WHERE label != 'main' AND last_touched_at < ?`,
        cutoff,
    );

    for (const row of toPrune) {
        db.run('DELETE FROM messages WHERE session_key = ?', row.session_key);
        db.run('DELETE FROM sessions WHERE session_key = ?', row.session_key);
    }

    if (toPrune.length > 0) {
        logger.info(COMP, 'pruned', { count: toPrune.length });
    }

    return toPrune.length;
}

/**
 * Backfill session_key for existing messages that don't have one.
 * Sets them to the user's main session.
 */
export function migrateExistingMessages(): void {
    ensureReady();
    const result = db.run(
        `UPDATE messages SET session_key = 'tg:' || user_id || ':main' WHERE session_key IS NULL`,
    );
    if (result.changes > 0) {
        logger.info(COMP, 'migrated_messages', { count: result.changes });
    }
}

/**
 * Create a child session (for sub-agents).
 */
export function createChildSession(
    userId: string,
    parentSessionKey: string,
    label: string,
    model?: string,
): Session {
    ensureReady();
    const sessionKey = buildSessionKey(userId, label);
    const sessionId = randomUUID();
    const now = dbNow();

    db.run(
        `INSERT OR REPLACE INTO sessions (session_key, session_id, user_id, label, parent_session_key, model, created_at, last_touched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionKey, sessionId, userId, label, parentSessionKey, model ?? null, now, now,
    );

    logger.info(COMP, 'child_created', { sessionKey, parentSessionKey, label });

    return {
        sessionKey,
        sessionId,
        userId,
        label,
        parentSessionKey,
        model,
        createdAt: now,
        lastTouchedAt: now,
    };
}

// ---------------------------------------------------------------------------
// Session summaries — persistent compaction storage
// ---------------------------------------------------------------------------

export interface SessionSummary {
    sessionKey: string;
    summary: string;
    lastMessageId: number;
}

/**
 * Get the stored compaction summary for a session.
 */
export function getSessionSummary(sessionKey: string): SessionSummary | null {
    ensureReady();
    const row = db.get<{ session_key: string; summary: string; last_message_id: number }>(
        'SELECT session_key, summary, last_message_id FROM session_summaries WHERE session_key = ?',
        sessionKey,
    );
    if (!row) return null;
    return {
        sessionKey: row.session_key,
        summary: row.summary,
        lastMessageId: row.last_message_id,
    };
}

/**
 * Save (upsert) a compaction summary for a session.
 */
export function saveSessionSummary(sessionKey: string, summary: string, lastMessageId: number): void {
    ensureReady();
    db.run(
        `INSERT INTO session_summaries (session_key, summary, last_message_id, created_at, updated_at)
         VALUES (?, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(session_key) DO UPDATE SET
            summary = excluded.summary,
            last_message_id = excluded.last_message_id,
            updated_at = datetime('now')`,
        sessionKey,
        summary,
        lastMessageId,
    );
    logger.info(COMP, 'summary_saved', { sessionKey, lastMessageId, summaryLength: summary.length });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rowToSession(row: {
    session_key: string;
    session_id: string;
    user_id: string;
    label: string;
    parent_session_key: string | null;
    model: string | null;
    created_at: string;
    last_touched_at: string;
    metadata: string | null;
}): Session {
    let metadata: Record<string, unknown> | undefined;
    if (row.metadata) {
        try { metadata = JSON.parse(row.metadata); } catch { /* ignore */ }
    }

    return {
        sessionKey: row.session_key,
        sessionId: row.session_id,
        userId: row.user_id,
        label: row.label,
        parentSessionKey: row.parent_session_key ?? undefined,
        model: row.model ?? undefined,
        createdAt: row.created_at,
        lastTouchedAt: row.last_touched_at,
        metadata,
    };
}
