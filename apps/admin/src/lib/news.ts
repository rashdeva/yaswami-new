// Подписи Новостей для админки (ADR-0016). Чистые данные: без React и import.meta.env.
import type { Feature, NewsStatus } from '@yaswami/core';
import { APP_SCREENS } from '@yaswami/core';

export const NEWS_STATUS: Record<NewsStatus, string> = { draft: 'Черновик', sending: 'Рассылается', sent: 'Отправлена' };

/** Варианты экрана для кнопки — как в мини-приложении. */
export const SCREEN_OPTIONS = Object.entries(APP_SCREENS).map(([key, s]) => [key, s.label] as const);

/** Подпись итога рассылки: сколько дошло, сколько не дошло и почему не отправляли. */
export function deliverySummary(n: { delivered: number; failed: number; skipped: number; queued: number; audience_count: number }): string {
  const parts = [`дошло ${n.delivered} из ${n.audience_count}`];
  if (n.queued) parts.push(`в очереди ${n.queued}`);
  if (n.failed) parts.push(`не дошло ${n.failed}`);
  if (n.skipped) parts.push(`не отправляли ${n.skipped} — выключили новости или не открывали бота`);
  return parts.join(', ');
}

/** Возможности, которые новость может включить: подписи — из админки пользователей. */
export const featureOptions = (labels: Record<Feature, string>) => Object.entries(labels) as [Feature, string][];
