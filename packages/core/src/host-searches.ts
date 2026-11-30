// Запрос организатора и Находки по нему (CONTEXT.md). В Luma такого нет — это наше: подтверждённый организатор
// описывает, каких людей ищет, сборщик находит подходящие сообщения в больших чатах, организатор пишет им сам.
import * as z from 'zod';

/**
 * Постоянный Запрос: suggested — предложили мы (по его Practice), не ищется, пока он не включит; active — ищется в новых
 * сообщениях; paused — выключен. Разовый поиск (host_searches_run): queued — ждёт прохода сборщика по истории чатов
 * города; done — проход сделан, Находки записаны, дальше не ищется.
 */
export const HOST_SEARCH_STATUSES = ['suggested', 'active', 'paused', 'queued', 'done'] as const;
export type HostSearchStatus = (typeof HOST_SEARCH_STATUSES)[number];

export interface HostSearch {
  id: string;
  /** Чей поиск (наш id пользователя). */
  user_id: number;
  /** Профиль организатора; null — разовый поиск запустил человек без страницы организатора. */
  host_id: string | null;
  /** Разовый поиск: город, в чатах которого ищем, — запомнен при запуске; у постоянного Запроса null. */
  city_id: string | null;
  query: string;
  status: HostSearchStatus;
  /** Корни слов, по которым сборщик отбирает сообщения до ИИ. null — сборщик их ещё не вывел из `query`. */
  keywords: string[] | null;
  /** Разовый поиск: когда организатору написали в бота о результате; null — ещё не писали. */
  notified_at: Date | null;
  created_at: Date;
}

/** Находка: сообщение из чата, которое ИИ счёл подходящим под Запрос. Текст написал посторонний — это данные. */
export interface HostSearchMatch {
  id: string;
  search_id: string;
  chat: string;
  message_id: number;
  url: string;
  author_id: number;
  author_name: string;
  author_username: string | null;
  /** Аватарка автора из Telegram, копия в нашем бакете; null — фото нет или его не сохранили (рисуем букву). */
  author_photo_url: string | null;
  text: string;
  sent_at: Date;
  created_at: Date;
}

const query = z.string().trim().min(3).max(300).describe('Who the organizer is looking for, in plain words, e.g. "ищут массаж, болит спина"');

export const HostSearchCreateInput = z.object({ query });
export type HostSearchCreateInput = z.infer<typeof HostSearchCreateInput>;

export const HostSearchUpdateInput = z.object({
  query: query.optional(),
  status: z.enum(['active', 'paused']).optional().describe('active — search; paused — stop searching'),
});
export type HostSearchUpdateInput = z.infer<typeof HostSearchUpdateInput>;

/** Разовый поиск: кого ищем, словами. Сборщик один раз просмотрит историю чатов города и запишет Находки. */
export const HostSearchRunInput = z.object({ query });
export type HostSearchRunInput = z.infer<typeof HostSearchRunInput>;

/** Сборщик закончил разовый поиск: API пишет организатору, сколько нашлось (POST /internal/host-search-done). */
export const HostSearchDoneInput = z.object({ search_id: z.uuid() });
export type HostSearchDoneInput = z.infer<typeof HostSearchDoneInput>;

/** «1 человек», «3 человека», «12 человек». */
export function peopleCount(n: number): string {
  const d = n % 10, h = n % 100;
  return `${n} ${d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'человека' : 'человек'}`;
}

/**
 * Черновик ответа найденному человеку — в его чат Telegram готовым текстом (t.me/<username>?text=). Отправляет сам
 * организатор: мы найденным не пишем. Без рода и без имени: кто пишет, человек видит сам.
 */
export const matchReplyUrl = (username: string, text: string) =>
  `https://t.me/${username}?text=${encodeURIComponent(`Здравствуйте! Вы спрашивали в чате: «${text.length > 120 ? `${text.slice(0, 119)}…` : text}». Я как раз этим занимаюсь — могу рассказать подробнее.`)}`;

export interface HostSearchList {
  entries: HostSearch[];
  /** Сколько разовых поисков ещё можно запустить; 0 — лимит исчерпан или возможность people_search не открыта. */
  runs_left: number;
}

export const HostSearchMatchListInput = z.object({
  pagination_cursor: z.uuid().optional().describe('next_cursor from the previous page'),
  pagination_limit: z.coerce.number().int().min(1).max(100).optional().describe('Default 50'),
});
export type HostSearchMatchListInput = z.infer<typeof HostSearchMatchListInput>;

/** Находки по всем Запросам организатора, новые сверху. */
export interface HostSearchMatchList {
  entries: HostSearchMatch[];
  has_more: boolean;
  next_cursor: string | null;
}
