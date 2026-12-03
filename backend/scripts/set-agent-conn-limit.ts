// 运维脚本：查看 / 设置每账号 Agent 连接的基础上限（AISLG-288，协议 v124）。
// 配置存 settings 表（key='agent_conn_limit'，value {"max": n}），API 进程缓存 TTL 10s 内生效，无需重启。
// 只影响之后的 Agent 登录：调小不会立刻踢掉已在线的，等下一次有 Agent 登录时才按新上限顶替。
// 账号的实际上限 = 基础上限 + 额外名额（额外名额为以后的道具预留，目前恒为 0）。
//
// 运行（在 backend/ 下）：
//   npx tsx --env-file=.env scripts/set-agent-conn-limit.ts          # 查看当前值
//   npx tsx --env-file=.env scripts/set-agent-conn-limit.ts 3        # 改为每账号 3 条
//   npx tsx --env-file=.env scripts/set-agent-conn-limit.ts default  # 删除记录，恢复默认 2

import { createPool } from '../common/src/db';
import {
  AGENT_CONN_LIMIT_SETTINGS_KEY,
  AGENT_CONN_MAX_RANGE,
  DEFAULT_AGENT_CONN_MAX,
  validAgentConnMax,
} from '../api/src/agent-conn-limit';

async function main(): Promise<void> {
  const arg = process.argv[2];
  const pool = createPool('set-agent-conn-limit', 1);
  try {
    // 不跑 ensureSchema：settings 表自 v20 起就有，脚本不应顺带对共用库执行迁移
    if (arg === undefined) {
      const res = await pool.query(`SELECT value, updated_at FROM settings WHERE key = $1`, [AGENT_CONN_LIMIT_SETTINGS_KEY]);
      if (res.rowCount === 0) {
        console.log(`agent_conn_limit = ${DEFAULT_AGENT_CONN_MAX}（库中无记录，用默认值）`);
      } else {
        const max = (res.rows[0].value as { max?: unknown }).max;
        const note = validAgentConnMax(max) ? '' : `，值不合法，实际按默认 ${DEFAULT_AGENT_CONN_MAX}`;
        console.log(`agent_conn_limit = ${String(max)}（updated_at ${res.rows[0].updated_at.toISOString()}${note}）`);
      }
      return;
    }
    if (arg === 'default') {
      await pool.query(`DELETE FROM settings WHERE key = $1`, [AGENT_CONN_LIMIT_SETTINGS_KEY]);
      console.log(`agent_conn_limit → 默认 ${DEFAULT_AGENT_CONN_MAX}（进程缓存 TTL 10s 内生效，无需重启）`);
      return;
    }
    const max = Number(arg);
    if (!validAgentConnMax(max)) {
      throw new Error(`上限必须是 ${AGENT_CONN_MAX_RANGE.min}..${AGENT_CONN_MAX_RANGE.max} 的整数（或 default）`);
    }
    await pool.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [AGENT_CONN_LIMIT_SETTINGS_KEY, JSON.stringify({ max })],
    );
    console.log(`agent_conn_limit → ${max}（进程缓存 TTL 10s 内生效，无需重启）`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
