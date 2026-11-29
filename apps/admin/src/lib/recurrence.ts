// Расписание регулярного события строкой для формы админки (ADR-0015): «ср 12:30–13:30, сб 12:30; до 2026-12-31».
// Форма хранит объект Recurrence, команда правит текст — перевод туда и обратно здесь, без React.
import type { Recurrence, Weekday } from '@yaswami/core';
import { WEEKDAYS } from '@yaswami/core';

const SHORT: Record<Weekday, string> = { mo: 'пн', tu: 'вт', we: 'ср', th: 'чт', fr: 'пт', sa: 'сб', su: 'вс' };
// Как команда может назвать день: «ср», «среда», «we».
const DAY: Record<string, Weekday> = Object.fromEntries(WEEKDAYS.flatMap((d) => [[d, d], [SHORT[d], d]]));
Object.assign(DAY, { пон: 'mo', понедельник: 'mo', вторник: 'tu', среда: 'we', четверг: 'th', пятница: 'fr', суббота: 'sa', воскресенье: 'su' });

/** Объект → строка для поля. Нет расписания — пусто. */
export function formatRecurrence(r: Recurrence | null | undefined): string {
  if (!r) return '';
  const slots = [...r.slots]
    .sort((a, b) => WEEKDAYS.indexOf(a.weekday) - WEEKDAYS.indexOf(b.weekday))
    .map((s) => `${SHORT[s.weekday]} ${s.start}${s.end ? `–${s.end}` : ''}`);
  return slots.join(', ') + (r.until ? `; до ${r.until}` : '');
}

const pad = (t: string) => (t.length === 4 ? `0${t}` : t);

/** Строка → объект; пусто — null (событие разовое); не разобрать — 'invalid'. */
export function parseRecurrence(text: string): Recurrence | null | 'invalid' {
  const [body = '', tail] = text.trim().toLowerCase().split(';');
  if (!body.trim()) return null;
  const until = tail?.trim().replace(/^до\s*/, '') || null;
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return 'invalid';
  const slots: Recurrence['slots'] = [];
  for (const part of body.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([a-zа-яё]+)\s+(\d{1,2}:\d{2})(?:\s*[–—-]\s*(\d{1,2}:\d{2}))?$/.exec(part);
    const weekday = m && DAY[m[1]!];
    if (!m || !weekday) return 'invalid';
    const [start, end] = [pad(m[2]!), m[3] ? pad(m[3]) : null];
    if (![start, end ?? '00:00'].every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return 'invalid';
    slots.push({ weekday, start, end });
  }
  return { slots, until };
}
