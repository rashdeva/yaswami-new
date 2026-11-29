import type { HostBadge } from '@yaswami/core';
import { HOST_BADGES } from '@yaswami/core';

interface Props {
  earned: HostBadge[];
  /** Мастер смотрит свою страницу: видит и закрытые значки с подсказкой, как их открыть. */
  own: boolean;
}

/** Значки организатора. Гость видит заработанные; у кого их нет — ряд не рисуется. */
export function HostBadges({ earned, own }: Props) {
  const shown = HOST_BADGES.filter((b) => own || earned.includes(b.slug));
  if (!shown.length) return null;
  return (
    <ul className="badges" aria-label={own ? `Значки: ${earned.length} из ${HOST_BADGES.length}` : 'Значки'}>
      {shown.map((b) => {
        const has = earned.includes(b.slug);
        return (
          <li key={b.slug} data-off={has ? undefined : ''}>
            <img src={`/badges/${b.slug}.png`} alt="" loading="lazy" />
            {b.name}
            {own && !has && <small>{b.how}</small>}
          </li>
        );
      })}
    </ul>
  );
}
