// ---------------------------------------------------------------------------
// Approval Classifier — multi-class tool classification
// Supports both simple names ("kg") and action-based ("calendar:delete").
// ---------------------------------------------------------------------------

export type ApprovalClass = 'readonly' | 'mutating' | 'destructive' | 'unknown';
export type ApprovalDecision = 'allow-once' | 'allow-always' | 'deny';

const READONLY_KEYS = new Set([
    'memory:search', 'file:read', 'file:list',
    'deferred_task:list',
    'config:get',
    'session:list',
    'memory_tunnels:find', 'memory_tunnels:traverse',
    // kg:today — обычный запрос «что сегодня по датам». Пока его тут не было,
    // он считался незнакомым и уходил в подтверждение: пользователь получал
    // кнопки на чтение собственного календаря.
    'kg:query', 'kg:timeline', 'kg:today',
    'mm_watch:list',
]);

const MUTATING_KEYS = new Set([
    'memory:save', 'file:write', 'file:send', 'file:document',
    'deferred_task:create',
    'config:set', 'config:reload',
    'interactive_prompt',
    'session:spawn', 'session:send',
    'kg:add',
    'mm_watch:watch_channel', 'mm_watch:unwatch_channel',
    'mm_watch:watch_thread', 'mm_watch:unwatch_thread',
    // Сигнал взрослому не должен упираться в кнопки подтверждения у ребёнка —
    // иначе весь механизм можно отменить одним «нет».
    'guardian_alert',
]);

const DESTRUCTIVE_KEYS = new Set([
    'deferred_task:cancel',
    'session:kill',
    'kg:invalidate',
]);

/**
 * Classify a tool into an approval class.
 * Accepts "tool:action" format or plain tool name.
 */
export function classifyTool(key: string): ApprovalClass {
    if (READONLY_KEYS.has(key)) return 'readonly';
    if (MUTATING_KEYS.has(key)) return 'mutating';
    if (DESTRUCTIVE_KEYS.has(key)) return 'destructive';
    return 'unknown';
}

/**
 * Determine whether a tool's approval class requires user approval.
 */
export function shouldRequestApproval(approvalClass: ApprovalClass): boolean {
    return approvalClass === 'destructive' || approvalClass === 'unknown';
}

/**
 * Backward-compatible check: returns true if a tool is destructive.
 */
export function isDangerousTool(name: string): boolean {
    return DESTRUCTIVE_KEYS.has(name);
}

/**
 * Returns true if a tool is mutating (but not destructive).
 */
export function isMutatingTool(name: string): boolean {
    return MUTATING_KEYS.has(name);
}
