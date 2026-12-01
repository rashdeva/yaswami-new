// Рассылки (Blast): список отправленных, число получателей группы, загрузка видео и отправка. Отправка не отменяется.
import { useQuery } from '@tanstack/react-query';
import type { BlastRecipientGroup } from '@yaswami/core';
import { api } from '../api.ts';
import { keys } from './keys.ts';
import { useAct } from './useAct.ts';
import { useUpload } from './useOutgoing.ts';

export function useBlasts() {
  return {
    // Пока рассылка уходит, её счётчики растут: перечитываем, пока она не закончилась.
    blasts: useQuery({ queryKey: keys.blasts, queryFn: api.blasts, refetchInterval: (q) => (q.state.data?.entries.some((b) => b.status === 'scheduled') ? 2000 : false) }),
    create: useAct(api.blastCreate),
  };
}

/** Сколько человек в группе сейчас: это число команда подтверждает, и только с ним рассылка уйдёт. */
export const useBlastRecipients = (group: BlastRecipientGroup) =>
  useQuery({ queryKey: keys.blastRecipients(group), queryFn: () => api.blastRecipients(group) });

/** Видео рассылки: загрузка начинается сразу, как в ответе в переписке. */
export const useBlastAttachment = () => useUpload(api.blastMediaUpload, 'blast');
