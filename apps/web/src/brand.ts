// Стиль страницы организатора (CONTEXT.md): его акцентный цвет поверх tokens.css. Меняются только кнопки, акценты и градиент
// шапки; остальной визуальный язык приложения остаётся. Цвет подстраивается так, чтобы текст оставался читаемым, — как Luma
// поступает с tint_color.
import { createElement, Fragment } from 'react';
import type { CSSProperties, ReactNode } from 'react';

type Rgb = [number, number, number];

const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const toHex = (c: Rgb) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const mix = (c: Rgb, to: number, t: number): Rgb => c.map((v) => v + (to - v) * t) as Rgb;

/** Относительная яркость по WCAG 2. */
function luminance([r, g, b]: Rgb): number {
  const ch = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}
/** Контраст двух цветов по WCAG 2: от 1 до 21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(rgb(a)), luminance(rgb(b))].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

/**
 * Текст на заливке цветом `bg`: белый, пока он читается (3:1 — полужирный текст кнопки), иначе чёрный. Строгое «что
 * контрастнее» давало бы чёрный на насыщенных средних цветах (розовый, оранжевый), где белый смотрится естественнее.
 */
export const textOn = (bg: string) => (contrast(bg, '#ffffff') >= 3 ? '#ffffff' : '#000000');

/** Сдвигает цвет к белому (`to` 255) или чёрному (0), пока контраст с `against` не дойдёт до `min`. */
function until(hex: string, to: number, against: string, min: number): string {
  for (let t = 0; t <= 1; t += 0.05) {
    const c = toHex(mix(rgb(hex), to, t));
    if (contrast(c, against) >= min) return c;
  }
  return toHex([to, to, to]);
}

// Фон страницы из tokens.css: акцент-текст должен читаться на нём (3:1 — как для крупного текста и значков).
const PAGE_LIGHT = '#f2f2f7';
const PAGE_DARK = '#000000';

/**
 * CSS-переменные стиля для обёртки `.brand` (app.css): `--hero` — цвет шапки (на нём белый текст, поэтому светлый цвет
 * темнеет), `--tint` и `--tint-text` — заливка кнопки и текст на ней, `--ink-light` и `--ink-dark` — акцент цветом текста
 * в светлой и тёмной теме. Без цвета — undefined: страница выглядит как обычно.
 */
export function brandStyle(tint: string | null | undefined): CSSProperties | undefined {
  if (!tint) return undefined;
  return {
    '--hero': until(tint, 0, '#ffffff', 3),
    '--tint': tint,
    '--tint-text': textOn(tint),
    '--ink-light': until(tint, 0, PAGE_LIGHT, 3),
    '--ink-dark': until(tint, 255, PAGE_DARK, 3),
  } as CSSProperties;
}

/** Обёртка страницы в стиль организатора; без цвета — ничего не оборачивает. */
export const Brand = ({ tint, children }: { tint: string | null | undefined; children: ReactNode }) =>
  tint ? createElement('div', { className: 'brand', style: brandStyle(tint) }, children) : createElement(Fragment, null, children);
