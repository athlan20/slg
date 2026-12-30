import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client';
import { Op } from '../api/protocol';
import { appStorage } from '../storage';
import { applyTheme, QIANLI_THEME, readStoredTheme, type FreeThemeId, type ThemeId } from '../theme';
import { track } from '../analytics';

type Quote = { priceMinor: number; currency: string };
type Status = { owned: boolean; pending: boolean; quote: Quote | null };
type AccountState = Status & { accountId: string };

const PAID_PREFERENCE_KEY = 'slg-theme-qianli:';

function readPreference(accountId: string | null): boolean {
  if (!accountId) return false;
  try {
    return appStorage.getItem(PAID_PREFERENCE_KEY + accountId) === 'selected';
  } catch {
    return false;
  }
}

function readReturn(): boolean {
  return new URL(window.location.href).searchParams.get('themePurchase') === 'return';
}

export function useThemeSession(
  clientRef: RefObject<ApiClient | null>,
  accountId: string | null,
  online: boolean,
) {
  const [freeTheme, setFreeTheme] = useState(readStoredTheme);
  const [state, setState] = useState<AccountState | null>(null);
  const [selected, setSelected] = useState<{ accountId: string; active: boolean } | null>(null);
  const [dialogAccount, setDialogAccount] = useState<string | null>(null);
  const [returned, setReturned] = useState(readReturn);
  const [submitting, setSubmitting] = useState(false);
  const [failedAccount, setFailedAccount] = useState<string | null>(null);
  const requestId = useRef(0);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;

  const status = state && accountId === state.accountId ? state : null;
  const owned = status?.owned === true;
  const preferred = selected?.accountId === accountId ? selected.active : readPreference(accountId);
  const theme = owned && preferred ? QIANLI_THEME.id : freeTheme;
  const open = accountId !== null && dialogAccount === accountId;

  useLayoutEffect(() => {
    if (accountId === null) {
      requestId.current += 1;
      setState(null);
      setFailedAccount(null);
    }
  }, [accountId]);

  useLayoutEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    const current = accountRef.current;
    if (!client?.connected || !current) return;
    const lookup = ++requestId.current;
    try {
      const res = await client.request(Op.THEME_PURCHASE);
      if (lookup !== requestId.current || accountRef.current !== current) return;
      if (res.ok) {
        setState({ ...(res.data as unknown as Status), accountId: current });
        setFailedAccount(null);
      } else {
        setFailedAccount(current);
      }
    } catch {
      if (lookup === requestId.current && accountRef.current === current) setFailedAccount(current);
    }
  }, [clientRef]);

  useEffect(() => {
    if (!accountId || !online) return;
    void refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [accountId, online, refresh]);

  useEffect(() => {
    if (!accountId || !returned || !readReturn()) return;
    const url = new URL(window.location.href);
    for (const key of ['themePurchase', 'checkout_id', 'order_id', 'customer_id', 'subscription_id', 'product_id', 'request_id', 'signature']) {
      url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, '', url);
    setDialogAccount(accountId);
  }, [accountId, returned]);

  useEffect(() => {
    if (!open || owned || !online) return;
    const timer = window.setInterval(refresh, 3500);
    return () => window.clearInterval(timer);
  }, [open, owned, online, refresh]);

  const choose = (id: ThemeId) => {
    if (id === QIANLI_THEME.id && !owned) return;
    if (id !== theme) track('theme_switch', { to: id });
    if (accountId) {
      try {
        if (id === QIANLI_THEME.id) appStorage.setItem(PAID_PREFERENCE_KEY + accountId, 'selected');
        else appStorage.removeItem(PAID_PREFERENCE_KEY + accountId);
      } catch { /* device preference is optional */ }
    }
    if (accountId) setSelected({ accountId, active: id === QIANLI_THEME.id });
    if (id !== QIANLI_THEME.id) setFreeTheme(id as FreeThemeId);
  };

  const startCheckout = async (): Promise<{ url?: string; error?: string }> => {
    const client = clientRef.current;
    if (!client?.connected || !status?.quote || !accountId || submitting) return {};
    setSubmitting(true);
    try {
      const res = await client.request(Op.THEME_PURCHASE, { confirm: true, ...status.quote });
      if (accountRef.current !== accountId) return {};
      void refresh();
      if (!res.ok) return { error: res.error?.code ?? 'TOPUP_UNAVAILABLE' };
      const url = res.data?.checkoutUrl;
      return typeof url === 'string' ? { url } : {};
    } catch {
      return { error: 'TOPUP_UNAVAILABLE' };
    } finally {
      setSubmitting(false);
    }
  };

  return {
    theme, status, owned, open, returned, submitting, lookupFailed: failedAccount === accountId && accountId !== null,
    refresh, choose, startCheckout,
    show: () => { setDialogAccount(accountId); void refresh(); },
    close: () => { setDialogAccount(null); setReturned(false); },
  };
}

export type ThemeSession = ReturnType<typeof useThemeSession>;
