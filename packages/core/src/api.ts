// Формы запросов и ответов. Одни и те же схемы проверяют REST-запросы, описывают инструменты MCP и формы на фронте.
import * as z from 'zod';
import type { CollectedMedia, Event, Feature, Guest, TicketType, User } from './schema.ts';
export type { CollectedMedia };
import type { HostFeedbackEntry, HostFeedbackSummary } from './feedback.ts';
import { Event as EventSchema, Notification, RsvpInput, TicketType as TicketTypeSchema } from './schema.ts';
import { OTHER_TOPIC, isTopic } from './topics.ts';
import type { ProductItem } from './products.ts';

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
// В JSON дата — строка ISO с часовым поясом; в Date её превращает бэк.
export const dateTime = z.iso.datetime({ offset: true }).describe('ISO 8601 with offset, e.g. 2026-11-20T19:00:00+04:00');
/** Ссылка на город в правках команды. Не указан при создании — город по умолчанию (DEFAULT_CITY_ID). */
export const cityId = z.string().max(40).describe('City id from cities_list; defaults to the first city');
export const timeZone = z.string().refine(isTimeZone, 'unknown time zone').describe('IANA time zone, e.g. Asia/Tbilisi');

const eventFields = EventSchema.pick({
  kind: true, name: true, description: true, geo_address_json: true, meeting_url: true, max_capacity: true, allow_plus_one: true,
  topic: true, what_happens: true, for_whom: true, beginner_friendly: true, takeaway: true, guide: true,
}).extend({
  start_at: dateTime, end_at: dateTime.nullable(), timezone: timeZone,
  // Имя и значения — как `visibility` в Luma (ADR-0014).
  visibility: EventSchema.shape.visibility.describe('Who sees the event. public — everyone in the city showcase and search, after the team approves it (organizers the team already approved go straight in); private — only people who have the link. Ask the organizer, never guess: default private'),
});

const ticketTypeFields = TicketTypeSchema.omit({ id: true, event_id: true });

/**
 * Заказ обложки иллюстратору (в Luma такого нет: там `cover_url` у events/update — готовая картинка). Обложку рисует
 * роль illustrator за минуту-другую; готовую бот присылает организатору в Telegram. Без полей — по описанию события.
 */
export const EventCoverInput = z.object({
  photo_url: z.url().max(2000).optional().describe('A photo the person sent in this conversation: the link from its line `[фото, ссылка: …]`. The cover is drawn from it (people, place, poster) with all text removed. Only links from the conversation work'),
  prompt: z.string().trim().min(1).max(500).optional().describe("The person's own wish for the cover in their words: what to show, mood, colour"),
});
export type EventCoverInput = z.infer<typeof EventCoverInput>;
const cover = EventCoverInput.describe('Order a new cover from the illustrator, from a photo and/or a wish; omit both fields to draw from the description. The event gets cover_pending: true, the bot sends the cover to the host when it is ready (1–3 minutes). On update, errors: bad_photo_url (not a photo from the conversation), cover_pending (one is being drawn already), cover_limit (too many today), illustrator_off. On create the event is created anyway and the reason comes back as cover_error');

export const EventCreateInput = eventFields
  .partial({
    description: true, end_at: true, geo_address_json: true, meeting_url: true, max_capacity: true, allow_plus_one: true,
    topic: true, what_happens: true, for_whom: true, beginner_friendly: true, takeaway: true, guide: true, visibility: true,
  })
  .extend({
    status: z.enum(['draft', 'published']).optional(),
    // Типы билетов сразу при создании (порядок = position). Без них — один «Стандартный» без цены.
    ticket_types: z.array(ticketTypeFields.partial()).max(10).optional(),
    // Без него обложку всё равно рисуют по описанию (requestEventCover), но готовую организатору не присылают.
    cover: cover.optional(),
  });
export type EventCreateInput = z.infer<typeof EventCreateInput>;

export const EventUpdateInput = eventFields.extend({ status: EventSchema.shape.status, cover }).partial();
export type EventUpdateInput = z.infer<typeof EventUpdateInput>;

export const TicketTypeCreateInput = ticketTypeFields.partial().required({ name: true });
export type TicketTypeCreateInput = z.infer<typeof TicketTypeCreateInput>;

export const TicketTypeUpdateInput = ticketTypeFields.partial();
export type TicketTypeUpdateInput = z.infer<typeof TicketTypeUpdateInput>;

export { RsvpInput };

/** Вход через Apple в приложении: id_token от Apple и имя, которое Apple отдаёт только при первом входе. В Luma такого нет. */
export const AppleLoginInput = z.object({
  id_token: z.string().min(1).max(8000),
  first_name: z.string().trim().min(1).max(60).optional(),
});
export type AppleLoginInput = z.infer<typeof AppleLoginInput>;

/** Вход через Google в приложении: id_token от Google, имя Google кладёт в сам токен. В Luma такого нет. */
export const GoogleLoginInput = z.object({ id_token: z.string().min(1).max(8000) });
export type GoogleLoginInput = z.infer<typeof GoogleLoginInput>;

/** Заход на событие. `ref` — id пользователя, по чьей ссылке пришли (хвост `-r<id>` в startapp). */
export const VisitInput = z.object({ ref: z.number().int().optional() });
export type VisitInput = z.infer<typeof VisitInput>;

/** Поиск человека среди пользователей сервиса; без запроса — список. */
export const UserSearchInput = z.object({ query: z.string().trim().min(1).max(64).optional().describe('Part of a first name or @username; omit to list the 50 newest') });
export type UserSearchInput = z.infer<typeof UserSearchInput>;

/** Решение иллюстратора об обложке собранного события. */
export const CoverSetInput = z.object({
  image_url: z.url().optional().describe('Public URL of a generated 9:16 image (files-cdn.x.ai). Omit to keep the announcement photo as the cover.'),
});
export type CoverSetInput = z.infer<typeof CoverSetInput>;

/** Гость, как его видят другие: только имя и фото, без username и id. */
export interface GuestView {
  user_first_name: string;
  user_photo_url: string | null; // аватар из Telegram, сохранённый у нас; null — фото нет
  approval_status: Guest['approval_status'];
  event_ticket_type_id: string | null;
  plus_ones: number;
  is_me: boolean;
}

/** Событие, у которого есть организатор: на него отвечают, его правят, у него есть гости (ADR-0014). */
export type HostedEvent = Event & { user_id: User['id'] };

/** Событие целиком для одного зрителя. Скрытые типы билетов видит организатор и тот, кому тип назначен. */
export interface EventView {
  event: HostedEvent;
  cover_url: string | null; // в Luma — event.cover_url; у нас картинка хранится отдельно от строки события, поэтому рядом с ним
  cover_pending: boolean; // в Luma нет: обложку сейчас рисует иллюстратор, через минуту-другую появится cover_url
  /**
   * В Luma нет. Создание с `cover`, а заказ обложки не принят: событие всё равно создано, а здесь — почему обложку
   * не заказали (`illustrator_off`, `cover_limit`, `bad_photo_url`). Есть только в ответе на создание.
   */
  cover_error?: string;
  ticket_types: TicketType[];
  /** `id` — страница организатора (Host), если у него она есть и открыта; в Luma такого нет. */
  host: { id: string | null; first_name: string; user_photo_url: string | null };
  guests: GuestView[]; // отказавшихся видит только организатор
  guest_counts: { approved: number; maybe: number; declined: number }; // approved — занятые места, с учётом «+1»
  /** Отзывы гостей после события: средняя оценка видна всем, сами отзывы — только организатору. */
  feedback: { count: number; average: number | null; items: { user_first_name: string; rating: number; comment: string | null }[] };
  me: Guest | null;
  is_host: boolean;
}

export interface EventListItem {
  event: HostedEvent;
  cover_url: string | null; // как в EventView: в Luma — event.cover_url
  is_host: boolean;
  my_approval_status: Guest['approval_status'] | null;
}

const parsableDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'not a date');
/**
 * Событие, собранное из Telegram-канала или Instagram-профиля (apps/collector): хозяина в Ясвами у него ещё нет, данные извлечены ИИ.
 * Схемой проверяется ответ ИИ (packages/extract): событие, которое база не примет, отбрасывается до записи.
 */
export const CollectedEvent = z.object({
  title: z.string().min(1),
  description: z.string(),
  starts_at: parsableDate, // ISO 8601 с offset часового пояса города
  ends_at: parsableDate.nullable(),
  place: z.string().nullable(),
  address: z.string().nullable(),
  price: z.string().nullable(),
  tags: z.array(z.string()),
  telegram_username: z.string().nullable(),
  whatsapp_phone: z.string().nullable(),
  // Ник в Instagram без @: «Записаться» ведёт в директ, если нет Telegram, WhatsApp и ссылки. Ставит сборщик событиям
  // из Instagram-источника — ИИ его не выдаёт. В Luma такого нет.
  instagram_username: z.string().nullable().optional(),
  url: z.string().nullable(),
  // Ниже — «что это мне даст»: поля появились позже остальных, у ранее собранных событий их нет.
  topic: z.string().optional(), // ключ TOPIC_GUIDES или OTHER_TOPIC
  what_happens: z.array(z.string()).optional(), // что человек будет делать, по порядку публикации
  for_whom: z.string().nullable().optional(),
  beginner_friendly: z.boolean().nullable().optional(), // null — в анонсе не сказано
  takeaway: z.string().nullable().optional(), // только обещание самого организатора
});
export type CollectedEvent = z.infer<typeof CollectedEvent>;

/**
 * Организатор собранного события: профиль составлен автоматически по его Telegram и каналу. Имена — как у Host
 * в Luma API (`hosts`, `name`); `summary`, `channel_url` и `confirmed` — наши: у человека в Luma нет ни описания, ни ссылок.
 */
export interface CollectedHost {
  id: string; // страница организатора — /hosts/<id>: туда ведёт он же в «Участниках» события
  name: string;
  summary: string | null; // сводка ИИ по каналу и «о себе»
  channel_url: string | null;
  instagram_handle: string | null; // ник в Instagram без @, как у Host в Luma: страница — instagram.com/<ник>
  photo_url: string; // логотип из стиля страницы, иначе аватарка прямо с серверов Telegram (у себя не храним; нет фото — по адресу 404)
  tint_color: string | null; // акцентный цвет страницы #rrggbb (стиль страницы), как в Luma; null — цвет темы
  confirmed: boolean; // человек вошёл в Ясвами; иначе профиль собран без его участия
  /** Фото сообщества: последние картинки из канала (800px), лежат в нашем бакете (ADR-0006); новые сверху. `source_url` — публикация, из которой взято фото. */
  photos: { url: string; source_url: string }[];
}

/** #rgb и #rrggbb (с # или без) → #rrggbb в нижнем регистре; альфа отбрасывается, как у `tint_color` в Luma. */
export function normalHex(value: string): string {
  const hex = value.trim().replace(/^#/, '').toLowerCase();
  const full = hex.length === 3 || hex.length === 4 ? [...hex.slice(0, 3)].map((c) => c + c).join('') : hex.slice(0, 6);
  return `#${full}`;
}
/** Акцентный цвет страницы организатора — `tint_color` календаря в Luma. */
export const tintColor = z.string().trim().regex(/^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i, 'hex color').transform(normalHex);
export const TINT_COLOR_HELP = "Accent color of the organizer's page as a hex code like `#bb2dc7`: buttons and the header gradient take it. null — the default colors";
/** Логотип организатора: только файл из нашего бакета (загрузка `POST /me/host/media` или подбор стиля). */
export const hostAvatarUrl = z.url().max(500);
export const AVATAR_URL_HELP = 'Logo of the organizer shown instead of their Telegram photo: a URL from the style suggestion or an upload — only files in our storage are accepted. null — the Telegram photo';

/**
 * Что ИИ предлагает для стиля страницы по Telegram-каналу организатора: акцентные цвета, лучший первым, и аватар канала,
 * уже скопированный в наш бакет (null — у канала нет аватара или бакета нет). Ничего не сохраняет. В Luma такого нет.
 */
export interface HostStyleSuggestion {
  tint_colors: string[];
  avatar_url: string | null;
}

/** Публикация, из которой взято фото сообщества: источник `telegram:<канал>/<публикация>` → ссылка t.me. */
export const hostPhotoSourceUrl = (source: string) => source.replace(/^telegram:/, 'https://t.me/');

/**
 * Practice: устойчивое предложение организатора без даты — регулярные занятия, услуга мастера (CONTEXT.md).
 * Сборщик извлекает его из самопредставления в чате. В Luma такого нет.
 */
/**
 * Модерация Practice — как у собранных событий, но без шага обработки: pending — ждёт решения команды,
 * published — видна в каталоге, rejected — не показываем. В Luma такого нет.
 */
export const PRACTICE_STATUSES = ['pending', 'published', 'rejected'] as const;
export type PracticeStatus = (typeof PRACTICE_STATUSES)[number];

/**
 * Как проходит услуга: лично, в группе, онлайн или разовый мастер-класс. У одной Practice может быть несколько.
 * По ним вкладка «Услуги» собирает «Мастер-классы» и фильтры. В Luma такого нет.
 */
export const PRACTICE_FORMATS = ['personal', 'group', 'online', 'workshop'] as const;
export type PracticeFormat = (typeof PRACTICE_FORMATS)[number];

/**
 * Категория услуги (CONTEXT.md, ADR-0012): раздел вкладки «Услуги» и контент-политика каталога услуг. Список в коде, как
 * направления; `what` — что в неё входит: по нему ИИ относит услугу. В Luma такого нет.
 */
export const SERVICE_CATEGORIES = [
  { slug: 'beauty', name: 'Красота', emoji: '💅', what: 'стрижка, парикмахер, барбер, маникюр и педикюр, ресницы и брови, косметолог, визаж, депиляция' },
  { slug: 'body', name: 'Массаж и тело', emoji: '💆', what: 'массаж, телесные практики, баня и парение, остеопатия без врачебной практики' },
  { slug: 'sport', name: 'Спорт и тренеры', emoji: '🏋️', what: 'персональные и групповые тренировки, йога, растяжка, единоборства, плавание, танцы' },
  { slug: 'lessons', name: 'Уроки и языки', emoji: '📚', what: 'языки, музыка, рисование, репетиторы, подготовка к экзаменам, обучение навыкам и профессиям' },
  { slug: 'kids', name: 'Детям', emoji: '🧸', what: 'няня, детские кружки и секции, занятия и праздники для детей' },
  { slug: 'psy', name: 'Психолог и коуч', emoji: '🫶', what: 'психолог, психотерапевт, коуч, группы поддержки, арт-терапия' },
  { slug: 'home', name: 'Дом и быт', emoji: '🧹', what: 'уборка, мастер на час, ремонт техники и байков, переезд, доставка, швея' },
  { slug: 'photo', name: 'Фото и видео', emoji: '📸', what: 'фотограф, фотосессия, видеосъёмка, монтаж, дизайн' },
  { slug: 'pets', name: 'Питомцы', emoji: '🐾', what: 'груминг, передержка, выгул, дрессировка' },
  { slug: 'classes', name: 'Мастер-классы и клубы', emoji: '🎨', what: 'разовые мастер-классы, творческие воркшопы, клубы, игры, экскурсии и туры' },
] as const;
export type ServiceCategory = (typeof SERVICE_CATEGORIES)[number]['slug'];
export const SERVICE_CATEGORY_SLUGS = SERVICE_CATEGORIES.map((c) => c.slug) as [ServiceCategory, ...ServiceCategory[]];
export const serviceCategoryBySlug = (slug: string | null | undefined) => SERVICE_CATEGORIES.find((c) => c.slug === slug);

export interface Practice {
  id: string; // по нему на Practice записываются и команда принимает решение: название можно править
  title: string;
  topic: string; // ключ TOPIC_GUIDES или OTHER_TOPIC
  description: string | null;
  price: string | null; // как написал сам организатор
  status: PracticeStatus; // модерация: в каталоге видна только published
  // Разбор услуги (сборщик, packages/extract): null — ещё не разобрана, `formats` пустой — формат не понять.
  formats: PracticeFormat[] | null;
  category: ServiceCategory | null; // категория услуги (SERVICE_CATEGORIES); null — ещё не размечена
  for_kids: boolean | null; // занятия для детей или подростков (родители ищут их отдельно)
  // Цена числом — чтобы сравнивать и писать одинаково: обычная цена одного занятия (нижняя, если диапазон), 0 — бесплатно.
  // В целых единицах валюты, как пишут мастера («150k» → 150000): в Luma цена — `cents` + `currency` у типа билета.
  price_amount: number | null;
  price_currency: string | null; // ISO 4217: VND, USD, LKR…
}

/** Запись на Practice — по её id. В Luma такого нет. */
export const PracticeSignupInput = z.object({ practice_id: z.uuid().describe('Practice id from `practices` of the organizer') });
export type PracticeSignupInput = z.infer<typeof PracticeSignupInput>;

/** Сколько услуг мастер может добавить сам за сутки (practices_create): защита от спама, команда смотрит каждую. */
export const PRACTICES_PER_DAY = 10;

/**
 * Мастер сам добавляет свою услугу — в переписке с ботом (роль поддержки разбирает его сообщение) или из приложения.
 * Ждёт решения команды (`pending`); формат, категорию и цену числом, если их не передали, разметит сборщик. В Luma такого нет.
 */
export const PracticeCreateInput = z.object({
  title: z.string().trim().min(1).max(200).describe('What the service is, short: «Массаж спины», «Английский для детей»'),
  description: z.string().trim().max(500).nullable().optional().describe('How it goes, for whom, where, duration — as the master told it'),
  price: z.string().trim().max(100).nullable().optional().describe('Price as the master states it, e.g. «500k за час»; null — on request'),
  topic: z.string().refine(isTopic, 'unknown topic').optional().describe(`Topic name from topics_list; omit when none fits («${OTHER_TOPIC}»), the team picks one`),
  category: z.enum(SERVICE_CATEGORY_SLUGS).optional().describe('Service category: beauty, body, sport, lessons, kids, psy, home, photo, pets, classes. Omit to let the collector classify it'),
  formats: z.array(z.enum(PRACTICE_FORMATS)).max(PRACTICE_FORMATS.length).optional().describe('How it runs: personal, group, online, workshop. Omit to let the collector classify it'),
  city_id: cityId.optional().describe('City where the master works; used only when the master has no profile yet. Defaults to the user\'s city'),
});
export type PracticeCreateInput = z.infer<typeof PracticeCreateInput>;

/** Добавленная услуга: ждёт команду; `host_url` — страница мастера, где она появится после одобрения. */
export interface PracticeSubmission extends Pick<Practice, 'id' | 'title' | 'description' | 'price' | 'topic' | 'status'> {
  host_id: string;
  host_url: string;
}

/** Ответ на запись: куда идти дальше — запись подтверждает сам мастер. */
export interface PracticeSignup { signup_url: string }

/** Куда ведёт «Записаться» у Practice: чат мастера в Telegram с готовым сообщением. */
export const practiceSignupUrl = (username: string, title: string) =>
  `https://t.me/${username}?text=${encodeURIComponent(`Здравствуйте! Хочу записаться: «${title}». Нашёл вас на Ясвами.`)}`;

/**
 * Организатор в каталоге «Организаторы»: тот, у кого есть предстоящие события или Practice из наших Topic.
 * В Luma общего списка Host нет — там Host живёт только внутри события; поля — как у CollectedHost.
 */
export interface HostListItem extends Omit<CollectedHost, 'photos'> {
  id: string;
  username: string; // без @: по нему пишут организатору
  contact_url: string; // t.me/<username>
  url: string; // страница мастера в Ясвами: там его услуги с кнопкой «Записаться»
  topics: string[]; // темы его Practice и предстоящих событий, порядок — как в TOPIC_GUIDES
  practices: Practice[];
  upcoming_count: number; // предстоящих опубликованных событий
  feedback: HostFeedbackSummary; // репутация: оценки его событий и услуг вместе (feedback.ts); в Luma такого нет
  feedback_bonus: string | null; // что мастер обещает гостю за отзыв, его словами; null — ничего
  feedback_url: string; // где оставить отзыв о мастере: бот с вопросом об этом мастере (форм у нас нет)
}

/** Страница организатора: то же, что в каталоге, плюс фото сообщества, предстоящие события и товары. */
export interface HostItem extends HostListItem {
  photos: CollectedHost['photos'];
  events: CollectedEventItem[];
  products: ProductItem[]; // что мастер продаёт и что видит гость (как в products/list), свежие сверху
  feedback_entries: HostFeedbackEntry[]; // отзывы на услуги, которые видят все (оценка 4–5 с текстом), свежие сверху
}

/**
 * Единый поиск по публичному каталогу: предстоящие события, услуги мастеров (Practice) и их товары (Product). В Luma общего поиска нет;
 * `query` — как у `places/search`, список — как у остальных (`entries`).
 */
export const SearchInput = z.object({
  city_id: cityId.optional(),
  query: z.string().trim().min(2).max(100).describe('What to look for, in the person\'s own words: "йога", "массаж", "ретрит". Word endings and small typos are tolerated'),
  pagination_limit: z.coerce.number().int().min(1).max(50).optional().describe('Default 20'),
});
export type SearchInput = z.infer<typeof SearchInput>;

/** Город витрины: события и организаторы только этого города. В Luma города нет — там выдача по календарю. */
export const CityFilterInput = z.object({ city_id: cityId.optional() });
export type CityFilterInput = z.infer<typeof CityFilterInput>;

/**
 * Находка поиска; `type` говорит, что это. У Practice своей страницы нет — открывается её мастер (`host`).
 * Самих организаторов поиск не выдаёт: человек ищет, куда пойти или что заказать, а не кого.
 */
export type SearchEntry =
  | { type: 'event'; event: CollectedEventItem }
  | { type: 'practice'; practice: Practice; host: HostListItem }
  | { type: 'product'; product: ProductItem };
export interface SearchResult { entries: SearchEntry[] } // самые подходящие первыми

/** Карточка собранного события для витрины. */
export interface CollectedEventItem extends Omit<CollectedEvent, 'telegram_username' | 'whatsapp_phone' | 'instagram_username' | 'url'> {
  id: string; // годится для адреса страницы: <канал>-<публикация>-<номер события в ней>, из Instagram — ig.<публикация>-<номер>
  signup_url: string; // куда ведёт «Записаться»: к организатору, а не в Ясвами
  source_url: string; // публикация, из которой взято событие
  claimed_event_id: Event['id'] | null; // организатор подтвердил событие: запись идёт через событие Ясвами
  city_id: string; // город события: достаётся от источника, команда может сменить
  hosts?: CollectedHost[]; // как hosts у события в Luma; только в ответе на одно событие, в списках его нет
  signups_count?: number; // сколько человек нажали «Записаться» в Ясвами (это интерес, не подтверждённое место); только в ответе на одно событие
  cover_url?: string | null; // обложка 9:16: фото анонса или нарисованная; нет — показываем иконку темы
  video_url?: string | null; // ролик-история 9:16 о событии; название и время накладывает страница, в самом ролике текста нет
  media?: CollectedMedia[]; // в Luma нет: фото и видео из публикации-источника, в порядке альбома
  popular?: boolean; // отклик заметно выше обычного для этого источника (popularIds)
}

/** Путь собранного события от разбора анонса до ленты; в ленте — только published. */
export const COLLECTED_STATUSES = ['pending', 'approved', 'published', 'rejected'] as const;
export type CollectedStatus = (typeof COLLECTED_STATUSES)[number];

/** Собранное событие в админке модерации: любого статуса, с источником и контактами, которые витрина прячет. */
export interface AdminCollectedEvent extends CollectedEventItem, Pick<CollectedEvent, 'telegram_username' | 'whatsapp_phone' | 'instagram_username' | 'url'> {
  status: CollectedStatus;
  channel: string; // источник: канал или группа, откуда анонс; instagram:<ник> — Instagram-профиль
  source_text: string | null; // текст публикации-источника: с ним модератор сверяет, что извлёк ИИ
  // Отклик на публикацию-источник — только для команды: в витрине из него получается лишь пометка «Популярное».
  views: number | null; // просмотры; у публикаций в группах их нет
  reactions: number | null; // сколько реакций под публикацией
}

/** Отбор собранных событий в модерации: без статуса — все; без `before` — предстоящие. */
export const CollectedListInput = z.object({
  status: z.enum(COLLECTED_STATUSES).optional().describe('Only this status; pending — waiting for a decision'),
  before: dateTime.optional().describe('Only events that ended before this moment, newest first; pass the current time for past events. Without it — upcoming events'),
});
export type CollectedListInput = z.infer<typeof CollectedListInput>;

// Правка и решение модератора — CollectedUpdateInput в admin.ts.

/**
 * Source: канал или группа Telegram или профиль Instagram, откуда сборщик берёт анонсы. Источники добавляет команда,
 * а каналы и Instagram организаторов — сборщик сам, по их профилю. В Luma такого нет.
 */
export interface AdminSource {
  channel: string; // username без @, id закрытого чата (-100…) или instagram:<ник> — профиль Instagram
  kind: SourceKind;
  enabled: boolean; // выключенный сборщик не читает
  // Почему выключил сборщик: канала нет в Telegram, он закрыт или 20 разборов подряд без событий. null — выключила команда или источник включён.
  disabled_reason: string | null;
  // Сколько публикаций подряд ИИ разобрал впустую; при 20 сборщик выключает источник. В Luma такого нет.
  empty_parses: number;
  city_id: string; // город источника: его получают события из этого источника, в его часовом поясе ИИ читает время
  // Организатор источника: чей это канал. Сборщик ставит его сам, когда берёт канал из профиля; команда может указать
  // или сменить. Анонс без контакта из такого источника получает контактом этого организатора. null — не указан.
  host: { id: string; name: string; username: string } | null;
  events_count: number; // сколько собранных событий из него пришло за всё время
  // Решение команды по источнику, который предложил человек (sources_add); источник команды и сборщика — сразу approved.
  // Пока решения нет, источник выключен и сборщик его не читает.
  approval_status: SourceApprovalStatus;
  // Кто предложил источник: человек из приложения, с сайта или из переписки с ботом. null — добавили команда или сборщик.
  submitted_by: { id: number; first_name: string; username: string | null } | null;
  created_at: Date;
}

/**
 * Решение по предложенному источнику — как `approval_status` заявки события в календарь Luma (`calendars/events/add`
 * с `submission_mode: pending`, затем `approve` или `reject`): pending_approval — ждёт команду, approved — читается,
 * declined — отклонён и остаётся в таблице, чтобы его не предложили снова.
 */
export const SOURCE_APPROVAL_STATUSES = ['pending_approval', 'approved', 'declined'] as const;
export type SourceApprovalStatus = (typeof SOURCE_APPROVAL_STATUSES)[number];

/** Сколько источников человек может предложить за сутки: каждый — проверка в Telegram и работа команды. */
export const SOURCES_PER_DAY = 3;

/**
 * Что сборщик берёт из источника: announcements — анонсы событий; leads — большой чат города: вопросы «куда сходить»
 * и мастера; products — канал мастера или группа объявлений: товары мастеров (products.ts). Мастера получают город источника.
 */
export const SOURCE_KINDS = ['announcements', 'leads', 'products'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
const sourceKind = z.enum(SOURCE_KINDS).describe('announcements — event announcements (default); leads — a big city chat: questions "where to go", and masters; products — a maker\'s channel or a classifieds group: goods made by local makers');

/**
 * Источник Instagram хранится как `instagram:<ник>`: ник в Instagram может совпасть с чужим username в Telegram.
 * Ник — без @, в нижнем регистре; null — источник из Telegram.
 */
export const INSTAGRAM_SOURCE = 'instagram:';
export const instagramOf = (channel: string): string | null => (channel.startsWith(INSTAGRAM_SOURCE) ? channel.slice(INSTAGRAM_SOURCE.length) : null);
const INSTAGRAM_INPUT = /^(?:(?:https?:\/\/)?(?:www\.)?instagram\.com\/|instagram:)([\w.]{1,30})\/?(?:\?.*)?$/i;
/** Источник из того, что ввела команда: ссылка на Instagram — `instagram:<ник>`, иначе username канала или id чата. */
export const sourceChannel = (input: string): string => {
  const ig = INSTAGRAM_INPUT.exec(input.trim())?.[1];
  return ig ? INSTAGRAM_SOURCE + ig.toLowerCase() : input.trim().replace(/^(?:https?:\/\/)?(?:t\.me\/|@)?/, '').replace(/\/$/, '');
};

/** Добавить источник: username канала, @username, ссылка t.me/… или id закрытого чата, либо ссылка на профиль Instagram. */
export const SourceCreateInput = z.object({
  kind: sourceKind.optional(),
  channel: z.string().trim().regex(new RegExp(`^(?:https?:\\/\\/)?(?:t\\.me\\/|@)?\\w{4,32}\\/?$|^-100\\d+$|${INSTAGRAM_INPUT.source}`))
    .describe('Channel username, @username, t.me link, -100… id of a private chat, or an Instagram profile link (instagram.com/<handle>) or instagram:<handle>'),
  city_id: cityId.optional(),
});
export type SourceCreateInput = z.infer<typeof SourceCreateInput>;

export const SourceUpdateInput = z
  .object({
    enabled: z.boolean().describe('false — stop reading this source'),
    kind: sourceKind,
    host_id: z.uuid().nullable().describe('Organizer this source belongs to (id from admin_hosts_list); null — none'),
    city_id: cityId.describe('City of the source (id from admin_cities_list); events collected from now on get it, already collected ones keep theirs'),
    approval_status: z.enum(['approved', 'declined']).describe('Decision on a source a person suggested (approval_status pending_approval): approved — start reading it and tell the person; declined — keep it off'),
  })
  .partial();
export type SourceUpdateInput = z.infer<typeof SourceUpdateInput>;

const TELEGRAM_INPUT = /^(?:https?:\/\/)?(?:t\.me\/|telegram\.me\/|@)?([a-z]\w{3,31})\/?$/i;
/**
 * Предложить источник может любой вошедший: только публичный канал Telegram (не группа, не закрытый чат) или профиль
 * Instagram. Источник ждёт решения команды (`approval_status: pending_approval`). В Luma так добавляют событие
 * в чужой календарь (`calendars/events/add`), источника там нет.
 */
export const SourceAddInput = z.object({
  channel: z.string().trim().max(200).refine((v) => TELEGRAM_INPUT.test(v) || INSTAGRAM_INPUT.test(v), 'Нужна ссылка на канал Telegram или профиль Instagram')
    .describe('A public Telegram channel: @username, username or t.me/username; or an Instagram profile: instagram.com/<handle>'),
  city_id: cityId.optional().describe('City the channel is about (id from cities_list); default — the person\'s city'),
});
export type SourceAddInput = z.infer<typeof SourceAddInput>;
/** Предложенный источник в форме таблицы: username канала без @ и ссылки или `instagram:<ник>`. */
export const submittedChannel = (input: string): string => TELEGRAM_INPUT.exec(input.trim())?.[1] ?? sourceChannel(input);
/** Ответ на предложение источника: что записали и что с ним дальше. В Luma такого нет. */
export interface SourceSubmission {
  channel: string; // username канала без @ или instagram:<ник>
  city_id: string;
  approval_status: SourceApprovalStatus; // всегда pending_approval: решает команда
}

/**
 * Поиск источников для города: команда просит, сборщик в следующий проход ищет в Telegram каналы и группы по названию
 * города и его написаниям и для каждого считает, сколько публикаций за месяц похожи на анонс. Сам ничего не добавляет:
 * источник из найденного добавляет команда. В Luma такого нет.
 */
export const SOURCE_SEARCH_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
export type SourceSearchStatus = (typeof SOURCE_SEARCH_STATUSES)[number];

/** Найденный канал или группа Telegram или профиль Instagram. В Luma такого нет. */
export interface SourceCandidate {
  channel: string; // username без @ или instagram:<ник>
  title: string;
  group: boolean; // группа (чат), а не канал
  members: number | null;
  posts_30d: number; // публикаций за 30 дней среди последних 50
  event_like: number; // из них похожи на анонс (looksLikeEvent)
  kind: SourceKind; // какой вид источника подходит: канал — анонсы, группа — чат города, про работу — чат о работе
  added: boolean; // уже есть в источниках (включён или выключен)
}

export interface SourceSearch {
  id: string;
  city_id: string;
  names: string[]; // по чему искали: название города и его другие написания (City.aliases) на момент заявки
  status: SourceSearchStatus; // queued — ждёт сборщика, running — ищет (несколько минут), done, failed — см. error
  error: string | null;
  results: SourceCandidate[]; // лучшие первыми: больше похожих на анонс, потом больше публикаций
  created_at: Date;
  finished_at: Date | null;
}

export const SourceSearchCreateInput = z.object({ city_id: cityId });
export type SourceSearchCreateInput = z.infer<typeof SourceSearchCreateInput>;

/** Собранное событие в «Моих событиях»: куда человек заходил или нажимал «Записаться». */
export interface MyCollectedItem {
  event: CollectedEventItem;
  signed_up: boolean; // иначе только заходил
}

/**
 * Человек из аудитории организатора — как CalendarContact в Luma API (`GET /v1/calendars/contacts/list`): те же имена
 * полей, где они у нас есть. `username` — наше: вместо email у нас Telegram. Попадает в контакты, зайдя на событие
 * организатора или ответив на него.
 */
export interface Contact {
  id: string;
  user_id: User['id'];
  created_at: Date;
  event_approved_count: number; // на сколько событий организатора человек идёт
  /** На сколько событий человек нажал «Записаться», а организатор его ещё не подтвердил (`pending_approval`). В Luma такого нет. */
  event_pending_count: number;
  first_name: string;
  username: string | null;
  /** Услуги организатора (Practice), на которые человек записался, — их названия. Непусто — это его клиент. В Luma такого нет. */
  practices: string[];
}

/** Кто вошёл и на какие собранные события он уже записывался. */
export interface Me {
  user: Pick<User, 'id' | 'first_name' | 'username'>;
  /** Возможности, открытые человеку: включённые лично и включённые всем. */
  features: Feature[];
  collected_signups: CollectedEventItem['id'][];
  /** Предстоящие события афиши, где контактом указан этот человек: их можно подтвердить как свои. У каждого — `signups_count`. */
  claimable: CollectedEventItem[];
  /** Профиль организатора, который человек подтвердил входом; null — он не организатор каталога. В Luma такого нет. */
  host_id: string | null;
  /** Подписка на темы: Topic, о новых событиях которых человеку пишет бот. null — ещё не спрашивали, [] — отказался. В Luma такого нет. */
  subscribed_topics: string[] | null;
  /** Город человека: его витрину открывает мини-приложение, о его событиях пишет сводка по темам. null — ещё не выбрал: приложение спросит. В Luma такого нет. */
  city_id: string | null;
  /** Уведомления бота, которые человек выключил. В Luma такого нет. */
  muted_notifications: Notification[];
}

/** Правка своих настроек: Подписка на темы, город и выключенные уведомления; меняется только переданное. В Luma такого нет. */
export const UserSelfUpdateInput = z.object({
  subscribed_topics: z.array(z.string().refine((t) => t !== OTHER_TOPIC && isTopic(t), 'unknown topic')).max(100)
    .transform((t) => [...new Set(t)]).describe('Topics the user wants to hear about (names from topics_list); the full list replaces the previous one, [] unsubscribes'),
  city_id: cityId.describe('City the user lives in (id from cities_list): the mini app opens its catalogue, the topic digest tells about its events'),
  muted_notifications: z.array(Notification).max(20).transform((n) => [...new Set(n)]).describe('Bot notifications the user turned off; the full list replaces the previous one, [] turns all on'),
}).partial();
export type UserSelfUpdateInput = z.infer<typeof UserSelfUpdateInput>;

/** Открытые настройки для фронта: из чего собрать ссылку на событие t.me/<бот>/<приложение>?startapp=<id>. */
export interface AppConfig {
  bot_username: string | null;
  app_name: string;
  web_login: boolean; // на сайте можно войти через Telegram (настроен Client Secret)
  free_events_limit: number; // сколько событий создаётся бесплатно
  default_city_id: string; // город по умолчанию этой копии: его витрину видит тот, кто город ещё не выбрал
}

/** Тот же тип, каким он приходит по сети: даты в JSON — строки ISO. */
export type Wire<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
