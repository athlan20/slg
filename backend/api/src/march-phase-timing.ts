// 出征（MARCH）分阶段耗时（AISLG-377）：补齐成功请求的耗时归因缺口。
// 背景：12-30 08:00–09:00 Agent MARCH 成功 8166 次、均值 241.4ms（上线初期 132.5ms）。
// AISLG-354/359 已有指标核对后，成功路径仍缺以下阶段（本文件补齐，其余全部复用）：
//   1. 锁城快照的辅助查询（建筑 / 科技 / 领地 / 驻军，此前只记 city_lock 与 production）
//   2. 免战卡与埋伏拦截校验查询（check 阶段）
//   3. INSERT marches、洛阳政令读取、货物扣减 UPDATE cities
//   4. 成功回包（视图构造 + 响应 + 推送）
//
// ── 阶段树（op='march'，写入 api_performance_stats.metrics，键固定无动态拼串）──
// total_ms 根
// ├── queue_ms           同城串行队列等待（借连接前，city-action-queue）
// ├── pool_ms            连接池 checkout 等待（read+write 原始累计，按请求耗时封顶；等连接≠持连接执行）
// ├── city_ms【新增·父】 lockCityForMarch 整段
// │    ├── city_lock_ms  cities FOR UPDATE 语句（含锁等待；sqlMetric）
// │    ├── snapshot_ms【新增】建筑/科技/领地/驻军快照查询
// │    └── production_ms 生产懒结算
// ├── check_ms【新增】   免战卡 + 埋伏拦截校验查询
// ├── tile_lock_ms       world_tiles FOR UPDATE（sqlMetric）
// ├── target_ms / visibility_ms / hero_ms
// ├── army_ms / cargo_ms【新增】 / insert_ms【新增】
// ├── decree_ms【新增】  洛阳行军政令读取
// ├── event_ms           事件写入（sqlMetric）
// ├── commit_ms          COMMIT（sqlMetric）
// ├── error_state_ms     拒绝后的城池快照补读（拒绝路径）
// └── response_ms【新增】成功回包：视图构造 + respondOk + 广播与来袭预警推送
//
// ── 未覆盖时间（不计时，避免无谓开销）──
// BEGIN 往返；分发层 cityId 归属查询与维护态缓存读的执行时间（其等连接时间已入 pool_ms）；
// 拒绝回包构造（纯 CPU，无查库）；迁城攻击锁与 PvP 命名查询（低频分支）。响应推送若再借
// 连接，pool 等待同时计入 pool_ms，该部分与 response_ms 可能少量重叠（仅 PvP 路径）。
//
// ── 计算口径（避免重复累加）──
// 未覆盖 = total_ms − Σ(不重叠阶段)。求和只允许用 MARCH_DISJOINT_PHASES：
// 父阶段 city_ms 不与子阶段（city_lock_ms / snapshot_ms / production_ms）相加；
// pool_ms 只在等连接期间累计，与持连接执行的各阶段互不重叠。
// 注意：拒绝路径调用 loadMarchErrorCity 时，其内部新事务的 BEGIN/lockCitySnapshot/COMMIT
// 均被 error_state_ms 包裹，其中的 cities FOR UPDATE（city_lock_ms）与 COMMIT（commit_ms）
// 在 outcome='error' 行的 commit_ms 与 error_state_ms 间可能存在少量重叠；outcome='ok' 无重叠。
// 聚合行（metrics 内 avg 同为 sum/n，样本同集合）按 avg 之差计算，负值按 0 处理。
//
// ── 结果口径（沿用既有统计，不改动）──
// 成功 = outcome 'ok'；业务拒绝 = outcome 'error' 且含 error_<code>；
// 内部失败 = outcome 'error' 且含 error_internal（另见 internal_reason_* / internal_stage_*）。
// 限流拒绝 = outcome 'limited'（不计时值）。只读聚合 SQL 见 scripts/march-phase-slowdown.sql。

import { addMetric, currentTrace } from '../../common/src/perf';

/** 本文件允许记入的阶段键：固定枚举，运行时再校验一次，防止动态字符串变成高基数标签 */
const MARCH_PHASE_KEYS: ReadonlySet<string> = new Set([
  'city_ms',
  'snapshot_ms',
  'check_ms',
  'cargo_ms',
  'insert_ms',
  'decree_ms',
  'response_ms',
]);

export type MarchPhaseKey =
  | 'city_ms'
  | 'snapshot_ms'
  | 'check_ms'
  | 'cargo_ms'
  | 'insert_ms'
  | 'decree_ms'
  | 'response_ms';

/** 求未覆盖时间时允许相加的不重叠阶段（与 scripts/march-phase-slowdown.sql 保持一致） */
export const MARCH_DISJOINT_PHASES: readonly string[] = [
  'queue_ms',
  'pool_ms',
  'city_ms',
  'check_ms',
  'tile_lock_ms',
  'target_ms',
  'visibility_ms',
  'hero_ms',
  'army_ms',
  'cargo_ms',
  'insert_ms',
  'event_ms',
  'decree_ms',
  'commit_ms',
  'error_state_ms',
  'response_ms',
];

/**
 * 只对 op='march' 的诊断上下文计时：scout / 其他协议与 DIAG_LOG=0 时直通，不改动
 * 它们的既有统计口径。与 common/perf 的 phase() 的区别：phase 记入任意 trace。
 * 键不在固定枚举内同样直通（防动态键）。耗时在 finally 记入，失败路径同样计时。
 */
export async function marchPhase<T>(key: MarchPhaseKey, fn: () => Promise<T>): Promise<T> {
  if (!MARCH_PHASE_KEYS.has(key)) {
    return fn();
  }
  const trace = currentTrace();
  if (!trace || trace.op !== 'march') {
    return fn();
  }
  const start = performance.now();
  try {
    return await fn();
  } finally {
    addMetric(key, performance.now() - start);
  }
}
