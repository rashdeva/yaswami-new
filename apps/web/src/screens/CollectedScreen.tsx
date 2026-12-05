import { useTopics } from '../hooks/useTopics.ts';
import { useEffect, useState } from 'react';
import { collectedIsPast, collectedPath, collectedShortDay, collectedTime, collectedWhen, datesCount, mapsUrl, repeatSchedule, repeatsIn, topicIcon, topicSlug } from '@yaswami/core';
import { track } from '../analytics.ts';
import { startLogin } from '../api.ts';
import { useCollectedEvent } from '../hooks/useCollectedEvent.ts';
import { useCollectedFeed } from '../hooks/useCollectedFeed.ts';
import { useCity } from '../hooks/useSession.ts';
import { useScrolledPast } from '../hooks/useScrolledPast.ts';
import { openExternal } from '../tg.ts';
import { collectedLink, placeLabel } from '../format.ts';
import { mediaLayout } from '../media.ts';
import { useHeroVideo } from '../hooks/useHeroVideo.ts';
import { MediaViewer } from '../components/MediaViewer.tsx';
import { shareCollectedEvent } from '../share.ts';
import { About } from '../components/About.tsx';
import { GuestRow } from '../components/GuestRow.tsx';
import { ShareButton } from '../components/ShareButton.tsx';

interface Props {
  id: string;
  /** Человек вошёл: его «Записаться» можно зафиксировать. */
  authed: boolean;
  /** Не вошёл, но на сайте можно войти через Telegram. */
  canLogin: boolean;
  signedUp: boolean;
  /** Событие можно подтвердить как своё: контактом в анонсе указан этот человек. */
  onClaim: (() => Promise<void>) | null;
  /** Организатор уже подтвердил событие: запись идёт через событие Ясвами. */
  onOpenEvent: (eventId: string) => void;
  /** Организатор в «Участниках»: его страница. */
  onOpenHost: (hostId: string) => void;
  /** Другое проведение того же регулярного занятия. */
  onOpenDate: (id: string) => void;
  onBack: (() => void) | null;
  toast: (text: string) => void;
}

/** Событие, собранное из открытого канала. Записывает на него организатор: мы фиксируем намерение и ведём к нему. */
export function CollectedScreen({ id, authed, canLogin, signedUp, onClaim, onOpenEvent, onOpenHost, onOpenDate, onBack, toast }: Props) {
  useTopics(); // иконки и цвета тем — из базы: перерисоваться, когда пришли
  const [claiming, setClaiming] = useState(false);
  const { event, failed, signUp: recordSignUp } = useCollectedEvent(id, authed, toast);
  // Другие даты того же регулярного занятия (ADR-0015) — из витрины города, она обычно уже загружена.
  const feed = useCollectedFeed().items ?? [];
  const repeats = event ? repeatsIn(event, feed) : null;
  const dates = repeats ? [repeats.event, ...repeats.later].sort((a, b) => a.starts_at.localeCompare(b.starts_at)) : [];
  // Город самого события, а не человека: в витрине есть и события соседних городов.
  const city = useCity().nameOf(event?.city_id ?? '');
  const [watch, barShown] = useScrolledPast();
  const heroVideo = useHeroVideo();
  const [viewing, setViewing] = useState<number | null>(null);

  useEffect(() => {
    if (event) document.title = `${event.title} — ${collectedWhen(event.starts_at)}, ${city}`;
  }, [event, city]);

  if (!event) {
    return failed ? (
      <div className="state">
        <b>🫥</b>
        <p>{failed.message}</p>
        {onBack && <button className="chip" onClick={onBack}>← Все события</button>}
      </div>
    ) : (
      <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>
    );
  }

  const past = collectedIsPast(event);
  const host = event.hosts?.[0];
  const where = [event.place, event.address].filter(Boolean).join(', ');
  const maps = mapsUrl(where, city);
  const { hero: postVideo, gallery } = mediaLayout(event.media);
  const cover = !!(event.cover_url || event.video_url || postVideo);

  // Кнопки сначала лежат в шапке; когда её прокрутили, их копия выезжает снизу.
  const actions = past ? null : (
    <div className="cta-row">
      <ShareButton onClick={() => shareCollectedEvent(id, collectedLink(id), `${event.title}\n${collectedWhen(event.starts_at)}, ${city}`, toast)} />
      {onClaim ? (
        <button
          className="cta"
          disabled={claiming}
          onClick={() => { setClaiming(true); void onClaim().finally(() => setClaiming(false)); }}
        >
          {claiming ? 'Минуту…' : 'Это моё событие'}
        </button>
      ) : (
        <button className="cta" onClick={signUp}>{signedUp && !event.claimed_event_id ? 'Написать организатору' : 'Записаться'}</button>
      )}
    </div>
  );

  function signUp() {
    track('signup_clicked', { collected_event_id: id, authed });
    if (event!.claimed_event_id) return onOpenEvent(event!.claimed_event_id);
    if (!authed && canLogin) {
      startLogin(`${collectedPath(id)}?signup=1`);
      return;
    }
    // Запись уходит в фоне, а ссылка открывается сразу: иначе браузер сочтёт новую вкладку всплывающим окном.
    if (authed && !signedUp) recordSignUp();
    track('host_contacted', { collected_event_id: id });
    openExternal(event!.signup_url);
  }

  return (
    <>
      <div className="ev-page">
      <div className={`hero${onBack ? '' : ' nb'}${cover ? ' cov' : ''}`} data-topic={topicSlug(event.topic)}>
        {/* Ролик без звука и по кругу: название и время поверх пишет сама шапка. Вертикальный ролик из анонса важнее
            нарисованного: его снял организатор. */}
        {postVideo
          ? <video ref={heroVideo.ref} className="bg" src={postVideo.url} poster={event.cover_url ?? undefined} autoPlay muted loop playsInline />
          : event.video_url
            ? <video className="bg" src={event.video_url} poster={event.cover_url ?? undefined} autoPlay muted loop playsInline />
            : event.cover_url && <img className="bg" src={event.cover_url} alt="" />}
        {postVideo && (
          <div className="vctl">
            <button onClick={heroVideo.togglePlay} aria-label={heroVideo.paused ? 'Смотреть' : 'Пауза'}>{heroVideo.paused ? '▶' : '❚❚'}</button>
            <button onClick={heroVideo.toggleSound} aria-label={heroVideo.muted ? 'Включить звук' : 'Выключить звук'}>{heroVideo.muted ? '🔇' : '🔊'}</button>
          </div>
        )}
        {cover && <img className="mark" src="/mark.svg" alt="" />}
        {onBack && <button className="back" onClick={onBack}>← Все события</button>}
        {!cover && <img className="emo" src={topicIcon(event.topic)} alt="" />}
        <div className="sum">
          {past && <small>Событие прошло</small>}
          {host && <HostByline name={host.name} photo_url={host.photo_url} onOpen={() => onOpenHost(host.id)} />}
          <h1>{event.title}</h1>
          <p className="when">{collectedWhen(event.starts_at)}</p>
          <p className="where"><a href={maps} target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); openExternal(maps); }}>📍 {placeLabel(where || city)}</a></p>
        </div>
        {actions && <div className="acts" ref={watch}>{actions}</div>}
      </div>
      <div className="ev-body">

      {dates.length > 1 && (
        <div className="group sched">
          <div className="meta">
            <div><span>🔁</span><b>Регулярное занятие</b></div>
            {repeatSchedule(dates).map((r) => <div key={r.days} className="sched-row"><span>{r.days}</span><span>{r.time}</span></div>)}
          </div>
          <details>
            <summary>Ещё {datesCount(dates.length - 1)}, до {collectedShortDay(dates.at(-1)!.starts_at)}</summary>
            {dates.map((e) => e.id === id ? (
              <div key={e.id} className="row now"><span>{collectedShortDay(e.starts_at)} · это занятие</span><span>{collectedTime(e.starts_at)}</span></div>
            ) : (
              <a key={e.id} className="row" href={collectedPath(e.id)} onClick={(click) => { if (click.metaKey || click.ctrlKey || click.shiftKey) return; click.preventDefault(); onOpenDate(e.id); }}>
                <span>{collectedShortDay(e.starts_at)}</span><span>{collectedTime(e.starts_at)} ›</span>
              </a>
            ))}
          </details>
        </div>
      )}
      {event.price && <div className="group"><div className="meta"><div><span>🎟</span><span>{event.price}</span></div></div></div>}
      {gallery.length > 0 && (
        <div className="media">
          {gallery.map((m, i) => (
            <button key={m.url} className={m.type} onClick={() => setViewing(i)} aria-label={m.type === 'video' ? 'Смотреть видео' : 'Открыть фото'}>
              {/* #t=0.1 — чтобы браузер показал первый кадр ролика, а не чёрный прямоугольник */}
              {m.type === 'video' ? <video src={`${m.url}#t=0.1`} muted playsInline preload="metadata" /> : <img src={m.url} alt="" loading="lazy" />}
            </button>
          ))}
        </div>
      )}
      {viewing !== null && <MediaViewer items={gallery} start={viewing} onClose={() => setViewing(null)} />}
      {event.description && <div className="group"><div className="meta"><div className="text">{event.description}</div></div></div>}
      {(event.popular || event.tags.length > 0) && (
        <p className="taglist">
          {event.popular && <span className="badge hot">Популярное</span>}
          {event.tags.map((t) => <span key={t}>#{t}</span>)}
        </p>
      )}
      <About what_happens={event.what_happens} for_whom={event.for_whom} beginner_friendly={event.beginner_friendly} takeaway={event.takeaway} />
      <h2>Участники</h2>
      <div className="group">
        {event.hosts?.map((h) => (
          <button key={h.id} className="plain" onClick={() => onOpenHost(h.id)}>
            <GuestRow name={h.name} photo={h.photo_url} label="организатор ›" />
          </button>
        ))}
        {!!event.signups_count && <div className="guest empty">Интересуются: {event.signups_count}. Записывает организатор.</div>}
      </div>

      <p className="note">
        {event.claimed_event_id
          ? 'Организатор принимает записи в Ясвами: ответьте «Пойду» — и вы в списке гостей.'
          : signedUp
            ? 'Вы отметили, что пойдёте. Место подтверждает организатор — напишите ему.'
            : event.signup_url.startsWith('https://ig.me/')
              ? 'Событие нашли в Instagram организатора. Записывает он сам: мы откроем его директ.'
              : 'Событие нашли в открытом канале. Записывает организатор: мы откроем чат с ним и готовым сообщением.'}
        {' '}<a href={event.source_url} target="_blank" rel="noreferrer">Исходный анонс</a>
      </p>
      {!event.claimed_event_id && !authed && canLogin && (
        <button className="quiet" onClick={() => { startLogin(collectedPath(id)); }}>Вы организатор? Войдите, чтобы принимать записи здесь</button>
      )}
      </div>
      </div>

      {actions && <div className="main" data-off={!barShown || undefined} inert={!barShown}><div>{actions}</div></div>}
    </>
  );
}

/** «От кого» над названием: аватар и имя организатора, нажатие — его страница. Аватара нет — первая буква имени. */
function HostByline({ name, photo_url, onOpen }: { name: string; photo_url: string | null; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <button className="by" onClick={onOpen}>
      {failed || !photo_url ? <span className="by-ava">{name[0]!.toUpperCase()}</span> : (
        // Telegram на скрытое фото отвечает 404 или пустой картинкой 1×1 — и то и другое «аватара нет».
        <img className="by-ava" src={photo_url} alt="" onError={() => setFailed(true)} onLoad={(e) => { if (e.currentTarget.naturalWidth < 2) setFailed(true); }} />
      )}
      <span>{name}</span>
      <span aria-hidden="true">›</span>
    </button>
  );
}
