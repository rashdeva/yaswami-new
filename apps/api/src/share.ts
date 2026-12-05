// «Поделиться» карточкой: бот сохраняет сообщение для человека, мини-приложение отправляет его в выбранный чат.
import type { PreparedShareMessage, RsvpStatus, User } from '@yaswami/core';
import { collectedWhen, TEMPLATES } from '@yaswami/core';
import { telegramIdOf, upsertUser, type TelegramUser } from './auth.ts';
import type { Db } from './db/client.ts';
import { collectedUrl, eventUrl, when } from './notifications.ts';
import { AppError, getCollectedEvent, getEvent, getHost, rsvpEvent } from './services.ts';
import { bot } from './telegram.ts';

interface Card { title: string; caption: string; url: string; photo?: string | null; video?: string | null; actions?: { text: string; callback_data: string }[] }

/**
 * Карточка — как InlineQueryResult: ролик, если есть и обложка (Telegram требует превью), иначе фото, иначе текст.
 * Кнопка — ссылка на мини-приложение, а не web_app: кнопки web_app в чужих чатах не работают.
 */
async function prepare(db: Db, actor: User, card: Card): Promise<PreparedShareMessage> {
  const user_id = await telegramIdOf(db, actor.id);
  if (!user_id) throw new AppError('no_telegram', 409); // делиться карточкой можно только из Telegram
  // Кнопки-ответы — рядом, главная «Открыть» — одна внизу.
  const inline_keyboard = [...(card.actions ? [card.actions] : []), [{ text: 'Открыть в Ясвами', url: card.url }]];
  const base = { id: 'share', title: card.title, reply_markup: { inline_keyboard } };
  const result = card.video && card.photo
    ? { ...base, type: 'video', video_url: card.video, mime_type: 'video/mp4', thumbnail_url: card.photo, caption: card.caption }
    : card.photo
      ? { ...base, type: 'photo', photo_url: card.photo, thumbnail_url: card.photo, caption: card.caption }
      : { ...base, type: 'article', input_message_content: { message_text: card.caption } };
  const save = (result: object) => bot.call('savePreparedInlineMessage', { user_id, result, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true });
  let res = await save(result);
  // Картинку или ролик Telegram не забрал (не JPEG, велик, адрес не отвечает) — та же карточка текстом.
  if (!res.ok && result.type !== 'article') res = await save({ ...base, type: 'article', input_message_content: { message_text: card.caption } });
  if (!res.ok) throw new AppError('share_unavailable', 503); // фронт тогда делится ссылкой, как раньше
  return res.result as PreparedShareMessage;
}

const ANSWERS: Record<RsvpStatus, { button: string; done: string }> = {
  approved: { button: '✅ Пойду', done: 'Записал: вы идёте' },
  maybe: { button: '🤔 Думаю', done: 'Отметил: думаете' },
  declined: { button: 'Не пойду', done: 'Отметил: не пойдёте' },
};

/** Событие Ясвами. Под карточкой — ответы «Пойду / Думаю / Не пойду» прямо в чате. В ссылке — кто поделился (`-r<id>`): так видно, кто кого позвал, как и в ссылке из фронта. */
export async function shareEvent(db: Db, actor: User, id: string): Promise<PreparedShareMessage> {
  const { event, cover_url } = await getEvent(db, actor, id);
  const title = `${TEMPLATES[event.kind].emoji} ${event.name}`;
  const place = event.geo_address_json?.address;
  const actions = (Object.keys(ANSWERS) as RsvpStatus[]).map((status) => ({ text: ANSWERS[status].button, callback_data: `rsvp:${id}:${status}:${actor.id}` }));
  return prepare(db, actor, { title, caption: [title, `🗓 ${when(event)}`, ...(place ? [`📍 ${place}`] : [])].join('\n'), url: eventUrl(`${id}-r${actor.id}`), photo: cover_url, actions });
}

/** Событие каталога: обложка или ролик-история, иначе первое видео публикации. */
export async function shareCollectedEvent(db: Db, actor: User, id: string): Promise<PreparedShareMessage> {
  const e = await getCollectedEvent(db, id);
  const caption = [e.title, `🗓 ${collectedWhen(e.starts_at)}`, ...(e.place ? [`📍 ${e.place}`] : []), ...(e.price ? [`💸 ${e.price}`] : [])].join('\n');
  const video = e.video_url ?? e.media?.find((m) => m.type === 'video')?.url;
  return prepare(db, actor, { title: e.title, caption, url: collectedUrl(e.id), photo: e.cover_url, video });
}

/** Страница мастера: фото сообщества, иначе аватар; имя и «о себе». Кнопка открывает её в мини-приложении. */
export async function shareHost(db: Db, actor: User, id: string): Promise<PreparedShareMessage> {
  const h = await getHost(db, id);
  const url = bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=h_${h.id.replaceAll('-', '')}` : h.url;
  return prepare(db, actor, { title: h.name, caption: [h.name, ...(h.summary ? [h.summary] : [])].join('\n'), url, photo: h.photos[0]?.url ?? h.photo_url });
}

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
