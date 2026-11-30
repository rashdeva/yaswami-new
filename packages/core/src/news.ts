// Новость (CONTEXT.md, ADR-0016): сообщение команды о том, что в сервисе появилось новое, — с картинкой и кнопкой
// в нужный экран. Уходит ботом выбранной аудитории и включает получателям возможность, о которой рассказывает:
// анонс и выкатка — одно действие. В Luma такого нет.
import * as z from 'zod';
import { Feature } from './schema.ts';

/**
 * Кому уходит Новость. hosts_with_events — подтверждённые организаторы, у которых есть хотя бы одно событие (своё
 * событие Ясвами или опубликованное собранное событие, где они контакт); hosts — все подтверждённые организаторы.
 */
export const NEWS_AUDIENCES = ['hosts_with_events', 'hosts'] as const;
export type NewsAudience = (typeof NEWS_AUDIENCES)[number];
export const NEWS_AUDIENCE_LABELS: Record<NewsAudience, string> = {
  hosts_with_events: 'Организаторы с событиями',
  hosts: 'Все подтверждённые организаторы',
};

/**
 * Экраны мини-приложения, куда ведёт кнопка: ключ уходит в ссылку (startapp), путь — куда приложение перейдёт.
 * Новый экран для новостей — новая строка здесь.
 */
export const APP_SCREENS = {
  home: { path: '/', label: 'Витрина' },
  people: { path: '/people', label: 'Поиск людей' },
  my: { path: '/my', label: 'Мои события' },
  services: { path: '/services', label: 'Услуги' },
  add: { path: '/add', label: 'Добавить' },
} as const;
export type AppScreen = keyof typeof APP_SCREENS;
export const APP_SCREEN_KEYS = Object.keys(APP_SCREENS) as [AppScreen, ...AppScreen[]];

/** draft — правится; sending — рассыльщик отправляет; sent — все отправлены. Отправленную Новость не правят. */
export const NEWS_STATUSES = ['draft', 'sending', 'sent'] as const;
export type NewsStatus = (typeof NEWS_STATUSES)[number];

// Подпись к фото в Telegram — до 1024 знаков; заголовок, пустая строка и текст должны в неё влезть.
/** Доставка одному человеку: queued — ждёт рассыльщика; sent — ушло; failed — Telegram отказал; skipped — не отправляли. */
export const NEWS_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'skipped'] as const;
export type NewsDeliveryStatus = (typeof NEWS_DELIVERY_STATUSES)[number];

export const NEWS_TITLE_MAX = 80;
export const NEWS_TEXT_MAX = 700;

export interface News {
  id: string;
  title: string;
  text: string;
  /** Иллюстрация: адрес для бота и админки; null — без картинки, уйдёт текстом. */
  image_url: string | null;
  button_label: string;
  screen: AppScreen;
  audience: NewsAudience;
  /** Возможность, которую Новость включает получателям; null — просто сообщение. */
  feature: Feature | null;
  status: NewsStatus;
  sent_at: Date | null;
  created_at: Date;
}

/** Новость для команды: со счётчиками доставки и тем, сколько человек получат её сейчас. */
export interface AdminNews extends News {
  /** Сколько человек в аудитории сейчас (у черновика) или было в рассылке (у отправленной). */
  audience_count: number;
  delivered: number; // ушло
  failed: number; // не дошло: бот заблокирован, Telegram отказал
  skipped: number; // не отправляли: выключил новости, забанен, бот ему не писал
  queued: number; // ждут рассыльщика
  clicked: number; // нажали кнопку
}

const title = z.string().trim().min(1).max(NEWS_TITLE_MAX).describe('Short headline, one line: what is new');
const text = z.string().trim().min(1).max(NEWS_TEXT_MAX).describe('Two or three sentences: what the person can now do and why it helps them');
const image_url = z.string().max(8_000_000).nullable()
  .describe('Illustration: a data URL (png or jpeg) or an https link to an image; null removes it');

export const NewsCreateInput = z.object({
  title,
  text,
  button_label: z.string().trim().min(1).max(30).default('Открыть').describe('Text on the button under the message'),
  screen: z.enum(APP_SCREEN_KEYS).default('home').describe('Mini app screen the button opens'),
  audience: z.enum(NEWS_AUDIENCES).default('hosts_with_events'),
  feature: Feature.nullable().default(null).describe('Feature to enable for every recipient when the news is sent; null — just a message'),
  image_url: image_url.optional(),
});
export type NewsCreateInput = z.infer<typeof NewsCreateInput>;

export const NewsUpdateInput = z.object({
  title: title.optional(),
  text: text.optional(),
  button_label: z.string().trim().min(1).max(30).optional(),
  screen: z.enum(APP_SCREEN_KEYS).optional(),
  audience: z.enum(NEWS_AUDIENCES).optional(),
  feature: Feature.nullable().optional(),
  image_url: image_url.optional(),
});
export type NewsUpdateInput = z.infer<typeof NewsUpdateInput>;

/** Что приложение открывает по кнопке Новости (POST /news/:id/open): путь экрана. */
export interface NewsOpened {
  path: string;
}

/** Параметр ссылки в мини-приложение для кнопки Новости: `n_<id без дефисов>` (startapp — до 64 знаков). */
export const newsStartParam = (id: string) => `n_${id.replaceAll('-', '')}`;

/** id Новости из параметра ссылки; null — это не ссылка Новости. */
export function newsIdFromStart(param: string | undefined): string | null {
  const m = /^n_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(param ?? '');
  return m ? m.slice(1).join('-').toLowerCase() : null;
}
