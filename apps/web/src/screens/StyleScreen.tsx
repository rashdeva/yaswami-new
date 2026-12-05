// Стиль страницы организатора (CONTEXT.md): акцентный цвет и логотип, с живым превью шапки. Подбор по каналу — ИИ
// предлагает цвета по логотипу и публикациям канала и берёт аватар канала как логотип; сохраняет организатор сам.
import { useEffect } from 'react';
import { topicIcon, topicSlug } from '@yaswami/core';
import { Brand } from '../brand.ts';
import { useHostStyle } from '../hooks/useHostStyle.ts';
import { useViewed } from '../hooks/useViewed.ts';

interface Props {
  hostId: string;
  city: string;
  /** Кнопка «назад» на странице; null — её рисует Telegram. */
  onBack: (() => void) | null;
}

export function StyleScreen({ hostId, city, onBack }: Props) {
  const style = useHostStyle(hostId);
  useViewed('host_style_opened', hostId);
  useEffect(() => { document.title = 'Стиль страницы — Я с вами'; }, []);
  const { host, draft } = style;
  if (!host || !draft) return <div className="state"><div className="spinner" role="status" aria-label="Загрузка" /></div>;
  const topic = host.topics[0];
  const telegramPhoto = `https://t.me/i/userpic/320/${host.username}.jpg`;

  return (
    <>
      <div className="top">
        {onBack && <button className="chip" onClick={onBack}>← Профиль</button>}
        <h1>Стиль страницы</h1>
      </div>
      <p className="note lead">Цвет кнопок и шапки и логотип на вашей странице. Так гости узнают вас среди других.</p>

      {/* Превью: шапка страницы с черновиком стиля; гости увидят его после «Сохранить». */}
      <Brand tint={draft.tint_color}>
        <div className="hero nb" data-topic={topicSlug(topic)} aria-label="Превью шапки" inert>
          <img className="emo face" src={draft.avatar_url ?? telegramPhoto} alt="" referrerPolicy="no-referrer" style={{ borderRadius: '50%', objectFit: 'cover' }}
            onError={(e) => { e.currentTarget.src = topicIcon(topic); e.currentTarget.style.borderRadius = '0'; }} />
          <small>{[city, ...host.topics].join(' · ')}</small>
          <h1>{host.name}</h1>
          <div className="acts"><div className="cta-row"><button className="cta">Связаться</button></div></div>
        </div>
        <div className="profile-share" inert><button className="cta alt">Поделиться профилем</button></div>
      </Brand>

      {host.channel_url && (
        <div className="profile-share">
          <button className="cta alt" disabled={style.suggesting} onClick={() => style.suggest()}>
            {style.suggesting ? 'Смотрим канал…' : '✨ Подобрать стиль по каналу'}
          </button>
        </div>
      )}

      <h2>Цвет</h2>
      <div className="group">
        <div className="swatches">
          <button className="none" aria-label="Без цвета" aria-pressed={draft.tint_color === null} onClick={() => style.setTint(null)} />
          {style.colors.map((c) => (
            <button key={c} style={{ background: c }} aria-label={c} aria-pressed={draft.tint_color === c} onClick={() => style.setTint(c)} />
          ))}
          {/* Свой цвет — системная палитра браузера */}
          <label style={{ background: 'conic-gradient(red, yellow, lime, cyan, blue, magenta, red)' }} aria-label="Свой цвет">
            <input type="color" value={draft.tint_color ?? '#007aff'} onChange={(e) => style.setTint(e.target.value)} />
          </label>
        </div>
      </div>

      <h2>Логотип</h2>
      <div className="group">
        <div className="logo-row">
          <img src={draft.avatar_url ?? telegramPhoto} alt="" referrerPolicy="no-referrer" />
          <label className="chip">
            {style.uploading ? 'Загружаем…' : 'Загрузить'}
            <input type="file" accept="image/*" hidden disabled={style.uploading} onChange={(e) => { const f = e.target.files?.[0]; if (f) style.upload(f); e.target.value = ''; }} />
          </label>
          {draft.avatar_url && <button className="chip" onClick={() => style.setAvatar(null)}>Фото из Telegram</button>}
        </div>
      </div>

      {style.failed ? <p className="note" role="alert">{style.failed.message}</p>
        : <p className="note">{style.saved && !style.dirty ? 'Сохранено — гости уже видят новый стиль.' : 'Текст на кнопках станет белым или чёрным — каким его лучше видно.'}</p>}
      <div className="profile-share">
        <button className="cta" disabled={!style.dirty || style.saving} onClick={() => style.save()}>{style.saving ? 'Сохраняем…' : 'Сохранить'}</button>
      </div>
    </>
  );
}
