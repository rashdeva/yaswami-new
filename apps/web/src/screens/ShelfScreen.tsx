import { useEffect } from 'react';
import type { CollectedEventItem } from '@yaswami/core';
import { collapseRepeats, collectedBadges, collectedDayKey, collectedPath, collectedTime, repeatOf, repeatsIn, topicIcon, topicSlug } from '@yaswami/core';
import { EventRow } from '../components/EventRow.tsx';
import { dayLabel, eventsCount } from '../format.ts';
import { useShelf } from '../hooks/useShowcase.ts';
import { useCollectedFeed } from '../hooks/useCollectedFeed.ts';

interface Props {
  id: string;
  onBack: (() => void) | null;
  onOpen: (event: CollectedEventItem) => void;
  /** Полки уже нет на витрине (сняли, кончились события) — на витрину. */
  onGone: () => void;
}

/** Полка витрины целиком: её события по дням. Шапка — в цвет темы полки, как у события. */
export function ShelfScreen({ id, onBack, onOpen, onGone }: Props) {
  const { shelf, loading, failed } = useShelf(id);
  const pool = useCollectedFeed().items ?? []; // даты серии — по всем событиям города, на полке их лишь часть
  // shelf_opened шлёт кнопка «Все» на витрине (с местом и автором полки): второй раз здесь не считаем.
  useEffect(() => { if (shelf) document.title = `${shelf.title} — Я с вами`; }, [shelf]);
  useEffect(() => { if (!loading && !failed && !shelf) onGone(); }, [loading, failed, shelf, onGone]);

  if (failed) return <div className="state"><b>🌧</b><p>{failed.message}</p></div>;
  if (!shelf) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;

  // Повторы регулярного занятия — одной карточкой в день ближайшего проведения (collapseRepeats).
  const days: { event: CollectedEventItem; later: CollectedEventItem[] }[][] = [];
  for (const group of collapseRepeats(shelf.events)) {
    const last = days.at(-1);
    if (last && collectedDayKey(last[0]!.event.starts_at) === collectedDayKey(group.event.starts_at)) last.push(group);
    else days.push([group]);
  }
  return (
    <>
      <div className={`hero shelf-hero${onBack ? '' : ' nb'}`} data-topic={topicSlug(shelf.topic)}>
        {onBack && <button className="back" onClick={onBack}>← События</button>}
        {shelf.topic && <img className="emo" src={topicIcon(shelf.topic)} alt="" />}
        <small>{eventsCount(shelf.events.length)}</small>
        <h1>{shelf.title}</h1>
      </div>
      {days.map((list) => (
        <section key={collectedDayKey(list[0]!.event.starts_at)}>
          <h2 className="cap">{dayLabel(list[0]!.event.starts_at)}</h2>
          <div className="feed">
            {list.map(({ event: e, later }) => (
              <EventRow
                key={e.id} repeat={repeatOf(repeatsIn(e, [...later, ...pool]))}
                href={collectedPath(e.id)}
                time={collectedTime(e.starts_at)}
                title={e.title}
                sub={[e.place, e.price, e.beginner_friendly && 'можно без опыта'].filter(Boolean).join(' · ')}
                cover_url={e.cover_url}
                icon={topicIcon(e.topic)}
                topic={topicSlug(e.topic)}
                badges={collectedBadges(e)}
                onOpen={() => onOpen(e)}
              />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
