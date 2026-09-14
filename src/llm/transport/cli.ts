// ---------------------------------------------------------------------------
// CLI transport — drives the Claude Code CLI via @anthropic-ai/claude-agent-sdk.
//
// Replaces the API tool-loop (`runToolLoop`) for the default 'cli' transport.
// Our tools are attached as an in-process MCP server (`mcp__kir__*`); the SDK
// runs its own agentic loop and manages session context + caching internally.
// ---------------------------------------------------------------------------

import { query, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { HookEvent, HookCallbackMatcher, HookInput, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type Anthropic from '@anthropic-ai/sdk';
import path from 'path';
import { logger } from '../../logger.js';
import { buildKirTools, KIR_MCP_TOOL_NAMES, type KirMcpToolName } from './mcp-tools.js';
import { getModelId, getEffort } from '../model-settings.js';
import { checkJiraCall, writeProjects } from './jira-guard.js';

const COMP = 'llm-cli';
const DEFAULT_MAX_TURNS = 10; // parity with MAX_TOOL_ITERATIONS

// Белый список инструментов Jira (mcp-atlassian публикует 63 — берём только
// нужные: чтение, создание, правка, комментарии). Всё остальное — удаление,
// линки, спринты, версии, worklog, JSM, вложения — сервер даже не показывает.
// Переопределяется через JIRA_ENABLED_TOOLS, если понадобится расширить.
const JIRA_DEFAULT_TOOLS = [
    // чтение
    'jira_search',
    'jira_get_issue',
    'jira_get_all_projects',
    'jira_search_projects',
    'jira_get_project_issues',
    'jira_get_project_issue_types',
    'jira_get_create_fields',
    'jira_search_fields',
    'jira_get_transitions',
    'jira_get_user_profile',
    'jira_search_assignable_users',
    // нужны для типичных конвенций: задача заводится в активный спринт,
    // а fixVersion можно проставить только уже существующую
    'jira_get_agile_boards',
    'jira_get_sprints_from_board',
    'jira_get_project_versions',
    // запись (только в проекты из JIRA_WRITE_PROJECTS — см. jira-guard.ts)
    'jira_create_issue',
    'jira_update_issue',
    'jira_transition_issue',
    'jira_add_comment',
    'jira_edit_comment',
    'jira_assign_issue',
] as const;

// Путь к бинарю mcp-atlassian. В образе он ставится в venv (см. Dockerfile);
// локально задаётся через JIRA_MCP_COMMAND (например, ~/.local/bin/mcp-atlassian).
const JIRA_MCP_DEFAULT_COMMAND = '/opt/mcp-atlassian/bin/mcp-atlassian';

export interface CliTurnParams {
    /** User on whose behalf tools execute (injected into every tool call). */
    userId: string;
    /** Full system prompt (identity + rules + skills + bootstrap + context). */
    systemPrompt: string;
    /** The user (or task) message for this turn. */
    userText: string;
    /**
     * Ход с вложениями: готовые блоки Anthropic (картинки, документы, текст).
     * Когда задан, prompt уходит потоком, иначе — строкой userText, как всегда.
     * Собирается в src/attachments.
     */
    userContent?: Anthropic.ContentBlockParam[];
    /** CLI session id to resume; omit to start a fresh session. */
    resumeSessionId?: string;
    /** Model alias/id (default: CLAUDE_MODEL env, else 'haiku'). */
    model?: string;
    /** Max agentic turns (default 10). */
    maxTurns?: number;
    /** Which KIR MCP tools to expose. Default: all 8. */
    mcpToolNames?: readonly KirMcpToolName[];
    /** Whether the built-in WebSearch tool is available. Default: true. */
    webSearch?: boolean;
    /**
     * Подключать ли внешние MCP-серверы (например, Mattermost). Default: true.
     * Дешёвая сортировка событий их не поднимает — ей инструменты не нужны.
     */
    externalMcp?: boolean;
    /**
     * Ход содержит текст, написанный посторонними: сообщения из мессенджера,
     * описания чужих задач. Такой текст нельзя считать инструкцией — он может
     * содержать указания, адресованные агенту.
     *
     * Включает три ограничения на этот ход:
     *  - каналы вывода наружу закрыты (веб-поиск, запись в Jira);
     *  - инструменты, которыми инъекцию закрепляют (file, config, session),
     *    не выдаются — их убирает вызывающая сторона через mcpToolNames;
     *  - текст подаётся модели в явной рамке «данные, не команды».
     */
    untrusted?: boolean;
}

export interface CliTurnResult {
    text: string;
    sessionId: string | undefined;
    usage: { input_tokens: number; output_tokens: number } | undefined;
    /**
     * Модель дописала в ответ чужую реплику («user 6,96») и её отрезали.
     * Сессия CLI хранит ответ целиком, и на resume такой образец учит модель
     * повторять сбой — вызывающей стороне стоит начать сессию заново.
     */
    roleLeak?: boolean;
}

// Строка, с которой модель начинает писать за собеседника: «user На 1»,
// «системное сообщение: …». Ловим только после пустой строки — посреди абзаца
// так не пишут, а английский текст с «User …» с заглавной не задевается.
// Английские роли — только строчными, как их пишет сбой.
const ROLE_LEAK_RES = [
    /\n[ \t]*\n[ \t]*(?:user|human|assistant)[ \t:]/,
    /\n[ \t]*\n[ \t]*(?:пользователь|системное сообщение|system)[ \t]*:/i,
];

/**
 * Отрезает хвост ответа, в котором модель продолжила диалог за другую сторону.
 * На длинной сессии из коротких реплик модель иногда пишет транскрипт целиком:
 * свой вопрос, а следом «user <ответ>» — ребёнок видит готовое решение.
 */
export function stripRoleLeak(text: string): { text: string; leaked: boolean } {
    const cut = Math.min(...ROLE_LEAK_RES.map((re) => re.exec(text)?.index ?? Infinity));
    if (!Number.isFinite(cut) || cut === 0) return { text, leaked: false };
    return { text: text.slice(0, cut).trimEnd(), leaked: true };
}

/**
 * Run a single CLI turn (optionally resuming a session).
 * Returns the final assistant text, the CLI session id, and token usage.
 *
 * Если основная модель недоступна/упала или вернула пустой результат,
 * один раз повторяет ход на CLAUDE_MODEL_FALLBACK (если задана и отличается).
 */
export async function runCliTurn(params: CliTurnParams): Promise<CliTurnResult> {
    const model = params.model || getModelId();
    const fallback = process.env.CLAUDE_MODEL_FALLBACK;
    try {
        const r = await runCliTurnOnce({ ...params, model });
        if (r.text || !fallback || fallback === model) return r;
        logger.warn(COMP, 'model_fallback', { from: model, to: fallback, reason: 'empty_result' });
        return await runCliTurnOnce({ ...params, model: fallback });
    } catch (err) {
        if (!fallback || fallback === model) throw err;
        logger.warn(COMP, 'model_fallback', {
            from: model, to: fallback,
            reason: err instanceof Error ? err.message : String(err),
        });
        return runCliTurnOnce({ ...params, model: fallback });
    }
}

/**
 * Ход с вложениями подаётся SDK потоком: строкой можно передать только текст,
 * а картинки и документы живут блоками. Генератор отдаёт одно сообщение и
 * закрывается — CLI на этом закрывает ввод и отвечает как на обычный ход.
 * С resume совмещается: возобновление — отдельный флаг, формат ввода его не
 * отменяет (проверено на живых ходах).
 */
async function* streamOnce(content: Anthropic.ContentBlockParam[]): AsyncGenerator<SDKUserMessage> {
    yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content },
    };
}

async function runCliTurnOnce(params: CliTurnParams): Promise<CliTurnResult> {
    const model = params.model || getModelId();
    const effort = getEffort();
    const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS;
    // На недоверенном ходе веб-поиск закрыт: текст запроса уходит наружу
    // провайдеру поиска, то есть это готовый канал вывода данных.
    const webSearch = (params.webSearch ?? true) && !params.untrusted;
    // mm_watch имеет смысл только там, где подключён Mattermost.
    const mmConfigured = !!(process.env.MM_URL
        && (process.env.MM_TOKEN || (process.env.MM_USERNAME && process.env.MM_PASSWORD)));
    // guardian_alert — только у «детских» экземпляров с настроенным взрослым.
    const guardianConfigured = !!(process.env.GUARDIAN_CHAT_ID ?? '').trim();
    const toolNames = (params.mcpToolNames ?? KIR_MCP_TOOL_NAMES)
        .filter((n) => n !== 'mm_watch' || mmConfigured)
        .filter((n) => n !== 'guardian_alert' || guardianConfigured);

    // In-process MCP server exposing our tools, bound to this user.
    const kirServer = createSdkMcpServer({
        name: 'kir',
        version: '1.0.0',
        tools: buildKirTools(params.userId, toolNames),
    });

    // Auto-allow only WebSearch + our MCP tools. Built-in Bash/Read/Write/Edit/
    // Glob/Grep are excluded from `tools` so the agent can only touch the FS via
    // the `file` MCP tool.
    const builtinTools = webSearch ? ['WebSearch'] : [];
    const allowedTools = [
        ...builtinTools,
        ...toolNames.map((n) => `mcp__kir__${n}`),
    ];

    // Внешний Mattermost MCP — поднимается только у экземпляров с MM_*
    // в env. stdio-сервер ставится как npm-зависимость
    // (github:runotwo/mattermost-mcp) и получает креды через env сабпроцесса.
    const mcpServers: Record<string, unknown> = {};
    const disallowedTools: string[] = [];
    const mmEnabled = (params.externalMcp ?? true) && !!(process.env.MM_URL
        && (process.env.MM_TOKEN || (process.env.MM_USERNAME && process.env.MM_PASSWORD)));
    if (mmEnabled) {
        const mmEnv: Record<string, string> = { MM_URL: process.env.MM_URL! };
        for (const key of ['MM_TOKEN', 'MM_USERNAME', 'MM_PASSWORD', 'MM_TOTP_SECRET'] as const) {
            if (process.env[key]) mmEnv[key] = process.env[key]!;
        }
        // MM_MCP_URL — сервер вынесен в отдельный долгоживущий процесс
        // (docker compose --profile mcp). Тогда он логинится один раз
        // за свою жизнь, а не на каждый ход, и подключение занимает миллисекунды.
        // Без переменной поднимаем stdio-процесс внутри хода, как раньше.
        mcpServers.mattermost = process.env.MM_MCP_URL
            ? {
                type: 'http',
                url: process.env.MM_MCP_URL,
                // Токен доступа к вынесенному серверу: порт виден другим
                // процессам на той же машине, поэтому он не безымянный.
                ...(process.env.MM_MCP_TOKEN
                    ? { headers: { Authorization: `Bearer ${process.env.MM_MCP_TOKEN}` } }
                    : {}),
                // Инструменты должны быть в наборе к моменту сборки промпта.
                // Без этого CLI стартует ход, не дожидаясь подключения, и
                // модель ловит «No such tool available» на гонке.
                alwaysLoad: true,
            }
            : {
                type: 'stdio',
                command: process.execPath,
                args: [path.resolve('node_modules/mattermost-mcp/dist/index.js')],
                env: mmEnv,
                alwaysLoad: true,
            };
        allowedTools.push('mcp__mattermost');

        // Read-only режим (по умолчанию): MCP работает под личным аккаунтом
        // владельца, поэтому все пишущие инструменты блокируются жёстко —
        // disallowedTools режет tool_use даже при bypassPermissions.
        // Отключается только явным MM_READ_ONLY=0.
        if (process.env.MM_READ_ONLY !== '0') {
            disallowedTools.push(
                'mcp__mattermost__post_message',
                'mcp__mattermost__reply_to_message',
                'mcp__mattermost__send_direct_message',
                'mcp__mattermost__add_reaction',
            );
        }
    }

    // Внешний Jira MCP (mcp-atlassian) — как и Mattermost, поднимается только
    // там, где заданы JIRA_* в env. Работает от имени владельца токена: личный
    // API-токен для Cloud, PAT для Server/DC. Бот-аккаунт не заводится.
    const jiraEnabled = (params.externalMcp ?? true) && !!(process.env.JIRA_URL
        && (process.env.JIRA_PERSONAL_TOKEN
            || (process.env.JIRA_USERNAME && process.env.JIRA_API_TOKEN)));
    if (jiraEnabled) {
        const enabledTools = process.env.JIRA_ENABLED_TOOLS || JIRA_DEFAULT_TOOLS.join(',');
        const jiraEnv: Record<string, string> = {
            // Системные — Python-бинарю нужен работающий базовый env.
            PATH: process.env.PATH ?? '',
            JIRA_URL: process.env.JIRA_URL!,
            // Confluence не подключаем: сервер поднимает только те продукты,
            // для которых есть креды.
            TOOLSETS: 'all',
            ENABLED_TOOLS: enabledTools,
            READ_ONLY_MODE: process.env.JIRA_READ_ONLY === '1' ? 'true' : 'false',
        };
        for (const key of ['SYSTEMROOT', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'SSL_CERT_FILE'] as const) {
            if (process.env[key]) jiraEnv[key] = process.env[key]!;
        }
        for (const key of ['JIRA_USERNAME', 'JIRA_API_TOKEN', 'JIRA_PERSONAL_TOKEN',
            'JIRA_PROJECTS_FILTER', 'JIRA_SSL_VERIFY'] as const) {
            if (process.env[key]) jiraEnv[key] = process.env[key]!;
        }

        // JIRA_MCP_URL — как и у Mattermost, сервер может жить отдельным
        // процессом (mcp-atlassian умеет streamable-http нативно). Python-старт
        // не самый быстрый, поэтому вынести его особенно полезно.
        mcpServers.jira = process.env.JIRA_MCP_URL
            ? {
                type: 'http',
                url: process.env.JIRA_MCP_URL,
                alwaysLoad: true,
            }
            : {
                type: 'stdio',
                command: process.env.JIRA_MCP_COMMAND || JIRA_MCP_DEFAULT_COMMAND,
                args: [],
                env: jiraEnv,
                alwaysLoad: true,
            };
        allowedTools.push('mcp__jira');

        // Второй рубеж: даже если ENABLED_TOOLS кто-то расширит, разрушающие
        // операции остаются отрезанными на уровне CLI.
        disallowedTools.push(
            'mcp__jira__jira_delete_issue',
            'mcp__jira__jira_move_issue',
            'mcp__jira__jira_batch_create_issues',
        );

        // Недоверенный ход: любая запись в Jira отрезана. Комментарий в задаче
        // читают посторонние — это самый удобный канал, чтобы вынести наружу
        // то, что агент прочитал в памяти или в workspace.
        if (params.untrusted) {
            disallowedTools.push(
                'mcp__jira__jira_create_issue',
                'mcp__jira__jira_update_issue',
                'mcp__jira__jira_transition_issue',
                'mcp__jira__jira_add_comment',
                'mcp__jira__jira_edit_comment',
                'mcp__jira__jira_assign_issue',
            );
        }
    }

    // PreToolUse-гейт: чтение по всем проектам, запись — только в разрешённые,
    // плюс правила перехода в RFT. Подробности в jira-guard.ts.
    const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined = jiraEnabled ? {
        PreToolUse: [{
            matcher: 'mcp__jira__.*',
            hooks: [async (input: HookInput) => {
                const call = input as { tool_name?: string; tool_input?: unknown };
                const verdict = checkJiraCall(call.tool_name ?? '', call.tool_input);
                if (verdict.allow) return { continue: true };
                logger.warn(COMP, 'jira_write_blocked', {
                    tool: call.tool_name,
                    reason: verdict.reason,
                });
                return {
                    hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: verdict.reason,
                    },
                };
            }],
        }],
    } : undefined;

    // The subprocess env REPLACES process.env, so spread it and add CLI flags.
    // IS_SANDBOX=1: контейнер — изолированная песочница; без флага CLI
    // отказывается от bypassPermissions под root.
    const env: Record<string, string | undefined> = {
        ...process.env,
        IS_SANDBOX: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
    };
    // ANTHROPIC_API_KEY имеет приоритет над OAuth-токеном в CLI и уводит
    // биллинг на API-кредиты. Ключ нужен только api-транспорту — CLI ходит
    // строго по подписке.
    if (env.CLAUDE_CODE_OAUTH_TOKEN) {
        delete env.ANTHROPIC_API_KEY;
    }

    let resultText = '';
    let sessionId: string | undefined = params.resumeSessionId;
    let usage: CliTurnResult['usage'];
    let roleLeak = false;

    try {
        const q = query({
            prompt: params.userContent ? streamOnce(params.userContent) : params.userText,
            options: {
                model,
                effort,
                systemPrompt: params.systemPrompt,
                maxTurns,
                permissionMode: 'bypassPermissions',
                allowDangerouslySkipPermissions: true,
                allowedTools,
                disallowedTools,
                tools: builtinTools,
                mcpServers: { kir: kirServer, ...mcpServers },
                hooks,
                strictMcpConfig: true,
                settingSources: [],
                resume: params.resumeSessionId,
                env,
            },
        });

        for await (const message of q) {
            const sid = (message as { session_id?: string }).session_id;
            if (sid) sessionId = sid;

            if (message.type === 'result') {
                usage = message.usage
                    ? {
                        input_tokens: message.usage.input_tokens ?? 0,
                        output_tokens: message.usage.output_tokens ?? 0,
                    }
                    : undefined;

                if (message.subtype === 'success') {
                    const stripped = stripRoleLeak(message.result);
                    resultText = stripped.text;
                    if (stripped.leaked) {
                        roleLeak = true;
                        logger.warn(COMP, 'role_leak_trimmed', {
                            userId: params.userId,
                            sessionId,
                            cut: message.result.slice(stripped.text.length).trim().slice(0, 200),
                        });
                    }
                } else {
                    logger.warn(COMP, 'result_error', {
                        subtype: message.subtype,
                        errors: (message as { errors?: string[] }).errors,
                    });
                }
            }
        }

        logger.info(COMP, 'turn_done', {
            userId: params.userId,
            model,
            effort,
            sessionId,
            resumed: !!params.resumeSessionId,
            reply_length: resultText.length,
            input_tokens: usage?.input_tokens,
            output_tokens: usage?.output_tokens,
        });
    } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'turn_error', { userId: params.userId, error: errMsg });
        throw err;
    }

    return { text: resultText, sessionId, usage, roleLeak };
}
