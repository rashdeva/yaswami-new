import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatRecurrence, parseRecurrence } from './recurrence.ts';

test('расписание строкой: туда и обратно', () => {
  const r = { slots: [{ weekday: 'sa' as const, start: '12:30', end: null }, { weekday: 'we' as const, start: '12:30', end: '13:30' }], until: '2026-12-31' };
  assert.equal(formatRecurrence(r), 'ср 12:30–13:30, сб 12:30; до 2026-12-31');
  assert.deepEqual(parseRecurrence(formatRecurrence(r)), { slots: [r.slots[1], r.slots[0]], until: '2026-12-31' });
  assert.equal(formatRecurrence(null), '');
});

test('расписание строкой: как пишет команда', () => {
  assert.deepEqual(parseRecurrence('Четверг 9:00-10:30'), { slots: [{ weekday: 'th', start: '09:00', end: '10:30' }], until: null });
  assert.deepEqual(parseRecurrence('пн 19:30, we 18:00'), { slots: [{ weekday: 'mo', start: '19:30', end: null }, { weekday: 'we', start: '18:00', end: null }], until: null });
  assert.equal(parseRecurrence('  '), null, 'пусто — разовое');
  assert.equal(parseRecurrence('по средам'), 'invalid');
  assert.equal(parseRecurrence('ср 25:00'), 'invalid');
  assert.equal(parseRecurrence('ср 12:00; до декабря'), 'invalid');
});
