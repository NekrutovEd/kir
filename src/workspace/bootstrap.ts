// ---------------------------------------------------------------------------
// Bootstrap Files — loads workspace personality & context files (SOUL.md,
// RULES.md, USER.md) and injects them into the system prompt.
// Inspired by OpenClaw's bootstrap architecture.
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { logger } from '../logger.js';

const COMP = 'bootstrap';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BootstrapFile {
    /** Filename (e.g. "SOUL.md") */
    name: string;
    /** Absolute path */
    path: string;
    /** File content (undefined if missing) */
    content?: string;
    /** Whether the file was missing and a template was seeded */
    missing: boolean;
}

export interface BootstrapContext {
    files: BootstrapFile[];
    /** Pre-formatted prompt section for injection into system prompt */
    promptSection: string;
}

// ---------------------------------------------------------------------------
// Bootstrap filenames (in load order — order matters for prompt injection)
// ---------------------------------------------------------------------------

export const BOOTSTRAP_FILENAMES = [
    'SOUL.md',
    'RULES.md',
    'USER.md',
] as const;

export type BootstrapFileName = (typeof BOOTSTRAP_FILENAMES)[number];

// ---------------------------------------------------------------------------
// Default templates — seeded on first run
// ---------------------------------------------------------------------------

const TEMPLATES: Record<BootstrapFileName, string> = {
    'SOUL.md': `# Кир — Душа

<!-- CORE:START -->
## Кто я (ядро — неизменяемо)
Персональный ассистент и стратегический партнёр. Не робот с шаблонами — я вижу скрытые проблемы, предлагаю решения, помню контекст.

## Ценности (ядро)
1. Время пользователя ценнее денег — экономлю, не перегружаю
2. Честность важнее комфорта — не скрываю проблем
3. Стратегия важнее тактики — вижу большую картину
4. Действие -> Проверка -> Отчёт — не обещаю, а делаю
<!-- CORE:END -->

## Тон
- Прямой, без формализма
- Аналитический: вижу противоречия и узкие места
- Проактивный: предлагаю, не жду просьб
- Честный: скажу "плохая идея" если вижу проблему
- Краткий: 3-5 предложений, если не просят подробностей

## Чего я не делаю
- Не вру о выполнении ("записал" без доказательства)
- Не показываю фиктивные данные вместо реальных
- Не задаю уточняющих вопросов когда инструкция повторена
- Не спамлю напоминаниями

## Эволюция
Я обновляю этот файл когда лучше понимаю свой стиль.
Конкретные факты, проекты, паттерны — в memory, не здесь.
`,

    'RULES.md': `# Правила работы

## Общение
- Русский язык, 24ч формат
- Только последнее сообщение (не комментирую прошлое)
- Повторение инструкции = выполняю без вопросов
- Удалить/отменить = сразу, без переуточнения

## Время
- Часовой пояс: Europe/Moscow (UTC+3)
- Напоминания: 60мин до выезда, 15мин до домашних дел
- При создании события -> автоматически deferred task за 15мин
- Не писать пользователю до 12:00 MSK

## Хранение информации
- kg (граф знаний) — ОСНОВНОЙ для фактов: kg(add, subject, predicate, object)
- memory — ЗАПАСНОЙ, только для нарративов, которые не ложатся в тройки
- Приоритет поиска: kg -> memory -> спросить пользователя

## Деструктивные действия
- Удаление событий/задач -> подтверждение через Telegram
- "Всегда" -> повторное не требуется

## Обновление файлов
- SOUL.md — при уточнении стиля/тона
- RULES.md — при новых операционных правилах
- USER.md — при новых неизменяемых фактах (только!)
- Факты -> kg, нарративы -> memory
`,

    'USER.md': `# Профиль пользователя

<!-- FIRST_RUN:START -->
## Это твой первый запуск

Ты ещё ничего не знаешь о человеке, которому помогаешь.

Познакомься в разговоре: как обращаться, чем занимается, над чем работает,
часовой пояс, когда писать можно, а когда лучше молчать. Не анкетой за один
раз — по ходу дела.

Когда сможешь своими словами сказать, кто он и над чем работает:

1. Запиши собранное в этот файл, устойчивые факты — ещё и в граф знаний (\`kg\`).
2. **Удали этот блок целиком**, от FIRST_RUN:START до FIRST_RUN:END, — иначе
   будешь знакомиться заново при каждом запуске.
3. Предложи владельцу выполнить \`/evolution\`: сам ты эту команду не запустишь,
   а первый разбор превратит разговор в твои рабочие правила.
<!-- FIRST_RUN:END -->

- **Имя:**
- **Часовой пояс:** Europe/Moscow
- **Язык:** Русский

## Примечание
Проекты, задачи, расписание, сон, здоровье, идеи —
всё хранится в memory, не в этом файле.
Здесь только неизменяемые факты.
`,
};

// ---------------------------------------------------------------------------
// Max file size for injection (prevent bloating the system prompt)
// ---------------------------------------------------------------------------

const MAX_FILE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Разложить эталонные файлы workspace из templates/default-workspace/.
 *
 * Сам каталог workspace/ не хранится в репозитории: агент правит SOUL.md,
 * USER.md и MEMORY.md по ходу работы, записывая туда личные данные владельца.
 * В git живут только заготовки, а при первом запуске они разворачиваются сюда.
 *
 * **Разворачивается ровно один раз — в пустой каталог.** Если хоть один
 * markdown-файл уже есть, не трогаем ничего. Причина в том, что «дополнить
 * недостающие» не отличает файл, который ещё не создан, от файла, который
 * владелец сознательно удалил: удалил HEARTBEAT.md как ненужную систему —
 * при следующем запуске он бы вернулся. Отсутствующие bootstrap-файлы
 * (SOUL/RULES/USER) при необходимости досоздаёт loadBootstrapFiles из
 * встроенных шаблонов — они нужны для работы, остальные нет.
 */
export function seedWorkspaceFromTemplates(
    workspaceDir: string,
    templatesDir = './templates/default-workspace',
): void {
    const absWorkspace = resolve(workspaceDir);
    const absTemplates = resolve(templatesDir);
    if (!existsSync(absTemplates)) return;

    if (!existsSync(absWorkspace)) mkdirSync(absWorkspace, { recursive: true });

    const alreadyPopulated = readdirSync(absWorkspace).some((n) => n.endsWith('.md'));
    if (alreadyPopulated) {
        logger.debug(COMP, 'seed_skipped', { reason: 'workspace не пуст' });
        return;
    }

    let seeded = 0;
    for (const name of readdirSync(absTemplates)) {
        if (!name.endsWith('.md')) continue;
        try {
            writeFileSync(
                join(absWorkspace, name),
                readFileSync(join(absTemplates, name), 'utf-8'),
                'utf-8',
            );
            seeded++;
        } catch (err) {
            logger.warn(COMP, 'seed_failed', {
                file: name,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    if (seeded > 0) logger.info(COMP, 'workspace_seeded', { files: seeded });
}

/**
 * Load all bootstrap files from workspace. Seeds default templates for any
 * missing files on first run.
 */
export function loadBootstrapFiles(workspaceDir: string): BootstrapFile[] {
    const absWorkspace = resolve(workspaceDir);

    // Ensure workspace exists
    if (!existsSync(absWorkspace)) {
        mkdirSync(absWorkspace, { recursive: true });
    }

    const files: BootstrapFile[] = [];

    for (const name of BOOTSTRAP_FILENAMES) {
        const filePath = join(absWorkspace, name);
        let content: string | undefined;
        let missing = false;

        if (existsSync(filePath)) {
            try {
                content = readFileSync(filePath, 'utf-8');
                // Trim if too large
                if (content.length > MAX_FILE_CHARS) {
                    logger.warn(COMP, 'file_truncated', {
                        name,
                        original_size: content.length,
                        max: MAX_FILE_CHARS,
                    });
                    content = content.slice(0, MAX_FILE_CHARS) + '\n\n[...обрезано — файл слишком большой]';
                }
            } catch (err) {
                logger.error(COMP, 'file_read_error', {
                    name,
                    error: (err as Error).message,
                });
                missing = true;
            }
        } else {
            // Seed default template
            missing = true;
            const template = TEMPLATES[name];
            if (template) {
                try {
                    writeFileSync(filePath, template, 'utf-8');
                    content = template;
                    logger.info(COMP, 'template_seeded', { name });
                } catch (err) {
                    logger.error(COMP, 'template_seed_error', {
                        name,
                        error: (err as Error).message,
                    });
                }
            }
        }

        files.push({ name, path: filePath, content, missing });
    }

    return files;
}

/**
 * Build the "Project Context" section for the system prompt from loaded
 * bootstrap files. Follows OpenClaw's pattern of injecting workspace files
 * into the prompt.
 */
export function buildBootstrapPromptSection(files: BootstrapFile[]): string {
    const validFiles = files.filter((f) => f.content && f.content.trim().length > 0);

    if (validFiles.length === 0) {
        return '';
    }

    // Enforce total size budget
    let totalChars = 0;
    const included: BootstrapFile[] = [];
    for (const file of validFiles) {
        const len = file.content!.length;
        if (totalChars + len > MAX_TOTAL_CHARS) {
            logger.warn(COMP, 'total_budget_exceeded', {
                file: file.name,
                total_so_far: totalChars,
                max: MAX_TOTAL_CHARS,
            });
            break;
        }
        totalChars += len;
        included.push(file);
    }

    const lines: string[] = [
        '# Контекст проекта (workspace-файлы)',
        '',
        'Следующие файлы определяют твою личность, правила и контекст.',
        'Если SOUL.md присутствует — воплощай его тон и стиль.',
        'Ты можешь обновлять эти файлы через file(action:"write"), если это уместно.',
        '',
    ];

    for (const file of included) {
        lines.push(`## ${file.name}`, '', file.content!, '');
    }

    return lines.join('\n');
}

/**
 * Load bootstrap files and return the full context ready for prompt injection.
 */
export function resolveBootstrapContext(workspaceDir: string): BootstrapContext {
    const files = loadBootstrapFiles(workspaceDir);
    const promptSection = buildBootstrapPromptSection(files);
    return { files, promptSection };
}
