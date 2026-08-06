// ---------------------------------------------------------------------------
// Гейт записи в Jira.
//
// Читать агент может любой проект, а писать — только в те, что перечислены
// в JIRA_WRITE_PROJECTS. mcp-atlassian такого разделения не умеет:
// JIRA_PROJECTS_FILTER режет и чтение тоже. Поэтому запись фильтруется здесь,
// на PreToolUse — он срабатывает раньше canUseTool и держит даже при
// bypassPermissions.
//
// Второе правило — переход, на котором в workflow стоит валидатор, требующий
// комментарий (id задаётся через JIRA_RFT_TRANSITION_ID). Jira возвращает на
// такой переход невнятную ошибку, поэтому проверяем заранее и объясняем
// агенту, что именно писать.
// ---------------------------------------------------------------------------

/** Инструменты, меняющие состояние Jira. Всё остальное — чтение. */
const WRITE_TOOLS = new Set([
    'jira_create_issue',
    'jira_update_issue',
    'jira_transition_issue',
    'jira_add_comment',
    'jira_edit_comment',
    'jira_assign_issue',
]);

// Пусто по умолчанию: пока JIRA_WRITE_PROJECTS не задан, запись запрещена
// везде. Fail-closed — безопаснее, чем угадывать проект за пользователя.
const DEFAULT_WRITE_PROJECTS: string[] = [];
/** id перехода, требующего комментарий (см. jira_get_transitions). */
const DEFAULT_RFT_TRANSITION_ID = '';

/**
 * Минимальная длина комментария к такому переходу и отсечка отписок. Валидатор
 * Jira пропускает и «.», но тестировщику от такого комментария толку нет.
 */
const RFT_COMMENT_MIN_LENGTH = 10;
const RFT_COMMENT_STOPWORDS = new Set([
    '.', '-', '+', 'done', 'ok', 'ок', 'фикс', 'fix', 'fixed', 'готово',
    'сделано', 'исправлено', 'тест', 'test',
]);

export interface GuardVerdict {
    allow: boolean;
    reason?: string;
}

const ALLOW: GuardVerdict = { allow: true };

/** Проекты, куда разрешена запись. */
export function writeProjects(): string[] {
    const raw = process.env.JIRA_WRITE_PROJECTS;
    if (!raw) return DEFAULT_WRITE_PROJECTS;
    return raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
}

/** `mcp__jira__jira_create_issue` → `jira_create_issue`. */
function bareName(toolName: string): string | undefined {
    const m = /^mcp__jira__(.+)$/.exec(toolName);
    return m?.[1];
}

/** Ключ проекта из аргументов: явный project_key либо префикс issue_key. */
function projectOf(tool: string, args: Record<string, unknown>): string | undefined {
    if (tool === 'jira_create_issue') {
        const key = args.project_key;
        return typeof key === 'string' ? key.trim().toUpperCase() : undefined;
    }
    const issueKey = args.issue_key;
    if (typeof issueKey !== 'string') return undefined;
    const m = /^([A-Z][A-Z0-9_]*)-\d+/i.exec(issueKey.trim());
    return m?.[1]?.toUpperCase();
}

/** Пытается разглядеть смену статуса внутри JSON-строки fields. */
function touchesStatus(fields: unknown): boolean {
    if (typeof fields !== 'string' || !fields) return false;
    try {
        const parsed: unknown = JSON.parse(fields);
        if (parsed && typeof parsed === 'object') {
            return Object.keys(parsed as Record<string, unknown>)
                .some((k) => k.toLowerCase() === 'status');
        }
    } catch {
        // Битый JSON инструмент отвергнет сам; здесь достаточно грубой проверки.
    }
    return /"status"\s*:/i.test(fields);
}

/**
 * Решение по одному вызову Jira-инструмента.
 * Всё, что не удалось однозначно отнести к разрешённому проекту, отклоняется.
 */
export function checkJiraCall(toolName: string, input: unknown): GuardVerdict {
    const tool = bareName(toolName);
    if (!tool || !WRITE_TOOLS.has(tool)) return ALLOW;

    const args = (input ?? {}) as Record<string, unknown>;
    const allowed = writeProjects();
    const project = projectOf(tool, args);

    if (!project) {
        return {
            allow: false,
            reason: `Не удалось определить проект для ${tool}: ожидается `
                + `${tool === 'jira_create_issue' ? 'project_key' : 'issue_key вида PROJ-123'}. `
                + 'Запись без явного проекта запрещена.',
        };
    }

    if (!allowed.includes(project)) {
        const where = allowed.length
            ? `Изменять и создавать задачи можно лишь в: ${allowed.join(', ')}.`
            : 'Запись не разрешена ни в один проект (JIRA_WRITE_PROJECTS не задан).';
        return {
            allow: false,
            reason: `Проект ${project} доступен только для чтения. ${where} `
                + 'Не пытайся обойти это — сообщи пользователю, что задача '
                + `в ${project} требует его собственных рук.`,
        };
    }

    // Статус меняется только через transition — иначе валидатор RFT обходится.
    if (tool === 'jira_update_issue' && touchesStatus(args.fields)) {
        return {
            allow: false,
            reason: 'Менять статус через jira_update_issue нельзя. Используй '
                + 'jira_get_transitions, чтобы узнать доступные переходы, затем '
                + 'jira_transition_issue.',
        };
    }

    if (tool === 'jira_transition_issue') {
        const rftId = process.env.JIRA_RFT_TRANSITION_ID || DEFAULT_RFT_TRANSITION_ID;
        const isRft = !!rftId && String(args.transition_id ?? '').trim() === rftId;
        const comment = typeof args.comment === 'string' ? args.comment.trim() : '';
        const isStub = comment.length < RFT_COMMENT_MIN_LENGTH
            || RFT_COMMENT_STOPWORDS.has(comment.toLowerCase().replace(/[.!]+$/, ''));
        if (isRft && isStub) {
            return {
                allow: false,
                reason: 'Этот переход требует комментария — так настроен workflow. '
                    + 'Передай в параметре comment, что сделано и что проверить '
                    + 'тестировщику (например: «Поправлен парсинг дат в ленте, '
                    + 'проверить пустой список»). Заглушки вроде «.» или «done» '
                    + 'не годятся.',
            };
        }
    }

    return ALLOW;
}
