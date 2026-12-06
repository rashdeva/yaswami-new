// Мой профиль — один для всех вошедших (ADR-0016): сверху своя страница, какой её видят другие (HostProfile), у гостя — вход.
// Справа сверху — «поделиться» и шестерёнка: город, темы, уведомления и выход — в настройках.
// Ниже, `children`, — управление: что подтвердить своим, аудитория, «Добавить». Мои записи — вкладка таббара.
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import type { CollectedEventItem, ProductItem } from '@yaswami/core';
import { Avatar } from '../components/Avatar.tsx';
import { ChannelPostSheet } from '../components/ChannelPostSheet.tsx';
import { HeroButton } from '../components/HeroButton.tsx';
import type { AddKind } from '../add.ts';
import { hostLink, reputation } from '../format.ts';
import { emptyPage, useHost } from '../hooks/useHosts.ts';
import { useViewed } from '../hooks/useViewed.ts';
import { postToChannel, shareLink } from '../share.ts';
import { HostProfile } from './HostProfile.tsx';
import { PeopleSearchCard } from '../components/PeopleSearchCard.tsx';

interface Props {
  /** Имя вошедшего; null — гость без входа. */
  name: string | null;
  /** Своя страница вошедшего; null — гость или страница ещё заводится. */
  hostId: string | null;
  city: string;
  /** Гостю: войти. null — войти здесь нельзя (вне Telegram без настроенного входа). */
  onLogin: (() => void) | null;
  /** Кнопка «назад» на странице; null — её рисует Telegram. */
  onBack: (() => void) | null;
  onSettings: () => void;
  /** Разовый поиск людей: открыт возможностью people_search, страница организатора не нужна; null — карточки нет. */
  onPeople: (() => void) | null;
  /** Отзывы о себе: ссылка для клиентов и бонус за отзыв — отдельным экраном. */
  onReviews: () => void;
  /** Добавить услугу или событие — экран «Добавить». */
  onAdd: (kind: AddKind) => void;
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  toast: (text: string) => void;
  /** Управление страницей — у вошедшего. */
  children?: ReactNode;
}

export function ProfileScreen({ name, hostId, city, onLogin, onBack, onSettings, onPeople, onReviews, onAdd, onOpenEvent, onOpenProduct, toast, children }: Props) {
  useViewed('profile_opened');
  useEffect(() => { document.title = 'Профиль — Я с вами'; }, []);
  const back = onBack && <button className="back" onClick={onBack}>← Все события</button>;
  const settings = <HeroButton icon="settings" label="Настройки" onClick={onSettings} />;
  // Поиск людей — сразу под шапкой; у организатора внутри его страницы (OwnHost), у остальных — под аватаркой.
  const people = onPeople && <PeopleSearchCard onOpen={onPeople} />;
  return (
    <>
      {hostId ? (
        <OwnHost id={hostId} city={city} back={back} settings={settings} onPeople={onPeople} onReviews={onReviews} onAdd={onAdd} onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct} toast={toast}
          fallback={<><Plain name={name} city={city} back={back} settings={settings} />{people}</>} />
      ) : <><Plain name={name} city={city} back={back} settings={settings} />{people}</>}

      {!name && (
        <div className="state">
          <p>Войдите, чтобы видеть свои события, выбрать темы и получать уведомления в Telegram.</p>
          {onLogin ? <button className="chip" onClick={onLogin}>Войти через Telegram</button> : <p>Откройте приложение в Telegram.</p>}
        </div>
      )}
      {children}
    </>
  );
}

/** Шапка без страницы: гость, страница ещё заводится или её скрыла команда. Аватарка из Telegram, имя и город. */
function Plain({ name, city, back, settings }: { name: string | null; city: string; back: ReactNode; settings: ReactNode }) {
  return (
    <div className={`hero${back ? '' : ' nb'}`}>
      {back}
      <div className="tools">{settings}</div>
      <Avatar big />
      <small>{city}</small>
      <h1>{name ?? 'Гость'}</h1>
    </div>
  );
}

interface OwnHostProps {
  id: string;
  city: string;
  back: ReactNode;
  settings: ReactNode;
  onPeople: (() => void) | null;
  onReviews: () => void;
  onAdd: (kind: AddKind) => void;
  fallback: ReactNode;
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  toast: (text: string) => void;
}

/** Пустая страница: что добавить, чтобы её увидели в «Услугах». */
function FillPage({ onAdd }: { onAdd: (kind: AddKind) => void }) {
  return (
    <div className="group fill-page">
      <b>Наполните страницу</b>
      <small>Добавьте, что вы ведёте, — и её увидят в «Услугах» и поиске.</small>
      {FILL.map(([kind, label]) => (
        <button key={kind} className="row" onClick={() => onAdd(kind)}><span className="grow">{label}</span><span className="chev" aria-hidden="true">›</span></button>
      ))}
    </div>
  );
}
const FILL: [AddKind, string][] = [['service', 'Добавить услугу'], ['event', 'Добавить событие']];

/** Страница — как её видят другие; «поделиться» ссылкой — значок в шапке, пост в канал — «Опубликовать расписание». */
function OwnHost({ id, city, back, settings, onPeople, onReviews, onAdd, fallback, onOpenEvent, onOpenProduct, toast }: OwnHostProps) {
  const { host, loaded, failed } = useHost(id);
  const [posting, setPosting] = useState(false);
  // Страницы нет (профиль отклонён командой) — профиль как у всех.
  if (failed) return fallback;
  if (!host) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  const share = () => shareLink(hostLink(id), `${host.name} — ${city}`, toast);
  return (
    <HostProfile host={host} loaded={loaded} city={city} own events onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct}
      back={back}
      tools={<><HeroButton icon="share" label="Поделиться профилем" onClick={share} />{settings}</>}
      lead={(
        <>
          <button className="cta alt schedule-cta" onClick={() => setPosting(true)}>Опубликовать расписание</button>
          {emptyPage(host) && <FillPage onAdd={onAdd} />}
          {onPeople && <PeopleSearchCard onOpen={onPeople} />}
          <button className="group people-card row-card" onClick={onReviews}>
            <span className="grow"><b>Отзывы</b><small>{reputation(host.feedback) ?? 'Ссылка для клиентов и бонус за отзыв'}</small></span>
            <span className="chev" aria-hidden="true">›</span>
          </button>
          <ChannelPostSheet key={String(loaded)} open={posting} host={host} onClose={() => setPosting(false)}
            onPublish={(post) => { setPosting(false); postToChannel(id, hostLink(id), post, toast); }} />
        </>
      )} />
  );
}
