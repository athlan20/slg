// 固定城池（AISLG-316）的前端取数规则：把 GET_STATE 的 fixedCities 规整成视图模型，并给出地图 / 详情 / 列表要用的派生值。
//  - normalizeFixedCities：接口字段缺省、脏数据、重复编号 / 坐标都按「能用就用，不能用就跳过」处理；
//  - fixedCityAt / indexFixedCities：按坐标查本季固定城（地图格与选中详情共用）；
//  - isOwnFixedCity / mineFixedCityCount：本人持有数（mine 缺省时退化为 ownerId === 本账号，如 11/50）；
//  - canOccupyNpc：普通随机 NPC 城与固定城可占（特殊 NPC 和旧名城除外）；
//  - ownerHue：城主旗帜色相，按账号 id 稳定散列，同一座城反复易主不改变「谁是什么颜色」。
// 这里只放纯函数（不依赖 React / DOM），单测见 state/fixedCities.test.mjs。

import type { BuildingKind, FamousEffectView, FixedCityTier, FixedCityView, TroopKind } from '../api/protocol';

type FamousEffectKind = FamousEffectView['kind'];
type EffectResource = NonNullable<FamousEffectView['resources']>[number];

/** 本季固定城总数（配置表固定 51 座，含第 51 座官渡；接口给多少就按多少显示，不拿这个常量裁剪） */
export const FIXED_CITY_TOTAL = 51;

/** 固定城档位展示顺序（高 → 低） */
export const FIXED_CITY_TIER_ORDER: readonly FixedCityTier[] = ['SSS', 'SS', 'S', 'A'];

/** 档位的基础非粮 / 人口系数（与 backend/common/src/city-economy.ts 的 FIXED_CITY_TIER_WEIGHT 对齐，由单测钉住） */
export const FIXED_CITY_TIER_WEIGHT: Readonly<Record<FixedCityTier, number>> = {
  A: 0.4,
  S: 0.6,
  SS: 0.8,
  SSS: 1,
};

/** 固定分城扩张折扣起征等效城数（与 backend/common/src/city-economy.ts 的 EXPANSION_FREE_WEIGHT 对齐） */
export const FIXED_CITY_EXPANSION_FREE_WEIGHT = 3;

/** 档位的基础产能百分比（100 / 80 / 60 / 40） */
export function fixedCityTierPercent(tier: FixedCityTier): number {
  return Math.round(FIXED_CITY_TIER_WEIGHT[tier] * 100);
}

/** 相对 A 级城的基础产能倍数（SSS=2.5 / SS=2 / S=1.5 / A=1） */
export function fixedCityTierRatioToA(tier: FixedCityTier): number {
  return Math.round((FIXED_CITY_TIER_WEIGHT[tier] / FIXED_CITY_TIER_WEIGHT.A) * 10) / 10;
}

const TIER_SET: ReadonlySet<string> = new Set<FixedCityTier>(FIXED_CITY_TIER_ORDER);
const ELITE_TROOP_SET: ReadonlySet<string> = new Set<TroopKind>([
  'yulin_guard',
  'danyang_soldier',
  'baimao_soldier',
  'huwei_guard',
  'zhuge_crossbow',
  'xiandeng_warrior',
  'hubao_cavalry',
  'xiliang_cavalry',
]);
const BUILDING_SET: ReadonlySet<string> = new Set<BuildingKind>([
  'farm',
  'lumber_mill',
  'quarry',
  'iron_mine',
  'house',
  'government',
  'barracks',
  'warehouse',
  'wall',
  'academy',
  'parade_ground',
  'beacon',
  'post_station',
  'arrow_tower',
  'tavern',
]);
const EFFECT_KIND_SET: ReadonlySet<string> = new Set<FamousEffectKind>(['wall', 'tower', 'territory', 'march', 'warehouse']);
const RESOURCE_SET: ReadonlySet<string> = new Set<EffectResource>(['gold', 'food', 'wood', 'stone', 'iron']);

function asEliteTroop(value: unknown): TroopKind | null {
  return typeof value === 'string' && ELITE_TROOP_SET.has(value) ? (value as TroopKind) : null;
}

function asThemeBuilding(value: unknown): BuildingKind | null {
  return typeof value === 'string' && BUILDING_SET.has(value) ? (value as BuildingKind) : null;
}

function asFamousEffect(value: unknown): FamousEffectView | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !EFFECT_KIND_SET.has(obj.kind)) {
    return null;
  }
  if (typeof obj.percent !== 'number' || !Number.isFinite(obj.percent)) {
    return null;
  }
  const resources = Array.isArray(obj.resources)
    ? obj.resources.filter((r): r is EffectResource => typeof r === 'string' && RESOURCE_SET.has(r))
    : null;
  return {
    kind: obj.kind as FamousEffectKind,
    percent: obj.percent,
    resources: resources && resources.length > 0 ? resources : null,
  };
}

/** 非负整数坐标；缺失 / 越界返回 null */
function asCoord(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** 非空字符串；缺失 / 空串 / 纯空白返回 null */
function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * 规整 GET_STATE 的 fixedCities（字段可能缺省或来自旧服务端）：
 * 编号 / 坐标必须有效，编号与坐标各自去重；城名缺失用 `#编号` 兜底；等级缺失按 A；归属缺失按 NPC 驻守。
 * 按编号升序，方便列表与人读对照（编号跨季不变）。
 */
export function normalizeFixedCities(raw: unknown): FixedCityView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: FixedCityView[] = [];
  const seenIds = new Set<number>();
  const seenCoords = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'number' && Number.isInteger(row.id) && row.id > 0 ? row.id : null;
    const x = asCoord(row.x);
    const y = asCoord(row.y);
    if (id === null || x === null || y === null) {
      continue;
    }
    const coordKey = `${x},${y}`;
    if (seenIds.has(id) || seenCoords.has(coordKey)) {
      continue;
    }
    seenIds.add(id);
    seenCoords.add(coordKey);
    const ownerId = asText(row.ownerId);
    out.push({
      id,
      name: asText(row.name) ?? `#${id}`,
      tier: typeof row.tier === 'string' && TIER_SET.has(row.tier) ? (row.tier as FixedCityTier) : 'A',
      x,
      y,
      ownerId,
      // 有名字没归属是脏数据：按无主处理，免得详情写成「NPC 驻守」却又显示某人的名字
      ownerName: ownerId === null ? null : asText(row.ownerName),
      mine: row.mine === true,
      eliteTroop: asEliteTroop(row.eliteTroop),
      famousEffect: asFamousEffect(row.famousEffect),
      themeBuilding: asThemeBuilding(row.themeBuilding),
    });
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

/** 按坐标建索引（键 `${x},${y}`）：地图窗口里每格查一次，避免逐格遍历 50 条 */
export function indexFixedCities(cities: readonly FixedCityView[]): Map<string, FixedCityView> {
  const map = new Map<string, FixedCityView>();
  for (const city of cities) {
    map.set(`${city.x},${city.y}`, city);
  }
  return map;
}

/** 某格上的固定城；没有（普通野地 / 随机 NPC 城 / 玩家城）返回 null */
export function fixedCityAt(cities: readonly FixedCityView[], x: number, y: number): FixedCityView | null {
  return cities.find((city) => city.x === x && city.y === y) ?? null;
}

/** 这座固定城是否由本账号持有：接口的 mine 优先，缺省时按 ownerId 兜底（本人账号 id 未知则只能信 mine） */
export function isOwnFixedCity(city: FixedCityView, accountId: string | null): boolean {
  return city.mine || (accountId !== null && city.ownerId === accountId);
}

/** 本人持有的固定城数量（不计主城；同一座城反复易主只按当前归属算一次） */
export function mineFixedCityCount(cities: readonly FixedCityView[], accountId: string | null): number {
  return cities.reduce((sum, city) => (isOwnFixedCity(city, accountId) ? sum + 1 : sum), 0);
}

/** 普通随机 NPC 城与固定城可占；旧名城与特殊 NPC 维持掠夺限制。 */
export function canOccupyNpc(kind: string, famous: boolean, fixed: FixedCityView | null, special = false): boolean {
  return kind === 'npc_city' && (fixed !== null || (!famous && !special));
}

/** 城主旗帜色相（0..359）：同一个账号在任何固定城上都是同一个颜色；无主 / 未给出账号 id 返回 null */
export function ownerHue(ownerId: string | null): number | null {
  if (ownerId === null || ownerId === '') {
    return null;
  }
  // FNV-1a 32 位：账号 id 稳定、实现只依赖字符码，跨设备 / 刷新后旗帜颜色不变
  let hash = 0x811c9dc5;
  for (let index = 0; index < ownerId.length; index += 1) {
    hash ^= ownerId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 360;
}

/** 按账号而非昵称汇总本季固定城，NPC 驻守单独置底。 */
export function fixedCityHoldings(cities: readonly FixedCityView[]) {
  const byOwner = new Map<string | null, { city: FixedCityView; count: number }>();
  for (const city of cities) {
    const entry = byOwner.get(city.ownerId);
    if (entry) entry.count += 1;
    else byOwner.set(city.ownerId, { city, count: 1 });
  }
  const ranking = [...byOwner.values()].sort((a, b) =>
    Number(a.city.ownerId === null) - Number(b.city.ownerId === null) || b.count - a.count);
  return { byOwner, ranking };
}
