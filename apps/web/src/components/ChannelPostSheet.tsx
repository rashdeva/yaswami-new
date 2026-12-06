import { useState } from 'react';
import { Drawer } from 'vaul';
import type { HostItem } from '@yaswami/core';
import { collectedTime } from '@yaswami/core';
import { dayLabel } from '../format.ts';

/** Подписи кнопки под постом, в одно нажатие. Ведут все на страницу — разное только слово. */
export const BUTTONS = ['📅 Расписание', '✍️ Записаться', '👤 Моя страница', '💬 Обо мне', '🧘 Мои занятия'];

/** Текст поста по умолчанию — расписание со страницы: ближайшие события и что человек ведёт. Человек правит его под себя. */
export function postText({ name, events, practices }: Pick<HostItem, 'name' | 'events' | 'practices'>): string {
  const soon = events.slice(0, 5).map((e) => `• ${dayLabel(e.starts_at)}, ${collectedTime(e.starts_at)} — ${e.title}`);
  const also = practices.length ? `${soon.length ? 'А ещё' : 'Веду'}: ${practices.map((p) => p.title).join(', ')}.` : '';
  if (!soon.length && !also) return `${name} — всё расписание теперь на одной странице 🌿\n\nБлижайшие занятия, события и услуги — в одном месте. Смотрите, когда удобно, и записывайтесь в пару нажатий 👇`;
  return [`${name} — расписание 🌿`, soon.join('\n'), also, 'Записывайтесь в пару нажатий 👇'].filter(Boolean).join('\n\n');
}

interface Props {
  open: boolean;
  host: Pick<HostItem, 'name' | 'events' | 'practices'>;
  onClose: () => void;
  /** Отдать готовый пост в Telegram: человек выберет свой канал. */
  onPublish: (post: { text: string; button_text: string }) => void;
}

/** Шторка «Опубликовать расписание»: текст поста и подпись кнопки, которая откроет страницу. */
export function ChannelPostSheet({ open, host, onClose, onPublish }: Props) {
  const [text, setText] = useState(() => postText(host));
  const [button, setButton] = useState(BUTTONS[0]!);
  const ready = text.trim() && button.trim();
  return (
    <Drawer.Root repositionInputs={false} open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Drawer.Portal>
        <Drawer.Overlay className="drawer-overlay" />
        <Drawer.Content className="drawer" aria-describedby={undefined}>
          <Drawer.Handle className="drawer-handle" />
          <Drawer.Title asChild><h2>Расписание в канал</h2></Drawer.Title>
          <div className="group"><div className="row tall">
            <textarea aria-label="Текст поста" value={text} onChange={(e) => setText(e.target.value)} rows={6} maxLength={1024} />
          </div></div>
          <h2 className="cap">Кнопка под постом</h2>
          <div className="group"><div className="row">
            <input aria-label="Текст кнопки" value={button} onChange={(e) => setButton(e.target.value)} maxLength={64} />
          </div></div>
          <div className="chips post-chips">
            {BUTTONS.map((b) => <button key={b} className="chip" aria-pressed={b === button} onClick={() => setButton(b)}>{b}</button>)}
          </div>
          <button className="cta post-send" disabled={!ready} onClick={() => onPublish({ text: text.trim(), button_text: button.trim() })}>Выбрать канал</button>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
