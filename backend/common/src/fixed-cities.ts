// 固定城池静态配置（AISLG-316；AISLG-337/338 增设第 51 座官渡并接入八种专属兵、名城特色与 25 级主题建筑映射）：
// 全服共用的 51 座有名字的三国城池，坐标写死、跨季复用。
// 本文件是**唯一**的城池名单来源：API / Worker / 换季生成 / 前端都从这里取，不得各自抄一份。
import type { FAMOUS_CITY_NAMES } from './famous-city';
import type { TroopKind } from './protocol';
//
// 约定（需求见 AISLG-316）：
// - 同一季内全服共用这 50 座；坐标不随地图种子变化，换季复用同一份编号、城名与坐标。
// - 固定城用独立表 fixed_cities 记录「本季刷出的固定城」（见 common/src/fixed-cities-db.ts），
//   表里只有 id / name / tier / x / y，归属由地块（world_tiles，占领逻辑）决定，不在这张表里重复存。
// - 地图生成时先预留这 50 格（地形强制为可驻城的 plain，先于随机 NPC 城 / 玩家出生 / 其他实体），
//   因此每个新赛季都能保证 50 座全部落位；本季补刷在已有地图上可能因与玩家城等实体冲突而跳过（见 fixed-cities-db.ts）。
// - 固定城不走旧名城（AISLG-56 / AISLG-259）的占领限制，本季旧名城照旧兼容；因此固定城地块的
//   npc 快照上不写 famous 标记，只写 fixed 标记（{ id, name, tier }），旧名城挑选时也会跳过固定城。
// - 等级只用于复用现有 NPC 城守军 / 库存档位（A、S、SS、SSS → 1、2、3、3）；具体数值与平衡由后续需求调整。
// - 1000×1000 地图左上为 (0,0)，向东 X 增大、向南 Y 增大；坐标已由需求按经纬度换算好，运行时不再换算。

/** 固定城池等级（决定固定分城基础非粮产出与人口增长系数 SSS 100% / SS 80% / S 60% / A 40%，以及无主守军档位；见 city-economy.ts） */
export type FixedCityTier = 'A' | 'S' | 'SS' | 'SSS';

export interface FixedCityDef {
  /** 固定编号 1..50：跨季不变，固定城的身份键 */
  id: number;
  /** 城名：跨季不变（历史名城不随占有者改名） */
  name: string;
  tier: FixedCityTier;
  x: number;
  y: number;
}

/** 固定城坐标（需求给出的配置值，按编号排序） */
export const FIXED_CITIES: readonly FixedCityDef[] = [
  { id: 1, name: '襄平', tier: 'A', x: 949, y: 50 },
  { id: 2, name: '蓟城', tier: 'S', x: 650, y: 118 },
  { id: 3, name: '南皮', tier: 'A', x: 666, y: 210 },
  { id: 4, name: '邺城', tier: 'SS', x: 575, y: 297 },
  { id: 5, name: '晋阳', tier: 'S', x: 481, y: 226 },
  { id: 6, name: '平原', tier: 'A', x: 654, y: 254 },
  { id: 7, name: '临淄', tier: 'A', x: 738, y: 268 },
  { id: 8, name: '剧县', tier: 'A', x: 755, y: 274 },
  { id: 9, name: '濮阳', tier: 'A', x: 593, y: 326 },
  { id: 10, name: '下邳', tier: 'S', x: 718, y: 404 },
  { id: 11, name: '洛阳', tier: 'SSS', x: 487, y: 374 },
  { id: 12, name: '许昌', tier: 'SS', x: 543, y: 411 },
  { id: 13, name: '陈留', tier: 'A', x: 571, y: 377 },
  { id: 14, name: '谯城', tier: 'A', x: 625, y: 417 },
  { id: 15, name: '小沛', tier: 'A', x: 676, y: 375 },
  { id: 16, name: '彭城', tier: 'A', x: 687, y: 397 },
  { id: 17, name: '平舆', tier: 'A', x: 575, y: 458 },
  { id: 18, name: '宛城', tier: 'S', x: 483, y: 460 },
  { id: 19, name: '新野', tier: 'A', x: 476, y: 484 },
  { id: 20, name: '弘农', tier: 'A', x: 413, y: 379 },
  { id: 21, name: '长安', tier: 'SSS', x: 322, y: 393 },
  { id: 22, name: '临泾', tier: 'A', x: 262, y: 327 },
  { id: 23, name: '冀城', tier: 'A', x: 168, y: 373 },
  { id: 24, name: '姑臧', tier: 'A', x: 50, y: 216 },
  { id: 25, name: '南郑', tier: 'S', x: 242, y: 456 },
  { id: 26, name: '上庸', tier: 'A', x: 375, y: 502 },
  { id: 27, name: '梓潼', tier: 'A', x: 160, y: 527 },
  { id: 28, name: '成都', tier: 'SS', x: 112, y: 575 },
  { id: 29, name: '江州', tier: 'A', x: 222, y: 630 },
  { id: 30, name: '味县', tier: 'A', x: 101, y: 832 },
  { id: 31, name: '永安', tier: 'S', x: 353, y: 557 },
  { id: 32, name: '夷陵', tier: 'A', x: 429, y: 574 },
  { id: 33, name: '襄阳', tier: 'S', x: 466, y: 507 },
  { id: 34, name: '江陵', tier: 'S', x: 468, y: 591 },
  { id: 35, name: '夏口', tier: 'A', x: 561, y: 581 },
  { id: 36, name: '临沅', tier: 'A', x: 446, y: 657 },
  { id: 37, name: '临湘', tier: 'A', x: 502, y: 698 },
  { id: 38, name: '泉陵', tier: 'A', x: 443, y: 796 },
  { id: 39, name: '广信', tier: 'A', x: 434, y: 933 },
  { id: 40, name: '番禺', tier: 'A', x: 515, y: 949 },
  { id: 41, name: '寿春', tier: 'S', x: 670, y: 481 },
  { id: 42, name: '合肥', tier: 'S', x: 691, y: 516 },
  { id: 43, name: '广陵', tier: 'A', x: 785, y: 490 },
  { id: 44, name: '建业', tier: 'SS', x: 757, y: 506 },
  { id: 45, name: '京口', tier: 'A', x: 786, y: 499 },
  { id: 46, name: '吴县', tier: 'A', x: 837, y: 544 },
  { id: 47, name: '山阴', tier: 'A', x: 836, y: 609 },
  { id: 48, name: '柴桑', tier: 'A', x: 630, y: 627 },
  { id: 49, name: '南昌', tier: 'A', x: 630, y: 674 },
  { id: 50, name: '武昌', tier: 'A', x: 586, y: 589 },
  { id: 51, name: '官渡', tier: 'S', x: 547, y: 366 },
];

/** 全服固定城数量（51） */
export const FIXED_CITY_COUNT = FIXED_CITIES.length;

/**
 * 固定城编号 → 专属兵种（AISLG-337）：8 座固定城各解锁一种专属兵，只能在占领该固定城的军营招募。
 * 按固定城编号映射（不复用旧名城 cities.famous_name），避免引入任期、爵位和围攻豁免等旧名城副作用。
 */
export const FIXED_CITY_ELITE_TROOP: Readonly<Record<number, TroopKind>> = {
  11: 'yulin_guard', // 洛阳
  21: 'xiliang_cavalry', // 长安
  44: 'danyang_soldier', // 建业
  33: 'baimao_soldier', // 襄阳
  12: 'huwei_guard', // 许昌
  28: 'zhuge_crossbow', // 成都
  4: 'xiandeng_warrior', // 邺城
  51: 'hubao_cavalry', // 官渡
};

const eliteTroopToFixedId = new Map<TroopKind, number>(
  Object.entries(FIXED_CITY_ELITE_TROOP).map(([id, troop]) => [troop, Number(id)]),
);

/** 固定城编号对应的专属兵种（无专属兵返回 null） */
export function eliteTroopOfFixedCity(fixedCityId: number | null | undefined): TroopKind | null {
  if (fixedCityId == null || !Number.isInteger(fixedCityId)) {
    return null;
  }
  return FIXED_CITY_ELITE_TROOP[fixedCityId] ?? null;
}

/** 专属兵种对应的固定城编号（普通兵返回 null） */
export function fixedCityIdOfEliteTroop(troop: TroopKind): number | null {
  return eliteTroopToFixedId.get(troop) ?? null;
}

/** 专属兵种对应的固定城定义（普通兵返回 null） */
export function fixedCityOfEliteTroop(troop: TroopKind): FixedCityDef | null {
  const id = fixedCityIdOfEliteTroop(troop);
  return id === null ? null : fixedCityById(id);
}

type FamousCityName = (typeof FAMOUS_CITY_NAMES)[number];

/**
 * 固定城编号 → 继承的名城特色名（AISLG-338，与 AISLG-337 专属兵共用 8 城对应关系）。
 * 不复写 cities.famous_name，从而保留固定城自身分级经济规则、不引入旧名城任期/爵位/围攻豁免与 +20% 旧名城产量。
 */
export const FIXED_CITY_SPECIALTY_NAME: Readonly<Record<number, FamousCityName>> = {
  11: '洛阳',
  21: '长安',
  44: '建业',
  33: '襄阳',
  12: '许昌',
  28: '成都',
  4: '邺城',
  51: '官渡',
};

/** 洛阳固定城编号（用于洛阳联盟权益衔接，不依赖城名） */
export const FIXED_LUOYANG_ID = 11;

const specialtyNameToFixedId = new Map<string, number>(
  Object.entries(FIXED_CITY_SPECIALTY_NAME).map(([id, name]) => [name, Number(id)]),
);

/** 固定城编号对应的名城特色名（非 8 座特色固定城返回 null） */
export function fixedCitySpecialtyName(fixedCityId: number | null | undefined): FamousCityName | null {
  if (fixedCityId == null || !Number.isInteger(fixedCityId)) {
    return null;
  }
  return FIXED_CITY_SPECIALTY_NAME[fixedCityId] ?? null;
}

/** 名城特色名对应的固定城编号（未知返回 null） */
export function fixedCityIdOfSpecialtyName(name: string | null | undefined): number | null {
  if (!name) {
    return null;
  }
  return specialtyNameToFixedId.get(name) ?? null;
}

/** 解析城池生效的特色/主题建筑名：固定城编号优先，回落存量旧名城 cities.famous_name（不按城名匹配，防普通/改名城冒领） */
export function effectiveFamousEffectName(
  famousName: string | null | undefined,
  fixedCityId: number | null | undefined,
): string | null {
  return fixedCitySpecialtyName(fixedCityId) ?? (famousName || null);
}

/** 分级 → 现有 NPC 城等级档位（守军 / 库存 / 建筑复用 NPC_CITY_PROFILE，占位口径，平衡后再调） */
export const FIXED_CITY_LEVEL: Readonly<Record<FixedCityTier, number>> = { A: 1, S: 2, SS: 3, SSS: 3 };

export function fixedCityLevel(tier: FixedCityTier): number {
  return FIXED_CITY_LEVEL[tier];
}

const byId = new Map<number, FixedCityDef>(FIXED_CITIES.map((def) => [def.id, def]));
const byPos = new Map<string, FixedCityDef>(FIXED_CITIES.map((def) => [`${def.x},${def.y}`, def]));

/** 按固定编号取城池（未知编号返回 null） */
export function fixedCityById(id: number): FixedCityDef | null {
  return byId.get(id) ?? null;
}

/** 按坐标取固定城（非固定城坐标返回 null） */
export function fixedCityAt(x: number, y: number): FixedCityDef | null {
  return byPos.get(`${x},${y}`) ?? null;
}

/** 地块 npc 快照上的固定城标记（{ id, name, tier }；占领 / 视图 / 旧名城兼容都按它识别固定城） */
export interface FixedCityMarker {
  id: number;
  name: string;
  tier: FixedCityTier;
}

/** 固定城地块快照上的标记值 */
export function fixedCityMarker(def: FixedCityDef): FixedCityMarker {
  return { id: def.id, name: def.name, tier: def.tier };
}

/**
 * 配置自检（在模块加载时执行一次）：编号与坐标都不重复、坐标在世界范围内、分级合法。
 * 配置写错应当启动即失败，而不是让半套固定城悄悄上线——因此这里直接抛错。
 */
export function assertFixedCityConfig(worldSize: number): void {
  if (FIXED_CITIES.length === 0) {
    throw new Error('FIXED_CITIES 不能为空');
  }
  const ids = new Set<number>();
  const positions = new Set<string>();
  for (const def of FIXED_CITIES) {
    if (!Number.isInteger(def.id) || def.id <= 0) {
      throw new Error(`固定城编号非法: ${JSON.stringify(def)}`);
    }
    if (ids.has(def.id)) {
      throw new Error(`固定城编号重复: ${def.id}`);
    }
    ids.add(def.id);
    if (!(def.tier in FIXED_CITY_LEVEL)) {
      throw new Error(`固定城分级非法: ${def.name} ${String(def.tier)}`);
    }
    if (!def.name.trim()) {
      throw new Error(`固定城城名为空: ${def.id}`);
    }
    if (!Number.isInteger(def.x) || !Number.isInteger(def.y) ||
        def.x < 0 || def.y < 0 || def.x >= worldSize || def.y >= worldSize) {
      throw new Error(`固定城坐标越界（世界 ${worldSize}×${worldSize}）: ${def.name} (${def.x},${def.y})`);
    }
    const key = `${def.x},${def.y}`;
    if (positions.has(key)) {
      throw new Error(`固定城坐标重复: ${def.name} (${key})`);
    }
    positions.add(key);
  }
}
