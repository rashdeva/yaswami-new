// Пост в канал (CONTEXT.md): организатор публикует готовый пост в свой Telegram-канал через нашего бота.
// В Luma такого нет — там Blast уходит письмом гостям события; здесь пост в чужой канал, имя наше.
import * as z from 'zod';

/**
 * Шаблоны постов. Пока один: приветствие «теперь мы в „Я с вами“» с ближайшими событиями и кнопкой на страницу
 * организатора. Следующие (запуск серии событий и т. п.) — новым значением здесь и веткой в `channelPostBody` (API).
 */
export const CHANNEL_POST_TEMPLATES = ['welcome'] as const;
export type ChannelPostTemplate = (typeof CHANNEL_POST_TEMPLATES)[number];

export const ChannelPostCreateInput = z.object({
  template: z.enum(CHANNEL_POST_TEMPLATES).default('welcome')
    .describe('Which ready-made post to publish. welcome: "we are now on Я с вами" with the upcoming schedule and one button that opens the organizer page'),
  chat_id: z.number().int().optional()
    .describe('Telegram id of the channel to post to, one the organizer connected by adding the bot as an admin; omitted — the last connected one'),
});
export type ChannelPostCreateInput = z.infer<typeof ChannelPostCreateInput>;

/** Опубликованный пост. `pinned` — бот сам закрепил его (у него есть право); false — закрепить организатору. */
export interface ChannelPost {
  template: ChannelPostTemplate;
  chat_id: number;
  chat_title: string;
  message_id: number;
  url: string;
  pinned: boolean;
}
