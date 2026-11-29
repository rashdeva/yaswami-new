// Регулярное занятие в анонсе (ADR-0015): «по средам и субботам в 12:30». ИИ возвращает его расписанием, а наружу
// выходят обычные события — по одному на каждое проведение в ближайшие дни, как повторённые события в Luma.
// Расписание дальше разбора не живёт: в базе и API его нет.
import * as z from 'zod';
import type { CollectedEvent } from '@yaswami/core';
import { isoInZone } from '@yaswami/core';

/** Дни недели — коды BYDAY из iCalendar (RFC 5545), с понедельника. */
export const WEEKDAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const wallTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

/** Расписание из ответа ИИ: дни недели со временем на стене пояса города; `until` — последний день, если назван. */
export const Recurrence = z.object({
  slots: z.array(z.object({ weekday: z.enum(WEEKDAYS), start: wallTime, end: wallTime.nullable() })).min(1).max(14),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});
export type Recurrence = z.infer<typeof Recurrence>;

/** Событие, как его вернул ИИ: у регулярного занятия — ещё и расписание. */
export type ExtractedEvent = CollectedEvent & { recurrence?: Recurrence | null };

/** На сколько дней вперёд разворачиваем расписание: дальше — ждём следующего анонса организатора. */
export const RECURRENCE_HORIZON_DAYS = 28;
const DAY_MS = 86_400_000;

/** Дата на стене часового пояса: '2026-12-02'. */
export function wallDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Сдвиг пояса в этот момент, в минутах (Азия/Хошимин → 420). */
function offsetMinutes(at: number, timeZone: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return Math.round((Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - at) / 60_000);
}

/** Момент, когда на стене пояса `timeZone` дата `date` и время `time` ('12:30'). */
export function wallToDate(date: string, time: string, timeZone: string): Date {
  const guess = Date.parse(`${date}T${time}:00Z`);
  const first = guess - offsetMinutes(guess, timeZone) * 60_000;
  return new Date(guess - offsetMinutes(first, timeZone) * 60_000); // второй шаг — на случай перехода на летнее время
}

/** День недели даты 'YYYY-MM-DD' кодом BYDAY. */
export const weekdayOf = (date: string): Weekday => WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Проведения по расписанию, которые ещё не закончились к `now`, на `days` дней вперёд и не позже `until`, по порядку.
 * Без конца слот считается закончившимся в момент начала; конец раньше начала — занятие идёт за полночь.
 */
export function occurrences(recurrence: Recurrence, now: Date, timeZone: string, days = RECURRENCE_HORIZON_DAYS): { start: Date; end: Date | null }[] {
  const today = wallDate(now, timeZone);
  const out: { start: Date; end: Date | null }[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    if (recurrence.until && date > recurrence.until) break;
    for (const s of recurrence.slots.filter((x) => x.weekday === weekdayOf(date))) {
      const start = wallToDate(date, s.start, timeZone);
      const end = s.end ? new Date(wallToDate(date, s.end, timeZone).getTime() + (s.end < s.start ? DAY_MS : 0)) : null;
      if ((end ?? start) >= now) out.push({ start, end });
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/**
 * События из ответа ИИ → обычные события: регулярное занятие разворачивается в отдельное событие на каждое
 * проведение в ближайшие `days` дней; у разового расписания нет. Расписание без будущих проведений
 * (`until` прошёл) не даёт ничего.
 */
export function expandRecurring(events: ExtractedEvent[], now: Date, timeZone: string, days = RECURRENCE_HORIZON_DAYS): CollectedEvent[] {
  return events.flatMap(({ recurrence, ...e }) => !recurrence ? [e] : occurrences(recurrence, now, timeZone, days)
    .map((o) => ({ ...e, starts_at: isoInZone(o.start, timeZone), ends_at: o.end ? isoInZone(o.end, timeZone) : null })));
}
