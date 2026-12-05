import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandStyle, contrast, textOn } from './brand.ts';

test('стиль страницы: текст на кнопке и читаемый акцент в обеих темах', () => {
  assert.equal(brandStyle(null), undefined);
  assert.equal(textOn('#ffeb3b'), '#000000'); // жёлтая кнопка — чёрный текст
  assert.equal(textOn('#39497e'), '#ffffff'); // тёмно-синяя — белый
  assert.equal(textOn('#c9496c'), '#ffffff'); // насыщенный розовый — тоже белый, хотя чёрный формально контрастнее

  const yellow = brandStyle('#ffeb3b') as Record<string, string>;
  assert.equal(yellow['--tint'], '#ffeb3b');
  // Шапка с белым текстом темнеет, акцент-текст на светлом фоне — тоже; на чёрном жёлтый читается и так.
  assert.ok(contrast(yellow['--hero']!, '#ffffff') >= 3);
  assert.ok(contrast(yellow['--ink-light']!, '#f2f2f7') >= 3);
  assert.equal(yellow['--ink-dark'], '#ffeb3b');

  // Почти чёрный на чёрном фоне тёмной темы светлеет; насыщенный розовый Labroom шапку не меняет.
  const navy = brandStyle('#111133') as Record<string, string>;
  assert.ok(contrast(navy['--ink-dark']!, '#000000') >= 3);
  assert.equal((brandStyle('#c9496c') as Record<string, string>)['--hero'], '#c9496c');
});
