// Регулярное занятие (ADR-0015): расписание из ответа ИИ разворачивается в отдельные события, как повторы в Luma.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtractedEvent, Recurrence } from './index.ts';
import { expandRecurring, looksLikeRecurring, occurrences, pairEvents, parseExtracted, wallToDate, weekdayOf } from './index.ts';

const tz = 'Asia/Ho_Chi_Minh'; // +07:00, без летнего времени
const sunday = new Date('2026-11-29T03:00:00Z'); // вс 10:00 по Дананг
// Классика у Natalia S: среда и суббота, 12:30–13:30.
const classic: Recurrence = { slots: [{ weekday: 'we', start: '12:30', end: '13:30' }, { weekday: 'sa', start: '12:30', end: '13:30' }], until: null };
const event: ExtractedEvent = {
  title: 'Классика', description: '', starts_at: '2026-10-21T12:30:00+07:00', ends_at: '2026-10-21T13:30:00+07:00', place: 'S-Talent',
  address: null, price: null, tags: [], telegram_username: 'poh010b', whatsapp_phone: null, url: null, recurrence: classic,
};

test('день недели и время на стене пояса', () => {
  assert.equal(weekdayOf('2026-11-29'), 'su');
  assert.equal(wallToDate('2026-12-02', '12:30', tz).toISOString(), '2026-12-02T05:30:00.000Z');
  assert.equal(wallToDate('2026-07-01', '19:00', 'Europe/Berlin').toISOString(), '2026-07-01T17:00:00.000Z', 'летнее время');
});

test('проведения на ближайшие недели', () => {
  const two = occurrences(classic, sunday, tz, 14).map((o) => o.start.toISOString());
  assert.deepEqual(two, ['2026-12-02T05:30:00.000Z', '2026-12-05T05:30:00.000Z', '2026-12-09T05:30:00.000Z', '2026-12-12T05:30:00.000Z']);
  // В среду в 13:00 занятие ещё идёт — оно первое; прошедшее — нет.
  assert.equal(occurrences(classic, new Date('2026-12-02T06:00:00Z'), tz)[0]?.start.toISOString(), '2026-12-02T05:30:00.000Z');
  assert.equal(occurrences(classic, new Date('2026-12-02T07:00:00Z'), tz)[0]?.start.toISOString(), '2026-12-05T05:30:00.000Z');
  assert.equal(occurrences({ ...classic, until: '2026-12-05' }, sunday, tz).length, 2, 'не позже until');
  assert.deepEqual(occurrences({ ...classic, until: '2026-11-28' }, sunday, tz), [], 'until прошёл');
  const party: Recurrence = { slots: [{ weekday: 'fr', start: '22:00', end: '02:00' }], until: null };
  assert.equal(occurrences(party, sunday, tz, 7)[0]?.end?.toISOString(), '2026-12-04T19:00:00.000Z', 'за полночь');
});

test('регулярное занятие → отдельное событие на каждую дату, разовое — как есть', () => {
  const once: ExtractedEvent = { ...event, title: 'Шпагат', starts_at: '2026-12-01T14:00:00+07:00', ends_at: null, recurrence: null };
  const out = expandRecurring([event, once], sunday, tz, 7);
  assert.deepEqual(out.map((e) => [e.title, e.starts_at, e.ends_at]), [
    ['Классика', '2026-12-02T12:30:00+07:00', '2026-12-02T13:30:00+07:00'],
    ['Классика', '2026-12-05T12:30:00+07:00', '2026-12-05T13:30:00+07:00'],
    ['Шпагат', '2026-12-01T14:00:00+07:00', null],
  ]);
  assert.ok(out.every((e) => !('recurrence' in e)), 'расписание дальше разбора не уходит');
  // Повторный разбор того же поста неделей позже: под тем же номером — другая дата, с прежним событием не склеиваем.
  const later = expandRecurring([event], new Date('2026-12-06T03:00:00Z'), tz, 7);
  const known = [{ external_id: 'telegram:stretching_ns/209#0', event: out[0]! }];
  assert.equal(pairEvents(later, known, () => 0)[0], undefined);
});

test('расписание из ответа ИИ: время дополняется нулём, кривое расписание не роняет событие', () => {
  const answer = (r: unknown) => JSON.stringify({ events: [{ ...event, recurrence: r }] });
  const [fixed] = parseExtracted('x', 'STOP', answer({ slots: [{ weekday: 'th', start: '9:00', end: null }], until: null }));
  assert.deepEqual(fixed?.recurrence, { slots: [{ weekday: 'th', start: '09:00', end: null }], until: null });
  const [broken] = parseExtracted('x', 'STOP', answer({ slots: [{ weekday: 'четверг', start: 'утром', end: null }], until: null }));
  assert.deepEqual([broken?.title, broken?.recurrence ?? null], ['Классика', null], 'событие осталось разовым');
});

test('старую публикацию разбираем, только если она похожа на расписание', () => {
  assert.equal(looksLikeRecurring('🩰 Занятия по классике остаются регулярно по средам и субботам в 12:30, S-Talent'), true);
  assert.equal(looksLikeRecurring('Клуб Богинь каждый четверг в 11:00, записывайтесь @thank_you'), true);
  assert.equal(looksLikeRecurring('Мастер-класс по свечам в субботу 5 декабря в 14:00'), false);
});
