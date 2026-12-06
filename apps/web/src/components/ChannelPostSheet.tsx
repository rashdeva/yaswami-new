import { useState } from 'react';
import { Drawer } from 'vaul';

/** Подписи кнопки под постом, в одно нажатие. Ведут все на страницу мастера — разное только слово. */
export const BUTTONS = ['📅 Расписание', '✍️ Записаться', '👤 Моя страница', '💬 Обо мне', '🧘 Мои занятия'];

/** Текст поста по умолчанию: мастер правит его под себя. */
export const postText = (name: string) => `${name} — всё расписание теперь на одной странице 🌿

Ближайшие занятия, события и услуги — в одном месте. Смотрите, когда удобно, и записывайтесь в пару нажатий 👇`;

interface Props {
  open: boolean;
  name: string;
  onClose: () => void;
  /** Отдать готовый пост в Telegram: человек выберет свой канал. */
  onPublish: (post: { text: string; button_text: string }) => void;
}

/** Шторка «Пост в канал»: текст поста и подпись кнопки, которая откроет страницу мастера. */
export function ChannelPostSheet({ open, name, onClose, onPublish }: Props) {
  const [text, setText] = useState(() => postText(name));
  const [button, setButton] = useState(BUTTONS[0]!);
  const ready = text.trim() && button.trim();
  return (
    <Drawer.Root repositionInputs={false} open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Drawer.Portal>
        <Drawer.Overlay className="drawer-overlay" />
        <Drawer.Content className="drawer" aria-describedby={undefined}>
          <Drawer.Handle className="drawer-handle" />
          <Drawer.Title asChild><h2>Пост в канал</h2></Drawer.Title>
          <div className="group"><div className="row tall">
            <textarea aria-label="Текст поста" value={text} onChange={(e) => setText(e.target.value)} rows={6} maxLength={1024} />
          </div></div>
          <h2 className="cap">Кнопка под постом</h2>
          <div className="group"><div className="row">
            <input aria-label="Текст кнопки" value={button} onChange={(e) => setButton(e.target.value)} maxLength={64} />
          </div></div>
          <div className="chips wrap">
            {BUTTONS.map((b) => <button key={b} className="chip" aria-pressed={b === button} onClick={() => setButton(b)}>{b}</button>)}
          </div>
          <button className="cta" disabled={!ready} onClick={() => onPublish({ text: text.trim(), button_text: button.trim() })}>Выбрать канал</button>
          <p className="note">Кнопка откроет вашу страницу в Ясвами. Пост уйдёт в канал, где вы админ.</p>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
