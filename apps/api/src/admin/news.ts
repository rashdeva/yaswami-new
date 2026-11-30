// Новости сервиса (CONTEXT.md, ADR-0016): команда пишет, что появилось нового, и отправляет выбранной аудитории.
// Отправка — снимок аудитории в news_deliveries и включение возможности получателям; дальше рассыльщик
// (runNewsQueue) раздаёт сообщения ботом в темпе, который Telegram не режет, и отмечает итог по каждому человеку.
import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import sharp from 'sharp';
import type { AdminNews, News, NewsCreateInput, NewsOpened, NewsUpdateInput, User } from '@yaswami/core';
import { APP_SCREENS, newsStartParam } from '@yaswami/core';
import { botChatIdOf } from '../auth.ts';
import type { Ctx } from '../audit.ts';
import { audited } from '../audit.ts';
import type { Db } from '../db/client.ts';
import { events, hosts, news, newsDeliveries, users } from '../db/schema.ts';
import { MAX_INPUT_PIXELS } from '../photos.ts';
import { AppError, imageBytes } from '../services.ts';
import { settings } from '../settings.ts';
import { bot } from '../telegram.ts';

type NewsRow = typeof news.$inferSelect;
const IMAGE_SIDE = 1280;
const UUID = /^[0-9a-f-]{36}$/i;

/** Картинка Новости по адресу, который забирает Telegram: время правки в адресе, кэш навсегда. */
const imageUrl = (n: Pick<NewsRow, 'id' | 'image_at'>) => (n.image_at ? `${settings.publicUrl}/api/news/${n.id}/image?v=${n.image_at.getTime()}` : null);

const toNews = ({ image: _image, image_at, ...n }: NewsRow): News => ({ ...n, image_url: imageUrl({ id: n.id, image_at }) });

/** Картинка из data URL или ссылки генератора — JPEG не больше IMAGE_SIDE по длинной стороне. */
async function toImage(url: string): Promise<Buffer> {
  return sharp(await imageBytes(url), { limitInputPixels: MAX_INPUT_PIXELS }).rotate()
    .resize(IMAGE_SIDE, IMAGE_SIDE, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 86 }).toBuffer()
    .catch(() => { throw new AppError('bad_image', 400); });
}

/** Кто сейчас в аудитории: подтверждённые организаторы, не забаненные; для hosts_with_events — у кого есть события. */
async function audienceIds(db: Db, audience: NewsRow['audience']): Promise<number[]> {
  const hasEvents = sql`(
    exists (select 1 from ${events} e where e.user_id = ${users.id} and e.platform = 'yaswami' and e.status = 'published')
    or exists (select 1 from ${events} e where e.telegram_username = ${hosts.username} and e.status = 'published'))`;
  const rows = await db.selectDistinct({ id: users.id }).from(users).innerJoin(hosts, eq(hosts.user_id, users.id))
    .where(and(sql`${hosts.status} <> 'rejected'`, isNull(users.banned_at), audience === 'hosts_with_events' ? hasEvents : undefined));
  return rows.map((r) => r.id);
}

async function withCounts(db: Db, n: NewsRow): Promise<AdminNews> {
  const rows = await db.select({ status: newsDeliveries.status, n: count(), clicked: sql<number>`count(${newsDeliveries.clicked_at})::int` })
    .from(newsDeliveries).where(eq(newsDeliveries.news_id, n.id)).groupBy(newsDeliveries.status);
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const total = rows.reduce((sum, r) => sum + r.n, 0);
  return {
    ...toNews(n),
    audience_count: n.status === 'draft' ? (await audienceIds(db, n.audience)).length : total,
    delivered: by.sent ?? 0, failed: by.failed ?? 0, skipped: by.skipped ?? 0, queued: by.queued ?? 0,
    clicked: rows.reduce((sum, r) => sum + r.clicked, 0),
  };
}

async function newsRow(db: Db, id: string): Promise<NewsRow> {
  if (!UUID.test(id)) throw new AppError('not_found', 404);
  const [n] = await db.select().from(news).where(eq(news.id, id));
  if (!n) throw new AppError('not_found', 404);
  return n;
}

/** Все Новости, новые сверху, со счётчиками. */
export async function listNews(db: Db): Promise<AdminNews[]> {
  const rows = await db.select().from(news).orderBy(desc(news.created_at));
  return Promise.all(rows.map((n) => withCounts(db, n)));
}

export const getNews = async (db: Db, id: string): Promise<AdminNews> => withCounts(db, await newsRow(db, id));

export const createNews = (db: Db, ctx: Ctx, { image_url, ...input }: NewsCreateInput): Promise<AdminNews> =>
  audited(db, ctx, { action: 'admin_news_create', entity: 'news', id: (n) => n.id, input: { ...input, image_url: image_url ? 'image' : null } }, async (tx) => {
    const image = image_url ? await toImage(image_url) : null;
    const [n] = await tx.insert(news).values({ ...input, image, image_at: image ? new Date() : null }).returning();
    return withCounts(tx, n!);
  });

/** Правка черновика; отправленную Новость не правят — она уже у людей. `image_url: null` убирает картинку. */
export const updateNews = (db: Db, ctx: Ctx, id: string, { image_url, ...input }: NewsUpdateInput): Promise<AdminNews> =>
  audited(db, ctx, { action: 'admin_news_update', entity: 'news', id, input: { ...input, ...(image_url !== undefined ? { image_url: image_url ? 'image' : null } : {}) } }, async (tx) => {
    const current = await newsRow(tx, id);
    if (current.status !== 'draft') throw new AppError('news_sent', 409);
    const image = image_url ? await toImage(image_url) : null;
    const set = { ...input, ...(image_url !== undefined ? { image, image_at: image ? new Date() : null } : {}) };
    const [n] = Object.keys(set).length ? await tx.update(news).set(set).where(eq(news.id, id)).returning() : [current];
    return withCounts(tx, n!);
  });

/** Ссылка кнопки: мини-приложение с параметром Новости (по нему считаем нажатия), без имени бота — сайт. */
const buttonUrl = (id: string) =>
  bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=${newsStartParam(id)}` : `${settings.publicUrl}/?startapp=${newsStartParam(id)}`;

/** Одно сообщение Новости в чат: картинка с подписью или текст, и кнопка. */
function sendTo(chatId: number, n: NewsRow) {
  const caption = `${n.title}\n\n${n.text}`;
  const reply_markup = { inline_keyboard: [[{ text: n.button_label, url: buttonUrl(n.id) }]] };
  const url = imageUrl(n);
  return url ? bot.send('sendPhoto', { chat_id: chatId, photo: url, caption, reply_markup }) : bot.send('sendMessage', { chat_id: chatId, text: caption, reply_markup });
}

/** Прислать Новость себе — посмотреть, как она выглядит в Telegram. Ничего не меняет, но в журнале остаётся. */
export const testNews = (db: Db, ctx: Ctx, id: string): Promise<{ ok: true }> =>
  audited(db, ctx, { action: 'admin_news_test', entity: 'news', id, input: {}, undoable: false }, async (tx) => {
    const n = await newsRow(tx, id);
    const chatId = await botChatIdOf(tx, ctx.actor.id);
    if (chatId === null) throw new AppError('no_bot_chat', 409);
    const sent = await sendTo(chatId, n);
    if (!sent.ok) throw new AppError('telegram_failed', 409);
    return { ok: true };
  });

/**
 * Отправить Новость аудитории: снимок получателей в очередь рассыльщика и включение возможности каждому из них.
 * Не отменяется: сообщения уходят людям. Повторно отправить нельзя.
 */
export const sendNews = (db: Db, ctx: Ctx, id: string): Promise<AdminNews> =>
  audited(db, ctx, { action: 'admin_news_send', entity: 'news', id, input: {}, undoable: false }, async (tx) => {
    const n = await newsRow(tx, id);
    if (n.status !== 'draft') throw new AppError('news_sent', 409);
    const ids = await audienceIds(tx, n.audience);
    if (!ids.length) throw new AppError('news_audience_empty', 409);
    for (let i = 0; i < ids.length; i += 1000) await tx.insert(newsDeliveries).values(ids.slice(i, i + 1000).map((user_id) => ({ news_id: id, user_id })));
    // Анонс и выкатка — одно действие: получатель, нажав кнопку, попадает в открытую ему возможность.
    if (n.feature) {
      await tx.update(users).set({ features: sql`${users.features} || ${JSON.stringify([n.feature])}::jsonb` })
        .where(and(inArray(users.id, ids), sql`not (${users.features} ? ${n.feature})`));
    }
    const [sending] = await tx.update(news).set({ status: 'sending' }).where(eq(news.id, id)).returning();
    return withCounts(tx, sending!);
  });

/** Картинка Новости для Telegram и админки. */
export async function getNewsImage(db: Db, id: string): Promise<Buffer | null> {
  if (!UUID.test(id)) return null;
  const [row] = await db.select({ image: news.image }).from(news).where(eq(news.id, id));
  return row?.image ?? null;
}

/** Человек нажал кнопку Новости: отметить нажатие и сказать приложению, какой экран открыть. */
export async function openNews(db: Db, actor: User, id: string): Promise<NewsOpened> {
  const n = await newsRow(db, id);
  await db.update(newsDeliveries).set({ clicked_at: new Date() })
    .where(and(eq(newsDeliveries.news_id, id), eq(newsDeliveries.user_id, actor.id), isNull(newsDeliveries.clicked_at)));
  return { path: APP_SCREENS[n.screen].path };
}

const NEWS_BATCH = 20;

/**
 * Шаг рассыльщика: до NEWS_BATCH доставок из очереди. Выключил новости, забанен или бот ему не пишет — skipped;
 * Telegram отказал — failed с причиной. Новость, у которой очередь кончилась, становится sent. Темп держит bot.send.
 */
export async function runNewsQueue(db: Db): Promise<number> {
  const queue = await db.select({ delivery: newsDeliveries, item: news }).from(newsDeliveries).innerJoin(news, eq(news.id, newsDeliveries.news_id))
    .where(and(eq(newsDeliveries.status, 'queued'), eq(news.status, 'sending'))).limit(NEWS_BATCH);
  for (const { delivery: d, item } of queue) {
    const [user] = await db.select({ muted: users.muted_notifications, banned_at: users.banned_at }).from(users).where(eq(users.id, d.user_id));
    const chatId = user && !user.banned_at && !user.muted.includes('service_news') ? await botChatIdOf(db, d.user_id) : null;
    const outcome = chatId === null
      ? { status: 'skipped' as const, error: !user ? 'gone' : user.banned_at ? 'banned' : user.muted.includes('service_news') ? 'muted' : 'no_chat' }
      : await sendTo(chatId, item).then((r) => (r.ok ? { status: 'sent' as const, error: null } : { status: 'failed' as const, error: r.description ?? 'telegram' }));
    await db.update(newsDeliveries).set({ ...outcome, sent_at: outcome.status === 'sent' ? new Date() : null })
      .where(and(eq(newsDeliveries.news_id, d.news_id), eq(newsDeliveries.user_id, d.user_id)));
  }
  for (const id of new Set(queue.map((q) => q.item.id))) {
    const [left] = await db.select({ n: count() }).from(newsDeliveries).where(and(eq(newsDeliveries.news_id, id), eq(newsDeliveries.status, 'queued')));
    if (!left?.n) await db.update(news).set({ status: 'sent', sent_at: new Date() }).where(and(eq(news.id, id), eq(news.status, 'sending')));
  }
  return queue.length;
}

/** Рассыльщик в фоне: шаг раз в несколько секунд, шаги не наслаиваются. */
export function startNewsLoop(db: Db, everyMs = 3000): void {
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    runNewsQueue(db).catch(console.error).finally(() => { busy = false; });
  }, everyMs).unref();
}
