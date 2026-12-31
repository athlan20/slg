import { useState } from 'react';
import { useCopy, useLang } from '../i18n/bundle';
import type { ThemeSession } from '../state/themeSession';
import { QIANLI_THEME } from '../theme';
import { Modal } from './ui/Modal';
import type { ThemeAsset } from '../theme-assets/useThemeAsset';
import { ThemeAssetNotice } from '../theme-assets/ThemeAssetNotice';

const copy = {
  zh: {
    name: QIANLI_THEME.label,
    benefits: '青绿山水全局皮肤。一次购买，账号永久使用，跨设备和跨赛季均可切换。',
    loading: '正在查询账号权益…',
    own: '已解锁，可以随时启用。',
    use: '启用皮肤',
    current: '正在使用',
    buy: '购买',
    balance: '元宝余额',
    confirm: (price: string) => `确认消耗 ${price} 永久解锁千里江山？`,
    confirmButton: '确认购买',
    cancel: '取消',
    busy: '购买中…',
    refresh: '刷新余额',
    offline: '暂时无法确认购买状态，请刷新后重试。',
    changed: '价格已变化，请重新确认。',
    insufficient: '元宝不足',
  },
  en: {
    name: QIANLI_THEME.labelEn,
    benefits: 'A landscape theme for the entire game. Buy once and use it on this account across devices and seasons.',
    loading: 'Checking your account…',
    own: 'Unlocked and ready to use.',
    use: 'Apply theme',
    current: 'Theme applied',
    buy: 'Buy',
    balance: 'Ingot balance',
    confirm: (price: string) => `Spend ${price} to unlock A Thousand Li permanently?`,
    confirmButton: 'Confirm purchase',
    cancel: 'Cancel',
    busy: 'Purchasing…',
    refresh: 'Refresh balance',
    offline: 'Could not confirm purchase status. Refresh and try again.',
    changed: 'The price changed. Review it and confirm again.',
    insufficient: 'Not enough Ingots',
  },
};

export function ThemePurchaseModal({ theme, onBack, banner, buildings }: {
  theme: ThemeSession; onBack: () => void; banner: ThemeAsset; buildings: ThemeAsset;
}) {
  const lang = useLang();
  const { BUILDING_LABEL } = useCopy();
  const t = copy[lang === 'zh' ? 'zh' : 'en'];
  const [confirmedPrice, setConfirmedPrice] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = theme.status;
  const price = status ? status.price.toLocaleString('en-US') + (lang === 'zh' ? ' 元宝' : ' Ingots') : '';
  const short = status && status.ingot < status.price;

  const pay = async () => {
    if (confirmedPrice === null) return;
    setError(null);
    const code = await theme.purchase(confirmedPrice);
    setConfirmedPrice(null);
    if (code) setError(code === 'ITEM_PRICE_CHANGED' ? t.changed :
      code === 'INSUFFICIENT_INGOT' ? t.insufficient : t.offline);
  };

  return (
    <Modal role="千里江山-购买弹窗" title={t.name} headExtra={<button type="button" role="千里江山-返回皮肤列表" className="text-xs text-dim hover:text-accent" disabled={theme.submitting} onClick={onBack}>{lang === "zh" ? "← 全部皮肤" : "← All themes"}</button>} onClose={theme.close} accent="gold">
      <div role="千里江山-购买内容" className="min-h-0 space-y-2 overflow-y-auto">
        <div role="千里江山-主题预览" className="qianli-preview relative isolate overflow-hidden rounded border p-2">
          {banner.url ? <img src={banner.url} alt="" className="absolute inset-0 -z-10 h-full w-full object-cover" /> : null}
          <div className="flex flex-wrap gap-1.5">
            {(['farm', 'government', 'barracks'] as const).map((kind, index) => (
              <div key={kind} className="qianli-preview-tile flex flex-col items-center rounded border px-1.5 py-1 text-[11px] leading-tight">
                {buildings.url ? (
                  <img src={buildings.url} alt="" className="size-[43px] object-cover" style={{ objectPosition: `${index * 50}% center` }} />
                ) : null}
                {BUILDING_LABEL[kind].name}
              </div>
            ))}
          </div>
        </div>
        <ThemeAssetNotice preview assets={[banner, buildings]} />
        <p className="text-sm text-dim">{t.benefits}</p>
        <div role="千里江山-购买状态" aria-live="polite" className="text-sm">
          {!theme.status ? (theme.lookupFailed ? t.offline : t.loading) : theme.owned ? t.own : t.balance + ' · ' + theme.status.ingot.toLocaleString('en-US')}
        </div>
        {error && !theme.owned ? <p role="千里江山-购买错误" className="text-sm text-st-error">{error}</p> : null}
        {status && confirmedPrice === status.price && !theme.owned && !short ? (
          <div role="千里江山-付款确认" className="space-y-2 rounded border border-gold/50 bg-panel-2 p-2">
            <p className="text-sm">{t.confirm(price)}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn px-3 py-1.5" disabled={theme.submitting} onClick={() => setConfirmedPrice(null)}>{t.cancel}</button>
              <button type="button" className="btn px-3 py-1.5" disabled={theme.submitting} onClick={() => void pay()}>
                {theme.submitting ? t.busy : t.confirmButton}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            {theme.owned ? (
              <button type="button" className="btn px-3 py-1.5" disabled={theme.theme === QIANLI_THEME.id} onClick={() => {
                theme.choose(QIANLI_THEME.id);
                theme.close();
              }}>
                {theme.theme === QIANLI_THEME.id ? t.current : t.use}
              </button>
            ) : (
              <>
                {!status || short || error ? (
                  <button type="button" className="btn px-3 py-1.5" onClick={() => { setError(null); void theme.refresh(); }}>{t.refresh}</button>
                ) : null}
                <button type="button" className="btn px-3 py-1.5" disabled={!status || !!short || theme.submitting} onClick={() => {
                  setConfirmedPrice(status?.price ?? null);
                  setError(null);
                }}>
                  {short ? t.insufficient : t.buy}{price ? ` · ${price}` : ''}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
