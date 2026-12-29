/** 背包与商店共用选中项，充值时暂时替换目录。 */
import './items.css';
import { useState } from 'react';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { formatAdvisorUntil } from '../../api/itemText';
import type { ArtisanOrderDailyView, CityRefView, HarvestOrderStateView, ItemCounts, ItemId } from '../../api/protocol';
import type { ItemsSession, ItemsTab } from '../../state/itemsSession';
import type { RedeemSession } from '../../state/redeemSession';
import type { SeasonInfo } from '../../state/seasonSession';
import type { TopupSession } from '../../state/topupSession';
import type { GiftView } from '../../state/useCityList';
import { Modal } from '../ui/Modal';
import { AdvisorOrderConfirmModal } from './AdvisorOrderConfirmModal';
import { TradePermitConfirmModal } from './TradePermitConfirmModal';
import { ArtisanOrderConfirmModal } from './ArtisanOrderConfirmModal';
import { ItemShopRow } from './ItemShopRow';
import { HarvestOrderRow, HarvestStatus } from './HarvestOrderRow';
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
  const [selected, select] = useState<ItemId>();
  const buying = session.tab === 'shop';
  const list = buying ? shop : catalog;
  const def = list.find(item => item.id === selected) ?? list[0];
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
      className="items-tab"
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
      <div role="背包商店-导航" className="items-nav">
        {!topup.panelOpen && (
          <div role="背包商店-页签" className="flex">
            {tabButton('bag', '背包商店-页签-背包', ITEM_COPY.tabBag)}
            {tabButton('shop', '背包商店-页签-商店', ITEM_COPY.tabShop)}
          </div>
        )}
        <ItemBalanceStrip gift={balances.gift} ingot={ingot} topup={topup} />
      </div>
      {topup.panelOpen ? (
        <TopupPanel topup={topup} redeem={redeem} />
      ) : (
        <div role="背包商店-道具浏览" className="items-layout">
          <div role={buying ? '背包商店-商店列表' : '背包商店-背包列表'} className="items-list">
            {list.map(item => (
              <button key={item.id} type="button" aria-pressed={item.id === def?.id}
                onClick={() => select(item.id)}>
                <span>{ITEM_COPY.names[item.id]}</span>
                <span>{buying
                  ? item.shopPrice !== null ? ITEM_COPY.price(item.shopPrice) : ITEM_COPY.priceIngot(item.ingotPrice!)
                  : `× ${ownedOf(item.id)}`}</span>
              </button>
            ))}
          </div>
          {def ? (
            <section role="背包商店-道具详情" key={session.tab + def.id} className="items-detail">
              <header role="背包商店-道具标题">
                <h4>{ITEM_COPY.names[def.id]}</h4>
                <span role={buying ? '背包商店-商店行-已有' : '背包商店-背包行-数量'}>
                  {ITEM_COPY.owned(ownedOf(def.id))}
                </span>
              </header>
              <div role="背包商店-道具说明" className="items-description">
                <p>{ITEM_COPY.descs[def.id]}</p>
                {paidOf(def.id) > 0 && <small role="item-paid-count">{ITEM_COPY.paidKept(paidOf(def.id))}</small>}
                {def.id === 'artisan_order' && artisanOrderDaily && (
                  <small role="背包商店-能工巧匠令次数" className="text-warn">
                    {ITEM_COPY.artisanRemaining(artisanOrderDaily.used, artisanOrderDaily.limit, artisanRemaining)}
                  </small>
                )}
                {def.id === 'harvest_order' && buying && (
                  <small role="背包商店-商店丰收令规则">{harvestOrder?.resetAt
                    ? ITEM_COPY.harvestRule(harvestOrder.dailyRemaining, harvestOrder.dailyLimit, formatAdvisorUntil(harvestOrder.resetAt))
                    : ITEM_COPY.harvestRuleShort(harvestOrder?.dailyRemaining ?? 0, harvestOrder?.dailyLimit ?? 10)}</small>
                )}
                {def.id === 'harvest_order' && !buying && <HarvestStatus harvestOrder={harvestOrder} />}
              </div>
              {buying ? (
                <ItemShopRow def={def} owned={ownedOf(def.id)} balances={balances} busy={session.busy}
                  onBuy={(id, count, price, currency) => void session.buy(id, count, price, currency)} />
              ) : def.id === 'harvest_order' ? (
                <HarvestOrderRow session={session} owned={ownedOf(def.id)} harvestOrder={harvestOrder} activeCityId={activeCityId} />
              ) : (
                <div role="背包商店-背包行" className="items-actions">
                  {(def.id === 'city_order' || def.id === 'city_order_adv') && (
                    <p className="text-dim">{ITEM_COPY.moveHint}</p>
                  )}
                  {def.id === 'truce_card' && truceActive && itemTruceUntil ? (
                    <small role="背包商店-背包行-免战牌生效" className="block text-[11.5px] text-st-online">
                      {ITEM_COPY.truceActive(truceActiveCity ? tName(truceActiveCity.name) : (itemTruceCityId ?? ''), formatAdvisorUntil(itemTruceUntil))}
                    </small>
                  ) : null}
                  {def.id === 'truce_card' && truceCooling && itemTruceNextAt ? (
                    <small role="背包商店-背包行-免战牌冷却" className="block text-[11.5px] text-warn">
                      {ITEM_COPY.truceCooldown(formatAdvisorUntil(itemTruceNextAt))}
                    </small>
                  ) : null}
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
                    <div role="背包商店-免战牌操作" className="items-truce">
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
              )}
            </section>
          ) : <p className="text-dim">{session.loading ? ITEM_COPY.loading : buying ? ITEM_COPY.shopEmpty : ''}</p>}
        </div>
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
      <p role="背包商店-换季提示" className="shrink-0 text-[11.5px] text-dim">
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
