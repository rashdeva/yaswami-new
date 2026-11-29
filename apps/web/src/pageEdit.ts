// Правка документа страницы Host (ADR-0016) без React: что как называется и как меняется список блоков.
import type { HostPage, HostPageBlock, HostPageFont, HostPageHeader, HostPageShape, HostPageSuggestions, HostPageTheme } from '@yaswami/core';
import { HOST_PAGE_BLOCKS_MAX } from '@yaswami/core';

type BlockType = HostPageBlock['type'];

export const THEME_LABELS: Record<HostPageTheme, string> = { standard: 'Как у всех', sand: 'Песок', night: 'Ночь', mint: 'Мята' };
export const FONT_LABELS: Record<HostPageFont, string> = { standard: 'Простой', serif: 'Книжный', display: 'Плотный' };
export const HEADER_LABELS: Record<HostPageHeader, string> = { standard: 'Цветная', cover: 'С фото', centered: 'Портрет' };
export const SHAPE_LABELS: Record<HostPageShape, string> = { sharp: 'Строгая', soft: 'Мягкая', round: 'Круглая' };
/** Цвета на выбор; `null` — цвет темы. Любой другой цвет можно задать словами через бота или агента. */
export const TINTS: (string | null)[] = [null, '#b8481f', '#1f4fb8', '#0f6e56', '#7a2e6b', '#2b2b2f', '#f2b84b'];

export const BLOCK_LABELS: Record<BlockType, string> = {
  contact: 'Кнопка «Написать»', events: 'Ближайшие события', practices: 'Услуги', products: 'Товары', feedback: 'Отзывы', photos: 'Фото',
  links: 'Ссылки', facts: 'Факты', mentions: 'О вас пишут', text: 'Текст',
};
export const BLOCK_HINTS: Partial<Record<BlockType, string>> = {
  events: 'Обновляются сами', practices: 'Обновляются сами', products: 'Обновляются сами', feedback: 'Обновляются сами', photos: 'Из вашего канала',
  facts: 'Собраны из вашего канала, у каждого есть источник', mentions: 'Собраны из каналов города',
};

/** Блоки, которые человек добавляет сам. Факты и упоминания собирает разбор канала: вручную их не завести — у них должен быть источник. */
const ADDABLE: BlockType[] = ['contact', 'practices', 'products', 'events', 'feedback', 'photos', 'links', 'text'];
const REPEATABLE: BlockType[] = ['links', 'text'];

const EMPTY: { [T in BlockType]?: Extract<HostPageBlock, { type: T }> } = {
  contact: { type: 'contact', label: null }, events: { type: 'events', limit: 3 }, practices: { type: 'practices' }, products: { type: 'products' },
  feedback: { type: 'feedback' }, photos: { type: 'photos' },
  links: { type: 'links', links: [{ label: '', url: 'https://' }] }, text: { type: 'text', title: null, text: '' },
};

/** Что ещё можно добавить на страницу: живого блока — по одному, текст и ссылки — сколько угодно, всего не больше 12. */
export function addable(page: HostPage): BlockType[] {
  if (page.blocks.length >= HOST_PAGE_BLOCKS_MAX) return [];
  const present = new Set(page.blocks.map((b) => b.type));
  return ADDABLE.filter((t) => REPEATABLE.includes(t) || !present.has(t));
}

export const addBlock = (page: HostPage, type: BlockType): HostPage => ({ ...page, blocks: [...page.blocks, structuredClone(EMPTY[type]!)] });
export const removeBlock = (page: HostPage, index: number): HostPage => ({ ...page, blocks: page.blocks.filter((_, i) => i !== index) });
export const setBlock = (page: HostPage, index: number, block: HostPageBlock): HostPage => ({ ...page, blocks: page.blocks.map((b, i) => (i === index ? block : b)) });

/** Поднять или опустить блок на одно место; за край не уходит. */
export function moveBlock(page: HostPage, index: number, by: -1 | 1): HostPage {
  const to = index + by;
  if (to < 0 || to >= page.blocks.length) return page;
  const blocks = [...page.blocks];
  [blocks[index], blocks[to]] = [blocks[to]!, blocks[index]!];
  return { ...page, blocks };
}

/** Что не так с адресом, словами для человека; null — всё в порядке. Коды — из HostPageSlug. */
export const SLUG_ERRORS: Record<string, string> = {
  slug_format: 'Латинские буквы, цифры и дефис, от трёх знаков',
  slug_reserved: 'Это имя занято разделом сайта — выберите другое',
};

/**
 * Что из найденного в канале ещё можно добавить на страницу: блок фактов и блок упоминаний — если такого блока на ней
 * нет, а разбор что-то нашёл. Добавляется всё найденное разом; лишнее организатор убирает по одному.
 */
export function suggested(page: HostPage, found: HostPageSuggestions): HostPageBlock[] {
  if (page.blocks.length >= HOST_PAGE_BLOCKS_MAX) return [];
  const present = new Set(page.blocks.map((b) => b.type));
  return [
    ...(found.facts.length && !present.has('facts') ? [{ type: 'facts' as const, facts: found.facts }] : []),
    ...(found.mentions.length && !present.has('mentions') ? [{ type: 'mentions' as const, mentions: found.mentions }] : []),
  ];
}

/** Факты ставим первыми — под шапку, упоминания — в конец. */
export const addSuggested = (page: HostPage, block: HostPageBlock): HostPage =>
  ({ ...page, blocks: block.type === 'facts' ? [block, ...page.blocks] : [...page.blocks, block] });
