// Тесты на настоящем Postgres (нужен `pnpm db:up`). Работают в отдельной базе yaswami_test_<checkout>, рабочую не трогают.
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import { and, asc, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type { AdminHostFeedback, AdminShelf, Showcase, AdminTopic, TopicCandidate, TopicItem, AdminHostListItem, AdminHostView, AdminAction, AdminActionList, AdminCollectedEvent, CollectedUpdateStatusResult, AdminGuest, AdminOverview, AdminSource, City, CollectedEventItem, Contact, Conversation, EventView, Host, HostItem, HostSearch, HostSearchList, HostSearchMatchList, HostListItem, InboxFeed, Me, Message, Practice, PracticeSignup, PracticeSubmission, AdminProduct, AdminProductList, ProductSubmission, ProductItem, ProductList, SearchEntry, SearchResult, SourceSearch, TgAccount } from '@yaswami/core';
import { createApp } from './app.ts';
import { DRAFT_PLACEHOLDER, handleUpdate, REPLIES, resetBotLimits, welcomePhotoUrl } from './bot.ts';
import { collectedSlug, MEDIA_MAX_BYTES, collectedWhen, messageWithMedia, externalEventColumns, isoInZone, sseEvents, TOPIC_GUIDES } from '@yaswami/core';
import { bot } from './telegram.ts';
import type { Blast, BlastList, BlastRecipients, CollectedEvent, CollectedMedia, OutgoingMedia } from '@yaswami/core';
import { issueToken, signInWith, telegramIdOf, userIdByTelegram, verifyInitData } from './auth.ts';
import type { Db } from './db/client.ts';
import { createDb } from './db/client.ts';
import { adminActions, blasts, collectorCursors, contacts, conversations, guests, hostSearches, hostSearchMatches, hosts, messages, photos, practices as practicesTable, practiceSignups, products, shelves, sources, sourceSearches, ticketTypes, topics as topicsTable, users, userActivity, visits, tgAccounts } from './db/schema.ts';
import { afterCommit, audited } from './audit.ts';
import { AppError, updateEvent } from './services.ts';
import { hostUrl, notify } from './notifications.ts';
import { moveCoversToBucket, saveUserPhoto } from './photos.ts';
import { bucket, setBucket } from './bucket.ts';
import { listCollectedForAdmin, requestNextCover, requestNextVideo } from './services.ts';
import { settings } from './settings.ts';
import { digestFeedback, requestFeedback } from './feedback.ts';
import { digestPracticeFeedback, requestPracticeFeedback } from './practice-feedback.ts';
import { digestTopics } from './subscriptions.ts';
import { refreshTopics, requestNextTopicIcon } from './topics.ts';
import { eventFeedback, events as eventsTable, practiceFeedback } from './db/schema.ts';

/**
 * Событие из анонса в форме, которой его знает сборщик (`event` — что извлёк ИИ, `status` — решение команды об афише),
 * → строка `events` с `platform: external` (ADR-0014). Так же пишет сборщик (store.mjs, upsert).
 */
interface CollectedSeed {
  external_id: string; channel: string; city_id?: string; announcement: { url: string; text?: string; media?: CollectedMedia[] }; event: CollectedEvent;
  starts_at?: Date; ends_at?: Date | null; status?: 'pending' | 'approved' | 'published' | 'rejected'; telegram_username?: string | null; signup_url?: string;
  views?: number | null; reactions?: number | null; video_url?: string | null; video_at?: Date | null; video_tries?: number; cover_checked_at?: Date | null;
  published_at?: Date | null; created_at?: Date; updated_at?: Date;
}
const collectedValues = ({ external_id, channel, city_id = 'danang', announcement, event, starts_at, ends_at, status = 'pending', telegram_username, signup_url: _, ...rest }: CollectedSeed) => {
  const columns = externalEventColumns(event);
  return {
    id: collectedSlug(external_id), external_id, channel, city_id, announcement, kind: 'o' as const, status: 'published' as const, platform: 'external' as const,
    visibility: 'public' as const, showcase_status: status, timezone: sql<string>`(select timezone from cities where id = ${city_id})`,
    ...columns, start_at: starts_at ?? columns.start_at, end_at: ends_at === undefined ? columns.end_at : ends_at,
    ...(telegram_username === undefined ? {} : { telegram_username }), ...rest,
    // Host по контакту, как в store.mjs.
    host_id: sql<string | null>`(select id from hosts where username = lower(${telegram_username === undefined ? columns.telegram_username : telegram_username}) order by telegram_id is null, created_at limit 1)`,
  };
};
/** Host, как его пишет сборщик (store.mjs): тот же Telegram id — та же строка; события с его контактом без страницы встают на неё. */
async function addHost(values: typeof hosts.$inferInsert) {
  const rows = await db.insert(hosts).values(values).onConflictDoUpdate({ target: hosts.telegram_id, set: values }).returning();
  await db.update(eventsTable).set({ host_id: rows[0]!.id }).where(and(isNull(eventsTable.host_id), sql`lower(${eventsTable.telegram_username}) = ${rows[0]!.username}`));
  return rows;
}
const insertCollected = (rows: CollectedSeed | CollectedSeed[]) => db.insert(eventsTable).values([rows].flat().map(collectedValues));

import sharp from 'sharp';
import { transcriber } from './media.ts';
import type { SupportTurn } from './support.ts';
import { curator, host, hunter, illustrator, issueTicket, librarian, parseIllustration, parseSupportReply, support, verifyTicket } from './support.ts';
import { recordHostLead, recordLead, resetAlerts } from './inbox.ts';
import { requestCuration } from './curator.ts';
import { requestLibrarian } from './librarian.ts';
import { eventPage, feedPage, inject, sitemap } from './pages.ts';
import { forgetKeys, ISSUER, safeReturn, verifyIdToken } from './web-login.ts';

const BOT_TOKEN = '123456:test-token';
const url = new URL(process.env.DATABASE_URL ?? 'postgres://yaswami:yaswami@localhost:5432/yaswami');
let db: Db;
let app: ReturnType<typeof createApp>;

// Postgres на машине один на все git worktree, а тесты чистят и наполняют свою базу: у каждого checkout она своя,
// иначе две сессии, запустившие тесты одновременно, ломают друг другу данные. Имя — по пути checkout (корень репозитория
// от этого файла), так что оно не зависит от того, откуда запущены тесты.
// ponytail: базы удалённых worktree остаются на сервере; мешать они не мешают, чистить — `drop database` руками.
const TEST_DB = `yaswami_test_${createHash('sha256').update(new URL('../../..', import.meta.url).pathname).digest('hex').slice(0, 8)}`;

before(async () => {
  const admin = postgres(url.href, { max: 1 });
  const [found] = await admin`select 1 from pg_database where datname = ${TEST_DB}`;
  if (!found) await admin`create database ${admin(TEST_DB)}`;
  await admin.end();
  url.pathname = `/${TEST_DB}`;
  db = createDb(url.href);
  await migrate(db, { migrationsFolder: new URL('../drizzle', import.meta.url).pathname });
  await db.execute(sql`truncate users, admin_actions, events, hosts, products, tg_accounts, conversations, shelves cascade`);
  // Города из прошлого запуска: Дананг создан миграцией, остальное добавляют тесты.
  await db.execute(sql`delete from sources where city_id <> 'danang'`);
  await db.execute(sql`delete from cities where id <> 'danang'`);
  // Темы из прошлого запуска: первые создала миграция, остальное добавляют тесты.
  await db.execute(sql`delete from topics where origin <> 'built_in'`);
  app = createApp({ db, botToken: BOT_TOKEN });
});
after(() => db.$client.end());

// Всё, что бот «отправил» за тест. Настоящих запросов к Telegram нет.
const sent: [method: string, body: any][] = [];
let lastMessageId = 5000;
bot.call = async (method, body) => (sent.push([method, body]), { ok: true, result: { message_id: ++lastMessageId } });
Object.assign(bot.pace, { globalMs: 0, chatMs: 0 });
// В тестах создание событий открыто всем, как было до возможностей; сам запрет проверяет тест «возможность event_create».
settings.featuresOn = ['event_create'];
// Карточки уведомлений тесты читают из состояния виджета (public_data); путь без виджетов — в notifications.test.ts.
settings.botWidgets = true;
// Лимит запросов в минуту тестам мешал бы: один «пользователь» делает их сотни. Сам лимит проверяет тест «безопасность».
settings.requestsPerMinute = Infinity;
// Адрес тестового бакета (setBucket ниже): расшифровка качает вложения только оттуда.
process.env.MEDIA_PUBLIC_URL = 'https://media.test';
Object.assign(settings, { ipRequestsPerMinute: Infinity, ipCostlyPerMinute: Infinity, botInboundPerMinute: Infinity, botMediaPerDay: Infinity });
// Каждый тест начинает с чистых счётчиков: оповещение о диалоге и ключи подписи не переходят из теста в тест.
beforeEach(() => { resetAlerts(); forgetKeys(); resetBotLimits(); });
// Ключ шифрования шагов входа в наши аккаунты Telegram: без него API код и пароль не принимает.
settings.accountsKey = 'ab'.repeat(32);

function initData(id: number, first_name: string, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), user: JSON.stringify({ id, first_name, username: `u${id}` }) });
  const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}
const tma = (id: number, name: string) => `tma ${initData(id, name)}`;
/** Пользователь, вошедший через этот Telegram. users.id — не Telegram id (ADR-0008): тесты не должны их путать. */
const uid = async (telegramId: number) => (await userIdByTelegram(db, telegramId))!;

type NewPractice = Pick<typeof practicesTable.$inferInsert, 'title' | 'topic' | 'description' | 'price' | 'status'> & Partial<Pick<typeof practicesTable.$inferInsert, 'category'>>;
/** Профили организаторов вместе с их Practice (у кого они есть) — по порядку списка. */
async function insertHosts(list: (typeof hosts.$inferInsert & { practices?: NewPractice[] })[]) {
  for (const { practices: offered = [], ...host } of list) {
    const [row] = await addHost(host);
    if (offered.length) await db.insert(practicesTable).values(offered.map((p, position) => ({ ...p, host_id: row!.id, position })));
  }
}
const call = (auth: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const newEvent = async (auth: string, extra: object = {}) => {
  const res = await call(auth, 'POST', '/events', { kind: 's', name: 'Футбол 5×5', start_at: '2026-11-20T19:00:00+04:00', timezone: 'Asia/Tbilisi', ...extra });
  assert.equal(res.status, 201);
  return (await res.json()) as EventView;
};

test('initData: чужая подпись и устаревшие данные не проходят', async () => {
  assert.equal(verifyInitData(initData(1, 'Миша'), BOT_TOKEN)?.id, 1);
  assert.equal(verifyInitData(initData(1, 'Миша'), 'other:token'), null);
  assert.equal(verifyInitData(initData(1, 'Миша', 1), BOT_TOKEN), null);
  assert.equal(verifyInitData(initData(1, 'Миша').replace('%D0%9C', '%D0%9D'), BOT_TOKEN), null);
  assert.equal((await call('tma garbage', 'GET', '/events')).status, 401);
  assert.equal((await app.request('/events')).status, 401);

  // Без токена бота вход через Telegram закрыт — даже для подписи, сделанной пустым ключом.
  const noBot = createApp({ db, botToken: '' });
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 1, first_name: 'x' }) });
  const secret = createHmac('sha256', 'WebAppData').update('').digest();
  params.set('hash', createHmac('sha256', secret).update([...params].map(([k, v]) => `${k}=${v}`).sort().join('\n')).digest('hex'));
  assert.equal((await noBot.request('/events', { headers: { authorization: `tma ${params}` } })).status, 401);
});

test('случайный id совпал с занятым — вход берёт другой', async () => {
  const taken = (await signInWith(db, 'apple', 'taken')).id;
  // Первый id из default — занятый, следующие — обычные случайные.
  await db.execute(sql.raw(`create temporary sequence pick; alter table users alter column id set default case when nextval('pick') = 1 then ${taken} else 100000 + ('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 13))::bit(52)::bigint % 900000 end`));
  try {
    const user = await signInWith(db, 'apple', 'fresh');
    assert.notEqual(user.id, taken);
    assert.equal((await signInWith(db, 'apple', 'fresh')).id, user.id);
  } finally {
    await db.execute(sql.raw(`alter table users alter column id set default 100000 + ('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 13))::bit(52)::bigint % 900000; drop sequence pick`));
  }
});

test('событие создаётся с типом билета по умолчанию; гость записывается, виден только по имени', async () => {
  const host = tma(1, 'Миша');
  const created = await newEvent(host);
  assert.equal(created.ticket_types.length, 1);
  assert.equal(created.host.first_name, 'Миша');
  assert.equal(created.host.id, null); // страница Host у Миши пустая — в каталоге её нет, открывать нечего
  assert.equal(created.event.start_at, '2026-11-20T15:00:00.000Z');

  // Событие встало на страницу Host Миши (ADR-0016); появились услуги — у события ссылка на неё.
  const [profile] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.user_id, await uid(1)));
  await db.insert(practicesTable).values({ host_id: profile!.id, title: 'Йога', topic: 'йога', description: '', price: null, status: 'published', position: 0 });
  const linked = await (await call(host, 'GET', `/events/${created.event.id}`)).json();
  assert.equal(linked.host.id, profile!.id);
  await db.delete(hosts).where(eq(hosts.id, profile!.id));

  const res = await call(tma(2, 'Дато'), 'POST', `/events/${created.event.id}/rsvp`, { approval_status: 'approved' });
  assert.equal(res.status, 200);
  const view = (await res.json()) as EventView;
  assert.deepEqual(view.guest_counts, { approved: 1, maybe: 0, declined: 0 });
  assert.equal(view.event.rev, 1);
  assert.deepEqual(view.guests, [
    { user_first_name: 'Дато', user_photo_url: null, approval_status: 'approved', event_ticket_type_id: created.ticket_types[0]!.id, plus_ones: 0, is_me: true },
  ]);
  assert.equal(view.is_host, false);

  const list = (await (await call(tma(2, 'Дато'), 'GET', '/events')).json()) as { my_approval_status: string; is_host: boolean }[];
  assert.deepEqual(list.map((e) => [e.my_approval_status, e.is_host]), [['approved', false]]);
});

/** Ждать, пока условие станет верным: для того, что API делает после ответа (afterCommit). Не дождались за `ms` — падаем. */
async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > end) throw new Error('не дождались');
  }
}

test('обложка на заказ организатора: по фото из переписки и пожеланию, перерисовать, готовую бот присылает в чат', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const draw = illustrator.ask;
  const tasks: string[] = [];
  // Роль отвечает, только когда тест откроет ворота: так «пока рисуется» длится сколько нужно, а не сколько повезёт.
  let open!: () => void;
  const gate = () => new Promise<void>((resolve) => (open = resolve));
  let waiting = gate();
  settings.illustratorUrl = 'http://illustrator.test';
  illustrator.ask = async (t) => (tasks.push(t), await waiting, { cover_url: `data:image/png;base64,${png}`, video_url: null, keep: false });
  const photo = 'https://media.test/inbox/bot/4/a.jpg';
  const wishOf = (task: string) => JSON.parse(task.slice(task.indexOf('\n') + 1));
  try {
    const host = tma(4, 'Антон');
    const viewOf = async (id: string) => (await (await call(host, 'GET', `/events/${id}`)).json()) as EventView;
    // Новое событие с фото из переписки: роль рисует по нему, «оставить как есть» ей нельзя.
    sent.length = 0;
    const created = await newEvent(host, { cover: { photo_url: photo } });
    assert.deepEqual([created.cover_pending, created.cover_error], [true, undefined]);
    open();
    await until(() => sent.some(([m]) => m === 'sendPhoto'));
    assert.match(tasks[0]!, /^Организатор сам заказал обложку/);
    assert.deepEqual([wishOf(tasks[0]!).photo_url, wishOf(tasks[0]!).wish], [photo, null]);
    const view = await viewOf(created.event.id);
    assert.match(view.cover_url ?? '', /\/api\/photos\//);
    // Готовая обложка — организатору в чат, в его Telegram, а не по users.id.
    const [, body] = sent.find(([m]) => m === 'sendPhoto')!;
    assert.deepEqual([body.chat_id, body.photo], [4, view.cover_url]);
    assert.match(body.caption, /Обложка для «.+» готова/);
    await until(async () => !(await viewOf(created.event.id)).cover_pending);

    // Перерисовать по пожеланию: старая обложка видна, пока рисуется новая.
    waiting = gate();
    const redo = await call(host, 'PATCH', `/events/${created.event.id}`, { cover: { prompt: 'саксофон в синем свете' } });
    assert.equal(redo.status, 200);
    const pending = (await redo.json()) as EventView;
    assert.deepEqual([pending.cover_pending, pending.cover_url], [true, view.cover_url]);
    // Пока рисуется, второй заказ — отказ.
    assert.equal((await call(host, 'PATCH', `/events/${created.event.id}`, { cover: {} })).status, 409);
    open();
    await until(async () => !(await viewOf(created.event.id)).cover_pending);
    assert.equal(wishOf(tasks[1]!).wish, 'саксофон в синем свете');

    // Два заказа одновременно: проходит один, второй — cover_pending.
    waiting = gate();
    const both = await Promise.all([1, 2].map(() => call(host, 'PATCH', `/events/${created.event.id}`, { cover: {} })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    open();
    await until(async () => !(await viewOf(created.event.id)).cover_pending);
    // Не записалось событие (конец раньше начала) — место под обложку освобождается, следующий заказ проходит.
    const broken = await call(host, 'PATCH', `/events/${created.event.id}`, { cover: {}, end_at: '2020-01-01T00:00:00+07:00' });
    assert.equal(broken.status, 400);
    assert.equal((await viewOf(created.event.id)).cover_pending, false);

    // Фото не из переписки — отказ: иллюстратор не должен качать что угодно по ссылке.
    const bad = await call(host, 'PATCH', `/events/${created.event.id}`, { cover: { photo_url: 'https://evil.test/x.jpg' } });
    assert.deepEqual([bad.status, ((await bad.json()) as { error: string }).error], [400, 'bad_photo_url']);
    // А при создании такой заказ событие не роняет: оно создано, причина — в cover_error, обложка рисуется по описанию.
    const kept = await newEvent(host, { cover: { photo_url: 'https://evil.test/x.jpg' } });
    assert.deepEqual([typeof kept.event.id, kept.cover_error, kept.cover_pending], ['string', 'bad_photo_url', true]);
    open();
    await until(async () => !(await viewOf(kept.event.id)).cover_pending);
    assert.match(tasks.at(-1)!, /^Сделай только обложку/, 'без заказа — обычная обложка, организатору её не присылают');
    // Иллюстратор выключен — событие тоже создаётся.
    settings.illustratorUrl = '';
    const off = await newEvent(host, { cover: { prompt: 'синий' } });
    assert.deepEqual([off.cover_error, off.cover_pending], ['illustrator_off', false]);
    settings.illustratorUrl = 'http://illustrator.test';
    // Чужое событие — отказ.
    assert.equal((await call(tma(5, 'Чужой'), 'PATCH', `/events/${created.event.id}`, { cover: {} })).status, 403);
    // Команда обложку организатору не заказывает: в её правке поля нет — оно отбрасывается, ничего не рисуется.
    const admins = settings.adminIds;
    settings.adminIds = [70];
    const byTeam = await call(tma(70, 'Админ'), 'PATCH', `/admin/events/${created.event.id}`, { cover: {} });
    settings.adminIds = admins;
    assert.deepEqual([byTeam.status, ((await byTeam.json()) as EventView).cover_pending], [200, false]);

    // Роль поддержки заказывает обложку за собеседника тем же полем.
    settings.supportKey = 'support-key-for-tests';
    waiting = gate();
    const ticket = issueTicket(await uid(4));
    const res = await call(`Bearer ${await issueToken(db, await uid(4), { scope: 'support' })}`, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'person_events_update', arguments: { ticket, event_id: created.event.id, cover: { photo_url: photo, prompt: 'ярче' } } } });
    const out = JSON.parse(((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text);
    assert.equal(out.cover_pending, true);
    open();
    await until(async () => !(await viewOf(created.event.id)).cover_pending);
    assert.equal(wishOf(tasks.at(-1)!).wish, 'ярче');
  } finally {
    open?.();
    illustrator.ask = draw;
    settings.illustratorUrl = '';
    settings.supportKey = '';
  }
});

test('обложка события: без своей рисует иллюстратор, картинка из ответа роли сохраняется у события', async () => {
  // PNG 1×1: так Hermes отдаёт нарисованное ChatGPT — data URL вместо MEDIA:<путь>.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  assert.equal(parseIllustration(`cover: ![image](data:image/png;base64,${png})`).cover_url, `data:image/png;base64,${png}`);

  const draw = illustrator.ask;
  let task = '';
  let drawn!: () => void;
  const done = new Promise<void>((resolve) => (drawn = resolve));
  settings.illustratorUrl = 'http://illustrator.test';
  illustrator.ask = async (t) => ((task = t), setTimeout(drawn, 50), { cover_url: `data:image/png;base64,${png}`, video_url: null, keep: false });
  try {
    const host = tma(3, 'Лена');
    const created = await newEvent(host);
    assert.deepEqual([created.cover_url, created.cover_pending], [null, true], 'событие создаётся сразу, обложка рисуется');
    await done;
    assert.match(task, /^Сделай только обложку/);
    const view = (await (await call(host, 'GET', `/events/${created.event.id}`)).json()) as EventView;
    assert.match(view.cover_url ?? '', /\/api\/photos\//);
    assert.equal(view.cover_pending, false);
    const img = await app.request(new URL(view.cover_url!).pathname.replace(/^\/api/, ''));
    assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/jpeg'], 'картинка отдаётся, PNG перекодирован в JPEG');
  } finally {
    illustrator.ask = draw;
    settings.illustratorUrl = '';
  }
});

test('билеты задаются при создании: цена — свободный текст, имя по умолчанию, порядок сохраняется', async () => {
  const host = tma(1, 'Миша');
  const one = await newEvent(host, { ticket_types: [{ price_text: 'по донату' }] });
  assert.deepEqual(one.ticket_types.map((t) => [t.name, t.price_text]), [['Стандартный', 'по донату']]);
  const many = await newEvent(host, { ticket_types: [{ name: 'Early bird', price_text: '1000 ₽' }, { name: 'Обычный', price_text: '1500 ₽' }] });
  assert.deepEqual(many.ticket_types.map((t) => [t.name, t.price_text, t.position]), [['Early bird', '1000 ₽', 0], ['Обычный', '1500 ₽', 1]]);
});

test('«О событии»: у нового пусто, организатор дописывает, чужой не может', async () => {
  const host = tma(1, 'Миша');
  const { event } = await newEvent(host);
  assert.deepEqual([event.what_happens, event.for_whom, event.guide], [[], null, null]);
  const about = { topic: 'танцы', what_happens: ['Разминка', 'Танец в парах'], for_whom: 'Всем', beginner_friendly: true, takeaway: null, guide: { what: 'a', why: 'b', first: 'c', not_for: 'd' } };
  const res = await call(host, 'PATCH', `/events/${event.id}`, about);
  assert.equal(res.status, 200);
  const saved = ((await res.json()) as EventView).event;
  assert.deepEqual({ ...about, takeaway: saved.takeaway }, { ...about, takeaway: null });
  assert.deepEqual([saved.topic, saved.what_happens, saved.guide], [about.topic, about.what_happens, about.guide]);
  assert.equal((await call(tma(2, 'Дато'), 'PATCH', `/events/${event.id}`, about)).status, 403);
});

test('последнее место достаётся одному из восьми одновременных гостей', async () => {
  const { event } = await newEvent(tma(1, 'Миша'), { max_capacity: 1 });
  // Сначала вход (создаёт пользователей и прогревает соединения), чтобы ответы стартовали действительно одновременно.
  const ids = Array.from({ length: 8 }, (_, i) => 30 + i);
  await Promise.all(ids.map((id) => call(tma(id, `G${id}`), 'GET', '/events')));
  const results = await Promise.all(ids.map((id) => call(tma(id, `G${id}`), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved' })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, ...Array(7).fill(409)]);
  const full = results.find((r) => r.status === 409)!;
  assert.deepEqual(await full.json(), { error: 'full' });
});

test('менять событие и типы билетов может только организатор; черновик чужим не виден', async () => {
  const host = tma(1, 'Миша');
  const guest = tma(2, 'Дато');
  const { event, ticket_types } = await newEvent(host, { status: 'draft' });
  assert.equal((await call(guest, 'GET', `/events/${event.id}`)).status, 404);
  assert.equal((await call(host, 'PATCH', `/events/${event.id}`, { status: 'published' })).status, 200);
  assert.equal((await call(guest, 'PATCH', `/events/${event.id}`, { name: 'x' })).status, 403);
  assert.equal((await call(guest, 'POST', `/events/${event.id}/ticket-types`, { name: 'VIP' })).status, 403);
  assert.equal((await call(host, 'PATCH', `/events/${event.id}`, { name: '' })).status, 400);

  // последний тип не удалить; второй, пока его держит гость, — тоже
  const only = ticket_types[0]!.id;
  assert.deepEqual(await (await call(host, 'DELETE', `/ticket-types/${only}`)).json(), { error: 'ticket_type_last' });
  const vip = (await (await call(host, 'POST', `/events/${event.id}/ticket-types`, { name: 'VIP', max_capacity: 1 })).json()) as { id: string };
  assert.deepEqual(await (await call(guest, 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved' })).json(), { error: 'ticket_required' });
  assert.equal((await call(guest, 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved', event_ticket_type_id: vip.id })).status, 200);
  assert.deepEqual(await (await call(host, 'DELETE', `/ticket-types/${vip.id}`)).json(), { error: 'ticket_type_in_use' });
  assert.equal((await call(host, 'DELETE', `/ticket-types/${only}`)).status, 204);
});

test('токен: выпускается только из мини-приложения, отзывается, даёт доступ к REST', async () => {
  const issued = await call(tma(7, 'Ника'), 'POST', '/tokens');
  assert.equal(issued.status, 201);
  const bearer = `Bearer ${((await issued.json()) as { token: string }).token}`;
  assert.equal((await call(bearer, 'GET', '/events')).status, 200);
  assert.equal((await call(bearer, 'POST', '/tokens')).status, 403);
  assert.equal((await call(bearer, 'DELETE', '/tokens')).status, 204);
  assert.equal((await call(bearer, 'GET', '/events')).status, 401);
});

test('MCP: список инструментов, создание события и ошибка правил как ответ инструмента', async () => {
  await call(tma(8, 'Саша'), 'GET', '/events'); // первый вход создаёт пользователя
  const bearer = `Bearer ${await issueToken(db, await uid(8))}`;
  const rpc = async (method: string, params: object) => {
    const res = await call(bearer, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params });
    assert.equal(res.status, 200);
    return ((await res.json()) as { result: any }).result;
  };
  assert.equal((await call('Bearer ysw_nope', 'POST', '/mcp', {})).status, 401);

  const { tools } = await rpc('tools/list', {});
  assert.deepEqual(tools.map((t: { name: string }) => t.name).sort(), [
    'cities_list', 'collected_events_claim', 'collected_events_get', 'collected_events_list', 'collected_events_signup', 'contacts_list',
    'events_create', 'events_get', 'events_list', 'events_rsvp', 'events_ticket_types_create', 'events_ticket_types_delete',
    'events_ticket_types_update', 'events_update', 'host_searches_create', 'host_searches_delete', 'host_searches_list', 'host_searches_matches_list', 'host_searches_run', 'host_searches_update',
    'hosts_get', 'hosts_get_self', 'hosts_list', 'hosts_practices_signup', 'hosts_update_self', 'me_collected_list', 'practices_create', 'products_create', 'products_get', 'products_list', 'search', 'showcase_get', 'sources_add', 'topics_list', 'users_get_self', 'users_update_self',
  ]);
  const create = tools.find((t: { name: string }) => t.name === 'events_create');
  assert.deepEqual(create.inputSchema.required.sort(), ['kind', 'name', 'start_at', 'timezone']);

  const created = await rpc('tools/call', {
    name: 'events_create',
    // Дата — далеко впереди: прошедшее событие с гостем попало бы в запрос отзывов (тест «отзывы») в день после него.
    arguments: { kind: 'c', name: 'Кофе', start_at: '2030-12-01T10:00:00+04:00', timezone: 'Asia/Tbilisi', max_capacity: 1 },
  });
  const view = JSON.parse(created.content[0].text) as EventView;
  assert.equal(view.is_host, true);

  // событие, созданное через MCP, видно в REST
  await call(tma(9, 'Лёша'), 'POST', `/events/${view.event.id}/rsvp`, { approval_status: 'approved' });
  const full = await rpc('tools/call', { name: 'events_rsvp', arguments: { event_id: view.event.id, approval_status: 'approved' } });
  assert.equal(full.isError, true);
  assert.deepEqual(JSON.parse(full.content[0].text), { error: 'full' });

  const invalid = await rpc('tools/call', { name: 'events_create', arguments: { kind: 'zzz', name: 'x' } });
  assert.equal(invalid.isError, true);
});

test('собранные события: витрина без входа, запись — после входа, вход по cookie сайта', async () => {
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  const row = (external_id: string, starts_at: Date) => ({
    external_id, channel: 'danangevent', starts_at, signup_url: 'https://t.me/anna_yoga?text=hi', status: 'published' as const,
    announcement: { url: 'https://t.me/danangevent/1' },
    event: {
      title: 'Йога', description: 'Практика на пляже', starts_at: starts_at.toISOString(), ends_at: null, place: 'My Khe',
      address: null, price: '100k', tags: ['йога'], telegram_username: 'anna_yoga', whatsapp_phone: null, url: null,
    },
  });
  await insertCollected([
    row('telegram:danangevent/1#0', new Date(Date.now() + 86_400_000)),
    row('telegram:danangevent/2#0', new Date(Date.now() - 86_400_000)),
    // Началось час назад и идёт ещё два часа: гостю его уже не показываем — не успеть.
    { ...row('telegram:danangevent/4#0', new Date(Date.now() - 3600e3)), ends_at: new Date(Date.now() + 2 * 3600e3) },
    { ...row('telegram:danangevent/3#0', new Date(Date.now() + 2 * 86_400_000)), reactions: 12,
      announcement: { url: 'https://t.me/danangevent/3', media: [{ type: 'video' as const, url: 'https://media.x/telegram/danangevent/3.mp4' }] } },
  ]);

  // витрина: только ещё не начавшиеся, контакт организатора — только внутри ссылки записи
  const items = (await (await app.request('/collected-events')).json()) as CollectedEventItem[];
  // отклик на анонс наружу не отдаём: из него только пометка «Популярное»
  assert.deepEqual(items.map((i) => [i.id, i.popular, 'reactions' in i]), [['danangevent-1-0', false, false], ['danangevent-3-0', true, false]]);
  assert.equal(((await (await app.request('/collected-events/danangevent-3-0')).json()) as CollectedEventItem).popular, true);
  // фото и видео публикации — как их сохранил сборщик; у публикации без медиа — пустой список
  assert.deepEqual(items.map((i) => i.media), [[], [{ type: 'video', url: 'https://media.x/telegram/danangevent/3.mp4' }]]);
  // ссылка записи собирается заново: в сообщении организатору — страница события на Ясвами
  const link = new URL(items[0]!.signup_url);
  assert.equal(link.origin + link.pathname, 'https://t.me/anna_yoga');
  assert.match(link.searchParams.get('text')!, /«Йога».*Ясвами: http:\/\/localhost:\d+\/e\/danangevent-1-0$/);
  assert.equal('telegram_username' in items[0]!, false);
  // аватар организатора — и в списке, на обложку вместо нашего знака
  assert.equal(items[0]!.host_photo_url, 'https://t.me/i/userpic/320/anna_yoga.jpg');
  // сборщик сохранил аватар к нам в бакет — отдаём его, а не t.me: и в списке, и в поиске, и в карточке организатора
  const ava = 'https://media.x/people/77-abc.jpg';
  await addHost({ telegram_id: 77, username: 'anna_yoga', name: 'Анна', photo_url: ava });
  assert.equal(((await (await app.request('/collected-events')).json()) as CollectedEventItem[])[0]!.host_photo_url, ava);
  const found = ((await (await app.request(`/search?query=${encodeURIComponent('Йога')}`)).json()) as SearchResult).entries;
  assert.deepEqual(found.flatMap((e) => e.type === 'event' && e.event.id === 'danangevent-1-0' ? [e.event.host_photo_url] : []), [ava]);
  assert.equal(((await (await app.request('/collected-events/danangevent-1-0')).json()) as CollectedEventItem & { hosts: { photo_url: string }[] }).hosts[0]?.photo_url, ava);

  // Пост в свой канал карточкой: бот сохраняет сообщение для человека по его Telegram id. Свой текст и подпись кнопки,
  // на картинке аватар, даже когда есть фото сообщества; картинку Telegram не забрал — тот же пост текстом.
  const [anna] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.username, 'anna_yoga'));
  const post = { text: 'Моё расписание', button_text: 'Расписание' };
  assert.equal((await app.request(`/hosts/${anna!.id}/share`, { method: 'POST' })).status, 401);
  await db.update(hosts).set({ photos: [{ source: 'telegram:anna_yoga/1', url: 'https://media.x/channel.jpg' }] }).where(eq(hosts.id, anna!.id));
  const stub = bot.call;
  const realFetch = globalThis.fetch;
  // Картинку проверяем HEAD-запросом: наш бакет отдаёт JPEG, t.me на скрытый аватар — 404 и GIF.
  globalThis.fetch = async (input, init) => String(input).startsWith('https://media.x/') ? new Response(null, { headers: { 'content-type': 'image/jpeg' } })
    : String(input).startsWith('https://t.me/i/userpic/') ? new Response(null, { status: 404, headers: { 'content-type': 'image/gif' } }) : realFetch(input, init);
  try {
    bot.call = async (method, body: any) => (sent.push([method, body]), body.result.type === 'photo' ? { ok: false } : { ok: true, result: { id: 'prep2', expiration_date: 1 } });
    sent.length = 0;
    assert.deepEqual(await (await call(tma(20, 'Оля'), 'POST', `/hosts/${anna!.id}/share`, post)).json(), { id: 'prep2', expiration_date: 1 });
    assert.deepEqual(sent.map(([m, b]) => [m, b.user_id, b.result.type, b.result.photo_url ?? b.result.input_message_content.message_text, b.result.caption, b.result.reply_markup.inline_keyboard[0][0].text]),
      [['savePreparedInlineMessage', 20, 'photo', ava, 'Моё расписание', 'Расписание'], ['savePreparedInlineMessage', 20, 'article', 'Моё расписание', undefined, 'Расписание']]);
    // текст и кнопка обязательны, кнопка — не длиннее 64 символов (предел Telegram)
    assert.equal((await call(tma(20, 'Оля'), 'POST', `/hosts/${anna!.id}/share`, { text: 'x' })).status, 400);
    assert.equal((await call(tma(20, 'Оля'), 'POST', `/hosts/${anna!.id}/share`, { ...post, button_text: 'x'.repeat(65) })).status, 400);
    // аватара у нас нет, а t.me отвечает пустой картинкой — сразу текстом, без фото, которое Telegram не отправит
    await db.update(hosts).set({ photo_url: null }).where(eq(hosts.id, anna!.id));
    sent.length = 0;
    await call(tma(20, 'Оля'), 'POST', `/hosts/${anna!.id}/share`, post);
    assert.deepEqual(sent.map(([, b]) => b.result.type), ['article']);
    await db.update(hosts).set({ photo_url: ava }).where(eq(hosts.id, anna!.id));
    // бот не смог — 503: фронт делится ссылкой
    bot.call = async () => ({ ok: false, description: 'Bad Request' });
    assert.equal((await call(tma(20, 'Оля'), 'POST', `/hosts/${anna!.id}/share`, post)).status, 503);
  } finally {
    bot.call = stub;
    globalThis.fetch = realFetch;
  }

  // страница события открывается по id из адреса; прошедшее тоже, несуществующее — 404
  assert.equal(((await (await app.request('/collected-events/danangevent-2-0')).json()) as CollectedEventItem).source_url, 'https://t.me/danangevent/1');
  assert.equal((await app.request('/collected-events/danangevent-9-0')).status, 404);
  assert.equal((await app.request('/collected-events/garbage')).status, 404);

  // запись требует входа и не задваивается
  assert.equal((await app.request('/collected-events/danangevent-1-0/signup', { method: 'POST' })).status, 401);
  const guest = tma(20, 'Оля');
  assert.equal((await call(guest, 'POST', '/collected-events/danangevent-1-0/signup')).status, 200);
  assert.equal((await call(guest, 'POST', '/collected-events/danangevent-1-0/signup')).status, 200);
  assert.deepEqual(await (await call(guest, 'GET', '/me')).json(), { user: { id: await uid(20), first_name: 'Оля', username: 'u20' }, features: ['event_create'], collected_signups: ['danangevent-1-0'], claimable: [], host_id: null, subscribed_topics: null, city_id: null, muted_notifications: [] });

  // «Мои события»: куда записывался и куда только заходил
  assert.equal((await call(guest, 'POST', '/collected-events/danangevent-2-0/visit', {})).status, 204);
  const mine = (await (await call(guest, 'GET', '/me/collected')).json()) as { event: CollectedEventItem; signed_up: boolean }[];
  assert.deepEqual(mine.map((m) => [m.event.id, m.signed_up]).sort(), [['danangevent-1-0', true], ['danangevent-2-0', false]]);
  assert.deepEqual(await (await call(tma(21, 'Пусто'), 'GET', '/me/collected')).json(), []);

  // токен в cookie сайта входит так же, как в заголовке; после выхода он больше не действует
  const session = `ysw_session=${await issueToken(db, await uid(20))}`;
  assert.equal((await app.request('/me', { headers: { cookie: session } })).status, 200);
  assert.equal((await app.request('/auth/logout', { method: 'POST', headers: { cookie: session } })).status, 204);
  assert.equal((await app.request('/me', { headers: { cookie: session } })).status, 401);
});

test('страница без ника (ADR-0016): открывается, а «Связаться» и запись на услугу — только с ником', async () => {
  const [h] = await addHost({ username: null, name: 'Без ника', status: 'published' });
  const [practice] = await db.insert(practicesTable).values({ host_id: h!.id, title: 'Йога утром', topic: 'йога', description: '', price: null, status: 'published', position: 0 }).returning();
  const page = (await (await app.request(`/hosts/${h!.id}`)).json()) as HostItem;
  assert.deepEqual([page.username, page.contact_url, page.practices.map((p) => p.title)], [null, null, ['Йога утром']]);
  assert.equal((await call(tma(9801, 'Гость'), 'POST', `/hosts/${h!.id}/practices/signup`, { practice_id: practice!.id })).status, 404);
  await db.delete(hosts).where(eq(hosts.id, h!.id));
});

test('каталог организаторов: с событиями или Practice из наших тем, страница с событиями', async () => {
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  await db.delete(hosts);
  const starts_at = new Date(Date.now() + 86_400_000);
  const event = (title: string, topic: string, username: string) => ({
    title, description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [],
    telegram_username: username, whatsapp_phone: null, url: null, topic,
  });
  await insertCollected([
    { external_id: 'telegram:mafia/1#0', channel: 'mafia', status: 'published' as const, starts_at, signup_url: '', announcement: { url: 'https://t.me/mafia/1' }, event: event('Мафия', 'игры', 'club'), telegram_username: 'club' },
    { external_id: 'telegram:mafia/2#0', channel: 'mafia', status: 'pending' as const, starts_at, signup_url: '', announcement: { url: 'https://t.me/mafia/2' }, event: event('Скрытое', 'игры', 'club'), telegram_username: 'club' },
  ]);
  await insertHosts([
    { telegram_id: 40, username: 'club', name: 'Клуб мафии', summary: 'Играют по пятницам.' },
    { telegram_id: 41, username: 'dasha_yoga', name: 'Даша', summary: 'Ведёт йогу.', status: 'published' as const, practices: [
      { title: 'Утренняя йога', topic: 'йога', description: 'Группа у моря.', price: '150k', status: 'published' as const },
      { title: 'Ремонт телефонов', topic: 'другое', description: null, price: null, status: 'published' as const }, // не наша тема — не показываем
      // темы нет, но есть категория услуги — показываем (ADR-0012)
      { title: 'Маникюр', topic: 'другое', category: 'beauty' as const, description: null, price: '250k', status: 'published' as const },
    ] },
    { telegram_id: 42, username: 'nobody', name: 'Без всего' }, // ни событий, ни Practice — не в каталоге
    // мастер ждёт модерации: Practice есть, но в каталоге его нет, пока команда не одобрит
    { telegram_id: 43, username: 'new_master', name: 'Новый мастер', practices: [{ title: 'Массаж', topic: 'телесные практики', description: null, price: null, status: 'pending' as const }] },
  ]);

  const list = (await (await app.request('/hosts')).json()) as HostListItem[];
  assert.deepEqual(list.map((h) => [h.username, h.upcoming_count, h.topics, h.practices.map((p) => p.title)]), [
    ['club', 1, ['игры'], []],
    ['dasha_yoga', 0, ['йога'], ['Утренняя йога', 'Маникюр']],
  ]);
  assert.equal(list[1]!.contact_url, 'https://t.me/dasha_yoga');


  const club = (await (await app.request(`/hosts/${list[0]!.id}`)).json()) as HostItem;
  assert.deepEqual(club.events.map((e) => e.title), ['Мафия']); // неопубликованное не видно
  assert.equal((await app.request('/hosts/not-an-id')).status, 404);
  const [nobody] = await db.select().from(hosts).where(eq(hosts.username, 'nobody'));
  // в каталоге его нет, но своя страница есть: на неё ведут прошедшие события и его профиль в приложении
  const empty = (await (await app.request(`/hosts/${nobody!.id}`)).json()) as HostItem;
  assert.deepEqual([empty.username, empty.events, empty.practices, empty.upcoming_count], ['nobody', [], [], 0]);

  // запись на Practice: намерение записано, человек получает ссылку на чат мастера; повтор ничего не меняет
  const dasha = list[1]!;
  const yoga = dasha.practices[0]!;
  const signup = () => call(tma(90, 'Оля'), 'POST', `/hosts/${dasha.id}/practices/signup`, { practice_id: yoga.id });
  const { signup_url } = (await (await signup()).json()) as PracticeSignup;
  assert.match(signup_url, /^https:\/\/t\.me\/dasha_yoga\?text=/);
  assert.equal((await signup()).status, 200);
  assert.equal((await db.select().from(practiceSignups)).length, 1);
  const [repair] = await db.select().from(practicesTable).where(eq(practicesTable.title, 'Ремонт телефонов'));
  assert.equal((await call(tma(90, 'Оля'), 'POST', `/hosts/${dasha.id}/practices/signup`, { practice_id: repair!.id })).status, 404); // не наша тема
  assert.equal((await call(tma(90, 'Оля'), 'POST', `/hosts/${list[0]!.id}/practices/signup`, { practice_id: yoga.id })).status, 404); // услуга другого организатора
  assert.equal((await app.request(`/hosts/${dasha.id}/practices/signup`, { method: 'POST' })).status, 401);

  // модерация: одобренная Practice появляется в каталоге, отклонённая пропадает; отклонённый организатор пропадает даже с событиями
  const [master] = await db.select().from(hosts).where(eq(hosts.username, 'new_master'));
  const admins = settings.adminIds;
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  // команда правит список Practice целиком: с id — правка на месте (запись на неё остаётся даже после переименования),
  // без id — новая, чего в списке нет — удалено; заявки видны в списке админки по id
  // Разбор услуги команда тоже может поправить: формат, «для детей», цену числом.
  const fixed = [{ id: yoga.id, title: 'Йога на рассвете', topic: 'йога', description: 'Группа у моря.', price: '200k', status: 'published', category: 'sport', formats: ['group'], for_kids: false, price_amount: 200000, price_currency: 'VND' }];
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${dasha.id}`, { practices: fixed })).status, 200);
  assert.deepEqual(((await (await app.request(`/hosts/${dasha.id}`)).json()) as HostItem).practices, fixed);
  assert.equal((await db.select().from(practicesTable).where(eq(practicesTable.host_id, dasha.id))).length, 1, '«Ремонт телефонов» в список не вошёл — удалён');
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${dasha.id}`, { practices: [{ ...fixed[0], topic: 'нет такой' }] })).status, 400);
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${dasha.id}`, { practices: [{ ...fixed[0], formats: ['massage'] }] })).status, 400);
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${dasha.id}`, { practices: [{ ...fixed[0], price_currency: 'донги' }] })).status, 400);
  assert.deepEqual(await (await call(admin, 'PATCH', `/admin/hosts/${list[0]!.id}`, { practices: fixed })).json(), { error: 'practice_not_found' }); // чужой id
  const listed = (await (await call(admin, 'GET', '/admin/hosts')).json()) as AdminHostListItem[];
  assert.deepEqual(listed.find((h) => h.id === dasha.id)!.practice_signup_counts, { [yoga.id]: 1 });
  assert.deepEqual(((await (await call(admin, 'GET', `/admin/hosts/${dasha.id}`)).json()) as AdminHostView).practice_signups.map((r) => [r.id, r.practice_id, r.title]), [[await uid(90), yoga.id, 'Йога на рассвете']]);
  // решение по одной Practice — своей операцией: остальные Practice мастера она не трогает
  const [massage] = listed.find((h) => h.id === master!.id)!.practices;
  const decide = (status: string) => call(admin, 'PATCH', `/admin/practices/${massage!.id}`, { status });
  assert.equal((await call(admin, 'PATCH', '/admin/practices/not-an-id', { status: 'published' })).status, 404);
  assert.equal((await call(admin, 'PATCH', `/admin/practices/${massage!.id}`, {})).status, 200);
  // Новая услуга не разобрана (null); команда может разметить её сама — остальные поля остаются как были.
  assert.equal(massage!.formats, null);
  const marked = (await (await call(admin, 'PATCH', `/admin/practices/${massage!.id}`, { formats: ['personal'], for_kids: false })).json()) as Practice;
  assert.deepEqual([marked.formats, marked.for_kids, marked.title, marked.price_amount], [['personal'], false, 'Массаж', null]);
  const catalog = async () => ((await (await app.request('/hosts')).json()) as HostListItem[]).map((h) => h.username);
  assert.equal((await decide('published')).status, 200);
  assert.deepEqual(await catalog(), ['club', 'dasha_yoga', 'new_master']);
  assert.equal((await decide('rejected')).status, 200);
  assert.deepEqual(await catalog(), ['club', 'dasha_yoga']);
  assert.equal((await decide('published')).status, 200);
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${list[0]!.id}`, { status: 'rejected' })).status, 200);
  assert.deepEqual(((await (await app.request('/hosts')).json()) as HostListItem[]).map((h) => h.username), ['dasha_yoga', 'new_master']);
  assert.equal((await app.request(`/hosts/${list[0]!.id}`)).status, 404);
  // и в «Участниках» его события не показываем: ссылка вела бы на несуществующую страницу
  assert.deepEqual(((await (await app.request(`/collected-events/${club.events[0]!.id}`)).json()) as CollectedEventItem).hosts, []);
  settings.adminIds = admins;
});

test('подтверждение владельцем: предлагается по username, создаёт событие, второй раз и чужим — нельзя', async () => {
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  const starts_at = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'telegram:danangevent/5#0', channel: 'danangevent', status: 'published' as const, starts_at, signup_url: '',
    announcement: { url: 'https://t.me/danangevent/5' },
    event: {
      title: 'Бачата с нуля ' + 'очень '.repeat(20), description: 'Урок для начинающих', starts_at: starts_at.toISOString(), ends_at: null,
      place: 'Studio', address: 'An Thuong 4', price: '150k', tags: [], telegram_username: 'U30', whatsapp_phone: null, url: null,
    },
    telegram_username: 'u30', // сборщик хранит контакт в нижнем регистре; у пользователя из tma() username — u<id>
  });
  // профиль организатора собран сборщиком до его входа: привяжется к пользователю по Telegram id, когда тот войдёт
  await db.delete(hosts);
  await addHost({ telegram_id: 30, username: 'u30', name: 'Ксения', channel: 'ksenia_dance', summary: 'Преподаёт бачату.' });
  const listedHost = ((await (await app.request('/collected-events/danangevent-5-0')).json()) as CollectedEventItem).hosts![0]!;
  assert.equal(listedHost.confirmed, false);
  // организатор в «Участниках» ведёт на свою страницу
  assert.equal(((await (await app.request(`/hosts/${listedHost.id}`)).json()) as HostItem).name, 'Ксения');
  const owner = tma(30, 'Ксения');
  const stranger = tma(31, 'Олег');

  const mine = (await (await call(owner, 'GET', '/me')).json()) as Me;
  assert.deepEqual(mine.claimable.map((c) => c.id), ['danangevent-5-0']);
  assert.deepEqual(((await (await call(stranger, 'GET', '/me')).json()) as Me).claimable, []);
  assert.equal((await call(stranger, 'POST', '/collected-events/danangevent-5-0/claim')).status, 403);

  // Олег нажал «Записаться» и зашёл на событие до того, как у него появился хозяин.
  assert.equal((await call(stranger, 'POST', '/collected-events/danangevent-5-0/signup')).status, 200);
  await call(tma(32, 'Вера'), 'POST', '/collected-events/danangevent-5-0/visit', {});

  assert.deepEqual(((await (await call(owner, 'GET', '/me')).json()) as Me).claimable.map((c) => [c.id, c.signups_count]), [['danangevent-5-0', 1]], 'организатор видит, сколько человек уже хотят прийти');

  const res = await call(owner, 'POST', '/collected-events/danangevent-5-0/claim');
  assert.equal(res.status, 201);
  const view = (await res.json()) as EventView;
  assert.equal(view.is_host, true);
  // ADR-0014: копии нет — та же строка получила хозяина и запись в Ясвами, адрес и решение об афише прежние.
  assert.deepEqual(
    { id: view.event.id, platform: view.event.platform, visibility: view.event.visibility, showcase: view.event.showcase_status, user_id: view.event.user_id },
    { id: 'danangevent-5-0', platform: 'yaswami', visibility: 'public', showcase: 'published', user_id: await uid(30) },
  );
  assert.deepEqual(
    { status: view.event.status, timezone: view.event.timezone, place: view.event.place, address: view.event.geo_address_json, price: view.ticket_types[0]!.price_text },
    { status: 'published', timezone: 'Asia/Ho_Chi_Minh', place: 'Studio', address: { address: 'An Thuong 4' }, price: '150k' },
  );
  assert.equal((await db.select().from(eventsTable).where(eq(eventsTable.external_id, 'telegram:danangevent/5#0'))).length, 1);
  // Нажавший «Записаться» — гость, которого организатор ещё не подтвердил; он и заходившая — уже контакты организатора.
  assert.deepEqual(view.guests.map((g) => [g.user_first_name, g.approval_status]), [['Олег', 'pending_approval']]);
  const audience = (await (await call(owner, 'GET', '/contacts')).json()) as { entries: Contact[] };
  assert.deepEqual(audience.entries.map((c) => [c.first_name, c.event_pending_count]).sort(), [['Вера', 0], ['Олег', 1]]);
  // Организатор правит событие — афиша показывает его правку: строка одна.
  assert.equal((await call(owner, 'PATCH', '/events/danangevent-5-0', { name: 'Бачата с нуля' })).status, 200);
  assert.equal(((await (await app.request('/collected-events/danangevent-5-0')).json()) as CollectedEventItem).title, 'Бачата с нуля');
  // Гость отвечает «Пойду» — из «записался» он становится идущим.
  const going = (await (await call(stranger, 'POST', '/events/danangevent-5-0/rsvp', { approval_status: 'approved' })).json()) as EventView;
  assert.deepEqual([going.me!.approval_status, going.guest_counts.approved], ['approved', 1]);

  // витрина теперь ведёт на событие Ясвами, повторно подтвердить нельзя, предложение исчезло
  const item = (await (await app.request('/collected-events/danangevent-5-0')).json()) as CollectedEventItem;
  assert.deepEqual(item.hosts, [{ id: listedHost.id, name: 'Ксения', summary: 'Преподаёт бачату.', channel_url: 'https://t.me/ksenia_dance', instagram_handle: null, photo_url: 'https://t.me/i/userpic/320/u30.jpg', confirmed: true, photos: [] }]);
  assert.equal(item.claimed_event_id, view.event.id);
  assert.equal((await call(owner, 'POST', '/collected-events/danangevent-5-0/claim')).status, 409);
  assert.deepEqual(((await (await call(owner, 'GET', '/me')).json()) as Me).claimable, []);
  // подтвердивший — организатор: создание событий открыто ему лично, даже когда оно закрыто для всех
  settings.featuresOn = [];
  try {
    assert.deepEqual(((await (await call(owner, 'GET', '/me')).json()) as Me).features, ['event_create']);
    assert.deepEqual(((await (await call(stranger, 'GET', '/me')).json()) as Me).features, []);
    await newEvent(owner);
  } finally {
    settings.featuresOn = ['event_create'];
  }
});

test('возможность event_create: без неё события не создать ни в приложении, ни через бота; открывает команда', async () => {
  settings.adminIds = [70];
  settings.featuresOn = [];
  try {
    const user = tma(45, 'Гость');
    const admin = tma(70, 'Админ');
    const body = { kind: 's', name: 'Своё', start_at: '2026-11-20T19:00:00+04:00', timezone: 'Asia/Tbilisi' };
    const features = async () => ((await (await call(user, 'GET', '/me')).json()) as Me).features;

    const res = await call(user, 'POST', '/events', body);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'feature_off' });
    assert.deepEqual(await features(), []);

    // команда создаёт событие за человека — можно, возможность при этом ему не выдаётся
    assert.equal((await call(admin, 'POST', '/admin/events', { ...body, user_id: await uid(45) })).status, 201);
    assert.deepEqual(await features(), []);

    // команда открывает создание лично; повтор в списке схлопывается
    const updated = (await (await call(admin, 'PATCH', `/admin/users/${await uid(45)}`, { features: ['event_create', 'event_create'] })).json()) as { features: string[] };
    assert.deepEqual(updated.features, ['event_create']);
    assert.deepEqual(await features(), ['event_create']);
    await newEvent(user);
    assert.equal((await call(admin, 'PATCH', `/admin/users/${await uid(45)}`, { features: ['fly'] })).status, 400);
  } finally {
    settings.featuresOn = ['event_create'];
  }
});

test('лимит бесплатных событий: сверх него создать нельзя, подтверждённые тоже считаются', async () => {
  const host = tma(40, 'Лена');
  const limit = settings.freeEventsLimit;
  settings.freeEventsLimit = 2;
  try {
    await newEvent(host);
    await newEvent(host);
    const res = await call(host, 'POST', '/events', { kind: 's', name: 'Третье', start_at: '2026-11-20T19:00:00+04:00', timezone: 'Asia/Tbilisi' });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'events_limit' });
    await newEvent(tma(41, 'Другой')); // лимит у каждого свой
  } finally {
    settings.freeEventsLimit = limit;
  }
  assert.equal(((await (await app.request('/config')).json()) as { free_events_limit: number }).free_events_limit, limit);
});

test('город по умолчанию копии — из настроек: его отдаёт /config', async () => {
  const before = settings.defaultCityId;
  assert.equal(((await (await app.request('/config')).json()) as { default_city_id: string }).default_city_id, 'danang');
  settings.defaultCityId = 'tashkent';
  try {
    assert.equal(((await (await app.request('/config')).json()) as { default_city_id: string }).default_city_id, 'tashkent');
  } finally {
    settings.defaultCityId = before;
  }
});

test('вход с сайта: выключен без Client Secret, возврат — только на свой сайт, id_token проверяется', async () => {
  assert.equal(((await (await app.request('/config')).json()) as { web_login: boolean }).web_login, false);
  assert.equal((await app.request('/auth/telegram/login')).status, 503);

  const web = createApp({ db, botToken: BOT_TOKEN, webLogin: { clientSecret: 'secret', publicUrl: 'https://yaswami.test' } });
  const res = await web.request('/auth/telegram/login?return=/e/danangevent-1-0');
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get('location')!);
  assert.equal(to.origin, ISSUER);
  assert.equal(to.searchParams.get('client_id'), '123456');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://yaswami.test/api/auth/telegram/callback');
  assert.match(res.headers.get('set-cookie')!, /ysw_login=.*HttpOnly.*Secure/s);
  // чужой или просроченный возврат не проходит
  assert.equal((await web.request('/auth/telegram/callback?code=x&state=y')).status, 400);

  assert.equal(safeReturn('/e/x?signup=1'), '/e/x?signup=1');
  for (const bad of ['//evil.test', '/\\evil.test', '/\t/evil.test', '/\n/evil.test', 'https://evil.test', undefined]) assert.equal(safeReturn(bad), '/');

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }];
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const make = (claims: object, key = privateKey, head: object = { alg: 'RS256', kid: 'k1' }) => {
    const body = `${b64(head)}.${b64(claims)}`;
    return `${body}.${sign('sha256', Buffer.from(body), key).toString('base64url')}`;
  };
  const ok = { iss: ISSUER, aud: '42', id: 7, name: 'Аня', exp: 2000 };
  assert.equal(verifyIdToken(make(ok), jwks, '42', 1000).id, 7);
  assert.throws(() => verifyIdToken(make(ok), jwks, '43', 1000), /audience/);
  assert.throws(() => verifyIdToken(make(ok), jwks, '42', 3000), /expired/);
  assert.throws(() => verifyIdToken(make({ ...ok, iss: 'https://evil.test' }), jwks, '42', 1000), /issuer/);
  assert.throws(() => verifyIdToken(make(ok, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey), jwks, '42', 1000), /signature/);
  assert.throws(() => verifyIdToken(make(ok, privateKey, { alg: 'none' }), jwks, '42', 1000), /unsupported/);
});

// Подписанный своим ключом id_token и JWKS к нему: так в тестах отвечают Telegram и Apple.
function idTokens() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const make = (claims: object) => {
    const body = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ exp: Date.now() / 1000 + 600, ...claims })}`;
    return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  return { jwks, make };
}

test('вход с сайта: ссылка, с которой пришёл, становится приходом нового человека', async () => {
  const web = createApp({ db, botToken: BOT_TOKEN, webLogin: { clientSecret: 'secret', publicUrl: 'https://yaswami.test' } });
  const { jwks, make } = idTokens();
  const realFetch = globalThis.fetch;
  let tgId = 0;
  globalThis.fetch = async (input) => String(input).endsWith('/token')
    ? Response.json({ id_token: make({ iss: ISSUER, aud: '123456', id: tgId, name: 'Гость сайта' }) })
    : Response.json(jwks);
  const signIn = async (id: number, start: string) => {
    tgId = id;
    const res = await web.request(`/auth/telegram/login?return=/&start=${encodeURIComponent(start)}`);
    const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await web.request(`/auth/telegram/callback?code=c&state=${state}`, { headers: { cookie } })).status, 302);
    const [row] = await db.select().from(userActivity).where(eq(userActivity.user_id, await uid(id)));
    return row && { joined_via: row.joined_via, start_param: row.start_param };
  };
  try {
    assert.deepEqual(await signIn(9501, '-sinstagram'), { joined_via: 'site', start_param: '-sinstagram' });
    assert.deepEqual(await signIn(9501, '-sother'), { joined_via: 'site', start_param: '-sinstagram' }, 'приход пишется один раз');
    assert.deepEqual(await signIn(9502, '<script>'), { joined_via: 'site', start_param: null }, 'чужие знаки — не ссылка');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('вход в приложение через Telegram (?app=1): токен и ошибки — в схеме приложения', async () => {
  const web = createApp({ db, botToken: BOT_TOKEN, webLogin: { clientSecret: 'secret', publicUrl: 'https://yaswami.test' } });
  const start = async () => {
    const res = await web.request('/auth/telegram/login?app=1');
    assert.equal(res.status, 302);
    return { state: new URL(res.headers.get('location')!).searchParams.get('state')!, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
  };
  const { jwks, make } = idTokens();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).endsWith('/token')
    ? Response.json({ id_token: make({ iss: ISSUER, aud: '123456', id: 9401, name: 'Приложение', preferred_username: 'app_user' }) })
    : Response.json(jwks);
  try {
    const { state, cookie } = await start();
    const res = await web.request(`/auth/telegram/callback?code=c&state=${state}`, { headers: { cookie } });
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get('location')!);
    assert.equal(`${to.protocol}//${to.host}${to.pathname}`, 'app.yaswami://auth');
    const token = to.searchParams.get('token')!;
    assert.match(token, /^ysw_/);
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /ysw_session=ysw_/); // cookie сайта приложению не ставим
    const me = (await (await call(`Bearer ${token}`, 'GET', '/me')).json()) as Me;
    assert.equal(me.user.id, await uid(9401));
    assert.notEqual(me.user.id, 9401, 'новый пользователь получает свой id, а не Telegram id (ADR-0008)');

    const cancelled = await start();
    const no = await web.request(`/auth/telegram/callback?error=access_denied&state=${cancelled.state}`, { headers: { cookie: cancelled.cookie } });
    assert.equal(no.headers.get('location'), 'app.yaswami://auth?error=cancelled');
  } finally {
    globalThis.fetch = realFetch;
  }
  // Вход не настроен — приложение узнаёт об этом в своей схеме, а не страницей с текстом.
  assert.equal((await app.request('/auth/telegram/login?app=1')).headers.get('location'), 'app.yaswami://auth?error=not_configured');
});

test('вход через Apple: свой id, тот же пользователь при повторном входе, Telegram ему не пишет', async () => {
  const { jwks, make } = idTokens();
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => (asked.push(String(input)), Response.json(jwks));
  const login = (body: object) => app.request('/auth/apple', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const apple = (claims: object = {}) => make({ iss: 'https://appleid.apple.com', aud: 'app.yaswami', sub: '001234.apple', ...claims });
  try {
    const res = await login({ id_token: apple(), first_name: 'Ева' });
    assert.equal(res.status, 200);
    assert.deepEqual(asked, ['https://appleid.apple.com/auth/keys']);
    const { token } = (await res.json()) as { token: string };
    const me = (await (await call(`Bearer ${token}`, 'GET', '/me')).json()) as Me;
    assert.ok(me.user.id >= 1e5 && me.user.id < 1e6); // случайный id из 6 цифр, не подряд (ADR-0008)
    assert.equal(me.user.first_name, 'Ева');

    // Повторный вход — тот же человек; имя Apple больше не присылает, прежнее остаётся.
    const again = (await (await login({ id_token: apple() })).json()) as { token: string };
    assert.equal(((await (await call(`Bearer ${again.token}`, 'GET', '/me')).json()) as Me).user.id, me.user.id);
    assert.equal(((await (await call(`Bearer ${again.token}`, 'GET', '/me')).json()) as Me).user.first_name, 'Ева');
    // Новый человек без имени — «Гость».
    const guest = (await (await login({ id_token: apple({ sub: 'other.apple' }) })).json()) as { token: string };
    assert.equal(((await (await call(`Bearer ${guest.token}`, 'GET', '/me')).json()) as Me).user.first_name, 'Гость');

    assert.deepEqual(await (await login({ id_token: apple({ aud: 'other.app' }) })).json(), { error: 'invalid_token' });
    assert.equal((await login({ id_token: apple({ iss: ISSUER }) })).status, 401);
    assert.equal((await login({ id_token: apple({ exp: 1 }) })).status, 401);
    assert.equal((await login({})).status, 400);

    // Записался на событие — организатору уведомление идёт как обычно, а самому гостю бот ничего не шлёт.
    const event = await newEvent(tma(9402, 'Организатор'));
    assert.equal((await call(`Bearer ${token}`, 'POST', `/events/${event.event.id}/rsvp`, { approval_status: 'approved' })).status, 200);
    // Писать ему некуда: Telegram у пользователя — только через способ входа telegram (ADR-0008).
    assert.equal(await telegramIdOf(db, me.user.id), null);
    sent.length = 0;
    await notify(db, me.user.id, 'rsvp_confirmed', { event: { ...event.event, start_at: new Date(event.event.start_at) } as never });
    assert.equal(sent.length, 0);
    assert.equal((await db.select().from(conversations).where(eq(conversations.peer_id, me.user.id))).length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('вход через Google: только наш клиент и издатель Google, имя из токена', async () => {
  const { jwks, make } = idTokens();
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => (asked.push(String(input)), Response.json(jwks));
  const login = (body: object) => app.request('/auth/google', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const google = (claims: object = {}) => make({ iss: 'https://accounts.google.com', aud: 'web.apps.googleusercontent.com', sub: '1077', given_name: 'Линь', ...claims });
  const before = settings.googleClientIds;
  try {
    settings.googleClientIds = [];
    assert.equal((await login({ id_token: google() })).status, 503);
    settings.googleClientIds = ['web.apps.googleusercontent.com'];
    const res = await login({ id_token: google() });
    assert.equal(res.status, 200);
    assert.deepEqual(asked, ['https://www.googleapis.com/oauth2/v3/certs']);
    const me = (await (await call(`Bearer ${((await res.json()) as { token: string }).token}`, 'GET', '/me')).json()) as Me;
    assert.ok(me.user.id >= 1e5 && me.user.id < 1e6); // случайный id из 6 цифр, не подряд (ADR-0008)
    assert.equal(me.user.first_name, 'Линь');
    // Издатель без https — тоже Google; тот же sub — тот же человек.
    const again = (await (await login({ id_token: google({ iss: 'accounts.google.com' }) })).json()) as { token: string };
    assert.equal(((await (await call(`Bearer ${again.token}`, 'GET', '/me')).json()) as Me).user.id, me.user.id);
    // Токен для чужого клиента или от чужого издателя — отказ.
    assert.equal((await login({ id_token: google({ aud: 'other.apps.googleusercontent.com' }) })).status, 401);
    assert.equal((await login({ id_token: google({ iss: 'https://appleid.apple.com' }) })).status, 401);
    assert.equal((await login({})).status, 400);
  } finally {
    settings.googleClientIds = before;
    globalThis.fetch = realFetch;
  }
});

test('DELETE /me: без своих событий пользователь удаляется, организатор — обезличивается', async () => {
  // Гость: ответ на событие, токен — всё уходит вместе со строкой.
  const event = await newEvent(tma(9403, 'Хозяйка'));
  assert.equal((await call(tma(9404, 'Гость'), 'POST', `/events/${event.event.id}/rsvp`, { approval_status: 'approved' })).status, 200);
  const guestId = await uid(9404);
  const token = `Bearer ${await issueToken(db, guestId)}`;
  assert.equal((await call(token, 'DELETE', '/me')).status, 204);
  assert.equal((await db.select().from(users).where(eq(users.id, guestId))).length, 0);
  assert.equal((await call(token, 'GET', '/me')).status, 401);
  assert.equal((await db.select().from(guests).where(eq(guests.user_id, guestId))).length, 0);
  assert.equal(await userIdByTelegram(db, 9404), null, 'способ входа telegram ушёл вместе с пользователем');

  // Организатор: события остаются, имя и профиль — нет.
  const hostId = await uid(9403);
  await insertHosts([{ telegram_id: 9403, username: 'hostess9403', name: 'Хозяйка', user_id: hostId }]);
  const own = `Bearer ${await issueToken(db, hostId)}`;
  assert.equal((await call(own, 'DELETE', '/me')).status, 204);
  const [left] = await db.select().from(users).where(eq(users.id, hostId));
  assert.deepEqual([left?.first_name, left?.username], ['Удалённый пользователь', null]);
  assert.equal((await call(own, 'GET', '/me')).status, 401);
  assert.equal((await db.select().from(hosts).where(eq(hosts.telegram_id, 9403)))[0]?.user_id, null);
  assert.equal((await db.select().from(eventsTable).where(eq(eventsTable.id, event.event.id))).length, 1);

  assert.equal((await app.request('/me', { method: 'DELETE' })).status, 401);
});

test('страницы для поисковиков: содержимое и разметка экранированы', () => {
  const event: CollectedEventItem = {
    id: 'danangevent-1-0', city_id: 'danang', title: 'Йога <b>& чай</b>', description: '</script><script>alert(1)</script> $& утро',
    starts_at: '2026-11-14T19:00:00+07:00', ends_at: null, place: 'My Khe', address: null, price: '100k', tags: [],
    topic: 'баня', what_happens: ['Парение <i>'], takeaway: null,
    signup_url: 'https://t.me/anna_yoga', source_url: 'https://t.me/danangevent/1', claimed_event_id: null,
  };
  const template = '<html><head><title>Я с вами</title></head><body><div id="app"></div></body></html>';
  const html = inject(template, eventPage(event, 'https://yaswami.test', 'Дананг'));
  assert.match(html, /<title>Йога &#60;b&#62;&#38; чай&#60;\/b&#62; — сб, 14 ноября, 19:00, Дананг<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/yaswami.test\/e\/danangevent-1-0" \/>/);
  assert.match(html, /"startDate":"2026-11-14T19:00:00\+07:00"/);
  assert.match(html, /<ol><li>Парение &#60;i&#62;<\/li><\/ol><h2>баня — что это<\/h2><p>Парная/); // шаги события и гид по Topic
  assert.equal(html.includes('<script>alert(1)'), false);
  assert.equal(html.includes('$& утро'), true); // «$&» в тексте не превратилось в кусок шаблона
  assert.equal((html.match(/<\/script>/g) ?? []).length, 2); // только свои: JSON-LD и начальные данные

  const feed = inject(template, feedPage([event], 'https://yaswami.test', 'Дананг'));
  assert.match(feed, /<h2>суббота, 14 ноября<\/h2><ul><li><a href="\/e\/danangevent-1-0">/);
  assert.match(sitemap([event], 'https://yaswami.test'), /<loc>https:\/\/yaswami.test\/e\/danangevent-1-0<\/loc>/);
});

const HOUR = 3600e3;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + '+00:00';
const extracted = (extra: Partial<CollectedEvent> = {}): CollectedEvent => ({
  title: 'Йога на пляже', description: 'Утренняя практика для всех.', starts_at: iso(Date.now() + 48 * HOUR), ends_at: null,
  place: 'Пляж Микхе', address: null, price: 'донейшн', tags: ['йога'], telegram_username: null, whatsapp_phone: null, url: null, ...extra,
});
const ANNOUNCEMENT = 'Йога на пляже в субботу в 7 утра — приходите все, будет очень душевно';
const botMessage = (id: number, text: string, extra: object = {}) =>
  ({ update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id, type: 'private' }, from: { id, first_name: 'Аня', username: `u${id}` }, text, ...extra } });

test('«Пойду» под карточкой события, которой поделились раньше: нажимает любой — и записан', async () => {
  const view = await newEvent(tma(9710, 'Ира'));
  const id = view.event.id;
  const stub = bot.call;
  try {
    bot.call = async (method, body) => (sent.push([method, body]), { ok: true, result: true });
    // нажал человек, которого у нас ещё нет: заводим и записываем
    sent.length = 0;
    await handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id: 9711, first_name: 'Гость' }, data: `rsvp:${id}:approved:${await uid(9710)}` } });
    assert.deepEqual(sent.find(([m]) => m === 'answerCallbackQuery')?.[1].text, 'Записал: вы идёте');
    const guestView = (await (await call(tma(9711, 'Гость'), 'GET', `/events/${id}`)).json()) as EventView;
    assert.equal(guestView.guests.find((g) => g.is_me)?.approval_status, 'approved');
    // события уже нет — просим открыть Ясвами
    sent.length = 0;
    await handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id: 9711, first_name: 'Гость' }, data: 'rsvp:e_missing:approved:1' } });
    assert.deepEqual(sent.find(([m]) => m === 'answerCallbackQuery')?.[1].text, 'Не получилось — откройте событие в Ясвами');
  } finally {
    bot.call = stub;
  }
});

test('вебхук бота: без секрета закрыт, с чужим секретом — отказ', async () => {
  const post = (a: ReturnType<typeof createApp>, secret?: string) =>
    a.request('/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {}) }, body: JSON.stringify({ update_id: 1 }) });
  assert.equal((await post(app, 'anything')).status, 403, 'секрет не настроен');
  const hooked = createApp({ db, botToken: BOT_TOKEN, telegram: { webhookSecret: 's3cret' } });
  assert.equal((await post(hooked)).status, 403);
  assert.equal((await post(hooked, 's3creT')).status, 403);
  assert.equal((await post(hooked, 's3cret')).status, 200);
});

test('сообщение боту: /start — приветствие с картинкой, остальное — роли поддержки, без неё — «ответим позже»', async () => {
  const reply = async (text: string, extra?: object) => {
    sent.length = 0;
    await handleUpdate(db, botMessage(61, text, extra));
    return sent.map(([m, b]) => (m === 'sendMessage' ? b.text : m === 'sendPhoto' ? [m, b.photo, b.caption] : m));
  };
  assert.deepEqual(await reply('/start'), [['sendPhoto', welcomePhotoUrl(), REPLIES.welcome]]);
  assert.ok(!REPLIES.welcome.includes('анонс'), 'в приветствии не просим прислать событие');
  // Telegram картинку не забрал — то же приветствие текстом.
  const stub = bot.call;
  bot.call = async (method, body) => (method === 'sendPhoto' ? { ok: false, description: 'wrong file' } : stub(method, body));
  try {
    assert.deepEqual(await reply('/start'), [REPLIES.welcome]);
  } finally {
    bot.call = stub;
  }
  assert.deepEqual(await reply(''), [REPLIES.photo], 'фото без подписи');
  // Анонс с датой больше не разбирается ботом: без роли поддержки — «ответим позже», событие не создаётся.
  assert.deepEqual(await reply(ANNOUNCEMENT), [REPLIES.unavailable]);
  assert.deepEqual(await (await call(tma(61, 'Аня'), 'GET', '/events')).json(), []);

});

test('соседние города: витрина, услуги и поиск города показывают и соседей в 25 км; координаты задаёт команда', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  await db.delete(hosts);
  // Велигама и Мирисса — 5 км, Хирикетия — 30 км от Велигамы. Координаты — и в REST, и в MCP.
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'weligama', name: 'Велигама', timezone: 'Asia/Colombo', latitude: 5.9746, longitude: 80.4297 })).status, 201);
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'mirissa', name: 'Мирисса', timezone: 'Asia/Colombo' })).status, 201);
  assert.equal((await mcpCall(admin, 'admin_cities_update', { city_id: 'mirissa', latitude: 5.9483, longitude: 80.4716 })).body.latitude, 5.9483);
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'hiriketiya', name: 'Хирикетия', timezone: 'Asia/Colombo', latitude: 5.9636, longitude: 80.7087 })).status, 201);
  assert.equal((await call(admin, 'PATCH', '/admin/cities/mirissa', { latitude: 91 })).status, 400);

  const day = new Date(Date.now() + 86_400_000);
  const row = (city_id: string) => ({
    external_id: `telegram:${city_id}/1#0`, channel: city_id, city_id, status: 'published' as const, starts_at: day, signup_url: '',
    announcement: { url: `https://t.me/${city_id}/1` },
    event: { title: `Сёрфинг: ${city_id}`, description: '', starts_at: day.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, url: null },
  });
  await insertCollected([row('weligama'), row('mirissa'), row('hiriketiya')]);
  await insertHosts([{ telegram_id: 9601, username: 'mirissa_surf', name: 'Сёрф-школа', city_id: 'mirissa', status: 'published' as const, practices: [{ title: 'Урок сёрфинга', topic: 'спорт', description: null, price: null, status: 'published' as const }] }]);
  const feed = async (city: string) => ((await (await app.request(`/collected-events?city_id=${city}`)).json()) as CollectedEventItem[]).map((e) => e.city_id).sort();
  assert.deepEqual(await feed('weligama'), ['mirissa', 'weligama']);
  assert.deepEqual(await feed('mirissa'), ['mirissa', 'weligama']);
  assert.deepEqual(await feed('hiriketiya'), ['hiriketiya'], 'дальше 25 км — не сосед');
  assert.deepEqual(await feed('danang'), [], 'Дананг без координат — только сам');
  assert.deepEqual(((await (await app.request('/hosts?city_id=weligama')).json()) as HostListItem[]).map((h) => h.username), ['mirissa_surf']);
  assert.deepEqual(((await (await app.request(`/search?query=${encodeURIComponent('сёрфинг')}&city_id=weligama`)).json()) as SearchResult).entries.map((e) => e.type).sort(), ['event', 'event', 'practice']);
  assert.deepEqual(((await mcpCall(admin, 'collected_events_list', { city_id: 'weligama' })).body as { id: string }[]).length, 2);

  // Новый человек города не выбирал: приложение спросит; выбрал — сохраняется.
  const newcomer = tma(9602, 'Новичок');
  assert.equal(((await (await call(newcomer, 'GET', '/me')).json()) as Me).city_id, null);
  assert.equal(((await (await call(newcomer, 'PATCH', '/me', { city_id: 'weligama' })).json()) as Me).city_id, 'weligama');

  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  await db.delete(hosts);
  await db.execute(sql`delete from users where city_id in ('weligama', 'mirissa', 'hiriketiya')`);
  await db.execute(sql`delete from cities where id in ('weligama', 'mirissa', 'hiriketiya')`);
});

test('поиск: события и Practice одним запросом; формы слова, начало слова, опечатки; только публичное', async () => {
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  await db.delete(hosts);
  const day = (n: number) => new Date(Date.now() + n * 86_400_000);
  const row = (n: number, title: string, more: { description?: string; status?: 'published' | 'pending'; days?: number; tags?: string[] } = {}) => ({
    external_id: `telegram:find/${n}#0`, channel: 'find', status: more.status ?? 'published' as const, starts_at: day(more.days ?? 1), signup_url: '',
    announcement: { url: `https://t.me/find/${n}` },
    event: {
      title, description: more.description ?? '', starts_at: day(more.days ?? 1).toISOString(), ends_at: null, place: null, address: null, price: null,
      tags: more.tags ?? [], telegram_username: null, whatsapp_phone: null, url: null,
    },
  });
  await insertCollected([
    row(1, 'Йога на рассвете', { days: 10 }),
    row(2, 'Ещё одна йога', { days: 2 }),
    row(3, 'Ретрит в горах', { description: 'Три дня тишины, утром йога и чай.', tags: ['медитация'] }),
    row(4, 'Йога, которой не видно', { status: 'pending' }),
    row(5, 'Йога, которая прошла', { days: -2 }),
  ]);
  await insertHosts([
    { telegram_id: 51, username: 'dasha_yoga', name: 'Даша Морская', summary: 'Ведёт занятия у моря.', status: 'published' as const, practices: [
      { title: 'Тайский массаж', topic: 'телесные практики', description: 'Час или два, с выездом.', price: '500k', status: 'published' as const },
      { title: 'Массаж телефонов', topic: 'другое', description: null, price: null, status: 'published' as const }, // не наша тема
    ] },
    { telegram_id: 52, username: 'hidden_master', name: 'Скрытый мастер', practices: [{ title: 'Массаж спины', topic: 'телесные практики', description: null, price: null, status: 'pending' as const }] }, // ждёт модерации
    { telegram_id: 53, username: 'nobody', name: 'Даша без всего' }, // ни событий, ни Practice — не в каталоге
  ]);
  const find = async (query: string, limit?: number) =>
    ((await (await app.request(`/search?query=${encodeURIComponent(query)}${limit ? `&pagination_limit=${limit}` : ''}`)).json()) as SearchResult).entries;
  const names = (entries: SearchEntry[]) => entries.map((e) => (e.type === 'event' ? e.event.title : e.type === 'product' ? `${e.product.title} @${e.product.host.username}` : `${e.practice.title} @${e.host.username}`));

  // форма слова и «ё»: название важнее описания, из равных ближайшее выше; скрытое и прошедшее не находятся
  assert.deepEqual(names(await find('йогой')), ['Ещё одна йога', 'Йога на рассвете', 'Ретрит в горах']);
  assert.deepEqual(names(await find('еще')), ['Ещё одна йога']);
  assert.deepEqual(names(await find('йога', 1)), ['Ещё одна йога']);
  // начало слова — поиск по мере ввода; несколько слов — все должны найтись; теги тоже ищутся
  assert.deepEqual(names(await find('рет')), ['Ретрит в горах']);
  assert.deepEqual(names(await find('йога рассвет')), ['Йога на рассвете']);
  assert.deepEqual(names(await find('медитации')), ['Ретрит в горах']);
  // опечатка; Practice — только у одобренного организатора и только из наших тем
  assert.deepEqual(names(await find('масаж')), ['Тайский массаж @dasha_yoga']);
  // другой город: ни его событий, ни услуг его мастеров в поиске нет — как в витрине
  await db.execute(sql`insert into cities (id, name, timezone) values ('nhatrang', 'Нячанг', 'Asia/Ho_Chi_Minh')`);
  await insertCollected({ ...row(6, 'Сёрфинг в Нячанге'), city_id: 'nhatrang' });
  await insertHosts([{ telegram_id: 54, username: 'surf_nt', name: 'Сёрф-школа', city_id: 'nhatrang', status: 'published' as const, practices: [{ title: 'Урок сёрфинга', topic: 'спорт', description: null, price: null, status: 'published' as const }] }]);
  assert.deepEqual(names(await find('серфинг')), []);
  // …а с city_id — поиск по тому городу: и событие, и услуга его мастера
  const nhatrang = ((await (await app.request(`/search?query=${encodeURIComponent('сёрфинг')}&city_id=nhatrang`)).json()) as SearchResult).entries;
  assert.deepEqual(names(nhatrang).sort(), ['Сёрфинг в Нячанге', 'Урок сёрфинга @surf_nt']);
  await db.execute(sql`delete from events where city_id = 'nhatrang'`);
  await db.execute(sql`delete from hosts where city_id = 'nhatrang'`);
  await db.execute(sql`delete from cities where id = 'nhatrang'`);
  // самих организаторов поиск не выдаёт — только события и услуги
  assert.deepEqual(names(await find('даша')), []);
  // лишние знаки запрос не ломают; пусто и один символ — ошибка входа
  assert.deepEqual(names(await find("йога' & | ! :* (")), names(await find('йога')));
  assert.deepEqual(await find('!!!'), []);
  assert.equal((await app.request('/search?query=a')).status, 400);
  assert.equal((await app.request('/search')).status, 400);

  // MCP: тот же поиск, событие — коротко и со ссылкой
  const res = await call(tma(71, 'Аня'), 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'ретрит' } } });
  const { entries } = JSON.parse(((await res.json()) as { result: any }).result.content[0].text);
  assert.deepEqual(entries.map((e: any) => [e.type, e.event.title, e.event.url.includes('find-3-0')]), [['event', 'Ретрит в горах', true]]);
});

test('товары: гость видит одобренные и свежие своего города и соседей; у мастера и в поиске; команда видит все и решает через журнал', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const guest = tma(85, 'Оля');
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  await db.delete(hosts);
  // Велигама и Мирисса — соседи (5 км), Хирикетия — 30 км, Ахангама рядом, но в архиве.
  await db.execute(sql`insert into cities (id, name, timezone, latitude, longitude, launch_status) values
    ('weligama', 'Велигама', 'Asia/Colombo', 5.9746, 80.4297, 'launched'), ('mirissa', 'Мирисса', 'Asia/Colombo', 5.9483, 80.4716, 'launched'),
    ('hiriketiya', 'Хирикетия', 'Asia/Colombo', 5.9636, 80.7087, 'launched'), ('ahangama', 'Ахангама', 'Asia/Colombo', 5.9733, 80.3626, 'archived')`);
  const maker = async (telegram_id: number, username: string, city_id: string, status: 'pending' | 'published' | 'rejected' = 'pending') =>
    (await addHost({ telegram_id, username, name: `Мастер ${username}`, city_id, status }))[0]!;
  const [cakes, dumplings, far, archived, banned] = [
    await maker(9701, 'weli_cakes', 'weligama'), await maker(9702, 'mirissa_pelmeni', 'mirissa', 'published'), await maker(9703, 'hiri_cheese', 'hiriketiya'),
    await maker(9704, 'ahangama_bread', 'ahangama'), await maker(9705, 'banned_baker', 'weligama', 'rejected'),
  ];
  // n — сколько дней назад товар упоминали.
  const row = (host_id: string, n: number, title: string, more: Partial<typeof products.$inferInsert> = {}) => ({
    host_id, title, title_key: title.toLowerCase(), description: 'Печём каждый день.', price: '55k', unit: '100 г', category: 'bakery' as const,
    announcement: { url: `https://t.me/producttest/${n}`, text: `${title} — 55k` }, status: 'published' as const,
    posted_at: new Date(Date.now() - n * 86_400_000), ...more,
  });
  const [honey, , waiting, , expired, , , , bannedProduct] = await db.insert(products).values([
    row(cakes.id, 1, 'Медовик порционно'),
    row(dumplings.id, 2, 'Пельмени с говядиной', { unit: '1 кг', price: '250k', category: 'frozen' }),
    row(cakes.id, 3, 'Наполеон', { status: 'pending' }),
    row(cakes.id, 4, 'Чизкейк', { status: 'rejected' }),
    row(cakes.id, 31, 'Эклеры'), // не упоминали дольше PRODUCT_TTL_DAYS
    row(dumplings.id, 5, 'Вязаная сумка', { category: 'wear', price: null, unit: null }),
    row(far.id, 1, 'Сыр бри', { category: 'dairy' }), // дальше 25 км
    row(archived.id, 1, 'Хлеб на закваске'), // город в архиве
    row(banned.id, 1, 'Медовый торт'), // мастер отклонён
  ]).returning({ id: products.id });
  const list = async (query = '') => (await (await app.request(`/products${query}`)).json()) as ProductList;
  const titles = (entries: { title: string }[]) => entries.map((p) => p.title);

  // Без входа: одобренные, свежие, своего города и соседей; свежие сверху. Контакт — ссылкой, исходного поста нет.
  const all = await list('?city_id=weligama');
  assert.deepEqual([titles(all.entries), all.has_more, all.next_cursor, all.hosts_count], [['Медовик порционно', 'Пельмени с говядиной', 'Вязаная сумка'], false, null, 2]);
  // Плашки — категории, где в городе что-то видно гостю, в порядке PRODUCT_CATEGORIES: сыр бри — в другом городе, не считается.
  assert.deepEqual(all.categories, ['bakery', 'frozen', 'wear']);
  const first = all.entries[0]!;
  assert.deepEqual(Object.keys(first).sort(), ['category', 'city_id', 'contact_url', 'description', 'host', 'id', 'photo_url', 'posted_at', 'price', 'source_url', 'title', 'unit', 'url']);
  assert.deepEqual([first.city_id, first.host.username, first.host.url, first.url], ['weligama', 'weli_cakes', hostUrl(cakes.id), `${settings.publicUrl}/products/${honey!.id}`]);
  assert.ok(first.contact_url.startsWith('https://t.me/weli_cakes?text='));
  assert.ok(decodeURIComponent(first.contact_url).endsWith(`Хочу заказать «Медовик порционно». Нашёл на Ясвами: ${first.url}`));
  assert.equal(first.source_url, 'https://t.me/producttest/1');
  assert.equal(all.entries[1]!.city_id, 'mirissa');
  // Категория отбирает записи, но не меняет ни число мастеров, ни плашки: вход в раздел — по всем товарам города.
  const wear = await list('?city_id=weligama&category=wear');
  assert.deepEqual([titles(wear.entries), wear.hosts_count, wear.categories], [['Вязаная сумка'], 2, ['bakery', 'frozen', 'wear']]);
  assert.equal((await app.request('/products?city_id=weligama&category=handmade')).status, 400, 'старой категории нет');
  assert.deepEqual(titles((await list('?city_id=hiriketiya')).entries), ['Сыр бри']);
  const home = await list();
  assert.deepEqual([titles(home.entries), home.hosts_count, home.categories], [[], 0, []], 'без города — первый город, там товаров нет');
  // Страницы: курсор ведёт дальше; кривой курсор — ошибка входа.
  const page1 = await list('?city_id=weligama&pagination_limit=2');
  assert.deepEqual([titles(page1.entries), page1.has_more], [['Медовик порционно', 'Пельмени с говядиной'], true]);
  const page2 = await list(`?city_id=weligama&pagination_limit=2&pagination_cursor=${page1.next_cursor}`);
  assert.deepEqual([titles(page2.entries), page2.has_more, page2.next_cursor], [['Вязаная сумка'], false, null]);
  assert.equal((await app.request('/products?pagination_cursor=nope')).status, 400);
  assert.equal((await app.request('/products?category=services')).status, 400);

  // Один товар: неодобренного, просроченного, отклонённого мастера и несуществующего для гостя нет.
  assert.deepEqual(await (await app.request(`/products/${honey!.id}`)).json(), JSON.parse(JSON.stringify(first)));
  for (const id of [waiting!.id, expired!.id, bannedProduct!.id, randomUUID(), 'nope']) {
    const res = await app.request(`/products/${id}`);
    assert.deepEqual([res.status, await res.json()], [404, { error: 'not_found' }], id);
  }
  // MCP — то же самое.
  assert.deepEqual(await mcpCall(guest, 'products_list', { city_id: 'weligama' }), { error: false, body: JSON.parse(JSON.stringify(all)) });
  assert.deepEqual((await mcpCall(guest, 'products_get', { product_id: honey!.id })).body, JSON.parse(JSON.stringify(first)));
  assert.deepEqual(await mcpCall(guest, 'products_get', { product_id: waiting!.id }), { error: true, body: { error: 'not_found' } });

  // Карточка мастера: его живые товары; у мастера без событий и услуг страница есть, потому что он продаёт.
  const page = (await (await app.request(`/hosts/${cakes.id}`)).json()) as HostItem;
  assert.deepEqual(titles(page.products), ['Медовик порционно']);
  assert.equal((await app.request(`/hosts/${far.id}`)).status, 200);
  assert.equal((await app.request(`/hosts/${banned.id}`)).status, 404);
  // Поиск: одобренный находится; ждущий решения, просроченный, чужого города и отклонённого мастера — нет.
  const found = ((await (await app.request(`/search?query=${encodeURIComponent('медовик')}&city_id=weligama`)).json()) as SearchResult).entries;
  assert.deepEqual(found.map((e) => e.type === 'product' && [e.product.title, e.product.contact_url === first.contact_url]), [['Медовик порционно', true]]);
  assert.deepEqual(((await (await app.request(`/search?query=${encodeURIComponent('эклеры')}&city_id=weligama`)).json()) as SearchResult).entries, []);

  // Команда: все статусы и сроки, целиком; остальным закрыто.
  assert.equal((await call(guest, 'GET', '/admin/products')).status, 403);
  assert.equal((await call(guest, 'PATCH', `/admin/products/${waiting!.id}`, { status: 'published' })).status, 403);
  const adminList = async (query = '') => (await (await call(admin, 'GET', `/admin/products${query}`)).json()) as AdminProductList;
  assert.deepEqual(titles((await adminList(`?host_id=${cakes.id}`)).entries), ['Медовик порционно', 'Наполеон', 'Чизкейк', 'Эклеры']);
  assert.deepEqual(titles((await adminList('?status=published&city_id=mirissa')).entries), ['Пельмени с говядиной', 'Вязаная сумка']);
  assert.equal((await adminList()).entries.length, 9);
  const [pending] = (await mcpCall(admin, 'admin_products_list', { status: 'pending' })).body.entries as AdminProduct[];
  assert.deepEqual([pending!.id, pending!.host.username, pending!.host.city_id, pending!.announcement.url], [waiting!.id, 'weli_cakes', 'weligama', 'https://t.me/producttest/3']);

  // Решение и правка: товар выходит гостю; решение пишется в журнал; отмена возвращает его в очередь.
  const res = await call(admin, 'PATCH', `/admin/products/${waiting!.id}`, { status: 'published', title: 'Наполеон классический', price: null });
  assert.equal(res.status, 200);
  const edited = (await res.json()) as AdminProduct;
  assert.deepEqual([edited.status, edited.title, edited.title_key, edited.price], ['published', 'Наполеон классический', 'наполеон классический', null]);
  assert.equal(((await (await app.request(`/products/${waiting!.id}`)).json()) as ProductItem).title, 'Наполеон классический');
  const action = (await lastAction())!;
  assert.deepEqual([action.action, action.entity, action.entity_id], ['admin_products_update', 'product', waiting!.id]);
  assert.equal((await call(admin, 'POST', `/admin/actions/${action.id}/undo`)).status, 201);
  assert.equal((await app.request(`/products/${waiting!.id}`)).status, 404);
  assert.deepEqual(titles((await adminList('?status=pending')).entries), ['Наполеон']);
  // Отказы правки: нет такого товара, название уже есть у мастера, кривое поле.
  assert.equal((await call(admin, 'PATCH', `/admin/products/${randomUUID()}`, { status: 'published' })).status, 404);
  assert.equal((await call(admin, 'PATCH', '/admin/products/nope', { status: 'published' })).status, 404);
  assert.deepEqual(await (await call(admin, 'PATCH', `/admin/products/${waiting!.id}`, { title: 'Медовик  порционно' })).json(), { error: 'product_exists' });
  assert.equal((await call(admin, 'PATCH', `/admin/products/${honey!.id}`, { status: 'archived' })).status, 400);

  await db.delete(hosts);
  await db.execute(sql`delete from cities where id in ('weligama', 'mirissa', 'hiriketiya', 'ahangama')`);
});

test('RSVP: одно подтверждение гостю, сводка организатору, клики туда-сюда не спамят', async () => {
  const { event } = await newEvent(tma(70, 'Миша'), { max_capacity: 5 });
  const rsvp = async (id: number, approval_status: string) =>
    assert.equal((await call(tma(id, `G${id}`), 'POST', `/events/${event.id}/rsvp`, { approval_status })).status, 200);
  const labels = () => sent.map(([m, b]) => [m, b.chat_id, JSON.parse(b.public_data).l]);
  // Уведомления уходят после паузы; здесь она короткая, и тест ждёт, пока очередь опустеет.
  const delay = settings.notifyDelayMs;
  settings.notifyDelayMs = 150;
  const settle = () => new Promise((r) => setTimeout(r, 400));
  try {
    // Прокликал «пойду → думаю → не пойду» и ушёл: никому ничего не приходит.
    sent.length = 0;
    for (const status of ['approved', 'maybe', 'declined']) await rsvp(74, status);
    await settle();
    assert.deepEqual(labels(), []);

    // Трое записались почти одновременно, один сразу передумал: гостям — по подтверждению, организатору — одна сводка.
    for (const id of [71, 72, 75]) await rsvp(id, 'approved');
    await rsvp(72, 'declined');
    await rsvp(71, 'declined');
    await rsvp(71, 'approved');
    await settle();
    assert.deepEqual(labels().sort(), [['sendWidget', 70, 'Новые записи'], ['sendWidget', 71, 'Вы записаны'], ['sendWidget', 75, 'Вы записаны']]);
    const toHost = sent.find(([, b]) => b.chat_id === 70)![1];
    assert.equal(JSON.parse(toHost.public_data).t, 'G71 и G75 придут');
    assert.deepEqual(JSON.parse(toHost.public_data).m.at(-1), ['👥', 'Записано: 2 из 5']);
    assert.deepEqual(toHost.reply_markup.inline_keyboard[0][0], { text: 'Написать: G71', url: 'https://t.me/u71' });

    // Отписался и записался снова: гостю второе подтверждение за сутки не приходит, организатор узнаёт.
    sent.length = 0;
    await rsvp(71, 'declined');
    await rsvp(71, 'approved');
    await rsvp(72, 'maybe');
    await rsvp(70, 'approved'); // организатор сам себе гость — сводки себе не получает
    await settle();
    await settle(); // окно второй сводки вдвое длиннее
    assert.deepEqual(labels().sort(), [['sendWidget', 70, 'Вы записаны'], ['sendWidget', 70, 'Новая запись']]);
  } finally {
    settings.notifyDelayMs = delay;
  }

  // Telegram недоступен — запись всё равно проходит.
  const stub = bot.call;
  const error = console.error;
  console.error = () => {};
  bot.call = async () => { throw new Error('telegram is down'); };
  settings.notifyDelayMs = 0;
  try {
    const res = await call(tma(73, 'Нино'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved' });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as EventView).me?.approval_status, 'approved');
    await new Promise((r) => setTimeout(r, 100)); // даём уведомлениям упасть, пока console.error заглушён
  } finally {
    bot.call = stub;
    console.error = error;
    settings.notifyDelayMs = delay;
  }
});

test('заходы: пишутся с тем, кто позвал; организатор, свой и подделанный ref не считаются', async () => {
  const host = tma(901, 'Хост');
  const { event, ticket_types } = await newEvent(host);
  await call(tma(902, 'Друг'), 'GET', '/events'); // тот, кто зовёт, уже есть в базе
  const visit = (auth: string, body: object) => call(auth, 'POST', `/events/${event.id}/visit`, body);

  assert.equal((await visit(tma(903, 'Гость'), { ref: await uid(902) })).status, 204);
  assert.equal((await visit(tma(903, 'Гость'), { ref: await uid(903) })).status, 204); // сам себя
  assert.equal((await visit(tma(903, 'Гость'), { ref: 999_999 })).status, 204); // такого пользователя нет
  assert.equal((await visit(host, {})).status, 204); // организатор — не свой клиент
  assert.equal((await visit(tma(903, 'Гость'), { ref: 'x' })).status, 400);
  assert.equal((await call(tma(903, 'Гость'), 'POST', '/events/e_none/visit', {})).status, 404);

  // контакты организатора: гость попал по заходу, счётчик растёт с ответом «пойду»; у гостя контактов нет
  const contactsOf = async (auth: string) => ((await (await call(auth, 'GET', '/contacts')).json()) as { entries: Contact[] }).entries;
  assert.deepEqual((await contactsOf(host)).map((c) => [c.user_id, c.first_name, c.username, c.event_approved_count]), [[await uid(903), 'Гость', 'u903', 0]]);
  await call(tma(903, 'Гость'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved', event_ticket_type_id: ticket_types[0]!.id });
  await call(tma(904, 'Без захода'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'maybe' });
  assert.deepEqual((await contactsOf(host)).map((c) => [c.user_id, c.event_approved_count]).sort(), [[await uid(903), 1], [await uid(904), 0]].sort());
  assert.deepEqual(await contactsOf(tma(903, 'Гость')), []);

  const rows = await db.select().from(visits).where(eq(visits.event_id, event.id)).orderBy(asc(visits.created_at));
  assert.deepEqual(rows.map((r) => [r.user_id, r.referrer_id]), [[await uid(903), await uid(902)]], 'повторные заходы за час строк не добавляют');
});

test('фото: аватар гостя и фото сообщества организатора хранятся в базе и отдаются с долгим кэшем', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const realFetch = globalThis.fetch;
  const realCall = bot.call;
  const asked: string[] = [];
  globalThis.fetch = async (input) => (asked.push(String(input)), new Response(jpeg));
  // Аватар берётся через бота по id пользователя: у 9102 фото есть, у остальных нет.
  const sizes = [160, 320, 640].map((w) => ({ file_id: `f${w}`, file_unique_id: `u${w}`, width: w, height: w }));
  bot.token = 'T';
  bot.call = async (method, body) => {
    asked.push(method);
    if (method === 'getFile') return { ok: true, result: { file_path: `photos/${(body as { file_id: string }).file_id}.jpg` } };
    return { ok: true, result: { photos: (body as { user_id: number }).user_id === 9102 ? [sizes] : [] } };
  };
  try {
    const host = tma(9101, 'Вера');
    const { event } = await newEvent(host);
    const ticket = ((await (await call(host, 'GET', `/events/${event.id}`)).json()) as EventView).ticket_types[0]!.id;
    // Гость из мини-приложения и гость, написавший боту /start: путь один — upsertUser.
    await call(tma(9102, 'Гость9102'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved', event_ticket_type_id: ticket });
    await handleUpdate(db, { message: { message_id: 1, date: 1, chat: { id: 9103, type: 'private' }, from: { id: 9103, first_name: 'Гость9103' }, text: '/start' } });
    await call(tma(9103, 'Гость9103'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved', event_ticket_type_id: ticket });
    for (const tg of [9101, 9102, 9103, 9102]) await saveUserPhoto(db, await uid(tg), tg); // дождаться фона; повтор не качает заново
    assert.deepEqual(asked.filter((a) => a !== 'sendMessage' && a !== 'sendPhoto'), [
      'getUserProfilePhotos', 'getUserProfilePhotos', 'getFile', 'https://api.telegram.org/file/botT/photos/f320.jpg', 'getUserProfilePhotos',
    ], 'по запросу на человека; качаем размер 320 и только у кого фото есть');

    const view = (await (await call(host, 'GET', `/events/${event.id}`)).json()) as EventView;
    const [withPhoto, without] = view.guests;
    assert.equal(without!.user_photo_url, null);
    assert.match(withPhoto!.user_photo_url!, /\/api\/photos\/[0-9a-f-]{36}$/);

    // Отдаётся без входа: <img> заголовок не пришлёт.
    const res = await app.request(withPhoto!.user_photo_url!.replace(/^.*\/api/, ''));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.match(res.headers.get('cache-control')!, /immutable/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpeg);
    assert.equal((await app.request('/photos/nope')).status, 404);
    assert.equal((await app.request('/photos/00000000-0000-4000-8000-000000000000')).status, 404);
  } finally {
    globalThis.fetch = realFetch;
    bot.call = realCall;
    bot.token = '';
  }

  // Фото сообщества кладёт сборщик; API отдаёт не больше шести, новые сверху.
  const [h] = await addHost({ telegram_id: 9104, username: 'photo_host', name: 'Студия' });
  await insertCollected({
    external_id: 'telegram:photochan/1#0', channel: 'photochan', status: 'published' as const, announcement: { url: 'https://t.me/photochan/1' }, signup_url: 'https://t.me/photochan/1',
    event: { title: 'Йога', starts_at: '2030-01-01T10:00:00+07:00' } as CollectedEvent, starts_at: new Date('2030-01-01T03:00:00Z'), telegram_username: 'photo_host',
  });
  const item = async () => (await (await app.request('/collected-events/photochan-1-0')).json()) as CollectedEventItem;
  assert.deepEqual((await item()).hosts![0]!.photos, [], 'без фото блок организатора прежний');
  // Сборщик пишет список новыми сверху; файлы лежат в бакете, API отдаёт их адреса как есть.
  const stored = [7, 6, 5, 4, 3, 2, 1].map((i) => ({ source: `telegram:photochan/${i}`, url: `https://media.example/hosts/telegram/photochan/${i}.jpg` }));
  await db.update(hosts).set({ photos: stored }).where(eq(hosts.id, h!.id));
  const shown = (await item()).hosts![0]!.photos;
  assert.equal(shown.length, 6);
  assert.deepEqual(shown[0], { url: 'https://media.example/hosts/telegram/photochan/7.jpg', source_url: 'https://t.me/photochan/7' }, 'адрес в бакете и ссылка на публикацию');
  assert.deepEqual((await (await app.request(`/hosts/${h!.id}`)).json() as HostItem).photos, shown, 'на странице организатора — те же фото');
});

test('переписка: бот пишет всё в базу, админ отвечает и берёт диалог на себя', async () => {
  await db.execute(sql`truncate conversations cascade`);
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const inbox = async () => (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;
  const write = async (text: string) => {
    sent.length = 0;
    await handleUpdate(db, botMessage(71, text));
    return sent.filter(([method, b]) => (method === 'sendMessage' || method === 'sendPhoto') && b.chat_id === 71).map(([, b]) => b.text ?? b.caption); // без оповещений нам самим
  };

  assert.equal((await call(tma(71, 'Аня'), 'GET', '/admin/inbox')).status, 403, 'не админ');

  // /start — справка без пометки; вопрос, на который бот ответил отказом, ждёт нас.
  assert.deepEqual(await write('/start'), [REPLIES.welcome]);
  assert.equal((await inbox()).conversations[0]!.attention, null);
  assert.deepEqual(await write('Как записаться на покер?'), [REPLIES.unavailable]);
  let feed = await inbox();
  assert.equal(feed.me, await uid(70));
  assert.deepEqual(feed.conversations.map((c) => [c.peer_id, c.peer_name, c.mode, c.attention]), [[71, 'Аня', 'agent', 'Бот не ответил']]);
  assert.deepEqual([feed.conversations[0]!.kind, feed.conversations[0]!.stage], ['guest', 'bot']);
  assert.deepEqual(feed.messages.map((m) => [m.direction, m.author, m.text, m.status]), [
    ['out', 'bot', REPLIES.unavailable, 'sent'],
    ['in', 'user', 'Как записаться на покер?', 'received'],
    ['out', 'bot', REPLIES.welcome, 'sent'],
    ['in', 'user', '/start', 'received'],
  ]);

  // Отвечаем сами: сообщение уходит через бота, диалог наш, пометка снята.
  const id = feed.conversations[0]!.id;
  sent.length = 0;
  assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Привет! Сейчас помогу.' })).status, 204);
  assert.deepEqual(sent.map(([m, b]) => [m, b.chat_id, b.text]), [['sendMessage', 71, 'Привет! Сейчас помогу.']]);
  feed = await inbox();
  assert.deepEqual([feed.conversations[0]!.mode, feed.conversations[0]!.attention], ['human', null]);
  assert.deepEqual([feed.messages[0]!.author, feed.messages[0]!.status], [`admin:${await uid(70)}`, 'sent']);

  // Пока диалог наш, бот молчит, а новое сообщение снова ждёт нас.
  assert.deepEqual(await write('Спасибо, жду'), []);
  assert.deepEqual(sent.map(([, b]) => [b.chat_id, b.text.split('\n')[0]]), [[70, 'Аня (@u71) ждёт человека: Ответил вам']], 'нам пришло оповещение');
  assert.match(sent[0]![1].text, /\/admin\/\?c=[0-9a-f-]{36}$/, 'ссылка ведёт прямо в диалог');
  assert.equal((await inbox()).conversations[0]!.attention, 'Ответил вам');
  const thread = (await (await call(admin, 'GET', `/admin/conversations/${id}/messages`)).json()) as Message[];
  assert.deepEqual(thread.map((m) => m.text).slice(-2), ['Привет! Сейчас помогу.', 'Спасибо, жду']);

  // Вернули боту — он снова отвечает.
  const back = await call(admin, 'PATCH', `/admin/conversations/${id}`, { mode: 'agent', attention: null });
  assert.deepEqual([((await back.json()) as Conversation).mode, back.status], ['agent', 200]);
  assert.deepEqual(await write('А сегодня что-нибудь есть?'), [REPLIES.unavailable]);

  // Те же операции через MCP — так работает Hermes. Не админу инструменты переписки не видны.
  const mcp = async (auth: string, method: string, params?: object) =>
    ((await (await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })).json()) as { result: any }).result;
  const toolNames = async (auth: string) => (await mcp(auth, 'tools/list')).tools.map((t: { name: string }) => t.name);
  assert.ok(!(await toolNames(tma(71, 'Аня'))).includes('admin_messages_send'));
  assert.ok((await toolNames(admin)).includes('admin_messages_send'));
  const tool = async (name: string, args: object) => JSON.parse((await mcp(admin, 'tools/call', { name, arguments: args })).content[0].text);
  assert.deepEqual((await tool('admin_conversations_list', { waiting_only: true })).map((c: Conversation) => c.id), [id]);
  sent.length = 0;
  await tool('admin_messages_send', { conversation_id: id, text: 'Сегодня в 19:00 покер, записать?' });
  assert.deepEqual(sent.map(([, b]) => b.text), ['Сегодня в 19:00 покер, записать?']);
  // Обложки: иллюстратор видит события без проверки, оставляет фото анонса; чужой адрес картинки не скачиваем.
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  const starts_at = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'telegram:danangevent/5#0', channel: 'danangevent', status: 'published' as const, starts_at, signup_url: 'https://t.me/x', announcement: { url: 'https://t.me/danangevent/5' },
    event: { title: 'Баня', description: 'Парим', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: ['баня'], telegram_username: 'igor', whatsapp_phone: null, url: null, topic: 'баня' },
  });
  const [photo] = await db.insert(photos).values({ event_id: 'danangevent-5-0', source: 'telegram:danangevent/5', data: Buffer.from([0xff, 0xd8, 1]) }).returning();
  const cover = `${settings.publicUrl}/api/photos/${photo!.id}`;
  assert.deepEqual(await tool('admin_covers_list', {}), [{ id: 'danangevent-5-0', title: 'Баня', description: 'Парим', topic: 'баня', tags: ['баня'], place: null, photo_url: cover }]);
  assert.deepEqual(await tool('admin_covers_set', { id: 'danangevent-5-0', image_url: 'https://evil.example/x.png' }), { error: 'bad_image_url' });
  assert.deepEqual(await tool('admin_covers_set', { id: 'danangevent-5-0' }), { cover_url: cover });
  assert.deepEqual(await tool('admin_covers_list', {}), []);
  assert.equal(((await (await app.request('/collected-events')).json()) as CollectedEventItem[])[0]!.cover_url, cover);
  assert.ok(!(await toolNames(tma(71, 'Аня'))).includes('admin_covers_set'));

  // Ролик: заказ уходит роли illustrator вместе с фото анонса, ссылка сохраняется; второй раз и сверх лимита — отказ.
  assert.deepEqual(await tool('admin_videos_request', { id: 'danangevent-5-0' }), { error: 'illustrator_off' });
  settings.illustratorUrl = 'http://illustrator.test';
  const draw = illustrator.ask;
  let task = '';
  illustrator.ask = async (t) => ((task = t), { cover_url: null, video_url: 'https://files-cdn.x.ai/abc/file_1.mp4', keep: false });
  assert.deepEqual(await tool('admin_videos_request', { id: 'danangevent-5-0' }), { started: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(task.includes('"title":"Баня"') && task.includes(cover), 'роль получает данные события и фото анонса');
  assert.match(task, /"look":\{"colour":[1-8]\}/, 'главный цвет обложки — от id события');
  assert.ok(task.startsWith('Обложка уже готова'), 'обложку проверили — роль снимает только ролик');
  assert.equal(((await (await app.request('/collected-events/danangevent-5-0')).json()) as CollectedEventItem).video_url, 'https://files-cdn.x.ai/abc/file_1.mp4');
  assert.deepEqual(await tool('admin_videos_request', { id: 'danangevent-5-0' }), { error: 'video_exists' });
  settings.illustratorDailyLimit = 1;
  await insertCollected({
    external_id: 'telegram:danangevent/6#0', channel: 'danangevent', status: 'published' as const, starts_at, signup_url: 'https://t.me/x', announcement: { url: 'https://t.me/danangevent/6' },
    event: { title: 'Йога', description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: 'anna', whatsapp_phone: null, url: null },
  });
  assert.deepEqual(await tool('admin_videos_request', { id: 'danangevent-6-0' }), { error: 'video_limit' });
  assert.deepEqual(parseIllustration('cover: https://files-cdn.x.ai/a/b_1.png\nvideo: https://files-cdn.x.ai/c/d_2.mp4'),
    { cover_url: 'https://files-cdn.x.ai/a/b_1.png', video_url: 'https://files-cdn.x.ai/c/d_2.mp4', keep: false });
  assert.deepEqual(parseIllustration('cover: https://evil.example/x.png\n[[не получилось: нет фото]]'), { cover_url: null, video_url: null, keep: false }, 'чужие адреса не берём');
  assert.deepEqual(parseIllustration('cover: keep'), { cover_url: null, video_url: null, keep: true });
  // Модерация: новое событие ждёт решения и нигде не видно; одобренное выходит в ленту после обработки.
  const moderated = { ...{ channel: 'danangevent', starts_at, signup_url: 'https://t.me/x', announcement: { url: 'https://t.me/danangevent/7' } },
    external_id: 'telegram:danangevent/7#0',
    event: { title: 'Чай', description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: 'tea', whatsapp_phone: null, url: null } };
  await insertCollected(moderated);
  const inFeed = async () => ((await (await app.request('/collected-events')).json()) as CollectedEventItem[]).some((e) => e.id === 'danangevent-7-0');
  const adminEvents = async () => (await (await call(admin, 'GET', '/admin/collected-events')).json()) as { id: string; status: string }[];
  assert.equal((await adminEvents())[0]!.id, 'danangevent-7-0', 'ждущие решения — сверху');
  assert.deepEqual([await inFeed(), (await app.request('/collected-events/danangevent-7-0')).status], [false, 404]);
  assert.deepEqual(await tool('admin_videos_request', { id: 'danangevent-7-0' }), { error: 'not_approved' });
  assert.equal((await call(tma(71, 'Аня'), 'GET', '/admin/collected-events')).status, 403);
  // Прошедшие не удаляются: в общем списке их нет, с `before` — есть.
  const past = new Date(Date.now() - 86_400_000);
  await insertCollected({ ...moderated, external_id: 'telegram:danangevent/70#0', starts_at: past, event: { ...moderated.event, starts_at: past.toISOString() } });
  assert.ok(!(await adminEvents()).some((e) => e.id === 'danangevent-70-0'));
  const pastList = (await (await call(admin, 'GET', `/admin/collected-events?before=${encodeURIComponent(new Date().toISOString())}`)).json()) as { id: string }[];
  assert.deepEqual(pastList.map((e) => e.id), ['danangevent-70-0']);
  // Правка без решения: событие остаётся ждать, поля и колонки для выборок меняются, контакт — как у сборщика.
  assert.equal((await call(admin, 'PATCH', '/admin/collected-events/danangevent-7-0', { title: '' })).status, 400);
  const later = new Date(starts_at.getTime() + 3600_000).toISOString().replace('Z', '+00:00');
  const edited = (await (await call(admin, 'PATCH', '/admin/collected-events/danangevent-7-0', { title: 'Чайная церемония', place: null, starts_at: later, telegram_username: '@TeaMaster' })).json()) as AdminCollectedEvent;
  // Время события отдаётся в поясе города, до секунды.
  assert.deepEqual([edited.status, edited.title, edited.telegram_username, edited.description, Math.floor(Date.parse(edited.starts_at) / 1000)],
    ['pending', 'Чайная церемония', 'teamaster', '', Math.floor(Date.parse(later) / 1000)]);
  const [stored] = await db.select().from(eventsTable).where(eq(eventsTable.external_id, 'telegram:danangevent/7#0'));
  assert.deepEqual([stored!.telegram_username, stored!.start_at.toISOString()], ['teamaster', new Date(later).toISOString()]);
  // Одобренное ждёт проверки обложки — лимит роликов на неё не влияет — и выходит в ленту. Правка и решение — одним запросом.
  assert.equal(((await (await call(admin, 'PATCH', '/admin/collected-events/danangevent-7-0', { status: 'approved', price: '200 000 ₫' })).json()) as AdminCollectedEvent).status, 'approved');
  assert.equal(await inFeed(), false);
  illustrator.ask = async (t) => ((task = t), { cover_url: null, video_url: null, keep: true });
  assert.equal(await requestNextCover(db), 'danangevent-7-0', 'сначала одобренные');
  assert.ok(task.startsWith('Проверь обложку') && task.includes('Чайная церемония'));
  assert.equal(await inFeed(), true);
  const [checked] = await db.select().from(eventsTable).where(eq(eventsTable.external_id, 'telegram:danangevent/7#0'));
  assert.ok(checked!.cover_checked_at, 'фото анонса годится — оставлено, обложка проверена');
  assert.equal(((await (await app.request('/collected-events/danangevent-7-0')).json()) as CollectedEventItem).price, '200 000 ₫');
  // Перерисовать: обложка удалена, обработка сброшена; очередь возьмёт событие только через 20 минут.
  await db.update(eventsTable).set({ video_url: 'https://files-cdn.x.ai/a/old.mp4', video_tries: 1 }).where(eq(eventsTable.external_id, 'telegram:danangevent/7#0'));
  await db.insert(photos).values({ event_id: 'danangevent-7-0', source: 'x', data: Buffer.from([0xff, 0xd8]) });
  assert.equal((await call(admin, 'POST', '/admin/collected-events/danangevent-7-0/redo')).status, 204);
  const redone = (await adminEvents()).find((e) => e.id === 'danangevent-7-0') as unknown as CollectedEventItem;
  assert.deepEqual([redone.video_url, redone.cover_url], [null, null]);
  assert.equal(await requestNextVideo(db), null, 'до возврата фото анонса очередь его не берёт');
  assert.equal(await requestNextCover(db), 'danangevent-6-0', 'и очередь обложек тоже — берёт другое');
  // Пока очередь не взяла событие, перерисовку можно отменить: обложка и ролик возвращаются.
  const redoAction = (await lastAction())!;
  assert.deepEqual([redoAction.action, redoAction.undoable], ['admin_collected_events_redo', true]);
  assert.equal((await call(admin, 'POST', `/admin/actions/${redoAction.id}/undo`)).status, 201);
  const restored = (await adminEvents()).find((e) => e.id === 'danangevent-7-0') as unknown as CollectedEventItem;
  assert.equal(restored.video_url, 'https://files-cdn.x.ai/a/old.mp4');
  assert.ok(restored.cover_url);
  // Пачка одним запросом: каждое событие решается и пишется в журнал отдельно, несуществующее не мешает остальным.
  const batch = (await (await call(admin, 'POST', '/admin/collected-events/update-status', { collected_event_ids: ['danangevent-7-0', 'нет-такого'], status: 'rejected' })).json()) as CollectedUpdateStatusResult;
  assert.deepEqual([batch.collected_events.map((e) => [e.id, e.status]), batch.failed], [[['danangevent-7-0', 'rejected']], [{ id: 'нет-такого', error: 'not_found' }]]);
  assert.deepEqual([(await lastAction())!.action, (await lastAction())!.entity_id], ['admin_collected_events_update_status', 'danangevent-7-0']);
  assert.equal((await call(admin, 'POST', '/admin/collected-events/update-status', { collected_event_ids: [], status: 'approved' })).status, 400);
  // Обложка уже проверена — одобренное снова сразу выходит в ленту.
  assert.equal(((await tool('admin_collected_events_update_status', { collected_event_ids: ['danangevent-7-0'], status: 'approved' })) as CollectedUpdateStatusResult).collected_events[0]!.status, 'published');
  // Снять с публикации и удалить.
  assert.equal((await tool('admin_collected_events_update', { collected_event_id: 'danangevent-7-0', status: 'rejected' })).status, 'rejected');
  assert.equal(await inFeed(), false);
  assert.equal((await call(admin, 'DELETE', '/admin/collected-events/danangevent-7-0')).status, 204);
  assert.equal((await adminEvents()).some((e) => e.id === 'danangevent-7-0'), false);

  // Автообход: берёт ближайшее событие без ролика с проверенной обложкой; лимит выбран — тихо пропускает.
  illustrator.ask = async (t) => ((task = t), { cover_url: null, video_url: 'https://files-cdn.x.ai/abc/file_1.mp4', keep: false });
  assert.equal(await requestNextVideo(db), null, 'лимит на сегодня выбран');
  settings.illustratorDailyLimit = 5;
  assert.equal(await requestNextVideo(db), 'danangevent-6-0');
  assert.equal(await requestNextVideo(db), null, 'событий без ролика не осталось');
  // Заказ, оборванный перезапуском API: через 20 минут без ролика повторяем, но только один раз.
  await new Promise((r) => setTimeout(r, 50));
  await db.update(eventsTable).set({ video_url: null, video_at: new Date(Date.now() - 21 * 60_000) }).where(eq(eventsTable.external_id, 'telegram:danangevent/6#0'));
  assert.equal(await requestNextVideo(db), 'danangevent-6-0', 'потерянный заказ повторяется');
  await new Promise((r) => setTimeout(r, 50));
  await db.update(eventsTable).set({ video_url: null, video_at: new Date(Date.now() - 21 * 60_000) }).where(eq(eventsTable.external_id, 'telegram:danangevent/6#0'));
  assert.equal(await requestNextVideo(db), null, 'третьей попытки нет');
  await new Promise((r) => setTimeout(r, 50));
  illustrator.ask = draw;
  settings.illustratorUrl = '';

  const read = await tool('admin_conversations_get', { conversation_id: id });
  assert.deepEqual([read.conversation.mode, read.messages.at(-1).author], ['human', 'agent']);
  assert.deepEqual(await tool('admin_conversations_list', { waiting_only: true }), []);

  // Роль поддержки: на вопрос без даты отвечает она, а не отказ бота; переписку получает целиком.
  await call(admin, 'PATCH', `/admin/conversations/${id}`, { mode: 'agent', attention: null });
  settings.supportUrl = 'http://support.test';
  const perMinute = settings.botMessagesPerMinute;
  settings.botMessagesPerMinute = 100; // ниже человек пишет роли много раз подряд
  const ask = support.ask;
  let asked: Parameters<typeof support.ask>[0] = [];
  support.ask = async (history) => ((asked = history), { text: 'Откройте событие и нажмите «Пойду».', human: null });
  assert.deepEqual(await write('Как отменить запись?'), ['Откройте событие и нажмите «Пойду».']);
  assert.deepEqual(asked.at(-1), { role: 'user', content: 'Как отменить запись?' });
  assert.match(asked[0]!.content, /^Данные сервиса о собеседнике \(Аня\)[\s\S]*События, которые он создал:\n- /, 'роль получает события и записи самого человека');
  assert.ok(asked.some((t) => t.role === 'assistant' && t.content === 'Сегодня в 19:00 покер, записать?'), 'в истории есть прошлые ответы');
  feed = await inbox();
  assert.deepEqual([feed.messages[0]!.author, feed.conversations[0]!.attention], ['agent:support', null]);
  // С билетом из переписки роль работает с событиями самого человека; без верного билета — отказ.
  settings.supportKey = 'support-key-for-tests';
  const ticket = /Билет[^:]*: (\S+)/.exec((await (async () => { await write('Покажи мои события'); return asked[0]!.content; })()))![1]!;
  assert.equal(verifyTicket(ticket), await uid(71), 'в билете — id пользователя, не Telegram id');
  assert.equal(verifyTicket(ticket.replace(/^-?\d+/, String(await uid(70)))), null, 'чужой номер под той же подписью');
  assert.equal(verifyTicket(ticket, Date.now() + 31 * 60_000), null, 'просрочен');
  const made = await tool('person_events_create', { ticket, kind: 'o', name: 'Йога на пляже', start_at: '2027-01-10T07:00:00+07:00', timezone: 'Asia/Ho_Chi_Minh' });
  assert.equal(made.is_host, true);
  assert.ok(made.url.includes(made.event.id));
  assert.ok((await tool('person_events_list', { ticket })).some((e: any) => e.event.name === 'Йога на пляже' && e.is_host), 'в списке событий человека');
  assert.equal((await tool('person_events_update', { ticket, event_id: made.event.id, name: 'Йога на рассвете' })).event.name, 'Йога на рассвете');
  assert.deepEqual(await tool('person_events_list', { ticket: 'подделка' }), { error: 'bad_ticket' });
  // Человек в переписке просит добавить канал: заявка — его (по билету), а не владельца токена.
  assert.equal((await tool('person_sources_add', { ticket, channel: 't.me/anya_events' })).approval_status, 'pending_approval');
  assert.equal((await db.select().from(sources).where(eq(sources.channel, 'anya_events')))[0]!.submitted_by, await uid(71));
  // Человек пишет «пеку медовики» или «делаю массаж»: товар и услуга — его, на его странице мастера, ждут команду.
  const cake = await tool('person_products_create', { ticket, title: 'Медовик порционно', price: '55k', unit: '100 г', category: 'bakery' });
  assert.equal(cake.status, 'pending');
  const [mine] = await db.select().from(hosts).where(eq(hosts.user_id, await uid(71)));
  assert.equal(cake.host_id, mine!.id, 'товар на странице самого человека, а не владельца токена');
  const massage = await tool('person_practices_create', { ticket, title: 'Массаж спины', price: '500k за час' });
  assert.deepEqual([massage.host_id, massage.topic, massage.status], [mine!.id, 'другое', 'pending']);
  // Организатор просит в переписке найти ему учеников: роль запускает разовый поиск за него — по его возможности и лимиту.
  assert.deepEqual(await tool('person_host_searches_run', { ticket, query: 'хотят научиться петь' }), { error: 'feature_off' });
  const featuresBefore = settings.featuresOn;
  settings.featuresOn = [...featuresBefore, 'people_search'];
  try {
    assert.equal((await tool('person_host_searches_run', { ticket, query: 'хотят научиться петь' })).status, 'queued');
    const listed = await tool('person_host_searches_list', { ticket });
    assert.deepEqual([listed.runs_left, listed.entries.find((e: any) => e.status === 'queued')?.query], [0, 'хотят научиться петь']);
    assert.deepEqual((await tool('person_host_searches_matches_list', { ticket })).entries, []);
  } finally {
    settings.featuresOn = featuresBefore;
  }
  const view = (await (await call(tma(71, 'Аня'), 'GET', `/events/${made.event.id}`)).json()) as EventView;
  assert.deepEqual([view.event.name, view.is_host], ['Йога на рассвете', true], 'событие принадлежит человеку, а не владельцу токена');
  settings.supportKey = '';

  // Роль зовёт человека: пометка в админке и сообщение нам; оповещение в переписку не попадает.
  support.ask = async () => parseSupportReply('Передал команде, вам ответят.\n[[человек: жалоба на организатора]]');
  sent.length = 0;
  await handleUpdate(db, botMessage(71, 'Организатор взял деньги и пропал'));
  assert.deepEqual(sent.filter(([m]) => m === 'sendMessage').map(([, b]) => [b.chat_id, b.text.split('\n')[0]]), [
    [71, 'Передал команде, вам ответят.'],
    [70, 'Аня (@u71) ждёт человека: жалоба на организатора'],
  ]);
  feed = await inbox();
  assert.deepEqual([feed.conversations.length, feed.conversations[0]!.attention], [1, 'жалоба на организатора']);
  // Текст с датой бот не разбирает сам: анонс это или вопрос, решает роль.
  support.ask = async () => ({ text: 'В пятницу покер в 19:00.', human: null });
  sent.length = 0;
  await handleUpdate(db, botMessage(71, 'Что будет в пятницу 20 ноября в 19:00?'));
  assert.deepEqual(sent.filter(([m]) => m === 'sendMessage').map(([, b]) => b.text), ['В пятницу покер в 19:00.']);
  // Событие роль показывает пометкой: человек получает текст без неё и карточку с кнопкой в мини-приложение;
  // неизвестный id пропускается, а не превращается в битую карточку.
  const starts = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'telegram:cardchan/1#0', channel: 'cardchan', status: 'published' as const, starts_at: starts, signup_url: '',
    announcement: { url: 'https://t.me/cardchan/1' },
    event: { title: 'Вечер в баньке', description: '', starts_at: starts.toISOString(), ends_at: null, place: 'Банька', address: null, price: '450k', tags: [], telegram_username: null, whatsapp_phone: null, url: null },
  });
  support.ask = async () => parseSupportReply('Привет! Вот что есть сегодня:\n[[событие: cardchan-1-0]]\n[[событие: nope-1-0]]');
  bot.username = 'yaswami_bot';
  try {
    assert.deepEqual(await write('Куда сходить?'), ['Привет! Вот что есть сегодня:', `Вечер в баньке\n🗓 ${collectedWhen(isoInZone(starts, 'Asia/Ho_Chi_Minh'))}\n📍 Банька\n💸 450k`]);
    const card = sent.filter(([m]) => m === 'sendMessage').at(-1)![1];
    assert.equal(card.reply_markup.inline_keyboard[0][0].url, 'https://t.me/yaswami_bot/app?startapp=c_cardchan-1-0', 'кнопка открывает мини-приложение');
  } finally {
    bot.username = null;
  }
  // Модель роли отказала: Hermes отвечает 200 с текстом ошибки — человеку уходит прежний отказ бота, а не эта ошибка.
  support.ask = ask;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    choices: [{ message: { role: 'assistant', content: 'Billing or credits exhausted: HTTP 402' }, finish_reason: 'error' }],
    hermes: { failed: true, error: 'HTTP 402' },
  });
  try {
    assert.deepEqual(await write('Как поменять имя?'), [REPLIES.unavailable]);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Роль отвечает потоком: человек сразу видит «Смотрю, что есть…», потом написанное — без пометок, даже недописанных;
  // готовый ответ уходит обычным сообщением. Второй кусок приходит позже, чем бот показывает черновик.
  const stream = (frames: string[], pauseMs = 0) => new Response(new ReadableStream({
    async start(controller) {
      for (const [i, frame] of frames.entries()) {
        if (i === 1) await new Promise((resolve) => setTimeout(resolve, pauseMs));
        controller.enqueue(new TextEncoder().encode(frame));
      }
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const chunk = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`;
  const drafts = () => sent.filter(([m]) => m === 'sendMessageDraft').map(([, b]) => b.text);
  globalThis.fetch = async () => stream([chunk('Сегодня бачата.\n[[собы'), chunk('тие: cardchan-1-0]]'), 'event: hermes.tool.progress\ndata: {}\n\n', ': keepalive\n\n', 'data: [DONE]\n\n'], 500);
  try {
    const answer = await write('Куда сходить вечером?');
    assert.deepEqual([answer[0], answer.length], ['Сегодня бачата.', 2], 'текст без пометки и карточка события');
    assert.deepEqual(drafts(), [DRAFT_PLACEHOLDER, 'Сегодня бачата.']);
    // Модель отказала посреди потока: текст ошибки человеку не показываем — ни черновиком, ни сообщением.
    globalThis.fetch = async () => stream([
      chunk('Billing or credits exhausted: HTTP 402'),
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'error' }], hermes: { failed: true, error: 'HTTP 402' } })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    assert.deepEqual(await write('Как поменять имя?'), [REPLIES.unavailable]);
    assert.deepEqual(drafts(), [DRAFT_PLACEHOLDER]);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Роль открыта только списку пользователей — остальным прежний отказ бота, роль даже не спрашиваем.
  settings.supportUserIds = [70];
  support.ask = async () => assert.fail('роль не для этого пользователя');
  assert.deepEqual(await write('А мне ответят?'), [REPLIES.unavailable]);
  settings.supportUserIds = [];
  // Роль недоступна — прежний отказ бота.
  support.ask = async () => null;
  assert.deepEqual(await write('Алло?'), [REPLIES.unavailable]);
  // Не больше нескольких сообщений роли в минуту от одного человека: каждый ответ — запрос к ИИ.
  // Сверх лимита — одно «подождите» на окно, дальше молча: ответ на каждое лишнее сообщение занимал бы очередь.
  settings.botMessagesPerMinute = 1;
  resetBotLimits();
  support.ask = async () => ({ text: 'Ответ', events: [], human: null });
  assert.deepEqual(await write('Первый вопрос'), ['Ответ']);
  assert.deepEqual(await write('Ещё вопрос'), [REPLIES.too_often]);
  assert.deepEqual(await write('И ещё'), []);
  settings.botMessagesPerMinute = perMinute;
  support.ask = ask;
  settings.supportUrl = '';
  assert.deepEqual(parseSupportReply('Привет!\n[[человек:]]'), { text: 'Привет!', human: 'Просит человека', events: [] });

  // Telegram не принял сообщение: оно остаётся в ленте как недоставленное, админка получает ошибку.
  const ok = bot.call;
  bot.call = async () => ({ ok: false, error_code: 403, description: 'bot was blocked by the user' });
  assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Вы тут?' })).status, 409);
  bot.call = ok;
  assert.deepEqual([(await inbox()).messages[0]!.text, (await inbox()).messages[0]!.status], ['Вы тут?', 'failed']);
});

test('вложения: голосовое боту и на аккаунт лежит в бакете по папкам, роль получает расшифровку', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  settings.collectorSecret = 'collector-secret';
  const admin = tma(70, 'Админ');
  const puts: string[] = [];
  const heard: string[] = [];
  setBucket({ put: async (key) => (puts.push(key), `https://media.test/${key}`) });
  const realFetch = globalThis.fetch;
  const realCall = bot.call;
  const realTranscribe = transcriber.transcribe;
  const ask = support.ask;
  let asked: SupportTurn[] = [];
  const ogg = Buffer.from('OggS-voice');
  globalThis.fetch = async (input) => (String(input).startsWith('https://api.telegram.org/file/') || String(input).startsWith('https://media.test/') ? new Response(ogg) : realFetch(input));
  bot.call = async (method, body) => (method === 'getFile' ? { ok: true, result: { file_path: 'voice/file_1.oga' } } : (sent.push([method, body]), { ok: true, result: { message_id: 1 } }));
  transcriber.transcribe = async (data, mime, name) => (heard.push(`${mime} ${name} ${data.length}`), 'Где сегодня бачата?');
  support.ask = async (history) => ((asked = history), { text: 'В 19:00 на Ми Кхе.', human: null });
  settings.supportUrl = 'http://support.test';
  try {
    // Голосовое боту: файл в бакете в папке собеседника, расшифровка — в сообщении и в переписке для роли.
    const voice = { file_id: 'v1', file_unique_id: 'u1', duration: 4, mime_type: 'audio/ogg', file_size: ogg.length };
    await handleUpdate(db, botMessage(72, '', { text: undefined, voice }));
    assert.match(puts[0]!, /^inbox\/bot\/72\/[0-9a-f-]{36}\.ogg$/);
    assert.deepEqual(heard, [`audio/ogg voice.ogg ${ogg.length}`]);
    assert.equal(asked.at(-1)!.content, '[голосовое 0:04, расшифровка: Где сегодня бачата?]');
    const feed = (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;
    const msg = feed.messages.find((m) => m.direction === 'in')!;
    assert.equal(msg.text, '');
    assert.deepEqual(msg.meta?.media, [{ type: 'voice', url: `https://media.test/${puts[0]}`, mime_type: 'audio/ogg', duration: 4, file_name: null, transcript: 'Где сегодня бачата?' }]);

    // Фото без подписи ведёт роль: в переписке у неё строка со ссылкой на фото в бакете — по ней она смотрит картинку
    // и заказывает обложку. Следующее сообщение («сделай обложку») роль читает вместе с этим фото.
    sent.length = 0;
    await handleUpdate(db, botMessage(72, '', { text: undefined, photo: [{ file_id: 'p1', file_unique_id: 'pu1', width: 90, height: 90 }] }));
    assert.match(puts[1]!, /^inbox\/bot\/72\/.+\.jpg$/);
    assert.equal(asked.at(-1)!.content, `[фото, ссылка: https://media.test/${puts[1]}]`);
    assert.deepEqual(sent.filter(([m]) => m === 'sendMessage').map(([, b]) => b.text), ['В 19:00 на Ми Кхе.']);
    await handleUpdate(db, botMessage(72, 'На основе этой фотки создай обложку'));
    assert.deepEqual(asked.slice(-3).map((t) => t.content), [`[фото, ссылка: https://media.test/${puts[1]}]`, 'В 19:00 на Ми Кхе.', 'На основе этой фотки создай обложку']);
    const inFeed = ((await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed).messages.find((m) => m.meta?.media?.[0]?.type === 'photo')!;
    assert.equal(messageWithMedia(inFeed.text, inFeed.meta?.media), '[фото]', 'в ленте админки — без ссылки');
    // Альбом: три фото — три сообщения с общим media_group_id, подпись у первого. Роль отвечает один раз,
    // остальные фото ложатся в переписку.
    sent.length = 0;
    const calls: SupportTurn[][] = [];
    support.ask = async (history) => (calls.push(history), { text: 'Создать событие по афише?', human: null });
    for (const [i, caption] of ['Вот афиша', undefined, undefined].entries()) {
      await handleUpdate(db, botMessage(72, '', { text: undefined, caption, media_group_id: 'album1', photo: [{ file_id: `a${i}`, file_unique_id: `au${i}`, width: 90, height: 90 }] }));
    }
    assert.equal(calls.length, 1, 'на альбом — один ответ');
    assert.deepEqual(sent.filter(([m]) => m === 'sendMessage').map(([, b]) => b.text), ['Создать событие по афише?']);
    assert.equal((await db.select().from(messages).where(sql`${messages.meta}->'media'->0->>'type' = 'photo'`)).length, 4, 'все фото альбома в переписке');
    support.ask = async (history) => ((asked = history), { text: 'В 19:00 на Ми Кхе.', human: null });
    // Файл, на который роли смотреть нечего, — заготовка, роль не зовём.
    sent.length = 0;
    asked = [];
    await handleUpdate(db, botMessage(72, '', { text: undefined, document: { file_id: 'd1', file_unique_id: 'du1', mime_type: 'application/pdf', file_name: 'price.pdf' } }));
    assert.deepEqual(sent.filter(([m]) => m === 'sendMessage').map(([, b]) => b.text), [REPLIES.photo]);
    assert.deepEqual(asked, []);

    // Кружок на наш аккаунт: сборщик уже положил его в бакет, API расшифровывает по адресу.
    const [account] = await db.insert(tgAccounts).values({ label: 'Аня', phone: '+84900000009', status: 'active' }).returning();
    const res = await app.request('/internal/account-message', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' },
      body: JSON.stringify({ account_id: account!.id, peer: { id: 556, name: 'Тим', username: null }, direction: 'in', text: '',
        media: [{ type: 'video_note', url: 'https://media.test/inbox/account/556/x.mp4', mime_type: 'video/mp4', duration: 9, file_name: null }] }),
    });
    assert.equal(res.status, 204);
    const [row] = await db.select().from(messages).where(sql`${messages.meta}->'media'->0->>'type' = 'video_note'`);
    assert.equal(row!.meta?.media?.[0]?.transcript, 'Где сегодня бачата?');
    assert.equal(heard.at(-1), `video/mp4 video_note.mp4 ${ogg.length}`);
    const empty = await app.request('/internal/account-message', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' },
      body: JSON.stringify({ account_id: account!.id, peer: { id: 556, name: 'Тим', username: null }, direction: 'in', text: ' ' }),
    });
    assert.equal(empty.status, 400, 'без текста и без вложения — отказ');
  } finally {
    globalThis.fetch = realFetch;
    bot.call = realCall;
    transcriber.transcribe = realTranscribe;
    support.ask = ask;
    settings.supportUrl = '';
    setBucket(null);
  }
});

test('ответ файлом: голосовое уходит голосовым, видео — видео, фото — фото, файл только из нашего бакета', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const puts: { key: string; type: string; size: number }[] = [];
  const realCall = bot.call;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => (String(input).startsWith('https://media.test/') ? new Response(Buffer.from('OggS')) : realFetch(input));
  bot.call = async (method, body) => (sent.push([method, body]), { ok: true, result: { message_id: 1 } });
  const upload = (id: string, query: string, body: Buffer, type: string) =>
    app.request(`/admin/conversations/${id}/media?${query}`, { method: 'POST', headers: { authorization: admin, 'content-type': type }, body: new Uint8Array(body) });
  try {
    await handleUpdate(db, botMessage(73, 'Можно голосом?'));
    const { id } = ((await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed).conversations[0]!;
    // Без бакета файлы класть некуда.
    assert.deepEqual([(await upload(id, 'type=voice', Buffer.from('OggS'), 'audio/ogg')).status], [503]);
    setBucket({ put: async (key, data, type) => (puts.push({ key, type, size: data.length }), `https://media.test/${key}`) });

    // Голосовое в ogg уходит как есть; ответ загрузки — вложение для отправки.
    const res = await upload(id, 'type=voice&duration=3.6', Buffer.from('OggS-voice'), 'audio/ogg');
    assert.equal(res.status, 200);
    const voice = (await res.json()) as OutgoingMedia;
    assert.match(puts[0]!.key, /^inbox\/bot\/73\/[0-9a-f-]{36}\.ogg$/);
    assert.deepEqual(voice, { type: 'voice', url: `https://media.test/${puts[0]!.key}`, mime_type: 'audio/ogg', duration: 4, file_name: null, width: null, height: null });
    assert.equal((await upload(id, 'type=voice', Buffer.from('<html>'), 'text/html')).status, 400, 'не звук — отказ');
    assert.equal((await upload(id, 'type=video', Buffer.alloc(MEDIA_MAX_BYTES + 1), 'video/mp4')).status, 413, 'больше 50 МБ — отказ');
    // 20 МБ с лишним боту можно: Telegram забирает по ссылке только до 20 МБ, поэтому бот загружает файл сам.
    assert.equal((await upload(id, 'type=video', Buffer.alloc(21_000_000), 'video/mp4')).status, 200);

    sent.length = 0;
    assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { media: [voice] })).status, 204);
    assert.deepEqual(sent.map(([m, b]) => [m, { ...b, voice: (b.voice as Blob).type }]), [['sendVoice', { chat_id: 73, voice: 'audio/ogg', duration: 4 }]]);
    const video = (await (await upload(id, 'type=video&duration=12&width=720&height=1280&file_name=clip.mp4', Buffer.from('mp4'), 'video/mp4')).json()) as OutgoingMedia;
    sent.length = 0;
    assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Вот как было', media: [video] })).status, 204);
    assert.deepEqual(sent.map(([m, b]) => [m, { ...b, video: (b.video as Blob).type }]), [['sendVideo', { chat_id: 73, video: 'video/mp4', caption: 'Вот как было', duration: 12, width: 720, height: 1280, supports_streaming: true }]]);
    const thread = (await (await call(admin, 'GET', `/admin/conversations/${id}/messages`)).json()) as Message[];
    assert.deepEqual(thread.slice(-2).map((m) => [m.text, m.meta?.media?.[0]?.type, m.meta?.media?.[0]?.url]), [['', 'voice', voice.url], ['Вот как было', 'video', video.url]]);

    // Фото: любая картинка (PNG-скриншот, WebP) ложится JPEG не больше 2560 px и уходит фото, текст — подписью.
    const png = await sharp({ create: { width: 3000, height: 1500, channels: 4, background: '#3366ff80' } }).png().toBuffer();
    const photo = (await (await upload(id, 'type=photo&file_name=shot.png', png, 'image/png')).json()) as OutgoingMedia;
    assert.deepEqual([puts.at(-1)!.key.endsWith('.jpg'), puts.at(-1)!.type], [true, 'image/jpeg']);
    assert.deepEqual([photo.type, photo.mime_type, photo.width, photo.height, photo.file_name], ['photo', 'image/jpeg', 2560, 1280, 'shot.jpg']);
    assert.equal((await upload(id, 'type=photo', Buffer.from('не картинка'), 'image/png')).status, 422);
    // Длинный скриншот страницы: Telegram не примет фото вытянутее 20:1 — дополняем полями.
    const tall = await sharp({ create: { width: 1000, height: 30000, channels: 3, background: '#000' } }).png().toBuffer();
    const strip = (await (await upload(id, 'type=photo', tall, 'image/png')).json()) as OutgoingMedia;
    assert.deepEqual([strip.width, strip.height], [128, 2560]);
    assert.equal((await upload(id, 'type=photo', png, 'video/mp4')).status, 400, 'не картинка по типу — отказ');
    sent.length = 0;
    assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Афиша', media: [photo] })).status, 204);
    assert.deepEqual(sent.map(([m, b]) => [m, { ...b, photo: (b.photo as Blob).type }]), [['sendPhoto', { chat_id: 73, photo: 'image/jpeg', caption: 'Афиша' }]]);
    const last = ((await (await call(admin, 'GET', `/admin/conversations/${id}/messages`)).json()) as Message[]).at(-1)!;
    assert.deepEqual([last.text, last.meta?.media?.[0]?.type, last.meta?.media?.[0]?.url], ['Афиша', 'photo', photo.url]);

    // Чужой адрес, пустое сообщение и длинная подпись — отказ, в Telegram ничего не ушло.
    sent.length = 0;
    assert.deepEqual((await (await call(admin, 'POST', `/admin/conversations/${id}/messages`, { media: [{ ...voice, url: 'https://evil.example/x.ogg' }] })).json()), { error: 'bad_media_url' });
    assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, {})).status, 400);
    assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'а'.repeat(1025), media: [voice] })).status, 400);
    assert.deepEqual(sent, []);

    // С аккаунта файл встаёт в очередь сборщику вместе с сообщением.
    const [account] = await db.insert(tgAccounts).values({ label: 'Аня', phone: '+84900000010', status: 'active' }).returning();
    const [conv] = await db.insert(conversations).values({ channel: 'account', account_id: account!.id, peer_id: 557, peer_name: 'Тим' }).returning();
    const own = (await (await upload(conv!.id, 'type=voice&duration=2', Buffer.from('OggS'), 'audio/ogg')).json()) as OutgoingMedia;
    assert.match(own.url, /\/inbox\/account\/557\//);
    assert.equal((await call(admin, 'POST', `/admin/conversations/${conv!.id}/messages`, { text: 'Слушайте', media: [own] })).status, 204);
    const [queued] = await db.select().from(messages).where(eq(messages.conversation_id, conv!.id));
    assert.deepEqual([queued!.status, queued!.text, queued!.meta?.account_id, queued!.meta?.media?.[0]?.url], ['queued', 'Слушайте', account!.id, own.url]);
  } finally {
    bot.call = realCall;
    globalThis.fetch = realFetch;
    setBucket(null);
  }
});

/** Рассылка уходит в фоне (afterCommit): ждём, пока все рассылки дойдут до конца. */
async function blastsIdle(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (!(await db.select({ id: blasts.id }).from(blasts).where(eq(blasts.status, 'scheduled'))).length) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('рассылка не закончилась');
}

test('рассылка: ролик мастерам и организаторам — только подтверждённое число, видео грузится в Telegram один раз', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const realCall = bot.call;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => (String(input).startsWith('https://media.test/') ? new Response(Buffer.from('mp4')) : realFetch(input));
  // 9654 заблокировал бота: Telegram откажет. Видео в ответе — с file_id, по нему уходит остальным.
  bot.call = async (method, body: any) => {
    sent.push([method, body]);
    if (body.chat_id === 9654) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' };
    const file = method === 'sendVideo' ? { video: { file_id: 'vid-1' } } : method === 'sendPhoto' ? { photo: [{ file_id: 'small' }, { file_id: 'pic-1' }] } : {};
    return { ok: true, result: { message_id: ++lastMessageId, ...file } };
  };
  setBucket({ put: async (key) => `https://media.test/${key}` });
  const count = async (group = 'hosts') => ((await (await call(admin, 'GET', `/admin/blasts/recipients?recipient_group=${group}`)).json()) as BlastRecipients).recipient_count;
  try {
    assert.equal((await call(tma(9650, 'Гость'), 'GET', '/admin/blasts/recipients?recipient_group=hosts')).status, 403);
    const before = await count();
    // Организатор — свои события; мастер — профиль Host, связанный с ним; гость — ни того ни другого.
    await newEvent(tma(9651, 'Оля'));
    await call(tma(9652, 'Марат'), 'GET', '/me');
    await addHost({ telegram_id: 9652, username: 'marat_massage', name: 'Марат', user_id: await uid(9652) });
    await call(tma(9653, 'Гость'), 'GET', '/me');
    await call(tma(9654, 'Ушёл'), 'GET', '/me');
    await addHost({ telegram_id: 9654, username: 'gone_master', name: 'Ушёл', user_id: await uid(9654) });
    // Забаненный организатор в группу не входит.
    await newEvent(tma(9655, 'Бан'));
    await db.update(users).set({ banned_at: new Date() }).where(eq(users.id, await uid(9655)));
    const total = await count();
    assert.equal(total, before + 3);

    // Видео — в бакет, в папку рассылок; ответ загрузки — вложение для рассылки.
    const up = await app.request('/admin/blasts/media?type=video&duration=37&width=1080&height=1920&file_name=promo.mp4', {
      method: 'POST', headers: { authorization: admin, 'content-type': 'video/mp4' }, body: new Uint8Array(Buffer.from('mp4')),
    });
    assert.equal(up.status, 200);
    const video = (await up.json()) as OutgoingMedia;
    assert.match(video.url, /^https:\/\/media\.test\/blasts\/[0-9a-f-]{36}\.mp4$/);

    // Число не то, что в группе сейчас, чужой адрес видео, длинная подпись, идущая рассылка — ничего не уходит.
    const input = { recipient_group: 'hosts', text: 'Что мы делаем для мастеров — 37 секунд', media: [video] };
    sent.length = 0;
    assert.deepEqual(await (await call(admin, 'POST', '/admin/blasts', { ...input, recipient_count: total + 1 })).json(), { error: 'recipient_count_changed' });
    assert.deepEqual(await (await call(admin, 'POST', '/admin/blasts', { ...input, media: [{ ...video, url: 'https://evil.example/x.mp4' }], recipient_count: total })).json(), { error: 'bad_media_url' });
    assert.equal((await call(admin, 'POST', '/admin/blasts', { ...input, text: 'а'.repeat(1025), recipient_count: total })).status, 400);
    const [running] = await db.insert(blasts).values({ recipient_group: 'hosts', text: 'Другая', recipient_count: 1, sender_id: await uid(70) }).returning();
    assert.deepEqual(await (await call(admin, 'POST', '/admin/blasts', { ...input, recipient_count: total })).json(), { error: 'blast_in_progress' });
    await db.delete(blasts).where(eq(blasts.id, running!.id));
    assert.equal(sent.length, 0, 'в Telegram ничего не ушло');

    const res = await call(admin, 'POST', '/admin/blasts', { ...input, recipient_count: total });
    assert.equal(res.status, 201);
    const blast = (await res.json()) as Blast;
    assert.deepEqual([blast.recipient_group, blast.recipient_count, blast.media?.url], ['hosts', total, video.url]);
    await blastsIdle();

    // Ушло каждому из группы, видео с подписью и кнопкой приложения; гостю и забаненному — нет.
    const videos = sent.filter(([m]) => m === 'sendVideo').map(([, b]) => b);
    const to = videos.map((b) => b.chat_id);
    assert.equal(videos.length, total);
    assert.ok([9651, 9652, 9654].every((id) => to.includes(id)) && !to.includes(9653) && !to.includes(9655), String(to));
    assert.ok(videos.every((b) => b.caption === input.text && b.supports_streaming && b.reply_markup.inline_keyboard[0][0].text === 'Открыть «Я с вами»'));
    // Файл грузится, пока Telegram его не примет; дальше — тот же ролик по file_id.
    const first = videos.findIndex((b) => b.chat_id !== 9654);
    assert.ok(videos[first]!.video instanceof Blob);
    assert.ok(videos.slice(first + 1).every((b) => b.video === 'vid-1'));

    // Итог — в списке рассылок; заблокировавший бота отмечен и в следующую группу не войдёт.
    const list = (await (await call(admin, 'GET', '/admin/blasts')).json()) as BlastList;
    const done = list.entries.find((b) => b.id === blast.id)!;
    assert.deepEqual([done.status, done.sent_count, done.failed_count, !!done.sent_at], ['sent', total - 1, 1, true]);
    assert.equal(await count(), total - 1);
    // Каждое сообщение — в переписке человека, с видео: ответ на рассылку придёт туда же.
    const logged = await db.select().from(messages).where(eq(messages.text, input.text));
    assert.equal(logged.filter((m) => m.status === 'sent' && m.meta?.media?.[0]?.url === video.url).length, total - 1);
    // Журнал: кто отправил, не отменяется.
    const row = (await lastAction())!;
    assert.deepEqual([row.action, row.entity, row.entity_id, row.undoable], ['admin_blasts_create', 'blast', blast.id, false]);

    // «Себе» — только тому, кто отправляет: посмотреть, как сообщение выглядит в Telegram, до рассылки группе.
    assert.equal(await count('me'), 1);
    sent.length = 0;
    assert.equal((await call(admin, 'POST', '/admin/blasts', { recipient_group: 'me', text: 'Проверка', recipient_count: 1 })).status, 201);
    await blastsIdle();
    assert.deepEqual(sent.map(([m, b]) => [m, b.chat_id, b.text]), [['sendMessage', 70, 'Проверка']]);
    // Фото рассылкой: уходит фото с подписью и кнопкой; грузится один раз, дальше — по file_id самого большого размера.
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#fa0' } }).png().toBuffer();
    const pic = (await (await app.request('/admin/blasts/media?type=photo', {
      method: 'POST', headers: { authorization: admin, 'content-type': 'image/png' }, body: new Uint8Array(png),
    })).json()) as OutgoingMedia;
    assert.match(pic.url, /^https:\/\/media\.test\/blasts\/[0-9a-f-]{36}\.jpg$/);
    sent.length = 0;
    const hosts2 = await count();
    assert.equal((await call(admin, 'POST', '/admin/blasts', { recipient_group: 'hosts', text: 'Афиша недели', media: [pic], recipient_count: hosts2 })).status, 201);
    await blastsIdle();
    const photos = sent.filter(([m]) => m === 'sendPhoto').map(([, b]) => b);
    assert.equal(photos.length, hosts2);
    assert.ok(photos.every((b) => b.caption === 'Афиша недели' && b.reply_markup.inline_keyboard[0][0].text === 'Открыть «Я с вами»'));
    assert.ok(photos[0]!.photo instanceof Blob);
    assert.ok(photos.slice(1).every((b) => b.photo === 'pic-1'), 'дальше — по file_id');
    // Все пользователи — и гость; заблокировавший бота и забаненный — нет.
    const everyone = await count('all');
    assert.ok(everyone > total, `${everyone} > ${total}`);
    sent.length = 0;
    assert.equal((await call(admin, 'POST', '/admin/blasts', { recipient_group: 'all', text: 'Всем привет', recipient_count: everyone })).status, 201);
    await blastsIdle();
    const toAll = sent.map(([, b]) => b.chat_id);
    assert.equal(toAll.length, everyone);
    assert.ok([70, 9651, 9652, 9653].every((id) => toAll.includes(id)) && !toAll.includes(9654) && !toAll.includes(9655), String(toAll));
  } finally {
    bot.call = realCall;
    globalThis.fetch = realFetch;
    setBucket(null);
  }
});

test('скрытие: диалог пропадает из списка до следующего сообщения человека, скрытие отменяется', async () => {
  await db.execute(sql`truncate conversations cascade`);
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const one = async () => ((await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed).conversations[0]!;
  await handleUpdate(db, botMessage(71, 'Как записаться на покер?'));
  const { id } = await one();

  // Скрыли — диалог помечен и больше не ждёт нас; отмена возвращает его как был.
  const res = await call(admin, 'PATCH', `/admin/conversations/${id}`, { is_hidden: true });
  assert.equal(res.status, 200);
  let c = await one();
  assert.ok(c.hidden_at, 'скрыт');
  assert.equal(c.attention, null);
  assert.equal((await call(admin, 'POST', `/admin/actions/${(await lastAction())!.id}/undo`)).status, 201);
  c = await one();
  assert.deepEqual([c.hidden_at, c.attention], [null, 'Бот не ответил']);

  // Человек написал снова — диалог сам возвращается в список.
  await call(admin, 'PATCH', `/admin/conversations/${id}`, { is_hidden: true });
  assert.ok((await one()).hidden_at);
  await handleUpdate(db, botMessage(71, '/start'));
  assert.equal((await one()).hidden_at, null);
});

test('аккаунты Telegram: вход по шагам из админки, сообщения с аккаунта, ответ через очередь', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  settings.collectorSecret = 'collector-secret';
  const admin = tma(70, 'Админ');
  const inbox = async () => (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;

  // Новый аккаунт ждёт, пока сборщик запросит код; код раньше времени не принимается.
  assert.equal((await call(tma(71, 'Аня'), 'POST', '/admin/accounts', { label: 'Аня', phone: '+84900000001' })).status, 403);
  assert.equal((await call(admin, 'POST', '/admin/accounts', { label: 'Аня', phone: '8-900' })).status, 400, 'номер не в международном формате');
  const created = await call(admin, 'POST', '/admin/accounts', { label: 'Аня', phone: '+84900000001' });
  const account = (await created.json()) as TgAccount;
  assert.deepEqual([created.status, account.status], [201, 'login_requested']);
  assert.equal((await call(admin, 'POST', '/admin/accounts', { label: 'Дубль', phone: '+84900000001' })).status, 409);
  assert.equal((await call(admin, 'POST', `/admin/accounts/${account.id}/login`, { secret: '12345' })).status, 409);
  // Сборщик запросил код — админ вводит его; наружу ни код, ни сессия не отдаются.
  await db.update(tgAccounts).set({ status: 'login_code', session: 'sealed' }).where(eq(tgAccounts.id, account.id));
  assert.equal((await call(admin, 'POST', `/admin/accounts/${account.id}/login`, { secret: '12345' })).status, 204);
  const [row] = await db.select().from(tgAccounts);
  assert.deepEqual(Object.keys(row!.login!), ['sealed'], 'код лежит в базе только зашифрованным');
  assert.deepEqual(Object.keys((await inbox()).accounts[0]!).sort(), ['cold_paused_until', 'cold_today', 'created_at', 'daily_limit', 'id', 'label', 'last_error', 'phone', 'status']);

  // Сборщик сообщает о личном сообщении на аккаунте: без секрета — отказ.
  const report = (body: object, secret?: string) =>
    app.request('/internal/account-message', { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-collector-secret': secret } : {}) }, body: JSON.stringify(body) });
  const incoming = { account_id: account.id, peer: { id: 555, name: 'Тим', username: 'tim_poker' }, direction: 'in', text: 'А что это за сервис?' };
  assert.equal((await report(incoming)).status, 403);
  assert.equal((await report(incoming, 'wrong-secret-0000')).status, 403);
  sent.length = 0;
  assert.equal((await report(incoming, 'collector-secret')).status, 204);
  let feed = await inbox();
  assert.deepEqual(feed.conversations.map((c) => [c.channel, c.account_id, c.peer_name, c.attention]), [['account', account.id, 'Тим', 'Написал на аккаунт']]);
  assert.deepEqual(sent.map(([, b]) => [b.chat_id, b.text.split('\n')[0]]), [[70, 'Тим (@tim_poker) ждёт человека: Написал на аккаунт']]);

  // Ответ из админки не идёт через бота: ложится в очередь, её заберёт сборщик.
  const id = feed.conversations[0]!.id;

  // Тим набирает ещё одно сообщение — админка видит это в потоке /admin/live сразу, без опроса.
  const live = sseEvents((await call(admin, 'GET', '/admin/live')).body!);
  const next = async (name: string) => {
    for (;;) {
      const { value } = await live.next();
      if (value!.event === name) return JSON.parse(value!.data) as unknown;
    }
  };
  assert.deepEqual(await next('typing'), [], 'сразу — кто пишет сейчас');
  const typing = (body: object) => app.request('/internal/account-typing', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' }, body: JSON.stringify(body),
  });
  assert.equal((await typing({ account_id: account.id, peer_id: 555 })).status, 204);
  assert.deepEqual(await next('typing'), [{ conversation_id: id, who: 'user', agent: null, text: null }]);
  assert.equal((await typing({ account_id: account.id, peer_id: 556 })).status, 204, 'диалога нет — показывать негде, но и не ошибка');
  // Сообщение пришло — «печатает» снят, и лента перечитывается.
  assert.equal((await report({ ...incoming, text: 'И сколько стоит?' }, 'collector-secret')).status, 204);
  assert.deepEqual(await next('typing'), []);
  assert.equal(await next('changed'), null);
  await live.return(undefined);
  await db.delete(messages).where(eq(messages.text, 'И сколько стоит?'));
  feed = await inbox();
  sent.length = 0;
  // Пока вход в аккаунт не закончен, сборщик с него не шлёт: сообщение осталось бы в очереди, поэтому отказ.
  const early = await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Каталог событий Дананга.' });
  assert.deepEqual([early.status, ((await early.json()) as { error: string }).error], [409, 'account_unavailable']);
  await db.update(tgAccounts).set({ status: 'active' }).where(eq(tgAccounts.id, account.id));
  assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Каталог событий Дананга.' })).status, 204);
  assert.deepEqual(sent, []);
  feed = await inbox();
  assert.deepEqual([feed.messages[0]!.status, feed.messages[0]!.author, feed.conversations[0]!.mode, feed.conversations[0]!.attention], ['queued', `admin:${await uid(70)}`, 'human', null]);

  // Ответили прямо из Telegram — сообщение в ленте, диалог ведём мы.
  await call(admin, 'PATCH', `/admin/conversations/${id}`, { mode: 'agent' });
  assert.equal((await report({ ...incoming, direction: 'out', text: 'Пишу с телефона' }, 'collector-secret')).status, 204);
  feed = await inbox();
  assert.deepEqual([feed.messages[0]!.text, feed.messages[0]!.author, feed.conversations[0]!.mode], ['Пишу с телефона', 'admin', 'human']);

  // Аккаунт удалили: диалог остался, но ответить не с чего.
  assert.equal((await call(admin, 'DELETE', `/admin/accounts/${account.id}`)).status, 204);
  assert.equal((await call(admin, 'POST', `/admin/conversations/${id}/messages`, { text: 'Вы тут?' })).status, 409);
  settings.collectorSecret = '';
});

test('лимит аккаунта: первых сообщений за сутки не больше daily_limit, ответы без лимита', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const [account] = await db.insert(tgAccounts).values({ label: 'Аня', phone: '+84900000031', status: 'active' }).returning();
  assert.equal(account!.daily_limit, 20, 'по умолчанию');
  assert.equal((await call(admin, 'PATCH', `/admin/accounts/${account!.id}`, { daily_limit: -1 })).status, 400);
  const patched = (await (await call(admin, 'PATCH', `/admin/accounts/${account!.id}`, { daily_limit: 1 })).json()) as TgAccount;
  assert.deepEqual([patched.label, patched.daily_limit, patched.cold_today], ['Аня', 1, 0]);

  const dialog = async (peer_id: number) =>
    (await db.insert(conversations).values({ channel: 'account', account_id: account!.id, peer_id, peer_name: `Человек ${peer_id}` }).returning())[0]!.id;
  const send = (id: string, text: string) => call(admin, 'POST', `/admin/conversations/${id}/messages`, { text });
  const [first, second, wrote] = [await dialog(601), await dialog(602), await dialog(603)];
  await db.insert(messages).values({ conversation_id: wrote, direction: 'in', author: 'user', text: 'Привет, что за сервис?', status: 'received' });

  assert.equal((await send(first, 'Здравствуйте!')).status, 204);
  const blocked = await send(second, 'Здравствуйте!');
  assert.deepEqual([blocked.status, ((await blocked.json()) as { error: string }).error], [409, 'daily_limit']);
  assert.equal((await send(first, 'Напомню о себе')).status, 409, 'повтор без ответа — тоже первое сообщение');
  assert.equal((await send(wrote, 'Это каталог событий')).status, 204, 'человек написал сам — отвечаем без лимита');
  assert.equal((await send(wrote, 'И ещё')).status, 204);
  const [listed] = (await (await call(admin, 'GET', '/admin/inbox')).json() as InboxFeed).accounts;
  assert.deepEqual([listed!.cold_today, listed!.daily_limit], [1, 1]);

  // Человек ответил на первое сообщение — дальше с ним без лимита.
  await db.insert(messages).values({ conversation_id: first, direction: 'in', author: 'user', text: 'Да?', status: 'received' });
  assert.equal((await send(first, 'Рассказываю')).status, 204);
  // Telegram ограничил аккаунт (PEER_FLOOD, паузу ставит сборщик): первые сообщения — нет, ответы — да; команда снимает паузу.
  await call(admin, 'PATCH', `/admin/accounts/${account!.id}`, { daily_limit: 20 });
  await db.update(tgAccounts).set({ cold_paused_until: new Date(Date.now() + 86_400_000) }).where(eq(tgAccounts.id, account!.id));
  const paused = await send(await dialog(604), 'Здравствуйте!');
  assert.deepEqual([paused.status, ((await paused.json()) as { error: string }).error], [409, 'account_limited']);
  assert.equal((await send(wrote, 'Отвечаю и в паузу')).status, 204);
  const lifted = (await (await call(admin, 'PATCH', `/admin/accounts/${account!.id}`, { cold_paused_until: null })).json()) as TgAccount;
  assert.equal(lifted.cold_paused_until, null);
  assert.equal((await send(await dialog(605), 'Здравствуйте!')).status, 204);
});

test('темы: список из базы; команда добавляет, правит и выключает; метки переводят события; иконка', async () => {
  settings.adminIds = [ADMIN];
  const admin = tma(ADMIN, 'Админ');
  const guest = tma(1300, 'Гость');
  const listed = async () => (await (await app.request('/topics')).json()) as TopicItem[];
  const first = await listed();
  assert.deepEqual([first.length, first[0]!.name, first[0]!.slug, first[0]!.color, first[0]!.icon_url], [12, 'баня', 'banya', '#e0442e', null], 'первые темы завела миграция');
  assert.deepEqual((await mcpCall(guest, 'topics_list', {})).body, first);

  const starts_at = new Date(Date.now() + 86_400_000);
  const add = (n: number, tag: string, topic = 'другое') => insertCollected({
    external_id: `telegram:topicchan/${n}#0`, channel: 'topicchan', status: 'published', starts_at, signup_url: '', announcement: { url: `https://t.me/topicchan/${n}` }, telegram_username: `host${n}`,
    event: { title: `Событие ${n}`, description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [tag], telegram_username: `host${n}`, whatsapp_phone: null, url: null, topic },
  });
  await add(1, 'Цигун');
  for (const n of [2, 3, 4]) await add(n, 'падел');
  await add(5, 'йога', 'йога'); // с темой — не кандидат

  // Кандидаты: метки событий без темы.
  const candidates = async () => ((await mcpCall(admin, 'admin_topics_candidates', { min_events: 1 })).body as TopicCandidate[]).map((c) => [c.tag, c.events_count, c.hosts_count]);
  assert.deepEqual(await candidates(), [['падел', 3, 3], ['цигун', 1, 1]]);
  assert.deepEqual(((await (await call(admin, 'GET', '/admin/topics/candidates')).json()) as TopicCandidate[]).map((c) => c.tag), ['падел'], 'по умолчанию — от трёх событий');

  // Новая тема: видна всем, событие с её меткой переходит в неё, на неё можно подписаться.
  const input = { name: 'Цигун', slug: 'qigong', emoji: '☯️', color: '#0D9488', what: 'Медленные движения.', why: 'Приходят замедлиться.', first: 'Удобная одежда.', not_for: 'Спросите ведущего.', tags: ['цигун', 'тайцзи'] };
  assert.equal((await call(guest, 'POST', '/admin/topics', input)).status, 403);
  const created = (await (await call(admin, 'POST', '/admin/topics', input)).json()) as AdminTopic;
  assert.deepEqual([created.name, created.color, created.origin, created.enabled, created.has_icon, created.icon_url, created.events_count], ['цигун', '#0d9488', 'team', true, false, null, 1]);
  assert.equal((await call(admin, 'POST', '/admin/topics', input)).status, 409, 'имя занято');
  assert.equal((await call(admin, 'POST', '/admin/topics', { ...input, name: 'другое', slug: 'other2' })).status, 400, '«другое» — не тема');
  assert.equal((await listed()).at(-1)!.name, 'цигун');
  assert.equal(((await (await app.request('/collected-events/topicchan-1-0')).json()) as CollectedEventItem).topic, 'цигун');
  assert.equal((await call(guest, 'PATCH', '/me', { subscribed_topics: ['цигун'] })).status, 200);
  assert.deepEqual(await candidates(), [['падел', 3, 3]], 'метка темы больше не кандидат');
  assert.equal(((await mcpCall(admin, 'admin_topics_list', {})).body as AdminTopic[]).length, 13);

  // Иконка: предмет на белом фоне → PNG 192×192 с прозрачным фоном, адрес меняется вместе с ней.
  const red = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).composite([{ input: red }]).png().toBuffer();
  const icon_url = `data:image/png;base64,${png.toString('base64')}`;
  const drawn = (await mcpCall(admin, 'admin_topics_update', { name: 'цигун', icon_url, what: 'Медленные движения в ритме дыхания.' })).body as AdminTopic;
  assert.match(drawn.icon_url!, /^\/api\/topics\/qigong\/icon\?v=\d+$/);
  assert.deepEqual([drawn.has_icon, drawn.what], [true, 'Медленные движения в ритме дыхания.']);
  const served = await app.request(drawn.icon_url!.replace('/api', ''));
  assert.equal(served.headers.get('content-type'), 'image/png');
  const { data, info } = await sharp(Buffer.from(await served.arrayBuffer())).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels, data[3], data[(96 * 192 + 96) * 4 + 3]], [192, 192, 4, 0, 255], 'угол прозрачный, предмет — нет');
  assert.equal((await (await call(admin, 'PATCH', '/admin/topics/цигун', { icon_url: 'https://example.com/x.png' })).json() as { error: string }).error, 'bad_image_url');

  // Теме без иконки её рисует иллюстратор; первым темам (иконки в сборке) — не нужно.
  await db.update(topicsTable).set({ icon: null, icon_at: null }).where(eq(topicsTable.name, 'цигун'));
  const draw = illustrator.ask;
  let task = '';
  settings.illustratorUrl = 'http://illustrator.test';
  illustrator.ask = async (t) => (task = t, { cover_url: icon_url, video_url: null, keep: false });
  try {
    assert.equal(await requestNextTopicIcon(db), 'цигун');
    assert.match(task, /topic-icon[\s\S]*"name":"цигун"/);
    assert.equal(await requestNextTopicIcon(db), null, 'все с иконками');
    assert.ok((await listed()).at(-1)!.icon_url);
  } finally {
    illustrator.ask = draw;
    settings.illustratorUrl = '';
  }

  // Метка, ставшая заметной внутри широкой темы (10 событий у 5 организаторов), — тоже кандидат; выделенная тема
  // забирает её события, а подписанные на широкую тему получают и новую.
  for (let n = 10; n < 20; n++) await add(n, 'Мафия', 'игры');
  await add(20, 'квиз', 'игры'); // одного события мало
  const inner = ((await mcpCall(admin, 'admin_topics_candidates', {})).body as TopicCandidate[]).find((c) => c.inside);
  assert.deepEqual([inner?.tag, inner?.inside, inner?.events_count, inner?.hosts_count, inner?.inside_events_count], ['мафия', 'игры', 10, 10, 11]);
  assert.equal((await call(guest, 'PATCH', '/me', { subscribed_topics: ['игры'] })).status, 200);
  const mafia = { ...input, name: 'мафия', slug: 'mafia', tags: ['мафия'] };
  assert.equal((await call(admin, 'POST', '/admin/topics', { ...mafia, split_from: 'нет такой' })).status, 404);
  const split = (await (await call(admin, 'POST', '/admin/topics', { ...mafia, split_from: 'игры' })).json()) as AdminTopic;
  assert.equal(split.events_count, 10, 'события с меткой ушли из «игр» в новую тему');
  assert.equal(((await (await app.request('/collected-events/topicchan-20-0')).json()) as CollectedEventItem).topic, 'игры', 'остальные остались');
  assert.deepEqual(((await (await call(guest, 'GET', '/me')).json()) as Me).subscribed_topics, ['игры', 'мафия']);

  // Выключенная тема уходит из списка и подписок; событие хранит её имя.
  const off = (await mcpCall(admin, 'admin_topics_update', { name: 'цигун', enabled: false })).body as AdminTopic;
  assert.equal(off.enabled, false);
  assert.equal((await listed()).length, 13);
  assert.equal((await call(guest, 'PATCH', '/me', { subscribed_topics: ['цигун'] })).status, 400);
  assert.equal((await call(admin, 'PATCH', '/admin/topics/нет такой', { enabled: false })).status, 404);

  await db.execute(sql`delete from events where channel = 'topicchan'`);
  await db.execute(sql`delete from topics where origin <> 'built_in'`);
  await refreshTopics(db);
});

test('подписка на темы: PATCH /me и MCP, сводка новых событий — не чаще раза в сутки и не ночью', async () => {
  const user = tma(1200, 'Зоя');
  const me = async (res: Response | Promise<Response>) => ((await (await res).json()) as Me).subscribed_topics;
  assert.equal(await me(call(user, 'GET', '/me')), null, 'ещё не спрашивали');
  assert.equal((await call(user, 'PATCH', '/me', { subscribed_topics: ['рыбалка'] })).status, 400, 'темы — только из списка Topic');
  assert.deepEqual(await me(call(user, 'PATCH', '/me', { subscribed_topics: ['йога', 'йога', 'баня'] })), ['йога', 'баня']);
  assert.deepEqual((await mcpCall(user, 'users_update_self', { subscribed_topics: ['йога'] })).body.subscribed_topics, ['йога']);
  await db.update(users).set({ timezone: 'UTC' }).where(eq(users.id, await uid(1200)));

  // Полдень UTC через два дня: подписка (сейчас) заведомо старше суток.
  const t0 = new Date(Date.now() + 2 * 86_400_000);
  t0.setUTCHours(12, 0, 0, 0);
  const at = (hours: number) => new Date(t0.getTime() + hours * 3600_000);
  const starts_at = at(24 * 30);
  const add = (n: number, topic: string, status: 'published' | 'pending' = 'published') => insertCollected({
    external_id: `telegram:subchan/${n}#0`, channel: 'subchan', status, starts_at, signup_url: '', announcement: { url: `https://t.me/subchan/${n}` },
    event: { title: `Событие ${n}`, description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, url: null, topic },
  });
  const digests = () => sent.filter(([m, b]) => m === 'sendWidget' && b.chat_id === 1200).map(([, b]) => JSON.parse(b.public_data).t);
  const step = async (now: Date) => (sent.length = 0, await digestTopics(db, now), digests());

  await add(1, 'йога');
  await add(2, 'баня'); // не его тема
  await add(3, 'йога', 'pending'); // не в ленте
  assert.deepEqual(await step(at(0)), ['Событие 1']);
  await add(4, 'йога');
  assert.deepEqual(await step(at(1)), [], 'сутки ещё не прошли');
  assert.deepEqual(await step(at(24)), ['Событие 4'], 'накопленное приходит следующей сводкой, уже показанное не повторяется');
  await add(5, 'йога');
  assert.deepEqual(await step(at(62)), [], 'ночью не пишем');
  assert.deepEqual(await step(at(72)), ['Событие 5']);
  // Сводка — только о событиях города человека: переехал — о событиях нового города.
  await db.execute(sql`insert into cities (id, name, timezone) values ('hanoi', 'Ханой', 'Asia/Ho_Chi_Minh') on conflict do nothing`);
  await db.update(eventsTable).set({ city_id: 'hanoi' }).where(eq(eventsTable.external_id, (await add(7, 'йога').returning())[0]!.external_id!));
  await add(8, 'йога');
  assert.deepEqual(await step(at(96)), ['Событие 8']);
  assert.equal(((await (await call(user, 'PATCH', '/me', { city_id: 'hanoi' })).json()) as Me).city_id, 'hanoi');
  await db.update(eventsTable).set({ published_at: null }).where(eq(eventsTable.external_id, 'telegram:subchan/7#0'));
  assert.deepEqual(await step(at(120)), ['Событие 7']);
  assert.deepEqual(await (await call(user, 'PATCH', '/me', { city_id: 'nowhere' })).json(), { error: 'city_not_found' });
  assert.equal((await mcpCall(user, 'users_update_self', { city_id: 'danang' })).body.city_id, 'danang');
  assert.deepEqual((await mcpCall(user, 'users_get_self', {})).body.subscribed_topics, ['йога'], 'смена города подписку не трогает');
  // Выключил сводку в профиле — не приходит, хотя темы те же; включил — снова приходит.
  assert.deepEqual(((await (await call(user, 'PATCH', '/me', { muted_notifications: ['topic_digest', 'topic_digest'] })).json()) as Me).muted_notifications, ['topic_digest']);
  assert.equal((await call(user, 'PATCH', '/me', { muted_notifications: ['spam'] })).status, 400);
  await add(9, 'йога');
  assert.deepEqual(await step(at(144)), []);
  assert.deepEqual((await mcpCall(user, 'users_update_self', { muted_notifications: [] })).body.muted_notifications, []);
  await add(10, 'йога');
  assert.deepEqual(await step(at(168)), ['Событие 10']);
  // Отписка: строка остаётся — спрашивать заново не будем.
  assert.deepEqual(await me(call(user, 'PATCH', '/me', { subscribed_topics: [] })), []);
  await add(6, 'йога');
  assert.deepEqual(await step(at(192)), []);
  await db.execute(sql`delete from events where channel = 'subchan'`);
  await db.execute(sql`delete from cities where id = 'hanoi'`);
});

test('отзывы: запрос после события, оценка кнопкой, текст ответом, сводка организатору', async () => {
  const { event } = await newEvent(tma(80, 'Миша'));
  for (const id of [80, 81, 82]) await call(tma(id, `G${id}`), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved' });
  await call(tma(84, 'G84'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'maybe' });
  await new Promise((r) => setTimeout(r, 100)); // уведомления о записи уходят с паузой — пусть не мешают
  const labels = () => sent.filter(([m]) => m === 'sendWidget').map(([, b]) => [b.chat_id, JSON.parse(b.public_data).l]).sort();
  const press = (id: number, data: string) => handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id, first_name: `G${id}` }, data } });

  // Событие ещё не прошло — никого не спрашиваем.
  sent.length = 0;
  await requestFeedback(db);
  assert.deepEqual(labels(), []);

  // Закончилось час назад: спрашиваем записанных гостей, один раз; организатора и «думающих» — нет.
  await db.update(eventsTable).set({ start_at: new Date(Date.now() - 4 * 3600e3), end_at: new Date(Date.now() - 3600e3) }).where(eq(eventsTable.id, event.id));
  await requestFeedback(db);
  await requestFeedback(db);
  assert.deepEqual(labels(), [[81, 'Как всё прошло?'], [82, 'Как всё прошло?']]);

  // Оценка: ответ на нажатие и одна просьба написать пару слов; повторное нажатие меняет оценку без новых сообщений.
  sent.length = 0;
  await press(81, `fb:${event.id}:4`);
  await press(81, `fb:${event.id}:5`);
  assert.deepEqual(sent.map(([m]) => m), ['answerCallbackQuery', 'sendMessage', 'answerCallbackQuery']);
  assert.equal(sent[2]![1].text, 'Спасибо! Ваша оценка: ★★★★★');
  const prompt = sent[1]![1];
  assert.deepEqual([prompt.chat_id, prompt.reply_markup.force_reply], [81, true]);
  const [row] = await db.select().from(eventFeedback).where(eq(eventFeedback.user_id, await uid(81)));
  assert.equal(row!.rating, 5);

  // Чужой и несуществующий запрос ничего не сохраняют.
  sent.length = 0;
  await press(83, `fb:${event.id}:1`);
  assert.equal(sent[0]![1].text, 'Этот запрос уже не действует');
  assert.equal((await db.select().from(eventFeedback).where(eq(eventFeedback.rating, 1))).length, 0);

  // Текст — ответом на просьбу бота: это отзыв, а не анонс и не вопрос.
  sent.length = 0;
  await handleUpdate(db, botMessage(81, 'Было здорово, в субботу приду ещё', { reply_to_message: { message_id: row!.prompt_message_id } }));
  assert.deepEqual(sent.map(([m, b]) => [m, b.text]), [['sendMessage', 'Спасибо! Отзыв сохранён, организатор его увидит.']]);

  // Сводка организатору: одна на событие, повторно не уходит; новая оценка — новая сводка.
  const settle = settings.feedbackSettleMs;
  try {
    sent.length = 0;
    await digestFeedback(db);
    assert.deepEqual(labels(), [], 'отзыв только что изменён — ждём');
    settings.feedbackSettleMs = 0;
    await digestFeedback(db);
    await digestFeedback(db);
    assert.deepEqual(labels(), [[80, 'Новый отзыв']]);
    assert.deepEqual(JSON.parse(sent[0]![1].public_data).m, [['⭐', '5,0 из 5 · оценок: 1'], ['💬', 'Аня: ★★★★★ Было здорово, в субботу приду ещё']]);
    sent.length = 0;
    await press(82, `fb:${event.id}:3`);
    await digestFeedback(db);
    assert.deepEqual(JSON.parse(sent.find(([m]) => m === 'sendWidget')![1].public_data).m, [['⭐', '4,0 из 5 · оценок: 2'], ['💬', 'G82: ★★★☆☆']]);
  } finally {
    settings.feedbackSettleMs = settle;
  }

  // На странице события: средняя оценка — всем, сами отзывы — организатору.
  const feedback = async (id: number) => ((await (await call(tma(id, `G${id}`), 'GET', `/events/${event.id}`)).json()) as EventView).feedback;
  assert.deepEqual(await feedback(80), {
    count: 2, average: 4,
    items: [{ user_first_name: 'Аня', rating: 5, comment: 'Было здорово, в субботу приду ещё' }, { user_first_name: 'G82', rating: 3, comment: null }],
  });
  assert.deepEqual(await feedback(82), { count: 2, average: 4, items: [] });
});

test('отзывы на услуги: вопрос через сутки после записи, «не дошёл», ссылка мастера в бота, текст, пересылка и ссылка, репутация и бонус', async () => {
  settings.adminIds = [70]; // команда: ей приходит оповещение о ссылке, она же сверяет отзыв
  const [M, G1, G2, G3, G4, G5] = [9140, 9141, 9142, 9143, 9144, 9145];
  for (const id of [M, G1, G2, G3, G4, G5]) await call(tma(id, `P${id}`), 'GET', '/me');
  const [host] = await addHost({ user_id: await uid(M), telegram_id: M, username: 'fb_master', name: 'Лена', status: 'published' });
  const [massage] = await db.insert(practicesTable).values({ host_id: host!.id, title: 'Тайский массаж', topic: 'телесные практики', category: 'body', status: 'published' }).returning();
  const page = async () => (await (await app.request(`/hosts/${host!.id}`)).json()) as HostItem;
  const labels = () => sent.filter(([m]) => m === 'sendWidget').map(([, b]) => [b.chat_id, JSON.parse(b.public_data).l]).sort();
  const press = (id: number, n: number) => handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id, first_name: `P${id}` }, data: `pfb:${massage!.id}:${n}` } });
  const start = (id: number) => handleUpdate(db, botMessage(id, `/start fb_${host!.id.replaceAll('-', '')}`));
  // Что бот ответил этому человеку; оповещения команде (уходят тем же ботом в другие чаты) сюда не попадают.
  const said = (id: number) => sent.filter(([m, b]) => m === 'sendMessage' && b.chat_id === id).map(([, b]) => b.text);
  assert.deepEqual((await page()).feedback, { count: 0, average: null, attended_count: 0 });

  // Бонус за отзыв назначает сам мастер; у него же ссылка для клиентов. Не мастеру — отказ.
  const self = await call(tma(M, `P${M}`), 'PATCH', '/me/host', { feedback_bonus: '−10% на следующий визит' });
  assert.deepEqual(await self.json(), { host_id: host!.id, name: host!.name, summary: host!.summary, feedback_bonus: '−10% на следующий визит', feedback_url: (await page()).feedback_url });
  assert.ok((await page()).feedback_url.endsWith(bot.username ? `?start=fb_${host!.id.replaceAll('-', '')}` : `/hosts/${host!.id}`));
  assert.deepEqual(await (await call(tma(M, `P${M}`), 'GET', '/me/host')).json(), await (await call(tma(M, `P${M}`), 'PATCH', '/me/host', { feedback_bonus: '−10% на следующий визит' })).json());
  // Своя страница есть у каждого (ADR-0016): у гостя её ещё нет — заводится один раз, и это не страница мастера.
  const own = async () => ((await (await call(tma(G1, `P${G1}`), 'GET', '/me/host')).json()) as { host_id: string }).host_id;
  const [avatar] = await db.insert(photos).values({ user_id: await uid(G1), source: 'avatar', data: Buffer.from([0xff, 0xd8]) }).onConflictDoNothing().returning();
  const guestPage = await own();
  assert.ok(guestPage !== host!.id && guestPage === await own());
  // Фото страницы — его аватар из Telegram, который уже лежит у нас.
  if (avatar) assert.ok((await db.select().from(hosts).where(eq(hosts.id, guestPage)))[0]!.photo_url?.endsWith(`/photos/${avatar.id}`));
  await db.delete(hosts).where(eq(hosts.id, guestPage));
  if (avatar) await db.delete(photos).where(eq(photos.id, avatar.id));
  // Имя и «о себе» человек правит сам; бонус за отзыв при этом не трогается, пустое «о себе» убирает его.
  const about = async (body: object) => (await (await call(tma(M, `P${M}`), 'PATCH', '/me/host', body)).json()) as { name: string; summary: string | null; feedback_bonus: string | null };
  const before = await about({});
  assert.deepEqual(await about({ name: 'Анна', summary: 'Веду массаж' }), { ...before, name: 'Анна', summary: 'Веду массаж' });
  assert.equal(before.feedback_bonus, '−10% на следующий визит');
  assert.equal((await page()).summary, 'Веду массаж');
  assert.equal((await about({ summary: '' })).summary, null);
  assert.equal((await call(tma(M, `P${M}`), 'PATCH', '/me/host', { name: '' })).status, 400);
  await about({ name: before.name, summary: before.summary ?? '' });
  assert.equal((await page()).feedback_bonus, '−10% на следующий визит');

  // Записался только что — не спрашиваем; через сутки — один раз.
  await call(tma(G1, `P${G1}`), 'POST', `/hosts/${host!.id}/practices/signup`, { practice_id: massage!.id });
  sent.length = 0;
  await requestPracticeFeedback(db);
  assert.deepEqual(labels(), []);
  await db.update(practiceSignups).set({ created_at: new Date(Date.now() - 25 * 3600e3) }).where(eq(practiceSignups.user_id, await uid(G1)));
  await requestPracticeFeedback(db);
  await requestPracticeFeedback(db);
  assert.deepEqual(labels(), [[G1, 'Как всё прошло?']]);
  assert.deepEqual(sent.find(([m]) => m === 'sendWidget')![1].reply_markup.inline_keyboard.map((r: unknown[]) => r.length), [5, 1]);

  // «Не дошёл» — ответ без оценки и без просьбы о тексте; чужое нажатие ничего не меняет.
  sent.length = 0;
  await press(G1, 0);
  await press(G2, 5);
  assert.deepEqual(sent.map(([m, b]) => [m, b.text]), [['answerCallbackQuery', 'Понятно, спасибо за ответ!'], ['answerCallbackQuery', 'Этот запрос уже не действует']]);
  const mine = async () => (await db.select().from(practiceFeedback).where(eq(practiceFeedback.user_id, await uid(G1))))[0]!;
  assert.deepEqual([(await mine()).attended, (await mine()).rating, (await mine()).via], [false, null, 'signup']);
  assert.equal((await page()).feedback.count, 0);

  // Передумал и оценил: одна просьба о тексте с правилом видимости и бонусом мастера; текст — ответом на неё.
  sent.length = 0;
  await press(G1, 4);
  await press(G1, 5);
  assert.deepEqual(sent.map(([m]) => m), ['answerCallbackQuery', 'sendMessage', 'answerCallbackQuery']);
  assert.match(sent[1]![1].text, /перешлите сюда[\s\S]*Копировать ссылку[\s\S]*с оценкой 4–5 появится на странице[\s\S]*−10% на следующий визит/);
  sent.length = 0;
  await handleUpdate(db, botMessage(G1, 'Спина прошла за один сеанс', { reply_to_message: { message_id: (await mine()).prompt_message_id } }));
  assert.deepEqual(sent.map(([m, b]) => [m, b.text]), [['sendMessage', 'Спасибо! Отзыв сохранён.']]);

  // По ссылке мастера человек попадает в бота, без записи у нас: `via: invite`. Мастеру — подсказка, а не вопрос.
  sent.length = 0;
  await start(G2);
  assert.deepEqual(labels(), [[G2, 'Как всё прошло?']]);
  sent.length = 0;
  await start(M);
  assert.match(said(M)[0], /для ваших клиентов/);
  assert.deepEqual(labels(), []);

  // Низкая оценка; текст — просто следующим сообщением, не ответом.
  await press(G2, 2);
  sent.length = 0;
  await handleUpdate(db, botMessage(G2, 'Опоздала на час'));
  assert.deepEqual(said(G2), ['Спасибо! Отзыв сохранён.']);
  assert.deepEqual((await page()).feedback, { count: 2, average: null, attended_count: 2 }, 'средняя — от трёх оценок');

  // Ссылка на сообщение с отзывом: прочитать её мы не можем — ждёт команду и до того не видна.
  await start(G3);
  await press(G3, 5);
  sent.length = 0;
  await handleUpdate(db, botMessage(G3, 'Вот мой отзыв t.me/danang_chat/123'));
  assert.deepEqual(said(G3), ['Спасибо! Проверим отзыв по ссылке и покажем его на странице.']);
  assert.ok(sent.some(([m, b]) => m === 'sendMessage' && b.chat_id !== G3 && /сверьте: https:\/\/t\.me\/danang_chat\/123/.test(b.text)), 'команда узнала о ссылке');

  // Пересланное из канала — подлинное: видно сразу, со ссылкой на публикацию.
  await start(G4);
  await press(G4, 4);
  sent.length = 0;
  await handleUpdate(db, botMessage(G4, 'Хожу третий месяц', { forward_origin: { type: 'channel', date: 1794000000, chat: { id: -1001, username: 'lena_massage' }, message_id: 7 } }));
  assert.deepEqual(said(G4), ['Спасибо! Отзыв сохранён.']);

  // Страница мастера: оценки — все, тексты — только «рекомендую» (4–5) и не ждущие проверки; в каталоге — та же репутация.
  const entries = async () => (await page()).feedback_entries.map((f) => [f.rating, f.comment, f.via, f.source_url, f.practice_title]);
  assert.deepEqual((await page()).feedback, { count: 4, average: 4, attended_count: 4 });
  assert.deepEqual(await entries(), [
    [4, 'Хожу третий месяц', 'invite', 'https://t.me/lena_massage/7', 'Тайский массаж'], [5, 'Спина прошла за один сеанс', 'signup', null, 'Тайский массаж'],
  ]);
  const listed = ((await (await app.request('/hosts')).json()) as HostListItem[]).find((h) => h.id === host!.id)!;
  assert.deepEqual(listed.feedback, (await page()).feedback);

  // Команда видит всё, сверяет ссылку и переписывает текст — отзыв появляется; удалённый уходит из репутации.
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const all = (await (await call(admin, 'GET', `/admin/hosts/${host!.id}/feedback`)).json()) as AdminHostFeedback[];
  assert.deepEqual(all.map((f) => [f.user_id, f.rating, f.via, f.attended, f.source_url, !!f.verified_at]).sort(), [
    [await uid(G1), 5, 'signup', true, null, false], [await uid(G2), 2, 'invite', true, null, false],
    [await uid(G3), 5, 'invite', true, 'https://t.me/danang_chat/123', false], [await uid(G4), 4, 'invite', true, 'https://t.me/lena_massage/7', true],
  ].sort());
  assert.equal((await call(tma(G1, `P${G1}`), 'GET', `/admin/hosts/${host!.id}/feedback`)).status, 403);
  const one = `/admin/hosts/${host!.id}/feedback/${massage!.id}`;
  const checked = (await (await call(admin, 'PATCH', `${one}/${await uid(G3)}`, { verified: true, comment: 'Лучший массаж в городе' })).json()) as AdminHostFeedback;
  assert.deepEqual([checked.comment, !!checked.verified_at], ['Лучший массаж в городе', true]);
  assert.deepEqual((await entries()).map((e) => e[1]), ['Хожу третий месяц', 'Лучший массаж в городе', 'Спина прошла за один сеанс']);
  assert.equal((await call(admin, 'PATCH', `${one}/${await uid(G5)}`, { verified: true })).status, 404);

  // Оценки событий мастера входят в ту же репутацию.
  const { event } = await newEvent(tma(M, `P${M}`));
  await db.insert(eventFeedback).values({ event_id: event.id, user_id: await uid(G2), rating: 3 });
  assert.deepEqual((await page()).feedback, { count: 5, average: 3.8, attended_count: 4 });

  // Сводка мастеру — одна, со всеми новыми отзывами, и с низкой оценкой тоже.
  const settle = settings.feedbackSettleMs;
  try {
    settings.feedbackSettleMs = 0;
    sent.length = 0;
    await digestPracticeFeedback(db);
    await digestPracticeFeedback(db);
    assert.deepEqual(labels(), [[M, 'Новые отзывы']]);
    assert.deepEqual(JSON.parse(sent.find(([m]) => m === 'sendWidget')![1].public_data).m[0], ['⭐', '4,0 из 5 · оценок: 4']);
  } finally {
    settings.feedbackSettleMs = settle;
  }

  assert.equal((await call(admin, 'DELETE', `${one}/${await uid(G2)}`)).status, 204);
  assert.equal((await call(admin, 'DELETE', `${one}/${await uid(G2)}`)).status, 404);
  assert.deepEqual((await page()).feedback, { count: 4, average: 4.25, attended_count: 4 });

  // Услуг несколько — бот сначала спрашивает, о какой отзыв; выбор кнопкой присылает вопрос с оценками.
  const [stone] = await db.insert(practicesTable).values({ host_id: host!.id, title: 'Стоун-массаж', topic: 'телесные практики', category: 'body', status: 'published', position: 1 }).returning();
  sent.length = 0;
  await start(G5);
  const choice = sent.find(([m, b]) => m === 'sendMessage' && b.chat_id === G5)![1];
  assert.deepEqual(choice.reply_markup.inline_keyboard.map((r: { text: string }[]) => r[0]!.text), ['Тайский массаж', 'Стоун-массаж']);
  await handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id: G5, first_name: 'G5' }, data: `pfa:${stone!.id}` } });
  assert.deepEqual(labels(), [[G5, 'Как всё прошло?']]);
  const [asked] = await db.select().from(practiceFeedback).where(eq(practiceFeedback.user_id, await uid(G5)));
  assert.deepEqual([asked!.practice_id, asked!.via, asked!.rating], [stone!.id, 'invite', null]);
});

test('голосовой отзыв на услугу: запись под своим адресом и расшифровка; без расшифровки — одна запись; правило оценки то же', async () => {
  settings.adminIds = [70];
  const [M, V1, V2, V3] = [9160, 9161, 9162, 9163];
  for (const id of [M, V1, V2, V3]) await call(tma(id, `V${id}`), 'GET', '/me');
  const [host] = await addHost({ user_id: await uid(M), telegram_id: M, username: 'voice_master', name: 'Ира', status: 'published' });
  const [yoga] = await db.insert(practicesTable).values({ host_id: host!.id, title: 'Йога для спины', topic: 'телесные практики', category: 'body', status: 'published' }).returning();
  const puts: string[] = [];
  const ogg = Buffer.from('OggS-voice');
  const realFetch = globalThis.fetch;
  const realCall = bot.call;
  const realTranscribe = transcriber.transcribe;
  let transcript: string | null = 'Спина больше не болит, спасибо Ире';
  setBucket({ put: async (key) => (puts.push(key), `https://media.test/${key}`) });
  globalThis.fetch = async (input) => (String(input).startsWith('https://api.telegram.org/file/') || String(input).startsWith('https://media.test/') ? new Response(ogg) : realFetch(input));
  bot.call = async (method, body) => (method === 'getFile' ? { ok: true, result: { file_path: 'voice/file_1.oga' } } : (sent.push([method, body]), { ok: true, result: { message_id: ++lastMessageId } }));
  transcriber.transcribe = async () => transcript;
  const said = (id: number) => sent.filter(([m, b]) => m === 'sendMessage' && b.chat_id === id).map(([, b]) => b.text);
  const rate = async (id: number, n: number) => {
    await handleUpdate(db, botMessage(id, `/start fb_${host!.id.replaceAll('-', '')}`));
    await handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id, first_name: `V${id}` }, data: `pfb:${yoga!.id}:${n}` } });
    sent.length = 0;
  };
  const speak = (id: number, extra: object = {}) =>
    handleUpdate(db, botMessage(id, '', { text: undefined, voice: { file_id: 'v1', file_unique_id: 'u1', duration: 7, mime_type: 'audio/ogg', file_size: ogg.length }, ...extra }));
  const entries = async () => ((await (await app.request(`/hosts/${host!.id}`)).json()) as HostItem).feedback_entries;
  try {
    // В вопросе бота прямо сказано, что голосовое услышат все.
    await handleUpdate(db, botMessage(V1, `/start fb_${host!.id.replaceAll('-', '')}`));
    sent.length = 0;
    await handleUpdate(db, { update_id: 1, callback_query: { id: 'q', from: { id: V1, first_name: 'V1' }, data: `pfb:${yoga!.id}:5` } });
    assert.match(said(V1)[0], /запишите голосовое[\s\S]*голосовое услышат все/);

    // Голосовое после оценки: запись лежит отдельно от переписки — в её адресе нет Telegram id; текст — расшифровка.
    sent.length = 0;
    await speak(V1);
    assert.deepEqual(said(V1), ['Спасибо! Голосовой отзыв сохранён: запись и её текст.']);
    const published = puts.find((k) => k.startsWith('feedback/'))!;
    assert.match(published, /^feedback\/[0-9a-f-]{36}\.ogg$/);
    assert.ok(puts.some((k) => k.startsWith(`inbox/bot/${V1}/`)), 'в переписке файл остаётся по своему адресу');
    assert.deepEqual((await entries()).map((f) => [f.rating, f.comment, f.audio_url, f.audio_duration]), [[5, 'Спина больше не болит, спасибо Ире', `https://media.test/${published}`, 7]]);

    // Расшифровать не вышло — отзыв всё равно есть: одна запись.
    transcript = null;
    await rate(V2, 4);
    await speak(V2);
    assert.deepEqual(said(V2), ['Спасибо! Голосовой отзыв сохранён: запись и её текст.']);
    const [silent] = await entries();
    assert.deepEqual([silent!.rating, silent!.comment, !!silent!.audio_url], [4, null, true]);

    // Команда слушает запись и вписывает текст.
    const fixed = await call(tma(70, 'Админ'), 'PATCH', `/admin/hosts/${host!.id}/feedback/${yoga!.id}/${await uid(V2)}`, { comment: 'Занимаюсь второй месяц' });
    assert.equal(((await fixed.json()) as AdminHostFeedback).audio_duration, 7);
    assert.equal((await entries())[0]!.comment, 'Занимаюсь второй месяц');

    // Низкая оценка: запись сохранена для мастера и команды, но всем не играет.
    transcript = 'Было холодно в зале';
    await rate(V3, 2);
    await speak(V3);
    assert.equal((await entries()).length, 2);
    const [low] = await db.select().from(practiceFeedback).where(eq(practiceFeedback.user_id, await uid(V3)));
    assert.deepEqual([low!.comment, !!low!.audio_url], ['Было холодно в зале', true]);

    // Текст после голосового заменяет отзыв целиком: записи больше нет.
    sent.length = 0;
    const [mine] = await db.select().from(practiceFeedback).where(eq(practiceFeedback.user_id, await uid(V1)));
    await handleUpdate(db, botMessage(V1, 'Передумал: напишу текстом', { reply_to_message: { message_id: mine!.prompt_message_id } }));
    assert.deepEqual(said(V1), ['Спасибо! Отзыв сохранён.']);
    assert.deepEqual((await entries()).find((f) => f.comment === 'Передумал: напишу текстом')!.audio_url, null);
  } finally {
    globalThis.fetch = realFetch;
    bot.call = realCall;
    transcriber.transcribe = realTranscribe;
    setBucket(null);
  }
});

test('намерение в ссылке на бота: «добавить» — бот вместо приветствия спрашивает о событии, товаре или услуге', async () => {
  const to = (id: number) => sent.filter(([m, b]) => b.chat_id === id && (m === 'sendMessage' || m === 'sendPhoto')).map(([m, b]) => [m, b.text ?? b.caption]);
  // Метка источника в хвосте (`-s…`) намерению не мешает.
  for (const [param, about] of [['add_event', 'о событии'], ['add_product-sinsta', 'о товаре'], ['add_service', 'об услуге']] as const) {
    sent.length = 0;
    await handleUpdate(db, botMessage(9150, `/start ${param}`));
    const [first, ...rest] = to(9150);
    assert.deepEqual([first![0], rest.length], ['sendMessage', 0], param);
    assert.match(first![1], new RegExp(`^Расскажите ${about}`), param);
  }
  // Незнакомый параметр и голый /start — обычное приветствие.
  for (const text of ['/start add_car', '/start']) {
    sent.length = 0;
    await handleUpdate(db, botMessage(9150, text));
    assert.deepEqual(to(9150), [['sendPhoto', REPLIES.welcome]], text);
  }
});

test('охотник: старое сообщение из чата — черновик в личку, а не ответ в чат', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  settings.hunterUrl = 'http://hunter.test';
  settings.hunterUserIds = [];
  const ask = hunter.ask;
  let asked = '';
  hunter.ask = async (question) => ((asked = question), 'Привет! Видел, ты искала партнёра на бачату. В четверг в 20:00 социалка в Sol & Luna — скинуть подробности?');
  try {
    const sent_at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await recordLead(db, {
      chat: 'DaNang_girls', message_id: 9, url: 'https://t.me/DaNang_girls/9', author: { id: 600, name: 'Аня', username: 'anya_b' },
      text: 'Ищу партнёра на бачату по четвергам', context: [], sent_at, signal: 'seek',
    });
    assert.match(asked, /^Личное сообщение\. Человек писал в чате DaNang_girls 3 дн\. назад\.[\s\S]*Ищет компанию \(Аня\):\nИщу партнёра/);
    const feed = (await (await call(tma(70, 'Админ'), 'GET', '/admin/inbox')).json()) as InboxFeed;
    assert.deepEqual(feed.conversations.map((c) => [c.channel, c.peer_id, c.attention]), [['account', 600, 'Черновик в личку']]);
    const draft = feed.messages.find((m) => m.status === 'draft')!;
    assert.deepEqual(draft.meta, { reason: 'Писал в чате DaNang_girls 3 дн. назад', source_url: 'https://t.me/DaNang_girls/9' }); // без reply_to — уйдёт в личку

    // Просьба об услуге, свежая — ответ в чат, с пометкой «Услуга».
    await db.execute(sql`truncate conversations cascade`);
    await recordLead(db, {
      chat: 'danang_chat', message_id: 11, url: 'https://t.me/danang_chat/11', author: { id: 602, name: 'Оля', username: null },
      text: 'Посоветуйте массажиста', context: [], sent_at: new Date().toISOString(), signal: 'service',
    });
    assert.match(asked, /^Чат: danang_chat[\s\S]*Ищет мастера или услугу \(Оля\):/);
    const serviceFeed = (await (await call(tma(70, 'Админ'), 'GET', '/admin/inbox')).json()) as InboxFeed;
    assert.equal(serviceFeed.messages.find((m) => m.status === 'draft')!.meta?.reason, 'Услуга. Вопрос в чате danang_chat');
    // Ищет, где купить, — ответ в чат, с пометкой «Товар».
    await db.execute(sql`truncate conversations cascade`);
    await recordLead(db, {
      chat: 'danang_chat', message_id: 12, url: 'https://t.me/danang_chat/12', author: { id: 603, name: 'Катя', username: null },
      text: 'Где купить творог?', context: [], sent_at: new Date().toISOString(), signal: 'product',
    });
    assert.match(asked, /^Чат: danang_chat[\s\S]*Ищет, где купить \(Катя\):/);
    const productFeed = (await (await call(tma(70, 'Админ'), 'GET', '/admin/inbox')).json()) as InboxFeed;
    assert.equal(productFeed.messages.find((m) => m.status === 'draft')!.meta?.reason, 'Товар. Вопрос в чате danang_chat');
  } finally {
    hunter.ask = ask;
    settings.hunterUrl = '';
  }
});

test('выбор аккаунта: сообщение и черновик уходят с выбранного аккаунта, диалог переходит на него', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const [blocked, working, away] = await db.insert(tgAccounts).values([
    { label: 'Заблокирован', phone: '+84900000041', status: 'active' },
    { label: 'Рабочий', phone: '+84900000042', status: 'active' },
    { label: 'Не вошёл', phone: '+84900000043', status: 'login_code' },
  ]).returning();
  const [conversation] = await db.insert(conversations).values({ channel: 'account', account_id: blocked!.id, peer_id: 9500, peer_name: 'Даша' }).returning();
  const [draft] = await db.insert(messages).values({
    conversation_id: conversation!.id, direction: 'out', author: 'agent:hunter', text: 'Сегодня бачата', status: 'draft', meta: { reason: 'Вопрос в чате' },
  }).returning();
  const state = async () => {
    const feed = (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;
    return [feed.conversations[0]!.account_id, ...feed.messages.map((m) => [m.status, m.meta?.account_id])];
  };
  const refused = async (path: string, body: object) => {
    const res = await call(admin, 'POST', path, body);
    return [res.status, ((await res.json()) as { error: string }).error];
  };
  const sendPath = `/admin/messages/${draft!.id}/send`;

  // Не вошедший и несуществующий аккаунт выбрать нельзя; диалог остаётся на прежнем.
  assert.equal((await call(admin, 'POST', sendPath, { account_id: 'не uuid' })).status, 400);
  assert.deepEqual(await refused(sendPath, { account_id: away!.id }), [409, 'account_unavailable']);
  assert.deepEqual(await refused(sendPath, { account_id: crypto.randomUUID() }), [409, 'account_unavailable']);
  assert.deepEqual(await state(), [blocked!.id, ['draft', undefined]]);

  // Черновик охотника — с рабочего аккаунта: диалог переходит на него, причина черновика сохраняется.
  assert.equal((await call(admin, 'POST', sendPath, { account_id: working!.id })).status, 204);
  assert.deepEqual(await state(), [working!.id, ['queued', working!.id]]);
  const [queued] = await db.select().from(messages).where(eq(messages.id, draft!.id));
  assert.equal(queued!.meta?.reason, 'Вопрос в чате');

  // Своё сообщение: без выбора — с аккаунта диалога, с выбором — диалог переходит обратно; у сообщения остаётся свой аккаунт.
  const messagesPath = `/admin/conversations/${conversation!.id}/messages`;
  assert.equal((await call(admin, 'POST', messagesPath, { text: 'Придёте?' })).status, 204);
  assert.equal((await call(admin, 'POST', messagesPath, { text: 'Пишу с другого', account_id: blocked!.id })).status, 204);
  assert.deepEqual(await state(), [blocked!.id, ['queued', blocked!.id], ['queued', working!.id], ['queued', working!.id]]);
  assert.deepEqual(await refused(messagesPath, { text: 'Вы тут?', account_id: away!.id }), [409, 'account_unavailable']);

  // Аккаунт диалога удалили — без выбора сообщение уходит с первого рабочего.
  await db.delete(tgAccounts).where(eq(tgAccounts.id, blocked!.id));
  assert.equal((await call(admin, 'POST', messagesPath, { text: 'Мы снова здесь' })).status, 204);
  assert.equal((await state())[0], working!.id);
  // Рабочих аккаунтов нет — отправлять не с чего.
  await db.delete(tgAccounts).where(eq(tgAccounts.id, working!.id));
  assert.deepEqual(await refused(messagesPath, { text: 'Вы тут?' }), [409, 'no_account']);
});

test('охотник: вопрос из чата становится черновиком, который отправляет человек', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  settings.adminIds = [70];
  settings.collectorSecret = 'collector-secret';
  settings.hunterUrl = 'http://hunter.test';
  const admin = tma(70, 'Админ');
  const inbox = async () => (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;
  const lead = { chat: 'danang_chat', message_id: 3, url: 'https://t.me/danang_chat/3', author: { id: 555, name: 'Даша', username: 'dasha_k' }, text: 'Куда сегодня сходить потанцевать?', context: ['Всем привет'] };
  const ask = hunter.ask;
  let asked = '';
  hunter.ask = async (question) => ((asked = question), 'Сегодня в 19:00 бачата с нуля:\nhttps://yaswami.com/e/x');

  // Аккаунта ещё нет: черновик всё равно появляется, но отправить его не с чего.
  await recordLead(db, { ...lead, author: { id: 556, name: 'Никита', username: null } });
  const orphan = (await inbox()).messages.find((m) => m.status === 'draft')!;
  assert.equal((await inbox()).conversations[0]!.account_id, null);
  assert.equal((await call(admin, 'POST', `/admin/messages/${orphan.id}/send`, {})).status, 409);
  const [account] = await db.insert(tgAccounts).values({ label: 'Аня', phone: '+84900000009', status: 'active' }).returning();
  // Аккаунт подключили — тот же черновик уходит с него.
  assert.equal((await call(admin, 'POST', `/admin/messages/${orphan.id}/send`, {})).status, 204);
  assert.equal((await inbox()).conversations[0]!.account_id, account!.id);
  await db.execute(sql`truncate conversations cascade`);

  // Пока роль проверяется, реагируем только на вопросы людей из списка.
  settings.hunterUserIds = [777];
  await recordLead(db, lead);
  assert.equal((await inbox()).conversations.length, 0);
  settings.hunterUserIds = [555];
  sent.length = 0;
  await recordLead(db, lead);
  assert.match(asked, /Чат: danang_chat[\s\S]*- Всем привет[\s\S]*Вопрос \(Даша\):\nКуда сегодня сходить потанцевать\?/);
  let feed = await inbox();
  assert.deepEqual(feed.conversations.map((c) => [c.channel, c.account_id, c.peer_id, c.attention]), [['account', account!.id, 555, 'Черновик ответа в чат']]);
  const draft = feed.messages.find((m) => m.status === 'draft')!;
  assert.deepEqual([draft.author, draft.meta], ['agent:hunter', { reason: 'Вопрос в чате danang_chat', source_url: lead.url, reply_to: { chat: 'danang_chat', message_id: 3 } }]);
  assert.deepEqual(sent.map(([, b]) => b.chat_id), [70], 'нам пришло оповещение, человеку — ничего');

  // Второй вопрос того же человека, пока черновик ждёт, — не дублируем.
  await recordLead(db, { ...lead, message_id: 4 });
  assert.equal((await inbox()).messages.filter((m) => m.status === 'draft').length, 1);

  // Отправляем с правкой: черновик встаёт в очередь с нашим текстом и адресом ответа в чате.
  assert.equal((await call(tma(71, 'Аня'), 'POST', `/admin/messages/${draft.id}/send`, {})).status, 403);
  assert.equal((await call(admin, 'POST', `/admin/messages/${draft.id}/send`, { text: 'Сегодня бачата в 19:00' })).status, 204);
  feed = await inbox();
  assert.deepEqual([feed.messages[0]!.status, feed.messages[0]!.text, feed.messages[0]!.meta?.reply_to?.message_id, feed.conversations[0]!.attention], ['queued', 'Сегодня бачата в 19:00', 3, null]);
  assert.equal((await call(admin, 'POST', `/admin/messages/${draft.id}/send`, {})).status, 409, 'второй раз не отправить');

  // Человек ответил на наш ответ в чате — охотник продолжает разговор: черновик по всей переписке, ответ уйдёт в тот же чат.
  const report = (peer: { id: number; name: string; username: string | null }, text: string, reply_to?: { chat: string; message_id: number }) =>
    app.request('/internal/account-message', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' },
      body: JSON.stringify({ account_id: account!.id, peer, direction: 'in', text, reply_to }),
    });
  const waitDraft = async () => {
    for (let i = 0; i < 50; i++) {
      const found = (await inbox()).messages.find((m) => m.status === 'draft');
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    return assert.fail('черновик ответа не появился');
  };
  const reply = hunter.reply;
  let history: { role: string; content: string }[] = [];
  hunter.reply = async (turns) => ((history = turns), parseSupportReply('150k, записаться можно на странице:\nhttps://yaswami.com/e/x'));
  assert.equal((await report(lead.author, 'А сколько стоит?', { chat: 'danang_chat', message_id: 7 })).status, 204);
  const next = await waitDraft();
  assert.deepEqual([next.author, next.text, next.meta], ['agent:hunter', '150k, записаться можно на странице:\nhttps://yaswami.com/e/x', { reason: 'Ответ в чат', reply_to: { chat: 'danang_chat', message_id: 7 } }]);
  assert.equal((await inbox()).conversations[0]!.attention, 'Черновик ответа в чат');
  assert.match(history[0]!.content, /ещё не заходил/);
  assert.deepEqual(history.slice(1).map((t) => [t.role, t.content]), [
    ['user', '[чат danang_chat] Куда сегодня сходить потанцевать?'], ['assistant', 'Сегодня бачата в 19:00'], ['user', '[чат danang_chat] А сколько стоит?'],
  ]);
  // Написал в личку — ответ тоже в личку. Чужой человек, ответивший нашему аккаунту в чате, в переписку не попадает.
  assert.equal((await report(lead.author, 'А где это?')).status, 204);
  for (let i = 0; i < 50 && (await inbox()).messages.find((m) => m.status === 'draft')?.id === next.id; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await waitDraft()).meta, { reason: 'Ответ человеку' });
  await report({ id: 999, name: 'Прохожий', username: null }, 'вы кто?', { chat: 'danang_chat', message_id: 8 });
  assert.equal((await inbox()).conversations.length, 1);
  await call(admin, 'DELETE', `/admin/messages/${(await waitDraft()).id}`);
  hunter.reply = reply;

  // Через неделю тому же человеку можно ответить снова; отклонённый черновик пропадает.
  await db.execute(sql`update messages set created_at = now() - interval '8 days'`);
  await recordLead(db, { ...lead, message_id: 5 });
  const second = (await inbox()).messages.find((m) => m.status === 'draft')!;
  assert.equal((await call(admin, 'DELETE', `/admin/messages/${second.id}`)).status, 204);
  feed = await inbox();
  assert.deepEqual([feed.messages.some((m) => m.status === 'draft'), feed.conversations[0]!.attention], [false, null]);

  // Роль решила не отвечать — ничего не создаём.
  await db.execute(sql`truncate conversations cascade`);
  hunter.ask = async () => null;
  await recordLead(db, lead);
  assert.equal((await inbox()).conversations.length, 0);

  hunter.ask = ask;
  Object.assign(settings, { hunterUrl: '', hunterUserIds: [], collectorSecret: '' });
});

test('организаторы: запись на событие становится черновиком сообщения, ответ организатора — черновиком ответа', async () => {
  await db.execute(sql`truncate conversations, tg_accounts cascade`);
  await db.execute(sql`delete from events where channel = 'hostchan'`);
  await db.execute(sql`delete from hosts where username = 'marina_yoga'`);
  settings.adminIds = [70];
  settings.collectorSecret = 'collector-secret';
  const admin = tma(70, 'Админ');
  const inbox = async () => (await (await call(admin, 'GET', '/admin/inbox')).json()) as InboxFeed;
  const starts_at = new Date(Date.now() + 3 * 86_400_000);
  const external_id = 'telegram:hostchan/7#0';
  await insertCollected({
    external_id, channel: 'hostchan', status: 'published' as const, starts_at, signup_url: '', announcement: { url: 'https://t.me/hostchan/7' },
    event: { title: 'Йога на рассвете', description: '', starts_at: starts_at.toISOString(), ends_at: null, place: 'Ми Кхе', address: null, price: null, tags: [], telegram_username: 'marina_yoga', whatsapp_phone: null, url: null },
    telegram_username: 'marina_yoga',
  });
  const ask = host.ask;
  let asked: Parameters<typeof host.ask>[0] = [];
  host.ask = async (history) => ((asked = history), parseSupportReply('Марина, здравствуйте. На вашу йогу записался один человек.'));

  // Гость записывается; роль выключена — ничего не происходит.
  assert.equal((await call(tma(71, 'Аня'), 'POST', '/collected-events/hostchan-7-0/signup')).status, 200);
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).conversations.length, 0);

  // Роль включена, но профиль организатора сборщик ещё не собрал — писать некому.
  settings.hostUrl = 'http://host.test';
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).conversations.length, 0);

  await addHost({ telegram_id: 9300, username: 'marina_yoga', name: 'Марина' });
  sent.length = 0;
  await recordHostLead(db, collectedSlug(external_id));
  assert.match(asked[0]!.content, /«Йога на рассвете»[^\n]*записались: 1\. Страница: \S+\/e\/hostchan-7-0[\s\S]*«Это моё»/);
  assert.match(asked[1]!.content, /Марина \(@marina_yoga\)/);
  let feed = await inbox();
  assert.deepEqual(feed.conversations.map((c) => [c.channel, c.peer_id, c.peer_name, c.attention]), [['account', 9300, 'Марина', 'Черновик организатору']]);
  const draft = feed.messages[0]!;
  assert.deepEqual([draft.status, draft.author, draft.meta], ['draft', 'agent:host', { reason: 'На «Йога на рассвете» через нас записались' }]);
  assert.deepEqual([feed.conversations[0]!.kind, feed.conversations[0]!.stage], ['organizer', 'draft'], 'кто это и на каком шаге');
  assert.deepEqual(sent.map(([, b]) => b.chat_id), [70], 'оповещение нам, организатору пока ничего');

  // Вторая запись на то же событие, пока черновик ждёт, — второго черновика нет.
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).messages.length, 1);

  // Отправляем: сообщение уходит в личку (без адреса в чате), диалог остаётся за ролью.
  const [account] = await db.insert(tgAccounts).values({ label: 'Аня', phone: '+84900000019', status: 'active' }).returning();
  // Часы API на секунду впереди часов базы (в проде это разные машины): время сообщений всё равно ставит база,
  // иначе ответ организатора ниже окажется «раньше» нашего сообщения.
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
  try {
    assert.equal((await call(admin, 'POST', `/admin/messages/${draft.id}/send`, {})).status, 204);
  } finally {
    mock.timers.reset();
  }
  feed = await inbox();
  assert.deepEqual([feed.messages[0]!.status, feed.messages[0]!.meta?.reply_to, feed.conversations[0]!.mode, feed.conversations[0]!.account_id], ['queued', undefined, 'agent', account!.id]);
  assert.equal(feed.conversations[0]!.stage, 'contacted');

  // Организатор отвечает на аккаунт — роль готовит черновик ответа, видя всю переписку.
  const report = (text: string) =>
    app.request('/internal/account-message', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' },
      body: JSON.stringify({ account_id: account!.id, peer: { id: 9300, name: 'Марина', username: 'marina_yoga' }, direction: 'in', text }),
    });
  const drafted = async () => {
    for (let i = 0; i < 50; i++) {
      const found = (await inbox()).messages.find((m) => m.status === 'draft');
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    return assert.fail('черновик ответа не появился');
  };
  host.ask = async (history) => ((asked = history), parseSupportReply('Да, это бесплатно.'));
  assert.equal((await report('А это платно?')).status, 204);
  const reply = await drafted();
  assert.equal((await inbox()).conversations[0]!.stage, 'replied');
  // Разделы «Агенты» и «Организаторы»: кто ведёт диалог, что агент сделал, что известно об организаторе.
  assert.equal((await inbox()).conversations[0]!.agent, 'host');
  assert.equal((await call(tma(71, 'Аня'), 'GET', '/admin/overview')).status, 403);
  const overview = (await (await call(admin, 'GET', '/admin/overview')).json()) as AdminOverview;
  assert.deepEqual(overview.agents.find((x) => x.key === 'host'), { key: 'host', enabled: true, conversations: 1, drafts: 1, sent: 1, sent_today: 1 });
  assert.deepEqual(overview.agents.find((x) => x.key === 'hunter'), { key: 'hunter', enabled: false, conversations: 0, drafts: 0, sent: 0, sent_today: 0 });
  const marina = overview.hosts.find((h) => h.username === 'marina_yoga')!;
  assert.deepEqual([marina.name, marina.registered, marina.events, marina.signups, marina.stage, marina.conversation_id], ['Марина', false, 1, 1, 'replied', (await inbox()).conversations[0]!.id]);
  assert.deepEqual([reply.text, reply.meta, (await inbox()).conversations[0]!.attention], ['Да, это бесплатно.', { reason: 'Ответ организатору' }, 'Черновик ответа организатору']);
  assert.deepEqual(asked.slice(1).map((t) => [t.role, t.content]), [['assistant', 'Марина, здравствуйте. На вашу йогу записался один человек.'], ['user', 'А это платно?']]);

  // Новое сообщение заменяет неотправленный черновик; роль зовёт человека — причина видна в «Ждут вас».
  host.ask = async () => parseSupportReply('Передал вопрос команде.\n[[человек: просит убрать событие]]');
  await report('Уберите моё событие из каталога');
  for (let i = 0; i < 50 && (await inbox()).conversations[0]!.attention !== 'просит убрать событие'; i++) await new Promise((r) => setTimeout(r, 20));
  feed = await inbox();
  assert.deepEqual([feed.conversations[0]!.attention, feed.messages.filter((m) => m.status === 'draft').map((m) => m.text)], ['просит убрать событие', ['Передал вопрос команде.']]);

  // Мы забрали диалог себе — роль больше не отвечает.
  await call(admin, 'PATCH', `/admin/conversations/${feed.conversations[0]!.id}`, { mode: 'human' });
  host.ask = async () => assert.fail('диалог ведём мы');
  await report('Вы тут?');

  // Организатор вошёл в сервис — агент своего добился: неотправленное предложение пропадает, новых не будет.
  await db.execute(sql`truncate conversations cascade`);
  host.ask = async () => parseSupportReply('Марина, здравствуйте. На вашу йогу записался один человек.');
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).messages.filter((m) => m.status === 'draft').length, 1);
  assert.equal((await call(tma(9300, 'Марина'), 'GET', '/me')).status, 200); // вход организатора
  feed = await inbox();
  assert.deepEqual([feed.messages.filter((m) => m.status === 'draft').length, feed.conversations[0]!.attention], [0, null]);
  await db.execute(sql`truncate conversations cascade`);
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).conversations.length, 0, 'вошедшему не пишем');
  await db.update(hosts).set({ user_id: null }).where(eq(hosts.telegram_id, 9300));

  // Событие уже подтверждено организатором — писать незачем.
  await db.execute(sql`truncate conversations cascade`);
  await db.update(eventsTable).set({ user_id: await uid(70), platform: 'yaswami' }).where(eq(eventsTable.external_id, external_id));
  await recordHostLead(db, collectedSlug(external_id));
  assert.equal((await inbox()).conversations.length, 0);

  host.ask = ask;
  Object.assign(settings, { hostUrl: '', collectorSecret: '' });
});

test('MCP для оператора: любое событие сервиса, от имени его организатора', async () => {
  settings.adminIds = [70];
  const mcp = async (auth: string, method: string, params?: object) =>
    ((await (await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })).json()) as { result: any }).result;
  const tool = async (auth: string, name: string, args: object) => JSON.parse((await mcp(auth, 'tools/call', { name, arguments: args })).content[0].text);
  const admin = tma(70, 'Админ');
  const { event } = await newEvent(tma(81, 'Олег'), { name: 'Покер у Олега', start_at: new Date(Date.now() + 86_400_000).toISOString() });
  assert.equal((await call(tma(82, 'Даша'), 'POST', `/events/${event.id}/rsvp`, { approval_status: 'declined' })).status, 200);

  assert.ok(!(await mcp(tma(82, 'Даша'), 'tools/list')).tools.some((t: { name: string }) => t.name.startsWith('admin_')), 'не админу их не видно');
  assert.ok((await tool(admin, 'admin_events_list', {})).some((e: any) => e.event.id === event.id && e.host_name === 'Олег'));
  // Админ видит чужое событие глазами организатора — в том числе отказавшихся — и может его изменить.
  assert.deepEqual((await tool(admin, 'admin_events_get', { event_id: event.id })).guest_counts, { approved: 0, maybe: 0, declined: 1 });
  assert.equal((await tool(admin, 'admin_events_update', { event_id: event.id, name: 'Покер в пятницу' })).event.name, 'Покер в пятницу');
  assert.deepEqual(await tool(admin, 'admin_events_get', { event_id: 'e_nope' }), { error: 'not_found' });

  // Те же операции через REST — для админки; не админу закрыты.
  const rest = async (path: string) => (await call(admin, 'GET', path)).json() as Promise<any>;
  assert.equal((await call(tma(82, 'Даша'), 'GET', '/admin/events')).status, 403);
  assert.ok((await rest('/admin/events')).some((e: any) => e.event.id === event.id && e.host_name === 'Олег'));
  assert.deepEqual((await rest(`/admin/events/${event.id}`)).guest_counts, { approved: 0, maybe: 0, declined: 1 });
  assert.equal((await (await call(admin, 'PATCH', `/admin/events/${event.id}`, { name: 'Покер в субботу' })).json() as any).event.name, 'Покер в субботу');
  assert.deepEqual((await rest('/admin/users?query=u81')).map((u: any) => u.id), [await uid(81)]);
  const oleg = await uid(81);
  assert.ok((await rest('/admin/users')).some((u: any) => u.id === oleg && u.telegram_id === 81 && u.identities.includes('telegram')), 'без запроса — список, с Telegram id');
  for (const path of ['/admin/hosts', '/admin/accounts', '/admin/covers']) assert.ok(Array.isArray(await rest(path)), path);

  // От имени другого человека: админ создаёт событие за Олега и отвечает за Дашу; гостю такой параметр не дан.
  assert.deepEqual((await tool(admin, 'admin_users_search', { query: 'u81' })).map((u: any) => u.id), [await uid(81)]);
  const made = await tool(admin, 'events_create', { as_user_id: await uid(81), kind: 'o', name: 'Турнир', start_at: '2027-02-01T19:00:00+07:00', timezone: 'Asia/Ho_Chi_Minh' });
  assert.ok((await tool(tma(81, 'Олег'), 'events_list', {})).some((e: any) => e.event.id === made.event.id && e.is_host), 'событие принадлежит Олегу');
  assert.equal((await tool(admin, 'events_rsvp', { as_user_id: await uid(82), event_id: made.event.id, approval_status: 'approved' })).me.user_id, await uid(82));
  assert.deepEqual(await tool(admin, 'events_list', { as_user_id: 999_999 }), { error: 'user_not_found' });
  const forged = await tool(tma(82, 'Даша'), 'events_update', { as_user_id: await uid(81), event_id: made.event.id, name: 'Взлом' });
  assert.deepEqual(forged, { error: 'forbidden' }, 'гость не может действовать за другого');

  // Каталог из анонсов: кто записался, убрать событие по просьбе организатора.
  await db.execute(sql`delete from events where channel = 'opchan'`);
  const starts_at = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'telegram:opchan/1#0', channel: 'opchan', status: 'published' as const, starts_at, signup_url: '', announcement: { url: 'https://t.me/opchan/1' },
    event: { title: 'Баня', description: '', starts_at: starts_at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: 'banya', whatsapp_phone: null, url: null },
    telegram_username: 'banya',
  });
  assert.equal((await call(tma(82, 'Даша'), 'POST', '/collected-events/opchan-1-0/signup')).status, 200);
  assert.deepEqual((await tool(admin, 'admin_collected_events_get', { collected_event_id: 'opchan-1-0' })).signups.map((u: any) => u.id), [await uid(82)]);
  assert.deepEqual((await rest('/admin/collected-events/opchan-1-0')).signups.map((u: any) => u.id), [await uid(82)]);
  // Обычный пользователь через MCP: то же, что кнопки на странице события.
  assert.equal((await tool(tma(82, 'Даша'), 'collected_events_get', { collected_event_id: 'opchan-1-0' })).signups_count, 1);
  assert.equal((await tool(tma(83, 'Петя'), 'collected_events_signup', { collected_event_id: 'opchan-1-0' })).id, 'opchan-1-0');
  assert.deepEqual((await tool(tma(83, 'Петя'), 'users_get_self', {})).collected_signups, ['opchan-1-0']);
  assert.deepEqual(await tool(tma(83, 'Петя'), 'collected_events_claim', { collected_event_id: 'opchan-1-0' }), { error: 'forbidden' });
  await tool(admin, 'admin_collected_events_delete', { collected_event_id: 'opchan-1-0' });
  assert.equal((await app.request('/collected-events/opchan-1-0')).status, 404);
  assert.deepEqual(await tool(admin, 'admin_collected_events_delete', { collected_event_id: 'opchan-1-0' }), { error: 'not_found' });
  assert.ok(Array.isArray(await tool(admin, 'admin_accounts_list', {})) && Array.isArray(await tool(admin, 'admin_hosts_list', {})));
});

test('витрина: полки по умолчанию, полки команды, куратор предлагает и публикует в своих границах', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const guest = tma(85, 'Лена');
  await call(admin, 'GET', '/me'); // админ вошёл: токен куратора выпускается на него
  const curator = `Bearer ${await issueToken(db, await uid(70), { scope: 'curator' })}`;
  const mcpTool = async (auth: string, name: string, args: object) => {
    const res = await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    return JSON.parse(result.content[0]!.text);
  };
  const showcase = async () => ((await (await app.request('/showcase?city_id=danang')).json()) as Showcase).shelves;
  await db.delete(shelves);
  await db.execute(sql`delete from events where channel = 'shelftest'`);
  // Дананг — UTC+7 без перехода на летнее время: время события записываем по его часам, как сборщик.
  const at = (days: number) => {
    const t = new Date(Date.now() + days * 86_400_000);
    t.setUTCHours(12, 0, 0, 0); // 19:00 по Данангу
    return { starts_at: t, iso: `${new Date(t.getTime() + 7 * 3600e3).toISOString().slice(0, 19)}+07:00` };
  };
  const row = (n: number, title: string, days: number, more: Partial<CollectedEvent> = {}) => {
    const { starts_at, iso } = at(days);
    return {
      external_id: `telegram:shelftest/${n}#0`, channel: 'shelftest', status: 'published' as const, city_id: 'danang', starts_at, signup_url: '', announcement: { url: `https://t.me/shelftest/${n}` },
      event: { title, description: '', starts_at: iso, ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, url: null, topic: 'танцы', beginner_friendly: true, ...more },
    };
  };
  await insertCollected([
    row(1, 'Бачата', 2), row(2, 'Сальса', 3), row(3, 'Кизомба', 4),
    row(4, 'Покер', 2, { topic: 'игры', beginner_friendly: false }),
  ]);
  const ids = ['shelftest-1-0', 'shelftest-2-0', 'shelftest-3-0', 'shelftest-4-0'];

  // Своих полок у города нет — витрина из полок по умолчанию; полка, где меньше трёх событий, не показывается.
  let shelvesNow = await showcase();
  assert.ok(shelvesNow.every((sh) => sh.id.startsWith('default-')));
  assert.deepEqual(shelvesNow.find((sh) => sh.title === 'Можно без опыта')?.events.map((e) => e.title), ['Бачата', 'Сальса', 'Кизомба']);
  assert.ok(!shelvesNow.some((sh) => sh.title === 'Популярное'));
  // Полки есть, но гостю показывать нечего (снята, предложена) — витрина всё равно из полок по умолчанию.
  const [hiddenShelf] = await db.insert(shelves).values([
    { city_id: 'danang', title: 'Снятая', rule: { topic: 'танцы' }, author: 'team', status: 'hidden' },
    { city_id: 'danang', title: 'Предложенная', rule: { topic: 'танцы' }, author: 'curator', status: 'proposed' },
  ]).returning();
  assert.ok((await showcase()).some((sh) => sh.title === 'Можно без опыта') && !(await showcase()).some((sh) => sh.id === hiddenShelf!.id));
  await db.delete(shelves);

  // Команда: полка по правилу и ручная; гостю закрыто, пустая и с чужим событием — отказ.
  assert.equal((await call(guest, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Х', rule: {} })).status, 403);
  assert.deepEqual(await (await call(admin, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Пусто' })).json(), { error: 'shelf_empty' });
  assert.deepEqual(await (await call(admin, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Х', event_ids: ['nope-1-0'] })).json(), { error: 'event_not_found' });
  assert.deepEqual(await (await call(admin, 'POST', '/admin/shelves', { city_id: 'atlantis', title: 'Х', rule: {} })).json(), { error: 'city_not_found' });
  const created = await call(admin, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Где потанцевать', topic: 'танцы', rule: { period: 'week', topic: 'танцы' } });
  assert.equal(created.status, 201);
  const dance = (await created.json()) as AdminShelf;
  assert.deepEqual([dance.author, dance.status, dance.pinned, dance.events_count], ['team', 'published', false, 3]);
  const picked = (await (await call(admin, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Выбор команды', event_ids: [ids[2], ids[0], ids[3]] })).json()) as AdminShelf;
  const small = (await (await call(admin, 'POST', '/admin/shelves', { city_id: 'danang', title: 'Почти пусто', event_ids: [ids[0], ids[1]] })).json()) as AdminShelf;
  assert.deepEqual([dance.position, picked.position, small.position], [0, 1, 2]);
  shelvesNow = await showcase();
  assert.deepEqual(shelvesNow.map((sh) => sh.title), ['Где потанцевать', 'Выбор команды'], 'полки по умолчанию ушли, полупустая не показана');
  assert.deepEqual(shelvesNow[1]!.events.map((e) => e.title), ['Кизомба', 'Бачата', 'Покер'], 'ручная — в порядке команды');

  // Куратор: видит только каталог и полки; в режиме draft его полка — предложенная, гостям не видна.
  const listed = await call(curator, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const curatorTools = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name).sort();
  assert.deepEqual(curatorTools, ['admin_shelves_create', 'admin_shelves_delete', 'admin_shelves_list', 'admin_shelves_update', 'cities_list', 'collected_events_list', 'showcase_get', 'topics_list']);
  assert.equal((await call(curator, 'GET', '/admin/shelves')).status, 403, 'токен роли — только MCP');
  const proposed = await mcpTool(curator, 'admin_shelves_create', { city_id: 'danang', title: 'Танцы недели', event_ids: ids.slice(0, 3), note: 'много новых студий', status: 'published' });
  assert.deepEqual([proposed.author, proposed.status, proposed.pinned], ['curator', 'proposed', false]);
  assert.ok(!(await showcase()).some((sh) => sh.id === proposed.id));
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_create', { city_id: 'danang', title: 'Х', rule: {}, pinned: true }), { error: 'forbidden' });
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_update', { shelf_id: dance.id, title: 'Моё' }), { error: 'shelf_locked' });
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_delete', { shelf_id: dance.id }), { error: 'shelf_locked' });
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_update', { shelf_id: proposed.id, status: 'published' }), { error: 'showcase_draft' });
  assert.equal((await mcpTool(curator, 'admin_shelves_update', { shelf_id: proposed.id, title: 'Танцуем всю неделю' })).title, 'Танцуем всю неделю');

  // Режим auto: куратор публикует свою полку сам.
  assert.equal((await call(admin, 'PATCH', '/admin/cities/danang', { showcase_mode: 'auto' })).status, 200);
  // Выше полок команды, что стоят над его полкой, куратору не встать: просил первое место — остаётся после них.
  const published = await mcpTool(curator, 'admin_shelves_update', { shelf_id: proposed.id, status: 'published', position: 0 });
  assert.deepEqual([published.status, published.position], ['published', 3]);
  assert.deepEqual((await showcase()).map((sh) => sh.title), ['Где потанцевать', 'Выбор команды', 'Танцуем всю неделю']);
  assert.deepEqual((await mcpTool(curator, 'showcase_get', { city_id: 'danang' })).shelves.map((sh: { title: string }) => sh.title), ['Где потанцевать', 'Выбор команды', 'Танцуем всю неделю']);

  // Место и статус от команды полку не закрепляют: куратор по-прежнему ведёт её сам.
  const moved = (await (await call(admin, 'PATCH', `/admin/shelves/${proposed.id}`, { status: 'hidden', position: 4 })).json()) as AdminShelf;
  assert.deepEqual([moved.status, moved.position, moved.pinned], ['hidden', 4, false]);
  assert.equal((await mcpTool(curator, 'admin_shelves_update', { shelf_id: proposed.id, status: 'published' })).status, 'published');

  // Правка содержимого человеком закрепляет полку куратора — дальше куратор её не трогает.
  const edited = (await (await call(admin, 'PATCH', `/admin/shelves/${proposed.id}`, { title: 'Танцы на неделе' })).json()) as AdminShelf;
  assert.deepEqual([edited.title, edited.pinned, edited.author], ['Танцы на неделе', true, 'curator']);
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_update', { shelf_id: proposed.id, title: 'Снова моё' }), { error: 'shelf_locked' });

  // Список команды: все полки со статусами и числом событий; удаление отменяется из журнала.
  const all = (await (await call(admin, 'GET', '/admin/shelves?city_id=danang')).json()) as AdminShelf[];
  assert.deepEqual(all.map((sh) => [sh.title, sh.events_count]), [['Где потанцевать', 3], ['Выбор команды', 3], ['Почти пусто', 2], ['Танцы на неделе', 3]]);
  const extra = await mcpTool(curator, 'admin_shelves_create', { city_id: 'danang', title: 'Наверх', rule: { topic: 'танцы' }, position: 0 });
  assert.equal(extra.position, 5, 'новая полка куратора — ниже всех полок команды и закреплённых');
  assert.equal((await mcpTool(curator, 'admin_shelves_delete', { shelf_id: extra.id })).ok, true);
  assert.equal((await call(admin, 'DELETE', `/admin/shelves/${picked.id}`)).status, 204);
  const removal = (await db.select().from(adminActions).orderBy(desc(adminActions.created_at)).limit(1))[0]!;
  assert.deepEqual([removal.action, removal.entity, removal.entity_id], ['admin_shelves_delete', 'shelf', picked.id]);
  assert.equal((await call(admin, 'POST', `/admin/actions/${removal.id}/undo`)).status, 201);
  assert.ok((await showcase()).some((sh) => sh.id === picked.id));
  assert.equal((await call(admin, 'PATCH', `/admin/shelves/${randomUUID()}`, { title: 'Х' })).status, 404);
  assert.equal((await call(admin, 'PATCH', '/admin/shelves/nope', { title: 'Х' })).status, 404);

  // Событие ручной полки прошло — полку всё равно можно править тем же списком; новое неизвестное — отказ.
  await db.execute(sql`update events set start_at = now() - interval '2 days' where external_id = 'telegram:shelftest/1#0'`);
  const kept = await call(admin, 'PATCH', `/admin/shelves/${picked.id}`, { title: 'Выбор недели', event_ids: [ids[2], ids[0], ids[3]] });
  assert.equal(kept.status, 200);
  assert.deepEqual(((await kept.json()) as AdminShelf).events.map((e) => e.title), ['Кизомба', 'Покер']);
  assert.deepEqual(await (await call(admin, 'PATCH', `/admin/shelves/${picked.id}`, { event_ids: [ids[2], 'nope-1-0'] })).json(), { error: 'event_not_found' });

  // Лимит куратора: за сутки не больше CURATOR_DAILY_CHANGES изменений.
  const actor_id = await uid(70);
  await db.insert(adminActions).values(Array.from({ length: 40 }, () => ({ actor_id, via: 'mcp' as const, action: 'admin_shelves_update', entity: 'shelf' as const, entity_id: proposed.id, input: { author: 'curator' }, undoable: false })));
  assert.deepEqual(await mcpTool(curator, 'admin_shelves_create', { city_id: 'danang', title: 'Ещё', rule: { topic: 'танцы' } }), { error: 'too_many_changes' });

  await call(admin, 'PATCH', '/admin/cities/danang', { showcase_mode: 'draft' });
  await db.delete(shelves);
  await db.execute(sql`delete from events where channel = 'shelftest'`);
});

test('куратор: задание раз в день в его час по времени города, с режимом витрины', async () => {
  const tasks: string[] = [];
  const ask = curator.ask;
  curator.ask = async (task) => (tasks.push(task), 'Добавил «Сегодня вечером»');
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-01T00:30:00Z')), [], 'роль не настроена — ничего');
  settings.curatorUrl = 'http://curator.test';
  // 00:30 UTC — 07:30 в Дананге (UTC+7): час куратора.
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-01T00:30:00Z')), ['danang']);
  assert.match(tasks[0]!, /city_id: danang\) на 2026-12-01\. Режим витрины: draft/);
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-01T00:50:00Z')), [], 'за день — один раз');
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-01T03:00:00Z')), [], 'не его час');
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-02T00:10:00Z')), ['danang'], 'на следующий день — снова');
  // Роль не ответила — день не засчитан: следующий проход в тот же час спрашивает снова.
  curator.ask = async (task) => (tasks.push(task), null);
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-03T00:05:00Z')), ['danang']);
  assert.deepEqual(await requestCuration(db, Date.parse('2026-12-03T00:15:00Z')), ['danang']);
  settings.curatorUrl = '';
  curator.ask = ask;
});

test('хранитель тем: переносит и снимает события, заводит темы — в своих границах и с отметкой в журнале', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  await call(admin, 'GET', '/me');
  const keeper = `Bearer ${await issueToken(db, await uid(70), { scope: 'librarian' })}`;
  const tool = async (name: string, args: object) => {
    const res = await call(keeper, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return JSON.parse(((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text);
  };
  await db.execute(sql`delete from events where channel = 'keepertest'`);
  const starts = new Date(Date.now() + 2 * 86_400_000);
  await insertCollected({
    external_id: 'telegram:keepertest/1#0', channel: 'keepertest', status: 'published', city_id: 'danang', starts_at: starts, signup_url: '', announcement: { url: 'https://t.me/keepertest/1' },
    event: { title: 'Мастер-класс по свечам', description: '', starts_at: starts.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, url: null, topic: 'обучение' },
  });
  const id = 'keepertest-1-0';

  // Видит темы и каталог; REST токену роли закрыт.
  const listed = await call(keeper, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name).sort(), [
    'admin_actions_list', 'admin_collected_events_get', 'admin_collected_events_list', 'admin_collected_events_update', 'admin_topics_candidates', 'admin_topics_create', 'admin_topics_list', 'admin_topics_update',
    'cities_list', 'collected_events_list', 'topics_list',
  ]);
  assert.equal((await call(keeper, 'GET', '/admin/topics')).status, 403);

  // У события — только тема и снятие с публикации.
  assert.equal((await tool('admin_collected_events_update', { collected_event_id: id, topic: 'творчество' })).topic, 'творчество');
  assert.deepEqual(await tool('admin_collected_events_update', { collected_event_id: id, title: 'Свечи' }), { error: 'forbidden' });
  assert.deepEqual(await tool('admin_collected_events_update', { collected_event_id: id, status: 'approved' }), { error: 'forbidden' });
  const moved = (await db.select().from(adminActions).orderBy(desc(adminActions.created_at)).limit(1))[0]!;
  assert.deepEqual([moved.action, moved.entity_id, moved.input], ['admin_collected_events_update', id, { topic: 'творчество', scope: 'librarian' }]);

  // Тема: заводит и правит гид, иконку — нет.
  const topic = { name: 'керамика', slug: 'ceramics', emoji: '🏺', color: '#b45309', what: 'Лепка и гончарный круг.', why: 'Сделать вещь руками.', first: 'Фартук.', not_for: 'Аллергия на глину.', tags: ['керамика'] };
  assert.equal((await tool('admin_topics_create', topic)).name, 'керамика');
  assert.equal((await tool('admin_topics_update', { name: 'керамика', what: 'Лепка из глины и гончарный круг.' })).what, 'Лепка из глины и гончарный круг.');
  assert.deepEqual(await tool('admin_topics_update', { name: 'керамика', icon_url: 'https://example.com/i.png' }), { error: 'forbidden' });
  assert.equal((await tool('admin_collected_events_update', { collected_event_id: id, status: 'rejected' })).status, 'rejected');

  // Команда видит правки хранителя отдельно: фильтр журнала по области токена.
  const log = (await (await call(admin, 'GET', '/admin/actions?scope=librarian')).json()) as AdminActionList;
  assert.deepEqual(log.entries.map((e) => e.action), ['admin_collected_events_update', 'admin_topics_update', 'admin_topics_create', 'admin_collected_events_update']);

  // Лимит: за сутки не больше LIBRARIAN_DAILY_CHANGES правок.
  const actor_id = await uid(70);
  await db.insert(adminActions).values(Array.from({ length: 60 }, () => ({ actor_id, via: 'mcp' as const, action: 'admin_topics_update', entity: 'topic' as const, entity_id: 'керамика', input: { scope: 'librarian' }, undoable: false })));
  assert.deepEqual(await tool('admin_topics_update', { name: 'керамика', emoji: '🫖' }), { error: 'too_many_changes' });
  assert.equal((await call(admin, 'PATCH', `/admin/topics/${encodeURIComponent('керамика')}`, { emoji: '🫖' })).status, 200, 'команду лимит хранителя не касается');

  await db.execute(sql`delete from admin_actions where input->>'scope' = 'librarian'`);
  await db.execute(sql`delete from events where channel = 'keepertest'`);
  await db.execute(sql`delete from topics where name = 'керамика'`);
  await refreshTopics(db);
});

test('хранитель тем: задание раз в день в его час по времени первого города', async () => {
  const tasks: string[] = [];
  const ask = librarian.ask;
  librarian.ask = async (task) => (tasks.push(task), null);
  settings.librarianUrl = 'http://librarian.test';
  // 23:30 UTC — 06:30 в Дананге (UTC+7): час хранителя. Роль не ответила — следующий проход спрашивает снова.
  assert.equal(await requestLibrarian(db, Date.parse('2026-12-04T23:30:00Z')), true);
  assert.equal(await requestLibrarian(db, Date.parse('2026-12-04T23:40:00Z')), true);
  librarian.ask = async (task) => (tasks.push(task), 'Перенёс 3 события');
  assert.equal(await requestLibrarian(db, Date.parse('2026-12-04T23:50:00Z')), true);
  assert.equal(await requestLibrarian(db, Date.parse('2026-12-04T23:55:00Z')), false, 'за день — один раз');
  assert.equal(await requestLibrarian(db, Date.parse('2026-12-05T03:00:00Z')), false, 'не его час');
  assert.match(tasks[0]!, /^Разбери темы и раскладку событий на 2026-12-05\. Города: .*Дананг \(danang\)/);
  settings.librarianUrl = '';
  librarian.ask = ask;
});

test('направления: тема знает своё направление, команда его меняет, чужого направления нет', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const list = async () => (await (await app.request('/topics')).json()) as TopicItem[];
  // Первые темы разложены миграцией.
  const yoga = (await list()).find((t) => t.name === 'йога');
  assert.equal(yoga?.direction, 'wellness');
  const before = (await list()).find((t) => t.name === 'кино')!.direction;
  const moved = await call(admin, 'PATCH', `/admin/topics/${encodeURIComponent('кино')}`, { direction: 'social' });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as AdminTopic).direction, 'social');
  assert.equal((await list()).find((t) => t.name === 'кино')!.direction, 'social');
  assert.equal((await call(admin, 'PATCH', `/admin/topics/${encodeURIComponent('кино')}`, { direction: 'nowhere' })).status, 400);
  await call(admin, 'PATCH', `/admin/topics/${encodeURIComponent('кино')}`, { direction: before });
});

// Операции команды: инструмент MCP ↔ маршрут REST. Изменяющие из них проверяет тест журнала ниже.
const ADMIN_PAIRS: Record<string, string> = {
  admin_overview_get: 'GET /admin/overview',
  admin_conversations_list: 'GET /admin/inbox',
  admin_conversations_get: 'GET /admin/conversations/:id/messages',
  admin_conversations_update: 'PATCH /admin/conversations/:id',
  admin_messages_send: 'POST /admin/conversations/:id/messages',
  admin_drafts_send: 'POST /admin/messages/:id/send',
  admin_drafts_update: 'PATCH /admin/messages/:id',
  admin_drafts_reject: 'DELETE /admin/messages/:id',
  admin_accounts_list: 'GET /admin/accounts',
  admin_accounts_create: 'POST /admin/accounts',
  admin_accounts_update: 'PATCH /admin/accounts/:id',
  admin_accounts_delete: 'DELETE /admin/accounts/:id',
  admin_events_list: 'GET /admin/events',
  admin_events_create: 'POST /admin/events',
  admin_events_get: 'GET /admin/events/:id',
  admin_events_update: 'PATCH /admin/events/:id',
  admin_events_delete: 'DELETE /admin/events/:id',
  admin_events_guests_list: 'GET /admin/events/:id/guests',
  admin_events_guests_update: 'PUT /admin/events/:id/guests/:user_id',
  admin_events_guests_remove: 'DELETE /admin/events/:id/guests/:user_id',
  admin_events_ticket_types_create: 'POST /admin/events/:id/ticket-types',
  admin_events_ticket_types_update: 'PATCH /admin/ticket-types/:id',
  admin_events_ticket_types_delete: 'DELETE /admin/ticket-types/:id',
  admin_events_feedback_list: 'GET /admin/events/:id/feedback',
  admin_events_feedback_delete: 'DELETE /admin/events/:id/feedback/:user_id',
  admin_collected_events_list: 'GET /admin/collected-events',
  admin_collected_events_get: 'GET /admin/collected-events/:id',
  admin_collected_events_update: 'PATCH /admin/collected-events/:id',
  admin_collected_events_update_status: 'POST /admin/collected-events/update-status',
  admin_collected_events_delete: 'DELETE /admin/collected-events/:id',
  admin_collected_events_redo: 'POST /admin/collected-events/:id/redo',
  admin_topics_list: 'GET /admin/topics',
  admin_topics_candidates: 'GET /admin/topics/candidates',
  admin_topics_create: 'POST /admin/topics',
  admin_topics_update: 'PATCH /admin/topics/:name',
  admin_sources_list: 'GET /admin/sources',
  admin_sources_create: 'POST /admin/sources',
  admin_sources_update: 'PATCH /admin/sources/:channel',
  admin_cities_list: 'GET /admin/cities',
  admin_cities_create: 'POST /admin/cities',
  admin_cities_update: 'PATCH /admin/cities/:id',
  admin_source_searches_list: 'GET /admin/source-searches',
  admin_source_searches_create: 'POST /admin/source-searches',
  admin_covers_list: 'GET /admin/covers',
  admin_covers_set: 'POST /admin/covers/:id',
  admin_videos_request: 'POST /admin/videos/:id',
  admin_hosts_list: 'GET /admin/hosts',
  admin_hosts_create: 'POST /admin/hosts',
  admin_hosts_get: 'GET /admin/hosts/:id',
  admin_hosts_update: 'PATCH /admin/hosts/:id',
  admin_practices_update: 'PATCH /admin/practices/:id',
  admin_products_list: 'GET /admin/products',
  admin_products_update: 'PATCH /admin/products/:id',
  admin_shelves_list: 'GET /admin/shelves',
  admin_shelves_create: 'POST /admin/shelves',
  admin_shelves_update: 'PATCH /admin/shelves/:id',
  admin_shelves_delete: 'DELETE /admin/shelves/:id',
  admin_hosts_delete: 'DELETE /admin/hosts/:id',
  admin_hosts_feedback_list: 'GET /admin/hosts/:id/feedback',
  admin_hosts_feedback_update: 'PATCH /admin/hosts/:id/feedback/:practice_id/:user_id',
  admin_hosts_feedback_delete: 'DELETE /admin/hosts/:id/feedback/:practice_id/:user_id',
  admin_users_search: 'GET /admin/users',
  admin_activity_list: 'GET /admin/activity',
  admin_users_get: 'GET /admin/users/:id',
  admin_users_update: 'PATCH /admin/users/:id',
  admin_users_delete: 'DELETE /admin/users/:id',
  admin_users_tokens_revoke: 'DELETE /admin/users/:id/tokens',
  admin_contacts_list: 'GET /admin/contacts',
  admin_contacts_remove: 'DELETE /admin/contacts/:id',
  admin_actions_list: 'GET /admin/actions',
  admin_actions_get: 'GET /admin/actions/:id',
  admin_actions_undo: 'POST /admin/actions/:id/undo',
  admin_blasts_recipients: 'GET /admin/blasts/recipients',
  admin_blasts_list: 'GET /admin/blasts',
  admin_blasts_create: 'POST /admin/blasts',
};

// Правило «операция = сервис + REST + MCP» (docs/agents/api.md). Добавил инструмент или маршрут — допиши строку сюда:
// пару или исключение с причиной в docs/agents/api.md.
test('источники: команда добавляет и выключает, канал организатора виден со ссылкой на него', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const tool = async (name: string, args: object) =>
    JSON.parse(((await (await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: any }).result.content[0].text);
  await db.delete(sources);
  assert.equal((await call(tma(71, 'Аня'), 'GET', '/admin/sources')).status, 403);
  // Ссылка t.me сводится к username; тот же канал в другом регистре — уже есть.
  const res = await call(admin, 'POST', '/admin/sources', { channel: 'https://t.me/Danang_Yoga' });
  assert.equal(res.status, 201);
  assert.deepEqual(((await res.json()) as AdminSource).channel, 'Danang_Yoga');
  assert.deepEqual(await tool('admin_sources_create', { channel: '@danang_yoga' }), { error: 'source_exists' });
  assert.equal((await call(admin, 'POST', '/admin/sources', { channel: 'not a channel' })).status, 400);
  // Канал организатора добавляет сборщик (apps/collector): здесь — строкой, как он.
  const [h] = await addHost({ telegram_id: 9400, username: 'lena_tea', name: 'Лена', channel: 'lena_tea_club' });
  await db.insert(sources).values({ channel: 'lena_tea_club', host_id: h!.id });
  const at = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'telegram:lena_tea_club/1#0', channel: 'lena_tea_club', starts_at: at, signup_url: '', announcement: { url: 'https://t.me/lena_tea_club/1' },
    event: { title: 'Чай', description: '', starts_at: at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: 'lena_tea', whatsapp_phone: null, url: null },
  });
  const list = (await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[];
  assert.deepEqual(list.map((x) => [x.channel, x.host?.username ?? null, x.events_count, x.enabled]), [['lena_tea_club', 'lena_tea', 1, true], ['Danang_Yoga', null, 0, true]]);
  // Выключить: канал оказался чужим.
  assert.equal(((await tool('admin_sources_update', { channel: 'LENA_TEA_CLUB', enabled: false })) as AdminSource).enabled, false);
  assert.equal(((await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[])[0]!.enabled, false);
  // Через журнал: строка — по каналу так, как он записан, и выключение отменяется.
  const off = (await lastAction())!;
  assert.deepEqual([off.action, off.entity, off.entity_id], ['admin_sources_update', 'source', 'lena_tea_club']);
  assert.equal((await call(admin, 'POST', `/admin/actions/${off.id}/undo`)).status, 201);
  assert.equal(((await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[])[0]!.enabled, true);
  assert.equal((await call(admin, 'PATCH', '/admin/sources/nobody_here', { enabled: true })).status, 404);
  // Канала не стало — сборщик выключил источник с причиной (store.disableSource); команда включила — причина ушла.
  await db.update(sources).set({ enabled: false, disabled_reason: 'В Telegram нет канала с таким username' }).where(eq(sources.channel, 'Danang_Yoga'));
  const gone = ((await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[]).find((x) => x.channel === 'Danang_Yoga')!;
  assert.deepEqual([gone.enabled, gone.disabled_reason], [false, 'В Telegram нет канала с таким username']);
  const back = (await (await call(admin, 'PATCH', '/admin/sources/danang_yoga', { enabled: true })).json()) as AdminSource;
  assert.deepEqual([back.enabled, back.disabled_reason], [true, null]);

  // Организатор по username: заготовка без telegram_id, её сразу можно указать у источника.
  const made = await call(admin, 'POST', '/admin/hosts', { username: 'https://t.me/Dato_Banya' });
  assert.equal(made.status, 201);
  const stub = (await made.json()) as Host;
  assert.deepEqual([stub.username, stub.telegram_id, stub.status], ['dato_banya', null, 'pending']);
  assert.deepEqual(await tool('admin_hosts_create', { username: '@dato_banya' }), { error: 'host_exists' });
  assert.equal((await call(admin, 'POST', '/admin/hosts', { username: 'нет' })).status, 400);
  await db.insert(collectorCursors).values([{ channel: 'Danang_Yoga', last_number: 500 }, { channel: 'product:Danang_Yoga', last_number: 40 }, { channel: 'lena_tea_club', last_number: 7 }]);
  const bound = (await tool('admin_sources_update', { channel: 'danang_yoga', host_id: stub.id })) as AdminSource;
  assert.deepEqual([bound.host?.id, bound.host?.username, bound.enabled], [stub.id, 'dato_banya', true], 'организатор указан, включённость не тронута');
  // Сборщик перечитает свежие публикации канала, а канал стал каналом организатора — оттуда фото.
  assert.deepEqual((await db.select().from(collectorCursors)).map((c) => c.channel), ['lena_tea_club']);
  assert.equal((await db.select().from(hosts).where(eq(hosts.id, stub.id)))[0]!.channel, 'danang_yoga');
  // Тот же организатор ещё раз — отметку не сбрасываем; свой канал у организатора не перезаписываем.
  await db.insert(collectorCursors).values({ channel: 'Danang_Yoga', last_number: 501 });
  await tool('admin_sources_update', { channel: 'danang_yoga', host_id: stub.id });
  await tool('admin_sources_update', { channel: 'lena_tea_club', host_id: stub.id });
  assert.deepEqual((await db.select().from(collectorCursors)).map((c) => c.channel), ['Danang_Yoga']);
  assert.equal((await db.select().from(hosts).where(eq(hosts.id, stub.id)))[0]!.channel, 'danang_yoga');
  assert.deepEqual(await (await call(admin, 'PATCH', '/admin/sources/danang_yoga', { host_id: randomUUID() })).json(), { error: 'host_not_found' });
  // Источник товаров включили снова — его отметка товаров сбрасывается: сборщик перечитает посты. Анонсы не трогаем.
  await db.insert(sources).values({ channel: 'jerky_shop', kind: 'products', enabled: false });
  await db.insert(collectorCursors).values([{ channel: 'product:jerky_shop', last_number: 90 }, { channel: 'jerky_shop', last_number: 90 }]);
  await tool('admin_sources_update', { channel: 'jerky_shop', enabled: true });
  assert.deepEqual((await db.select().from(collectorCursors)).map((c) => c.channel).filter((c) => c.includes('jerky')), ['jerky_shop']);
  await db.delete(collectorCursors).where(eq(collectorCursors.channel, 'jerky_shop'));
  await db.delete(sources).where(eq(sources.channel, 'jerky_shop'));

  // Сборщик (apps/collector/src/store.mjs) находит человека в Telegram: заготовка заполняется на месте, источник остаётся за ней.
  const { createStore } = await import(new URL('../../collector/src/store.mjs', import.meta.url).href);
  const store = createStore(url.href);
  try {
    assert.deepEqual(await store.requestedHosts(), ['dato_banya']);
    await store.saveHost({ telegram_id: 9401, username: 'dato_banya', name: 'Дато', bio: null, channel: null, summary: 'Баня.' });
    const [filled] = await db.select().from(hosts).where(eq(hosts.id, stub.id));
    assert.deepEqual([filled!.telegram_id, filled!.name, filled!.summary], [9401, 'Дато', 'Баня.']);
    // Человек уже есть под другим username: источник заготовки переходит к его строке, заготовка удаляется.
    const again = (await (await call(admin, 'POST', '/admin/hosts', { username: 'dato_new' })).json()) as Host;
    await call(admin, 'PATCH', '/admin/sources/danang_yoga', { host_id: again.id });
    await store.saveHost({ telegram_id: 9401, username: 'dato_new', name: 'Дато', bio: null, channel: null, summary: null });
    assert.deepEqual((await db.select().from(hosts).where(eq(hosts.telegram_id, 9401))).map((x) => [x.id, x.username]), [[stub.id, 'dato_new']]);
    assert.equal((await db.select().from(hosts).where(eq(hosts.id, again.id))).length, 0);
    assert.equal((await db.select().from(sources).where(eq(sources.channel, 'Danang_Yoga')))[0]!.host_id, stub.id);
    // Под username никого нет: заготовка отклонена с пояснением и больше не в очереди.
    await call(admin, 'POST', '/admin/hosts', { username: 'nobody_such' });
    await store.rejectRequestedHost('nobody_such');
    assert.deepEqual(await store.requestedHosts(), []);
    assert.equal((await db.select().from(hosts).where(eq(hosts.username, 'nobody_such')))[0]!.status, 'rejected');
  } finally {
    await store.end();
  }
});

test('мастер сам добавляет товар и услугу: своя страница мастера, ждут команду, повтор и без username — отказ', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const lena = tma(8201, 'Лена');
  await call(lena, 'GET', '/me');
  // Профиля мастера нет — заводится свой, на её username и в её городе; товар ждёт решения и гостю не виден.
  const res = await call(lena, 'POST', '/products', { title: 'Пельмени с говядиной', price: '180k', unit: '1 кг', category: 'frozen' });
  assert.equal(res.status, 201);
  const made = (await res.json()) as ProductSubmission;
  assert.equal(made.status, 'pending');
  const [host] = await db.select().from(hosts).where(eq(hosts.id, made.host_id));
  assert.deepEqual([host!.user_id, host!.username, host!.telegram_id], [await uid(8201), 'u8201', 8201]);
  assert.equal(made.host_url, hostUrl(made.host_id));
  const guestSees = async () => ((await (await app.request('/products?category=frozen')).json()) as ProductList).entries.map((p) => p.title);
  assert.ok(!(await guestSees()).includes('Пельмени с говядиной'), 'до решения команды не виден');
  assert.equal((await call(lena, 'POST', '/products', { title: 'пельмени  с говядиной', category: 'frozen' })).status, 409, 'тот же товар второй раз');
  assert.equal((await call(admin, 'PATCH', `/admin/products/${made.id}`, { status: 'published' })).status, 200);
  assert.ok((await guestSees()).includes('Пельмени с говядиной'), 'одобренный виден гостю');

  // Услуга идёт на ту же страницу, последней в списке; тему и формат, если не дали, решают команда и сборщик.
  const yoga = await call(lena, 'POST', '/practices', { title: 'Йога для беременных', price: '300k', topic: 'йога', formats: ['group'] });
  assert.equal(yoga.status, 201);
  const practice = (await yoga.json()) as PracticeSubmission;
  assert.deepEqual([practice.host_id, practice.topic, practice.status], [made.host_id, 'йога', 'pending']);
  assert.equal((await call(lena, 'POST', '/practices', { title: 'Массаж', topic: 'нет такой темы' })).status, 400);

  // Профиль, собранный сборщиком по её Telegram, становится её — второго не заводим.
  const [collected] = await addHost({ telegram_id: 8202, username: 'old_name', name: 'Катя', city_id: 'danang' });
  const katya = tma(8202, 'Катя');
  await call(katya, 'GET', '/me');
  await db.update(hosts).set({ user_id: null }).where(eq(hosts.id, collected!.id)); // как будто вошла до сборщика
  const massage = (await (await call(katya, 'POST', '/practices', { title: 'Массаж лица' })).json()) as PracticeSubmission;
  assert.equal(massage.host_id, collected!.id);

  // Без username в Telegram к мастеру не написать: добавить нельзя.
  await call(tma(8203, 'Без ника'), 'GET', '/me');
  await db.update(users).set({ username: null }).where(eq(users.id, await uid(8203)));
  const nameless = `Bearer ${await issueToken(db, await uid(8203))}`;
  const refused = await call(nameless, 'POST', '/products', { title: 'Сыр', category: 'dairy' });
  assert.deepEqual([refused.status, await refused.json()], [400, { error: 'username_required' }]);
});

test('источник от человека: предложить канал, лимит в сутки, решение команды, спасибо от бота', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const ira = tma(8101, 'Ира');
  const stub = bot.call;
  let chat: object = { ok: true, result: { id: -1001, type: 'channel' } };
  bot.call = async (method, body) => (method === 'getChat' ? (sent.push([method, body]), chat as never) : stub(method, body));
  try {
    // Канал Telegram — ссылкой, @username или просто username; проверяется в Telegram; ждёт решения выключенным.
    const res = await call(ira, 'POST', '/sources', { channel: 'https://t.me/Danang_Party' });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { channel: 'Danang_Party', city_id: 'danang', approval_status: 'pending_approval' });
    assert.deepEqual(sent.findLast(([m]) => m === 'getChat')![1], { chat_id: '@Danang_Party' });
    // Тот же канал ещё раз (в другом регистре, от другого человека) — уже известен.
    assert.deepEqual(await (await call(tma(8102, 'Олег'), 'POST', '/sources', { channel: '@danang_party' })).json(), { error: 'source_exists' });
    // Только публичные каналы: группа, человек или бот (Telegram не знает такого чата) — нет; закрытый чат и сайт — не вход.
    chat = { ok: true, result: { id: -1002, type: 'supergroup' } };
    assert.deepEqual(await (await call(ira, 'POST', '/sources', { channel: '@danang_chat' })).json(), { error: 'not_a_channel' });
    chat = { ok: false, error_code: 400, description: 'Bad Request: chat not found' };
    assert.deepEqual(await (await call(ira, 'POST', '/sources', { channel: 'nobody_channel' })).json(), { error: 'channel_not_found' });
    for (const channel of ['-1001234567', 'https://example.com/page', 'a b']) assert.equal((await call(ira, 'POST', '/sources', { channel })).status, 400, channel);
    // Instagram в Telegram не проверить — записывается сразу.
    const ig = (await (await call(ira, 'POST', '/sources', { channel: 'https://www.instagram.com/Danang.Yoga/?igsh=x' })).json()) as { channel: string };
    assert.equal(ig.channel, 'instagram:danang.yoga');
    // Лимит: SOURCES_PER_DAY (3) предложения в сутки на человека; отказы Telegram не в счёт.
    chat = { ok: true, result: { id: -1003, type: 'channel' } };
    assert.equal((await call(ira, 'POST', '/sources', { channel: 'danang_market' })).status, 201);
    const limited = await call(ira, 'POST', '/sources', { channel: 'danang_more' });
    assert.deepEqual([limited.status, await limited.json()], [429, { error: 'sources_limit' }]);

    // Команда видит заявку и кто её прислал; сборщик её не читает, пока не одобрят.
    const list = (await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[];
    const party = list.find((x) => x.channel === 'Danang_Party')!;
    assert.deepEqual([party.approval_status, party.enabled, party.submitted_by?.id, party.submitted_by?.first_name], ['pending_approval', false, await uid(8101), 'Ира']);
    assert.ok(list.filter((x) => !x.submitted_by).every((x) => x.approval_status === 'approved'), 'источники команды и сборщика — сразу одобрены');
    // Одобрить: источник включается, бот благодарит того, кто предложил (в его чат — по Telegram id, ADR-0008). Не отменяется.
    const approved = (await (await call(admin, 'PATCH', '/admin/sources/danang_party', { approval_status: 'approved' })).json()) as AdminSource;
    assert.deepEqual([approved.approval_status, approved.enabled], ['approved', true]);
    assert.equal((await lastAction())!.undoable, false);
    await new Promise((r) => setTimeout(r, 200)); // спасибо уходит после фиксации журнала
    // Команде о заявке написал бот сразу, с тем, кто предложил.
    assert.ok(sent.some(([m, b]) => m === 'sendMessage' && b.chat_id === 70 && b.text.startsWith('Ира (@u8101) предлагает источник: t.me/Danang_Party')), 'команде — кто и что предложил');
    const thanks = sent.findLast(([m, b]) => m === 'sendWidget' && b.chat_id === 8101);
    assert.match(thanks![1].caption, /Источник добавлен: @Danang_Party/);
    // Отклонить: остаётся выключенным строкой, второй раз его не предложить; отклонение отменяется.
    const declined = (await (await call(admin, 'PATCH', '/admin/sources/danang_market', { approval_status: 'declined' })).json()) as AdminSource;
    assert.deepEqual([declined.approval_status, declined.enabled], ['declined', false]);
    assert.equal((await lastAction())!.undoable, true);
    assert.equal((await call(tma(8102, 'Олег'), 'POST', '/sources', { channel: 'danang_market' })).status, 409);
    // Тот же вызов в MCP — от имени владельца токена; токену роли REST закрыт.
    chat = { ok: true, result: { id: -1004, type: 'channel' } };
    const oleg = `Bearer ${await issueToken(db, await uid(8102))}`;
    const viaMcp = await mcpCall(oleg, 'sources_add', { channel: '@oleg_events' });
    assert.deepEqual(viaMcp, { error: false, body: { channel: 'oleg_events', city_id: 'danang', approval_status: 'pending_approval' } });
    assert.equal((await call(`Bearer ${await issueToken(db, await uid(8102), { scope: 'support' })}`, 'POST', '/sources', { channel: 'any_channel' })).status, 403);
  } finally {
    bot.call = stub;
  }
});

test('источники: профиль Instagram — по ссылке, у организатора становится его Instagram; событие из него записывает в директ', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  await db.delete(sources);
  // Ссылка на профиль — instagram:<ник>: ник в Instagram может совпасть с чужим каналом в Telegram.
  const res = await call(admin, 'POST', '/admin/sources', { channel: 'https://www.instagram.com/Anna.Yoga/?hl=ru' });
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as AdminSource).channel, 'instagram:anna.yoga');
  assert.equal((await call(admin, 'POST', '/admin/sources', { channel: 'instagram:anna.yoga' })).status, 409);
  assert.equal((await call(admin, 'POST', '/admin/sources', { channel: 'anna.yoga' })).status, 400, 'ник с точкой без ссылки — не Telegram и не Instagram');
  const [h] = await addHost({ telegram_id: 9450, username: 'anna_tg', name: 'Анна' });
  const bound = (await (await call(admin, 'PATCH', `/admin/sources/${encodeURIComponent('instagram:anna.yoga')}`, { host_id: h!.id })).json()) as AdminSource;
  assert.equal(bound.host?.username, 'anna_tg');
  const [after] = await db.select().from(hosts).where(eq(hosts.id, h!.id));
  assert.deepEqual([after!.instagram_handle, after!.channel], ['anna.yoga', null], 'профиль — Instagram организатора, а не его Telegram-канал');

  // Событие из профиля (так его пишет сборщик): контакта в Telegram нет — «Записаться» ведёт в директ.
  const at = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: 'instagram:C1x-Ab#0', channel: 'instagram:anna.yoga', starts_at: at, signup_url: '', status: 'published', announcement: { url: 'https://www.instagram.com/p/C1x-Ab/' },
    event: { title: 'Йога', description: '', starts_at: at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, instagram_username: 'anna.yoga', url: null },
  });
  const item = (await (await call('', 'GET', '/collected-events/ig.C1x-Ab-0')).json()) as CollectedEventItem;
  assert.deepEqual([item.id, item.signup_url, item.source_url, 'instagram_username' in item], ['ig.C1x-Ab-0', 'https://ig.me/m/anna.yoga', 'https://www.instagram.com/p/C1x-Ab/', false]);
  // Команда указала Telegram — он важнее директа.
  const edited = (await (await call(admin, 'PATCH', '/admin/collected-events/ig.C1x-Ab-0', { telegram_username: '@Anna_TG', instagram_username: '@Anna.Yoga' })).json()) as AdminCollectedEvent;
  assert.deepEqual([edited.instagram_username, edited.signup_url.split('?')[0]], ['anna.yoga', 'https://t.me/anna_tg']);
  await db.delete(eventsTable).where(eq(eventsTable.channel, 'instagram:anna.yoga'));
  await db.delete(sources);
});

test('города: всё прежнее — Дананг; новый город получает свои источники, события и организаторов, витрина показывает его по city_id', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const tool = async (name: string, args: object) =>
    JSON.parse(((await (await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: any }).result.content[0].text);
  const feed = async () => ((await (await call(admin, 'GET', '/collected-events')).json()) as CollectedEventItem[]).map((e) => e.id);
  assert.equal((await call(tma(71, 'Аня'), 'GET', '/admin/cities')).status, 403);
  assert.deepEqual(((await (await call(admin, 'GET', '/admin/cities')).json()) as City[]).map((c) => [c.id, c.name, c.timezone]), [['danang', 'Дананг', 'Asia/Ho_Chi_Minh']]);

  const made = await call(admin, 'POST', '/admin/cities', { id: 'tbilisi', name: 'Тбилиси', timezone: 'Asia/Tbilisi' });
  assert.equal(made.status, 201);
  assert.deepEqual(await tool('admin_cities_create', { id: 'tbilisi', name: 'Ещё раз', timezone: 'Asia/Tbilisi' }), { error: 'city_exists' });
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'Тбилиси', name: 'Тбилиси', timezone: 'Asia/Tbilisi' })).status, 400);
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'batumi', name: 'Батуми', timezone: 'Asia/Nowhere' })).status, 400);
  assert.equal(((await tool('admin_cities_update', { city_id: 'tbilisi', name: 'Тифлис' })) as City).name, 'Тифлис');
  assert.equal((await call(admin, 'PATCH', '/admin/cities/nowhere', { name: 'Нигде' })).status, 404);

  // Источник: без города — Дананг, с городом — он; неизвестный город — отказ, а не сбой.
  await db.delete(sources);
  assert.equal(((await (await call(admin, 'POST', '/admin/sources', { channel: 'danang_chat' })).json()) as AdminSource).city_id, 'danang');
  assert.equal(((await tool('admin_sources_create', { channel: 'tbilisi_chat', city_id: 'tbilisi' })) as AdminSource).city_id, 'tbilisi');
  assert.deepEqual(await tool('admin_sources_create', { channel: 'nowhere_chat', city_id: 'nowhere' }), { error: 'city_not_found' });
  assert.equal(((await (await call(admin, 'PATCH', '/admin/sources/danang_chat', { city_id: 'tbilisi' })).json()) as AdminSource).city_id, 'tbilisi');
  assert.deepEqual(await (await call(admin, 'PATCH', '/admin/sources/danang_chat', { city_id: 'nowhere' })).json(), { error: 'city_not_found' });

  // Сборщик (apps/collector/src/store.mjs): источник отдаёт город и пояс, событие из него получает этот город.
  const { createStore } = await import(new URL('../../collector/src/store.mjs', import.meta.url).href);
  const store = createStore(url.href);
  const at = new Date(Date.now() + 86_400_000);
  const event = { title: 'Хинкали', description: '', starts_at: at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: 'gio_host', whatsapp_phone: null, url: null };
  await db.execute(sql`delete from events where channel = 'danangevent'`); // события прошлых тестов: у них тоже есть контакт без профиля
  try {
    const [src] = (await store.sources()).filter((x: { channel: string }) => x.channel === 'tbilisi_chat');
    assert.deepEqual([src.city_id, src.city, src.timezone], ['tbilisi', 'Тифлис', 'Asia/Tbilisi']);
    await store.upsert({ external_id: 'telegram:tbilisi_chat/1#0', channel: 'tbilisi_chat', city_id: src.city_id, announcement: { url: 'https://t.me/tbilisi_chat/1' }, event, signup_url: '' });
    await db.update(eventsTable).set({ showcase_status: 'published' }).where(eq(eventsTable.external_id, 'telegram:tbilisi_chat/1#0'));
    // Организатор, найденный по событию, получает его город; его канал становится источником того же города.
    assert.deepEqual([...(await store.unprofiled())].map((r: { username: string; city_id: string }) => [r.username, r.city_id]), [['gio_host', 'tbilisi']]);
    await store.saveHost({ telegram_id: 9500, username: 'gio_host', name: 'Гио', bio: null, channel: 'gio_supra', summary: null, city_id: 'tbilisi' });
    // Событие встало на его страницу по id (ADR-0016): сменил ник — событие на месте.
    const [gio] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.telegram_id, 9500));
    await store.saveHost({ telegram_id: 9500, username: 'gio_supra_new', name: 'Гио', bio: null, channel: 'gio_supra', summary: null, city_id: 'tbilisi' });
    assert.deepEqual(((await (await app.request(`/hosts/${gio!.id}`)).json()) as HostItem).events.map((e) => e.title), ['Хинкали']);
    await store.adoptHostChannels(5);
    assert.equal((await db.select().from(sources).where(eq(sources.channel, 'gio_supra')))[0]!.city_id, 'tbilisi');
  } finally {
    await store.end();
  }
  const listed = ((await (await call(admin, 'GET', '/admin/collected-events')).json()) as AdminCollectedEvent[]).find((e) => e.id === 'tbilisi_chat-1-0');
  assert.equal(listed!.city_id, 'tbilisi');
  // Без city_id витрина показывает первый город: событие и организатор другого города в неё не попадают…
  assert.ok(!(await feed()).includes('tbilisi_chat-1-0'));
  assert.ok(!((await (await call(admin, 'GET', '/hosts')).json()) as HostListItem[]).some((h) => h.username === 'gio_host'));
  // Список городов открыт всем: из него гость выбирает свой.
  assert.deepEqual(((await (await app.request('/cities')).json()) as City[]).map((c) => c.id), ['danang', 'tbilisi']);
  assert.deepEqual(((await tool('cities_list', {})) as City[]).map((c) => c.name), ['Дананг', 'Тифлис']);
  // …а с city_id — только этот город, и в REST, и в MCP.
  assert.deepEqual(((await (await app.request('/collected-events?city_id=tbilisi')).json()) as CollectedEventItem[]).map((e) => [e.id, e.city_id]), [['tbilisi_chat-1-0', 'tbilisi']]);
  assert.deepEqual(((await tool('collected_events_list', { city_id: 'tbilisi' })) as { id: string }[]).map((e) => e.id), ['tbilisi_chat-1-0']);
  assert.deepEqual(((await (await app.request('/hosts?city_id=tbilisi')).json()) as HostListItem[]).map((h) => h.username), ['gio_supra_new']);
  assert.deepEqual(((await tool('hosts_list', { city_id: 'tbilisi' })) as HostListItem[]).map((h) => h.username), ['gio_supra_new']);
  assert.deepEqual(await (await app.request('/collected-events?city_id=nowhere')).json(), []);
  assert.equal(((await tool('admin_collected_events_update', { collected_event_id: 'tbilisi_chat-1-0', city_id: 'danang' })) as AdminCollectedEvent).city_id, 'danang');
  assert.ok((await feed()).includes('tbilisi_chat-1-0'));
  assert.deepEqual(await tool('admin_collected_events_update', { collected_event_id: 'tbilisi_chat-1-0', city_id: 'nowhere' }), { error: 'city_not_found' });

  // Организатор и событие Ясвами: город указывает команда.
  const [gio] = await db.select().from(hosts).where(eq(hosts.telegram_id, 9500));
  assert.equal(((await (await call(admin, 'PATCH', `/admin/hosts/${gio!.id}`, { city_id: 'danang' })).json()) as Host).city_id, 'danang');
  assert.equal(((await (await call(admin, 'PATCH', `/admin/hosts/${gio!.id}`, { instagram_handle: '@Gio.Banya' })).json()) as Host).instagram_handle, 'gio.banya');
  assert.equal((await call(admin, 'PATCH', `/admin/hosts/${gio!.id}`, { instagram_handle: 'https://instagram.com/gio' })).status, 400);
  assert.equal(((await tool('admin_hosts_create', { username: 'nino_wine', city_id: 'tbilisi' })) as Host).city_id, 'tbilisi');
  // Услуги (Practice) живут в профиле мастера и идут за его городом: мастер другого города во вкладку «Услуги» не попадает.
  const [nino] = await db.update(hosts).set({ status: 'published' }).where(eq(hosts.username, 'nino_wine')).returning({ id: hosts.id });
  await db.insert(practicesTable).values({ host_id: nino!.id, title: 'Дегустация', topic: Object.keys(TOPIC_GUIDES)[0]!, status: 'published' });
  const services = async () => ((await (await call(admin, 'GET', '/hosts')).json()) as HostListItem[]).filter((h) => h.username === 'nino_wine').length;
  assert.equal(await services(), 0);
  await db.update(hosts).set({ city_id: 'danang' }).where(eq(hosts.username, 'nino_wine'));
  assert.equal(await services(), 1);
  const input = { user_id: await uid(70), kind: 'o', name: 'Супра', start_at: '2027-01-01T19:00:00+04:00', timezone: 'Asia/Tbilisi' };
  const supra = (await (await call(admin, 'POST', '/admin/events', { ...input, city_id: 'tbilisi' })).json()) as EventView;
  assert.equal(supra.event.city_id, 'tbilisi');
  assert.equal(((await tool('admin_events_update', { event_id: supra.event.id, city_id: 'danang' })) as EventView).event.city_id, 'danang');
  assert.deepEqual(await (await call(admin, 'POST', '/admin/events', { ...input, city_id: 'nowhere' })).json(), { error: 'city_not_found' });
  // Организатор сам город не выбирает: его событие получает город по умолчанию, лишнее поле отбрасывается.
  const featuresOn = settings.featuresOn;
  settings.featuresOn = ['event_create'];
  const own = (await (await call(admin, 'POST', '/events', { kind: 'o', name: 'Своё', start_at: '2027-01-02T19:00:00+07:00', timezone: 'Asia/Ho_Chi_Minh', city_id: 'tbilisi' })).json()) as EventView;
  assert.equal(own.event.city_id, 'danang');
  settings.featuresOn = featuresOn;
});

test('источник, где ИИ 20 публикаций подряд не нашёл событий, сборщик выключает с причиной; команда включила — счёт заново', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  await db.delete(sources).where(eq(sources.channel, 'danang_shop'));
  await call(admin, 'POST', '/admin/sources', { channel: 'danang_shop' });
  const { createStore } = await import(new URL('../../collector/src/store.mjs', import.meta.url).href);
  const store = createStore(url.href);
  const source = async () => ((await (await call(admin, 'GET', '/admin/sources')).json()) as AdminSource[]).find((s) => s.channel === 'danang_shop')!;
  try {
    // Найденное событие сбрасывает счёт: пустые разборы считаются подряд.
    for (let i = 0; i < 19; i++) assert.equal(await store.countParse('danang_shop', false, 20), false);
    assert.equal(await store.countParse('Danang_Shop', true, 20), false);
    assert.equal((await source()).empty_parses, 0);
    for (let i = 0; i < 19; i++) await store.countParse('danang_shop', false, 20);
    assert.equal((await source()).enabled, true);
    assert.equal(await store.countParse('danang_shop', false, 20), true);
    const off = await source();
    assert.deepEqual([off.enabled, off.disabled_reason, off.empty_parses], [false, '20 разборов подряд без событий', 20]);
    // Выключенный больше не считается; max 0 — не выключать никогда.
    assert.equal(await store.countParse('danang_shop', false, 20), false);
    const on = (await (await call(admin, 'PATCH', '/admin/sources/danang_shop', { enabled: true })).json()) as AdminSource;
    assert.deepEqual([on.enabled, on.disabled_reason, on.empty_parses], [true, null, 0]);
    for (let i = 0; i < 30; i++) assert.equal(await store.countParse('danang_shop', false, 0), false);
    assert.equal((await source()).enabled, true);
  } finally {
    await store.end();
    await db.delete(sources).where(eq(sources.channel, 'danang_shop'));
  }
});

test('город в архиве: гость его не видит, сборщик не читает и не ищет ему источники; вернуть — и всё как было', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const tool = async (name: string, args: object) =>
    JSON.parse(((await (await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: any }).result.content[0].text);
  const guestCities = async () => ((await (await app.request('/cities')).json()) as City[]).map((c) => c.id);
  assert.equal((await call(admin, 'POST', '/admin/cities', { id: 'colombo', name: 'Коломбо', timezone: 'Asia/Colombo' })).status, 201);
  await db.delete(sources).where(eq(sources.city_id, 'colombo'));
  await tool('admin_sources_create', { channel: 'colombo_events', city_id: 'colombo' });
  await tool('admin_sources_create', { channel: 'colombo_chat', city_id: 'colombo', kind: 'leads' });
  await db.delete(sourceSearches);

  const { createStore } = await import(new URL('../../collector/src/store.mjs', import.meta.url).href);
  const store = createStore(url.href);
  const read = async () => [
    ...(await store.sources()).map((x: { channel: string }) => x.channel),
    ...(await store.chats()).map((x: { chat: string }) => x.chat),
  ].filter((c: string) => c.startsWith('colombo'));
  try {
    assert.deepEqual(await read(), ['colombo_events', 'colombo_chat']);
    assert.equal(((await (await call(admin, 'GET', '/admin/cities')).json()) as City[]).find((c) => c.id === 'colombo')!.launch_status, 'launched');

    const archived = (await (await call(admin, 'PATCH', '/admin/cities/colombo', { launch_status: 'archived' })).json()) as City;
    assert.equal(archived.launch_status, 'archived');
    // Гость и роли (cities_list) города не видят, команда видит со статусом.
    assert.ok(!(await guestCities()).includes('colombo'));
    assert.ok(!((await tool('cities_list', {})) as City[]).some((c) => c.id === 'colombo'));
    assert.equal(((await tool('admin_cities_list', {})) as City[]).find((c) => c.id === 'colombo')!.launch_status, 'archived');
    // Сборщик: ни анонсов, ни чатов, ни нового поиска; поиск, поставленный раньше, ждёт, а не берётся.
    assert.deepEqual(await read(), []);
    await store.queueSourceSearches(30);
    assert.ok(!(await db.select().from(sourceSearches)).some((x) => x.city_id === 'colombo'));
    await db.delete(sourceSearches);
    await db.insert(sourceSearches).values({ city_id: 'colombo', names: ['Коломбо'] });
    assert.equal(await store.takeSourceSearch(), null);
    // Ничего не удалено: источники остались включёнными.
    assert.deepEqual((await db.select().from(sources).where(eq(sources.city_id, 'colombo'))).map((x) => x.enabled), [true, true]);

    // Город по умолчанию в архив не уходит.
    assert.deepEqual(await (await call(admin, 'PATCH', '/admin/cities/danang', { launch_status: 'archived' })).json(), { error: 'default_city' });
    assert.deepEqual(await tool('admin_cities_update', { city_id: 'danang', launch_status: 'archived' }), { error: 'default_city' });

    assert.equal(((await tool('admin_cities_update', { city_id: 'colombo', launch_status: 'launched' })) as City).launch_status, 'launched');
    assert.ok((await guestCities()).includes('colombo'));
    assert.deepEqual(await read(), ['colombo_events', 'colombo_chat']);
  } finally {
    await store.end();
    await db.delete(sourceSearches);
    await db.delete(sources).where(eq(sources.city_id, 'colombo'));
  }
});

test('поиск источников: команда ставит поиск города в очередь, второй не плодит; найденное, что уже в источниках, отмечено', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const tool = async (name: string, args: object) =>
    JSON.parse(((await (await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: any }).result.content[0].text);
  await db.delete(sourceSearches);
  await db.delete(sources);
  assert.equal((await call(tma(71, 'Аня'), 'POST', '/admin/source-searches', { city_id: 'danang' })).status, 403);

  // Ищем по названию и другим написаниям города.
  assert.deepEqual(((await (await call(admin, 'PATCH', '/admin/cities/danang', { aliases: ['Danang', 'Da Nang'] })).json()) as City).aliases, ['Danang', 'Da Nang']);
  const res = await call(admin, 'POST', '/admin/source-searches', { city_id: 'danang' });
  assert.equal(res.status, 202);
  const search = (await res.json()) as SourceSearch;
  assert.deepEqual([search.status, search.names, search.results], ['queued', ['Дананг', 'Danang', 'Da Nang'], []]);
  assert.equal(((await tool('admin_source_searches_create', { city_id: 'danang' })) as SourceSearch).id, search.id, 'пока поиск ждёт — тот же');
  assert.deepEqual(await tool('admin_source_searches_create', { city_id: 'nowhere' }), { error: 'city_not_found' });

  // Сборщик закончил (apps/collector/src/main.mjs, sourceSearch): `added` API считает по источникам на момент выдачи.
  const found = { channel: 'Danang_Yoga', title: 'Йога', group: false, members: 100, posts_30d: 10, event_like: 5, kind: 'announcements' as const };
  await db.update(sourceSearches).set({ status: 'done', results: [found, { ...found, channel: 'danang_chat', group: true, kind: 'leads' }], finished_at: new Date() });
  await call(admin, 'POST', '/admin/sources', { channel: 'danang_yoga' });
  const [done] = (await tool('admin_source_searches_list', { city_id: 'danang' })) as SourceSearch[];
  assert.deepEqual(done!.results.map((r) => [r.channel, r.kind, r.added]), [['Danang_Yoga', 'announcements', true], ['danang_chat', 'leads', false]]);

  assert.equal(((await (await call(admin, 'POST', '/admin/source-searches', { city_id: 'danang' })).json()) as SourceSearch).status, 'queued', 'после завершённого — новый');
  assert.equal(((await (await call(admin, 'GET', '/admin/source-searches?city_id=danang')).json()) as SourceSearch[]).length, 2);
  assert.equal(((await (await call(admin, 'GET', '/admin/source-searches?city_id=tbilisi')).json()) as SourceSearch[]).length, 0);
});

test('Запросы организатора: предложения по Practice, правка, Находки только свои', async () => {
  await insertHosts([
    { telegram_id: 9101, username: 'masha_massage', name: 'Маша', practices: [{ title: 'Массаж спины', topic: 'телесные практики', description: null, price: null, status: 'published' }] },
    { telegram_id: 9102, username: 'other_host', name: 'Другой' },
  ]);
  const masha = tma(9101, 'Маша');
  const other = tma(9102, 'Другой');

  // Не организатор видит только свои разовые поиски — предлагать ему не из чего; организатор становится подтверждённым, когда входит (auth.ts).
  assert.deepEqual(((await (await call(tma(9103, 'Гость'), 'GET', '/host-searches')).json()) as HostSearchList).entries, []);
  assert.equal((await call(tma(9103, 'Гость'), 'POST', '/host-searches', { query: 'ищут массаж' })).status, 403, 'постоянный Запрос — только организатору');
  assert.ok(((await (await call(masha, 'GET', '/me')).json()) as Me).host_id);

  const suggested = (await (await call(masha, 'GET', '/host-searches')).json()) as HostSearchList;
  assert.deepEqual(suggested.entries.map((e) => [e.query, e.status, e.keywords]), [['ищут массаж спины', 'suggested', null]]);
  // Второй раз не предлагаем заново.
  assert.equal(((await (await call(masha, 'GET', '/host-searches')).json()) as HostSearchList).entries.length, 1);

  const id = suggested.entries[0]!.id;
  const on = (await (await call(masha, 'PATCH', `/host-searches/${id}`, { status: 'active' })).json()) as HostSearch;
  assert.equal(on.status, 'active');
  // Сборщик вывел слова; новый текст их сбрасывает.
  await db.execute(sql`update host_searches set keywords = '{массаж}' where id = ${id}`);
  const rewritten = (await (await call(masha, 'PATCH', `/host-searches/${id}`, { query: 'ищут массаж, болит спина' })).json()) as HostSearch;
  assert.deepEqual([rewritten.query, rewritten.keywords, rewritten.status], ['ищут массаж, болит спина', null, 'active']);

  const created = await call(masha, 'POST', '/host-searches', { query: 'ищут остеопата' });
  assert.equal(created.status, 201);
  assert.equal(((await created.json()) as HostSearch).status, 'active');
  assert.equal((await call(masha, 'POST', '/host-searches', { query: 'a' })).status, 400);

  // Чужой Запрос не видно и не поменять.
  assert.equal((await call(other, 'PATCH', `/host-searches/${id}`, { status: 'paused' })).status, 404);
  assert.equal((await call(other, 'DELETE', `/host-searches/${id}`)).status, 404);

  const match = (n: number) => ({ search_id: id, chat: 'danang_chat', message_id: n, url: `https://t.me/danang_chat/${n}`, author_id: 77, author_name: 'Лена', author_username: 'lena', text: `болит спина, посоветуйте массаж ${n}`, sent_at: new Date() });
  await db.insert(hostSearchMatches).values([match(1), match(2), match(3)]);
  const page = (await (await call(masha, 'GET', '/host-searches/matches?pagination_limit=2')).json()) as HostSearchMatchList;
  assert.equal(page.entries.length, 2);
  assert.equal(page.has_more, true);
  const rest = (await (await call(masha, 'GET', `/host-searches/matches?pagination_limit=2&pagination_cursor=${page.next_cursor}`)).json()) as HostSearchMatchList;
  assert.deepEqual([rest.entries.length, rest.has_more, rest.next_cursor], [1, false, null]);
  assert.equal(new Set([...page.entries, ...rest.entries].map((m) => m.message_id)).size, 3);
  assert.equal(((await (await call(other, 'GET', '/host-searches/matches')).json()) as HostSearchMatchList).entries.length, 0);

  // Удалили Запрос — пропали и его Находки.
  assert.equal((await call(masha, 'DELETE', `/host-searches/${id}`)).status, 204);
  assert.equal(((await (await call(masha, 'GET', '/host-searches/matches')).json()) as HostSearchMatchList).entries.length, 0);
});

test('разовый поиск людей: только с возможностью people_search, не больше HOST_SEARCH_RUNS раз, ни включить, ни удалить', async () => {
  await insertHosts([{ telegram_id: 9111, username: 'anton_vocal', name: 'Антон' }]);
  const anton = tma(9111, 'Антон');
  await call(anton, 'GET', '/me'); // входит — профиль организатора становится подтверждённым
  const list = async () => (await (await call(anton, 'GET', '/host-searches')).json()) as HostSearchList;
  const [features, runs] = [settings.featuresOn, settings.hostSearchRuns];
  try {
    // Возможность по умолчанию выключена: поиска нет, и сервер это держит сам.
    settings.featuresOn = ['event_create'];
    assert.equal((await list()).runs_left, 0);
    const off = await call(anton, 'POST', '/host-searches/run', { query: 'хотят научиться петь' });
    assert.deepEqual([off.status, await off.json()], [403, { error: 'feature_off' }]);

    settings.featuresOn = ['event_create', 'people_search'];
    settings.hostSearchRuns = 1;
    assert.equal((await list()).runs_left, 1);
    const ran = await call(anton, 'POST', '/host-searches/run', { query: 'хотят научиться петь' });
    const search = (await ran.json()) as HostSearch;
    assert.deepEqual([ran.status, search.query, search.status, search.keywords], [201, 'хотят научиться петь', 'queued', null], 'ждёт сборщика');
    const [antonHost] = await db.select().from(hosts).where(eq(hosts.telegram_id, 9111));
    assert.deepEqual([search.user_id, search.host_id, search.city_id], [await uid(9111), antonHost!.id, antonHost!.city_id], 'ищем в городе организатора');
    assert.equal((await list()).runs_left, 0);
    const again = await call(anton, 'POST', '/host-searches/run', { query: 'ищут уроки вокала' });
    assert.deepEqual([again.status, await again.json()], [429, { error: 'runs_limit' }]);

    // Разовый поиск не включить постоянным и не удалить, чтобы запустить новый.
    assert.deepEqual(await (await call(anton, 'PATCH', `/host-searches/${search.id}`, { status: 'active' })).json(), { error: 'search_once' });
    assert.equal((await call(anton, 'DELETE', `/host-searches/${search.id}`)).status, 409);
    // Сборщик отработал — поиск всё равно считается в лимит.
    await db.update(hostSearches).set({ status: 'done' }).where(eq(hostSearches.id, search.id));
    assert.equal((await list()).runs_left, 0);
    // Лимит подняли — можно ещё раз.
    settings.hostSearchRuns = 2;
    assert.equal((await list()).runs_left, 1);
    assert.equal((await call(anton, 'POST', '/host-searches/run', { query: 'ищут уроки вокала' })).status, 201);

    // Сборщик закончил: организатору приходит сообщение в бота с числом найденных, один раз.
    settings.collectorSecret = 'collector-secret';
    await db.insert(hostSearchMatches).values({ search_id: search.id, chat: 'danang_chat', message_id: 7, url: 'https://t.me/danang_chat/7', author_id: 501, author_name: 'Лена', author_username: 'lena', author_photo_url: null, text: 'Подскажите педагога по вокалу', sent_at: new Date() });
    const done = (search_id: string) => app.request('/internal/host-search-done', { method: 'POST', headers: { 'content-type': 'application/json', 'x-collector-secret': 'collector-secret' }, body: JSON.stringify({ search_id }) });
    sent.length = 0;
    assert.equal((await done(search.id)).status, 204);
    const toAnton = () => sent.filter(([m, b]) => (m === 'sendMessage' || m === 'sendWidget') && b.chat_id === 9111).map(([, b]) => String(b.text ?? b.caption));
    assert.equal(toAnton().length, 1);
    assert.match(toAnton()[0]!, /Нашли 1 человек/);
    assert.match(toAnton()[0]!, /Подскажите педагога по вокалу/);
    await done(search.id);
    assert.equal(toAnton().length, 1, 'повтор сигнала второго сообщения не шлёт');
    assert.equal((await app.request('/internal/host-search-done', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ search_id: search.id }) })).status, 403, 'без секрета сборщика — отказ');
    settings.collectorSecret = '';

    // Страница организатора не нужна: ищем в городе по умолчанию, пока человек не выбрал свой; лимит — его собственный.
    const guest = await call(tma(9112, 'Гость'), 'POST', '/host-searches/run', { query: 'хотят петь' });
    const solo = (await guest.json()) as HostSearch;
    assert.deepEqual([guest.status, solo.user_id, solo.host_id, solo.city_id], [201, await uid(9112), null, settings.defaultCityId]);
    const mine = ((await (await call(tma(9112, 'Гость'), 'GET', '/host-searches')).json()) as HostSearchList);
    assert.deepEqual([mine.entries.map((e) => e.id), mine.runs_left], [[solo.id], 1]);
    // Пустой запрос — ошибка входа.
    assert.equal((await call(anton, 'POST', '/host-searches/run', { query: 'а' })).status, 400);
  } finally {
    [settings.featuresOn, settings.hostSearchRuns] = [features, runs];
  }
});

test('парность: у каждого инструмента MCP есть маршрут REST и наоборот', async () => {
  const PAIRS: Record<string, string> = {
    collected_events_list: 'GET /collected-events',
    collected_events_get: 'GET /collected-events/:id',
    hosts_list: 'GET /hosts',
    hosts_get: 'GET /hosts/:id',
    search: 'GET /search',
    products_list: 'GET /products',
    products_get: 'GET /products/:id',
    showcase_get: 'GET /showcase',
    hosts_practices_signup: 'POST /hosts/:id/practices/signup',
    hosts_get_self: 'GET /me/host',
    hosts_update_self: 'PATCH /me/host',
    collected_events_claim: 'POST /collected-events/:id/claim',
    collected_events_signup: 'POST /collected-events/:id/signup',
    topics_list: 'GET /topics',
    cities_list: 'GET /cities',
    users_get_self: 'GET /me',
    users_update_self: 'PATCH /me',
    me_collected_list: 'GET /me/collected',
    contacts_list: 'GET /contacts',
    sources_add: 'POST /sources',
    products_create: 'POST /products',
    practices_create: 'POST /practices',
    host_searches_list: 'GET /host-searches',
    host_searches_create: 'POST /host-searches',
    host_searches_run: 'POST /host-searches/run',
    host_searches_update: 'PATCH /host-searches/:id',
    host_searches_delete: 'DELETE /host-searches/:id',
    host_searches_matches_list: 'GET /host-searches/matches',
    events_list: 'GET /events',
    events_create: 'POST /events',
    events_get: 'GET /events/:id',
    events_update: 'PATCH /events/:id',
    events_rsvp: 'POST /events/:id/rsvp',
    events_ticket_types_create: 'POST /events/:id/ticket-types',
    events_ticket_types_update: 'PATCH /ticket-types/:id',
    events_ticket_types_delete: 'DELETE /ticket-types/:id',
    ...ADMIN_PAIRS,
  };
  const MCP_ONLY = ['person_events_list', 'person_events_get', 'person_events_create', 'person_events_update', 'person_sources_add', 'person_products_create', 'person_practices_create', 'person_host_searches_list', 'person_host_searches_run', 'person_host_searches_matches_list'];
  const REST_ONLY = [
    'GET /health', 'GET /config', 'GET /photos/:id', 'GET /topics/:slug/icon', 'POST /internal/host-search-done', 'POST /telegram/webhook', 'POST /internal/account-message', 'POST /internal/account-typing', 'POST /internal/lead', 'GET /admin/live',
    'GET /auth/telegram/login', 'GET /auth/telegram/callback', 'POST /auth/logout', 'POST /auth/apple', 'POST /auth/google', 'POST /tokens', 'DELETE /tokens', 'DELETE /me',
    'POST /collected-events/:id/visit', 'POST /events/:id/visit', 'POST /hosts/:id/share',
    'POST /admin/accounts/:id/login', 'POST /admin/conversations/:id/media', 'POST /admin/blasts/media',
  ];

  settings.adminIds = [70];
  await call(tma(70, 'Админ'), 'GET', '/events');
  const res = await call(`Bearer ${await issueToken(db, await uid(70))}`, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  assert.deepEqual(tools.sort(), [...Object.keys(PAIRS), ...MCP_ONLY].sort());

  // Маршруты приложения без промежуточных обработчиков (у них метод ALL) и самого входа MCP.
  const routes = [...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))];
  assert.deepEqual(routes.sort(), [...Object.values(PAIRS), ...REST_ONLY].sort());
});

// --- Журнал действий команды и отмена (audit.ts, ADR-0004)

const ADMIN = 70; // Telegram id админа (ADMIN_IDS); его пользователь — uid(ADMIN)
const mcpCall = async (auth: string, name: string, args: object) => {
  const res = await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return { error: !!result.isError, body: JSON.parse(result.content[0]!.text) };
};
const lastAction = async () => (await db.select().from(adminActions).orderBy(desc(adminActions.created_at)).limit(1))[0];

/** Свой маленький мир на каждый вызов: организатор, гость, событие с двумя типами, отзыв, каталог, профиль, аккаунт, диалог. */
let worlds = 0;
async function world() {
  const n = ++worlds;
  const base = 600_000 + n * 10;
  const [hostId, guestId, otherId] = [base + 1, base + 2, base + 3];
  await db.insert(users).values([hostId, guestId, otherId].map((id) => ({ id, first_name: `U${id}`, username: `u${id}`, lang: 'ru', timezone: 'UTC' })));
  const eventId = `e_audit${n}`;
  await db.insert(eventsTable).values({ id: eventId, user_id: hostId, kind: 'o', name: 'Событие', start_at: new Date(Date.now() + 86_400_000), timezone: 'UTC', status: 'published', allow_plus_one: true });
  const [t1, t2] = await db.insert(ticketTypes).values([{ event_id: eventId, name: 'A' }, { event_id: eventId, name: 'B', position: 1 }]).returning();
  await db.insert(guests).values({ event_id: eventId, user_id: guestId, approval_status: 'approved', event_ticket_type_id: t1!.id, registered_at: new Date() });
  await db.insert(eventFeedback).values({ event_id: eventId, user_id: guestId, rating: 5, comment: 'Отлично' });
  const [contact] = await db.insert(contacts).values({ host_user_id: hostId, user_id: guestId }).returning();
  const starts = new Date(Date.now() + 86_400_000);
  await insertCollected({
    external_id: `telegram:auditchan/${n}#0`, channel: 'auditchan', status: 'approved', starts_at: starts, signup_url: '', announcement: { url: `https://t.me/auditchan/${n}` },
    event: { title: 'Баня', description: '', starts_at: starts.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username: null, whatsapp_phone: null, url: null },
  });
  const [profile] = await addHost({ telegram_id: base + 5, username: `host${n}`, name: 'Орг' });
  const [practice] = await db.insert(practicesTable).values({ host_id: profile!.id, title: 'Массаж', topic: 'телесные практики' }).returning();
  await db.insert(practiceFeedback).values({ practice_id: practice!.id, host_id: profile!.id, user_id: guestId, via: 'signup', attended: true, rating: 5, comment: 'Отлично' });
  const [product] = await db.insert(products).values({ host_id: profile!.id, title: 'Медовик', title_key: 'медовик', category: 'bakery', announcement: { url: `https://t.me/auditfood/${n}`, text: 'Медовик 55k' } }).returning();
  const [account] = await db.insert(tgAccounts).values({ label: 'Основной', phone: `+7900${base}` }).returning();
  const [shelf] = await db.insert(shelves).values({ city_id: 'danang', title: `Полка ${n}`, rule: { period: 'week' }, author: 'team', position: 1000 + n }).returning();
  const source = `auditsrc${n}`;
  await db.insert(sources).values({ channel: source });
  const [conversation] = await db.insert(conversations).values({ channel: 'bot', peer_id: guestId, peer_name: 'Гость' }).returning();
  const [draft] = await db.insert(messages).values({ conversation_id: conversation!.id, direction: 'out', author: 'agent:host', text: 'Привет', status: 'draft' }).returning();
  return {
    n, hostId, guestId, otherId, eventId, t1: t1!.id, t2: t2!.id, slug: `auditchan-${n}-0`, profileId: profile!.id, practiceId: practice!.id, productId: product!.id, accountId: account!.id,
    conversationId: conversation!.id, draftId: draft!.id, contactId: contact!.id, source, shelfId: shelf!.id,
  };
}
type World = Awaited<ReturnType<typeof world>>;
interface Case { args: object; params?: Record<string, string | number>; body?: object; entity_id: string | ((res: any) => string) }

// Каждое изменяющее действие команды: как вызвать его в MCP и в REST и чего касается строка журнала.
const CASES: Record<string, (w: World) => Case | Promise<Case>> = {
  admin_events_create: (w) => {
    const input = { user_id: w.otherId, kind: 'o', name: 'Новое', start_at: '2027-01-01T10:00:00+07:00', timezone: 'Asia/Ho_Chi_Minh' };
    return { args: input, body: input, entity_id: (r) => r.event.id };
  },
  admin_events_update: (w) => ({ args: { event_id: w.eventId, name: 'Другое' }, params: { id: w.eventId }, body: { name: 'Другое' }, entity_id: w.eventId }),
  admin_events_delete: (w) => ({ args: { event_id: w.eventId }, params: { id: w.eventId }, entity_id: w.eventId }),
  admin_events_guests_update: (w) => ({
    args: { event_id: w.eventId, user_id: w.otherId, approval_status: 'approved', event_ticket_type_id: w.t1, plus_ones: 1 }, params: { id: w.eventId, user_id: w.otherId },
    body: { approval_status: 'approved', event_ticket_type_id: w.t1, plus_ones: 1 }, entity_id: w.eventId,
  }),
  admin_events_guests_remove: (w) => ({ args: { event_id: w.eventId, user_id: w.guestId }, params: { id: w.eventId, user_id: w.guestId }, entity_id: w.eventId }),
  admin_events_ticket_types_create: (w) => ({ args: { event_id: w.eventId, name: 'C' }, params: { id: w.eventId }, body: { name: 'C' }, entity_id: w.eventId }),
  admin_events_ticket_types_update: (w) => ({ args: { event_ticket_type_id: w.t2, name: 'BB' }, params: { id: w.t2 }, body: { name: 'BB' }, entity_id: w.eventId }),
  admin_events_ticket_types_delete: (w) => ({ args: { event_ticket_type_id: w.t2 }, params: { id: w.t2 }, entity_id: w.eventId }),
  admin_events_feedback_delete: (w) => ({ args: { event_id: w.eventId, user_id: w.guestId }, params: { id: w.eventId, user_id: w.guestId }, entity_id: w.eventId }),
  admin_collected_events_update: (w) => ({ args: { collected_event_id: w.slug, title: 'Баня на углях' }, params: { id: w.slug }, body: { title: 'Баня на углях' }, entity_id: w.slug }),
  admin_collected_events_update_status: (w) => ({ args: { collected_event_ids: [w.slug], status: 'rejected' }, body: { collected_event_ids: [w.slug], status: 'rejected' }, entity_id: w.slug }),
  admin_collected_events_delete: (w) => ({ args: { collected_event_id: w.slug }, params: { id: w.slug }, entity_id: w.slug }),
  admin_collected_events_redo: (w) => ({ args: { collected_event_id: w.slug }, params: { id: w.slug }, entity_id: w.slug }),
  admin_covers_set: (w) => ({ args: { id: w.slug }, params: { id: w.slug }, body: {}, entity_id: w.slug }),
  admin_videos_request: (w) => ({ args: { id: w.slug }, params: { id: w.slug }, entity_id: w.slug }),
  admin_hosts_create: (w) => ({ args: { username: `@newhost${w.n}` }, body: { username: `t.me/newhost${w.n}` }, entity_id: (r) => r.id }),
  admin_hosts_update: (w) => ({ args: { host_id: w.profileId, name: 'Игорь' }, params: { id: w.profileId }, body: { name: 'Игорь' }, entity_id: w.profileId }),
  admin_practices_update: (w) => ({ args: { practice_id: w.practiceId, status: 'published' }, params: { id: w.practiceId }, body: { status: 'published' }, entity_id: w.profileId }),
  admin_products_update: (w) => ({ args: { product_id: w.productId, status: 'published' }, params: { id: w.productId }, body: { status: 'published' }, entity_id: w.productId }),
  admin_shelves_create: (w) => {
    const input = { city_id: 'danang', title: `Новая ${w.n}`, rule: { period: 'week' } };
    return { args: input, body: input, entity_id: (r) => r.id };
  },
  admin_shelves_update: (w) => ({ args: { shelf_id: w.shelfId, title: 'Другая' }, params: { id: w.shelfId }, body: { title: 'Другая' }, entity_id: w.shelfId }),
  admin_shelves_delete: (w) => ({ args: { shelf_id: w.shelfId }, params: { id: w.shelfId }, entity_id: w.shelfId }),
  admin_hosts_delete: (w) => ({ args: { host_id: w.profileId }, params: { id: w.profileId }, entity_id: w.profileId }),
  admin_hosts_feedback_update: (w) => ({
    args: { host_id: w.profileId, practice_id: w.practiceId, user_id: w.guestId, verified: true }, params: { id: w.profileId, practice_id: w.practiceId, user_id: w.guestId },
    body: { verified: true }, entity_id: w.profileId,
  }),
  admin_hosts_feedback_delete: (w) => ({
    args: { host_id: w.profileId, practice_id: w.practiceId, user_id: w.guestId }, params: { id: w.profileId, practice_id: w.practiceId, user_id: w.guestId }, entity_id: w.profileId,
  }),
  admin_users_update: (w) => ({ args: { user_id: w.otherId, first_name: 'Иван' }, params: { id: w.otherId }, body: { first_name: 'Иван' }, entity_id: String(w.otherId) }),
  admin_users_delete: (w) => ({ args: { user_id: w.guestId }, params: { id: w.guestId }, entity_id: String(w.guestId) }),
  admin_users_tokens_revoke: (w) => ({ args: { user_id: w.otherId }, params: { id: w.otherId }, entity_id: String(w.otherId) }),
  admin_topics_create: (w) => {
    const topic = { name: `тема ${w.n}`, slug: `t${w.n}`, emoji: '🎯', color: '#123456', what: 'Что', why: 'Зачем', first: 'Впервые', not_for: 'Кому нет' };
    return { args: topic, body: topic, entity_id: topic.name };
  },
  admin_topics_update: () => ({ args: { name: 'кино', emoji: '🎞' }, params: { name: 'кино' }, body: { emoji: '🎞' }, entity_id: 'кино' }),
  admin_sources_create: (w) => ({ args: { channel: `@newsrc${w.n}` }, body: { channel: `t.me/newsrc${w.n}` }, entity_id: (r) => r.channel }),
  admin_sources_update: (w) => ({ args: { channel: w.source.toUpperCase(), enabled: false }, params: { channel: w.source }, body: { enabled: false }, entity_id: w.source }),
  admin_cities_create: (w) => {
    const input = { id: `city${w.n}`, name: 'Город', timezone: 'Asia/Tbilisi' };
    return { args: input, body: input, entity_id: input.id };
  },
  admin_cities_update: () => ({ args: { city_id: 'danang', name: 'Дананг' }, params: { id: 'danang' }, body: { name: 'Дананг' }, entity_id: 'danang' }),
  admin_source_searches_create: () => ({ args: { city_id: 'danang' }, body: { city_id: 'danang' }, entity_id: 'danang' }),
  admin_contacts_remove: (w) => ({ args: { contact_id: w.contactId }, params: { id: w.contactId }, entity_id: w.contactId }),
  admin_accounts_create: (w) => {
    const input = { label: 'Второй', phone: `+7911${w.hostId}` };
    return { args: input, body: input, entity_id: (r) => r.id };
  },
  admin_accounts_update: (w) => ({ args: { account_id: w.accountId, label: 'Запасной' }, params: { id: w.accountId }, body: { label: 'Запасной' }, entity_id: w.accountId }),
  admin_accounts_delete: (w) => ({ args: { account_id: w.accountId }, params: { id: w.accountId }, entity_id: w.accountId }),
  admin_conversations_update: (w) => ({ args: { conversation_id: w.conversationId, mode: 'human' }, params: { id: w.conversationId }, body: { mode: 'human' }, entity_id: w.conversationId }),
  admin_messages_send: (w) => ({ args: { conversation_id: w.conversationId, text: 'Здравствуйте' }, params: { id: w.conversationId }, body: { text: 'Здравствуйте' }, entity_id: w.conversationId }),
  admin_drafts_send: (w) => ({ args: { message_id: w.draftId }, params: { id: w.draftId }, body: {}, entity_id: w.draftId }),
  admin_drafts_update: (w) => ({ args: { message_id: w.draftId, text: 'Добрый день' }, params: { id: w.draftId }, body: { text: 'Добрый день' }, entity_id: w.draftId }),
  admin_drafts_reject: (w) => ({ args: { message_id: w.draftId }, params: { id: w.draftId }, entity_id: w.draftId }),
  // Рассылка уходит в фоне: следующая не начнётся, пока не ушла прошлая. Число — то, что в группе сейчас (мир добавил организатора).
  admin_blasts_create: async () => {
    await blastsIdle();
    const { recipient_count } = (await (await call(tma(ADMIN, 'Админ'), 'GET', '/admin/blasts/recipients?recipient_group=hosts')).json()) as BlastRecipients;
    const input = { recipient_group: 'hosts', text: 'Привет, мастера', recipient_count };
    return { args: input, body: input, entity_id: (r) => r.id };
  },
  admin_actions_undo: async (w) => {
    assert.equal((await call(tma(ADMIN, 'Админ'), 'PATCH', `/admin/events/${w.eventId}`, { name: 'Для отмены' })).status, 200);
    const { id } = (await lastAction())!;
    return { args: { action_id: id }, params: { id }, entity_id: w.eventId };
  },
};

test('журнал: каждое изменяющее действие команды оставляет запись — кто, откуда, что и с чем', async () => {
  settings.adminIds = [ADMIN];
  settings.illustratorUrl = 'http://illustrator.test';
  settings.illustratorDailyLimit = 1000;
  const draw = illustrator.ask;
  illustrator.ask = async () => null;
  const admin = tma(ADMIN, 'Админ');

  // Список случаев сверяется со входами: новая изменяющая операция без строки здесь роняет тест.
  const listed = await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = ((await listed.json()) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools;
  assert.deepEqual(Object.keys(CASES).sort(), tools.filter((t) => t.name.startsWith('admin_') && !t.annotations.readOnlyHint).map((t) => t.name).sort());
  const restWrites = [...new Set(app.routes.filter((r) => r.path.startsWith('/admin') && r.method !== 'GET' && r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))];
  assert.deepEqual(restWrites.sort(), [...Object.keys(CASES).map((t) => ADMIN_PAIRS[t]!), 'POST /admin/accounts/:id/login', 'POST /admin/conversations/:id/media', 'POST /admin/blasts/media'].sort());

  for (const [name, make] of Object.entries(CASES)) {
    const viaMcp = await make(await world());
    const done = await mcpCall(admin, name, viaMcp.args);
    assert.equal(done.error, false, `${name} (MCP): ${JSON.stringify(done.body)}`);
    let row = await lastAction();
    const mcpId = typeof viaMcp.entity_id === 'string' ? viaMcp.entity_id : viaMcp.entity_id(done.body);
    assert.deepEqual([row!.actor_id, row!.via, row!.action, row!.entity_id], [await uid(ADMIN), 'mcp', name, mcpId], name);

    const viaRest = await make(await world());
    const [method, template] = ADMIN_PAIRS[name]!.split(' ') as [string, string];
    const path = template.replace(/:(\w+)/g, (_m, key: string) => encodeURIComponent(String(viaRest.params![key])));
    const res = await call(admin, method, path, viaRest.body);
    assert.ok(res.ok, `${name} (REST ${method} ${path}): ${res.status} ${await res.clone().text()}`);
    row = await lastAction();
    const restId = typeof viaRest.entity_id === 'string' ? viaRest.entity_id : viaRest.entity_id(await res.json());
    assert.deepEqual([row!.actor_id, row!.via, row!.action, row!.entity_id], [await uid(ADMIN), 'admin', name, restId], `${name} (REST)`);
  }

  // От имени пользователя через as_user_id — тоже строка журнала, без отмены.
  const w = await world();
  assert.equal((await mcpCall(admin, 'events_update', { as_user_id: w.hostId, event_id: w.eventId, name: 'Сам организатор' })).error, false);
  const row = await lastAction();
  assert.deepEqual([row!.action, row!.entity, row!.entity_id, row!.undoable, row!.via], ['events_update', 'user', String(w.hostId), false, 'mcp']);
  assert.equal((await mcpCall(admin, 'events_list', { as_user_id: w.hostId })).error, false);
  assert.equal((await lastAction())!.id, row!.id, 'чтение в журнал не пишется');

  // Страницы журнала: новые сверху, курсор ведёт дальше.
  const page = (await (await call(admin, 'GET', '/admin/actions?pagination_limit=2')).json()) as AdminActionList;
  assert.deepEqual([page.entries.length, page.has_more, page.entries[0]!.id], [2, true, row!.id]);
  assert.ok(!('before' in page.entries[0]!), 'снимки — только в admin_actions_get');
  const next = (await (await call(admin, 'GET', `/admin/actions?pagination_limit=2&pagination_cursor=${page.next_cursor}`)).json()) as AdminActionList;
  assert.ok(next.entries.every((e) => !page.entries.some((p) => p.id === e.id)) && next.entries.length === 2);
  const filtered = (await (await call(admin, 'GET', `/admin/actions?entity=user&entity_id=${w.hostId}`)).json()) as AdminActionList;
  assert.deepEqual(filtered.entries.map((e) => e.action), ['events_update']);
  assert.equal((await call(tma(w.guestId, 'Гость'), 'GET', '/admin/actions')).status, 403);

  await new Promise((r) => setTimeout(r, 20)); // заказы роликов уходят после фиксации
  illustrator.ask = draw;
  settings.illustratorUrl = '';
});

test('отмена: правка и удаление возвращаются целиком; после чужой правки, повторно и неотменяемое — отказ', async () => {
  settings.adminIds = [ADMIN];
  const admin = tma(ADMIN, 'Админ');
  const undo = (id: string) => call(admin, 'POST', `/admin/actions/${id}/undo`);
  const eventOf = async (id: string) => (await call(admin, 'GET', `/admin/events/${id}`)).json() as Promise<EventView>;
  // updated_at в снимок не входит (его сдвигает любое обновление): после отмены это время восстановления.
  const stable = ({ updated_at: _, ...event }: EventView['event']) => event;

  // Правка события → отмена возвращает поля.
  const w = await world();
  const before = await eventOf(w.eventId);
  await call(admin, 'PATCH', `/admin/events/${w.eventId}`, { name: 'Переименовано', max_capacity: 10 });
  const edit = (await lastAction())!;
  assert.deepEqual([edit.undoable, edit.undone_by, (edit.input as { name: string }).name], [true, null, 'Переименовано']);
  const res = await undo(edit.id);
  assert.equal(res.status, 201);
  const undone = (await res.json()) as AdminAction;
  assert.deepEqual([undone.action, undone.undo_of, undone.entity_id], ['admin_actions_undo', edit.id, w.eventId]);
  assert.deepEqual(stable((await eventOf(w.eventId)).event), stable(before.event));
  assert.equal(((await (await call(admin, 'GET', `/admin/actions/${edit.id}`)).json()) as AdminAction).undone_by, undone.id);

  // Повторно — нельзя; отмена отмены возвращает правку.
  assert.deepEqual([(await undo(edit.id)).status, await (await undo(edit.id)).json()], [409, { error: 'already_undone' }]);
  assert.equal((await undo(undone.id)).status, 201);
  assert.equal((await eventOf(w.eventId)).event.name, 'Переименовано');

  // Правка после действия — отмена затёрла бы её: changed_since.
  await call(admin, 'PATCH', `/admin/events/${w.eventId}`, { name: 'Первая' });
  const first = (await lastAction())!;
  await call(admin, 'PATCH', `/admin/events/${w.eventId}`, { name: 'Вторая' });
  assert.deepEqual(await (await undo(first.id)).json(), { error: 'changed_since' });
  // Гость сам поменял ответ — это тоже изменение события.
  await call(admin, 'PATCH', `/admin/events/${w.eventId}`, { name: 'Третья' });
  const third = (await lastAction())!;
  assert.equal((await call(tma(w.guestId, 'Гость'), 'POST', `/events/${w.eventId}/rsvp`, { approval_status: 'maybe' })).status, 200);
  assert.deepEqual(await (await undo(third.id)).json(), { error: 'changed_since' });

  // Удаление события с гостями, типами билетов и отзывом → отмена возвращает всё.
  const v = await world();
  const guestsBefore = (await (await call(admin, 'GET', `/admin/events/${v.eventId}/guests`)).json()) as AdminGuest[];
  const full = await eventOf(v.eventId);
  assert.equal((await call(admin, 'DELETE', `/admin/events/${v.eventId}`)).status, 204);
  assert.equal((await call(admin, 'GET', `/admin/events/${v.eventId}`)).status, 404);
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  const back = await eventOf(v.eventId);
  assert.deepEqual([stable(back.event), back.ticket_types, back.guest_counts, back.feedback], [stable(full.event), full.ticket_types, full.guest_counts, full.feedback]);
  assert.deepEqual(await (await call(admin, 'GET', `/admin/events/${v.eventId}/guests`)).json(), guestsBefore);

  // Удаление пользователя возвращается с его ответами; собранное событие — с обложкой.
  const u = await world();
  await db.insert(photos).values({ event_id: `auditchan-${u.n}-0`, source: 'x', data: Buffer.from([0xff, 0xd8, 9]) });
  assert.deepEqual(await (await call(admin, 'DELETE', `/admin/users/${u.hostId}`)).json(), { error: 'user_has_events' });
  assert.equal((await call(admin, 'DELETE', `/admin/users/${u.guestId}`)).status, 204);
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  assert.deepEqual(((await (await call(admin, 'GET', `/admin/events/${u.eventId}/guests`)).json()) as AdminGuest[]).map((g) => g.user_id), [u.guestId]);
  // Сборщик обновил отклик на публикацию — это не правка: отмена по-прежнему проходит.
  await call(admin, 'PATCH', `/admin/collected-events/${u.slug}`, { title: 'Поправили' });
  await db.update(eventsTable).set({ views: 100, reactions: 5 }).where(eq(eventsTable.external_id, `telegram:auditchan/${u.n}#0`));
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  assert.equal((await call(admin, 'DELETE', `/admin/collected-events/${u.slug}`)).status, 204);
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  const [cover] = await db.select().from(photos).where(eq(photos.event_id, `auditchan-${u.n}-0`));
  assert.deepEqual(cover!.data, Buffer.from([0xff, 0xd8, 9]));

  // Организатор удаляется и возвращается вместе с Practice и записями на них; решение по одной Practice отменяется.
  await db.insert(practiceSignups).values({ practice_id: u.practiceId, host_id: u.profileId, user_id: u.otherId });
  assert.equal((await call(admin, 'PATCH', `/admin/practices/${u.practiceId}`, { status: 'published' })).status, 200);
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  assert.equal((await db.select().from(practicesTable).where(eq(practicesTable.id, u.practiceId)))[0]!.status, 'pending');
  assert.equal((await call(admin, 'DELETE', `/admin/hosts/${u.profileId}`)).status, 204);
  assert.equal((await db.select().from(practiceSignups).where(eq(practiceSignups.host_id, u.profileId))).length, 0);
  assert.equal((await undo((await lastAction())!.id)).status, 201);
  assert.deepEqual((await db.select().from(practiceSignups).where(eq(practiceSignups.host_id, u.profileId))).map((r) => [r.practice_id, r.user_id]), [[u.practiceId, u.otherId]]);

  // Неотменяемое: ушло в Telegram.
  await call(admin, 'POST', `/admin/conversations/${u.conversationId}/messages`, { text: 'Привет' });
  const sentAction = (await lastAction())!;
  assert.deepEqual([sentAction.action, sentAction.undoable], ['admin_messages_send', false]);
  assert.deepEqual([(await undo(sentAction.id)).status, await (await undo(sentAction.id)).json()], [409, { error: 'not_undoable' }]);
  assert.equal((await call(admin, 'POST', '/admin/actions/00000000-0000-0000-0000-000000000000/undo')).status, 404);
});

test('журнал: секреты входа в аккаунт не попадают в запись', async () => {
  settings.adminIds = [ADMIN];
  const w = await world();
  await db.update(tgAccounts).set({ status: 'login_code', session: 'secret-session' }).where(eq(tgAccounts.id, w.accountId));
  assert.equal((await call(tma(ADMIN, 'Админ'), 'POST', `/admin/accounts/${w.accountId}/login`, { secret: '73519' })).status, 204);
  const row = (await lastAction())!;
  assert.deepEqual([row.action, row.input, row.undoable], ['admin_accounts_login', {}, false]);
  const text = JSON.stringify(row);
  assert.ok(!text.includes('73519') && !text.includes('secret-session'), 'ни кода, ни сессии');
});

test('журнал: картинку обложки не хранит, только пометку о ней', async () => {
  settings.adminIds = [ADMIN];
  const w = await world();
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal((await call(tma(ADMIN, 'Админ'), 'POST', `/admin/covers/${w.slug}`, { image_url: png })).status, 200);
  const row = (await lastAction())!;
  assert.deepEqual([row.action, row.input], ['admin_covers_set', { image_url: `data:… (${png.length} символов)` }]);
});

test('обложки — в бакете R2: в базе только адрес, старые ссылки ведут в бакет, перенос забирает лежащие в базе', async () => {
  settings.adminIds = [ADMIN];
  const puts: { key: string; data: Buffer; type: string }[] = [];
  setBucket({ put: async (key, data, type) => (puts.push({ key, data, type }), `https://media.test/${key}`) });
  try {
    const w = await world();
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const res = await call(tma(ADMIN, 'Админ'), 'POST', `/admin/covers/${w.slug}`, { image_url: png });
    const { cover_url } = (await res.json()) as { cover_url: string };
    assert.equal(res.status, 200);
    assert.match(cover_url, new RegExp(`^https://media\\.test/covers/event/${w.slug}-[0-9a-f]{16}\\.jpg$`));
    assert.deepEqual([puts.length, puts[0]!.type, puts[0]!.data[0], puts[0]!.data[1]], [1, 'image/jpeg', 0xff, 0xd8], 'в бакет ушёл пережатый JPEG');
    const [row] = await db.select().from(photos).where(eq(photos.event_id, `auditchan-${w.n}-0`));
    assert.deepEqual([row!.data, row!.url], [null, cover_url], 'байтов в базе нет');
    const old = await app.request(`/photos/${row!.id}`);
    assert.deepEqual([old.status, old.headers.get('location')], [301, cover_url], 'ссылка /api/photos/<id> ведёт в бакет');

    // Перенос: обложка своего события из базы уезжает в бакет, аватар остаётся в базе.
    const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).jpeg().toBuffer();
    const [cover] = await db.insert(photos).values({ event_id: w.eventId, source: 'x', data: jpeg }).returning();
    await db.delete(photos).where(eq(photos.user_id, w.otherId));
    const [avatar] = await db.insert(photos).values({ user_id: w.otherId, source: 'telegram:userpic/x', data: jpeg }).returning();
    const moved = await moveCoversToBucket(db, bucket()!);
    assert.ok(moved.count >= 1);
    const [after] = await db.select().from(photos).where(eq(photos.id, cover!.id));
    assert.deepEqual([after!.data, after!.url], [null, `https://media.test/covers/event/${w.eventId}-${createHash('sha256').update(jpeg).digest('hex').slice(0, 16)}.jpg`]);
    assert.deepEqual((await db.select().from(photos).where(eq(photos.id, avatar!.id)))[0]!.data, jpeg, 'аватар не переносится');
    assert.equal((await moveCoversToBucket(db, bucket()!)).count, 0, 'повторный запуск ничего не делает');
  } finally {
    setBucket(null);
  }
});

test('журнал: упавшее действие не оставляет ни изменения, ни записи, ни побочных действий', async () => {
  const w = await world();
  const [host] = await db.select().from(users).where(eq(users.id, w.hostId));
  const ctx = { actor: host!, via: 'admin' as const };
  let fired = false;
  await assert.rejects(audited(db, ctx, { action: 'test_fail', entity: 'event', id: w.eventId }, async (tx) => {
    await updateEvent(tx, host!, w.eventId, { name: 'Не сохранится' }); // своя транзакция сервиса — точка сохранения внутри
    afterCommit(tx, () => (fired = true));
    throw new AppError('boom', 409);
  }), { message: 'boom' });
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, w.eventId));
  assert.deepEqual([event!.name, event!.rev], ['Событие', 0]);
  assert.equal((await db.select().from(adminActions).where(eq(adminActions.action, 'test_fail'))).length, 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fired, false, 'побочное действие не случилось');

  // Через вход: отказ правил — ни записи, ни изменения.
  settings.adminIds = [ADMIN];
  const count = (await db.select().from(adminActions)).length;
  const setGuest = (body: object) => call(tma(ADMIN, 'Админ'), 'PUT', `/admin/events/${w.eventId}/guests/${w.otherId}`, { approval_status: 'approved', event_ticket_type_id: w.t1, ...body });
  assert.equal((await setGuest({ plus_ones: 11 })).status, 400);
  await db.update(eventsTable).set({ allow_plus_one: false }).where(eq(eventsTable.id, w.eventId));
  assert.deepEqual(await (await setGuest({ plus_ones: 1 })).json(), { error: 'plus_one_off' });
  assert.equal((await db.select().from(adminActions)).length, count);
});

test('безопасность: чужой контакт не даёт права на событие, токен роли ограничен, сессия истекает, лимиты', async () => {
  // Опубликованное событие без личного контакта: посторонний подтвердить его не может.
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  const e = extracted({ title: 'Экстатик у моря' });
  await insertCollected({
    external_id: 'telegram:danangyoga/100#0', channel: 'danangyoga', announcement: { url: 'https://t.me/danangyoga/100' }, event: e,
    starts_at: new Date(e.starts_at), signup_url: '', status: 'published',
  });
  const bob = tma(7002, 'Боб');
  assert.equal((await call(bob, 'POST', '/collected-events/danangyoga-100-0/claim')).status, 403);
  // Контакт в анонсе, который команда ещё не проверила, права на событие не даёт.
  await db.update(eventsTable).set({ showcase_status: 'pending', telegram_username: 'u7002' });
  assert.equal((await call(bob, 'POST', '/collected-events/danangyoga-100-0/claim')).status, 404);
  assert.deepEqual(((await (await call(bob, 'GET', '/me')).json()) as Me).claimable, []);

  // Токен роли: только MCP и только свои инструменты, даже если его владелец — админ.
  settings.adminIds = [70];
  await call(tma(70, 'Админ'), 'GET', '/events');
  const rpc = async (auth: string, method: string, params?: object) => (await (await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })).json()) as any;
  const names = async (auth: string) => ((await rpc(auth, 'tools/list')).result.tools as { name: string }[]).map((t) => t.name).sort();
  const role = `Bearer ${await issueToken(db, await uid(4), { scope: 'support' })}`;
  assert.deepEqual(await names(role), ['collected_events_list', 'hosts_list', 'person_events_create', 'person_events_get', 'person_events_list', 'person_events_update', 'person_host_searches_list', 'person_host_searches_matches_list', 'person_host_searches_run', 'person_practices_create', 'person_products_create', 'person_sources_add', 'products_get', 'products_list', 'search', 'topics_list']);
  assert.deepEqual(await names(`Bearer ${await issueToken(db, await uid(70), { scope: 'catalog' })}`), ['collected_events_list', 'hosts_list', 'products_get', 'products_list', 'search']);
  const denied = await rpc(role, 'tools/call', { name: 'admin_users_search', arguments: {} });
  assert.ok(denied.error || denied.result.isError, 'инструмент команды токену роли не отвечает');
  for (const path of ['/me', '/events', '/admin/inbox']) assert.equal((await call(role, 'GET', path)).status, 403, `REST закрыт: ${path}`);

  // Сессия сайта живёт столько же, сколько cookie; бессрочным остаётся только токен без срока.
  assert.equal((await app.request('/me', { headers: { cookie: `ysw_session=${await issueToken(db, await uid(7002), { ttlS: -1 })}` } })).status, 401);
  assert.equal((await app.request('/me', { headers: { cookie: `ysw_session=${await issueToken(db, await uid(7002), { ttlS: 60 })}` } })).status, 200);

  // Ссылку на встречу видят организатор и те, кто идёт.
  const { event, ticket_types } = await newEvent(tma(7003, 'Хост'), { meeting_url: 'https://meet.example/x' });
  const guest = tma(7004, 'Гость');
  assert.equal(((await (await call(guest, 'GET', `/events/${event.id}`)).json()) as EventView).event.meeting_url, null);
  const going = await call(guest, 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved', event_ticket_type_id: ticket_types[0]!.id });
  assert.equal(((await going.json()) as EventView).event.meeting_url, 'https://meet.example/x');

  // Код входа в наш аккаунт Telegram лежит в базе зашифрованным; без ключа сборщика API его не принимает вовсе.
  const [account] = await db.insert(tgAccounts).values({ label: 'Шифр', phone: '+84900000077', status: 'login_code' }).returning();
  assert.equal((await call(tma(70, 'Админ'), 'POST', `/admin/accounts/${account!.id}/login`, { secret: '54321' })).status, 204);
  const [{ login }] = await db.select({ login: tgAccounts.login }).from(tgAccounts).where(eq(tgAccounts.id, account!.id)) as [{ login: { secret?: string; sealed?: string } }];
  const [iv, tag, body] = login.sealed!.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(settings.accountsKey, 'hex'), iv!).setAuthTag(tag!);
  assert.deepEqual([login.secret, Buffer.concat([decipher.update(body!), decipher.final()]).toString()], [undefined, '54321']);
  settings.accountsKey = '';
  await db.update(tgAccounts).set({ login: null }).where(eq(tgAccounts.id, account!.id));
  assert.deepEqual(await (await call(tma(70, 'Админ'), 'POST', `/admin/accounts/${account!.id}/login`, { secret: '54321' })).json(), { error: 'accounts_key_missing' });
  assert.equal((await db.select({ login: tgAccounts.login }).from(tgAccounts).where(eq(tgAccounts.id, account!.id)))[0]!.login, null);
  settings.accountsKey = 'ab'.repeat(32);
  // Пустая правка ничего не меняет и не падает.
  assert.equal((await call(tma(70, 'Админ'), 'PATCH', `/admin/accounts/${account!.id}`, {})).status, 200);
  assert.equal((await call(tma(7003, 'Хост'), 'PATCH', `/ticket-types/${ticket_types[0]!.id}`, {})).status, 200);

  // Лимит запросов в минуту на человека и размер тела запроса.
  settings.requestsPerMinute = 1;
  try {
    const limited = await call(guest, 'GET', '/events');
    assert.deepEqual([limited.status, limited.headers.get('retry-after')], [429, '60']);
  } finally {
    settings.requestsPerMinute = Infinity;
  }
  const huge = await app.request('/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) }, body: '{}' });
  assert.equal(huge.status, 413);
});

test('активность: кто пришёл, откуда, куда записался и что открывал', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const rest = async (path: string) => (await call(admin, 'GET', path)).json() as Promise<any>;
  // initData с start_param: с ним человек открыл мини-приложение по ссылке t.me/<бот>/<приложение>?startapp=…
  const withStart = (id: number, first_name: string, start_param: string) => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), start_param, user: JSON.stringify({ id, first_name }) });
    const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    params.set('hash', createHmac('sha256', secret).update([...params].map(([k, v]) => `${k}=${v}`).sort().join('\n')).digest('hex'));
    return `tma ${params}`;
  };
  const { event } = await newEvent(tma(91, 'Олег'), { name: 'Покер у моря', start_at: new Date(Date.now() + 86_400_000).toISOString() });
  const oleg = await uid(91);

  // Вера пришла в мини-приложение по ссылке Олега на событие, с меткой поста; второй вход приход не переписывает.
  const vera = withStart(92, 'Вера', `${event.id}-r${oleg}-spost1`);
  assert.equal((await call(vera, 'GET', '/me')).status, 200);
  assert.equal((await call(withStart(92, 'Вера', 'other'), 'GET', '/me')).status, 200);
  assert.equal((await call(vera, 'POST', `/events/${event.id}/visit`, { ref: oleg })).status, 204);
  assert.equal((await call(vera, 'POST', `/events/${event.id}/rsvp`, { approval_status: 'approved' })).status, 200);
  // Аня пришла через бота по ссылке t.me/<бот>?start=promo.
  await handleUpdate(db, botMessage(93, '/start promo'));

  const uid92 = await uid(92);
  const uid93 = await uid(93);
  const pick = (o: any, k: string[]) => Object.fromEntries(k.map((x) => [x, o[x]]));
  const users = await rest('/admin/users');
  assert.equal(users[0].id, uid93, 'без запроса — пришедшие последними сверху');
  assert.deepEqual(pick(users[0], ['joined_via', 'start_param', 'registrations']), { joined_via: 'bot', start_param: 'promo', registrations: 0 });
  const veraRow = users.find((u: any) => u.id === uid92);
  assert.deepEqual(pick(veraRow, ['joined_via', 'start_param', 'registrations']), { joined_via: 'mini_app', start_param: `${event.id}-r${oleg}-spost1`, registrations: 1 });
  assert.ok(veraRow.created_at && veraRow.last_seen_at, 'время прихода и последнего захода');
  assert.equal((await rest(`/admin/users/${uid92}`)).user.joined_via, 'mini_app', 'карточка — с приходом');

  // Лента Веры: пришла → открыла событие (позвал Олег) → записалась; новые сверху.
  const mine = await rest(`/admin/activity?user_id=${uid92}`);
  assert.deepEqual(mine.entries.map((e: any) => e.type), ['guest_registered', 'visit', 'user_joined']);
  assert.deepEqual(mine.entries[0].target, { entity: 'event', id: event.id, name: 'Покер у моря' });
  assert.deepEqual(mine.entries[1].referrer, { id: oleg, first_name: 'Олег' });
  assert.deepEqual(pick(mine.entries[2], ['joined_via', 'start_param']), { joined_via: 'mini_app', start_param: `${event.id}-r${oleg}-spost1` });
  assert.equal(mine.entries[2].user.first_name, 'Вера');
  // Отбор по виду и страницы по next_cursor.
  assert.deepEqual((await rest(`/admin/activity?user_id=${uid92}&type=signup`)).entries.map((e: any) => e.type), ['guest_registered']);
  const first = await rest(`/admin/activity?user_id=${uid92}&pagination_limit=2`);
  assert.equal(first.has_more, true);
  const second = await rest(`/admin/activity?user_id=${uid92}&pagination_limit=2&pagination_cursor=${encodeURIComponent(first.next_cursor)}`);
  assert.deepEqual(second.entries.map((e: any) => e.type), ['user_joined']);
  assert.equal(second.has_more, false);
  assert.ok((await rest('/admin/activity?type=user_joined')).entries.some((e: any) => e.user.id === uid93 && e.start_param === 'promo'));

  // Тот же ответ через MCP; не команде — закрыто.
  const viaMcp = JSON.parse((await (await call(admin, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'admin_activity_list', arguments: { user_id: uid92 } } })).json() as any).result.content[0].text);
  assert.deepEqual(viaMcp.entries.map((e: any) => e.type), mine.entries.map((e: any) => e.type));
  assert.equal((await call(vera, 'GET', '/admin/activity')).status, 403);
});

test('блокировка бота и бан: отметка по 403 и my_chat_member, уведомления не уходят, бан — через admin_users_update', async () => {
  const admins = settings.adminIds;
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const tg = 9601;
  await handleUpdate(db, botMessage(tg, '/start'));
  const id = await uid(tg);
  const user = async () => (await db.select().from(users).where(eq(users.id, id)))[0]!;
  const digest = async () => {
    sent.length = 0;
    await notify(db, id, 'topic_digest', { items: [] });
    return sent.length;
  };
  assert.equal(await digest(), 1);

  // Telegram не доставил уведомление (оно идёт виджетом): человек заблокировал бота — отметка, и уведомления больше не уходят.
  const ok = bot.call;
  bot.call = async () => ({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' });
  await notify(db, id, 'topic_digest', { items: [] });
  bot.call = ok;
  const blockedAt = (await user()).bot_blocked_at;
  assert.ok(blockedAt);
  assert.equal(await digest(), 0);
  // «Не открывал бота» — не блокировка.
  bot.call = async () => ({ ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" });
  await bot.send('sendMessage', { chat_id: tg, text: 'Ещё раз' });
  bot.call = ok;
  assert.equal((await user()).bot_blocked_at?.getTime(), blockedAt.getTime(), 'время первой блокировки не сдвигается');
  // Написал боту — снова открыт.
  await handleUpdate(db, botMessage(tg, '/start'));
  assert.equal((await user()).bot_blocked_at, null);
  assert.equal(await digest(), 1);
  // Telegram сам сообщает о блокировке и разблокировке.
  const member = (status: string) => ({ update_id: 2, my_chat_member: { chat: { id: tg, type: 'private' }, from: { id: tg }, date: 0, old_chat_member: { status: 'member' }, new_chat_member: { status } } });
  await handleUpdate(db, member('kicked'));
  assert.ok((await user()).bot_blocked_at);
  await handleUpdate(db, member('member'));
  assert.equal((await user()).bot_blocked_at, null);
  // Отметку ставит Telegram, а не команда: она не мешает отменить правку и не сбрасывается отменой.
  assert.equal((await call(admin, 'PATCH', `/admin/users/${id}`, { first_name: 'Анна' })).status, 200);
  const rename = (await lastAction())!;
  await handleUpdate(db, member('kicked'));
  assert.equal((await call(admin, 'POST', `/admin/actions/${rename.id}/undo`)).status, 201);
  assert.deepEqual([(await user()).first_name, !!(await user()).bot_blocked_at], ['Аня', true]);
  await handleUpdate(db, member('member'));

  // Бан командой: бот молчит и не пишет в переписку, уведомлений нет, API отказывает; диалог скрыт.
  assert.equal((await call(tma(71, 'Аня'), 'PATCH', `/admin/users/${id}`, { is_banned: true })).status, 403, 'не админ');
  const banned = await call(admin, 'PATCH', `/admin/users/${id}`, { is_banned: true });
  assert.equal(banned.status, 200);
  assert.ok(((await banned.json()) as { banned_at: string | null }).banned_at);
  const [conversation] = await db.select().from(conversations).where(eq(conversations.peer_id, tg));
  assert.ok(conversation!.hidden_at);
  // Админа забанить нельзя: API его больше не пустил бы, и снять бан он не смог бы.
  const adminBan = await call(admin, 'PATCH', `/admin/users/${await uid(70)}`, { is_banned: true });
  assert.deepEqual([adminBan.status, await adminBan.json()], [409, { error: 'cannot_ban_admin' }]);
  const before = (await db.select().from(messages).where(eq(messages.conversation_id, conversation!.id))).length;
  sent.length = 0;
  await handleUpdate(db, botMessage(tg, 'Привет, есть йога?'));
  // Кнопка оценки отзыва тоже молчит.
  await handleUpdate(db, { update_id: 3, callback_query: { id: 'q1', from: { id: tg }, data: 'fb:any-event:5' } });
  assert.deepEqual(sent, []);
  assert.equal((await db.select().from(messages).where(eq(messages.conversation_id, conversation!.id))).length, before);
  assert.equal(await digest(), 0);
  const me = await call(tma(tg, 'Аня'), 'GET', '/me');
  assert.deepEqual([me.status, await me.json()], [403, { error: 'banned' }]);
  // Снять бан — всё возвращается; бан отменяется и из журнала.
  assert.equal((await call(admin, 'PATCH', `/admin/users/${id}`, { is_banned: false })).status, 200);
  assert.equal((await db.select().from(conversations).where(eq(conversations.id, conversation!.id)))[0]!.hidden_at, null, 'диалог вернулся');
  assert.equal((await call(tma(tg, 'Аня'), 'GET', '/me')).status, 200);
  assert.equal(await digest(), 1);
  const mcp = await mcpCall(admin, 'admin_users_update', { user_id: id, is_banned: true });
  assert.ok(mcp.body.banned_at);
  assert.equal((await call(admin, 'PATCH', `/admin/users/${id}`, { is_banned: false })).status, 200);
  settings.adminIds = admins;
});

test('китайский спам боту: молча, без пользователя и переписки; русский текст с иероглифом — обычное сообщение', async () => {
  sent.length = 0;
  await handleUpdate(db, botMessage(9602, '你好，我们想合作推广'));
  await handleUpdate(db, botMessage(9603, 'hello friend', { from: { id: 9603, first_name: 'Li', language_code: 'zh-hans' } }));
  assert.deepEqual(sent, []);
  assert.equal(await userIdByTelegram(db, 9602), null);
  assert.equal(await userIdByTelegram(db, 9603), null);
  assert.equal((await db.select().from(conversations).where(eq(conversations.peer_id, 9602))).length, 0);
  await handleUpdate(db, botMessage(9604, 'Где купить чай 普洱?'));
  assert.ok(await userIdByTelegram(db, 9604));
  // Японский — с каной — тоже не спам.
  await handleUpdate(db, botMessage(9605, 'ヨガのイベントはありますか'));
  assert.ok(await userIdByTelegram(db, 9605));
  assert.ok(sent.length > 0);
});

test('видимость (ADR-0014): приватное событие — только по ссылке; публичное выходит в афишу после решения команды, доверенный организатор — сразу', async () => {
  settings.adminIds = [70];
  const admin = tma(70, 'Админ');
  const host = tma(8101, 'Хозяин');
  const guest = tma(8102, 'Гость');
  const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().replace(/\.\d+Z$/, '+00:00');
  const feed = async () => ((await (await app.request('/collected-events')).json()) as CollectedEventItem[]).map((e) => e.id);
  const tool = async (auth: string, name: string, args: object) =>
    JSON.parse(((await (await call(auth, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: any }).result.content[0].text);

  // Без ответа о видимости событие приватное: в афише его нет, решение команды не нужно.
  const hidden = await newEvent(host, { name: 'Ужин для своих', start_at: soon });
  assert.deepEqual([hidden.event.platform, hidden.event.visibility, hidden.event.showcase_status], ['yaswami', 'private', null]);
  assert.ok(!(await feed()).includes(hidden.event.id));
  assert.equal((await app.request(`/collected-events/${hidden.event.id}`)).status, 404, 'страницы в афише нет');
  assert.equal((await call(guest, 'GET', `/events/${hidden.event.id}`)).status, 200, 'по ссылке открывается');

  // Публичное — заявка в афишу: ждёт команду, в ленте его ещё нет.
  const open = await newEvent(host, { name: 'Банный день у океана', start_at: soon, visibility: 'public', geo_address_json: { address: 'Son Tra' }, ticket_types: [{ price_text: '450k' }] });
  assert.deepEqual([open.event.visibility, open.event.showcase_status], ['public', 'pending']);
  assert.ok(!(await feed()).includes(open.event.id));
  const queue = (await (await call(admin, 'GET', '/admin/collected-events?status=pending')).json()) as AdminCollectedEvent[];
  assert.deepEqual(queue.filter((e) => e.id === open.event.id).map((e) => [e.title, e.price, e.claimed_event_id]), [['Банный день у океана', '450k', open.event.id]]);

  // Команда одобрила — событие в афише, карточка ведёт на его страницу в Ясвами, запись — ответом «Пойду».
  assert.equal((await call(admin, 'PATCH', `/admin/collected-events/${open.event.id}`, { status: 'approved' })).status, 200);
  assert.ok((await feed()).includes(open.event.id), 'иллюстратор выключен — одобренное выходит сразу');
  const card = (await (await app.request(`/collected-events/${open.event.id}`)).json()) as CollectedEventItem;
  assert.deepEqual([card.title, card.address, card.price, card.claimed_event_id, card.signup_url.endsWith(`/e/${open.event.id}`)], ['Банный день у океана', 'Son Tra', '450k', open.event.id, true]);
  assert.equal((await call(guest, 'POST', `/collected-events/${open.event.id}/signup`)).status, 200);
  assert.deepEqual((await (await call(guest, 'GET', `/events/${open.event.id}`)).json() as EventView).guests, [], '«Записаться» на событие с записью ничего не пишет: отвечают «Пойду»');
  assert.equal((await call(guest, 'POST', `/events/${open.event.id}/rsvp`, { approval_status: 'approved' })).status, 200);
  // Гость видит событие без контакта организатора и без отклика на публикацию — как на витрине.
  const seen = ((await (await call(guest, 'GET', `/events/${open.event.id}`)).json()) as EventView).event;
  assert.deepEqual([seen.telegram_username, seen.views, (await (await call(host, 'GET', `/events/${open.event.id}`)).json() as EventView).event.telegram_username], [null, null, 'u8101']);

  // Организатор снимает событие с афиши и возвращает: решение команды остаётся, проверка заново не нужна.
  const viaMcp = (await tool(host, 'events_update', { event_id: open.event.id, visibility: 'private' })) as EventView;
  assert.deepEqual([viaMcp.event.visibility, viaMcp.event.showcase_status], ['private', 'published']);
  assert.ok(!(await feed()).includes(open.event.id));
  assert.equal((await call(host, 'PATCH', `/events/${open.event.id}`, { visibility: 'public' })).status, 200);
  assert.ok((await feed()).includes(open.event.id));
  assert.equal((await call(guest, 'PATCH', `/events/${open.event.id}`, { visibility: 'private' })).status, 403, 'видимость меняет только организатор');

  // Организатору, чьё событие команда уже одобрила, доверяют: следующее публичное выходит без проверки.
  const next = await newEvent(host, { name: 'Парение для новичков', start_at: soon, visibility: 'public' });
  assert.ok(['approved', 'published'].includes(next.event.showcase_status!));
  await new Promise((r) => setTimeout(r, 50)); // публикация идёт после ответа (afterCommit)
  assert.ok((await feed()).includes(next.event.id));
  // Черновик в афишу не просится, пока не опубликован.
  const draft = await newEvent(host, { name: 'Черновик', start_at: soon, visibility: 'public', status: 'draft' });
  assert.equal(draft.event.showcase_status, null);
  assert.ok(['approved', 'published'].includes(((await (await call(host, 'PATCH', `/events/${draft.event.id}`, { status: 'published' })).json()) as EventView).event.showcase_status!));

  // Отклонённое команда снимает; одно отклонение — и доверия нет.
  assert.equal((await call(admin, 'PATCH', `/admin/collected-events/${next.event.id}`, { status: 'rejected' })).status, 200);
  assert.ok(!(await feed()).includes(next.event.id));
  assert.equal((await newEvent(host, { name: 'Ещё одно', start_at: soon, visibility: 'public' })).event.showcase_status, 'pending');
  // Событие с организатором и гостями модерация не удаляет: это делает admin_events_delete.
  assert.equal((await call(admin, 'DELETE', `/admin/collected-events/${open.event.id}`)).status, 404);
  await db.delete(eventsTable).where(eq(eventsTable.user_id, await uid(8101)));
});

test('контакты организатора: клиенты, записавшиеся на его услуги, входят в аудиторию с названиями услуг', async () => {
  const master = tma(98201, 'Мастер');
  const client = tma(98202, 'Клиент');
  await call(client, 'GET', '/me');
  // Профиль мастера собран сборщиком, запись клиента пришла раньше, чем мастер вошёл в Ясвами.
  const [profile] = await addHost({ telegram_id: 98201, username: 'u98201', name: 'Мастер', status: 'published' });
  const [practice] = await db.insert(practicesTable).values({ host_id: profile!.id, title: 'Массаж спины', topic: 'телесные практики', status: 'published' }).returning();
  await db.insert(practiceSignups).values({ practice_id: practice!.id, host_id: profile!.id, user_id: await uid(98202) });
  await call(master, 'GET', '/me'); // вход привязывает профиль к пользователю по Telegram id
  const { entries } = (await (await call(master, 'GET', '/contacts')).json()) as { entries: Contact[] };
  assert.deepEqual(entries.map((c) => [c.first_name, c.practices, c.event_approved_count, c.event_pending_count]), [['Клиент', ['Массаж спины'], 0, 0]]);
  await db.delete(hosts).where(eq(hosts.id, profile!.id));
});

test('событие, которое организатор завёл сам, в приоритете: копия из анонса отклонена и в ленты не идёт', async () => {
  await db.delete(eventsTable).where(isNotNull(eventsTable.external_id));
  const at = new Date(Date.now() + 3 * 86_400_000);
  const seed = (n: number, telegram_username: string) => ({
    external_id: `telegram:qigonfitness/${n}#0`, channel: 'qigonfitness', starts_at: at, status: 'published' as const, telegram_username,
    announcement: { url: `https://t.me/qigonfitness/${n}` },
    event: { title: 'Цигун', description: '', starts_at: at.toISOString(), ends_at: null, place: null, address: null, price: null, tags: [], telegram_username, whatsapp_phone: null, url: null },
  });
  // u95 — username организатора в тестовом входе.
  await insertCollected([seed(93, 'U95'), seed(94, 'other_master')]);
  const feed = async () => ((await (await app.request('/collected-events')).json()) as CollectedEventItem[]).map((e) => e.id);
  assert.deepEqual(await feed(), ['qigonfitness-93-0', 'qigonfitness-94-0']);

  const created = await call(tma(95, 'Рената'), 'POST', '/events', {
    kind: 's', name: 'Цигун: дыхание', start_at: at.toISOString(), timezone: 'Asia/Ho_Chi_Minh', city_id: 'danang', visibility: 'public',
  });
  assert.equal(created.status, 201);
  const status = async (id: string) => (await db.select({ s: eventsTable.showcase_status }).from(eventsTable).where(eq(eventsTable.id, id)))[0]!.s;
  assert.deepEqual([await status('qigonfitness-93-0'), await status('qigonfitness-94-0')], ['rejected', 'published'], 'у другого мастера в то же время — своё занятие');
  assert.deepEqual(await feed(), ['qigonfitness-94-0']);
  // Отклонённая — как любая отклонённая командой: её страницы нет.
  assert.equal((await app.request('/collected-events/qigonfitness-93-0')).status, 404);

  // Команда вернула копию в афишу — в лентах её всё равно нет, пока у организатора есть своё событие.
  await db.update(eventsTable).set({ showcase_status: 'published' }).where(eq(eventsTable.id, 'qigonfitness-93-0'));
  assert.deepEqual(await feed(), ['qigonfitness-94-0']);
  await db.delete(eventsTable).where(eq(eventsTable.id, ((await created.json()) as EventView).event.id));
});
