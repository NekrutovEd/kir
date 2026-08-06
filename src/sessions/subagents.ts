// ---------------------------------------------------------------------------
// Sub-Agent Orchestration — spawn child sessions, track runs, deliver results.
// Ported from OpenClaw's subagent-registry and sessions-spawn-tool.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { db } from '../db/index.js';
import { logger } from '../logger.js';
import { createChildSession, buildSessionKey } from './index.js';

const COMP = 'subagents';
const MAX_SPAWN_DEPTH = 3;
const DEFAULT_TIMEOUT_S = 120;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubagentRunRecord {
    runId: string;
    childSessionKey: string;
    parentSessionKey: string;
    task: string;
    label: string;
    status: 'pending' | 'running' | 'done' | 'error' | 'timeout';
    createdAt: string;
    endedAt?: string;
    result?: string;
    depth: number;
    timeoutSeconds: number;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

function ensureSchema(): void {
    db.run(`
        CREATE TABLE IF NOT EXISTS subagent_runs (
            run_id TEXT PRIMARY KEY,
            child_session_key TEXT NOT NULL,
            parent_session_key TEXT NOT NULL,
            task TEXT NOT NULL,
            label TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            ended_at TEXT,
            result TEXT,
            depth INTEGER NOT NULL DEFAULT 0,
            timeout_seconds INTEGER NOT NULL DEFAULT 120
        )
    `);
    db.run(`CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_session_key)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_subagent_runs_status ON subagent_runs(status)`);
}

let schemaReady = false;
function ensureReady(): void {
    if (!schemaReady) {
        ensureSchema();
        schemaReady = true;
    }
}

// ---------------------------------------------------------------------------
// Process system event callback (injected to avoid circular deps)
// ---------------------------------------------------------------------------

type ProcessSystemEventFn = (params: {
    userId: string;
    prompt: string;
    context?: string;
    sessionKey?: string;
}) => Promise<string>;

let processSystemEventFn: ProcessSystemEventFn | null = null;

export function setProcessSystemEvent(fn: ProcessSystemEventFn): void {
    processSystemEventFn = fn;
    logger.info(COMP, 'process_system_event_set');
}

// ---------------------------------------------------------------------------
// Depth calculation
// ---------------------------------------------------------------------------

function getSessionDepth(sessionKey: string): number {
    ensureReady();
    const row = db.get<{ depth: number }>(
        'SELECT depth FROM subagent_runs WHERE child_session_key = ?',
        sessionKey,
    );
    return row?.depth ?? 0;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Spawn a sub-agent in a new child session.
 * Executes the task via processSystemEvent with a timeout.
 */
export async function spawnSubagent(params: {
    userId: string;
    parentSessionKey: string;
    task: string;
    label?: string;
    timeoutSeconds?: number;
    model?: string;
}): Promise<SubagentRunRecord> {
    ensureReady();

    if (!processSystemEventFn) {
        throw new Error('processSystemEvent not wired. Call setProcessSystemEvent() first.');
    }

    // Check depth
    const parentDepth = getSessionDepth(params.parentSessionKey);
    if (parentDepth >= MAX_SPAWN_DEPTH) {
        throw new Error(`Max spawn depth (${MAX_SPAWN_DEPTH}) exceeded.`);
    }

    const runId = randomUUID();
    const label = params.label ?? `sub-${runId.slice(0, 8)}`;
    const timeoutSeconds = params.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
    const childSessionKey = buildSessionKey(params.userId, label);
    const now = new Date().toISOString();
    const depth = parentDepth + 1;

    // Create child session
    createChildSession(params.userId, params.parentSessionKey, label, params.model);

    // Insert run record
    db.run(
        `INSERT INTO subagent_runs (run_id, child_session_key, parent_session_key, task, label, status, created_at, depth, timeout_seconds)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        runId, childSessionKey, params.parentSessionKey, params.task, label, now, depth, timeoutSeconds,
    );

    logger.info(COMP, 'spawned', { runId, childSessionKey, parentSessionKey: params.parentSessionKey, depth });

    // Execute in background with timeout
    const timeoutMs = timeoutSeconds * 1000;

    try {
        const result = await Promise.race([
            processSystemEventFn({
                userId: params.userId,
                prompt: params.task,
                context: `Sub-agent task (parent: ${params.parentSessionKey}, depth: ${depth})`,
                sessionKey: childSessionKey,
            }),
            new Promise<string>((_, reject) =>
                setTimeout(() => reject(new Error('timeout')), timeoutMs),
            ),
        ]);

        // Mark complete
        const endedAt = new Date().toISOString();
        db.run(
            `UPDATE subagent_runs SET status = 'done', ended_at = ?, result = ? WHERE run_id = ?`,
            endedAt, result, runId,
        );

        logger.info(COMP, 'completed', { runId, resultLength: result.length });

        return {
            runId, childSessionKey, parentSessionKey: params.parentSessionKey,
            task: params.task, label, status: 'done', createdAt: now,
            endedAt, result, depth, timeoutSeconds,
        };
    } catch (err) {
        const isTimeout = err instanceof Error && err.message === 'timeout';
        const status = isTimeout ? 'timeout' : 'error';
        const endedAt = new Date().toISOString();
        const errorMsg = err instanceof Error ? err.message : String(err);

        db.run(
            `UPDATE subagent_runs SET status = ?, ended_at = ?, result = ? WHERE run_id = ?`,
            status, endedAt, `Error: ${errorMsg}`, runId,
        );

        logger.error(COMP, 'failed', { runId, status, error: errorMsg });

        return {
            runId, childSessionKey, parentSessionKey: params.parentSessionKey,
            task: params.task, label, status, createdAt: now,
            endedAt, result: `Error: ${errorMsg}`, depth, timeoutSeconds,
        };
    }
}

/**
 * Send a message to another session. Optionally wait for reply.
 */
export async function sendToSession(params: {
    userId: string;
    targetSessionKey: string;
    message: string;
    waitForReply?: boolean;
}): Promise<string> {
    if (!processSystemEventFn) {
        throw new Error('processSystemEvent not wired.');
    }

    if (params.waitForReply) {
        return processSystemEventFn({
            userId: params.userId,
            prompt: params.message,
            sessionKey: params.targetSessionKey,
        });
    }

    // Fire and forget
    processSystemEventFn({
        userId: params.userId,
        prompt: params.message,
        sessionKey: params.targetSessionKey,
    }).catch((err) => {
        logger.error(COMP, 'send_error', { error: String(err) });
    });

    return 'Message sent.';
}

/**
 * List sub-agent runs for a parent session.
 */
export function listSubagentRuns(parentSessionKey: string): SubagentRunRecord[] {
    ensureReady();
    return db.all<SubagentRunRecord>(
        `SELECT run_id as runId, child_session_key as childSessionKey,
                parent_session_key as parentSessionKey, task, label, status,
                created_at as createdAt, ended_at as endedAt, result,
                depth, timeout_seconds as timeoutSeconds
         FROM subagent_runs WHERE parent_session_key = ?
         ORDER BY created_at DESC LIMIT 20`,
        parentSessionKey,
    );
}

/**
 * Kill a running sub-agent.
 */
export function killSubagent(runId: string): boolean {
    ensureReady();
    const result = db.run(
        `UPDATE subagent_runs SET status = 'error', ended_at = datetime('now'), result = 'Killed by user'
         WHERE run_id = ? AND status IN ('pending', 'running')`,
        runId,
    );

    if (result.changes > 0) {
        logger.info(COMP, 'killed', { runId });
        return true;
    }
    return false;
}
