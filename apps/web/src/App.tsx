// Корневой layout приложения: цвет шаблона, тост, кнопка «назад» и то, что нужно нескольким страницам сразу.
import { Outlet, useCanGoBack, useLocation, useMatchRoute, useNavigate, useRouter } from '@tanstack/react-router';
import { createContext, useContext, useState } from 'react';
import type { CollectedEventItem, Event } from '@yaswami/core';
import { RESERVED_SLUGS } from '@yaswami/core';
import { tint } from './format.ts';
import { useFeature } from './hooks/useFeature.ts';
import { useMyEvents } from './hooks/useMyEvents.ts';
import { useProductsTab } from './hooks/useProducts.ts';
import { useSession } from './hooks/useSession.ts';
import { useTelegramBack } from './hooks/useTelegramBack.ts';
import { useToast } from './hooks/useToast.ts';
import { ClaimBanner } from './screens/ClaimBanner.tsx';
import type { Tab } from './components/TabBar.tsx';
import { TabBar } from './components/TabBar.tsx';
import { haptic, inTelegram, nativeBack } from './tg.ts';

interface Shell {
  toast: (text: string) => void;
  /** Личные экраны выставляют цвет шаблона своего события. */
  onKind: (kind: Event['kind']) => void;
  /** Кнопка «назад» на странице; null — её рисует Telegram или возвращаться некуда. */
  onBack: (() => void) | null;
}
const ShellContext = createContext<Shell | null>(null);
export const useShell = () => useContext(ShellContext)!;

export function App() {
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const { pathname, search } = useLocation();
  const addKind = (search as { kind?: string }).kind; // «Добавить» возвращает туда, откуда пришли: товары, услуги или профиль
  const { hasEvents } = useMyEvents();
  const { toast, showToast } = useToast();
  const [kind, setKind] = useState<Event['kind']>('o');

  // У публичных экранов свой нейтральный цвет; личные выставляют цвет шаблона события сами.
  if ((pathname === '/' || pathname.startsWith('/e/') || pathname.startsWith('/s/') || pathname.startsWith('/d/') || pathname === '/all' || pathname.startsWith('/hosts') || pathname.startsWith('/products') || pathname.startsWith('/services') || pathname === '/add') && kind !== 'o') setKind('o');

  // Куда ведёт «назад»: событие, полка, направление, все события и профиль → витрина, организатор и раздел услуг → «Услуги», товар → товары, своё событие и поиск людей → профиль,
  // «Добавить» → товары, услуги, профиль или витрина. null — корень (вкладки таббара).
  const here = { includeSearch: false } as const; // ?signup, ?startapp в адресе маршрут не меняют
  const section = matchRoute({ to: '/events/$id/edit/$section', ...here });
  const edit = matchRoute({ to: '/events/$id/edit', ...here });
  const slug = matchRoute({ to: '/$slug', ...here });
  const back = matchRoute({ to: '/e/$id', ...here }) || matchRoute({ to: '/s/$id', ...here }) || matchRoute({ to: '/d/$slug', ...here }) || matchRoute({ to: '/all', ...here }) || matchRoute({ to: '/my', ...here })
    ? () => void navigate({ to: '/' })
    // Организатор открывается и из события, и из услуг: «назад» — туда, откуда пришли; по прямой ссылке — в «Услуги».
    : matchRoute({ to: '/hosts/$id', ...here })
      ? canGoBack ? () => router.history.back() : () => void navigate({ to: '/services' })
    : matchRoute({ to: '/services/$group', ...here })
      ? () => void navigate({ to: '/services' })
    : matchRoute({ to: '/my/settings', ...here })
      ? () => void navigate({ to: '/my' })
    // Страница организатора и его значки настраиваются из настроек: «назад» — туда же.
    : matchRoute({ to: '/my/page', ...here }) || matchRoute({ to: '/my/badges', ...here })
      ? () => void navigate({ to: '/my/settings' })
    : matchRoute({ to: '/products/$id', ...here })
      ? () => void navigate({ to: '/products' })
    : section
      ? () => void navigate({ to: '/events/$id/edit', params: { id: section.id } })
      : edit
        ? () => void navigate({ to: '/events/$id', params: { id: edit.id } })
        : matchRoute({ to: '/events/$id', ...here }) || matchRoute({ to: '/people', ...here })
          ? () => void navigate({ to: '/my' })
          : matchRoute({ to: '/add', ...here })
            ? () => void navigate({ to: addKind === 'product' ? '/products' : addKind === 'service' ? '/services' : hasEvents ? '/my' : '/' })
            // Короткий адрес страницы организатора. Под шаблон подходит любой одиночный путь, поэтому разделы приложения
            // (их имена заняты — RESERVED_SLUGS) отсекаем: у вкладок кнопки «назад» нет.
            : slug && !(RESERVED_SLUGS as readonly string[]).includes(slug.slug)
              ? canGoBack ? () => router.history.back() : () => void navigate({ to: '/' })
              : null;
  useTelegramBack(back);
  const withTabBar = pathname === '/' || pathname === '/services' || pathname === '/products';

  return (
    <ShellContext value={{ toast: showToast, onKind: setKind, onBack: nativeBack ? null : back }}>
      <div style={tint(kind)} className={withTabBar ? 'with-tabbar' : undefined}>
        <div className="air" />
        <Outlet />
        {/* Таббар — на корневых разделах; у страниц события и организатора внизу своя кнопка действия и «назад». */}
        {withTabBar && <AppTabBar current={pathname === '/' ? 'feed' : pathname === '/services' ? 'hosts' : pathname === '/products' ? 'products' : null} />}
        {toast && <div className="toast" role="status">{toast}</div>}
      </div>
    </ShellContext>
  );
}

/**
 * Нижний таббар разделов: события, услуги и товары. Мои события — в профиле, за аватаркой в шапке.
 * «Товары» — когда в городе набралось мастеров с товарами (useProductsTab); открытый по прямой ссылке раздел вкладку показывает всегда.
 */
function AppTabBar({ current }: { current: Tab | null }) {
  const navigate = useNavigate();
  const products = useProductsTab() || current === 'products';
  const tabs: [Tab, () => void][] = [
    ['feed', () => void navigate({ to: '/' })],
    ['hosts', () => void navigate({ to: '/services' })],
    ...(products ? [['products', () => void navigate({ to: '/products' })] satisfies [Tab, () => void]] : []),
  ];
  return <TabBar current={current} tabs={tabs} />;
}

/** Выйти на сайте; null — в Telegram, там человек опознан самим Telegram. */
export function useLogout(): (() => void) | null {
  const { logout } = useSession();
  const { toast } = useShell();
  return inTelegram ? null : () => void logout().catch((e: Error) => toast(e.message));
}

/** «Это моё событие»: подтвердить собранное событие; удалось — открывается событие Ясвами. */
export function useClaim() {
  const { claim } = useSession();
  const { toast } = useShell();
  return async (item: CollectedEventItem) => {
    try {
      await claim(item.id);
      haptic.success();
    } catch (e) {
      haptic.error();
      toast((e as Error).message);
    }
  };
}

/** «Да, все мои»: подтвердить несколько событий разом; что не удалось — скажем, остальное уже подтверждено. */
export function useClaimMany() {
  const { claimMany } = useSession();
  const { toast } = useShell();
  return async (items: CollectedEventItem[]) => {
    try {
      await claimMany(items.map((i) => i.id));
      haptic.success();
    } catch (e) {
      haptic.error();
      toast((e as Error).message);
    }
  };
}

/** Блок над списком: предложение организатору подтвердить свои события. */
export function Claims() {
  const { me } = useSession();
  return <ClaimBanner items={me?.claimable ?? []} onClaim={useClaim()} />;
}
