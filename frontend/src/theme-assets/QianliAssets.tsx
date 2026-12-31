import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useGame } from '../state/GameContext';
import { useNav } from '../state/NavContext';
import { QIANLI_THEME } from '../theme';
import { useThemeAsset, type ThemeAsset } from './useThemeAsset';

const QianliContext = createContext<{
  buildings?: string;
  details?: string;
  icons?: string;
  assets: readonly ThemeAsset[];
}>({ assets: [] });

export function useQianliAssets() {
  return useContext(QianliContext);
}

function useMedia(query: string) {
  const media = useMemo(() => window.matchMedia(query), [query]);
  return useSyncExternalStore(
    (notify) => {
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    () => media.matches,
  );
}

export function QianliAssets({ children }: { children: ReactNode }) {
  const { session } = useGame();
  const { page, building } = useNav();
  const desktop = useMedia('(min-width: 1024px)');
  const landscapeCards = useMedia('(min-width: 1240px) and (min-height: 780px)');
  const active = session.theme.theme === QIANLI_THEME.id ? QIANLI_THEME.id : null;
  const cityPage = page === 'city' && session.city !== null ? active : null;
  const gridVisible = desktop || building === null || (session.city?.queue.length ?? 0) > 0;

  const icons = useThemeAsset(active, 'active', 'icons');
  const banner = useThemeAsset(active, 'active', 'panorama');
  const silk = useThemeAsset(active, 'active', 'silk');
  const sidebar = useThemeAsset(desktop ? active : null, 'active', 'sidebar');
  const buildings = useThemeAsset(gridVisible ? cityPage : null, 'active', 'buildings');
  const details = useThemeAsset(building ? cityPage : null, 'active', 'details');
  const footland = useThemeAsset(landscapeCards ? cityPage : null, 'active', 'footland');
  const detailLand = useThemeAsset(landscapeCards ? cityPage : null, 'active', 'detail-land');

  useLayoutEffect(() => {
    const css = document.documentElement.style;
    const sources = {
      '--qianli-banner': banner.url,
      '--qianli-silk': silk.url,
      '--qianli-sidebar': sidebar.url,
      '--qianli-footland': footland.url,
      '--qianli-detail-land': detailLand.url,
    };
    for (const [name, url] of Object.entries(sources)) {
      if (url) css.setProperty(name, `url("${url}")`);
    }
    return () => {
      for (const name of Object.keys(sources)) css.removeProperty(name);
    };
  }, [banner.url, silk.url, sidebar.url, footland.url, detailLand.url]);

  return (
    <QianliContext.Provider value={{
      buildings: buildings.url, details: details.url, icons: icons.url,
      assets: [icons, banner, silk, sidebar, buildings, details, footland, detailLand],
    }}>
      {children}
    </QianliContext.Provider>
  );
}
