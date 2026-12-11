// Клиент API админки: единственное место, где есть fetch. Формы запросов и ответов — из @yaswami/core.
import type {
  AccountCreateInput, AccountUpdateInput, AdminAction, AdminActionList, AdminActionListInput, AdminActivityList, AdminActivityListInput, AdminCollectedEvent, AdminCollectedEventView, AdminContact,
  AdminEventCreateInput, AppConfig, AdminEventItem, AdminEventListInput, AdminEventUpdateInput, AdminEventView, City, CityCreateInput, CityUpdateInput, HostCreateInput, SourceCreateInput, AdminFeedback, AdminGuest, AdminGuestUpdateInput, AdminHostView, AdminOverview, AdminShelf, AdminSource, AdminTopic, CollectedEventItem, ShelfCreateInput, ShelfUpdateInput, TopicCandidate, TopicCreateInput, TopicUpdateInput,
  AdminUser, AdminUserView, CollectedListInput, CollectedUpdateInput, CollectedUpdateStatusInput, CollectedUpdateStatusResult, Conversation, ConversationUpdateInput, DraftSendInput, EventView, AdminHost, AdminHostListItem, AdminProduct, AdminProductList, AdminProductListInput, HostUpdateInput, Practice, PracticeUpdateInput, ProductUpdateInput, InboxConversation, SourceSearch, SourceSearchCreateInput, SourceUpdateInput,
  Blast, BlastCreateInput, BlastList, BlastRecipientGroup, BlastRecipients, InboxFeed, InboxSendInput, MediaUploadInput, Message, OutgoingMedia, SseEvent, TgAccount, TicketType, TicketTypeCreateInput, TicketTypeUpdateInput, User, UserUpdateInput, Wire,
} from '@yaswami/core';
import { sseEvents } from '@yaswami/core';

const BASE = import.meta.env.VITE_API_URL ?? '/api';
// Вход — cookie сайта; в разработке вместо неё токен админа из .env.
const devToken = import.meta.env.DEV ? import.meta.env.VITE_DEV_TOKEN : undefined;

/** Адрес входа на сайте через Telegram; после входа человек вернётся на `back`. */
export const loginUrl = (back: string) => `${BASE}/auth/telegram/login?return=${encodeURIComponent(back)}`;

const MESSAGES: Record<string, string> = {
  unauthorized: 'Вход истёк. Обновите страницу и войдите заново',
  forbidden: 'У этого аккаунта нет доступа к админке',
  not_found: 'Не найдено: возможно, это уже удалили',
  invalid_input: 'Проверьте заполненные поля',
  too_many_requests: 'Слишком много запросов. Подождите минуту',
  too_large: 'Файл слишком большой: в переписку — до 50 МБ',
  network: 'Нет связи с сервером',
  phone_taken: 'Аккаунт с таким номером уже добавлен',
  not_expected: 'Сейчас аккаунт не ждёт кода или пароля',
  accounts_key_missing: 'У сервера нет ключа шифрования (ACCOUNTS_KEY): код не принят. Задайте ключ сервису API — тот же, что у сборщика',
  account_unavailable: 'Этот аккаунт сейчас не на связи: выберите другой или войдите в него в «Аккаунтах»',
  no_account: 'Отправлять не с чего: добавьте аккаунт Telegram в «Аккаунты»',
  daily_limit: 'Аккаунт уже отправил дневной лимит первых сообщений. Ответы тем, кто написал сам, уходят без лимита',
  account_limited: 'Telegram ограничил этот аккаунт за сообщения незнакомым (PEER_FLOOD): первые сообщения на паузе. Ответы тем, кто написал сам, уходят',
  not_draft: 'Черновик уже отправлен или отклонён',
  media_unavailable: 'Файлы отправлять некуда: у сервера не настроен бакет (S3_*, MEDIA_PUBLIC_URL)',
  convert_failed: 'Не получилось перекодировать файл для Telegram: попробуйте другой файл',
  bad_media_type: 'Такой файл не отправить: нужно голосовое, видео или фото',
  empty_file: 'Файл пустой',
  recipient_count_changed: 'Получателей стало другое число, пока вы писали: проверьте число и отправьте ещё раз',
  no_recipients: 'В этой группе пока некому отправить',
  blast_in_progress: 'Прошлая рассылка ещё уходит: дождитесь, пока она закончится',
  source_exists: 'Этот канал уже есть в источниках',
  topic_exists: 'Тема с таким именем или slug уже есть',
  topic_not_found: 'Нет темы, из которой выделяем',
  city_exists: 'Город с таким id уже есть',
  default_city: 'Город по умолчанию в архив не отправить: на нём держится всё, у чего город не указан',
  city_not_found: 'Такого города нет: добавьте его в «Городах»',
  shelf_empty: 'У полки нет ни правила, ни событий',
  shelf_locked: 'Полка закреплена командой: куратор её не меняет',
  showcase_draft: 'Витрина города в режиме черновика: куратор только предлагает полки',
  too_many_changes: 'Куратор исчерпал изменения витрины на сегодня',
  event_not_found: 'Такого предстоящего события в городе нет',
  host_exists: 'Организатор с таким username уже есть',
  host_not_found: 'Такого организатора нет: возможно, его удалили',
  practice_not_found: 'Одной из услуг уже нет: обновите страницу',
  product_exists: 'У этого мастера уже есть товар с таким названием',
  not_delivered: 'Telegram не доставил сообщение: человек не открывал бота или заблокировал его',
  changed_since: 'Отменить нельзя: с тех пор запись меняли, отмена затёрла бы ту правку',
  already_undone: 'Это действие уже отменено',
  not_undoable: 'Это действие не отменяется: оно ушло в Telegram, потратило деньги или касалось входа',
  user_has_events: 'У пользователя есть свои события: сначала удалите их или передайте',
  user_not_found: 'Такого пользователя нет',
  plus_one_off: 'На этом событии нельзя брать «+1»',
  full: 'Мест нет: событие или этот тип билета заполнен',
  closed: 'Событие закрыто для ответов: отменено или уже прошло',
  ticket_required: 'Выберите тип билета',
  ticket_unknown: 'Такого типа билета у события нет',
  ticket_type_in_use: 'Этот тип билета уже у гостей: сначала переведите их на другой',
  ticket_type_last: 'Это последний тип билета: у события должен остаться хотя бы один',
  ticket_type_last_visible: 'Это последний видимый тип билета: гостям нечего будет выбрать',
  events_limit: 'У организатора кончились бесплатные события',
  video_exists: 'Ролик у события уже есть',
  video_limit: 'Лимит роликов на сегодня исчерпан',
  illustrator_off: 'Иллюстратор не подключён: ролик заказать не у кого',
  not_approved: 'Сначала одобрите событие',
  bad_image_url: 'Картинку можно взять только из хранилища xAI (files-cdn.x.ai, imgen.x.ai)',
  bad_image: 'По ссылке не картинка или она слишком большая',
};

export type Issue = { path?: (string | number)[]; message?: string };

export class ApiError extends Error {
  code: string;
  /** Ошибки полей при `invalid_input`. */
  issues?: Issue[];
  constructor(code: string, issues?: Issue[]) {
    super(MESSAGES[code] ?? 'Не получилось. Попробуйте ещё раз');
    this.code = code;
    this.issues = issues;
  }
}

const auth: Record<string, string> = devToken ? { authorization: `Bearer ${devToken}` } : {};

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('network');
  }
  if (!res.ok) {
    const { error, issues } = (await res.json().catch(() => ({}))) as { error?: string; issues?: Issue[] };
    throw new ApiError(error ?? 'internal', issues);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/**
 * Загрузка файла телом запроса как есть (а не JSON): голосовое или видео для переписки. Через XMLHttpRequest, а не fetch:
 * только он сообщает, сколько уже ушло, — `onProgress` получает долю от 0 до 1. `signal` прерывает загрузку (`aborted`).
 */
function upload<T>(path: string, file: Blob, onProgress?: (share: number) => void, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', BASE + path);
    for (const [name, value] of Object.entries({ ...auth, 'content-type': file.type || 'application/octet-stream' })) xhr.setRequestHeader(name, value);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve(xhr.response as T)
      : reject(new ApiError((xhr.response as { error?: string } | null)?.error ?? (xhr.status === 413 ? 'too_large' : 'internal'))));
    xhr.onerror = () => reject(new ApiError('network'));
    xhr.onabort = () => reject(new ApiError('aborted'));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}

/** Строка запроса без пустых значений; URLSearchParams кодирует `+` в смещении даты. */
const qs = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams(Object.entries(params).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '').map(([k, v]) => [k, String(v)])).toString();
  return s ? `?${s}` : '';
};

export type Feed = Wire<InboxFeed>;
/** Файл, который команда отправит человеку: записанное голосовое или выбранное видео, с тем, что о нём знает браузер. */
export type Outgoing = MediaUploadInput & { blob: Blob };
export type Conv = Wire<InboxConversation>;
export type Msg = Wire<Message>;
export type Account = Wire<TgAccount>;
/** Собранное событие, которое ждёт решения иллюстратора; типа в core нет (см. listPendingCovers в apps/api/src/services.ts). */
export type Cover = { id: string; title: string; description: string; topic: string | null; tags: string[]; place: string | null; photo_url: string | null };

const id = encodeURIComponent;

export const api = {
  logout: () => request<void>('POST', '/auth/logout'),
  config: () => request<AppConfig>('GET', '/config'),
  overview: () => request<Wire<AdminOverview>>('GET', '/admin/overview'),

  // Переписка
  inbox: () => request<Feed>('GET', '/admin/inbox'),
  /**
   * Переписка в реальном времени: `on` на каждое событие, пока поток открыт; оборвался — промис завершается.
   * fetch, а не EventSource: в разработке вход — заголовок, а EventSource заголовков не шлёт.
   */
  live: async (on: (e: SseEvent) => void, signal: AbortSignal) => {
    const res = await fetch(`${BASE}/admin/live`, { headers: auth, signal });
    if (!res.ok || !res.body) throw new ApiError(res.status === 401 ? 'unauthorized' : 'internal');
    for await (const e of sseEvents(res.body)) on(e);
  },
  inboxThread: (conversation: string) => request<Msg[]>('GET', `/admin/conversations/${id(conversation)}/messages`),
  /** Файл в бакет перед отправкой; ответ — вложение для `inboxSend`. */
  inboxMediaUpload: (conversation: string, { blob, ...input }: Outgoing, onProgress?: (share: number) => void, signal?: AbortSignal) =>
    upload<OutgoingMedia>(`/admin/conversations/${id(conversation)}/media${qs(input)}`, blob, onProgress, signal),
  inboxSend: (conversation: string, input: InboxSendInput) => request<void>('POST', `/admin/conversations/${id(conversation)}/messages`, input),
  inboxUpdate: (conversation: string, input: ConversationUpdateInput) => request<Wire<Conversation>>('PATCH', `/admin/conversations/${id(conversation)}`, input),
  draftSend: (message: string, input: DraftSendInput) => request<void>('POST', `/admin/messages/${id(message)}/send`, input),
  draftUpdate: (message: string, text: string) => request<Msg>('PATCH', `/admin/messages/${id(message)}`, { text }),
  draftReject: (message: string) => request<void>('DELETE', `/admin/messages/${id(message)}`),

  // Рассылки
  blasts: () => request<Wire<BlastList>>('GET', '/admin/blasts'),
  blastRecipients: (recipient_group: BlastRecipientGroup) => request<BlastRecipients>('GET', `/admin/blasts/recipients${qs({ recipient_group })}`),
  /** Видео рассылки — в бакет перед отправкой; ответ — вложение для `blastCreate`. */
  blastMediaUpload: ({ blob, ...input }: Outgoing, onProgress?: (share: number) => void, signal?: AbortSignal) =>
    upload<OutgoingMedia>(`/admin/blasts/media${qs(input)}`, blob, onProgress, signal),
  blastCreate: (input: BlastCreateInput) => request<Wire<Blast>>('POST', '/admin/blasts', input),

  // Аккаунты Telegram
  accounts: () => request<Account[]>('GET', '/admin/accounts'),
  accountCreate: (input: AccountCreateInput) => request<Account>('POST', '/admin/accounts', input),
  accountUpdate: (account: string, input: AccountUpdateInput) => request<Account>('PATCH', `/admin/accounts/${id(account)}`, input),
  accountLogin: (account: string, secret: string) => request<void>('POST', `/admin/accounts/${id(account)}/login`, { secret }),
  accountDelete: (account: string) => request<void>('DELETE', `/admin/accounts/${id(account)}`),

  // События Ясвами
  events: (input: AdminEventListInput) => request<Wire<AdminEventItem>[]>('GET', `/admin/events${qs(input)}`),
  eventCreate: (input: AdminEventCreateInput) => request<Wire<EventView>>('POST', '/admin/events', input),
  event: (event: string) => request<Wire<AdminEventView>>('GET', `/admin/events/${id(event)}`),
  eventUpdate: (event: string, input: AdminEventUpdateInput) => request<Wire<EventView>>('PATCH', `/admin/events/${id(event)}`, input),
  eventDelete: (event: string) => request<void>('DELETE', `/admin/events/${id(event)}`),
  guests: (event: string) => request<Wire<AdminGuest>[]>('GET', `/admin/events/${id(event)}/guests`),
  guestUpdate: (event: string, user: number, input: AdminGuestUpdateInput) => request<Wire<EventView>>('PUT', `/admin/events/${id(event)}/guests/${user}`, input),
  guestRemove: (event: string, user: number) => request<void>('DELETE', `/admin/events/${id(event)}/guests/${user}`),
  ticketTypeCreate: (event: string, input: TicketTypeCreateInput) => request<TicketType>('POST', `/admin/events/${id(event)}/ticket-types`, input),
  ticketTypeUpdate: (ticketType: string, input: TicketTypeUpdateInput) => request<TicketType>('PATCH', `/admin/ticket-types/${id(ticketType)}`, input),
  ticketTypeDelete: (ticketType: string) => request<void>('DELETE', `/admin/ticket-types/${id(ticketType)}`),
  feedback: (event: string) => request<Wire<AdminFeedback>[]>('GET', `/admin/events/${id(event)}/feedback`),
  feedbackDelete: (event: string, user: number) => request<void>('DELETE', `/admin/events/${id(event)}/feedback/${user}`),

  // Собранные события
  collectedEvents: (input: CollectedListInput = {}) => request<AdminCollectedEvent[]>('GET', `/admin/collected-events${qs(input)}`),
  collectedEvent: (event: string) => request<Wire<AdminCollectedEventView>>('GET', `/admin/collected-events/${id(event)}`),
  collectedUpdate: (event: string, input: CollectedUpdateInput) => request<AdminCollectedEvent>('PATCH', `/admin/collected-events/${id(event)}`, input),
  collectedUpdateStatus: (input: CollectedUpdateStatusInput) => request<CollectedUpdateStatusResult>('POST', '/admin/collected-events/update-status', input),
  collectedDelete: (event: string) => request<void>('DELETE', `/admin/collected-events/${id(event)}`),
  collectedRedo: (event: string) => request<void>('POST', `/admin/collected-events/${id(event)}/redo`),
  covers: () => request<Cover[]>('GET', '/admin/covers'),
  coverSet: (event: string, image_url?: string) => request<{ cover_url: string | null }>('POST', `/admin/covers/${id(event)}`, image_url ? { image_url } : {}),
  videoRequest: (event: string) => request<unknown>('POST', `/admin/videos/${id(event)}`),

  // Организаторы
  hosts: () => request<Wire<AdminHostListItem>[]>('GET', '/admin/hosts'),
  host: (host: string) => request<Wire<AdminHostView>>('GET', `/admin/hosts/${id(host)}`),
  hostCreate: (input: HostCreateInput) => request<Wire<AdminHost>>('POST', '/admin/hosts', input),
  hostUpdate: (host: string, input: HostUpdateInput) => request<Wire<AdminHost>>('PATCH', `/admin/hosts/${id(host)}`, input),
  practiceUpdate: (practice: string, input: PracticeUpdateInput) => request<Practice>('PATCH', `/admin/practices/${id(practice)}`, input),
  hostDelete: (host: string) => request<void>('DELETE', `/admin/hosts/${id(host)}`),

  // Товары мастеров
  products: (input: AdminProductListInput = {}) => request<Wire<AdminProductList>>('GET', `/admin/products${qs(input)}`),
  productUpdate: (product: string, input: ProductUpdateInput) => request<Wire<AdminProduct>>('PATCH', `/admin/products/${id(product)}`, input),

  // Пользователи и контакты
  users: (query?: string) => request<Wire<AdminUser>[]>('GET', `/admin/users${qs({ query })}`),
  activity: (input: AdminActivityListInput) => request<Wire<AdminActivityList>>('GET', `/admin/activity${qs(input)}`),
  user: (user: number) => request<Wire<AdminUserView>>('GET', `/admin/users/${user}`),
  userUpdate: (user: number, input: UserUpdateInput) => request<Wire<User>>('PATCH', `/admin/users/${user}`, input),
  userDelete: (user: number) => request<void>('DELETE', `/admin/users/${user}`),
  userTokensRevoke: (user: number) => request<void>('DELETE', `/admin/users/${user}/tokens`),
  contacts: (hostUser?: number) => request<Wire<AdminContact>[]>('GET', `/admin/contacts${qs({ host_user_id: hostUser })}`),
  contactDelete: (contact: string) => request<void>('DELETE', `/admin/contacts/${id(contact)}`),

  // Журнал
  actions: (input: AdminActionListInput) => request<Wire<AdminActionList>>('GET', `/admin/actions${qs(input)}`),
  action: (action: string) => request<Wire<AdminAction>>('GET', `/admin/actions/${id(action)}`),
  actionUndo: (action: string) => request<Wire<AdminAction>>('POST', `/admin/actions/${id(action)}/undo`),

  // Города
  cities: () => request<Wire<City>[]>('GET', '/admin/cities'),
  cityCreate: (input: CityCreateInput) => request<Wire<City>>('POST', '/admin/cities', input),
  cityUpdate: (city: string, input: CityUpdateInput) => request<Wire<City>>('PATCH', `/admin/cities/${id(city)}`, input),

  // Витрина из полок (ADR-0009). События города для ручной полки — тот же список, что видит гость.
  shelves: (city: string) => request<Wire<AdminShelf>[]>('GET', `/admin/shelves${qs({ city_id: city })}`),
  shelfCreate: (input: ShelfCreateInput) => request<Wire<AdminShelf>>('POST', '/admin/shelves', input),
  shelfUpdate: (shelf: string, input: ShelfUpdateInput) => request<Wire<AdminShelf>>('PATCH', `/admin/shelves/${id(shelf)}`, input),
  shelfDelete: (shelf: string) => request<void>('DELETE', `/admin/shelves/${id(shelf)}`),
  cityEvents: (city: string) => request<Wire<CollectedEventItem>[]>('GET', `/collected-events${qs({ city_id: city })}`),

  // Источники сборщика
  topics: () => request<Wire<AdminTopic>[]>('GET', '/admin/topics'),
  topicCandidates: () => request<TopicCandidate[]>('GET', '/admin/topics/candidates'),
  topicCreate: (input: TopicCreateInput) => request<Wire<AdminTopic>>('POST', '/admin/topics', input),
  topicUpdate: (name: string, input: TopicUpdateInput) => request<Wire<AdminTopic>>('PATCH', `/admin/topics/${id(name)}`, input),
  sources: () => request<Wire<AdminSource>[]>('GET', '/admin/sources'),
  sourceCreate: (input: SourceCreateInput) => request<Wire<AdminSource>>('POST', '/admin/sources', input),
  sourceUpdate: (channel: string, input: SourceUpdateInput) => request<Wire<AdminSource>>('PATCH', `/admin/sources/${id(channel)}`, input),
  sourceSearches: (city: string) => request<Wire<SourceSearch>[]>('GET', `/admin/source-searches${qs({ city_id: city })}`),
  sourceSearchCreate: (input: SourceSearchCreateInput) => request<Wire<SourceSearch>>('POST', '/admin/source-searches', input),
};
