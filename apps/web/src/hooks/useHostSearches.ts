import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { matchReplyUrl } from '@yaswami/core';
import { track } from '../analytics.ts';
import { api } from '../api.ts';
import { openExternal } from '../tg.ts';
import { keys } from './keys.ts';

/** Как часто спрашивать сервер, пока разовый поиск ждёт сборщика: проход идёт минуты. */
const WAITING_MS = 15_000;

/**
 * Разовый поиск людей и Находки по нему. Первый раз сервер сам предлагает запросы по Practice организатора — их
 * экран показывает подсказками. Пока поиск ждёт сборщика, список поисков и Находки обновляются сами.
 */
export function useHostSearches() {
  const client = useQueryClient();
  const searches = useQuery({
    queryKey: keys.hostSearches,
    queryFn: api.listHostSearches,
    refetchInterval: (q) => (q.state.data?.entries.some((s) => s.status === 'queued') ? WAITING_MS : false),
  });
  const waiting = searches.data?.entries.some((s) => s.status === 'queued') ?? false;
  const matches = useQuery({ queryKey: keys.hostSearchMatches, queryFn: api.listHostSearchMatches, refetchInterval: waiting ? WAITING_MS : false });

  const run = useMutation({
    mutationFn: (query: string) => api.runHostSearch({ query }),
    onSuccess: () => { track('host_search_run'); return client.invalidateQueries({ queryKey: keys.hostSearches }); },
  });

  return {
    searches: searches.data?.entries ?? null,
    runsLeft: searches.data?.runs_left ?? 0,
    matches: matches.data?.entries ?? null,
    failed: searches.error ?? matches.error,
    run: run.mutateAsync,
  };
}

/** Ответить найденному человеку: в личку по username с готовым черновиком, а без него — к его сообщению в чате. */
export function contactMatch(match: { author_username: string | null; url: string; text: string }) {
  track('host_search_match_opened');
  openExternal(match.author_username ? matchReplyUrl(match.author_username, match.text) : match.url);
}
