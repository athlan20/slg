/** 背包与商店弹窗（v90 AISLG-222；v108 AISLG-251 加元宝余额、双价购买与充值面板；v109 AISLG-253 加兑换码；
 *  AISLG-255 把兑换码并入充值面板，不再单独占一个页签入口）：
 *  账号菜单「背包 / 商店」打开。固定高度不滚动：列表用 PagedList 分页（每页最多 6 种）。顶部余额条放礼金与元宝余额和「充值」入口；
 *  点「充值」时面板替换背包 / 商店列表（充值面板内是 Creem 商品卡、淘宝卡片与兑换码区块）。底部常驻换季说明。role 按功能命名（AGENTS 前端规范）。
 */

import { useCopy } from '../../i18n/bundle';
import { formatAdvisorUntil } from '../../api/itemText';
import type { ItemCounts, ItemDefView, ItemId } from '../../api/protocol';
import type { ItemsSession, ItemsTab } from '../../state/itemsSession';
import type { RedeemSession } from '../../state/redeemSession';
import type { TopupSession } from '../../state/topupSession';
import type { GiftView } from '../../state/useCityList';
import { Modal } from '../ui/Modal';
import { PagedList } from '../ui/PagedList';
import { ItemShopRow } from './ItemShopRow';
import { ItemBalanceStrip } from './ItemBalanceStrip';
import { TopupPanel } from './TopupPanel';

interface ItemsModalProps {
  session: ItemsSession;
  topup: TopupSession;
  redeem: RedeemSession;
  counts: ItemCounts | null;
  paidCounts: ItemCounts | null;
  gift: GiftView | null;
  ingot: number | null;
  /** 幕僚令生效到的时刻（ISO；null = 未生效） */
  governanceUntil: string[];
  agentSlotUntil: string | null;
  /** 幕僚令额外条数与账号 Agent 连接上限（v127） */
  agentSlotCount: number;
  agentConnLimit: number | null;
}

export function ItemsModal({ session, topup, redeem, counts, paidCounts, gift, ingot, governanceUntil, agentSlotUntil, agentSlotCount, agentConnLimit }: ItemsModalProps) {
  const { ITEM_COPY } = useCopy();
  const catalog = session.catalog ?? [];
  const orders = governanceUntil.filter(iso => Date.parse(iso) > Date.now());
  const shop = catalog.filter((def) => def.shopPrice !== null || def.ingotPrice !== null);
  const ownedOf = (id: ItemId) => counts?.[id] ?? 0;
  const paidOf = (id: ItemId) => paidCounts?.[id] ?? 0;
  const balances = { gift: gift?.balance ?? null, ingot };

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
    <Modal role="背包商店" title={ITEM_COPY.title} onClose={session.closePanel} fill>
      <ItemBalanceStrip gift={balances.gift} ingot={ingot} topup={topup} />
      {topup.panelOpen ? (
        <TopupPanel topup={topup} redeem={redeem} />
      ) : (
        <>
          <div role="背包商店-页签" className="flex shrink-0 items-center gap-1.5">
            {tabButton('bag', '背包商店-页签-背包', ITEM_COPY.tabBag)}
            {tabButton('shop', '背包商店-页签-商店', ITEM_COPY.tabShop)}
          </div>
          {orders.length > 0 ? (
            <p role="背包商店-执政令生效" className="shrink-0 text-[11.5px] leading-snug text-st-online">
              {ITEM_COPY.governanceActive(orders.length)} {orders.map(formatAdvisorUntil).join(' · ')}
            </p>
          ) : null}
          {session.tab === 'bag' ? (
            <PagedList<ItemDefView>
              role="背包商店-背包列表"
              items={catalog}
              maxPerPage={6}
              gap={6}
              gapClass="gap-1.5"
              keyOf={(def) => def.id}
              empty={<p className="text-[12px] text-faint">{session.loading ? ITEM_COPY.loading : ''}</p>}
              renderRow={(def) => (
                <div role="背包商店-背包行" className="flex items-center gap-2 rounded border border-line-soft px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <b className="block truncate text-[13px]">{ITEM_COPY.names[def.id]}</b>
                    <small className="block text-[11.5px] text-dim" title={ITEM_COPY.descs[def.id]}>{ITEM_COPY.descs[def.id]}</small>
                  </div>
                  {def.id === 'advisor_order' && agentSlotUntil && new Date(agentSlotUntil).getTime() > Date.now() ? (
                    <span role="背包商店-背包行-幕僚令生效" className="shrink-0 text-[11.5px] text-st-online">
                      {ITEM_COPY.advisorActive(agentSlotCount, agentConnLimit, formatAdvisorUntil(agentSlotUntil))}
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
                  {def.id === 'advisor_order' || def.id === 'governance_order' ? (
                    <button
                      type="button"
                      role="背包商店-背包行-使用"
                      disabled={session.busy || ownedOf(def.id) <= 0 || (def.id === 'governance_order' && orders.length >= 3)}
                      onClick={() => void session.use(def.id)}
                      className="shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {ITEM_COPY.use}
                    </button>
                  ) : null}
                </div>
              )}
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
                <ItemShopRow
                  def={def}
                  owned={ownedOf(def.id)}
                  paidKept={paidOf(def.id)}
                  balances={balances}
                  busy={session.busy}
                  onBuy={(itemId, count, price, currency) => void session.buy(itemId, count, price, currency)}
                />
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
  );
}
