// ---------------------------------------------------------------------------
// Mattermost realtime listener.
//
// Держит WebSocket к /api/v4/websocket и будит агента на два класса событий:
//
//   СРОЧНЫЕ (сразу): упоминание владельца (@username, попадает в data.mentions)
//     или личное сообщение (channel_type === 'D').
//   ФОНОВЫЕ (пачкой): любое сообщение в канале или треде, на которые агент
//     подписался сам через инструмент `mm_watch` (см. watchlist.ts).
//
// Фоновые копятся MM_BATCH_SECONDS (по умолчанию 120 с) и уходят одним ходом —
// иначе болтливый канал означал бы отдельный запрос к модели на каждую реплику.
// Срочное событие сбрасывает накопленное вместе с собой.
//
// Собственные сообщения владельца игнорируются (иначе агент реагировал бы на
// то, что владелец пишет сам).
// ---------------------------------------------------------------------------

import WebSocket from 'ws';
import { logger } from '../logger.js';
import { mattermostLogin, type MattermostAuthConfig, type MattermostSession } from './auth.js';
import { isChannelWatched, getWatchedChannel, isThreadWatched, touchThread } from './watchlist.js';

const COMP = 'mattermost';

const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** Reconnect if the server has been silent for this long (it pings every ~30s). */
const STALE_CONNECTION_MS = 90_000;
/** Больше этого числа фоновых сообщений в одну пачку не кладём. */
const MAX_BATCH_EVENTS = 40;
/** Длиннее — обрезаем: агент при необходимости дочитает тред через MCP. */
const MAX_MESSAGE_CHARS = 700;

function batchWindowMs(): number {
    const raw = parseInt(process.env.MM_BATCH_SECONDS || '120', 10);
    return (Number.isFinite(raw) && raw > 0 ? raw : 120) * 1000;
}

export type EventKind = 'mention' | 'direct' | 'channel' | 'thread';

export interface MentionEvent {
    kind: EventKind;
    senderName: string;
    channelId: string;
    channelDisplay: string;
    postId: string;
    rootId: string;
    message: string;
    createAt: number;
}

type MentionCallback = (eventText: string) => Promise<void>;

let callback: MentionCallback | null = null;
let ws: WebSocket | null = null;
let session: MattermostSession | null = null;
let stopped = false;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let staleTimer: ReturnType<typeof setInterval> | null = null;
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivity = 0;
let seq = 1;

const urgentQueue: MentionEvent[] = [];
const ambientQueue: MentionEvent[] = [];
/** Сколько фоновых событий выкинули из-за переполнения пачки. */
let ambientDropped = 0;
let processing = false;

export function setMentionCallback(fn: MentionCallback): void {
    callback = fn;
}

export function startMattermostListener(cfg: MattermostAuthConfig): void {
    stopped = false;
    void connect(cfg);

    staleTimer = setInterval(() => {
        if (!ws || stopped) return;
        if (Date.now() - lastActivity > STALE_CONNECTION_MS) {
            logger.warn(COMP, 'connection_stale_reconnecting');
            try { ws.terminate(); } catch { /* triggers close → reconnect */ }
        } else if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ seq: seq++, action: 'ping' })); } catch {}
        }
    }, 30_000);
}

export function stopMattermostListener(): void {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (staleTimer) clearInterval(staleTimer);
    if (batchTimer) clearTimeout(batchTimer);
    if (ws) {
        try { ws.close(); } catch {}
        ws = null;
    }
}

async function connect(cfg: MattermostAuthConfig): Promise<void> {
    if (stopped) return;
    try {
        // Fresh login on every (re)connect: session tokens expire, and with
        // password+TOTP a new login is the only reliable recovery from 401.
        session = await mattermostLogin(cfg);
        logger.info(COMP, 'login_ok', { username: session.username });

        const wsUrl = cfg.url.replace(/^http/, 'ws') + '/api/v4/websocket';
        const socket = new WebSocket(wsUrl);
        ws = socket;
        lastActivity = Date.now();

        socket.on('open', () => {
            socket.send(JSON.stringify({
                seq: seq++,
                action: 'authentication_challenge',
                data: { token: session!.token },
            }));
        });

        socket.on('message', (raw: WebSocket.RawData) => {
            lastActivity = Date.now();
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (msg.event === 'hello') {
                reconnectDelay = RECONNECT_MIN_MS;
                logger.info(COMP, 'websocket_connected');
                return;
            }
            if (msg.event === 'posted') {
                try {
                    handlePosted(msg as { data: Record<string, string> });
                } catch (err) {
                    logger.error(COMP, 'posted_handler_error', { error: String(err) });
                }
            }
        });

        socket.on('pong', () => { lastActivity = Date.now(); });

        socket.on('error', (err: Error) => {
            logger.warn(COMP, 'websocket_error', { error: err.message });
        });

        socket.on('close', (code: number) => {
            logger.warn(COMP, 'websocket_closed', { code });
            ws = null;
            scheduleReconnect(cfg);
        });
    } catch (err) {
        logger.error(COMP, 'connect_failed', { error: String(err) });
        scheduleReconnect(cfg);
    }
}

function scheduleReconnect(cfg: MattermostAuthConfig): void {
    if (stopped || reconnectTimer) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    logger.info(COMP, 'reconnect_scheduled', { delayMs: delay });
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect(cfg);
    }, delay);
}

function handlePosted(msg: { data: Record<string, string> }): void {
    if (!session) return;
    const data = msg.data;

    let post: {
        id: string; user_id: string; channel_id: string; message: string;
        root_id: string; create_at: number; type?: string;
    };
    try {
        post = JSON.parse(data.post);
    } catch {
        return;
    }

    // Own messages (including everything the agent itself sends via MCP) —
    // never a wake-up trigger.
    if (post.user_id === session.userId) return;
    // Системные события канала (заходы, выходы, смена заголовка) — не новости.
    if (post.type && post.type.startsWith('system_')) return;

    let mentions: string[] = [];
    if (data.mentions) {
        try { mentions = JSON.parse(data.mentions); } catch {}
    }

    const isDirect = data.channel_type === 'D';
    const isMention = mentions.includes(session.userId);
    const rootId = post.root_id || '';
    const inWatchedThread = !!rootId && isThreadWatched(rootId);
    // Ответ в корневой пост, за которым следим, — тоже событие треда.
    const isWatchedRoot = isThreadWatched(post.id);
    const inWatchedChannel = isChannelWatched(post.channel_id);

    let kind: EventKind | null = null;
    if (isMention) kind = 'mention';
    else if (isDirect) kind = 'direct';
    else if (inWatchedThread || isWatchedRoot) kind = 'thread';
    else if (inWatchedChannel) kind = 'channel';
    if (!kind) return;

    if (inWatchedThread) touchThread(rootId);
    if (isWatchedRoot) touchThread(post.id);

    const watched = getWatchedChannel(post.channel_id);
    const event: MentionEvent = {
        kind,
        senderName: data.sender_name || 'unknown',
        channelId: post.channel_id,
        channelDisplay: data.channel_display_name || watched?.name || '',
        postId: post.id,
        rootId,
        message: post.message || '',
        createAt: post.create_at,
    };

    logger.info(COMP, 'event', {
        kind,
        from: event.senderName,
        channel: event.channelDisplay,
        postId: event.postId,
    });

    if (kind === 'mention' || kind === 'direct') {
        urgentQueue.push(event);
        void flush();
        return;
    }

    // Фоновое: копим и ждём окно, чтобы не будить агента на каждую реплику.
    if (ambientQueue.length >= MAX_BATCH_EVENTS) {
        ambientQueue.shift();
        ambientDropped++;
    }
    ambientQueue.push(event);
    if (!batchTimer) {
        batchTimer = setTimeout(() => {
            batchTimer = null;
            void flush();
        }, batchWindowMs());
    }
}

async function flush(): Promise<void> {
    if (processing || !callback) return;
    processing = true;
    try {
        while (urgentQueue.length > 0 || ambientQueue.length > 0) {
            // Срочное тянет за собой накопленный фон: один ход вместо двух.
            const urgent = urgentQueue.splice(0, urgentQueue.length);
            const ambient = ambientQueue.splice(0, ambientQueue.length);
            const dropped = ambientDropped;
            ambientDropped = 0;

            if (batchTimer) {
                clearTimeout(batchTimer);
                batchTimer = null;
            }

            try {
                await callback(formatBatch([...urgent, ...ambient], dropped));
            } catch (err) {
                logger.error(COMP, 'callback_error', {
                    error: String(err),
                    events: urgent.length + ambient.length,
                });
            }
        }
    } finally {
        processing = false;
    }
}

function truncate(text: string): string {
    if (text.length <= MAX_MESSAGE_CHARS) return text;
    return `${text.slice(0, MAX_MESSAGE_CHARS)}… [обрезано, полный текст — через get_thread/get_channel_history]`;
}

const KIND_LABELS: Record<EventKind, string> = {
    mention: 'УПОМИНАНИЕ',
    direct: 'ЛИЧНОЕ',
    channel: 'канал под наблюдением',
    thread: 'тред под наблюдением',
};

function formatBatch(events: MentionEvent[], dropped: number): string {
    const lines = events.map((e) => {
        const where = e.kind === 'direct'
            ? 'личные сообщения'
            : `«${e.channelDisplay || e.channelId}» (channel_id: ${e.channelId})`;
        const thread = e.rootId ? ` | тред: ${e.rootId}` : '';
        return `— [${KIND_LABELS[e.kind]}] ${e.senderName}, ${where}, ${new Date(e.createAt).toISOString()}\n` +
            `  post_id: ${e.postId}${thread}\n` +
            `  ${truncate(e.message)}`;
    });

    const header = events.length > 1
        ? `[MATTERMOST] События (${events.length}) в рабочем мессенджере:`
        : '[MATTERMOST] Событие в рабочем мессенджере:';

    const notes: string[] = [];
    if (dropped > 0) {
        notes.push(`Ещё ${dropped} фоновых сообщений опущено из-за лимита пачки — при необходимости дочитай историю канала.`);
    }
    notes.push(
        `Реши сам, нужно ли беспокоить ${process.env.MM_OWNER_NAME || 'владельца'}. `
        + 'Если сообщать нечего (болтовня, ' +
        'обсуждение без его участия, дубль уже сказанного) — ответь ровно [SKIP] ' +
        'и ничего не отправляй. Упоминания и личные сообщения почти всегда стоят ' +
        'доклада; фоновые каналы и треды — только если есть что-то действительно ' +
        'важное для него.',
    );

    return `${header}\n\n${lines.join('\n\n')}\n\n${notes.join('\n')}`;
}
