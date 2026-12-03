// 战报与事件的保留期（AISLG-285）：只保留最近 7 天，更早的由 Worker 每小时分批删除。
// 与聊天保留期（chat-db.ts pruneChatMessages）同口径：按真实时间（不随 time_scale 缩放）。
// 不新增索引：删除用 id 水位（见 pruneExpiredByIdWatermark），battle_reports / events 都是 bigserial 主键。

import type pg from 'pg';

type Queryable = pg.Pool | pg.PoolClient;

/** 战报与事件保留天数：created_at 早于它的删除，GET_BATTLE_REPORTS / GET_EVENTS 不再返回 */
export const REPORT_EVENT_RETAIN_DAYS = 7;
/** 每批删除行数：分批删除，避免单条语句长时间占用连接与行锁 */
export const RETENTION_BATCH_ROWS = 5000;
/** 单轮最多删除批数（约 25 万行）；超出的留到下一轮继续，防止长时间占连接 */
export const RETENTION_MAX_BATCHES = 50;

/** 允许清理的表（白名单：表名拼进 SQL，只接受这里列出的字面量） */
type RetentionTable = 'battle_reports' | 'events';

export interface RetentionOptions {
  retainDays?: number;
  batchRows?: number;
  maxBatches?: number;
}

export interface RetentionResult {
  battleReports: number;
  events: number;
  /** 任一张表本轮因批数上限停下（还有超期数据，下一轮继续） */
  truncated: boolean;
}

/**
 * 删除超过保留期的战报与事件。两张表各自独立处理（一张失败不影响另一张，错误直接抛给调用方）。
 *
 * 做法：先取「截止 id 水位」——created_at 早于保留期的最大 id。这一步按主键倒序扫描，
 * 扫过的是保留期内的新行，遇到第一条超期行即停，不需要 created_at 索引。
 * 然后按 id 升序分批删 id ≤ 水位的行。水位在一轮开始时固定，本轮新写入的行 id 都更大，不会被误删。
 * 水位与 created_at 的微小偏差（同一时刻并发事务的提交先后）只会让边界附近的行晚几秒删除，可接受。
 */
export async function pruneExpiredReportsAndEvents(q: Queryable, opts: RetentionOptions = {}): Promise<RetentionResult> {
  const battle = await pruneExpiredByIdWatermark(q, 'battle_reports', opts);
  const events = await pruneExpiredByIdWatermark(q, 'events', opts);
  return {
    battleReports: battle.deleted,
    events: events.deleted,
    truncated: battle.truncated || events.truncated,
  };
}

async function pruneExpiredByIdWatermark(
  q: Queryable,
  table: RetentionTable,
  opts: RetentionOptions,
): Promise<{ deleted: number; truncated: boolean }> {
  const retainDays = opts.retainDays ?? REPORT_EVENT_RETAIN_DAYS;
  const batchRows = opts.batchRows ?? RETENTION_BATCH_ROWS;
  const maxBatches = opts.maxBatches ?? RETENTION_MAX_BATCHES;

  const mark = await q.query(
    `SELECT id FROM ${table} WHERE created_at < now() - make_interval(days => $1) ORDER BY id DESC LIMIT 1`,
    [retainDays],
  );
  if (!mark.rowCount) {
    return { deleted: 0, truncated: false };
  }
  const watermark = mark.rows[0].id as string;

  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const res = await q.query(
      `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE id <= $1 ORDER BY id LIMIT $2)`,
      [watermark, batchRows],
    );
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < batchRows) {
      return { deleted, truncated: false };
    }
  }
  // 满批且到达上限：可能还有剩余超期行，由下一轮接着删
  return { deleted, truncated: true };
}
