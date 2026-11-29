// Страница Host как документ из блоков (CONTEXT.md, ADR-0016): организатор сам решает, что на его странице, в каком
// порядке и как она оформлена. Документ хранит только выбор и то, что написал сам организатор; события, услуги,
// товары и отзывы блок не копирует — их рисует страница из каталога в момент показа.
// Имена `slug`, `theme`, `font`, `tint_color` — как у календаря и события в Luma; значения тем и шрифтов наши.
// Блоков в Luma нет — это наше.
import * as z from 'zod';

/**
 * Что уже занято в корне сайта: разделы мини-приложения, входы сервера и файлы сборки. Короткий адрес страницы
 * (`yaswami.com/<slug>`) с ними не должен совпасть. Новый раздел в корне — новая строка здесь, в том же PR.
 */
export const RESERVED_SLUGS = [
  // разделы мини-приложения (apps/web/src/router.tsx)
  'add', 'all', 'd', 'e', 'events', 'hosts', 'jobs', 'my', 'new', 'people', 'products', 's', 'search', 'services',
  // входы сервера (apps/api/src/main.ts)
  'admin', 'api', 'mcp',
  // файлы и папки сборки (apps/web/public, vite)
  'assets', 'badges', 'categories', 'directions', 'topics', 'index', 'privacy', 'favicon', 'robots', 'sitemap',
  // то, что человек примет за нас самих
  'yaswami', 'app', 'www', 'help', 'support', 'about', 'login', 'legal', 'terms', 'settings', 'bot',
] as const;

/** Короткий адрес: латиница, цифры и дефис, 3–50 знаков (длина — как у `slug` в Luma), не с дефиса и не им кончается. */
export const HostPageSlug = z.string().trim().toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,48})[a-z0-9]$/, 'slug_format')
  .refine((s) => !s.includes('--'), 'slug_format')
  .refine((s) => !(RESERVED_SLUGS as readonly string[]).includes(s), 'slug_reserved')
  .describe('Short address of the page: yaswami.com/<slug>. Latin letters, digits and hyphens, 3–50 characters');

/** Готовые оформления. `standard` — наше обычное, как у страницы без документа. В Luma свой список тем. */
export const HOST_PAGE_THEMES = ['standard', 'sand', 'night', 'mint'] as const;
export type HostPageTheme = (typeof HOST_PAGE_THEMES)[number];

/** Шрифт заголовков. Названы по характеру, а не по гарнитуре: гарнитуру можно сменить, не трогая документы. */
export const HOST_PAGE_FONTS = ['standard', 'serif', 'display'] as const;
export type HostPageFont = (typeof HOST_PAGE_FONTS)[number];

/**
 * Шапка страницы: `standard` — цветная плашка с аватаркой, как у всех; `cover` — первое фото сообщества во всю шапку,
 * имя поверх (фото нет — рисуется `standard`); `centered` — крупный портрет по центру без плашки. В Luma такого нет.
 */
export const HOST_PAGE_HEADERS = ['standard', 'cover', 'centered'] as const;
export type HostPageHeader = (typeof HOST_PAGE_HEADERS)[number];

/** Форма кнопок и карточек. В Luma такого нет. */
export const HOST_PAGE_SHAPES = ['sharp', 'soft', 'round'] as const;
export type HostPageShape = (typeof HOST_PAGE_SHAPES)[number];

/** Главный цвет: `#rrggbb`. Как в Luma, короткая запись `#rgb` разворачивается, прозрачность отбрасывается. */
export const TintColor = z.string().trim().regex(/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i, 'not a hex color')
  .transform((c) => {
    const hex = c.slice(1).toLowerCase();
    const full = hex.length <= 4 ? [...hex.slice(0, 3)].map((ch) => ch + ch).join('') : hex.slice(0, 6);
    return `#${full}`;
  });

// Ссылка, по которой уйдёт гость: только https — ни `javascript:`, ни `tg:`, ни `http:`.
const link = z.url().max(500).refine((u) => u.startsWith('https://'), 'https_only');
const line = (max: number) => z.string().trim().min(1).max(max);

/** Ссылка-кнопка, которую организатор добавил сам: сертификат, сайт, плейлист. */
export const HostPageLink = z.object({ label: line(40), url: link });
export type HostPageLink = z.infer<typeof HostPageLink>;

/**
 * Факт об организаторе: короткое значение и подпись («с 2022» · «берёт учеников»). У факта всегда есть источник —
 * публикация или профиль, где это сказано: без него факт на страницу не попадает (ADR-0016).
 */
export const HostPageFact = z.object({
  value: line(16),
  label: line(32),
  source_url: link.describe('Where this is stated: a post or a profile'),
});
export type HostPageFact = z.infer<typeof HostPageFact>;

/** Упоминание: где об организаторе написали другие. `quote` — чужие слова, показываем только с согласия организатора. */
export const HostPageMention = z.object({
  title: line(80),
  source_name: line(60).describe('Who wrote it: the channel or media name'),
  source_url: link,
  quote: line(240).nullable().default(null),
  published_at: z.iso.date().nullable().default(null).describe('YYYY-MM-DD'),
});
export type HostPageMention = z.infer<typeof HostPageMention>;

/**
 * Предложения для страницы из разбора канала организатора (packages/extract, page.ts): факты и упоминания с источниками.
 * На страницу они попадают, только когда организатор сам их добавил: чужие слова и цифры о себе он подтверждает сам.
 */
export const HostPageSuggestions = z.object({
  facts: z.array(HostPageFact).max(3),
  mentions: z.array(HostPageMention).max(6),
});
export type HostPageSuggestions = z.infer<typeof HostPageSuggestions>;

/**
 * Блок страницы. Два рода:
 *  - живые (`contact`, `events`, `practices`, `products`, `feedback`, `photos`) — в документе только настройки, данные
 *    берутся из каталога при показе, поэтому расписание и «осталось мест» не устаревают;
 *  - свои (`links`, `facts`, `mentions`, `text`) — содержимое лежит в документе.
 */
export const HostPageBlock = z.discriminatedUnion('type', [
  z.object({ type: z.literal('contact'), label: line(30).nullable().default(null).describe('Button text; null — «Написать <имя>»') }),
  z.object({ type: z.literal('events'), limit: z.number().int().min(1).max(10).default(3) }),
  z.object({ type: z.literal('practices') }),
  z.object({ type: z.literal('products') }),
  z.object({ type: z.literal('feedback') }),
  z.object({ type: z.literal('photos') }),
  z.object({ type: z.literal('links'), links: z.array(HostPageLink).min(1).max(12) }),
  z.object({ type: z.literal('facts'), facts: z.array(HostPageFact).min(1).max(3) }),
  z.object({ type: z.literal('mentions'), mentions: z.array(HostPageMention).min(1).max(6) }),
  z.object({ type: z.literal('text'), title: line(60).nullable().default(null), text: line(600) }),
]);
export type HostPageBlock = z.infer<typeof HostPageBlock>;
export type HostPageBlockType = HostPageBlock['type'];

export const HOST_PAGE_BLOCKS_MAX = 12;
/** Блок, которого на странице может быть несколько. Остальные — не больше одного: два «расписания» гостю ни к чему. */
const REPEATABLE: readonly HostPageBlockType[] = ['text', 'links'];

/** Документ страницы: оформление и блоки по порядку. Порядок в массиве — порядок на странице. */
export const HostPage = z.object({
  theme: z.enum(HOST_PAGE_THEMES).default('standard'),
  font: z.enum(HOST_PAGE_FONTS).default('standard'),
  shape: z.enum(HOST_PAGE_SHAPES).default('soft'),
  header: z.enum(HOST_PAGE_HEADERS).default('standard'),
  tint_color: TintColor.nullable().default(null).describe('Main color, #rrggbb; null — the color of the theme'),
  blocks: z.array(HostPageBlock).max(HOST_PAGE_BLOCKS_MAX),
}).superRefine((page, ctx) => {
  const seen = new Set<HostPageBlockType>();
  page.blocks.forEach((block, i) => {
    if (seen.has(block.type) && !REPEATABLE.includes(block.type)) ctx.addIssue({ code: 'custom', message: 'block_repeated', path: ['blocks', i, 'type'] });
    seen.add(block.type);
  });
});
export type HostPage = z.infer<typeof HostPage>;

/**
 * Страница, пока организатор её не трогал: те же разделы и в том же порядке, что рисует страница Host сегодня
 * (apps/web/src/screens/HostProfile.tsx). Так страница без документа и страница с документом по умолчанию — одно и то же.
 */
export const defaultHostPage = (): HostPage => HostPage.parse({
  blocks: [{ type: 'contact' }, { type: 'practices' }, { type: 'products' }, { type: 'events' }, { type: 'feedback' }, { type: 'photos' }],
});

/** Адрес страницы на сайте: короткий, если организатор его занял, иначе — как у любого Host. */
export const hostPagePath = (host: { id: string; slug?: string | null }) => (host.slug ? `/${host.slug}` : `/hosts/${host.id}`);

/** Цвет текста на главном цвете: тёмный или белый — какой читается (контраст по WCAG). Цвет выбирает человек, читаемость — мы. */
export function onTintColor(tint: string): '#ffffff' | '#111111' {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(tint.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Контраст с белым (1.05 / (L + 0.05)) против контраста с #111111 ((L + 0.05) / 0.0565).
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.0565 ? '#ffffff' : '#111111';
}
