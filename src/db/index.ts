import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runMigrations } from './schema.js';

let _db: Database.Database | null = null;

class DB {
    private instance: Database.Database;

    constructor(instance: Database.Database) {
        this.instance = instance;
    }

    /** Execute a statement that modifies data (INSERT, UPDATE, DELETE). */
    run(sql: string, ...params: unknown[]): Database.RunResult {
        return this.instance.prepare(sql).run(...params);
    }

    /** Fetch a single row. */
    get<T = unknown>(sql: string, ...params: unknown[]): T | undefined {
        return this.instance.prepare(sql).get(...params) as T | undefined;
    }

    /** Fetch all matching rows. */
    all<T = unknown>(sql: string, ...params: unknown[]): T[] {
        return this.instance.prepare(sql).all(...params) as T[];
    }

    /** Return a prepared statement for repeated use. */
    prepare(sql: string): Database.Statement {
        return this.instance.prepare(sql);
    }

    /** Access the raw better-sqlite3 Database instance. */
    get raw(): Database.Database {
        return this.instance;
    }

    close(): void {
        this.instance.close();
        _db = null;
    }
}

let _wrapper: DB | null = null;

/**
 * Initialise the database at the given file path.
 * Creates parent directories if they don't exist, enables WAL mode,
 * and runs schema migrations.
 */
export function initDb(dbPath: string): DB {
    if (_wrapper) return _wrapper;

    // Ensure parent directory exists
    mkdirSync(dirname(dbPath), { recursive: true });

    _db = new Database(dbPath);

    // Performance: WAL mode + foreign keys
    _db.pragma('journal_mode = WAL');
    _db.pragma('foreign_keys = ON');

    runMigrations(_db);

    _wrapper = new DB(_db);
    return _wrapper;
}

/**
 * Get the initialised DB instance.
 * Throws if initDb() has not been called yet.
 */
export function getDb(): DB {
    if (!_wrapper) {
        throw new Error('Database not initialised. Call initDb(path) first.');
    }
    return _wrapper;
}

/** Singleton convenience export — same as getDb(). */
export { type DB };
export const db = new Proxy({} as DB, {
    get(_target, prop, receiver) {
        return Reflect.get(getDb(), prop, receiver);
    },
});
