// Профиль организатора: что он сам пишет о себе в Telegram и в своём канале, и сводка ИИ по этому тексту.
import telegram from 'telegram';

/**
 * Канал из текста «о себе»: первая ссылка t.me/… или @…, кроме самого контакта, ботов, почты и приглашений.
 * ponytail: @name в «о себе» может оказаться ником в Instagram, а в Telegram под ним — чужой канал.
 * Если такие сводки появятся — брать только личный канал профиля и ссылки t.me/.
 */
export function channelFromBio(bio, username) {
  for (const [, name] of (bio ?? '').matchAll(/(?:t\.me\/|@)(\w{4,32})\b(?!\.\w)/gi)) {
    if (name.toLowerCase() !== username && !/^joinchat$|bot$/i.test(name)) return name;
  }
  return null;
}

/**
 * Telegram-контакт события из источника `channel`. Сам канал — не контакт: ИИ иногда подставляет его, когда в посте
 * контакта нет. В канале организатора (`host` — его username) пишут «пишите в личку» без ника: тогда контакт — он сам.
 * Если организатор и есть этот канал (площадка), подставлять нечего: записаться в канал нельзя.
 * Контакт, который ИИ взял у автора публикации, а не из текста, в источнике с организатором тоже уступает организатору.
 */
export function contactFor(event, channel, host, announcement = null) {
  const bare = (u) => u.replace(/^@/, '').toLowerCase();
  const isChannel = (u) => bare(u) === channel.toLowerCase();
  // В группе организатора (`announcement` — публикация) автор — участник или ведущий, который выложил расписание. ИИ
  // берёт его контактом, когда в тексте контакта нет; но записывает организатор группы, и событие должно быть его.
  const author = announcement?.author_username && bare(announcement.author_username);
  const byAuthor = author && event.telegram_username && bare(event.telegram_username) === author
    && !new RegExp(`(@|t\\.me/)${author}\\b`, 'i').test(announcement.text ?? '');
  if (byAuthor && host && !isChannel(host)) return host;
  if (event.telegram_username && !isChannel(event.telegram_username)) return event.telegram_username;
  return !event.whatsapp_phone && host && !isChannel(host) ? host : null;
}

// FLOOD_WAIT пробрасываем — повторим на следующем проходе. Остальное (нет такого username, это канал, а не человек)
// считаем ответом «не человек».
const orNull = (e) => { if (e.seconds) throw e; return null; };

async function fetchChannel(client, username) {
  const entity = await client.getEntity(username);
  if (entity.className !== 'Channel' || !entity.broadcast) return null; // группа или человек — не канал
  const { fullChat } = await client.invoke(new telegram.Api.channels.GetFullChannel({ channel: entity }));
  const posts = await client.getMessages(entity, { limit: 30 });
  const handle = entity.username.toLowerCase();
  return {
    id: String(entity.id), username: handle, title: entity.title, about: fullChat.about,
    posts: posts.map((m) => m.message?.slice(0, 1000)).filter(Boolean),
    // Те же публикации с адресом, датой и «откуда переслано» — для разбора канала в предложения страницы (ADR-0016).
    items: posts.flatMap((m) => toChannelPost(handle, m) ?? []),
  };
}

/**
 * Публикация канала для разбора в предложения страницы: { url, date, text, forwarded_from } или null, если текста нет.
 * `forwarded_from` — название канала, откуда публикация переслана: по нему видно, что о мастере написал кто-то другой.
 * Пересланное от человека (не из канала) источником не считаем: такой отзыв нечем подтвердить.
 */
export function toChannelPost(username, m) {
  if (!m.message) return null;
  return {
    url: `https://t.me/${username}/${m.id}`,
    date: new Date(m.date * 1000).toISOString().slice(0, 10),
    text: m.message.slice(0, 1500),
    forwarded_from: m.fwdFrom ? m.forward?.chat?.title ?? null : null,
  };
}

export const HOST_PHOTOS = 6; // сколько последних фото канала храним у организатора; столько же показывает API
// Длинная сторона превью. У Telegram готовые размеры — 320 (m), 800 (x), 1280 (y). Фото открывают на весь экран,
// 320 там мылится; 800 — как у фото анонсов (ADR-0006), 50–150 КБ.
const PHOTO_SIDE = 800;
const PHOTO_MAX_BYTES = 500_000;

/**
 * Какое готовое превью Telegram скачать: самое маленькое с длинной стороной от `side`, иначе самое большое.
 * Сами картинки не сжимаем — Telegram уже хранит уменьшенные JPEG, поэтому библиотека для сжатия не нужна.
 */
export function pickThumb(sizes, side = PHOTO_SIDE) {
  const sized = (sizes ?? []).filter((s) => s.w && s.h).sort((a, b) => Math.max(a.w, a.h) - Math.max(b.w, b.h));
  return (sized.find((s) => Math.max(s.w, s.h) >= side) ?? sized.at(-1))?.type ?? null;
}

/**
 * Фото сообщества: картинки из последних 30 публикаций канала, не больше HOST_PHOTOS.
 * `known` — источники уже сохранённых фото: их не качаем заново.
 * { sources — что сейчас в канале, новые сверху; added — скачанные превью } или null, если канал недоступен.
 */
export async function fetchChannelPhotos(client, channel, known = []) {
  if (!client.connected) await client.connect();
  const posts = await client.getMessages(channel, { limit: 30 }).catch(orNull);
  if (!posts) return null;
  // Только фото самой публикации: картинка из предпросмотра ссылки — не фото сообщества.
  const shots = posts
    .filter((m) => m.media?.className === 'MessageMediaPhoto' && pickThumb(m.media.photo?.sizes))
    .slice(0, HOST_PHOTOS)
    .map((m) => ({ source: `telegram:${channel}/${m.id}`, m }));
  const added = [];
  for (const { source, m } of shots.filter((s) => !known.includes(s.source))) {
    const data = await client.downloadMedia(m, { thumb: pickThumb(m.media.photo.sizes) }).catch(orNull);
    const isJpeg = Buffer.isBuffer(data) && data[0] === 0xff && data[1] === 0xd8;
    if (isJpeg && data.length <= PHOTO_MAX_BYTES) added.push({ source, data });
  }
  return { sources: shots.map((s) => s.source), added };
}

/**
 * Обновлённый список фото сообщества `[{ source, url }]`, новые сверху, или null, если канал недоступен.
 * Новые превью заливаются в бакет (ADR-0006): ключ — канал/публикация, повторная заливка перезаписывает тот же файл.
 * ponytail: файлы фото, выпавших из последних HOST_PHOTOS, в бакете остаются — по шесть небольших на организатора.
 * Станет заметно — удалять их тут же, по тому же ключу.
 */
export async function syncHostPhotos(client, bucket, channel, known) {
  const latest = await fetchChannelPhotos(client, channel, known.map((p) => p.source));
  if (!latest) return null;
  const urls = new Map(known.map((p) => [p.source, p.url]));
  for (const { source, data } of latest.added) {
    urls.set(source, await bucket.put(`hosts/${source.replace(':', '/')}.jpg`, data, 'image/jpeg'));
  }
  return latest.sources.filter((source) => urls.has(source)).map((source) => ({ source, url: urls.get(source) }));
}

/** { telegram_id, name, bio, channel: { username, title, about, posts, items } | null } или null, если под username не человек и не канал. */
export async function fetchProfile(client, username) {
  if (!client.connected) await client.connect();
  const full = await client.invoke(new telegram.Api.users.GetFullUser({ id: username })).catch(orNull);
  const user = full?.users[0];
  if (user?.bot) return null;
  if (!user) {
    // Контактом указан канал площадки: организатор — сама площадка, профиль пишем по её каналу.
    const channel = await fetchChannel(client, username).catch(orNull);
    // У каналов и людей в Telegram разные нумерации: каналу даём id вида -100…, чтобы он не совпал с человеком.
    return channel && { telegram_id: Number(`-100${channel.id}`), name: channel.title, bio: channel.about || null, channel };
  }
  const bio = full.fullUser.about ?? null;
  // Личный канал, закреплённый в профиле, надёжнее ссылки из текста.
  const personal = full.chats.find((c) => String(c.id) === String(full.fullUser.personalChannelId))?.username;
  const channelName = personal ?? channelFromBio(bio, username);
  return {
    telegram_id: Number(user.id), // по нему профиль привяжется к пользователю, когда человек войдёт в Ясвами
    name: [user.firstName, user.lastName].filter(Boolean).join(' ') || username,
    bio,
    channel: channelName ? await fetchChannel(client, channelName).catch(orNull) : null,
  };
}
