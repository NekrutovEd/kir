// ---------------------------------------------------------------------------
// Approval Engine — central coordinator for tool approval requests
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';
import { db } from '../db/index.js';
import { registerAction, encodeCallbackData } from '../telegram/interactive.js';
import { getUndoHandler, hasUndoHandler } from './undo-registry.js';
import { isAllowedByAllowlist, addToAllowlist } from './approval-allowlist.js';
import type { ApprovalClass, ApprovalDecision } from './approval-classifier.js';

const COMP = 'approval-engine';
const APPROVAL_TIMEOUT_MS = 300_000; // 5 minutes

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
    id: string;
    userId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    approvalClass: ApprovalClass;
    createdAt: number;
    expiresAt: number;
}

/** Returns the sent message ID so we can edit/delete it on timeout. */
export type SendApprovalCallback = (userId: string, request: ApprovalRequest) => Promise<number | undefined>;
export type DeleteApprovalMessageCallback = (userId: string, messageId: number) => Promise<void>;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const pendingApprovals = new Map<string, {
    resolve: (decision: ApprovalDecision) => void;
    request: ApprovalRequest;
}>();

let sendApprovalCallback: SendApprovalCallback | null = null;
let deleteApprovalMessageCallback: DeleteApprovalMessageCallback | null = null;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Inject the Telegram message sender to avoid circular dependencies.
 */
export function setSendApprovalCallback(fn: SendApprovalCallback): void {
    sendApprovalCallback = fn;
    logger.info(COMP, 'send_callback_set');
}

export function setDeleteApprovalMessageCallback(fn: DeleteApprovalMessageCallback): void {
    deleteApprovalMessageCallback = fn;
    logger.info(COMP, 'delete_callback_set');
}

/**
 * Request approval for a tool execution.
 *
 * 1. Check allowlist → allow-once if found
 * 2. If readonly or mutating → allow-once automatically
 * 3. If destructive or unknown → create pending approval, send to user, wait
 * 4. Timeout after 5 minutes → auto-deny
 */
export async function requestApproval(params: {
    userId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    approvalClass: ApprovalClass;
}): Promise<ApprovalDecision> {
    const { userId, toolName, toolInput, approvalClass } = params;

    // 1. Check allowlist
    if (isAllowedByAllowlist(toolName)) {
        logger.info(COMP, 'allowed_by_allowlist', { tool: toolName });
        return 'allow-once';
    }

    // 2. Readonly and mutating are auto-approved
    if (approvalClass === 'readonly' || approvalClass === 'mutating') {
        return 'allow-once';
    }

    // 3. Destructive or unknown — ask the user
    const now = Date.now();
    // Short ID (8 chars) to keep Telegram callback_data under 64 bytes
    const request: ApprovalRequest = {
        id: randomUUID().slice(0, 8),
        userId,
        toolName,
        toolInput,
        approvalClass,
        createdAt: now,
        expiresAt: now + APPROVAL_TIMEOUT_MS,
    };

    if (!sendApprovalCallback) {
        logger.warn(COMP, 'no_send_callback', { tool: toolName });
        return 'deny';
    }

    // Send the approval request to the user
    let sentMessageId: number | undefined;
    try {
        sentMessageId = await sendApprovalCallback(userId, request);
        logger.info(COMP, 'buttons_sent', { id: request.id, tool: toolName, messageId: sentMessageId });
    } catch (err) {
        logger.error(COMP, 'send_failed', { id: request.id, tool: toolName, error: String(err) });
        return 'deny';
    }

    logger.info(COMP, 'awaiting_approval', { id: request.id, tool: toolName, expiresIn: `${APPROVAL_TIMEOUT_MS / 1000}s` });

    // Wait for resolution or timeout
    return new Promise<ApprovalDecision>((resolve) => {
        pendingApprovals.set(request.id, { resolve, request });

        setTimeout(() => {
            if (pendingApprovals.has(request.id)) {
                pendingApprovals.delete(request.id);
                logger.warn(COMP, 'timeout_auto_deny', { id: request.id, tool: toolName });

                // Try to delete/edit the expired approval message
                if (sentMessageId && deleteApprovalMessageCallback) {
                    deleteApprovalMessageCallback(userId, sentMessageId).catch(() => {});
                }

                resolve('deny');
            }
        }, APPROVAL_TIMEOUT_MS);
    });
}

/**
 * Resolve a pending approval by its ID.
 * If allow-always, also adds the tool to the persistent allowlist.
 */
export function resolveApproval(id: string, decision: ApprovalDecision): void {
    logger.info(COMP, 'resolve_called', { id, decision, pendingCount: pendingApprovals.size, pendingIds: Array.from(pendingApprovals.keys()) });

    const entry = pendingApprovals.get(id);
    if (!entry) {
        logger.warn(COMP, 'resolve_not_found', { id, pendingIds: Array.from(pendingApprovals.keys()) });
        return;
    }

    pendingApprovals.delete(id);

    if (decision === 'allow-always') {
        addToAllowlist(entry.request.toolName);
        logger.info(COMP, 'added_to_allowlist', { tool: entry.request.toolName });
    }

    // Save to approval history
    try {
        db.run(
            `INSERT INTO approval_history (id, user_id, tool_name, tool_input, approval_class, decision) VALUES (?, ?, ?, ?, ?, ?)`,
            entry.request.id, entry.request.userId, entry.request.toolName, JSON.stringify(entry.request.toolInput), entry.request.approvalClass, decision,
        );
    } catch (err) {
        logger.error(COMP, 'history_save_failed', { error: String(err) });
    }

    logger.info(COMP, 'resolved', { id, decision, tool: entry.request.toolName });
    entry.resolve(decision);
}

/**
 * Get recent approval history entries for a user.
 */
export function getRecentApprovals(userId: string, limit: number = 10) {
    return db.all<{ id: string; tool_name: string; decision: string; decided_at: string; undo_executed: number }>(
        'SELECT id, tool_name, decision, decided_at, undo_executed FROM approval_history WHERE user_id = ? ORDER BY decided_at DESC LIMIT ?',
        userId, limit,
    );
}

/**
 * Initialize the "undo" action handler. Call during startup.
 */
export function initUndoAction(): void {
    registerAction('undo', async (userId, value, ctx) => {
        const approvalId = value;
        const row = db.get<{ tool_name: string; tool_input: string; undo_available_until: string | null; undo_executed: number }>(
            'SELECT tool_name, tool_input, undo_available_until, undo_executed FROM approval_history WHERE id = ? AND user_id = ?',
            approvalId, userId,
        );
        if (!row) { await ctx.answerQuery?.('Запись не найдена.'); return; }
        if (row.undo_executed) { await ctx.answerQuery?.('Уже отменено.'); return; }
        if (row.undo_available_until && new Date(row.undo_available_until) < new Date()) {
            await ctx.answerQuery?.('Время отмены истекло.'); return;
        }
        const handler = getUndoHandler(row.tool_name);
        if (!handler) { await ctx.answerQuery?.('Отмена невозможна.'); return; }
        try {
            const result = await handler(JSON.parse(row.tool_input));
            db.run('UPDATE approval_history SET undo_executed = 1 WHERE id = ?', approvalId);
            await ctx.editMessage?.(`↩️ Отменено: ${result}`);
            await ctx.answerQuery?.('Отменено');
        } catch (err) {
            await ctx.answerQuery?.(`Ошибка отмены: ${String(err)}`);
        }
    });
    logger.info(COMP, 'undo_action_registered');
}
