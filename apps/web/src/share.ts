import { TEMPLATES } from '@yaswami/core';
import { track } from './analytics.ts';
import { api, type EventData } from './api.ts';
import { eventLink, when } from './format.ts';
import { inTelegram, tg } from './tg.ts';

/** «Поделиться»: сразу открывает выбор чата Telegram (там же есть «скопировать ссылку»). Вызывать из обработчика нажатия. */
export function shareEvent(event: EventData['event'], ref: number | undefined, toast: (text: string) => void) {
  shareCard(() => api.shareEvent(event.id), eventLink(event.id, ref), `${TEMPLATES[event.kind].emoji} ${event.name}
${when(event.start_at, event.timezone)}`, toast);
}

/** Событие из открытого канала — тоже карточкой. */
export const shareCollectedEvent = (id: string, link: string, text: string, toast: (text: string) => void) =>
  shareCard(() => api.shareCollected(id), link, text, toast);

/** Страница мастера — тоже карточкой. С `post` — пост в свой канал: свой текст и подпись кнопки. */
export const shareHost = (id: string, link: string, text: string, toast: (text: string) => void, post?: { text: string; button_text: string }) =>
  shareCard(() => api.shareHost(id, post), link, post?.text ?? text, toast);

/**
 * В Telegram — карточкой: бот готовит сообщение с обложкой или роликом и кнопкой (share.ts в API), человек выбирает чат.
 * Старый Telegram или бот не смог — ссылкой, как раньше.
 */
export function shareCard(prepare: () => Promise<{ id: string }>, link: string, text: string, toast: (text: string) => void) {
  if (!inTelegram || !tg!.shareMessage || !tg!.isVersionAtLeast('8.0')) return shareLink(link, text, toast);
  prepare().then(({ id }) => {
    track('link_shared', { link });
    tg!.shareMessage!(id);
  }, () => shareLink(link, text, toast));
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
