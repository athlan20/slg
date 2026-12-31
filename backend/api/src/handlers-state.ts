// GET_STATE（op 10）处理器（自 handlers.ts 拆出，AISLG-378）：
// - 全程走 readPoolOf(ctx)，无事务、无行锁、无写库；
// - 合并 accounts 表多次重复查询（gift / ingot / plunderDaily / agentSlot / tradePermit / 保护态 一次取齐）；
// - 非 cityOnly 的独立账号级查询在 readPool 上并发执行，并共享城池列表、科技、数据库时钟与野地数量。

import { readPoolOf } from './pool-config';
import { parseGetStateMode } from './get-state-request';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { loadCitySnapshotReadonly } from './city-state-read';
import { toCityView } from './views';
import { cityTitle } from '../../common/src/nobility';
import { buildCapitalSwapView, loadCapitalSwapFlags } from '../../common/src/capital-swap-db';
import { loadItemsAndPaidCounts } from '../../common/src/items-db';
import { loadArtisanOrderDaily } from '../../common/src/artisan-order-db';
import { loadMoveCityView } from '../../common/src/move-city-db';
import { SEASON_GIFT } from '../../common/src/gift';
import { effectiveExtraSlots, emptyItems } from '../../common/src/items';
import { baseAgentConnLimit } from './agent-conn-limit';
import { arenaDayIndex } from '../../common/src/arena';
import { plunderDailyView } from '../../common/src/plunder';
import { loadBranchCitiesDetail, branchStandingOf } from '../../common/src/branch-city-db';
import {
  BRANCH_AND_WILD_LIMIT,
  BRANCH_CITY_LIMIT,
  BRANCH_MIN_GOVERNMENT,
  branchHoldingDenial,
  ordinaryBranchDenial,
} from '../../common/src/branch-city';
import { loadFixedCities } from '../../common/src/fixed-city-db';
import { FAMOUS_CITY_LIMIT } from '../../common/src/famous-tenure';
import { buildHarvestOrderState, loadHarvestOrderExtras } from '../../common/src/harvest-order-db';

export async function handleGetState(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  // v150（AISLG-329）：cityOnly 缺省 = 完整模式；true 时只返回 city，跳过账号级公共查询
  const mode = parseGetStateMode(data);
  if (!mode.ok) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const accountId = conn.accountId as string;
  const readPool = readPoolOf(ctx);
  const loaded = await loadCitySnapshotReadonly(readPool, accountId);
  if (!loaded) {
    // 登录账号没有城池属于数据异常，注册流程保证每账号一城
    respondError(ctx.registry, conn, op, seq, 'INTERNAL');
    return;
  }
  const { snap, dbNow, account } = loaded;
  const city = toCityView(snap, dbNow);
  if (mode.cityOnly) {
    respondOk(ctx.registry, conn, op, seq, { city });
    return;
  }

  // 非 cityOnly：独立只读查询在 readPool 上并发执行；gift / ingot / plunderDaily / agentSlot / tradePermit
  // 直接从已合并查询的 account 行计算（0 额外 SQL）
  const [
    branchCities,
    swapFlags,
    itemData,
    baseLimit,
    artisanOrderDaily,
    moveCityRaw,
    fixedCities,
    harvestExtras,
  ] = await Promise.all([
    loadBranchCitiesDetail(readPool, accountId),
    loadCapitalSwapFlags(readPool, accountId),
    loadItemsAndPaidCounts(readPool, accountId),
    baseAgentConnLimit(readPool),
    loadArtisanOrderDaily(readPool, accountId, dbNow),
    loadMoveCityView(readPool, accountId, emptyItems()),
    loadFixedCities(readPool, accountId),
    loadHarvestOrderExtras(readPool, accountId, dbNow, true),
  ]);

  // 丰收令的 tiles 查询已包含账号全部所属野地，直接复用其长度作为 wildernessCount
  const standing = branchStandingOf(branchCities, harvestExtras.tiles.length);
  const cities = branchCities.map((row, index) => ({
    id: row.id,
    name: row.name,
    level: row.level,
    x: row.x,
    y: row.y,
    isMain: index === 0,
    kind: row.kind,
    fixedCityId: row.fixed_city_id,
    title: cityTitle(row.level, index === 0),
    nobility: city.nobility,
  }));
  const branch = {
    count: standing.branchCount,
    limit: BRANCH_CITY_LIMIT,
    ordinaryCount: standing.ordinaryCount,
    ordinaryLimit: BRANCH_CITY_LIMIT,
    fixedCount: standing.fixedCount,
    sharedCount: standing.sharedBranchCount,
    sharedLimit: BRANCH_CITY_LIMIT,
    wildernessCount: standing.wildernessCount,
    totalCount: standing.totalHoldingCount,
    totalLimit: BRANCH_AND_WILD_LIMIT,
    holdingDenial: branchHoldingDenial({
      sharedBranchCount: standing.sharedBranchCount,
      totalHoldingCount: standing.totalHoldingCount,
    }),
    ordinaryDenial: ordinaryBranchDenial(standing.mainGovernment, standing.sharedBranchCount, standing.totalHoldingCount),
    minGovernment: BRANCH_MIN_GOVERNMENT,
    famousCount: standing.famousCount,
    famousLimit: FAMOUS_CITY_LIMIT,
  };

  // v82（AISLG-205）：复用已查出的城池 / 科技 / 数据库时钟组装 capitalSwap
  const capitalSwap = buildCapitalSwapView(
    swapFlags,
    branchCities.map((row) => ({
      id: row.id,
      famous_name: row.famous_name,
      durability: row.durability,
      durability_settled_at: row.durability_settled_at,
      truce_until: row.truce_until,
      government: row.level,
      fixed: row.fixed_city_id !== null,
    })),
    snap.techs,
    dbNow,
  );

  // v89 / v108 / v118 / v126 / v168：全部复用已读取的 account 单行
  const gift = Math.max(0, Number(account.gift ?? 0));
  const ingot = Math.max(0, Number(account.ingot ?? 0));
  const storedDay = account.plunder_day === null ? null : Math.floor(Number(account.plunder_day));
  const plunderCount = storedDay === arenaDayIndex(dbNow) ? Math.max(0, Math.floor(Number(account.plunder_day_count ?? 0))) : 0;
  const plunderDaily = plunderDailyView(plunderCount, dbNow);
  const slotActive = account.agent_slot_until !== null && account.agent_slot_until.getTime() > dbNow.getTime();
  const extraSlots = slotActive
    ? effectiveExtraSlots(Number(account.agent_slot_count ?? 0), account.agent_slot_until, dbNow, baseLimit)
    : 0;
  const agentSlotUntil = extraSlots > 0 && account.agent_slot_until ? account.agent_slot_until.toISOString() : null;
  const tradePermitUntil =
    account.trade_permit_until !== null && account.trade_permit_until.getTime() > dbNow.getTime()
      ? account.trade_permit_until.toISOString()
      : null;

  const { items, paidCounts } = itemData;
  const moveCity = {
    cities: moveCityRaw.cities,
    items: {
      random: { itemId: 'city_order' as const, count: items.city_order ?? 0 },
      pointing: { itemId: 'city_order_adv' as const, count: items.city_order_adv ?? 0 },
    },
  };
  const harvestOrder = buildHarvestOrderState(
    harvestExtras,
    branchCities.map((row, index) => ({ id: row.id, name: row.name, is_main: index === 0 })),
    dbNow,
  );

  respondOk(ctx.registry, conn, op, seq, {
    city,
    cities,
    branch,
    fixedCities,
    capitalSwap,
    plunderDaily,
    gift,
    giftSeasonGrant: SEASON_GIFT,
    items,
    paidCounts,
    ingot,
    agentSlotUntil,
    agentSlotCount: extraSlots,
    agentConnLimit: baseLimit + extraSlots,
    tradePermitUntil,
    artisanOrderDaily,
    harvestOrder,
    moveCity,
  });
}
