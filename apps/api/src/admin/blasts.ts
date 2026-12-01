// Рассылки (Blast, CONTEXT.md): команда пишет через бота сразу группе пользователей — например, мастерам и организаторам
// ролик о том, что сервис делает за них. Уходит только то, что команда подтвердила: число получателей сверяется
// (`recipient_count_changed`), две рассылки одновременно не идут (`blast_in_progress`). Каждое сообщение бот пишет
// в переписку человека (bot.log), как любое своё: ответ на рассылку приходит туда же.
import { randomUUID } from 'node:crypto';
import { and, desc, eq, exists, gt, isNull, or, sql } from 'drizzle-orm';
import type { Blast, BlastList, BlastRecipientGroup, BlastRecipients, BlastRecipientsInput, MediaUploadInput, MessageMedia, OutgoingMedia, User } from '@yaswami/core';
import { BlastCreateInput, blastMediaKey } from '@yaswami/core';
import type { Ctx } from '../audit.ts';
import { afterCommit, audited } from '../audit.ts';
import { telegramIdsOf } from '../auth.ts';
import type { Db } from '../db/client.ts';
import { blasts, events, hosts, users } from '../db/schema.ts';
import { bucketFile, fromOurBucket, mediaMime, transcribeMedia, uploadMedia } from '../media.ts';
import { AppError } from '../services.ts';
import { settings } from '../settings.ts';
import type { BotResult } from '../telegram.ts';
import { bot } from '../telegram.ts';

/** Рассылка, которая уходит дольше часа, — сервер перезапустился посреди неё: новую она уже не держит. */
const STUCK_MS = 60 * 60_000;
/** Как часто записывать, сколько уже ушло: админка показывает ход рассылки. */
const PROGRESS_EVERY = 20;

/**
 * Получатели группы — только те, кому бот может написать: есть Telegram (ADR-0008: chat_id — из telegramIdsOf, не users.id),
 * не заблокировал бота, не забанен. `hosts` — мастера и организаторы: свой профиль Host или свои события (events.user_id);
 * `all` — все; `me` — тот, кто отправляет (`actor`): проверка перед рассылкой группе.
 */
async function recipientsOf(db: Db, actor: User, group: BlastRecipientGroup): Promise<{ user_id: number; chat_id: number }[]> {
  const inGroup = {
    hosts: or(
      exists(db.select({ one: sql`1` }).from(hosts).where(eq(hosts.user_id, users.id))),
      exists(db.select({ one: sql`1` }).from(events).where(eq(events.user_id, users.id))),
    ),
    all: undefined,
    me: eq(users.id, actor.id),
  }[group];
  const rows = await db.select({ id: users.id }).from(users).where(and(isNull(users.banned_at), isNull(users.bot_blocked_at), inGroup)).orderBy(users.id);
  const chats = await telegramIdsOf(db, rows.map((r) => r.id));
  return rows.flatMap((r) => {
    const chat_id = chats.get(r.id);
    return chat_id === undefined ? [] : [{ user_id: r.id, chat_id }];
  });
}

export async function listBlastRecipients(db: Db, actor: User, input: BlastRecipientsInput): Promise<BlastRecipients> {
  return { recipient_group: input.recipient_group, recipient_count: (await recipientsOf(db, actor, input.recipient_group)).length };
}

/** Рассылки, новые сверху. ponytail: без страниц — рассылок единицы; станет много — курсор по created_at. */
export async function listBlasts(db: Db): Promise<BlastList> {
  const entries = await db.select().from(blasts).orderBy(desc(blasts.created_at)).limit(100);
  return { entries, has_more: false, next_cursor: null };
}

/** Видео рассылки — в бакет, как вложение переписки; ответ передают в `admin_blasts_create`. Только REST: файл идёт из браузера. */
export const uploadBlastMedia = (input: MediaUploadInput, data: Buffer, mime: string): Promise<OutgoingMedia> =>
  uploadMedia((ext) => blastMediaKey(randomUUID(), ext), input, data, mime);

/** Новая рассылка: проверить, записать и отправить после фиксации журнала. Не отменяется: сообщения ушли людям. */
export const createBlast = (db: Db, ctx: Ctx, input: BlastCreateInput): Promise<Blast> =>
  audited(db, ctx, { action: 'admin_blasts_create', entity: 'blast', id: (b) => b.id, input, undoable: false }, async (tx) => {
    // MCP проверяет вход по полям схемы, без её общих правил: повторяем их здесь.
    const { recipient_group, text, media: [file] = [], recipient_count } = BlastCreateInput.parse(input);
    // Адрес только из нашего бакета: иначе бот пошёл бы за файлом куда скажут.
    if (file && !fromOurBucket(file.url)) throw new AppError('bad_media_url', 400);
    // Две рассылки, начатые одновременно (двойное нажатие), не должны обе пройти проверку ниже.
    await tx.execute(sql`select pg_advisory_xact_lock(20261201)`);
    const [running] = await tx.select({ id: blasts.id }).from(blasts)
      .where(and(eq(blasts.status, 'scheduled'), gt(blasts.created_at, new Date(Date.now() - STUCK_MS)))).limit(1);
    if (running) throw new AppError('blast_in_progress', 409);
    const list = await recipientsOf(tx, ctx.actor, recipient_group);
    if (!list.length) throw new AppError('no_recipients', 409);
    if (list.length !== recipient_count) throw new AppError('recipient_count_changed', 409);
    const [blast] = await tx.insert(blasts).values({ recipient_group, text, media: file ?? null, recipient_count: list.length, sender_id: ctx.actor.id }).returning();
    afterCommit(tx, (base) => sendBlast(base, blast!, list.map((r) => r.chat_id), ctx));
    return blast!;
  });

/** file_id того, что Telegram принял: следующим получателям тот же ролик уходит по нему, без новой загрузки. */
const fileIdOf = (result: BotResult) => {
  const message = result.result as { video?: { file_id?: string }; voice?: { file_id?: string }; photo?: { file_id?: string }[] } | undefined;
  return message?.video?.file_id ?? message?.voice?.file_id ?? message?.photo?.at(-1)?.file_id; // у фото — размеры, последний самый большой
};

/**
 * Отправка по одному, через общую очередь бота (`bot.send`: лимиты Telegram, запись в переписку). Ход — в строке рассылки;
 * кто заблокировал бота, тому Telegram откажет, и logSent отметит это у пользователя.
 */
async function sendBlast(db: Db, blast: Blast, chats: number[], ctx: Ctx): Promise<void> {
  const author = ctx.via === 'admin' ? `admin:${ctx.actor.id}` : 'agent';
  const appUrl = bot.username ? `https://t.me/${bot.username}/${bot.appName}` : settings.publicUrl;
  const reply_markup = { inline_keyboard: [[{ text: 'Открыть «Я с вами»', url: appUrl }]] };
  const file = blast.media;
  let sent = 0;
  let failed = 0;
  const progress = (done: boolean) =>
    db.update(blasts).set({ sent_count: sent, failed_count: failed, ...(done ? { status: 'sent' as const, sent_at: new Date() } : {}) }).where(eq(blasts.id, blast.id));
  try {
    // Файл боту — загрузкой, а не ссылкой: по ссылке Telegram берёт только до 20 МБ (bucketFile).
    let upload: Blob | string | undefined = file ? await bucketFile(file.url, file.mime_type ?? mediaMime(file.type)) : undefined;
    // Наше голосовое и видео расшифровываем один раз: роли читают переписку текстом (как inboxSend).
    const media: MessageMedia[] | undefined = file ? await transcribeMedia([file]) : undefined;
    const caption = blast.text ? { caption: blast.text } : {};
    const duration = file?.duration ? { duration: Math.round(file.duration) } : {};
    const size = file?.width && file.height ? { width: file.width, height: file.height } : {};
    for (const [i, chat_id] of chats.entries()) {
      const result: BotResult = !file || !upload
        ? await bot.send('sendMessage', { chat_id, text: blast.text, reply_markup }, author)
        : file.type === 'photo'
          ? await bot.send('sendPhoto', { chat_id, photo: upload, ...caption, reply_markup }, author, { media })
        : file.type === 'voice'
          ? await bot.send('sendVoice', { chat_id, voice: upload, ...caption, ...duration, reply_markup }, author, { media })
          : await bot.send('sendVideo', { chat_id, video: upload, ...caption, ...duration, ...size, supports_streaming: true, reply_markup }, author, { media });
      if (result.ok) {
        sent++;
        upload = fileIdOf(result) ?? upload;
      } else failed++;
      if ((i + 1) % PROGRESS_EVERY === 0) await progress(false);
    }
  } catch (e) {
    // Файл не скачался из бакета или упала база — недоотправленным считаем всех, кому не ушло.
    console.error(`рассылка ${blast.id}:`, e);
    failed = chats.length - sent;
  }
  await progress(true);
}

