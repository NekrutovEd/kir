// ---------------------------------------------------------------------------
// Человеческое описание действия, на которое агент просит разрешение.
//
// Раньше пользователь видел техническую строку:
//
//     Действие: Выполнение инструмента «file:write»
//     Класс: destructive
//     Параметры: {"action":"write","path":"RULES.md","content":"# Прави…
//
// По ней нельзя решить ничего: неясно, что за файл, зачем в него пишут и что
// будет, если нажать «нет». А отвечают на эти кнопки не только автор системы —
// ещё жена и мама, для которых «file:write» не значит вообще ничего.
//
// Здесь из имени инструмента и аргументов собирается три части:
//   • что произойдёт — обычной фразой, с конкретным объектом;
//   • почему спрашиваем — чем это действие отличается от рутинного;
//   • что будет при отказе — чтобы «нет» был осознанным выбором.
// ---------------------------------------------------------------------------

import { db } from '../db/index.js';
import { describeCron, formatHuman, parseUserDateTime } from '../time.js';

export interface ActionDescription {
    /** Одна строка: что именно произойдёт. */
    title: string;
    /** Подробности — объект действия, время, содержимое. */
    details: string[];
    /** Почему спрашиваем и что случится при отказе. */
    consequence: string;
}

// ---------------------------------------------------------------------------
// Помощники
// ---------------------------------------------------------------------------

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

/** Короткая цитата произвольного текста для показа в сообщении. */
function quote(text: string, limit = 160): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > limit ? `«${clean.slice(0, limit)}…»` : `«${clean}»`;
}

/**
 * О чём напоминание с таким id — по тексту задачи, а не по её номеру.
 * «Задача: 6584128d-f707-…» не сообщает человеку ничего; отвечать на такой
 * вопрос он может только наугад.
 */
function taskSubject(taskId: string): string | null {
    if (!taskId) return null;
    try {
        const row = db.get<{ payload: string | null; context: string | null }>(
            `SELECT payload, context FROM deferred_tasks WHERE id = ?`,
            taskId,
        );
        if (!row) return null;

        if (row.payload) {
            try {
                const prompt = (JSON.parse(row.payload) as { prompt?: string }).prompt;
                if (prompt) return prompt;
            } catch { /* payload может быть не JSON */ }
        }
        return row.context || null;
    } catch {
        return null;
    }
}

/** Чем занят фоновый помощник с таким run_id. */
function subagentSubject(runId: string): string | null {
    if (!runId) return null;
    try {
        const row = db.get<{ task: string | null; label: string | null }>(
            `SELECT task, label FROM subagent_runs WHERE run_id = ?`,
            runId,
        );
        return row?.task || row?.label || null;
    } catch {
        return null;
    }
}

/** Предикаты в графе пишутся через подчёркивание — человеку это читать незачем. */
function humanizePredicate(predicate: string): string {
    return predicate.replace(/_/g, ' ').trim();
}

/** Человеческое имя файла личности, если это он. */
const PERSONALITY_FILES: Record<string, string> = {
    'soul.md': 'характер и манера общения',
    'rules.md': 'правила работы',
    'user.md': 'факты о тебе',
    'config.json': 'настройки агента',
};

function describeFile(path: string): string {
    const base = path.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
    const meaning = PERSONALITY_FILES[base];
    if (meaning) return `${path} — ${meaning}`;
    if (path.replace(/\\/g, '/').toLowerCase().startsWith('skills/')) {
        return `${path} — инструкция, которой агент будет следовать дальше`;
    }
    return path;
}

/** Момент запуска задачи словами; на неразобранном — исходная строка. */
function describeMoment(raw: string): string {
    const at = parseUserDateTime(raw);
    return at ? formatHuman(at) : raw;
}

// ---------------------------------------------------------------------------
// Описания по инструментам
// ---------------------------------------------------------------------------

type Describer = (args: Record<string, unknown>) => ActionDescription;

const DESCRIBERS: Record<string, Describer> = {
    'file:write': (args) => {
        const path = str(args.path) || 'файл';
        const content = str(args.content);
        return {
            title: `Изменить файл «${path}»`,
            details: [
                `Что за файл: ${describeFile(path)}`,
                content ? `Новый размер: ${content.length} символов` : '',
            ].filter(Boolean),
            consequence: 'Файл будет перезаписан целиком. Прежняя версия сохранится в истории — изменение можно откатить.',
        };
    },

    'deferred_task:create': (args) => {
        const payload = (args.payload ?? {}) as Record<string, unknown>;
        const what = str(payload.prompt) || str(args.context) || 'напоминание';
        const cron = str(args.recurrence_cron);
        return {
            title: cron ? 'Создать повторяющееся напоминание' : 'Создать напоминание',
            details: [
                `О чём: ${quote(what)}`,
                cron
                    ? `Когда: ${describeCron(cron)} — и так каждый раз, пока не отменишь`
                    : `Когда: ${describeMoment(str(args.fire_at))}`,
            ],
            consequence: cron
                ? 'Повторяющееся напоминание живёт само по себе: агент будет запускать его без твоего участия. Отменить можно командой /tasks.'
                : 'Агент напомнит один раз в указанное время.',
        };
    },

    'deferred_task:cancel': (args) => {
        const subject = taskSubject(str(args.task_id));
        return {
            title: 'Отменить запланированное напоминание',
            details: [subject ? `О чём было: ${quote(subject)}` : 'Какое именно — определить не удалось'],
            consequence: 'Напоминание больше не сработает. Восстановить его можно только создав заново.',
        };
    },

    'kg:invalidate': (args) => ({
        title: 'Пометить факт устаревшим',
        details: [
            `Факт: ${str(args.subject)} — ${humanizePredicate(str(args.predicate))} — ${str(args.object)}`,
            str(args.ended_at) ? `Считать неверным с: ${str(args.ended_at)}` : '',
        ].filter(Boolean),
        consequence: 'Агент перестанет опираться на этот факт. Сам факт остаётся в истории — видно, что он был и когда закончился.',
    }),

    'session:kill': (args) => {
        const subject = subagentSubject(str(args.run_id));
        return {
            title: 'Остановить фонового помощника',
            details: [subject ? `Он занят: ${quote(subject)}` : 'Чем занят — определить не удалось'],
            consequence: 'Незаконченная работа этого помощника пропадёт.',
        };
    },

    'config:set': (args) => ({
        title: 'Изменить настройку агента',
        details: [`${str(args.key)} → ${str(args.value)}`],
        consequence: 'Настройка применится сразу и переживёт перезапуск.',
    }),
};

// ---------------------------------------------------------------------------
// Публичный API
// ---------------------------------------------------------------------------

/**
 * Build a human-readable description of a tool call awaiting approval.
 * Для незнакомого инструмента честно говорим, что действие незнакомое: это
 * ровно тот случай, когда отказ — разумное поведение по умолчанию.
 */
export function describeAction(
    toolKey: string,
    args: Record<string, unknown>,
): ActionDescription {
    const describer = DESCRIBERS[toolKey];
    if (describer) {
        try {
            return describer(args ?? {});
        } catch {
            // Кривые аргументы не должны мешать спросить разрешение.
        }
    }

    return {
        title: 'Выполнить незнакомое действие',
        details: [`Внутреннее имя: ${toolKey}`],
        consequence: 'Система не знает, что это действие делает, поэтому спрашивает. Если ты не просил ничего подобного — откажи.',
    };
}

/** Короткое название действия для списков (история подтверждений). */
export function describeToolShort(toolKey: string): string {
    const known = DESCRIBERS[toolKey];
    if (!known) return toolKey;
    return known({}).title;
}

/** Русские названия решений — для истории подтверждений. */
export const DECISION_LABELS: Record<string, string> = {
    'allow-once': 'разрешено',
    'allow-always': 'разрешено навсегда',
    'deny': 'отказано',
};
