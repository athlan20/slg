// 英文文案孪生（AISLG-137）：copy-cities.ts，逐成员 satisfies 对应中文对象的类型。
// 多城与分城文案（v24，AISLG-58；从 copy.ts 拆出以控制单文件行数）

import { CITY_COPY } from './copy-cities';

export const CITY_COPY_EN = {
  /** 城池切换条 */
  switcher: {
    title: 'Cities',
    levelTag: (level: number) => `Lv.${level}`,
    mainTag: 'Main City',
    tabTitle: (name: string, level: number, x: number | null, y: number | null) =>
      `${name} · City Lv.${level}${x !== null && y !== null ? ` · (${x},${y})` : ''}`,
    branchQuota: (count: number, limit: number) => `Branch Cities ${count}/${limit}`,
    branchLocked: (minGovernment: number) =>
      `From Main City Government Hall Lv ${minGovernment}, NPC cities can be occupied as Branch Cities`,
    switching: 'Switching…',
    locate: 'Locate',
  },
  /** 出征任务：占领 NPC 城（变分城） */
  worldMap: {
    attackHintNpc:
      'Plunder: on victory, surviving troops carry off the stockpile by load (gold included; stockpiles do not ' +
      'regenerate). Occupy: win and the city becomes your Branch City, taking over its buildings and remaining ' +
      'stockpile. Scouting first is recommended',
    taskOccupyNpcHint: (minGovernment: number) =>
      `To make it a Branch City: Main City Government Hall ≥ Lv ${minGovernment}, Branch City slots not full, and ` +
      `the target city's level ≤ the origin city's Government Hall level; unmet requests are rejected with the reason`,
    confirmOccupyNpc: 'Occupy as Branch City',
    branchQuotaRow: (count: number, limit: number) => `Branch City slots ${count} / limit ${limit} (Famous Cities also take a slot)`,
    branchFullHint: (count: number, limit: number) =>
      `Branch City slots full (${count} / ${limit}): upgrade the Main City Government Hall for more slots, or discard a Branch City first`,
  },
  /** 自有城池间运输（v26 AISLG-79） */
  transport: {
    modeTroop: 'Transfer',
    modeTransport: 'Transport',
    hint:
      'Move resources to another city of this account: they are deducted from this city at departure and credited to ' +
      'the target city on arrival (not limited by the storage cap), and the troops then return home automatically; ' +
      'withdrawing en route brings the resources back with the troops. Porters have the highest load (500 per unit)',
    cargoTitle: 'Send Resources',
    cargoInputLabel: (name: string, have: number) => `${name} (have ${have})`,
    cargoMax: 'Max',
    usedLine: (used: number, capacity: number) => `Load used ${used} / total load ${capacity}`,
    overCapacity: 'Cargo exceeds the formation load: reduce the cargo or send more troops (Porters have the highest load)',
    insufficient: (name: string) => `Not enough ${name} in the origin city`,
    pickCargo: 'Enter the amounts of resources to transport',
    submit: 'Start Transport',
    marchLabel: (x: number, y: number) => `Transport → (${x},${y})`,
    marchCargo: (cargo: string) => ` (cargo ${cargo})`,
    startedLog: (x: number, y: number, cargo: string, dueClock: string) =>
      `Transport convoy departing → (${x},${y}), cargo ${cargo}, due ${dueClock}`,
    eventDelivered: (pos: string, cityName: string, cargo: string, troops: string) =>
      `Transport complete: ${cargo} delivered to ${cityName} (${pos}); transport troops ${troops} are marching back`,
    eventReceived: (fromName: string, cargo: string) => `Received a transport from ${fromName}: ${cargo}`,
    eventAbortedCargo: (cargo: string) => `, cargo ${cargo} brought back with the troops`,
  },
  /** 名城（v24 AISLG-56）：地图图标 / 悬浮提示 / 详情 */
  famous: {
    legend: 'Famous City (fought in two stages; occupying grants an exclusive bonus)',
    stageOuter: 'Outer ring stage: clear the outer-ring garrison first',
    stageKeeper: 'Keeper stage: outer ring cleared — attack the keeper and occupy',
    stageUnknown: 'Stage unknown: visible once in sight',
    eliteRow: (troop: string) => `Famous City exclusive troop: ${troop} (recruitable only in a branch city of this Famous City)`,
    bonus: (percent: number) => `Occupier-exclusive: this city's output +${percent}%`,
    effect: {
      wall: (percent: number) => `City wall damage reduction in sieges +${percent} points`,
      tower: (percent: number) => `Arrow tower damage +${percent}%`,
      territory: (percent: number, resources: string) => `Wilderness ${resources} output +${percent}%`,
      march: (percent: number) => `Transfer / transport march speed from this city +${percent}%`,
      warehouse: (percent: number) => `Warehouse plunder protection +${percent}%`,
      joiner: ', ',
    },
    effectRow: (text: string) => `Exclusive effect: ${text}`,
    recoversAt: (clock: string) => `Defeat the keeper before ${clock}, or the outer-ring garrisons refill`,
    title: (name: string) => `Famous City · ${name}`,
    cityBonusRow: (percent: number) => `Famous City bonus: output +${percent}%`,
    hintOuter:
      'A Famous City is fought in two stages: first march out and clear the outer ring (victories there yield no ' +
      'loot); once the outer ring is clear, march out again within the time limit to attack the keeper — you cannot ' +
      'occupy while the outer ring is not cleared',
    hintUnknown:
      'Out of sight, so whether the outer ring is cleared is unknown; scout or get it in view to confirm the stage before sending troops to occupy',
    hintKeeper:
      'Outer ring cleared: march out within the time limit to attack the keeper — plunder the stockpile or occupy ' +
      'the city as a Branch City (occupying grants an exclusive output bonus); when time runs out, the outer-ring ' +
      'garrisons refill',
    // v111（AISLG-259 名城任期轮换）
    tenureRow: (clock: string) => `Famous City tenure until ${clock}; it returns to no owner afterwards`,
    tenureRemaining: (left: string) => `Famous City tenure left ${left}`,
    tenureLimitRow: (count: number, limit: number) => `Famous Cities held ${count} / ${limit} (only one at a time)`,
    unbannedRow: 'You already hold a Famous City: wait for its tenure to end or abandon it before taking another',
    bannedRow: (clock: string) =>
      `You lost this city when its tenure ended; you cannot take it back before ${clock} (other Famous Cities are fine)`,
    warnStageDay: '24 hours',
    warnStageHour: '1 hour',
    eventExpiring: (name: string, left: string) => `The tenure of ${name} ends in ${left}; it will return to no owner`,
    eventExpired: (name: string, clock: string) =>
      `The tenure of ${name} has ended and the city is unowned again (you cannot take it back before ${clock})`,
    broadcastExpired: (actor: string, name: string) => `${actor}'s ${name} tenure ended; ${name} is unowned again`,
  },
  nobility: {
    label: 'Title / Nobility',
    meta: (title: string, name: string) => `${title} · ${name}`,
    claim: 'Claim daily salary',
    claimed: 'Salary claimed today',
    noNobility: 'Commoners receive no salary',
    claimFailed: 'Failed to claim salary, please retry',
    salary: (gold: number) => `Today's salary: ${gold} gold`,
    promoted: (actor: string, name: string) => `${actor} was promoted to ${name}`,
  },
  errors: {
    governmentTooLow:
      'Occupying an NPC city requires the Main City Government Hall at the specified level (see the Branch City quota hint)',
    branchLimit:
      'Branch City slots are full (limit = Main City Government Hall level ÷ 2, rounded down, Famous Cities included; upgrade the Main City Government Hall or discard a Branch City to free a slot)',
    outerNotCleared:
      'The outer-ring garrison of this Famous City is not cleared yet — march out and clear the outer ring first ' +
      '(Plunder); once cleared, you can attack the keeper and occupy within the time limit',
    transportInsufficient:
      'The origin city does not have enough resources for this cargo (refreshed against the latest stockpile)',
    targetLevelTooHigh:
      "The target NPC city's level is above the origin city's Government Hall level — you can only occupy cities " +
      "whose level does not exceed the origin city's Government Hall",
  },
} satisfies typeof CITY_COPY;
