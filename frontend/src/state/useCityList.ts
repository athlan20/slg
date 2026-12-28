// 多城会话状态（v24，AISLG-58，从 useGameSession 拆出以控制单文件行数）：
// - 账号全部城池、固定城池归属（GET_STATE 的 cities / fixedCities）；
// - 当前操作的城池：选中后由请求层（api/cityScope）给城池类协议统一注入 cityId，
//   GET_STATE 随之返回该城的状态。登录 / 登出 / 重置账号复位为主城。

import { useCallback, useState } from 'react';
import { getActiveCityId, setActiveCityId } from '../api/cityScope';
import type {
  BranchInfoView,
  CapitalSwapView,
  CityRefView,
  CityView,
  FixedCityView,
  ItemCounts,
  MoveCityView,
  HarvestOrderStateView,
  PlunderDailyView,
  ArtisanOrderDailyView,
} from '../api/protocol';
import { normalizeFixedCities } from './fixedCities';

/** 账号礼金（v89，AISLG-221）：余额与每季发放额度（GET_STATE 的 gift / giftSeasonGrant，未拉到为 null） */
export interface GiftView {
  balance: number;
  seasonGrant: number;
}

/** 道具 / 货币变化的增量（只含给出的字段） */
export interface ItemsUpdate {
  items?: Partial<ItemCounts>;
  paidCounts?: Partial<ItemCounts>;
  gift?: number;
  ingot?: number;
  /** 幕僚令到期时刻（ISO；null = 未生效）；缺省不改 */
  agentSlotUntil?: string | null;
  /** 幕僚令额外条数与账号 Agent 连接上限（v127）；缺省不改 */
  agentSlotCount?: number;
  agentConnLimit?: number;
  /** 通商令生效截止时刻（v168，AISLG-349）；缺省不改 */
  tradePermitUntil?: string | null;
  /** 道具免战状态（v158，AISLG-342）；缺省不改 */
  itemTruceCityId?: string | null;
  itemTruceUntil?: string | null;
  itemTruceNextAt?: string | null;
  /** 能工巧匠令每日额度（AISLG-363）；缺省不改 */
  artisanOrderDaily?: ArtisanOrderDailyView;
  /** 丰收令状态（v171，AISLG-364）；缺省不改 */
  harvestOrder?: HarvestOrderStateView | null;
}

export interface CityList {
  cities: CityRefView[];
  /** 本季固定城池与当前归属（AISLG-316；GET_STATE 的 fixedCities，字段缺省时为空数组） */
  fixedCities: FixedCityView[];
  captures: Map<number, FixedCityView>;
  acknowledgeCaptures: (shown: Map<number, FixedCityView>) => void;
  branch: BranchInfoView | null;
  /** 设为主城的账号级状态与逐分城不可设原因（v82，AISLG-205；GET_STATE 的 capitalSwap，未拉到为 null） */
  capitalSwap: CapitalSwapView | null;
  /** 账号礼金（账号级，不分城；账号菜单显示） */
  gift: GiftView | null;
  /** 道具背包数量（v90，AISLG-222；GET_STATE 的 items，未拉到为 null） */
  items: ItemCounts | null;
  /** 每种道具里元宝买的张数（v108，AISLG-251；换季保留，未拉到为 null） */
  paidCounts: ItemCounts | null;
  /** 元宝余额（v108，AISLG-251；永久保留，未拉到为 null） */
  ingot: number | null;
  /** 幕僚令生效到的时刻（v126，AISLG-291；ISO，null = 未生效 / 未拉到） */
  agentSlotUntil: string | null;
  /** 幕僚令生效中的额外条数（v127，AISLG-292；0 = 未生效） */
  agentSlotCount: number;
  /** 账号当前的 Agent 连接上限（v127；null = 未拉到） */
  agentConnLimit: number | null;
  /** 通商令生效截止时刻（v168，AISLG-349；ISO，null = 未生效 / 未拉到） */
  tradePermitUntil: string | null;
  /** 道具免战状态（v158，AISLG-342） */
  itemTruceCityId: string | null;
  itemTruceUntil: string | null;
  itemTruceNextAt: string | null;
  /** 能工巧匠令每日额度（AISLG-363；GET_STATE / GET_ITEMS / 推送同步） */
  artisanOrderDaily: ArtisanOrderDailyView | null;
  /** 城池迁移视图（v91，AISLG-220；GET_STATE 的 moveCity，未拉到为 null） */
  moveCity: MoveCityView | null;
  /** 丰收令状态（v171，AISLG-364；GET_STATE / GET_ITEMS 的 harvestOrder） */
  harvestOrder: HarvestOrderStateView | null;
  /** 今日掠夺次数（野地与 NPC 城合计）与下一次的收益倍数（v118，AISLG-270；v122 AISLG-275 起共用计数；GET_STATE 的 plunderDaily，未拉到为 null） */
  plunderDaily: PlunderDailyView | null;
  /** 当前正在操作的城池 id（null = 尚未获取） */
  activeCityId: string | null;
  /** 吸收一次 GET_STATE 响应的 cities / fixedCities / branch；选中的城已不存在时复位主城 */
  applyState: (data: Record<string, unknown> | undefined) => void;
  /** 吸收道具变化（BUY_ITEM / GET_ITEMS 响应、PUSH_ACCOUNT_STATE items_changed / ingot_changed）：只改给出的字段，礼金余额保留每季额度 */
  applyItems: (update: ItemsUpdate) => void;
  /** 登录 / 登出 / 重置时复位 */
  reset: () => void;
  /** 切换操作城池：改请求注入、清掉旧城状态，随后由调用方重拉 */
  select: (cityId: string) => boolean;
}

export function useCityList(setCity: (city: CityView | null) => void): CityList {
  const [cities, setCities] = useState<CityRefView[]>([]);
  const [{ fixedCities, captures }, setRealm] = useState(emptyRealm);
  const acknowledgeCaptures = useCallback((shown: Map<number, FixedCityView>) => {
    setRealm(prev => {
      const captures = new Map(prev.captures);
      for (const [id, from] of shown) {
        if (captures.get(id) === from) captures.delete(id);
      }
      return { ...prev, captures };
    });
  }, []);
  const [branch, setBranch] = useState<BranchInfoView | null>(null);
  const [capitalSwap, setCapitalSwap] = useState<CapitalSwapView | null>(null);
  const [gift, setGift] = useState<GiftView | null>(null);
  const [items, setItems] = useState<ItemCounts | null>(null);
  const [paidCounts, setPaidCounts] = useState<ItemCounts | null>(null);
  const [ingot, setIngot] = useState<number | null>(null);
  const [agentSlotUntil, setAgentSlotUntil] = useState<string | null>(null);
  const [agentSlotCount, setAgentSlotCount] = useState(0);
  const [agentConnLimit, setAgentConnLimit] = useState<number | null>(null);
  const [tradePermitUntil, setTradePermitUntil] = useState<string | null>(null);
  const [itemTruce, setItemTruce] = useState<{ cityId: string | null; until: string | null }>({ cityId: null, until: null });
  const [itemTruceNextAt, setItemTruceNextAt] = useState<string | null>(null);
  const [artisanOrderDaily, setArtisanOrderDaily] = useState<ArtisanOrderDailyView | null>(null);
  const [moveCity, setMoveCity] = useState<MoveCityView | null>(null);
  const [harvestOrder, setHarvestOrder] = useState<HarvestOrderStateView | null>(null);
  const [plunderDaily, setPlunderDaily] = useState<PlunderDailyView | null>(null);
  const [activeCityId, setActive] = useState<string | null>(null);

  const applyState = useCallback((data: Record<string, unknown> | undefined) => {
    const list = data?.cities as CityRefView[] | undefined;
    if (Array.isArray(list)) {
      setCities(list);
      const selected = getActiveCityId();
      if (selected !== null && !list.some((item) => item.id === selected)) {
        setActiveCityId(null);
      }
    }
    const info = data?.branch as BranchInfoView | undefined;
    if (info) {
      setBranch(info);
    }
    // 固定城池（AISLG-316）：字段缺省时保留现状（旧服务端不下发），给出数组才接受
    if (data !== undefined && data !== null && 'fixedCities' in data) {
      const next = normalizeFixedCities(data.fixedCities);
      // 会话内保留尚未展示的易主，首次同步、失守和重复快照都不触发庆祝。
      setRealm(prev => {
        const previous = new Map(prev.fixedCities.map(city => [city.id, city]));
        const captures = new Map<number, FixedCityView>();
        for (const city of next) {
          const old = previous.get(city.id);
          if (!city.mine || !old) continue;
          const from = old.mine ? prev.captures.get(city.id) : old;
          if (from) captures.set(city.id, from);
        }
        return { fixedCities: next, captures };
      });
    }
    const swap = data?.capitalSwap as CapitalSwapView | undefined;
    if (swap) {
      setCapitalSwap(swap);
    }
    if (typeof data?.gift === 'number' && typeof data?.giftSeasonGrant === 'number') {
      setGift({ balance: data.gift, seasonGrant: data.giftSeasonGrant });
    }
    const bag = data?.items as ItemCounts | undefined;
    if (bag && typeof bag === 'object') {
      setItems(bag);
    }
    const paid = data?.paidCounts as ItemCounts | undefined;
    if (paid && typeof paid === 'object') {
      setPaidCounts(paid);
    }
    if (typeof data?.ingot === 'number') {
      setIngot(data.ingot);
    }
    if (data && 'agentSlotUntil' in data) {
      setAgentSlotUntil(typeof data.agentSlotUntil === 'string' ? data.agentSlotUntil : null);
    }
    if (typeof data?.agentSlotCount === 'number') {
      setAgentSlotCount(data.agentSlotCount);
    }
    if (typeof data?.agentConnLimit === 'number') {
      setAgentConnLimit(data.agentConnLimit);
    }
    if (data && 'tradePermitUntil' in data) {
      setTradePermitUntil(typeof data.tradePermitUntil === 'string' ? data.tradePermitUntil : null);
    }
    const artisanDaily = data?.artisanOrderDaily as ArtisanOrderDailyView | undefined;
    if (artisanDaily && typeof artisanDaily.limit === 'number' && typeof artisanDaily.remaining === 'number') {
      setArtisanOrderDaily(artisanDaily);
    }
    const move = data?.moveCity as MoveCityView | undefined;
    if (move && Array.isArray(move.cities)) {
      setMoveCity(move);
    }
    const harvest = data?.harvestOrder as HarvestOrderStateView | undefined;
    if (harvest && typeof harvest.dailyRemaining === 'number') {
      setHarvestOrder(harvest);
    }
    const plunder = data?.plunderDaily as PlunderDailyView | undefined;
    if (plunder && typeof plunder.count === 'number' && typeof plunder.lootPercent === 'number') {
      setPlunderDaily(plunder);
    }
    const city = data?.city as CityView | undefined;
    if (city) {
      setActive(city.id);
      if ('itemTruceNextAt' in city) {
        setItemTruceNextAt(typeof city.itemTruceNextAt === 'string' ? city.itemTruceNextAt : null);
      }
      if ('itemTruceUntil' in city) {
        if (typeof city.itemTruceUntil === 'string') {
          setItemTruce({ cityId: city.id, until: city.itemTruceUntil });
        } else {
          setItemTruce((prev) => (prev.cityId === city.id ? { cityId: null, until: null } : prev));
        }
      }
    }
  }, []);

  const applyItems = useCallback((update: ItemsUpdate) => {
    if (update.items) {
      const patch = update.items;
      setItems((prev) => ({ ...(prev ?? ({} as ItemCounts)), ...patch }) as ItemCounts);
    }
    if (update.paidCounts) {
      const patch = update.paidCounts;
      setPaidCounts((prev) => ({ ...(prev ?? ({} as ItemCounts)), ...patch }) as ItemCounts);
    }
    if (typeof update.ingot === 'number') {
      setIngot(update.ingot);
    }
    if (update.agentSlotUntil !== undefined) {
      setAgentSlotUntil(update.agentSlotUntil);
    }
    if (typeof update.agentSlotCount === 'number') {
      setAgentSlotCount(update.agentSlotCount);
    }
    if (typeof update.agentConnLimit === 'number') {
      setAgentConnLimit(update.agentConnLimit);
    }
    if (update.tradePermitUntil !== undefined) {
      setTradePermitUntil(update.tradePermitUntil);
    }
    if (update.itemTruceCityId !== undefined || update.itemTruceUntil !== undefined) {
      setItemTruce((prev) => ({
        cityId: update.itemTruceCityId !== undefined ? update.itemTruceCityId : prev.cityId,
        until: update.itemTruceUntil !== undefined ? update.itemTruceUntil : prev.until,
      }));
    }
    if (update.itemTruceNextAt !== undefined) {
      setItemTruceNextAt(update.itemTruceNextAt);
    }
    if (update.artisanOrderDaily !== undefined) {
      setArtisanOrderDaily(update.artisanOrderDaily);
    }
    if (update.harvestOrder !== undefined) {
      setHarvestOrder(update.harvestOrder);
    }
    if (typeof update.gift === 'number') {
      const balance = update.gift;
      // 每季额度来自 GET_STATE（giftSeasonGrant）；还没拉到时不凭空造数
      setGift((prev) => (prev ? { balance, seasonGrant: prev.seasonGrant } : prev));
    }
  }, []);

  const reset = useCallback(() => {
    setActiveCityId(null);
    setCities([]);
    setRealm(emptyRealm());
    setBranch(null);
    setCapitalSwap(null);
    setGift(null);
    setItems(null);
    setPaidCounts(null);
    setIngot(null);
    setAgentSlotUntil(null);
    setTradePermitUntil(null);
    setItemTruce({ cityId: null, until: null });
    setItemTruceNextAt(null);
    setArtisanOrderDaily(null);
    setMoveCity(null);
    setHarvestOrder(null);
    setPlunderDaily(null);
    setActive(null);
  }, []);

  const select = useCallback(
    (cityId: string): boolean => {
      const target = cities.find((item) => item.id === cityId);
      if (!target || cityId === activeCityId) {
        return false;
      }
      setActiveCityId(target.isMain ? null : target.id);
      setActive(target.id);
      setCity(null);
      return true;
    },
    [cities, activeCityId, setCity],
  );

  return {
    cities,
    fixedCities,
    captures,
    acknowledgeCaptures,
    branch,
    capitalSwap,
    gift,
    items,
    paidCounts,
    ingot,
    agentSlotUntil,
    agentSlotCount,
    agentConnLimit,
    tradePermitUntil,
    itemTruceCityId: itemTruce.cityId,
    itemTruceUntil: itemTruce.until,
    itemTruceNextAt,
    artisanOrderDaily,
    moveCity,
    harvestOrder,
    plunderDaily,
    activeCityId,
    applyState,
    applyItems,
    reset,
    select,
  };
}

function emptyRealm() {
  return { fixedCities: [] as FixedCityView[], captures: new Map<number, FixedCityView>() };
}
