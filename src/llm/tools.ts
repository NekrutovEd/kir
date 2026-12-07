import type Anthropic from '@anthropic-ai/sdk';
import { DOCUMENT_MARKUP_HELP } from '../docconv/index.js';

export const TOOLS: Anthropic.Tool[] = [
    // ── Deferred tasks (3→1) ──────────────────────────────────────
    {
        name: 'deferred_task',
        description: 'Manage scheduled tasks. create: set fire_at (local time) + payload.prompt. list: filter by status. cancel: provide task_id.',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['create', 'list', 'cancel'] },
                fire_at: { type: 'string', description: 'Local wall-clock time "YYYY-MM-DD HH:MM" (user timezone). Do NOT convert to UTC — the server does it.' },
                payload: {
                    type: 'object' as const,
                    properties: {
                        prompt: { type: 'string', description: 'Instruction to yourself in the future. Write as a task, not a note.' },
                        tools: { type: 'array', items: { type: 'string' }, description: 'Tool names needed at execution time (optional).' },
                    },
                },
                context: { type: 'string', description: 'Brief label for logs.' },
                deliver_to: { type: 'string', enum: ['user', 'silent', 'agent'] },
                recurrence_cron: { type: 'string', description: 'Cron expression for recurring tasks, interpreted in the user timezone (not UTC).' },
                status: { type: 'string', enum: ['scheduled', 'completed', 'cancelled', 'failed'], description: 'Filter for list action.' },
                task_id: { type: 'string', description: 'Task ID for cancel action.' },
            },
            required: ['action'],
        },
    },

    // ── Memory (2→1) ─────────────────────────────────────────────
    {
        name: 'memory',
        description: 'Fallback memory (narratives). search: query. save: content + category. Use kg first for facts.',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['search', 'save'] },
                query: { type: 'string' },
                content: { type: 'string' },
                category: { type: 'string', description: 'E.g. fact, preference, note, context.' },
                wing: { type: 'string' },
                room: { type: 'string' },
            },
            required: ['action'],
        },
    },

    // ── Knowledge Graph ──────────────────────────────────────────
    {
        name: 'kg',
        description: 'PRIMARY fact storage. add: subject+predicate+object (+anchor_date/date_type for date facts). query/timeline: name. today: date-relevant facts. invalidate: end a fact.',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['add', 'query', 'invalidate', 'timeline', 'today'] },
                subject: { type: 'string' },
                predicate: { type: 'string' },
                object: { type: 'string' },
                name: { type: 'string' },
                valid_from: { type: 'string' },
                valid_to: { type: 'string' },
                as_of: { type: 'string' },
                confidence: { type: 'number' },
                ended_at: { type: 'string' },
                anchor_date: { type: 'string', description: 'MM-DD recurring yearly, YYYY-MM-DD one-time, DD monthly, 0-6 weekly (0=Sun,1=Mon).' },
                date_type: { type: 'string', enum: ['recurring', 'one_time', 'monthly', 'weekly'] },
                range_end: { type: 'string', description: 'End date for multi-day events (same format as anchor_date).' },
                target_date: { type: 'string', description: 'YYYY-MM-DD for today action (default: today in the user timezone).' },
                window_days: { type: 'number', description: 'Look-ahead days for today action (default: 0).' },
            },
            required: ['action'],
        },
    },

    // ── Memory Tunnels ───────────────────────────────────────────
    {
        name: 'memory_tunnels',
        description: 'Cross-context links. find: wing_a + wing_b. traverse: room (+max_hops).',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['find', 'traverse'] },
                wing_a: { type: 'string' },
                wing_b: { type: 'string' },
                room: { type: 'string' },
                max_hops: { type: 'number' },
            },
            required: ['action'],
        },
    },

    // ── Workspace files (3→1) ────────────────────────────────────
    {
        name: 'file',
        description: 'Workspace file ops. read/list: path. write: path + content (plain text only — never .doc/.docx/.pdf). '
            + 'document: path ending .docx or .pdf + content (HTML) (+title, +landscape) — builds a real, '
            + 'properly formatted Word or PDF file; use it whenever the person needs a document, letter, '
            + 'заявление, таблицу to print or send. ' + DOCUMENT_MARKUP_HELP + ' '
            + 'send: path (+caption) — '
            + 'delivers the file to the person you are talking to, use it for anything you made for them. '
            + 'Key files: SOUL.md, RULES.md, USER.md. '
            + 'read also handles PDFs and Word files .doc/.docx/.rtf/.odt (returns extracted text, page by page) and images '
            + '(the picture itself comes back — you can look at any image in the workspace).',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['read', 'write', 'list', 'send', 'document'] },
                path: { type: 'string', description: 'Relative to workspace/ (e.g. "SOUL.md", "docs/Заявление.docx").' },
                content: { type: 'string', description: 'File content (for write); HTML body (for document).' },
                title: { type: 'string', description: 'Document only: title stored in file properties.' },
                landscape: { type: 'boolean', description: 'Document only: landscape A4 for wide tables.' },
                pages: { type: 'string', description: 'PDF only: page or range to read, e.g. "3" or "2-7". Default: from page 1.' },
                caption: { type: 'string', description: 'Send only: short note shown with the file.' },
            },
            required: ['action'],
        },
    },

    // ── Interactive prompt ───────────────────────────────────────
    {
        name: 'interactive_prompt',
        description: 'Send buttons to user and wait for selection.',
        input_schema: {
            type: 'object' as const,
            properties: {
                prompt_text: { type: 'string' },
                buttons: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            label: { type: 'string' },
                            value: { type: 'string' },
                        },
                        required: ['label', 'value'],
                    },
                },
                timeout_seconds: { type: 'number' },
            },
            required: ['prompt_text', 'buttons'],
        },
    },

    // ── Sessions (4→1) ──────────────────────────────────────────
    {
        name: 'session',
        description: 'Sub-agent sessions. spawn: task. send: target_session + message. list/kill: run_id (for kill).',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['spawn', 'send', 'list', 'kill'] },
                task: { type: 'string', description: 'Task description (for spawn).' },
                label: { type: 'string' },
                target_session: { type: 'string' },
                message: { type: 'string' },
                wait_for_reply: { type: 'boolean' },
                run_id: { type: 'string' },
                timeout_seconds: { type: 'number' },
            },
            required: ['action'],
        },
    },

    // ── Config (3→1) ────────────────────────────────────────────
    {
        name: 'config',
        description: 'Runtime config. get: key (optional, omit for all). set: key + value. reload: no params.',
        input_schema: {
            type: 'object' as const,
            properties: {
                action: { type: 'string', enum: ['get', 'set', 'reload'] },
                key: { type: 'string' },
                value: { type: 'string' },
            },
            required: ['action'],
        },
    },
];
