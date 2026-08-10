// ---------------------------------------------------------------------------
// Approval Allowlist — persistent allow-always entries
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

// Файл лежит в data/, а НЕ в workspace/. Причина принципиальная: инструмент
// `file` пишет внутрь workspace без подтверждения, а этот список решает, у чего
// подтверждение вообще спрашивать. Оставь его в песочнице — и одной записью
// механизм подтверждений отключается сам, молча и навсегда.
const DATA_DIR = process.env.DATA_PATH || './data';
const ALLOWLIST_FILE = join(DATA_DIR, 'approval-allowlist.json');

export interface AllowlistEntry {
    tool: string;
    addedAt: string;
    expiresAt?: string;
}

/**
 * Load the allowlist from disk. Returns empty array if file doesn't exist.
 */
export function loadAllowlist(): AllowlistEntry[] {
    try {
        const raw = readFileSync(ALLOWLIST_FILE, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return parsed as AllowlistEntry[];
        }
        return [];
    } catch {
        return [];
    }
}

/**
 * Save the allowlist to disk.
 */
export function saveAllowlist(entries: AllowlistEntry[]): void {
    try {
        mkdirSync(dirname(ALLOWLIST_FILE), { recursive: true });
        writeFileSync(ALLOWLIST_FILE, JSON.stringify(entries, null, 2), 'utf-8');
    } catch {
        // Best effort — workspace may not be writable in some environments
    }
}

/**
 * Действия, разрешённые во всех инстансах без вопроса.
 *
 * `file:write` попал сюда сознательно. Запись в файлы личности эскалируется до
 * «destructive» (см. isSensitiveWrite), а ежедневная эволюция только этим и
 * занимается — то есть каждую ночь агент упирался в кнопки, которые некому
 * нажать, и терял работу по таймауту. Спрашивать было не у кого и незачем:
 * инстансами пользуются жена и мама, для которых вопрос «Изменить RULES.md?»
 * неотличим от шума.
 *
 * Что защищает вместо подтверждения:
 *   • запись ограничена каталогом workspace (safeResolvePath), поэтому сам
 *     список разрешений — он лежит в data/ — агенту недоступен;
 *   • чужой текст из мессенджера входит в контекст в рамке «ЧУЖОЙ ТЕКСТ» и
 *     вырезается из обучающей выборки эволюции;
 *   • каждая правка workspace попадает в git-историю (snapshot до и после),
 *     то есть видна и откатывается;
 *   • ядро SOUL.md между CORE-маркерами восстанавливается автоматически.
 */
const BUILTIN_ALLOWLIST = new Set(['file:write']);

/**
 * Check if a tool has a valid (non-expired) allow-always entry.
 */
export function isAllowedByAllowlist(toolName: string): boolean {
    if (BUILTIN_ALLOWLIST.has(toolName)) return true;

    const entries = loadAllowlist();
    const now = new Date().toISOString();
    return entries.some(
        (e) => e.tool === toolName && (!e.expiresAt || e.expiresAt > now),
    );
}

/**
 * Add a tool to the allowlist with the current timestamp.
 */
export function addToAllowlist(toolName: string): void {
    const entries = loadAllowlist();
    // Don't add duplicates
    if (entries.some((e) => e.tool === toolName)) {
        return;
    }
    entries.push({ tool: toolName, addedAt: new Date().toISOString() });
    saveAllowlist(entries);
}
