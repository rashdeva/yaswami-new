// Настройки организатора в общих настройках профиля: как его видят гости (портрет, имя, пара фраз о себе)
// и переходы к его странице — оформление и блоки, значки. Один вход на всё — шестерёнка в профиле.
import { useRef, useState } from 'react';
import type { HostSelf } from '@yaswami/core';
import { HOST_BADGES, HOST_NAME_MAX, HOST_SUMMARY_MAX } from '@yaswami/core';
import { useHostSelf } from '../hooks/useHostFeedback.ts';
import { useHost } from '../hooks/useHosts.ts';
import { toJpegDataUrl } from '../image.ts';

interface Props {
  /** Оформление и блоки страницы; null — возможность не открыта. */
  onEditPage: (() => void) | null;
  onBadges: () => void;
}

export function HostSelfSettings({ onEditPage, onBadges }: Props) {
  const { self, save, saving, failed } = useHostSelf(true);
  if (!self) return null;
  return <Form key={self.host_id} self={self} saving={saving} failed={failed} save={save} onEditPage={onEditPage} onBadges={onBadges} />;
}

interface FormProps extends Props {
  self: HostSelf;
  saving: boolean;
  failed: Error | null;
  save: ReturnType<typeof useHostSelf>['save'];
}

function Form({ self, saving, failed, save, onEditPage, onBadges }: FormProps) {
  const { host } = useHost(self.host_id);
  const [name, setName] = useState(self.name);
  const [summary, setSummary] = useState(self.summary ?? '');
  // Новый портрет до сохранения: data URL; null — вернуть фото из Telegram; undefined — не трогали.
  const [avatar, setAvatar] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const changed = name.trim() !== self.name || summary.trim() !== (self.summary ?? '') || avatar !== undefined;
  const edit = <T,>(set: (value: T) => void) => (value: T) => { setSaved(false); set(value); };
  const pick = async (picked: File | undefined) => {
    if (!picked) return;
    try {
      edit(setAvatar)(await toJpegDataUrl(picked));
      setError(null);
    } catch {
      setError('Не получилось открыть эту картинку — попробуйте другую');
    }
  };
  const submit = () => {
    if (!name.trim()) return setError('Имя не может быть пустым');
    setError(null);
    save({ name: name.trim(), summary: summary.trim() || null, ...(avatar !== undefined ? { avatar_url: avatar } : {}) }, { onSuccess: () => { setAvatar(undefined); setSaved(true); } });
  };

  return (
    <>
      <h2>Как вас видят гости</h2>
      <div className="group">
        <div className="row self-photo">
          <img src={avatar ?? (avatar === null ? `https://t.me/i/userpic/320/${host?.username ?? ''}.jpg` : self.photo_url)} alt="" referrerPolicy="no-referrer" />
          <span className="grow">
            <button type="button" className="link" onClick={() => file.current?.click()}>Сменить фото</button>
            {(self.has_avatar || avatar) && avatar !== null && <button type="button" className="link" onClick={() => edit(setAvatar)(null)}>Вернуть из Telegram</button>}
          </span>
          <input ref={file} type="file" accept="image/*" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
        </div>
        <div className="row">
          <label htmlFor="self-name">Имя</label>
          <input id="self-name" value={name} maxLength={HOST_NAME_MAX} onChange={(e) => edit(setName)(e.target.value)} />
        </div>
        <div className="row tall">
          <label htmlFor="self-summary">О себе</label>
          <textarea id="self-summary" value={summary} maxLength={HOST_SUMMARY_MAX} placeholder="Чем вы занимаетесь и для кого" onChange={(e) => edit(setSummary)(e.target.value)} />
        </div>
        {(changed || saving) && <button type="button" className="row add" disabled={saving} onClick={submit}>{saving ? 'Сохраняем…' : 'Сохранить'}</button>}
      </div>
      {(error ?? failed?.message) && <p className="note" role="alert">{error ?? failed?.message}</p>}
      {saved && !changed && <p className="note" role="status">Сохранено</p>}

      <h2>Моя страница</h2>
      <div className="group">
        {onEditPage && <button type="button" className="row nav" onClick={onEditPage}><span className="grow">Оформление и блоки</span><span aria-hidden="true">›</span></button>}
        <button type="button" className="row nav" onClick={onBadges}>
          <span className="grow">Значки</span>
          <span className="hint">{host ? `${host.badges.length} из ${HOST_BADGES.length}` : ''}</span>
          <span aria-hidden="true">›</span>
        </button>
      </div>
    </>
  );
}
