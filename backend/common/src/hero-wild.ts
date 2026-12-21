// 在野名将（v54，AISLG-144；v158 合入原 8 名名城名将）：37 名名将隐居在 Lv3 以上的野地里，每名固定一块地（开服时随机分配
// 并落在 world_tiles.wild_hero 上，之后不变；已开服世界重启时由 ensureWildFamous 自动补落位）。打赢该野地的原住守军即获得「结交资格」，之后在武将
// 界面花金币结交、好感满 100 再招揽。名单与黄巾 3 + 势力首领 5（v101，AISLG-241）共 8 名全服唯一名将
// 合计 45 名。v104（AISLG-245）/ v158：这 37 名在野名将每个账号各能获得一份（同账号同名唯一），
// 另外 8 名仍全服唯一。
// 本文件只放名单与数值；分配（写库）在 wild-famous-db.ts，结交 / 招揽的存取在 hero-friendship-db.ts。

import type { FamousHeroDef } from './hero';

/** 在野名将名单（37 名；不含黄巾 3 + 势力首领 5 共 8 名全服唯一名将） */
export const WILD_FAMOUS_NAMES: ReadonlyArray<string> = [
  '关羽', '赵云', '诸葛亮', '刘备', '曹操', '孙权', '周瑜', '司马懿',
  '夏侯惇', '夏侯渊', '典韦', '许褚', '郭嘉', '荀彧', '程昱', '庞统',
  '魏延', '姜维', '陆逊', '太史慈', '张辽', '于禁', '文丑', '高顺',
  '严颜', '孙策', '鲁肃', '黄盖', '凌统',
  '颜良', '徐晃', '吕布', '马超', '张飞', '甘宁', '黄忠', '张郃',
];

export const WILD_FAMOUS_HEROES: ReadonlyArray<FamousHeroDef> = WILD_FAMOUS_NAMES.map((name) => ({
  name,
  source: { kind: 'wild' },
}));

/** 在野名将可落位的最低野地等级（Lv3 以上） */
export const WILD_HERO_MIN_LEVEL = 3;
/** 在野名将守军加强倍数（相对同级野地原住守军，占位，待模拟校准） */
export const WILD_GARRISON_MULTIPLIER = 2;
/** 结交一次的金币 = 500 × 野地等级（从主城扣） */
export const BEFRIEND_GOLD_PER_LEVEL = 500;
/** 结交一次的好感度增量 */
export const BEFRIEND_FAVOR_PER_TIME = 10;
/** 好感度满这个值才能招揽 */
export const RECRUIT_FAVOR_REQUIRED = 100;
/** 每个账号每个名将每个竞技日（游戏日）最多结交次数 */
export const BEFRIEND_DAILY_LIMIT = 5;
/** 同时结交（好感未满、未被他人招揽）的名将上限 */
export const BEFRIEND_ACTIVE_CAP = 2;

/** 结交一次的金币花费 */
export function befriendCost(tileLevel: number): number {
  return BEFRIEND_GOLD_PER_LEVEL * Math.max(1, Math.floor(tileLevel));
}
