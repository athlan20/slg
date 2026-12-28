// 能工巧匠令（AISLG-363，v170）：USE_ITEM itemId = artisan_order。
// 请求 data.buildId（必填，本账号在建建造条目 UUID），可选 data.cityId（给了就必须与 buildId 所属城一致）。
// 规则：每张减去 30 分钟实际剩余施工时间；支持自己主城 / 分城的四种资源建筑与官府；
// 仅对 status=building 且未到 due_at 的在建任务生效；连续升级剩余时间顺延至同一建筑后续等级；
// 每账号每游戏日最多成功使用 10 张（与其它道具独立计数）。
// 校验顺序：参数（buildId / cityId UUID）→ 事务内：锁 builds 行并校验目标 → 扣 1 张道具（不足回滚）→
// 预占每日额度（满 10 张回滚，道具不扣）→ 应用加速（可能立即完成 / 连升顺延 / 激活队列）→ 提交。
// 锁序：builds → cities → user_items → artisan_order_daily_uses（与取消 / Worker 的 builds → cities 及免战牌的 city → user_items 一致，不构成死锁环）。

import type pg from 'pg';
import { consumeItem } from '../../common/src/items-db';
import { reserveArtisanOrderUse } from '../../common/src/artisan-order-db';
import { applyArtisanOrderAcceleration, lockArtisanBuild, type ArtisanBuildRow } from '../../common/src/artisan-order-build';
import { Op, type BuildView, type UseItemResponseData } from '../../common/src/protocol';
import { buildView } from './views';
import { respondError, respondOk } from './frames';
import type { HandlerContext } from './handlers';
import type { ConnInfo } from './connections';
import { pushItemsState } from './handlers-items';
import { UUID_RE } from './stratagem-target';

export async function handleArtisanOrder(
  ctx: HandlerContext,
  conn: ConnInfo,
  op: number,
  seq: number | undefined,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const rawBuildId = data?.buildId;
  if (typeof rawBuildId !== 'string' || !UUID_RE.test(rawBuildId)) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const rawCityId = data?.cityId;
  if (rawCityId !== undefined && rawCityId !== null && (typeof rawCityId !== 'string' || !UUID_RE.test(rawCityId))) {
    respondError(ctx.registry, conn, op, seq, 'INVALID_PARAMS');
    return;
  }
  const cityId = typeof rawCityId === 'string' ? rawCityId : null;
  const accountId = conn.accountId as string;
  const initiator = conn.role === 'agent' ? 'agent' : 'player';
  const client = await ctx.pool.connect();
  let result:
    | (UseItemResponseData & {
        buildId: string;
        build: BuildView;
        completedLevels: number[];
        activatedBuilds: BuildView[];
        artisanOrderDaily: NonNullable<UseItemResponseData['artisanOrderDaily']>;
      })
    | undefined;
  let postPushes: BuildView[] = [];
  let completedPush: BuildView | null = null;

  try {
    await client.query('BEGIN');
    const reject = async (code: Parameters<typeof respondError>[4], extra?: Record<string, unknown>) => {
      await client.query('ROLLBACK');
      respondError(ctx.registry, conn, op, seq, code, extra);
    };
    const now = ((await client.query(`SELECT now() AS now`)).rows[0] as { now: Date }).now;
    const locked = await lockArtisanBuild(client, accountId, rawBuildId, cityId, now);
    if (!locked.ok) {
      await reject(locked.code, { buildId: rawBuildId, reason: locked.reason });
      return;
    }
    // 锁序统一为 builds → cities → user_items：避免与同城的免战牌（city → user_items）并发时形成锁环。
    await client.query(`SELECT id FROM cities WHERE id = $1 FOR UPDATE`, [locked.row.city_id]);
    const used = await consumeItem(client, accountId, 'artisan_order', 1, 'artisan_order');
    if (!used.ok) {
      await reject('INSUFFICIENT_ITEM', { itemId: 'artisan_order', count: used.count });
      return;
    }
    const quota = await reserveArtisanOrderUse(client, accountId, now);
    if (!quota.ok) {
      await reject('ARTISAN_ORDER_DAILY_LIMIT', {
        itemId: 'artisan_order',
        limit: quota.view.limit,
        used: quota.view.used,
        remaining: quota.view.remaining,
        resetAt: quota.view.resetAt,
      });
      return;
    }
    const applied = await applyArtisanOrderAcceleration(client, locked.row as ArtisanBuildRow, now, initiator);
    await client.query('COMMIT');

    const view = buildView(applied.build as unknown as Parameters<typeof buildView>[0]);
    const activatedViews = applied.activatedBuilds.map((row) => buildView(row as unknown as Parameters<typeof buildView>[0]));
    result = {
      itemId: 'artisan_order',
      count: used.count,
      paidCount: used.paidCount,
      buildId: applied.build.id,
      cityId: applied.build.city_id,
      build: view,
      completedLevels: applied.completedLevels,
      activatedBuilds: activatedViews,
      artisanOrderDaily: quota.view,
    };
    if (applied.completedLevels.length > 0) {
      // 立即完成：给其他连接推 build_completed（最终状态）；若连升未完成则用 build_started 原位更新队列条目
      completedPush = applied.build.status === 'completed' ? view : null;
      if (applied.build.status === 'building') {
        postPushes.push(view);
      }
    } else if (applied.build.status === 'building') {
      postPushes.push(view);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (!result) {
    return;
  }
  respondOk(ctx.registry, conn, op, seq, result as unknown as Record<string, unknown>);
  if (completedPush) {
    ctx.registry.broadcast(
      conn.accountId as string,
      { op: Op.PUSH_BUILD_STATE, push: true, data: { reason: 'build_completed', build: completedPush } },
      conn,
    );
  }
  for (const view of postPushes) {
    ctx.registry.broadcast(
      conn.accountId as string,
      { op: Op.PUSH_BUILD_STATE, push: true, data: { reason: 'build_started', build: view } },
      conn,
    );
  }
  for (const view of result.activatedBuilds) {
    ctx.registry.broadcast(
      conn.accountId as string,
      { op: Op.PUSH_BUILD_STATE, push: true, data: { reason: 'build_started', build: view } },
      conn,
    );
  }
  await pushItemsState(ctx, accountId, conn);
}
