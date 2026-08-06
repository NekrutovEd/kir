// ---------------------------------------------------------------------------
// Подписки Mattermost: каналы и треды, которые агент слушает целиком.
//
// Состояние живёт в data/mattermost-watch.json (том инстанса, переживает
// редеплой) и правится самим агентом через MCP-инструмент `mm_watch`.
// Модуль инициализируется лениво, поэтому слушатель и executor работают с
// одним и тем же состоянием без порядка вызовов.
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../logger.js';

const COMP = 'mm-watchlist';

/** Треды без активности дольше этого срока выпадают из подписки сами. */
const THREAD_TTL_DAYS = 14;

export interface WatchedChannel {
    id: string;
    name?: string;
    /** Зачем слушаем — для самого агента, чтобы потом чистить осознанно. */
    reason?: string;
    addedAt: string;
}

export interface WatchedThread {
    rootId: string;
    channelId?: string;
    label?: string;
    addedAt: string;
    /** Обновляется на каждое сообщение в треде — по нему считается TTL. */
    lastSeenAt: string;
}

interface WatchState {
    channels: WatchedChannel[];
    threads: WatchedThread[];
}

let state: WatchState | null = null;
let filePath = '';

function resolvePath(): string {
    if (process.env.MM_WATCH_FILE) return process.env.MM_WATCH_FILE;
    const dbPath = process.env.DB_PATH || './data/kir.db';
    return path.join(path.dirname(dbPath), 'mattermost-watch.json');
}

function ensureInit(): WatchState {
    if (state) return state;
    filePath = resolvePath();
    try {
        const raw = readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<WatchState>;
        state = {
            channels: Array.isArray(parsed.channels) ? parsed.channels : [],
            threads: Array.isArray(parsed.threads) ? parsed.threads : [],
        };
    } catch {
        // Файла нет или он битый — начинаем с пустого списка.
        state = { channels: [], threads: [] };
    }
    const pruned = pruneStaleThreads();
    logger.info(COMP, 'loaded', {
        path: filePath,
        channels: state.channels.length,
        threads: state.threads.length,
        prunedThreads: pruned,
    });
    return state;
}

function persist(): void {
    if (!state) return;
    try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf-8');
    } catch (err) {
        logger.error(COMP, 'persist_error', { error: String(err) });
    }
}

/** Удаляет треды, в которых давно ничего не происходило. */
function pruneStaleThreads(): number {
    if (!state) return 0;
    const cutoff = Date.now() - THREAD_TTL_DAYS * 24 * 60 * 60 * 1000;
    const before = state.threads.length;
    state.threads = state.threads.filter((t) => {
        const seen = Date.parse(t.lastSeenAt || t.addedAt);
        return Number.isNaN(seen) || seen >= cutoff;
    });
    const removed = before - state.threads.length;
    if (removed > 0) persist();
    return removed;
}

// ── Чтение ────────────────────────────────────────────────────────────────

export function getWatchlist(): WatchState {
    const s = ensureInit();
    return { channels: [...s.channels], threads: [...s.threads] };
}

export function isChannelWatched(channelId: string): boolean {
    return ensureInit().channels.some((c) => c.id === channelId);
}

export function getWatchedChannel(channelId: string): WatchedChannel | undefined {
    return ensureInit().channels.find((c) => c.id === channelId);
}

export function isThreadWatched(rootId: string): boolean {
    if (!rootId) return false;
    return ensureInit().threads.some((t) => t.rootId === rootId);
}

/** Продлевает жизнь треда при новой активности в нём. */
export function touchThread(rootId: string): void {
    const s = ensureInit();
    const thread = s.threads.find((t) => t.rootId === rootId);
    if (!thread) return;
    thread.lastSeenAt = new Date().toISOString();
    persist();
}

// ── Изменение ─────────────────────────────────────────────────────────────

export function watchChannel(id: string, name?: string, reason?: string): boolean {
    const s = ensureInit();
    if (s.channels.some((c) => c.id === id)) return false;
    s.channels.push({ id, name, reason, addedAt: new Date().toISOString() });
    persist();
    logger.info(COMP, 'channel_watched', { id, name });
    return true;
}

export function unwatchChannel(id: string): boolean {
    const s = ensureInit();
    const before = s.channels.length;
    s.channels = s.channels.filter((c) => c.id !== id && c.name !== id);
    if (s.channels.length === before) return false;
    persist();
    logger.info(COMP, 'channel_unwatched', { id });
    return true;
}

export function watchThread(rootId: string, channelId?: string, label?: string): boolean {
    const s = ensureInit();
    if (s.threads.some((t) => t.rootId === rootId)) return false;
    const now = new Date().toISOString();
    s.threads.push({ rootId, channelId, label, addedAt: now, lastSeenAt: now });
    persist();
    logger.info(COMP, 'thread_watched', { rootId, label });
    return true;
}

export function unwatchThread(rootId: string): boolean {
    const s = ensureInit();
    const before = s.threads.length;
    s.threads = s.threads.filter((t) => t.rootId !== rootId);
    if (s.threads.length === before) return false;
    persist();
    logger.info(COMP, 'thread_unwatched', { rootId });
    return true;
}
