import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collapseRepeats, repeatOf, repeatSchedule, repeatsIn } from './collected.ts';

test('повторы одного занятия складываются в ближайшее, чужие и другие названия — отдельно', () => {
  const ev = (id: string, title: string, starts_at: string) => ({ id, title, starts_at });
  const groups = collapseRepeats([
    ev('s_talent-10-0', 'Классика', '2026-12-09T12:30:00+07:00'), // среда
    ev('other-5-0', 'Классика', '2026-12-09T18:00:00+07:00'),
    ev('s_talent-10-1', 'Классика', '2026-12-12T12:30:00+07:00'), // суббота
    ev('s_talent-22-0', 'классика ', '2026-12-16T12:30:00+07:00'), // следующий анонс того же канала
    ev('s_talent-10-2', 'Растяжка', '2026-12-10T10:00:00+07:00'),
  ]);
  assert.deepEqual(groups.map((g) => [g.event.id, g.later.map((e) => e.id)]), [
    ['s_talent-10-0', ['s_talent-10-1', 's_talent-22-0']],
    ['other-5-0', []],
    ['s_talent-10-2', []],
  ]);
  assert.deepEqual(repeatOf(groups[0]!), { label: 'Ср, Сб · ещё 2', count: 3 });
  assert.equal(repeatOf(groups[1]!), null);
  // Серия по всей витрине: дубли id в пуле не считаются дважды.
  const pool = groups.flatMap((g) => [g.event, ...g.later]);
  assert.equal(repeatsIn(groups[0]!.event, [...groups[0]!.later, ...pool]).later.length, 2);
});

test('расписание: дни с одинаковым временем — одной строкой, с понедельника', () => {
  const at = (starts_at: string) => ({ starts_at });
  assert.deepEqual(repeatSchedule([at('2026-12-08T16:30:00+07:00'), at('2026-12-07T09:00:00+07:00'), at('2026-12-10T09:00:00+07:00'), at('2026-12-14T09:00:00+07:00')]), [
    { days: 'Пн, Чт', time: '09:00' },
    { days: 'Вт', time: '16:30' },
  ]);
});
