// Настройки профиля: о себе, город, мои темы, уведомления бота и выход. Гостю без входа — город и приглашение войти.
import { useEffect, useState } from 'react';
import type { HostSelf, Notification } from '@yaswami/core';
import { HOST_NAME_MAX, HOST_SUMMARY_MAX, topicIcon } from '@yaswami/core';
import { useHostSelf } from '../hooks/useHostFeedback.ts';
import { useNotifications } from '../hooks/useNotifications.ts';
import { useCity } from '../hooks/useSession.ts';
import { useTopicSubscription } from '../hooks/useTopicSubscription.ts';
import { useTopics } from '../hooks/useTopics.ts';
import { useViewed } from '../hooks/useViewed.ts';

/** Уведомления и для кого они: организаторские показываем только организатору. */
const NOTIFICATIONS: { kind: Notification; title: string; host?: boolean }[] = [
  { kind: 'topic_digest', title: 'Новые события по моим темам' },
  { kind: 'rsvp_confirmed', title: 'Подтверждение записи' },
  { kind: 'feedback_request', title: 'Вопрос «как прошло» после события или услуги' },
  { kind: 'guest_registered', title: 'Новые гости на моих событиях', host: true },
  { kind: 'feedback_received', title: 'Отзывы на мои события и услуги', host: true },
  { kind: 'people_found', title: 'Кого нашёл поиск людей', host: true },
];

interface Props {
  /** Вошёл: показать темы, уведомления и выход. */
  authed: boolean;
  /** Организатор: показать и его уведомления. */
  host: boolean;
  /** Гостю: войти. null — войти здесь нельзя (вне Telegram без настроенного входа). */
  onLogin: (() => void) | null;
  /** Выйти на сайте; null — в Telegram, там выходить не из чего. */
  onLogout: (() => void) | null;
  /** Кнопка «назад» на странице; null — её рисует Telegram. */
  onBack: (() => void) | null;
}

export function SettingsScreen({ authed, host, onLogin, onLogout, onBack }: Props) {
  const city = useCity();
  useViewed('settings_opened');
  useEffect(() => { document.title = 'Настройки — Я с вами'; }, []);
  return (
    <>
      <div className="top">
        {onBack && <button className="chip" onClick={onBack}>← Профиль</button>}
        <h1>Настройки</h1>
      </div>

      {authed && <AboutMe />}

      <h2>Город</h2>
      <div className="group">
        <label className="row">
          <span>📍</span>
          <select aria-label="Город" value={city.city_id} onChange={(e) => city.set(e.target.value)}>
            {city.cities.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      </div>

      {authed ? <Subscriptions host={host} /> : (
        <div className="state">
          <p>Войдите, чтобы выбрать темы и получать уведомления в Telegram.</p>
          {onLogin ? <button className="chip" onClick={onLogin}>Войти через Telegram</button> : <p>Откройте приложение в Telegram.</p>}
        </div>
      )}
      {authed && onLogout && <div className="group logout"><button className="row del" onClick={onLogout}>Выйти</button></div>}
    </>
  );
}

/** Имя и «о себе» на своей странице: их видят другие. Сохраняется кнопкой. */
function AboutMe() {
  const { self, save, saving, saved, failed } = useHostSelf(true);
  if (!self) return null;
  return <AboutForm key={self.host_id} self={self} saving={saving} saved={saved} failed={failed?.message} onSave={save} />;
}

function AboutForm({ self, saving, saved, failed, onSave }: { self: HostSelf; saving: boolean; saved: boolean; failed?: string; onSave: (input: { name: string; summary: string | null }) => void }) {
  const [name, setName] = useState(self.name);
  const [summary, setSummary] = useState(self.summary ?? '');
  const changed = name.trim() !== self.name || summary.trim() !== (self.summary ?? '');
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSave({ name: name.trim(), summary: summary.trim() || null }); }}>
      <h2>О себе</h2>
      <div className="group">
        <label className="row"><span>Имя</span><input value={name} onChange={(e) => setName(e.target.value)} maxLength={HOST_NAME_MAX} required /></label>
        <div className="row tall">
          <textarea aria-label="О себе" placeholder="Чем занимаетесь, что ведёте — это увидят на вашей странице" value={summary} onChange={(e) => setSummary(e.target.value)} rows={3} maxLength={HOST_SUMMARY_MAX} />
        </div>
      </div>
      {failed && <p className="note" role="alert">{failed}</p>}
      {(changed || saving) && <div className="pad"><button className="cta" type="submit" disabled={saving || !name.trim()}>{saving ? 'Сохраняем…' : 'Сохранить'}</button></div>}
      {saved && !changed && <p className="note">Сохранено.</p>}
    </form>
  );
}

/** Темы и уведомления вошедшего: каждое нажатие сохраняется сразу. */
function Subscriptions({ host }: { host: boolean }) {
  const all = useTopics();
  const subscription = useTopicSubscription();
  const notifications = useNotifications();
  const picked = subscription.topics ?? [];
  const toggleTopic = (t: string) => void subscription.save(picked.includes(t) ? picked.filter((x) => x !== t) : [...picked, t]).catch(() => {});
  return (
    <>
      <h2>Мои темы</h2>
      <p className="note lead">О новых событиях по этим темам бот напишет в Telegram, не чаще раза в день.</p>
      <div className="chips wrap">
        {all.map((t) => (
          <button key={t} className="chip" aria-pressed={picked.includes(t)} disabled={subscription.saving} onClick={() => toggleTopic(t)}>
            <img src={topicIcon(t)} alt="" />{t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {subscription.failed && <p className="note" role="alert">{subscription.failed.message}</p>}

      <h2>Уведомления</h2>
      <div className="group">
        {NOTIFICATIONS.filter((n) => host || !n.host).map((n) => (
          <label key={n.kind} className="row switch">
            <span>{n.title}</span>
            <input type="checkbox" role="switch" checked={!notifications.muted.includes(n.kind)} onChange={() => notifications.toggle(n.kind)} />
          </label>
        ))}
      </div>
      {notifications.failed && <p className="note" role="alert">{notifications.failed.message}</p>}
    </>
  );
}
