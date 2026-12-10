// 战功榜的结算入口（v129，AISLG-302）：pvp-raid（攻破玩家城）与 pvp-conquer（攻城 / 夺城）共用。
// 规则见 common/src/pvp-merit.ts；本函数在攻方胜利后、同一结算事务内调用：
// 取双方官府等级 → 占每日计数并累计账号战功 → 把本次战功补进攻方战报。

import pg from 'pg';
import { loadBuildingLevels } from '../../common/src/production';
import { awardPvpMerit, patchBattleReportMerit, type PvpMeritAward } from '../../common/src/pvp-merit-db';

export interface PvpMeritContext {
  attackerAccountId: string;
  defenderAccountId: string;
  attackerCityId: string;
  defenderCityId: string;
  /** 战斗回合数（0 = 空城） */
  rounds: number;
  /** 本次是否夺下了玩家分城（换主） */
  captured: boolean;
  /** 攻方战报 id（把战功补进去） */
  attackerReportId: number;
  now: Date;
}

/** 攻方赢下玩家城战斗后结算战功；没有分可得时不占每日计数、不改战报 */
export async function recordPvpMerit(client: pg.PoolClient, ctx: PvpMeritContext): Promise<PvpMeritAward> {
  const attackerGovernment = Math.max(1, (await loadBuildingLevels(client, ctx.attackerCityId)).government);
  const defenderGovernment = Math.max(1, (await loadBuildingLevels(client, ctx.defenderCityId)).government);
  const award = await awardPvpMerit(
    client,
    ctx.attackerAccountId,
    ctx.defenderAccountId,
    { attackerWon: true, rounds: ctx.rounds, captured: ctx.captured, attackerGovernment, defenderGovernment },
    ctx.now,
  );
  await patchBattleReportMerit(client, ctx.attackerReportId, award);
  return award;
}
