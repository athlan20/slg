// 固定城联盟转让的事务写入与过户逻辑（v162，AISLG-343）：API 与 Worker 共用。
// 查询与资格读取在 city-transfer-queries.ts；纯规则在 city-transfer.ts。
// 锁序约定：cities（id ASC 升序）→ world_tiles → accounts（id ASC）→ marches → city_transfers。

import type pg from 'pg';
import { EventType, TROOP_KINDS, type TroopKind } from './protocol';
import { insertEvent } from './events';
import { recordAllianceEvent } from './alliance-db';
import { returnAssistsForCity } from './city-assist-db';
import { detachCityFromOwner, troopsEnterCity, type DetachCityNotify } from './city-detach';
import { settleCityToMoment, settleExpansionBeforeOwnershipChange } from './city-economy-settle';
import { refreshLuoyangHolder } from './luoyang-db';
import { DURABILITY_MAX } from './protection';
import { marchingPercent } from './tech';
import { loadTechLevels } from './tech-db';
import { marchTravelSeconds } from './world';
import { cityTransferCooldownUntil, cityTransferExpiresAt, type CityTransferDenial } from './city-transfer';
import type { CityTransferView } from './protocol-city-transfer';
import {
  evaluateTransferEligibility,
  expirePendingCityTransfers,
  loadCityTransferViewById,
  type CityTransferRow,
} from './city-transfer-queries';

export {
  expirePendingCityTransfers,
  notifyCityTransfer,
  loadCityTransfersForAccount,
  loadCityTransferViewById,
  type CityTransferRow,
} from './city-transfer-queries';

/** 发起固定城转让申请（调用方事务内） */
export async function createCityTransferTx(
  client: pg.PoolClient,
  fromAccountId: string,
  cityId: string,
  toAccountId: string,
): Promise<{ ok: true; transfer: CityTransferView } | { ok: false; denial: CityTransferDenial }> {
  if (fromAccountId === toAccountId) {
    return { ok: false, denial: { code: 'INVALID_PARAMS' } };
  }
  await expirePendingCityTransfers(client);
  // 锁序：cities（id ASC）→ world_tiles → city_transfers
  const cityLock = await client.query<{ x: number | null; y: number | null }>(
    `SELECT x, y FROM cities WHERE id = $1 AND account_id = $2 FOR UPDATE`,
    [cityId, fromAccountId],
  );
  if (!cityLock.rowCount) {
    return { ok: false, denial: { code: 'INVALID_PARAMS' } };
  }
  const { x, y } = cityLock.rows[0];
  if (x !== null && y !== null) {
    await client.query(`SELECT 1 FROM world_tiles WHERE x = $1 AND y = $2 FOR UPDATE`, [x, y]);
  }
  const nowRes = await client.query<{ now: Date }>(`SELECT clock_timestamp() AS now`);
  const now = nowRes.rows[0].now;
  const check = await evaluateTransferEligibility(client, { cityId, fromAccountId, toAccountId, now });
  if (!check.ok) {
    return check;
  }
  const existing = await client.query(
    `SELECT 1 FROM city_transfers WHERE city_id = $1 AND status = 'pending' LIMIT 1`,
    [cityId],
  );
  if (existing.rowCount) {
    return { ok: false, denial: { code: 'TRANSFER_EXISTS' } };
  }
  const expiresAt = cityTransferExpiresAt(now);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO city_transfers (city_id, alliance_id, from_account_id, to_account_id, status, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING id`,
    [cityId, check.allianceId, fromAccountId, toAccountId, expiresAt],
  );
  const transfer = await loadCityTransferViewById(client, ins.rows[0].id);
  if (!transfer) {
    return { ok: false, denial: { code: 'INTERNAL' } };
  }
  return { ok: true, transfer };
}

/** 撤回固定城转让申请（仅发起方；调用方事务内） */
export async function cancelCityTransferTx(
  client: pg.PoolClient,
  accountId: string,
  transferId: string,
): Promise<{ ok: true; transfer: CityTransferRow } | { ok: false; denial: CityTransferDenial }> {
  await expirePendingCityTransfers(client);
  const res = await client.query<CityTransferRow>(
    `SELECT * FROM city_transfers WHERE id = $1 FOR UPDATE`,
    [transferId],
  );
  const row = res.rows[0];
  if (!row || row.status !== 'pending') {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FOUND' } };
  }
  if (row.from_account_id !== accountId) {
    return { ok: false, denial: { code: 'TRANSFER_FORBIDDEN' } };
  }
  const upd = await client.query<CityTransferRow>(
    `UPDATE city_transfers SET status = 'cancelled', resolved_at = clock_timestamp() WHERE id = $1 RETURNING *`,
    [transferId],
  );
  return { ok: true, transfer: upd.rows[0] };
}

export interface TransferAcceptResult {
  transfer: CityTransferRow;
  cityId: string;
  cityName: string;
  x: number;
  y: number;
  fromAccountId: string;
  toAccountId: string;
  cooldownUntil: Date;
  assistProviders: string[];
  notifies: DetachCityNotify[];
}

/** 接收方拒绝或确认固定城转让（调用方事务内） */
export async function respondCityTransferTx(
  client: pg.PoolClient,
  accountId: string,
  transferId: string,
  accept: boolean,
): Promise<
  | { ok: true; accepted: false; transfer: CityTransferRow }
  | { ok: true; accepted: true; result: TransferAcceptResult }
  | { ok: false; denial: CityTransferDenial; expiredNotify?: { transferId: string; cityId: string; fromAccountId: string; toAccountId: string } }
> {
  // 先无锁读元信息以便严格按 cities.id ASC 锁城，防止死锁
  const preRes = await client.query<CityTransferRow>(`SELECT * FROM city_transfers WHERE id = $1`, [transferId]);
  const pre = preRes.rows[0];
  if (!pre) {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FOUND' } };
  }
  if (pre.to_account_id !== accountId) {
    return { ok: false, denial: { code: 'TRANSFER_FORBIDDEN' } };
  }
  const nowRes = await client.query<{ now: Date }>(`SELECT clock_timestamp() AS now`);
  const now = nowRes.rows[0].now;
  if (pre.status === 'pending' && pre.expires_at.getTime() <= now.getTime()) {
    await client.query(`UPDATE city_transfers SET status = 'expired', resolved_at = $2 WHERE id = $1 AND status = 'pending'`, [transferId, now]);
    return {
      ok: false,
      denial: { code: 'TRANSFER_EXPIRED' },
      expiredNotify: { transferId: pre.id, cityId: pre.city_id, fromAccountId: pre.from_account_id, toAccountId: pre.to_account_id },
    };
  }
  if (pre.status !== 'pending') {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FOUND' } };
  }

  if (!accept) {
    const locked = await client.query<CityTransferRow>(`SELECT * FROM city_transfers WHERE id = $1 FOR UPDATE`, [transferId]);
    const row = locked.rows[0];
    if (!row || row.status !== 'pending') {
      return { ok: false, denial: { code: 'TRANSFER_NOT_FOUND' } };
    }
    const upd = await client.query<CityTransferRow>(
      `UPDATE city_transfers SET status = 'rejected', resolved_at = $2 WHERE id = $1 RETURNING *`,
      [transferId, now],
    );
    return { ok: true, accepted: false, transfer: upd.rows[0] };
  }

  // ---- 确认接收：严格锁序 cities (id ASC) → world_tiles → accounts (id ASC) → marches → city_transfers ----
  const relatedCitiesRes = await client.query<{ id: string }>(
    `SELECT c.id FROM cities c
     LEFT JOIN fixed_cities f ON f.x = c.x AND f.y = c.y
     WHERE c.id = $1 OR c.account_id = $2 OR (c.account_id = $3 AND f.id IS NOT NULL)
     ORDER BY c.id`,
    [pre.city_id, pre.from_account_id, pre.to_account_id],
  );
  const cityIdsToLock = relatedCitiesRes.rows.map((r) => r.id);
  if (cityIdsToLock.length > 0) {
    await client.query(`SELECT id FROM cities WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [cityIdsToLock]);
  }
  const tileRes = await client.query<{ x: number; y: number }>(
    `SELECT x, y FROM world_tiles
     WHERE (kind = 'city' AND owner_city_id = $1) OR (kind = 'wilderness' AND owner_city_id = $1)
     ORDER BY x, y FOR UPDATE`,
    [pre.city_id],
  );
  if (!tileRes.rowCount) {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FIXED_CITY' } };
  }
  const accIds = [pre.from_account_id, pre.to_account_id].sort();
  await client.query(`SELECT id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [accIds]);

  const lockedRes = await client.query<CityTransferRow>(`SELECT * FROM city_transfers WHERE id = $1 FOR UPDATE`, [transferId]);
  const transfer = lockedRes.rows[0];
  if (!transfer || transfer.status !== 'pending') {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FOUND' } };
  }
  if (transfer.expires_at.getTime() <= now.getTime()) {
    await client.query(`UPDATE city_transfers SET status = 'expired', resolved_at = $2 WHERE id = $1`, [transferId, now]);
    return {
      ok: false,
      denial: { code: 'TRANSFER_EXPIRED' },
      expiredNotify: { transferId: transfer.id, cityId: transfer.city_id, fromAccountId: transfer.from_account_id, toAccountId: transfer.to_account_id },
    };
  }

  const check = await evaluateTransferEligibility(client, {
    cityId: transfer.city_id,
    fromAccountId: transfer.from_account_id,
    toAccountId: transfer.to_account_id,
    requireAllianceId: transfer.alliance_id,
    now,
    lockHoldingCap: true,
  });
  if (!check.ok) {
    return check;
  }

  const fromMainRes = await client.query<{ id: string }>(
    `SELECT id FROM cities WHERE account_id = $1 ORDER BY created_at, id LIMIT 1`,
    [transfer.from_account_id],
  );
  const fromMainCityId = fromMainRes.rows[0]?.id;
  if (!fromMainCityId || fromMainCityId === transfer.city_id) {
    return { ok: false, denial: { code: 'TRANSFER_NOT_FIXED_CITY' } };
  }

  await settleExpansionBeforeOwnershipChange(client, [transfer.from_account_id, transfer.to_account_id], now);
  await settleCityToMoment(client, transfer.city_id, now);
  await settleCityToMoment(client, fromMainCityId, now);

  const notifies: DetachCityNotify[] = [];
  await detachCityFromOwner(client, {
    cityId: transfer.city_id,
    mainCityId: fromMainCityId,
    prevOwnerAccountId: transfer.from_account_id,
    cityName: check.city.name,
    x: check.city.x,
    y: check.city.y,
    cause: 'city_transfer',
    attackerUsername: null,
    keepMarchId: null,
    notifies,
  });

  // 改道原主从其他城池发往该城的在途调兵 / 运输 / 增援 / 协防，防跨号送兵
  const incomingOwnRes = await client.query<{
    id: string; from_city_id: string; troops: Partial<Record<TroopKind, number>>;
    started_at: Date; arrive_at: Date; from_x: number | null; from_y: number | null;
  }>(
    `SELECT m.id, m.from_city_id, m.troops, m.started_at, m.arrive_at, fc.x AS from_x, fc.y AS from_y
     FROM marches m
     LEFT JOIN cities fc ON fc.id = m.from_city_id
     WHERE m.account_id = $1 AND m.status = 'marching'
       AND m.x = $2 AND m.y = $3
       AND m.purpose IN ('transfer', 'transport', 'assist', 'reinforce')
     FOR UPDATE OF m`,
    [transfer.from_account_id, check.city.x, check.city.y],
  );
  const fromTechs = await loadTechLevels(client, transfer.from_account_id);
  for (const m of incomingOwnRes.rows) {
    const totalMs = m.arrive_at.getTime() - m.started_at.getTime();
    const elapsedMs = Math.min(Math.max(0, now.getTime() - m.started_at.getTime()), Math.max(0, totalMs));
    let returnSecs = Math.max(1, Math.round(elapsedMs / 1000));
    if (elapsedMs <= 0 && m.from_x !== null && m.from_y !== null) {
      returnSecs = Math.max(1, marchTravelSeconds(check.city.x, check.city.y, m.from_x, m.from_y, m.troops ?? {}, marchingPercent(fromTechs)));
    }
    await client.query(
      `UPDATE marches SET purpose = 'return', ambush_at = NULL, arrive_at = $2 + make_interval(secs => $3)
       WHERE id = $1 AND status = 'marching'`,
      [m.id, now, returnSecs],
    );
  }

  // 显式遣返已进驻该城的盟友协防部队，并将该城派出的协防归属改回原主主城
  const returnedAssists = await returnAssistsForCity(client, transfer.city_id, 'city_transferred');
  await client.query(`UPDATE city_assist SET from_city_id = $2 WHERE from_city_id = $1`, [transfer.city_id, fromMainCityId]);
  const assistProviders = returnedAssists.map((r) => r.providerAccountId);

  // 原主城内驻军（city_army）全部迁回原主主城并清空
  const armyRes = await client.query<{ troop: TroopKind; count: number }>(
    `SELECT troop, count FROM city_army WHERE city_id = $1 FOR UPDATE`,
    [transfer.city_id],
  );
  const garrison: Partial<Record<TroopKind, number>> = {};
  for (const row of armyRes.rows) {
    if ((TROOP_KINDS as readonly string[]).includes(row.troop) && Number(row.count) > 0) {
      garrison[row.troop] = Number(row.count);
    }
  }
  await troopsEnterCity(client, fromMainCityId, garrison);
  await client.query(`DELETE FROM city_army WHERE city_id = $1`, [transfer.city_id]);

  // 过户：刷新 created_at（防变主城）、城守卸任（武将归原主）、无 6h 保护、写入 48h 单城冷却
  const cooldownUntil = cityTransferCooldownUntil(now);
  await client.query(
    `UPDATE cities
     SET account_id = $2,
         guard_hero_id = NULL,
         durability = $3,
         durability_settled_at = $4,
         created_at = GREATEST(
           clock_timestamp(),
           (SELECT max(created_at) FROM cities WHERE account_id = $2) + interval '1 millisecond'
         ),
         transfer_cooldown_until = $5,
         settled_at = $4,
         mutiny_next_at = NULL,
         starve_warned_at = NULL
     WHERE id = $1`,
    [transfer.city_id, transfer.to_account_id, DURABILITY_MAX, now, cooldownUntil],
  );

  await refreshLuoyangHolder(client);

  const updRes = await client.query<CityTransferRow>(
    `UPDATE city_transfers SET status = 'completed', resolved_at = $2 WHERE id = $1 RETURNING *`,
    [transferId, now],
  );

  const namesRes = await client.query<{ id: string; username: string }>(
    `SELECT id, username FROM accounts WHERE id = ANY($1::uuid[])`,
    [[transfer.from_account_id, transfer.to_account_id]],
  );
  const nameMap = new Map(namesRes.rows.map((r) => [r.id, r.username]));
  const baseDetail = {
    transferId,
    cityId: transfer.city_id,
    cityName: check.city.name,
    x: check.city.x,
    y: check.city.y,
    cooldownUntil: cooldownUntil.toISOString(),
  };
  await insertEvent(client, {
    accountId: transfer.from_account_id,
    cityId: fromMainCityId,
    type: EventType.CITY_TRANSFERRED,
    initiator: null,
    detail: { ...baseDetail, outcome: 'sent', peer: { accountId: transfer.to_account_id, username: nameMap.get(transfer.to_account_id) ?? '' } },
  });
  await insertEvent(client, {
    accountId: transfer.to_account_id,
    cityId: transfer.city_id,
    type: EventType.CITY_TRANSFERRED,
    initiator: null,
    detail: { ...baseDetail, outcome: 'received', peer: { accountId: transfer.from_account_id, username: nameMap.get(transfer.from_account_id) ?? '' } },
  });
  await recordAllianceEvent(client, transfer.alliance_id, 'city_transferred', {
    from: transfer.from_account_id,
    to: transfer.to_account_id,
    cityName: check.city.name,
    x: check.city.x,
    y: check.city.y,
  });

  notifies.push({ reason: 'tile_changed', accountId: transfer.from_account_id, x: check.city.x, y: check.city.y, tileReason: 'city_transferred' });
  notifies.push({ reason: 'tile_changed', accountId: transfer.to_account_id, x: check.city.x, y: check.city.y, tileReason: 'city_transferred' });

  return {
    ok: true,
    accepted: true,
    result: {
      transfer: updRes.rows[0],
      cityId: transfer.city_id,
      cityName: check.city.name,
      x: check.city.x,
      y: check.city.y,
      fromAccountId: transfer.from_account_id,
      toAccountId: transfer.to_account_id,
      cooldownUntil,
      assistProviders,
      notifies,
    },
  };
}
