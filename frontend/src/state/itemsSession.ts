// 道具切片（v90，AISLG-222；v108 AISLG-251 加元宝购买）：背包 / 商店弹窗的开关、目录（GET_ITEMS）与购买（BUY_ITEM）。
// 背包数量与礼金 / 元宝余额落在 useCityList（applyItems），与账号菜单的礼金行、推送共用同一份状态。
// 单价以服务端为准：BUY_ITEM 带上页面显示的单价与所选货币，收到 ITEM_PRICE_CHANGED 只刷新目录并提示，不自动重试。

import { useCallback, useMemo, useState } from 'react';
import type { ApiClient } from '../api/client';
import {
  Op,
  type BuyItemResponseData,
  type GetItemsResponseData,
  type ItemCurrency,
  type ItemDefView,
  type HarvestOrderStateView,
  type ItemId,
  type UseItemResponseData,
  type GetCitiesStateResponseData,
} from '../api/protocol';
import { collectArtisanOrderTargets, type ArtisanOrderTarget } from './artisanOrderConfirm';
import { formatAdvisorUntil, itemErrorText } from '../api/itemText';
import { getCopy } from '../i18n/bundle';
import type { CityList } from './useCityList';

export type ItemsTab = 'bag' | 'shop';

export interface ItemsSession {
  open: boolean;
  tab: ItemsTab;
  setTab: (tab: ItemsTab) => void;
  /** 道具目录（GET_ITEMS 的 catalog）；未拉到为 null */
  catalog: ItemDefView[] | null;
  loading: boolean;
  /** 购买 / 拉取的失败提示（价格已变时也走这里） */
  error: string | null;
  /** 购买成功的提示 */
  notice: string | null;
  busy: boolean;
  openPanel: () => void;
  closePanel: () => void;
  refresh: () => Promise<void>;
  buy: (itemId: ItemId, count: number, expectedPrice: number, currency: ItemCurrency) => Promise<void>;
  /** 使用一张道具（v126，AISLG-291 幕僚令；v158 AISLG-342 免战牌需传 cityId；v170 artisan_order 需传 buildId） */
  use: (itemId: ItemId, cityId?: string, cityName?: string, buildId?: string) => Promise<void>;
  /** 读取本账号全部城池的在建队列（供能工巧匠令选择目标；AISLG-363） */
  loadArtisanTargets: () => Promise<ArtisanOrderTarget[]>;
  /** 使用一张丰收令（v171，AISLG-364）：单城传 cityId，野地传 x+y */
  useHarvestOrder: (
    target: { cityId?: string; x?: number; y?: number },
    targetLabel: string,
  ) => Promise<void>;
  /** 提前解除指定城池的道具免战（v158，AISLG-342） */
  cancelCityTruce: (cityId: string) => Promise<void>;
  clear: () => void;
}

export function useItemsSession(
  clientRef: { current: ApiClient | null },
  options: { applyItems: CityList['applyItems']; onTruceChanged?: () => void; onHarvestChanged?: () => void; onCityChanged?: () => void },
): ItemsSession {
  const { applyItems, onTruceChanged, onHarvestChanged, onCityChanged } = options;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ItemsTab>('bag');
  const [catalog, setCatalog] = useState<ItemDefView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client?.connected) {
      return;
    }
    setLoading(true);
    try {
      const res = await client.request(Op.GET_ITEMS, {});
      if (res.ok) {
        const data = res.data as unknown as GetItemsResponseData;
        setCatalog(data.catalog);
        applyItems({
          items: data.items,
          paidCounts: data.paidCounts,
          gift: data.gift,
          ingot: data.ingot,
          agentSlotUntil: data.agentSlotUntil,
          agentSlotCount: data.agentSlotCount,
          agentConnLimit: data.agentConnLimit,
          ...(data.tradePermitUntil !== undefined ? { tradePermitUntil: data.tradePermitUntil } : {}),
          ...(data.itemTruceCityId !== undefined ? { itemTruceCityId: data.itemTruceCityId } : {}),
          ...(data.itemTruceUntil !== undefined ? { itemTruceUntil: data.itemTruceUntil } : {}),
          ...(data.itemTruceNextAt !== undefined ? { itemTruceNextAt: data.itemTruceNextAt } : {}),
          ...(data.artisanOrderDaily !== undefined ? { artisanOrderDaily: data.artisanOrderDaily } : {}),
          ...(data.harvestOrder !== undefined ? { harvestOrder: data.harvestOrder } : {}),
        });
        setError(null);
      } else {
        setError(itemErrorText(res.error?.code, res.error?.message));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : getCopy().ITEM_COPY.errors.fallback);
    } finally {
      setLoading(false);
    }
  }, [clientRef, applyItems]);

  const openPanel = useCallback(() => {
    setOpen(true);
    setTab('bag');
    setNotice(null);
    void refresh();
  }, [refresh]);

  const closePanel = useCallback(() => {
    setOpen(false);
    setError(null);
    setNotice(null);
  }, []);

  const buy = useCallback(
    async (itemId: ItemId, count: number, expectedPrice: number, currency: ItemCurrency) => {
      const { ITEM_COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        setError(ITEM_COPY.errors.fallback);
        return;
      }
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const res = await client.request(Op.BUY_ITEM, { itemId, count, expectedPrice, currency });
        if (res.ok) {
          const data = res.data as unknown as BuyItemResponseData;
          applyItems({
            items: { [itemId]: data.count },
            paidCounts: { [itemId]: data.paidCount },
            gift: data.gift,
            ingot: data.ingot,
          });
          const name = ITEM_COPY.names[itemId];
          setNotice(
            data.currency === 'ingot'
              ? ITEM_COPY.boughtIngot(name, data.bought, data.ingot)
              : ITEM_COPY.bought(name, data.bought, data.gift),
          );
          return;
        }
        if (res.error?.code === 'ITEM_PRICE_CHANGED') {
          const price = Number((res.data as { price?: unknown } | undefined)?.price ?? expectedPrice);
          setError(ITEM_COPY.priceChanged(price, currency));
        } else {
          setError(itemErrorText(res.error?.code, res.error?.message));
        }
        // 失败后按服务端重拉一次目录与余额，界面不留旧数
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : ITEM_COPY.errors.fallback);
      } finally {
        setBusy(false);
      }
    },
    [clientRef, applyItems, refresh],
  );

  const loadArtisanTargets = useCallback(async (): Promise<ArtisanOrderTarget[]> => {
    const { ITEM_COPY } = getCopy();
    const client = clientRef.current;
    if (!client?.connected) {
      return [];
    }
    try {
      const res = await client.request(Op.GET_CITIES_STATE, {});
      if (!res.ok) {
        setError(itemErrorText(res.error?.code, res.error?.message));
        return [];
      }
      const data = res.data as unknown as GetCitiesStateResponseData;
      return collectArtisanOrderTargets(data.cities ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : ITEM_COPY.errors.fallback);
      return [];
    }
  }, [clientRef]);

  const use = useCallback(
    async (itemId: ItemId, cityId?: string, cityName?: string, buildId?: string) => {
      const { ITEM_COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        setError(ITEM_COPY.errors.fallback);
        return;
      }
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const payload = buildId
          ? { itemId, buildId, ...(cityId ? { cityId } : {}) }
          : cityId
            ? { itemId, cityId }
            : { itemId };
        const res = await client.request(Op.USE_ITEM, payload);
        if (res.ok) {
          const data = res.data as unknown as UseItemResponseData;
          if (itemId === 'artisan_order') {
            const daily = data.artisanOrderDaily;
            applyItems({
              items: { [itemId]: data.count },
              paidCounts: { [itemId]: data.paidCount },
              ...(daily ? { artisanOrderDaily: daily } : {}),
            });
            const buildName = data.build ? getCopy().BUILDING_LABEL[data.build.kind].name : getCopy().ITEM_COPY.names[itemId];
            setNotice(getCopy().ITEM_COPY.artisanUsed(cityName ?? '', buildName, daily?.remaining ?? 0));
            onCityChanged?.();
            return;
          }
          if (itemId === 'truce_card') {
            applyItems({
              items: { [itemId]: data.count },
              paidCounts: { [itemId]: data.paidCount },
              itemTruceCityId: data.cityId ?? cityId ?? null,
              itemTruceUntil: data.itemTruceUntil ?? null,
              itemTruceNextAt: data.itemTruceNextAt ?? null,
            });
            setNotice(ITEM_COPY.truceUsed(cityName ?? data.cityId ?? cityId ?? '', data.itemTruceUntil ? formatAdvisorUntil(data.itemTruceUntil) : ''));
            onTruceChanged?.();
            return;
          }
          if (itemId === 'trade_permit') {
            applyItems({
              items: { [itemId]: data.count },
              paidCounts: { [itemId]: data.paidCount },
              tradePermitUntil: data.tradePermitUntil ?? null,
            });
            setNotice(ITEM_COPY.tradePermitUsed(data.tradePermitUntil ? formatAdvisorUntil(data.tradePermitUntil) : ''));
            return;
          }
          applyItems({
            items: { [itemId]: data.count },
            paidCounts: { [itemId]: data.paidCount },
            agentSlotUntil: data.agentSlotUntil,
            agentSlotCount: data.agentSlotCount,
            agentConnLimit: data.agentConnLimit,
          });
          setNotice(ITEM_COPY.advisorUsed(formatAdvisorUntil(data.agentSlotUntil as string), data.agentSlotCount ?? 0, data.agentConnLimit ?? 0, Boolean(data.extended)));
          return;
        }
        setError(itemErrorText(res.error?.code, res.error?.message));
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : ITEM_COPY.errors.fallback);
      } finally {
        setBusy(false);
      }
    },
    [clientRef, applyItems, onTruceChanged, onCityChanged, refresh],
  );

  const useHarvestOrder = useCallback(
    async (target: { cityId?: string; x?: number; y?: number }, targetLabel: string) => {
      const { ITEM_COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        setError(ITEM_COPY.errors.fallback);
        return;
      }
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const res = await client.request(Op.USE_ITEM, { itemId: 'harvest_order', ...target });
        if (res.ok && res.data) {
          const data = res.data as unknown as UseItemResponseData;
          const nextHarvest: HarvestOrderStateView | undefined = data.harvestOrder;
          applyItems({
            items: { harvest_order: data.count },
            paidCounts: { harvest_order: data.paidCount },
            ...(nextHarvest ? { harvestOrder: nextHarvest } : {}),
          });
          setNotice(
            ITEM_COPY.harvestUsed(
              targetLabel,
              data.harvestOrderUntil ? formatAdvisorUntil(data.harvestOrderUntil) : '',
              Boolean(data.harvestOrderExtended),
            ),
          );
          onHarvestChanged?.();
          if (!nextHarvest) {
            await refresh();
          }
          return;
        }
        setError(itemErrorText(res.error?.code, res.error?.message));
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : ITEM_COPY.errors.fallback);
      } finally {
        setBusy(false);
      }
    },
    [clientRef, applyItems, onHarvestChanged, refresh],
  );

  const cancelCityTruce = useCallback(
    async (cityId: string) => {
      const { ITEM_COPY } = getCopy();
      const client = clientRef.current;
      if (!client?.connected) {
        setError(ITEM_COPY.errors.fallback);
        return;
      }
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const res = await client.request(Op.CANCEL_CITY_TRUCE, { cityId });
        if (res.ok) {
          const data = res.data as { itemTruceNextAt?: string | null } | undefined;
          applyItems({
            itemTruceCityId: null,
            itemTruceUntil: null,
            itemTruceNextAt: data?.itemTruceNextAt ?? null,
          });
          setNotice(ITEM_COPY.truceCancelled);
          onTruceChanged?.();
          return;
        }
        setError(itemErrorText(res.error?.code, res.error?.message));
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : ITEM_COPY.errors.fallback);
      } finally {
        setBusy(false);
      }
    },
    [clientRef, applyItems, onTruceChanged, refresh],
  );

  const clear = useCallback(() => {
    setOpen(false);
    setTab('bag');
    setCatalog(null);
    setError(null);
    setNotice(null);
  }, []);

  return useMemo(
    () => ({ open, tab, setTab, catalog, loading, error, notice, busy, openPanel, closePanel, refresh, buy, use, loadArtisanTargets, useHarvestOrder, cancelCityTruce, clear }),
    [open, tab, catalog, loading, error, notice, busy, openPanel, closePanel, refresh, buy, use, loadArtisanTargets, useHarvestOrder, cancelCityTruce, clear],
  );
}
