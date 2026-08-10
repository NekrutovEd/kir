import type Database from 'better-sqlite3';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',
    language TEXT NOT NULL DEFAULT 'ru',
    preferences TEXT
);

CREATE TABLE IF NOT EXISTS user_channels (
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    channel_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(channel, channel_user_id),
    FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'telegram',
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    token_count INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_user_created ON messages(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deferred_tasks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    fire_at TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    context TEXT,
    source TEXT NOT NULL DEFAULT 'user',
    parent_task_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'scheduled',
    result TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TEXT,
    deliver_to TEXT NOT NULL DEFAULT 'user',
    recurrence_cron TEXT,
    recurrence_interval INTEGER,
    FOREIGN KEY(parent_task_id) REFERENCES deferred_tasks(id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_scheduled ON deferred_tasks(status, fire_at);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON deferred_tasks(parent_task_id);

CREATE TABLE IF NOT EXISTS integration_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    service TEXT NOT NULL,
    data TEXT NOT NULL,
    cached_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT,
    data_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_cache_user_service ON integration_cache(user_id, service);

CREATE TABLE IF NOT EXISTS user_secrets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    service TEXT NOT NULL,
    token_type TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT,
    scope TEXT
);
CREATE INDEX IF NOT EXISTS idx_secrets_user_service ON user_secrets(user_id, service);

CREATE TABLE IF NOT EXISTS stt_usage (
    day TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    seconds INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS approval_history (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_input TEXT,
    approval_class TEXT NOT NULL,
    decision TEXT NOT NULL,
    decided_at TEXT NOT NULL DEFAULT (datetime('now')),
    undo_available_until TEXT,
    undo_executed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_approval_history_user ON approval_history(user_id, decided_at DESC);
`;

// ---------------------------------------------------------------------------
// Приведение отметок времени к одному формату
//
// Колонки со временем заполнялись двумя путями: DEFAULT (datetime('now')) даёт
// «2026-08-10 06:53:14», а код на JS писал туда же ISO «2026-08-10T06:53:14.123Z».
// В одной колонке это ломает и сортировку, и сравнение: пробел (0x20) меньше
// буквы «T» (0x54), поэтому строка «2026-08-10 07:00:00» считалась МЕНЬШЕ, чем
// «2026-08-10T06:00:00.000Z», хотя описывает момент на час позже. Из-за этого
// живая сессия могла попасть под очистку по простою, а задача — сравниться не с
// тем порогом.
//
// strftime разбирает оба вида (и смещения вроде +03:00), приводит к UTC и
// возвращает NULL на мусоре — поэтому строки, которые не разобрались, остаются
// нетронутыми, а не обнуляются.
// ---------------------------------------------------------------------------

const TIME_COLUMNS: Array<[table: string, column: string]> = [
    ['deferred_tasks', 'fire_at'],
    ['deferred_tasks', 'created_at'],
    ['deferred_tasks', 'last_attempt_at'],
    ['messages', 'created_at'],
    ['users', 'created_at'],
    ['approval_history', 'decided_at'],
    ['integration_cache', 'cached_at'],
    ['integration_cache', 'expires_at'],
    ['user_secrets', 'created_at'],
    ['user_secrets', 'expires_at'],
];

/**
 * Rewrite legacy ISO timestamps to the canonical SQLite UTC form.
 * Идемпотентно: условие `<>` отсекает уже нормальные строки, так что со
 * второго запуска апдейты не трогают ни одной записи.
 */
export function normalizeTimeColumns(
    db: Database.Database,
    columns: Array<[table: string, column: string]> = TIME_COLUMNS,
): number {
    let changed = 0;

    for (const [table, column] of columns) {
        try {
            const result = db.prepare(
                `UPDATE ${table}
                    SET ${column} = strftime('%Y-%m-%d %H:%M:%S', ${column})
                  WHERE ${column} IS NOT NULL
                    AND strftime('%Y-%m-%d %H:%M:%S', ${column}) IS NOT NULL
                    AND ${column} <> strftime('%Y-%m-%d %H:%M:%S', ${column})`,
            ).run();
            changed += result.changes;
        } catch {
            // Таблицы может не быть на свежей базе — миграция не обязана знать
            // порядок создания.
        }
    }

    return changed;
}

export function runMigrations(db: Database.Database): void {
    db.exec(SCHEMA_SQL);
    normalizeTimeColumns(db);
}
