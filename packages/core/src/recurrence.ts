// Регулярное событие (ADR-0015): одна строка events с расписанием, start_at — ближайшее проведение.
// Здесь — чистые правила: ближайшая дата, живо ли расписание, как его назвать словами.
import type { Recurrence, Weekday } from './schema.ts';
import { WEEKDAYS } from './schema.ts';

/** Сколько дней расписание живёт без подтверждающего анонса: дальше событие не сдвигаем и оно уходит из афиши. */
export const RECURRENCE_STALE_DAYS = 45;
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
 * Ближайшее проведение, которое ещё не закончилось к моменту `now`: { start, end }. Без конца слот считается
 * закончившимся в момент начала. Проведения после `until` нет — null.
 */
export function nextOccurrence(recurrence: Recurrence, now: Date, timeZone: string): { start: Date; end: Date | null } | null {
  const today = wallDate(now, timeZone);
  for (let i = 0; i < 8; i++) {
    const date = addDays(today, i);
    if (recurrence.until && date > recurrence.until) return null;
    const found = recurrence.slots
      .filter((s) => s.weekday === weekdayOf(date))
      .map((s) => {
        const start = wallToDate(date, s.start, timeZone);
        // Конец раньше начала — занятие заканчивается после полуночи.
        const end = s.end ? new Date(wallToDate(date, s.end, timeZone).getTime() + (s.end < s.start ? DAY_MS : 0)) : null;
        return { start, end };
      })
      .filter((o) => (o.end ?? o.start) >= now)
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    if (found[0]) return found[0];
  }
  return null;
}

/** Живо ли расписание: `until` не прошёл и анонс подтверждал его не раньше RECURRENCE_STALE_DAYS назад. */
export function recurrenceActive(recurrence: Recurrence | null | undefined, seenAt: Date | null, now: Date, timeZone: string): boolean {
  if (!recurrence || !seenAt) return false;
  if (recurrence.until && wallDate(now, timeZone) > recurrence.until) return false;
  return now.getTime() - seenAt.getTime() < RECURRENCE_STALE_DAYS * DAY_MS;
}

/** Подходит ли момент `at` под слот расписания: тот же день недели и то же время начала на стене пояса. */
export function fitsSlot(recurrence: Recurrence, at: Date, timeZone: string): boolean {
  const [date, time] = new Date(at).toLocaleString('sv-SE', { timeZone, hour12: false }).split(' ');
  return recurrence.slots.some((s) => s.weekday === weekdayOf(date!) && s.start === time!.slice(0, 5));
}

const SHORT: Record<Weekday, string> = { mo: 'пн', tu: 'вт', we: 'ср', th: 'чт', fr: 'пт', sa: 'сб', su: 'вс' };
const days = (list: Weekday[]) => list.length === 1 ? list[0]! : `${list.slice(0, -1).join(', ')} и ${list.at(-1)}`;

/** Только дни: «по ср и сб», «каждый день» — для пометки на карточке, время там уже есть. */
export function recurrenceDays(recurrence: Recurrence): string {
  const list = WEEKDAYS.filter((d) => recurrence.slots.some((s) => s.weekday === d));
  return list.length === 7 ? 'каждый день' : `по ${days(list.map((d) => SHORT[d]) as Weekday[])}`;
}

/**
 * Расписание словами: «по ср и сб, 12:30», «вс 13:00, ср и пт 16:00», «каждый день, 9:00».
 * Дни идут с понедельника; слоты с одним временем собраны вместе.
 */
export function recurrenceLabel(recurrence: Recurrence): string {
  const byTime = new Map<string, Weekday[]>();
  for (const s of [...recurrence.slots].sort((a, b) => WEEKDAYS.indexOf(a.weekday) - WEEKDAYS.indexOf(b.weekday))) {
    const time = s.end ? `${s.start}–${s.end}` : s.start;
    byTime.set(time, [...new Set([...(byTime.get(time) ?? []), s.weekday])]);
  }
  const parts = [...byTime].map(([time, list]) => ({ time, list }));
  if (parts.length === 1) {
    const { time, list } = parts[0]!;
    return `${list.length === 7 ? 'каждый день' : `по ${days(list.map((d) => SHORT[d]) as Weekday[])}`}, ${time}`;
  }
  return parts.map(({ time, list }) => `${days(list.map((d) => SHORT[d]) as Weekday[])} ${time}`).join('; ');
}
