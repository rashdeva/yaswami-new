// Запросы организатора и Находки по ним (CONTEXT.md). Ищет сборщик (apps/collector, lead.mjs и search.ts в extract):
// здесь только то, что делает сам организатор. Писать найденным людям он будет сам — мы им не пишем.
import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { HostSearch, HostSearchCreateInput, HostSearchList, HostSearchMatchList, HostSearchMatchListInput, HostSearchRunInput, HostSearchUpdateInput, User } from '@yaswami/core';
import type { Db } from './db/client.ts';
import { hostSearches, hostSearchMatches, hosts, practices, users } from './db/schema.ts';
import { AppError, assertFeature, featuresOf } from './services.ts';
import { settings } from './settings.ts';
import { notify } from './notifications.ts';

/** Профиль организатора, который человек подтвердил входом (auth.ts); null — его нет. */
async function hostOf(db: Db, actor: User): Promise<{ id: string; city_id: string | null } | null> {
  const [host] = await db.select({ id: hosts.id, city_id: hosts.city_id }).from(hosts).where(eq(hosts.user_id, actor.id));
  return host ?? null;
}

/** Постоянные Запросы — только организатору; разовый поиск людей — любому с возможностью people_search. */
async function ownHost(db: Db, actor: User): Promise<string> {
  const host = await hostOf(db, actor);
  if (!host) throw new AppError('not_host', 403);
  return host.id;
}

async function ownSearch(db: Db, actor: User, id: string): Promise<HostSearch> {
  const [search] = await db.select().from(hostSearches).where(and(eq(hostSearches.id, id), eq(hostSearches.user_id, actor.id)));
  if (!search) throw new AppError('not_found', 404);
  return search;
}

const SUGGESTIONS_MAX = 5;

/**
 * Запросы организатора. Пока их нет ни одного — предлагаем по его Practice: «ищут <что он ведёт>», выключенными.
 * ponytail: предложения только из названий Practice; по описанию профиля без Practice ничего не предлагаем —
 * добавить вывод ИИ, если таких организаторов окажется много. Удалил все — предложим снова: это не страшно.
 */
export async function listHostSearches(db: Db, actor: User): Promise<HostSearchList> {
  const host = await hostOf(db, actor);
  const mine = () => db.select().from(hostSearches).where(eq(hostSearches.user_id, actor.id)).orderBy(asc(hostSearches.created_at));
  let entries = await mine();
  // Без страницы организатора нет и Practice, предлагать не из чего: человек опишет сам, кого ищет.
  if (!entries.length && host) {
    const hostId = host.id;
    const titles = await db.selectDistinct({ title: practices.title, position: practices.position }).from(practices)
      .where(and(eq(practices.host_id, hostId), inArray(practices.status, ['pending', 'published'])))
      .orderBy(asc(practices.position)).limit(SUGGESTIONS_MAX);
    if (titles.length) {
      await db.insert(hostSearches).values(titles.map((p) => ({ user_id: actor.id, host_id: hostId, query: `ищут ${p.title.toLowerCase()}`, status: 'suggested' as const })));
      entries = await mine();
    }
  }
  return { entries, runs_left: featuresOf(actor).includes('people_search') ? Math.max(0, settings.hostSearchRuns - entries.filter(isRun).length) : 0 };
}

/**
 * Сборщик закончил разовый поиск: пишем организатору в бота, сколько нашлось, с первыми сообщениями. Повтор сигнала
 * (сборщик перезапустился) второго сообщения не шлёт: отметка — notified_at.
 */
export async function finishHostSearch(db: Db, searchId: string): Promise<void> {
  const [done] = await db.update(hostSearches).set({ notified_at: new Date() })
    .where(and(eq(hostSearches.id, searchId), eq(hostSearches.status, 'done'), isNull(hostSearches.notified_at)))
    .returning({ query: hostSearches.query, user_id: hostSearches.user_id });
  if (!done) return;
  const found = await db.select({ text: hostSearchMatches.text }).from(hostSearchMatches)
    .where(eq(hostSearchMatches.search_id, searchId)).orderBy(desc(hostSearchMatches.sent_at));
  await notify(db, done.user_id, 'people_found', { query: done.query, count: found.length, texts: found.map((f) => f.text) });
}

/** Разовый поиск — тот, что запускали через host_searches_run: ждёт сборщика или уже отработан. */
const RUN_STATUSES = ['queued', 'done'] as const;
const isRun = (s: Pick<HostSearch, 'status'>) => (RUN_STATUSES as readonly string[]).includes(s.status);

/**
 * Разовый поиск людей: сборщик один раз просмотрит историю больших чатов города организатора и запишет Находки
 * (apps/collector, runQueuedSearches). Открыт возможностью people_search — любому, страница организатора не нужна;
 * не больше settings.hostSearchRuns запусков на человека — счёт по уже запущенным, поэтому удалить поиск, чтобы
 * запустить новый, нельзя. Город — организатора, иначе выбранный человеком, иначе город по умолчанию.
 */
export async function runHostSearch(db: Db, actor: User, input: HostSearchRunInput): Promise<HostSearch> {
  assertFeature(actor, 'people_search');
  const host = await hostOf(db, actor);
  return db.transaction(async (tx) => {
    // Строка человека под замком: два одновременных запуска не проскочат лимит вдвоём.
    const [me] = await tx.select({ city_id: users.city_id }).from(users).where(eq(users.id, actor.id)).for('update');
    const [used] = await tx.select({ n: sql<number>`count(*)::int` }).from(hostSearches)
      .where(and(eq(hostSearches.user_id, actor.id), inArray(hostSearches.status, [...RUN_STATUSES])));
    if ((used?.n ?? 0) >= settings.hostSearchRuns) throw new AppError('runs_limit', 429);
    const city_id = host?.city_id ?? me?.city_id ?? settings.defaultCityId;
    const [search] = await tx.insert(hostSearches).values({ user_id: actor.id, host_id: host?.id ?? null, city_id, query: input.query, status: 'queued' }).returning();
    return search!;
  });
}

/** Сколько Запросов может быть у одного организатора. В Luma такого нет. */
export const HOST_SEARCHES_MAX = 20;

export async function createHostSearch(db: Db, actor: User, input: HostSearchCreateInput): Promise<HostSearch> {
  const hostId = await ownHost(db, actor);
  // Каждый Запрос — вызов ИИ у сборщика (ключевые слова) и проверка каждого нового анонса: число ограничено.
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(hostSearches).where(eq(hostSearches.host_id, hostId));
  if (n >= HOST_SEARCHES_MAX) throw new AppError('too_many_searches', 409);
  const [search] = await db.insert(hostSearches).values({ user_id: actor.id, host_id: hostId, query: input.query }).returning();
  return search!;
}

/** Включить, выключить или переписать Запрос. Новый текст — сборщик заново выведет ключевые слова. */
export async function updateHostSearch(db: Db, actor: User, id: string, input: HostSearchUpdateInput): Promise<HostSearch> {
  await ownHost(db, actor);
  const search = await ownSearch(db, actor, id);
  // Разовый поиск постоянным не становится: иначе лимит запусков обходился бы включением.
  if (isRun(search)) throw new AppError('search_once', 409);
  const changed = input.query !== undefined && input.query !== search.query;
  const [updated] = await db.update(hostSearches)
    .set({ ...(input.status ? { status: input.status } : {}), ...(changed ? { query: input.query, keywords: null } : {}) })
    .where(eq(hostSearches.id, id)).returning();
  return updated!;
}

/** Удалить Запрос вместе с его Находками. Разовый поиск не удаляется: он считается в лимит запусков. */
export async function deleteHostSearch(db: Db, actor: User, id: string): Promise<void> {
  await ownHost(db, actor);
  if (isRun(await ownSearch(db, actor, id))) throw new AppError('search_once', 409);
  await db.delete(hostSearches).where(eq(hostSearches.id, id));
}

/** Находки по всем поискам человека, новые сверху, страницами. */
export async function listHostSearchMatches(db: Db, actor: User, input: HostSearchMatchListInput): Promise<HostSearchMatchList> {
  const limit = input.pagination_limit ?? 50;
  const rows = await db.select({ match: hostSearchMatches }).from(hostSearchMatches)
    .innerJoin(hostSearches, eq(hostSearches.id, hostSearchMatches.search_id))
    .where(and(
      eq(hostSearches.user_id, actor.id),
      // Сравнение в базе: в JS время теряет микросекунды, и курсор промахнулся бы.
      input.pagination_cursor ? sql`(${hostSearchMatches.created_at}, ${hostSearchMatches.id}) < (select created_at, id from host_search_matches where id = ${input.pagination_cursor})` : undefined,
    ))
    .orderBy(desc(hostSearchMatches.created_at), desc(hostSearchMatches.id)).limit(limit + 1);
  const entries = rows.slice(0, limit).map((r) => r.match);
  const has_more = rows.length > limit;
  return { entries, has_more, next_cursor: has_more ? entries.at(-1)!.id : null };
}

