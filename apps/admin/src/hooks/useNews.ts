// Новости сервиса (ADR-0016): черновики, письмо себе, отправка аудитории. Пока Новость рассылается, карточка и список
// перечитываются сами, чтобы счётчики шли. Создание и правка отменяются из тоста; отправка — нет.
import { useQuery } from '@tanstack/react-query';
import type { NewsUpdateInput } from '@yaswami/core';
import { api } from '../api.ts';
import { keys } from './keys.ts';
import { useAct } from './useAct.ts';

const SENDING_MS = 4000;

export function useNewsList() {
  return useQuery({ queryKey: keys.news, queryFn: api.news, refetchInterval: (q) => (q.state.data?.some((n) => n.status === 'sending') ? SENDING_MS : false) });
}

export function useNews(id: string) {
  const item = useQuery({ queryKey: keys.newsItem(id), queryFn: () => api.newsGet(id), refetchInterval: (q) => (q.state.data?.status === 'sending' ? SENDING_MS : false) });
  return {
    item,
    update: useAct((input: NewsUpdateInput) => api.newsUpdate(id, input), { undo: () => ['news', id] }),
    test: useAct(() => api.newsTest(id), { onSuccess: () => undefined }),
    send: useAct(() => api.newsSend(id)),
  };
}

export function useNewsCreate(onCreated: (id: string) => void) {
  return useAct(api.newsCreate, { undo: (_input, n) => ['news', n.id], onSuccess: (n) => onCreated(n.id) });
}
