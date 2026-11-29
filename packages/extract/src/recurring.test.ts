// Регулярное событие (ADR-0015): склейка анонса проведения с регулярным, расписание из ответа ИИ, отбор старых публикаций.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollectedEvent } from '@yaswami/core';
import { fitsRecurrence, isSameEvent, looksLikeRecurring, mergeEvents, pairEvents, parseExtracted } from './index.ts';

const recurrence = { slots: [{ weekday: 'we' as const, start: '12:30', end: '13:30' }, { weekday: 'sa' as const, start: '12:30', end: '13:30' }], until: null };
const series: CollectedEvent = {
  title: 'Классика', description: 'Классический танец для взрослых.', starts_at: '2026-12-02T12:30:00+07:00', ends_at: '2026-12-02T13:30:00+07:00',
  place: 'S-Talent', address: null, price: null, tags: ['балет'], telegram_username: 'poh010b', whatsapp_phone: null, url: null, recurrence,
};
// Анонс одного проведения через неделю: суббота 12.12 в то же время.
const saturday: CollectedEvent = { ...series, title: 'Классика 🩰', description: '', starts_at: '2026-12-12T12:30:00+07:00', ends_at: null, price: '200k', recurrence: null };

test('анонс проведения склеивается с регулярным событием, а не создаёт второе', () => {
  assert.equal(fitsRecurrence(saturday, recurrence), true);
  assert.equal(isSameEvent(series, saturday), true);
  assert.equal(isSameEvent(saturday, series), true, 'в обе стороны');
  assert.equal(isSameEvent(series, { ...saturday, starts_at: '2026-12-12T14:00:00+07:00' }), false, 'другое время');
  assert.equal(isSameEvent(series, { ...saturday, telegram_username: 'other', title: 'Растяжка' }), false, 'другой организатор и название');
  assert.equal(pairEvents([saturday], [{ event: series }])[0]?.event, series);
});

test('склейка: дата регулярного остаётся ближайшей, новое расписание заменяет старое', () => {
  const merged = mergeEvents(series, saturday);
  assert.equal(merged.starts_at, series.starts_at);
  assert.equal(merged.price, '200k', 'сведения из анонса дописаны');
  assert.deepEqual(merged.recurrence, recurrence);
  const moved = { slots: [{ weekday: 'th' as const, start: '18:00', end: null }], until: '2026-12-31' };
  assert.deepEqual(mergeEvents(series, { ...series, recurrence: moved }).recurrence, moved);
  // Разовое событие стало регулярным.
  assert.deepEqual(mergeEvents({ ...saturday, starts_at: series.starts_at }, series).recurrence, recurrence);
});

test('расписание из ответа ИИ: время дополняется нулём, кривое расписание не роняет событие', () => {
  const answer = (r: unknown) => JSON.stringify({ events: [{ ...series, recurrence: r }] });
  const [fixed] = parseExtracted('x', 'STOP', answer({ slots: [{ weekday: 'th', start: '9:00', end: null }], until: null }));
  assert.deepEqual(fixed?.recurrence, { slots: [{ weekday: 'th', start: '09:00', end: null }], until: null });
  const [broken] = parseExtracted('x', 'STOP', answer({ slots: [{ weekday: 'четверг', start: 'утром', end: null }], until: null }));
  assert.equal(broken?.title, 'Классика', 'событие осталось');
  assert.equal(broken?.recurrence, null, 'без расписания');
  const [none] = parseExtracted('x', 'STOP', answer(null));
  assert.equal(none?.recurrence, null);
});

test('старую публикацию разбираем, только если она похожа на расписание', () => {
  assert.equal(looksLikeRecurring('🩰 Занятия по классике остаются регулярно по средам и субботам в 12:30, S-Talent'), true);
  assert.equal(looksLikeRecurring('Клуб Богинь каждый четверг в 11:00, записывайтесь @thank_you'), true);
  assert.equal(looksLikeRecurring('Мастер-класс по свечам в субботу 5 декабря в 14:00'), false);
});
