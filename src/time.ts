// ---------------------------------------------------------------------------
// Единая работа со временем.
//
// Правило, из которого всё остальное следует:
//
//   • В базе — UTC в каноническом виде `YYYY-MM-DD HH:MM:SS`: ровно то, что
//     отдаёт `datetime('now')` в DEFAULT-ах схемы. Такая строка сортируется
//     лексикографически так же, как хронологически, поэтому ORDER BY и
//     сравнения работают без обёрток. В логах и наружу — ISO с `Z`.
//   • Всё, что видит человек ИЛИ модель, — местное время (TZ инстанса),
//     явно помеченное. Модель не должна пересчитывать пояса: каждый такой
//     пересчёт — шанс промахнуться на три часа.
//
// До появления этого модуля оба правила нарушались: часть кода писала в те же
// колонки формат SQLite (`YYYY-MM-DD HH:MM:SS`), часть — ISO с `T` и `Z`, и
// сравнение строк «2026-08-10 07:00:00» < «2026-08-10T06:00:00.000Z» давало
// истину, потому что пробел меньше буквы «T». Кроны разбирались без указания
// пояса и молча зависели от TZ процесса. Модели показывали UTC и просили
// «convert from user timezone» — она конвертировала, иногда дважды.
// ---------------------------------------------------------------------------

import cronParser from 'cron-parser';

const { parseExpression } = cronParser;

/** Часовой пояс инстанса. Один на процесс: у каждого агента свой владелец. */
export function appTimezone(): string {
    return process.env.TZ || 'Europe/Moscow';
}

// ---------------------------------------------------------------------------
// Канонический UTC
// ---------------------------------------------------------------------------

/** Current time as a canonical UTC ISO string. */
export function nowUtcIso(): string {
    return new Date().toISOString();
}

/** A Date as a canonical UTC ISO string. */
export function toUtcIso(d: Date): string {
    return d.toISOString();
}

/**
 * Parse a timestamp written by any historical code path:
 *  - канонический ISO с `Z` или со смещением;
 *  - формат SQLite `datetime('now')` — «YYYY-MM-DD HH:MM:SS» (всегда UTC);
 *  - ISO без зоны — трактуется как UTC (так его писали старые версии).
 * Returns null if the string is not a timestamp at all.
 */
export function parseDbTime(s: string | null | undefined): Date | null {
    if (!s) return null;
    const raw = s.trim();
    if (!raw) return null;

    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
    const d = new Date(hasZone ? normalized : normalized + 'Z');
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Canonical DB stamp for an instant: «YYYY-MM-DD HH:MM:SS» в UTC.
 * Совпадает с тем, что пишут DEFAULT (datetime('now')) в схеме, поэтому
 * колонка остаётся однородной независимо от того, писал её SQLite или JS.
 */
export function toDbTime(d: Date): string {
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Canonical DB stamp for the current moment. */
export function dbNow(): string {
    return toDbTime(new Date());
}

/**
 * Normalize any historical timestamp to the canonical UTC ISO form.
 * Unparseable input is returned as-is: терять данные хуже, чем хранить хвост
 * старого формата, а сравнения всё равно идут через parseDbTime.
 */
export function normalizeDbTime(s: string): string {
    return parseDbTime(s)?.toISOString() ?? s;
}

// ---------------------------------------------------------------------------
// Местное время
// ---------------------------------------------------------------------------

/**
 * Смещение пояса для конкретного момента, в миллисекундах (восток > 0).
 * Считается через Intl, а не константой: +3 у Москвы — свойство этого пояса
 * сегодня, а не свойство кода.
 */
export function tzOffsetMs(date: Date, tz: string = appTimezone()): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date);

    const map: Record<string, number> = {};
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = Number(p.value);
    }

    // hour12:false в части реализаций ICU отдаёт 24 вместо 0.
    const asIfUtc = Date.UTC(
        map.year, map.month - 1, map.day,
        map.hour % 24, map.minute, map.second,
    );

    // До секунды: миллисекунды Intl не отдаёт, а смещения кратны минутам.
    return asIfUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Calendar date (YYYY-MM-DD) of an instant in the given timezone. */
export function localDate(date: Date = new Date(), tz: string = appTimezone()): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
}

/** Wall-clock time (HH:MM) of an instant in the given timezone. */
export function localTime(date: Date = new Date(), tz: string = appTimezone()): string {
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
}

/** Wall-clock hour (0–23) of an instant in the given timezone. */
export function localHour(date: Date = new Date(), tz: string = appTimezone()): number {
    return Number(localTime(date, tz).slice(0, 2));
}

/** Russian weekday name («понедельник») of an instant in the given timezone. */
export function localWeekdayName(date: Date = new Date(), tz: string = appTimezone()): string {
    return new Intl.DateTimeFormat('ru-RU', { timeZone: tz, weekday: 'long' }).format(date);
}

/** Machine-ish local stamp: «2026-08-10 04:00». Для заметок и логов памяти. */
export function localDateTime(date: Date = new Date(), tz: string = appTimezone()): string {
    return `${localDate(date, tz)} ${localTime(date, tz)}`;
}

/** Human stamp: «10.08.2026, 04:00». Для сообщений пользователю. */
export function formatHuman(date: Date, tz: string = appTimezone()): string {
    return new Intl.DateTimeFormat('ru-RU', {
        timeZone: tz,
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
}

/**
 * Human stamp for a stored timestamp, tolerant to legacy formats.
 * Returns the raw string if it cannot be parsed — пусть лучше пользователь
 * увидит непонятную строку, чем «Invalid Date».
 */
export function formatDbTimeHuman(s: string | null | undefined, tz: string = appTimezone()): string {
    const d = parseDbTime(s);
    return d ? formatHuman(d, tz) : (s ?? '—');
}

// ---------------------------------------------------------------------------
// Разбор времени, пришедшего от модели или человека
// ---------------------------------------------------------------------------

const NAIVE_DATETIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Convert a wall-clock string in `tz` to the exact instant it denotes.
 * Двухшаговый подбор: смещение зависит от самого момента, поэтому первую
 * оценку уточняем ещё раз (важно на переводе часов; в Москве перевода нет,
 * но пояс инстанса задаётся переменной и может быть любым).
 */
function wallClockToDate(
    y: number, mo: number, d: number, h: number, mi: number, s: number,
    tz: string,
): Date {
    const naive = Date.UTC(y, mo - 1, d, h, mi, s);
    let instant = naive - tzOffsetMs(new Date(naive), tz);
    instant = naive - tzOffsetMs(new Date(instant), tz);
    return new Date(instant);
}

/**
 * Parse a datetime supplied by the model or the user.
 *
 * Без указания зоны строка читается как МЕСТНОЕ время — это главное отличие
 * от прежнего поведения и то, ради чего модуль написан: модель пишет то, что
 * произнёс человек («15.08 в 12:30»), и никуда ничего не пересчитывает.
 * Явные `Z` и `+03:00` по-прежнему уважаются — старые задачи и внешние
 * источники продолжают работать.
 *
 * Returns null if the string is not a datetime.
 */
export function parseUserDateTime(input: string, tz: string = appTimezone()): Date | null {
    const raw = (input ?? '').trim();
    if (!raw) return null;

    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
        const explicit = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
        return Number.isNaN(explicit.getTime()) ? null : explicit;
    }

    const m = NAIVE_DATETIME.exec(raw);
    if (m) {
        return wallClockToDate(
            Number(m[1]), Number(m[2]), Number(m[3]),
            Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0),
            tz,
        );
    }

    // Строки с миллисекундами и прочие вариации ISO без зоны.
    const loose = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
    if (Number.isNaN(loose.getTime())) return null;
    return wallClockToDate(
        loose.getUTCFullYear(), loose.getUTCMonth() + 1, loose.getUTCDate(),
        loose.getUTCHours(), loose.getUTCMinutes(), loose.getUTCSeconds(),
        tz,
    );
}

// ---------------------------------------------------------------------------
// Кроны
// ---------------------------------------------------------------------------

/**
 * Next fire time for a cron expression, as a canonical UTC ISO string.
 * Пояс передаётся явно: без него cron-parser берёт TZ процесса, и одно и то
 * же выражение означает разное время в контейнере и в тестах.
 * Returns null if the expression is invalid.
 */
export function nextCronFire(
    expr: string,
    tz: string = appTimezone(),
    from: Date = new Date(),
): string | null {
    try {
        return parseExpression(expr, { currentDate: from, tz }).next().toISOString();
    } catch {
        return null;
    }
}

/** Валидно ли cron-выражение (и, значит, можно ли обещать повтор). */
export function isValidCron(expr: string, tz: string = appTimezone()): boolean {
    return nextCronFire(expr, tz) !== null;
}

const WEEKDAYS = ['воскресеньям', 'понедельникам', 'вторникам', 'средам', 'четвергам', 'пятницам', 'субботам'];

/**
 * Human-readable Russian description of a cron expression: «каждый день в 04:00».
 * Нужна там, где расписание показывают человеку — в подтверждениях и списках
 * задач. Незнакомая форма отдаётся как есть, но с пометкой пояса.
 */
export function describeCron(expr: string, tz: string = appTimezone()): string {
    const parts = (expr ?? '').trim().split(/\s+/);
    if (parts.length < 5) return expr;

    const [min, hour, dom, mon, dow] = parts;
    const simpleTime = /^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour);
    const at = simpleTime
        ? `в ${hour.padStart(2, '0')}:${min.padStart(2, '0')}`
        : '';

    if (!simpleTime || mon !== '*') return `по расписанию «${expr}»`;

    // День недели
    if (dow !== '*' && dom === '*') {
        if (dow === '1-5') return `по будням ${at}`;
        if (dow === '6,0' || dow === '0,6') return `по выходным ${at}`;
        const days = dow.split(',')
            .map((d) => WEEKDAYS[Number(d) % 7])
            .filter(Boolean);
        if (days.length > 0) return `по ${days.join(' и ')} ${at}`;
        return `по расписанию «${expr}»`;
    }

    // День месяца
    if (dom !== '*' && /^\d{1,2}$/.test(dom)) {
        return `${dom}-го числа каждого месяца ${at}`;
    }

    if (dom === '*' && dow === '*') return `каждый день ${at}`;

    return `по расписанию «${expr}»`;
}
