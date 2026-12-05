import { track } from '../analytics.ts';
import { useHostSelf } from '../hooks/useHostFeedback.ts';
import { openExternal } from '../tg.ts';

/**
 * Пост в канал: организатору на своей странице — «Опубликовать расписание в своём канале». Кнопка открывает выбор
 * канала в Telegram и добавляет бота админом; дальше всё в боте — превью поста и «Опубликовать».
 */
export function ChannelPostCard() {
  const { self } = useHostSelf(true);
  if (!self?.channel_connect_url) return null;
  const url = self.channel_connect_url;
  return (
    <section className="suggest">
      <b>Расскажите о себе в своём канале</b>
      <p>Добавьте бота в канал админом — он пришлёт готовый пост: «теперь мы в „Я с вами“», ближайшие события и одна кнопка на расписание. Опубликуете и закрепите в одно нажатие.</p>
      <button className="cta alt" onClick={() => { track('host_channel_connect_opened', { host_id: self.host_id }); openExternal(url); }}>Опубликовать расписание в канале</button>
    </section>
  );
}
