// Переписка (docs/agents-inbox.md): запись всего, что люди пишут боту и что бот или мы отвечаем, и операции админки.
import { createCipheriv, randomBytes } from 'node:crypto';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, like, sql } from 'drizzle-orm';
import type {
  AccountCreateInput, AccountMessageInput, AccountTypingInput, AccountUpdateInput, AdminOverview, AgentKey, Conversation, ConversationUpdateInput, DraftSendInput, InboxConversation, InboxFeed,
  LeadInput, MediaUploadInput, Message, MessageMedia, MessageMeta, OutgoingMedia,
  TgAccount, User,
} from '@yaswami/core';
import { AGENTS, collectedPath, collectedWhen, InboxSendInput, isoInZone, LEAD_REPLY_HOURS, messageWithMedia } from '@yaswami/core';
// Цикл с auth.ts (dropHostPitch) безопасен: обе стороны берут только функции и зовут их после загрузки.
import { setBotBlocked, telegramIdOf, userIdByTelegram, usersByTelegram } from './auth.ts';
import type { Ctx } from './audit.ts';
import { audited } from './audit.ts';
import type { Db } from './db/client.ts';
import { cities, conversations, events, guests, hosts, messages, sources, tgAccounts, users } from './db/schema.ts';
import { windowCounter } from './limits.ts';
import { live, USER_TYPING_MS, writing } from './live.ts';
import { bucketFile, fromOurBucket, mediaMime, transcribeMedia, uploadOutgoingMedia } from './media.ts';
import { AppError, collectedSlug, sameChannel } from './services.ts';
import { settings } from './settings.ts';
import { host, hunter } from './support.ts';
import type { SupportTurn } from './support.ts';
import type { BotResult, Incoming } from './telegram.ts';
import { bot } from './telegram.ts';

const NO_TEXT = '[сообщение без текста]';
// ponytail: лента без страниц — последние 200 диалогов и сообщений; подгрузка старого — когда этого станет мало.
const FEED_LIMIT = 200;
// Время сообщений и диалогов ставит только база: входящие получают его по умолчанию (now()), и если исходящим ставить
// время из JS, часы API и базы расходятся на миллисекунды — ответ, пришедший позже, оказывается «раньше» нашего
// сообщения, и стадия «ответил» не наступает.
const dbNow = sql`now()`;

/** Собеседник. `account_id` — он пишет на наш аккаунт Telegram, а не боту. */
interface Peer { id: number; name?: string; username?: string | null; account_id?: string | null }

/**
 * Дописывает сообщение в диалог с человеком; диалога ещё нет — заводит. `attention` не передан — не меняется.
 * Входящее снимает скрытие: человек написал снова — диалог возвращается в список.
 */
async function record(db: Db, peer: Peer, message: Pick<Message, 'direction' | 'author' | 'text' | 'status'> & { meta?: Message['meta'] }, attention?: string | null): Promise<Conversation> {
  const profile = peer.name ? { peer_name: peer.name, peer_username: peer.username ?? null } : {};
  const [conversation] = await db
    .insert(conversations)
    .values({
      // account_id задан, пусть и пустой, — переписка идёт с аккаунта (пустой: аккаунт ещё не подключён).
      channel: peer.account_id === undefined ? 'bot' : 'account', account_id: peer.account_id,
      peer_id: peer.id, peer_name: peer.name ?? String(peer.id), peer_username: peer.username ?? null, attention,
    })
    .onConflictDoUpdate({
      target: [conversations.channel, conversations.peer_id],
      // Человек написал на другой наш аккаунт — дальше отвечаем с него.
      set: {
        last_message_at: dbNow, ...profile, ...(peer.account_id ? { account_id: peer.account_id } : {}), ...(attention === undefined ? {} : { attention }),
        ...(message.direction === 'in' ? { hidden_at: null } : {}),
      },
    })
    .returning();
  await db.insert(messages).values({ conversation_id: conversation!.id, ...message });
  if (message.direction === 'in') live.stop(conversation!.id, 'user'); // дописал и отправил
  live.changed();
  return conversation!;
}

export const recordIncoming = (db: Db, m: Incoming, media?: MessageMedia[]) =>
  record(db, { id: m.chatId, name: m.from.first_name, username: m.from.username }, {
    // Голосовое без подписи — без текста: что в нём, говорит вложение с расшифровкой.
    direction: 'in', author: 'user', text: m.text || (media?.length ? '' : NO_TEXT), status: 'received', ...(media?.length ? { meta: { media } } : {}),
  });

/**
 * Сообщение на нашем аккаунте Telegram — о нём сообщает сборщик: личное или ответ нам в чате (`reply_to`).
 * Входящее ждёт нас; если диалог начала роль (host, hunter) и мы его не забирали, она готовит черновик ответа.
 * Исходящее — мы ответили прямо из Telegram: диалог ведём мы.
 */
export async function recordAccountMessage(db: Db, input: AccountMessageInput): Promise<void> {
  const peer = { ...input.peer, account_id: input.account_id };
  // Вложения сборщик уже положил в бакет; речь расшифровываем до записи — по расшифровке роль готовит ответ.
  const media = input.media?.length ? await transcribeMedia(input.media) : undefined;
  const meta = { account_id: input.account_id, ...(media ? { media } : {}) };
  if (input.direction === 'out') {
    const conversation = await record(db, peer, { direction: 'out', author: 'admin', text: input.text, status: 'sent', meta }, null);
    await db.update(conversations).set({ mode: 'human' }).where(eq(conversations.id, conversation.id));
    return;
  }
  const inChat = input.reply_to;
  if (inChat) {
    // Нашему аккаунту в чатах отвечают и упоминают его кто угодно; переписка — только с теми, кому писали мы.
    const [known] = await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.channel, 'account'), eq(conversations.peer_id, input.peer.id)));
    if (!known) return;
  }
  const reason = inChat ? 'Ответил в чате' : 'Написал на аккаунт';
  const text = inChat ? `[чат ${inChat.chat}] ${input.text}` : input.text;
  const conversation = await record(db, peer, { direction: 'in', author: 'user', text, status: 'received', meta }, reason);
  await alertAdmins(conversation, reason);
  // Диалог ведёт роль и мы его не забирали — она готовит черновик ответа. Сборщика ответом модели не задерживаем.
  if (conversation.mode !== 'agent') return;
  const [last] = await db.select({ author: messages.author }).from(messages)
    .where(and(eq(messages.conversation_id, conversation.id), inArray(messages.author, ['agent:host', 'agent:hunter'])))
    .orderBy(desc(messages.created_at)).limit(1);
  const role = last?.author === 'agent:host' ? 'host' : last ? 'hunter' : null;
  // Черновик уже пишется — второй не заказываем: человек, присылающий сообщение за сообщением, не умножает запросы к ИИ.
  if (!role || !settings[`${role}Url`] || drafting.has(conversation.id)) return;
  drafting.add(conversation.id);
  void draftReply(db, conversation, role, inChat).catch(console.error).finally(() => drafting.delete(conversation.id));
}

/**
 * Человек набирает сообщение на наш аккаунт — о нём сообщает сборщик. Диалога ещё нет — показывать негде:
 * первое сообщение заведёт его само.
 */
export async function recordAccountTyping(db: Db, input: AccountTypingInput): Promise<void> {
  const [conversation] = await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.channel, 'account'), eq(conversations.peer_id, input.peer_id)));
  if (conversation) live.start({ conversation_id: conversation.id, who: 'user', agent: null, text: null }, USER_TYPING_MS);
}

const drafting = new Set<string>(); // диалоги, по которым роль прямо сейчас пишет черновик ответа

const CONTACT_AGAIN_DAYS = 7;
const pitching = new Set<number>(); // организаторы, которым роль host прямо сейчас пишет первое сообщение

/** Этому человеку мы уже писали на днях или его черновик ещё ждёт — второй раз первыми не лезем. */
async function contactedRecently(db: Db, peerId: number): Promise<boolean> {
  const [known] = await db.select().from(conversations).where(and(eq(conversations.channel, 'account'), eq(conversations.peer_id, peerId)));
  if (!known) return false;
  const since = new Date(Date.now() - CONTACT_AGAIN_DAYS * 86_400_000);
  const [recent] = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.conversation_id, known.id), eq(messages.direction, 'out'), gt(messages.created_at, since))).limit(1);
  return !!recent;
}

/** Что сервис знает об организаторе: его события в каталоге и сколько человек нажали на них «Записаться». */
async function hostFacts(db: Db, hostId: string): Promise<string> {
  const rows = await db
    .select({ id: events.id, name: events.name, start_at: events.start_at, timezone: events.timezone, claimed: events.user_id, signups: count(guests.user_id) })
    .from(events)
    .leftJoin(guests, and(eq(guests.event_id, events.id), eq(guests.approval_status, 'pending_approval')))
    .where(and(eq(events.host_id, hostId), isNotNull(events.showcase_status), gt(events.start_at, new Date())))
    .groupBy(events.id)
    .orderBy(asc(events.start_at))
    .limit(10);
  const app = bot.username ? `https://t.me/${bot.username}/${bot.appName}` : settings.publicUrl;
  const [profile] = await db.select({ user_id: hosts.user_id, city: cities.name }).from(hosts).innerJoin(cities, eq(cities.id, hosts.city_id)).where(eq(hosts.id, hostId));
  return [
    ...(profile ? [`Город организатора: ${profile.city}.`] : []),
    // Цель роли — чтобы организатор вошёл в сервис. Вошёл — продавать больше нечего, только отвечать.
    ...(profile?.user_id ? ['Организатор уже вошёл в «Я с вами». Ничего не предлагай и не уговаривай: только отвечай на его вопросы.'] : []),
    'Данные сервиса об организаторе. События собраны из его открытых анонсов; «записались» — столько человек нажали «Записаться» в «Я с вами» (это интерес, места подтверждает он сам).',
    ...rows.map((r) => `- «${r.name}», ${collectedWhen(isoInZone(r.start_at, r.timezone))} — записались: ${r.signups}${r.claimed ? ', событие уже подтверждено им' : ''}. Страница: ${settings.publicUrl}${collectedPath(r.id)}`),
    `Как подтвердить событие: открыть приложение ${app}, там появится вопрос «Это ваше событие?» — нажать «Это моё». После этого гости отвечают «Пойду» в один тап, а организатор видит список, кто придёт, и может отправить приглашение в любой чат. Это бесплатно.`,
  ].join('\n');
}

/**
 * На событие организатора нажали «Записаться» — повод написать ему первым. Роль host пишет сообщение, оно ложится
 * черновиком в «Ждут вас»; отправляет человек, в личку с нашего аккаунта. Цель — чтобы организатор вошёл в сервис:
 * вошедшему, подтвердившему это событие и тому, кому писали на днях, не пишем.
 */
export async function recordHostLead(db: Db, eventId: string): Promise<void> {
  if (!settings.hostUrl) return;
  const [event] = await db.select().from(events).where(eq(events.id, eventId));
  if (!event?.host_id || event.user_id) return;
  // Профиль организатора собирает сборщик: без него не знаем, кому писать.
  const [profile] = await db.select().from(hosts).where(eq(hosts.id, event.host_id));
  // Пока роль пишет черновик, новые записи к тому же организатору её второй раз не зовут: каждый вызов модели платный.
  const peer = profile?.telegram_id; // у добавленного командой и ещё не проверенного сборщиком его нет: писать некуда
  if (!profile || !peer || profile.user_id || pitching.has(peer) || (await contactedRecently(db, peer))) return;

  pitching.add(peer);
  const reply = await host.ask([
    { role: 'system', content: await hostFacts(db, profile.id) },
    { role: 'user', content: `Напиши первое сообщение организатору ${profile.name}${profile.username ? ` (@${profile.username})` : ''}. Повод: на его событие «${event.name}» через «Я с вами» записались люди.` },
  ]).finally(() => pitching.delete(peer));
  if (!reply?.text) return;

  const reason = 'Черновик организатору';
  const account = await activeAccount(db);
  const conversation = await record(
    db, { id: peer, name: profile.name, username: profile.username, account_id: account?.id ?? null },
    { direction: 'out', author: 'agent:host', text: reply.text, status: 'draft', meta: { reason: `На «${event.name}» через нас записались` } }, reason,
  );
  await alertAdmins(conversation, reason);
}

/**
 * Организатор вошёл в сервис: неотправленные черновики роли host с предложением войти больше не нужны.
 * Зовётся при входе (auth.ts); сам диалог остаётся, на вопросы роль по-прежнему отвечает.
 */
export async function dropHostPitch(db: Db, telegramId: number): Promise<void> {
  const dialogs = db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.channel, 'account'), eq(conversations.peer_id, telegramId)));
  const dropped = await db.delete(messages)
    .where(and(inArray(messages.conversation_id, dialogs), eq(messages.author, 'agent:host'), eq(messages.status, 'draft')))
    .returning({ conversation_id: messages.conversation_id });
  for (const { conversation_id } of dropped) await setAttention(db, conversation_id, null);
}

/** Что роль hunter должна знать, продолжая разговор: цель — чтобы человек вошёл в сервис; вошёл — только отвечать. */
async function hunterFacts(db: Db, peerId: number): Promise<string> {
  if ((await userIdByTelegram(db, peerId)) !== null) return 'Человек уже пользуется «Я с вами». В сервис не зови и не уговаривай: только отвечай на его вопросы.';
  const app = bot.username ? `https://t.me/${bot.username}/${bot.appName}` : settings.publicUrl;
  return `Человек ответил на твоё сообщение; в «Я с вами» он ещё не заходил. Продолжи разговор (раздел «Продолжение разговора»). Все события города — в приложении: ${app}`;
}

/**
 * Человек ответил на сообщение роли (host — организатор, hunter — тот, кто спрашивал в чате): она готовит черновик
 * ответа по всей переписке. Прежний неотправленный черновик заменяется. `replyTo` — отвечать в чате, а не в личку.
 */
async function draftReply(db: Db, conversation: Conversation, role: 'host' | 'hunter', replyTo?: MessageMeta['reply_to']): Promise<void> {
  const history = await supportHistory(db, conversation.id);
  const [peerHost] = role === 'host' ? await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.telegram_id, conversation.peer_id)) : [];
  const facts = role === 'host' ? (peerHost ? await hostFacts(db, peerHost.id) : '') : await hunterFacts(db, conversation.peer_id);
  const ask = role === 'host' ? host.ask : hunter.reply;
  const reply = await writing(conversation.id, role, (onText) => ask([{ role: 'system', content: facts }, ...history], onText));
  if (!reply) return;
  const whom = role === 'host' ? 'организатору' : replyTo ? 'в чат' : 'человеку';
  // Прошлый черновик роли заменяем; наше сообщение, которое вернул сборщик (не доставлено), остаётся — его текст не теряем.
  await db.delete(messages).where(and(eq(messages.conversation_id, conversation.id), eq(messages.status, 'draft'), like(messages.author, 'agent:%')));
  if (reply.text) {
    await db.insert(messages).values({
      conversation_id: conversation.id, direction: 'out', author: `agent:${role}`, text: reply.text, status: 'draft',
      meta: { reason: reply.human ? `Ответ ${whom}; роль просит человека: ${reply.human}` : `Ответ ${whom}`, ...(replyTo ? { reply_to: replyTo } : {}) },
    });
  }
  await setAttention(db, conversation.id, reply.human ?? `Черновик ответа ${whom}`);
}

/**
 * Сборщик нашёл в чате вопрос «куда сходить». Роль hunter подбирает событие и пишет ответ — он ложится черновиком
 * в «Ждут вас»: сами мы людям в чатах не пишем, каждое такое сообщение отправляет человек.
 */
export async function recordLead(db: Db, lead: LeadInput): Promise<void> {
  if (!settings.hunterUrl) return;
  if (settings.hunterUserIds.length && !settings.hunterUserIds.includes(lead.author.id)) return;
  if (await contactedRecently(db, lead.author.id)) return;
  // Отвечать будем с аккаунта. Его ещё нет — черновик всё равно показываем: аккаунт подберётся при отправке.
  const account = await activeAccount(db);

  const before = lead.context.length ? `Перед этим в чате писали:\n${lead.context.map((t) => `- ${t}`).join('\n')}\n\n` : '';
  // Свежий вопрос — ответ в чат реплаем; старый — в чате отвечать поздно, пишем в личку (раздел «Личное сообщение» в SOUL роли).
  const hoursAgo = lead.sent_at ? (Date.now() - Date.parse(lead.sent_at)) / 3600e3 : 0;
  const direct = hoursAgo > LEAD_REPLY_HOURS;
  const when = hoursAgo < 24 ? 'сегодня' : `${Math.round(hoursAgo / 24)} дн. назад`;
  const what = { ask: 'Вопрос', seek: 'Ищет компанию', newcomer: 'Недавно приехал', service: 'Ищет мастера или услугу', product: 'Ищет, где купить' }[lead.signal ?? 'ask'];
  // Город чата — из источников (kind leads): в нём охотник ищет события и мастеров. Чата нет — первый город.
  const [city] = await db.select({ id: cities.id, name: cities.name }).from(sources).innerJoin(cities, eq(cities.id, sources.city_id))
    .where(sameChannel(lead.chat));
  const where = city ? `Город чата: ${city.name} (city_id: ${city.id}).\n` : '';
  const text = await hunter.ask(direct
    ? `Личное сообщение. Человек писал в чате ${lead.chat} ${when}.\n${where}\n${before}${what} (${lead.author.name}):\n${lead.text}`
    : `Чат: ${lead.chat}\n${where}\n${before}${what} (${lead.author.name}):\n${lead.text}`);
  // В журнал — чтобы было видно, что охотник делает с найденными вопросами (сам текст вопроса не пишем).
  console.log(`охотник: ${lead.url} — ${text ? (direct ? 'черновик в личку' : 'черновик') : 'пропустил или роль недоступна'}`);
  if (!text) return;

  const reason = direct ? 'Черновик в личку' : 'Черновик ответа в чат';
  // Какой это поток — видно команде у черновика: событие (без пометки), услуга или товар.
  const kind = lead.signal === 'service' ? 'Услуга. ' : lead.signal === 'product' ? 'Товар. ' : '';
  const peer = { ...lead.author, account_id: account?.id ?? null };
  const conversation = await record(db, peer, { direction: 'in', author: 'user', text: `[чат ${lead.chat}] ${lead.text}`, status: 'received' }, reason);
  await db.insert(messages).values({
    conversation_id: conversation.id, direction: 'out', author: 'agent:hunter', text, status: 'draft',
    meta: direct
      ? { reason: `${kind}Писал в чате ${lead.chat} ${when}`, source_url: lead.url }
      : { reason: `${kind}Вопрос в чате ${lead.chat}`, source_url: lead.url, reply_to: { chat: lead.chat, message_id: lead.message_id } },
  });
  live.changed();
  await alertAdmins(conversation, reason);
}

const activeAccount = async (db: Db) =>
  (await db.select({ id: tgAccounts.id }).from(tgAccounts).where(eq(tgAccounts.status, 'active')).orderBy(asc(tgAccounts.created_at)).limit(1))[0];

/**
 * С какого аккаунта уйдёт сообщение в диалог: выбранного командой, иначе аккаунта диалога, иначе первого рабочего
 * (диалог появился, когда аккаунта ещё не было, или его аккаунт удалили). Диалог переходит на этот аккаунт: человек
 * увидит новый чат с другого номера, а его ответ придёт уже туда. Отправить можно только с рабочего аккаунта —
 * с остальных сборщик не шлёт, и сообщение осталось бы в очереди.
 */
async function sendingAccount(db: Db, conversation: Conversation, requested?: string): Promise<string> {
  const id = requested ?? conversation.account_id ?? (await activeAccount(db))?.id;
  if (!id) throw new AppError('no_account', 409);
  const [account] = await db.select({ status: tgAccounts.status }).from(tgAccounts).where(eq(tgAccounts.id, id));
  if (account?.status !== 'active') throw new AppError('account_unavailable', 409);
  await checkDailyLimit(db, conversation.id, id);
  if (id !== conversation.account_id) await db.update(conversations).set({ account_id: id }).where(eq(conversations.id, conversation.id));
  return id;
}

async function draftById(db: Db, id: string): Promise<Message> {
  // Под замком: два одновременных «отправить» иначе оба увидели бы черновик и поставили его в очередь дважды.
  const [message] = await db.select().from(messages).where(eq(messages.id, id)).for('update');
  if (!message) throw new AppError('not_found', 404);
  if (message.status !== 'draft') throw new AppError('not_draft', 409);
  return message;
}

/** Мы утвердили черновик агента: он встаёт в очередь на отправку, с нашим текстом, если мы его поправили. Не отменяется: уйдёт в Telegram. */
export const sendDraft = (db: Db, ctx: Ctx, id: string, input: DraftSendInput = {}) =>
  audited(db, ctx, { action: 'admin_drafts_send', entity: 'message', id, input, undoable: false }, async (db) => {
    const draft = await draftById(db, id);
    const conversation = await conversationById(db, draft.conversation_id);
    const meta = conversation.channel === 'account' ? { ...draft.meta, account_id: await sendingAccount(db, conversation, input.account_id) } : draft.meta;
    const queued = await db.update(messages).set({ status: 'queued', created_at: dbNow, meta, ...(input.text ? { text: input.text } : {}) })
      .where(and(eq(messages.id, id), eq(messages.status, 'draft'))).returning({ id: messages.id });
    if (!queued.length) throw new AppError('not_draft', 409);
    await db.update(conversations).set({ attention: null, last_message_at: dbNow }).where(eq(conversations.id, draft.conversation_id));
  });

/** Поправить текст черновика, не отправляя его. */
export const updateDraft = (db: Db, ctx: Ctx, id: string, text: string): Promise<Message> =>
  audited(db, ctx, { action: 'admin_drafts_update', entity: 'message', id, input: { text } }, async (db) => {
    await draftById(db, id);
    const [message] = await db.update(messages).set({ text }).where(eq(messages.id, id)).returning();
    return message!;
  });

/** Черновик отклонён: сообщение не уходит и из переписки пропадает. */
export const rejectDraft = (db: Db, ctx: Ctx, id: string) =>
  audited(db, ctx, { action: 'admin_drafts_reject', entity: 'message', id }, async (db) => {
    const draft = await draftById(db, id);
    await db.delete(messages).where(eq(messages.id, id));
    await db.update(conversations).set({ attention: null }).where(eq(conversations.id, draft.conversation_id));
  });

export async function setAttention(db: Db, id: string, attention: string | null): Promise<void> {
  await db.update(conversations).set({ attention }).where(eq(conversations.id, id));
  live.changed();
}

/** Запись исходящего: её вызывает `bot.send` на каждое сообщение бота человеку — ответ, уведомление, наше из админки. */
export const logSent = (db: Db) => async (method: string, body: { chat_id: number; text?: unknown; caption?: unknown }, result: BotResult, author: string, meta?: MessageMeta) => {
  // Виджет не прошёл — следом то же уходит обычным сообщением (notifications.ts); неудачную попытку не пишем.
  // Оповещение нам самим (alertTeam) — не переписка с человеком.
  if (author === 'alert') return;
  // Telegram не доставил, потому что человек закрыл бота: отмечаем, и уведомления ему больше не уходят (botChatIdOf).
  // До выхода ниже: уведомление идёт виджетом, и на 403 запасного сообщения не будет.
  if (isBotBlocked(result)) await setBotBlocked(db, body.chat_id, true);
  if (method === 'sendWidget' && !result.ok) return;
  const userId = await userIdByTelegram(db, body.chat_id); // chat_id — Telegram id собеседника, не users.id
  const [user] = userId === null ? [] : await db.select().from(users).where(eq(users.id, userId));
  const text = typeof body.text === 'string' ? body.text : typeof body.caption === 'string' ? body.caption : meta?.media?.length ? '' : NO_TEXT;
  await record(db, { id: body.chat_id, name: user?.first_name, username: user?.username }, { direction: 'out', author, text, status: result.ok ? 'sent' : 'failed', ...(meta ? { meta } : {}) });
};

/**
 * Отказ Telegram «человек недоступен навсегда»: заблокировал бота или удалил аккаунт. Другие 403 — например, «бот не может
 * начать разговор» с тем, кто его не открывал, — не блокировка: откроет бота — дойдёт.
 */
export const isBotBlocked = (result: BotResult) =>
  result.error_code === 403 && /blocked by the user|user is deactivated/i.test(result.description ?? '');

const ALERT_EVERY_MS = 10 * 60_000;
const alerted = windowCounter<string>(ALERT_EVERY_MS);
/** Для тестов: забыть, о каких диалогах уже сообщали. */
export const resetAlerts = () => alerted.clear();

/**
 * Сообщает нам в Telegram, что диалог ждёт человека. Пишет командный бот (там же оператор Hermes, ему можно сразу
 * сказать, что ответить), без его токена — бот «Я с вами». Кто не открывал этого бота — не получит.
 */
export async function alertAdmins(conversation: Conversation, reason: string): Promise<void> {
  // Одна и та же причина по диалогу — не чаще раза в ALERT_EVERY_MS: иначе человек, который шлёт сообщение за
  // сообщением, пишет каждому из нас. Новая причина (роль просит человека, жалоба) приходит сразу.
  if (alerted.hit(`${conversation.id}:${reason}`) > 1) return;
  const text = `${conversation.peer_name}${conversation.peer_username ? ` (@${conversation.peer_username})` : ''} ждёт человека: ${reason}\n${settings.publicUrl}/admin/?c=${conversation.id}`; // сразу открывает этот диалог в «Людях»
  // Админу, который сам и есть собеседник (проверяет бота), не пишем: оповещение упало бы в тот же чат.
  await alertTeam(text, conversation.peer_id);
}

/** Сообщение команде в Telegram (ADMIN_IDS — Telegram id), кроме `except` — того, о ком оно. Не бросает. */
export async function alertTeam(text: string, except: number | null = null): Promise<void> {
  const admins = settings.adminIds.filter((chat_id) => chat_id !== except);
  const token = settings.teamBotToken;
  // ponytail: в командный бот — прямой вызов без очереди bot.send: оповещений мало, лимиты Telegram не грозят.
  const send = (chat_id: number) => token
    ? fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id, text }), signal: AbortSignal.timeout(10_000) })
      .then((res) => res.ok || console.error(`оповещение ${chat_id}: HTTP ${res.status}`), console.error)
    : bot.send('sendMessage', { chat_id, text }, 'alert');
  await Promise.all(admins.map(send));
}

/** Последние сообщения диалога в виде, который понимает роль поддержки: человек — user, всё наше — assistant. */
export async function supportHistory(db: Db, id: string): Promise<SupportTurn[]> {
  const rows = await db.select().from(messages).where(eq(messages.conversation_id, id)).orderBy(desc(messages.created_at)).limit(20);
  return rows.reverse().filter((m) => m.status !== 'failed' && m.status !== 'draft').map((m) => ({ role: m.direction === 'in' ? 'user' : 'assistant', content: messageWithMedia(m.text, m.meta?.media, true) || NO_TEXT }));
}

/** Человек из команды: его Telegram id в ADMIN_IDS. Сверяем Telegram, а не users.id (ADR-0008). */
export async function isAdmin(db: Db, actor: User): Promise<boolean> {
  if (!settings.adminIds.length) return false;
  const telegramId = await telegramIdOf(db, actor.id);
  return telegramId !== null && settings.adminIds.includes(telegramId);
}
export async function requireAdmin(db: Db, actor: User) {
  if (!(await isAdmin(db, actor))) throw new AppError('forbidden', 403);
}

/** Кто собеседник и на каком он шаге: по профилям организаторов, пользователям сервиса и самой переписке. */
async function withStages(db: Db, rows: Conversation[]): Promise<InboxConversation[]> {
  if (!rows.length) return [];
  const peers = rows.map((c) => c.peer_id);
  const organizers = new Map((await db.select({ id: hosts.telegram_id, user_id: hosts.user_id }).from(hosts).where(inArray(hosts.telegram_id, peers))).map((h) => [h.id, h.user_id]));
  const members = new Set((await usersByTelegram(db, peers)).keys()); // собеседники, которые уже входили в сервис
  const ours = sql`${messages.direction} = 'out' and ${messages.status} in ('sent', 'queued', 'sending')`;
  const facts = new Map((await db
    .select({
      id: messages.conversation_id,
      contacted: sql<boolean>`coalesce(bool_or(${ours}), false)`,
      draft: sql<boolean>`coalesce(bool_or(${messages.status} = 'draft'), false)`,
      // Ответил — написал нам после нашего первого сообщения.
      replied: sql<boolean>`coalesce(max(${messages.created_at}) filter (where ${messages.direction} = 'in') > min(${messages.created_at}) filter (where ${ours}), false)`,
      // Автор-агент: `agent:<роль>`, у оператора (пишет через MCP) — просто `agent`.
      agent: sql<string | null>`max(${messages.author}) filter (where ${messages.author} like 'agent%')`,
    })
    .from(messages).where(inArray(messages.conversation_id, rows.map((c) => c.id))).groupBy(messages.conversation_id)).map((f) => [f.id, f]));
  return rows.map((c) => {
    const f = facts.get(c.id);
    const organizer = organizers.has(c.peer_id);
    // Организатор «в сервисе», когда вошёл сам; гость из чата — когда появился среди пользователей.
    const joined = organizer ? organizers.get(c.peer_id) != null : c.channel === 'account' && members.has(c.peer_id);
    const stage = joined ? 'joined' : c.channel === 'bot' ? 'bot' : f?.replied ? 'replied' : f?.contacted ? 'contacted' : f?.draft ? 'draft' : 'wrote_us';
    return { ...c, kind: organizer ? 'organizer' : 'guest', stage, agent: agentKey(f?.agent) };
  });
}

const agentKey = (author: string | null | undefined): AgentKey | null => {
  if (!author) return null;
  const role = author.split(':')[1] ?? 'operator';
  return role in AGENTS ? (role as AgentKey) : null;
};

/** Разделы «Агенты» и «Организаторы» админки: что сделал каждый агент и кто такие организаторы каталога. */
export async function adminOverview(db: Db): Promise<AdminOverview> {
  const ours = sql`${messages.status} in ('sent', 'queued', 'sending')`;
  const stats = await db
    .select({
      author: messages.author,
      conversations: sql<number>`count(distinct ${messages.conversation_id})::int`,
      drafts: sql<number>`(count(*) filter (where ${messages.status} = 'draft'))::int`,
      sent: sql<number>`(count(*) filter (where ${ours}))::int`,
      sent_today: sql<number>`(count(*) filter (where ${ours} and ${messages.created_at} > now() - interval '24 hours'))::int`,
    })
    .from(messages).where(sql`${messages.author} like 'agent%'`).groupBy(messages.author);
  const enabled: Record<AgentKey, boolean> = { support: !!settings.supportUrl, hunter: !!settings.hunterUrl, host: !!settings.hostUrl, operator: true };
  const agents = (Object.keys(AGENTS) as AgentKey[]).map((key) => {
    const row = stats.find((r) => agentKey(r.author) === key);
    return { key, enabled: enabled[key], conversations: row?.conversations ?? 0, drafts: row?.drafts ?? 0, sent: row?.sent ?? 0, sent_today: row?.sent_today ?? 0 };
  });

  // ponytail: до 300 организаторов одним списком; постраничная выдача и поиск на сервере — когда их станет больше.
  const profiles = await db.select().from(hosts).orderBy(asc(hosts.name)).limit(300);
  const activity = new Map((await db
    .select({
      host_id: events.host_id,
      events: sql<number>`count(distinct ${events.id})::int`,
      signups: sql<number>`count(${guests.user_id})::int`,
    })
    .from(events)
    .leftJoin(guests, and(eq(guests.event_id, events.id), eq(guests.approval_status, 'pending_approval')))
    .where(and(isNotNull(events.showcase_status), gt(events.start_at, new Date()))).groupBy(events.host_id)).map((r) => [r.host_id, r]));
  const ids = profiles.map((h) => h.telegram_id).filter((id) => id != null);
  const dialogs = ids.length
    ? await withStages(db, await db.select().from(conversations).where(and(eq(conversations.channel, 'account'), inArray(conversations.peer_id, ids))))
    : [];
  return {
    agents,
    hosts: profiles.map((h) => {
      const dialog = dialogs.find((c) => c.peer_id === h.telegram_id);
      return {
        id: h.id, telegram_id: h.telegram_id, name: h.name, username: h.username, channel: h.channel, summary: h.summary, registered: h.user_id != null,
        events: activity.get(h.id)?.events ?? 0, signups: activity.get(h.id)?.signups ?? 0,
        conversation_id: dialog?.id ?? null, stage: dialog?.stage ?? null,
      };
    }),
  };
}

export async function inboxFeed(db: Db, actor: User): Promise<InboxFeed> {
  return {
    me: actor.id,
    conversations: await withStages(db, await db.select().from(conversations).orderBy(desc(conversations.last_message_at)).limit(FEED_LIMIT)),
    messages: await db.select().from(messages).orderBy(desc(messages.created_at)).limit(FEED_LIMIT),
    accounts: await listAccounts(db),
  };
}

// Наружу — без сессии и без кода с паролем: их видит только сборщик.
// Ссылка на tg_accounts.id написана текстом: в returning drizzle пишет колонку без имени таблицы, и `id` неоднозначен.
// Первое сообщение — наше исходящее, перед которым человек нам в этом диалоге не писал (и повторное без ответа тоже).
const coldToday = sql<number>`(
  select count(*)::int from ${messages} m join ${conversations} c on c.id = m.conversation_id
  where c.account_id = tg_accounts.id and m.direction = 'out' and m.status in ('sent', 'queued', 'sending')
    and m.created_at > now() - interval '24 hours'
    and not exists (select 1 from ${messages} i where i.conversation_id = m.conversation_id and i.direction = 'in' and i.created_at < m.created_at)
)`;
const accountFields = {
  id: tgAccounts.id, label: tgAccounts.label, phone: tgAccounts.phone, status: tgAccounts.status,
  last_error: tgAccounts.last_error, daily_limit: tgAccounts.daily_limit, cold_today: coldToday, cold_paused_until: tgAccounts.cold_paused_until, created_at: tgAccounts.created_at,
};

/**
 * Лимит в коде, а не в тексте роли: человек нам ещё не писал — первых сообщений с аккаунта за сутки не больше
 * `daily_limit`, и ни одного, пока аккаунт на паузе после PEER_FLOOD. Ответ тому, кто написал сам, уходит всегда.
 */
async function checkDailyLimit(db: Db, conversationId: string, accountId: string): Promise<void> {
  const [replied] = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.conversation_id, conversationId), eq(messages.direction, 'in'))).limit(1);
  if (replied) return;
  // ponytail: проверка и запись не под блокировкой — два одновременных «отправить» могут превысить лимит на одно.
  const [account] = await db.select({ limit: tgAccounts.daily_limit, cold: coldToday, paused: tgAccounts.cold_paused_until }).from(tgAccounts).where(eq(tgAccounts.id, accountId));
  // Telegram ограничил аккаунт (PEER_FLOOD): первое сообщение всё равно не дойдёт, а попытка продлит ограничение.
  if (account?.paused && account.paused > new Date()) throw new AppError('account_limited', 409);
  if (account && account.cold >= account.limit) throw new AppError('daily_limit', 409);
}
export const listAccounts = (db: Db): Promise<TgAccount[]> => db.select(accountFields).from(tgAccounts).orderBy(asc(tgAccounts.created_at));

/** Новый аккаунт: сборщик увидит строку и запросит у Telegram код на этот номер. */
export const createAccount = (db: Db, ctx: Ctx, input: AccountCreateInput): Promise<TgAccount> =>
  audited(db, ctx, { action: 'admin_accounts_create', entity: 'account', id: (a) => a.id, input }, async (db) => {
    const [account] = await db.insert(tgAccounts).values(input).onConflictDoNothing().returning(accountFields);
    if (!account) throw new AppError('phone_taken', 409);
    return account;
  });

export const updateAccount = (db: Db, ctx: Ctx, id: string, input: AccountUpdateInput): Promise<TgAccount> =>
  audited(db, ctx, { action: 'admin_accounts_update', entity: 'account', id, input }, async (db) => {
    const [account] = Object.keys(input).length
      ? await db.update(tgAccounts).set(input).where(eq(tgAccounts.id, id)).returning(accountFields)
      : await db.select(accountFields).from(tgAccounts).where(eq(tgAccounts.id, id));
    if (!account) throw new AppError('not_found', 404);
    return account;
  });

/** Тот же формат, что у сборщика (apps/collector/src/sender.mjs, seal/unseal): AES-256-GCM, iv.tag.body в base64. */
function seal(key: string, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

/**
 * Шаг входа: код или пароль, зашифрованные ключом сборщика. Сборщик заберёт значение, выполнит шаг и сотрёт его. В журнал — без секрета; не
 * отменяется: шаг входа уже ушёл в Telegram.
 */
export const submitAccountLogin = (db: Db, ctx: Ctx, id: string, secret: string) =>
  audited(db, ctx, { action: 'admin_accounts_login', entity: 'account', id, input: {}, undoable: false }, async (db) => {
    const [account] = await db.select(accountFields).from(tgAccounts).where(eq(tgAccounts.id, id));
    if (!account) throw new AppError('not_found', 404);
    if (account.status !== 'login_code' && account.status !== 'login_password') throw new AppError('not_expected', 409);
    // Без ключа код и пароль двухэтапной проверки легли бы в базу открытым текстом — лучше отказать.
    if (!settings.accountsKey) throw new AppError('accounts_key_missing', 409);
    await db.update(tgAccounts).set({ login: { sealed: seal(settings.accountsKey, secret) }, last_error: null }).where(eq(tgAccounts.id, id));
  });

/**
 * Удаляет аккаунт вместе с сессией. Его диалоги остаются в истории, но писать в них будет не с чего. Не отменяется:
 * сессии в журнале нет, вернуть аккаунт можно только новым входом.
 */
export const deleteAccount = (db: Db, ctx: Ctx, id: string) =>
  audited(db, ctx, { action: 'admin_accounts_delete', entity: 'account', id, undoable: false }, async (db) => {
    const gone = await db.delete(tgAccounts).where(eq(tgAccounts.id, id)).returning({ id: tgAccounts.id });
    if (!gone.length) throw new AppError('not_found', 404);
  });

export const inboxThread = (db: Db, id: string): Promise<Message[]> =>
  db.select().from(messages).where(eq(messages.conversation_id, id)).orderBy(asc(messages.created_at)).limit(500);

export async function conversationById(db: Db, id: string): Promise<Conversation> {
  const [conversation] = await db.select().from(conversations).where(eq(conversations.id, id));
  if (!conversation) throw new AppError('not_found', 404);
  return conversation;
}

/**
 * Мы пишем человеку сами: сообщение уходит через бота, а диалог переходит к нам — бот в нём замолкает.
 * Автор — `admin:<id пользователя>` из админки или `agent`, когда пишет агент через MCP. Не отменяется: ушло в Telegram.
 * С файлом (`media`, его вернула загрузка) голосовое уходит голосовым, видео — видео, фото — фото, текст становится подписью.
 * Наше голосовое тоже расшифровываем: роли читают переписку текстом и должны знать, что мы сказали.
 */
export const inboxSend = (db: Db, ctx: Ctx, id: string, input: InboxSendInput) =>
  audited(db, ctx, { action: 'admin_messages_send', entity: 'conversation', id, input, undoable: false }, async (db) => {
    // MCP проверяет вход по полям схемы, без её общих правил: повторяем их здесь.
    const { text, media: [file] = [] } = InboxSendInput.parse(input);
    const author = ctx.via === 'admin' ? `admin:${ctx.actor.id}` : 'agent';
    const conversation = await conversationById(db, id);
    // Адрес только из нашего бакета: иначе сборщик или Telegram пошли бы за файлом куда скажут.
    if (file && !fromOurBucket(file.url)) throw new AppError('bad_media_url', 400);
    const media = file ? await transcribeMedia([file]) : undefined;
    if (conversation.channel === 'account') {
      // С аккаунта отправляет сборщик: кладём сообщение в очередь, он заберёт его в течение нескольких секунд.
      const account_id = await sendingAccount(db, conversation, input.account_id);
      await db.insert(messages).values({ conversation_id: id, direction: 'out', author, text, status: 'queued', meta: { account_id, ...(media ? { media } : {}) } });
      await db.update(conversations).set({ mode: 'human', attention: null, last_message_at: dbNow }).where(eq(conversations.id, id));
      return;
    }
    const chat_id = conversation.peer_id;
    const caption = text ? { caption: text } : {};
    const duration = file?.duration ? { duration: Math.round(file.duration) } : {};
    // Файл боту — загрузкой, а не ссылкой: по ссылке Telegram берёт только до 20 МБ (bucketFile).
    const blob = file && (await bucketFile(file.url, file.mime_type ?? mediaMime(file.type)));
    const result = !file || !blob
      ? await bot.send('sendMessage', { chat_id, text }, author)
      : file.type === 'photo'
        ? await bot.send('sendPhoto', { chat_id, photo: blob, ...caption }, author, { media })
      : file.type === 'voice'
        ? await bot.send('sendVoice', { chat_id, voice: blob, ...caption, ...duration }, author, { media })
        // supports_streaming — видео начинает играть, не дожидаясь загрузки целиком, как снятое в самом Telegram.
        : await bot.send('sendVideo', { chat_id, video: blob, ...caption, ...duration, ...(file.width && file.height ? { width: file.width, height: file.height } : {}), supports_streaming: true }, author, { media });
    await db.update(conversations).set({ mode: 'human', attention: null }).where(eq(conversations.id, id));
    // Сообщение уже в ленте с пометкой «не доставлено» (его пишет bot.log мимо этой транзакции); ошибка — чтобы
    // админка сказала об этом сразу.
    if (!result.ok) throw new AppError('not_delivered', 409);
  });

/**
 * Файл, который мы сейчас отправим в диалог: кладём в бакет и возвращаем вложение для `inboxSend` (media.ts).
 * Только REST: файл приходит из браузера телом запроса, через модель он не идёт (docs/agents/api.md).
 */
export const inboxMediaUpload = async (db: Db, id: string, input: MediaUploadInput, data: Buffer, mime: string): Promise<OutgoingMedia> =>
  uploadOutgoingMedia(await conversationById(db, id), input, data, mime);

/** Режим, «готово» и скрытие диалога. Скрытый больше не ждёт нас: отвечать ему мы не собираемся. */
export const inboxUpdate = (db: Db, ctx: Ctx, id: string, input: ConversationUpdateInput): Promise<Conversation> =>
  audited(db, ctx, { action: 'admin_conversations_update', entity: 'conversation', id, input }, async (db) => {
    const current = await conversationById(db, id);
    const { is_hidden, ...rest } = input;
    const hide = is_hidden === undefined ? {} : is_hidden ? { hidden_at: dbNow, attention: null } : { hidden_at: null };
    const values = { ...rest, ...hide };
    if (!Object.keys(values).length) return current;
    const [conversation] = await db.update(conversations).set(values).where(eq(conversations.id, id)).returning();
    return conversation!;
  });
