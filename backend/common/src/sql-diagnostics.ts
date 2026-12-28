// AISLG-367：把诊断要用的 SQL 与锁等待压成固定枚举，禁止把原始 SQL、异常文本、参数或玩家信息写入指标。
// 仅用于排查方向：failed SQL 类别说明哪一类语句出错；wait path 说明请求在等待表级锁、行锁还是事务锁。

export type SqlDiagnosticCategory =
  | 'truncate'
  | 'ddl'
  | 'begin'
  | 'commit'
  | 'rollback'
  | 'account_truce_read'
  | 'account_lock'
  | 'account_write'
  | 'account_read'
  | 'city_effect_read'
  | 'city_lock'
  | 'city_write'
  | 'city_read'
  | 'tile_lock'
  | 'tile_write'
  | 'tile_read'
  | 'march_insert'
  | 'march_lock'
  | 'march_write'
  | 'march_read'
  | 'event_insert'
  | 'army_write'
  | 'army_read'
  | 'item_write'
  | 'snapshot_read'
  | 'insert_other'
  | 'update_other'
  | 'delete_other'
  | 'select_other'
  | 'other';

/** 表名到固定面分类的白名单；其他表统一归 other，避免任意标识符进入指标键。 */
const TABLE_SURFACES: ReadonlyMap<string, string> = new Map([
  ['accounts', 'accounts'],
  ['cities', 'cities'],
  ['world_tiles', 'world_tiles'],
  ['city_stratagem_effects', 'city_stratagem_effects'],
  ['marches', 'marches'],
  ['events', 'events'],
  ['city_army', 'city_army'],
  ['city_assist', 'city_assist'],
  ['city_buildings', 'city_buildings'],
  ['account_techs', 'account_techs'],
  ['account_heroes', 'account_heroes'],
  ['builds', 'builds'],
  ['recruits', 'recruits'],
  ['user_items', 'user_items'],
  ['harvest_orders', 'harvest_orders'],
  ['alliances', 'alliances'],
  ['alliance_members', 'alliance_members'],
  ['settings', 'settings'],
  ['seasons', 'seasons'],
  ['tile_army', 'tile_army'],
]);

export function tableSurface(relname: string | null | undefined): string {
  return TABLE_SURFACES.get(relname ?? '') ?? 'other';
}

/**
 * 等待中的锁请求分类：
 * - relation：等待表级锁（如启动建表 / 换季 TRUNCATE 与请求互等）；
 * - tuple：等待元组锁；
 * - transaction：等待 transactionid 锁（行锁 FOR UPDATE / UPDATE 冲突常见形态）；
 * - other：其他锁类型或无法识别。
 */
export function waitPathOf(locktype: string | null | undefined, relname: string | null | undefined): string {
  if (locktype === 'relation') {
    return 'relation_' + tableSurface(relname);
  }
  if (locktype === 'tuple') {
    return 'tuple_' + tableSurface(relname);
  }
  if (locktype === 'transactionid') {
    return 'transaction';
  }
  return 'other';
}

/** SQL 文本归入固定类别（只做模式匹配，不保留任何原文）。 */
export function classifySql(sql: string): SqlDiagnosticCategory {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (!s) {
    return 'other';
  }
  if (/^TRUNCATE\b/i.test(s)) return 'truncate';
  if (/^(ALTER|CREATE|DROP|COMMENT|DO)\b/i.test(s)) return 'ddl';
  if (/^BEGIN\b/i.test(s)) return 'begin';
  if (/^COMMIT\b/i.test(s)) return 'commit';
  if (/^ROLLBACK\b/i.test(s)) return 'rollback';
  if (/^SELECT\s+item_truce_until\s+FROM\s+accounts\b/i.test(s)) return 'account_truce_read';
  if (/^SELECT\b[\s\S]*\bFROM\s+city_stratagem_effects\b/i.test(s)) return 'city_effect_read';
  if (/^SELECT\b[\s\S]*\bFROM\s+accounts\b/i.test(s)) {
    return /\bFOR\s+UPDATE\b/i.test(s) ? 'account_lock' : 'account_read';
  }
  if (/^UPDATE\s+accounts\b/i.test(s)) return 'account_write';
  if (/^SELECT\b[\s\S]*\bFROM\s+cities\b/i.test(s)) {
    return /\bFOR\s+UPDATE\b/i.test(s) ? 'city_lock' : 'city_read';
  }
  if (/^(UPDATE|DELETE\s+FROM)\s+cities\b/i.test(s)) return 'city_write';
  if (/^SELECT\b[\s\S]*\bFROM\s+world_tiles\b/i.test(s)) {
    return /\bFOR\s+UPDATE\b/i.test(s) ? 'tile_lock' : 'tile_read';
  }
  if (/^(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+world_tiles\b/i.test(s)) return 'tile_write';
  if (/^INSERT\s+INTO\s+marches\b/i.test(s)) return 'march_insert';
  if (/^SELECT\b[\s\S]*\bFROM\s+marches\b/i.test(s)) {
    return /\bFOR\s+UPDATE\b/i.test(s) ? 'march_lock' : 'march_read';
  }
  if (/^(UPDATE|DELETE\s+FROM)\s+marches\b/i.test(s)) return 'march_write';
  if (/^INSERT\s+INTO\s+events\b/i.test(s)) return 'event_insert';
  if (/^(UPDATE|DELETE\s+FROM)\s+city_army\b/i.test(s)) return 'army_write';
  if (/^SELECT\b[\s\S]*\bFROM\s+city_army\b/i.test(s)) return 'army_read';
  if (/^(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+user_items\b/i.test(s)) return 'item_write';
  if (/^SELECT\b[\s\S]*\bFROM\s+(city_buildings|account_techs|city_assist|alliance_rally_members|alliance_rallies|tile_army)\b/i.test(s)) {
    return 'snapshot_read';
  }
  if (/^INSERT\b/i.test(s)) return 'insert_other';
  if (/^UPDATE\b/i.test(s)) return 'update_other';
  if (/^DELETE\b/i.test(s)) return 'delete_other';
  if (/^SELECT\b/i.test(s)) return 'select_other';
  return 'other';
}
