// 固定城联盟转让的查询、惰性过期与资格读取（v162，AISLG-343）：从 city-transfer-db.ts 拆出以控制单文件行数。

import type pg from 'pg';
import { NOTIFY_CHANNEL } from './db';
import { loadBranchStanding, lockAccountHoldingCap } from './branch-city-db';
import { loadFixedCityByCityId } from './fixed-city-db';
import { isLuoyangName } from './luoyang';
import { DURABILITY_MAX, settleDurability } from './protection';
import { repairPercent } from './tech';
import { loadTechLevels } from './tech-db';
import { checkCityTransferEligibility, type CityTransferDenial } from './city-transfer';
import {
  CITY_TRANSFER_HISTORY_LIMIT,
  type CityTransferStatus,
  type CityTransferView,
  type GetCityTransfersResponseData,
  type PushCityTransferData,
} from './protocol-city-transfer';

export type Q = pg.Pool | pg.PoolClient;

export interface CityTransferRow {
  id: string;
  city_id: string;
  alliance_id: string;
  from_account_id: string;
  to_account_id: string;
  status: CityTransferStatus;
  created_at: Date;
  expires_at: Date;
  resolved_at: Date | null;
}

interface CityTransferViewRow extends CityTransferRow {
  city_name: string;
  fixed_city_id: number;
  x: number;
  y: number;
  from_username: string;
  to_username: string;
}

function toView(row: CityTransferViewRow): CityTransferView {
  return {
    id: row.id,
    cityId: row.city_id,
    cityName: row.city_name,
    fixedCityId: Number(row.fixed_city_id),
    x: Number(row.x),
    y: Number(row.y),
    allianceId: row.alliance_id,
    fromAccountId: row.from_account_id,
    fromUsername: row.from_username,
    toAccountId: row.to_account_id,
    toUsername: row.to_username,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
  };
}

/** 惰性/定时过期：将已超时的 pending 转让置为 expired（不触发冷却），返回被过期记录 */
export async function expirePendingCityTransfers(q: Q): Promise<Array<{ id: string; cityId: string; fromAccountId: string; toAccountId: string }>> {
  const res = await q.query<{ id: string; city_id: string; from_account_id: string; to_account_id: string }>(
    `UPDATE city_transfers
     SET status = 'expired', resolved_at = now()
     WHERE status = 'pending' AND expires_at <= now()
     RETURNING id, city_id, from_account_id, to_account_id`,
  );
  return res.rows.map((r) => ({
    id: r.id,
    cityId: r.city_id,
    fromAccountId: r.from_account_id,
    toAccountId: r.to_account_id,
  }));
}

/** 通过 pg_notify 向双方推送固定城转让状态变更（供 Worker 过期清理使用） */
export async function notifyCityTransfer(
  q: Q,
  accountIds: readonly string[],
  data: PushCityTransferData,
): Promise<void> {
  await q.query(`SELECT pg_notify($1, $2)`, [
    NOTIFY_CHANNEL,
    JSON.stringify({ reason: 'city_transfer', accountIds: [...new Set(accountIds)], data }),
  ]);
}

const VIEW_SELECT = `
  SELECT ct.*, c.name AS city_name, f.id AS fixed_city_id, c.x, c.y,
         fa.username AS from_username, ta.username AS to_username
  FROM city_transfers ct
  JOIN cities c ON c.id = ct.city_id
  JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
  JOIN accounts fa ON fa.id = ct.from_account_id
  JOIN accounts ta ON ta.id = ct.to_account_id`;

/** 查询某账号的待接收 / 已发出 / 历史固定城转让列表（查询前先惰性过期） */
export async function loadCityTransfersForAccount(q: Q, accountId: string): Promise<GetCityTransfersResponseData> {
  await expirePendingCityTransfers(q);
  const pendingRes = await q.query<CityTransferViewRow>(
    `${VIEW_SELECT}
     WHERE ct.status = 'pending' AND (ct.to_account_id = $1 OR ct.from_account_id = $1)
     ORDER BY ct.created_at DESC`,
    [accountId],
  );
  const historyRes = await q.query<CityTransferViewRow>(
    `${VIEW_SELECT}
     WHERE ct.status <> 'pending' AND (ct.to_account_id = $1 OR ct.from_account_id = $1)
     ORDER BY ct.resolved_at DESC NULLS LAST, ct.created_at DESC
     LIMIT $2`,
    [accountId, CITY_TRANSFER_HISTORY_LIMIT],
  );
  const incoming: CityTransferView[] = [];
  const sent: CityTransferView[] = [];
  for (const row of pendingRes.rows) {
    if (row.to_account_id === accountId) {
      incoming.push(toView(row));
    } else {
      sent.push(toView(row));
    }
  }
  return {
    incoming,
    sent,
    history: historyRes.rows.map(toView),
  };
}

/** 查询单条转让记录视图（供创建响应使用） */
export async function loadCityTransferViewById(q: Q, transferId: string): Promise<CityTransferView | null> {
  const res = await q.query<CityTransferViewRow>(`${VIEW_SELECT} WHERE ct.id = $1`, [transferId]);
  return res.rowCount ? toView(res.rows[0]) : null;
}

/** 加载并校验某座城池对某接收方的全部转让条件（调用方须已持有城市行锁） */
export async function evaluateTransferEligibility(
  client: pg.PoolClient,
  args: { cityId: string; fromAccountId: string; toAccountId: string; now: Date; requireAllianceId?: string; lockHoldingCap?: boolean },
): Promise<
  | { ok: true; allianceId: string; city: { id: string; name: string; x: number; y: number; famousName: string | null; fixedCityId: number } }
  | { ok: false; denial: CityTransferDenial }
> {
  const cityRes = await client.query(
    `SELECT c.id, c.account_id, c.name, c.x, c.y, c.famous_name,
            c.durability, c.durability_settled_at, c.truce_until, c.transfer_cooldown_until,
            c.id = (SELECT id FROM cities WHERE account_id = c.account_id ORDER BY created_at, id LIMIT 1) AS is_main
     FROM cities c WHERE c.id = $1`,
    [args.cityId],
  );
  const city = cityRes.rows[0] as
    | {
        id: string; account_id: string; name: string; x: number | null; y: number | null; famous_name: string | null;
        durability: number | null; durability_settled_at: Date | null; truce_until: Date | null;
        transfer_cooldown_until: Date | null; is_main: boolean;
      }
    | undefined;
  if (!city || city.account_id !== args.fromAccountId || city.x === null || city.y === null) {
    return { ok: false, denial: { code: 'INVALID_PARAMS' } };
  }
  const fixed = await loadFixedCityByCityId(client, city.id);
  const membersRes = await client.query<{ account_id: string; alliance_id: string; joined_at: Date }>(
    `SELECT account_id, alliance_id, joined_at FROM alliance_members WHERE account_id = ANY($1::uuid[])`,
    [[args.fromAccountId, args.toAccountId]],
  );
  const fromMem = membersRes.rows.find((r) => r.account_id === args.fromAccountId) ?? null;
  const toMem = membersRes.rows.find((r) => r.account_id === args.toAccountId) ?? null;
  if (args.requireAllianceId && (fromMem?.alliance_id !== args.requireAllianceId || toMem?.alliance_id !== args.requireAllianceId)) {
    return { ok: false, denial: { code: 'TRANSFER_NOT_SAME_ALLIANCE' } };
  }
  if (args.lockHoldingCap) {
    await lockAccountHoldingCap(client, args.toAccountId);
  }
  const standing = await loadBranchStanding(client, args.toAccountId);
  const fromTechs = await loadTechLevels(client, args.fromAccountId);
  const rawDurability = isLuoyangName(city.famous_name)
    ? Math.max(0, Math.min(DURABILITY_MAX, Number(city.durability ?? DURABILITY_MAX)))
    : settleDurability(city.durability, city.durability_settled_at, city.truce_until, args.now, repairPercent(fromTechs));

  const incomingRes = await client.query(
    `SELECT 1 FROM marches
     WHERE account_id <> $1 AND x = $2 AND y = $3 AND status = 'marching'
       AND purpose IN ('plunder', 'occupy', 'attack', 'scout') AND NOT fog_denied
     LIMIT 1`,
    [args.fromAccountId, city.x, city.y],
  );
  const npcRes = await client.query(
    `SELECT 1 FROM npc_attacks WHERE target_city_id = $1 AND resolved_at IS NULL LIMIT 1`,
    [city.id],
  );
  const siegeRes = await client.query(
    `SELECT 1 FROM faction_sieges WHERE city_id = $1 AND resolved_at IS NULL LIMIT 1`,
    [city.id],
  );
  // 注意：item_truce_city_id = city.id 才算该城免战生效；绝不把 accounts.item_truce_next_at 冷却当免战拦截！
  const fromAccRes = await client.query<{ self_truce_until: Date | null; item_truce_until: Date | null }>(
    `SELECT self_truce_until,
            CASE WHEN item_truce_city_id = $2 THEN item_truce_until ELSE NULL END AS item_truce_until
     FROM accounts WHERE id = $1`,
    [args.fromAccountId, city.id],
  );
  const fromAcc = fromAccRes.rows[0];
  const denial = checkCityTransferEligibility({
    now: args.now,
    fromAccountId: args.fromAccountId,
    toAccountId: args.toAccountId,
    isMain: city.is_main,
    isFixedCity: fixed !== null,
    fromAllianceId: fromMem?.alliance_id ?? null,
    toAllianceId: toMem?.alliance_id ?? null,
    fromJoinedAt: fromMem?.joined_at ?? null,
    toJoinedAt: toMem?.joined_at ?? null,
    cityCooldownUntil: city.transfer_cooldown_until,
    targetMainGovernment: standing.mainGovernment,
    targetSharedBranchCount: standing.sharedBranchCount,
    targetTotalHoldingCount: standing.totalHoldingCount,
    durability: rawDurability,
    hasIncomingEnemy: (incomingRes.rowCount ?? 0) > 0,
    hasActiveNpcAttack: (npcRes.rowCount ?? 0) > 0,
    hasActiveSiege: (siegeRes.rowCount ?? 0) > 0,
    cityTruceUntil: city.truce_until,
    fromSelfTruceUntil: fromAcc?.self_truce_until ?? null,
    cityItemTruceUntil: fromAcc?.item_truce_until ?? null,
  });
  if (denial) {
    return { ok: false, denial };
  }
  return {
    ok: true,
    allianceId: fromMem!.alliance_id,
    city: {
      id: city.id,
      name: city.name,
      x: city.x,
      y: city.y,
      famousName: city.famous_name,
      fixedCityId: fixed!.id,
    },
  };
}
