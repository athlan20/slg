// copy-plunder-daily 的英文孪生（AISLG-270；v122 AISLG-275 起野地与 NPC 城共用计数；v130 AISLG-298 调整为两档）：结构与函数签名以中文版为基准（satisfies），
// 漏译在 tsc 报错；标点一律半角。

import { PLUNDER_DAILY_COPY } from './copy-plunder-daily';

export const PLUNDER_DAILY_COPY_EN = {
  expansion: (p = 100) => p < 100 ? ` × expansion ${p}%` : '',
  row: (count: number, percent: number) => `${count} raids today (wilderness + NPC cities), daily rate ${percent}%`,
  loading: '--',
  tailHint: (fullLimit: number) => `Past ${fullLimit} raids today, each raid yields only 20%; full yield returns at the next game day`,
  explain: (fullLimit: number) =>
    `Per account each game day (wilderness and NPC cities share one count): raids 1-${fullLimit} yield full loot, and from ${fullLimit + 1} on only 20%; losses and raids inside the plunder cooldown do not count. Resets at the next game day.`,
  yieldBadge: (percent: number) => `Daily rate ${percent}%`,
  wasted: (amounts: string) => `Warehouse full, wasted ${amounts}`,
  wastedTail: (amounts: string) => `; warehouse full, wasted ${amounts}`,
  percentTail: (percent: number) => `, daily rate ${percent}%`,
} satisfies typeof PLUNDER_DAILY_COPY;