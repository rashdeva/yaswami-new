import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelPost } from './page.ts';
import { parsePageSuggestions } from './page.ts';

const posts: ChannelPost[] = [
  { url: 'https://t.me/master/10', date: '2022-03-28', text: 'Записали любимую в акустике.\nИ кстати, набираю учеников по вокалу, пишите!', forwarded_from: null },
  { url: 'https://t.me/master/20', date: '2026-03-13', text: 'Пришёл я к Антону с околонулевым пониманием,   а через час\nполучился вот такой результат', forwarded_from: 'ДАНАНГ ИЗНУТРИ' },
  { url: 'https://t.me/master/30', date: '2024-07-06', text: 'Хочу познакомить вас с Антоном — педагогом по вокалу.', forwarded_from: 'Вьетнам полезное' },
];
const parse = (answer: object) => parsePageSuggestions(JSON.stringify(answer), posts, 'https://t.me/master');

test('разбор канала: источник, автор и дата упоминания берутся из публикации, а не из ответа ИИ', () => {
  const got = parse({
    facts: [{ value: 'с 2022', label: 'берёт учеников', post: 1 }, { value: 'с 5 лет', label: 'на сцене', post: 0 }],
    mentions: [
      { title: 'Отзыв ученика', quote: '«с околонулевым пониманием, а через час получился вот такой результат»', post: 2 },
      { title: 'Интервью', quote: '', post: 3 },
    ],
  });
  assert.deepEqual(got.facts, [
    { value: 'с 2022', label: 'берёт учеников', source_url: 'https://t.me/master/10' },
    { value: 'с 5 лет', label: 'на сцене', source_url: 'https://t.me/master' },
  ], 'публикация 0 — описание канала: источник — сам канал');
  assert.deepEqual(got.mentions, [
    { title: 'Отзыв ученика', source_name: 'ДАНАНГ ИЗНУТРИ', source_url: 'https://t.me/master/20', quote: 'с околонулевым пониманием, а через час получился вот такой результат', published_at: '2026-03-13' },
    { title: 'Интервью', source_name: 'Вьетнам полезное', source_url: 'https://t.me/master/30', quote: null, published_at: '2024-07-06' },
  ], 'переносы и двойные пробелы в цитате не мешают сверке; кавычки ИИ снимаются');
});

test('разбор канала: выдуманное отбрасывается', () => {
  const got = parse({
    facts: [
      { value: '20 лет', label: 'на сцене', post: 99 }, // такой публикации нет
      { value: 'очень давно и с большим успехом', label: 'поёт', post: 1 }, // значение не короткое
      { value: '100', label: 'учеников' }, // без источника
    ],
    mentions: [
      { title: 'Отзыв', quote: 'набираю учеников по вокалу', post: 1 }, // это он написал сам, а не о нём
      { title: 'Отзыв ученика', quote: 'лучший преподаватель в городе', post: 2 }, // такой фразы в публикации нет
      { title: 'Ещё раз тот же отзыв', quote: '', post: 2 }, // одна публикация — одно упоминание
      { title: 'Заметка', quote: '', post: 7 },
    ],
  });
  assert.deepEqual(got.facts, []);
  assert.deepEqual(got.mentions, [{ title: 'Отзыв ученика', source_name: 'ДАНАНГ ИЗНУТРИ', source_url: 'https://t.me/master/20', quote: null, published_at: '2026-03-13' }], 'упоминание остаётся, выдуманная цитата — нет');
});

test('разбор канала: не JSON, пусто и лишнее — пустые или обрезанные списки', () => {
  assert.deepEqual(parsePageSuggestions('простите, не могу', posts, 'https://t.me/master'), { facts: [], mentions: [] });
  assert.deepEqual(parsePageSuggestions(undefined, posts, 'https://t.me/master'), { facts: [], mentions: [] });
  assert.deepEqual(parse({}), { facts: [], mentions: [] });
  const many = parse({ facts: Array.from({ length: 5 }, (_, i) => ({ value: `${i}`, label: 'x', post: 1 })), mentions: [] });
  assert.equal(many.facts.length, 3, 'фактов не больше трёх');
});
