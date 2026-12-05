// Переписка: диалог с человеком и сообщения в нём (docs/agents-inbox.md). Формы ответа API админки.
import * as z from 'zod';

export interface Conversation {
  id: string;
  /** Через что идёт переписка: бот «Я с вами» или один из наших аккаунтов Telegram (`account_id`). */
  channel: 'bot' | 'account';
  account_id: string | null;
  peer_id: number; // id чата в Telegram
  peer_name: string;
  peer_username: string | null;
  /** Кто ведёт диалог: `human` — мы сами, бот и агенты в нём молчат. */
  mode: 'agent' | 'human';
  /** Почему диалог ждёт нас; null — не ждёт. */
  attention: string | null;
  /**
   * Мы скрыли диалог из админки: человеку отвечать не собираемся (спам, случайный). Следующее его сообщение снимает
   * скрытие. В Luma переписки нет; имя поля во входе — `is_hidden`, как у типов билетов Luma.
   */
  hidden_at: Date | null;
  last_message_at: Date;
}

export interface Message {
  id: string;
  conversation_id: string;
  direction: 'in' | 'out';
  /** `user` — человек, `bot` — автоматический ответ или уведомление, `admin:<telegram id>` — кто-то из нас, `agent` — агент через MCP, `agent:support` — роль поддержки. */
  author: string;
  text: string;
  /**
   * `draft` — написал агент, ждёт нашего «отправить»; `queued` — ждёт отправки с аккаунта: её делает сборщик, а не API;
   * `sending` — сборщик забрал его и отправляет (секунды; оборвался — станет `failed`, а не уйдёт второй раз).
   */
  status: 'received' | 'draft' | 'queued' | 'sending' | 'sent' | 'failed';
  meta: MessageMeta | null;
  created_at: Date;
}

/** Откуда взялся черновик агента и куда его отправлять. */
export interface MessageMeta {
  /** Почему агент хочет это написать — показываем рядом с черновиком. */
  reason?: string;
  /** Сообщение в чате, на которое это ответ: ссылка для нас. */
  source_url?: string;
  /** Отправить не в личку, а ответом на это сообщение в группе. */
  reply_to?: { chat: string; message_id: number };
  /**
   * Наш аккаунт Telegram, с которого ушло или на который пришло сообщение. Диалог может перейти на другой аккаунт
   * (`conversations.account_id` — текущий), а у сообщения остаётся тот, через который оно прошло. В Luma такого нет.
   */
  account_id?: string;
  /** Голосовое, видео, фото или файл в сообщении. */
  media?: MessageMedia[];
}

/**
 * Вложение сообщения. Файл лежит в бакете (`inbox/<bot|account>/<Telegram id собеседника>/…`); `url` null — не сохранили
 * (бакет не задан, файл больше лимита, Telegram не отдал). `transcript` — расшифровка речи голосового, аудио или видео:
 * по ней роль Hermes понимает, что сказал человек. В Luma переписки нет; имя `media` — как у анонса (`announcement.media`).
 */
export interface MessageMedia {
  type: MessageMediaType;
  url: string | null;
  mime_type: string | null;
  /** Длительность в секундах у голосового, аудио и видео. */
  duration: number | null;
  file_name: string | null;
  /** Размер кадра видео в пикселях — его передаём в Telegram вместе с нашим видео; у входящих нет. */
  width?: number | null;
  height?: number | null;
  /** null — расшифровки нет: речи нет, ИИ не настроен или не справился. */
  transcript: string | null;
}
export const MESSAGE_MEDIA_TYPES = ['voice', 'audio', 'video', 'video_note', 'photo', 'document'] as const;
export type MessageMediaType = (typeof MESSAGE_MEDIA_TYPES)[number];

/** Вложение, как его передаёт сборщик: файл уже в бакете, расшифровку делает API. */
export const MessageMediaInput = z.object({
  type: z.enum(MESSAGE_MEDIA_TYPES),
  url: z.url({ protocol: /^https?$/ }).nullable(), // только http(s): ссылка попадает в админку
  mime_type: z.string().max(200).nullable(),
  duration: z.number().nonnegative().nullable(),
  file_name: z.string().max(500).nullable(),
  width: z.number().int().positive().nullish(),
  height: z.number().int().positive().nullish(),
});
export type MessageMediaInput = z.infer<typeof MessageMediaInput>;

/** Что команда может отправить человеку файлом: голосовое (уходит как голосовое), видео (как видео, не файлом) и фото. */
export const OUTGOING_MEDIA_TYPES = ['voice', 'video', 'photo'] as const;
/**
 * Самый большой файл, который команда отправит человеку: столько бот может загрузить в Telegram (Bot API — до 50 МБ),
 * с аккаунта — тоже, чтобы лимит был один. 50 МБ — ролик на пару минут.
 */
export const MEDIA_MAX_BYTES = 50_000_000;

/**
 * Загрузка файла для отправки (`POST /admin/conversations/:id/media`): сам файл — телом запроса, его тип — в
 * content-type, остальное — в строке запроса. Длительность и размер кадра знает браузер: он записал голосовое
 * или прочитал видео. В Luma аналог — `images/create-upload-url`, но там загрузка в два шага; у нас файл идёт через API,
 * потому что голосовое из браузера надо перекодировать в ogg/opus.
 */
export const MediaUploadInput = z.object({
  type: z.enum(OUTGOING_MEDIA_TYPES),
  duration: z.coerce.number().nonnegative().max(24 * 3600).optional(),
  width: z.coerce.number().int().positive().max(10_000).optional(),
  height: z.coerce.number().int().positive().max(10_000).optional(),
  file_name: z.string().max(500).optional(),
});
export type MediaUploadInput = z.infer<typeof MediaUploadInput>;

/**
 * Ключ вложения в бакете: папка на канал и папка на собеседника, имя файла случайное. Бакет читается открыто,
 * поэтому имя нельзя угадать: по Telegram id и номеру сообщения чужое голосовое не найти. `id` — случайный uuid.
 */
export const inboxMediaKey = (channel: Conversation['channel'], peerId: number, id: string, ext: string) => `inbox/${channel}/${peerId}/${id}.${ext}`;
/** Ключ видео рассылки (Blast): своя папка, имя случайное — как у вложений переписки. */
export const blastMediaKey = (id: string, ext: string) => `blasts/${id}.${ext}`;

/** Расширение файла по типу содержимого: так файл откроется и после скачивания из бакета. */
export function mediaExt(mime: string | null, type: MessageMediaType, fileName?: string | null): string {
  const fromName = fileName && /\.([a-z0-9]{1,8})$/i.exec(fileName)?.[1];
  if (fromName) return fromName.toLowerCase();
  const known: Record<string, string> = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
  return (mime && known[mime]) ?? { voice: 'ogg', audio: 'mp3', video: 'mp4', video_note: 'mp4', photo: 'jpg', document: 'bin' }[type];
}

/** Речь в этом вложении можно расшифровать. */
export const hasSpeech = (type: MessageMediaType) => type === 'voice' || type === 'audio' || type === 'video' || type === 'video_note';

const MEDIA_WORDS:Record<MessageMediaType, string> = {
  voice: 'голосовое', audio: 'аудио', video: 'видео', video_note: 'видеокружок', photo: 'фото', document: 'файл',
};
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** Короткая подпись вложения: «голосовое 0:12», «файл price.pdf». */
export const mediaLabel = (m: Pick<MessageMedia, 'type' | 'duration' | 'file_name'>): string =>
  [MEDIA_WORDS[m.type], m.duration ? clock(m.duration) : m.type === 'document' ? m.file_name : null].filter(Boolean).join(' ');

/** Картинка, на которую роль может посмотреть: фото или файл-изображение, сохранённые в бакет. */
export const isPicture = (m: Pick<MessageMedia, 'type' | 'mime_type' | 'url'>): boolean =>
  !!m.url && (m.type === 'photo' || (m.type === 'document' && !!m.mime_type?.startsWith('image/')));

/**
 * Сообщение словами для роли Hermes и для ленты: текст и под ним каждое вложение с расшифровкой.
 * Роли получают переписку текстом — голосовое без расшифровки для них пустое место. С `links` у картинки ещё и
 * её адрес в бакете: по нему роль поддержки смотрит фото (`vision_analyze`) и заказывает по нему обложку. Ленте админки
 * адрес не нужен — она показывает саму картинку.
 */
export function messageWithMedia(text: string, media: MessageMedia[] | undefined, links = false): string {
  if (!media?.length) return text;
  const lines = media.map((m) => `[${mediaLabel(m)}${m.transcript ? `, расшифровка: ${m.transcript}` : m.type === 'photo' || m.type === 'document' ? '' : ', расшифровки нет'}${links && isPicture(m) ? `, ссылка: ${m.url}` : ''}]`);
  return [text, ...lines].filter(Boolean).join('\n');
}

/** Лента админки: последние диалоги и последние сообщения во всех диалогах, свежие первыми. */
export interface InboxFeed {
  me: number;
  conversations: InboxConversation[];
  messages: Message[];
  accounts: TgAccount[];
}

/**
 * Диалог в админке: кто это и на каком он шаге. Шаг не хранится, а выводится из переписки и из того,
 * вошёл ли человек в сервис, — поэтому не устаревает и не требует ручной отметки.
 */
export interface InboxConversation extends Conversation {
  /** `organizer` — у человека есть профиль организатора (собран сборщиком по его анонсам). */
  kind: 'organizer' | 'guest';
  stage: InboxStage;
  /** Какой агент писал в этом диалоге; null — никакой (только бот или мы сами). */
  agent: AgentKey | null;
}

/**
 * Наши агенты — роли в Hermes (agents/). `operator` — собеседник команды в командном чате: в диалогах он появляется,
 * когда пишет человеку по нашему поручению.
 */
export const AGENTS = {
  support: { name: 'Поддержка', about: 'Отвечает людям, которые пишут боту «Я с вами»: как записаться, куда сходить, их события.', sends: 'Сам, сразу — только в ответ на сообщение человека боту.' },
  hunter: { name: 'Охотник', about: 'Находит в чатах вопросы «куда сходить» и предлагает ответить событием из каталога.', sends: 'Только после вашего «Отправить»: ответом в чате с нашего аккаунта.' },
  host: { name: 'Для организаторов', about: 'Пишет организатору, когда на его событие записались через нас, и отвечает на его вопросы.', sends: 'Только после вашего «Отправить»: в личку с нашего аккаунта.' },
  operator: { name: 'Оператор', about: 'Ваш собеседник в командном чате Telegram: сводки, поиск по переписке, действия по вашему поручению.', sends: 'По вашему «да» в командном чате.' },
} as const;
export type AgentKey = keyof typeof AGENTS;

/** Что агент сделал — для раздела «Агенты». */
export interface AgentStats {
  key: AgentKey;
  /** Роль подключена к API (задан адрес её входа); оператор работает через командный чат и включён всегда. */
  enabled: boolean;
  conversations: number;
  drafts: number; // ждут нашего решения
  sent: number;
  sent_today: number; // за последние 24 часа
}

/** Организатор событий каталога — для раздела «Организаторы». Профиль собран сборщиком по его открытому Telegram. */
export interface HostRow {
  id: string;
  telegram_id: number | null; // null — сборщик ещё не проверил организатора
  name: string;
  username: string | null;
  channel: string | null;
  summary: string | null;
  /** Вошёл в сервис сам. */
  registered: boolean;
  events: number; // предстоящих событий в каталоге
  signups: number; // сколько раз на них нажали «Записаться»
  /** Диалог с ним, если мы уже общались или готовим сообщение. */
  conversation_id: string | null;
  stage: InboxStage | null;
}

export interface AdminOverview {
  agents: AgentStats[];
  hosts: HostRow[];
}

export const INBOX_STAGES = {
  bot: 'Пишет боту',
  wrote_us: 'Написал сам',
  draft: 'Черновик ждёт',
  contacted: 'Написали, ждём ответа',
  replied: 'Ответил',
  joined: 'В сервисе',
} as const;
export type InboxStage = keyof typeof INBOX_STAGES;

/**
 * Аккаунт Telegram, с которого мы пишем людям. Вход идёт по шагам: админка записывает номер, код и пароль,
 * сборщик (у него MTProto) выполняет шаг и меняет `status`. Сессия аккаунта наружу не отдаётся никогда.
 */
export interface TgAccount {
  id: string;
  label: string;
  phone: string;
  /** login_requested — ждём, пока сборщик запросит код; login_code / login_password — ждём ввода в админке. */
  status: 'login_requested' | 'login_code' | 'login_password' | 'active' | 'error';
  last_error: string | null;
  /**
   * Лимит первых сообщений за 24 часа: в диалоги, где человек нам ещё не писал. Ответы тем, кто написал сам, не
   * ограничены — Telegram ограничивает аккаунты именно за холодные сообщения. В Luma такого нет.
   */
  daily_limit: number;
  /** Сколько первых сообщений ушло за последние 24 часа (с очередью). */
  cold_today: number;
  /**
   * До какого момента первые сообщения с аккаунта не отправляем: Telegram ответил PEER_FLOOD — ограничил аккаунт
   * за сообщения незнакомым. Срок Telegram не сообщает: ставим паузу на COLD_PAUSE_DAYS, команда может снять раньше.
   * Ответы тем, кто написал сам, идут и в паузу. null — паузы нет. В Luma такого нет.
   */
  cold_paused_until: Date | null;
  created_at: Date;
}

export const AccountCreateInput = z.object({ label: z.string().trim().min(1).max(40), phone: z.string().trim().regex(/^\+\d{7,15}$/) });
export type AccountCreateInput = z.infer<typeof AccountCreateInput>;

/** Подпись аккаунта в админке; номер и вход не меняются. */
export const AccountUpdateInput = AccountCreateInput.pick({ label: true }).extend({
  daily_limit: z.number().int().min(0).max(200),
  cold_paused_until: z.null().describe('null — lift the pause on first messages that Telegram\'s PEER_FLOOD caused'),
}).partial();
/** Сколько дней не шлём первые сообщения с аккаунта после PEER_FLOOD: Telegram срок не сообщает, обычно это дни. */
export const COLD_PAUSE_DAYS = 3;
export type AccountUpdateInput = z.infer<typeof AccountUpdateInput>;

/** Шаг входа: код из Telegram или пароль двухэтапной проверки — что именно, определяет `status` аккаунта. */
export const AccountLoginInput = z.object({ secret: z.string().trim().min(1).max(200) });
export type AccountLoginInput = z.infer<typeof AccountLoginInput>;

/**
 * Сборщик сообщает API о личном сообщении на аккаунте: входящем или нашем, написанном прямо из Telegram.
 * `reply_to` — сообщение пришло не в личку: человек ответил нашему аккаунту в чате, отвечать ему надо там же.
 */
export const AccountMessageInput = z.object({
  account_id: z.uuid(),
  peer: z.object({ id: z.number().int(), name: z.string().min(1).max(200), username: z.string().nullable() }),
  direction: z.enum(['in', 'out']),
  /** Пусто — только когда есть вложение: голосовое без подписи. */
  text: z.string().max(10_000),
  reply_to: z.object({ chat: z.string().min(1).max(100), message_id: z.number().int() }).optional(),
  media: z.array(MessageMediaInput).max(10).optional(),
}).refine((m) => m.text.trim() || m.media?.length, { message: 'text or media is required', path: ['text'] });
export type AccountMessageInput = z.infer<typeof AccountMessageInput>;

/**
 * Сборщик сообщает, что человек набирает сообщение на наш аккаунт (Telegram присылает это аккаунту, а боту — нет).
 * В Luma переписки нет; имя наше.
 */
export const AccountTypingInput = z.object({ account_id: z.uuid(), peer_id: z.number().int() });
export type AccountTypingInput = z.infer<typeof AccountTypingInput>;

/**
 * Кто сейчас пишет в диалоге: агент готовит ответ (`text` — сколько уже написано) или человек набирает сообщение.
 * Мгновенное состояние: не хранится, приходит в админку потоком `GET /admin/live`. В Luma такого нет.
 */
export interface Typing {
  conversation_id: string;
  who: 'agent' | 'user';
  agent: AgentKey | null;
  text: string | null;
}

/** Сборщик нашёл в чате вопрос «куда сходить»: сообщение, его автор и несколько сообщений перед ним. */
export const LeadInput = z.object({
  chat: z.string().min(1).max(100),
  message_id: z.number().int(),
  url: z.string().max(300),
  author: z.object({ id: z.number().int(), name: z.string().min(1).max(200), username: z.string().nullable() }),
  text: z.string().min(1).max(1000),
  context: z.array(z.string().max(1000)).max(5),
  // Когда человек написал. Старше LEAD_REPLY_HOURS — отвечать в чат поздно, охотник пишет ему в личку. Нет — сообщение свежее.
  sent_at: z.iso.datetime({ offset: true }).optional(),
  // Что за сигнал нашёл сборщик: ask — спрашивает, куда сходить; seek — ищет компанию или партнёра на занятие;
  // newcomer — только приехал, хочет знакомиться. Нет — ask.
  // service — просит посоветовать мастера или услугу; product — ищет, где купить то, что делают мастера (Товар).
  signal: z.enum(['ask', 'seek', 'newcomer', 'service', 'product']).optional(),
});
/** Сколько часов после сообщения в чате на него ещё уместно ответить в самом чате; позже — только в личку. */
export const LEAD_REPLY_HOURS = 2;
export type LeadInput = z.infer<typeof LeadInput>;

/**
 * С какого нашего аккаунта Telegram отправить (в Luma такого нет). Не задан — с аккаунта диалога, а если его нет —
 * с первого рабочего. Другой аккаунт — диалог переходит на него: человек увидит новый чат с другого номера.
 * У диалога с ботом не используется.
 */
const account_id = z.uuid().optional();

/** Отправить черновик агента, при желании — с исправленным текстом. */
export const DraftSendInput = z.object({ text: z.string().trim().min(1).max(4000).optional(), account_id });
export type DraftSendInput = z.infer<typeof DraftSendInput>;

/** Наш файл для отправки — его возвращает загрузка и принимает `admin_messages_send`: голосовое, видео или фото в нашем бакете. */
export const OutgoingMedia = MessageMediaInput.extend({ type: z.enum(OUTGOING_MEDIA_TYPES), url: z.url({ protocol: /^https$/ }) });
export type OutgoingMedia = z.infer<typeof OutgoingMedia>;

/** Подпись к файлу Telegram обрезает на 1024 знаках. */
export const CAPTION_MAX = 1024;

/**
 * Сообщение человеку: текст, файл (`media` — то, что вернула загрузка, `POST /admin/conversations/:id/media`)
 * или файл с подписью. Файл — один: голосовое, видео или фото, адрес только из нашего бакета.
 */
export const InboxSendInput = z.object({
  text: z.string().trim().max(4000).default(''),
  media: z.array(OutgoingMedia).max(1).optional(),
  account_id,
}).refine((m) => m.text || m.media?.length, { message: 'text or media is required', path: ['text'] })
  .refine((m) => !m.media?.length || m.text.length <= CAPTION_MAX, { message: `caption is longer than ${CAPTION_MAX}`, path: ['text'] });
export type InboxSendInput = z.input<typeof InboxSendInput>;

/** Новый текст черновика агента: сообщение остаётся черновиком и ждёт «Отправить». */
export const DraftUpdateInput = z.object({ text: z.string().trim().min(1).max(4000) });
export type DraftUpdateInput = z.infer<typeof DraftUpdateInput>;

/** `is_hidden: true` — скрыть диалог и снять «ждёт вас», `false` — вернуть в список. */
export const ConversationUpdateInput = z.object({ mode: z.enum(['agent', 'human']).optional(), attention: z.null().optional(), is_hidden: z.boolean().optional() });
export type ConversationUpdateInput = z.infer<typeof ConversationUpdateInput>;
