// 本季历史漏发名将待领取资格的补建工具入口（AISLG-365，v172）。默认仅预览（只读事务，零写入）；
// 显式 --apply 才在事务内写入当季待领取资格（不补发资源、不发全服广播）。详见 README / 脚本报告。
// 用法（backend/）：
//   npx tsx --env-file=.env scripts/hero-pending-grant-backfill.ts            # 预览，只读不写库
//   npx tsx --env-file=.env scripts/hero-pending-grant-backfill.ts --apply    # 确认清单后写入
import { createPool } from '../common/src/db';
import { formatBackfillReport, runHeroPendingBackfill } from './hero-pending-backfill/decide';

export { runHeroPendingBackfill } from './hero-pending-backfill/decide';
export { formatBackfillReport } from './hero-pending-backfill/decide';
export type { BackfillDecision, BackfillResult } from './hero-pending-backfill/decide';
export type { BackfillCandidate } from './hero-pending-backfill/collect';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const pool = createPool('hero-pending-backfill', 1);
  try {
    const result = await runHeroPendingBackfill(pool, { apply });
    console.log(formatBackfillReport(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
