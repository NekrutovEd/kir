// ---------------------------------------------------------------------------
// Memory & KG prompt section for system prompt injection
// ---------------------------------------------------------------------------

import type { MemorySearchConfig } from './types.js';

/**
 * Build the memory/KG guidance section for the system prompt.
 * KG is primary for facts; memory(search) is fallback for narratives.
 */
export function buildMemoryPromptSection(config: MemorySearchConfig): string[] {
    return [
        '## Хранение и поиск информации',
        '',
        '### kg (граф знаний) — ОСНОВНОЙ инструмент для фактов',
        '- kg(action:"add") — сохраняй новые факты: subject + predicate + object.',
        '- kg(action:"query") — ищи факты по имени сущности.',
        '- kg(action:"timeline") — хронология сущности.',
        '- kg(action:"invalidate") — помечай устаревшие факты (ended_at).',
        '- Примеры: `kg(add, subject:"Алиса", predicate:"работает_в", object:"Акме")`',
        '- Примеры: `kg(query, name:"Алиса")` → все известные факты об Алисе.',
        '',
        '### memory — ЗАПАСНОЙ инструмент',
        '- Используй memory(action:"search") только если kg не дал достаточно контекста.',
        '- Используй memory(action:"save") для нарративов, которые не ложатся в тройки.',
        '- Примеры нарративов: длинные рассуждения, сложные условия, эмоциональный контекст.',
        '',
        '### Даты в KG',
        '- Дни рождения: kg(add, subject:"мама", predicate:"birthday", object:"15 марта", anchor_date:"03-15", date_type:"recurring")',
        '- Разовые: kg(add, ..., anchor_date:"2026-06-20", date_type:"one_time")',
        '- Ежемесячные: kg(add, ..., anchor_date:"15", date_type:"monthly")',
        '- Еженедельные: kg(add, ..., anchor_date:"3", date_type:"weekly") — 0=Вс,1=Пн,...,6=Сб',
        '- Многодневные: добавь range_end того же формата что anchor_date.',
        '- kg(today) — факты на сегодня. kg(today, window_days:7) — на неделю вперёд.',
        '',
        '### Приоритет при поиске: kg → memory → спросить пользователя.',
        '### Приоритет при сохранении: kg для фактов, memory для нарративов.',
    ];
}
