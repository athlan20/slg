import { MAX_DETAIL_POSITIONS, MAX_TILE_POSITIONS } from './batch-tiles';
import { Op } from './protocol';
import type { RequestOpDoc } from './protocol-doc';
import { WORLD_SIZE } from './world';

export const REQUEST_GET_TILES: RequestOpDoc = {
  kind: 'request',
  name: 'GET_TILES',
  title: '批量查询分散的地图地块（v137 起，v140 详情逐点标记可见性，v175 摘要含实时视野 plunderedAt，v178 限流 1:1 扣费）',
  preAuth: false,
  summary: `默认返回 GET_WORLD_MAP 摘要，最多 ${MAX_TILE_POSITIONS} 个坐标。传 detail: true 时最多 ${MAX_DETAIL_POSITIONS} 个坐标，tiles 每项同 GET_TILE 的 tile，另有 visibility 按首次出现的去重顺序逐点返回，包括没有地块详情的坐标。status 为 visible（实时）、explored（已探索，目前无视野）或 hidden（不可见）。迷雾关闭时有地块的坐标为 visible。迷雾下，未探索普通格在 tiles 中省略，未探索黄巾营地仍在 tiles 中给最小视图，且 status 为 hidden。按 x、y 匹配 tiles 和 visibility。\n\n已探索格的占领者以 seenAt 对应的快照为准，seenAt 为 null 时没有地块快照。scoutedAt 是最近侦察时间，与探索快照各自独立；实时视野中的 NPC 驻防和库存也需要侦察。garrisonSource 说明 tiles[].garrison 的来源，unknown 时 0 是占位值；scout 时是历史侦察数据，粗略侦察应读 npc.garrisonTotal 的范围。v175（AISLG-392）起默认摘要模式（detail: false）在实时视野（visible）或迷雾关闭时也返回 tiles[].plunderedAt（与 GET_TILE 同名同口径）；已探索（explored）或未探索黄巾营地的 nativePower、gatherRate、plunderedAt 等动态字段仍为 0 或 null 占位，勿用它们推断当前战况。玩家城的地块驻军字段不代表城内守军。\n\n**限流扣费（v178，AISLG-401，严格 1:1）**：玩家与 Agent 口径一致。摘要（detail=false）与 GET_WORLD_MAP（op 30）共用 rateLimit.op，详情（detail=true）与 GET_TILE（op 31）共用 rateLimit.op；两种模式均按去重后的坐标数 Math.max(1, pointCount) 1:1 同时扣减对应 op 单项额度与账号 total 总额度（均计入不可见坐标）。参数非法时对应 op 与 total 各扣 1 份，整批返回 INVALID_PARAMS。额度不足时优先返回 RATE_LIMITED，不扣任何额度，data.retryAfterMs 按缺少的最后一份精确计算（单项与总量同时触限时取较长值）。`,
  requestFields: [
    { name: 'detail', type: 'boolean', desc: '可选。默认 false 返回摘要，true 返回单格详情。' },
    { name: 'positions', type: '{ x: number, y: number }[]', desc: `必填。原始长度 1～${MAX_TILE_POSITIONS}（详情 1～${MAX_DETAIL_POSITIONS}），x、y 均为 0～${WORLD_SIZE - 1} 的整数。任意一点非法则整批失败。` },
  ],
  dataFields: [
    { name: 'size', type: 'number', desc: '世界边长。' },
    { name: 'fogEnabled', type: 'boolean', desc: '是否开启战争迷雾。' },
    { name: 'tiles', type: 'array', desc: '可返回的地块。默认同 GET_WORLD_MAP 的 tiles[]（v175 起含 plunderedAt：实时视野或迷雾关闭返回真实时间戳，已探索或未探索黄巾营地恒为 null）。detail 为 true 时每项同 GET_TILE 的 data.tile，含 plunderedAt、nativePower、garrisonDetail、npc、wilderness 等，遵循同一视野与侦察规则。' },
    { name: 'visibility', type: 'array', desc: '仅 detail: true 返回。每个去重后的请求坐标都有一项 { x, y, status, hasTile, seenAt, scoutedAt, garrisonSource }。' },
    { name: 'visibility[].status', type: "'visible' | 'explored' | 'hidden'", desc: '实时、已探索但无当前视野、不可见（也用于没有可返回地块的坐标）。' },
    { name: 'visibility[].hasTile', type: 'boolean', desc: '同一坐标是否有对应的 tiles 项。未探索的公开黄巾营地为 true，只给营地最小视图。' },
    { name: 'visibility[].seenAt', type: 'string | null', desc: '地块快照时间（ISO 8601）。实时或没保存地块快照时为 null。' },
    { name: 'visibility[].scoutedAt', type: 'string | null', desc: '该详情公开的最近一次侦察时间（ISO 8601）；无可返回侦察记录时为 null。' },
    { name: 'visibility[].garrisonSource', type: "'live' | 'scout' | 'unknown'", desc: 'tiles[].garrison 的来源：实时野地驻军、NPC 城侦察快照、未知。unknown 时的 0 不能判为空地或空城。' },
  ],
  errors: ['INVALID_PARAMS', 'RATE_LIMITED'],
  agentNote: '分散目标可合批减少往返，密集区域用 GET_WORLD_MAP。摘要在实时视野内直接带 plunderedAt（v175），筛可掠夺野地优先用摘要以省 GET_TILE 配额。v178 起摘要与详情均按去重后坐标数严格 1:1 同时扣减对应 op 单项额度（GET_WORLD_MAP / GET_TILE）与 total 总额度；请求前留意 rateLimit.op.remaining 与 rateLimit.total.remaining。批量复核用 detail: true，先读 visibility，再按 x、y 找 tiles。hidden、旧快照或 garrisonSource=unknown 都不能证明无主或无守军。NPC 的侦察时间由 scoutedAt 给出。',
  examples: [{
    caption: '两个目标中只有一格可见，重复坐标只返回一次（响应仅展示部分地块字段）',
    request: { op: Op.GET_TILES, seq: 7, data: { positions: [{ x: 12, y: 17 }, { x: 812, y: 900 }, { x: 12, y: 17 }] } },
    responses: [{
      op: Op.GET_TILES, seq: 7, ok: true,
      data: { size: WORLD_SIZE, fogEnabled: true, tiles: [
        { x: 12, y: 17, fog: 'visible', kind: 'wilderness', terrain: 'forest', level: 3, owner: null, garrison: 0, plunderedAt: null },
      ] },
    }],
  }, {
    caption: '详情逐点标记实时、已探索与不可见（tiles 仅展示部分字段）',
    request: { op: Op.GET_TILES, seq: 8, data: {
      detail: true, positions: [{ x: 12, y: 17 }, { x: 50, y: 30 }, { x: 812, y: 900 }, { x: 12, y: 17 }],
    } },
    responses: [{
      op: Op.GET_TILES, seq: 8, ok: true,
      data: { size: WORLD_SIZE, fogEnabled: true, tiles: [
        { x: 12, y: 17, fog: 'visible', kind: 'wilderness', garrison: 0, seenAt: null, scoutedAt: null },
        { x: 50, y: 30, fog: 'explored', kind: 'npc_city', garrison: 42, seenAt: '2026-12-14T08:00:00.000Z', scoutedAt: '2026-12-14T07:00:00.000Z' },
      ], visibility: [
        { x: 12, y: 17, status: 'visible', hasTile: true, seenAt: null, scoutedAt: null, garrisonSource: 'live' },
        { x: 50, y: 30, status: 'explored', hasTile: true, seenAt: '2026-12-14T08:00:00.000Z', scoutedAt: '2026-12-14T07:00:00.000Z', garrisonSource: 'scout' },
        { x: 812, y: 900, status: 'hidden', hasTile: false, seenAt: null, scoutedAt: null, garrisonSource: 'unknown' },
      ] },
    }],
  }],
};
