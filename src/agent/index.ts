// ---------------------------------------------------------------------------
// Agent Orchestrator — full agent loop with context gathering, tool execution,
// memory integration, and message persistence.
// ---------------------------------------------------------------------------

import { chat, getTokenUsage } from '../llm/client.js';
import type { ChatMessage, ContentBlock, Tool, ChatResponse } from '../llm/client.js';
import { TOOLS } from '../llm/tools.js';
import { buildSystemPrompt } from '../llm/prompt.js';
import type { SystemPromptParams } from '../llm/prompt.js';
import { db } from '../db/index.js';
import { executeToolCall } from './skills.js';
import { compactHistory } from './compaction/index.js';
import { searchMemory, semanticSearch, searchMemoryStructured } from '../memory/index.js';
import { autoExtractAndSave } from '../memory/extractor.js';
import { resolveBootstrapContext } from '../workspace/bootstrap.js';
import { buildSkillSnapshot } from '../skills/snapshot.js';
import {
    getOrCreateSession,
    getActiveSessionKey,
    getSessionSummary,
    touchSession,
    migrateExistingMessages,
    getCliSessionId,
    setCliSessionId,
    getLastTouchedAt,
} from '../sessions/index.js';
import { touchCacheWarmer } from '../llm/cache-warmer.js';
import { runCliTurn } from '../llm/transport/cli.js';
import { buildUserContent, type Attachment } from '../attachments/index.js';
import { KIR_MCP_TOOL_NAMES, type KirMcpToolName } from '../llm/transport/mcp-tools.js';
import { appTimezone, localDate, nowUtcIso, parseDbTime } from '../time.js';
import { scheduleCloseout } from './closeout.js';
import { logger } from '../logger.js';

const COMP = 'agent';
const MAX_TOOL_ITERATIONS = 10;

/** Active LLM transport. 'cli' (Claude Agent SDK) is the default; 'api' is fallback. */
function getTransport(): 'cli' | 'api' {
    return process.env.LLM_TRANSPORT === 'api' ? 'api' : 'cli';
}

function getCliModel(): string {
    return process.env.CLAUDE_MODEL || 'haiku';
}

/** Map requested Anthropic tools to the KIR MCP tool subset (unknown names dropped). */
function toMcpToolNames(tools: Tool[] | undefined): readonly KirMcpToolName[] | undefined {
    if (!tools || tools.length === 0) return undefined;
    const set = new Set<string>(KIR_MCP_TOOL_NAMES);
    return tools.map((t) => t.name).filter((n): n is KirMcpToolName => set.has(n));
}

// ---------------------------------------------------------------------------
// CLI session rotation (Phase 3)
// ---------------------------------------------------------------------------

/**
 * Rotate the CLI session if it went idle past SESSION_IDLE_HOURS. Rotation
 * clears cli_session_id (so the next turn starts a fresh CLI session) and
 * schedules a silent closeout of the just-closed period. Never blocks the
 * user's reply.
 *
 * Смены суток здесь нет намеренно: сброс в полночь обрывал живой разговор —
 * агент забывал всё, о чём говорили минуту назад. Дата приходит в системном
 * промпте на каждом ходу, так что сессии не нужно перезапускаться ради неё.
 */
async function maybeRotateSession(userId: string, sessionKey: string): Promise<void> {
    const cliSessionId = getCliSessionId(sessionKey);
    if (!cliSessionId) return; // no active CLI session — nothing to rotate/close

    const lastTouched = getLastTouchedAt(sessionKey);
    if (!lastTouched) return;

    const idleHours = parseInt(process.env.SESSION_IDLE_HOURS || '6', 10);
    const now = new Date();
    const last = parseDbTime(lastTouched);
    if (!last) return;

    const idle = now.getTime() - last.getTime() > idleHours * 3600_000;
    if (!idle) return;

    logger.info(COMP, 'session_rotated', {
        userId, sessionKey, lastTouched, idle,
    });

    setCliSessionId(sessionKey, null); // next turn starts a fresh CLI session
    await scheduleCloseout(userId);    // silent, non-blocking summary of closed period
}
const MAX_TOOL_RESULT_CHARS = 8000;
const TOOL_RESULT_PREVIEW_CHARS = 2000;

// ---------------------------------------------------------------------------
// Data loading helpers
// ---------------------------------------------------------------------------

/**
 * Load conversation history for a session:
 *  - If a persisted summary exists, load it + all messages after the summary cutoff
 *  - Otherwise load all messages for this session
 *
 * Returns messages in chronological order and a parallel array of DB message IDs
 * (-1 for the synthetic summary message).
 */
function loadHistory(sessionKey: string): { messages: ChatMessage[]; messageIds: number[] } {
    const summary = getSessionSummary(sessionKey);

    const messages: ChatMessage[] = [];
    const messageIds: number[] = [];

    if (summary) {
        // Prepend the persisted summary as a synthetic user message
        messages.push({
            role: 'user',
            content: `[Краткое содержание предыдущего разговора]:\n\n${summary.summary}`,
        });
        messageIds.push(-1);

        // Load only messages newer than the summary cutoff
        const rows = db.all<{ id: number; role: string; content: string }>(
            `SELECT id, role, content FROM messages
             WHERE session_key = ? AND id > ?
             ORDER BY created_at ASC`,
            sessionKey,
            summary.lastMessageId,
        );

        for (const r of rows) {
            messages.push({ role: r.role as 'user' | 'assistant', content: r.content });
            messageIds.push(r.id);
        }
    } else {
        // No summary — load all messages
        const rows = db.all<{ id: number; role: string; content: string }>(
            `SELECT id, role, content FROM messages
             WHERE session_key = ?
             ORDER BY created_at ASC`,
            sessionKey,
        );

        for (const r of rows) {
            messages.push({ role: r.role as 'user' | 'assistant', content: r.content });
            messageIds.push(r.id);
        }
    }

    return { messages, messageIds };
}

/**
 * Load user info from the database.
 */
function loadUserInfo(userId: string): {
    timezone: string;
    language: string;
    preferences: string | null;
} {
    const row = db.get<{
        timezone: string;
        language: string;
        preferences: string | null;
    }>(
        `SELECT timezone, language, preferences FROM users WHERE id = ?`,
        userId,
    );

    return row ?? { timezone: 'Europe/Moscow', language: 'ru', preferences: null };
}

/**
 * Count active (scheduled) deferred tasks for a user.
 */
function countActiveTasks(userId: string): number {
    const row = db.get<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM deferred_tasks
         WHERE user_id = ? AND status = 'scheduled'`,
        userId,
    );
    return row?.cnt ?? 0;
}

/**
 * Try to find the user's name from memory.
 *
 * Cached per-process by userId: the name changes rarely, so we avoid an FTS
 * search on every message. (No invalidation — a restart re-reads it.)
 */
const userNameCache = new Map<string, string | undefined>();

function getUserName(userId: string): string | undefined {
    if (userNameCache.has(userId)) return userNameCache.get(userId);

    let name: string | undefined;
    try {
        const memResult = searchMemory('имя пользователя name', 1);
        if (
            memResult &&
            !memResult.includes('No memory entries') &&
            !memResult.includes('Memory is empty') &&
            !memResult.includes('No query provided')
        ) {
            const nameMatch = memResult.match(/(?:имя|name)[:\s]+(\S+)/i);
            if (nameMatch) name = nameMatch[1];
        }
    } catch {
        // Ignore — name is optional
    }

    userNameCache.set(userId, name);
    return name;
}

/**
 * Search memory for relevant context. Returns undefined if nothing found.
 */
async function getMemoryContext(query: string): Promise<string | undefined> {
    try {
        const result = await semanticSearch(query, 5);
        if (
            !result ||
            result.includes('No memory entries') ||
            result.includes('Memory is empty') ||
            result.includes('No query provided')
        ) {
            return undefined;
        }
        return result;
    } catch {
        return undefined;
    }
}

/**
 * Save a message to the database with session key.
 */
function persistMessage(
    userId: string,
    sessionKey: string,
    role: 'user' | 'assistant',
    content: string,
): void {
    db.run(
        `INSERT INTO messages (user_id, session_key, role, content) VALUES (?, ?, ?, ?)`,
        userId,
        sessionKey,
        role,
        content,
    );
}

// ---------------------------------------------------------------------------
// Text extraction helpers
// ---------------------------------------------------------------------------

function extractText(content: ContentBlock[]): string {
    return content
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n')
        .trim();
}

function extractToolUseBlocks(content: ContentBlock[]): ContentBlock[] {
    return content.filter((b) => b.type === 'tool_use');
}

// ---------------------------------------------------------------------------
// Context gathering
// ---------------------------------------------------------------------------

interface AgentContext {
    userInfo: { timezone: string; language: string; preferences: string | null };
    userName: string | undefined;
    activeTasks: number;
    memoryContext: string | undefined;
    systemPrompt: string;
}

/**
 * Gather all context needed for a prompt: user info, memory,
 * active tasks, then build the system prompt.
 */
async function gatherContext(
    userId: string,
    queryText: string,
    transport: 'cli' | 'api' = 'api',
): Promise<AgentContext> {
    const userInfo = loadUserInfo(userId);
    const activeTasks = countActiveTasks(userId);
    const userName = getUserName(userId);

    // ── Hot-path memory auto-selection (CLI only) ──
    // Pull a few relevant chunks by query, but drop the personality files
    // (SOUL/RULES/USER) — those are already in the bootstrap section. The model
    // is told to treat these as hints and verify. Search errors are swallowed.
    let autoMemory: Array<{ sourceFile: string; chunkText: string }> | undefined;
    if (transport === 'cli' && queryText && queryText.trim().length > 0) {
        try {
            const hits = searchMemoryStructured(queryText, 3)
                .filter((h) => !/^(SOUL|RULES|USER)\.md$/i.test(h.sourceFile));
            if (hits.length > 0) autoMemory = hits;
        } catch { /* never break the reply on memory errors */ }
    }

    // ── Load bootstrap files (SOUL.md, RULES.md, USER.md) ──
    const workspaceDir = process.env.WORKSPACE_PATH || './workspace';
    const bootstrap = resolveBootstrapContext(workspaceDir);

    // ── Build skill snapshot ──
    const skillSnapshot = buildSkillSnapshot(workspaceDir);

    // ── Load date-relevant facts from KG (birthdays, events, etc.) ──
    let dateFacts: string | undefined;
    try {
        const { getMemoryDb } = await import('../memory/index.js');
        const { initKnowledgeGraph, getDateRelevantFacts } = await import('../memory/knowledge-graph.js');
        const memDb = getMemoryDb();
        if (memDb) {
            initKnowledgeGraph(memDb);
            // Дата берётся из пояса инстанса, а не сдвигом на «плюс три»:
            // смещение — свойство пояса, а не константа в коде.
            const todayStr = localDate();
            const facts = getDateRelevantFacts(memDb, todayStr, 0);
            if (facts.length > 0) {
                dateFacts = facts.map(f => {
                    const props = JSON.parse((f as any).properties_json || '{}');
                    const typeLabel = props.date_type === 'recurring' ? 'ежегодно'
                        : props.date_type === 'monthly' ? 'ежемесячно'
                        : props.date_type === 'weekly' ? 'еженедельно'
                        : '';
                    const label = typeLabel ? ` (${typeLabel})` : '';
                    return `- ${(f as any).subject}: ${(f as any).predicate} — ${(f as any).object}${label}`;
                }).join('\n');
            }
        }
    } catch { /* KG not initialized yet — skip silently */ }

    const promptParams: SystemPromptParams = {
        currentDatetime: nowUtcIso(),
        // Пояс инстанса, а не колонка users.timezone: планировщик, кроны и
        // заметки живут по TZ процесса, и промпт обязан говорить о том же
        // поясе — иначе модель считает время в одном, а система в другом.
        userTimezone: appTimezone(),
        userName,
        tools: TOOLS as Tool[],
        activeDeferredTasksCount: activeTasks,
        memoryContext: undefined,
        bootstrapContext: bootstrap.promptSection,
        skillsPrompt: skillSnapshot.prompt || undefined,
        dateFacts,
        autoMemory,
        transport,
    };

    const systemPrompt = buildSystemPrompt(promptParams);

    return {
        userInfo,
        userName,
        activeTasks,
        memoryContext: undefined,
        systemPrompt,
    };
}

// ---------------------------------------------------------------------------
// Tool use loop
// ---------------------------------------------------------------------------

/**
 * Run the tool-use loop: call LLM, execute tools, feed results back, repeat.
 * Returns the final text response.
 */
async function runToolLoop(
    userId: string,
    messages: ChatMessage[],
    systemPrompt: string,
    toolsOverride?: Tool[],
): Promise<string> {
    const tools = toolsOverride ?? TOOLS as Tool[];
    let finalText = '';

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
        // ── Call LLM ──────────────────────────────────────────
        let response: ChatResponse;
        try {
            response = await chat(messages, tools, systemPrompt);
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const isPromptTooLong =
                errMsg.toLowerCase().includes('prompt is too long') ||
                (errMsg.includes('400') && errMsg.toLowerCase().includes('prompt'));

            if (!isPromptTooLong) throw err;

            // ── Prompt-too-long fallback: drop oldest 20% of messages and retry ──
            const dropCount = Math.max(1, Math.floor(messages.length * 0.2));
            const minMessages = 2; // keep at least summary/first + latest user message
            const maxDrop = Math.max(0, messages.length - minMessages);
            const actualDrop = Math.min(dropCount, maxDrop);

            if (actualDrop === 0) {
                logger.error(COMP, 'prompt_too_long_cannot_trim', {
                    user_id: userId,
                    message_count: messages.length,
                });
                return 'Сообщение слишком длинное для обработки. Пожалуйста, начни новый диалог или сократи запрос.';
            }

            logger.warn(COMP, 'prompt_too_long_trimming', {
                user_id: userId,
                message_count: messages.length,
                dropping: actualDrop,
            });

            messages.splice(0, actualDrop);

            // Retry once after trimming
            try {
                response = await chat(messages, tools, systemPrompt);
            } catch (retryErr) {
                const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                logger.error(COMP, 'prompt_too_long_retry_failed', {
                    user_id: userId,
                    error: retryMsg,
                    message_count: messages.length,
                });
                return 'Не удалось обработать сообщение даже после сокращения истории. Пожалуйста, начни новый диалог.';
            }
        }

        logger.debug(COMP, 'llm_turn', {
            iteration,
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            stop_reason: response.stop_reason,
        });

        // ── Handle pause_turn (server-side tool like web_search) ─
        if (response.stop_reason === 'pause_turn') {
            // Server-side tool (web search) is processing.
            // Send the response back as assistant message so the API continues.
            messages.push({ role: 'assistant', content: response.content });
            logger.info(COMP, 'pause_turn', { iteration });
            continue;
        }

        // ── Check for tool_use blocks ─────────────────────────
        const toolUseBlocks = extractToolUseBlocks(response.content);

        if (toolUseBlocks.length === 0) {
            finalText = extractText(response.content);
            break;
        }

        // ── Append assistant message (text + tool_use blocks) ─
        messages.push({
            role: 'assistant',
            content: response.content,
        });

        // ── Execute each tool call ────────────────────────────
        const toolResults: ContentBlock[] = [];
        for (const block of toolUseBlocks) {
            const toolName = block.name!;
            const toolId = block.id!;

            logger.info(COMP, 'tool_call', {
                tool: toolName,
                id: toolId,
                iteration,
            });

            // Inject userId into every tool call input
            const toolInput = {
                ...(block.input as Record<string, unknown>),
                user_id: userId,
            };

            let result: string;
            try {
                result = await executeToolCall(toolName, toolInput);
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                logger.error(COMP, 'tool_execution_error', {
                    tool: toolName,
                    error: errMsg,
                });
                result = JSON.stringify({
                    status: 'error',
                    message: `Ошибка выполнения ${toolName}: ${errMsg}`,
                });
            }

            // ── Cap oversized tool results ────────────────
            if (result.length > MAX_TOOL_RESULT_CHARS) {
                const originalLength = result.length;
                result =
                    result.slice(0, TOOL_RESULT_PREVIEW_CHARS) +
                    `\n\n[... truncated, full result: ${originalLength} chars. Only first ${TOOL_RESULT_PREVIEW_CHARS} chars shown.]`;
                logger.info(COMP, 'tool_result_truncated', {
                    tool: toolName,
                    id: toolId,
                    original_length: originalLength,
                    truncated_length: result.length,
                });
            }

            toolResults.push({
                type: 'tool_result',
                tool_use_id: toolId,
                content: result,
            });

            logger.debug(COMP, 'tool_result', {
                tool: toolName,
                id: toolId,
                result_length: result.length,
            });
        }

        // ── Feed tool results back as a user message ──────────
        messages.push({
            role: 'user',
            content: toolResults,
        });

        // ── Guard: last iteration ─────────────────────────────
        if (iteration === MAX_TOOL_ITERATIONS - 1) {
            logger.warn(COMP, 'max_iterations_reached', {
                iterations: MAX_TOOL_ITERATIONS,
                user_id: userId,
            });
            finalText =
                'Извини, обработка заняла слишком много шагов. Попробуй переформулировать запрос.';
        }
    }

    return finalText;
}

// ---------------------------------------------------------------------------
// Public API: processMessage
// ---------------------------------------------------------------------------

/**
 * Process an incoming user message end-to-end:
 *  1. Load conversation history from DB
 *  2. Load user info (timezone, preferences)
 *  3. Count active deferred tasks
 *  5. Build system prompt dynamically
 *  6. Search memory for relevant context
 *  7. Run agent loop (LLM + tool execution)
 *  8. Persist messages to DB
 *  9. Log token usage
 * 10. Return text reply
 */
// Per-user lock to prevent concurrent message processing.
// Without this, fast consecutive messages get processed in parallel
// and the model sees stale history, causing duplicate/merged responses.
const userLocks = new Map<string, Promise<unknown>>();

async function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = userLocks.get(userId) ?? Promise.resolve();
    const current = prev.then(fn, fn); // run fn after previous finishes (even if it failed)
    userLocks.set(userId, current);
    try {
        return await current;
    } finally {
        // Clean up if this is still the latest
        if (userLocks.get(userId) === current) {
            userLocks.delete(userId);
        }
    }
}

export interface ProcessMessageOptions {
    /**
     * Текст написан посторонними (сообщения мессенджера, чужие задачи), а не
     * владельцем. Такой ход идёт с урезанным набором инструментов и закрытыми
     * каналами вывода наружу — см. `untrusted` в CliTurnParams.
     */
    untrusted?: boolean;
    /**
     * Файлы, приложенные к сообщению: картинки, документы. Разбираются в
     * src/attachments — часть уходит модели как есть, часть текстом.
     * На недоверенном ходе игнорируются.
     */
    attachments?: readonly Attachment[];
}

/**
 * Инструменты, доступные на недоверенном ходе. Убраны те, которыми инъекцию
 * закрепляют или выносят данные:
 *   file    — запись в SOUL.md / RULES.md / навыки, то есть в собственный промпт;
 *   config  — чтение настроек;
 *   session — порождение подагентов с полным набором инструментов.
 * Чтение памяти и подписки на каналы оставлены: без них разбор события теряет
 * смысл, а сами по себе они наружу ничего не отдают.
 */
const UNTRUSTED_TOOL_NAMES: readonly KirMcpToolName[] = [
    'memory', 'kg', 'memory_tunnels', 'deferred_task', 'mm_watch', 'interactive_prompt',
];

export async function processMessage(
    userId: string,
    text: string,
    opts?: ProcessMessageOptions,
): Promise<string> {
    return withUserLock(userId, () => _processMessage(userId, text, opts));
}

/**
 * CLI-transport message processing.
 *
 * The Claude Agent SDK maintains conversation context inside its own session
 * (resumed via cli_session_id), so we do NOT load history, run compaction, or
 * touch the cache-warmer. The user text and the reply are still persisted to
 * the `messages` table as a log/source for evolution and daily closeout.
 */
async function _processMessageCli(
    userId: string,
    text: string,
    sessionKey: string,
    opts?: ProcessMessageOptions,
): Promise<string> {
    // Rotate the CLI session first (idle) so this turn resumes the
    // correct session (or starts fresh) and the closed period gets summarized.
    await maybeRotateSession(userId, sessionKey);

    // Вложения (картинки, документы) уходят модели блоками, а в историю и в
    // подбор памяти идёт текстовая версия того же хода. На недоверенном ходе
    // вложений нет: чужой файл — такой же канал инъекции, как чужой текст.
    const attachments = opts?.untrusted ? [] : (opts?.attachments ?? []);
    const built = attachments.length > 0
        ? await buildUserContent(text, attachments)
        : null;
    const turnText = built?.text ?? text;

    const ctx = await gatherContext(userId, turnText, 'cli');

    logger.debug(COMP, 'context_gathered', {
        user_id: userId,
        session_key: sessionKey,
        transport: 'cli',
        timezone: ctx.userInfo.timezone,
        active_tasks: ctx.activeTasks,
        user_name: ctx.userName,
    });

    const resumeSessionId = getCliSessionId(sessionKey) ?? undefined;

    let result;
    try {
        result = await runCliTurn({
            userId,
            systemPrompt: ctx.systemPrompt,
            userText: turnText,
            userContent: built?.blocks,
            resumeSessionId,
            model: getCliModel(),
            untrusted: opts?.untrusted,
            mcpToolNames: opts?.untrusted ? UNTRUSTED_TOOL_NAMES : undefined,
        });
    } catch (err) {
        if (!resumeSessionId) throw err;
        // Протухший resume (стёрт data/claude, истекла сессия CLI) не должен
        // заклинить диалог: сбрасываем cli_session_id и повторяем с чистой сессией.
        logger.warn(COMP, 'cli_resume_failed_retry_fresh', {
            user_id: userId,
            stale_session_id: resumeSessionId,
            error: err instanceof Error ? err.message : String(err),
        });
        setCliSessionId(sessionKey, null);
        result = await runCliTurn({
            userId,
            systemPrompt: ctx.systemPrompt,
            userText: turnText,
            userContent: built?.blocks,
            model: getCliModel(),
            untrusted: opts?.untrusted,
            mcpToolNames: opts?.untrusted ? UNTRUSTED_TOOL_NAMES : undefined,
        });
    }

    // Persist the CLI session id so the next turn resumes this session.
    // Если модель дописала реплику за собеседника, сессию не продолжаем:
    // в её истории ответ остался целиком и на resume сбой повторяется.
    if (result.roleLeak) {
        setCliSessionId(sessionKey, null);
        logger.warn(COMP, 'cli_session_dropped_role_leak', {
            user_id: userId,
            cli_session_id: result.sessionId,
        });
    } else if (result.sessionId) {
        setCliSessionId(sessionKey, result.sessionId);
    }

    const finalText = result.text ||
        'Извини, не удалось сформировать ответ. Попробуй переформулировать запрос.';

    persistMessage(userId, sessionKey, 'user', turnText);
    persistMessage(userId, sessionKey, 'assistant', finalText);
    touchSession(sessionKey);

    // Fire-and-forget regex fact capture from the USER text only (not the reply).
    void Promise.resolve()
        .then(() => autoExtractAndSave([{ role: 'user', content: turnText }]))
        .catch((err) => logger.error(COMP, 'auto_extract_error', { error: String(err) }));

    logger.info(COMP, 'process_message_done', {
        user_id: userId,
        transport: 'cli',
        reply_length: finalText.length,
        cli_session_id: result.sessionId,
        input_tokens: result.usage?.input_tokens,
        output_tokens: result.usage?.output_tokens,
    });

    return finalText;
}

async function _processMessage(
    userId: string,
    text: string,
    opts?: ProcessMessageOptions,
): Promise<string> {
    logger.info(COMP, 'process_message_start', {
        user_id: userId,
        text_length: text.length,
        untrusted: !!opts?.untrusted,
    });

    try {
        // ── 0. Resolve session ───────────────────────────────
        const sessionKey = getActiveSessionKey(userId);
        getOrCreateSession(userId); // ensure main session exists

        // ── CLI transport: the SDK owns history + compaction + caching. ──
        // We only build the system prompt, resume the CLI session, and log
        // the exchange into `messages` (for evolution + closeout).
        if (getTransport() === 'cli') {
            return await _processMessageCli(userId, text, sessionKey, opts);
        }

        // Запасной путь показывать модели вложения не умеет: у него свой узкий
        // тип блоков. Файлы сводятся к тексту — извлечённому, где он есть, и к
        // честному «посмотреть не могу» для картинок.
        if (opts?.attachments?.length && !opts.untrusted) {
            text = (await buildUserContent(text, opts.attachments, { nativeSupported: false })).text;
        }

        // ── 1. Load conversation history (summary + messages after cutoff) ──
        const { messages: history, messageIds } = loadHistory(sessionKey);

        // DEBUG: log what messages the model will see
        logger.info(COMP, 'history_loaded', {
            user_id: userId,
            session_key: sessionKey,
            count: history.length,
            has_summary: messageIds[0] === -1,
            messages: history.map((m, i) => ({
                i,
                role: m.role,
                id: messageIds[i],
                preview: typeof m.content === 'string' ? m.content.substring(0, 80) : '[blocks]',
            })),
        });

        // ── 1b. Compact history if it exceeds token budget ───
        const compactedHistory = await compactHistory(userId, history, sessionKey, messageIds);

        // ── 1c. Ensure history ends with assistant message ───
        while (
            compactedHistory.length > 0 &&
            compactedHistory[compactedHistory.length - 1].role === 'user'
        ) {
            compactedHistory.pop();
        }

        // Append the new user message
        compactedHistory.push({ role: 'user', content: text });

        // ── 2-6. Gather context and build system prompt ───────
        const ctx = await gatherContext(userId, text);

        logger.debug(COMP, 'context_gathered', {
            user_id: userId,
            session_key: sessionKey,
            timezone: ctx.userInfo.timezone,
            active_tasks: ctx.activeTasks,
            has_memory_context: !!ctx.memoryContext,
            user_name: ctx.userName,
        });

        // ── 7. Run agent loop ─────────────────────────────────
        const finalText = await runToolLoop(
            userId,
            [...compactedHistory],
            ctx.systemPrompt,
        );

        // ── 8. Persist messages (session-scoped) ─────────────
        persistMessage(userId, sessionKey, 'user', text);
        persistMessage(userId, sessionKey, 'assistant', finalText);

        // Touch session
        touchSession(sessionKey);

        // ── 8b. Keep prompt cache warm for 20 min ────────────
        touchCacheWarmer(userId, ctx.systemPrompt, TOOLS as Tool[]);

        // ── 9. Log token usage ────────────────────────────────
        const tokenUsage = getTokenUsage();
        logger.info(COMP, 'process_message_done', {
            user_id: userId,
            reply_length: finalText.length,
            cumulative_input_tokens: tokenUsage.total_input,
            cumulative_output_tokens: tokenUsage.total_output,
        });

        return finalText;
    } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'process_message_error', {
            user_id: userId,
            error: errMsg,
        });

        return 'Произошла ошибка при обработке сообщения. Пожалуйста, попробуй ещё раз через некоторое время.';
    }
}

// ---------------------------------------------------------------------------
// Public API: processSystemEvent
// ---------------------------------------------------------------------------

/**
 * Process a system event (e.g., deferred task execution by the scheduler).
 *
 * Unlike processMessage, this does NOT load user history and does NOT persist
 * messages — it's a one-shot prompt execution with full tool access.
 *
 * @param params.userId  - The user on whose behalf this runs
 * @param params.prompt  - The prompt to send to the LLM
 * @param params.context - Optional additional context to inject
 * @param params.throwOnError - Бросать исключение вместо текста «Ошибка…».
 *   Фоновые разборы с курсором (эволюция, closeout) иначе принимают текст
 *   ошибки за результат, сдвигают курсор и теряют период навсегда.
 */
export async function processSystemEvent(params: {
    userId: string;
    prompt: string;
    context?: string;
    sessionKey?: string;
    tools?: Tool[];
    systemPrompt?: string;
    throwOnError?: boolean;
}): Promise<string> {
    const { userId, prompt, context } = params;

    logger.info(COMP, 'process_system_event_start', {
        user_id: userId,
        prompt_length: prompt.length,
        has_context: !!context,
        light: !!params.systemPrompt,
    });

    try {
        const transport = getTransport();

        // ── 1. Build the injected message text ────────────────
        let messageText = prompt;
        if (context) {
            messageText = `[Контекст задачи]: ${context}\n\n${prompt}`;
        }

        // ── CLI transport: one-off SDK turn (no resume). ──────
        if (transport === 'cli') {
            const systemPrompt = params.systemPrompt ??
                (await gatherContext(userId, prompt, 'cli')).systemPrompt;

            // A restricted tool set (e.g. evolution → file+kg) also disables WebSearch.
            const mcpToolNames = toMcpToolNames(params.tools);
            const webSearch = !mcpToolNames;

            const result = await runCliTurn({
                userId,
                systemPrompt,
                userText: messageText,
                model: getCliModel(),
                mcpToolNames,
                webSearch,
            });

            logger.info(COMP, 'process_system_event_done', {
                user_id: userId,
                transport: 'cli',
                reply_length: result.text.length,
                context,
            });

            if (!result.text && params.throwOnError) {
                throw new Error('пустой ответ на системную задачу');
            }
            return result.text || `Ошибка: пустой ответ на системную задачу.`;
        }

        // ── API transport (fallback) ──────────────────────────
        const systemPrompt = params.systemPrompt ?? (await gatherContext(userId, prompt)).systemPrompt;

        const messages: ChatMessage[] = [
            { role: 'user', content: messageText },
        ];

        const finalText = await runToolLoop(
            userId,
            messages,
            systemPrompt,
            params.tools,
        );

        logger.info(COMP, 'process_system_event_done', {
            user_id: userId,
            reply_length: finalText.length,
            context,
        });

        if (!finalText && params.throwOnError) {
            throw new Error('пустой ответ на системную задачу');
        }
        return finalText;
    } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error(COMP, 'process_system_event_error', {
            user_id: userId,
            error: errMsg,
        });

        if (params.throwOnError) throw err;
        return `Ошибка при выполнении системной задачи: ${errMsg}`;
    }
}
