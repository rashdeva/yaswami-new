// Уведомления бота: момент → шаблон → сообщение с кнопками (или виджет, settings.botWidgets). Новый момент — это новая запись в `templates`; отправка (`notify`)
// про моменты ничего не знает.
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { CollectedEventItem, Event, Notification, Practice, User } from '@yaswami/core';
import { ADDRESS_MAX, collectedPath, collectedWhen, instagramOf, NAME_MAX, peopleCount, TOPIC_GUIDES } from '@yaswami/core';
import { botChatIdOf } from './auth.ts';
import type { Db } from './db/client.ts';
import { users } from './db/schema.ts';
import { settings } from './settings.ts';
import { bot } from './telegram.ts';

/** То, что показывает виджет и повторяет подпись для клиентов без виджетов. */
export interface Card {
  emoji: string;
  colors: [string, string]; // градиент шапки
  label: string;
  title: string;
  rows: [icon: string, text: string][];
  buttons: { text: string; url: string }[]; // ссылки, по одной в ряд
  actions?: { text: string; callback_data: string }[]; // кнопки-ответы над ссылками, по пять в ряд; нажатие приходит боту
}

// По символам, а не по UTF-16: не режем эмодзи пополам.
const cut = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join('') + '…');
const GUEST_NAME_MAX = 32;
const GUEST_NAME_SHORT = 16; // в сводке из нескольких имён
const WRITE_BUTTONS_MAX = 3;

/** Ссылка на событие: мини-приложение в Telegram, а пока имя бота неизвестно — сайт. */
export const eventUrl = (id: string) =>
  bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=${id}` : `${settings.publicUrl}/?startapp=${id}`;

/** Страница организатора: мини-приложение (startapp=h_<id без дефисов>, как hostLink в apps/web), а пока имя бота неизвестно — сайт. */
export const hostUrl = (id: string) =>
  bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=h_${id.replaceAll('-', '')}` : `${settings.publicUrl}/hosts/${id}`;

/** Экран «Поиск людей» в мини-приложении (startapp=people), а пока имя бота неизвестно — сайт. */
export const peopleUrl = () => (bot.username ? `https://t.me/${bot.username}/${bot.appName}?startapp=people` : `${settings.publicUrl}/people`);

/** «пт, 14 ноября, 19:00» по часовому поясу события; без времени, если оно не указано (00:00). */
export function when(event: Pick<Event, 'start_at' | 'timezone'>): string {
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ru', { timeZone: event.timezone, ...options }).format(event.start_at);
  const time = part({ hour: '2-digit', minute: '2-digit' });
  return part({ weekday: 'short', day: 'numeric', month: 'long' }) + (time === '00:00' ? '' : `, ${time}`);
}
/** Ссылка на событие каталога: оно же в мини-приложении (startapp=c_<id>), а если id Telegram не примет — сайт. */
export const collectedUrl = (id: string) =>
  bot.username && /^[\w-]{1,60}$/.test(id) ? `https://t.me/${bot.username}/${bot.appName}?startapp=c_${id}` : settings.publicUrl + collectedPath(id);

const eventRows = (event: Event): Card['rows'] => [
  ['🗓', when(event)],
  ...(event.geo_address_json ? [['📍', event.geo_address_json.address] as [string, string]] : []),
];
const open = (event: Event) => ({ text: 'Открыть событие', url: eventUrl(event.id) });

const starsOf = (rating: number) => '★'.repeat(rating) + '☆'.repeat(5 - rating);
const COMMENT_SHOWN = 60;
const FRESH_SHOWN = 3;
const DIGEST_SHOWN = 3;
const DIGEST_TITLE = 40;
/** Лента: мини-приложение в Telegram, а пока имя бота неизвестно — сайт. */
const feedUrl = () => (bot.username ? `https://t.me/${bot.username}/${bot.appName}` : settings.publicUrl);

/** Вопрос об услуге: что за услуга и чья. */
type PracticeAsk = { practice: Pick<Practice, 'id' | 'title'>; host: { name: string; feedback_bonus: string | null } };

export const templates = {
  /** Гостю после события: как прошло? Оценка — кнопками под сообщением, текст — ответом на следующее сообщение бота. */
  feedback_request: (p: { event: Event } | PracticeAsk): Card => 'practice' in p ? {
    // Через сутки после «Записаться» на услугу: был ли визит, мы не знаем, поэтому «не дошёл» — тоже ответ.
    emoji: '💬', colors: ['#db2777', '#7c3aed'], label: 'Как всё прошло?', title: cut(p.practice.title, NAME_MAX),
    rows: [['👤', cut(p.host.name, GUEST_NAME_MAX)], ['⭐', 'Оцените, если были, — это займёт секунду'], ...(p.host.feedback_bonus ? [['🎁', `За отзыв: ${p.host.feedback_bonus}`] as [string, string]] : [])],
    buttons: [],
    actions: [...[1, 2, 3, 4, 5].map((n) => ({ text: `${n} ⭐`, callback_data: `pfb:${p.practice.id}:${n}` })), { text: 'Не дошёл', callback_data: `pfb:${p.practice.id}:0` }],
  } : {
    emoji: '💬', colors: ['#db2777', '#7c3aed'], label: 'Как всё прошло?', title: p.event.name,
    rows: [['🗓', when(p.event)], ['⭐', 'Оцените событие — это займёт секунду']],
    buttons: [],
    actions: [1, 2, 3, 4, 5].map((n) => ({ text: `${n} ⭐`, callback_data: `fb:${p.event.id}:${n}` })),
  },
  /** Организатору: сводка отзывов. `fresh` — новые с прошлой сводки, `count` и `average` — по всем отзывам события. */
  feedback_received: (
    { count, average, fresh, ...of }: ({ event: Event } | { host: { id: string } }) & { count: number; average: number; fresh: { first_name: string; rating: number; comment: string | null }[] },
  ): Card => ({
    emoji: '⭐', colors: ['#db2777', '#7c3aed'], label: fresh.length > 1 ? 'Новые отзывы' : 'Новый отзыв', title: 'event' in of ? of.event.name : 'Ваши услуги',
    rows: [
      ['⭐', `${average.toFixed(1).replace('.', ',')} из 5 · оценок: ${count}`],
      ...fresh.slice(0, FRESH_SHOWN).map((f): [string, string] =>
        ['💬', `${cut(f.first_name, GUEST_NAME_SHORT)}: ${starsOf(f.rating)}${f.comment ? ` ${cut(f.comment, COMMENT_SHOWN)}` : ''}`]),
      ...(fresh.length > FRESH_SHOWN ? [['…', `и ещё ${fresh.length - FRESH_SHOWN}${'event' in of ? ' — все отзывы на странице события' : ''}`] as [string, string]] : []),
    ],
    buttons: ['event' in of ? open(of.event) : { text: 'Открыть мою страницу', url: hostUrl(of.host.id) }],
  }),
  /** Организатору: событие создано из его сообщения боту. */
  event_created: ({ event }: { event: Event }): Card => ({
    emoji: '✨', colors: ['#16a34a', '#0d9488'], label: 'Событие создано и подтверждено', title: event.name,
    rows: eventRows(event), buttons: [open(event)],
  }),
  /** Приславшему чужой анонс: событие принято как собранное и ждёт одобрения в админке; на витрине появится после него. */
  event_collected: ({ item }: { item: CollectedEventItem }): Card => {
    const where = [item.place, item.address].filter(Boolean).join(', ');
    return {
      emoji: '📌', colors: ['#2563eb', '#0891b2'], label: 'Отправлено на проверку', title: cut(item.title, NAME_MAX),
      rows: [['🗓', collectedWhen(item.starts_at)], ...(where ? [['📍', cut(where, ADDRESS_MAX)] as [string, string]] : []), ['⏳', 'Появится на витрине после проверки']],
      buttons: [{ text: 'Открыть на сайте', url: settings.publicUrl + collectedPath(item.id) }],
    };
  },
  /** Организатору: сводка — кто записался с прошлого уведомления. `going` — сколько мест уже занято. */
  guest_registered: ({ event, guests, going }: { event: Event; guests: Pick<User, 'first_name' | 'username'>[]; going: number }): Card => {
    const names = guests.map((g) => cut(g.first_name, guests.length > 1 ? GUEST_NAME_SHORT : GUEST_NAME_MAX));
    const who = names.length > 2 ? `${names[0]}, ${names[1]} и ещё ${names.length - 2}` : names.join(' и ');
    return {
      emoji: '🙌', colors: ['#f59e0b', '#ea580c'], label: names.length > 1 ? 'Новые записи' : 'Новая запись',
      title: `${who} ${names.length > 1 ? 'придут' : 'придёт'}`,
      rows: [['🎟', event.name], ['🗓', when(event)], ['👥', `Записано: ${going}${event.max_capacity ? ` из ${event.max_capacity}` : ''}`]],
      // Без username написать человеку по ссылке нельзя: tg://user?id=… Telegram отклоняет, если закрыта приватность.
      buttons: [
        ...guests.flatMap((g, i) => (g.username ? [{ text: `Написать: ${names[i]}`, url: `https://t.me/${g.username}` }] : [])).slice(0, WRITE_BUTTONS_MAX),
        open(event),
      ],
    };
  },
  /** Подписчику тем: новые события ленты по его Topic с прошлой сводки (subscriptions.ts). Темы меняются в ленте. */
  topic_digest: ({ items }: { items: Pick<CollectedEventItem, 'id' | 'title' | 'starts_at' | 'topic'>[] }): Card => ({
    emoji: '🔔', colors: ['#0891b2', '#6366f1'], label: 'Новое по вашим темам',
    title: items.length === 1 ? cut(items[0]!.title, NAME_MAX) : `Новых событий: ${items.length}`,
    rows: [
      ...items.slice(0, DIGEST_SHOWN).map((e): [string, string] =>
        [TOPIC_GUIDES[e.topic ?? '']?.emoji ?? '✨', `${cut(e.title, DIGEST_TITLE)} · ${collectedWhen(e.starts_at)}`]),
      ...(items.length > DIGEST_SHOWN ? [['…', `и ещё ${items.length - DIGEST_SHOWN} — в ленте`] as [string, string]] : []),
    ],
    buttons: [
      ...items.slice(0, DIGEST_SHOWN).map((e) => ({ text: cut(e.title, DIGEST_TITLE), url: collectedUrl(e.id) })),
      { text: 'Все события и мои темы', url: feedUrl() },
    ],
  }),
  /** Предложившему источник (sources_add): команда одобрила, сборщик начнёт его читать. Не выключается в профиле: ответ на его просьбу. */
  source_approved: ({ channel }: { channel: string }): Card => {
    const instagram = instagramOf(channel);
    return {
      emoji: '📡', colors: ['#16a34a', '#0891b2'], label: 'Источник добавлен', title: instagram ? `Instagram ${instagram}` : `@${channel}`,
      rows: [['🙏', 'Спасибо! Теперь читаем его анонсы'], ['⏳', 'События из него появятся в афише после проверки']],
      buttons: [{ text: 'Все события', url: feedUrl() }],
    };
  },
  /** Организатору: разовый поиск людей закончен. Первые сообщения — чтобы было видно, кого нашли, ещё в чате. */
  people_found: ({ query, count, texts }: { query: string; count: number; texts: string[] }): Card => ({
    emoji: '🔎', colors: ['#f97316', '#db2777'], label: count ? `Нашли ${peopleCount(count)}` : 'Поиск закончен', title: `«${cut(query, 60)}»`,
    rows: count
      ? texts.slice(0, FRESH_SHOWN).map((t): [string, string] => ['💬', cut(t, COMMENT_SHOWN)])
      : [['🤷', 'За две недели в чатах города об этом никто не спрашивал']],
    buttons: [{ text: count ? 'Посмотреть и написать' : 'Открыть поиск', url: peopleUrl() }],
  }),
  /** Гостю: запись принята. */
  rsvp_confirmed: ({ event }: { event: Event }): Card => ({
    emoji: '✅', colors: ['#6366f1', '#a855f7'], label: 'Вы записаны', title: event.name,
    rows: eventRows(event), buttons: [open(event)],
  }),
};
export type Moment = keyof typeof templates;
export type MomentPayload<K extends Moment> = Parameters<(typeof templates)[K]>[0];

// Код виджета один на все шаблоны и не меняется; меняется состояние. Лимит Telegram — 4096 байт после zlib (тест).
export const widgetHtml = readFileSync(new URL('./widgets/card.html', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

const rowsOf = <T>(items: T[], n: number): T[][] => Array.from({ length: Math.ceil(items.length / n) }, (_, i) => items.slice(i * n, i * n + n));

/** Параметры sendWidget для карточки. `public_data` — состояние виджета, не длиннее 1024 байт (тест). */
export function toWidget(card: Card) {
  return {
    html: widgetHtml,
    // Подпись обязательна: её видят клиенты, которые не умеют виджеты, и уведомление на заблокированном экране.
    caption: [`${card.emoji} ${card.label}: ${card.title}`, ...card.rows.map((r) => r.join(' '))].join('\n'),
    public_data: JSON.stringify({ e: card.emoji, c: card.colors, l: card.label, t: card.title, m: card.rows }),
    reply_markup: { inline_keyboard: [...rowsOf(card.actions ?? [], 5), ...card.buttons.map((b) => [b])] },
  };
}

/**
 * Отправляет уведомление пользователю в Telegram. Без Telegram (вошёл через Apple или Google), заблокировал бота, забанен или выключил
 * это уведомление в профиле (`muted_notifications`) — молча ничего.
 * Никогда не бросает: недоставленное уведомление не должно ломать действие, которое его вызвало.
 */
export async function notify<K extends Moment & Notification>(db: Db, userId: number, moment: K, payload: MomentPayload<K>): Promise<void> {
  try {
    const [user] = await db.select({ muted: users.muted_notifications }).from(users).where(eq(users.id, userId));
    if (user?.muted.includes(moment)) return;
    const chatId = await botChatIdOf(db, userId); // users.id — не Telegram id (ADR-0008); заблокировал бота или забанен — null
    if (chatId !== null) await sendCard(chatId, moment, payload);
  } catch (e) {
    console.error(`notify ${moment} → user ${userId}:`, e);
  }
}

/**
 * Карточка в чат Telegram: обычное сообщение с кнопками, а с включёнными виджетами (settings.botWidgets) — виджет, при
 * отказе — то же сообщение. Не бросает.
 */
export async function sendCard<K extends Moment>(chatId: number, moment: K, payload: MomentPayload<K>): Promise<void> {
  try {
    const { caption, reply_markup, ...widget } = toWidget((templates[moment] as (p: MomentPayload<K>) => Card)(payload));
    if (!settings.botWidgets) {
      const sent = await bot.send('sendMessage', { chat_id: chatId, text: caption, reply_markup });
      if (!sent.ok) console.error(`notify ${moment} → ${chatId}: ${sent.description}`);
      return;
    }
    let sent = await bot.send('sendWidget', { chat_id: chatId, caption, reply_markup, ...widget });
    // Виджет не прошёл (метод недоступен, старый сервер) — то же самое обычным сообщением с кнопками.
    // 403 (человек не открывал или заблокировал бота) и 429 (лимит) вторым сообщением не лечатся.
    if (!sent.ok && sent.error_code !== 403 && sent.error_code !== 429) sent = await bot.send('sendMessage', { chat_id: chatId, text: caption, reply_markup });
    if (!sent.ok) console.error(`notify ${moment} → ${chatId}: ${sent.description}`);
  } catch (e) {
    console.error(`notify ${moment} → ${chatId}:`, e);
  }
}
