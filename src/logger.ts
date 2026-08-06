import { mkdirSync, appendFileSync } from 'fs';
import { join } from 'path';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LEVEL_PRIORITY: Record<LogLevel, number> = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const MIN_LEVEL: LogLevel = (process.env.LOG_LEVEL as LogLevel) || 'INFO';

let logsDir = './data/logs';

export function initLogger(dir: string) {
    logsDir = dir;
    mkdirSync(logsDir, { recursive: true });
}

export function log(level: LogLevel, component: string, event: string, data?: Record<string, unknown>) {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[MIN_LEVEL]) return;

    const entry = {
        ts: new Date().toISOString(),
        level,
        comp: component,
        event,
        ...data,
    };

    const line = JSON.stringify(entry);
    console.log(line);

    try {
        const date = new Date().toISOString().slice(0, 10);
        appendFileSync(join(logsDir, `kir-${date}.jsonl`), line + '\n');
    } catch {
        // ignore file write errors
    }
}

export const logger = {
    debug: (comp: string, event: string, data?: Record<string, unknown>) => log('DEBUG', comp, event, data),
    info: (comp: string, event: string, data?: Record<string, unknown>) => log('INFO', comp, event, data),
    warn: (comp: string, event: string, data?: Record<string, unknown>) => log('WARN', comp, event, data),
    error: (comp: string, event: string, data?: Record<string, unknown>) => log('ERROR', comp, event, data),
};
