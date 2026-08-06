// ---------------------------------------------------------------------------
// Temporal Knowledge Graph — entity-relationship graph with time validity
// and date-anchored facts (birthdays, events, recurring schedules).
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';
import { createHash } from 'crypto';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Triple {
    id: string;
    subject: string;
    predicate: string;
    object: string;
    valid_from: string | null;
    valid_to: string | null;
    confidence: number;
    source: string | null;
    created_at: string;
    properties_json: string;
}

export interface DateAnchorProperties {
    anchor_date: string;       // MM-DD recurring, YYYY-MM-DD one-time, DD monthly, 0-6 weekly (0=Sun)
    date_type: 'recurring' | 'one_time' | 'monthly' | 'weekly';
    range_end?: string;        // end date for multi-day events
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export function initKnowledgeGraph(db: Database.Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS kg_entities (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT,
            properties_json TEXT DEFAULT '{}',
            created_at TEXT DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS kg_triples (
            id TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            predicate TEXT NOT NULL,
            object TEXT NOT NULL,
            valid_from TEXT,
            valid_to TEXT,
            confidence REAL DEFAULT 1.0,
            source TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            properties_json TEXT DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_kg_subject ON kg_triples(subject);
        CREATE INDEX IF NOT EXISTS idx_kg_object ON kg_triples(object);
        CREATE INDEX IF NOT EXISTS idx_kg_predicate ON kg_triples(predicate);
    `);

    // Migration: add properties_json if missing (existing DBs)
    try {
        db.prepare(`SELECT properties_json FROM kg_triples LIMIT 0`).run();
    } catch {
        db.exec(`ALTER TABLE kg_triples ADD COLUMN properties_json TEXT DEFAULT '{}'`);
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function entityId(name: string): string {
    return name.toLowerCase().replace(/\s+/g, '_').replace(/'/g, '');
}

function tripleId(subject: string, predicate: string, object: string): string {
    const hash = createHash('md5')
        .update(`${subject}:${predicate}:${object}`)
        .digest('hex')
        .slice(0, 8);
    return `t_${subject}_${predicate}_${object}_${hash}`;
}

function ensureEntity(db: Database.Database, name: string): string {
    const id = entityId(name);
    db.prepare(
        `INSERT OR IGNORE INTO kg_entities (id, name) VALUES (?, ?)`
    ).run(id, name);
    return id;
}

// ---------------------------------------------------------------------------
// Write operations
// ---------------------------------------------------------------------------

export function addTriple(
    db: Database.Database,
    subject: string,
    predicate: string,
    object: string,
    opts?: {
        validFrom?: string;
        validTo?: string;
        confidence?: number;
        source?: string;
        properties?: Record<string, unknown>;
    },
): string {
    const subId = ensureEntity(db, subject);
    const pred = predicate.toLowerCase().replace(/\s+/g, '_');
    const objId = ensureEntity(db, object);

    // Dedup: check if identical active triple exists
    const existing = db.prepare(
        `SELECT id FROM kg_triples WHERE subject = ? AND predicate = ? AND object = ? AND valid_to IS NULL`
    ).get(subId, pred, objId) as { id: string } | undefined;

    if (existing) return existing.id;

    const id = tripleId(subId, pred, objId);
    const propsJson = opts?.properties && Object.keys(opts.properties).length > 0
        ? JSON.stringify(opts.properties)
        : '{}';

    db.prepare(
        `INSERT INTO kg_triples (id, subject, predicate, object, valid_from, valid_to, confidence, source, properties_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        id,
        subId,
        pred,
        objId,
        opts?.validFrom ?? null,
        opts?.validTo ?? null,
        opts?.confidence ?? 1.0,
        opts?.source ?? null,
        propsJson,
    );

    return id;
}

// ---------------------------------------------------------------------------
// Query operations
// ---------------------------------------------------------------------------

export function queryEntity(
    db: Database.Database,
    name: string,
    opts?: { asOf?: string; direction?: 'outgoing' | 'incoming' | 'both' },
): Triple[] {
    const eid = entityId(name);
    const direction = opts?.direction ?? 'both';
    const asOf = opts?.asOf;
    const results: Triple[] = [];

    if (direction === 'outgoing' || direction === 'both') {
        let query = `SELECT t.id, e_s.name as subject, t.predicate, e_o.name as object,
                        t.valid_from, t.valid_to, t.confidence, t.source, t.created_at,
                        t.properties_json
                     FROM kg_triples t
                     JOIN kg_entities e_s ON t.subject = e_s.id
                     JOIN kg_entities e_o ON t.object = e_o.id
                     WHERE t.subject = ?`;
        const params: unknown[] = [eid];

        if (asOf) {
            query += ` AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)`;
            params.push(asOf, asOf);
        }

        const rows = db.prepare(query).all(...params) as Triple[];
        results.push(...rows);
    }

    if (direction === 'incoming' || direction === 'both') {
        let query = `SELECT t.id, e_s.name as subject, t.predicate, e_o.name as object,
                        t.valid_from, t.valid_to, t.confidence, t.source, t.created_at,
                        t.properties_json
                     FROM kg_triples t
                     JOIN kg_entities e_s ON t.subject = e_s.id
                     JOIN kg_entities e_o ON t.object = e_o.id
                     WHERE t.object = ?`;
        const params: unknown[] = [eid];

        if (asOf) {
            query += ` AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)`;
            params.push(asOf, asOf);
        }

        const rows = db.prepare(query).all(...params) as Triple[];
        results.push(...rows);
    }

    return results;
}

// ---------------------------------------------------------------------------
// Invalidate
// ---------------------------------------------------------------------------

export function invalidate(
    db: Database.Database,
    subject: string,
    predicate: string,
    object: string,
    endedAt: string,
): boolean {
    const subId = entityId(subject);
    const pred = predicate.toLowerCase().replace(/\s+/g, '_');
    const objId = entityId(object);

    const result = db.prepare(
        `UPDATE kg_triples SET valid_to = ? WHERE subject = ? AND predicate = ? AND object = ? AND valid_to IS NULL`
    ).run(endedAt, subId, pred, objId);

    return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export function timeline(db: Database.Database, entityName: string): Triple[] {
    const eid = entityId(entityName);

    return db.prepare(
        `SELECT t.id, e_s.name as subject, t.predicate, e_o.name as object,
                t.valid_from, t.valid_to, t.confidence, t.source, t.created_at,
                t.properties_json
         FROM kg_triples t
         JOIN kg_entities e_s ON t.subject = e_s.id
         JOIN kg_entities e_o ON t.object = e_o.id
         WHERE t.subject = ? OR t.object = ?
         ORDER BY t.valid_from ASC`
    ).all(eid, eid) as Triple[];
}

// ---------------------------------------------------------------------------
// Date-anchored facts query
// ---------------------------------------------------------------------------

/**
 * Get date-relevant facts for a target date with optional look-ahead window.
 *
 * Supports four date_type values:
 * - "recurring"  — yearly, anchor_date = "MM-DD"
 * - "one_time"   — specific date, anchor_date = "YYYY-MM-DD"
 * - "monthly"    — every month, anchor_date = "DD" (day of month)
 * - "weekly"     — every week, anchor_date = "0"-"6" (0=Sun, 1=Mon, ..., 6=Sat)
 *
 * For monthly events on day 29/30/31: if the current month is shorter,
 * the event matches on the last day of that month.
 */
export function getDateRelevantFacts(
    db: Database.Database,
    targetDate: string,   // YYYY-MM-DD in user timezone
    windowDays: number = 0,
): Triple[] {
    const recurringMMDDs: string[] = [];
    const oneTimeDates: string[] = [];
    const monthlyDays: string[] = [];
    const weeklyDays: string[] = [];

    for (let i = 0; i <= windowDays; i++) {
        const d = new Date(targetDate + 'T00:00:00Z');
        d.setUTCDate(d.getUTCDate() + i);

        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(d.getUTCDate()).padStart(2, '0');
        const iso = `${d.getUTCFullYear()}-${mm}-${dd}`;

        recurringMMDDs.push(`${mm}-${dd}`);
        oneTimeDates.push(iso);
        monthlyDays.push(dd);
        weeklyDays.push(String(d.getUTCDay())); // 0=Sun

        // Monthly edge case: if this is the last day of month,
        // also match days 29/30/31 that don't exist in this month.
        const lastDayOfMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
        if (d.getUTCDate() === lastDayOfMonth && lastDayOfMonth < 31) {
            for (let extraDay = lastDayOfMonth + 1; extraDay <= 31; extraDay++) {
                monthlyDays.push(String(extraDay).padStart(2, '0'));
            }
        }
    }

    // Deduplicate
    const uniqRecurring = [...new Set(recurringMMDDs)];
    const uniqOneTime = [...new Set(oneTimeDates)];
    const uniqMonthly = [...new Set(monthlyDays)];
    const uniqWeekly = [...new Set(weeklyDays)];

    const ph = (arr: string[]) => arr.map(() => '?').join(',');

    // Range check needs first/last target dates
    const firstDate = oneTimeDates[0];
    const lastDate = oneTimeDates[oneTimeDates.length - 1];

    const sql = `
        SELECT t.id, e_s.name as subject, t.predicate, e_o.name as object,
               t.valid_from, t.valid_to, t.confidence, t.source, t.created_at,
               t.properties_json
        FROM kg_triples t
        JOIN kg_entities e_s ON t.subject = e_s.id
        JOIN kg_entities e_o ON t.object = e_o.id
        WHERE t.valid_to IS NULL
          AND (
            (json_extract(t.properties_json, '$.date_type') = 'recurring'
             AND json_extract(t.properties_json, '$.anchor_date') IN (${ph(uniqRecurring)}))
            OR
            (json_extract(t.properties_json, '$.date_type') = 'one_time'
             AND json_extract(t.properties_json, '$.anchor_date') IN (${ph(uniqOneTime)}))
            OR
            (json_extract(t.properties_json, '$.date_type') = 'monthly'
             AND json_extract(t.properties_json, '$.anchor_date') IN (${ph(uniqMonthly)}))
            OR
            (json_extract(t.properties_json, '$.date_type') = 'weekly'
             AND json_extract(t.properties_json, '$.anchor_date') IN (${ph(uniqWeekly)}))
            OR
            (json_extract(t.properties_json, '$.range_end') IS NOT NULL
             AND json_extract(t.properties_json, '$.anchor_date') <= ?
             AND json_extract(t.properties_json, '$.range_end') >= ?)
          )
    `;

    return db.prepare(sql).all(
        ...uniqRecurring,
        ...uniqOneTime,
        ...uniqMonthly,
        ...uniqWeekly,
        lastDate,
        firstDate,
    ) as Triple[];
}
