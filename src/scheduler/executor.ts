import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../logger.js';
import { TOOLS } from '../llm/tools.js';
import type { DeferredTask } from './index.js';

// ── Types ────────────────────────────────────────────────────────────

export interface TaskResult {
    success: boolean;
    text: string;
    error?: string;
    /** If true, result was already delivered (e.g. via processMessage pipeline). Skip deliverResult. */
    delivered?: boolean;
}

// ── Agent callbacks (set at startup) ────────────────────────────────

let agentCallback: ((userId: string, prompt: string) => Promise<string>) | null = null;
let evolutionCallback: ((userId: string) => Promise<string | null>) | null = null;
let closeoutCallback: ((userId: string) => Promise<string | null>) | null = null;
let systemEventCallback: ((params: {
    userId: string;
    prompt: string;
    context?: string;
    tools?: unknown[];
    systemPrompt?: string;
}) => Promise<string>) | null = null;

/**
 * Callback that processes a message through the main agent session (with full
 * conversation history) AND delivers the response to Telegram.
 * Used for deferred prompt tasks so that reminders appear as natural messages
 * in the ongoing conversation.
 */
let processAndDeliverCallback: ((userId: string, text: string) => Promise<string>) | null = null;

export function setAgentCallback(fn: (userId: string, prompt: string) => Promise<string>): void {
    agentCallback = fn;
}

export function setEvolutionCallback(fn: (userId: string) => Promise<string | null>): void {
    evolutionCallback = fn;
}

export function setCloseoutCallback(fn: (userId: string) => Promise<string | null>): void {
    closeoutCallback = fn;
}

export function setSystemEventCallback(fn: typeof systemEventCallback): void {
    systemEventCallback = fn;
}

export function setProcessAndDeliverCallback(fn: (userId: string, text: string) => Promise<string>): void {
    processAndDeliverCallback = fn;
}

// ── Reminder system prompt loader ───────────────────────────────────

function loadReminderSystemPrompt(): string {
    const workspaceDir = process.env.WORKSPACE_PATH || './workspace';
    const filePath = join(workspaceDir, 'REMINDERS.md');

    if (existsSync(filePath)) {
        try {
            const content = readFileSync(filePath, 'utf-8').trim();
            if (content) return content;
        } catch { /* fall through to default */ }
    }

    return 'Ты — персональный ассистент. Доставь напоминание пользователю кратко и дружелюбно. Отвечай на русском.';
}

// ── Resolve tools from payload ──────────────────────────────────────

function resolveTools(task: DeferredTask): unknown[] | undefined {
    const requestedTools = task.payload.tools as string[] | undefined;
    if (!requestedTools || requestedTools.length === 0) return undefined;

    // Filter TOOLS to only requested names
    return TOOLS.filter((t) => requestedTools.includes(t.name));
}

// ── Executor ─────────────────────────────────────────────────────────

export async function executeTask(task: DeferredTask): Promise<TaskResult> {
    switch (task.type) {
        case 'prompt':
            return executePrompt(task);
        case 'skill':
            return executeSkill(task);
        case 'api_call':
            return executeApiCall(task);
        default:
            return { success: false, text: '', error: `Unknown task type: ${task.type}` };
    }
}

// ── Format scheduler message ─────────────────────────────────────────

/**
 * Format a deferred task as a message from [ПЛАНИРОВЩИК] to inject into
 * the main conversation session. The agent will see this in its history
 * and respond to the user naturally.
 */
function formatSchedulerMessage(task: DeferredTask): string {
    const parts = ['[ПЛАНИРОВЩИК]: Сработала отложенная задача.'];

    if (task.context) {
        parts.push(`Контекст: ${task.context}`);
    }

    parts.push(`Инструкция: ${task.payload.prompt as string}`);
    parts.push('---');
    parts.push('Отвечай пользователю от своего имени. Не упоминай планировщик и систему задач.');

    return parts.join('\n');
}

// ── Prompt execution ─────────────────────────────────────────────────

async function executePrompt(task: DeferredTask): Promise<TaskResult> {
    const prompt = task.payload.prompt as string | undefined;
    if (!prompt) {
        return { success: false, text: '', error: 'No prompt provided in payload.' };
    }

    // Evolution tasks use the dedicated evolution runner
    if (task.context === 'evolution' && prompt === '__evolution__' && evolutionCallback) {
        logger.debug('executor', 'evolution_start', { taskId: task.id, userId: task.user_id });
        const result = await evolutionCallback(task.user_id);
        return { success: true, text: result ?? 'EVOLUTION_OK' };
    }

    // Closeout tasks use the dedicated closeout runner (silent — no delivery).
    if (task.context === 'closeout' && prompt === '__closeout__' && closeoutCallback) {
        logger.debug('executor', 'closeout_start', { taskId: task.id, userId: task.user_id });
        const result = await closeoutCallback(task.user_id);
        return { success: true, text: result ?? 'CLOSEOUT_OK' };
    }

    // ── Primary path: inject into main session as [ПЛАНИРОВЩИК] message ──
    // The task is processed through processMessage (full history, tools,
    // persistence) and the response is delivered to Telegram in one step.
    if (processAndDeliverCallback) {
        const message = formatSchedulerMessage(task);

        logger.info('executor', 'scheduler_inject_start', {
            taskId: task.id,
            userId: task.user_id,
            context: task.context,
        });

        const result = await processAndDeliverCallback(task.user_id, message);
        return { success: true, text: result, delivered: true };
    }

    // ── Fallback: lightweight path via processSystemEvent (no history) ──
    if (systemEventCallback) {
        const tools = resolveTools(task);
        const systemPrompt = loadReminderSystemPrompt();

        logger.info('executor', 'reminder_start', {
            taskId: task.id,
            userId: task.user_id,
            toolCount: tools?.length ?? 0,
        });

        const result = await systemEventCallback({
            userId: task.user_id,
            prompt,
            context: task.context ?? undefined,
            tools: tools as unknown[],
            systemPrompt,
        });

        return { success: true, text: result };
    }

    // Fallback to full agent (should not normally happen)
    if (!agentCallback) {
        throw new Error('Agent callback not set. Call setAgentCallback() before executing prompt tasks.');
    }

    logger.debug('executor', 'prompt_start', { taskId: task.id, userId: task.user_id });
    const result = await agentCallback(task.user_id, prompt);
    return { success: true, text: result };
}

// ── Skill execution ──────────────────────────────────────────────────

async function executeSkill(task: DeferredTask): Promise<TaskResult> {
    const skillName = task.payload.skill_name as string | undefined;
    if (!skillName) {
        return { success: false, text: '', error: 'No skill_name provided in payload.' };
    }

    const skillArgs = (task.payload.skill_args as Record<string, unknown>) ?? {};

    logger.debug('executor', 'skill_start', { taskId: task.id, skill: skillName });

    const { executeToolCall } = await import('../agent/skills.js');
    const result = await executeToolCall(skillName, skillArgs);

    return {
        success: true,
        text: typeof result === 'string' ? result : JSON.stringify(result),
    };
}

// ── API call execution ───────────────────────────────────────────────

async function executeApiCall(task: DeferredTask): Promise<TaskResult> {
    const url = task.payload.api_url as string | undefined;
    if (!url) {
        return { success: false, text: '', error: 'No api_url provided in payload.' };
    }

    const method = (task.payload.api_method as string) ?? 'GET';
    const headers = (task.payload.api_headers as Record<string, string>) ?? {};
    const body = task.payload.api_body;

    logger.debug('executor', 'api_call_start', { taskId: task.id, url, method });

    const response = await fetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
    });

    const responseText = await response.text();

    return {
        success: response.ok,
        text: `HTTP ${response.status}: ${responseText}`,
        error: response.ok ? undefined : `HTTP ${response.status}`,
    };
}
