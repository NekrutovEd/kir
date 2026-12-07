import type { Context } from 'grammy';
import { InputFile } from 'grammy';
import { logger } from '../logger.js';
import { formatForTelegram, stripMarkdown } from './format.js';
import { splitMessage } from './sender.js';
import { hasRichStructure, prepareRichMarkdown, splitRichMarkdown, trySendRich } from './rich.js';
import {
    MAX_DOWNLOAD_BYTES,
    downloadTelegramFile,
    saveIncomingFile,
    toAttachment,
} from './files.js';
import type { Attachment } from '../attachments/index.js';
import { buildIncomingContext } from './message-context.js';
import { formatDbTimeHuman } from '../time.js';
import { describeToolShort, DECISION_LABELS } from '../skills/approval-describe.js';
import { transcribeVoice, isSttEnabled, getMaxDurationSec } from '../stt/index.js';

// ── Constants ──────────────────────────────────────────────────────────────

const TELEGRAM_MAX_LENGTH = 4096;
const BOT_START_TIME = Date.now();

// ── Types ──────────────────────────────────────────────────────────────────

export type MessageProcessor = (
    userId: string,
    text: string,
    attachments?: readonly Attachment[],
) => Promise<string>;

export interface StatusData {
    uptimeSeconds: number;
    scheduledTasksCount: number;
    memoryEntries: number;
    dbSizeBytes: number;
}

export type StatusProvider = () => Promise<StatusData>;
export type TasksProvider = () => Promise<string>;
export type ExportProvider = (userId: string) => Promise<Record<string, unknown>>;
export type DeleteHandler = (userId: string) => Promise<void>;
export type EvolutionRunner = (userId: string) => Promise<string | null>;

// ── State (dependency injection via setters) ───────────────────────────────

let processor: MessageProcessor | null = null;
let statusProvider: StatusProvider | null = null;
let tasksProvider: TasksProvider | null = null;
let exportProvider: ExportProvider | null = null;
let deleteHandler: DeleteHandler | null = null;
let evolutionRunner: EvolutionRunner | null = null;

// Pending delete confirmations: userId → timestamp
const pendingDeletes = new Map<string, number>();
const DELETE_CONFIRM_TIMEOUT_MS = 60_000;

// ── Dependency injection ───────────────────────────────────────────────────

export function setMessageProcessor(fn: MessageProcessor): void {
    processor = fn;
    logger.info('telegram', 'message_processor_set');
}

export function setStatusProvider(fn: StatusProvider): void {
    statusProvider = fn;
    logger.info('telegram', 'status_provider_set');
}

export function setTasksProvider(fn: TasksProvider): void {
    tasksProvider = fn;
    logger.info('telegram', 'tasks_provider_set');
}

export function setExportProvider(fn: ExportProvider): void {
    exportProvider = fn;
    logger.info('telegram', 'export_provider_set');
}

export function setDeleteHandler(fn: DeleteHandler): void {
    deleteHandler = fn;
    logger.info('telegram', 'delete_handler_set');
}

export function setEvolutionRunner(fn: EvolutionRunner): void {
    evolutionRunner = fn;
    logger.info('telegram', 'evolution_runner_set');
}

// ── Reply helper ───────────────────────────────────────────────────────────

/**
 * Reply with text: try Markdown first, fall back to plain text on parse error.
 * Handles splitting for long messages.
 */
async function safeReply(ctx: Context, text: string): Promise<void> {
    const chunks = splitMessage(text, TELEGRAM_MAX_LENGTH);

    for (const chunk of chunks) {
        try {
            const formatted = formatForTelegram(chunk);
            await ctx.reply(formatted, { parse_mode: 'Markdown' });
        } catch {
            // Markdown parse failed — send as plain text
            try {
                const plain = stripMarkdown(chunk);
                await ctx.reply(plain);
            } catch (plainErr) {
                logger.error('telegram', 'safe_reply_failed', {
                    error: plainErr instanceof Error ? plainErr.message : String(plainErr),
                });
            }
        }
    }
}

/**
 * Ответ агента: rich-сообщение (таблицы, заголовки, списки и т. п.), а если
 * Telegram его не принял — старым путём через safeReply.
 */
async function replyRich(ctx: Context, text: string): Promise<void> {
    const chatId = ctx.chat?.id;
    const prepared = prepareRichMarkdown(text);
    if (!chatId || !prepared) {
        await safeReply(ctx, text);
        return;
    }
    for (const part of splitRichMarkdown(prepared)) {
        if (await trySendRich(ctx.api, chatId, part)) continue;
        await safeReply(ctx, part);
    }
}

// ── Humanized delivery ──────────────────────────────────────────────────────

// Both knobs are re-rolled on every reply, so delivery style varies:
// the split threshold is 400–2000 chars (step 100), the message count is 1–4.
const HUMANIZE_MIN_CHARS_FLOOR = 400;
const HUMANIZE_MIN_CHARS_CEIL = 2000;
const HUMANIZE_MIN_CHARS_STEP = 100;
const HUMANIZE_MAX_MESSAGES_CAP = 4;
const CONFIRMATION_RE = /^(ок(ей)?|ok(ay)?|да|yes|ага|угу|принял|принято|готово|\+{1,2}|👍|👌|✅|🙏)[.!]?$/iu;

function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min: number, max: number): number {
    return min + Math.floor(Math.random() * (max - min + 1));
}

function rollSplitThreshold(): number {
    const steps = (HUMANIZE_MIN_CHARS_CEIL - HUMANIZE_MIN_CHARS_FLOOR) / HUMANIZE_MIN_CHARS_STEP;
    return HUMANIZE_MIN_CHARS_FLOOR + HUMANIZE_MIN_CHARS_STEP * randomInt(0, steps);
}

function isShortConfirmation(text: string): boolean {
    return CONFIRMATION_RE.test(text.trim());
}

/**
 * Split a paragraphed reply into at most `maxMessages` chunks, keeping
 * paragraph boundaries. The 4096-char split in safeReply remains the outer guard.
 */
function splitIntoMessages(text: string, maxMessages: number): string[] {
    const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 0);
    if (paras.length <= 1) return [text];
    const perGroup = Math.ceil(paras.length / maxMessages);
    const groups: string[] = [];
    for (let i = 0; i < paras.length; i += perGroup) {
        groups.push(paras.slice(i, i + perGroup).join('\n\n'));
    }
    return groups;
}

/**
 * Deliver a reply in a more human way:
 *  (b) a tiny confirmation ("ок", "да", "👍") becomes a 👍 reaction on the user's
 *      message instead of a text reply (falls back to text if reactions fail);
 *  (a) a long, paragraphed reply is sent as several messages with typing action
 *      and short pauses between them; the split threshold and message count are
 *      re-rolled per reply so the rhythm varies. A reply with structure (table,
 *      headings, code, details) stays one message — it reads as one document.
 */
async function sendHumanized(ctx: Context, text: string): Promise<void> {
    const trimmed = text.trim();

    if (trimmed.length <= 6 && isShortConfirmation(trimmed)) {
        try {
            await ctx.react('👍');
            return;
        } catch (err) {
            logger.debug('telegram', 'react_failed', {
                error: err instanceof Error ? err.message : String(err),
            });
            // fall through to a normal text reply
        }
    }

    const minChars = rollSplitThreshold();
    const maxMessages = randomInt(1, HUMANIZE_MAX_MESSAGES_CAP);

    if (maxMessages > 1 && trimmed.length > minChars && trimmed.includes('\n\n') && !hasRichStructure(trimmed)) {
        const parts = splitIntoMessages(trimmed, maxMessages);
        for (let i = 0; i < parts.length; i++) {
            if (i > 0) {
                await ctx.replyWithChatAction('typing').catch(() => {});
                await sleepMs(600 + Math.floor(Math.random() * 600)); // 600–1200 ms
            }
            await replyRich(ctx, parts[i]);
        }
        return;
    }

    await replyRich(ctx, trimmed);
}

// ── Message handler ────────────────────────────────────────────────────────

export async function handleMessage(ctx: Context, botToken?: string): Promise<void> {
    const text = ctx.message?.text;
    if (!text) return;

    const userId = String(ctx.from?.id ?? '');

    if (!processor) {
        logger.error('telegram', 'no_processor', { event: 'handleMessage called but no processor set' });
        await ctx.reply('Бот ещё не полностью инициализирован. Попробуй позже.');
        return;
    }

    logger.info('telegram', 'message_received', { userId, length: text.length });

    // Show typing indicator immediately
    await ctx.replyWithChatAction('typing');

    // Forward origin + reply quote, so the agent sees what the user refers to.
    const contextPrefix = buildIncomingContext(ctx);
    // Reply to a message carrying a document or a photo → download it too.
    const replied = botToken ? await ingestRepliedFile(ctx, botToken) : null;
    const fullText = [contextPrefix, replied?.note, text].filter(Boolean).join('\n\n');

    // IMPORTANT: Process the message asynchronously (fire-and-forget).
    // This frees grammY's update loop so it can handle callback_query events
    // (approval buttons, interactive prompts) while the agent is running.
    // Without this, approval buttons cause a deadlock: agent waits for button
    // click, but grammY can't process the click because this handler is blocked.
    void processMessageAsync(ctx, userId, fullText, replied?.attachment ? [replied.attachment] : []);
}

/**
 * When the user replies to a message that carries a file, download it into
 * workspace/inbox so the agent can look at what is being referred to.
 * Возвращает вложение (его разберёт src/attachments) либо пояснение, почему
 * не вышло.
 */
async function ingestRepliedFile(
    ctx: Context,
    botToken: string,
): Promise<{ attachment?: Attachment; note?: string } | null> {
    const replied = ctx.message?.reply_to_message ?? ctx.message?.external_reply;
    const doc = replied?.document;
    const photo = replied?.photo?.[replied.photo.length - 1];
    if (!doc && !photo) return null;

    const fileId = doc?.file_id ?? photo!.file_id;
    const fileSize = doc?.file_size ?? photo!.file_size ?? 0;
    const fileName = doc?.file_name ?? 'photo.jpg';

    if (fileSize > MAX_DOWNLOAD_BYTES) {
        return { note: '[Файл из процитированного сообщения больше 20 МБ — Telegram не даёт ботам его скачать]' };
    }

    try {
        const file = await ctx.api.getFile(fileId);
        if (!file.file_path) throw new Error('getFile returned no file_path');

        const data = await downloadTelegramFile(botToken, file.file_path);
        const saved = saveIncomingFile(fileName, data);
        const attachment = toAttachment(saved, fileName, doc?.mime_type ?? 'image/jpeg');

        logger.info('telegram', 'replied_file_ingested', {
            path: saved.relPath,
            sizeBytes: saved.sizeBytes,
            mediaType: attachment.mediaType,
        });

        return { attachment, note: '[Ниже — файл из процитированного сообщения]' };
    } catch (err) {
        logger.error('telegram', 'replied_file_error', {
            error: err instanceof Error ? err.message : String(err),
        });
        return { note: '[Не удалось скачать файл из процитированного сообщения]' };
    }
}

/**
 * Async message processor — runs outside grammY's update handler chain.
 * Sends typing indicators and replies directly via bot API.
 */
async function processMessageAsync(
    ctx: Context,
    userId: string,
    text: string,
    attachments: Attachment[] = [],
): Promise<void> {
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    // Keep "typing..." alive during long-running agent calls
    const typingInterval = setInterval(() => {
        ctx.replyWithChatAction('typing').catch(() => {});
    }, 4000);

    try {
        const response = await processor!(userId, text, attachments);

        await sendHumanized(ctx, response);

        logger.info('telegram', 'message_processed', { userId, responseLength: response.length });
    } catch (err) {
        logger.error('telegram', 'message_handler_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
        });

        try {
            await ctx.reply('Произошла ошибка при обработке сообщения. Попробуй ещё раз.');
        } catch (replyErr) {
            logger.error('telegram', 'error_reply_failed', {
                error: replyErr instanceof Error ? replyErr.message : String(replyErr),
            });
        }
    } finally {
        clearInterval(typingInterval);
    }
}

// ── File / photo handlers ──────────────────────────────────────────────────

/**
 * Альбом: Telegram шлёт каждое фото отдельным апдейтом, связывая их общим
 * media_group_id. Без сборки три фото превратились бы в три хода агента,
 * поэтому вложения копятся здесь и уходят одним сообщением.
 */
const ALBUM_WINDOW_MS = 1500;

interface PendingAlbum {
    ctx: Context;
    userId: string;
    caption: string;
    attachments: Attachment[];
    timer: NodeJS.Timeout;
}

const pendingAlbums = new Map<string, PendingAlbum>();

/** Скачать файл из Telegram, положить в inbox и описать вложением. */
async function ingestFile(
    ctx: Context,
    botToken: string,
    spec: { fileId: string; fileName: string; mimeType?: string },
): Promise<Attachment> {
    const file = await ctx.api.getFile(spec.fileId);
    if (!file.file_path) throw new Error('getFile returned no file_path');

    const data = await downloadTelegramFile(botToken, file.file_path);
    const saved = saveIncomingFile(spec.fileName, data);
    return toAttachment(saved, spec.fileName, spec.mimeType);
}

/**
 * Отдать вложение агенту: либо сразу, либо — если это часть альбома — подождать
 * соседей и отправить всё вместе.
 */
function deliverAttachment(ctx: Context, userId: string, attachment: Attachment, caption: string): void {
    const groupId = ctx.message?.media_group_id;

    if (!groupId) {
        const text = [buildIncomingContext(ctx), caption].filter(Boolean).join('\n\n');
        void processMessageAsync(ctx, userId, text, [attachment]);
        return;
    }

    const album = pendingAlbums.get(groupId);
    if (album) {
        clearTimeout(album.timer);
        album.attachments.push(attachment);
        // Подпись у альбома одна и приезжает с любым из файлов группы.
        if (!album.caption && caption) album.caption = caption;
        album.timer = scheduleAlbumFlush(groupId);
        return;
    }

    pendingAlbums.set(groupId, {
        ctx, userId, caption, attachments: [attachment], timer: scheduleAlbumFlush(groupId),
    });
}

/** Окно ожидания соседей по альбому; после него группа уходит агенту целиком. */
function scheduleAlbumFlush(groupId: string): NodeJS.Timeout {
    return setTimeout(() => {
        const album = pendingAlbums.get(groupId);
        if (!album) return;
        pendingAlbums.delete(groupId);

        logger.info('telegram', 'album_delivered', {
            userId: album.userId,
            count: album.attachments.length,
        });

        const text = [buildIncomingContext(album.ctx), album.caption].filter(Boolean).join('\n\n');
        void processMessageAsync(album.ctx, album.userId, text, album.attachments);
    }, ALBUM_WINDOW_MS);
}

/**
 * Handle an incoming document: download it, save into workspace/inbox and hand
 * it to the agent as an attachment. Что с ним делать — показать модели, достать
 * текст или честно отказаться — решает src/attachments.
 */
export async function handleDocument(ctx: Context, botToken: string): Promise<void> {
    const doc = ctx.message?.document;
    if (!doc) return;

    const userId = String(ctx.from?.id ?? '');

    if (!processor) {
        logger.error('telegram', 'no_processor', { event: 'handleDocument called but no processor set' });
        await ctx.reply('Бот ещё не полностью инициализирован. Попробуй позже.');
        return;
    }

    if ((doc.file_size ?? 0) > MAX_DOWNLOAD_BYTES) {
        await safeReply(ctx, 'Файл больше 20 МБ — Telegram не даёт ботам скачивать такие. Пришли файл поменьше или его текст.');
        return;
    }

    await ctx.replyWithChatAction('typing');

    try {
        const fileName = doc.file_name ?? 'file.bin';
        const attachment = await ingestFile(ctx, botToken, {
            fileId: doc.file_id, fileName, mimeType: doc.mime_type,
        });

        logger.info('telegram', 'document_received', {
            userId,
            path: attachment.relPath,
            sizeBytes: attachment.sizeBytes,
            mediaType: attachment.mediaType,
        });

        deliverAttachment(ctx, userId, attachment, ctx.message?.caption ?? '');
    } catch (err) {
        logger.error('telegram', 'document_intake_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Не получилось скачать файл из Telegram. Попробуй прислать ещё раз.');
    }
}

/**
 * Handle an incoming photo. Telegram отдаёт несколько размеров одного снимка —
 * берём самый крупный, он же самый читаемый для модели.
 */
export async function handlePhoto(ctx: Context, botToken: string): Promise<void> {
    const sizes = ctx.message?.photo;
    if (!sizes || sizes.length === 0) return;

    const userId = String(ctx.from?.id ?? '');

    if (!processor) {
        logger.error('telegram', 'no_processor', { event: 'handlePhoto called but no processor set' });
        await ctx.reply('Бот ещё не полностью инициализирован. Попробуй позже.');
        return;
    }

    const largest = sizes[sizes.length - 1];
    if ((largest.file_size ?? 0) > MAX_DOWNLOAD_BYTES) {
        await safeReply(ctx, 'Фотография больше 20 МБ — Telegram не даёт ботам скачивать такие.');
        return;
    }

    await ctx.replyWithChatAction('typing');

    try {
        const attachment = await ingestFile(ctx, botToken, {
            fileId: largest.file_id, fileName: 'photo.jpg', mimeType: 'image/jpeg',
        });

        logger.info('telegram', 'photo_received', {
            userId,
            path: attachment.relPath,
            sizeBytes: attachment.sizeBytes,
            album: !!ctx.message?.media_group_id,
        });

        deliverAttachment(ctx, userId, attachment, ctx.message?.caption ?? '');
    } catch (err) {
        logger.error('telegram', 'photo_intake_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Не получилось скачать фотографию из Telegram. Попробуй прислать ещё раз.');
    }
}

// ── Voice message handler ──────────────────────────────────────────────────

/**
 * Handle an incoming voice message: download the OGG/Opus file, transcribe it
 * via the STT module (Groq whisper), and hand the transcript to the agent as a
 * regular text message. The reply comes back as text through the normal
 * pipeline. Daily STT caps are enforced inside transcribeVoice.
 */
export async function handleVoice(ctx: Context, botToken: string): Promise<void> {
    const voice = ctx.message?.voice;
    if (!voice) return;

    const userId = String(ctx.from?.id ?? '');

    if (!processor) {
        logger.error('telegram', 'no_processor', { event: 'handleVoice called but no processor set' });
        await ctx.reply('Бот ещё не полностью инициализирован. Попробуй позже.');
        return;
    }

    if (!isSttEnabled()) {
        await safeReply(ctx, 'Распознавание голосовых не настроено (нет ключа STT). Напиши текстом, пожалуйста.');
        return;
    }

    const maxDuration = getMaxDurationSec();
    if (voice.duration > maxDuration) {
        await safeReply(
            ctx,
            `Голосовое длиннее ${Math.floor(maxDuration / 60)} минут — такое не распознаю. `
            + 'Пришли покороче или напиши текстом.',
        );
        return;
    }

    await ctx.replyWithChatAction('typing');

    try {
        const file = await ctx.getFile();
        if (!file.file_path) throw new Error('getFile returned no file_path');

        const data = await downloadTelegramFile(botToken, file.file_path);
        const saved = saveIncomingFile('voice.ogg', data);

        const result = await transcribeVoice(data, 'voice.ogg', voice.duration);

        if (!result.ok) {
            logger.warn('telegram', 'voice_transcribe_rejected', {
                userId,
                reason: result.reason,
                message: result.message,
            });
            const replyText = result.reason === 'limit'
                ? `Не могу распознать: ${result.message}. Напиши текстом, пожалуйста.`
                : 'Не получилось распознать голосовое. Попробуй ещё раз или напиши текстом.';
            await safeReply(ctx, replyText);
            return;
        }

        logger.info('telegram', 'voice_transcribed', {
            userId,
            durationSec: voice.duration,
            chars: result.text.length,
            path: saved.relPath,
        });

        const note = `[Пользователь прислал голосовое сообщение (${voice.duration} сек), аудио сохранено: ${saved.relPath}. Транскрипт]:\n«${result.text}»`;
        const contextPrefix = buildIncomingContext(ctx);
        const text = [contextPrefix, note].filter(Boolean).join('\n\n');
        void processMessageAsync(ctx, userId, text);
    } catch (err) {
        logger.error('telegram', 'voice_intake_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Не получилось обработать голосовое. Попробуй ещё раз или напиши текстом.');
    }
}

/** Media the bot can't process yet — tell the user instead of ignoring silently. */
export async function handleUnsupportedMedia(ctx: Context): Promise<void> {
    await safeReply(
        ctx,
        'Пока умею смотреть фотографии и картинки, читать файлы (pdf и текстовые форматы: txt, md, '
        + 'csv, json, код) и слушать голосовые. Видео и музыку — нет: перескажи словами или '
        + 'пришли кадр картинкой.',
    );
}

// ── Command handlers ───────────────────────────────────────────────────────

export async function handleHelp(ctx: Context): Promise<void> {
    const helpText = [
        '*KIR — Персональный ИИ-ассистент*',
        '',
        'Доступные команды:',
        '/help — Показать эту справку',
        '/status — Статус системы (аптайм, задачи, память)',
        '/tasks — Список запланированных задач',
        '/evolution — Запустить эволюцию агента вручную',
        '/model — Выбрать модель (Haiku / Sonnet / Opus / Fable 5)',
        '/effort — Глубина рассуждений (low … max)',
        '',
        'Возможности:',
        '• Ответы на вопросы и генерация текста',
        '• Отложенные задачи по расписанию',
        '• Запоминание важной информации',
        '• Просмотр фотографий и картинок (вижу, что на них)',
        '• Отправка файлов, которые я сделал (записка, таблица, список)',
        '• Чтение присланных файлов (pdf и текстовые форматы: txt, md, csv, json, код)',
        '• Понимание голосовых сообщений (распознаю и отвечаю текстом)',
        '',
        'Просто отправь текстовое сообщение, чтобы начать диалог.',
    ].join('\n');

    await safeReply(ctx, helpText);
}

export async function handleStatus(ctx: Context): Promise<void> {
    try {
        if (!statusProvider) {
            // Fallback: basic status without provider
            const uptimeMs = Date.now() - BOT_START_TIME;
            const uptimeStr = formatUptime(uptimeMs);

            const statusText = [
                '*Статус системы*',
                '',
                `Аптайм: ${uptimeStr}`,
                'Провайдер статуса: не настроен',
                '',
                '_Подключите провайдер для расширенной информации._',
            ].join('\n');

            await safeReply(ctx, statusText);
            return;
        }

        const data = await statusProvider();
        const uptimeStr = formatUptime(data.uptimeSeconds * 1000);

        const dbSize = data.dbSizeBytes < 1024 * 1024
            ? `${(data.dbSizeBytes / 1024).toFixed(1)} КБ`
            : `${(data.dbSizeBytes / (1024 * 1024)).toFixed(1)} МБ`;

        const statusText = [
            '*Статус системы*',
            '',
            `Аптайм: ${uptimeStr}`,
            `Запланированные задачи: ${data.scheduledTasksCount}`,
            `Записей в памяти: ${data.memoryEntries}`,
            `Размер БД: ${dbSize}`,
        ].join('\n');

        await safeReply(ctx, statusText);
    } catch (err) {
        logger.error('telegram', 'status_error', {
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Ошибка получения статуса. Попробуй позже.');
    }
}

export async function handleTasks(ctx: Context): Promise<void> {
    try {
        if (!tasksProvider) {
            await safeReply(ctx, 'Провайдер задач не настроен.');
            return;
        }

        const tasksText = await tasksProvider();

        if (!tasksText || tasksText.trim().length === 0) {
            await safeReply(ctx, 'Нет запланированных задач.');
            return;
        }

        await safeReply(ctx, tasksText);
    } catch (err) {
        logger.error('telegram', 'tasks_error', {
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Ошибка получения списка задач. Попробуй позже.');
    }
}

export async function handleExport(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');

    try {
        if (!exportProvider) {
            await safeReply(ctx, 'Функция экспорта не настроена.');
            return;
        }

        await ctx.replyWithChatAction('upload_document');

        const data = await exportProvider(userId);
        const jsonStr = JSON.stringify(data, null, 2);
        const buffer = Buffer.from(jsonStr, 'utf-8');
        const fileName = `kir-export-${new Date().toISOString().slice(0, 10)}.json`;

        await ctx.replyWithDocument(
            new InputFile(buffer, fileName),
            { caption: 'Экспорт данных KIR' },
        );

        logger.info('telegram', 'data_exported', { userId, sizeBytes: buffer.length });
    } catch (err) {
        logger.error('telegram', 'export_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Ошибка при экспорте данных. Попробуй позже.');
    }
}

export async function handleDelete(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');

    try {
        // Check if there's a pending confirmation
        const pendingTimestamp = pendingDeletes.get(userId);
        if (pendingTimestamp && Date.now() - pendingTimestamp < DELETE_CONFIRM_TIMEOUT_MS) {
            // User confirmed
            pendingDeletes.delete(userId);

            if (!deleteHandler) {
                await safeReply(ctx, 'Функция удаления не настроена.');
                return;
            }

            await deleteHandler(userId);
            await safeReply(ctx, 'Все данные удалены.');
            logger.info('telegram', 'data_deleted', { userId });
            return;
        }

        // Ask for confirmation
        pendingDeletes.set(userId, Date.now());

        await safeReply(
            ctx,
            '*Удаление данных*\n\n'
            + 'Это действие удалит ВСЕ твои данные: историю сообщений, задачи, память и настройки.\n\n'
            + 'Для подтверждения отправь /delete ещё раз в течение 60 секунд.',
        );
    } catch (err) {
        logger.error('telegram', 'delete_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('Ошибка при удалении данных. Попробуй позже.');
    }
}

// ── Config command ─────────────────────────────────────────────────────────

export async function handleConfig(ctx: Context): Promise<void> {
    try {
        const mod = await import('../config/hot-reload.js');
        const config = mod.getEffectiveConfig();
        const lines = Object.entries(config)
            .filter(([k]) => k.startsWith('ANTHROPIC_') || k.startsWith('TELEGRAM_') || k.startsWith('MEMORY_')
                || k.startsWith('CLAUDE_') || k.startsWith('KIR_') || k.startsWith('MM_') || k === 'TZ')
            .map(([k, v]) => `\`${k}\`: ${v}`)
            .join('\n');
        await ctx.reply(`*Конфигурация:*\n\n${lines}`, { parse_mode: 'Markdown' });
    } catch {
        await ctx.reply('Модуль конфигурации недоступен.');
    }
}

// ── Approvals history ─────────────────────────────────────────────────────

export async function handleApprovals(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');
    try {
        const mod = await import('../skills/approval-engine.js');
        const approvals = mod.getRecentApprovals(userId, 10);
        if (!approvals || approvals.length === 0) {
            await ctx.reply('Нет записей подтверждений.');
            return;
        }
        const lines = approvals.map((a: { decision: string; tool_name: string; undo_executed: number; decided_at: string }, i: number) => {
            const icon = a.decision === 'deny' ? '✗' : '✓';
            const undo = a.undo_executed ? ' (отменено)' : '';
            return `${i + 1}. ${icon} ${describeToolShort(a.tool_name)} — ${DECISION_LABELS[a.decision] ?? a.decision}${undo}
   ${formatDbTimeHuman(a.decided_at)}`;
        });
        await ctx.reply(`📋 *История подтверждений:*\n\n${lines.join('\n')}`, { parse_mode: 'Markdown' });
    } catch {
        await ctx.reply('Модуль подтверждений недоступен.');
    }
}

// ── Session commands ──────────────────────────────────────────────────────

export async function handleSessions(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');
    try {
        const mod = await import('../sessions/index.js');
        const sessions = mod.listSessions(userId);
        const activeKey = mod.getActiveSessionKey(userId);

        if (sessions.length === 0) {
            await ctx.reply('Нет активных сессий. Основная сессия будет создана при следующем сообщении.');
            return;
        }

        const lines = sessions.map((s) => {
            const active = s.sessionKey === activeKey ? ' ← текущая' : '';
            const parent = s.parentSessionKey ? ` (суб: ${s.label})` : '';
            return `• \`${s.label}\`${parent}${active} — ${formatDbTimeHuman(s.lastTouchedAt)}`;
        });

        await ctx.reply(`📂 *Сессии:*\n\n${lines.join('\n')}`, { parse_mode: 'Markdown' });
    } catch {
        await ctx.reply('Модуль сессий недоступен.');
    }
}

export async function handleSession(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');
    const text = ctx.message?.text ?? '';
    const args = text.split(/\s+/).slice(1);
    const label = args[0]?.trim();

    try {
        const mod = await import('../sessions/index.js');

        if (!label) {
            const activeKey = mod.getActiveSessionKey(userId);
            const session = mod.getSession(activeKey);
            await ctx.reply(`Текущая сессия: \`${session?.label ?? 'main'}\``, { parse_mode: 'Markdown' });
            return;
        }

        const session = mod.switchSession(userId, label);
        await ctx.reply(`Переключено на сессию: \`${session.label}\``, { parse_mode: 'Markdown' });
    } catch {
        await ctx.reply('Модуль сессий недоступен.');
    }
}

export async function handleSessionDelete(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');
    const text = ctx.message?.text ?? '';
    const args = text.split(/\s+/).slice(1);
    const label = args[0]?.trim();

    if (!label) {
        await ctx.reply('Укажи имя сессии: /session\\_delete <имя>');
        return;
    }

    if (label === 'main') {
        await ctx.reply('Нельзя удалить основную сессию.');
        return;
    }

    try {
        const mod = await import('../sessions/index.js');
        const sessionKey = mod.buildSessionKey(userId, label);
        const deleted = mod.deleteSession(sessionKey);

        if (deleted) {
            await ctx.reply(`Сессия \`${label}\` удалена.`, { parse_mode: 'Markdown' });
        } else {
            await ctx.reply(`Сессия \`${label}\` не найдена.`, { parse_mode: 'Markdown' });
        }
    } catch {
        await ctx.reply('Модуль сессий недоступен.');
    }
}

// ── Evolution command ─────────────────────────────────────────────────────

export async function handleEvolution(ctx: Context): Promise<void> {
    const userId = String(ctx.from?.id ?? '');

    if (!evolutionRunner) {
        await ctx.reply('Модуль эволюции недоступен.');
        return;
    }

    await ctx.reply('🧬 Запускаю эволюцию…');
    await ctx.replyWithChatAction('typing');

    try {
        await evolutionRunner(userId);
        await ctx.reply('✅ Эволюция завершена. Workspace-файлы обновлены.');
    } catch (err) {
        logger.error('telegram', 'evolution_error', {
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
        await ctx.reply('❌ Ошибка при выполнении эволюции.');
    }
}

// ── Utility ────────────────────────────────────────────────────────────────

function formatUptime(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);

    const parts: string[] = [];
    if (days > 0) parts.push(`${days}д`);
    if (hours > 0) parts.push(`${hours}ч`);
    parts.push(`${minutes}м`);

    return parts.join(' ');
}
