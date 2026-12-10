// 排行榜奖励说明 + 赛季倒计时（v119，AISLG-271）：每个榜种页签顶部一行，说明本季各榜的称号 / 名人堂奖励；
// 右侧显示距本季结束的剩余时间（取 GET_SEASON 的结束时刻，按现实时间，不受 timeScale 影响）。
// 综合战力页签另追加一句「第 1–10 名：1000–100 元宝」（v119 的第二版：全季唯一的数值奖励）。
// 整行最多两行高度（line-clamp-2）、右侧倒计时不换行：排行榜弹窗的高度不能出现垂直滚动（沿用名人堂分页的约束）——
// 加上元宝那句后中文文案在 640px 弹窗里一行放不下，允许换到第二行，但不会把弹窗撑出滚动条。
// 榜名用**实际发称号的榜名**（力量榜 / 领土榜 / 掠夺榜 / 爵位榜 / 竞技场 / 将星塔 / 探索榜，见
// backend/worker/src/season-archive.ts 的 writeHonors），不跟页签的榜名混用（页签叫「综合战力」等）。

import { useEffect, useState } from 'react';
import type { LeaderboardKind } from '../api/protocol';
import { useCopy } from '../i18n/bundle';

/** 倒计时只显示到「天 / 小时 / 分钟」，30 秒刷新一次即可（不用秒级 useNow，避免整张榜每秒重渲染） */
const TICK_MS = 30_000;

/** 榜种 → 称号里的榜名（与后端 writeHonors 的写法一致；模型榜与联盟榜单独处理） */
const HONOR_BOARD_ZH: Partial<Record<LeaderboardKind, string>> = {
  power: '力量榜',
  territory: '领土榜',
  plunder: '掠夺榜',
  pvp: '战功榜',
  nobility: '爵位榜',
  exploration: '探索榜',
};

const HONOR_BOARD_EN: Partial<Record<LeaderboardKind, string>> = {
  power: 'Power',
  territory: 'Territory',
  plunder: 'Plunder',
  pvp: 'Merit',
  nobility: 'Nobility',
  exploration: 'Exploration',
};

interface LeaderboardRewardLineProps {
  /** 当前页签的榜种 */
  kind: LeaderboardKind;
  /** 当前赛季编号与结束时刻（GET_SEASON）；还没拿到时为 null */
  seasonId: number | null;
  endsAt: string | null;
  lang: 'zh' | 'en';
}

export function LeaderboardRewardLine({ kind, seasonId, endsAt, lang }: LeaderboardRewardLineProps) {
  const { COPY } = useCopy();
  const LB = COPY.leaderboard;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  let reward: string;
  if (kind === 'alliance') {
    reward = LB.rewardLineAlliance;
  } else if (kind === 'model') {
    reward = seasonId === null ? '' : LB.rewardLineModel(seasonId);
  } else {
    const board = (lang === 'en' ? HONOR_BOARD_EN : HONOR_BOARD_ZH)[kind] ?? '';
    reward = seasonId === null ? '' : LB.rewardLine(seasonId, board);
    // 只有综合战力榜送元宝（v119，AISLG-271）：追加在称号 / 名人堂那句之后
    if (kind === 'power' && reward) {
      reward = `${reward}${lang === 'en' ? '; ' : '；'}${LB.rewardLineIngot}`;
    }
  }

  let remainText = '';
  if (endsAt !== null) {
    const remainMs = Date.parse(endsAt) - now;
    if (!Number.isFinite(remainMs)) {
      remainText = '';
    } else if (remainMs <= 0) {
      remainText = LB.seasonRemainEnded;
    } else {
      const totalMinutes = Math.floor(remainMs / 60_000);
      if (totalMinutes >= 24 * 60) {
        remainText = LB.seasonRemainDays(Math.floor(totalMinutes / (24 * 60)), Math.floor((totalMinutes % (24 * 60)) / 60));
      } else {
        remainText = LB.seasonRemainHours(Math.floor(totalMinutes / 60), totalMinutes % 60);
      }
    }
  }

  return (
    <div role="排行榜-奖励说明行" className="flex shrink-0 items-start gap-2 pl-1 text-[11.5px] leading-4">
      <span role="排行榜-奖励说明" title={reward} className="line-clamp-2 min-w-0 flex-1 text-dim">
        {reward}
      </span>
      <span role="排行榜-赛季倒计时" className="shrink-0 whitespace-nowrap text-faint">
        {remainText}
      </span>
    </div>
  );
}