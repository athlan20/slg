// 武将行 → 视图的纯组装（v120，AISLG-272 从 hero-db.ts 拆出：hero-db 已接近 500 行上限）。
// 这里只做「行 + 占用关系 → 视图」的纯函数，不碰数据库；hero-db 与 API / 单测共用，
// 为了不打断现有 import，hero-db 仍然把这里的函数原名再导出。
// 数值口径见 hero.ts（带兵加成 / 经验 / 俸禄）与 hero-specialty.ts / hero-unique-skill.ts（特长与专属特技）。

import {
  ALL_FAMOUS_HEROES,
  HERO_LEVEL_MAX,
  expForNextLevel,
  famousSourceLabel,
  guardProductionPercent,
  heroBattleBonus,
  salaryPerHour,
  type HeroAttrs,
} from './hero';
import { heroDayIndex, GIFT_DAILY_LIMIT, RESET_DAILY_LIMIT, type TrainingTier } from './hero-growth';
import { ransomCost } from './hero-loyalty';
import { SPECIALTY_RULES, type HeroSpecialty } from './hero-specialty';
import { uniqueSkillViewOf } from './hero-unique-skill';
import { scaledRate } from './time-scale';
import type { FamousClaimView, HeroTrainingView, HeroView } from './protocol-hero';
import type { AccountHeroRow } from './hero-db';

/** 武将的三项属性（规则函数入参形态） */
export function heroAttrs(row: AccountHeroRow): HeroAttrs {
  return { lead: row.lead, force: row.force, wit: row.wit };
}

/** 初始属性（洗点还原用） */
export function heroBaseAttrs(row: AccountHeroRow): HeroAttrs {
  return { lead: row.base_lead, force: row.base_force, wit: row.base_wit };
}

/** 今日已用次数（跨游戏日自动归零；day 为空表示从未使用） */
export function usedToday(day: string | null, count: number, today: number): number {
  return day !== null && Number(day) === today ? count : 0;
}

/** 行 → 视图（guardCityId / marchingMarchId 由调用方从占用关系查出后传入） */
export function heroView(row: AccountHeroRow, guardCityId: string | null, marchingMarchId: string | null, now = new Date()): HeroView {
  const attrs = heroAttrs(row);
  const bonus = heroBattleBonus(attrs);
  const today = heroDayIndex(now);
  const training: HeroTrainingView | null =
    row.train_until && row.train_tier && row.train_exp !== null
      ? { tier: row.train_tier as TrainingTier, endsAt: row.train_until.toISOString(), exp: row.train_exp }
      : null;
  const specialty: HeroSpecialty | null = row.famous ? null : row.specialty ?? null;
  const rule = specialty ? SPECIALTY_RULES[specialty] : null;
  return {
    id: row.id,
    name: row.name,
    famous: row.famous,
    specialty,
    specialtyBonus: rule ? { atkPercent: rule.atkPercent, defPercent: rule.defPercent, siegeOnly: rule.siegeOnly ?? false } : null,
    // v120（AISLG-272）：只有 16 名唯一名将有专属特技；在野名将 / 普通将为 null
    uniqueSkill: row.famous ? uniqueSkillViewOf(row.name) : null,
    lead: row.lead,
    force: row.force,
    wit: row.wit,
    level: row.level,
    exp: row.exp,
    expNext: row.level >= HERO_LEVEL_MAX ? 0 : expForNextLevel(row.level) - row.exp,
    freePoints: row.free_points,
    salaryPerHour: scaledRate(salaryPerHour(row.level, row.famous)),
    arrears: row.arrears,
    woundedUntil: row.wounded_until ? row.wounded_until.toISOString() : null,
    training,
    guardCityId,
    marchingMarchId,
    bonus: { atkPercent: bonus.atkPercent, defPercent: bonus.defPercent, leadCap: bonus.leadCap },
    guardProductionPercent: guardProductionPercent(row.wit),
    dailyLeft: {
      gift: Math.max(0, GIFT_DAILY_LIMIT - usedToday(row.gift_day, row.gift_count, today)),
      reset: Math.max(0, RESET_DAILY_LIMIT - usedToday(row.reset_day, row.reset_count, today)),
    },
    loyalty: row.loyalty,
    captive: row.captured_by && row.captured_until
      ? { capturedUntil: row.captured_until.toISOString(), ransomGold: ransomCost(row.level) }
      : null,
  };
}

/** 名将归属的一行（已被获得的同一名将可能有多行：v104 起在野名将每账号一份） */
export interface FamousClaimRow {
  name: string;
  /** 全服拥有该名将的账号数（1 = 唯一持有人；在野名将可多人各有一份） */
  owner_count: number;
  granted_at: Date;
  username: string;
}

/** world_tiles 上带在野名将的一行（落位野地） */
export interface WildTileRow {
  wild_hero: string;
  x: number;
  y: number;
  level: number;
}

/**
 * 名将归属视图的纯组装（loadFamousClaims 与单测共用）：
 * - 在野名将（v104）：不再显示单一持有人——ownerUsername 恒为 null，ownerCount 为全服拥有人数；
 *   只要已有 ≥ 1 人拥有就给出落位坐标（未被获得时 wildAt 为 null，避免一次接口调用就拿到全部藏身位置）。
 * - 名城 / 黄巾 / 首领 16 名：仍全服唯一，ownerUsername 为持有人（未被获得为 null）；没有落位坐标。
 */
export function buildFamousClaims(claims: FamousClaimRow[], wildTiles: WildTileRow[]): FamousClaimView[] {
  const owned = new Map(claims.map((row) => [row.name, row]));
  const wildAt = new Map(wildTiles.map((row) => [row.wild_hero, row]));
  return ALL_FAMOUS_HEROES.map((def) => {
    const wild = def.source.kind === 'wild';
    const claim = owned.get(def.name);
    const tile = claim && wild ? wildAt.get(def.name) : undefined;
    return {
      name: def.name,
      sourceLabel: famousSourceLabel(def.source),
      ownerUsername: wild ? null : claim?.username ?? null,
      ownerCount: claim?.owner_count ?? 0,
      grantedAt: claim ? claim.granted_at.toISOString() : null,
      // v120（AISLG-272）：唯一名将的特技名（在野名将为 null），让玩家知道抢的是什么
      uniqueSkill: wild ? null : uniqueSkillViewOf(def.name),
      wildAt: tile ? { x: tile.x, y: tile.y, level: tile.level } : null,
    };
  });
}
