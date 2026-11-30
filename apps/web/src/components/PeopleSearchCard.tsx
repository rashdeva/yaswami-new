// Вход в разовый поиск людей — карточка в профиле мастера, сразу под шапкой. Видна только ему самому и только с
// возможностью people_search. Меняется вместе с поиском: до запуска — лента-сцена и кнопка, пока ищем — одна строка,
// после — кого нашли. Любое нажатие ведёт на экран «Поиск людей».
import type { HostSearchMatch, Wire } from '@yaswami/core';
import { peopleCount } from '@yaswami/core';
import { useHostSearches } from '../hooks/useHostSearches.ts';
import { PeopleScene } from './PeopleScene.tsx';

export function PeopleSearchCard({ onOpen }: { onOpen: () => void }) {
  const { searches, matches, runsLeft } = useHostSearches();
  if (!searches || !matches) return null;
  const latest = searches.filter((s) => s.status !== 'suggested').at(-1);

  if (latest?.status === 'queued') {
    return (
      <button className="group people-card row-card" onClick={onOpen}>
        <span className="spinner" aria-hidden="true" />
        <span className="grow"><b>Ищем людей</b><small>«{latest.query}» · напишем в Telegram</small></span>
      </button>
    );
  }
  if (latest) {
    const fresh = [...matches].sort((a, b) => b.sent_at.localeCompare(a.sent_at));
    return (
      <button className="group people-card row-card" onClick={onOpen}>
        {fresh.length > 0 && <Faces matches={fresh.slice(0, 3)} />}
        <span className="grow">
          <b>{fresh.length ? `Нашли ${peopleCount(fresh.length)}` : 'Пока никого не нашли'}</b>
          <small>{fresh[0] ? `«${fresh[0].text}»` : `«${latest.query}»`}</small>
        </span>
        <span className="chev" aria-hidden="true">›</span>
      </button>
    );
  }
  if (runsLeft <= 0) return null;
  return (
    <div className="group people-card">
      <PeopleScene searching={false} />
      <b>Найдите клиентов в чатах города</b>
      <small>Покажем, кто за две недели спрашивал о вашем</small>
      <button className="cta" onClick={onOpen}>Найти людей</button>
    </div>
  );
}

/** Аватарки первых найденных, внахлёст: фото или буква на цвете, как в Telegram. */
function Faces({ matches }: { matches: Wire<HostSearchMatch>[] }) {
  return (
    <span className="faces people-chat" aria-hidden="true">
      {matches.map((m) => (m.author_photo_url
        ? <img key={m.id} className="tg-ava" src={m.author_photo_url} alt="" />
        : <span key={m.id} className="tg-ava" data-c={m.author_id % 7}>{[...m.author_name.trim()][0]?.toUpperCase() ?? '?'}</span>))}
    </span>
  );
}
