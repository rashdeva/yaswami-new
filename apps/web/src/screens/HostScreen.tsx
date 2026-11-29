import { useEffect } from 'react';
import type { CollectedEventItem, ProductItem } from '@yaswami/core';
import { track } from '../analytics.ts';
import { ApiError } from '../api.ts';
import { HeroButton } from '../components/HeroButton.tsx';
import { hostLink } from '../format.ts';
import { useHost } from '../hooks/useHosts.ts';
import { useViewed } from '../hooks/useViewed.ts';
import { shareLink } from '../share.ts';
import { openExternal } from '../tg.ts';
import { HostProfile } from './HostProfile.tsx';

interface Props {
  id: string;
  city: string;
  onOpenEvent: (event: CollectedEventItem) => void;
  onOpenProduct: (product: ProductItem) => void;
  onBack: (() => void) | null;
  /** Человек смотрит собственную страницу (по id организатора): вместо «Оставить отзыв» — ссылка для клиентов и бонус за отзыв. */
  own: (hostId: string) => boolean;
  /** Страницы по этому адресу нет: куда уйти. Без него — сообщение об ошибке. */
  onGone?: () => void;
  toast: (text: string) => void;
}

/** Страница организатора или мастера: кто это, что ведёт, что продаёт, ближайшие события и как ему написать. */
export function HostScreen({ id, city, onOpenEvent, onOpenProduct, onBack, own, onGone, toast }: Props) {
  const { host, loaded, failed } = useHost(id);
  useViewed('host_viewed', id);
  useEffect(() => { if (host) document.title = `${host.name} — ${city}, Я с вами`; }, [host, city]);
  // Уходим только когда страницы точно нет; сбой сети — не повод уводить человека с адреса, который он открыл.
  const gone = failed instanceof ApiError && failed.code === 'not_found';
  useEffect(() => { if (gone) onGone?.(); }, [gone, onGone]);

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

  // Свою страницу мастер видит без «Написать»: писать самому себе незачем.
  const contact = own(host.id) ? undefined : host.page.blocks.find((b) => b.type === 'contact');
  return (
    <>
      <HostProfile host={host} loaded={loaded} city={city} own={own(host.id)} events onOpenEvent={onOpenEvent} onOpenProduct={onOpenProduct}
        back={onBack && <button className="back" onClick={onBack}>← Назад</button>}
        tools={<HeroButton icon="share" label="Поделиться" onClick={() => shareLink(host.slug ? host.url : hostLink(host.id), `${host.name} — ${city}`, toast)} />} />

      {/* «Написать» — блок страницы: организатор может убрать его или подписать кнопку по-своему. */}
      {contact && <div className="main"><div>
        <button className="cta" onClick={() => { track('host_contacted', { host_id: host.id }); openExternal(host.contact_url); }}>{contact.label ?? 'Написать'}</button>
        {(host.channel_url || host.instagram_handle) && (
          <div className="cta-row">
            {host.channel_url && <button className="cta alt" onClick={() => { track('host_channel_opened', { host_id: host.id }); openExternal(host.channel_url!); }}>Канал</button>}
            {host.instagram_handle && <button className="cta alt" onClick={() => { track('host_instagram_opened', { host_id: host.id }); openExternal(`https://instagram.com/${host.instagram_handle}`); }}>Instagram</button>}
          </div>
        )}
      </div></div>}
    </>
  );
}
