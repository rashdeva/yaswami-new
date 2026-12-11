import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { validator } from 'hono/validator';
import * as z from 'zod';
import type { AppConfig, User } from '@yaswami/core';
import {
  MEDIA_MAX_BYTES,
  AccountCreateInput, AccountLoginInput, AccountMessageInput, AccountTypingInput, AccountUpdateInput, AdminActionListInput, BlastCreateInput, BlastRecipientsInput, AdminActivityListInput, AdminContactListInput, AdminEventCreateInput, AdminEventListInput, AdminEventUpdateInput, CityCreateInput, CityUpdateInput,
  AdminGuestUpdateInput, CollectedListInput, CollectedUpdateInput, CollectedUpdateStatusInput, ConversationUpdateInput, CoverSetInput, DraftSendInput, DraftUpdateInput, EventCreateInput,
  CityFilterInput, EventUpdateInput, HostCreateInput, HostFeedbackUpdateInput, HostSelfUpdateInput, HostSearchCreateInput, HostSearchDoneInput, HostSearchMatchListInput, HostSearchRunInput, HostSearchUpdateInput, HostShareInput, HostUpdateInput, InboxSendInput, LeadInput, MediaUploadInput, AdminProductListInput, ProductCreateInput, PracticeCreateInput, PracticeSignupInput, PracticeUpdateInput, ProductListInput, ProductUpdateInput, RsvpInput, SearchInput, ShelfCreateInput, ShelfListInput, ShelfUpdateInput, SourceAddInput, SourceCreateInput, SourceSearchCreateInput, SourceUpdateInput, TicketTypeCreateInput, TicketTypeUpdateInput, TopicCandidateListInput, TopicCreateInput, TopicUpdateInput, UserSearchInput, UserSelfUpdateInput, UserUpdateInput, VisitInput,
} from '@yaswami/core';
import * as admin from './admin.ts';
import type { Ctx } from './audit.ts';
import type { AuthMethod } from './auth.ts';
import { authenticate, issueToken, revokeTokens } from './auth.ts';
import { handleUpdate } from './bot.ts';
import type { Db } from './db/client.ts';
import type { TokenScope } from './db/schema.ts';
import {
  adminOverview, createAccount, isAdmin, deleteAccount, inboxFeed, inboxMediaUpload, inboxSend, inboxThread, inboxUpdate, listAccounts, logSent, recordAccountMessage, recordAccountTyping, recordLead, rejectDraft,
  requireAdmin, sendDraft, submitAccountLogin, updateAccount, updateDraft,
} from './inbox.ts';
import type { LiveEvent } from './live.ts';
import { live } from './live.ts';
import { clientIp, windowCounter } from './limits.ts';
import { createPractice, createProduct } from './maker.ts';
import { handleMcp } from './mcp.ts';
import { getPhoto } from './photos.ts';
import * as hs from './host-searches.ts';
import * as pf from './practice-feedback.ts';
import { addSource } from './sources.ts';
import * as s from './services.ts';
import * as share from './share.ts';
import { createShelf, deleteShelf, getShowcase, listShelves, updateShelf } from './shelves.ts';
import { getTopicIcon, listTopics } from './topics.ts';
import { settings } from './settings.ts';
import { bot } from './telegram.ts';
import { SESSION_COOKIE, webLogin } from './web-login.ts';

const json = <T extends z.ZodType>(schema: T) => validator('json', (value) => schema.parse(value) as z.infer<T>);
const userId = z.coerce.number().int();
const LIVE_PING_MS = 25_000;

interface Options {
  db: Db;
  botToken: string;
  config?: Partial<Pick<AppConfig, 'bot_username' | 'app_name'>>;
  /** Вход на сайте через Telegram: Client Secret из @BotFather и адрес сайта. Без них вход с сайта выключен. */
  webLogin?: { clientSecret: string; publicUrl: string };
  /** Вебхук бота: секрет, который Telegram присылает в заголовке, и разбор анонсов. Без секрета вебхук закрыт. */
  telegram?: { webhookSecret: string };
}

// Самое большое тело — обложка от иллюстратора картинкой прямо в запросе (data URL, до 4 МБ в base64 ≈ 5,4 МБ).
const BODY_MAX = 8 * 1024 * 1024;
// Видео в переписку и в рассылку (MEDIA_MAX_BYTES) идёт телом запроса как есть; запас — на округление.
const MEDIA_BODY_MAX = MEDIA_MAX_BYTES + 1024 * 1024;
const MEDIA_UPLOAD = /^(\/api)?\/admin\/(conversations\/[^/]+|blasts)\/media$/;
const bodyMax = bodyLimit({ maxSize: BODY_MAX, onError: (c) => c.json({ error: 'too_large' }, 413) });
const mediaBodyMax = bodyLimit({ maxSize: MEDIA_BODY_MAX, onError: (c) => c.json({ error: 'too_large' }, 413) });

// Сколько запросов в минуту делает один вошедший человек или токен: защита от перебора и от раздувания базы.
const hits = windowCounter<number>(60_000);
// До входа человека не знаем — считаем по адресу. Лимит щедрый: за одним адресом мобильного оператора сидит много людей.
// Поиск и вход дороже остальных (полный перебор каталога, ключи Telegram, Apple и Google) — у них лимит свой, строже.
const ipHits = windowCounter<string>(60_000);
const ipCostly = windowCounter<string>(60_000);
const COSTLY = /^\/(search|auth)(\/|$)/;
/** Для тестов: обнулить счётчики запросов. */
export const resetRequestLimits = () => { hits.clear(); ipHits.clear(); ipCostly.clear(); };

interface Env { Variables: { actor: User; method: AuthMethod; scope: TokenScope | null; signedAt: number | null } }

// Токен из POST /tokens: живёт полгода, и выпускается только по initData не старше десяти минут — утёкший заголовок
// мини-приложения (он действует сутки) не превращается в вечный токен.
const USER_TOKEN_TTL_S = 180 * 24 * 60 * 60;
const TOKEN_LOGIN_MAX_AGE_MS = 10 * 60_000;

/** Кто действует в админке — для журнала (audit.ts). */
const ctx = (c: { var: { actor: User } }): Ctx => ({ actor: c.var.actor, via: 'admin' });

export function createApp({ db, botToken, config, webLogin: login, telegram }: Options) {
  const web_login = !!(botToken && login?.clientSecret);
  bot.log = logSent(db);
  // Темы — отдельными приложениями, и подключаются отдельной строкой, а не звеном цепочки: цепочка маршрутов упёрлась
  // в предел глубины типов TypeScript. Место подключения важно: вход и проверка админа действуют на то, что ниже них.
  const topics: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await listTopics(db)))
    // Иконка темы из базы. Время правки стоит в адресе (?v=), поэтому кэшируется навсегда.
    .get('/:slug/icon', async (c) => {
      const data = await getTopicIcon(db, c.req.param('slug'));
      if (!data) return c.json({ error: 'not_found' }, 404);
      return c.body(new Uint8Array(data), 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable' });
    });
  const adminTopics: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await admin.listAllTopics(db)))
    .get('/candidates', async (c) => c.json(await admin.listTopicCandidates(db, TopicCandidateListInput.parse(c.req.query()))))
    .post('/', json(TopicCreateInput), async (c) => c.json(await admin.createTopic(db, ctx(c), c.req.valid('json')), 201))
    .patch('/:name', json(TopicUpdateInput), async (c) => c.json(await admin.updateTopic(db, ctx(c), c.req.param('name'), c.req.valid('json'))));
  // Решение по пачке событий каталога — по той же причине отдельно.
  const adminCollectedBatch: Hono<Env> = new Hono<Env>()
    .post('/update-status', json(CollectedUpdateStatusInput), async (c) => c.json(await admin.updateCollectedEventsStatus(db, ctx(c), c.req.valid('json'))));
  // Витрина из полок (shelves.ts, ADR-0009) — по той же причине отдельно. Витрину видит и анонимный посетитель.
  const showcase: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await getShowcase(db, ShelfListInput.parse(c.req.query()))));
  const adminShelves: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await listShelves(db, ShelfListInput.parse(c.req.query()))))
    .post('/', json(ShelfCreateInput), async (c) => c.json(await createShelf(db, ctx(c), c.req.valid('json')), 201))
    .patch('/:id', json(ShelfUpdateInput), async (c) => c.json(await updateShelf(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .delete('/:id', async (c) => {
      await deleteShelf(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    });
  // Человек предлагает источник (sources.ts) — по той же причине отдельно; решает команда в /admin/sources.
  const userSources: Hono<Env> = new Hono<Env>()
    .post('/', json(SourceAddInput), async (c) => c.json(await addSource(db, c.var.actor, c.req.valid('json')), 201));
  // Мастер добавляет свой товар или услугу (maker.ts) — по той же причине отдельно; решает команда в /admin/catalog.
  const userProducts: Hono<Env> = new Hono<Env>()
    .post('/', json(ProductCreateInput), async (c) => c.json(await createProduct(db, c.var.actor, c.req.valid('json')), 201));
  const userPractices: Hono<Env> = new Hono<Env>()
    .post('/', json(PracticeCreateInput), async (c) => c.json(await createPractice(db, c.var.actor, c.req.valid('json')), 201));
  // Пост в канал карточкой (share.ts) — тоже отдельно: глубина типов основной цепочки.
  const shareMessages: Hono<Env> = new Hono<Env>()
    .post('/hosts/:id/share', json(HostShareInput), async (c) => c.json(await share.shareHost(db, c.var.actor, c.req.param('id'), c.req.valid('json'))));
  // Разовый поиск людей (host-searches.ts) — отдельным приложением: общая цепочка упёрлась в предел глубины типов.
  const runHostSearches: Hono<Env> = new Hono<Env>()
    .post('/', json(HostSearchRunInput), async (c) => c.json(await hs.runHostSearch(db, c.var.actor, c.req.valid('json')), 201));
  // Бонус мастера за отзыв и отзывы на его услуги для команды (practice-feedback.ts) — по той же причине отдельно. Сам отзыв гость оставляет в боте.
  const selfHost: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await pf.getHostSelf(db, c.var.actor)))
    .patch('/', json(HostSelfUpdateInput), async (c) => c.json(await pf.updateHostSelf(db, c.var.actor, c.req.valid('json'))));
  const adminHostFeedback: Hono<Env> = new Hono<Env>()
    .get('/:id/feedback', async (c) => c.json(await pf.listHostFeedback(db, c.req.param('id'))))
    .patch('/:id/feedback/:practice_id/:user_id', json(HostFeedbackUpdateInput), async (c) =>
      c.json(await pf.updateHostFeedback(db, ctx(c), c.req.param('id'), c.req.param('practice_id'), userId.parse(c.req.param('user_id')), c.req.valid('json'))))
    .delete('/:id/feedback/:practice_id/:user_id', async (c) => {
      await pf.deleteHostFeedback(db, ctx(c), c.req.param('id'), c.req.param('practice_id'), userId.parse(c.req.param('user_id')));
      return c.body(null, 204);
    });
  // Поиск источников для города (admin/sources.ts) — по той же причине отдельно.
  const adminSourceSearches: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await admin.listSourceSearches(db, c.req.query('city_id'))))
    .post('/', json(SourceSearchCreateInput), async (c) => c.json(await admin.requestSourceSearch(db, ctx(c), c.req.valid('json')), 202));
  // Лента активности (admin/users.ts): кто пришёл, куда записался, что открывал — по той же причине отдельно.
  const adminActivity: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await admin.listActivity(db, AdminActivityListInput.parse(c.req.query()))));

  // Файл для отправки в переписку — телом запроса, как есть: голосовое из браузера или видео (MediaUploadInput в core).
  // Отдельно по той же причине: цепочка основного приложения упирается в глубину типов TypeScript.
  const adminInboxMedia: Hono<Env> = new Hono<Env>()
    .post('/:id/media', async (c) =>
      c.json(await inboxMediaUpload(db, c.req.param('id'), MediaUploadInput.parse(c.req.query()), Buffer.from(await c.req.arrayBuffer()), c.req.header('content-type') ?? '')));

  // Рассылки (admin/blasts.ts) — по той же причине отдельно; видео — телом запроса, как файл в переписку.
  const adminBlasts: Hono<Env> = new Hono<Env>()
    .get('/', async (c) => c.json(await admin.listBlasts(db)))
    .get('/recipients', async (c) => c.json(await admin.listBlastRecipients(db, c.var.actor, BlastRecipientsInput.parse(c.req.query()))))
    .post('/', json(BlastCreateInput), async (c) => c.json(await admin.createBlast(db, ctx(c), c.req.valid('json')), 201))
    .post('/media', async (c) =>
      c.json(await admin.uploadBlastMedia(MediaUploadInput.parse(c.req.query()), Buffer.from(await c.req.arrayBuffer()), c.req.header('content-type') ?? '')));

  const open = new Hono<Env>()
    .use((c, next) => (MEDIA_UPLOAD.test(c.req.path) ? mediaBodyMax : bodyMax)(c, next))
    .onError((e, c) => {
      if (e instanceof s.AppError) return c.json({ error: e.code }, e.status);
      if (e instanceof z.ZodError) return c.json({ error: 'invalid_input', issues: e.issues }, 400);
      if (e instanceof SyntaxError) return c.json({ error: 'invalid_json' }, 400);
      console.error(e);
      return c.json({ error: 'internal' }, 500);
    })
    .use(async (c, next) => {
      // Вебхук и сборщик приходят со своих адресов и закрыты секретом; фото — дешёвые и кэшируются навсегда.
      const path = c.req.path.replace(/^\/api(?=\/)/, ''); // main.ts вешает API под /api
      if (/^\/(health|telegram\/webhook|internal\/|photos\/)/.test(path)) return next();
      const ip = clientIp((name) => c.req.header(name));
      const tooMuch = ipHits.hit(ip) > settings.ipRequestsPerMinute
        || (COSTLY.test(path) && ipCostly.hit(ip) > settings.ipCostlyPerMinute);
      if (tooMuch) return c.json({ error: 'too_many_requests' }, 429, { 'Retry-After': '60' });
      await next();
    })
    .get('/health', (c) => c.text('ok'))
    .get('/config', (c) => c.json({ bot_username: null, app_name: 'app', ...config, web_login, free_events_limit: settings.freeEventsLimit, default_city_id: settings.defaultCityId } satisfies AppConfig))
    // До проверки входа: витрину собранных событий видит и анонимный посетитель.
    .get('/cities', async (c) => c.json(await s.listCities(db)))
    .get('/collected-events', async (c) => c.json(await s.listCollectedEvents(db, CityFilterInput.parse(c.req.query()))))
    .get('/collected-events/:id', async (c) => c.json(await s.getCollectedEvent(db, c.req.param('id'))))
    .get('/hosts', async (c) => c.json(await s.listHosts(db, CityFilterInput.parse(c.req.query()))))
    .get('/hosts/:id', async (c) => c.json(await s.getHost(db, c.req.param('id'))))
    .get('/search', async (c) => c.json(await s.search(db, SearchInput.parse(c.req.query()))))
    .get('/products', async (c) => c.json(await s.listProducts(db, ProductListInput.parse(c.req.query()))))
    .get('/products/:id', async (c) => c.json(await s.getProduct(db, c.req.param('id'))))
    // Фото из базы (ADR-0003). Открыто всем: <img> не шлёт заголовок входа, а id фото не угадать.
    .get('/photos/:id', async (c) => {
      const photo = await getPhoto(db, c.req.param('id'));
      // Обложка переехала в бакет (ADR-0011): старые ссылки — в сообщениях, кэше Telegram, журнале — ведут туда.
      if (photo?.url) return c.redirect(photo.url, 301);
      const data = photo?.data;
      if (!data) return c.json({ error: 'not_found' }, 404);
      // Всё хранится JPEG; PNG — только старые необработанные обложки.
      return c.body(new Uint8Array(data), 200, { 'content-type': data[0] === 0x89 ? 'image/png' : 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' });
    });
  open.route('/topics', topics);
  open.route('/showcase', showcase);
  const app = open
    .post('/telegram/webhook', async (c) => {
      const secret = Buffer.from(telegram?.webhookSecret ?? '');
      const given = Buffer.from(c.req.header('x-telegram-bot-api-secret-token') ?? '');
      if (!secret.length || given.length !== secret.length || !timingSafeEqual(given, secret)) return c.json({ error: 'forbidden' }, 403);
      const update: unknown = await c.req.json();
      // Отвечаем сразу, ответ идёт следом: ИИ думает секунды, а Telegram при медленном ответе шлёт обновление повторно.
      void handleUpdate(db, update).catch(console.error);
      return c.json({ ok: true });
    })
    // Сборщик сообщает о личных сообщениях на наших аккаунтах Telegram. Без общего секрета вход закрыт.
    .use('/internal/*', async (c, next) => {
      const secret = Buffer.from(settings.collectorSecret);
      const given = Buffer.from(c.req.header('x-collector-secret') ?? '');
      if (!secret.length || given.length !== secret.length || !timingSafeEqual(given, secret)) return c.json({ error: 'forbidden' }, 403);
      await next();
    })
    .post('/internal/account-message', json(AccountMessageInput), async (c) => {
      await recordAccountMessage(db, c.req.valid('json'));
      return c.body(null, 204);
    })
    // Человек набирает сообщение на наш аккаунт: админка покажет «печатает».
    .post('/internal/account-typing', json(AccountTypingInput), async (c) => {
      await recordAccountTyping(db, c.req.valid('json'));
      return c.body(null, 204);
    })
    // Разовый поиск людей закончен: написать организатору, сколько нашлось.
    .post('/internal/host-search-done', json(HostSearchDoneInput), async (c) => {
      await hs.finishHostSearch(db, c.req.valid('json').search_id);
      return c.body(null, 204);
    })
    // Вопрос «куда сходить» из чата: ответ роли занимает секунды, сборщик его не ждёт.
    .post('/internal/lead', json(LeadInput), (c) => {
      void recordLead(db, c.req.valid('json')).catch(console.error);
      return c.body(null, 202);
    })
    .route('/auth', webLogin({ db, botToken, clientSecret: login?.clientSecret ?? '', publicUrl: login?.publicUrl ?? '' }))
    .use(async (c, next) => {
      const auth = await authenticate(db, botToken, c.req.header('authorization'), getCookie(c, SESSION_COOKIE));
      if (!auth) return c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
      // Забаненного командой (admin_users_update, is_banned) не пускаем ни в REST, ни в MCP.
      if (auth.user.banned_at) return c.json({ error: 'banned' }, 403);
      if (hits.hit(auth.user.id) > settings.requestsPerMinute) return c.json({ error: 'too_many_requests' }, 429, { 'Retry-After': '60' });
      c.set('actor', auth.user);
      c.set('method', auth.method);
      c.set('scope', auth.scope);
      c.set('signedAt', auth.signedAt ?? null);
      await next();
    })
    .all('/mcp', async (c) => {
      // Пакет JSON-RPC — до сотни вызовов за один запрос мимо лимита запросов. Пакеты убраны из MCP (2025-06-18),
      // нашим клиентам они не нужны.
      if (c.req.method === 'POST' && Array.isArray(await c.req.raw.clone().json().catch(() => null))) {
        return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch requests are not supported' } }, 400);
      }
      return handleMcp(db, c.var.actor, c.req.raw, c.var.scope);
    })
    // Токен с областью действия (роль Hermes) — только для MCP: в REST ему нечего делать.
    .use(async (c, next) => {
      if (c.var.scope) throw new s.AppError('forbidden', 403);
      await next();
    })

    .get('/me', async (c) => c.json(await s.me(db, c.var.actor)))
    .patch('/me', json(UserSelfUpdateInput), async (c) => c.json(await s.updateSelf(db, c.var.actor, c.req.valid('json'))))
    // Удалить свой аккаунт (App Store 5.1.1(v)). Только REST: стирать аккаунт по просьбе в переписке модель не должна.
    .delete('/me', async (c) => {
      await s.deleteSelf(db, c.var.actor);
      return c.body(null, 204);
    })
    .get('/me/collected', async (c) => c.json(await s.myCollectedEvents(db, c.var.actor)))
    .post('/collected-events/:id/claim', async (c) => c.json(await s.claimCollectedEvent(db, c.var.actor, c.req.param('id')), 201))
    .post('/collected-events/:id/signup', async (c) => c.json(await s.signUpForCollectedEvent(db, c.var.actor, c.req.param('id'))))
    .post('/hosts/:id/practices/signup', json(PracticeSignupInput), async (c) => c.json(await s.signUpForPractice(db, c.var.actor, c.req.param('id'), c.req.valid('json'))))
    .post('/collected-events/:id/visit', json(VisitInput), async (c) => {
      await s.visitCollectedEvent(db, c.var.actor, c.req.param('id'), c.req.valid('json'));
      return c.body(null, 204);
    })

    .get('/contacts', async (c) => c.json(await s.listContacts(db, c.var.actor)))
    .get('/host-searches', async (c) => c.json(await hs.listHostSearches(db, c.var.actor)))
    .post('/host-searches', json(HostSearchCreateInput), async (c) => c.json(await hs.createHostSearch(db, c.var.actor, c.req.valid('json')), 201))
    .get('/host-searches/matches', async (c) => c.json(await hs.listHostSearchMatches(db, c.var.actor, HostSearchMatchListInput.parse(c.req.query()))))
    .patch('/host-searches/:id', json(HostSearchUpdateInput), async (c) => c.json(await hs.updateHostSearch(db, c.var.actor, c.req.param('id'), c.req.valid('json'))))
    .delete('/host-searches/:id', async (c) => {
      await hs.deleteHostSearch(db, c.var.actor, c.req.param('id'));
      return c.body(null, 204);
    })
    .get('/events', async (c) => c.json(await s.listEvents(db, c.var.actor)))
    .post('/events', json(EventCreateInput), async (c) => c.json(await s.createEvent(db, c.var.actor, c.req.valid('json')), 201))
    .get('/events/:id', async (c) => c.json(await s.getEvent(db, c.var.actor, c.req.param('id'))))
    .patch('/events/:id', json(EventUpdateInput), async (c) =>
      c.json(await s.updateEvent(db, c.var.actor, c.req.param('id'), c.req.valid('json'))))
    .post('/events/:id/rsvp', json(RsvpInput), async (c) =>
      c.json(await s.rsvpEvent(db, c.var.actor, c.req.param('id'), c.req.valid('json'))))
    .post('/events/:id/visit', json(VisitInput), async (c) => {
      await s.visitEvent(db, c.var.actor, c.req.param('id'), c.req.valid('json'));
      return c.body(null, 204);
    })

    .post('/events/:id/ticket-types', json(TicketTypeCreateInput), async (c) =>
      c.json(await s.createTicketType(db, c.var.actor, c.req.param('id'), c.req.valid('json')), 201))
    .patch('/ticket-types/:id', json(TicketTypeUpdateInput), async (c) =>
      c.json(await s.updateTicketType(db, c.var.actor, c.req.param('id'), c.req.valid('json'))))
    .delete('/ticket-types/:id', async (c) => {
      await s.deleteTicketType(db, c.var.actor, c.req.param('id'));
      return c.body(null, 204);
    })

    // Админка: только для ADMIN_IDS. Каждое изменение пишется в журнал с тем, кто его сделал (audit.ts).
    .use('/admin/*', async (c, next) => {
      await requireAdmin(db, c.var.actor);
      await next();
    })
    .get('/admin/inbox', async (c) => c.json(await inboxFeed(db, c.var.actor)))
    // Переписка в реальном времени (live.ts): сразу — кто пишет сейчас, дальше — каждое изменение.
    .get('/admin/live', (c) => streamSSE(c, async (stream) => {
      const send = (e: LiveEvent) => void stream.writeSSE({ event: e.event, data: JSON.stringify(e.data) }).catch(() => {});
      send({ event: 'typing', data: live.typing() });
      const off = live.subscribe(send);
      // Прокси Railway рвёт соединение, по которому долго ничего не идёт, — шлём пустой комментарий.
      // Заодно проверяем, что человек ещё в команде: соединение живёт часами, а право на него могли снять.
      const ping = setInterval(() => {
        void stream.write(': ping\n\n').catch(() => {});
        void isAdmin(db, c.var.actor).then((ok) => ok || stream.abort(), () => {});
      }, LIVE_PING_MS);
      await new Promise<void>((resolve) => stream.onAbort(() => {
        clearInterval(ping);
        off();
        resolve();
      }));
    }))
    .get('/admin/overview', async (c) => c.json(await adminOverview(db)))
    .get('/admin/conversations/:id/messages', async (c) => c.json(await inboxThread(db, c.req.param('id'))))
    .post('/admin/conversations/:id/messages', json(InboxSendInput), async (c) => {
      await inboxSend(db, ctx(c), c.req.param('id'), c.req.valid('json'));
      return c.body(null, 204);
    })
    .patch('/admin/conversations/:id', json(ConversationUpdateInput), async (c) => c.json(await inboxUpdate(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .post('/admin/messages/:id/send', json(DraftSendInput), async (c) => {
      await sendDraft(db, ctx(c), c.req.param('id'), c.req.valid('json'));
      return c.body(null, 204);
    })
    .patch('/admin/messages/:id', json(DraftUpdateInput), async (c) => c.json(await updateDraft(db, ctx(c), c.req.param('id'), c.req.valid('json').text)))
    .delete('/admin/messages/:id', async (c) => {
      await rejectDraft(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .get('/admin/accounts', async (c) => c.json(await listAccounts(db)))
    .post('/admin/accounts', json(AccountCreateInput), async (c) => c.json(await createAccount(db, ctx(c), c.req.valid('json')), 201))
    .patch('/admin/accounts/:id', json(AccountUpdateInput), async (c) => c.json(await updateAccount(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .post('/admin/accounts/:id/login', json(AccountLoginInput), async (c) => {
      await submitAccountLogin(db, ctx(c), c.req.param('id'), c.req.valid('json').secret);
      return c.body(null, 204);
    })
    .delete('/admin/accounts/:id', async (c) => {
      await deleteAccount(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })

    // События Ясвами: любое событие, гости, типы билетов, отзывы.
    .get('/admin/events', async (c) => c.json(await admin.listAllEvents(db, AdminEventListInput.parse(c.req.query()))))
    .post('/admin/events', json(AdminEventCreateInput), async (c) => c.json(await admin.createAnyEvent(db, ctx(c), c.req.valid('json')), 201))
    .get('/admin/events/:id', async (c) => c.json(await admin.getAnyEvent(db, c.req.param('id'))))
    .patch('/admin/events/:id', json(AdminEventUpdateInput), async (c) => c.json(await admin.updateAnyEvent(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .delete('/admin/events/:id', async (c) => {
      await admin.deleteAnyEvent(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .get('/admin/events/:id/guests', async (c) => c.json(await admin.listAnyGuests(db, c.req.param('id'))))
    .put('/admin/events/:id/guests/:user_id', json(AdminGuestUpdateInput), async (c) =>
      c.json(await admin.updateAnyGuest(db, ctx(c), c.req.param('id'), userId.parse(c.req.param('user_id')), c.req.valid('json'))))
    .delete('/admin/events/:id/guests/:user_id', async (c) => {
      await admin.removeAnyGuest(db, ctx(c), c.req.param('id'), userId.parse(c.req.param('user_id')));
      return c.body(null, 204);
    })
    .post('/admin/events/:id/ticket-types', json(TicketTypeCreateInput), async (c) =>
      c.json(await admin.createAnyTicketType(db, ctx(c), c.req.param('id'), c.req.valid('json')), 201))
    .patch('/admin/ticket-types/:id', json(TicketTypeUpdateInput), async (c) => c.json(await admin.updateAnyTicketType(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .delete('/admin/ticket-types/:id', async (c) => {
      await admin.deleteAnyTicketType(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .get('/admin/events/:id/feedback', async (c) => c.json(await admin.listFeedback(db, c.req.param('id'))))
    .delete('/admin/events/:id/feedback/:user_id', async (c) => {
      await admin.deleteFeedback(db, ctx(c), c.req.param('id'), userId.parse(c.req.param('user_id')));
      return c.body(null, 204);
    })

    // Каталог из анонсов: модерация и правка собранных событий (в ленту выходит только опубликованное), обложки, ролики.
    .get('/admin/collected-events', async (c) => c.json(await s.listCollectedForAdmin(db, CollectedListInput.parse(c.req.query()))))
    .get('/admin/collected-events/:id', async (c) => c.json(await admin.getCollectedEventSignups(db, c.req.param('id'))))
    .patch('/admin/collected-events/:id', json(CollectedUpdateInput), async (c) => c.json(await admin.updateCollectedEvent(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .post('/admin/collected-events/:id/redo', async (c) => {
      await admin.redoCollectedCover(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .delete('/admin/collected-events/:id', async (c) => {
      await admin.deleteCollectedEvent(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .get('/admin/covers', async (c) => c.json(await s.listPendingCovers(db)))
    .post('/admin/covers/:id', json(CoverSetInput), async (c) => c.json(await admin.setCollectedCover(db, ctx(c), c.req.param('id'), c.req.valid('json').image_url)))
    .post('/admin/videos/:id', async (c) => c.json(await admin.requestCollectedVideo(db, ctx(c), c.req.param('id')), 202))
    .get('/admin/hosts', async (c) => c.json(await admin.listHosts(db)))
    .post('/admin/hosts', json(HostCreateInput), async (c) => c.json(await admin.createHost(db, ctx(c), c.req.valid('json')), 201))
    .get('/admin/hosts/:id', async (c) => c.json(await admin.getHost(db, c.req.param('id'))))
    .patch('/admin/hosts/:id', json(HostUpdateInput), async (c) => c.json(await admin.updateHost(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .delete('/admin/hosts/:id', async (c) => {
      await admin.deleteHost(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })
    .patch('/admin/practices/:id', json(PracticeUpdateInput), async (c) => c.json(await admin.updatePractice(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    .get('/admin/products', async (c) => c.json(await admin.listProducts(db, AdminProductListInput.parse(c.req.query()))))
    .patch('/admin/products/:id', json(ProductUpdateInput), async (c) => c.json(await admin.updateProduct(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    // Города (admin/cities.ts).
    .get('/admin/cities', async (c) => c.json(await admin.listCities(db)))
    .post('/admin/cities', json(CityCreateInput), async (c) => c.json(await admin.createCity(db, ctx(c), c.req.valid('json')), 201))
    .patch('/admin/cities/:id', json(CityUpdateInput), async (c) => c.json(await admin.updateCity(db, ctx(c), c.req.param('id'), c.req.valid('json'))))
    // Источники сборщика (admin/sources.ts).
    .get('/admin/sources', async (c) => c.json(await admin.listSources(db)))
    .post('/admin/sources', json(SourceCreateInput), async (c) => c.json(await admin.createSource(db, ctx(c), c.req.valid('json')), 201))
    .patch('/admin/sources/:channel', json(SourceUpdateInput), async (c) => c.json(await admin.updateSource(db, ctx(c), c.req.param('channel'), c.req.valid('json'))))

    // Пользователи и аудитория организаторов.
    .get('/admin/users', async (c) => c.json(await admin.searchUsers(db, UserSearchInput.parse(c.req.query()).query)))
    .get('/admin/users/:id', async (c) => c.json(await admin.getUser(db, userId.parse(c.req.param('id')))))
    .patch('/admin/users/:id', json(UserUpdateInput), async (c) => c.json(await admin.updateUser(db, ctx(c), userId.parse(c.req.param('id')), c.req.valid('json'))))
    .delete('/admin/users/:id', async (c) => {
      await admin.deleteUser(db, ctx(c), userId.parse(c.req.param('id')));
      return c.body(null, 204);
    })
    .delete('/admin/users/:id/tokens', async (c) => {
      await admin.revokeUserTokens(db, ctx(c), userId.parse(c.req.param('id')));
      return c.body(null, 204);
    })
    .get('/admin/contacts', async (c) => c.json(await admin.listAnyContacts(db, AdminContactListInput.parse(c.req.query()).host_user_id)))
    .delete('/admin/contacts/:id', async (c) => {
      await admin.removeContact(db, ctx(c), c.req.param('id'));
      return c.body(null, 204);
    })

    // Журнал действий команды и отмена.
    .get('/admin/actions', async (c) => c.json(await admin.listAdminActions(db, AdminActionListInput.parse(c.req.query()))))
    .get('/admin/actions/:id', async (c) => c.json(await admin.getAdminAction(db, c.req.param('id'))))
    .post('/admin/actions/:id/undo', async (c) => c.json(await admin.undoAdminAction(db, ctx(c), c.req.param('id')), 201))

    // Выпустить токен можно только из мини-приложения: утёкший токен не должен плодить новые.
    .post('/tokens', async (c) => {
      if (c.var.method !== 'telegram') throw new s.AppError('forbidden', 403);
      if (Date.now() - (c.var.signedAt ?? 0) > TOKEN_LOGIN_MAX_AGE_MS) throw new s.AppError('login_too_old', 401);
      return c.json({ token: await issueToken(db, c.var.actor.id, { ttlS: USER_TOKEN_TTL_S }) }, 201);
    })
    .delete('/tokens', async (c) => {
      await revokeTokens(db, c.var.actor.id);
      return c.body(null, 204);
    });
  app.route('/products', userProducts); // после входа и запрета токенам ролей, как /sources
  app.route('/practices', userPractices);
  app.route('/me/host', selfHost);
  app.route('/', shareMessages);
  app.route('/host-searches/run', runHostSearches);
  app.route('/admin/hosts', adminHostFeedback);
  app.route('/sources', userSources); // после входа и запрета токенам ролей: только вошедшему человеку
  app.route('/admin/collected-events', adminCollectedBatch); // после `.use('/admin/*')`: только команде
  app.route('/admin/topics', adminTopics); // после `.use('/admin/*')`: только команде
  app.route('/admin/source-searches', adminSourceSearches);
  app.route('/admin/shelves', adminShelves);
  app.route('/admin/activity', adminActivity);
  app.route('/admin/conversations', adminInboxMedia);
  app.route('/admin/blasts', adminBlasts);
  return app;
}

/** Тип для типизированного клиента на фронте: `hc<App>(url)`. */
export type App = ReturnType<typeof createApp>;
