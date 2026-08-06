// ---------------------------------------------------------------------------
// Runtime-настройки модели и reasoning effort.
//
// Хранятся в workspace/config.json (hot-reload) — у каждого инстанса свои,
// переживают перезапуск контейнера. Приоритет: override из config.json →
// env (CLAUDE_MODEL / CLAUDE_EFFORT) → дефолт (opus / medium).
// ---------------------------------------------------------------------------

import { getConfigOverride, setConfigOverride } from '../config/hot-reload.js';

export const MODEL_KEY = 'CLAUDE_MODEL';
// Своё имя, а не CLAUDE_EFFORT: последнюю экспортирует сам Claude Code CLI
// (для хуков/Bash), и она протекает в окружение, если KIR запущен из-под него.
export const EFFORT_KEY = 'KIR_EFFORT';

export const DEFAULT_MODEL_ID = 'opus';
export const DEFAULT_EFFORT: EffortLevel = 'medium';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelOption {
    /** Идентификатор, который уходит в CLI (алиас или полный id). */
    id: string;
    label: string;
    note: string;
}

/** Модели, доступные по подписке. Порядок = порядок кнопок. */
export const AVAILABLE_MODELS: ModelOption[] = [
    { id: 'haiku', label: 'Haiku', note: 'быстрая и дешёвая' },
    { id: 'sonnet', label: 'Sonnet', note: 'баланс скорости и качества' },
    { id: 'opus', label: 'Opus', note: 'умная, по умолчанию' },
    { id: 'claude-fable-5', label: 'Fable 5', note: 'самая способная' },
];

export const EFFORT_LEVELS: { id: EffortLevel; label: string; note: string }[] = [
    { id: 'low', label: 'Low', note: 'минимум размышлений, быстрее всего' },
    { id: 'medium', label: 'Medium', note: 'умеренно, по умолчанию' },
    { id: 'high', label: 'High', note: 'глубокие рассуждения' },
    { id: 'xhigh', label: 'X-High', note: 'глубже high (не все модели)' },
    { id: 'max', label: 'Max', note: 'максимум (не все модели)' },
];

// ── Модель ────────────────────────────────────────────────────────────────

export function getModelId(): string {
    return getConfigOverride(MODEL_KEY) || process.env[MODEL_KEY] || DEFAULT_MODEL_ID;
}

export function findModel(id: string): ModelOption | undefined {
    return AVAILABLE_MODELS.find((m) => m.id === id);
}

/** Человекочитаемое имя текущей модели (для незнакомых id — сам id). */
export function getModelLabel(id: string = getModelId()): string {
    return findModel(id)?.label ?? id;
}

export function isKnownModel(id: string): boolean {
    return !!findModel(id);
}

export function setModel(id: string): void {
    if (!isKnownModel(id)) throw new Error(`Unknown model: ${id}`);
    setConfigOverride(MODEL_KEY, id);
}

// ── Effort ────────────────────────────────────────────────────────────────

export function isEffortLevel(value: string): value is EffortLevel {
    return EFFORT_LEVELS.some((e) => e.id === value);
}

export function getEffort(): EffortLevel {
    const raw = getConfigOverride(EFFORT_KEY) || process.env[EFFORT_KEY] || '';
    return isEffortLevel(raw) ? raw : DEFAULT_EFFORT;
}

export function getEffortLabel(id: EffortLevel = getEffort()): string {
    return EFFORT_LEVELS.find((e) => e.id === id)?.label ?? id;
}

export function setEffort(level: string): void {
    if (!isEffortLevel(level)) throw new Error(`Unknown effort level: ${level}`);
    setConfigOverride(EFFORT_KEY, level);
}
