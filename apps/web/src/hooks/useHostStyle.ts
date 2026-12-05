import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { track } from '../analytics.ts';
import { api } from '../api.ts';
import { keys } from './keys.ts';
import { useHostSelf } from './useHostFeedback.ts';
import { useHost } from './useHosts.ts';

/**
 * Стиль своей страницы: черновик цвета и логотипа поверх сохранённого, варианты от подбора по каналу, загрузка логотипа.
 * Пока не сохранили, страница у гостей прежняя; `draft` — то, что видно в превью.
 */
export function useHostStyle(hostId: string) {
  const client = useQueryClient();
  const { self } = useHostSelf(true);
  const { host } = useHost(hostId);
  // undefined — не трогали: показываем сохранённое; null — убрать.
  const [tint, setTint] = useState<string | null | undefined>(undefined);
  const [avatar, setAvatar] = useState<string | null | undefined>(undefined);
  const [colors, setColors] = useState<string[]>([]);

  const suggest = useMutation({
    mutationFn: () => api.suggestHostStyle(),
    onSuccess: (s) => {
      track('host_style_suggested', { host_id: hostId, colors: s.tint_colors.length });
      setColors(s.tint_colors);
      if (s.tint_colors[0]) setTint(s.tint_colors[0]);
      if (s.avatar_url) setAvatar(s.avatar_url);
    },
  });
  const upload = useMutation({ mutationFn: (file: File) => api.uploadHostLogo(file), onSuccess: (m) => setAvatar(m.url) });
  const save = useMutation({
    mutationFn: () => api.updateHostSelf({ tint_color: tint, avatar_url: avatar }),
    onSuccess: (saved) => {
      track('host_style_saved', { host_id: saved.host_id, tint: saved.tint_color !== null, logo: saved.avatar_url !== null });
      client.setQueryData(keys.hostSelf, saved);
      setTint(undefined);
      setAvatar(undefined);
      void client.invalidateQueries({ queryKey: keys.host(saved.host_id) });
    },
  });

  const draft = self && {
    tint_color: tint === undefined ? self.tint_color : tint,
    avatar_url: avatar === undefined ? self.avatar_url : avatar,
  };
  return {
    self, host, draft,
    // Варианты: подобранные и сохранённый цвет, без повторов.
    colors: [...new Set([...colors, ...(self?.tint_color ? [self.tint_color] : [])])],
    setTint, setAvatar,
    dirty: tint !== undefined || avatar !== undefined,
    suggest: suggest.mutate, suggesting: suggest.isPending,
    upload: upload.mutate, uploading: upload.isPending,
    save: save.mutate, saving: save.isPending, saved: save.isSuccess,
    failed: suggest.error ?? upload.error ?? save.error,
  };
}
