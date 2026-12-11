// Каталог из анонсов глазами команды: собранные события любого статуса, профили их организаторов (hosts) и товары мастеров.
import { and, asc, count, desc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import type { AdminCollectedEvent, AdminCollectedEventView, AdminHost, AdminHostListItem, AdminHostView, AdminProduct, AdminProductList, AdminProductListInput, CollectedUpdateInput, CollectedUpdateStatusInput, CollectedUpdateStatusResult, HostCreateInput, HostUpdateInput, Practice, PracticeUpdateInput, ProductUpdateInput } from '@yaswami/core';
import { normalUsername, productTitleKey } from '@yaswami/core';
import type { Ctx } from '../audit.ts';
import { audited } from '../audit.ts';
import { assertLibrarianMayEditEvent } from '../librarian.ts';
import type { Db } from '../db/client.ts';
import { events, guests, hosts, practices, practiceSignups, products, users } from '../db/schema.ts';
import * as s from '../services.ts';
import { AppError } from '../services.ts';

/** Событие афиши любого статуса с профилем организатора и теми, кто нажал «Записаться» (гости `pending_approval`). */
export async function getCollectedEventSignups(db: Db, slug: string): Promise<AdminCollectedEventView> {
  const item = await s.getCollectedEvent(db, slug, true);
  const [row] = await db.select().from(events).where(eq(events.id, item.id));
  const signups = await db.select({ id: users.id, first_name: users.first_name, username: users.username, at: guests.registered_at })
    .from(guests).innerJoin(users, eq(users.id, guests.user_id))
    .where(and(eq(guests.event_id, item.id), eq(guests.approval_status, 'pending_approval')));
  return { ...item, ...s.toAdminItem(row!), cover_url: item.cover_url, signups };
}

/** Правка и решение модератора. Хранителю тем (ADR-0010) — только тема и снятие с публикации. */
export async function updateCollectedEvent(db: Db, ctx: Ctx, slug: string, input: CollectedUpdateInput): Promise<AdminCollectedEvent> {
  await assertLibrarianMayEditEvent(db, ctx, slug, input);
  return audited(db, ctx, { action: 'admin_collected_events_update', entity: 'collected_event', id: slug, input }, (tx) => s.updateCollectedEvent(tx, slug, input));
}

/**
 * Решение по пачке событий. Каждое — своя транзакция и своя строка журнала: отменяется по одному, а событие,
 * которое не вышло, остальным не мешает и возвращается в `failed`.
 */
export async function updateCollectedEventsStatus(db: Db, ctx: Ctx, { collected_event_ids, status }: CollectedUpdateStatusInput): Promise<CollectedUpdateStatusResult> {
  const result: CollectedUpdateStatusResult = { collected_events: [], failed: [] };
  for (const id of new Set(collected_event_ids)) {
    try {
      result.collected_events.push(await audited(db, ctx, { action: 'admin_collected_events_update_status', entity: 'collected_event', id, input: { status } }, (tx) => s.updateCollectedEvent(tx, id, { status })));
    } catch (e) {
      // Неожиданная ошибка не рвёт пачку: решённые до неё уже записаны, и ответ должен об этом сказать.
      if (!(e instanceof AppError)) console.error('update-status', id, e);
      result.failed.push({ id, error: e instanceof AppError ? e.code : 'internal' });
    }
  }
  return result;
}

/**
 * Перерисовать обложку и ролик: нарисованная обложка удаляется, обработка сбрасывается, очередь возьмёт событие
 * минут через 20. Отменяется: денег сразу не тратит — пока очередь не взяла событие, отмена вернёт прежние обложку и ролик.
 */
export const redoCollectedCover = (db: Db, ctx: Ctx, slug: string): Promise<void> =>
  audited(db, ctx, { action: 'admin_collected_events_redo', entity: 'collected_event', id: slug }, (tx) => s.redoCollectedCover(tx, slug));

/** Удалить совсем, с обложкой и записавшимися. Повторный анонс создаст событие заново — чтобы не было, отклоняй. */
export const deleteCollectedEvent = (db: Db, ctx: Ctx, slug: string): Promise<void> =>
  audited(db, ctx, { action: 'admin_collected_events_delete', entity: 'collected_event', id: slug }, (tx) => s.deleteCollectedEvent(tx, slug));

export const setCollectedCover = (db: Db, ctx: Ctx, slug: string, imageUrl?: string) =>
  audited(db, ctx, { action: 'admin_covers_set', entity: 'collected_event', id: slug, input: { image_url: imageUrl } }, (tx) => s.setCollectedCover(tx, slug, imageUrl));

/** Заказ ролика не отменяется: генерация платная, деньги уже потрачены. */
export const requestCollectedVideo = (db: Db, ctx: Ctx, slug: string) =>
  audited(db, ctx, { action: 'admin_videos_request', entity: 'collected_event', id: slug, undoable: false }, (tx) => s.requestCollectedVideo(tx, slug));

/** Профили организаторов собранных событий. `user_id` появляется, когда человек вошёл в сервис. */
export async function listHosts(db: Db): Promise<AdminHostListItem[]> {
  const rows = await db.select().from(hosts).orderBy(asc(hosts.name)).limit(300); // ponytail: без страниц
  const offered = await s.practicesByHost(db);
  const counts = await db.select({ host_id: practiceSignups.host_id, practice_id: practiceSignups.practice_id, n: count() }).from(practiceSignups).groupBy(practiceSignups.host_id, practiceSignups.practice_id);
  return rows.map((h) => ({ ...h, practices: offered.get(h.id) ?? [], practice_signup_counts: Object.fromEntries(counts.filter((c) => c.host_id === h.id).map((c) => [c.practice_id, c.n])) }));
}

export async function getHost(db: Db, id: string): Promise<AdminHostView> {
  const [host] = await db.select().from(hosts).where(eq(hosts.id, id));
  if (!host) throw new s.AppError('not_found', 404);
  const practice_signups = await db.select({ id: users.id, first_name: users.first_name, username: users.username, practice_id: practices.id, title: practices.title, at: practiceSignups.created_at })
    .from(practiceSignups).innerJoin(users, eq(users.id, practiceSignups.user_id)).innerJoin(practices, eq(practices.id, practiceSignups.practice_id))
    .where(eq(practiceSignups.host_id, id)).orderBy(desc(practiceSignups.created_at));
  return { ...(await withPractices(db, host)), practice_signups };
}

const withPractices = async (db: Db, host: typeof hosts.$inferSelect): Promise<AdminHost> =>
  ({ ...host, practices: (await s.practicesByHost(db, host.id)).get(host.id) ?? [] });

/**
 * Добавить организатора по username. Найти человека в Telegram может только сборщик: здесь появляется заготовка
 * без `telegram_id`, сборщик на следующем проходе заполнит её (имя, «о себе», канал, сводка) или отклонит, если под
 * этим username нет ни человека, ни канала.
 */
export const createHost = (db: Db, ctx: Ctx, input: HostCreateInput): Promise<AdminHost> =>
  audited(db, ctx, { action: 'admin_hosts_create', entity: 'host', id: (h) => h.id, input }, async (tx) => {
    const username = input.username.replace(/^(?:https?:\/\/)?(?:t\.me\/|@)?/, '').replace(/\/$/, '').toLowerCase();
    if ((await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.username, username))).length) throw new s.AppError('host_exists', 409);
    await s.assertCity(tx, input.city_id);
    const [host] = await tx.insert(hosts).values({ username, name: `@${username}`, city_id: input.city_id }).returning();
    // Его события из анонсов, ещё без страницы, — к нему (ADR-0016).
    await tx.update(events).set({ host_id: host!.id }).where(and(isNull(events.host_id), sql`lower(${events.telegram_username}) = ${username}`));
    return { ...host!, practices: [] };
  });

export const updateHost = (db: Db, ctx: Ctx, id: string, { practices: list, ...input }: HostUpdateInput): Promise<AdminHost> =>
  audited(db, ctx, { action: 'admin_hosts_update', entity: 'host', id, input: { ...input, ...(list ? { practices: list } : {}) } }, async (tx) => {
    await s.assertCity(tx, input.city_id);
    const values = { ...input, ...(input.username ? { username: normalUsername(input.username) } : {}), ...(input.channel ? { channel: normalUsername(input.channel) } : {}),
      ...(input.instagram_handle ? { instagram_handle: input.instagram_handle.replace(/^@/, '').toLowerCase() } : {}) };
    const [host] = Object.keys(values).length
      ? await tx.update(hosts).set(values).where(eq(hosts.id, id)).returning()
      : await tx.select().from(hosts).where(eq(hosts.id, id));
    if (!host) throw new s.AppError('not_found', 404);
    if (list) {
      // Список целиком: чего в нём нет — удаляем (вместе с записями), с `id` — правим на месте, без `id` — добавляем.
      const kept = list.flatMap((p) => p.id ?? []);
      await tx.delete(practices).where(and(eq(practices.host_id, id), kept.length ? notInArray(practices.id, kept) : undefined));
      for (const [position, { id: practiceId, ...fields }] of list.entries()) {
        if (!practiceId) await tx.insert(practices).values({ ...fields, host_id: id, position });
        // Чужой или уже удалённый id ничего не находит: правка молча теряется хуже, чем отказ.
        else if (!(await tx.update(practices).set({ ...fields, position }).where(and(eq(practices.id, practiceId), eq(practices.host_id, id))).returning({ id: practices.id })).length) throw new s.AppError('practice_not_found', 404);
      }
    }
    return withPractices(tx, host);
  });

/**
 * Правка одной Practice: решение модератора или её текст. Отдельно от `updateHost` со списком целиком: два решения
 * подряд по услугам одного мастера не затирают друг друга. В журнале — правка организатора: его снимок включает Practice.
 */
export async function updatePractice(db: Db, ctx: Ctx, id: string, input: PracticeUpdateInput): Promise<Practice> {
  const [found] = /^[0-9a-f-]{36}$/i.test(id) ? await db.select({ host_id: practices.host_id }).from(practices).where(eq(practices.id, id)) : [];
  if (!found) throw new s.AppError('not_found', 404);
  return audited(db, ctx, { action: 'admin_practices_update', entity: 'host', id: found.host_id, input: { practice_id: id, ...input } }, async (tx) => {
    if (Object.keys(input).length) await tx.update(practices).set(input).where(eq(practices.id, id));
    const practice = (await s.practicesByHost(tx, found.host_id)).get(found.host_id)?.find((p) => p.id === id);
    if (!practice) throw new s.AppError('not_found', 404);
    return practice;
  });
}

/** Удалить профиль с его фото. Сборщик соберёт его заново, если человек снова попадётся в анонсах. */
export const deleteHost = (db: Db, ctx: Ctx, id: string): Promise<void> =>
  audited(db, ctx, { action: 'admin_hosts_delete', entity: 'host', id }, async (tx) => {
    const gone = await tx.delete(hosts).where(eq(hosts.id, id)).returning({ id: hosts.id });
    if (!gone.length) throw new s.AppError('not_found', 404);
  });


type ProductRow = { product: typeof products.$inferSelect; host: typeof hosts.$inferSelect };
const toAdminProduct = ({ product, host }: ProductRow): AdminProduct =>
  ({ ...product, host: { id: host.id, name: host.name, username: host.username, city_id: host.city_id } });

/** Товары глазами команды: любого статуса и срока, свежие сверху. Город — город мастера. */
export async function listProducts(db: Db, { status, city_id, host_id, ...page }: AdminProductListInput): Promise<AdminProductList> {
  const result = await s.productPage(db, and(status ? eq(products.status, status) : undefined, city_id ? eq(hosts.city_id, city_id) : undefined, host_id ? eq(products.host_id, host_id) : undefined), page);
  return { ...result, entries: result.entries.map(toAdminProduct) };
}

/**
 * Правка товара: решение модератора или его текст. `posted_at` не трогаем — его сдвигает сборщик. Новое название
 * меняет и ключ повтора (`title_key`): иначе сборщик не узнал бы товар в следующем «наличии».
 */
export async function updateProduct(db: Db, ctx: Ctx, id: string, input: ProductUpdateInput): Promise<AdminProduct> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new s.AppError('not_found', 404);
  return audited(db, ctx, { action: 'admin_products_update', entity: 'product', id, input }, async (tx) => {
    if (Object.keys(input).length) {
      const values = { ...input, ...(input.title ? { title_key: productTitleKey(input.title) } : {}), updated_at: new Date() };
      try {
        await tx.update(products).set(values).where(eq(products.id, id));
      } catch (e) {
        // Такое название у этого мастера уже есть (products_host_title_idx).
        const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
        if (code === '23505') throw new s.AppError('product_exists', 409);
        throw e;
      }
    }
    const [row] = await tx.select({ product: products, host: hosts }).from(products).innerJoin(hosts, eq(hosts.id, products.host_id)).where(eq(products.id, id));
    if (!row) throw new s.AppError('not_found', 404);
    return toAdminProduct(row);
  });
}
