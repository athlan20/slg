// 英文文案孪生（AISLG-137）：copy-defense.ts，逐成员 satisfies 对应中文对象的类型。
// 二期新建筑（校场 / 烽火台 / 驿站 / 箭塔，v30 AISLG-80~83）文案；与 copy.ts 分文件以控制单文件行数

import type { TroopKind } from './api/protocol';
import { TROOP_LABEL_EN } from './copy-en';
import { DEFENSE_COPY } from './copy-defense';

export const DEFENSE_COPY_EN = {
  deploy: {
    meta: (count: number, limit: number) => `Troops away ${count} / limit ${limit}`,
    full: (limit: number) =>
      `Parade Ground level too low: at most ${limit} troops may be out at once (limit = max(1, min(Parade Ground level, Government level)) × 5, base 5 if not built, +5 per level; marching, returning and garrisoning wilderness all count, troops in the city do not)`,
    hint: 'Troops out of this city at once ≤ max(1, min(Parade Ground level, Government level)) × 5 (+5 per level, base 5): the Parade Ground cannot exceed the Government level — upgrade the Government first if it is capped; each Branch City counts separately',
  },
  building: {
    /** Parade Ground effect line (v117 AISLG-269; v130 AISLG-297 5x): spells out the effective cap and the real Parade Ground level when capped */
    parade: (count: number, limit: number, paradeLevel: number, governmentCapped: boolean) =>
      governmentCapped
        ? `Troops away ${count} / limit ${limit} (capped by Government level: effective ${limit} / Parade Ground Lv${paradeLevel} — upgrade the Government to raise it, +5 per level)`
        : `Troops away ${count} / limit ${limit} (limit = Parade Ground level × 5, 5 if not built)`,
    /** Hint shown when the Parade Ground upgrade is blocked by the Government level (v117) */
    paradeAboveGovernment: (paradeLevel: number, governmentLevel: number) =>
      `Upgrade the Government first: Parade Ground Lv${paradeLevel} is already at Government Lv${governmentLevel} — the next Parade Ground upgrade unlocks after the Government finishes`,
    /** Short badge on the city building cell (v117): effective cap vs. the real Parade Ground level when capped */
    paradeCappedShort: (limit: number, paradeLevel: number) => `Capped by Government: effective ${limit} / Parade Ground ${paradeLevel}`,
    beacon: (level: number) =>
      `Incoming-attack warning lead time +${level * 10}%; intel: ${
        level >= 6
          ? 'exact troop types and counts'
          : level >= 3
            ? 'rough ranges per troop type'
            : 'only a rough total headcount (troop types from Lv 3, exact from Lv 6)'
      }`,
    station: (level: number) => `Transfer / Transport speed between your own cities +${level * 10}%`,
    tower: (damage: number, range: number) =>
      damage > 0
        ? `Deals ${damage} fixed damage per round in city defense, range ${range} (city defense battles only)`
        : 'Deals fixed damage per round in city defense (active once built; damage = 150 × level)',
  },
  desc: {
    parade_ground:
      'Caps the troops this city can have out at once: marching, returning and garrisoning wilderness troops combined cannot exceed max(1, min(Parade Ground level, Government level)) × 5 (+5 per level, 5 if not built); the Parade Ground cannot exceed the Government level — upgrade the Government before upgrading it further; troops in the city do not count.',
    beacon:
      'Earlier incoming-attack warnings and clearer intel: warning lead time +10% per level (doubled at Lv 10); at Lv 0–2 you only see a rough headcount, Lv 3–5 rough ranges per troop type, Lv 6+ exact. Applies to this city and the wilderness it has occupied.',
    post_station:
      'Speeds up Transfers and resource Transports between your own cities: march speed +10% per level (doubled at Lv 10); marches against wilderness / NPC cities are unaffected.',
    arrow_tower:
      'A ranged unit on the wall slot in city defense battles (NPC raids on the Main City) that cannot be destroyed: each round it deals fixed damage to the nearest enemy within range, and damage and range grow with level; field battles on wilderness are unaffected.',
  },
  warning: {
    kindsLabel: 'Troop estimate: ',
    exactLabel: 'Exact composition: ',
    beaconNote: (level: number) => `Beacon Tower Lv${level}`,
    kindRange: (kind: TroopKind, min: number, max: number) => `${TROOP_LABEL_EN[kind].name} ${min}–${max}`,
    exactRow: (kind: TroopKind, count: number) => `${TROOP_LABEL_EN[kind].name}×${count}`,
  },
  report: {
    towerDamage: (damage: number) => `Arrow Tower dealt ${damage} damage`,
    wallBreak: (from: number, to: number) =>
      `Battering Ram broke through the wall: wall damage reduction ${from}% → ${to}%`,
    defenseUse: (label: string, used: number, killed: number) => `${label}×${used} (${killed} troops killed)`,
    defenseTotal: (damage: number) => `City defenses dealt ${damage} damage`,
    assistLosses: (text: string) => `Your assist troops lost this battle: ${text}`,
  },
  /** City-defense devices (v73, AISLG-193): craft panel in the Wall detail */
  craft: {
    title: 'City defenses',
    meta: (stock: number, cap: number) => `Stock ${stock} / cap ${cap}`,
    hint: (cap: number) =>
      `All four devices share one stock cap (Wall level × 60 = ${cap}); they are used automatically in a siege and consumed — top up before you get attacked`,
    stockTag: (count: number) => `Stock ${count}`,
    damage: (damage: number) => `${damage} damage each`,
    cost: (text: string) => text,
    seconds: (text: string) => `${text} each`,
    craft: 'Craft',
    countAria: (label: string) => `${label} craft count`,
    queueTitle: 'Craft queue',
    queueEmpty: 'No devices being crafted or queued',
    queueItem: (label: string, count: number) => `${label}×${count}`,
    crafting: (left: string) => `Crafting, ${left} left`,
    queued: 'Queued',
    cancel: 'Cancel',
    cancelAria: (label: string, count: number) => `Cancel crafting ${label}×${count}`,
    stockFull: 'Stock full',
    queueFull: 'Queue full',
    wallMissing: 'Build a Wall before crafting devices',
    insufficient: 'Not enough resources',
    offline: 'Disconnected',
    notCancellable: 'Nothing to cancel (it may have just completed)',
    fallback: 'City defense operation failed',
  },
  scout: {
    none: 'No city defenses',
    has: 'City defenses present (scouting precision too low to see types or counts; types from Scouting Lv3, counts from Lv6)',
    kinds: (labels: string) => `City defenses: ${labels}`,
    exact: (rows: string) => `City defenses: ${rows}`,
    row: (label: string, count: number) => `${label}×${count}`,
  },
  event: {
    started: (label: string, count: number, clock: string) => `Started crafting ${label}×${count}, due ${clock}`,
    queued: (label: string, count: number) => `Crafting ${label}×${count} queued`,
    completed: (label: string, count: number, total: number) => `Crafting done: ${label}×${count} added (stock ${total})`,
    cancelled: (label: string, count: number, refund: string) => `Cancelled crafting ${label}×${count}${refund ? `, refunded ${refund}` : ''}`,
    assistArrived: (username: string, cityName: string, troops: string) => `Assist troops arrived at ${username}'s ${cityName}${troops ? ` (${troops})` : ''}`,
    assistReturned: (username: string, cityName: string, cause: string) => `Assist troops left ${username}'s ${cityName} (${cause})`,
    assistCause: {
      recall: 'recalled by sender',
      expel: 'expelled by host',
      ally_left: 'left the alliance',
      city_discarded: 'host abandoned the city',
      wiped: 'wiped out',
      target_gone: 'target gone',
    } as Record<string, string>,
  },
  /** Ally assist (v74, AISLG-194): army page / tile detail */
  assist: {
    title: 'Assist',
    meta: (count: number, cap: number) => `Assist ${count} / ${cap}`,
    inTitle: 'Assisting this city',
    outTitle: 'Your troops assisting allies',
    empty: 'No assist troops',
    inLine: (username: string, cityName: string) => `${username} · ${cityName}`,
    outLine: (username: string, cityName: string) => `${username} · ${cityName}`,
    recall: 'Recall',
    recallBusy: 'Recalling…',
    capHint: (cap: number) => `Each city accepts up to ${cap} assist parties; one per account per city`,
    troopsLabel: (text: string) => text,
  },
  names: {
    trap: 'Trap',
    chevaux: 'Chevaux-de-frise',
    rolling_log: 'Rolling log',
    boulder: 'Boulder',
  },
  /** 兵种说明（征兵面板选中兵种时显示；v33 二期四兵种与克制关系，数值与后端 troops.ts / troop-counter.ts 对齐） */
  troopNote: {
    porter: 'The general troop with the highest load (500); very weak in combat — suited to transporting and hauling loot back.',
    militia: 'Basic melee troop: cheap and numerous — suited to the front line and attacking low-level wilderness.',
    scout: 'March speed ×2; used to scout targets.',
    pikeman: 'Melee front line. Counters: +20% damage against cavalry (Light Cavalry / Heavy Cavalry).',
    swordsman: 'High-HP, high-defense melee mainstay. Resistance: takes −20% damage from Archer / Ballista attacks.',
    archer: 'Ranged damage dealer with range 70; fragile. Deals −20% damage to Swordsmen.',
    cavalry: 'Fastest in battle — crosses Archer range in one round, the dedicated anti-ranged unit; countered by Spearmen (takes −20% damage).',
    iron_cavalry: 'Late-game heavy mainstay: 2400 HP, 620 attack, 420 defense; expensive with heavy Food upkeep (30/h base, 15/h in city); countered by Spearmen.',
    supply_wagon: 'Pure logistics with load 5000 (10× a Porter): almost no combat power and must be escorted by combat troops; march speed 1 (same as Porter), ideal for cross-city grain transport and hauling loot back.',
    ballista: 'Ranged engine with range 95 that can fire from outside Archer range, countering Archer formations; fragile and slow (march 0.6) and needs melee cover; cannot hit Arrow Towers. Deals −20% damage to Swordsmen.',
    siege_ram: "Slowest march (0.6), 0 load, and 5 population; only works in siege battles: for every 1% of the attacker's surviving total population formed by Battering Rams, the defender's wall damage reduction drops by a further 8% (up to 80%, capped at ≥10% ram population); in wilderness and other battles it is just a tough, low-attack unit.",
    yulin_guard: 'Famous City exclusive heavy infantry (Luoyang): about 1.5× a Swordsman’s stats, tougher with higher defense; costs 2× and uses 2 population. Recruitable only in a branch city of Luoyang (Barracks Lv7).',
    danyang_soldier: 'Famous City exclusive heavy infantry (Jianye): higher attack, slightly more fragile, about 1.45× a Swordsman’s stats. Recruitable only in a branch city of Jianye (Barracks Lv7).',
    baimao_soldier: 'Famous City exclusive spearmen (Xiangyang): counters cavalry harder — +40% damage against cavalry (Pikemen +20%). Recruitable only in a branch city of Xiangyang (Barracks Lv6).',
    huwei_guard: 'Famous City exclusive spearmen (Xuchang): high HP, low impact; +20% damage against cavalry. Recruitable only in a branch city of Xuchang (Barracks Lv6).',
    zhuge_crossbow: 'Famous City exclusive ranged unit (Chengdu): range 80, well beyond the Archer’s 70; stats about 1.05× an Archer’s. Recruitable only in a branch city of Chengdu (Barracks Lv8).',
    xiandeng_warrior: 'Famous City exclusive ranged unit (Ye): high attack, slightly shorter range (60). Recruitable only in a branch city of Ye (Barracks Lv8).',
    hubao_cavalry: 'Famous City exclusive cavalry (Guandu): fastest in the army (speed 130, march 1.8), a dedicated anti-ranged unit; countered by Spearmen. Recruitable only in a branch city of Guandu (Barracks Lv9).',
    xiliang_cavalry: 'Famous City exclusive cavalry (Chang’an): high HP and high attack; countered by Spearmen. Recruitable only in a branch city of Chang’an (Barracks Lv9).',
  } as Record<string, string>,
} satisfies typeof DEFENSE_COPY;
