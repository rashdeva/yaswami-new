// Хранилище сборщика в Postgres. Таблицы описаны в apps/api/src/db/schema.ts и создаются миграциями API; здесь — только
// запросы. Типы их не проверяют, поэтому каждый запрос прогоняет на настоящей базе apps/api/src/collector-store.test.ts:
// переименовал колонку — упадёт тест, а не сборщик в проде. Новый запрос добавляй и туда.
import postgres from 'postgres';
import { collectedSlug, externalEventColumns, extractedOf, productTitleKey } from '@yaswami/core';

/**
 * Событие из анонса живёт строкой `events` с `platform = 'external'` (ADR-0014): колонки названы как в Luma
 * (name, start_at…). Сборщик и ИИ говорят формой анонса (title, starts_at со сдвигом города) — перевод туда и обратно
 * делают externalEventColumns и extractedOf из ядра, те же, что в API.
 */
const EVENT_COLUMNS = `e.name, e.description, e.start_at, e.end_at, e.timezone, e.time_tbd, e.place, e.geo_address_json, e.display_price, e.tags, e.url,
  e.telegram_username, e.whatsapp_phone, e.instagram_username, e.topic, e.what_happens, e.for_whom, e.beginner_friendly, e.takeaway`;
/** Строка события → то, что ждёт сборщик: поля анонса в `event`, остальное как есть. */
const withEvent = ({ name, description, start_at, end_at, timezone, time_tbd, place, geo_address_json, display_price, tags, url, telegram_username,
  whatsapp_phone, instagram_username, topic, what_happens, for_whom, beginner_friendly, takeaway, ...rest }) => ({
  ...rest, timezone,
  event: extractedOf({ name, description, start_at, end_at, timezone, time_tbd, place, geo_address_json, display_price, tags, url, telegram_username,
    whatsapp_phone, instagram_username, topic, what_happens, for_whom, beginner_friendly, takeaway }),
});

/**
 * Организатор уже входил в сервис — привязать профиль к его пользователю. Пользователя ищем по способу входа telegram:
 * users.id — не Telegram id (ADR-0008).
 */
const linkUser = (tx, telegramId) => tx`
  update hosts set user_id = i.user_id from user_identities i
  where i.provider = 'telegram' and i.subject = ${String(telegramId)} and hosts.telegram_id = ${telegramId}`;

/**
 * События с контактом этого Host, ещё без страницы, — к нему: дальше они держатся за него по id (ADR-0016).
 */
const attachEvents = (tx, telegramId) => tx`
  update events e set host_id = h.id from hosts h
  where h.telegram_id = ${telegramId} and e.host_id is null and lower(e.telegram_username) = h.username`;

export function createStore(url) {
  const sql = postgres(url, { onnotice: () => {} });
  /** Колонки события из формы анонса — для insert и update; jsonb отдаём как json, а не строкой. */
  const columns = (event) => {
    const c = externalEventColumns(event);
    return { ...c, tags: sql.json(c.tags), what_happens: sql.json(c.what_happens), geo_address_json: c.geo_address_json && sql.json(c.geo_address_json) };
  };
  /**
   * Событие, которое организатор завёл сам, на то же время с тем же контактом, что у события `alias` (собранного).
   * То же правило в API — rejectCollectedCopies.
   */
  const ownEvent = (alias) => {
    const c = sql.unsafe(alias);
    return sql`select 1 from events own where own.user_id is not null and own.status = 'published' and own.visibility = 'public'
      and own.start_at = ${c}.start_at and lower(own.telegram_username) = lower(${c}.telegram_username)`;
  };
  return {
    /**
     * Источники из CHANNELS (LEAD_CHATS — с `kind` leads): добавляем те, которых ещё нет, в первый город.
     * Выключенный, перенесённый в другой город или сменивший вид в админке так и остаётся.
     */
    addSources: async (channels, kind = 'announcements') => {
      if (!channels.length) return [];
      await sql`insert into sources ${sql(channels.map((channel) => ({ channel, kind })))} on conflict do nothing`;
      // Уже были с другим видом: сборщик их не переделывает (вид правит команда), но о расхождении скажет.
      return sql`select channel, kind from sources where lower(channel) in ${sql(channels.map((c) => c.toLowerCase()))} and kind <> ${kind}`;
    },
    /** Что уже известно (find-sources): username источника → «есть» или «выключен», username организатора → «организатор». */
    knownChannels: async () => {
      const known = new Map();
      for (const s of await sql`select channel, enabled from sources`) known.set(s.channel.toLowerCase(), s.enabled ? 'есть' : 'выключен');
      for (const h of await sql`select lower(username) u from hosts where username is not null`) if (!known.has(h.u)) known.set(h.u, 'организатор');
      return known;
    },
    /**
     * Поиск источников (source_searches): городу без поиска за `days` дней — новому или давно не искавшему — ставим
     * поиск в очередь. Ищем по названию и другим написаниям города на этот момент.
     */
    queueSourceSearches: (days) => sql`
      insert into source_searches (city_id, names)
      select c.id, jsonb_build_array(c.name) || c.aliases from cities c
      where c.launch_status = 'launched' and not exists (select 1 from source_searches s where s.city_id = c.id and s.created_at > now() - make_interval(days => ${days}))`,
    /** Взять следующий поиск из очереди; null — очередь пуста. */
    takeSourceSearch: async () => (await sql`
      update source_searches set status = 'running'
      where id = (select s.id from source_searches s join cities c on c.id = s.city_id
        where s.status = 'queued' and c.launch_status = 'launched' order by s.created_at limit 1)
      returning id, city_id, names`)[0] ?? null,
    /** Поиск, оборванный перезапуском сборщика, — снова в очередь. */
    requeueSourceSearches: () => sql`update source_searches set status = 'queued' where status = 'running'`,
    finishSourceSearch: (id, { results = [], error = null }) => sql`
      update source_searches set status = ${error ? 'failed' : 'done'}, error = ${error}, results = ${sql.json(results)}, finished_at = now()
      where id = ${id}`,
    /** Найденные поиском каналы — в источники города; уже известный канал не трогаем. Возвращает добавленные. */
    addFoundSources: async (city_id, channels) => channels.length ? (await sql`
      insert into sources ${sql(channels.map((channel) => ({ channel, city_id, kind: 'announcements' })))}
      on conflict do nothing returning channel`).map((r) => r.channel) : [],
    /** Каналы и группы, которые аккаунт `account` уже нашёл по username (tg_peers): [{ username, peer_id, access_hash }]. */
    peers: (account) => sql`select username, peer_id, access_hash from tg_peers where account = ${account}`,
    /**
     * Найденные каналы аккаунта. Порциями по 1000: сессия юзербота знает тысячи чатов, а у одной вставки предел — 65 534
     * параметра (MAX_PARAMETERS_EXCEEDED). Повтор username в одной порции тоже роняет её: оставляем последний.
     */
    savePeers: async (account, peers) => {
      const rows = [...new Map(peers.map((p) => [p.username.toLowerCase(), { ...p, account, username: p.username.toLowerCase() }])).values()];
      for (let i = 0; i < rows.length; i += 1000) await sql`
        insert into tg_peers ${sql(rows.slice(i, i + 1000))}
        on conflict (account, username) do update set peer_id = excluded.peer_id, access_hash = excluded.access_hash, updated_at = now()`;
    },
    /**
     * Разбор публикации источника ИИ: нашёл события — счёт пустых разборов заново, нет — плюс один. Набралось `max`
     * пустых подряд — источник выключается с причиной (каждый разбор — запрос к ИИ из общей квоты). `max` 0 — не
     * выключать. Возвращает true, если источник выключен этим разбором.
     */
    countParse: async (channel, found, max) => (await sql`
      update sources set
        empty_parses = case when ${found} then 0 else empty_parses + 1 end,
        enabled = enabled and not (${max} > 0 and not ${found} and empty_parses + 1 >= ${max}),
        disabled_reason = case when ${max} > 0 and not ${found} and empty_parses + 1 >= ${max}
          then ${`${max} разборов подряд без событий`} else disabled_reason end
      where lower(channel) = lower(${channel}) and enabled
      returning enabled`)[0]?.enabled === false,
    /** Источник, которого больше нет в Telegram, — выключить с причиной; команда видит её в «Источниках» и может включить. */
    disableSource: (channel, reason) => sql`
      update sources set enabled = false, disabled_reason = ${reason} where lower(channel) = lower(${channel}) and enabled`,
    /** Каналы организаторов, которых ещё нет в источниках, — не больше `limit` за раз; возвращает добавленные. */
    adoptHostChannels: async (limit) => (await sql`
      insert into sources (channel, host_id, city_id)
      select channel, id, city_id from hosts h
      where channel is not null and h.city_id in (select id from cities where launch_status = 'launched') and not exists (select 1 from sources s where lower(s.channel) = lower(h.channel))
      order by created_at limit ${limit}
      on conflict do nothing
      returning channel`).map((r) => r.channel),
    /** Instagram организаторов (hosts.instagram_handle), которого ещё нет в источниках, — не больше `limit` за раз; возвращает добавленные. */
    adoptHostInstagram: async (limit) => (await sql`
      insert into sources (channel, host_id, city_id)
      select 'instagram:' || instagram_handle, id, city_id from hosts h
      where instagram_handle is not null and status <> 'rejected'
        and h.city_id in (select id from cities where launch_status = 'launched') and not exists (select 1 from sources s where lower(s.channel) = 'instagram:' || lower(h.instagram_handle))
      order by created_at limit ${limit}
      on conflict do nothing
      returning channel`).map((r) => r.channel),
    /** Включённые темы в порядке фильтров — как `GET /topics`: ими сборщик заменяет реестр ядра каждый проход. */
    topics: () => sql`
      select name, slug, emoji, color, what, why, first, not_for from topics where enabled order by position, created_at`,
    /**
     * Кандидаты в темы за 90 дней, кроме меток существующих тем (в том числе выключенных): метка событий без темы
     * («другое», `inside` = null) от `minEvents` событий у `minHosts` организаторов и метка внутри существующей темы
     * (`inside`) — от `splitEvents` у `splitHosts`. Тот же запрос — в API (admin/topics.ts).
     */
    topicCandidates: ({ minEvents, minHosts, splitEvents, splitHosts }) => sql`
      with recent as (
        select name, tags, created_at, topic, coalesce(telegram_username, channel) as host
        from events where showcase_status is not null and topic is not null and created_at > now() - interval '90 days'
      ), totals as (select topic, count(*)::int as n from recent group by 1)
      select lower(t) as tag, nullif(r.topic, 'другое') as inside, max(totals.n) as inside_events_count,
        count(*)::int as events_count, count(distinct r.host)::int as hosts_count,
        (array_agg(r.name order by r.created_at desc))[1:5] as examples
      from recent r join totals using (topic), jsonb_array_elements_text(r.tags) t
      where lower(t) not in (select name from topics union all select jsonb_array_elements_text(tags) from topics)
      group by 1, r.topic
      having case when r.topic = 'другое'
        then count(*) >= ${minEvents} and count(distinct r.host) >= ${minHosts}
        else count(*) >= ${splitEvents} and count(distinct r.host) >= ${splitHosts} end
      order by 4 desc, 1 limit 20`,
    /**
     * Новая тема от сборщика (origin = collector). События без темы с её метками переходят в неё. Тема, выделенная из
     * широкой (`from`), забирает у той события только с меткой-кандидатом `tag` — метки, которые добавил ИИ, могут
     * оказаться шире темы, — а подписанные на широкую тему получают и новую. false — имя или slug заняты.
     * Иконку нарисует иллюстратор: очередь иконок в API (apps/api/src/topics.ts).
     */
    addTopic: ({ name, slug, emoji, color, what, why, first, not_for, tags }, { from = null, tag = null } = {}) => sql.begin(async (tx) => {
      const added = await tx`
        insert into topics (name, slug, emoji, color, what, why, first, not_for, tags, origin, position)
        values (${name}, ${slug}, ${emoji}, ${color.toLowerCase()}, ${what}, ${why}, ${first}, ${not_for}, ${tx.json(tags)}, 'collector', (select coalesce(max(position), 0) + 1 from topics))
        on conflict do nothing returning name`;
      if (!added.length) return false;
      const move = (topic, withTags) => tx`
        update events set topic = ${name}, updated_at = now()
        where showcase_status is not null and topic = ${topic} and exists (select 1 from jsonb_array_elements_text(tags) t where lower(t) in ${tx(withTags)})`;
      if (tags.length) await move('другое', tags);
      if (from && tag) {
        await move(from, [tag]);
        await tx`update subscriptions set topics = topics || to_jsonb(${name}::text) where topics ? ${from} and not topics ? ${name}`;
      }
      return true;
    }),
    /** Города, первый — старейший: разовые скрипты (find-sources, scout, backfill-leads) берут из них название города. */
    cities: () => sql`select id, name, aliases from cities order by created_at, id`, // и в архиве; порядок — как у listAllCities в API
    /**
     * Включённые источники работающих городов: город в архиве (`launch_status`) сборщик не читает вовсе — ни анонсы,
     * ни чаты, ни Instagram, — и не ищет ему новых каналов. У канала организатора — его username: контакт для анонсов
     * без контакта. Город источника (id, название, часовой пояс) получают события из него; в этом поясе ИИ читает время.
     */
    sources: () => sql`
      select s.channel, h.username as host_username, s.city_id, c.name as city, c.timezone
      from sources s join cities c on c.id = s.city_id left join hosts h on h.id = s.host_id
      where s.enabled and c.launch_status = 'launched' and s.kind = 'announcements' and s.channel not like 'instagram:%' order by s.created_at, s.channel`,
    /**
     * Включённые профили Instagram (instagram:<ник>) — в той же форме, что sources(); читаются через Apify, а не юзерботом.
     * Организатор не указан у источника — берём того, у кого этот Instagram в профиле: его Telegram станет контактом.
     */
    instagramSources: () => sql`
      select s.channel, h.username as host_username, s.city_id, c.name as city, c.timezone
      from sources s join cities c on c.id = s.city_id
      left join lateral (
        select username from hosts
        where id = s.host_id or (s.host_id is null and status <> 'rejected' and 'instagram:' || lower(instagram_handle) = lower(s.channel))
        order by id = s.host_id desc, created_at limit 1
      ) h on true
      where s.enabled and c.launch_status = 'launched' and s.channel like 'instagram:%' order by s.created_at, s.channel`,
    /**
     * Включённые чаты города (`kind` leads, бывший LEAD_CHATS): вопросы, мастера и Находки. Мастера получают город
     * чата (`city_id`, `city` — его название).
     */
    chats: () => sql`
      select s.channel as chat, s.city_id, c.name as city
      from sources s join cities c on c.id = s.city_id
      where s.enabled and c.launch_status = 'launched' and s.kind = 'leads' and s.channel not like 'instagram:%' order by s.created_at`,
    /**
     * Включённые источники товаров работающих городов (`kind` products): каналы мастеров и группы объявлений. Из них не
     * берутся ни анонсы, ни вопросы, ни мастера-услуги. У канала мастера — его Host (`host_id`, username и статус):
     * товары из канала — его; у группы Host нет, мастер — из текста поста. Новый мастер получает город источника.
     */
    productSources: () => sql`
      select s.channel, s.host_id, h.username as host_username, h.status as host_status, s.city_id, c.name as city
      from sources s join cities c on c.id = s.city_id left join hosts h on h.id = s.host_id
      where s.enabled and c.launch_status = 'launched' and s.kind = 'products' and s.channel not like 'instagram:%' order by s.created_at, s.channel`,
    /**
     * Пост с этим текстом уже разбирали (объявление повторяют каждый день): его товарам — дата и ссылка нового поста,
     * если он новее. Возвращает, сколько товаров у этого текста; 0 — пост новый, его разберёт ИИ.
     */
    touchProducts: async ({ text, url, posted_at }) => (await sql`
      with hit as (select id from products where announcement->>'text' = ${text}),
      moved as (
        update products set posted_at = ${posted_at}, announcement = ${sql.json({ url, text })}, updated_at = now()
        where id in (select id from hit) and posted_at < ${posted_at} returning id)
      select count(*)::int as n from hit`)[0].n,
    /** Мастер по username (без @, в нижнем регистре): { id, status } или undefined. Найденный в Telegram — раньше заготовки команды. */
    hostByUsername: async (username) => (await sql`
      select id, status from hosts where username = ${username} order by telegram_id is null, created_at limit 1`)[0],
    /**
     * Мастер, найденный по товару, — новый Host (status pending): как мастер из самопредставления (saveOffer). Уже есть
     * под этим Telegram id — только новый username. Возвращает { id, status }.
     */
    saveMaker: (host) => sql.begin(async (tx) => {
      const [row] = await tx`
        insert into hosts ${tx(host)} on conflict (telegram_id) do update set username = excluded.username
        returning id, status`;
      await linkUser(tx, host.telegram_id);
      await attachEvents(tx, host.telegram_id);
      return row;
    }),
    /**
     * Товары одного поста мастера `host_id`. Новый — строкой со статусом pending. Повтор (тот же `title_key` у того же
     * мастера) строку не добавляет: из поста новее обновляет цену, вес, описание, фото, пост и `posted_at`; чего в новом
     * посте нет, остаётся прежним. Название, категорию и решение команды (`status`) повтор не меняет.
     * Возвращает записанные строки: [{ id, created }].
     */
    saveProducts: (host_id, products, { announcement, posted_at, photo_url }) => sql.begin(async (tx) => {
      const saved = [];
      for (const { title, description, price, unit, category } of products) {
        saved.push(...await tx`
          insert into products ${tx({ host_id, title, description, price, unit, category, photo_url, posted_at, title_key: productTitleKey(title), announcement: tx.json(announcement) })}
          on conflict (host_id, title_key) do update set
            price = coalesce(excluded.price, products.price), unit = coalesce(excluded.unit, products.unit),
            description = coalesce(excluded.description, products.description), photo_url = coalesce(excluded.photo_url, products.photo_url),
            announcement = excluded.announcement, posted_at = excluded.posted_at, updated_at = now()
          where products.posted_at <= excluded.posted_at
          returning id, (xmax = 0) as created`);
      }
      return saved;
    }),
    /** Номер последней разобранной публикации по каждому источнику. */
    async cursors() {
      const rows = await sql`select channel, last_number from collector_cursors`;
      return Object.fromEntries(rows.map((r) => [r.channel, r.last_number]));
    },
    /**
     * Отметки каналов организаторов (у источника указан Host) — сбросить: следующий проход перечитает их последние
     * публикации и найдёт расписания постарше MAX_AGE_DAYS (ADR-0015, rewind-hosts.mjs). Возвращает каналы.
     */
    rewindHostSources: async () => (await sql`
      delete from collector_cursors c using sources s
      where lower(s.channel) = lower(c.channel) and s.host_id is not null and s.channel not like 'instagram:%'
      returning c.channel`).map((r) => r.channel),
    saveCursor: (channel, number) => sql`
      insert into collector_cursors (channel, last_number) values (${channel}, ${number})
      on conflict (channel) do update set last_number = excluded.last_number`,
    /**
     * Предстоящие события — с ними склеиваются повторные анонсы. `loaded_at` — версия строки (updated_at текстом, без
     * потери микросекунд): по ней upsert узнаёт, что строку успели поменять, пока шёл проход.
     */
    upcoming: async () => (await sql`
      select e.external_id, e.city_id, e.showcase_status as status, e.updated_at::text as loaded_at, ${sql.unsafe(EVENT_COLUMNS)},
        exists(select 1 from photos p where p.event_id = e.id) as has_cover
      from events e where e.external_id is not null and coalesce(e.end_at, e.start_at) >= now()`).map(withEvent),
    /**
     * Доверенные источники: за 90 дней команда одобрила из них не меньше `min` событий и ни одного не отклонила.
     * Их новые события сборщик пишет сразу одобренными. Одно отклонение — и источник снова идёт через модерацию.
     */
    trustedChannels: async (min) => (await sql`
      select channel from events e where external_id is not null and created_at > now() - interval '90 days'
      group by channel
      having count(*) filter (where showcase_status in ('approved', 'published')) >= ${min}
        -- копия события, которое организатор завёл сам, отклонена не за качество анонса — доверия она не снимает
        and count(*) filter (where showcase_status = 'rejected' and not exists (${ownEvent('e')})) = 0`)
      .map((r) => r.channel),
    /**
     * Новое событие или дополнение уже известного. Публикация и решение модерации остаются от первого анонса.
     * `loaded_at` — версия строки из upcoming(), с которой склеивали: если команда за это время поправила событие или
     * решила его судьбу (updated_at сдвинулся), дополнение не пишем — склейка шла по устаревшим данным.
     * Событие, которое организатор подтвердил как своё (`user_id`), анонс больше не меняет: теперь его ведёт он (ADR-0014).
     * Возвращает новую версию строки или null, если пропустили. Параметр — текстом (`::text`): с типом timestamptz
     * postgres.js провёл бы его через Date и потерял микросекунды, и версии никогда бы не совпали.
     */
    upsert: async ({ external_id, channel, city_id, announcement, event, status = 'pending', loaded_at = null }) => {
      const [row] = await sql`
        insert into events ${sql({
          id: collectedSlug(external_id), external_id, channel, city_id, kind: 'o', status: 'published', platform: 'external', visibility: 'public',
          showcase_status: status, announcement: sql.json(announcement), ...columns(event),
          timezone: sql`(select timezone from cities where id = ${city_id})`,
          // Чья страница — Host по контакту анонса; найденный в Telegram раньше заготовки команды (как hostByUsername).
          host_id: sql`(select id from hosts where username = lower(${event.telegram_username ?? null}) order by telegram_id is null, created_at limit 1)`,
        })}
        on conflict (external_id) do update set
          name = excluded.name, description = excluded.description, start_at = excluded.start_at, end_at = excluded.end_at,
          time_tbd = excluded.time_tbd, place = excluded.place, geo_address_json = excluded.geo_address_json,
          display_price = excluded.display_price, tags = excluded.tags, url = excluded.url,
          telegram_username = excluded.telegram_username, whatsapp_phone = excluded.whatsapp_phone, instagram_username = excluded.instagram_username,
          topic = excluded.topic, what_happens = excluded.what_happens, for_whom = excluded.for_whom,
          beginner_friendly = excluded.beginner_friendly, takeaway = excluded.takeaway, host_id = coalesce(excluded.host_id, events.host_id), updated_at = now()
        where events.user_id is null ${loaded_at ? sql`and events.updated_at = ${loaded_at}::text::timestamptz` : sql``}
        returning updated_at::text as loaded_at`;
      // Организатор уже завёл это событие сам — копия из анонса отклонена: в приоритете его событие. updated_at не
      // трогаем, чтобы версия строки для склейки в этом проходе осталась верной. Обратный порядок — rejectCollectedCopies в API.
      if (row) await sql`
        update events c set showcase_status = 'rejected'
        where c.external_id = ${external_id} and c.user_id is null and c.showcase_status is distinct from 'rejected'
          and exists (${ownEvent('c')})`;
      return row?.loaded_at ?? null;
    },
    /**
     * Контакты предстоящих событий, по которым профиль ещё не собран. Только одобренные командой события: профиль даёт
     * каналу организатора место в источниках, а контакт в непроверенном анонсе мог подставить кто угодно.
     */
    unprofiled: () => sql`
      select telegram_username as username, min(city_id) as city_id from events
      where telegram_username ~ '^\\w{4,32}$' and coalesce(end_at, start_at) >= now()
        and showcase_status in ('approved', 'published')
        and telegram_username not in (select username from hosts where username is not null) -- null в not in обнулил бы весь ответ
      group by telegram_username`,
    /** Организаторы, которых команда добавила по username в админке: заготовки без telegram_id, ждут проверки. */
    requestedHosts: async () => (await sql`
      select username from hosts where telegram_id is null and status = 'pending' order by created_at`).map((r) => r.username),
    /**
     * Под username из заготовки нет ни человека, ни канала: отклоняем её с пояснением — команда увидит это в карточке,
     * а сборщик не будет искать снова. Вернуть в очередь — снова поставить статус pending.
     */
    rejectRequestedHost: (username) => sql`
      update hosts set status = 'rejected', summary = 'Сборщик не нашёл в Telegram ни человека, ни канала с таким username.'
      where username = ${username} and telegram_id is null`,
    /**
     * Профиль организатора. Сменил username — строка та же. Уже входил в Ясвами — профиль сразу привязан к нему.
     * Заготовку команды (username без telegram_id) заполняем на месте: её id уже может стоять у источников. Если этот
     * человек уже есть под другим username, источники заготовки переходят к его строке, а заготовка удаляется.
     */
    saveHost: (host) => sql.begin(async (tx) => {
      const stub = () => tx`username = ${host.username} and telegram_id is null`;
      await tx`update hosts set ${tx(host)} where ${stub()} and not exists (select 1 from hosts where telegram_id = ${host.telegram_id})`;
      await tx`insert into hosts ${tx(host)} on conflict (telegram_id) do update set username = excluded.username`;
      const real = () => tx`(select id from hosts where telegram_id = ${host.telegram_id})`;
      await tx`update sources set host_id = ${real()} where host_id in (select id from hosts where ${stub()})`;
      await tx`update events set host_id = ${real()} where host_id in (select id from hosts where ${stub()})`;
      await tx`delete from hosts where ${stub()}`;
      await linkUser(tx, host.telegram_id);
      await attachEvents(tx, host.telegram_id);
      await tx`update hosts set profiled_at = now() where telegram_id = ${host.telegram_id}`;
    }),
    /**
     * Профили, которые сборщик не смотрел дольше `days` дней (или ни разу: мастера из чатов, offers.mjs), кроме
     * отклонённых. `has_summary` — сводку уже писали: повторно в ИИ не отправляем.
     */
    staleProfiles: (days, limit) => sql`
      select username, telegram_id, summary is not null as has_summary from hosts
      where telegram_id is not null and username is not null and status <> 'rejected' -- без ника в Telegram смотреть нечего
        and (profiled_at is null or profiled_at < now() - make_interval(days => ${days}))
      order by profiled_at nulls first limit ${limit}`,
    /**
     * Свежее из Telegram: «о себе» и канал. Имя и сводку правит команда, поэтому их не трогаем — сводку пишем, только
     * если её нет (стереть в карточке — сборщик напишет заново). Канал не стираем: его могла указать команда.
     */
    refreshHost: ({ telegram_id, bio, channel, summary }) => sql`
      update hosts set bio = ${bio}, channel = coalesce(${channel}, channel), summary = coalesce(summary, ${summary}), profiled_at = now()
      where telegram_id = ${telegram_id}`,
    /** Профиль посмотрели, но обновить нечем (username теперь чужой или пропал): не спрашиваем снова до следующего срока. */
    profileChecked: (telegram_id) => sql`update hosts set profiled_at = now() where telegram_id = ${telegram_id}`,
    /** Уже знаем, что этот человек ведёт (offers.mjs): объявление повторно в ИИ не отправляем. `who` — Telegram id или username. */
    hasPractices: async (who) => (await sql`
      select 1 from practices p join hosts h on h.id = p.host_id
      where ${typeof who === 'number' ? sql`h.telegram_id = ${who}` : sql`h.username = ${who}`} limit 1`).length > 0,
    /**
     * Мастер по своему самопредставлению: сводку из профиля (если уже есть) не трогаем. Practice добавляем, только пока
     * у него нет ни одной: дальше их правит и одобряет команда. Каждая новая ждёт её решения (status по умолчанию — pending).
     */
    saveOffer: ({ practices, ...host }) => sql.begin(async (tx) => {
      const [{ id }] = await tx`
        insert into hosts ${tx(host)}
        on conflict (telegram_id) do update set username = excluded.username, offer_url = excluded.offer_url, summary = coalesce(hosts.summary, excluded.summary)
        returning id`;
      if (practices.length && !(await tx`select 1 from practices where host_id = ${id} limit 1`).length) {
        await tx`insert into practices ${tx(practices.map(({ title, topic, description, price, category, formats, for_kids, price_amount, price_currency }, position) =>
          // Разбора нет (старый извлекатель, тест) — null: услугу разберёт classifyPractices.
          ({ host_id: id, title, topic, description, price, category: category ?? null, formats: formats ?? null, for_kids: for_kids ?? null, price_amount: price_amount ?? null, price_currency: price_currency ?? null, position })))}`;
      }
      await linkUser(tx, host.telegram_id);
      await attachEvents(tx, host.telegram_id);
    }),
    /**
     * Услуги без разбора (`formats` или `category` is null — категории появились позже, ADR-0012), кроме отклонённых:
     * сначала опубликованные, затем ждущие решения, старые первыми.
     * `city` — город мастера: по нему ИИ угадывает валюту, если в цене её нет.
     */
    practicesToClassify: (limit) => sql`
      select p.id, p.title, p.topic, p.description, p.price, c.name as city
      from practices p join hosts h on h.id = p.host_id join cities c on c.id = h.city_id
      where (p.formats is null or p.category is null) and p.status <> 'rejected'
      order by (p.status = 'published') desc, p.created_at limit ${limit}`,
    /** Разбор услуги (packages/extract, PracticeDetails). Остальное в услуге — текст мастера и решение команды — не трогаем. */
    setPracticeDetails: (id, { category, formats, for_kids, price_amount, price_currency }) => sql`
      update practices set category = ${category}, formats = ${formats}, for_kids = ${for_kids}, price_amount = ${price_amount}, price_currency = ${price_currency}
      where id = ${id}`,
    /**
     * Организаторы с каналом, у которых фото сообщества не смотрели дольше `days` дней, кроме отклонённых. Не только
     * с предстоящими событиями: добавленному командой фото нужны и до первого события.
     */
    stalePhotos: (days, limit) => sql`
      select id, channel, photos from hosts
      where channel is not null and status <> 'rejected'
        and (photos_checked_at is null or photos_checked_at < now() - make_interval(days => ${days}))
      order by photos_checked_at nulls first limit ${limit}`,
    /** Фото сообщества `[{ source, url }]`, новые сверху: файлы в бакете, в базе только адреса (ADR-0006). */
    savePhotos: (hostId, photos) => sql`update hosts set photos = ${sql.json(photos)} where id = ${hostId}`,
    photosChecked: (hostId) => sql`update hosts set photos_checked_at = now() where id = ${hostId}`,
    /** Организаторы-люди, чей аватар не смотрели дольше `days` дней, кроме отклонённых. */
    staleAvatars: (days, limit) => sql`
      select id, username, telegram_id from hosts
      where telegram_id is not null and username is not null and status <> 'rejected' -- без ника в Telegram смотреть нечего
        and (photo_checked_at is null or photo_checked_at < now() - make_interval(days => ${days}))
      order by photo_checked_at nulls first limit ${limit}`,
    /** Аватар — адрес в бакете или null (фото убрали или скрыли); смотрели — сейчас. */
    saveAvatar: (hostId, url) => sql`update hosts set photo_url = ${url}, photo_checked_at = now() where id = ${hostId}`,
    avatarChecked: (hostId) => sql`update hosts set photo_checked_at = now() where id = ${hostId}`,
    /** Предстоящие события без полей «что это мне даст»: собраны до их появления. */
    withoutTopic: async () => (await sql`
      select e.external_id, e.announcement, c.name as city, ${sql.unsafe(EVENT_COLUMNS)} from events e join cities c on c.id = e.city_id
      where e.external_id is not null and e.user_id is null and coalesce(e.end_at, e.start_at) >= now() and e.topic is null`).map(withEvent),
    /** Заново записать поля анонса. Событие, которое организатор подтвердил как своё, не трогаем. */
    setEvent: (external_id, event) => sql`
      update events set ${sql(columns(event))}, updated_at = now() where external_id = ${external_id} and user_id is null`,
    /** Предстоящие события из Telegram, чью публикацию ещё не разбирали с фото и видео (refresh.mjs); Instagram заливает медиа сразу. */
    withoutMedia: async () => (await sql`
      select e.external_id, e.announcement, c.name as city, ${sql.unsafe(EVENT_COLUMNS)} from events e join cities c on c.id = e.city_id
      where coalesce(e.end_at, e.start_at) >= now() and e.showcase_status <> 'rejected' and not (e.announcement ? 'media') and e.external_id like 'telegram:%'
      order by e.start_at`).map(withEvent),
    /** Медиа публикации — всегда; поля анонса — пока событие не подтвердил организатор. */
    refreshed: (external_id, event, media) => sql.begin(async (tx) => {
      await tx`update events set announcement = announcement || ${tx.json({ media })}, updated_at = now() where external_id = ${external_id}`;
      await tx`update events set ${tx(columns(event))} where external_id = ${external_id} and user_id is null`;
    }),
    /** Отклик на публикацию-источник — всем событиям из неё (`prefix` — telegram:<канал>/<публикация># или instagram:<код>#). */
    setStats: (prefix, { views, reactions }) => sql`
      update events set views = ${views}, reactions = ${reactions} where starts_with(external_id, ${prefix})`,
    /** Предстоящие события из Instagram без обложки, но с фото в бакете (собраны до обложек из Instagram): [{ external_id, url }]. */
    instagramWithoutCover: () => sql`
      select external_id, m->>'url' as url from events e, jsonb_array_elements(e.announcement->'media') with ordinality as a(m, n)
      where external_id like 'instagram:%' and coalesce(end_at, start_at) >= now() and m->>'type' = 'photo'
        and not exists (select 1 from photos p where p.event_id = e.id)
        and n = (select min(n2) from jsonb_array_elements(e.announcement->'media') with ordinality as b(m2, n2) where m2->>'type' = 'photo')`,
    /**
     * Фото анонса как обложка события: `{ url }` — файл уже в бакете (ADR-0011), `{ data }` — байты в базу (бакета нет).
     * Обложка уже есть (нарисовал иллюстратор) — не трогаем.
     */
    saveCover: (external_id, source, { data = null, url = null }) => sql`
      insert into photos (event_id, source, data, url) select id, ${source}, ${data}, ${url} from events where external_id = ${external_id}
      on conflict (event_id) do nothing`,
    /** Аккаунты Telegram, с которых мы пишем людям (sender.mjs), вместе с сессией и шагом входа. */
    accounts: () => sql`select id, label, phone, status, session, login from tg_accounts order by created_at`,
    accountUpdate: (id, fields) => sql`update tg_accounts set ${sql({ ...fields, ...('login' in fields ? { login: fields.login && sql.json(fields.login) } : {}) })} where id = ${id}`,
    /** Сообщения, которые API поставил в очередь на отправку с аккаунтов, в порядке появления. */
    queued: () => sql`
      select m.id, m.text, m.meta, c.account_id, c.peer_id, c.peer_username
      from messages m join conversations c on c.id = m.conversation_id
      where m.status = 'queued' and c.channel = 'account' and c.account_id is not null
      order by m.created_at limit 20`,
    /** Забрать сообщение из очереди на отправку; false — его уже забрали или отменили. */
    claim: async (id) => (await sql`update messages set status = 'sending' where id = ${id} and status = 'queued' returning id`).length > 0,
    failStuck: () => sql`update messages set status = 'failed' where status = 'sending'`,
    messageStatus: (id, status) => sql`update messages set status = ${status} where id = ${id}`,
    /**
     * Не ушло: сообщение — снова черновик с причиной, а диалог — в «Ждут вас». Там его можно поправить, выбрать другой аккаунт
     * и отправить ещё раз, как черновик агента.
     */
    returnToDraft: (id, reason) => sql.begin((tx) => [
      tx`update messages set status = 'draft', meta = coalesce(meta, '{}'::jsonb) || ${sql.json({ reason })} where id = ${id}`,
      tx`update conversations set attention = ${reason}, hidden_at = null where id = (select conversation_id from messages where id = ${id})`,
    ]),
    /** Включённые Запросы организаторов: что ищут, ключевые слова (null — ещё не выведены) и кто организатор в Telegram. */
    activeSearches: () => sql`
      select s.id, s.query, s.keywords, h.telegram_id::float8 as host_telegram_id
      from host_searches s join hosts h on h.id = s.host_id
      where s.status = 'active' and h.user_id is not null`,
    /**
     * Разовые поиски людей, которые ждут прохода по истории чатов: что ищут, слова, Telegram того, кто ищет (его
     * сообщения не Находки), и город, запомненный при запуске. Запустить мог и человек без страницы организатора.
     */
    queuedSearches: () => sql`
      select s.id, s.query, s.keywords, i.subject::float8 as host_telegram_id, s.city_id
      from host_searches s left join user_identities i on i.user_id = s.user_id and i.provider = 'telegram'
      where s.status = 'queued' order by s.created_at`,
    /** Разовый поиск сделан: Находки записаны, больше не ищется. */
    searchDone: (id) => sql`update host_searches set status = 'done' where id = ${id} and status = 'queued'`,
    /** Ключевые слова Запроса — только если текст не сменился, пока ИИ думал. */
    saveSearchKeywords: (id, query, keywords) => sql`update host_searches set keywords = ${keywords} where id = ${id} and query = ${query}`,
    /** Находка по Запросу; то же сообщение второй раз не пишется. `photo_url` — аватарка автора в бакете, если скачали. */
    saveSearchMatch: ({ search_id, chat, message_id, url, author, text, sent_at, photo_url = null }) => sql`
      insert into host_search_matches ${sql({ search_id, chat, message_id, url, author_id: author.id, author_name: author.name, author_username: author.username, author_photo_url: photo_url, text, sent_at })}
      on conflict do nothing`,
    end: () => sql.end(),
  };
}
