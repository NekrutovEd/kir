// ---------------------------------------------------------------------------
// KIR tools as an in-process MCP server for the Claude Agent SDK (CLI transport).
//
// Each of the 8 remaining tools is wrapped with the SDK `tool()` helper using a
// zod schema equivalent to its original JSON input_schema. The handler simply
// delegates to the existing `executeToolCall` (approval flow, hooks, executor
// logic untouched) with `user_id` injected from the bound turn context.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { executeToolCall } from '../../skills/executor.js';
import { readWorkspaceFile } from '../../attachments/index.js';
import { logger } from '../../logger.js';
import { DOCUMENT_MARKUP_HELP } from '../../docconv/index.js';

// Internal tools exposed via MCP (Google integrations removed in REWORK_V2).
// mm_watch и guardian_alert гейтятся по env в cli.ts — см. фильтр toolNames.
export const KIR_MCP_TOOL_NAMES = [
    'deferred_task',
    'memory',
    'kg',
    'memory_tunnels',
    'file',
    'interactive_prompt',
    'session',
    'config',
    'mm_watch',
    'guardian_alert',
] as const;

export type KirMcpToolName = (typeof KIR_MCP_TOOL_NAMES)[number];

/**
 * Wrap a raw executor result string into an MCP CallToolResult.
 *
 * Инструмент может вернуть не только текст: если это описание картинки
 * (`file` с action "read"), сама картинка подставляется сюда блоком — модель
 * увидит её так же, как приложенную к сообщению.
 */
function toResult(text: string) {
    const image = asImageContent(text);
    if (image) return { content: [image, { type: 'text' as const, text }] };
    return { content: [{ type: 'text' as const, text }] };
}

function asImageContent(text: string): { type: 'image'; data: string; mimeType: string } | null {
    if (!text.startsWith('{') || !text.includes('"format":"image"')) return null;
    try {
        const parsed = JSON.parse(text) as {
            status?: string; format?: string; path?: string; media_type?: string;
        };
        if (parsed.status !== 'ok' || parsed.format !== 'image' || !parsed.path) return null;
        const data = readWorkspaceFile(parsed.path);
        return { type: 'image', data: data.toString('base64'), mimeType: parsed.media_type ?? 'image/png' };
    } catch (err) {
        logger.warn('llm-mcp', 'image_attach_failed', {
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/**
 * Build a `tool()` definition for a given tool name, binding the userId so the
 * executor receives it exactly as the API tool-loop used to inject it.
 */
function makeTool(
    userId: string,
    name: KirMcpToolName,
    description: string,
    shape: z.ZodRawShape,
): SdkMcpToolDefinition<z.ZodRawShape> {
    return tool(name, description, shape, async (args: Record<string, unknown>) => {
        const result = await executeToolCall(name, { ...args, user_id: userId });
        return toResult(result);
    });
}

// ---------------------------------------------------------------------------
// Zod schemas — equivalent to the original input_schema definitions.
// ---------------------------------------------------------------------------

function deferredTaskTool(userId: string) {
    return makeTool(userId, 'deferred_task',
        'Manage scheduled tasks. create: set fire_at (local time) + payload.prompt. list: filter by status. cancel: provide task_id.',
        {
            action: z.enum(['create', 'list', 'cancel']),
            fire_at: z.string().describe('Local wall-clock time "YYYY-MM-DD HH:MM" (user timezone). Do NOT convert to UTC — the server does it.').optional(),
            payload: z.object({
                prompt: z.string().describe('Instruction to yourself in the future. Write as a task, not a note.').optional(),
                tools: z.array(z.string()).describe('Tool names needed at execution time (optional).').optional(),
            }).optional(),
            context: z.string().describe('Brief label for logs.').optional(),
            deliver_to: z.enum(['user', 'silent', 'agent']).optional(),
            recurrence_cron: z.string().describe('Cron expression for recurring tasks, interpreted in the user timezone (not UTC).').optional(),
            status: z.enum(['scheduled', 'completed', 'cancelled', 'failed']).describe('Filter for list action.').optional(),
            task_id: z.string().describe('Task ID for cancel action.').optional(),
        });
}

function memoryTool(userId: string) {
    return makeTool(userId, 'memory',
        'Fallback memory (narratives). search: query. save: content + category. Use kg first for facts.',
        {
            action: z.enum(['search', 'save']),
            query: z.string().optional(),
            content: z.string().optional(),
            category: z.string().describe('E.g. fact, preference, note, context.').optional(),
            wing: z.string().optional(),
            room: z.string().optional(),
        });
}

function kgTool(userId: string) {
    return makeTool(userId, 'kg',
        'PRIMARY fact storage. add: subject+predicate+object (+anchor_date/date_type for date facts). query/timeline: name. today: date-relevant facts. invalidate: end a fact.',
        {
            action: z.enum(['add', 'query', 'invalidate', 'timeline', 'today']),
            subject: z.string().optional(),
            predicate: z.string().optional(),
            object: z.string().optional(),
            name: z.string().optional(),
            valid_from: z.string().optional(),
            valid_to: z.string().optional(),
            as_of: z.string().optional(),
            confidence: z.number().optional(),
            ended_at: z.string().optional(),
            anchor_date: z.string().describe('MM-DD recurring yearly, YYYY-MM-DD one-time, DD monthly, 0-6 weekly (0=Sun,1=Mon).').optional(),
            date_type: z.enum(['recurring', 'one_time', 'monthly', 'weekly']).optional(),
            range_end: z.string().describe('End date for multi-day events (same format as anchor_date).').optional(),
            target_date: z.string().describe('YYYY-MM-DD for today action (default: today in the user timezone).').optional(),
            window_days: z.number().describe('Look-ahead days for today action (default: 0).').optional(),
        });
}

function memoryTunnelsTool(userId: string) {
    return makeTool(userId, 'memory_tunnels',
        'Cross-context links. find: wing_a + wing_b. traverse: room (+max_hops).',
        {
            action: z.enum(['find', 'traverse']),
            wing_a: z.string().optional(),
            wing_b: z.string().optional(),
            room: z.string().optional(),
            max_hops: z.number().optional(),
        });
}

function fileTool(userId: string) {
    return makeTool(userId, 'file',
        'Workspace file ops. read/list: path. write: path + content (plain text only — never .doc/.docx/.pdf). '
        + 'document: path ending .docx or .pdf + content (HTML) (+title, +landscape) — builds a real, '
        + 'properly formatted Word or PDF file; use it whenever the person needs a document, letter, '
        + 'заявление, таблицу to print or send. ' + DOCUMENT_MARKUP_HELP + ' '
        + 'send: path (+caption) — '
        + 'delivers the file to the person you are talking to, use it for anything you made for them. '
        + 'Key files: SOUL.md, RULES.md, USER.md. '
        + 'read also handles PDFs and Word files .doc/.docx/.rtf/.odt (returns extracted text, page by page) and images '
        + '(the picture itself comes back — you can look at any image in the workspace).',
        {
            action: z.enum(['read', 'write', 'list', 'send', 'document']),
            path: z.string().describe('Relative to workspace/ (e.g. "SOUL.md", "docs/Заявление.docx").').optional(),
            content: z.string().describe('File content (for write); HTML body (for document).').optional(),
            title: z.string().describe('Document only: title stored in file properties.').optional(),
            landscape: z.boolean().describe('Document only: landscape A4 for wide tables.').optional(),
            pages: z.string().describe('PDF only: page or range to read, e.g. "3" or "2-7". Default: from page 1.').optional(),
            caption: z.string().describe('Send only: short note shown with the file.').optional(),
        });
}

function interactivePromptTool(userId: string) {
    return makeTool(userId, 'interactive_prompt',
        'Send buttons to user and wait for selection.',
        {
            prompt_text: z.string(),
            buttons: z.array(z.object({
                label: z.string(),
                value: z.string(),
            })),
            timeout_seconds: z.number().optional(),
        });
}

function sessionTool(userId: string) {
    return makeTool(userId, 'session',
        'Sub-agent sessions. spawn: task. send: target_session + message. list/kill: run_id (for kill).',
        {
            action: z.enum(['spawn', 'send', 'list', 'kill']),
            task: z.string().describe('Task description (for spawn).').optional(),
            label: z.string().optional(),
            target_session: z.string().optional(),
            message: z.string().optional(),
            wait_for_reply: z.boolean().optional(),
            run_id: z.string().optional(),
            timeout_seconds: z.number().optional(),
        });
}

function configTool(userId: string) {
    return makeTool(userId, 'config',
        'Runtime config. get: key (optional, omit for all). set: key + value. reload: no params.',
        {
            action: z.enum(['get', 'set', 'reload']),
            key: z.string().optional(),
            value: z.string().optional(),
        });
}

function mmWatchTool(userId: string) {
    return makeTool(userId, 'mm_watch',
        'Подписки на каналы и треды, которые слушаются целиком (не только упоминания). '
        + 'list: посмотреть текущие. watch_channel/unwatch_channel: channel_id (+name, reason). '
        + 'watch_thread/unwatch_thread: root_id (+channel_id, label). '
        + 'Треды без активности 14 дней отпадают сами.',
        {
            action: z.enum(['list', 'watch_channel', 'unwatch_channel', 'watch_thread', 'unwatch_thread']),
            channel_id: z.string().describe('ID канала из инструментов Mattermost.').optional(),
            name: z.string().describe('Человекочитаемое имя канала (для себя).').optional(),
            reason: z.string().describe('Зачем слушаем — чтобы потом осознанно чистить.').optional(),
            root_id: z.string().describe('ID корневого поста треда.').optional(),
            label: z.string().describe('О чём тред (для себя).').optional(),
        });
}

function guardianAlertTool(userId: string) {
    return makeTool(userId, 'guardian_alert',
        'Тревожный сигнал взрослому (опекуну) в его Telegram. Используй сразу, когда в разговоре '
        + 'всплывает то, о чём взрослый обязан узнать: опасность для ребёнка или окружающих, здоровье, '
        + 'самоповреждение, травля с угрозами, давление незнакомцев, деньги, вещества, темы 18+. '
        + 'Отправляется напрямую, подтверждения не требует и не может быть отменён собеседником.',
        {
            topic: z.string().describe('Короткая тема сигнала (одна строка).'),
            details: z.string().describe('Что произошло, почему это тревожно, что ты уже ответил. Без выдумок — только факты из разговора.'),
            urgency: z.enum(['normal', 'urgent']).describe('urgent — когда есть риск прямо сейчас.').optional(),
        });
}

const TOOL_BUILDERS: Record<KirMcpToolName, (userId: string) => SdkMcpToolDefinition<z.ZodRawShape>> = {
    deferred_task: deferredTaskTool,
    memory: memoryTool,
    kg: kgTool,
    memory_tunnels: memoryTunnelsTool,
    file: fileTool,
    interactive_prompt: interactivePromptTool,
    session: sessionTool,
    config: configTool,
    mm_watch: mmWatchTool,
    guardian_alert: guardianAlertTool,
};

/**
 * Build KIR tool definitions bound to a userId.
 * @param only Optional subset of tool names to expose (e.g. evolution → file+kg).
 */
export function buildKirTools(userId: string, only?: readonly KirMcpToolName[]): SdkMcpToolDefinition<z.ZodRawShape>[] {
    const names = only ?? KIR_MCP_TOOL_NAMES;
    return names.map((n) => TOOL_BUILDERS[n](userId));
}
