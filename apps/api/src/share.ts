// «Поделиться» карточкой: бот сохраняет сообщение для человека, мини-приложение отправляет его в выбранный чат.
import type { HostShareInput, PreparedShareMessage, RsvpStatus, User } from '@yaswami/core';
import { collectedWhen, TEMPLATES } from '@yaswami/core';
import { telegramIdOf, upsertUser, type TelegramUser } from './auth.ts';
import type { Db } from './db/client.ts';
import { collectedUrl, eventUrl, when } from './notifications.ts';
import { AppError, getCollectedEvent, getEvent, getHost, rsvpEvent } from './services.ts';
import { bot } from './telegram.ts';

interface Card { title: string; caption: string; url: string; button?: string; photo?: string | null; video?: string | null; actions?: { text: string; callback_data: string }[] }

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Rich-сообщение (Bot API 10.1–10.3): обложка, подпись и кнопки-ответы — внутри самого сообщения, а не рядом с ним.
 * Медиа — отдельным блоком по HTTPS-адресу.
 */
const richHtml = (card: Card) => [
  ...(card.photo ? [`<img src="${esc(card.photo)}"/>`] : []),
  ...card.caption.split('\n').map((line, i) => (i === 0 ? `<p><b>${esc(line)}</b></p>` : `<p>${esc(line)}</p>`)),
  `<tg-button-row align="left">${card.actions!.map((a) => `<tg-button type="callback_data" data="${esc(a.callback_data)}">${esc(a.text)}</tg-button>`).join('')}</tg-button-row>`,
].join('');

/**
 * Карточка — как InlineQueryResult. С ответами — rich-сообщение с кнопками в теле; иначе ролик (если есть и обложка:
 * Telegram требует превью), фото или текст. Под сообщением всегда одна кнопка — «Открыть в Ясвами»: ссылка на
 * мини-приложение, а не web_app — кнопки web_app в чужих чатах не работают.
 */
async function prepare(db: Db, actor: User, card: Card): Promise<PreparedShareMessage> {
  const user_id = await telegramIdOf(db, actor.id);
  if (!user_id) throw new AppError('no_telegram', 409); // делиться карточкой можно только из Telegram
  const base = { id: 'share', title: card.title, reply_markup: { inline_keyboard: [[{ text: card.button ?? 'Открыть в Ясвами', url: card.url }]] } };
  const text = { ...base, type: 'article', input_message_content: { message_text: card.caption } };
  const tries = [
    ...(card.actions ? [{ ...base, type: 'article', thumbnail_url: card.photo ?? undefined, input_message_content: { rich_message: { html: richHtml(card) } } }] : []),
    ...(card.video && card.photo ? [{ ...base, type: 'video', video_url: card.video, mime_type: 'video/mp4', thumbnail_url: card.photo, caption: card.caption }]
      : card.photo ? [{ ...base, type: 'photo', photo_url: card.photo, thumbnail_url: card.photo, caption: card.caption }] : []),
    text,
  ];
  // Не прошло (rich-сообщение не принято, картинку Telegram не забрал) — следующее, попроще; последнее — текст.
  for (const result of tries) {
    const res = await bot.call('savePreparedInlineMessage', { user_id, result, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true });
    if (res.ok) return res.result as PreparedShareMessage;
    console.error(`share ${'input_message_content' in result && 'rich_message' in result.input_message_content ? 'rich' : result.type}: ${res.description}`);
  }
  throw new AppError('share_unavailable', 503); // фронт тогда делится ссылкой, как раньше
}

const ANSWERS: Record<RsvpStatus, { button: string; done: string }> = {
  approved: { button: '✅ Пойду', done: 'Записал: вы идёте' },
  maybe: { button: '🤔 Думаю', done: 'Отметил: думаете' },
  declined: { button: 'Не пойду', done: 'Отметил: не пойдёте' },
};

/** Событие Ясвами. В самой карточке — ответы «Пойду / Думаю / Не пойду». В ссылке — кто поделился (`-r<id>`): так видно, кто кого позвал, как и в ссылке из фронта. */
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

/**
 * Страница мастера: аватар (не фото сообщества — то снимок из канала, а делятся человеком); имя и «о себе».
 * Пост в свой канал — со своим текстом и подписью кнопки (`input`). Кнопка открывает страницу в мини-приложении.
 */
export async function shareHost(db: Db, actor: User, id: string, input: HostShareInput = {}): Promise<PreparedShareMessage> {
  const h = await getHost(db, id);
  const url = bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=h_${h.id.replaceAll('-', '')}` : h.url;
  const caption = input.text ?? [h.name, ...(h.summary ? [h.summary] : [])].join('\n');
  return prepare(db, actor, { title: h.name, caption, url, button: input.button_text, photo: h.photo_url });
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
