import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultHostPage, HostPage, HostPageSlug, hostPagePath, onTintColor, RESERVED_SLUGS, TintColor } from './index.ts';

const codes = (r: { success: boolean; error?: { issues: { message: string }[] } }) => (r.success ? [] : r.error!.issues.map((i) => i.message));

test('короткий адрес: латиница, цифры и дефис; занятые разделы сайта не отдаём', () => {
  assert.equal(HostPageSlug.parse('  Anton-Sverchkov '), 'anton-sverchkov', 'регистр и пробелы по краям не важны');
  for (const ok of ['anya', 'abc', 'vocal-danang-2026', 'a1b']) assert.equal(HostPageSlug.safeParse(ok).success, true, ok);
  for (const bad of ['ab', '-anya', 'anya-', 'an--ya', 'аня', 'anya banya', 'anya/banya', 'anya.banya', 'a'.repeat(51)])
    assert.deepEqual(codes(HostPageSlug.safeParse(bad)), ['slug_format'], bad);
  for (const taken of ['admin', 'hosts', 'api', 'services', 'yaswami']) assert.deepEqual(codes(HostPageSlug.safeParse(taken)), ['slug_reserved'], taken);
  // Однобуквенные разделы (/e, /s, /d) закрыты уже длиной, но в списке остаются — на случай, если длину ослабят.
  for (const short of ['e', 's', 'd']) assert.ok((RESERVED_SLUGS as readonly string[]).includes(short));
});

test('главный цвет: любая запись hex приводится к #rrggbb, остальное — отказ', () => {
  assert.equal(TintColor.parse('#B8481F'), '#b8481f');
  assert.equal(TintColor.parse('#f80'), '#ff8800', 'короткая запись разворачивается');
  assert.equal(TintColor.parse('#f80c'), '#ff8800', 'прозрачность отбрасывается');
  assert.equal(TintColor.parse('#b8481f80'), '#b8481f');
  for (const bad of ['b8481f', '#b8', '#zzzzzz', 'red', 'rgb(1,2,3)', '#b8481']) assert.equal(TintColor.safeParse(bad).success, false, bad);
});

test('страница по умолчанию — те же разделы, что рисует страница Host без документа', () => {
  const page = defaultHostPage();
  assert.deepEqual(page.blocks.map((b) => b.type), ['contact', 'practices', 'products', 'events', 'feedback', 'photos']);
  assert.deepEqual([page.theme, page.font, page.shape, page.tint_color], ['standard', 'standard', 'soft', null]);
  assert.deepEqual(page.blocks[3], { type: 'events', limit: 3 }, 'настройки блока получают значения по умолчанию');
  assert.deepEqual(HostPage.parse(JSON.parse(JSON.stringify(page))), page, 'документ переживает запись в базу и обратно');
});

test('блоки: живой блок — один на страницу, текст и ссылки можно повторять, чужого типа нет', () => {
  const page = (blocks: unknown[]) => HostPage.safeParse({ blocks });
  assert.deepEqual(codes(page([{ type: 'events' }, { type: 'text', text: 'О себе' }, { type: 'events', limit: 5 }])), ['block_repeated']);
  assert.equal(page([{ type: 'text', text: 'О себе' }, { type: 'text', title: 'Как записаться', text: 'Предоплата половины' }]).success, true);
  assert.equal(page([{ type: 'links', links: [{ label: 'Сайт', url: 'https://example.com' }] }, { type: 'links', links: [{ label: 'Клип', url: 'https://youtu.be/x' }] }]).success, true);
  assert.equal(page([{ type: 'html', html: '<script>alert(1)</script>' }]).success, false, 'свободной вёрстки в документе нет');
  assert.equal(page([{ type: 'events', limit: 50 }]).success, false);
  assert.equal(page(Array.from({ length: 13 }, () => ({ type: 'text', text: 'ещё' }))).success, false, 'не больше 12 блоков');
  assert.equal(HostPage.safeParse({ blocks: [], theme: 'neon' }).success, false, 'тема — только из списка');
});

test('ссылки на странице — только https: ни javascript:, ни http:, ни tg:', () => {
  const links = (url: string) => HostPage.safeParse({ blocks: [{ type: 'links', links: [{ label: 'Ссылка', url }] }] }).success;
  assert.equal(links('https://band.link/caricanoch'), true);
  for (const bad of ['javascript:alert(1)', 'http://example.com', 'tg://resolve?domain=x', 'data:text/html,hi', '//example.com', 'example.com'])
    assert.equal(links(bad), false, bad);
});

test('факт без источника на страницу не попадает; у упоминания цитата и дата необязательны', () => {
  const facts = (fact: object) => HostPage.safeParse({ blocks: [{ type: 'facts', facts: [fact] }] }).success;
  assert.equal(facts({ value: 'с 2022', label: 'берёт учеников', source_url: 'https://t.me/ayasverchkov/12' }), true);
  assert.equal(facts({ value: 'с 2022', label: 'берёт учеников' }), false, 'источник обязателен');
  assert.equal(facts({ value: 'очень давно и с большим успехом', label: 'поёт', source_url: 'https://t.me/x/1' }), false, 'значение — короткое');
  const page = HostPage.parse({ blocks: [{ type: 'mentions', mentions: [{ title: 'Интервью о пути в музыке', source_name: 'Вьетнам полезное', source_url: 'https://t.me/c/1' }] }] });
  assert.deepEqual(page.blocks[0], { type: 'mentions', mentions: [{ title: 'Интервью о пути в музыке', source_name: 'Вьетнам полезное', source_url: 'https://t.me/c/1', quote: null, published_at: null }] });
  assert.equal(HostPage.safeParse({ blocks: [{ type: 'facts', facts: Array.from({ length: 4 }, () => ({ value: '1', label: 'x', source_url: 'https://t.me/x/1' })) }] }).success, false, 'фактов не больше трёх');
});

test('адрес страницы и читаемый текст на главном цвете', () => {
  assert.equal(hostPagePath({ id: '7c2e', slug: 'anton' }), '/anton');
  assert.equal(hostPagePath({ id: '7c2e', slug: null }), '/hosts/7c2e');
  assert.equal(hostPagePath({ id: '7c2e' }), '/hosts/7c2e');
  assert.equal(onTintColor('#b8481f'), '#ffffff');
  assert.equal(onTintColor('#16181d'), '#ffffff');
  assert.equal(onTintColor('#f2b84b'), '#111111', 'на жёлтом белый не читается');
  assert.equal(onTintColor('#8fd3b6'), '#111111');
  assert.equal(onTintColor('#ffffff'), '#111111');
});
