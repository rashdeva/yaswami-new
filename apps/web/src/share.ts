import { TEMPLATES } from '@yaswami/core';
import { track } from './analytics.ts';
import { api, type EventData } from './api.ts';
import { eventLink, when } from './format.ts';
import { inTelegram, tg } from './tg.ts';

/** «Поделиться» событием: выбор чата Telegram, там же «Скопировать ссылку». В ссылке — кто поделился. Вызывать из обработчика нажатия. */
export const shareEvent = (event: EventData['event'], ref: number | undefined, toast: (text: string) => void) =>
  shareLink(eventLink(event.id, ref), `${TEMPLATES[event.kind].emoji} ${event.name}\n${when(event.start_at, event.timezone)}`, toast);

/**
 * Пост в свой канал карточкой: бот готовит сообщение с аватаром, текстом и кнопкой (share.ts в API), человек выбирает канал.
 * Старый Telegram или бот не смог — ссылкой с тем же текстом.
 */
export function postToChannel(id: string, link: string, post: { text: string; button_text: string }, toast: (text: string) => void) {
  if (!inTelegram || !tg!.shareMessage || !tg!.isVersionAtLeast('8.0')) return shareLink(link, post.text, toast);
  api.shareHost(id, post).then(({ id: prepared }) => {
    track('link_shared', { link });
    tg!.shareMessage!(prepared);
  }, () => shareLink(link, post.text, toast));
}

/** Открывает выбор чата Telegram со ссылкой (в браузере: системное «Поделиться», иначе копирует). */
export function shareLink(link: string, text: string, toast: (text: string) => void) {
  track('link_shared', { link });
  if (inTelegram) tg!.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`);
  // Ссылка — последней строкой текста, а не отдельным полем `url`: «Скопировать» в системном «Поделиться» склеивает
  // `url` и `text` в один адрес, и текст попадал в параметр ссылки (`startapp=c_…%20YOGA%20Hatha…`).
  else if (navigator.share) void navigator.share({ text: `${text}\n${link}` }).catch(() => {});
  else navigator.clipboard.writeText(link).then(() => toast('Ссылка скопирована'), () => toast('Не получилось скопировать'));
}
