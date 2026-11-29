// Разовый поиск людей. В каждом состоянии главное одно: до запуска — сцена «что будет», поле и кнопка; пока ищем —
// та же сцена в движении и обещание написать; после — люди, как сообщения в чате, и «Ответить».
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import type { HostSearch, HostSearchMatch, Wire } from '@yaswami/core';
import { HostSearchRunInput, peopleCount } from '@yaswami/core';
import { PeopleScene } from '../components/PeopleScene.tsx';
import { useViewed } from '../hooks/useViewed.ts';

interface Props {
  searches: Wire<HostSearch>[];
  matches: Wire<HostSearchMatch>[];
  /** Сколько разовых поисков ещё можно запустить. */
  runsLeft: number;
  /** Город организатора: в его чатах и ищем. */
  city: string;
  onRun: (query: string) => Promise<unknown>;
  onContact: (match: Wire<HostSearchMatch>) => void;
  toast: (text: string) => void;
}

export function PeopleScreen({ searches, matches, runsLeft, city, onRun, onContact, toast }: Props) {
  useViewed('host_searches_viewed');
  const hints = searches.filter((s) => s.status === 'suggested').map((s) => s.query);
  // Последний запущенный поиск — предмет экрана; Находки показываем по всем.
  const latest = searches.filter((s) => s.status !== 'suggested').at(-1);
  const searching = latest?.status === 'queued';

  return (
    <>
      <div className="top"><h1>Поиск людей</h1></div>
      {runsLeft > 0 ? <RunForm hints={hints} city={city} onRun={onRun} toast={toast} />
        : searching ? (
          <>
            <PeopleScene searching />
            <div className="people-say" role="status">
              <b>Ищем людей</b>
              <p>«{latest.query}»</p>
              <p>Напишем вам в Telegram, когда найдём.</p>
            </div>
          </>
        ) : latest && <Found query={latest.query} matches={matches} onContact={onContact} />}
      {runsLeft > 0 && matches.length > 0 && <Found query={null} matches={matches} onContact={onContact} />}
    </>
  );
}

function RunForm({ hints, city, onRun, toast }: { hints: string[]; city: string; onRun: Props['onRun']; toast: Props['toast'] }) {
  const { register, handleSubmit, setValue, formState: { isValid, isSubmitting } } = useForm({ resolver: zodResolver(HostSearchRunInput), mode: 'onChange', defaultValues: { query: '' } });
  const run = handleSubmit(async ({ query }) => {
    try {
      await onRun(query);
    } catch (e) {
      toast((e as Error).message);
    }
  });
  return (
    <form id="people-run" onSubmit={run} noValidate>
      <PeopleScene searching={false} />
      <p className="people-lead">Найдём тех, кто в чатах города {city} спрашивал о вашем</p>
      <div className="group people-ask">
        <textarea aria-label="Кого ищете" rows={2} maxLength={300} placeholder="Хотят научиться петь" {...register('query')} />
      </div>
      {hints.length > 0 && (
        <div className="chips people-hints" role="group" aria-label="Подсказки по вашим услугам">
          {hints.map((h) => <button key={h} type="button" className="chip" onClick={() => setValue('query', h, { shouldValidate: true })}>{h}</button>)}
        </div>
      )}
      <div className="main"><div>
        <button className="cta" type="submit" form="people-run" disabled={!isValid || isSubmitting}>{isSubmitting ? 'Запускаем…' : 'Найти людей'}</button>
        <p className="people-once">Поиск — один раз</p>
      </div></div>
    </form>
  );
}

const ago = (iso: string) => {
  const hours = Math.round((Date.now() - Date.parse(iso)) / 3600e3);
  return hours < 1 ? 'только что' : hours < 24 ? `${hours} ч` : `${Math.round(hours / 24)} дн.`;
};

function Found({ query, matches, onContact }: { query: string | null; matches: Wire<HostSearchMatch>[]; onContact: Props['onContact'] }) {
  if (!matches.length) {
    return (
      <div className="people-say">
        <b>Пока никого</b>
        <p>За две недели в чатах об этом не спрашивали.</p>
      </div>
    );
  }
  return (
    <>
      <div className="people-say left">
        <b>Нашли {peopleCount(matches.length)}</b>
        {query && <p>«{query}»</p>}
      </div>
      <div className="people-chat">
        {/* Свежие вопросы первыми: Находки разового поиска записываются разом, порядок записи ничего не значит. */}
        {[...matches].sort((a, b) => b.sent_at.localeCompare(a.sent_at)).map((m) => (
          <article key={m.id} className="tg-msg">
            <div className="tg-row">
              <Avatar match={m} />
              <div className="tg-bubble">
                <b data-c={m.author_id % 7}>{m.author_name}</b>
                <p>{m.text}</p>
                <time dateTime={m.sent_at}>{ago(m.sent_at)}</time>
              </div>
            </div>
            <button className="tg-reply" onClick={() => onContact(m)}>{m.author_username ? 'Ответить в Telegram' : 'Открыть сообщение'}</button>
          </article>
        ))}
      </div>
    </>
  );
}

/** Аватарка автора, как в Telegram: фото, а без него — первая буква на цвете, который Telegram дал бы по id. */
function Avatar({ match }: { match: Wire<HostSearchMatch> }) {
  const letter = [...match.author_name.trim()][0]?.toUpperCase() ?? '?';
  return match.author_photo_url
    ? <img className="tg-ava" src={match.author_photo_url} alt="" loading="lazy" />
    : <span className="tg-ava" data-c={match.author_id % 7} aria-hidden="true">{letter}</span>;
}
