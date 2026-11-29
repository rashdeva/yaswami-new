// Источник правды о данных: фронт и бэк импортируют схемы отсюда, таблицы БД сверяются с ними при компиляции.
// Имена полей — как в Luma API (name, start_at, timezone, max_capacity, approval_status…). Свои поля, которых
// в Luma нет: kind, status, allow_plus_one, widget_id, rev, price_text, position, plus_ones и ответ гостя «maybe».
// Необязательные значения — null, а не undefined: так же, как в строках БД.
import * as z from 'zod';

export const EVENT_KINDS = ['f', 'b', 'w', 'c', 's', 'o'] as const;
export const EVENT_STATUSES = ['draft', 'published', 'cancelled'] as const;
/**
 * Где записываются на событие: у нас или у организатора по контакту из анонса (ADR-0014). В Luma — `luma` и `external`:
 * внешнее событие лежит в том же списке, что и своё.
 */
export const EVENT_PLATFORMS = ['yaswami', 'external'] as const;
/** Кому показывается событие — как `visibility` в Luma; `members-only` у нас нет. */
export const EVENT_VISIBILITIES = ['public', 'private'] as const;
/**
 * Решение команды об афише города (ADR-0014): pending — ждёт, approved — одобрено и ждёт проверки обложки,
 * published — в афише, rejected — отклонено или снято. В Luma так событие попадает в чужой календарь
 * (`calendars/events/add` с `submission_mode: pending`, затем approve или reject); `published` — наше.
 */
export const SHOWCASE_STATUSES = ['pending', 'approved', 'published', 'rejected'] as const;
// Luma: approved | pending_approval | invited | declined | waitlist. «maybe» — наше: ответ «Думаю».
// pending_approval — человек нажал «Записаться» на внешнее событие: место подтверждает сам организатор (ADR-0014).
export const APPROVAL_STATUSES = ['approved', 'maybe', 'declined', 'waitlist', 'pending_approval'] as const;
export const SHARE_KINDS = ['widget', 'inline_message'] as const;

export const NAME_MAX = 60;
export const ADDRESS_MAX = 80;
// Живой анонс в каналах Дананга — 600–1500 знаков (agents/support/skills/my-events); 300 хватало только на «что взять».
export const DESCRIPTION_MAX = 2000;
export const TICKET_NAME_MAX = 30;
export const ABOUT_STEP_MAX = 200;
export const ABOUT_MAX = 300;
export const GUIDE_MAX = 1000;
export const TICKET_DESCRIPTION_MAX = 1000;

const count = z.number().int().nonnegative();
const httpUrl = z.url({ protocol: /^https?$/ }); // только http(s): ссылка попадает в интерфейс

/**
 * Возможность — то, что открыто не всем: её включают человеку лично (админка, поле `features`) или сразу всем
 * (FEATURES_ON на сервере). Правило проверяет сервис, интерфейс только прячет лишнее. В Luma такого нет.
 * Новая возможность — новое имя здесь; эксперименты с текстами и видом экранов — не сюда, а во флаги PostHog.
 */
export const Feature = z.enum([
  'event_create', // создавать события Ясвами: приложение, бот, агенты
]);
export type Feature = z.infer<typeof Feature>;

/**
 * Уведомления бота, которые человек может выключить у себя в профиле. В Luma такого нет: там `suppress_notifications` —
 * флаг одной операции, а не настройка человека. Новое уведомление добавляется сюда и приходит всем, пока его не выключат.
 */
export const Notification = z.enum([
  'topic_digest', // сводка новых событий по его темам
  'rsvp_confirmed', // гостю: он записан
  'guest_registered', // организатору: новый гость
  'feedback_request', // гостю после события или через сутки после записи на услугу: как прошло
  'feedback_received', // организатору: сводка отзывов на событие или на его услуги
]);
export type Notification = z.infer<typeof Notification>;

export const User = z.object({
  id: z.number().int(), // наш случайный id, не Telegram id (ADR-0008)
  first_name: z.string().min(1),
  username: z.string().nullable(),
  lang: z.string(),
  timezone: z.string(),
  features: z.array(Feature), // включённое лично этому человеку; в Luma такого нет
  city_id: z.string().nullable(), // город человека: его витрину открывает приложение; null — ещё не выбрал. В Luma такого нет
  muted_notifications: z.array(Notification), // уведомления, которые он выключил; в Luma такого нет
  // Человек заблокировал бота (CONTEXT.md, «Бот заблокирован»): Telegram ответил 403 или прислал my_chat_member «kicked».
  // Пока стоит — бот ему не пишет; снимается, когда он снова пишет боту. В Luma такого нет
  bot_blocked_at: z.date().nullable(),
  // Команда заблокировала человека (CONTEXT.md, «Бан»): бот его не слушает и не пишет ему, API отвечает 403 `banned`. В Luma такого нет
  banned_at: z.date().nullable(),
});
export type User = z.infer<typeof User>;

/** Статус города: работает или в архиве. */
export const CITY_LAUNCH_STATUSES = ['launched', 'archived'] as const;

/**
 * Город: к нему относятся источники, собранные события, организаторы и события Ясвами. В Luma такого нет: там город —
 * поле адреса, отдельного ресурса нет. `id` — короткое латинское имя, оно же стоит в `city_id` у остальных сущностей.
 */
export const City = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'latin slug').describe('Short latin slug, e.g. danang'),
  name: z.string().trim().min(1).max(80).describe('City name as people read it, e.g. Дананг'),
  timezone: z.string(), // IANA: в нём ИИ записывает время событий из анонсов этого города
  // Другие написания названия: по ним сборщик ищет каналы города и узнаёт, что канал про него (Nha Trang у Нячанга).
  aliases: z.array(z.string().trim().min(2).max(40)).max(5).describe('Other spellings of the name channels use, e.g. ["Nha Trang"] for Нячанг; the collector searches sources by them too'),
  // Центр города, имена — как у coordinate в Luma. По ним считаются соседние города (nearbyCityIds) и город по геолокации.
  latitude: z.number().min(-90).max(90).nullable().describe('Latitude of the city centre, e.g. 5.9746; with longitude it makes cities within 25 km neighbours whose events the catalogue shows too'),
  longitude: z.number().min(-180).max(180).nullable().describe('Longitude of the city centre, e.g. 80.4297'),
  // Кто публикует полки витрины города (shelves.ts, ADR-0009). В Luma такого нет.
  showcase_mode: z.enum(['draft', 'auto']).describe('Showcase of the city: draft — curator changes wait for the team (new curator shelves are proposed); auto — the curator publishes itself'),
  // Имя и смысл — как launch_status календаря в Luma; там есть ещё coming-soon, нам он пока не нужен.
  launch_status: z.enum(CITY_LAUNCH_STATUSES).describe('launched — the city is live; archived — paused: hidden from guests, the collector reads none of its sources and searches no new ones, the curator and the librarian skip it. Nothing is deleted: launching it again brings everything back'),
  created_at: z.date(),
});
export type City = z.infer<typeof City>;
/**
 * Город, с которого начали: он достаётся всему, чему город не указали, и его показывает витрина. Это запасное значение:
 * копия для другой страны задаёт свой город переменной DEFAULT_CITY_ID у API (settings.defaultCityId), фронт узнаёт его
 * из GET /config и со страницы (served.default_city_id).
 */
export const DEFAULT_CITY_ID = 'danang';

/** Подмножество Address из Luma: пока только строка адреса. */
export const Address = z.object({ address: z.string().trim().min(1).max(ADDRESS_MAX) });
export type Address = z.infer<typeof Address>;

/** Гид по формату для конкретного события: на старте копия шаблона темы (TOPIC_GUIDES), дальше организатор правит под себя. */
export const Guide = z.object({
  what: z.string().trim().max(GUIDE_MAX),
  why: z.string().trim().max(GUIDE_MAX),
  first: z.string().trim().max(GUIDE_MAX),
  not_for: z.string().trim().max(GUIDE_MAX),
});
export type Guide = z.infer<typeof Guide>;

/** Фото или видео из публикации-источника; лежит в нашем бакете (ADR-0006). В Luma такого нет. */
export const CollectedMedia = z.object({
  type: z.enum(['photo', 'video']),
  url: z.string(),
  width: z.number().nullable().optional(), // в пикселях; по ним страница решает, годится ли ролик в обложку. У файлов до размеров — нет
  height: z.number().nullable().optional(),
});
export type CollectedMedia = z.infer<typeof CollectedMedia>;

/** Дни недели — коды BYDAY из iCalendar (RFC 5545), с понедельника. */
export const WEEKDAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const wallTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

/**
 * Расписание регулярного события (ADR-0015): по каким дням недели и в какое время оно проходит. Время — на стене
 * часового пояса события. `until` — последний день, если организатор его назвал («расписание на октябрь»).
 * В Luma повторяющихся событий в API нет — поле наше.
 */
export const Recurrence = z.object({
  slots: z.array(z.object({ weekday: z.enum(WEEKDAYS), start: wallTime, end: wallTime.nullable() })).min(1).max(14),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});
export type Recurrence = z.infer<typeof Recurrence>;

export const Event = z.object({
  id: z.string().min(1), // короткий slug; у события из анонса — <канал>-<публикация>-<номер> (collectedSlug)
  user_id: User.shape.id.nullable(), // организатор; null — внешнее событие, которое никто не подтвердил как своё
  kind: z.enum(EVENT_KINDS),
  name: z.string().trim().min(1).max(NAME_MAX),
  description: z.string().trim().max(DESCRIPTION_MAX).nullable(), // что взять, как добраться, дресс-код
  start_at: z.date(),
  end_at: z.date().nullable(),
  timezone: z.string(),
  city_id: City.shape.id, // в Luma такого нет
  geo_address_json: Address.nullable(),
  meeting_url: httpUrl.nullable(),
  max_capacity: z.number().int().positive().nullable(), // общий лимит мест события
  allow_plus_one: z.boolean(),
  // «Что это мне даст»: свои у каждого события, правятся на экране «Редактировать → О событии».
  topic: z.string().trim().max(60).nullable(),
  what_happens: z.array(z.string().trim().min(1).max(ABOUT_STEP_MAX)).max(10), // шаги по порядку
  for_whom: z.string().trim().max(ABOUT_MAX).nullable(),
  beginner_friendly: z.boolean().nullable(), // null — не сказано
  takeaway: z.string().trim().max(ABOUT_MAX).nullable(), // обещание самого организатора
  guide: Guide.nullable(),
  status: z.enum(EVENT_STATUSES),
  platform: z.enum(EVENT_PLATFORMS),
  visibility: z.enum(EVENT_VISIBILITIES),
  showcase_status: z.enum(SHOWCASE_STATUSES).nullable(), // null — в афишу не просилось
  widget_id: z.string().nullable(),
  rev: count,
  created_at: z.date(),
  // Ниже — то, что сборщик знает о событии из анонса (ADR-0014); у события, созданного организатором, пусто.
  place: z.string().nullable(), // название площадки; адрес — в geo_address_json. В Luma такого нет
  time_tbd: z.boolean(), // время в анонсе не указано: start_at — полночь того дня по часам города. В Luma такого нет
  // Регулярное событие (ADR-0015): start_at/end_at — ближайшее проведение, сборщик сдвигает их по расписанию.
  recurrence: Recurrence.nullable(),
  recurrence_seen_at: z.date().nullable(), // когда расписание последний раз подтвердил анонс; давно — не сдвигаем
  display_price: z.string().nullable(), // цена словами, как у события в Luma
  tags: z.array(z.string()),
  url: z.string().nullable(), // регистрация у организатора — как `url` внешнего события в Luma
  telegram_username: z.string().nullable(), // контакт для записи, без @; в Luma такого нет
  whatsapp_phone: z.string().nullable(),
  instagram_username: z.string().nullable(),
  external_id: z.string().nullable(), // telegram:<канал>/<публикация>#<номер>: по нему сборщик узнаёт своё событие
  channel: z.string().nullable(), // источник (Source)
  announcement: z.object({ url: z.string(), text: z.string().optional(), media: z.array(CollectedMedia).optional() }).nullable(),
  views: z.number().int().nullable(), // отклик на публикацию-источник; наружу — только пометкой «Популярное»
  reactions: z.number().int().nullable(),
  cover_checked_at: z.date().nullable(), // обложку посмотрел иллюстратор
  video_url: z.string().nullable(), // ролик-история 9:16
  video_at: z.date().nullable(),
  video_tries: count,
  published_at: z.date().nullable(), // когда впервые вышло в афишу
  updated_at: z.date(),
});
export type Event = z.infer<typeof Event>;

export const TicketType = z.object({
  id: z.string().min(1),
  event_id: Event.shape.id,
  name: z.string().min(1).max(TICKET_NAME_MAX),
  description: z.string().max(TICKET_DESCRIPTION_MAX).nullable(),
  max_capacity: z.number().int().positive().nullable(), // лимит мест этого типа
  is_hidden: z.boolean(),
  price_text: z.string().max(60).nullable(), // подпись, денег система не трогает
  position: count,
});
export type TicketType = z.infer<typeof TicketType>;

export const Guest = z.object({
  event_id: Event.shape.id,
  user_id: User.shape.id,
  approval_status: z.enum(APPROVAL_STATUSES),
  event_ticket_type_id: TicketType.shape.id.nullable(), // есть у approved и waitlist
  plus_ones: count,
  registered_at: z.date(),
});
export type Guest = z.infer<typeof Guest>;

export const Share = z.object({
  id: z.string().min(1),
  event_id: Event.shape.id,
  kind: z.enum(SHARE_KINDS),
  chat_id: z.number().int().nullable(),
  message_id: z.number().int().nullable(),
  inline_message_id: z.string().nullable(),
});
export type Share = z.infer<typeof Share>;

// Ответ, который гость даёт сам: «Пойду» / «Думаю» / «Не пойду». В лист ожидания ставит система, не гость.
export const RsvpStatus = z.enum(['approved', 'maybe', 'declined']);
export type RsvpStatus = z.infer<typeof RsvpStatus>;

export const RsvpInput = z.object({
  approval_status: RsvpStatus,
  event_ticket_type_id: TicketType.shape.id.optional(),
});
export type RsvpInput = z.infer<typeof RsvpInput>;
