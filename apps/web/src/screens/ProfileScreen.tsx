// Мой профиль — один для всех вошедших (ADR-0016): сверху своя страница, какой её видят другие (HostProfile), у гостя — вход.
// Справа сверху — «поделиться» и шестерёнка: город, темы, уведомления и выход — в настройках.
// Ниже, `children`, — мои события у вошедшего.
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import type { CollectedEventItem, ProductItem } from '@yaswami/core';
import { Avatar } from '../components/Avatar.tsx';
import { ChannelPostSheet } from '../components/ChannelPostSheet.tsx';
import { HeroButton } from '../components/HeroButton.tsx';
import { hostLink } from '../format.ts';
import { useHost } from '../hooks/useHosts.ts';
import { useViewed } from '../hooks/useViewed.ts';
import { shareHost } from '../share.ts';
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
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  toast: (text: string) => void;
  /** Мои события — у вошедшего. */
  children?: ReactNode;
}

export function ProfileScreen({ name, hostId, city, onLogin, onBack, onSettings, onPeople, onOpenEvent, onOpenProduct, toast, children }: Props) {
  useViewed('profile_opened');
  useEffect(() => { document.title = 'Профиль — Я с вами'; }, []);
  const back = onBack && <button className="back" onClick={onBack}>← Все события</button>;
  const settings = <HeroButton icon="settings" label="Настройки" onClick={onSettings} />;
  // Поиск людей — сразу под шапкой; у организатора внутри его страницы (OwnHost), у остальных — под аватаркой.
  const people = onPeople && <PeopleSearchCard onOpen={onPeople} />;
  return (
    <>
      {hostId ? (
        <OwnHost id={hostId} city={city} back={back} settings={settings} onPeople={onPeople} onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct} toast={toast}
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
  fallback: ReactNode;
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  toast: (text: string) => void;
}

/** Страница организатора — как её видят другие, с «Поделиться профилем»; её события — в «Моих событиях» ниже. */
function OwnHost({ id, city, back, settings, onPeople, fallback, onOpenEvent, onOpenProduct, toast }: OwnHostProps) {
  const { host, loaded, failed } = useHost(id);
  const [posting, setPosting] = useState(false);
  // Страницы нет (профиль отклонён командой) — профиль как у всех.
  if (failed) return fallback;
  if (!host) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  const share = () => shareHost(id, hostLink(id), `${host.name} — ${city}`, toast);
  return (
    <HostProfile host={host} loaded={loaded} city={city} own events={false} onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct}
      back={back}
      tools={<><HeroButton icon="share" label="Поделиться профилем" onClick={share} />{settings}</>}
      lead={(
        <>
          {onPeople && <PeopleSearchCard onOpen={onPeople} />}
          {!host.practices.length && !host.products.length && !host.events.length && (
            <p className="note">Страница пока пустая: добавьте услугу, товар или событие — и её увидят в «Услугах».</p>
          )}
          <div className="profile-share">
            <button className="cta alt" onClick={share}>Поделиться профилем</button>
            <button className="cta alt" onClick={() => setPosting(true)}>Опубликовать пост в канал</button>
          </div>
          <ChannelPostSheet open={posting} name={host.name} onClose={() => setPosting(false)}
            onPublish={(post) => { setPosting(false); shareHost(id, hostLink(id), post.text, toast, post); }} />
        </>
      )} />
  );
}
