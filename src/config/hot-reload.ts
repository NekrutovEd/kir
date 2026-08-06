import { readFileSync, writeFileSync, existsSync, watch, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { logger } from '../logger.js';

const COMP = 'config-hot-reload';

type ConfigChangeListener = (key: string, newValue: string, oldValue?: string) => void;

let overrides: Record<string, string> = {};
let configFilePath = '';
let listeners: ConfigChangeListener[] = [];
let watcher: ReturnType<typeof watch> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const SECRET_KEYS = new Set([
    'TELEGRAM_BOT_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ENCRYPTION_KEY', 'GROQ_API_KEY',
    'MM_PASSWORD', 'MM_TOTP_SECRET', 'MM_TOKEN',
]);

export function initConfigHotReload(workspacePath: string): void {
    configFilePath = join(workspacePath, 'config.json');
    loadOverrides();
    startWatcher();
    logger.info(COMP, 'initialized', { path: configFilePath });
}

function loadOverrides(): void {
    if (!existsSync(configFilePath)) return;
    try {
        const raw = readFileSync(configFilePath, 'utf-8');
        overrides = JSON.parse(raw);
    } catch (err) {
        logger.error(COMP, 'load_error', { error: String(err) });
    }
}

function startWatcher(): void {
    if (!existsSync(dirname(configFilePath))) return;
    try {
        watcher = watch(configFilePath, () => {
            // Debounce 500ms (Windows fires duplicate events)
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                const oldOverrides = { ...overrides };
                loadOverrides();
                // Notify listeners of changed keys
                for (const key of Object.keys(overrides)) {
                    if (overrides[key] !== oldOverrides[key]) {
                        for (const listener of listeners) {
                            try { listener(key, overrides[key], oldOverrides[key]); } catch {}
                        }
                    }
                }
                logger.info(COMP, 'reloaded', { keys: Object.keys(overrides).length });
            }, 500);
        });
    } catch {
        // File doesn't exist yet — that's OK
    }
}

export function getConfigOverride(key: string): string | undefined {
    return overrides[key];
}

export function setConfigOverride(key: string, value: string): void {
    const oldValue = overrides[key];
    overrides[key] = value;
    persistOverrides();
    for (const listener of listeners) {
        try { listener(key, value, oldValue); } catch {}
    }
    logger.info(COMP, 'set', { key, redacted: SECRET_KEYS.has(key) });
}

export function getAllConfigOverrides(): Record<string, string> {
    return { ...overrides };
}

export function getEffectiveConfig(): Record<string, string> {
    const result: Record<string, string> = {};
    // Start with env vars
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) {
            result[key] = SECRET_KEYS.has(key) ? '***' : value;
        }
    }
    // Apply overrides
    for (const [key, value] of Object.entries(overrides)) {
        result[key] = SECRET_KEYS.has(key) ? '***' : value;
    }
    return result;
}

export function reloadConfig(): { reloaded: boolean; keys: number } {
    loadOverrides();
    return { reloaded: true, keys: Object.keys(overrides).length };
}

export function onConfigChange(listener: ConfigChangeListener): void {
    listeners.push(listener);
}

export function stopConfigWatcher(): void {
    watcher?.close();
    watcher = null;
    if (debounceTimer) clearTimeout(debounceTimer);
}

function persistOverrides(): void {
    try {
        mkdirSync(dirname(configFilePath), { recursive: true });
        writeFileSync(configFilePath, JSON.stringify(overrides, null, 2), 'utf-8');
    } catch (err) {
        logger.error(COMP, 'persist_error', { error: String(err) });
    }
}
