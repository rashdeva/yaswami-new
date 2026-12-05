import type { SearchEntry, Wire } from '@yaswami/core';
import { collapseRepeats, collectedPath, collectedTime, repeatOf, topicIcon, topicSlug } from '@yaswami/core';
import { dayLabel } from '../format.ts';
import { searchSections } from '../services.ts';
import { EventRow } from './EventRow.tsx';
import { ProductCard } from './ProductCard.tsx';
import { ServiceRow } from './ServiceRow.tsx';

/** Поиск сортирует по совпадению, а не по дате: в серии показываем ближайшее проведение, остальные — в «ещё». */
const nearest = <T extends { starts_at: string }>({ event, later }: { event: T; later: T[] }) => {
  const [first, ...rest] = [event, ...later].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  return { event: first!, later: rest };
};

const TITLES: Record<SearchEntry['type'], string> = { practice: 'Услуги', event: 'События', product: 'Товары' };

interface Props {
  /** Запрос уже можно искать (не короче двух букв). */
  ready: boolean;
  entries: Wire<SearchEntry>[] | null;
  failed: Error | null;
  /** Чьи находки первыми: вкладка «События» — события, «Услуги» — услуги. */
  first: SearchEntry['type'];
  onOpen: (entry: Wire<SearchEntry>) => void;
}

/** Находки поиска в разделе вместо его витрины: разделами по типу, свой тип первым. */
export function SearchResults({ ready, entries, failed, first, onOpen }: Props) {
  if (!ready) return <p className="note">Ещё пару букв — и поищем в событиях, услугах и товарах мастеров. Окончания и мелкие опечатки не страшны.</p>;
  if (failed) return <div className="state"><b>🌧</b><p>{failed.message}</p></div>;
  if (!entries) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  if (!entries.length) return <div className="state"><b>🌿</b><p>Ничего не нашлось. Попробуйте другое слово.</p></div>;
  return (
    <>
      {searchSections(entries, first).map(({ type, entries: list }) => {
        // Повторы регулярного занятия — одной находкой: ближайшее проведение и «ещё N дат», как на витрине.
        const events = type === 'event' ? collapseRepeats(list.flatMap((e) => (e.type === 'event' ? [e] : [])).map((e) => ({ ...e.event, entry: e }))).map(nearest) : [];
        return (
          <section key={type}>
            <h2 className="cap">{TITLES[type]} · {type === 'event' ? events.length : list.length}</h2>
            {type === 'practice' ? (
              <div className="group">
                {list.map((entry) => entry.type === 'practice' && (
                  <ServiceRow key={entry.practice.id} practice={entry.practice} host={entry.host} onOpen={() => onOpen(entry)} />
                ))}
              </div>
            ) : type === 'event' ? (
              <div className="feed">
                {events.map(({ event: e, later }) => (
                  <EventRow
                    key={e.id} repeat={repeatOf({ event: e, later })}
                    href={collectedPath(e.id)}
                    time={[dayLabel(e.starts_at), collectedTime(e.starts_at)].filter(Boolean).join(', ')}
                    title={e.title}
                    sub={[e.place, e.price].filter(Boolean).join(' · ')}
                    cover_url={e.cover_url}
                    icon={topicIcon(e.topic)}
                    topic={topicSlug(e.topic)}
                    onOpen={() => onOpen(e.entry)}
                  />
                ))}
              </div>
            ) : (
              <div className="feed">
                {list.map((entry) => entry.type === 'product' && (
                  <ProductCard key={entry.product.id} product={entry.product} row onOpen={() => onOpen(entry)} />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}
