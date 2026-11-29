import { useEffect } from 'react';
import type { HostPage } from '@yaswami/core';
import { onTintColor } from '@yaswami/core';

/**
 * Оформление страницы Host (ADR-0015) — на всё время, пока она открыта: тема, шрифт, форма и главный цвет ложатся
 * атрибутами на корень документа, а что они значат — в tokens.css и app.css. Уходя со страницы, всё снимаем.
 * На корень, а не на обёртку: фон страницы и нижняя кнопка живут вне экрана.
 */
export function usePageLook(page: Pick<HostPage, 'theme' | 'font' | 'shape' | 'tint_color'>) {
  const { theme, font, shape, tint_color } = page;
  useEffect(() => {
    const root = document.documentElement;
    const set = { pageTheme: theme, pageFont: font, pageShape: shape };
    // «Как у всех» атрибута не ставит: тогда страницу красит тема её первого раздела, как раньше.
    for (const [key, value] of Object.entries(set)) if (value !== 'standard' && value !== 'soft') root.dataset[key] = value;
    if (tint_color) {
      root.dataset.pageTint = '';
      root.style.setProperty('--tint', tint_color);
      root.style.setProperty('--on-tint', onTintColor(tint_color));
    }
    return () => {
      for (const key of [...Object.keys(set), 'pageTint']) delete root.dataset[key];
      root.style.removeProperty('--tint');
      root.style.removeProperty('--on-tint');
    };
  }, [theme, font, shape, tint_color]);
}
