import type { HostBadge } from '@yaswami/core';
import { HOST_BADGES } from '@yaswami/core';

/** Заработанные значки организатора на его странице. Закрытые мастер видит на отдельном экране (BadgesScreen). */
export function HostBadges({ earned }: { earned: HostBadge[] }) {
  const shown = HOST_BADGES.filter((b) => earned.includes(b.slug));
  if (!shown.length) return null;
  return (
    <ul className="badges" aria-label="Значки">
      {shown.map((b) => (
        <li key={b.slug}>
          <img src={`/badges/${b.slug}.png`} alt="" loading="lazy" />
          {b.name}
        </li>
      ))}
    </ul>
  );
}
