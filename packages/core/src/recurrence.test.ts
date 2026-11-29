import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollectedEvent, Recurrence } from './index.ts';
import { fitsSlot, nextOccurrence, onNextOccurrence, recurrenceActive, recurrenceLabel, wallToDate, weekdayOf } from './index.ts';

const tz = 'Asia/Ho_Chi_Minh'; // +07:00, без летнего времени
// Классика у Natalia S: среда и суббота, 12:30–13:30.
const classic: Recurrence = { slots: [{ weekday: 'we', start: '12:30', end: '13:30' }, { weekday: 'sa', start: '12:30', end: '13:30' }], until: null };

test('день недели и время на стене пояса', () => {
  assert.equal(weekdayOf('2026-11-29'), 'su');
  assert.equal(weekdayOf('2026-12-02'), 'we');
  assert.equal(wallToDate('2026-12-02', '12:30', tz).toISOString(), '2026-12-02T05:30:00.000Z');
  assert.equal(wallToDate('2026-07-01', '19:00', 'Europe/Berlin').toISOString(), '2026-07-01T17:00:00.000Z', 'летнее время');
});

test('ближайшее проведение', () => {
  const sunday = new Date('2026-11-29T03:00:00Z'); // вс 10:00 по Дананг
  assert.deepEqual(nextOccurrence(classic, sunday, tz), { start: new Date('2026-12-02T05:30:00Z'), end: new Date('2026-12-02T06:30:00Z') });
  // В среду в 13:00 занятие ещё идёт — оно и ближайшее.
  const during = new Date('2026-12-02T06:00:00Z');
  assert.equal(nextOccurrence(classic, during, tz)?.start.toISOString(), '2026-12-02T05:30:00.000Z');
  // Закончилось — следующее в субботу.
  const after = new Date('2026-12-02T07:00:00Z');
  assert.equal(nextOccurrence(classic, after, tz)?.start.toISOString(), '2026-12-05T05:30:00.000Z');
  // Без конца слот прошёл в момент начала.
  const noEnd: Recurrence = { slots: [{ weekday: 'we', start: '12:30', end: null }], until: null };
  assert.equal(nextOccurrence(noEnd, during, tz)?.start.toISOString(), '2026-12-09T05:30:00.000Z');
  // После until проведений нет.
  assert.equal(nextOccurrence({ ...classic, until: '2026-12-01' }, sunday, tz), null);
  assert.equal(nextOccurrence({ ...classic, until: '2026-12-02' }, sunday, tz)?.start.toISOString(), '2026-12-02T05:30:00.000Z');
});

test('занятие после полуночи', () => {
  const party: Recurrence = { slots: [{ weekday: 'fr', start: '22:00', end: '02:00' }], until: null };
  const next = nextOccurrence(party, new Date('2026-11-29T00:00:00Z'), tz)!;
  assert.equal(next.start.toISOString(), '2026-12-04T15:00:00.000Z');
  assert.equal(next.end?.toISOString(), '2026-12-04T19:00:00.000Z');
});

test('расписание живёт, пока его подтверждают', () => {
  const now = new Date('2026-11-29T03:00:00Z');
  assert.equal(recurrenceActive(classic, new Date('2026-11-01T00:00:00Z'), now, tz), true);
  assert.equal(recurrenceActive(classic, new Date('2026-10-01T00:00:00Z'), now, tz), false, 'старше 45 дней');
  assert.equal(recurrenceActive(classic, null, now, tz), false);
  assert.equal(recurrenceActive({ ...classic, until: '2026-11-28' }, new Date('2026-11-20T00:00:00Z'), now, tz), false, 'until прошёл');
  assert.equal(recurrenceActive(null, now, now, tz), false);
});

test('проведение подходит под слот', () => {
  assert.equal(fitsSlot(classic, new Date('2026-12-05T05:30:00Z'), tz), true);
  assert.equal(fitsSlot(classic, new Date('2026-12-05T06:30:00Z'), tz), false, 'другое время');
  assert.equal(fitsSlot(classic, new Date('2026-12-03T05:30:00Z'), tz), false, 'другой день');
});

test('расписание словами', () => {
  assert.equal(recurrenceLabel(classic), 'по ср и сб, 12:30–13:30');
  assert.equal(recurrenceLabel({ slots: [{ weekday: 'th', start: '11:00', end: null }], until: null }), 'по чт, 11:00');
  assert.equal(recurrenceLabel({
    slots: [{ weekday: 'su', start: '13:00', end: null }, { weekday: 'we', start: '16:00', end: null }, { weekday: 'fr', start: '16:00', end: null }], until: null,
  }), 'ср и пт 16:00; вс 13:00');
  const daily = (['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const).map((weekday) => ({ weekday, start: '09:00', end: null }));
  assert.equal(recurrenceLabel({ slots: daily, until: null }), 'каждый день, 09:00');
});

test('событие из старого анонса — на ближайшее проведение', () => {
  const e: CollectedEvent = {
    title: 'Классика', description: '', starts_at: '2026-10-21T12:30:00+07:00', ends_at: '2026-10-21T13:30:00+07:00', place: 'S-Talent',
    address: null, price: null, tags: [], telegram_username: 'poh010b', whatsapp_phone: null, url: null, recurrence: classic,
  };
  const moved = onNextOccurrence(e, new Date('2026-11-29T03:00:00Z'), tz);
  assert.equal(moved.starts_at, '2026-12-02T12:30:00+07:00');
  assert.equal(moved.ends_at, '2026-12-02T13:30:00+07:00');
  const once = { ...e, recurrence: null };
  assert.equal(onNextOccurrence(once, new Date(), tz), once, 'разовое — как есть');
});
