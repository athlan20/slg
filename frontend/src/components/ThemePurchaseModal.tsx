import { useState } from 'react';
import { useCopy, useLang } from '../i18n/bundle';
import type { ThemeSession } from '../state/themeSession';
import { QIANLI_THEME } from '../theme';
import { Modal } from './ui/Modal';
import { QianliBuilding } from './ui/QianliArt';
import panorama from '../assets/qianli/panorama.webp';

const copy = {
  zh: {
    name: QIANLI_THEME.label,
    benefits: '青绿山水全局皮肤。一次购买，账号永久使用，跨设备和跨赛季均可切换。',
    loading: '正在查询账号权益…',
    locked: '暂未开放购买。',
    own: '已解锁，可以随时启用。',
    use: '启用皮肤',
    current: '正在使用',
    buy: '购买',
    resume: '继续付款',
    pending: '尚未收到付款确认。可继续付款，或关闭此窗口稍后回来。',
    confirm: (price: string) => `确认一次性支付 ${price}，永久解锁千里江山？`,
    confirmButton: '确认并前往付款',
    cancel: '取消',
    busy: '正在打开付款页…',
    refresh: '刷新购买状态',
    offline: '暂时无法打开付款页，请重试。',
    changed: '结账已过期或售价有变，请重新核对并确认。',
    wait: '正在准备付款，请稍后重试。',
    link: '打开付款页',
  },
  en: {
    name: QIANLI_THEME.labelEn,
    benefits: 'A landscape theme for the entire game. Buy once and use it on this account across devices and seasons.',
    loading: 'Checking your account…',
    locked: 'Purchases are currently unavailable.',
    own: 'Unlocked and ready to use.',
    use: 'Apply theme',
    current: 'Theme applied',
    buy: 'Buy',
    resume: 'Continue to payment',
    pending: 'Payment is awaiting confirmation. Continue payment or return to this window later.',
    confirm: (price: string) => `Confirm the one-time payment of ${price} to unlock A Thousand Li for this account?`,
    confirmButton: 'Confirm and go to payment',
    cancel: 'Cancel',
    busy: 'Opening checkout…',
    refresh: 'Refresh purchase status',
    offline: 'Checkout is temporarily unavailable. Please try again.',
    changed: 'The checkout expired or the price changed. Review the price and confirm again.',
    wait: 'Checkout is still being prepared. Try again shortly.',
    link: 'Open checkout',
  },
};

export function ThemePurchaseModal({ theme }: { theme: ThemeSession }) {
  const lang = useLang();
  const { BUILDING_LABEL } = useCopy();
  const t = copy[lang === 'zh' ? 'zh' : 'en'];
  const [confirming, setConfirming] = useState(false);
  const [checkoutLink, setCheckoutLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const quote = theme.status?.quote;
  const formatter = quote
    ? new Intl.NumberFormat(lang === 'zh' ? 'zh-CN' : 'en', { style: 'currency', currency: quote.currency, currencyDisplay: 'code' })
    : null;
  const price = quote && formatter
    ? formatter.format(quote.priceMinor / (10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2)))
    : null;

  const pay = async () => {
    const popup = window.open('about:blank', '_blank');
    if (popup) popup.opener = null;
    setError(null);
    setCheckoutLink(null);
    const { url, error: code } = await theme.startCheckout();
    setConfirming(false);
    if (url && popup && !popup.closed) {
      popup.location.replace(url);
    } else {
      popup?.close();
      if (url) setCheckoutLink(url);
    }
    if (code) {
      setError(code === 'ITEM_PRICE_CHANGED' ? t.changed : code === 'TOPUP_TOO_MANY_PENDING' ? t.wait : t.offline);
    }
  };

  return (
    <Modal role="千里江山-购买弹窗" title={t.name} onClose={theme.close} accent="gold">
      <div role="千里江山-购买内容" className="min-h-0 space-y-2 overflow-y-auto">
        <div role="千里江山-主题预览" className="qianli-preview relative isolate overflow-hidden rounded border p-2">
          <img src={panorama} alt="" className="absolute inset-0 -z-10 h-full w-full object-cover" />
          <div className="flex flex-wrap gap-1.5">
            {(['farm', 'government', 'barracks'] as const).map((kind) => (
              <div key={kind} className="qianli-preview-tile flex flex-col items-center rounded border px-1.5 py-1 text-[11px] leading-tight">
                <QianliBuilding kind={kind} preview />
                {BUILDING_LABEL[kind].name}
              </div>
            ))}
          </div>
        </div>
        <p className="text-sm text-dim">{t.benefits}</p>
        <div role="千里江山-购买状态" aria-live="polite" className="text-sm">
          {!theme.status ? (theme.lookupFailed ? t.offline : t.loading) : theme.owned ? t.own : theme.status.pending || theme.returned ? t.pending : price ?? t.locked}
        </div>
        {error && !theme.owned ? <p role="千里江山-购买错误" className="text-sm text-st-error">{error}</p> : null}
        {checkoutLink && !theme.owned ? <a className="block text-sm text-accent underline" href={checkoutLink} target="_blank" rel="noopener noreferrer">{t.link}</a> : null}
        {confirming && !theme.owned && price ? (
          <div role="千里江山-付款确认" className="space-y-2 rounded border border-gold/50 bg-panel-2 p-2">
            <p className="text-sm">{t.confirm(price)}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn px-3 py-1.5" disabled={theme.submitting} onClick={() => setConfirming(false)}>{t.cancel}</button>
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
                {!theme.status || theme.status.pending || theme.returned ? (
                  <button type="button" className="btn px-3 py-1.5" onClick={() => void theme.refresh()}>{t.refresh}</button>
                ) : null}
                <button type="button" className="btn px-3 py-1.5" disabled={!price} onClick={() => {
                  setConfirming(true);
                  setError(null);
                }}>
                  {theme.status?.pending ? t.resume : t.buy}{price ? ` · ${price}` : ''}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
