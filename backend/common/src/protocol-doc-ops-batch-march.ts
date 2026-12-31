// BATCH_MARCH（op 180，v176，AISLG-393）的对外文档：同城批量 PvE 出征。

import { MAX_BATCH_MARCH_ITEMS } from './batch-march';
import { Op } from './protocol';
import type { RequestOpDoc } from './protocol-doc';
import { ERROR_MESSAGES } from '../../api/src/frames';
import { EMPTY_ARMY } from './protocol-doc-army-consts';
import { CITY_ID, STARTED_AT } from './protocol-doc-shared';
import { WORLD_SIZE } from './world';

const EXAMPLE_MARCH_VIEW = {
  id: 'a0b1c2d3-0000-4000-8000-000000000001',
  fromCityId: CITY_ID,
  x: 12,
  y: 17,
  troops: { ...EMPTY_ARMY, militia: 20, archer: 4 },
  purpose: 'plunder',
  status: 'marching',
  initiator: 'player',
  startedAt: STARTED_AT,
  arriveAt: '2026-10-01T08:01:30.000Z',
  resolvedAt: null,
  targetId: null,
  cargo: null,
  ambushAt: null,
  heroId: null,
} as const;

export const REQUEST_BATCH_MARCH: RequestOpDoc = {
  kind: 'request',
  name: 'BATCH_MARCH',
  title: '同城批量 PvE 出征（v176，AISLG-393：单批 1..10 队，部分成功）',
  preAuth: false,
  summary:
    `从同一座城一次最多派出 **${MAX_BATCH_MARCH_ITEMS}** 支 PvE 掠夺 / 占领队伍（无主野地与无主 NPC 城池）。` +
    `服务端复用同城串行队列并只执行 1 次锁城结算，目标坐标去重后按 \`(x, y)\` 升序批量加锁 \`world_tiles\`（严格维持全局锁序防死锁），` +
    `辅助校验数据批量预加载并在内存按提交顺序逐项演算（校场上限、驻军余量、武将占用、领地上限、同批坐标与武将不重复），` +
    `最后批量扣兵、多行写入行军与事件并单次提交。\n\n` +
    `**首批适用范围**：仅支持 \`plunder\`（缺省）与 \`occupy\` 两种高频 PvE 任务，不支持运输（\`cargo\`）、截击（\`targetId\`）、调兵、增援、协防、他人玩家城 / 他人野地、己方城 / 己方野地、势力老巢与黄巾营地。` +
    `传入 \`cargo\` / \`targetId\`、不支持的 \`task\`、空数组或超过 ${MAX_BATCH_MARCH_ITEMS} 队整批返回 \`INVALID_PARAMS\`；` +
    `合法参数中若某项指向非 PvE 目标，则仅该项返回错误码（如 \`TARGET_NOT_ATTACKABLE\` 或 \`FACTION_LAIR_TARGET\`）并引导走单发 \`MARCH\`，不回滚同批其他合法项。\n\n` +
    `**部分成功与快照**：响应恒返回与请求 \`marches\` 一一对应、等长有序的 \`results[]\`（每项 \`{ index, ok: true, march }\` 或 \`{ index, ok: false, error, message, retryAfterSeconds?, ... }\`）。` +
    `仅当存在需刷新城池快照的失败项（如 \`DEPLOY_LIMIT\` / \`INSUFFICIENT_TROOPS\` / \`TERRITORY_LIMIT\` / 武将校验失败）时，在释放写连接与同城队列后经只读池附带**一次** \`city\` 快照。\n\n` +
    `**限流扣费（1:1 扣 \`total\`）**：一次 \`BATCH_MARCH\` 按请求队数 \`marches.length\` 1:1 扣减账号每分钟 \`total\` 总量额度（派 10 队扣 10 份；非法参数扣 1 份；余额不足触发 \`RATE_LIMITED\` 且零扣费，\`data.retryAfterMs\` 给出准确等待毫秒数）。` +
    `迷雾盲打、搬迁攻击锁、十面埋伏与掠夺冷却（附 \`retryAfterSeconds\`）口径与单发 \`MARCH\` 一致。`,
  requestFields: [
    {
      name: 'marches',
      type: 'Array<{ x, y, troops, task?, heroId? }>',
      desc:
        `必填。长度 1..${MAX_BATCH_MARCH_ITEMS}；为空、超限或任一项包含不支持字段（cargo / targetId / 非 plunder|occupy 的 task）整批返回 INVALID_PARAMS。每项字段：` +
        `x / y（必填，目标地块整数坐标，建议 0..${WORLD_SIZE - 1}；非整数整批 INVALID_PARAMS，越界仅该项 TARGET_NOT_ATTACKABLE）、` +
        `troops（必填，按兵种派出数量，未知/负数/非整数/全 0 整批 INVALID_PARAMS，累计超驻军则该项 INSUFFICIENT_TROOPS）、` +
        `task（可选，'plunder' | 'occupy'，缺省 'plunder'）、` +
        `heroId（可选，随队武将 UUID 或 null；格式非法整批 INVALID_PARAMS，同批重复派出后续项 HERO_BUSY）。`,
    },
  ],
  dataFields: [
    { name: 'results', type: 'array', desc: '与请求 marches 一一对应、按 index 升序的结果数组。' },
    { name: 'results[].index', type: 'number', desc: '对应请求 marches 的 0-based 下标。' },
    { name: 'results[].ok', type: 'boolean', desc: '该队是否成功发出。' },
    { name: 'results[].march', type: 'object', desc: '仅 ok=true 时返回，结构与单发 MARCH 的 data.march 相同。' },
    { name: 'results[].error / results[].message', type: 'string', desc: '仅 ok=false 时返回：错误码与中文说明。' },
    { name: 'results[].retryAfterSeconds / until / bannedUntil / moveLockUntil', type: 'number / string', desc: '按需附加：掠夺冷却、自身免战卡或搬迁攻击锁的剩余秒数 / 截止时刻。' },
    { name: 'city', type: 'object', desc: '可选。仅当存在需刷新城池状态的失败项时附带一次只读城池快照（结构同 GET_STATE 的 data.city）。' },
  ],
  errors: ['INVALID_PARAMS', 'RATE_LIMITED', 'CITY_AMBUSHED'],
  examples: [
    {
      caption: '部分成功：第 1 队掠夺成功，第 2 队目标处于掠夺冷却',
      request: {
        op: Op.BATCH_MARCH,
        seq: 42,
        data: {
          marches: [
            { x: 12, y: 17, troops: { militia: 20, archer: 4 }, task: 'plunder' },
            { x: 13, y: 17, troops: { militia: 20 }, task: 'plunder' },
          ],
        },
      },
      responses: [
        {
          op: Op.BATCH_MARCH,
          seq: 42,
          ok: true,
          data: {
            results: [
              { index: 0, ok: true, march: EXAMPLE_MARCH_VIEW },
              {
                index: 1,
                ok: false,
                error: 'PLUNDER_COOLDOWN',
                message: ERROR_MESSAGES.PLUNDER_COOLDOWN,
                retryAfterSeconds: 1800,
              },
            ],
          },
        },
      ],
    },
    {
      caption: '超限或传入不支持字段（如 cargo / targetId）整批拒绝',
      request: {
        op: Op.BATCH_MARCH,
        seq: 43,
        data: { marches: [] },
      },
      responses: [
        {
          op: Op.BATCH_MARCH,
          seq: 43,
          ok: false,
          error: { code: 'INVALID_PARAMS', message: ERROR_MESSAGES.INVALID_PARAMS },
        },
      ],
    },
  ],
  agentNote:
    `60 城高频扫野优先把同一座城的 PvE 掠夺 / 占领合并为 BATCH_MARCH（最多 ${MAX_BATCH_MARCH_ITEMS} 队/批），可减少 90% WS 往返与重复锁城开销。` +
    `逐项检查 \`results[i].ok\`：仅对冷却或临时失败项按 \`retryAfterSeconds\` 重试；遇到非 PvE 目标错误改用单发 \`MARCH\`。` +
    `限流按请求队数 1:1 扣减 \`total\` 总额度（发 10 队扣 10 份），若 \`rateLimit.total.remaining < 队数\` 请缩小批次或等待恢复。` +
    `成功发出的每一队都会照常推送 \`PUSH_MARCH_STATE\`（reason='march_started'）。`,
};
