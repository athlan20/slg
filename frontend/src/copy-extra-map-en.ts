// copy-extra-map 的英文孪生（AISLG-137）：结构以中文版为基准（satisfies），
// 漏译或函数签名不符在 tsc 报错；标点一律半角。地图格单字图形字符用 1 字符短码：
// 城 City → C、名 Famous → F、巾 Yellow Turban camp → Y、巢 Lair → L、
// 寇 Bandits → B、商 caravan/Trader → T、敌 Enemy → E、野 Wilderness → W、免 Truce → T。

import type { FixedCityTier } from './api/protocol';
import { EXTRA_MAP } from './copy-extra-map';

export const EXTRA_MAP_EN = {
  tileGlyphs: {
    city: 'C',
    famous: 'F',
    ytCamp: 'Y',
    ytBoss: 'L',
    bandit: 'B',
    caravan: 'T',
    enemy: 'E',
    wild: 'W',
    factionLair: 'F',
    factionLairRuins: 'R',
  },
  truceBadge: {
    glyph: 'T',
  },
  tileTip: {
    ownCity: 'Your city',
    playerCity: 'Player city',
    npcGuard: 'NPC garrison',
    yourCity: 'Your city',
    ownOccupied: 'Occupied by you',
    owner: (name: string) => `Owner: ${name}`,
    ariaSep: (owner: string) => `, ${owner}`,
  },
  fixedCity: {
    realm: {
      title: 'Realm',
      map: 'Map',
      list: 'Cities',
      fit: 'Fit',
      go: 'Go',
      other: 'Others',
      close: 'Close',
      larger: 'Zoom-in',
      smaller: 'Zoom-out',
      gained: 'Captured',
    },
    panelTitle: 'Fixed Cities',
    panelMeta: (mine: number, total: number) => `${mine}/${total} held`,
    title: (name: string) => `Fixed City · ${name}`,
    tierRow: (tier: string) => `Fixed City tier ${tier}`,
    ownerRow: (owner: string) => `Current owner: ${owner}`,
    eliteTroopRow: (troopName: string, barracksLevel: number) => `Exclusive troop: ${troopName} (Barracks Lv${barracksLevel} after capture)`,
    specialtyEffectRow: (effect: string) => `City bonus: ${effect}`,
    themeBuildingRow: (building: string) => `Theme building: ${building} cap Lv25`,
    themeBuildingShort: (building: string) => `${building} Lv25`,
    ownerYou: 'you',
    ownerNpc: 'NPC garrison',
    ownerUnknown: 'unknown owner',
    holdingRow: (mine: number, total: number) => `Your Fixed Cities ${mine}/${total}`,
    flagTitle: (name: string, owner: string) => `${name} · ${owner}`,
    flagMine: 'M',
    flagNpc: 'N',
    flagUnknown: '?',
    legend: 'Fixed City (flag colour and letter show the owner)',
    listHint: 'Click a row to locate the city; flag colour and letter show the current owner',
    rowHint: (name: string, x: number, y: number) => `${name} (${x},${y}): click to locate on the map`,
    plunderOnly: 'This special NPC city can only be plundered',
    occupyHint: (minGovernment: number) =>
      `To occupy an NPC Fixed City as a branch city: Main City Government Hall ≥ ${minGovernment} and target city level ≤ origin Government Hall level; shares the 60-branch cap with regular branches and 500 combined branch+wilderness cap`,
    tierGuide: {
      iconAria: (tier: FixedCityTier) => `View tier ${tier} city output info`,
      popoverTitle: (cityName: string, tier: FixedCityTier) => `${cityName} · Tier ${tier} City`,
      summary: {
        SSS: (ratio: string) =>
          `Top-tier imperial city with abundant resources and fast population growth. With the same buildings and bonuses, wood, stone, iron, gold output and population growth are ${ratio}x those of a Tier A city.`,
        SS: (ratio: string) =>
          `Prosperous strategic hub with rich resources, ideal for priority development. With the same buildings and bonuses, wood, stone, iron, gold output and population growth are ${ratio}x those of a Tier A city.`,
        S: (ratio: string) =>
          `Wealthy city well suited for steady growth. With the same buildings and bonuses, wood, stone, iron, gold output and population growth are ${ratio}x those of a Tier A city.`,
        A: (_ratio: string) =>
          'Standard city, suited for expanding territory, garrisoning troops, and stockpiling food. This is the baseline tier (40% base capacity); higher tiers scale non-food output and population growth proportionally.',
      } as Record<FixedCityTier, (ratio: string) => string>,
      scaleTitle: 'Base capacity by tier (baseline factor, not an extra bonus)',
      scaleItem: (tier: FixedCityTier, percent: number) => `${tier} ${percent}%`,
      actualRule: 'Base vs. actual: base capacity is the tier baseline factor (100% means full baseline output, not +100% extra); actual yield also depends on building levels, tech, and bonuses.',
      foodAndDecayRule: (freeWeight: number) =>
        `Food production is unaffected by city tier. Once your fixed branch holdings exceed ${freeWeight} equivalent cities, non-food output and population growth of fixed cities are scaled down.`,
      mapTipLine: (tier: FixedCityTier, percent: number) => `Fixed City · Tier ${tier} (${percent}% base)`,
      mapTipNote: {
        SSS: (ratio: string) => `Wood/stone/iron/gold & pop ${ratio}x Tier A; food unaffected; expansion decay applies`,
        SS: (ratio: string) => `Wood/stone/iron/gold & pop ${ratio}x Tier A; food unaffected; expansion decay applies`,
        S: (ratio: string) => `Wood/stone/iron/gold & pop ${ratio}x Tier A; food unaffected; expansion decay applies`,
        A: (_ratio: string) => 'Baseline tier (40%); food unaffected by tier; expansion decay applies',
      } as Record<FixedCityTier, (ratio: string) => string>,
    },
  },
  layers: {
    marches: 'Marches',
    yield: 'Yield',
    button: 'Layers',
    panelAria: 'Map layers',
  },
  march: {
    glyph: {
      plunder: 'P',
      occupy: 'O',
      reinforce: 'R',
      attack: 'A',
      scout: 'S',
      transfer: 'T',
      transport: 'C',
      intercept: 'I',
      return: '↩',
      assist: 'D',
    },
    stack: (count: number) => `×${count}`,
    overflow: (count: number) => `+${count}`,
    ambushLeft: (time: string) => `Ambush ${time}`,
    tipTroops: (total: number) => `Troops ${total}`,
    tipTarget: (x: number, y: number) => `Target (${x},${y})`,
    tipLeft: (time: string) => `Left ${time}`,
    stackTitle: (count: number) => `${count} marches in one tile`,
    arrowHint: 'Tap to jump to the march',
    detailHint: 'Tap again for march details',
  },
  fog: {
    unknownTitle: 'Unexplored: black fog here. Send a scout or troops to see it.',
    exploredTitle: (time: string) => `Explored · last seen ${time}`,
    unknownNotice: (x: number, y: number) => `Target (${x}, ${y}) is in the fog. Its situation is unknown.`,
    /** 行军卡目的地名称的迷雾占位（AISLG-268） */
    tileInFog: 'In fog',
    exploredPercent: (pct: number) => `Explored ${pct}%`,
    reportTitle: 'Exploration report',
    reportSummary: (chunks: number) => `Explored ${chunks} new chunk(s)`,
    reportCells: 'Discoveries (tap to jump)',
    reportClose: 'Close',
    reportKind: {
      famous: 'Famous city',
      wild_hero: 'Wild general',
      gold_mine: 'Gold mine',
      player_city: 'Player city',
      npc_city: 'NPC city',
      high_wilderness: 'High-level wilderness',
      relic: 'Relic',
    } as Record<string, string>,
    rumor: 'Famous city (approximate location)',
    relicTier: { common: 'Common relic', rare: 'Rare relic', legendary: 'Legendary relic' } as Record<string, string>,
    relicKind: {
      granary: 'Abandoned Granary', lumberyard: 'Deserted Lumberyard', quarry: 'Old Quarry', ironworks: 'Abandoned Ironworks', caravan: 'Caravan Wreck',
      battlefield: 'Ancient Battlefield', treasury: 'Old Dynasty Treasury', mausoleum: 'Imperial Mausoleum',
    } as Record<string, string>,
    siteName: {
      茅庐: 'Thatched Cottage', 关公庙: 'Temple of Guan Yu', 子龙庙: 'Temple of Zilong', 桃园: 'Peach Garden', 铜雀台: 'Bronze Sparrow Terrace',
      甘露寺: 'Ganlu Temple', 点将台: 'Muster Platform', 司马故里: 'Sima Homestead',
    } as Record<string, string>,
    heroSiteLabel: (site: string, hero: string, claimed: boolean) => (claimed ? `${site} (${hero}) · Joined the cause` : `${site} (${hero}) · Hidden lair`),
    firstExplorer: (name: string) => `First explored by ${name}`,
    noFirstExplorer: 'Not yet explored first',
    claimed: 'Joined the cause',
    heroSiteTag: 'Hidden lair',
    detailReward: 'Rewards',
    claimHint: 'Send any army here to claim it. First come, first served server-wide; up to 2 per day.',
    moveCity: 'City Move Order',
    heroLabel: (hero: string) => `General: ${hero}`,
    heroClaimed: 'The general has joined the cause: the lair and name are kept, first exploration only gives resources',
    heroNotClaimed: 'The general has not joined yet: the first explorer can befriend them without fighting, others can after beating the garrison',
    reportRelics: (n: number) => `${n} relic(s) found`,
    watchtowerVision: 'Watchtower: 6 / 8 / 10 tiles (replaces the 3-tile wilderness vision)',
    hillVision: 'Hills: wilderness and watchtower vision +2',
  },
  hillVision: {
    detail: 'High ground: vision +2',
  },
  watchtower: {
    glyph: 'W',
    title: (level: number, radius: number) => `Watchtower Lv${level} (vision ${radius} tiles)`,
    aria: (level: number) => `Watchtower level ${level}`,
    sectionTitle: 'Watchtower',
    levelLine: (level: number, radius: number) => `Level ${level} · vision ${radius} tiles`,
    noneLine: 'No watchtower on this tile yet',
    build: 'Build',
    upgrade: 'Upgrade',
    building: (target: number) => `Building (to level ${target})`,
    buildingUpgrade: (target: number) => `Upgrading (to level ${target})`,
    left: (time: string) => `${time} left`,
    costLine: (gold: number, wood: number, stone: number) => `Cost: ${gold} gold / ${wood} wood / ${stone} stone`,
    timeLine: (time: string) => `Takes ${time}`,
    costAndTime: (gold: number, wood: number, stone: number, time: string) => `${gold} gold / ${wood} wood / ${stone} stone · ${time}`,
    maxLevel: 'Max level (3)',
    quota: (count: number, limit: number) => `This city: ${count}/${limit} watchtowers`,
    quotaFull: (limit: number) => `This city already has ${limit} watchtowers (upgrading existing ones is not limited)`,
    fogOff: 'Fog is off: watchtowers can still be built but give no vision',
    othersLine: (level: number, radius: number) => `Enemy/allied watchtower level ${level} (vision ${radius} tiles)`,
    startedLog: (x: number, y: number) => `Work started: watchtower at (${x}, ${y})`,
    errors: {
      tileInvalid: 'You can only build watchtowers on wilderness you occupy',
      maxLevel: 'This watchtower is already at max level (3)',
      building: 'This watchtower is already being built or upgraded',
      limit: 'This city already has 2 watchtowers (upgrades are not limited)',
      fallback: 'Watchtower build failed, please try again later',
    },
  },
  raid: {
    label: (time: string) => `Raid ${time}`,
    arrowHint: 'Tap to jump to the raided tile',
  },
  enemyMarch: {
    legend: 'Other players',
    glyph: 'E',
    legendIncoming: 'Incoming on you',
    legendHostile: 'Hostile',
    legendNeutral: 'Neutral',
    legendFriend: 'Ally / Friendly',
    scale: {
      small: 'Small',
      medium: 'Medium',
      large: 'Large',
    } as Record<string, string>,
    tipOwner: (name: string) => `Player: ${name}`,
    tipAlliance: (name: string) => `Alliance: ${name}`,
    tipNoAlliance: 'Alliance: none',
    tipScale: (label: string) => `Size: ${label}`,
    tipReturning: 'Returning',
    tipOutbound: 'Heading out',
    tipNote: 'Only troops inside your vision; destination and arrival are hidden',
    aria: (owner: string, scale: string, returning: boolean) =>
      `${owner}'s troops · ${scale} · ${returning ? 'returning' : 'heading out'}`,
  },
  territoryLegend: {
    own: 'You',
    ally: 'Allies',
    hostile: 'Hostile',
    other: 'Others',
    cluster: 'Gold edge = cluster bonus',
  },
  yield: {
    glyph: {
      food: 'F',
      wood: 'W',
      stone: 'S',
      iron: 'I',
      gold: 'G',
    },
    rate: (amount: string) => `Yield +${amount}/h`,
    reserveValue: (current: string, cap: string) => `Reserve ${current}/${cap}`,
    etaEmpty: (clock: string) => `empty by ${clock}`,
    etaFull: (clock: string) => `full by ${clock}`,
    tier: {
      ample: 'Reserve ample',
      normal: 'Reserve normal',
      depleted: 'Reserve depleted',
    },
    depletedNote: 'When depleted the occupation bonus stays, gathering drops to the recovery rate',
    aria: (resource: string, amount: string) => `Yield ${resource} +${amount}/h`,
  },
  zoom: {
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    reset: 'Reset',
    view: (w: number, h: number) => `View ${w}×${h}`,
    atMin: 'Already fully zoomed in',
    atMax: 'Already fully zoomed out',
    zoomInHint: 'Zoom in (Ctrl+scroll up / + / pinch out)',
    zoomOutHint: 'Zoom out (Ctrl+scroll down / - / pinch in)',
  },
  duration: {
    hm: (hours: number, minutes: number) => `${hours}h ${minutes}min`,
    m: (minutes: number) => `${minutes}min`,
  },
  faction: {
    layer: 'Factions',
    panelTitle: 'Five Factions',
    panelAria: 'Five factions panel',
    leaderLabel: 'Leader',
    lairLabel: 'Lair',
    radiusLabel: 'Range',
    citiesLabel: 'Cities',
    radius: (radius: number) => `${radius} tiles`,
    cities: (count: number) => `${count}`,
    lair: (x: number, y: number) => `(${x}, ${y})`,
    lairHint: (name: string, leader: string) => `${name} lair · leader ${leader}`,
    cityHint: (name: string) => `${name} faction city`,
    lairTile: (name: string) => `${name} lair`,
    cellAria: (name: string) => `${name} territory`,
    broadcastExpanded: (radius: number) => `The five factions expand: territory range is now ${radius} tiles`,
    broadcastSeasonStarted: (placed: number, skipped: string) =>
      `The Five Factions are live this season: ${placed} faction(s) deployed${skipped ? `; ${skipped} skipped this season because a player city is already there (returns next season)` : ''}.` +
      ' Faction "day 1" is the activation day; sieges on branch cities start on day 8',
    lairWall: 'Walls reduce damage by 50%',
    lairAttack: 'Attack',
    lairAttackHint: 'You fight only the current camp. Every kill counts, even if you lose, and you are paid gold and resources on the spot for the defenders you destroy, with no carry limit.',
    lairHintRuins: (name: string) => `${name} lair has been broken this season; only ruins remain`,
    camps: (remaining: number, total: number) => `${remaining}/${total} camps`,
    campRemaining: (percent: number) => `current camp ${percent}%`,
    destroyed: 'Destroyed',
    suppressionHint: 'Every 5 lair camps knocked out raises the suppression level by one: siege armies get weaker, NPC cities are swallowed more slowly, and at level 3 the weekly branch-city cap drops from 2 to 1. Levels drop again as camps recover',
    hatredHint: 'This faction holds grudges: hatred affects who gets targeted first (even if your branch city is outside its territory), without raising siege army power. Exact numbers are not disclosed',
    hatredLabel: 'Hatred',
    hatredTier: (tier: 'none' | 'noticed' | 'target'): string =>
      tier === 'target' ? 'Priority target' : tier === 'noticed' ? 'Noticed' : 'None',
    suppression: (level: number) => (level > 0 ? `Suppression lv${level}` : 'No suppression'),
    suppressionEffects: (siegePercent: number, hours: number, weeklyCap: number) =>
      `siege army ${siegePercent}% · swallows every ${hours}h · ${weeklyCap}/week`,
    broadcastSuppressed: (faction: string, level: number) => `${faction} is suppressed to level ${level}`,
    broadcastSuppressionEased: (faction: string, level: number) =>
      level > 0
        ? `${faction} suppression eased to level ${level} (lair camps recovering)`
        : `${faction} is no longer suppressed (lair camps recovering)`,
    reportKind: 'Faction lair',
    broadcastDestroyed: (actor: string, faction: string, leader: string) =>
      `${actor} broke the ${faction} lair: the faction is destroyed this season and its leader ${leader} joins them`,
    lairBattle: {
      battle: (name: string, campNo: number, killedPower: number, gold: number, outcome: 'won' | 'lost') =>
        outcome === 'won'
          ? `You broke camp ${campNo} of the ${name} lair: enemy power ${killedPower} wiped out, ${gold} gold earned on the spot (paid per enemy power, no carry load)`
          : `Your attack on camp ${campNo} of the ${name} lair failed: the camp keeps its damage, you still wiped out ${killedPower} power and earned ${gold} gold (paid per enemy power, no carry load)`,
      reward: (name: string, rank: number, gold: number, each: number) =>
        `The ${name} was destroyed: contribution rank ${rank} pays ${gold} gold and ${each} of each resource`,
      destroyedByYou: (name: string, heroName: string, heroStatus?: string) =>
        heroName && heroStatus === 'pending'
          ? `You cleared the last camp of the ${name}: the faction is destroyed this season and its leader ${heroName} is reserved as a pending grant (famous hero cap 3 reached — free a slot and claim it in the Heroes panel)`
          : heroName && heroStatus !== 'unavailable'
            ? `You cleared the last camp of the ${name}: the faction is destroyed this season and its leader ${heroName} joins you`
            : `You cleared the last camp of the ${name}: the faction is destroyed this season (its leader was already taken)`,
    },
    siege: {
      raidTitle: (name: string) => `${name} incoming`,
      raidFrom: (name: string, x: number, y: number) => `${name} (lair (${x}, ${y}))`,
      warningTitle: (name: string) => `${name} siege`,
      alert: (name: string, cityName: string) => `${name} siege · ${cityName}`,
      raidAlert: (name: string, target: string) => `${name} attack · ${target}`,
      targetBranch: 'your branch city',
      advice: 'Each time the garrison is wiped out the city loses 40 defense; at 0 the city is swallowed. Siege strength takes the higher of city floor and account power (attenuated by √(10/cities) above 10 cities), discounted by lair suppression. If you have time: reinforce the garrison or ask allies to assist. Hold once and all five factions leave your branch cities alone for 24 hours; even if a branch city takes a hit or is swallowed, all five factions wait at least 2 hours before launching another siege on your branch cities.',
      warning: (name: string, where: string, arriveAt: string, mins: string, armyMin: string, armyMax: string, durability: string) =>
        `Scouts report: a ${name} siege army is marching toward ${where}, arriving ${arriveAt}${mins}, army about ${armyMin}-${armyMax}, city defense ${durability}`,
      durabilityLine: (durability: string) => `city defense ${durability}`,
      repelled: (name: string, pos: string, durability: string) => `${name} siege on ${pos} was repelled, city defense ${durability}`,
      hit: (name: string, pos: string, before: string, after: string, damage: string, truce: string) =>
        `${name} broke the defenders of ${pos} (city defense ${before} → ${after}, −${damage} per hit)${truce}`,
      truceUntil: (clock: string) => `, the city is in truce until ${clock}`,
      swallowed: (name: string, pos: string) => `${name} has swallowed your branch city ${pos} (its city defense hit zero)`,
      cityLost: (name: string, cityName: string, pos: string) =>
        `Your branch city "${cityName}" ${pos} was swallowed by ${name}: buildings and resources stay inside, the branch slot is freed, and you can take it back like an NPC city`,
      broadcastSwallowed: (actor: string, cityName: string, faction: string, pos: string) =>
        `${actor}'s branch city "${cityName}" ${pos} was swallowed by ${faction}`,
    },
  },
  reports: {
    lossesNone: 'none',
    resultGone: 'Vanished',
    resultMissed: 'No contact',
    wallShort: (percent: number) => `Wall ${percent}%`,
  },
} satisfies typeof EXTRA_MAP;
