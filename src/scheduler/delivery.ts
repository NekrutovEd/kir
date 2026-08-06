import { logger } from '../logger.js';
import type { DeferredTask } from './index.js';
import type { TaskResult } from './executor.js';

// ── Send callback (set by the Telegram module at startup) ────────────

let sendCallback: ((userId: string, text: string) => Promise<void>) | null = null;

export function setSendCallback(fn: (userId: string, text: string) => Promise<void>): void {
    sendCallback = fn;
}

// ── Agent callback reference (for 'agent' delivery) ──────────────────

let agentCallback: ((userId: string, prompt: string) => Promise<string>) | null = null;

export function setDeliveryAgentCallback(fn: (userId: string, prompt: string) => Promise<string>): void {
    agentCallback = fn;
}

// ── Delivery router ──────────────────────────────────────────────────

export async function deliverResult(task: DeferredTask, result: TaskResult): Promise<void> {
    const target = task.deliver_to ?? 'user';

    switch (target) {
        case 'user':
            await deliverToUser(task, result);
            break;
        case 'silent':
            deliverSilent(task, result);
            break;
        case 'agent':
            await deliverToAgent(task, result);
            break;
        default:
            logger.warn('delivery', 'unknown_target', { taskId: task.id, target });
    }
}

// ── Deliver to user via Telegram ─────────────────────────────────────

async function deliverToUser(task: DeferredTask, result: TaskResult): Promise<void> {
    if (!sendCallback) {
        logger.warn('delivery', 'send_callback_not_set', { taskId: task.id });
        return;
    }

    const prefix = result.success ? '✅' : '❌';
    const contextLabel = task.context ? ` (${task.context})` : '';
    const message = `${prefix} Задача${contextLabel}:\n${result.text}`;

    await sendCallback(task.user_id, message);

    logger.info('delivery', 'sent_to_user', { taskId: task.id, userId: task.user_id });
}

// ── Silent — just log ────────────────────────────────────────────────

function deliverSilent(task: DeferredTask, result: TaskResult): void {
    logger.info('delivery', 'silent', {
        taskId: task.id,
        success: result.success,
        textLength: result.text.length,
    });
}

// ── Deliver to agent — feed result back as a new prompt ──────────────

async function deliverToAgent(task: DeferredTask, result: TaskResult): Promise<void> {
    if (!agentCallback) {
        logger.warn('delivery', 'agent_callback_not_set', { taskId: task.id });
        return;
    }

    const prompt = `Результат задачи '${task.context ?? task.id}': ${result.text}. Нужно ли сообщить пользователю?`;

    logger.info('delivery', 'sending_to_agent', { taskId: task.id, userId: task.user_id });

    await agentCallback(task.user_id, prompt);
}
