import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostBadgeFacts } from './index.ts';
import { defaultHostPage, HOST_BADGES, hostBadges, HostPage } from './index.ts';

const nobody: HostBadgeFacts = { confirmed: false, practices: [], events: [], attended_count: 0, page: defaultHostPage() };
const mention = (source_name: string) => ({ title: 'Отзыв', source_name, source_url: `https://t.me/${encodeURIComponent(source_name)}/1` });

test('значки: выдаются по каталогу и по документу страницы, в порядке списка', () => {
  assert.deepEqual(hostBadges(nobody), [], 'у собранного профиля без данных значков нет');
  assert.deepEqual(hostBadges({ ...nobody, confirmed: true }), ['verified']);

  // «Очно и онлайн» — оба формата, у одной услуги или у разных; только онлайн — не значок.
  assert.deepEqual(hostBadges({ ...nobody, practices: [{ formats: ['online'], for_kids: null, category: 'lessons' }] }), []);
  assert.deepEqual(hostBadges({ ...nobody, practices: [{ formats: ['online'], for_kids: null, category: null }, { formats: ['group'], for_kids: true, category: null }] }), ['kids', 'hybrid']);
  assert.deepEqual(hostBadges({ ...nobody, practices: [{ formats: null, for_kids: null, category: 'kids' }] }), ['kids'], 'категория «Детям» тоже считается');

  // «Каждую неделю» — события в трёх разных неделях; три события одной недели — нет.
  const day = (d: number) => ({ starts_at: `2026-12-${String(d).padStart(2, '0')}T19:00:00+07:00` });
  assert.deepEqual(hostBadges({ ...nobody, events: [day(1), day(2), day(4)] }), []);
  assert.deepEqual(hostBadges({ ...nobody, events: [day(1), day(8), { ...day(15), beginner_friendly: true }] }), ['beginner', 'weekly']);
  assert.deepEqual(hostBadges({ ...nobody, events: [{ ...day(1), beginner_friendly: null }] }), [], '«не сказано» — не «с нуля»');

  assert.deepEqual([hostBadges({ ...nobody, attended_count: 99 }), hostBadges({ ...nobody, attended_count: 100 })], [[], ['guests']]);
});

test('значок «О нём пишут»: три разных источника, а не три упоминания одного', () => {
  const page = (names: string[]) => HostPage.parse({ blocks: [{ type: 'mentions', mentions: names.map(mention) }] });
  assert.deepEqual(hostBadges({ ...nobody, page: page(['Дананг изнутри', 'Остров']) }), []);
  assert.deepEqual(hostBadges({ ...nobody, page: page(['Дананг изнутри', 'дананг изнутри', 'Остров']) }), [], 'один канал дважды — один источник');
  assert.deepEqual(hostBadges({ ...nobody, page: page(['Дананг изнутри', 'Остров', 'Вьетнам полезное']) }), ['press']);
});

test('у каждого значка есть имя, подсказка и картинка', async () => {
  const { existsSync } = await import('node:fs');
  for (const b of HOST_BADGES) {
    assert.ok(b.name && b.how, b.slug);
    assert.ok(existsSync(new URL(`../../../apps/web/public/badges/${b.slug}.png`, import.meta.url)), `нет картинки ${b.slug}.png`);
  }
});
