import { MAX_DETAIL_POSITIONS, MAX_TILE_POSITIONS, TILES_PER_MAP_UNIT } from './batch-tiles';
import { Op } from './protocol';
import type { RequestOpDoc } from './protocol-doc';
import { WORLD_SIZE } from './world';

export const REQUEST_GET_TILES: RequestOpDoc = {
  kind: 'request',
  name: 'GET_TILES',
  title: '批量查询分散的地图地块（v137，v138 支持详情）',
  preAuth: false,
  summary: `默认返回 GET_WORLD_MAP 摘要，最多 ${MAX_TILE_POSITIONS} 个坐标。传 detail: true 时最多 ${MAX_DETAIL_POSITIONS} 个坐标，逐格返回 GET_TILE 的 tile 详情。按首次出现去重，按输入顺序返回。迷雾下，未探索普通格省略，未探索黄巾营地只给地图允许的最小视图。已探索格沿用上次快照与侦察规则。全部不可见时返回空数组。按 x、y 匹配，勿按下标对应。\n\n摘要与 GET_WORLD_MAP 共用 rateLimit.op。每 ${TILES_PER_MAP_UNIT} 个不同坐标扣一份地图额度，向上取整。详情与 GET_TILE 共用额度，每个不同坐标扣一份。两种模式均计入不可见坐标。整批占一次账号总量。参数非法按对应模式一份额度和一次总量计，整批返回 INVALID_PARAMS。额度不足时优先返回 RATE_LIMITED，不扣任何额度。即使 remaining 非零也可能不足整批，按 data.retryAfterMs 等到足够多的额度释放。`,
  requestFields: [
    { name: 'detail', type: 'boolean', desc: '可选。默认 false 返回摘要，true 返回单格详情。' },
    { name: 'positions', type: '{ x: number, y: number }[]', desc: `必填。原始长度 1～${MAX_TILE_POSITIONS}（详情 1～${MAX_DETAIL_POSITIONS}），x、y 均为 0～${WORLD_SIZE - 1} 的整数。任意一点非法则整批失败。` },
  ],
  dataFields: [
    { name: 'size', type: 'number', desc: '世界边长。' },
    { name: 'fogEnabled', type: 'boolean', desc: '是否开启战争迷雾。' },
    { name: 'tiles', type: 'array', desc: '可返回的地块。默认同 GET_WORLD_MAP 的 tiles[]。detail 为 true 时每项同 GET_TILE 的 data.tile，含 plunderedAt、nativePower、garrisonDetail、npc、wilderness 等，遵循同一视野与侦察规则。' },
  ],
  errors: ['INVALID_PARAMS', 'RATE_LIMITED'],
  agentNote: '分散目标合并查，密集区域用 GET_WORLD_MAP。批量复核用 detail: true。缺失表示无可返回信息，不能推断无主。',
  examples: [{
    caption: '两个目标中只有一格可见，重复坐标只返回一次（响应仅展示部分地块字段）',
    request: { op: Op.GET_TILES, seq: 7, data: { positions: [{ x: 12, y: 17 }, { x: 812, y: 900 }, { x: 12, y: 17 }] } },
    responses: [{
      op: Op.GET_TILES, seq: 7, ok: true,
      data: { size: WORLD_SIZE, fogEnabled: true, tiles: [
        { x: 12, y: 17, fog: 'visible', kind: 'wilderness', terrain: 'forest', level: 3, owner: null, garrison: 0 },
      ] },
    }],
  }],
};
