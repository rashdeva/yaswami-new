// Значки организатора (CONTEXT.md): короткие отметки на его странице. Значок выдаём мы по правилу, которое можно
// проверить по каталогу или по источнику, — организатор себе его поставить не может (ADR-0016). В Luma такого нет.
import type { HostPage } from './host-pages.ts';

/** Все значки по порядку показа. Картинка — `apps/web/public/badges/<slug>.png`. */
export const HOST_BADGES = [
  { slug: 'verified', name: 'Подтверждён', how: 'Войдите в Ясвами со своего Telegram' },
  { slug: 'since', name: 'Давно ведёт', how: 'Появится после разбора вашего канала' },
  { slug: 'press', name: 'О нём пишут', how: 'Три упоминания в чужих каналах, каждое со ссылкой' },
  { slug: 'students', name: 'Работы учеников', how: 'Появится после разбора вашего канала' },
  { slug: 'beginner', name: 'С нуля', how: 'Событие, куда можно прийти без опыта' },
  { slug: 'kids', name: 'Детям', how: 'Услуга для детей или подростков' },
  { slug: 'hybrid', name: 'Очно и онлайн', how: 'Услуги и лично, и онлайн' },
  { slug: 'cities', name: 'Три города', how: 'Появится после разбора вашего канала' },
  { slug: 'weekly', name: 'Каждую неделю', how: 'События на три недели вперёд' },
  { slug: 'fast', name: 'Отвечает за час', how: 'Отвечайте на находки в течение часа' },
  { slug: 'returning', name: 'К нему возвращаются', how: 'Гости, которые пришли второй раз' },
  { slug: 'guests', name: '100 гостей', how: 'Сто человек побывали у вас' },
] as const;
export type HostBadge = (typeof HOST_BADGES)[number]['slug'];

export const PRESS_MENTIONS_MIN = 3;
export const WEEKLY_WEEKS_MIN = 3;
export const GUESTS_MIN = 100;

/** То, по чему считаются значки: всё это уже есть на странице организатора. */
export interface HostBadgeFacts {
  confirmed: boolean;
  practices: { formats: readonly string[] | null; for_kids: boolean | null; category: string | null }[];
  /** Предстоящие события: время начала (ISO) и «можно ли новичку». */
  events: { starts_at: string; beginner_friendly?: boolean | null }[];
  attended_count: number;
  page: Pick<HostPage, 'blocks'>;
}

/** Номер недели от эпохи (понедельник — начало): события одной недели дают одно число. */
const weekOf = (iso: string) => Math.floor((Date.parse(iso) / 86_400_000 + 3) / 7);

/**
 * Заработанные значки, по порядку HOST_BADGES.
 * ponytail: `since`, `students`, `cities`, `fast` и `returning` пока не выдаются никому — для них нет данных
 * (дата первого анонса, работы учеников, города, время ответа на Находку, повторные визиты). Правило добавляется сюда,
 * когда данные появятся; до тех пор значок виден мастеру как закрытый.
 */
export function hostBadges(h: HostBadgeFacts): HostBadge[] {
  const formats = new Set(h.practices.flatMap((p) => p.formats ?? []));
  const mentioned = new Set(h.page.blocks.flatMap((b) => (b.type === 'mentions' ? b.mentions.map((m) => m.source_name.toLowerCase()) : [])));
  const earned: Record<HostBadge, boolean> = {
    verified: h.confirmed,
    since: false,
    press: mentioned.size >= PRESS_MENTIONS_MIN,
    students: false,
    beginner: h.events.some((e) => e.beginner_friendly === true),
    kids: h.practices.some((p) => p.for_kids === true || p.category === 'kids'),
    hybrid: formats.has('online') && (formats.has('personal') || formats.has('group') || formats.has('workshop')),
    cities: false,
    weekly: new Set(h.events.map((e) => weekOf(e.starts_at))).size >= WEEKLY_WEEKS_MIN,
    fast: false,
    returning: false,
    guests: h.attended_count >= GUESTS_MIN,
  };
  return HOST_BADGES.map((b) => b.slug).filter((slug) => earned[slug]);
}
