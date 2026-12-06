import { Drawer } from 'vaul';
import type { HostListItem, Practice } from '@yaswami/core';
import { topicIcon, topicSlug } from '@yaswami/core';
import { formatLabel, hasAmount, practicePrice } from '../services.ts';
import { GuestRow } from './GuestRow.tsx';

interface Props {
  /** Открытая услуга и её мастер; null — шторка закрыта. */
  open: { practice: Practice; host: HostListItem } | null;
  onClose: () => void;
  /** Другая услуга того же мастера — шторка показывает её. */
  onPick: (practice: Practice) => void;
  /** null — своя услуга в своём профиле: записываться к себе незачем, кнопки нет. */
  onSignUp: ((host: HostListItem, practice: Practice) => void) | null;
  onOpenHost: (host: HostListItem) => void;
}

/** Шторка услуги: что это, сколько стоит, кто ведёт и что ещё у мастера; внизу одна кнопка «Записаться». */
export function PracticeSheet({ open, onClose, onPick, onSignUp, onOpenHost }: Props) {
  const others = open?.host.practices.filter((p) => p.id !== open.practice.id) ?? [];
  return (
    <Drawer.Root repositionInputs={false} open={!!open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Drawer.Portal>
        <Drawer.Overlay className="drawer-overlay" />
        <Drawer.Content className="drawer practice-sheet" aria-describedby={undefined}>
          <Drawer.Handle className="drawer-handle" />
          {open && (
            <>
              <div className="practice-head" data-topic={topicSlug(open.practice.topic)}>
                <img src={topicIcon(open.practice.topic)} alt="" />
                <div>
                  <span className="lead">{open.practice.topic[0]!.toUpperCase() + open.practice.topic.slice(1)}</span>
                  <Drawer.Title asChild><h2>{open.practice.title}</h2></Drawer.Title>
                </div>
              </div>
              {open.practice.description && <p>{open.practice.description}</p>}
              <dl className="practice-facts">
                <div>
                  <dt>Цена</dt>
                  <dd>
                    <b>{hasAmount(open.practice) ? practicePrice(open.practice) : open.practice.price ?? 'по запросу — спросите в Telegram'}</b>
                    {/* Как написал мастер — там бывают пробное занятие и абонемент, которых в числе нет. */}
                    {hasAmount(open.practice) && open.practice.price && <small>{open.practice.price}</small>}
                  </dd>
                </div>
                {formatLabel(open.practice) && <div><dt>Формат</dt><dd>{formatLabel(open.practice)}</dd></div>}
                {open.practice.for_kids && <div><dt>Детям</dt><dd>подходит</dd></div>}
              </dl>
              <div className="group">
                <button className="plain" onClick={() => onOpenHost(open.host)}>
                  <GuestRow name={open.host.name} photo={open.host.photo_url} sub="Все услуги и события" label="›" />
                </button>
              </div>
              {others.length > 0 && (
                <>
                  <span className="lead practice-more">Ещё услуги</span>
                  <div className="group">
                    {others.map((p) => (
                      <button key={p.id} className="plain" onClick={() => onPick(p)}>
                        <div className="guest"><div>{p.title}<small>{practicePrice(p)}</small></div><span>›</span></div>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {onSignUp && (
                <>
                  <button className="cta" onClick={() => onSignUp(open.host, open.practice)}>Записаться в Telegram</button>
                  <p className="note">Откроется чат в Telegram — там же договоритесь о времени.</p>
                </>
              )}
            </>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
