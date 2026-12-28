/** 背包与商店弹窗（v90 AISLG-222；v108 AISLG-251 加元宝余额、双价购买与充值面板；v109 AISLG-253 加兑换码；
 *  AISLG-255 把兑换码并入充值面板，不再单独占一个页签入口）：
 *  账号菜单「背包 / 商店」打开。固定高度不滚动：列表用 PagedList 分页（每页最多 6 种）。顶部余额条放礼金与元宝余额和「充值」入口；
 *  点「充值」时面板替换背包 / 商店列表（充值面板内是 Creem 商品卡、淘宝卡片与兑换码区块）。底部常驻换季说明。role 按功能命名（AGENTS 前端规范）。
 */

import { useState } from 'react';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { formatAdvisorUntil } from '../../api/itemText';
import type { ArtisanOrderDailyView, CityRefView, HarvestOrderStateView, ItemCounts, ItemDefView, ItemId } from '../../api/protocol';
import type { ItemsSession, ItemsTab } from '../../state/itemsSession';
import type { RedeemSession } from '../../state/redeemSession';
import type { SeasonInfo } from '../../state/seasonSession';
import type { TopupSession } from '../../state/topupSession';
import type { GiftView } from '../../state/useCityList';
import { Modal } from '../ui/Modal';
import { PagedList } from '../ui/PagedList';
import { AdvisorOrderConfirmModal } from './AdvisorOrderConfirmModal';
import { TradePermitConfirmModal } from './TradePermitConfirmModal';
import { ArtisanOrderConfirmModal } from './ArtisanOrderConfirmModal';
import { ItemShopRow } from './ItemShopRow';
import { HarvestOrderRow } from './HarvestOrderRow';
import { ItemBalanceStrip } from './ItemBalanceStrip';
import { TopupPanel } from './TopupPanel';

interface ItemsModalProps {
  session: ItemsSession;
  topup: TopupSession;
  redeem: RedeemSession;
  season: SeasonInfo | null;
  counts: ItemCounts | null;
  paidCounts: ItemCounts | null;
  gift: GiftView | null;
  ingot: number | null;
  /** 幕僚令生效到的时刻（ISO；null = 未生效） */
  agentSlotUntil: string | null;
  /** 幕僚令额外条数与账号 Agent 连接上限（v127） */
  agentSlotCount: number;
  agentConnLimit: number | null;
  /** 通商令生效截止时刻（ISO；null = 未生效；v168 AISLG-349） */
  tradePermitUntil: string | null;
  /** 账号城池列表与当前城（v158，AISLG-342 免战牌选城用） */
  cities: CityRefView[];
  activeCityId: string | null;
  itemTruceCityId: string | null;
  itemTruceUntil: string | null;
  itemTruceNextAt: string | null;
  /** 能工巧匠令每日额度（AISLG-363） */
  artisanOrderDaily: ArtisanOrderDailyView | null;
  /** 丰收令状态（v171，AISLG-364） */
  harvestOrder: HarvestOrderStateView | null;
}

export function ItemsModal({
  session,
  topup,
  redeem,
  season,
  counts,
  paidCounts,
  gift,
  ingot,
  agentSlotUntil,
  agentSlotCount,
  agentConnLimit,
  tradePermitUntil,
  cities,
  activeCityId,
  itemTruceCityId,
  itemTruceUntil,
  itemTruceNextAt,
  artisanOrderDaily,
  harvestOrder,
}: ItemsModalProps) {
  const { ITEM_COPY } = useCopy();
  const catalog = session.catalog ?? [];
  const shop = catalog.filter((def) => def.shopPrice !== null || def.ingotPrice !== null);
  const ownedOf = (id: ItemId) => counts?.[id] ?? 0;
  const paidOf = (id: ItemId) => paidCounts?.[id] ?? 0;
  const balances = { gift: gift?.balance ?? null, ingot };
  const [advisorConfirmOpen, setAdvisorConfirmOpen] = useState(false);
  const [tradePermitConfirmOpen, setTradePermitConfirmOpen] = useState(false);
  const [artisanConfirmOpen, setArtisanConfirmOpen] = useState(false);
  const artisanRemaining = artisanOrderDaily?.remaining ?? 0;
  const tradePermitActive = Boolean(tradePermitUntil && new Date(tradePermitUntil).getTime() > Date.now());
  const [truceCityId, setTruceCityId] = useState<string>(activeCityId ?? cities[0]?.id ?? '');
  const selectedCityId = cities.some((city) => city.id === truceCityId) ? truceCityId : (activeCityId ?? cities[0]?.id ?? '');
  const selectedCityName = tName(cities.find((city) => city.id === selectedCityId)?.name ?? '');
  const truceActiveCity = itemTruceCityId && itemTruceUntil && new Date(itemTruceUntil).getTime() > Date.now()
    ? cities.find((city) => city.id === itemTruceCityId) ?? null
    : null;
  const truceActive = Boolean(itemTruceCityId && itemTruceUntil && new Date(itemTruceUntil).getTime() > Date.now());
  const truceCooling = Boolean(itemTruceNextAt && new Date(itemTruceNextAt).getTime() > Date.now());

  const tabButton = (value: ItemsTab, role: string, label: string) => (
    <button
      type="button"
      role={role}
      aria-pressed={session.tab === value}
      onClick={() => session.setTab(value)}
      className={`cursor-pointer rounded border px-3 py-1 text-[12.5px] ${
        session.tab === value ? 'border-accent-dim bg-accent-soft text-accent' : 'border-line bg-panel-2 text-dim hover:text-fg'
      }`}
    >
      {label}
    </button>
  );

  return (
    <>
      <Modal
        role="背包商店"
        title={ITEM_COPY.title}
        onClose={() => {
          if (advisorConfirmOpen) {
            setAdvisorConfirmOpen(false);
          } else if (tradePermitConfirmOpen) {
            setTradePermitConfirmOpen(false);
          } else if (artisanConfirmOpen) {
            setArtisanConfirmOpen(false);
          } else {
            session.closePanel();
          }
        }}
        fill
      >
      <ItemBalanceStrip gift={balances.gift} ingot={ingot} topup={topup} />
      {topup.panelOpen ? (
        <TopupPanel topup={topup} redeem={redeem} />
      ) : (
        <>
          <div role="背包商店-页签" className="flex shrink-0 items-center gap-1.5">
            {tabButton('bag', '背包商店-页签-背包', ITEM_COPY.tabBag)}
            {tabButton('shop', '背包商店-页签-商店', ITEM_COPY.tabShop)}
          </div>
          {session.tab === 'bag' ? (
            <PagedList<ItemDefView>
              role="背包商店-背包列表"
              items={catalog}
              maxPerPage={6}
              gap={6}
              gapClass="gap-1.5"
              keyOf={(def) => def.id}
              empty={<p className="text-[12px] text-faint">{session.loading ? ITEM_COPY.loading : ''}</p>}
              renderRow={(def) => {
                if (def.id === 'harvest_order') {
                  return (
                    <HarvestOrderRow
                      session={session}
                      owned={ownedOf(def.id)}
                      paidKept={paidOf(def.id)}
                      harvestOrder={harvestOrder}
                      activeCityId={activeCityId}
                    />
                  );
                }
                return (
                <div role="背包商店-背包行" className="flex flex-wrap items-center gap-2 rounded border border-line-soft px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <b className="block truncate text-[13px]">{ITEM_COPY.names[def.id]}</b>
                    <small className="block truncate text-[11.5px] text-dim">{ITEM_COPY.descs[def.id]}</small>
                    {def.id === 'artisan_order' ? (
                      <small role="背包商店-背包行-能工巧匠令规则" className="block truncate text-[10.5px] text-faint" title={ITEM_COPY.artisanRule}>
                        {ITEM_COPY.artisanRule}
                      </small>
                    ) : null}
                    {def.id === 'artisan_order' && artisanOrderDaily ? (
                      <small role="背包商店-背包行-能工巧匠令次数" className="block truncate text-[10.5px] text-warn">
                        {ITEM_COPY.artisanRemaining(artisanOrderDaily.used, artisanOrderDaily.limit, artisanRemaining)}
                      </small>
                    ) : null}
                    {def.id === 'truce_card' && truceActive && itemTruceUntil ? (
                      <small role="背包商店-背包行-免战牌生效" className="block truncate text-[11.5px] text-st-online">
                        {ITEM_COPY.truceActive(truceActiveCity ? tName(truceActiveCity.name) : (itemTruceCityId ?? ''), formatAdvisorUntil(itemTruceUntil))}
                      </small>
                    ) : null}
                    {def.id === 'truce_card' && truceCooling && itemTruceNextAt ? (
                      <small role="背包商店-背包行-免战牌冷却" className="block truncate text-[11.5px] text-warn">
                        {ITEM_COPY.truceCooldown(formatAdvisorUntil(itemTruceNextAt))}
                      </small>
                    ) : null}
                  </div>
                  {def.id === 'advisor_order' && agentSlotUntil && new Date(agentSlotUntil).getTime() > Date.now() ? (
                    <span role="背包商店-背包行-幕僚令生效" className="shrink-0 text-[11.5px] text-st-online">
                      {ITEM_COPY.advisorActive(agentSlotCount, agentConnLimit, formatAdvisorUntil(agentSlotUntil))}
                    </span>
                  ) : null}
                  {def.id === 'trade_permit' && tradePermitActive && tradePermitUntil ? (
                    <span role="背包商店-背包行-通商令生效" className="shrink-0 text-[11.5px] text-st-online">
                      {ITEM_COPY.tradePermitActive(formatAdvisorUntil(tradePermitUntil))}
                    </span>
                  ) : null}
                  {paidOf(def.id) > 0 ? (
                    <span role="item-paid-count" className="shrink-0 text-[11.5px] text-accent">
                      {ITEM_COPY.paidKept(paidOf(def.id))}
                    </span>
                  ) : null}
                  <span role="背包商店-背包行-数量" className="shrink-0 font-mono text-[13px] tabular-nums">
                    ×{ownedOf(def.id)}
                  </span>
                  {def.id === 'advisor_order' ? (
                    <button
                      type="button"
                      role="背包商店-背包行-使用"
                      disabled={session.busy || ownedOf(def.id) <= 0}
                      onClick={() => setAdvisorConfirmOpen(true)}
                      className="shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {ITEM_COPY.use}
                    </button>
                  ) : null}
                  {def.id === 'trade_permit' ? (
                    <button
                      type="button"
                      role="背包商店-通商令使用"
                      disabled={session.busy || ownedOf(def.id) <= 0 || tradePermitActive}
                      onClick={() => setTradePermitConfirmOpen(true)}
                      className="shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {ITEM_COPY.use}
                    </button>
                  ) : null}
                  {def.id === 'artisan_order' ? (
                    <button
                      type="button"
                      role="背包商店-背包行-能工巧匠令使用"
                      disabled={session.busy || ownedOf(def.id) <= 0 || artisanRemaining <= 0}
                      onClick={() => setArtisanConfirmOpen(true)}
                      className="shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {ITEM_COPY.use}
                    </button>
                  ) : null}
                  {def.id === 'truce_card' ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {cities.length > 0 ? (
                        <select
                          role="背包商店-免战牌选城"
                          aria-label={ITEM_COPY.truceCityLabel}
                          value={selectedCityId}
                          disabled={session.busy || truceActive}
                          onChange={(e) => setTruceCityId(e.target.value)}
                          className="max-w-[140px] rounded border border-line bg-panel-2 px-1.5 py-1 text-[12px] text-fg disabled:opacity-40"
                        >
                          {cities.map((city) => (
                            <option key={city.id} value={city.id}>
                              {tName(city.name)}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {truceActive && itemTruceCityId ? (
                        <button
                          type="button"
                          role="背包商店-免战牌解除"
                          disabled={session.busy}
                          onClick={() => void session.cancelCityTruce(itemTruceCityId)}
                          className="shrink-0 cursor-pointer rounded border border-line px-2 py-1 text-[12px] text-dim hover:border-warn hover:text-warn disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {ITEM_COPY.truceCancel}
                        </button>
                      ) : (
                        <button
                          type="button"
                          role="背包商店-免战牌使用"
                          disabled={session.busy || ownedOf(def.id) <= 0 || !selectedCityId || truceActive || truceCooling}
                          onClick={() => void session.use(def.id, selectedCityId, selectedCityName)}
                          className="shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {ITEM_COPY.use}
                        </button>
                      )}
                    </div>
                  ) : null}
                </div>
                );
              }}
            />
          ) : (
            <PagedList<ItemDefView>
              role="背包商店-商店列表"
              items={shop}
              maxPerPage={6}
              gap={6}
              gapClass="gap-1.5"
              keyOf={(def) => def.id}
              empty={<p className="text-[12px] text-faint">{session.loading ? ITEM_COPY.loading : ITEM_COPY.shopEmpty}</p>}
              renderRow={(def) => (
                <div key={def.id} className="flex flex-col gap-0.5">
                  <ItemShopRow
                    def={def}
                    owned={ownedOf(def.id)}
                    paidKept={paidOf(def.id)}
                    balances={balances}
                    busy={session.busy}
                    artisanDaily={artisanOrderDaily}
                    onBuy={(itemId, count, price, currency) => void session.buy(itemId, count, price, currency)}
                  />
                  {def.id === 'harvest_order' ? (
                    <p role="背包商店-商店丰收令规则" className="px-2.5 text-[11px] leading-relaxed text-dim">
                      {ITEM_COPY.harvestRule(
                        harvestOrder?.dailyRemaining ?? 0,
                        harvestOrder?.dailyLimit ?? 10,
                        harvestOrder?.resetAt ? formatAdvisorUntil(harvestOrder.resetAt) : '',
                      )}
                    </p>
                  ) : null}
                </div>
              )}
            />
          )}
        </>
      )}
      {session.error ? (
        <p role="背包商店-错误" className="shrink-0 text-[12px] text-st-error">
          {session.error}
        </p>
      ) : null}
      {session.notice ? (
        <p role="背包商店-提示" className="shrink-0 text-[12px] text-st-online">
          {session.notice}
        </p>
      ) : null}
      <p role="背包商店-换季提示" className="shrink-0 text-[11.5px] text-faint">
        {ITEM_COPY.seasonNote}
      </p>
      </Modal>
      {advisorConfirmOpen ? (
        <AdvisorOrderConfirmModal
          season={season}
          agentSlotUntil={agentSlotUntil}
          agentSlotCount={agentSlotCount}
          agentConnLimit={agentConnLimit}
          owned={ownedOf('advisor_order')}
          busy={session.busy}
          onCancel={() => setAdvisorConfirmOpen(false)}
          onConfirm={() => {
            setAdvisorConfirmOpen(false);
            void session.use('advisor_order');
          }}
        />
      ) : null}
      {tradePermitConfirmOpen ? (
        <TradePermitConfirmModal
          season={season}
          tradePermitUntil={tradePermitUntil}
          owned={ownedOf('trade_permit')}
          busy={session.busy}
          onCancel={() => setTradePermitConfirmOpen(false)}
          onConfirm={() => {
            setTradePermitConfirmOpen(false);
            void session.use('trade_permit');
          }}
        />
      ) : null}
      {artisanConfirmOpen ? (
        <ArtisanOrderConfirmModal
          owned={ownedOf('artisan_order')}
          busy={session.busy}
          daily={artisanOrderDaily}
          loadTargets={session.loadArtisanTargets}
          onCancel={() => setArtisanConfirmOpen(false)}
          onConfirm={(target) => {
            setArtisanConfirmOpen(false);
            void session.use('artisan_order', target.cityId, target.cityName, target.buildId);
          }}
        />
      ) : null}
    </>
  );
}
