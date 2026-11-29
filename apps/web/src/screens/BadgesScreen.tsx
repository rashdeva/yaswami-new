// Значки мастера: все двенадцать. Заработанные — в цвете; закрытые — серые, с подсказкой, как открыть.
// На самой странице гость видит только заработанные (HostBadges).
import { useEffect } from 'react';
import { HOST_BADGES } from '@yaswami/core';
import { useHost } from '../hooks/useHosts.ts';

export function BadgesScreen({ hostId, onBack }: { hostId: string; onBack: (() => void) | null }) {
  const { host } = useHost(hostId);
  useEffect(() => { document.title = 'Значки — Я с вами'; }, []);
  if (!host) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  return (
    <>
      <div className="hero nb">
        {onBack && <button className="back" onClick={onBack}>← Настройки</button>}
        <small>Их видят гости на вашей странице</small>
        <h1>Значки: {host.badges.length} из {HOST_BADGES.length}</h1>
      </div>
      <ul className="badge-grid">
        {HOST_BADGES.map((b) => {
          const has = host.badges.includes(b.slug);
          return (
            <li key={b.slug} data-off={has ? undefined : ''}>
              <img src={`/badges/${b.slug}.png`} alt="" loading="lazy" />
              {b.name}
              {!has && <small>{b.how}</small>}
            </li>
          );
        })}
      </ul>
      <p className="note">Значок нельзя поставить себе самому: мы выдаём его, когда видим подтверждение в каталоге или в вашем канале.</p>
    </>
  );
}
