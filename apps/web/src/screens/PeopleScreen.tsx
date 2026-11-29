// Разовый поиск людей. У экрана три состояния, и в каждом главное одно: до запуска — поле «кого ищете» и кнопка
// внизу; пока сборщик ищет — карточка с запросом и ходом поиска; после — сами люди, их сообщения и «Написать».
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import type { HostSearch, HostSearchMatch, Wire } from '@yaswami/core';
import { HostSearchRunInput } from '@yaswami/core';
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
  const started = searches.filter((s) => s.status !== 'suggested');
  // Последний запущенный поиск — предмет экрана; Находки показываем по всем.
  const latest = started.at(-1);
  const canRun = runsLeft > 0;

  return (
    <>
      <div className="top">
        <h1>Поиск людей</h1>
        <p>Найдём тех, кто за последние две недели спрашивал в чатах города {city} о том, что вы делаете.</p>
      </div>

      {canRun && <RunForm hints={hints} runsLeft={runsLeft} onRun={onRun} toast={toast} />}
      {!canRun && latest?.status === 'queued' && <Searching query={latest.query} city={city} />}
      {!canRun && latest && latest.status !== 'queued' && <Found query={latest.query} matches={matches} city={city} onContact={onContact} />}
      {canRun && matches.length > 0 && <Found query={null} matches={matches} city={city} onContact={onContact} />}
    </>
  );
}

function RunForm({ hints, runsLeft, onRun, toast }: { hints: string[]; runsLeft: number; onRun: Props['onRun']; toast: Props['toast'] }) {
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
      <div className="group people-ask">
        <img src="/people-search.png" alt="" width={88} height={88} />
        <label htmlFor="people-query">Кого ищете</label>
        <textarea id="people-query" rows={2} maxLength={300} placeholder="Хотят научиться петь с нуля" {...register('query')} />
      </div>
      {hints.length > 0 && (
        <div className="chips people-hints" role="group" aria-label="Подсказки по вашим услугам">
          {hints.map((h) => <button key={h} type="button" className="chip" onClick={() => setValue('query', h, { shouldValidate: true })}>{h}</button>)}
        </div>
      )}
      <p className="note">
        Пишите так, как спросил бы человек в чате. {runsLeft === 1 ? 'Поиск запускается один раз — повторить пока нельзя.' : `Осталось поисков: ${runsLeft}.`}
      </p>
      <div className="main"><div>
        <button className="cta" type="submit" form="people-run" disabled={!isValid || isSubmitting}>{isSubmitting ? 'Запускаем…' : 'Найти людей'}</button>
      </div></div>
    </form>
  );
}

function Searching({ query, city }: { query: string; city: string }) {
  return (
    <div className="group people-status" role="status">
      <div className="spinner" aria-hidden="true" />
      <div>
        <b>«{query}»</b>
        <p>Смотрим чаты города {city} за две недели. Обычно это до получаса — можно закрыть, найденные появятся здесь.</p>
      </div>
    </div>
  );
}

/** «1 человек», «3 человека», «12 человек». */
const people = (n: number) => {
  const d = n % 10, h = n % 100;
  return `${n} ${d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'человека' : 'человек'}`;
};

const ago = (iso: string) => {
  const hours = Math.round((Date.now() - Date.parse(iso)) / 3600e3);
  return hours < 1 ? 'только что' : hours < 24 ? `${hours} ч назад` : `${Math.round(hours / 24)} дн. назад`;
};

function Found({ query, matches, city, onContact }: { query: string | null; matches: Wire<HostSearchMatch>[]; city: string; onContact: Props['onContact'] }) {
  if (!matches.length) {
    return (
      <div className="state short people-none">
        <img src="/people-search.png" alt="" width={72} height={72} />
        <p>{query ? `По запросу «${query}» в` : 'В'} чатах города {city} за две недели никто об этом не спрашивал.</p>
        <p>Когда откроем больше поисков, попробуйте написать иначе — словами самих людей.</p>
      </div>
    );
  }
  return (
    <>
      <h2 className="people-count">{query ? <>Нашли {people(matches.length)} <small>по запросу «{query}»</small></> : `Нашли ${people(matches.length)}`}</h2>
      <div className="people-list">
        {/* Свежие вопросы первыми: Находки разового поиска записываются разом, порядок записи ничего не значит. */}
        {[...matches].sort((a, b) => b.sent_at.localeCompare(a.sent_at)).map((m) => (
          <article key={m.id} className="group person">
            <q>{m.text}</q>
            <div className="person-foot">
              <span className="who">
                <b>{m.author_name}</b>
                <small>{[m.author_username && `@${m.author_username}`, ago(m.sent_at)].filter(Boolean).join(' · ')}</small>
              </span>
              <button className="chip" onClick={() => onContact(m)}>{m.author_username ? 'Написать' : 'К сообщению'}</button>
            </div>
          </article>
        ))}
      </div>
      <p className="note">Мы этим людям не пишем — только вы, от своего имени.</p>
    </>
  );
}
