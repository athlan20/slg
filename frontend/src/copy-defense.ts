// 二期新建筑（校场 / 烽火台 / 驿站 / 箭塔，v30 AISLG-80~83）文案；与 copy.ts 分文件以控制单文件行数

import type { TroopKind } from './api/protocol';
import { TROOP_LABEL } from './copy';

export const DEFENSE_COPY = {
  deploy: {
    meta: (count: number, limit: number) => `在外部队 ${count} / 上限 ${limit}`,
    full: (limit: number) =>
      `校场等级不足，最多同时派出 ${limit} 支部队（上限 = max(1, min(校场等级, 官府等级)) × 5，未建保底 5 支、每级 +5 支；行军中、返程中、驻守野地都算，城内驻军不算）`,
    hint: '本城同时在外的部队数 ≤ max(1, min(校场等级, 官府等级)) × 5（未建保底 5 支，每级 +5 支）：校场等级不能超过官府等级，被压住时先升官府；分城各算各的',
  },
  building: {
    /** 校场效果行（v117 AISLG-269；v130 AISLG-297 扩大 5 倍）：被官府压住时额外点明生效上限与校场实际等级 */
    parade: (count: number, limit: number, paradeLevel: number, governmentCapped: boolean) =>
      governmentCapped
        ? `在外部队 ${count} / 上限 ${limit}（受官府等级限制：生效 ${limit} / 校场 ${paradeLevel} 级——升级官府可提高上限，每级 +5 支）`
        : `在外部队 ${count} / 上限 ${limit}（上限 = 校场等级 × 5，未建保底 5 支）`,
    /** 校场升级被官府卡住时的提示（v117） */
    paradeAboveGovernment: (paradeLevel: number, governmentLevel: number) =>
      `先升级官府：校场 Lv${paradeLevel} 已不高于官府 Lv${governmentLevel}，官府升级完成后才能继续升校场`,
    /** 城内建筑格上的短提示（v117）：被官府压住时的生效上限与校场实际等级 */
    paradeCappedShort: (limit: number, paradeLevel: number) => `受官府等级限制：生效 ${limit} / 校场 ${paradeLevel}`,
    beacon: (level: number) =>
      `来袭预警提前量 +${level * 10}%；敌情：${level >= 6 ? '精确兵种与数量' : level >= 3 ? '各兵种大概范围' : '只有总兵力大概范围（3 级起见兵种、6 级起精确）'}`,
    station: (level: number) => `自己城池之间的调兵 / 运输速度 +${level * 10}%`,
    tower: (damage: number, range: number) =>
      damage > 0 ? `守城每回合固定射击 ${damage} 点伤害，射程 ${range}（仅守城战生效）` : '守城每回合固定射击（建成后生效，伤害 = 150 × 等级）',
  },
  desc: {
    parade_ground: '限制本城同时在外的部队数：行军中、返程中、驻守野地的部队合计不能超过 max(1, min(校场等级, 官府等级)) × 5（每级 +5 支，没建保底 5 支）；校场等级不能超过官府等级，先升官府才能继续升校场；城内驻军不计。',
    beacon: '来袭预警更早、敌情更清楚：每级预警提前量 +10%（10 级翻倍）；0–2 级只看到兵力大概范围，3–5 级看到各兵种大概范围，6 级起精确。作用于本城和本城占领的野地。',
    post_station: '加快自己城池之间的调兵和资源运输：行军速度每级 +10%（10 级翻倍），出征野地 / NPC 城不受影响。',
    arrow_tower: '守城战（NPC 袭击主城）里城墙位上不会被消灭的远程单位：每回合对射程内最近的敌军造成固定伤害，伤害与射程随等级提升；野地战斗不生效。',
  },
  warning: {
    kindsLabel: '兵种估算：',
    exactLabel: '精确编成：',
    beaconNote: (level: number) => `烽火台 Lv${level}`,
    kindRange: (kind: TroopKind, min: number, max: number) => `${TROOP_LABEL[kind].name} ${min}–${max}`,
    exactRow: (kind: TroopKind, count: number) => `${TROOP_LABEL[kind].name}×${count}`,
  },
  report: {
    towerDamage: (damage: number) => `箭塔造成伤害 ${damage}`,
    wallBreak: (from: number, to: number) => `冲车破墙：城墙减伤 ${from}% → ${to}%`,
    defenseUse: (label: string, used: number, killed: number) => `${label}×${used}（打掉 ${killed} 兵）`,
    defenseTotal: (damage: number) => `城防器械造成伤害 ${damage}`,
    assistLosses: (text: string) => `本场你的协防部队损失：${text}`,
  },
  /** 城防器械（v73，AISLG-193）：城墙详情里的打造面板 */
  craft: {
    title: '城防器械',
    meta: (stock: number, cap: number) => `库存 ${stock} / 上限 ${cap}`,
    hint: (cap: number) => `四种器械共用库存上限（城墙等级 × 60 = ${cap}）；守城战开打时自动使用、用掉就没了，被打前记得补`,
    stockTag: (count: number) => `库存 ${count}`,
    damage: (damage: number) => `单件 ${damage} 伤害`,
    cost: (text: string) => text,
    seconds: (text: string) => `单件 ${text}`,
    craft: '打造',
    countAria: (label: string) => `${label}打造件数`,
    queueTitle: '打造队列',
    queueEmpty: '没有在造 / 排队的器械',
    queueItem: (label: string, count: number) => `${label}×${count}`,
    crafting: (left: string) => `打造中，剩余 ${left}`,
    queued: '排队中',
    cancel: '取消',
    cancelAria: (label: string, count: number) => `取消打造 ${label}×${count}`,
    stockFull: '库存已满',
    queueFull: '队列已满',
    wallMissing: '先建城墙才能打造器械',
    insufficient: '资源不足',
    offline: '连接断开',
    notCancellable: '没有可取消的打造（可能刚好完成了）',
    fallback: '打造操作失败',
  },
  scout: {
    none: '没有城防器械',
    has: '有城防器械（侦察精度不足，看不到种类与件数；侦察科技 Lv3 起看种类、Lv6 起看件数）',
    kinds: (labels: string) => `城防器械：${labels}`,
    exact: (rows: string) => `城防器械：${rows}`,
    row: (label: string, count: number) => `${label}×${count}`,
  },
  event: {
    started: (label: string, count: number, clock: string) => `开始打造 ${label}×${count}，预计 ${clock} 完成`,
    queued: (label: string, count: number) => `打造 ${label}×${count} 进入排队`,
    completed: (label: string, count: number, total: number) => `打造完成：${label}×${count} 入库（库存 ${total}）`,
    cancelled: (label: string, count: number, refund: string) => `取消打造 ${label}×${count}${refund ? `，返还 ${refund}` : ''}`,
    assistArrived: (username: string, cityName: string, troops: string) => `协防部队入驻 ${username} 的 ${cityName}${troops ? `（${troops}）` : ''}`,
    assistReturned: (username: string, cityName: string, cause: string) => `协防部队离开 ${username} 的 ${cityName}（${cause}）`,
    assistCause: {
      recall: '派出方召回',
      expel: '城主遣返',
      ally_left: '退出联盟',
      city_discarded: '城主放弃分城',
      wiped: '战斗全灭',
      target_gone: '目标失效',
    } as Record<string, string>,
  },
  /** 协防（v74，AISLG-194）：军队页 / 地块详情 */
  assist: {
    title: '协防',
    meta: (count: number, cap: number) => `协防 ${count} / ${cap}`,
    inTitle: '驻守本城的协防',
    outTitle: '本城在外协防',
    empty: '暂无协防部队',
    inLine: (username: string, cityName: string) => `${username} · ${cityName}`,
    outLine: (username: string, cityName: string) => `${username} · ${cityName}`,
    recall: '召回',
    recallBusy: '召回中…',
    capHint: (cap: number) => `每座城最多接收 ${cap} 支协防部队；同一账号对同一座城最多 1 支`,
    troopsLabel: (text: string) => text,
  },
  names: {
    trap: '陷阱',
    chevaux: '拒马',
    rolling_log: '滚木',
    boulder: '擂石',
  },
  /** 兵种说明（征兵面板选中兵种时显示；v33 二期四兵种与克制关系，数值与后端 troops.ts / troop-counter.ts 对齐） */
  troopNote: {
    porter: '负重最高的一般兵种（500），战斗力很弱，适合运输与带回战利品。',
    militia: '基础近战兵，便宜、数量多，适合前排与攻打低级野地。',
    scout: '行军速度 ×2，用于侦察目标。',
    pikeman: '近战前排。克制：骑兵（轻骑兵 / 铁骑兵）伤害 +20%。',
    swordsman: '厚血高防的近战主力。抗性：受弓箭兵 / 床弩攻击伤害 −20%。',
    archer: '射程 70 的远程输出，脆；对刀盾兵伤害 −20%。',
    cavalry: '战斗速度最快，一轮穿越弓箭射程，专职反远程；受长枪兵克制（伤害 −20%）。',
    iron_cavalry: '后期重装主力：生命 2400、攻击 620、防御 420，贵且耗粮高（基准 30/h，城内 15/h）；受长枪兵克制。',
    supply_wagon: '负重 5000（民夫的 10 倍）的纯后勤：几乎没有战斗力，必须有战斗部队护送；行军速度 1（与民夫持平），大兵团跨城补粮首选，也可带回战利品。',
    ballista: '射程 95 的远程器械，可站在弓箭射程外输出，反制弓箭阵；脆而慢（行军 0.6），需要近战掩护；打不到箭塔。对刀盾兵伤害 −20%。',
    siege_ram: '行军最慢（0.6）、负重 0、占 5 人口；只在攻城战生效：冲车人口每占攻方存活总人口 1%，守方城墙减伤相对降低 8%（最多 80%，人口占比 ≥ 10% 满额）；野地等战斗里只是肉厚攻低的单位。',
    yulin_guard: '名城专属重步兵（洛阳）：约为刀盾兵的 1.5 倍属性，更耐打、防御高；成本 ×2、占 2 人口。只能在占领洛阳的分城军营（Lv7）征募。',
    danyang_soldier: '名城专属重步兵（建业）：攻击偏高、略脆，属性约为刀盾兵的 1.45 倍。只能在占领建业的分城军营（Lv7）征募。',
    baimao_soldier: '名城专属枪兵（襄阳）：克制骑兵的倍率更高，对骑兵伤害 +40%（普通长枪 +20%）。只能在占领襄阳的分城军营（Lv6）征募。',
    huwei_guard: '名城专属枪兵（许昌）：血厚、冲击力低，克制骑兵伤害 +20%。只能在占领许昌的分城军营（Lv6）征募。',
    zhuge_crossbow: '名城专属弓兵（成都）：射程 80 的远程输出，远于普通弓箭兵（70）；属性约为普通弓箭的 1.05 倍。只能在占领成都的分城军营（Lv8）征募。',
    xiandeng_warrior: '名城专属弓兵（邺城）：攻击高、射程略短（60）。只能在占领邺城的分城军营（Lv8）征募。',
    hubao_cavalry: '名城专属骑兵（官渡）：全军最快（速度 130，行军 1.8），专职反远程；受长枪兵克制。只能在占领官渡的分城军营（Lv9）征募。',
    xiliang_cavalry: '名城专属骑兵（长安）：血厚、攻击高；受长枪兵克制。只能在占领长安的分城军营（Lv9）征募。',
  } as Record<string, string>,
};
