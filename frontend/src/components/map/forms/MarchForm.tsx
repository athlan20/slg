/** 出征类表单：掠夺 / 占领 / 清剿（黄巾营地）/ 增援（自己占领的野地）/ 调兵（自己的分城，不带将）。
 *  编队 + 判断条（战力 / 守军 / 负重 / 到达时间）+ 确认按钮；野地与 NPC 城的任务由页签决定（掠夺 / 占领）。
 *  提交走 world.march；权威判定（距离 / 资格 / 冷却 / 上限）在服务端，被拒的人读错误显示在面板上方。
 */

import { useMemo } from 'react';
import { formatClock } from '../../../api/format';
import { carryBonusPercent, marchBonusPercent, marchTravelSeconds } from '../../../api/marchPlan';
import { BRANCH_MIN_GOVERNMENT } from '../../../copy-cities';
import { PLUNDER_DAILY_FULL_LIMIT } from '../../../api/protocol';
import { useCopy } from '../../../i18n/bundle';
import { occupyDenial } from '../../../state/branchOccupy';
import { useDeployBlockedText } from '../../../state/deployContext';
import { ConfirmButton } from './ConfirmButton';
import type { TargetCtx } from './targetTypes';
import { TroopPicker, troopTotal } from './TroopPicker';

export type MarchAct = 'plunder' | 'occupy' | 'clear' | 'reinforce' | 'transfer' | 'assist';

export function MarchForm({ ctx, act }: { ctx: TargetCtx; act: MarchAct }) {
  const copy = useCopy();
  const { COPY, CITY_COPY, DEFENSE_COPY, PLUNDER_DAILY_COPY } = copy;
  const { world, city, x, y, detail, origin, fixed, branch, plunderDaily, hero, troops, setTroops, busy, run } = ctx;
  const deployBlocked = useDeployBlockedText(DEFENSE_COPY.deploy.full);
  const total = troopTotal(troops);
  const isNpc = detail?.kind === 'npc_city';
  // v118 / v122（AISLG-270 / AISLG-275）：掠夺按账号每日递减，野地与 NPC 城共用同一个计数——
  // 出征前告诉玩家今天打了多少次、下一次还剩多少收益（两种目标都显示）
  const plunderRow =
    act === 'plunder' && plunderDaily
      ? plunderDaily.lootPercent < 100
        ? { text: PLUNDER_DAILY_COPY.row(plunderDaily.count, plunderDaily.lootPercent), hint: PLUNDER_DAILY_COPY.tailHint(PLUNDER_DAILY_FULL_LIMIT) }
        : { text: PLUNDER_DAILY_COPY.row(plunderDaily.count, plunderDaily.lootPercent), hint: PLUNDER_DAILY_COPY.explain(PLUNDER_DAILY_FULL_LIMIT) }
      : null;
  /** 他人玩家城（v38 AISLG-122）/ 他人分城（v40 AISLG-124）/ 他人占领的野地（v39 AISLG-123）；TargetPanel 只对他人目标给出这些页签 */
  const enemyCity = detail?.kind === 'city' && detail.owner !== null;
  const enemyBranch = enemyCity && detail?.durability != null;
  const enemyWild = detail?.kind === 'wilderness' && detail.owner !== null && act === 'occupy';
  const withHero = act === 'plunder' || act === 'occupy' || act === 'clear';

  // 攻占他人分城时的冲车破城实时提示（与服务端 siegeDamage 同口径：基础 40 + 幸存冲车占比/10% × 15，上限 +15）
  const siegeRamHint = useMemo(() => {
    if (act !== 'occupy' || !enemyBranch || detail?.durability == null) {
      return null;
    }
    const durability = Math.max(1, detail.durability);
    const rams = Math.max(0, troops.siege_ram ?? 0);
    if (rams === 0) {
      return { warn: true, text: COPY.worldMap.siegeRamNoRam(durability, Math.ceil(durability / 40)) };
    }
    const ratio = total > 0 ? rams / total : 0;
    const bonus = Math.min(15, Math.floor((Math.min(ratio, 0.1) / 0.1) * 15));
    const damage = 40 + bonus;
    return {
      warn: bonus < 10 && durability > damage,
      text: COPY.worldMap.siegeRamWithRam(Math.round(ratio * 1000) / 10, damage, bonus, Math.ceil(durability / damage)),
    };
  }, [act, enemyBranch, detail?.durability, troops.siege_ram, total, COPY.worldMap]);

  // 行军时长预估（AISLG-72）：驿站（v30 AISLG-83）只在调兵到自己另一座城时再加每级 +10%
  const eta = useMemo(() => {
    if (!origin || total <= 0) {
      return null;
    }
    const station = act === 'transfer' ? (city.levels.post_station ?? 0) * 10 : 0;
    return marchTravelSeconds(origin.x, origin.y, x, y, troops, city.timeScale, marchBonusPercent(city.techs) + station);
  }, [origin, total, act, city, x, y, troops]);

  const hint = detail?.faction?.isLair
    ? copy.EXTRA_MAP.faction.lairAttackHint
    : act === 'assist'
    ? COPY.worldMap.taskAssistHint
    : enemyWild
    ? COPY.worldMap.attackHintEnemyWild
    : enemyCity
      ? act === 'occupy' && enemyBranch
        ? COPY.worldMap.attackHintEnemyBranch
        : COPY.worldMap.attackHintPlayer
      : act === 'plunder' || act === 'clear'
        ? isNpc
          ? CITY_COPY.worldMap.attackHintNpc
          : COPY.worldMap.taskPlunderHint
        : act === 'occupy'
          ? isNpc
            ? fixed
              ? copy.EXTRA_MAP.fixedCity.occupyHint(BRANCH_MIN_GOVERNMENT)
              : CITY_COPY.worldMap.occupyOrdinaryHint(branch?.minGovernment ?? BRANCH_MIN_GOVERNMENT)
            : COPY.worldMap.taskOccupyHint(city.levels.government ?? 0, city.territory.length)
          : act === 'reinforce'
            ? COPY.worldMap.attackHintOwn
            : COPY.worldMap.transferHint;

  const occupyPreview = act === 'occupy' ? detail?.cityOccupy : null;
  const wildTotalFull =
    act === 'occupy' &&
    !occupyPreview &&
    detail?.kind === 'wilderness' &&
    branch?.totalCount !== undefined &&
    branch?.totalLimit !== undefined &&
    branch.totalCount >= branch.totalLimit;
  const denial = occupyPreview
    ? occupyDenial({
        isNpc,
        previewKind: occupyPreview.kind,
        previewDenial: occupyPreview.denial,
        targetGovernment: occupyPreview.targetGovernment,
        originGovernment: city.levels.government ?? 0,
        branch,
      })
    : wildTotalFull
      ? 'TERRITORY_TOTAL_LIMIT'
      : null;
  const occupyBlocked = denial === 'GOVERNMENT_TOO_LOW' ? CITY_COPY.errors.governmentTooLow
    : denial === 'BRANCH_LIMIT' ? CITY_COPY.errors.ordinaryFull
    : denial === 'TERRITORY_TOTAL_LIMIT' ? CITY_COPY.errors.totalFull
    : denial === 'FAMOUS_LIMIT' ? CITY_COPY.famous.unbannedRow
    : denial === 'FAMOUS_BANNED' ? (detail?.bannedUntil ? CITY_COPY.famous.bannedRow(formatClock(detail.bannedUntil)) : CITY_COPY.famous.unbannedRow)
    : denial === 'DISCARD_COOLDOWN' ? CITY_COPY.errors.discardCooldown
    : denial === 'TARGET_LEVEL_TOO_HIGH' ? CITY_COPY.errors.targetLevelTooHigh
    : null;

  const label =
    act === 'assist'
      ? COPY.worldMap.confirmAssist
      : act === 'occupy'
      ? enemyWild
        ? COPY.worldMap.confirmOccupyEnemyWild
        : enemyBranch
          ? COPY.worldMap.confirmOccupyEnemyBranch
          : isNpc
            ? CITY_COPY.worldMap.confirmOccupyNpc
            : COPY.worldMap.confirmOccupy
      : act === 'reinforce'
        ? COPY.worldMap.confirmReinforce
        : act === 'transfer'
          ? COPY.worldMap.transferSubmit
          : COPY.worldMap.confirmPlunder;

  const submit = () =>
    run(async () => {
      const task = act === 'occupy' ? 'occupy' : act === 'assist' ? 'assist' : 'plunder';
      const ok = await world.march(x, y, troops, task, undefined, undefined, withHero ? (hero?.selectedHeroId ?? null) : null);
      if (ok) {
        setTroops({});
        if (withHero) {
          hero?.afterMarch();
        }
      }
    });

  return (
    <div role="世界地图详情区-出征表单" className="flex min-h-0 flex-1 flex-col gap-1.5">
      <p className="line-clamp-2 text-[11.5px] text-faint" title={hint}>
        {hint}
      </p>
      {plunderRow ? (
        <p
          role="世界地图详情区-出征表单-今日掠夺"
          className={`shrink-0 rounded border border-line-soft bg-panel-2 px-2 py-1 text-[11.5px] leading-snug ${plunderDaily && plunderDaily.lootPercent < 100 ? 'text-warn' : 'text-faint'}`}
          title={plunderRow.hint}
        >
          {plunderRow.text}
        </p>
      ) : null}
      {siegeRamHint ? (
        <p
          role="世界地图详情区-出征表单-冲车攻城提示"
          className={`shrink-0 rounded border border-line-soft bg-panel-2 px-2 py-1 text-[11.5px] leading-snug ${siegeRamHint.warn ? 'text-warn' : 'text-ok'}`}
        >
          {siegeRamHint.text}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden">
        <TroopPicker
          army={city.army}
          value={troops}
          onChange={setTroops}
          showCarry={act === 'plunder' || act === 'clear'}
          carryBonusPercent={carryBonusPercent(city.techs)}
          enemyPower={act === 'plunder' || act === 'occupy' || act === 'clear' ? (detail?.nativePower ?? 0) : 0}
          etaSeconds={eta}
          hideHero={!withHero}
        />
      </div>
      <ConfirmButton
        label={label}
        busy={busy}
        disabledReason={
          occupyBlocked ?? deployBlocked ??
          (total <= 0 ? COPY.worldMap.troopPickHint : null)
        }
        onClick={() => void submit()}
      />
    </div>
  );
}
