// Пост в канал (CONTEXT.md): организатор добавляет нашего бота админом своего канала одной ссылкой
// (`channelConnectUrl`), бот присылает ему в личку превью, организатор жмёт «Опубликовать» — пост уходит в канал
// и закрепляется, если у бота есть право. Операция — `createChannelPost` (REST `POST /me/host/channel-posts`, MCP
// `hosts_channel_posts_create`); подключение канала — `handleChannelMember` из вебхука, кнопка — `handleChannelPostCallback`.
import { and, desc, eq } from 'drizzle-orm';
import type { ChannelPost, ChannelPostCreateInput, ChannelPostTemplate, User } from '@yaswami/core';
import { collectedWhen } from '@yaswami/core';
import { userIdByTelegram } from './auth.ts';
import type { Db } from './db/client.ts';
import { hostChannels, hosts, users } from './db/schema.ts';
import { AppError, getHost } from './services.ts';
import { settings } from './settings.ts';
import { bot } from './telegram.ts';

const EVENTS_SHOWN = 5;
const CALLBACK = 'chpost:'; // callback_data кнопки «Опубликовать»: chpost:<chat_id>

/** Ссылка «добавить бота в канал»: выбор канала и сразу права публиковать и закреплять (в канале это edit_messages). */
export const channelConnectUrl = () => (bot.username ? `https://t.me/${bot.username}?startchannel=true&admin=post_messages+edit_messages` : null);

/**
 * Организатор подтвердил профиль — вошёл в Ясвами (upsertUser): бот предлагает опубликовать расписание в его канале.
 * `telegramId` — из входа через Telegram, не users.id. Имя бота неизвестно — предлагать нечего.
 */
export async function offerChannelPost(telegramId: number): Promise<void> {
  const url = channelConnectUrl();
  if (!url) return;
  await bot.send('sendMessage', {
    chat_id: telegramId,
    text: 'Ваша страница организатора в «Я с вами» подтверждена 🎉\n\nОпубликуйте расписание в своём канале: добавьте меня туда админом — я покажу готовый пост с одной кнопкой «Расписание и запись», его можно закрепить.',
    reply_markup: { inline_keyboard: [[{ text: 'Опубликовать расписание в канале', url }]] },
  });
}

/** Страница организатора в мини-приложении (startapp=h_<id без дефисов>), пока имя бота неизвестно — сайт. */
const hostAppUrl = (hostId: string) =>
  bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=h_${hostId.replaceAll('-', '')}` : `${settings.publicUrl}/hosts/${hostId}`;

/** Текст и кнопка поста. Новый шаблон — ветка здесь и значение в CHANNEL_POST_TEMPLATES (core). */
async function channelPostBody(db: Db, hostId: string, _template: ChannelPostTemplate) {
  const host = await getHost(db, hostId);
  const soon = host.events.slice(0, EVENTS_SHOWN).map((e) => `• ${collectedWhen(e.starts_at)} — ${e.title}`);
  const text = [
    `Теперь мы в «Я с вами» 🎉`,
    'Там наше расписание: можно посмотреть ближайшие события и записаться в пару нажатий, прямо в Telegram.',
    ...(soon.length ? [`Ближайшие:\n${soon.join('\n')}`] : []),
    'Закрепим этот пост — расписание всегда будет под рукой 👇',
  ].join('\n\n');
  return { text, reply_markup: { inline_keyboard: [[{ text: 'Расписание и запись', url: hostAppUrl(host.id) }]] } };
}

async function ownHostId(db: Db, actor: User): Promise<string> {
  const [host] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.user_id, actor.id));
  if (!host) throw new AppError('not_host', 403);
  return host.id;
}

/**
 * Публикует Пост в канал организатора: в канал, который он подключил, добавив бота админом. Бот закрепляет пост сам,
 * если у него есть право; иначе `pinned: false` — закрепит организатор.
 * В канал — через `bot.call`, а не `bot.send`: очередь `send` пишет отправленное в переписку с человеком, а канал не человек.
 */
export async function createChannelPost(db: Db, actor: User, input: ChannelPostCreateInput): Promise<ChannelPost> {
  const hostId = await ownHostId(db, actor);
  const [channel] = await db.select().from(hostChannels)
    .where(and(eq(hostChannels.host_id, hostId), input.chat_id === undefined ? undefined : eq(hostChannels.chat_id, input.chat_id)))
    .orderBy(desc(hostChannels.created_at)).limit(1);
  if (!channel) throw new AppError('channel_not_connected', 409);
  const sent = await bot.call('sendMessage', { chat_id: channel.chat_id, ...(await channelPostBody(db, hostId, input.template)), link_preview_options: { is_disabled: true } });
  if (!sent.ok) {
    // Бота убрали из канала, а my_chat_member мы пропустили: связь больше не действует.
    if (sent.error_code === 403 || sent.error_code === 400) await db.delete(hostChannels).where(eq(hostChannels.chat_id, channel.chat_id));
    throw new AppError('telegram_failed', 503);
  }
  const message_id = (sent.result as { message_id: number }).message_id;
  const pinned = channel.can_pin && (await bot.call('pinChatMessage', { chat_id: channel.chat_id, message_id, disable_notification: true })).ok;
  const url = channel.username ? `https://t.me/${channel.username}/${message_id}` : `https://t.me/c/${String(channel.chat_id).replace(/^-100/, '')}/${message_id}`;
  return { template: input.template, chat_id: channel.chat_id, chat_title: channel.title, message_id, url, pinned };
}

interface ChatMemberUpdate {
  chat: { id: number; type: string; title?: string; username?: string };
  from: { id: number };
  new_chat_member: { status: string; can_post_messages?: boolean; can_edit_messages?: boolean };
}

/**
 * Бота добавили в канал, поменяли ему права или убрали (my_chat_member о канале). Связь канал ↔ организатор пишется,
 * только если добавил наш пользователь с профилем организатора и бот может публиковать; ему — превью поста в личку.
 */
export async function handleChannelMember(db: Db, u: ChatMemberUpdate): Promise<void> {
  const { chat, from, new_chat_member: m } = u;
  if (m.status !== 'administrator' || !m.can_post_messages) {
    await db.delete(hostChannels).where(eq(hostChannels.chat_id, chat.id));
    return;
  }
  // Telegram id → наш id только через userIdByTelegram (ADR-0008).
  const userId = await userIdByTelegram(db, from.id);
  const [host] = userId === null ? [] : await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.user_id, userId));
  if (!host) {
    await bot.send('sendMessage', { chat_id: from.id, text: 'Публиковать расписание в канале может организатор, у которого есть страница в «Я с вами». Напишите мне о своих событиях — заведём её.' });
    return;
  }
  const row = { host_id: host.id, title: chat.title ?? 'канал', username: chat.username?.toLowerCase() ?? null, can_pin: m.can_edit_messages === true };
  await db.insert(hostChannels).values({ chat_id: chat.id, ...row }).onConflictDoUpdate({ target: hostChannels.chat_id, set: row });
  const preview = await channelPostBody(db, host.id, 'welcome');
  await bot.send('sendMessage', { chat_id: from.id, text: `Канал «${row.title}» подключён. Вот пост, который я опубликую:` });
  await bot.send('sendMessage', { chat_id: from.id, ...preview, link_preview_options: { is_disabled: true } });
  await bot.send('sendMessage', {
    chat_id: from.id,
    text: row.can_pin ? 'Опубликовать и закрепить?' : 'Опубликовать? Закрепить пост в канале нужно будет вам: права закреплять у меня нет.',
    reply_markup: { inline_keyboard: [[{ text: `Опубликовать в «${row.title}»`, callback_data: `${CALLBACK}${chat.id}` }]] },
  });
}

/** Кнопка «Опубликовать» под превью. true — нажатие было этой кнопкой. Права проверяет сервис: канал должен быть его. */
export async function handleChannelPostCallback(db: Db, update: unknown): Promise<boolean> {
  const q = (update as { callback_query?: { id: string; from: { id: number }; data?: string } } | null)?.callback_query;
  if (!q?.data?.startsWith(CALLBACK)) return false;
  const chatId = Number(q.data.slice(CALLBACK.length));
  const userId = await userIdByTelegram(db, q.from.id);
  const [actor] = userId === null ? [] : await db.select().from(users).where(eq(users.id, userId));
  const text = !actor || !Number.isSafeInteger(chatId) ? 'Не получилось: канал не найден.' : await createChannelPost(db, actor, { template: 'welcome', chat_id: chatId }).then(
    (p) => (p.pinned ? `Опубликовано и закреплено: ${p.url}` : `Опубликовано: ${p.url}\nЗакрепите пост в канале, чтобы расписание было под рукой.`),
    (e) => (e instanceof AppError && e.code === 'channel_not_connected' ? 'Канал больше не подключён: добавьте меня в него админом ещё раз.' : 'Не получилось опубликовать. Проверьте, что я админ канала с правом публиковать, и нажмите ещё раз.'));
  await bot.call('answerCallbackQuery', { callback_query_id: q.id });
  await bot.send('sendMessage', { chat_id: q.from.id, text, link_preview_options: { is_disabled: true } });
  return true;
}
