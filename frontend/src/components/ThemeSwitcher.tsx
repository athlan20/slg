import { useState } from 'react';
import { useLang } from '../i18n/bundle';
import { QIANLI_THEME, THEMES } from '../theme';
import { useGame } from '../state/GameContext';
import type { ThemeSession } from '../state/themeSession';
import { Modal } from './ui/Modal';
import { ThemePurchaseModal } from './ThemePurchaseModal';
import { useThemeAsset } from '../theme-assets/useThemeAsset';
import { ThemeAssetNotice } from '../theme-assets/ThemeAssetNotice';

const labels = {
  zh: { title: '主题皮肤', current: '使用中', apply: '启用', details: '查看详情', permanent: '永久解锁', free: '免费皮肤' },
  en: { title: 'Themes', current: 'In use', apply: 'Apply', details: 'Details', permanent: 'Permanent unlock', free: 'Free themes' },
};

export function ThemeSwitcher({ onOpen }: { onOpen: () => void }) {
  const zh = useLang() === 'zh';
  const { theme } = useGame().session;
  const active = THEMES.find(item => item.id === theme.theme) ?? QIANLI_THEME;
  return (
    <button type="button" role="账号菜单-皮肤" aria-haspopup="dialog"
      className="flex w-full items-center gap-2 rounded px-2 py-2 text-[13px] hover:bg-accent-soft"
      onClick={() => { onOpen(); theme.show(); }}>
      <span className="flex-1 text-left">{zh ? labels.zh.title : labels.en.title}</span>
      <i className="h-2 w-2 rounded-full" style={{ background: active.swatch }} />
      <span className="text-xs text-dim">{zh ? active.label : active.labelEn}</span>
      <span aria-hidden="true" className="text-dim">›</span>
    </button>
  );
}

/** 局部套用实际主题变量，预览不会改变玩家偏好或触发切换统计。 */
function ThemePreview({ item }: { item: typeof THEMES[number] }) {
  return (
    <span data-theme={item.id} aria-hidden="true"
      className="flex h-20 gap-2 border-b border-[var(--line)] bg-[var(--bg)] p-2">
      <span className="flex w-1/4 flex-col justify-center gap-2 rounded bg-[var(--panel)] px-1.5">
        <span className="h-2 rounded-sm bg-[var(--accent)]" />
        <span className="h-1 w-4/5 rounded bg-[var(--text-dim)]" />
        <span className="h-1 w-3/5 rounded bg-[var(--text-faint)]" />
      </span>
      <span className="flex flex-1 flex-col justify-between gap-1">
        <span className="flex gap-1">
          {[0, 1, 2].map(i => <span key={i} className="h-2 flex-1 rounded-sm bg-[var(--line)]" />)}
        </span>
        <span className="flex flex-1 flex-col justify-center gap-2 rounded border border-[var(--line)] bg-[var(--panel)] px-2">
          <span className="h-1.5 w-1/2 rounded bg-[var(--text)]" />
          <span className="h-1 w-full rounded bg-[var(--line)]"><span className="block h-full w-2/3 rounded bg-[var(--accent)]" /></span>
        </span>
      </span>
    </span>
  );
}

export function ThemePickerModal({ theme }: { theme: ThemeSession }) {
  const zh = useLang() === 'zh';
  const t = zh ? labels.zh : labels.en;
  const [details, setDetails] = useState(false);
  const banner = useThemeAsset(QIANLI_THEME.id, 'preview', 'banner');
  const buildings = useThemeAsset(details ? QIANLI_THEME.id : null, 'preview', 'buildings');
  if (details) return <ThemePurchaseModal theme={theme} onBack={() => setDetails(false)} banner={banner} buildings={buildings} />;

  const apply = (id: ThemeSession['theme']) => {
    theme.choose(id);
    theme.close();
  };
  const paidActive = theme.theme === QIANLI_THEME.id;
  const price = theme.status ? theme.status.price.toLocaleString('en-US') + (zh ? ' 元宝' : ' Ingots') : t.details;
  return (
    <Modal role="主题皮肤弹窗" title={t.title} onClose={theme.close}>
      <div role="主题皮肤弹窗-列表" className="min-h-0 space-y-3 overflow-y-auto py-1">
        <button type="button" role="账号菜单-皮肤-千里江山" aria-pressed={paidActive}
          onClick={() => theme.owned ? apply(QIANLI_THEME.id) : setDetails(true)}
          className="qianli-preview group relative isolate w-full justify-between gap-2 overflow-hidden rounded-lg border p-3 text-left">
          {banner.url ? <img src={banner.url} alt="" className="absolute inset-0 -z-20 h-full w-full object-cover object-bottom" /> : null}
          <span className="absolute inset-0 -z-10 bg-gradient-to-t from-[#062322] via-[#062322]/25 to-transparent" />
          <span className="text-[#fff2c9]">
            <span className="block font-serif text-xl font-semibold">{zh ? QIANLI_THEME.label : QIANLI_THEME.labelEn}</span>
            {!theme.owned && <span className="text-xs">{t.permanent}</span>}
          </span>
          <span className="shrink-0 rounded border border-[#e7c78b] bg-[#103035]/90 px-2 py-1 text-xs text-[#ffe5a8] group-hover:bg-[#255951]">
            {paidActive ? '✓ ' + t.current : theme.owned ? t.apply : price + ' ›'}
          </span>
        </button>
        <ThemeAssetNotice preview assets={[banner]} />
        <h4 className="text-xs text-dim">{t.free}</h4>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {THEMES.map(item => {
            const active = item.id === theme.theme;
            return (
              <button key={item.id} type="button" role={`账号菜单-皮肤-${item.label}`} aria-pressed={active}
                onClick={() => apply(item.id)}
                className={`overflow-hidden rounded-lg border hover:border-accent ${active ? 'border-accent bg-accent-soft' : 'border-line bg-panel-2'}`}>
                <ThemePreview item={item} />
                <span className="flex items-center justify-between gap-1 p-2 text-[13px]">
                  {zh ? item.label : item.labelEn}
                  <span className={active ? 'text-xs text-accent' : 'text-xs text-dim'}>{active ? '✓ ' + t.current : t.apply}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
