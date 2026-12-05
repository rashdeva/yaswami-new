import { useEffect } from 'react';
import type { CollectedEventItem, ShowcaseShelf } from '@yaswami/core';
import { collapseRepeats, collectedPath, collectedTime, repeatOf, repeatsIn, topicIcon } from '@yaswami/core';
import { track } from '../analytics.ts';
import { dayLabel } from '../format.ts';
import { Cover } from './Cover.tsx';
import { MoreButton } from './MoreButton.tsx';

/** Когда событие: «Сегодня, 19:00» — коротко, карточка на полке узкая. */
export const shelfWhen = (e: CollectedEventItem) => [dayLabel(e.starts_at), collectedTime(e.starts_at)].filter(Boolean).join(', ');

interface Props {
  shelf: ShowcaseShelf;
  /** Место полки на витрине сверху (0 — первая): по нему куратор видит, работает ли полка или просто стоит высоко. */
  index: number;
  onOpen: (event: CollectedEventItem) => void;
  onMore: () => void;
  /** Все события города: по ним считаются даты серии — на полке их обычно лишь часть. */
  pool: CollectedEventItem[];
}

/** Полка витрины: заголовок с обложкой темы и события в ряд, прокрутка вбок. «Все» — экран полки целиком. */
export function ShelfRail({ shelf, index, onOpen, onMore, pool }: Props) {
  const props = { shelf_id: shelf.id, author: shelf.author, position: index };
  useEffect(() => { track('shelf_viewed', { shelf_id: shelf.id, author: shelf.author, position: index }); }, [shelf.id, shelf.author, index]);
  return (
    <section className="shelf">
      <div className="shelf-head">
        {shelf.topic && <img src={topicIcon(shelf.topic)} alt="" />}
        <h2>{shelf.title}</h2>
        <MoreButton count={shelf.events.length} onClick={() => { track('shelf_opened', props); onMore(); }} />
      </div>
      <div className="rail">
        {collapseRepeats(shelf.events).map((g) => ({ e: g.event, repeat: repeatOf(repeatsIn(g.event, [...g.later, ...pool])) })).map(({ e, repeat }) => (
          <Cover
            key={e.id}
            href={collectedPath(e.id)}
            cover_url={e.cover_url}
            icon={topicIcon(e.topic)}
            popular={e.popular}
            meta={shelfWhen(e)}
            title={e.title}
            repeat={repeat}
            host_photo_url={e.host_photo_url}
            onOpen={() => { track('shelf_item_opened', { ...props, collected_event_id: e.id }); onOpen(e); }}
          />
        ))}
      </div>
    </section>
  );
}
