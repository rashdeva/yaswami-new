import { useEffect, useState } from 'react';
import { mapsUrl, type Event, type RsvpStatus } from '@yaswami/core';
import { useEvent, useEventVisit } from '../hooks/useEvent.ts';
import { useScrolledPast } from '../hooks/useScrolledPast.ts';
import { useCity } from '../hooks/useSession.ts';
import { eventLink, kindIcon, placeLabel, when } from '../format.ts';
import { haptic, openExternal } from '../tg.ts';
import { shareEvent } from '../share.ts';
import { About } from '../components/About.tsx';
import { GuestRow } from '../components/GuestRow.tsx';
import { ShareButton } from '../components/ShareButton.tsx';
import { VisibilityCard } from '../components/VisibilityCard.tsx';

const ANSWERS: [RsvpStatus, string][] = [['approved', 'Пойду'], ['maybe', 'Думаю'], ['declined', 'Не пойду']];
const GUEST_LABEL = { approved: 'пойдёт', maybe: 'думает', declined: 'не пойдёт', waitlist: 'в листе ожидания', pending_approval: 'записался' } as const;

interface Props {
  id: string;
  /** Кто смотрит: его id уходит в ссылку «Позвать друзей». */
  userId?: number;
  onBack: (() => void) | null;
  onKind: (kind: Event['kind']) => void;
  toast: (text: string) => void;
  /** Организатору: открыть экран «Редактировать». */
  onEdit: () => void;
  /** Открыть страницу организатора. */
  onHost: (hostId: string) => void;
}

export function EventScreen({ id, userId, onBack, onKind, toast, onEdit, onHost }: Props) {
  const { view, failed, reload, rsvp, update } = useEvent(id);
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [watch, barShown] = useScrolledPast();
  const city = useCity();

  useEventVisit(id);

  const kind = view?.event.kind;
  useEffect(() => { if (kind) onKind(kind); }, [kind, onKind]);

  if (!view) {
    return failed ? (
      <div className="state">
        <b>🫥</b>
        <p>{failed.message}</p>
        {onBack && <button className="chip" onClick={onBack}>← Мои события</button>}
      </div>
    ) : (
      <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>
    );
  }

  const { event, ticket_types: types, guests, guest_counts: counts, me, is_host } = view;
  const open = event.status === 'published';
  const share = () => shareEvent(view.event, userId, toast);
  const link = eventLink(event.id, userId);
  const where = [event.place, event.geo_address_json?.address].filter(Boolean).join(', ');
  const maps = mapsUrl(where, city.nameOf(event.city_id ?? ''));
  // Видимость меняется сразу: ответ сервера говорит, ушло ли событие команде или вернулось в афишу.
  const setVisibility = (visibility: 'public' | 'private') => {
    setSaving(true);
    update({ visibility })
      .then((next) => { haptic.success(); toast(next.event.visibility === 'public' ? (next.event.showcase_status === 'published' ? 'Событие в афише' : 'Отправили команде на проверку') : 'Теперь только по ссылке'); })
      .catch((e: Error) => { haptic.error(); toast(e.message); })
      .finally(() => setSaving(false));
  };
  const copyLink = () => void navigator.clipboard.writeText(link).then(() => toast('Ссылка скопирована'), () => toast('Не получилось скопировать'));
  const price = types.length === 1 ? types[0]!.price_text : null;
  const selected = picked ?? me?.event_ticket_type_id ?? (types.length === 1 ? types[0]!.id : null);
  const taken = (typeId: string) =>
    guests.filter((g) => g.approval_status === 'approved' && g.event_ticket_type_id === typeId).reduce((n, g) => n + 1 + g.plus_ones, 0);

  async function respond(approval_status: RsvpStatus, ticketId = selected) {
    if (approval_status === 'approved' && !ticketId) {
      haptic.error();
      return toast('Сначала выберите билет');
    }
    setPending(true);
    try {
      await rsvp({ approval_status, ...(approval_status === 'approved' && ticketId ? { event_ticket_type_id: ticketId } : {}) });
      haptic.success();
    } catch (e) {
      haptic.error();
      toast((e as Error).message);
      void reload(); // мест могло не остаться — показываем свежие числа
    } finally {
      setPending(false);
    }
  }

  // Кнопки сначала лежат в шапке; когда её прокрутили, их копия выезжает снизу.
  const actions = (
    <>
      {is_host ? (
        <div className="cta-row">
          <ShareButton onClick={share} />
          <button className="cta" onClick={onEdit}>Редактировать</button>
        </div>
      ) : open ? (
        <div className="cta-row">
          <ShareButton onClick={share} />
          <div className="rsvp bar" role="group" aria-label="Ваш ответ">
            {ANSWERS.map(([status, label]) => (
              <button key={status} className={status === 'approved' ? 'go' : undefined} aria-pressed={me?.approval_status === status} disabled={pending} onClick={() => void respond(status)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <button className="cta" onClick={share}>Поделиться</button>
      )}
    </>
  );

  function pickTicket(ticketId: string) {
    setPicked(ticketId);
    if (me?.approval_status === 'approved') void respond('approved', ticketId); // уже идёт — меняем билет сразу
  }

  return (
    <>
      <div className="ev-page">
      {/* Обложка та же, что у событий каталога (CollectedScreen): картинка фоном, знак сервиса, текст поверх. */}
      <div className={`hero${onBack ? '' : ' nb'}${view.cover_url ? ' cov' : ''}${view.cover_pending ? ' drawing' : ''}`}>
        {view.cover_url && <img className="bg" src={view.cover_url} alt="" />}
        {view.cover_pending && <span className="drawing-note">Рисуем обложку…</span>}
        {view.cover_url && <img className="mark" src="/mark.svg" alt="" />}
        {onBack && <button className="back" onClick={onBack}>← Мои события</button>}
        {!view.cover_url && <img className="emo" src={kindIcon(event.kind)} alt="" />}
        <div className="sum">
          {event.status !== 'published' && <small>{event.status === 'cancelled' ? 'Отменено' : 'Черновик'}</small>}
          <h1>{event.name}</h1>
          <p className="when">{when(event.start_at, event.timezone)}</p>
          {where && <p className="where"><a href={maps} target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); openExternal(maps); }}>📍 {placeLabel(where)}</a></p>}
        </div>
        <div className="acts" ref={watch}>{actions}</div>
      </div>
      <div className="ev-body">
      {is_host && <VisibilityCard event={event} link={link} saving={saving} onChange={setVisibility} onCopy={copyLink} />}

      {(event.meeting_url || price) && <div className="group"><div className="meta">
        {event.meeting_url && <div><span>🔗</span><a href={event.meeting_url} target="_blank" rel="noreferrer">{event.meeting_url.replace(/^https?:\/\//, '')}</a></div>}
        {price && <div><span>🎟</span><span>{price}</span></div>}
      </div></div>}
      {event.description && <div className="group"><div className="meta"><div className="text">{event.description}</div></div></div>}

      <About topic={event.topic} what_happens={event.what_happens} for_whom={event.for_whom} beginner_friendly={event.beginner_friendly}
        takeaway={event.takeaway} guide={event.guide} />

      {!is_host && open && (
        <>
          {types.length > 1 && (
            <>
              <h2>Билет</h2>
              <div className="group" role="radiogroup" aria-label="Тип билета">
                {types.map((t) => {
                  const left = t.max_capacity === null ? null : Math.max(0, t.max_capacity - taken(t.id));
                  const mine = me?.approval_status === 'approved' && me.event_ticket_type_id === t.id;
                  const details = [t.price_text, t.description, left === null ? null : left > 0 ? `осталось ${left}` : 'мест нет'].filter(Boolean).join(' · ');
                  return (
                    <button key={t.id} className="row ticket" role="radio" aria-label={t.name} aria-checked={selected === t.id} disabled={pending || (left === 0 && !mine)} onClick={() => pickTicket(t.id)}>
                      <div>{t.name}{details && <small>{details}</small>}</div>
                      <i />
                    </button>
                  );
                })}
              </div>
            </>
          )}
          {me?.approval_status === 'waitlist' && <p className="note">Вы в листе ожидания: напишем, когда освободится место.</p>}
        </>
      )}

      <div className="stats">
        <div className="stat"><b>{counts.approved}{event.max_capacity !== null && <span> / {event.max_capacity}</span>}</b><span>пойдут</span></div>
        <div className="stat"><b>{counts.declined}</b><span>не пойдут</span></div>
        <div className="stat"><b>{counts.maybe}</b><span>думают</span></div>
      </div>

      <h2>Гости</h2>
      <div className="group">
        {view.host.id ? (
          <button className="plain" onClick={() => onHost(view.host.id!)}>
            <GuestRow name={view.host.first_name} photo={view.host.user_photo_url} label="организатор ›">{is_host && ' (вы)'}</GuestRow>
          </button>
        ) : (
          <GuestRow name={view.host.first_name} photo={view.host.user_photo_url} label="организатор">{is_host && ' (вы)'}</GuestRow>
        )}
        {guests.length > 0 ? guests.map((g, i) => (
          <GuestRow key={i} name={g.user_first_name} photo={g.user_photo_url} label={GUEST_LABEL[g.approval_status]}>
            {g.is_me && ' (вы)'}{g.plus_ones > 0 && ` +${g.plus_ones}`}
          </GuestRow>
        )) : (
          <div className="guest empty">{is_host ? 'Пока никто не ответил. Отправьте событие в чат — ответы появятся здесь.' : 'Пока никто не ответил. Будьте первым.'}</div>
        )}
      </div>

      {is_host && event.announcement && (
        <div className="group"><div className="pad">
          <p><b>Собрано из анонса{event.channel && !event.channel.startsWith('instagram:') ? ` в @${event.channel}` : ''}</b></p>
          <p className="from">Вы подтвердили событие как своё: новые анонсы его больше не меняют, а записавшиеся раньше уже в списке гостей. <a href={event.announcement.url} target="_blank" rel="noreferrer">Открыть анонс</a></p>
        </div></div>
      )}

      {view.feedback.count > 0 && (
        <>
          <h2>Отзывы · {view.feedback.average!.toFixed(1).replace('.', ',')} из 5 ({view.feedback.count})</h2>
          {view.feedback.items.length > 0 && (
            <div className="group">
              {view.feedback.items.map((f, i) => (
                <GuestRow key={i} name={f.user_first_name} photo={null} label={'★'.repeat(f.rating)}>
                  {f.comment && <>: {f.comment}</>}
                </GuestRow>
              ))}
            </div>
          )}
        </>
      )}
      </div>
      </div>

      <div className="main" data-off={!barShown || undefined} inert={!barShown}><div>{actions}</div></div>
    </>
  );
}
