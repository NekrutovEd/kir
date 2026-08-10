// ---------------------------------------------------------------------------
// Проверка работы со временем: npm run check:time
//
// Каждая строка ниже — ошибка, которая уже случалась в проде: напоминание на
// три часа раньше, ночная заметка во вчерашнем файле, эволюция не в тот час,
// живая сессия под очисткой. Тест держит их закрытыми.
//
// Пояс задаётся здесь же, чтобы проверка одинаково шла на сервере и на
// машине разработчика: helpers читают TZ при вызове, а не при импорте.
// ---------------------------------------------------------------------------

process.env.TZ = 'Europe/Moscow';

import {
    appTimezone, dbNow, describeCron, formatHuman, isValidCron, localDate,
    localDateTime, localTime, nextCronFire, parseDbTime, parseUserDateTime,
    toDbTime, tzOffsetMs,
} from '../src/time.js';

let failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
    const ok = String(actual) === String(expected);
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual}${ok ? '' : `  (ожидалось ${expected})`}`);
}

console.log('TZ =', appTimezone(), '| смещение =', tzOffsetMs(new Date()) / 3600000, 'ч\n');

// ── Голое время от модели = местное ───────────────────────────────────────
check('12:30 МСК → UTC',
    parseUserDateTime('2026-08-15 12:30')!.toISOString(), '2026-08-15T09:30:00.000Z');
check('формат с T',
    parseUserDateTime('2026-08-15T12:30')!.toISOString(), '2026-08-15T09:30:00.000Z');
check('только дата',
    parseUserDateTime('2026-08-15')!.toISOString(), '2026-08-14T21:00:00.000Z');
check('явный Z уважается',
    parseUserDateTime('2026-08-15T09:30:00Z')!.toISOString(), '2026-08-15T09:30:00.000Z');
check('явное смещение уважается',
    parseUserDateTime('2026-08-15T12:30:00+03:00')!.toISOString(), '2026-08-15T09:30:00.000Z');
check('мусор → null', parseUserDateTime('завтра'), 'null');

// ── Чтение того, что уже лежит в базе ─────────────────────────────────────
check('формат SQLite читается как UTC',
    parseDbTime('2026-08-10 06:53:14')!.toISOString(), '2026-08-10T06:53:14.000Z');
check('старый ISO читается',
    parseDbTime('2026-08-11T01:00:00.000Z')!.toISOString(), '2026-08-11T01:00:00.000Z');
check('ISO без зоны — как UTC',
    parseDbTime('2026-08-11T01:00:00')!.toISOString(), '2026-08-11T01:00:00.000Z');

// ── Канонический формат записи ────────────────────────────────────────────
check('toDbTime', toDbTime(new Date('2026-08-11T01:00:00.000Z')), '2026-08-11 01:00:00');
check('dbNow сортируем', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dbNow()), 'true');

// Ровно тот баг, из-за которого чистились живые сессии:
const iso = '2026-08-10T06:00:00.000Z';
const sqlite = '2026-08-10 07:00:00';
check('строки разных форматов сравнивались неверно', sqlite < iso, 'true');
check('в каноническом формате — верно',
    toDbTime(new Date(iso)) < sqlite, 'true');

// ── Кроны ─────────────────────────────────────────────────────────────────
const from = new Date('2026-08-10T12:00:00Z');
check('крон 0 4 * * * = 04:00 МСК',
    nextCronFire('0 4 * * *', 'Europe/Moscow', from), '2026-08-11T01:00:00.000Z');
check('тот же крон в UTC-поясе',
    nextCronFire('0 4 * * *', 'UTC', from), '2026-08-11T04:00:00.000Z');
check('крон валиден', isValidCron('0 4 * * *'), 'true');
check('битый крон', isValidCron('не крон'), 'false');

check('описание: каждый день', describeCron('0 4 * * *'), 'каждый день в 04:00');
check('описание: воскресенье', describeCron('0 12 * * 0'), 'по воскресеньям в 12:00');
check('описание: будни', describeCron('0 10 * * 1-5'), 'по будням в 10:00');
check('описание: суббота', describeCron('30 9 * * 6'), 'по субботам в 09:30');
check('описание: число месяца', describeCron('0 9 5 * *'), '5-го числа каждого месяца в 09:00');

// ── Показ человеку ────────────────────────────────────────────────────────
const night = new Date('2026-08-10T01:00:00Z');
check('местная дата ночного события', localDate(night), '2026-08-10');
check('местное время', localTime(night), '04:00');
check('местная отметка', localDateTime(night), '2026-08-10 04:00');
check('для человека', formatHuman(night), '10.08.2026, 04:00');

// Заметка, написанная в 01:30 по Москве, раньше уезжала во вчерашний файл:
const lateNight = new Date('2026-08-09T22:30:00Z'); // 01:30 МСК 10 августа
check('поздняя заметка — сегодняшний день', localDate(lateNight), '2026-08-10');
check('поздняя заметка — 01:30', localTime(lateNight), '01:30');

console.log(failed === 0 ? '\nвсе проверки прошли' : `\nПРОВАЛЕНО: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
