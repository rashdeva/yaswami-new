import { useEffect } from 'react';
import type { CollectedEventItem, ProductItem } from '@yaswami/core';
import { track } from '../analytics.ts';
import { Brand } from '../brand.ts';
import { HeroButton } from '../components/HeroButton.tsx';
import { hostLink } from '../format.ts';
import { useHost } from '../hooks/useHosts.ts';
import { useScrolledPast } from '../hooks/useScrolledPast.ts';
import { useViewed } from '../hooks/useViewed.ts';
import { shareLink } from '../share.ts';
import { openExternal } from '../tg.ts';
import { HostProfile } from './HostProfile.tsx';

// Значки на кнопках связи, цветом текста кнопки.
const telegramIcon = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
    <path d="M21.94 4.3 18.7 19.6c-.24 1.08-.88 1.35-1.79.84l-4.94-3.64-2.38 2.29c-.26.26-.48.48-.99.48l.35-5.02 9.14-8.26c.4-.35-.09-.55-.62-.2L6.17 13.2 1.3 11.68c-1.06-.33-1.08-1.06.22-1.57L20.55 2.8c.88-.33 1.65.2 1.39 1.5z" />
  </svg>
);
// Мегафон — так Telegram обозначает каналы.
const channelIcon = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3 11 18-5v12L3 14v-3z" />
    <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
  </svg>
);
const instagramIcon = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="5" />
    <circle cx="12" cy="12" r="4" />
    <circle cx="17.5" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

interface Props {
  id: string;
  city: string;
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  onBack: (() => void) | null;
  /** Человек смотрит собственную страницу: вместо «Оставить отзыв» — ссылка для клиентов и бонус за отзыв. */
  own: boolean;
  toast: (text: string) => void;
}

/** Страница организатора или мастера: кто это, что ведёт, что продаёт, ближайшие события и как ему написать. */
export function HostScreen({ id, city, onOpenEvent, onOpenProduct, onBack, own, toast }: Props) {
  const { host, loaded, failed } = useHost(id);
  useViewed('host_viewed', id);
  const [watch, barShown] = useScrolledPast();
  useEffect(() => { if (host) document.title = `${host.name} — ${city}, Я с вами`; }, [host, city]);

  if (!host) {
    return failed ? (
      <div className="state">
        <b>🫥</b>
        <p>{failed.message}</p>
        {onBack && <button className="chip" onClick={onBack}>← Назад</button>}
      </div>
    ) : (
      <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>
    );
  }

  // Кнопки сначала лежат в шапке; когда её прокрутили, их копия выезжает снизу — как на странице события.
  // Канал и Instagram — круглые значки слева, как «Поделиться» у события; главное действие — справа.
  const actions = (
    <div className="cta-row">
      {host.channel_url && <button className="cta alt share" aria-label="Канал в Telegram" onClick={() => { track('host_channel_opened', { host_id: id }); openExternal(host.channel_url!); }}>{channelIcon}</button>}
      {host.instagram_handle && <button className="cta alt share" aria-label="Instagram" onClick={() => { track('host_instagram_opened', { host_id: id }); openExternal(`https://instagram.com/${host.instagram_handle}`); }}>{instagramIcon}</button>}
      {/* contact_url организатора — всегда его чат в Telegram (t.me/<username>) */}
      <button className="cta ico" onClick={() => { track('host_contacted', { host_id: id }); openExternal(host.contact_url); }}>{telegramIcon}Связаться</button>
    </div>
  );

  return (
    <Brand tint={host.tint_color}>
      <HostProfile host={host} loaded={loaded} city={city} own={own} events onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct}
        back={onBack && <button className="back" onClick={onBack}>← Назад</button>}
        tools={<HeroButton icon="share" label="Поделиться" onClick={() => shareLink(hostLink(id), `${host.name} — ${city}`, toast)} />}
        acts={<div className="acts" ref={watch}>{actions}</div>} />

      <div className="main" data-off={!barShown || undefined} inert={!barShown}><div>{actions}</div></div>
    </Brand>
  );
}
