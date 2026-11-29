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
  onRun: (query: string) => Promise<unknown>;
  onContact: (match: Wire<HostSearchMatch>) => void;
  toast: (text: string) => void;
}

const ago = (iso: string) => {
  const hours = Math.round((Date.now() - Date.parse(iso)) / 3600e3);
  return hours < 1 ? 'только что' : hours < 24 ? `${hours} ч назад` : `${Math.round(hours / 24)} дн. назад`;
};

const STATUS: Partial<Record<HostSearch['status'], string>> = {
  queued: 'ищем — обычно до получаса',
  done: 'готово',
  active: 'ищем в новых сообщениях',
  paused: 'выключен',
};

/**
 * Разовый поиск людей: организатор пишет, кого ищет, сборщик один раз просматривает историю чатов города и показывает
 * тех, кто спрашивал. Пишет им он сам. Предложенные по его услугам запросы — подсказки для поля.
 */
export function PeopleScreen({ searches, matches, runsLeft, onRun, onContact, toast }: Props) {
  useViewed('host_searches_viewed');
  const { register, handleSubmit, reset, setValue, formState: { isValid, isSubmitting } } = useForm({ resolver: zodResolver(HostSearchRunInput), mode: 'onChange', defaultValues: { query: '' } });
  const run = handleSubmit(async ({ query }) => {
    try {
      await onRun(query);
      reset();
    } catch (e) {
      toast((e as Error).message);
    }
  });
  const queryOf = new Map(searches.map((s) => [s.id, s.query]));
  const hints = searches.filter((s) => s.status === 'suggested');
  const started = searches.filter((s) => s.status !== 'suggested');
  const searching = started.some((s) => s.status === 'queued');

  return (
    <>
      <div className="top">
        <h1>Поиск людей</h1>
        <p>Напишите, кого ищете, — мы просмотрим большие чаты города за последние две недели и покажем тех, кто спрашивал о вашем. Написать им можно в одно нажатие.</p>
      </div>

      {runsLeft > 0 ? (
        <>
          <form className="group" onSubmit={run} noValidate>
            <div className="row">
              <input aria-label="Кого ищете" placeholder="Например: хотят научиться петь" maxLength={300} {...register('query')} />
              <button className="chip" type="submit" disabled={!isValid || isSubmitting}>Найти</button>
            </div>
          </form>
          {hints.length > 0 && (
            <div className="chips" style={{ marginTop: 10 }}>
              {hints.map((h) => <button key={h.id} type="button" className="chip" onClick={() => setValue('query', h.query, { shouldValidate: true })}>{h.query}</button>)}
            </div>
          )}
          <p className="note">{runsLeft === 1 ? 'Поиск можно запустить один раз.' : `Осталось поисков: ${runsLeft}.`}</p>
        </>
      ) : (
        <p className="note">Вы уже запустили поиск. Скоро искать можно будет чаще.</p>
      )}

      {started.length > 0 && (
        <>
          <h2>Что искали</h2>
          <div className="group">
            {started.map((s) => (
              <div key={s.id} className="item claim">
                <div>
                  <b>{s.query}</b>
                  <small>{STATUS[s.status]}</small>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <h2>Нашлись</h2>
      {matches.length === 0 ? (
        <p className="note">{searching ? 'Ищем — список появится здесь сам.' : started.length ? 'В чатах за две недели никто об этом не спрашивал.' : 'Здесь появятся люди, когда запустите поиск.'}</p>
      ) : (
        <div className="group">
          {matches.map((m) => (
            <div key={m.id} className="item claim">
              <div>
                <b>{m.author_name}{m.author_username ? ` · @${m.author_username}` : ''}</b>
                <small>{m.text}</small>
                <small>{ago(m.sent_at)} · {queryOf.get(m.search_id) ?? ''}</small>
              </div>
              <button className="chip" onClick={() => onContact(m)}>Написать</button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
