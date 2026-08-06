// ---------------------------------------------------------------------------
// Telegram-команды /model и /effort — переключение модели и глубины
// рассуждений кнопками. Настройки живут в workspace/config.json (у каждого
// инстанса свои) и применяются со следующего хода агента.
// ---------------------------------------------------------------------------

import type { Context } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { logger } from '../logger.js';
import { registerAction, encodeCallbackData } from './interactive.js';
import {
    AVAILABLE_MODELS,
    EFFORT_LEVELS,
    getModelId,
    getModelLabel,
    setModel,
    getEffort,
    getEffortLabel,
    setEffort,
    isEffortLevel,
} from '../llm/model-settings.js';

const COMP = 'tg-settings';

// ── Клавиатуры (активный вариант помечен галочкой) ────────────────────────

function buildModelKeyboard(): InlineKeyboard {
    const current = getModelId();
    const kb = new InlineKeyboard();
    for (const m of AVAILABLE_MODELS) {
        const mark = m.id === current ? '✓ ' : '';
        kb.text(`${mark}${m.label}`, encodeCallbackData('model', m.id)).row();
    }
    return kb;
}

function buildEffortKeyboard(): InlineKeyboard {
    const current = getEffort();
    const kb = new InlineKeyboard();
    for (const e of EFFORT_LEVELS) {
        const mark = e.id === current ? '✓ ' : '';
        kb.text(`${mark}${e.label}`, encodeCallbackData('effort', e.id)).row();
    }
    return kb;
}

function modelText(): string {
    const lines = [
        `Модель: ${getModelLabel()}`,
        '',
        ...AVAILABLE_MODELS.map((m) => `• ${m.label} — ${m.note}`),
        '',
        'Выбери модель кнопкой ниже.',
    ];
    return lines.join('\n');
}

function effortText(): string {
    const lines = [
        `Глубина рассуждений: ${getEffortLabel()}`,
        '',
        ...EFFORT_LEVELS.map((e) => `• ${e.label} — ${e.note}`),
        '',
        'Чем выше уровень, тем дольше и вдумчивее ответ.',
    ];
    return lines.join('\n');
}

// ── Команды ───────────────────────────────────────────────────────────────

export async function handleModel(ctx: Context): Promise<void> {
    await ctx.reply(modelText(), { reply_markup: buildModelKeyboard() });
}

export async function handleEffort(ctx: Context): Promise<void> {
    await ctx.reply(effortText(), { reply_markup: buildEffortKeyboard() });
}

// ── Обработчики кнопок ────────────────────────────────────────────────────

export function initSettingsActions(): void {
    registerAction('model', async (userId, value, ctx) => {
        try {
            setModel(value);
        } catch {
            await ctx.answerQuery?.('Неизвестная модель.');
            return;
        }
        logger.info(COMP, 'model_changed', { userId, model: value });
        await ctx.editMessage?.(modelText(), buildModelKeyboard());
        await ctx.answerQuery?.(`Модель: ${getModelLabel(value)}`);
    });

    registerAction('effort', async (userId, value, ctx) => {
        if (!isEffortLevel(value)) {
            await ctx.answerQuery?.('Неизвестный уровень.');
            return;
        }
        setEffort(value);
        logger.info(COMP, 'effort_changed', { userId, effort: value });
        await ctx.editMessage?.(effortText(), buildEffortKeyboard());
        await ctx.answerQuery?.(`Глубина: ${getEffortLabel(value)}`);
    });
}
