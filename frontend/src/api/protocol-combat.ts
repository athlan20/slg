// Identifier mirrors; server-side rules remain authoritative.
import type { TroopKind } from './protocol';
export type HeroSpecialty = 'infantry' | 'ranged' | 'cavalry' | 'siege' | 'assault' | 'defense';
export type FormationKind = 'balanced' | 'infantry' | 'ranged' | 'cavalry';
export const FORMATION_KINDS: readonly FormationKind[] = ['balanced', 'infantry', 'ranged', 'cavalry'];

/** 专属特技的兵种分组（v120，AISLG-272；镜像 backend/common/src/hero-unique-skill.ts） */
export type UniqueSkillTroopGroup = 'infantry' | 'ranged' | 'cavalry' | 'siege' | 'combat';
export type UniqueSkillConditionKind = 'faction' | 'any_faction' | 'other_factions' | 'yellow_turban_or_any_faction';

/** 唯一名将的专属特技（v120，AISLG-272）：常驻部分按兵种、条件部分满足条件时对全军加成 */
export interface UniqueSkillView {
  key: string;
  name: string;
  nameEn: string;
  troopGroup: UniqueSkillTroopGroup;
  troops: TroopKind[];
  atkPercent: number;
  defPercent: number;
  siegeOnly: boolean;
  condition: {
    kind: UniqueSkillConditionKind;
    target: string | null;
    atkPercent: number;
    defPercent: number;
  };
}

export interface FormationCatalog {
  formationRules: Record<FormationKind, { shares: Partial<Record<TroopKind, number>>; budgetFactor: number }>;
  troopPower: Partial<Record<TroopKind, number>>;
}
export interface FormationPreviewRules extends FormationCatalog {
  armyBase: number;
  armyPerLead: number;
}
