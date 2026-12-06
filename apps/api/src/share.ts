// Пост в свой канал карточкой: бот сохраняет сообщение для человека, мини-приложение отправляет его в выбранный чат.
// Событием и профилем делятся обычной ссылкой (в выборе чата Telegram есть «Скопировать ссылку», у карточки — нет).
import type { HostShareInput, PreparedShareMessage, RsvpStatus, User } from '@yaswami/core';
import { telegramIdOf, upsertUser, type TelegramUser } from './auth.ts';
import type { Db } from './db/client.ts';
import { AppError, getHost, rsvpEvent } from './services.ts';
import { bot } from './telegram.ts';

/**
 * Пост мастера в свой канал: аватар (делятся человеком, а не снимком из канала), его текст и кнопка с его подписью —
 * она открывает страницу в мини-приложении (ссылка, а не web_app: кнопки web_app в чужих чатах не работают).
 * Картинку берём, только если по ссылке правда JPEG: бот сохраняет любую ссылку, а скачивает её Telegram уже при
 * отправке — на скрытый аватар t.me отвечает 404 с пустой GIF 1×1, и пост падает у человека с «!». Иначе — текстом.
 */
export async function shareHost(db: Db, actor: User, id: string, { text, button_text }: HostShareInput): Promise<PreparedShareMessage> {
  const user_id = await telegramIdOf(db, actor.id);
  if (!user_id) throw new AppError('no_telegram', 409); // делиться карточкой можно только из Telegram
  const h = await getHost(db, id);
  const url = h.url; // уже ссылка в мини-приложение (hostUrl)
  const base = { id: 'share', title: h.name, reply_markup: { inline_keyboard: [[{ text: button_text, url }]] } };
  const tries = [
    ...(h.photo_url && await isJpeg(h.photo_url) ? [{ ...base, type: 'photo', photo_url: h.photo_url, thumbnail_url: h.photo_url, caption: text }] : []),
    { ...base, type: 'article', input_message_content: { message_text: text } },
  ];
  for (const result of tries) {
    const res = await bot.call('savePreparedInlineMessage', { user_id, result, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true });
    if (res.ok) return res.result as PreparedShareMessage;
    console.error(`share ${result.type}: ${res.description}`);
  }
  throw new AppError('share_unavailable', 503); // фронт тогда делится ссылкой
}

/** По ссылке отдают JPEG — его Telegram примет фото в карточке. Не ответили за 3 секунды — считаем, что нет. */
async function isJpeg(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(3000) });
    return res.ok && (res.headers.get('content-type') ?? '').startsWith('image/jpeg');
  } catch {
    return false;
  }
}

// Ответы под карточками события, которыми делились раньше (до декабря 2026): такие сообщения ещё лежат в чатах.
const ANSWERS: Record<RsvpStatus, { button: string; done: string }> = {
  approved: { button: '✅ Пойду', done: 'Записал: вы идёте' },
  maybe: { button: '🤔 Думаю', done: 'Отметил: думаете' },
  declined: { button: 'Не пойду', done: 'Отметил: не пойдёте' },
};

/**
 * Нажатие «Пойду / Думаю / Не пойду» под карточкой, которой поделились. Нажать может любой в чате: того, кого
 * у нас ещё нет, заводим, как при первом сообщении боту, и приход — по ссылке того, кто поделился (`-r<id>`).
 * Ответ — тот же rsvpEvent, что в приложении: с его правилами (мест нет, нужна заявка) и уведомлениями.
 * ponytail: событие с несколькими видами билетов кнопкой не записать — просим открыть событие.
 */
export async function handleShareCallback(db: Db, update: unknown): Promise<boolean> {
  const q = (update as { callback_query?: { id: string; from: TelegramUser; data?: string } } | null)?.callback_query;
  const m = /^rsvp:([\w-]+):(approved|maybe|declined):(\d+)$/.exec(q?.data ?? '');
  if (!q || !m) return false;
  const [, id, status, ref] = m as unknown as [string, string, RsvpStatus, string];
  const answer = (text: string) => void bot.call('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: false });
  try {
    const actor = await upsertUser(db, q.from, { joined_via: 'bot', start_param: `${id}-r${ref}` });
    const view = await rsvpEvent(db, actor, id, { approval_status: status });
    const me = view.guests.find((g) => g.is_me);
    answer(me?.approval_status === 'waitlist' ? 'Мест нет — вы в листе ожидания' : me?.approval_status === 'pending_approval' ? 'Заявка у организатора — он подтвердит' : ANSWERS[status].done);
  } catch (e) {
    answer(e instanceof AppError && e.code === 'full' ? 'Мест больше нет' : 'Не получилось — откройте событие в Ясвами');
  }
  return true;
}
